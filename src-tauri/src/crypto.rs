//! Encryption for the two protected note tiers.
//!
//! Three tiers exist:
//!
//! * **plain** — a `.txt` file and a plaintext journal. Most notes. Unchanged.
//! * **protected** — encrypted at rest with a machine key held in the Windows
//!   Credential Manager. No passphrase, so an agent can read and write these
//!   unattended. Defends a copied disk and another user account; does not defend
//!   against code running as you.
//! * **secure** — encrypted with a key derived from a passphrase you type. The key
//!   exists only in memory while unlocked. Nothing outside this process can read
//!   these, including the MCP server, which has no path to the passphrase at all.
//!
//! Per-note keys are derived rather than stored: `note_key = HKDF(master, note_id)`.
//! There is no key file to lose, leak or keep in sync.

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, OsRng};
use chacha20poly1305::{AeadCore, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::fs;
use std::path::{Path, PathBuf};
use zeroize::Zeroize;

/// Bumped if the on-disk format ever changes. Every blob starts with it.
const FORMAT: u8 = 1;
const MACHINE_KEY_ENTRY: &str = "machine_key";

pub type Key = [u8; 32];

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Plain,
    Protected,
    Secure,
}

impl Tier {
    pub fn from_str(s: &str) -> Tier {
        match s {
            "protected" => Tier::Protected,
            "secure" => Tier::Secure,
            _ => Tier::Plain,
        }
    }
    pub fn encrypted(&self) -> bool {
        !matches!(self, Tier::Plain)
    }
}

/* ----------------------------------------------------------------- sealing */

pub fn seal(key: &Key, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = XChaCha20Poly1305::new(key.into());
    let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
    let ct = cipher
        .encrypt(&nonce, plaintext)
        .map_err(|_| "encryption failed".to_string())?;

    let mut out = Vec::with_capacity(1 + nonce.len() + ct.len());
    out.push(FORMAT);
    out.extend_from_slice(nonce.as_slice());
    out.extend_from_slice(&ct);
    Ok(out)
}

pub fn open(key: &Key, blob: &[u8]) -> Result<Vec<u8>, String> {
    if blob.len() < 1 + 24 + 16 {
        return Err("blob too short".into());
    }
    if blob[0] != FORMAT {
        return Err(format!("unknown format version {}", blob[0]));
    }
    let nonce = XNonce::from_slice(&blob[1..25]);
    let cipher = XChaCha20Poly1305::new(key.into());
    cipher
        .decrypt(nonce, &blob[25..])
        .map_err(|_| "could not decrypt — wrong key or damaged data".to_string())
}

/// Every note gets its own key, derived from the tier's master key and the note id.
pub fn note_key(master: &Key, note_id: &str) -> Key {
    let hk = Hkdf::<Sha256>::new(Some(b"scribe-note-v1"), master);
    let mut out = [0u8; 32];
    hk.expand(note_id.as_bytes(), &mut out)
        .expect("32 bytes is a valid HKDF length");
    out
}

/* ------------------------------------------------------------ machine key */

/// Created once and kept in the Credential Manager. Used for the protected tier.
pub fn machine_key() -> Result<Key, String> {
    let entry = keyring::Entry::new("com.wardn.scribe", MACHINE_KEY_ENTRY)
        .map_err(|e| format!("credential store unavailable: {e}"))?;

    if let Ok(existing) = entry.get_password() {
        if let Ok(bytes) = hex_decode(&existing) {
            if bytes.len() == 32 {
                let mut k = [0u8; 32];
                k.copy_from_slice(&bytes);
                return Ok(k);
            }
        }
    }

    let mut k = [0u8; 32];
    OsRng.fill_bytes(&mut k);
    entry
        .set_password(&hex_encode(&k))
        .map_err(|e| format!("could not store the machine key: {e}"))?;
    Ok(k)
}

/* -------------------------------------------------------------- the vault */

