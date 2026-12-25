//! Commands for the "my files" section and the `cover:` image protocol.

use crate::{
    library::{self, text, Res},
    player::{self, Cmd},
    recommend::{self, Section, Track},
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Sender},
        Mutex, MutexGuard,
    },
};
use tauri::{
    http::{Request, Response},
    AppHandle, Emitter, Manager, State,
};

pub struct Local {
    db: Mutex<Connection>,
    player: Mutex<Sender<Cmd>>,
    scanning: AtomicBool,
}

impl Local {
    fn db(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// `KRABPLAY_DATA_DIR` keeps the library elsewhere, for tests and portable use.
pub fn data_dir(app: &AppHandle) -> Res<PathBuf> {
    match std::env::var_os("KRABPLAY_DATA_DIR") {
        Some(dir) => Ok(dir.into()),
        None => app.path().app_data_dir().map_err(text),
    }
}

fn db_path(app: &AppHandle) -> Res<PathBuf> {
    let dir = data_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(text)?;
    Ok(dir.join("library.db"))
}

/// The app had other names before its first release. Remove after moving.
fn move_old_data(app: &AppHandle) {
    let Ok(new) = data_dir(app) else { return };
    if std::env::var_os("KRABPLAY_DATA_DIR").is_some() || new.join("config.json").exists() {
        return;
    }
    let old = ["local.sporust.player", "local.rustify.player"].map(|name| new.with_file_name(name));
    let Some(old) = old.iter().find(|dir| dir.join("config.json").exists()) else { return };
    // The old folder is left as it is.
    let _ = std::fs::create_dir_all(&new);
    for name in ["library.db", "library.db-wal", "config.json"] {
        let _ = std::fs::copy(old.join(name), new.join(name));
    }
}

pub fn setup(app: &AppHandle) -> Res<()> {
    move_old_data(app);
    let path = db_path(app)?;
    let (tx, rx) = mpsc::channel();
    let (handle, db) = (app.clone(), library::open(&path)?);
    std::thread::spawn(move || player::run(handle, db, rx));
    app.manage(Local { db: Mutex::new(library::open(&path)?), player: Mutex::new(tx), scanning: AtomicBool::new(false) });
    Ok(())
}

#[tauri::command]
pub async fn local_library(local: State<'_, Local>) -> Res<Value> {
    let db = local.db();
    Ok(json!({ "roots": library::roots(&db)?, "tracks": library::tracks(&db)?, "playlists": library::playlists(&db)? }))
}

#[tauri::command]
pub async fn local_feed(local: State<'_, Local>) -> Res<Vec<Section>> {
    let (tracks, plays): (Vec<Track>, _) = {
        let db = local.db();
        (library::tracks(&db)?, library::plays(&db)?)
    };
    Ok(recommend::feed(&tracks, &plays, library::now()))
}

/// Opens the system folder picker. Returns false when it was cancelled.
#[tauri::command]
pub async fn local_add_folder(local: State<'_, Local>) -> Res<bool> {
    let Some(folder) = rfd::AsyncFileDialog::new().set_title("Папка с музыкой").pick_folder().await else {
        return Ok(false);
    };
    library::add_root(&local.db(), &folder.path().to_string_lossy())?;
    Ok(true)
}

#[tauri::command]
pub async fn local_remove_folder(local: State<'_, Local>, path: String) -> Res<()> {
    library::remove_root(&local.db(), &path)
}

/// Uses its own connection, so the library stays usable during a long scan.
#[tauri::command]
pub async fn local_scan(app: AppHandle, local: State<'_, Local>) -> Res<()> {
    if local.scanning.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut db = library::open(&db_path(&app)?)?;
        library::scan(&mut db, |done, total| {
            let _ = app.emit("local-scan", json!({ "done": done, "total": total }));
        })
    })
    .await
    .map_err(text);
    local.scanning.store(false, Ordering::SeqCst);
    result?
}

