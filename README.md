# Scribe

A notepad that opens instantly, never loses a character, and never asks you to
configure it.

Tauri 2 + Rust + vanilla TypeScript. No framework, no runtime dependencies, no
network calls unless you explicitly turn AI on and press the key.

```
npm install
npm run tauri dev                  # development
npm run tauri build                # release binary + installer
cd src-tauri && cargo test --lib   # journal + encoding tests
```

## What it is

Built from a specific reading of what people complain about in note apps:
bloat, being made to organise before capturing, slow launch, sync that eats
data, lock-in, and AI arriving uninvited. Scribe answers those and deliberately
does not try to be a knowledge base.

## The three positions

**1. No onboarding.** There is no wizard, no account, no first-run questions.
The first launch opens a welcome note that is ordinary text in an ordinary
buffer — select all, delete, and the onboarding is gone. The app is typable in
the first frame.

**2. Consent is contextual, and permanent either way.** Everything that reaches
outside the machine or edits your text is off. Scribe never prompts on first
run. It asks at the moment you reach for the feature — press `Ctrl+J` and the
AI question appears then, once. Answer no and it is recorded as a permanent
decline: no re-prompt, no upsell banner, no badge on the settings icon. Settings
(`Ctrl+,`) is always there if you change your mind.

**3. Durability is visible.** The strip in the bottom-right corner is the
journal, live. Amber marks are appends that reached the OS; blue marks are
appends that have been fsynced. The distinction is real and the UI does not
blur it — see below.

## The interface

Every choice here answers something specific people say about note app UIs.

**A reading measure, but only when it applies.** Long lines measurably hurt: text
wider than ~80 characters gets skipped far more often than text in the 60–70 range,
and 66 characters is the classic target. So with soft wrap **on**, the text narrows
to a 72-character column and centres. With wrap **off** you are looking at logs,
CSVs and code, where truncating the column would be actively wrong, so it stays
full width. The rule is the mode, not a preference to fiddle with.

**A command palette (`Ctrl+K`), because the shortcut list lived in a note you are
told to delete.** That was a real hole. The palette lists every action with its
shortcut beside it, which is how people discover shortcuts without reading docs —
search beats menus, and your hands stay on the keyboard. Type a number in it to
jump to that line (`Ctrl+G` opens it pre-filled).

**Zen mode (`Ctrl+Shift+Z`)** hides the tab strip and status bar, leaving only
text. Consistently the most-requested writing UI feature there is.

**Line numbers**, shown only with wrap off — with wrap on, one logical line becomes
several rows and a number beside each would be lying. The gutter renders only the
numbers currently on screen, so a 100k-line file costs the same as a short one.

**Theme: system, light or dark**, explicitly selectable rather than only following
the OS. Dark is a warm near-black (`#151917`), not `#000` — flat black loses the
sense of a page and makes the journal marks glare. The Windows title bar is
switched to match, because a bright caption bar over a dark editor is precisely
the half-finished dark mode people complain about.

**Text size** with `Ctrl+=` / `Ctrl+-` / `Ctrl+0`.

**No sidebar.** Cluttered sidebars are a recurring complaint and a notepad does not
need a file tree; tabs plus find plus the palette cover navigation.

## How the crash safety works

Every edit is turned into one splice record (`{start, deleted, inserted}`) and
appended to a per-note log **before** the change is acknowledged. Offsets are
UTF-16 code units so the JavaScript and Rust sides agree exactly, including on
emoji and other astral-plane characters.

Two levels of durability, kept distinct because conflating them would be a lie:

| level | what it means | when |
|---|---|---|
| **written** | handed to the OS, out of the app's buffers | every keystroke |
| **flushed** | `fsync`ed to the physical disk | every 48 appends, every 1.2s while typing, and 1.2s after you stop |

So: killing the process — crash, Task Manager, `Stop-Process -Force` — loses
nothing. A power cut can lose up to the last flush interval. Per-keystroke
fsync would thrash the disk for a guarantee almost nobody needs, so the app
batches it and shows you which one you currently have.

Every 400 appends the log is collapsed into a snapshot and truncated, so replay
at startup stays fast. A record torn in half by a kill fails to parse, ends the
replay there, and everything before it is still recovered.

