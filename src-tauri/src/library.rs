//! Local music: folders, tags, covers and listening history in SQLite.
//! Files are only ever read.

use crate::recommend::{Play, Track};
use lofty::{
    file::{AudioFile, TaggedFileExt},
    picture::PictureType,
    tag::{Accessor, ItemKey},
};
use serde::Serialize;
use rusqlite::{params, Connection, OptionalExtension};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use walkdir::WalkDir;

pub type Res<T> = Result<T, String>;

pub fn text(e: impl ToString) -> String {
    e.to_string()
}

pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

const EXTENSIONS: [&str; 8] = ["mp3", "flac", "ogg", "wav", "m4a", "aac", "aif", "aiff"];

pub fn open(path: &Path) -> Res<Connection> {
    let db = Connection::open(path).map_err(text)?;
    db.busy_timeout(Duration::from_secs(10)).map_err(text)?;
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE IF NOT EXISTS roots (path TEXT PRIMARY KEY);
         CREATE TABLE IF NOT EXISTS tracks (
           id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE,
           title TEXT NOT NULL, artist TEXT NOT NULL, album TEXT NOT NULL, genre TEXT NOT NULL,
           year INTEGER NOT NULL, track_no INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
           modified INTEGER NOT NULL, size INTEGER NOT NULL, added INTEGER NOT NULL,
           liked INTEGER NOT NULL DEFAULT 0, missing INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE IF NOT EXISTS plays (
           id INTEGER PRIMARY KEY, track_id INTEGER NOT NULL, at INTEGER NOT NULL,
           ratio REAL NOT NULL, skipped INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS playlists (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS playlist_tracks (
           position INTEGER PRIMARY KEY, playlist_id INTEGER NOT NULL, track_id INTEGER NOT NULL,
           UNIQUE (playlist_id, track_id));",
    )
    .map_err(text)?;
    Ok(db)
}

pub fn roots(db: &Connection) -> Res<Vec<String>> {
    let mut q = db.prepare("SELECT path FROM roots ORDER BY path").map_err(text)?;
    let rows = q.query_map([], |r| r.get(0)).map_err(text)?;
    rows.collect::<Result<_, _>>().map_err(text)
}

pub fn add_root(db: &Connection, path: &str) -> Res<()> {
    db.execute("INSERT OR IGNORE INTO roots VALUES (?1)", [path]).map_err(text)?;
    Ok(())
}

/// Forgets a folder. Its tracks are hidden, history and likes stay for a later return.
pub fn remove_root(db: &Connection, path: &str) -> Res<()> {
    db.execute("DELETE FROM roots WHERE path = ?1", [path]).map_err(text)?;
    let left = roots(db)?;
    for (id, file) in paths(db)? {
        if !left.iter().any(|r| Path::new(&file).starts_with(r)) {
            db.execute("UPDATE tracks SET missing = 1 WHERE id = ?1", [id]).map_err(text)?;
        }
    }
    Ok(())
}

fn paths(db: &Connection) -> Res<Vec<(i64, String)>> {
    let mut q = db.prepare("SELECT id, path FROM tracks WHERE missing = 0").map_err(text)?;
    let rows = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(text)?;
    rows.collect::<Result<_, _>>().map_err(text)
}

pub fn tracks(db: &Connection) -> Res<Vec<Track>> {
    let mut q = db
        .prepare(
            "SELECT id, title, artist, album, genre, year, track_no, duration_ms, liked, added
             FROM tracks WHERE missing = 0 ORDER BY artist, album, track_no, title",
        )
        .map_err(text)?;
    let rows = q
        .query_map([], |r| {
            Ok(Track {
                id: r.get(0)?,
                title: r.get(1)?,
                artist: r.get(2)?,
                album: r.get(3)?,
                genre: r.get(4)?,
                year: r.get(5)?,
                track_no: r.get(6)?,
                duration_ms: r.get(7)?,
                liked: r.get(8)?,
                added: r.get(9)?,
            })
        })
        .map_err(text)?;
    rows.collect::<Result<_, _>>().map_err(text)
}

pub fn plays(db: &Connection) -> Res<Vec<Play>> {
    let mut q = db
        .prepare("SELECT track_id, at, ratio, skipped FROM plays ORDER BY id DESC LIMIT 20000")
        .map_err(text)?;
    let rows = q
        .query_map([], |r| Ok(Play { track: r.get(0)?, at: r.get(1)?, ratio: r.get(2)?, skipped: r.get(3)? }))
        .map_err(text)?;
    rows.collect::<Result<_, _>>().map_err(text)
}

pub fn add_play(db: &Connection, track: i64, ratio: f64, skipped: bool) -> Res<()> {
    db.execute(
        "INSERT INTO plays (track_id, at, ratio, skipped) VALUES (?1, ?2, ?3, ?4)",
        params![track, now(), ratio, skipped],
    )
    .map_err(text)?;
    Ok(())
}

pub fn like(db: &Connection, id: i64, liked: bool) -> Res<()> {
    db.execute("UPDATE tracks SET liked = ?2 WHERE id = ?1", params![id, liked]).map_err(text)?;
    Ok(())
}

#[derive(Serialize)]
pub struct Playlist {
    id: i64,
    name: String,
    tracks: Vec<i64>,
}

pub fn playlists(db: &Connection) -> Res<Vec<Playlist>> {
    let mut q = db.prepare("SELECT id, name FROM playlists ORDER BY id").map_err(text)?;
    let rows = q.query_map([], |r| Ok(Playlist { id: r.get(0)?, name: r.get(1)?, tracks: Vec::new() })).map_err(text)?;
    let mut lists = rows.collect::<Result<Vec<_>, _>>().map_err(text)?;
    // Hidden tracks keep their place, so a returning folder restores the playlist.
    let mut q = db
        .prepare(
            "SELECT p.track_id FROM playlist_tracks p JOIN tracks t ON t.id = p.track_id
             WHERE p.playlist_id = ?1 AND t.missing = 0 ORDER BY p.position",
        )
        .map_err(text)?;
    for list in &mut lists {
        let ids = q.query_map([list.id], |r| r.get(0)).map_err(text)?;
        list.tracks = ids.collect::<Result<_, _>>().map_err(text)?;
    }
    Ok(lists)
}

fn playlist_name(name: &str) -> Res<&str> {
    let name = name.trim();
    if name.is_empty() { Err("Напиши название плейлиста".into()) } else { Ok(name) }
}

pub fn create_playlist(db: &Connection, name: &str) -> Res<i64> {
    db.execute("INSERT INTO playlists (name) VALUES (?1)", [playlist_name(name)?]).map_err(text)?;
    Ok(db.last_insert_rowid())
}

pub fn rename_playlist(db: &Connection, id: i64, name: &str) -> Res<()> {
    db.execute("UPDATE playlists SET name = ?2 WHERE id = ?1", params![id, playlist_name(name)?]).map_err(text)?;
    Ok(())
}

pub fn delete_playlist(db: &mut Connection, id: i64) -> Res<()> {
    let tx = db.transaction().map_err(text)?;
    tx.execute("DELETE FROM playlist_tracks WHERE playlist_id = ?1", [id]).map_err(text)?;
    tx.execute("DELETE FROM playlists WHERE id = ?1", [id]).map_err(text)?;
    tx.commit().map_err(text)
}

/// Returns false when the track is already there.
pub fn add_to_playlist(db: &Connection, id: i64, track: i64) -> Res<bool> {
    let added = db
        .execute("INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id) VALUES (?1, ?2)", [id, track])
        .map_err(text)?;
    Ok(added > 0)
}

pub fn remove_from_playlist(db: &Connection, id: i64, track: i64) -> Res<()> {
    db.execute("DELETE FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2", [id, track]).map_err(text)?;
    Ok(())
}

/// The user's own words for a track: a .lrc or .txt file next to it, or the tag.
pub fn lyrics(path: &Path) -> Option<String> {
    let beside = ["lrc", "txt"].iter().find_map(|ext| fs::read(path.with_extension(ext)).ok()).map(decode);
    let found = beside.or_else(|| {
        let file = lofty::read_from_path(path).ok()?;
        let words = file.tags().iter().find_map(|t| t.get_string(&ItemKey::Lyrics))?;
        Some(words.to_string())
    })?;
    Some(found.trim().to_string()).filter(|s| !s.is_empty())
}

/// UTF-8 or UTF-16 with a mark, otherwise the old Russian Windows encoding.
fn decode(bytes: Vec<u8>) -> String {
    if let Some((encoding, _)) = encoding_rs::Encoding::for_bom(&bytes) {
        return encoding.decode(&bytes).0.into_owned();
    }
    String::from_utf8(bytes).unwrap_or_else(|e| encoding_rs::WINDOWS_1251.decode(e.as_bytes()).0.into_owned())
}

/// Path, title and length of one track.
pub fn file(db: &Connection, id: i64) -> Res<Option<(PathBuf, String, i64)>> {
    db.query_row("SELECT path, title, duration_ms FROM tracks WHERE id = ?1", [id], |r| {
        Ok((PathBuf::from(r.get::<_, String>(0)?), r.get(1)?, r.get(2)?))
    })
    .optional()
    .map_err(text)
}

/// Falls back to "Artist - Title" from the file name when tags are missing.
fn read_tags(path: &Path) -> Track {
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let (artist, title) = match stem.split_once(" - ") {
        Some((a, t)) => (a.trim().to_string(), t.trim().to_string()),
        None => (String::new(), stem.clone()),
    };
    let mut out = Track { title, artist, ..Default::default() };
    let Ok(file) = lofty::read_from_path(path) else { return out };
    out.duration_ms = file.properties().duration().as_millis() as i64;
    let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) else { return out };
    let clean = |v: Option<std::borrow::Cow<str>>| v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if let Some(v) = clean(tag.title()) {
        out.title = v;
    }
    if let Some(v) = clean(tag.artist()) {
        out.artist = v;
    }
    out.album = clean(tag.album()).unwrap_or_default();
    out.genre = clean(tag.genre()).unwrap_or_default();
    out.year = tag.year().unwrap_or(0) as i64;
    out.track_no = (tag.disk().unwrap_or(1).max(1) as i64 - 1) * 1000 + tag.track().unwrap_or(0) as i64;
    out
}

/// Reads new and changed files, hides vanished ones. An unreachable folder,
/// such as an unplugged drive, is left alone.
pub fn scan(db: &mut Connection, progress: impl Fn(usize, usize)) -> Res<()> {
    let mut files = Vec::new();
    let mut reachable = Vec::new();
    for root in roots(db)? {
        if fs::read_dir(&root).is_err() {
            continue;
        }
        for entry in WalkDir::new(&root).into_iter().filter_map(Result::ok) {
            let ext = entry.path().extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
            if entry.file_type().is_file() && EXTENSIONS.contains(&ext.as_str()) {
                files.push(entry.into_path());
            }
        }
        reachable.push(root);
    }
    let total = files.len();
    let mut seen = HashSet::new();
    for (chunk_no, chunk) in files.chunks(50).enumerate() {
        progress(chunk_no * 50, total);
        let tx = db.transaction().map_err(text)?;
        for path in chunk {
            let Ok(meta) = fs::metadata(path) else { continue };
            let name = path.to_string_lossy().into_owned();
            let size = meta.len() as i64;
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs() as i64);
            let same = tx
                .execute(
                    "UPDATE tracks SET missing = 0 WHERE path = ?1 AND modified = ?2 AND size = ?3",
                    params![name, modified, size],
                )
                .map_err(text)?;
            if same == 0 {
                let t = read_tags(path);
                tx.execute(
                    "INSERT INTO tracks (path, title, artist, album, genre, year, track_no, duration_ms, modified, size, added)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                     ON CONFLICT(path) DO UPDATE SET title = ?2, artist = ?3, album = ?4, genre = ?5, year = ?6,
                       track_no = ?7, duration_ms = ?8, modified = ?9, size = ?10, missing = 0",
                    params![name, t.title, t.artist, t.album, t.genre, t.year, t.track_no, t.duration_ms, modified, size, now()],
                )
                .map_err(text)?;
            }
            seen.insert(name);
        }
        tx.commit().map_err(text)?;
    }
    for (id, path) in paths(db)? {
        if !seen.contains(&path) && reachable.iter().any(|r| Path::new(&path).starts_with(r)) {
            db.execute("UPDATE tracks SET missing = 1 WHERE id = ?1", [id]).map_err(text)?;
        }
    }
    progress(total, total);
    Ok(())
}

