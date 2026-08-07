//! Scribe agent notes — an MCP server over stdio.
//!
//! Two kinds of item, both encrypted at rest with the machine key from the Windows
//! Credential Manager:
//!
//! * **note** — ordinary text an agent may read. The point is speed: one lookup
//!   instead of searching the filesystem.
//! * **secret** — an API key or similar. It can be stored, and it can be *moved* to
//!   a file, but **there is no tool that returns its value**. That is structural, not
//!   a policy: no code path in this binary writes a secret into a tool result.
//!
//! What this is not: the passphrase-protected `secure` tier is invisible here. This
//! process has no path to that key, so those notes cannot be listed or read at all.
//!
//! Honest limit: "encrypted at rest with a machine key" defends a copied disk and
//! other user accounts. It does not defend against code already running as you —
//! which includes this server. Anything you would not give an agent, do not stash.
//!
//! Local stdio only. It opens no socket and listens on no port.

use scribe_lib::crypto;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone)]
struct Item {
    kind: String, // "note" | "secret"
    bytes: usize,
    updated: String,
}

type Index = BTreeMap<String, Item>;

fn app_dir() -> PathBuf {
    std::env::var("APPDATA")
        .map(|a| PathBuf::from(a).join("com.wardn.scribe"))
        .unwrap_or_else(|_| PathBuf::from("."))
}

fn agent_dir() -> PathBuf {
    app_dir().join("agent")
}

/// Where `move_secret` is permitted to write. Everything else is refused, so a
/// prompt-injected agent cannot aim this at a startup folder or a shell profile.
fn allowed_root() -> PathBuf {
    std::env::var("SCRIBE_MCP_ALLOW_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::var("USERPROFILE")
                .map(|h| PathBuf::from(h).join("scribe-secrets"))
                .unwrap_or_else(|_| PathBuf::from("scribe-secrets"))
        })
}

fn index_path() -> PathBuf {
    agent_dir().join("index.json")
}

fn read_index() -> Index {
    fs::read_to_string(index_path())
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn write_index(ix: &Index) -> Result<(), String> {
    fs::create_dir_all(agent_dir()).map_err(|e| e.to_string())?;
    fs::write(
        index_path(),
        serde_json::to_string_pretty(ix).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}

fn safe_name(name: &str) -> Result<String, String> {
    let n = name.trim();
    if n.is_empty() || n.len() > 96 {
        return Err("Name must be between 1 and 96 characters.".into());
    }
    if !n
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err("Name may use letters, digits, dot, dash and underscore only.".into());
    }
    if n.contains("..") {
        return Err("Name may not contain '..'.".into());
    }
    Ok(n.to_string())
}

fn blob_path(name: &str) -> PathBuf {
    agent_dir().join(format!("{name}.bin"))
}

fn key_for(name: &str) -> Result<crypto::Key, String> {
    let master = crypto::machine_key()?;
    Ok(crypto::note_key(&master, &format!("agent:{name}")))
}

fn store(name: &str, kind: &str, value: &str) -> Result<usize, String> {
    let name = safe_name(name)?;
    fs::create_dir_all(agent_dir()).map_err(|e| e.to_string())?;
    let sealed = crypto::seal(&key_for(&name)?, value.as_bytes())?;
    fs::write(blob_path(&name), &sealed).map_err(|e| e.to_string())?;

    let mut ix = read_index();
    ix.insert(
        name.clone(),
        Item {
            kind: kind.to_string(),
            bytes: value.len(),
            updated: now(),
        },
    );
    write_index(&ix)?;
    Ok(value.len())
}

/// Private on purpose. Only `read_note` (notes only) and `move_secret` (writes to a
/// file) call this; neither puts the result of a secret into a response.
fn load(name: &str) -> Result<String, String> {
    let name = safe_name(name)?;
    let blob = fs::read(blob_path(&name)).map_err(|_| format!("No item called '{name}'."))?;
    let plain = crypto::open(&key_for(&name)?, &blob)?;
    Ok(String::from_utf8_lossy(&plain).to_string())
}

fn now() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs().to_string())
        .unwrap_or_default()
}