There are no save dialogs anywhere, including on close. Closing a note with
unsaved text keeps its journal and `Ctrl+Shift+T` brings it back; only an empty,
never-saved note is actually discarded.

## Files keep their bytes

Files are read as bytes. BOM first, then strict UTF-8, then `chardetng` as a
fallback guess. Line endings are detected and preserved. The editor works in
`\n` internally and converts back at the disk boundary, so a CRLF file stays
CRLF and a Windows-1252 file is not silently promoted to UTF-8. Both are shown
in the status bar and both are clickable to override. Saves go through a temp
file and an atomic rename, so a crash mid-save cannot truncate the original.

## The optional account

Scribe is a local app and stays one. There is no sign-in wall, no account prompt
on launch, and nothing degrades if you never make one. Settings (`Ctrl+,`) has an
Account section that is empty until you choose otherwise.

If you do sign in, against [scribe-cloud](../scribe-cloud):

| | Free | Plus |
|---|---|---|
| synced storage | 500 MB | 20 GB |
| monthly model credit | — | $0.75 |
| hosted model | — | Scribe v1 |

**Plus is granted by a code.** Nothing in the app takes payment.

### Bring your own storage

Point Scribe at any S3-compatible bucket you control — your own R2, Backblaze B2,
MinIO, S3 — with no account, no quota and no server of ours in the middle. Settings
→ Your own storage, fill in endpoint / bucket / region / keys, then **test
connection**, which writes a small object and reads it back so the answer means
"this works" rather than "the credentials parsed".

Notes are stored as `scribe/<uuid>.txt` with the title in object metadata.

This is implemented in Rust rather than the webview deliberately: a browser request
to a bucket requires CORS configured on that bucket, which almost nobody has done.
A native client has no such problem.

The conflict rule is the same — keep both copies — but the mechanism is weaker. The
managed backend rejects a stale write server-side against `baseUpdatedAt`. A plain
bucket has no such endpoint, so Scribe does a `HEAD` immediately before writing.
That is a smaller window, not a closed one: two devices writing the same note within
the same second on your own bucket can still end in last-writer-wins.

### Sync

A cloud and a small round badge appear in the status bar once you sign in. The
cloud is the state of your text — click it to sync now, or to keep the note you're
reading out of sync entirely. The badge carries the first letter of your email and
opens usage when clicked.

Sync is armed by typing and fires four seconds after you stop; it is never a
background poll. Notes carry a UUID separate from their local journal key, so two
devices cannot collide.

**When the same note changed in both places, Scribe keeps both.** The other
device's copy arrives as a new note ending in `(from another device)` and this
device's version takes the server slot. It never merges and never picks a winner
quietly — silent conflict resolution is where the data-loss reports in the research
came from. Verified against the live backend: a second device's edit survived as a
separate local note while the first device's version stayed intact.

Empty, never-synced notes stay local until they contain something.

## Three tiers of note

| tier | stored as | key | who can read it |
|---|---|---|---|
| **plain** | ordinary `.txt` + plaintext journal | none | anything on the machine |
| **protected** | encrypted at rest | machine key in the Windows Credential Manager | you, and agents via the MCP server |
| **secure** | encrypted at rest | Argon2id from a passphrase you type, in memory only | you, while unlocked |

Plain is the default and stays the default — plenty of people want a text editor and
nothing more.

**Encrypted notes are created encrypted; there is no "make this one secure".**
Converting would be a lie. A note that has already synced has its plaintext sitting
on the server, and one already saved as `.txt` has it sitting on disk; re-keying the
journal afterwards retracts neither. So the Security menu offers **New secure note**
and **New protected note**, plus **Move this note into a new secure note** — which
copies the text into a fresh encrypted note, deletes the synced copy from the server,
discards the original's journal, and tells you plainly if a plaintext `.txt` file is
still lying around for you to delete.

**Encrypted notes are never written as plain text.** `Ctrl+S` on one does not fall
through to the ordinary save path; it redirects to **Export encrypted**, which writes
a sealed `.scribe` file — magic header, Argon2id salt, XChaCha20-Poly1305 body. That
file is keyed to a passphrase rather than to this machine, so a backup you can't
restore elsewhere isn't the result. **Open encrypted…** reads one back.

Verified by test: an exported file contains no plaintext, opens with the right
passphrase, and refuses the wrong one.

