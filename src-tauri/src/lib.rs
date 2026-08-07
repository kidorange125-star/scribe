mod byo;
mod journal;
mod settings;
mod textio;

use journal::{Ack, Journal, Splice};
use serde::Serialize;
use settings::Settings;
use std::collections::HashMap;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Mutex;
use tauri::{Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

struct AppState {
    dir: PathBuf,
    journal_dir: PathBuf,
    journals: Mutex<HashMap<String, Journal>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Boot {
    settings: Settings,
    session: String,
    recovered: HashMap<String, String>,
    storage_dir: String,
    first_run: bool,
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[tauri::command]
fn boot(state: State<AppState>) -> Result<Boot, String> {
    let (settings, first_run) = settings::load_settings(&state.dir);
    let session = settings::load_session(&state.dir);

    let mut recovered = HashMap::new();
    for id in journal::known_ids(&state.journal_dir) {
        recovered.insert(id.clone(), journal::recover(&state.journal_dir, &id));
    }

    Ok(Boot {
        settings,
        session,
        recovered,
        storage_dir: state.dir.to_string_lossy().to_string(),
        first_run,
    })
}

#[tauri::command]
fn journal_append(
    state: State<AppState>,
    id: String,
    s: usize,
    d: usize,
    i: String,
) -> Result<Ack, String> {
    let mut map = state.journals.lock().map_err(err)?;
    let j = match map.get_mut(&id) {
        Some(j) => j,
        None => {
            let j = Journal::open(&state.journal_dir, &id).map_err(err)?;
            map.entry(id.clone()).or_insert(j)
        }
    };
    j.append(&Splice { s, d, i }).map_err(err)
}

#[tauri::command]
fn journal_needs_snapshot(state: State<AppState>, id: String) -> bool {
    state
        .journals
        .lock()
        .ok()
        .and_then(|m| m.get(&id).map(|j| j.should_snapshot()))
        .unwrap_or(false)
}

#[tauri::command]
fn journal_snapshot(state: State<AppState>, id: String, text: String) -> Result<(), String> {
    let mut map = state.journals.lock().map_err(err)?;
    let j = match map.get_mut(&id) {
        Some(j) => j,
        None => {
            let j = Journal::open(&state.journal_dir, &id).map_err(err)?;
            map.entry(id.clone()).or_insert(j)
        }
    };
    j.snapshot(&text).map_err(err)
}

#[tauri::command]
fn journal_discard(state: State<AppState>, id: String) -> Result<(), String> {
    let mut map = state.journals.lock().map_err(err)?;
    map.remove(&id);
    Journal::discard(&state.journal_dir, &id);
    Ok(())
}

#[tauri::command]
fn flush_all(state: State<AppState>) -> Result<(), String> {
    let mut map = state.journals.lock().map_err(err)?;
    for j in map.values_mut() {
        let _ = j.sync();
    }
    Ok(())
}

#[tauri::command]
fn session_save(state: State<AppState>, json: String) -> Result<(), String> {
    settings::save_session(&state.dir, &json).map_err(err)
}

#[tauri::command]
fn settings_save(state: State<AppState>, settings: Settings) -> Result<(), String> {
    settings::save_settings(&state.dir, &settings).map_err(err)
}

#[tauri::command]
fn open_file(path: String) -> Result<textio::TextFile, String> {
    textio::read_text_file(std::path::Path::new(&path)).map_err(err)
}

#[tauri::command]
fn save_file(
    path: String,
    text: String,
    encoding: String,
    bom: bool,
    eol: String,
) -> Result<(), String> {
    textio::write_text_file(
        std::path::Path::new(&path),
        &text,
        &encoding,
        bom,
        &eol,
    )
    .map_err(err)
}

#[tauri::command]
fn default_eol() -> String {
    textio::default_eol().to_string()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpReply {
    status: u16,
    body: String,
}

/// All backend traffic goes through here rather than the webview's `fetch`.
///
/// WebView2 fails the CORS preflight that a bearer token forces, even though the
/// same request succeeds from Chrome and from curl against the identical server.
/// A native client has no preflight and no origin, so the whole class of problem
/// disappears — the same reasoning that put bring-your-own storage in Rust.
#[tauri::command]
async fn http_json(
    method: String,
    url: String,
    token: String,
    body: Option<String>,
) -> Result<HttpReply, String> {
    let client = reqwest::Client::builder()
        .user_agent("Scribe")
        .build()
        .map_err(|e| e.to_string())?;

    let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let mut req = client.request(m, &url);
    if !token.is_empty() {
        req = req.bearer_auth(&token);
    }
    if let Some(b) = body {
        req = req.header("content-type", "application/json").body(b);
    }

    let res = req.send().await.map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let body = res.text().await.unwrap_or_default();
    Ok(HttpReply { status, body })
}

/// Keeps the Windows title bar in step with the app's own theme. Without this a
/// dark editor sits under a bright white caption bar, which is the exact complaint
/// people make about half-done dark modes.
#[tauri::command]
fn set_window_theme(window: tauri::WebviewWindow, theme: String) {
    let t = match theme.as_str() {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None, // follow the system
    };
    let _ = window.set_theme(t);
}

/// Called by the frontend the instant the editor is focused and accepting keys.
/// Touching a file is the only way an external stopwatch can see that moment.
#[tauri::command]
fn ready(state: State<AppState>, info: String) {
    let _ = std::fs::write(state.dir.join("ready.marker"), info.as_bytes());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from("."));
            let journal_dir = dir.join("journal");
            std::fs::create_dir_all(&journal_dir).ok();

            let (cfg, _) = settings::load_settings(&dir);

            app.manage(AppState {
                dir,
                journal_dir,
                journals: Mutex::new(HashMap::new()),
            });

            // Global hotkey: summon a scratch buffer from whatever you were doing.
            let hotkey = Shortcut::from_str(&cfg.global_hotkey)
                .or_else(|_| Shortcut::from_str("Ctrl+Alt+Space"));
            if let Ok(hotkey) = hotkey {
                let target = hotkey;
                app.handle().plugin(
                    tauri_plugin_global_shortcut::Builder::new()
                        .with_handler(move |app, shortcut, event| {
                            if event.state() != ShortcutState::Pressed || shortcut != &target {
                                return;
                            }
                            if let Some(w) = app.get_webview_window("main") {
                                let _ = w.unminimize();
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                            let _ = app.emit("scribe://scratch", ());
                        })
                        .build(),
                )?;
                if let Err(e) = app.global_shortcut().register(hotkey) {
                    eprintln!("scribe: could not register global hotkey: {e}");
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if let Some(state) = window.app_handle().try_state::<AppState>() {
                    if let Ok(mut map) = state.journals.lock() {
                        for j in map.values_mut() {
                            let _ = j.sync();
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            boot,
            journal_append,
            journal_needs_snapshot,
            journal_snapshot,
            journal_discard,
            flush_all,
            session_save,
            settings_save,
            open_file,
            save_file,
            default_eol,
            set_window_theme,
            http_json,
            ready,
            byo::byo_check,
            byo::byo_list,
            byo::byo_get,
            byo::byo_put,
            byo::byo_stat,
            byo::byo_delete,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