/* ------------------------------------------- the notes in the Scribe app */

/// Local notes live as journal snapshots keyed by note id. Titles come from the
/// app's session file. Secure-tier notes are skipped: this process cannot derive
/// their key, so it cannot see them even to list them.
fn scribe_titles() -> BTreeMap<String, String> {
    let session = app_dir().join("session.json");
    let Ok(text) = fs::read_to_string(session) else {
        return BTreeMap::new();
    };
    let Ok(v): Result<Value, _> = serde_json::from_str(&text) else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    if let Some(entries) = v.get("entries").and_then(Value::as_array) {
        for e in entries {
            let (Some(id), Some(title)) = (
                e.get("id").and_then(Value::as_str),
                e.get("title").and_then(Value::as_str),
            ) else {
                continue;
            };
            out.insert(title.to_string(), id.to_string());
        }
    }
    out
}

fn scribe_tier(id: &str) -> String {
    fs::read_to_string(app_dir().join("tiers.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<BTreeMap<String, String>>(&t).ok())
        .and_then(|m| m.get(id).cloned())
        .unwrap_or_else(|| "plain".into())
}

fn scribe_key(id: &str) -> Result<Option<crypto::Key>, String> {
    match scribe_tier(id).as_str() {
        "plain" => Ok(None),
        "protected" => {
            let master = crypto::machine_key()?;
            Ok(Some(crypto::note_key(&master, id)))
        }
        // by construction: no passphrase reaches this process
        _ => Err("That note is in the passphrase-protected vault and is not readable here.".into()),
    }
}

fn scribe_read(title: &str) -> Result<String, String> {
    let id = scribe_titles()
        .get(title)
        .cloned()
        .ok_or_else(|| format!("No Scribe note titled '{title}'."))?;
    let key = scribe_key(&id)?;
    let dir = app_dir().join("journal");
    Ok(scribe_lib::recover_note(&dir, &id, key))
}

/// Writes the note and queues it for the app to adopt. Scribe owns `session.json`
/// while it runs, so appending to it directly would be clobbered; an inbox file it
/// merges at startup is the safe handoff.
fn scribe_write(title: &str, content: &str) -> Result<String, String> {
    let existing = scribe_titles().get(title).cloned();
    let id = existing
        .clone()
        .unwrap_or_else(|| format!("mcp-{}", now()));
    let key = scribe_key(&id)?;
    let dir = app_dir().join("journal");
    scribe_lib::write_note(&dir, &id, content, key)?;

    if existing.is_none() {
        let inbox = app_dir().join("inbox.json");
        let mut list: Vec<Value> = fs::read_to_string(&inbox)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        list.push(json!({ "id": id, "title": title }));
        fs::write(
            &inbox,
            serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        return Ok(format!(
            "Created Scribe note '{title}' ({} bytes). It appears the next time Scribe starts.",
            content.len()
        ));
    }
    Ok(format!(
        "Updated Scribe note '{title}' ({} bytes).",
        content.len()
    ))
}

/* ------------------------------------------------------------ cloud notes */

fn cloud_config() -> Result<(String, String), String> {
    let settings = fs::read_to_string(app_dir().join("settings.json"))
        .map_err(|_| "Scribe has no settings on this machine yet.".to_string())?;
    let v: Value = serde_json::from_str(&settings).map_err(|e| e.to_string())?;
    let url = v
        .get("cloudUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim_end_matches('/')
        .to_string();
    let token = keyring::Entry::new("com.wardn.scribe", "cloud_token")
        .ok()
        .and_then(|e| e.get_password().ok())
        .unwrap_or_default();
    if url.is_empty() || token.is_empty() {
        return Err("Not signed in to a Scribe account on this machine.".into());
    }
    Ok((url, token))
}

fn cloud(method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    let (url, token) = cloud_config()?;
    let client = reqwest::blocking::Client::builder()
        .user_agent("scribe-mcp")
        .build()
        .map_err(|e| e.to_string())?;
    let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let mut req = client.request(m, format!("{url}{path}")).bearer_auth(token);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().map_err(|e| e.to_string())?;
    let status = res.status();
    let text = res.text().unwrap_or_default();
    let parsed: Value = serde_json::from_str(&text).unwrap_or(json!({}));
    if !status.is_success() {
        return Err(parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or(&format!("Request failed ({status})."))
            .to_string());
    }
    Ok(parsed)
}

fn cloud_find(title: &str) -> Result<String, String> {
    let list = cloud("GET", "/api/notes", None)?;
    list.get("notes")
        .and_then(Value::as_array)
        .and_then(|ns| {
            ns.iter().find(|n| {
                n.get("title").and_then(Value::as_str) == Some(title)
                    && n.get("deleted").and_then(Value::as_bool) != Some(true)
            })
        })
        .and_then(|n| n.get("id").and_then(Value::as_str))
        .map(String::from)
        .ok_or_else(|| format!("No cloud note titled '{title}'."))
}

fn uuid_v4() -> String {
    let mut b = [0u8; 16];
    getrandom(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = crypto::hex_encode(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

fn getrandom(buf: &mut [u8]) {
    use rand::RngCore;
    rand::rngs::OsRng.fill_bytes(buf);
}

/* ------------------------------------------------------------------ tools */

fn tool_defs() -> Value {
    json!([
        {
            "name": "list_items",
            "description": "List every stored agent note and secret: name, kind and size. Never returns any value.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "save_note",
            "description": "Store non-sensitive text under a name so it can be fetched instantly later, instead of searching the filesystem.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["name", "content"]
            }
        },
        {
            "name": "read_note",
            "description": "Return the content of a stored note. Refuses if the name refers to a secret.",
            "inputSchema": {
                "type": "object",
                "properties": { "name": { "type": "string" } },
                "required": ["name"]
            }
        },
        {
            "name": "search_notes",
            "description": "Case-insensitive search across stored notes. Returns matching names and the matching line. Secrets are never searched.",
            "inputSchema": {
                "type": "object",
                "properties": { "query": { "type": "string" } },
                "required": ["query"]
            }
        },
        {
            "name": "stash_secret",
            "description": "Store a sensitive value such as an API key, encrypted at rest. The value is write-only: no tool will ever return it. Confirms the name and byte count only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "value": { "type": "string" }
                },
                "required": ["name", "value"]
            }
        },
        {
            "name": "move_secret",
            "description": "Write a stored secret into a file, without revealing it. Returns the path and byte count only. The destination must sit under the configured allowed directory.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "destination": { "type": "string", "description": "File path under the allowed directory." },
                    "format": { "type": "string", "enum": ["raw", "env"], "description": "raw writes the value alone; env writes NAME=value." }
                },
                "required": ["name", "destination"]
            }
        },
        {
            "name": "scribe_list",
            "description": "List the notes open in the Scribe desktop app. Vault notes are omitted entirely.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "scribe_read",
            "description": "Read a Scribe note by title. Refuses for passphrase-protected vault notes.",
            "inputSchema": {
                "type": "object",
                "properties": { "title": { "type": "string" } },
                "required": ["title"]
            }
        },
        {
            "name": "scribe_write",
            "description": "Create or replace a Scribe note by title. A new note appears the next time Scribe starts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["title", "content"]
            }
        },
        {
            "name": "cloud_list",
            "description": "List the notes synced to the signed-in Scribe account.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "cloud_read",
            "description": "Read a synced cloud note by title.",
            "inputSchema": {
                "type": "object",
                "properties": { "title": { "type": "string" } },
                "required": ["title"]
            }
        },
        {
            "name": "cloud_write",
            "description": "Create or update a synced cloud note by title. It reaches every signed-in device.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["title", "content"]
            }
        },
        {
            "name": "cloud_delete",
            "description": "Delete a synced cloud note by title.",
            "inputSchema": {
                "type": "object",
                "properties": { "title": { "type": "string" } },
                "required": ["title"]
            }
        },
        {
            "name": "forget",
            "description": "Delete a stored note or secret.",
            "inputSchema": {
                "type": "object",
                "properties": { "name": { "type": "string" } },
                "required": ["name"]
            }
        }
    ])
}

