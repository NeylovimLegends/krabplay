//! Spotify sign-in (Authorization Code with PKCE) and Web API access.
//! The refresh token lives in the OS credential store and never reaches the UI.
//! The access token stays in memory and is given only to Spotify's playback SDK.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};
use tauri::{AppHandle, State};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::Mutex,
    time::timeout,
};
use url::Url;

const PORT: u16 = 8898;
const REDIRECT: &str = "http://127.0.0.1:8898/callback";
const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";
const API: &str = "https://api.spotify.com/v1";
const SCOPES: &str = "user-library-read playlist-read-private playlist-read-collaborative \
user-top-read user-read-recently-played user-read-playback-state user-modify-playback-state \
streaming user-read-email user-read-private \
playlist-modify-private playlist-modify-public user-library-modify";

struct Session {
    access: String,
    /// Permissions of this sign-in. Older ones may lack those added later.
    scope: String,
    until: Instant,
}

pub struct Spotify {
    http: reqwest::Client,
    session: Mutex<Option<Session>>,
}

impl Default for Spotify {
    fn default() -> Self {
        Self {
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(20))
                .build()
                .expect("http client"),
            session: Mutex::new(None),
        }
    }
}

/// `status` is the HTTP status, 401 when a new sign-in is needed, 0 otherwise.
#[derive(Serialize, Debug)]
pub struct Fail {
    status: u16,
    message: String,
    retry_after: Option<u64>,
}

fn fail(status: u16, message: impl ToString) -> Fail {
    Fail { status, message: message.to_string(), retry_after: None }
}

fn other(e: impl ToString) -> Fail {
    fail(0, e)
}

fn config_path(app: &AppHandle) -> Result<PathBuf, Fail> {
    Ok(crate::local::data_dir(app).map_err(other)?.join("config.json"))
}

fn client_id(app: &AppHandle) -> Option<String> {
    let text = fs::read_to_string(config_path(app).ok()?).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    value["client_id"].as_str().map(String::from)
}

fn save_client_id(app: &AppHandle, id: &str) -> Result<(), Fail> {
    let path = config_path(app)?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(other)?;
    }
    fs::write(path, json!({ "client_id": id }).to_string()).map_err(other)
}

fn vault() -> Result<keyring::Entry, Fail> {
    keyring::Entry::new("Krabplay", "spotify-refresh-token").map_err(other)
}

/// Takes over the sign-in saved under earlier names. Remove after moving.
pub fn move_old_sign_in() {
    let Ok(new) = vault() else { return };
    for name in ["Sporust", "Rustify"] {
        let Ok(old) = keyring::Entry::new(name, "spotify-refresh-token") else { continue };
        let Ok(token) = old.get_password() else { continue };
        if new.get_password().is_ok() || new.set_password(&token).is_ok() {
            let _ = old.delete_credential();
        }
    }
}

fn valid_client_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn random_token() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

#[derive(Debug, PartialEq)]
enum Callback {
    Code(String),
    Denied(String),
    Ignore,
}

/// Reads the request line of the browser's redirect. Anything without our
/// `state` is ignored, so another page cannot feed us its own code.
fn parse_callback(request: &str, state: &str) -> Callback {
    let target = request.split_whitespace().nth(1).unwrap_or("");
    let Ok(url) = Url::parse(&format!("http://127.0.0.1{target}")) else {
        return Callback::Ignore;
    };
    let query: HashMap<_, _> = url.query_pairs().into_owned().collect();
    if url.path() != "/callback" || query.get("state").map(String::as_str) != Some(state) {
        return Callback::Ignore;
    }
    match (query.get("code"), query.get("error")) {
        (Some(code), _) => Callback::Code(code.clone()),
        (_, Some(error)) => Callback::Denied(error.clone()),
        _ => Callback::Ignore,
    }
}

