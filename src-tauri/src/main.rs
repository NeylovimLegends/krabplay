#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod library;
mod local;
mod player;
mod recommend;
mod spotify;

use tauri::Manager;

fn main() {
    let mut builder = tauri::Builder::default();
    // Two windows would fight over playback, so a second start shows the first.
    // A separate library is a separate copy and may run alongside.
    if std::env::var_os("KRABPLAY_DATA_DIR").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    }
    builder
        .manage(spotify::Spotify::default())
        .setup(|app| {
            spotify::move_old_sign_in();
            Ok(local::setup(app.handle())?)
        })
        .register_asynchronous_uri_scheme_protocol("cover", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || responder.respond(local::cover(&app, &request)));
        })
        .invoke_handler(tauri::generate_handler![
            spotify::account,
            spotify::login,
            spotify::logout,
            spotify::api,
            spotify::playback_token,
            spotify::can_edit,
            spotify::open_link,
            local::local_library,
            local::local_feed,
            local::local_add_folder,
            local::local_remove_folder,
            local::local_scan,
            local::local_like,
            local::local_playlist_create,
            local::local_playlist_rename,
            local::local_playlist_delete,
            local::local_playlist_add,
            local::local_playlist_remove,
            local::local_lyrics,
            local::local_play,
            local::local_control
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Krabplay");
}
