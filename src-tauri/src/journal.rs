//! Crash-safe journaled autosave.
//!
//! Every edit is appended to a per-buffer log as one splice record before the UI
//! acknowledges it. A periodic snapshot collapses the log so replay stays cheap.
//!
//! Two levels of durability, kept distinct because conflating them is a lie:
//!   * written  — handed to the OS. Survives the app being killed. This is per keystroke.
//!   * flushed  — fsynced. Survives power loss. This is batched (see SYNC_EVERY / SYNC_AFTER).
//! The status bar shows which one you have.
//!
//! Offsets are UTF-16 code units, not bytes, so they match the JavaScript side exactly.

use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// fsync after this many appends...
const SYNC_EVERY: u32 = 48;
/// ...or this long since the last one, whichever comes first.
const SYNC_AFTER: Duration = Duration::from_millis(1200);
/// Collapse the log into a snapshot once it gets this long.
const SNAPSHOT_EVERY: u32 = 400;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Splice {
    /// start offset, in UTF-16 code units
    pub s: usize,
    /// number of code units deleted
    pub d: usize,
    /// inserted text
    pub i: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct Ack {
    pub written: bool,
    pub flushed: bool,
    pub pending: u32,
}

pub struct Journal {
    id: String,
    dir: PathBuf,
    log: BufWriter<File>,
    since_sync: u32,
    since_snapshot: u32,
    last_sync: Instant,
}

fn log_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.log"))
}

fn snap_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.snap"))
}

impl Journal {
    pub fn open(dir: &Path, id: &str) -> std::io::Result<Journal> {
        fs::create_dir_all(dir)?;
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_path(dir, id))?;
        Ok(Journal {
            id: id.to_string(),
            dir: dir.to_path_buf(),
            log: BufWriter::new(file),
            since_sync: 0,
            since_snapshot: 0,
            last_sync: Instant::now(),
            })
    }

    pub fn append(&mut self, sp: &Splice) -> std::io::Result<Ack> {
        let mut line = serde_json::to_string(sp).unwrap_or_else(|_| "{\"s\":0,\"d\":0,\"i\":\"\"}".into());
        line.push('\n');
        self.log.write_all(line.as_bytes())?;
        // Leave the BufWriter empty so the bytes are in the OS's hands, not ours.
        // This is what makes a hard process kill survivable.
        self.log.flush()?;

        self.since_sync += 1;
        self.since_snapshot += 1;

        let mut flushed = false;
        if self.since_sync >= SYNC_EVERY || self.last_sync.elapsed() >= SYNC_AFTER {
            self.log.get_ref().sync_data()?;
            self.since_sync = 0;
            self.last_sync = Instant::now();
            flushed = true;
        }
        Ok(Ack {
            written: true,
            flushed,
            pending: self.since_sync,
        })
    }

    pub fn should_snapshot(&self) -> bool {
        self.since_snapshot >= SNAPSHOT_EVERY
    }

    /// Write the full text, then truncate the log. Order matters: the snapshot must be
    /// durable before the log it replaces is discarded.
    pub fn snapshot(&mut self, text: &str) -> std::io::Result<()> {
        let snap = snap_path(&self.dir, &self.id);
        let tmp = snap.with_extension("snap-tmp");
        {
            let mut f = File::create(&tmp)?;
            f.write_all(text.as_bytes())?;
            f.sync_all()?;
        }
        fs::rename(&tmp, &snap)?;

        // Windows opens append-mode handles without FILE_WRITE_DATA, so set_len() on the
        // live handle is denied. Swap in a freshly truncated one instead.
        self.log.flush()?;
        let fresh = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(log_path(&self.dir, &self.id))?;
        fresh.sync_all()?;
        self.log = BufWriter::new(fresh);

        self.since_snapshot = 0;
        self.since_sync = 0;
        self.last_sync = Instant::now();
        Ok(())
    }

    pub fn sync(&mut self) -> std::io::Result<()> {
        self.log.flush()?;
        self.log.get_ref().sync_data()?;
        self.since_sync = 0;
        self.last_sync = Instant::now();
        Ok(())
    }

    pub fn discard(dir: &Path, id: &str) {
        let _ = fs::remove_file(log_path(dir, id));
        let _ = fs::remove_file(snap_path(dir, id));
    }
}