**The journal is encrypted too.** That is the part most designs miss: Scribe writes
every keystroke to a log, so encrypting only the saved file would leave a complete
plaintext copy on disk. Each journal record is sealed individually with its own
nonce, so append-only replay and crash recovery both still work — a record torn by a
kill fails authentication instead of failing to parse, which ends replay at the same
place it always did. `session.json` omits the text of encrypted notes entirely
rather than storing a copy.

Verified by test: with a key set, a canary string appears in **no file the journal
writes**, recovery returns the exact text with the right key, and returns something
else with the wrong one.

Secure notes are excluded from sync and from the assistant by construction, not by a
checkbox. `Ctrl+Shift+L` is the panic key: it drops the master key, empties every
secure buffer from memory and re-seals the tabs. `Ctrl+Shift+U` unlocks again. A
recovery code is generated once at vault creation — it is never stored in readable
form and cannot be shown twice.

## Agent notes (MCP server)

`scribe-mcp.exe` is a second binary that speaks MCP over stdio. It opens no socket
and listens on no port.

```jsonc
// claude_desktop_config.json / any MCP client
{
  "mcpServers": {
    "scribe": {
      "command": "C:\\Users\\you\\Projects\\Scribe\\src-tauri\\target\\release\\scribe-mcp.exe",
      "env": { "SCRIBE_MCP_ALLOW_DIR": "C:\\Users\\you\\scribe-secrets" }
    }
  }
}
```

| tool | does |
|---|---|
| `stash_secret` | store an API key, encrypted. **Write-only.** |
| `move_secret` | write a stored secret into a file. Returns path and byte count. |
| `save_note` / `read_note` / `search_notes` | fast lookup instead of searching the disk |
| `scribe_list` / `scribe_read` / `scribe_write` | the notes in the desktop app |
| `cloud_list` / `cloud_read` / `cloud_write` / `cloud_delete` | your synced notes |
| `list_items` / `forget` | housekeeping |

**There is no tool that returns a secret's value.** That is structural: no code path
in that binary writes a secret into a tool result. `read_note` refuses if the name
belongs to a secret. Verified — the canary value appears nowhere in a full session
transcript exercising every tool.

`move_secret` is confined to `SCRIBE_MCP_ALLOW_DIR` (default `~/scribe-secrets`).
Without that, it would be an arbitrary-file-write primitive that a prompt-injected
agent could aim at a shell profile or a startup folder. A destination outside the
root is refused.

**Secure-tier notes are invisible to it** by construction — that process has no path
to the passphrase, so it cannot list or read them even if asked.

Honest limit: protected notes are encrypted with a *machine* key. That defends a
copied disk and other user accounts. It does not defend against code already running
as you, which includes this server. Anything you would not hand an agent, put in the
secure tier instead.

## Formatting

`Ctrl+Shift+F` shows a format bar; it is hidden by default and stays hidden until
you ask for it. Bold, italic, strikethrough, inline code, links, headings, bullet
and numbered lists, checklists, quotes and dividers — all as **Markdown**, so notes
remain ordinary `.txt` that any editor can open, the journal keeps working on plain
text, and encoding and line endings are untouched.

Font family and size are in the same bar. Those are *display* settings — how the
text looks on your screen, not something written into the file. Per-character colour
would mean giving up plain text, which is the one thing this app will not trade.

## The assistant panel

`Ctrl+J` opens a side panel that can see the note you're looking at. The model
selector at the top picks where it runs:

- **Scribe v1** — hosted, needs Plus, metered against your monthly credit.
- **On this machine** — Ollama, llama.cpp, LM Studio. Unmetered, nothing leaves.
- **Your key** — any OpenAI-compatible endpoint. Unmetered, billed to you.

All three can edit the note, through two tools (`edit_note`, `replace_text`). An
applied edit goes through the same journal path as a keystroke, so it is crash-safe
and `Ctrl+Z` undoes it like anything else.

The hosted key never ships in this binary — it lives on the server, which
authenticates the account and meters the spend before calling the model.

## AI: local or hosted, your choice

Off by default. When enabled, settings offers two providers:

- **On this machine** — any OpenAI-compatible local server (Ollama, llama.cpp,
  LM Studio). Default `http://localhost:11434/v1/chat/completions`. Nothing
  leaves the computer.
- **Hosted API** — endpoint, model and key you supply.

