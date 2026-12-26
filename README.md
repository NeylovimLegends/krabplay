# Krabplay

[Русский](README.ru.md)

A music player for Windows, written in Rust. Your own files and Spotify in one window.

![A playlist in Krabplay, demo data](docs/screenshot.png)

Not affiliated with or endorsed by Spotify AB.

## Features

**My files**, no account needed:

- mp3, flac, ogg, wav, m4a, aac and aiff from the folders you choose; files are only read
- your own playlists, favorites, albums, artists and search
- a "For you" mix based on what you finish and what you skip; the history stays on your computer
- carries on with similar tracks when the queue ends (can be turned off)
- lyrics from a `.lrc` or `.txt` file next to the track, or from its tag

**Spotify**, Premium required:

- plays right in the window through the official Web Playback SDK
- create and edit playlists, liked songs, albums, artists, search, queue
- your top music of the month, half a year and year

The interface is in English and Russian.

## Install

1. Download `krabplay.exe` from the [latest release](https://github.com/NeylovimLegends/krabplay/releases/latest).
2. Run it. There is no installer, and the file can stay in any folder.

The program has no paid code signature, so Windows may warn about an unknown publisher. The release lists the file's checksum, and you can also build the program yourself.

You need 64-bit Windows 10 or 11 and [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/), which is usually installed already.

## Connect Spotify

Spotify requires everyone to have their own developer app:

1. Create an app in the [dashboard](https://developer.spotify.com/dashboard) and tick Web API.
2. Add the Redirect URI `http://127.0.0.1:8898/callback`.
3. Paste the Client ID into Krabplay. The Client Secret is not needed, never share it.

You enter your password only on the Spotify website. The sign-in token is kept in Windows Credential Manager.

## Build

You need [Rust](https://rustup.rs), Visual Studio Build Tools with C++, and WebView2.

```
cd src-tauri
cargo test
cargo run --release
```

The interface also opens without the program: run any local web server in the `ui` folder to see it with demo data.

Set `KRABPLAY_DATA_DIR` to keep the library in another folder.

## Code

| File | What it does |
|---|---|
| `src-tauri/src/spotify.rs` | sign-in (PKCE) and Spotify requests |
| `src-tauri/src/library.rs` | folders, tags, covers, playlists, SQLite |
| `src-tauri/src/player.rs` | playback of your files and the queue |
| `src-tauri/src/recommend.rs` | the "For you" mix |
| `ui/` | the interface, no frameworks |
| `ui/en.js` | English texts |

To add a language, copy `ui/en.js`, translate it and connect it in `ui/i18n.js`.

## License

Code: [MIT](LICENSE). The Golos Text and Sofia Sans Extra Condensed fonts: SIL OFL 1.1, see `ui/fonts`.

Spotify allows its Web Playback SDK only in non-commercial projects unless it has agreed otherwise in writing.
