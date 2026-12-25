//! The feed. Pure functions over the library and the listening history, so the
//! behaviour can be tested without files or a database.

use serde::Serialize;
use std::collections::{HashMap, HashSet};

const DAY: i64 = 86_400;
const HALF_LIFE_DAYS: f64 = 30.0;

#[derive(Clone, Debug, Default, Serialize)]
pub struct Track {
    pub id: i64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub genre: String,
    pub year: i64,
    pub track_no: i64,
    pub duration_ms: i64,
    pub liked: bool,
    pub added: i64,
}

#[derive(Clone, Debug)]
pub struct Play {
    pub track: i64,
    pub at: i64,
    /// Share of the track that was heard, 0 to 1.
    pub ratio: f64,
    pub skipped: bool,
}

#[derive(Serialize, Debug)]
pub struct Item {
    pub id: i64,
    pub reason: String,
}

#[derive(Serialize, Debug)]
pub struct Section {
    pub title: String,
    pub items: Vec<Item>,
}

fn key(s: &str) -> String {
    s.trim().to_lowercase()
}

fn genres(s: &str) -> impl Iterator<Item = String> + '_ {
    s.split([';', ',', '/']).map(key).filter(|g| !g.is_empty())
}

/// Squeezes any sum into -1..1, so one obsession cannot drown everything else.
fn squash(x: f64) -> f64 {
    x / (1.0 + x.abs())
}

