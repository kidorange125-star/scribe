//! Byte-accurate text file IO.
//!
//! The rule: whatever encoding and line endings a file arrived with, it leaves with.
//! Scribe never silently normalises CRLF to LF or re-encodes a Windows-1252 file as UTF-8.
//! The editor works in `\n` internally; conversion happens only at the disk boundary.

use encoding_rs::{Encoding, UTF_16BE, UTF_16LE, UTF_8};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TextFile {
    pub text: String,
    /// encoding_rs label, e.g. "UTF-8", "windows-1252", or our own "UTF-16LE"/"UTF-16BE"
    pub encoding: String,
    pub bom: bool,
    /// "LF" | "CRLF" | "CR"
    pub eol: String,
}

fn eol_seq(eol: &str) -> &'static str {
    match eol {
        "CRLF" => "\r\n",
        "CR" => "\r",
        _ => "\n",
    }
}

/// Pick the dominant line ending. Ties and empty files fall back to the platform default,
/// which on Windows is CRLF — matching what Notepad would have written.
fn detect_eol(s: &str) -> String {
    let bytes = s.as_bytes();
    let (mut crlf, mut lf, mut cr) = (0usize, 0usize, 0usize);
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    crlf += 1;
                    i += 1;
                } else {
                    cr += 1;
                }
            }
            b'\n' => lf += 1,
            _ => {}
        }
        i += 1;
    }
    if crlf == 0 && lf == 0 && cr == 0 {
        return default_eol().to_string();
    }
    if crlf >= lf && crlf >= cr {
        "CRLF".into()
    } else if lf >= cr {
        "LF".into()
    } else {
        "CR".into()
    }
}

pub fn default_eol() -> &'static str {
    if cfg!(windows) {
        "CRLF"
    } else {
        "LF"
    }
}

/// Collapse every flavour of line ending to `\n` for the editor buffer.
fn to_lf(s: &str) -> String {
    if !s.contains('\r') {
        return s.to_string();
    }
    s.replace("\r\n", "\n").replace('\r', "\n")
}

pub fn read_text_file(path: &Path) -> io::Result<TextFile> {
    let bytes = fs::read(path)?;
    let (text, encoding, bom) = decode(&bytes);
    let eol = detect_eol(&text);
    Ok(TextFile {
        text: to_lf(&text),
        encoding,
        bom,
        eol,
    })
}

fn decode(bytes: &[u8]) -> (String, String, bool) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let (s, _) = UTF_8.decode_without_bom_handling(&bytes[3..]);
        return (s.into_owned(), "UTF-8".into(), true);
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (s, _) = UTF_16LE.decode_without_bom_handling(&bytes[2..]);
        return (s.into_owned(), "UTF-16LE".into(), true);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (s, _) = UTF_16BE.decode_without_bom_handling(&bytes[2..]);
        return (s.into_owned(), "UTF-16BE".into(), true);
    }
    // No BOM. Clean UTF-8 is overwhelmingly the common case, so try it exactly first —
    // a guesser would sometimes mislabel short UTF-8 files as a legacy codepage.
    if let Ok(s) = std::str::from_utf8(bytes) {
        return (s.to_string(), "UTF-8".into(), false);
    }
    let mut det = chardetng::EncodingDetector::new();
    det.feed(bytes, true);
    let enc: &'static Encoding = det.guess(None, true);
    let (s, _) = enc.decode_without_bom_handling(bytes);
    (s.into_owned(), enc.name().to_string(), false)
}

fn encode(text: &str, encoding: &str, bom: bool) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::with_capacity(text.len() + 3);
    match encoding {
        // encoding_rs decodes UTF-16 but does not encode to it, so do it by hand.
        "UTF-16LE" => {
            if bom {
                out.extend_from_slice(&[0xFF, 0xFE]);
            }
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
        }
        "UTF-16BE" => {
            if bom {
                out.extend_from_slice(&[0xFE, 0xFF]);
            }
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_be_bytes());
            }
        }
        label => {
            let enc = Encoding::for_label(label.as_bytes()).unwrap_or(UTF_8);
            if bom && enc == UTF_8 {
                out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            }
            let (bytes, _, _) = enc.encode(text);
            out.extend_from_slice(&bytes);
        }
    }
    out
}

fn tmp_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".scribe-tmp");
    path.with_file_name(name)
}

/// Write via a temp file + rename so a crash mid-save can never leave a truncated file.
/// On Windows `fs::rename` maps to MoveFileEx with MOVEFILE_REPLACE_EXISTING.
pub fn write_text_file(
    path: &Path,
    text_lf: &str,
    encoding: &str,
    bom: bool,
    eol: &str,
) -> io::Result<()> {
    let seq = eol_seq(eol);
    let restored = if seq == "\n" {
        text_lf.to_string()
    } else {
        text_lf.replace('\n', seq)
    };
    let bytes = encode(&restored, encoding, bom);

    let tmp = tmp_path(path);
    {
        use std::io::Write;
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crlf_survives_a_round_trip() {
        let original = "alpha\r\nbeta\r\ngamma";
        let dir = std::env::temp_dir().join("scribe-test-crlf");
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.txt");
        fs::write(&p, original.as_bytes()).unwrap();

        let f = read_text_file(&p).unwrap();
        assert_eq!(f.eol, "CRLF");
        assert_eq!(f.text, "alpha\nbeta\ngamma");

        write_text_file(&p, &f.text, &f.encoding, f.bom, &f.eol).unwrap();
        assert_eq!(fs::read(&p).unwrap(), original.as_bytes());
    }

    #[test]
    fn lf_stays_lf() {
        let original = "one\ntwo\n";
        let dir = std::env::temp_dir().join("scribe-test-lf");
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("b.txt");
        fs::write(&p, original.as_bytes()).unwrap();

        let f = read_text_file(&p).unwrap();
        assert_eq!(f.eol, "LF");
        write_text_file(&p, &f.text, &f.encoding, f.bom, &f.eol).unwrap();
        assert_eq!(fs::read(&p).unwrap(), original.as_bytes());
    }

    #[test]
    fn utf8_bom_is_preserved() {
        let mut original = vec![0xEF, 0xBB, 0xBF];
        original.extend_from_slice("héllo\r\n".as_bytes());
        let dir = std::env::temp_dir().join("scribe-test-bom");
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("c.txt");
        fs::write(&p, &original).unwrap();

        let f = read_text_file(&p).unwrap();
        assert!(f.bom);
        assert_eq!(f.encoding, "UTF-8");
        assert_eq!(f.eol, "CRLF");
        write_text_file(&p, &f.text, &f.encoding, f.bom, &f.eol).unwrap();
        assert_eq!(fs::read(&p).unwrap(), original);
    }
}