`Ctrl+J` acts on the selection and only sends anything at that moment. The
request is a plain `fetch` from the webview, which keeps the binary free of an
HTTP/TLS stack.

## Measured, on this machine

Windows 11, release build, production binary (`tauri build`), measured externally
with a stopwatch and a marker file the app writes the moment the editor accepts
keys.

| | |
|---|---|
| binary | 9.33 MB, no installer needed |
| window on screen | **~92 ms** |
| typable | **750 ms – 1550 ms** (see below), 3.4 s on first-ever launch |
| ↳ of which Scribe's own JS | **59–65 ms**, stable |
| ↳ of which page load | 172–280 ms from navigation start |
| ↳ of which WebView2 + process start | **580–1270 ms**, the variable part |
| memory, whole process tree | 164 MB private / 366 MB working set, 7 processes |
| ↳ of which `scribe.exe` | 5.2 MB private |
| CPU when idle | 0 ms over 3 s |

**Read the startup row honestly.** The design goal was a notepad typable in under
100 ms. It is not. The window paints in ~92 ms — in the right background colour,
so it *looks* instant — but the editor does not take a keystroke for the better
part of a second.

That figure moved between measurement sessions: 1550 ms warm on one run, 746 ms
warm on another, same machine and same binary. The difference is OS file-cache
warmth for the WebView2 runtime and how many notes the session had to restore —
**not** anything in this codebase. The app's own JavaScript is a flat 60 ms in
every run. Everything else is WebView2 starting six renderer processes before the
page begins loading. Nothing in this repo moves that.

The same holds for memory: `scribe.exe` is 5.2 MB private; Chromium is the other
159 MB.

So the measurements indict the stack, not the app. **If instant launch and a small
footprint are hard requirements, this has to be a native editor — Win32 or
Direct2D with no webview** — and this prototype is then a working specification
of the behaviour rather than the shipping architecture. What Tauri bought was
building and verifying the whole design in one sitting.

One legitimate mitigation is already here: the global hotkey. A notepad that stays
resident pays the 1.5 s once, and every later summon is immediate.

### What is cheap
- Zero framework. ~25 kB of application JavaScript, ~11 kB of CSS.
- No polling loops and no persistent animation frame. The only recurring timer is
  a 1-second clock that runs *while an append is unflushed* and stops itself; the
  flush timer is a one-shot armed by typing; the line-number gutter takes a single
  animation frame per scroll event and none when still.
- Caret readout and search are debounced; the DOM is touched only on change.
- `opt-level=3`, thin LTO, symbols stripped.

## What is deliberately not here

**Cloud sync.** Sync is a storage design, not a switch. Turning it on after
months of local notes means reconciling everything already on disk, and
first-sync reconciliation is exactly where the data-loss reports came from.
Faking it with a toggle that writes a flag would be dishonest, so the settings
row says so plainly and does nothing.

**Typewriter mode and paragraph focus** (dimming everything but the current
paragraph) were considered and cut. Both need a mirrored DOM measurement or an
overlay on every caret move — O(n) work on the hot path of an app whose whole
pitch is that the text path is fast and never loses anything. They are also
long-form-writing features, from the iA Writer and Scrivener category that Scribe
deliberately is not in.

Also out of scope for this prototype: multi-cursor and column select, regex
multi-file replace, split view, and virtualised rendering for multi-gigabyte
files. Search covers open notes, not a folder index.

## Known limits

- Line/column readout counts newlines from the start of the buffer, so it will
  degrade on very large files. Fine for notepad-sized text.
- After a crash, a file-backed note cannot be proven identical to its file, so
  it reopens marked as edited rather than pretending to be clean.
- The API key is stored in plain text in `settings.json` alongside the journals.
- Global hotkey registration fails silently if another app already owns the
  combination.
- **The AI request path is unexercised.** No key ships with this build, no local
  model was running during testing, and no request has ever been made from it.
  The consent flow, provider selection and settings persistence are verified; the
  actual call to either provider is not.
- The app writes a `ready.marker` file on every launch. That is startup
  instrumentation for the measurements above, not a product feature.
- Encoding and line-ending round-tripping is covered by unit tests against the IO
  layer (`cargo test --lib`), not by an end-to-end test through the file dialog.

Storage lives in the app data directory shown at the bottom of the settings
sheet.