/// A stable number in 0..1 per track and day: the feed changes daily, not on every visit.
fn jitter(id: i64, day: i64) -> f64 {
    let mut z = (id as u64) ^ (day as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
}

pub struct Taste {
    artist: HashMap<String, f64>,
    genre: HashMap<String, f64>,
    track: HashMap<i64, f64>,
    last: HashMap<i64, i64>,
    now: i64,
}

impl Taste {
    pub fn new(tracks: &[Track], plays: &[Play], now: i64) -> Self {
        let by_id: HashMap<i64, &Track> = tracks.iter().map(|t| (t.id, t)).collect();
        let mut taste = Taste {
            artist: HashMap::new(),
            genre: HashMap::new(),
            track: HashMap::new(),
            last: HashMap::new(),
            now,
        };
        for p in plays {
            let Some(t) = by_id.get(&p.track) else { continue };
            let age = (now - p.at).max(0) as f64 / DAY as f64;
            let weight = 0.5f64.powf(age / HALF_LIFE_DAYS) * if p.skipped { -0.7 } else { p.ratio };
            *taste.track.entry(t.id).or_default() += weight;
            let artist = key(&t.artist);
            if !artist.is_empty() {
                *taste.artist.entry(artist).or_default() += weight;
            }
            for g in genres(&t.genre) {
                *taste.genre.entry(g).or_default() += weight;
            }
            let last = taste.last.entry(t.id).or_default();
            *last = (*last).max(p.at);
        }
        taste
    }

    fn artist(&self, t: &Track) -> f64 {
        squash(self.artist.get(&key(&t.artist)).copied().unwrap_or(0.0))
    }

    fn genre(&self, t: &Track) -> f64 {
        genres(&t.genre)
            .filter_map(|g| self.genre.get(&g))
            .copied()
            .reduce(f64::max)
            .map_or(0.0, squash)
    }

    fn own(&self, t: &Track) -> f64 {
        squash(self.track.get(&t.id).copied().unwrap_or(0.0))
    }

    /// Score and the honest main reason behind it.
    fn score(&self, t: &Track) -> (f64, String) {
        let last = self.last.get(&t.id).copied();
        let fresh = last.is_none();
        let recent = match last.map(|at| self.now - at) {
            Some(s) if s < DAY => -1.2,
            Some(s) if s < 3 * DAY => -0.5,
            _ => 0.0,
        };
        let (artist, genre, own) = (self.artist(t), self.genre(t), self.own(t));
        let parts = [
            (0.9 * artist, format!("Часто слушаешь: {}", t.artist)),
            (0.6 * genre, format!("Твой жанр: {}", t.genre)),
            (0.8 * own, "Ты это дослушиваешь".to_string()),
            (if t.liked { 0.5 } else { 0.0 }, "Ты это лайкнул".to_string()),
            (if fresh { 0.25 } else { 0.0 }, "Ещё не слушал".to_string()),
            (if self.now - t.added < 14 * DAY { 0.15 } else { 0.0 }, "Недавно добавлено".to_string()),
        ];
        let total = parts.iter().map(|p| p.0).sum::<f64>() + recent + 0.35 * jitter(t.id, self.now / DAY);
        let best = parts.into_iter().max_by(|a, b| a.0.total_cmp(&b.0)).unwrap();
        (total, if best.0 > 0.0 { best.1 } else { "Для разнообразия".into() })
    }
}

/// Takes the best tracks one by one, lowering an artist's chances after each pick.
fn pick(mut pool: Vec<(&Track, f64, String)>, count: usize) -> Vec<Item> {
    pool.sort_by(|a, b| b.1.total_cmp(&a.1));
    let mut used: HashMap<String, f64> = HashMap::new();
    let mut out = Vec::new();
    while out.len() < count && !pool.is_empty() {
        let value = |(t, s, _): &(&Track, f64, String)| {
            s - 0.4 * used.get(&key(&t.artist)).copied().unwrap_or(0.0)
        };
        let best = (0..pool.len())
            .max_by(|&a, &b| value(&pool[a]).total_cmp(&value(&pool[b])).then(b.cmp(&a)))
            .unwrap();
        let (t, _, reason) = pool.remove(best);
        if !t.artist.trim().is_empty() {
            *used.entry(key(&t.artist)).or_default() += 1.0;
        }
        out.push(Item { id: t.id, reason });
    }
    out
}

pub fn feed(tracks: &[Track], plays: &[Play], now: i64) -> Vec<Section> {
    let taste = Taste::new(tracks, plays, now);
    let scored = |keep: &dyn Fn(&Track) -> bool| -> Vec<(&Track, f64, String)> {
        tracks
            .iter()
            .filter(|t| t.duration_ms > 0 && keep(t)) // no length means the file could not be read
            .map(|t| {
                let (score, reason) = taste.score(t);
                (t, score, reason)
            })
            .collect()
    };
    let mut sections = vec![Section { title: "Для тебя".into(), items: pick(scored(&|_| true), 30) }];

    let seed = plays
        .iter()
        .filter(|p| !p.skipped && p.ratio > 0.6)
        .max_by_key(|p| p.at)
        .and_then(|p| tracks.iter().find(|t| t.id == p.track));
    if let Some(seed) = seed {
        let items = similar_items(tracks, &taste, seed, &HashSet::from([seed.id]), 12, true);
        sections.push(Section { title: format!("Похоже на «{}»", seed.title), items });
    }
    let forgotten = |t: &Track| {
        (t.liked || taste.own(t) > 0.0) && taste.last.get(&t.id).is_some_and(|at| now - at > 14 * DAY)
    };
    sections.push(Section { title: "Давно не включал".into(), items: pick(scored(&forgotten), 12) });
    if !plays.is_empty() {
        let unheard = |t: &Track| !taste.last.contains_key(&t.id);
        sections.push(Section { title: "Ещё не слушал".into(), items: pick(scored(&unheard), 12) });
    }
    sections.retain(|s| !s.items.is_empty());
    sections
}

fn similar_items(
    tracks: &[Track],
    taste: &Taste,
    seed: &Track,
    exclude: &HashSet<i64>,
    count: usize,
    related_only: bool,
) -> Vec<Item> {
    let seed_genres: HashSet<String> = genres(&seed.genre).collect();
    let seed_artist = key(&seed.artist);
    let pool = tracks
        .iter()
        .filter(|t| t.duration_ms > 0 && !exclude.contains(&t.id))
        .filter_map(|t| {
            let artist = !seed_artist.is_empty() && key(&t.artist) == seed_artist;
            let genre = genres(&t.genre).any(|g| seed_genres.contains(&g));
            if related_only && !artist && !genre {
                return None;
            }
            let era = seed.year > 0 && t.year > 0 && (seed.year - t.year).abs() <= 5;
            let bonus = if artist { 0.7 } else { 0.0 } + if genre { 1.0 } else { 0.0 } + if era { 0.2 } else { 0.0 };
            let reason = match (artist, genre) {
                (true, _) => format!("Тоже {}", t.artist),
                (_, true) => format!("Тот же жанр: {}", t.genre),
                _ => taste.score(t).1,
            };
            Some((t, taste.score(t).0 + bonus, reason))
        })
        .collect();
    pick(pool, count)
}

/// What to play once the queue has run out.
pub fn continue_from(tracks: &[Track], plays: &[Play], now: i64, seed: i64, exclude: &HashSet<i64>, count: usize) -> Vec<i64> {
    let Some(seed) = tracks.iter().find(|t| t.id == seed) else { return Vec::new() };
    let taste = Taste::new(tracks, plays, now);
    similar_items(tracks, &taste, seed, exclude, count, false).into_iter().map(|i| i.id).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 20_000 * DAY;

    fn track(id: i64, artist: &str, genre: &str) -> Track {
        Track { id, title: format!("t{id}"), artist: artist.into(), genre: genre.into(), duration_ms: 200_000, ..Default::default() }
    }
    fn play(track: i64, days_ago: i64, skipped: bool) -> Play {
        Play { track, at: NOW - days_ago * DAY, ratio: if skipped { 0.1 } else { 1.0 }, skipped }
    }
    fn library() -> Vec<Track> {
        (0..40).map(|i| track(i, &format!("a{}", i % 8), ["rock", "jazz"][(i % 2) as usize])).collect()
    }

    #[test]
    fn works_without_any_history() {
        let sections = feed(&library(), &[], NOW);
        assert_eq!(sections.len(), 1);
        assert_eq!(sections[0].items.len(), 30);
        assert!(feed(&[], &[], NOW).is_empty());
    }

    #[test]
    fn finished_music_rises_and_skipped_music_sinks() {
        let plays: Vec<Play> = (0..5).flat_map(|d| [play(0, 5 + d, false), play(1, 5 + d, true)]).collect();
        let tracks = library();
        let taste = Taste::new(&tracks, &plays, NOW);
        // Tracks 8 and 9 were never played: only their artist and genre are known.
        assert!(taste.score(&tracks[8]).0 > taste.score(&tracks[9]).0 + 0.5);
        assert_eq!(taste.score(&tracks[8]).1, "Часто слушаешь: a0");
    }

    #[test]
    fn just_played_is_not_offered_first() {
        let tracks = library();
        let sections = feed(&tracks, &[play(0, 0, false)], NOW);
        assert!(sections[0].items.iter().take(10).all(|i| i.id != 0));
        assert_eq!(sections[1].title, "Похоже на «t0»");
        assert!(sections[1].items.iter().all(|i| i.id != 0));
    }

    #[test]
    fn one_artist_does_not_take_over() {
        let plays: Vec<Play> = (0..10).map(|d| play(0, 4 + d, false)).collect();
        let sections = feed(&library(), &plays, NOW);
        let tracks = library();
        let same = sections[0].items.iter().take(10).filter(|i| tracks[i.id as usize].artist == "a0").count();
        assert!((1..=4).contains(&same), "{same} of 10 by one artist");
    }

    #[test]
    fn unreadable_files_are_never_offered() {
        let mut tracks = library();
        tracks[2].duration_ms = 0;
        assert!(feed(&tracks, &[], NOW)[0].items.iter().all(|i| i.id != 2));
        assert!(!continue_from(&tracks, &[], NOW, 0, &HashSet::new(), 40).contains(&2));
    }

    #[test]
    fn feed_is_stable_within_a_day() {
        let ids = |now| feed(&library(), &[], now)[0].items.iter().map(|i| i.id).collect::<Vec<_>>();
        assert_eq!(ids(NOW), ids(NOW + 3600));
        assert_ne!(ids(NOW), ids(NOW + DAY));
    }

    #[test]
    fn continuation_matches_genre_and_skips_the_queue() {
        let exclude = HashSet::from([0, 2, 4]);
        let next = continue_from(&library(), &[], NOW, 0, &exclude, 10);
        assert_eq!(next.len(), 10);
        assert!(next.iter().all(|id| id % 2 == 0 && !exclude.contains(id)));
    }
}
