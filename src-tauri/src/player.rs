//! Local playback on its own thread: queue, shuffle, repeat, history and
//! endless continuation keep working while the window is minimised.

use crate::{
    library::{self, Res},
    recommend,
};
use rand::seq::SliceRandom;
use rodio::{Decoder, OutputStream, OutputStreamBuilder, Sink};
use rusqlite::Connection;
use serde::Serialize;
use std::{
    collections::HashSet,
    fs::File,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{Receiver, RecvTimeoutError},
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

pub enum Cmd {
    Play { ids: Vec<i64>, index: usize },
    Toggle,
    Pause,
    Next,
    Previous,
    Seek(u64),
    Volume(f32),
    Shuffle(bool),
    Repeat(String),
    /// Plays after the current track and anything queued before it.
    Enqueue(i64),
    /// Skips ahead to a track shown in the queue, counted from the next one.
    Jump(usize),
    /// Whether to continue with similar music when the queue ends.
    Autoplay(bool),
    Report,
}

#[derive(Serialize, Clone)]
struct State<'a> {
    id: Option<i64>,
    playing: bool,
    position_ms: u64,
    shuffle: bool,
    repeat: &'a str,
    volume: f32,
    next: &'a [i64],
}

struct Player {
    app: AppHandle,
    db: Connection,
    stream: Option<OutputStream>,
    sink: Option<Sink>,
    broken: Arc<AtomicBool>,
    queue: Vec<i64>,
    original: Vec<i64>,
    index: usize,
    playing: bool,
    position: Duration,
    duration_ms: i64,
    heard: Duration,
    shuffle: bool,
    repeat: String,
    volume: f32,
    queued: usize,
    autoplay: bool,
}

pub fn run(app: AppHandle, db: Connection, commands: Receiver<Cmd>) {
    let mut p = Player {
        app,
        db,
        stream: None,
        sink: None,
        broken: Arc::default(),
        queue: Vec::new(),
        original: Vec::new(),
        index: 0,
        playing: false,
        position: Duration::ZERO,
        duration_ms: 0,
        heard: Duration::ZERO,
        shuffle: false,
        repeat: "off".into(),
        volume: 0.7,
        queued: 0,
        autoplay: true,
    };
    let mut tick = Instant::now();
    let mut reported = Instant::now();
    let mut paused_at = Instant::now();
    loop {
        let wait = if p.playing { 200 } else { 5000 };
        let command = match commands.recv_timeout(Duration::from_millis(wait)) {
            Ok(c) => Some(c),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => return,
        };
        if p.playing {
            p.heard += tick.elapsed();
            paused_at = Instant::now();
            if let Some(s) = &p.sink {
                p.position = s.get_pos();
            }
        }
        tick = Instant::now();
        let acted = command.is_some();
        if let Some(c) = command {
            p.handle(c);
        }
        if p.playing && p.broken.swap(false, Ordering::Relaxed) {
            p.release(); // the output device went away: move to the new default one
            if let Err(e) = p.load(true) {
                p.playing = false;
                p.error(&e);
            }
        } else if p.playing && p.sink.as_ref().is_some_and(Sink::empty) {
            p.leave(false);
            p.advance(false);
            p.report();
        }
        // A paused output stream still costs CPU, so it is closed after a while.
        if !p.playing && p.stream.is_some() && paused_at.elapsed() > Duration::from_secs(20) {
            p.release();
        }
        if acted || (p.playing && reported.elapsed() > Duration::from_secs(1)) {
            p.report();
            reported = Instant::now();
        }
    }
}

impl Player {
    fn handle(&mut self, c: Cmd) {
        match c {
            Cmd::Play { ids, index } => {
                if ids.is_empty() {
                    return;
                }
                self.leave(true);
                self.index = index.min(ids.len() - 1);
                self.queued = 0;
                self.original = ids.clone();
                self.queue = ids;
                if self.shuffle {
                    self.mix();
                }
                self.start();
            }
            Cmd::Toggle if self.playing => self.pause(),
            Cmd::Toggle => self.resume(),
            Cmd::Pause => self.pause(),
            Cmd::Next => {
                self.leave(true);
                self.advance(true);
            }
            Cmd::Previous => {
                if self.position < Duration::from_secs(3) && self.index > 0 {
                    self.leave(true);
                    self.index -= 1;
                }
                self.start();
            }
            Cmd::Seek(ms) => self.seek(Duration::from_millis(ms)),
            Cmd::Volume(v) => {
                self.volume = v.clamp(0.0, 1.0);
                if let Some(s) = &self.sink {
                    s.set_volume(self.gain());
                }
            }
            Cmd::Shuffle(on) => {
                self.shuffle = on;
                if on {
                    self.mix();
                } else if let Some(&id) = self.queue.get(self.index) {
                    self.queue = self.original.clone();
                    self.index = self.queue.iter().position(|&q| q == id).unwrap_or(0);
                }
            }
            Cmd::Repeat(mode) => self.repeat = mode,
            Cmd::Autoplay(on) => self.autoplay = on,
            Cmd::Enqueue(id) => {
                self.original.push(id);
                if self.queue.is_empty() {
                    self.queue.push(id);
                    self.index = 0;
                    self.start();
                } else {
                    let place = (self.index + 1 + self.queued).min(self.queue.len());
                    self.queue.insert(place, id);
                    self.queued += 1;
                }
            }
            Cmd::Jump(ahead) => {
                let to = self.index + 1 + ahead;
                if to < self.queue.len() {
                    self.leave(true);
                    self.queued = self.queued.saturating_sub(ahead + 1);
                    self.index = to;
                    self.start();
                }
            }
            Cmd::Report => {}
        }
    }