fn cover_source(path: &Path) -> Option<Vec<u8>> {
    if let Ok(file) = lofty::read_from_path(path) {
        for tag in file.tags() {
            let pics = tag.pictures();
            if let Some(p) = pics.iter().find(|p| p.pic_type() == PictureType::CoverFront).or(pics.first()) {
                return Some(p.data().to_vec());
            }
        }
    }
    let dir = path.parent()?;
    ["cover.jpg", "folder.jpg", "front.jpg", "cover.png", "folder.png"].iter().find_map(|n| fs::read(dir.join(n)).ok())
}

/// A JPEG no larger than `size`, kept on disk so big artwork is decoded only once.
pub fn cover(path: &Path, id: i64, size: u32, cache: &Path) -> Option<Vec<u8>> {
    let modified = fs::metadata(path).ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_secs();
    let cached = cache.join(format!("{id}-{modified}-{size}.jpg"));
    if let Ok(bytes) = fs::read(&cached) {
        return Some(bytes);
    }
    let picture = image::load_from_memory(&cover_source(path)?).ok()?;
    let small = if picture.width().max(picture.height()) > size { picture.thumbnail(size, size) } else { picture };
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 86).encode_image(&small.to_rgb8()).ok()?;
    let _ = fs::create_dir_all(cache).and_then(|_| fs::write(&cached, &bytes));
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav(path: &Path, seconds: u32) {
        let data = 8000 * 2 * seconds;
        let mut b = Vec::new();
        b.extend(b"RIFF");
        b.extend((36 + data).to_le_bytes());
        b.extend(b"WAVEfmt ");
        b.extend(16u32.to_le_bytes());
        b.extend([1, 0, 1, 0]);
        b.extend(8000u32.to_le_bytes());
        b.extend(16000u32.to_le_bytes());
        b.extend([2, 0, 16, 0]);
        b.extend(b"data");
        b.extend(data.to_le_bytes());
        b.resize(44 + data as usize, 0);
        fs::write(path, b).unwrap();
    }

    #[test]
    fn playlists_keep_order_and_ignore_repeats() {
        let mut db = open(Path::new(":memory:")).unwrap();
        for id in 1..=3 {
            db.execute(
                "INSERT INTO tracks (id, path, title, artist, album, genre, year, track_no, duration_ms, modified, size, added)
                 VALUES (?1, ?1, '', '', '', '', 0, 0, 1, 0, 0, 0)",
                [id],
            )
            .unwrap();
        }
        assert!(create_playlist(&db, "  ").is_err());
        let id = create_playlist(&db, " Дорога ").unwrap();
        assert!(add_to_playlist(&db, id, 3).unwrap());
        assert!(add_to_playlist(&db, id, 1).unwrap());
        assert!(!add_to_playlist(&db, id, 3).unwrap());
        add_to_playlist(&db, id, 2).unwrap();
        remove_from_playlist(&db, id, 1).unwrap();
        db.execute("UPDATE tracks SET missing = 1 WHERE id = 2", []).unwrap();
        let lists = playlists(&db).unwrap();
        assert_eq!((lists[0].name.as_str(), &lists[0].tracks), ("Дорога", &vec![3]));
        db.execute("UPDATE tracks SET missing = 0", []).unwrap();
        assert_eq!(playlists(&db).unwrap()[0].tracks, [3, 2]);
        delete_playlist(&mut db, id).unwrap();
        assert!(playlists(&db).unwrap().is_empty());
        assert_eq!(tracks(&db).unwrap().len(), 3);
    }

    #[test]
    fn lyrics_are_read_in_old_and_new_encodings() {
        let dir = std::env::temp_dir().join(format!("krabplay-words-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let song = dir.join("a.mp3");
        assert_eq!(lyrics(&song), None);
        fs::write(dir.join("a.txt"), encoding_rs::WINDOWS_1251.encode("Проверка").0).unwrap();
        assert_eq!(lyrics(&song).as_deref(), Some("Проверка"));
        fs::write(dir.join("a.lrc"), "[00:01.00]Раз\n").unwrap();
        assert_eq!(lyrics(&song).as_deref(), Some("[00:01.00]Раз"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn scan_adds_hides_and_restores_without_losing_likes() {
        let dir = std::env::temp_dir().join(format!("krabplay-test-{}", std::process::id()));
        let music = dir.join("music");
        fs::create_dir_all(&music).unwrap();
        wav(&music.join("Кто-то - Песня.wav"), 2);
        wav(&music.join("Untitled.wav"), 1);
        fs::write(music.join("notes.txt"), "x").unwrap();
        fs::write(music.join("broken.mp3"), "not audio").unwrap();

        let mut db = open(&dir.join("t.db")).unwrap();
        let root = music.to_string_lossy().into_owned();
        add_root(&db, &root).unwrap();
        scan(&mut db, |_, _| {}).unwrap();
        let all = tracks(&db).unwrap();
        assert_eq!(all.len(), 3);
        let song = all.iter().find(|t| t.title == "Песня").unwrap();
        assert_eq!((song.artist.as_str(), song.duration_ms), ("Кто-то", 2000));

        like(&db, song.id, true).unwrap();
        fs::rename(&music, dir.join("away")).unwrap();
        scan(&mut db, |_, _| {}).unwrap();
        assert_eq!(tracks(&db).unwrap().len(), 3, "an unreachable folder keeps its tracks");
        fs::rename(dir.join("away"), &music).unwrap();

        fs::remove_file(music.join("Untitled.wav")).unwrap();
        scan(&mut db, |_, _| {}).unwrap();
        assert_eq!(tracks(&db).unwrap().len(), 2);

        remove_root(&db, &root).unwrap();
        assert!(tracks(&db).unwrap().is_empty());
        assert!(music.join("Кто-то - Песня.wav").exists(), "files are never touched");
        add_root(&db, &root).unwrap();
        scan(&mut db, |_, _| {}).unwrap();
        assert!(tracks(&db).unwrap().iter().any(|t| t.id == song.id && t.liked));
        drop(db);
        fs::remove_dir_all(dir).unwrap();
    }
}