#[derive(Serialize, Deserialize, Default)]
pub struct VaultMeta {
    /// Argon2id salt for the passphrase.
    pub salt: String,
    /// The vault key, sealed under the passphrase key. Proves the passphrase and
    /// keeps the actual key independent of it, so the passphrase can change later.
    pub wrapped: String,
    /// The same vault key sealed under a recovery-code key, with its own salt.
    pub recovery_salt: String,
    pub recovery_wrapped: String,
}

pub fn vault_path(dir: &Path) -> PathBuf {
    dir.join("vault.json")
}

pub fn vault_exists(dir: &Path) -> bool {
    vault_path(dir).exists()
}

fn read_meta(dir: &Path) -> Option<VaultMeta> {
    serde_json::from_str(&fs::read_to_string(vault_path(dir)).ok()?).ok()
}

/// Deliberately expensive: 64 MiB and 3 passes. A guess costs real time.
fn derive(passphrase: &str, salt: &str) -> Result<Key, String> {
    let params = Params::new(64 * 1024, 3, 1, Some(32)).map_err(|e| e.to_string())?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = [0u8; 32];
    argon
        .hash_password_into(passphrase.as_bytes(), salt.as_bytes(), &mut out)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn random_salt() -> String {
    let mut s = [0u8; 16];
    OsRng.fill_bytes(&mut s);
    hex_encode(&s)
}

/// Human-typable, unambiguous, and long enough that guessing is hopeless.
fn recovery_code() -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut raw = [0u8; 20];
    OsRng.fill_bytes(&mut raw);
    let mut out = String::new();
    for (i, b) in raw.iter().enumerate() {
        if i > 0 && i % 5 == 0 {
            out.push('-');
        }
        out.push(ALPHABET[(*b as usize) % ALPHABET.len()] as char);
    }
    out
}

