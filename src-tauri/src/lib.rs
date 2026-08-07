mod byo;
pub mod crypto;
mod journal;
mod settings;
mod textio;

use crypto::{Key, Tier};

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
    /// Encrypted notes live here instead, never alongside the plain ones. Keeps the
    /// two kinds physically separate, so a backup tool can take or skip the vault
    /// wholesale and a stray plaintext file is obvious rather than buried.
    vault_dir: PathBuf,
    journals: Mutex<HashMap<String, Journal>>,
    /// Protected-tier master key, from the Credential Manager.
    machine_key: Key,
    /// Secure-tier master key. Present only while the vault is unlocked, and
    /// deliberately unreachable from anything outside this process.
    vault_key: Mutex<Option<Key>>,
}

impl AppState {
    /// Where a note of this tier is stored.
    fn dir_for(&self, tier: Tier) -> &PathBuf {
        if tier.encrypted() {
            &self.vault_dir
        } else {
            &self.journal_dir
        }
    }

    /// The key a note's journal should be sealed with, or None for plain notes.
    fn key_for(&self, tier: Tier, id: &str) -> Result<Option<Key>, String> {
        Ok(match tier {
            Tier::Plain => None,
            Tier::Protected => Some(crypto::note_key(&self.machine_key, id)),
            Tier::Secure => {
                let guard = self.vault_key.lock().map_err(err)?;
                match guard.as_ref() {
                    Some(master) => Some(crypto::note_key(master, id)),
                    None => return Err("locked".into()),
                }
            }
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Boot {
    settings: Settings,
    session: String,
    recovered: HashMap<String, String>,
    storage_dir: String,
    first_run: bool,
    /// Notes whose contents exist but cannot be read yet because the vault is locked.
    sealed: Vec<String>,
    vault_exists: bool,
    vault_unlocked: bool,
}

/* ------------------------------------------------------------------ tiers */

fn tiers_path(dir: &PathBuf) -> PathBuf {
    dir.join("tiers.json")
}

fn read_tiers(dir: &PathBuf) -> HashMap<String, String> {
    std::fs::read_to_string(tiers_path(dir))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn tier_of(dir: &PathBuf, id: &str) -> Tier {
    Tier::from_str(read_tiers(dir).get(id).map(String::as_str).unwrap_or("plain"))
}

/// Records which tier a note belongs to so recovery at startup knows which key to
/// reach for. The tier itself is not a secret; the contents are.
#[tauri::command]
fn note_set_tier(state: State<AppState>, id: String, tier: String) -> Result<(), String> {
    let mut map = read_tiers(&state.dir);
    if tier == "plain" {
        map.remove(&id);
    } else {
        map.insert(id.clone(), tier);
    }
    // a re-tiered note must not keep writing through a handle holding the old key
    if let Ok(mut journals) = state.journals.lock() {
        journals.remove(&id);
    }
    std::fs::write(
        tiers_path(&state.dir),
        serde_json::to_string_pretty(&map).unwrap_or_else(|_| "{}".into()),
    )
    .map_err(err)
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/* --------------------------------------------- shared with the MCP binary */

/// Replay a note from its journal. Re-exported so the agent-notes server reads
/// notes through exactly the same code the app does.
pub fn recover_note(journal_dir: &std::path::Path, id: &str, key: Option<Key>) -> String {
    journal::recover(journal_dir, id, key)
}

/// Replace a note's contents wholesale, as a fresh snapshot.
pub fn write_note(
    journal_dir: &std::path::Path,
    id: &str,
    text: &str,
    key: Option<Key>,
) -> Result<(), String> {
    let mut j = Journal::open(journal_dir, id, key).map_err(err)?;
    j.snapshot(text).map_err(err)
}

#[tauri::command]
fn boot(state: State<AppState>) -> Result<Boot, String> {
    let (settings, first_run) = settings::load_settings(&state.dir);
    let session = settings::load_session(&state.dir);

    let mut recovered = HashMap::new();
    let mut sealed = Vec::new();
    let unlocked = state.vault_key.lock().map_err(err)?.is_some();

    let mut ids = journal::known_ids(&state.journal_dir);
    ids.extend(journal::known_ids(&state.vault_dir));
    ids.sort();
    ids.dedup();

    for id in ids {
        let tier = tier_of(&state.dir, &id);
        match state.key_for(tier, &id) {
            Ok(key) => {
                recovered.insert(id.clone(), journal::recover(state.dir_for(tier), &id, key));
            }
            // secure tier with the vault locked: the note exists, we just can't read it
            Err(_) => sealed.push(id.clone()),
        }
    }

    Ok(Boot {
        settings,
        session,
        recovered,
        storage_dir: state.dir.to_string_lossy().to_string(),
        first_run,
        sealed,
        vault_exists: crypto::vault_exists(&state.dir),
        vault_unlocked: unlocked,
    })
}

/* ------------------------------------------------------------------ vault */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultState {
    exists: bool,
    unlocked: bool,
}

#[tauri::command]
fn vault_status(state: State<AppState>) -> Result<VaultState, String> {
    Ok(VaultState {
        exists: crypto::vault_exists(&state.dir),
        unlocked: state.vault_key.lock().map_err(err)?.is_some(),
    })
}

/// Returns the recovery code exactly once. It is never stored in a readable form
/// and cannot be shown again.
#[tauri::command]
fn vault_create(state: State<AppState>, passphrase: String) -> Result<String, String> {
    let code = crypto::create_vault(&state.dir, &passphrase)?;
    let key = crypto::unlock_vault(&state.dir, &passphrase)?;
    *state.vault_key.lock().map_err(err)? = Some(key);
    Ok(code)
}

#[tauri::command]
fn vault_unlock(state: State<AppState>, passphrase: String) -> Result<(), String> {
    let key = crypto::unlock_vault(&state.dir, &passphrase)?;
    *state.vault_key.lock().map_err(err)? = Some(key);
    Ok(())
}

#[tauri::command]
fn vault_unlock_with_code(state: State<AppState>, code: String) -> Result<(), String> {
    let key = crypto::unlock_with_recovery(&state.dir, &code)?;
    *state.vault_key.lock().map_err(err)? = Some(key);
    Ok(())
}

/// The panic key. Drops the master key and every open secure journal handle, so
/// nothing in this process can decrypt anything until the passphrase is typed again.
#[tauri::command]
fn vault_lock(state: State<AppState>) -> Result<(), String> {
    {
        let mut guard = state.vault_key.lock().map_err(err)?;
        if let Some(mut k) = guard.take() {
            use zeroize::Zeroize;
            k.zeroize();
        }
    }
    let tiers = read_tiers(&state.dir);
    let mut journals = state.journals.lock().map_err(err)?;
    journals.retain(|id, _| Tier::from_str(tiers.get(id).map(String::as_str).unwrap_or("plain")) != Tier::Secure);
    Ok(())
}

/// Titles are sealed alongside the note rather than left in `session.json`.
/// "resignation letter" is worth hiding even when the body already is.
fn meta_path(state: &AppState, id: &str) -> PathBuf {
    state.vault_dir.join(format!("{id}.meta"))
}

#[tauri::command]
fn note_title_set(
    state: State<AppState>,
    id: String,
    tier: String,
    title: String,
) -> Result<(), String> {
    let tier = Tier::from_str(&tier);
    if !tier.encrypted() {
        let _ = std::fs::remove_file(meta_path(&state, &id));
        return Ok(());
    }
    let key = state
        .key_for(tier, &id)?
        .ok_or("no key for that tier".to_string())?;
    let sealed = crypto::seal(&key, title.as_bytes())?;
    std::fs::create_dir_all(&state.vault_dir).map_err(err)?;
    std::fs::write(meta_path(&state, &id), sealed).map_err(err)
}

#[tauri::command]
fn note_title_get(state: State<AppState>, id: String) -> Result<String, String> {
    let tier = tier_of(&state.dir, &id);
    let key = state
        .key_for(tier, &id)?
        .ok_or("no key for that tier".to_string())?;
    let blob = std::fs::read(meta_path(&state, &id)).map_err(err)?;
    let bytes = crypto::open(&key, &blob)?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

/// Reads a secure or protected note's text on demand, for unsealing in the UI.
#[tauri::command]
fn note_read(state: State<AppState>, id: String) -> Result<String, String> {
    let tier = tier_of(&state.dir, &id);
    let key = state.key_for(tier, &id)?;
    Ok(journal::recover(state.dir_for(tier), &id, key))
}

#[tauri::command]
fn journal_append(
    state: State<AppState>,
    id: String,
    s: usize,
    d: usize,
    i: String,
    tier: Option<String>,
) -> Result<Ack, String> {
    let tier = Tier::from_str(tier.as_deref().unwrap_or("plain"));
    let key = state.key_for(tier, &id)?;
    let mut map = state.journals.lock().map_err(err)?;
    let j = match map.get_mut(&id) {
        Some(j) => j,
        None => {
            let j = Journal::open(state.dir_for(tier), &id, key).map_err(err)?;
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
fn journal_snapshot(
    state: State<AppState>,
    id: String,
    text: String,
    tier: Option<String>,
) -> Result<(), String> {
    let tier = Tier::from_str(tier.as_deref().unwrap_or("plain"));
    let key = state.key_for(tier, &id)?;
    let mut map = state.journals.lock().map_err(err)?;
    // The tier may have just changed, so drop any handle holding the old key.
    if let Some(existing) = map.get(&id) {
        let _ = existing;
        map.remove(&id);
    }
    let j = Journal::open(state.dir_for(tier), &id, key).map_err(err)?;
    let j = map.entry(id.clone()).or_insert(j);
    j.snapshot(&text).map_err(err)
}

#[tauri::command]
fn journal_discard(state: State<AppState>, id: String) -> Result<(), String> {
    let mut map = state.journals.lock().map_err(err)?;
    map.remove(&id);
    // The note may be in either store, and after a tier change the tiers file may
    // already disagree, so clear both rather than guess.
    Journal::discard(&state.journal_dir, &id);
    Journal::discard(&state.vault_dir, &id);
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

/// Encrypted notes never go through `save_file`. This is the only way they reach
/// the filesystem, and what lands there is a sealed blob, not text.
#[tauri::command]
fn export_encrypted(path: String, text: String, passphrase: String) -> Result<(), String> {
    crypto::export_encrypted(std::path::Path::new(&path), &text, &passphrase)
}

#[tauri::command]
fn import_encrypted(path: String, passphrase: String) -> Result<String, String> {
    crypto::import_encrypted(std::path::Path::new(&path), &passphrase)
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
            let vault_dir = dir.join("vault");
            std::fs::create_dir_all(&journal_dir).ok();
            std::fs::create_dir_all(&vault_dir).ok();

            let (cfg, _) = settings::load_settings(&dir);

            let machine_key = crypto::machine_key().unwrap_or_else(|e| {
                eprintln!("scribe: no machine key ({e}); protected notes unavailable");
                [0u8; 32]
            });

            app.manage(AppState {
                dir,
                journal_dir,
                vault_dir,
                journals: Mutex::new(HashMap::new()),
                machine_key,
                vault_key: Mutex::new(None),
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
            note_set_tier,
            note_read,
            note_title_set,
            note_title_get,
            export_encrypted,
            import_encrypted,
            vault_status,
            vault_create,
            vault_unlock,
            vault_unlock_with_code,
            vault_lock,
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