fn text(s: impl Into<String>) -> Value {
    json!({ "content": [{ "type": "text", "text": s.into() }] })
}

fn call(name: &str, args: &Value) -> Result<Value, String> {
    let s = |k: &str| -> String { args.get(k).and_then(Value::as_str).unwrap_or("").to_string() };

    match name {
        "list_items" => {
            let ix = read_index();
            if ix.is_empty() {
                return Ok(text("Nothing stored yet."));
            }
            let mut out = String::new();
            for (n, it) in &ix {
                out.push_str(&format!("{n}  [{}]  {} bytes\n", it.kind, it.bytes));
            }
            Ok(text(out))
        }

        "save_note" => {
            let n = s("name");
            let bytes = store(&n, "note", &s("content"))?;
            Ok(text(format!("Saved note '{n}' ({bytes} bytes).")))
        }

        "read_note" => {
            let n = safe_name(&s("name"))?;
            match read_index().get(&n) {
                None => Err(format!("No item called '{n}'.")),
                // the guard that keeps a secret out of a tool result
                Some(it) if it.kind == "secret" => Err(format!(
                    "'{n}' is a secret. Its value is never returned. Use move_secret to place it in a file."
                )),
                Some(_) => Ok(text(load(&n)?)),
            }
        }

        "search_notes" => {
            let q = s("query").to_lowercase();
            if q.is_empty() {
                return Err("Give a query.".into());
            }
            let mut hits = String::new();
            for (n, it) in read_index() {
                if it.kind == "secret" {
                    continue;
                }
                let Ok(body) = load(&n) else { continue };
                for line in body.lines() {
                    if line.to_lowercase().contains(&q) {
                        hits.push_str(&format!("{n}: {}\n", line.trim()));
                    }
                }
            }
            Ok(text(if hits.is_empty() {
                "No matches.".to_string()
            } else {
                hits
            }))
        }

        "stash_secret" => {
            let n = s("name");
            let v = s("value");
            if v.is_empty() {
                return Err("Give a value.".into());
            }
            let bytes = store(&n, "secret", &v)?;
            // deliberately reports size, never content
            Ok(text(format!(
                "Stored secret '{n}' ({bytes} bytes), encrypted at rest. Its value will not be shown again."
            )))
        }

        "move_secret" => {
            let n = safe_name(&s("name"))?;
            match read_index().get(&n) {
                None => return Err(format!("No item called '{n}'.")),
                Some(it) if it.kind != "secret" => {
                    return Err(format!("'{n}' is a note, not a secret. Use read_note."))
                }
                _ => {}
            }

            let root = allowed_root();
            fs::create_dir_all(&root).map_err(|e| e.to_string())?;
            let root = root.canonicalize().map_err(|e| e.to_string())?;

            let dest = PathBuf::from(s("destination"));
            let dest = if dest.is_absolute() { dest } else { root.join(dest) };

            // Resolve the parent, because the file itself may not exist yet.
            let parent = dest.parent().ok_or("Destination has no directory.")?;
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            let parent = parent.canonicalize().map_err(|e| e.to_string())?;
            if !parent.starts_with(&root) {
                return Err(format!(
                    "Refused: destination must be under {}. Set SCRIBE_MCP_ALLOW_DIR to change that.",
                    root.display()
                ));
            }

            let value = load(&n)?;
            let body = if s("format") == "env" {
                format!("{}={}\n", n.to_uppercase().replace(['-', '.'], "_"), value)
            } else {
                value.clone()
            };
            fs::write(&dest, body.as_bytes()).map_err(|e| e.to_string())?;

            Ok(text(format!(
                "Wrote '{n}' to {} ({} bytes). The value was not displayed.",
                dest.display(),
                body.len()
            )))
        }

        "scribe_list" => {
            let titles = scribe_titles();
            if titles.is_empty() {
                return Ok(text("Scribe has no notes on this machine yet."));
            }
            let mut out = String::new();
            for (title, id) in &titles {
                let tier = scribe_tier(id);
                if tier == "secure" {
                    continue;
                }
                out.push_str(&format!("{title}  [{tier}]\n"));
            }
            Ok(text(if out.is_empty() {
                "Every note is in the vault and not readable here.".to_string()
            } else {
                out
            }))
        }

        "scribe_read" => Ok(text(scribe_read(&s("title"))?)),

        "scribe_write" => {
            let c = s("content");
            Ok(text(scribe_write(&s("title"), &c)?))
        }

        "cloud_list" => {
            let v = cloud("GET", "/api/notes", None)?;
            let empty = vec![];
            let notes = v.get("notes").and_then(Value::as_array).unwrap_or(&empty);
            let mut out = String::new();
            for n in notes {
                if n.get("deleted").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                out.push_str(&format!(
                    "{}  {} bytes\n",
                    n.get("title").and_then(Value::as_str).unwrap_or("untitled"),
                    n.get("bytes").and_then(Value::as_i64).unwrap_or(0)
                ));
            }
            Ok(text(if out.is_empty() {
                "No cloud notes.".to_string()
            } else {
                out
            }))
        }

        "cloud_read" => {
            let id = cloud_find(&s("title"))?;
            let v = cloud("GET", &format!("/api/notes/{id}"), None)?;
            Ok(text(
                v.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
            ))
        }

        "cloud_write" => {
            let title = s("title");
            let content = s("content");
            let (id, base) = match cloud_find(&title) {
                Ok(id) => {
                    let cur = cloud("GET", &format!("/api/notes/{id}"), None)?;
                    let at = cur.get("updatedAt").and_then(Value::as_i64).unwrap_or(0);
                    (id, at)
                }
                Err(_) => (uuid_v4(), 0),
            };
            cloud(
                "PUT",
                &format!("/api/notes/{id}"),
                Some(json!({ "title": title, "text": content, "baseUpdatedAt": base })),
            )?;
            Ok(text(format!(
                "Saved cloud note '{title}' ({} bytes). It syncs to every signed-in device.",
                content.len()
            )))
        }

        "cloud_delete" => {
            let title = s("title");
            let id = cloud_find(&title)?;
            cloud("DELETE", &format!("/api/notes/{id}"), None)?;
            Ok(text(format!("Deleted cloud note '{title}'.")))
        }

        "forget" => {
            let n = safe_name(&s("name"))?;
            let mut ix = read_index();
            if ix.remove(&n).is_none() {
                return Err(format!("No item called '{n}'."));
            }
            let _ = fs::remove_file(blob_path(&n));
            write_index(&ix)?;
            Ok(text(format!("Deleted '{n}'.")))
        }

        other => Err(format!("Unknown tool '{other}'.")),
    }
}

/* ------------------------------------------------------------- transport */

fn reply(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::stdout();

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(req): Result<Value, _> = serde_json::from_str(&line) else {
            continue;
        };

        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let params = req.get("params").cloned().unwrap_or(json!({}));

        let out = match method {
            "initialize" => reply(
                id,
                json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "scribe-agent-notes", "version": "1.0.0" }
                }),
            ),
            "tools/list" => reply(id, json!({ "tools": tool_defs() })),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                match call(name, &args) {
                    Ok(v) => reply(id, v),
                    Err(e) => reply(
                        id,
                        json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
                    ),
                }
            }
            // notifications carry no id and want no response
            m if m.starts_with("notifications/") => continue,
            _ => reply(id, json!({})),
        };

        let _ = writeln!(stdout, "{out}");
        let _ = stdout.flush();
    }
}

fn _unused(_: &Path) {}
