//! Bring your own storage.
//!
//! Sync straight to an S3-compatible bucket the user controls — their own R2, B2,
//! MinIO, S3 — with no account, no quota and no server of ours in the middle.
//!
//! This lives in Rust rather than the webview on purpose: a browser request to a
//! bucket needs CORS configured on that bucket, which almost nobody has done. A
//! native client has no such problem.

use aws_sdk_s3::config::{BehaviorVersion, Credentials, Region};
use aws_sdk_s3::primitives::ByteStream;
use aws_sdk_s3::Client;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ByoConfig {
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ByoNote {
    pub id: String,
    pub title: String,
    pub bytes: i64,
    pub updated_at: i64,
}

const PREFIX: &str = "scribe/";

fn key_for(id: &str) -> String {
    format!("{PREFIX}{id}.txt")
}

fn id_from(key: &str) -> Option<String> {
    key.strip_prefix(PREFIX)?.strip_suffix(".txt").map(String::from)
}

fn client(c: &ByoConfig) -> Result<Client, String> {
    if c.endpoint.trim().is_empty() || c.bucket.trim().is_empty() {
        return Err("Set an endpoint and a bucket first.".into());
    }
    let creds = Credentials::new(
        c.access_key_id.trim(),
        c.secret_access_key.trim(),
        None,
        None,
        "scribe-byo",
    );
    let region = if c.region.trim().is_empty() { "auto" } else { c.region.trim() };
    let conf = aws_sdk_s3::Config::builder()
        .behavior_version(BehaviorVersion::latest())
        .region(Region::new(region.to_string()))
        .endpoint_url(c.endpoint.trim().to_string())
        // Path style works with R2, B2 and MinIO, and still works with S3 itself.
        .force_path_style(true)
        .credentials_provider(creds)
        .build();
    Ok(Client::from_conf(conf))
}

fn ms(t: Option<&aws_sdk_s3::primitives::DateTime>) -> i64 {
    t.map(|d| d.to_millis().unwrap_or(0)).unwrap_or(0)
}

/// Round-trips a small object so the answer means "this actually works", not
/// "the credentials parsed".
#[tauri::command]
pub async fn byo_check(config: ByoConfig) -> Result<String, String> {
    let c = client(&config)?;
    let probe = format!("{PREFIX}.scribe-check");

    c.put_object()
        .bucket(&config.bucket)
        .key(&probe)
        .body(ByteStream::from_static(b"ok"))
        .send()
        .await
        .map_err(|e| format!("Write failed: {}", root_cause(&e.to_string())))?;

    c.get_object()
        .bucket(&config.bucket)
        .key(&probe)
        .send()
        .await
        .map_err(|e| format!("Read failed: {}", root_cause(&e.to_string())))?;

    let _ = c.delete_object().bucket(&config.bucket).key(&probe).send().await;

    Ok(format!("Wrote and read back from {}.", config.bucket))
}

#[tauri::command]
pub async fn byo_list(config: ByoConfig) -> Result<Vec<ByoNote>, String> {
    let c = client(&config)?;
    let mut out = Vec::new();
    let mut token: Option<String> = None;

    loop {
        let mut req = c.list_objects_v2().bucket(&config.bucket).prefix(PREFIX);
        if let Some(t) = &token {
            req = req.continuation_token(t);
        }
        let res = req
            .send()
            .await
            .map_err(|e| format!("List failed: {}", root_cause(&e.to_string())))?;

        for obj in res.contents() {
            let Some(key) = obj.key() else { continue };
            let Some(id) = id_from(key) else { continue };
            out.push(ByoNote {
                title: id.clone(),
                id,
                bytes: obj.size().unwrap_or(0),
                updated_at: ms(obj.last_modified()),
            });
        }

        if res.is_truncated().unwrap_or(false) {
            token = res.next_continuation_token().map(String::from);
            if token.is_none() {
                break;
            }
        } else {
            break;
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn byo_get(config: ByoConfig, id: String) -> Result<String, String> {
    let c = client(&config)?;
    let res = c
        .get_object()
        .bucket(&config.bucket)
        .key(key_for(&id))
        .send()
        .await
        .map_err(|e| format!("Read failed: {}", root_cause(&e.to_string())))?;

    let title = res
        .metadata()
        .and_then(|m| m.get("title").cloned())
        .unwrap_or_else(|| "untitled".into());
    let updated = ms(res.last_modified());

    let bytes = res
        .body
        .collect()
        .await
        .map_err(|e| format!("Read failed: {e}"))?
        .into_bytes();
    let text = String::from_utf8_lossy(&bytes).to_string();

    // Serialised as JSON on the way back so the frontend gets all three at once.
    serde_json::to_string(&serde_json::json!({
        "text": text, "title": title, "updatedAt": updated
    }))
    .map_err(|e| e.to_string())
}

/// Returns the object's new last-modified time, read back from the bucket rather
/// than guessed locally — that value is what conflict detection compares against.
#[tauri::command]
pub async fn byo_put(
    config: ByoConfig,
    id: String,
    title: String,
    text: String,
) -> Result<i64, String> {
    let c = client(&config)?;
    c.put_object()
        .bucket(&config.bucket)
        .key(key_for(&id))
        .content_type("text/plain; charset=utf-8")
        .metadata("title", title)
        .body(ByteStream::from(text.into_bytes()))
        .send()
        .await
        .map_err(|e| format!("Write failed: {}", root_cause(&e.to_string())))?;

    let head = c
        .head_object()
        .bucket(&config.bucket)
        .key(key_for(&id))
        .send()
        .await
        .map_err(|e| format!("Write check failed: {}", root_cause(&e.to_string())))?;

    Ok(ms(head.last_modified()))
}

/// The remote's last-modified time, or 0 when the object isn't there.
#[tauri::command]
pub async fn byo_stat(config: ByoConfig, id: String) -> Result<i64, String> {
    let c = client(&config)?;
    match c.head_object().bucket(&config.bucket).key(key_for(&id)).send().await {
        Ok(h) => Ok(ms(h.last_modified())),
        Err(_) => Ok(0),
    }
}

#[tauri::command]
pub async fn byo_delete(config: ByoConfig, id: String) -> Result<(), String> {
    let c = client(&config)?;
    c.delete_object()
        .bucket(&config.bucket)
        .key(key_for(&id))
        .send()
        .await
        .map_err(|e| format!("Delete failed: {}", root_cause(&e.to_string())))?;
    Ok(())
}

/// The SDK's Display output is layered; the useful part is usually the tail.
fn root_cause(msg: &str) -> String {
    msg.rsplit(": ").next().unwrap_or(msg).to_string()
}