async fn wait_for_code(listener: TcpListener, state: &str) -> Result<String, Fail> {
    loop {
        let (mut stream, _) = listener.accept().await.map_err(other)?;
        let mut buf = vec![0u8; 8192];
        // Browsers may open an idle speculative connection: do not hang on it.
        let n = match timeout(Duration::from_secs(3), stream.read(&mut buf)).await {
            Ok(Ok(n)) => n,
            _ => continue,
        };
        let result = parse_callback(&String::from_utf8_lossy(&buf[..n]), state);
        let (status, text) = match &result {
            Callback::Code(_) => ("200 OK", "Готово! Возвращайся в Krabplay, эту вкладку можно закрыть.<p>Done! Go back to Krabplay, you can close this tab."),
            Callback::Denied(_) => ("200 OK", "Вход отменён. Эту вкладку можно закрыть.<p>Sign-in cancelled. You can close this tab."),
            Callback::Ignore => ("404 Not Found", "Здесь ничего нет.<p>There is nothing here."),
        };
        let page = format!(
            "<!doctype html><meta charset=utf-8><title>Krabplay</title>\
<body style='background:#1b1512;color:#f1e4d6;font:20px Bahnschrift,sans-serif;padding:15vh 10vw'>{text}"
        );
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
            page.len()
        );
        let _ = stream.write_all(reply.as_bytes()).await;
        let _ = stream.shutdown().await;
        match result {
            Callback::Code(code) => return Ok(code),
            Callback::Denied(e) => return Err(other(format!("Spotify не дал доступ: {e}"))),
            Callback::Ignore => {}
        }
    }
}

async fn request_token(http: &reqwest::Client, form: &[(&str, &str)]) -> Result<Session, Fail> {
    let res = http.post(TOKEN_URL).form(form).send().await.map_err(other)?;
    let status = res.status();
    let body: Value = res.json().await.map_err(other)?;
    if !status.is_success() {
        let expired = body["error"] == "invalid_grant";
        let text = body["error_description"].as_str().unwrap_or("Spotify отклонил вход");
        return Err(fail(if expired { 401 } else { 0 }, text));
    }
    if let Some(refresh) = body["refresh_token"].as_str() {
        vault()?.set_password(refresh).map_err(other)?;
    }
    let access = body["access_token"].as_str().ok_or_else(|| other("Spotify не прислал токен"))?;
    let lifetime = body["expires_in"].as_u64().unwrap_or(3600).saturating_sub(60);
    Ok(Session {
        access: access.into(),
        scope: body["scope"].as_str().unwrap_or_default().into(),
        until: Instant::now() + Duration::from_secs(lifetime),
    })
}

impl Spotify {
    /// The lock is held while refreshing, so parallel calls refresh only once.
    async fn token(&self, app: &AppHandle) -> Result<String, Fail> {
        let mut session = self.session.lock().await;
        if let Some(s) = session.as_ref().filter(|s| s.until > Instant::now()) {
            return Ok(s.access.clone());
        }
        let id = client_id(app).ok_or_else(|| fail(401, "Нужно войти в Spotify"))?;
        let refresh = vault()?
            .get_password()
            .map_err(|_| fail(401, "Нужно войти в Spotify"))?;
        let form = [
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh.as_str()),
            ("client_id", id.as_str()),
        ];
        let fresh = request_token(&self.http, &form).await?;
        let access = fresh.access.clone();
        *session = Some(fresh);
        Ok(access)
    }
}

/// The access token for Spotify's own Web Playback SDK, which cannot work without it.
#[tauri::command]
pub async fn playback_token(app: AppHandle, spotify: State<'_, Spotify>) -> Result<String, Fail> {
    let token = spotify.token(&app).await?;
    match spotify.session.lock().await.as_ref() {
        Some(s) if s.scope.split(' ').any(|s| s == "streaming") => Ok(token),
        _ => Err(fail(403, "Для звука нужно войти в Spotify ещё раз")),
    }
}

/// Whether this sign-in may change playlists and likes.
#[tauri::command]
pub async fn can_edit(app: AppHandle, spotify: State<'_, Spotify>) -> Result<bool, Fail> {
    spotify.token(&app).await?;
    let session = spotify.session.lock().await;
    let has = |name| session.as_ref().is_some_and(|s| s.scope.split(' ').any(|s| s == name));
    Ok(has("playlist-modify-private") && has("playlist-modify-public") && has("user-library-modify"))
}

