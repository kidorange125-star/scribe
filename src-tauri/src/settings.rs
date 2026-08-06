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
    /// "system" | "light" | "dark"
    pub theme: String,

    // --- optional account. Scribe is fully usable with all of this empty. ---
    pub cloud_url: String,
    pub cloud_token: String,
    pub cloud_email: String,
    /// Cached from the server for display only; the server is the authority.
    pub cloud_tier: String,
    pub sync_on: bool,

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
            theme: "system".into(),
            cloud_url: "https://scribe-cloud-indol.vercel.app".into(),
            cloud_token: String::new(),
            cloud_email: String::new(),
            cloud_tier: String::new(),
            sync_on: false,
            byo_storage: false,
            byo_endpoint: String::new(),
            byo_bucket: String::new(),
            byo_region: "auto".into(),
            byo_access_key_id: String::new(),
            byo_secret_access_key: String::new(),
        }
    }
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
    let s = fs::read_to_string(&p)
        .ok()
        .and_then(|t| serde_json::from_str::<Settings>(&t).ok())
        .unwrap_or_default();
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
    let json = serde_json::to_string_pretty(s).unwrap_or_else(|_| "{}".into());
    write_atomic(&settings_path(dir), &json)
}

pub fn load_session(dir: &Path) -> String {
    fs::read_to_string(session_path(dir)).unwrap_or_default()
}

pub fn save_session(dir: &Path, json: &str) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    write_atomic(&session_path(dir), json)
}