fn apply(units: &mut Vec<u16>, sp: &Splice) {
    let start = sp.s.min(units.len());
    let end = start.saturating_add(sp.d).min(units.len());
    let ins: Vec<u16> = sp.i.encode_utf16().collect();
    units.splice(start..end, ins);
}

/// Replay snapshot + log. A torn final record (killed mid-write) fails to parse and
/// simply ends the replay — everything before it is still good.
pub fn recover(dir: &Path, id: &str) -> String {
    let base = fs::read_to_string(snap_path(dir, id)).unwrap_or_default();
    let mut units: Vec<u16> = base.encode_utf16().collect();
    if let Ok(log) = fs::read_to_string(log_path(dir, id)) {
        for line in log.lines() {
            if line.is_empty() {
                continue;
            }
            match serde_json::from_str::<Splice>(line) {
                Ok(sp) => apply(&mut units, &sp),
                Err(_) => break,
            }
        }
    }
    String::from_utf16_lossy(&units)
}

/// Buffer ids that have anything on disk, used to rebuild the session at startup.
pub fn known_ids(dir: &Path) -> Vec<String> {
    let mut ids = Vec::new();
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if let Some(stem) = name.strip_suffix(".log") {
                ids.push(stem.to_string());
            }
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("scribe-journal-{name}"));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn replays_appends_in_order() {
        let d = scratch("order");
        let mut j = Journal::open(&d, "b1").unwrap();
        for (i, ch) in "hello".chars().enumerate() {
            j.append(&Splice {
                s: i,
                d: 0,
                i: ch.to_string(),
            })
            .unwrap();
        }
        j.sync().unwrap();
        assert_eq!(recover(&d, "b1"), "hello");
    }

    #[test]
    fn replays_deletes_and_replacements() {
        let d = scratch("splice");
        let mut j = Journal::open(&d, "b1").unwrap();
        j.append(&Splice { s: 0, d: 0, i: "abcdef".into() }).unwrap();
        j.append(&Splice { s: 1, d: 3, i: "X".into() }).unwrap();
        j.sync().unwrap();
        assert_eq!(recover(&d, "b1"), "aXef");
    }

    #[test]
    fn snapshot_then_more_edits() {
        let d = scratch("snap");
        let mut j = Journal::open(&d, "b1").unwrap();
        j.append(&Splice { s: 0, d: 0, i: "base".into() }).unwrap();
        j.snapshot("base").unwrap();
        j.append(&Splice { s: 4, d: 0, i: "+more".into() }).unwrap();
        j.sync().unwrap();
        assert_eq!(recover(&d, "b1"), "base+more");
    }

    #[test]
    fn a_torn_final_record_does_not_lose_earlier_ones() {
        let d = scratch("torn");
        let mut j = Journal::open(&d, "b1").unwrap();
        j.append(&Splice { s: 0, d: 0, i: "good".into() }).unwrap();
        j.sync().unwrap();
        drop(j);
        // simulate a kill in the middle of writing the next record
        let mut f = OpenOptions::new().append(true).open(log_path(&d, "b1")).unwrap();
        f.write_all(b"{\"s\":4,\"d\":0,\"i\":\"ba").unwrap();
        f.sync_data().unwrap();
        assert_eq!(recover(&d, "b1"), "good");
    }

    #[test]
    fn offsets_are_utf16_so_astral_chars_survive() {
        let d = scratch("astral");
        let mut j = Journal::open(&d, "b1").unwrap();
        // "😀" is two UTF-16 code units
        j.append(&Splice { s: 0, d: 0, i: "😀ok".into() }).unwrap();
        j.append(&Splice { s: 2, d: 0, i: "-".into() }).unwrap();
        j.sync().unwrap();
        assert_eq!(recover(&d, "b1"), "😀-ok");
    }
}
