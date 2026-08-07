//! Settings live in one small JSON file next to the journals.
//!
//! Every capability that reaches outside this machine, or that changes your text
//! without being asked, defaults to off. Nothing here is opt-out.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    /// Spelling underline + OS autocorrect inside the editor.
    pub autocorrect: bool,

    pub ai_enabled: bool,
    /// "scribe" (hosted, needs Plus) | "local" | "api" (bring your own key)
    pub ai_provider: String,
    pub ai_local_endpoint: String,
    pub ai_local_model: String,
    pub ai_api_endpoint: String,
    pub ai_api_model: String,
    pub ai_api_key: String,

    pub sync_enabled: bool,

    /// Set when you answer "no, and don't ask again" to a contextual prompt.
    /// Scribe honours these forever; there is no re-prompt and no upsell.
    pub declined_ai: bool,
    pub declined_sync: bool,

    pub wrap: bool,
    pub global_hotkey: String,

    pub font_size: u32,
    pub line_numbers: bool,
    pub editor_font: String,
    pub format_bar: bool,
    /// "system" | "light" | "dark"
    pub theme: String,

    // --- optional account. Scribe is fully usable with all of this empty. ---
    pub cloud_url: String,
    pub cloud_token: String,
    pub cloud_email: String,
    /// Cached from the server for display only; the server is the authority.
    pub cloud_tier: String,
    pub sync_on: bool,
    /// Which account the local notes' sync state belongs to. If this stops matching
    /// the signed-in account, that state is meaningless and gets reset.
    pub sync_account: String,

    // --- bring your own S3-compatible storage, used instead of the managed bucket ---
    pub byo_storage: bool,
    pub byo_endpoint: String,
    pub byo_bucket: String,
    pub byo_region: String,
    pub byo_access_key_id: String,
    pub byo_secret_access_key: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            autocorrect: false,
            ai_enabled: false,
            ai_provider: "local".into(),
            ai_local_endpoint: "http://localhost:11434/v1/chat/completions".into(),
            ai_local_model: "llama3.2".into(),
            ai_api_endpoint: "https://openrouter.ai/api/v1/chat/completions".into(),
            ai_api_model: "anthropic/claude-haiku-4.5".into(),
            ai_api_key: String::new(),
            sync_enabled: false,
            declined_ai: false,
            declined_sync: false,
            wrap: false,
            global_hotkey: "Ctrl+Alt+Space".into(),
            font_size: 14,
            line_numbers: true,
            editor_font: String::new(),
            format_bar: false,
            theme: "system".into(),
            cloud_url: "https://scribe-cloud-indol.vercel.app".into(),
            cloud_token: String::new(),
            cloud_email: String::new(),
            cloud_tier: String::new(),
            sync_on: false,
            sync_account: String::new(),
            byo_storage: false,
            byo_endpoint: String::new(),
            byo_bucket: String::new(),
            byo_region: "auto".into(),
            byo_access_key_id: String::new(),
            byo_secret_access_key: String::new(),
        }
    }
}

/* ------------------------------------------------------------------ secrets */

/// The three values worth stealing. They are kept out of `settings.json` entirely
/// and live in the Windows Credential Manager instead, so anything that can read
/// your profile directory gets an empty string rather than a working key.
///
/// This is the same protection level the browsers use for saved passwords: it stops
/// file copying, another user account, and casual snooping. It does **not** stop
/// malware running as you — that can ask the Credential Manager just as we do.
const SECRET_FIELDS: [&str; 3] = ["openrouter_key", "cloud_token", "byo_secret"];

fn entry(name: &str) -> Option<keyring::Entry> {
    keyring::Entry::new("com.wardn.scribe", name).ok()
}

fn secret_get(name: &str) -> String {
    entry(name)
        .and_then(|e| e.get_password().ok())
        .unwrap_or_default()
}

fn secret_set(name: &str, value: &str) {
    let Some(e) = entry(name) else { return };
    if value.is_empty() {
        let _ = e.delete_credential();
    } else {
        let _ = e.set_password(value);
    }
}

fn load_secrets(s: &mut Settings) {
    s.ai_api_key = secret_get(SECRET_FIELDS[0]);
    s.cloud_token = secret_get(SECRET_FIELDS[1]);
    s.byo_secret_access_key = secret_get(SECRET_FIELDS[2]);
}

fn store_secrets(s: &Settings) {
    secret_set(SECRET_FIELDS[0], &s.ai_api_key);
    secret_set(SECRET_FIELDS[1], &s.cloud_token);
    secret_set(SECRET_FIELDS[2], &s.byo_secret_access_key);
}

pub fn settings_path(dir: &Path) -> PathBuf {
    dir.join("settings.json")
}

pub fn session_path(dir: &Path) -> PathBuf {
    dir.join("session.json")
}

pub fn load_settings(dir: &Path) -> (Settings, bool) {
    let p = settings_path(dir);
    let first_run = !p.exists();
    let mut s = fs::read_to_string(&p)
        .ok()
        .and_then(|t| serde_json::from_str::<Settings>(&t).ok())
        .unwrap_or_default();

    // Anything left in the file from an older build gets migrated into the
    // credential store on the next save; until then, prefer whichever we have.
    let from_file = (
        s.ai_api_key.clone(),
        s.cloud_token.clone(),
        s.byo_secret_access_key.clone(),
    );
    let had_plaintext =
        !(from_file.0.is_empty() && from_file.1.is_empty() && from_file.2.is_empty());
    load_secrets(&mut s);

    // A value still present in the file wins over the stored one. Someone editing
    // settings.json by hand means it, and the alternative — a stale credential
    // silently overriding the edit — is very hard to debug from the outside.
    if !from_file.0.is_empty() {
        s.ai_api_key = from_file.0;
    }
    if !from_file.1.is_empty() {
        s.cloud_token = from_file.1;
    }
    if !from_file.2.is_empty() {
        s.byo_secret_access_key = from_file.2;
    }

    // If any secret was still sitting in the file, move it out now rather than
    // waiting for the user to happen to change a setting.
    if had_plaintext {
        let _ = save_settings(dir, &s);
    }

    (s, first_run)
}

fn write_atomic(path: &Path, contents: &str) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(contents.as_bytes())?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)
}

pub fn save_settings(dir: &Path, s: &Settings) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    store_secrets(s);

    // The copy that touches disk has the secrets stripped out.
    let mut redacted = s.clone();
    redacted.ai_api_key = String::new();
    redacted.cloud_token = String::new();
    redacted.byo_secret_access_key = String::new();

    let json = serde_json::to_string_pretty(&redacted).unwrap_or_else(|_| "{}".into());
    write_atomic(&settings_path(dir), &json)
}

pub fn load_session(dir: &Path) -> String {
    fs::read_to_string(session_path(dir)).unwrap_or_default()
}

pub fn save_session(dir: &Path, json: &str) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    write_atomic(&session_path(dir), json)
}