    /// Loudness is heard on a curve, so the slider is squared.
    fn gain(&self) -> f32 {
        self.volume * self.volume
    }

    fn mix(&mut self) {
        if let Some(&id) = self.queue.get(self.index) {
            self.queue.remove(self.index);
            self.queue.shuffle(&mut rand::thread_rng());
            self.queue.insert(0, id);
            self.index = 0;
        }
    }

    fn release(&mut self) {
        self.sink = None;
        self.stream = None;
    }

    fn open_stream(&mut self) -> Res<()> {
        if self.stream.is_none() {
            let broken = self.broken.clone();
            let mut stream = OutputStreamBuilder::from_default_device()
                .map_err(|_| "Не нашёл, куда выводить звук. Проверь колонки или наушники")?
                .with_error_callback(move |_| broken.store(true, Ordering::Relaxed))
                .open_stream()
                .map_err(|e| format!("Не удалось открыть звук: {e}"))?;
            stream.log_on_drop(false);
            self.stream = Some(stream);
        }
        Ok(())
    }

    /// Opens the current track at `self.position`.
    fn load(&mut self, play: bool) -> Res<()> {
        let id = *self.queue.get(self.index).ok_or("Очередь пуста")?;
        let (path, title, duration) = library::file(&self.db, id)?.ok_or("Трек не найден")?;
        self.duration_ms = duration;
        self.open_stream()?;
        let file = File::open(&path).map_err(|_| format!("Файл не открылся: {title}"))?;
        let source = Decoder::try_from(file).map_err(|_| format!("Этот файл не читается: {title}"))?;
        let sink = Sink::connect_new(self.stream.as_ref().unwrap().mixer());
        sink.set_volume(self.gain());
        sink.pause();
        sink.append(source);
        if !self.position.is_zero() && sink.try_seek(self.position).is_err() {
            self.position = Duration::ZERO;
        }
        if play {
            sink.play();
        }
        self.sink = Some(sink);
        self.playing = play;
        Ok(())
    }

    /// Plays the current track, stepping over files that cannot be played.
    fn start(&mut self) {
        for _ in 0..self.queue.len() {
            self.position = Duration::ZERO;
            self.heard = Duration::ZERO;
            match self.load(true) {
                Ok(()) => return,
                Err(e) => self.error(&e),
            }
            if self.stream.is_none() || self.index + 1 >= self.queue.len() {
                break;
            }
            self.index += 1;
        }
        self.playing = false;
        self.sink = None;
    }

    fn pause(&mut self) {
        self.playing = false;
        if let Some(s) = &self.sink {
            s.pause();
        }
    }

    fn resume(&mut self) {
        if let Some(s) = self.sink.as_ref().filter(|s| !s.empty()) {
            s.play();
            self.playing = true;
        } else if !self.queue.is_empty() {
            if let Err(e) = self.load(true) {
                self.error(&e);
            }
        }
    }

    fn seek(&mut self, to: Duration) {
        let end = Duration::from_millis(self.duration_ms.max(0) as u64);
        self.position = if end.is_zero() { to } else { to.min(end) };
        let done = self.sink.as_ref().is_some_and(|s| s.try_seek(self.position).is_ok());
        if !done && !self.queue.is_empty() {
            if let Err(e) = self.load(self.playing) {
                self.error(&e);
            }
        }
    }

    /// Records how much of the current track was heard.
    fn leave(&mut self, by_user: bool) {
        let heard = std::mem::take(&mut self.heard);
        let Some(&id) = self.queue.get(self.index) else { return };
        if heard < Duration::from_secs(1) {
            return;
        }
        let ratio = if self.duration_ms > 0 { (heard.as_millis() as f64 / self.duration_ms as f64).min(1.0) } else { 1.0 };
        if let Err(e) = library::add_play(&self.db, id, ratio, by_user && ratio < 0.3) {
            self.error(&e);
        }
    }

    fn advance(&mut self, by_user: bool) {
        if self.repeat == "track" && !by_user {
            return self.start();
        }
        if self.index + 1 < self.queue.len() {
            self.index += 1;
            self.queued = self.queued.saturating_sub(1);
        } else if self.repeat == "context" {
            self.index = 0;
        } else {
            let more = if self.autoplay { self.continuation() } else { Vec::new() };
            if more.is_empty() {
                return self.pause();
            }
            self.index = self.queue.len();
            self.original.extend(&more);
            self.queue.extend(more);
        }
        self.start();
    }

    fn continuation(&self) -> Vec<i64> {
        let Some(&seed) = self.queue.get(self.index) else { return Vec::new() };
        let (Ok(tracks), Ok(plays)) = (library::tracks(&self.db), library::plays(&self.db)) else { return Vec::new() };
        let recent = self.queue.len().saturating_sub(tracks.len() / 2);
        let exclude: HashSet<i64> = self.queue[recent..].iter().copied().chain([seed]).collect();
        recommend::continue_from(&tracks, &plays, library::now(), seed, &exclude, 10)
    }

    fn error(&self, message: &str) {
        let _ = self.app.emit("local-error", message);
    }

    fn report(&self) {
        let next = self.queue.get(self.index + 1..).unwrap_or(&[]);
        let state = State {
            id: self.queue.get(self.index).copied(),
            playing: self.playing,
            position_ms: self.position.as_millis() as u64,
            shuffle: self.shuffle,
            repeat: &self.repeat,
            volume: self.volume,
            next: &next[..next.len().min(20)],
        };
        let _ = self.app.emit("local-state", state);
    }
}