/// The only things the UI may delete: tracks from a playlist and likes.
fn may_delete(path: &str) -> bool {
    path.starts_with("/me/library?uris=")
        || path.strip_prefix("/playlists/").and_then(|p| p.strip_suffix("/items")).is_some_and(|id| {
            !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

#[tauri::command]
pub fn account(app: AppHandle) -> Value {
    let signed_in = vault().and_then(|v| v.get_password().map_err(other)).is_ok();
    json!({ "client_id": client_id(&app), "signed_in": signed_in, "redirect": REDIRECT })
}

#[tauri::command]
pub async fn login(app: AppHandle, spotify: State<'_, Spotify>, id: String) -> Result<(), Fail> {
    let id = id.trim().to_string();
    if !valid_client_id(&id) {
        return Err(other("Client ID состоит из 32 символов: цифры и буквы a-f"));
    }
    let listener = TcpListener::bind(("127.0.0.1", PORT))
        .await
        .map_err(|_| other(format!("Порт {PORT} занят. Возможно, вход уже открыт в браузере")))?;
    let (verifier, state) = (random_token(), random_token());
    let url = Url::parse_with_params(
        "https://accounts.spotify.com/authorize",
        [
            ("client_id", id.as_str()),
            ("response_type", "code"),
            ("redirect_uri", REDIRECT),
            ("scope", SCOPES),
            ("state", &state),
            ("code_challenge_method", "S256"),
            ("code_challenge", &challenge(&verifier)),
        ],
    )
    .map_err(other)?;
    open::that_detached(url.as_str()).map_err(other)?;

    let code = timeout(Duration::from_secs(180), wait_for_code(listener, &state))
        .await
        .map_err(|_| other("Не дождался входа. Попробуй ещё раз"))??;
    let form = [
        ("grant_type", "authorization_code"),
        ("code", code.as_str()),
        ("redirect_uri", REDIRECT),
        ("client_id", id.as_str()),
        ("code_verifier", verifier.as_str()),
    ];
    let session = request_token(&spotify.http, &form).await?;
    save_client_id(&app, &id)?;
    *spotify.session.lock().await = Some(session);
    Ok(())
}

#[tauri::command]
pub async fn logout(spotify: State<'_, Spotify>) -> Result<(), Fail> {
    *spotify.session.lock().await = None;
    match vault()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(other(e)),
    }
}

#[tauri::command]
pub async fn api(
    app: AppHandle,
    spotify: State<'_, Spotify>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, Fail> {
    if !path.starts_with('/') {
        return Err(other("Неверный адрес запроса"));
    }
    let method = match method.as_str() {
        "GET" => reqwest::Method::GET,
        "PUT" => reqwest::Method::PUT,
        "POST" => reqwest::Method::POST,
        "DELETE" if may_delete(&path) => reqwest::Method::DELETE,
        _ => return Err(other("Неверный метод запроса")),
    };
    let token = spotify.token(&app).await?;
    let mut req = spotify
        .http
        .request(method.clone(), format!("{API}{path}"))
        .bearer_auth(token);
    if let Some(body) = body {
        req = req.json(&body);
    } else if method != reqwest::Method::GET {
        req = req.header("Content-Length", "0").body("");
    }
    let res = req.send().await.map_err(other)?;
    let status = res.status();
    let retry_after = res
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok());
    // Player commands may answer with an empty or non-JSON body.
    let text = res.text().await.map_err(other)?;
    let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(value);
    }
    if status.as_u16() == 401 {
        *spotify.session.lock().await = None;
    }
    let message = value["error"]["message"].as_str().unwrap_or("Spotify вернул ошибку");
    Err(Fail { status: status.as_u16(), message: message.into(), retry_after })
}

#[tauri::command]
pub fn open_link(url: String) -> Result<(), Fail> {
    let allowed = ["https://open.spotify.com/", "https://developer.spotify.com/", "https://genius.com/search?q="];
    if !allowed.iter().any(|a| url.starts_with(a)) {
        return Err(other("Эту ссылку открыть нельзя"));
    }
    open::that_detached(url).map_err(other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_matches_rfc_7636_example() {
        assert_eq!(
            challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(random_token().len(), 43);
    }

    #[test]
    fn callback_requires_our_state() {
        let get = |t: &str| parse_callback(&format!("GET {t} HTTP/1.1\r\n\r\n"), "good");
        assert_eq!(get("/callback?code=a%2Fb&state=good"), Callback::Code("a/b".into()));
        assert_eq!(get("/callback?error=access_denied&state=good"), Callback::Denied("access_denied".into()));
        assert_eq!(get("/callback?code=x&state=evil"), Callback::Ignore);
        assert_eq!(get("/favicon.ico"), Callback::Ignore);
        assert_eq!(parse_callback("", "good"), Callback::Ignore);
    }

    #[test]
    fn only_tracks_and_likes_can_be_deleted() {
        assert!(may_delete("/playlists/37abc/items"));
        assert!(may_delete("/me/library?uris=spotify%3Atrack%3A1"));
        for path in ["/playlists/37abc", "/playlists//items", "/playlists/a/../b/items", "/me/player"] {
            assert!(!may_delete(path), "{path}");
        }
    }

    #[test]
    fn client_id_format() {
        assert!(valid_client_id("0123456789abcdef0123456789abcdef"));
        assert!(!valid_client_id("not-an-id"));
    }
}