#[tauri::command]
pub async fn local_like(local: State<'_, Local>, id: i64, liked: bool) -> Res<()> {
    library::like(&local.db(), id, liked)
}

#[tauri::command]
pub async fn local_playlist_create(local: State<'_, Local>, name: String) -> Res<i64> {
    library::create_playlist(&local.db(), &name)
}

#[tauri::command]
pub async fn local_playlist_rename(local: State<'_, Local>, id: i64, name: String) -> Res<()> {
    library::rename_playlist(&local.db(), id, &name)
}

#[tauri::command]
pub async fn local_playlist_delete(local: State<'_, Local>, id: i64) -> Res<()> {
    library::delete_playlist(&mut local.db(), id)
}

#[tauri::command]
pub async fn local_playlist_add(local: State<'_, Local>, id: i64, track: i64) -> Res<bool> {
    library::add_to_playlist(&local.db(), id, track)
}

#[tauri::command]
pub async fn local_playlist_remove(local: State<'_, Local>, id: i64, track: i64) -> Res<()> {
    library::remove_from_playlist(&local.db(), id, track)
}

#[tauri::command]
pub async fn local_lyrics(local: State<'_, Local>, id: i64) -> Res<Option<String>> {
    let file = library::file(&local.db(), id)?;
    Ok(file.and_then(|(path, ..)| library::lyrics(&path)))
}

#[tauri::command]
pub async fn local_play(local: State<'_, Local>, ids: Vec<i64>, index: usize) -> Res<()> {
    send(&local, Cmd::Play { ids, index })
}

#[tauri::command]
pub async fn local_control(local: State<'_, Local>, action: String, value: Option<Value>) -> Res<()> {
    let value = value.unwrap_or(Value::Null);
    let command = match (action.as_str(), &value) {
        ("toggle", _) => Cmd::Toggle,
        ("pause", _) => Cmd::Pause,
        ("next", _) => Cmd::Next,
        ("previous", _) => Cmd::Previous,
        ("report", _) => Cmd::Report,
        ("autoplay", Value::Bool(on)) => Cmd::Autoplay(*on),
        ("enqueue", Value::Number(n)) => Cmd::Enqueue(n.as_i64().unwrap_or(0)),
        ("jump", Value::Number(n)) => Cmd::Jump(n.as_u64().unwrap_or(0) as usize),
        ("seek", Value::Number(n)) => Cmd::Seek(n.as_f64().unwrap_or(0.0).max(0.0) as u64),
        ("volume", Value::Number(n)) => Cmd::Volume(n.as_f64().unwrap_or(0.0) as f32),
        ("shuffle", Value::Bool(on)) => Cmd::Shuffle(*on),
        ("repeat", Value::String(m)) if ["off", "context", "track"].contains(&m.as_str()) => Cmd::Repeat(m.clone()),
        _ => return Err("Неизвестная команда плеера".into()),
    };
    send(&local, command)
}

fn send(local: &Local, command: Cmd) -> Res<()> {
    let player = local.player.lock().unwrap_or_else(|e| e.into_inner());
    player.send(command).map_err(|_| "Звуковой движок остановился. Перезапусти Krabplay".into())
}

/// Serves `cover:<track id>?s=<size>`.
pub fn cover(app: &AppHandle, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let find = || {
        let id: i64 = request.uri().path().trim_start_matches('/').parse().ok()?;
        let size = if request.uri().query() == Some("s=96") { 96 } else { 544 };
        let (path, ..) = library::file(&app.state::<Local>().db(), id).ok()??;
        library::cover(&path, id, size, &data_dir(app).ok()?.join("covers"))
    };
    match find() {
        Some(bytes) => Response::builder()
            .header("Content-Type", "image/jpeg")
            .header("Cache-Control", "max-age=86400")
            .body(bytes),
        None => Response::builder().status(404).body(Vec::new()),
    }
    .expect("valid response")
}