pub fn create_vault(dir: &Path, passphrase: &str) -> Result<String, String> {
    if vault_exists(dir) {
        return Err("A vault already exists on this machine.".into());
    }
    if passphrase.chars().count() < 8 {
        return Err("Use a passphrase of at least 8 characters.".into());
    }

    let mut vault_key = [0u8; 32];
    OsRng.fill_bytes(&mut vault_key);

    let salt = random_salt();
    let mut pass_key = derive(passphrase, &salt)?;
    let wrapped = hex_encode(&seal(&pass_key, &vault_key)?);
    pass_key.zeroize();

    let code = recovery_code();
    let recovery_salt = random_salt();
    let mut rec_key = derive(&code, &recovery_salt)?;
    let recovery_wrapped = hex_encode(&seal(&rec_key, &vault_key)?);
    rec_key.zeroize();
    vault_key.zeroize();

    let meta = VaultMeta {
        salt,
        wrapped,
        recovery_salt,
        recovery_wrapped,
    };
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    fs::write(
        vault_path(dir),
        serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;

    Ok(code)
}

pub fn unlock_vault(dir: &Path, passphrase: &str) -> Result<Key, String> {
    let meta = read_meta(dir).ok_or("No vault on this machine yet.")?;
    let mut pass_key = derive(passphrase, &meta.salt)?;
    let blob = hex_decode(&meta.wrapped)?;
    let result = open(&pass_key, &blob).map_err(|_| "That passphrase is wrong.".to_string());
    pass_key.zeroize();

    let bytes = result?;
    if bytes.len() != 32 {
        return Err("The vault file is damaged.".into());
    }
    let mut k = [0u8; 32];
    k.copy_from_slice(&bytes);
    Ok(k)
}

pub fn unlock_with_recovery(dir: &Path, code: &str) -> Result<Key, String> {
    let meta = read_meta(dir).ok_or("No vault on this machine yet.")?;
    let normalised = code.trim().to_uppercase();
    let mut rec_key = derive(&normalised, &meta.recovery_salt)?;
    let blob = hex_decode(&meta.recovery_wrapped)?;
    let result = open(&rec_key, &blob).map_err(|_| "That recovery code is wrong.".to_string());
    rec_key.zeroize();

    let bytes = result?;
    let mut k = [0u8; 32];
    k.copy_from_slice(&bytes);
    Ok(k)
}

/* -------------------------------------------------- portable encrypted file */

/// Magic so the format is recognisable and a wrong file fails loudly.
const FILE_MAGIC: &[u8] = b"SCRIBE-ENC-1\n";

/// Writes a note to a file that is useless without the passphrase.
///
/// Deliberately *not* keyed to this machine: an encrypted note you export should
/// open on another computer if you know the passphrase, otherwise it is a backup
/// that cannot be restored.
pub fn export_encrypted(path: &Path, text: &str, passphrase: &str) -> Result<(), String> {
    if passphrase.chars().count() < 8 {
        return Err("Use a passphrase of at least 8 characters.".into());
    }
    let salt = random_salt();
    let mut key = derive(passphrase, &salt)?;
    let sealed = seal(&key, text.as_bytes());
    key.zeroize();
    let sealed = sealed?;

    let mut out = Vec::new();
    out.extend_from_slice(FILE_MAGIC);
    out.extend_from_slice(salt.as_bytes());
    out.push(b'\n');
    out.extend_from_slice(&sealed);

    let tmp = path.with_extension("scribe-tmp");
    fs::write(&tmp, &out).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub fn import_encrypted(path: &Path, passphrase: &str) -> Result<String, String> {
    let raw = fs::read(path).map_err(|e| e.to_string())?;
    if !raw.starts_with(FILE_MAGIC) {
        return Err("That is not an encrypted Scribe file.".into());
    }
    let rest = &raw[FILE_MAGIC.len()..];
    let nl = rest
        .iter()
        .position(|b| *b == b'\n')
        .ok_or("The file is damaged.")?;
    let salt = String::from_utf8_lossy(&rest[..nl]).to_string();

    let mut key = derive(passphrase, &salt)?;
    let opened = open(&key, &rest[nl + 1..]);
    key.zeroize();

    let bytes = opened.map_err(|_| "That passphrase is wrong.".to_string())?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

/* ------------------------------------------------------------------- hex */

pub fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    if s.len() % 2 != 0 {
        return Err("bad hex length".into());
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| e.to_string()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seal_and_open_round_trip() {
        let key = [7u8; 32];
        let blob = seal(&key, b"secret text").unwrap();
        assert_ne!(&blob[1..], b"secret text");
        assert_eq!(open(&key, &blob).unwrap(), b"secret text");
    }

    #[test]
    fn the_wrong_key_cannot_open_it() {
        let blob = seal(&[7u8; 32], b"secret text").unwrap();
        assert!(open(&[8u8; 32], &blob).is_err());
    }

    #[test]
    fn tampering_is_detected() {
        let key = [7u8; 32];
        let mut blob = seal(&key, b"secret text").unwrap();
        let last = blob.len() - 1;
        blob[last] ^= 0xff;
        assert!(open(&key, &blob).is_err());
    }

    #[test]
    fn each_note_gets_a_different_key() {
        let master = [3u8; 32];
        assert_ne!(note_key(&master, "note-a"), note_key(&master, "note-b"));
        assert_eq!(note_key(&master, "note-a"), note_key(&master, "note-a"));
    }

    #[test]
    fn an_exported_file_holds_no_plaintext_and_needs_the_passphrase() {
        const CANARY: &str = "CANARY-EXPORT-9911";
        let dir = std::env::temp_dir().join("scribe-export-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("note.scribe");

        export_encrypted(&p, CANARY, "a good passphrase").unwrap();

        let raw = fs::read(&p).unwrap();
        assert!(
            !String::from_utf8_lossy(&raw).contains(CANARY),
            "plaintext ended up in the exported file"
        );
        assert_eq!(import_encrypted(&p, "a good passphrase").unwrap(), CANARY);
        assert!(import_encrypted(&p, "the wrong one").is_err());
    }

    #[test]
    fn vault_round_trips_by_passphrase_and_by_recovery_code() {
        let dir = std::env::temp_dir().join("scribe-vault-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let code = create_vault(&dir, "correct horse battery").unwrap();
        let by_pass = unlock_vault(&dir, "correct horse battery").unwrap();
        let by_code = unlock_with_recovery(&dir, &code).unwrap();

        assert_eq!(by_pass, by_code);
        assert!(unlock_vault(&dir, "wrong passphrase").is_err());
    }
}
