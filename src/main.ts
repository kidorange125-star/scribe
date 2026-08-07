import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";

const MODULE_T0 = performance.now();

/* ------------------------------------------------------------------ types */

interface Settings {
  autocorrect: boolean;
  aiEnabled: boolean;
  aiProvider: "scribe" | "local" | "api";
  aiLocalEndpoint: string;
  aiLocalModel: string;
  aiApiEndpoint: string;
  aiApiModel: string;
  aiApiKey: string;
  syncEnabled: boolean;
  declinedAi: boolean;
  declinedSync: boolean;
  wrap: boolean;
  globalHotkey: string;
  fontSize: number;
  lineNumbers: boolean;
  editorFont: string;
  formatBar: boolean;
  theme: "system" | "light" | "dark";
  cloudUrl: string;
  cloudToken: string;
  cloudEmail: string;
  cloudTier: string;
  syncOn: boolean;
  syncAccount: string;
  byoStorage: boolean;
  byoEndpoint: string;
  byoBucket: string;
  byoRegion: string;
  byoAccessKeyId: string;
  byoSecretAccessKey: string;
}

interface CloudAccount {
  email: string;
  tier: "free" | "plus";
  plusExpiresAt: string | null;
  storage: { usedBytes: number; limitBytes: number };
  credits: { remainingMicroUsd: number; monthlyMicroUsd: number };
  hostedModel: string;
  syncAvailable: boolean;
}

interface Ack {
  written: boolean;
  flushed: boolean;
  pending: number;
}

interface TextFile {
  text: string;
  encoding: string;
  bom: boolean;
  eol: string;
}

interface Boot {
  settings: Settings;
  session: string;
  recovered: Record<string, string>;
  storageDir: string;
  firstRun: boolean;
  sealed?: string[];
  vaultExists?: boolean;
  vaultUnlocked?: boolean;
}

interface Note {
  id: string;
  title: string;
  path: string | null;
  text: string;
  savedText: string;
  encoding: string;
  bom: boolean;
  eol: string;
  caret: number;
  scrollTop: number;
  /** Stable UUID used with the server. Local journal keys stay on `id`. */
  syncId: string;
  syncEnabled: boolean;
  /** Server `updatedAt` of the version this client last saw; 0 means never synced. */
  syncedAt: number;
  /** Text as of that version, so "changed since sync" is answerable offline. */
  syncedText: string;
  /** Lives in the cloud: the local journal is discarded on close, but only ever
   *  after a push has been confirmed. */
  cloudOnly: boolean;
  /** "plain" | "protected" | "secure" */
  tier: Tier;
  /** Encrypted and the key isn't available yet, so the text is not in memory. */
  sealed: boolean;
}

type Tier = "plain" | "protected" | "secure";

interface SessionEntry {
  id: string;
  title: string;
  path: string | null;
  encoding: string;
  bom: boolean;
  eol: string;
  caret: number;
  scrollTop: number;
  syncId?: string;
  syncEnabled?: boolean;
  syncedAt?: number;
  syncedText?: string;
  cloudOnly?: boolean;
  tier?: Tier;
}

/* ------------------------------------------------------------------ state */

let notes: Note[] = [];
let activeId = "";
let settings: Settings;
let storageDir = "";
let defaultEol = "LF";
const closedStack: SessionEntry[] = [];

/**
 * Notes you closed on this device. Closing is not deleting — the note stays on the
 * server and in the Library — but without this the pull half of sync sees a note it
 * has no local copy of and helpfully downloads it again, so every closed tab
 * reappeared a few seconds later.
 */
const dismissed = new Set<string>();

/* ------------------------------------------------------------------- dom */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const editor = $<HTMLTextAreaElement>("editor");
const tabsEl = $<HTMLDivElement>("tabs");
const ticksEl = $<HTMLDivElement>("ticks");
const durabilityEl = $<HTMLSpanElement>("stat-durability");
const caretEl = $<HTMLSpanElement>("stat-caret");
const encodingEl = $<HTMLButtonElement>("stat-encoding");
const eolEl = $<HTMLButtonElement>("stat-eol");
const wrapEl = $<HTMLButtonElement>("stat-wrap");
const findbar = $<HTMLDivElement>("findbar");
const findInput = $<HTMLInputElement>("find-input");
const findCount = $<HTMLSpanElement>("find-count");
const findResults = $<HTMLDivElement>("find-results");
const consentEl = $<HTMLDivElement>("consent");
const consentText = $<HTMLSpanElement>("consent-text");
const consentAccept = $<HTMLSpanElement>("consent-accept");
const sheet = $<HTMLElement>("sheet");
const sheetBackdrop = $<HTMLDivElement>("sheet-backdrop");
const settingRows = $<HTMLDivElement>("setting-rows");
const storagePathEl = $<HTMLSpanElement>("storage-path");
const gutter = $<HTMLDivElement>("gutter");
const gutterInner = $<HTMLDivElement>("gutter-inner");
const palette = $<HTMLDivElement>("palette");
const paletteBackdrop = $<HTMLDivElement>("palette-backdrop");
const paletteInput = $<HTMLInputElement>("palette-input");
const paletteList = $<HTMLDivElement>("palette-list");
const aiEl = $<HTMLElement>("ai");
const aiModelSel = $<HTMLSelectElement>("ai-model");
const aiLogEl = $<HTMLDivElement>("ai-log");
const aiInput = $<HTMLTextAreaElement>("ai-input");
const aiHint = $<HTMLDivElement>("ai-hint");
const cloudEl = $<HTMLButtonElement>("cloud");
const cloudLabel = $<HTMLSpanElement>("cloud-label");
const badgeEl = $<HTMLButtonElement>("badge");
const libraryEl = $<HTMLElement>("library");
const libBody = $<HTMLDivElement>("lib-body");
const libSub = $<HTMLParagraphElement>("lib-sub");
const topState = $<HTMLSpanElement>("topstate");
const menubar = $<HTMLElement>("menubar");
const menuPop = $<HTMLDivElement>("menu-pop");

const active = (): Note | undefined => notes.find((n) => n.id === activeId);

/* --------------------------------------------------------- splice diffing */

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * Smallest single splice that turns `prev` into `next`, measured in UTF-16 code
 * units - the same unit the Rust journal replays in. Boundaries are nudged off the
 * middle of a surrogate pair so a lone half never reaches the journal.
 */
function diff(prev: string, next: string) {
  let s = 0;
  const max = Math.min(prev.length, next.length);
  while (s < max && prev.charCodeAt(s) === next.charCodeAt(s)) s++;
  if (s > 0 && s < prev.length && isHigh(prev.charCodeAt(s - 1)) && isLow(prev.charCodeAt(s))) s--;

  let ep = prev.length;
  let en = next.length;
  while (ep > s && en > s && prev.charCodeAt(ep - 1) === next.charCodeAt(en - 1)) {
    ep--;
    en--;
  }
  if (ep < prev.length && ep > s && isHigh(prev.charCodeAt(ep - 1)) && isLow(prev.charCodeAt(ep))) {
    ep++;
    en++;
  }
  return { s, d: ep - s, i: next.slice(s, en) };
}

/* ------------------------------------------------------- durability strip */

const MAX_TICKS = 24;
let ticks: { flushed: boolean }[] = [];
let lastFlush = 0;
let pending = 0;
let ageTimer: number | null = null;

function renderTicks() {
  ticksEl.replaceChildren(
    ...ticks.map((t) => {
      const el = document.createElement("div");
      el.className = t.flushed ? "tick flushed" : "tick";
      el.style.height = t.flushed ? "11px" : "7px";
      return el;
    })
  );
}

function renderDurability() {
  if (ticks.length === 0) {
    durabilityEl.textContent = "journal empty";
    durabilityEl.removeAttribute("data-state");
    return;
  }
  if (pending > 0) {
    durabilityEl.textContent = `written - ${pending} unflushed`;
    durabilityEl.dataset.state = "pending";
  } else {
    const age = Math.round((Date.now() - lastFlush) / 1000);
    durabilityEl.textContent = age < 1 ? "flushed just now" : `flushed ${age}s ago`;
    durabilityEl.dataset.state = "flushed";
  }
}

function noteAck(ack: Ack) {
  ticks.push({ flushed: false });
  if (ticks.length > MAX_TICKS) ticks = ticks.slice(-MAX_TICKS);
  if (ack.flushed) {
    ticks = ticks.map(() => ({ flushed: true }));
    lastFlush = Date.now();
  }
  pending = ack.pending;
  renderTicks();
  renderDurability();

  if (pending > 0) scheduleIdleFlush();

  // only burn a timer while something is actually unflushed
  if (pending > 0 && ageTimer === null) {
    ageTimer = window.setInterval(() => {
      renderDurability();
      if (pending === 0 && ageTimer !== null) {
        clearInterval(ageTimer);
        ageTimer = null;
      }
    }, 1000);
  }
}

/**
 * The Rust side only reconsiders fsync when the next append arrives, so a burst that
 * ends — you stop typing — would leave its tail written but never flushed. One
 * shot-timer after the last keystroke closes that window. It is not a poll: it is
 * armed by typing and disarms itself.
 */
let idleFlushTimer: number | null = null;

function scheduleIdleFlush() {
  if (idleFlushTimer !== null) clearTimeout(idleFlushTimer);
  idleFlushTimer = window.setTimeout(async () => {
    idleFlushTimer = null;
    if (pending === 0) return;
    try {
      await invoke("flush_all");
      ticks = ticks.map(() => ({ flushed: true }));
      pending = 0;
      lastFlush = Date.now();
      renderTicks();
      renderDurability();
    } catch {
      /* leave the amber state on screen rather than claiming a flush that failed */
    }
  }, 1200);
}

function noteError(msg: string) {
  durabilityEl.textContent = msg;
  durabilityEl.dataset.state = "error";
}

/* --------------------------------------------------------- journal writer */

let chain: Promise<unknown> = Promise.resolve();
let sinceSnapshotCheck = 0;

function journal(note: Note, sp: { s: number; d: number; i: string }) {
  chain = chain
    .then(() =>
      invoke<Ack>("journal_append", {
        id: note.id,
        s: sp.s,
        d: sp.d,
        i: sp.i,
        tier: note.tier,
      })
    )
    .then(async (ack) => {
      noteAck(ack);
      if (++sinceSnapshotCheck >= 50) {
        sinceSnapshotCheck = 0;
        const needs = await invoke<boolean>("journal_needs_snapshot", { id: note.id });
        if (needs)
          await invoke("journal_snapshot", { id: note.id, text: note.text, tier: note.tier });
      }
    })
    .catch((e) => noteError(String(e)));
}

async function seed(note: Note) {
  await invoke("journal_snapshot", { id: note.id, text: note.text, tier: note.tier });
}

/* ------------------------------------------------------------------ vault */

let vaultExists = false;
let vaultUnlocked = false;

/** A one-line password prompt in the consent bar — still no modal dialogs. */
function promptSecret(label: string, accept = "unlock"): Promise<string | null> {
  consentText.textContent = label;
  consentAccept.textContent = accept;
  const input = document.createElement("input");
  input.type = "password";
  input.spellcheck = false;
  input.style.cssText =
    "flex:1;border:0;border-bottom:1px solid var(--rule);background:transparent;" +
    "color:var(--ink);font-family:var(--font-text);font-size:12px;outline:none;" +
    "padding:2px 0;user-select:text;-webkit-user-select:text";
  consentText.after(input);
  consentEl.hidden = false;
  input.focus();

  return new Promise((resolve) => {
    const done = (v: string | null) => {
      input.remove();
      consentEl.hidden = true;
      editor.focus();
      resolve(v);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        done(input.value);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        done(null);
      }
    });
  });
}

async function ensureVault(): Promise<boolean> {
  if (vaultUnlocked) return true;

  if (!vaultExists) {
    const pass = await promptSecret(
      "Choose a passphrase for the vault. There is no way to reset it — write the recovery code down.",
      "create"
    );
    if (!pass) return false;
    try {
      const code = await invoke<string>("vault_create", { passphrase: pass });
      vaultExists = true;
      vaultUnlocked = true;
      // shown once, never recoverable again, so it goes into a real note
      await addNote({
        title: "recovery code",
        text:
          `Scribe vault recovery code\n\n    ${code}\n\n` +
          "This unlocks the vault if you forget the passphrase. It is shown once and\n" +
          "is not stored anywhere in readable form. Write it down somewhere safe, then\n" +
          "delete this note.\n",
      });
      flash("vault created - write the recovery code down");
      return true;
    } catch (e) {
      flash(String(e));
      return false;
    }
  }

  const pass = await promptSecret("Passphrase to unlock the vault", "unlock");
  if (!pass) return false;
  try {
    await invoke("vault_unlock", { passphrase: pass });
    vaultUnlocked = true;
    await unsealAll();
    flash("vault unlocked");
    return true;
  } catch (e) {
    flash(String(e));
    return false;
  }
}

async function unsealAll() {
  for (const n of notes) {
    if (!n.sealed) continue;
    try {
      n.text = await invoke<string>("note_read", { id: n.id });
      n.syncedText = "";
      n.sealed = false;
    } catch {
      /* still locked; leave it sealed */
    }
  }
  // selectNote, not just a re-render: the editor's readOnly flag and placeholder are
  // set there, and without this an unlocked note stayed stubbornly uneditable.
  await loadSealedTitles();
  renderTabs();
  if (activeId) selectNote(activeId);
  renderStatus();
}

/** The panic key. Drops the key, empties every secure buffer from memory. */
async function lockVault() {
  await invoke("vault_lock").catch(() => {});
  vaultUnlocked = false;
  for (const n of notes) {
    if (n.tier === "secure") {
      n.text = "";
      n.syncedText = "";
      n.sealed = true;
    }
  }
  renderTabs();
  if (activeId) selectNote(activeId);
  renderStatus();
  flash("vault locked");
}

/**
 * Encrypted notes are *created* encrypted. There is no "make this one secure"
 * because converting is a lie: a note that has already been synced has its
 * plaintext on the server, and a note already saved as .txt has it on disk. Neither
 * is retracted by re-keying the journal afterwards.
 */
async function newEncryptedNote(tier: Exclude<Tier, "plain">) {
  if (tier === "secure" && !(await ensureVault())) return;
  const n = makeNote({ title: tier === "secure" ? "secure note" : "protected note", tier });
  n.syncEnabled = false;
  notes.push(n);
  await invoke("note_set_tier", { id: n.id, tier });
  await saveTitle(n);
  await seed(n);
  selectNote(n.id);
  saveSessionSoon();
  flash(
    tier === "secure"
      ? "secure note - encrypted with your passphrase, never leaves this machine"
      : "protected note - encrypted at rest, readable by agents"
  );
}

/**
 * Moves an existing note's text into a brand new encrypted one, then removes every
 * copy of the original we are able to remove — the server copy, and the local
 * journal. What we cannot remove is called out rather than glossed over.
 */
async function moveIntoEncrypted(n: Note, tier: Exclude<Tier, "plain">) {
  if (n.sealed) return;
  if (tier === "secure" && !(await ensureVault())) return;

  const text = n.text;
  const hadPlainFile = Boolean(n.path);
  const wasSynced = n.syncedAt > 0;

  const copy = makeNote({ title: `${titleFor(n)}`, tier, text });
  copy.syncEnabled = false;
  notes.push(copy);
  await invoke("note_set_tier", { id: copy.id, tier });
  await saveTitle(copy);
  await seed(copy);

  // Remove the server's plaintext copy before touching anything local.
  if (wasSynced && settings.cloudToken && !byoOn()) {
    try {
      await cloudCall(`/api/notes/${n.syncId}`, "DELETE");
    } catch {
      flash("could not delete the synced copy - remove it from the web app");
    }
  }

  // if the server delete failed, this stops sync resurrecting the plaintext copy
  dismissed.add(n.syncId);
  notes = notes.filter((x) => x.id !== n.id);
  await invoke("journal_discard", { id: n.id }).catch(() => {});

  selectNote(copy.id);
  saveSessionSoon();

  flash(
    hadPlainFile
      ? `moved into a ${tier} note - the old .txt file is still on disk, delete it yourself`
      : wasSynced
        ? `moved into a ${tier} note - the synced copy was deleted`
        : `moved into a ${tier} note`
  );
}

/* ------------------------------------------------------------------ tabs */

function titleFor(n: Note) {
  if (n.sealed) return n.title || "locked note";
  if (n.path) return n.path.split(/[\\/]/).pop() || n.title;
  return n.title || (n.tier === "secure" ? "secure note" : "untitled");
}

/** Titles of secure notes live sealed beside them; fetch them once unlocked. */
async function loadSealedTitles() {
  for (const n of notes) {
    if (n.tier !== "secure" || n.sealed) continue;
    try {
      const t = await invoke<string>("note_title_get", { id: n.id });
      if (t) n.title = t;
    } catch {
      /* no title stored yet */
    }
  }
  renderTabs();
}

async function saveTitle(n: Note) {
  if (n.tier === "plain") return;
  await invoke("note_title_set", { id: n.id, tier: n.tier, title: n.title }).catch(() => {});
}

function isDirty(n: Note) {
  return n.text !== n.savedText;
}

function renderTabs() {
  tabsEl.replaceChildren(
    ...notes.map((n) => {
      const tab = document.createElement("button");
      tab.className = "tab";
      tab.setAttribute("aria-selected", String(n.id === activeId));
      tab.dataset.dirty = String(isDirty(n));
      tab.title = n.path ?? "not saved to a file";

      const dot = document.createElement("span");
      dot.className = "tab-dot";

      const name = document.createElement("span");
      name.className = "tab-name";
      name.textContent = titleFor(n);

      const close = document.createElement("span");
      close.className = "tab-close";
      close.textContent = "×";
      close.setAttribute("role", "button");
      close.setAttribute("aria-label", `Close ${titleFor(n)}`);
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        closeNote(n.id);
      });

      tab.append(dot, name, close);
      tab.addEventListener("click", () => selectNote(n.id));
      return tab;
    })
  );
  renderTop();
}

/* ------------------------------------------------------------ status bar */

let caretTimer: number | null = null;

function scheduleCaret() {
  if (caretTimer !== null) return;
  caretTimer = window.setTimeout(() => {
    caretTimer = null;
    renderCaret();
  }, 45);
}

let totalLines = 1;
let caretLine = 1;

function renderCaret() {
  const v = editor.value;
  const pos = editor.selectionStart;
  // one pass with native indexOf gives both the caret's line and the total
  let total = 1;
  let line = 1;
  let idx = v.indexOf("\n");
  while (idx !== -1) {
    total++;
    if (idx < pos) line++;
    idx = v.indexOf("\n", idx + 1);
  }
  totalLines = total;
  caretLine = line;

  const col = pos - (v.lastIndexOf("\n", pos - 1) + 1) + 1;
  const sel = editor.selectionEnd - editor.selectionStart;
  caretEl.textContent = sel > 0 ? `Ln ${line}, Col ${col} (${sel} sel)` : `Ln ${line}, Col ${col}`;
  renderGutter();
}

/* ------------------------------------------------------------ line numbers */

let lineHeightCache = 0;

function lineHeight() {
  if (!lineHeightCache) {
    lineHeightCache =
      parseFloat(getComputedStyle(editor).lineHeight) || settings.fontSize * 1.65;
  }
  return lineHeightCache;
}

const showGutter = () => settings.lineNumbers && !settings.wrap;

/** Renders only the numbers currently on screen, so a 100k-line file costs the same. */
function renderGutter() {
  if (!showGutter()) {
    gutter.hidden = true;
    return;
  }
  gutter.hidden = false;

  const lh = lineHeight();
  const first = Math.max(0, Math.floor(editor.scrollTop / lh) - 1);
  const visible = Math.ceil(editor.clientHeight / lh) + 3;
  const last = Math.min(totalLines, first + visible);

  const frag = document.createDocumentFragment();
  for (let n = first + 1; n <= last; n++) {
    const d = document.createElement("div");
    d.className = n === caretLine ? "gutter-line current" : "gutter-line";
    d.textContent = String(n);
    frag.appendChild(d);
  }
  gutterInner.replaceChildren(frag);
  gutterInner.style.transform = `translateY(${first * lh - editor.scrollTop}px)`;
  gutter.style.minWidth = `${String(totalLines).length}ch`;
}

let gutterFrame = 0;
function scheduleGutter() {
  if (gutterFrame) return;
  gutterFrame = requestAnimationFrame(() => {
    gutterFrame = 0;
    renderGutter();
  });
}

/* ----------------------------------------------------------------- chrome */

function applyFontSize() {
  document.documentElement.style.setProperty("--editor-size", `${settings.fontSize}px`);
  lineHeightCache = 0;
  renderGutter();
}

async function nudgeFontSize(delta: number) {
  const next = Math.min(28, Math.max(10, settings.fontSize + delta));
  if (next === settings.fontSize) return;
  settings.fontSize = next;
  applyFontSize();
  flash(`text ${next}px`);
  await persistSettings();
}

function applyTheme() {
  const root = document.documentElement;
  if (settings.theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", settings.theme);
  void invoke("set_window_theme", { theme: settings.theme }).catch(() => {});
}

async function cycleTheme() {
  const order: Settings["theme"][] = ["system", "light", "dark"];
  settings.theme = order[(order.indexOf(settings.theme) + 1) % order.length];
  applyTheme();
  flash(`theme: ${settings.theme}`);
  await persistSettings();
}

function setZen(on: boolean) {
  document.body.classList.toggle("zen", on);
  editor.focus();
  renderGutter();
}

const zenOn = () => document.body.classList.contains("zen");

function renderStatus() {
  const n = active();
  if (!n) {
    // Nothing open: the status bar should not keep describing a note that is gone.
    caretEl.textContent = "no note open";
    encodingEl.textContent = "";
    eolEl.textContent = "";
    wrapEl.textContent = "";
    $<HTMLButtonElement>("stat-tier").hidden = true;
    gutter.hidden = true;
    renderCloud();
    return;
  }
  encodingEl.textContent = n.encoding + (n.bom ? " BOM" : "");
  eolEl.textContent = n.eol;
  wrapEl.textContent = settings.wrap ? "wrap" : "no wrap";
  editor.classList.toggle("wrap", settings.wrap);
  editor.setAttribute("wrap", settings.wrap ? "soft" : "off");
  editor.spellcheck = settings.autocorrect;
  editor.setAttribute("autocorrect", settings.autocorrect ? "on" : "off");

  // Encrypted notes have no "unsaved" state to show and no file behind them — the
  // journal in the vault is the storage. Say which, so it never looks unsaved.
  const tierEl = $<HTMLButtonElement>("stat-tier");
  tierEl.hidden = n.tier === "plain";
  if (n.tier !== "plain") {
    const state = n.sealed ? "sealed" : n.tier;
    tierEl.dataset.tier = state;
    tierEl.textContent = n.sealed
      ? "locked"
      : n.tier === "secure"
        ? "in vault"
        : "protected";
    tierEl.title = n.sealed
      ? "Locked. Ctrl+Shift+U unlocks the vault."
      : n.tier === "secure"
        ? "Encrypted with your passphrase and saved continuously in the vault. Never synced, never sent to a model, never written as plain text."
        : "Encrypted at rest and saved continuously in the vault. Readable by agents through the MCP server.";
  }

  renderCaret();
  renderCloud();
}

/* --------------------------------------------------------------- session */

let sessionTimer: number | null = null;

function saveSessionSoon() {
  if (sessionTimer !== null) return;
  sessionTimer = window.setTimeout(() => {
    sessionTimer = null;
    const entries: SessionEntry[] = notes.map((n) => ({
      id: n.id,
      // A secure note's title is sealed in the vault, not left readable here.
      title: n.tier === "secure" ? "" : n.title,
      path: n.path,
      encoding: n.encoding,
      bom: n.bom,
      eol: n.eol,
      caret: n.id === activeId ? editor.selectionStart : n.caret,
      scrollTop: n.id === activeId ? editor.scrollTop : n.scrollTop,
      syncId: n.syncId,
      syncEnabled: n.syncEnabled,
      syncedAt: n.syncedAt,
      // syncedText is a full plaintext copy of the note. For an encrypted note it
      // must not be written here at all — encrypting the journal while leaving a
      // copy in the session file would defeat the whole exercise.
      syncedText: encrypted(n) ? "" : n.syncedText,
      cloudOnly: n.cloudOnly,
      tier: n.tier,
    }));
    // The closed list is persisted too, so Ctrl+Shift+T still works after a restart
    // and a closed note's journal never becomes unreachable.
    void invoke("session_save", {
      json: JSON.stringify({
        activeId,
        entries,
        closed: closedStack.slice(-20),
        dismissed: [...dismissed],
      }),
    }).catch(() => {});
  }, 400);
}

/* ----------------------------------------------------------- note actions */

let counter = 0;
function newId() {
  counter++;
  return `${Date.now().toString(36)}-${counter.toString(36)}`;
}

function makeNote(partial: Partial<Note> = {}): Note {
  return {
    id: newId(),
    title: "untitled",
    path: null,
    text: "",
    savedText: "",
    encoding: "UTF-8",
    bom: false,
    eol: defaultEol,
    caret: 0,
    scrollTop: 0,
    syncId: crypto.randomUUID(),
    syncEnabled: true,
    syncedAt: 0,
    syncedText: "",
    cloudOnly: false,
    tier: "plain",
    sealed: false,
    ...partial,
  };
}

const encrypted = (n: Note) => n.tier !== "plain";

function stash(n: Note) {
  n.caret = editor.selectionStart;
  n.scrollTop = editor.scrollTop;
}

function selectNote(id: string) {
  const cur = active();
  if (cur && cur.id !== id) stash(cur);
  activeId = id;
  const n = active();
  if (!n) {
    if (nothingOpen()) showNothingOpen();
    return;
  }
  editor.readOnly = false;
  // A sealed note shows nothing at all rather than an empty-looking editor you
  // could type into and overwrite.
  editor.readOnly = n.sealed;
  editor.value = n.sealed ? "" : n.text;
  editor.placeholder = n.sealed
    ? "Locked. Ctrl+Shift+U unlocks the vault."
    : "Ctrl+K for commands";
  const caret = Math.min(n.caret, editor.value.length);
  editor.selectionStart = editor.selectionEnd = caret;
  editor.scrollTop = n.scrollTop;
  renderTabs();
  renderStatus();
  saveSessionSoon();
  editor.focus();
}

async function addNote(partial: Partial<Note> = {}, select = true) {
  const n = makeNote(partial);
  notes.push(n);
  await seed(n);
  if (select) selectNote(n.id);
  else renderTabs();
  saveSessionSoon();
  return n;
}

/**
 * Closing never asks a question and never destroys text. An edited note keeps its
 * journal on disk and comes back with Ctrl+Shift+T; only a genuinely empty,
 * never-saved note is discarded outright.
 */
function entryOf(n: Note): SessionEntry {
  return {
    id: n.id,
    title: n.title,
    path: n.path,
    encoding: n.encoding,
    bom: n.bom,
    eol: n.eol,
    caret: n.caret,
    scrollTop: n.scrollTop,
    syncId: n.syncId,
    syncEnabled: n.syncEnabled,
    syncedAt: n.syncedAt,
    syncedText: n.syncedText,
    cloudOnly: n.cloudOnly,
  };
}

function removeNote(n: Note, discardJournal: boolean) {
  if (discardJournal) void invoke("journal_discard", { id: n.id }).catch(() => {});
  const wasActive = activeId === n.id;
  notes = notes.filter((x) => x.id !== n.id);

  // Closing the last note leaves you with nothing open, rather than conjuring a
  // replacement you did not ask for. The Library stands in for the empty editor.
  if (notes.length === 0) {
    showNothingOpen();
    saveSessionSoon();
    return;
  }

  if (wasActive) selectNote(notes[notes.length - 1].id);
  else renderTabs();
  saveSessionSoon();
}

/** The no-notes state: an inert editor and the Library, which cannot be dismissed
 *  because there is nothing behind it to go back to. */
function showNothingOpen() {
  activeId = "";
  editor.value = "";
  editor.readOnly = true;
  editor.placeholder = "";
  renderTabs();
  renderStatus();
  void openLibrary();
}

const nothingOpen = () => notes.length === 0;

function closeNote(id: string) {
  const n = notes.find((x) => x.id === id);
  if (!n) return;
  if (n.id === activeId) stash(n);
  // remember that this one is closed here, so sync does not pull it back
  dismissed.add(n.syncId);

  if (n.cloudOnly) {
    void closeCloudNote(n);
    return;
  }

  const throwaway = n.text.length === 0 && !n.path;
  if (!throwaway) {
    closedStack.push(entryOf(n));
    if (isDirty(n)) flash("closed - kept in the journal, Ctrl+Shift+T brings it back");
  }
  removeNote(n, throwaway);
}

/**
 * A cloud note's local copy is meant to go away on close — but only ever after the
 * upload is confirmed. Every failure path here keeps the journal instead, because
 * "discard the only copy, then try to upload" is the data-loss bug this whole app
 * exists to avoid.
 */
async function closeCloudNote(n: Note) {
  const needsPush = n.syncedAt === 0 || changedSinceSync(n);

  if (needsPush) {
    // Staying open is deliberate. Closing it would leave the only copy in a journal
    // with nothing in the session pointing at it — recoverable in principle, invisible
    // in practice. So the note stays where you can see it until the upload works.
    if (!syncable()) {
      flash("sync is off - this note is still open and still here");
      return;
    }
    let ok = false;
    try {
      ok = (await pushNote(n)) === "ok";
    } catch {
      ok = false;
    }
    if (!ok) {
      flash("couldn't reach the cloud - the note is still open, nothing was discarded");
      return;
    }
  }
  removeNote(n, true);
}

async function reopenClosed() {
  const entry = closedStack.pop();
  if (!entry) {
    flash("no closed notes to reopen");
    return;
  }
  let text = "";
  try {
    const b = await invoke<Boot>("boot");
    text = b.recovered[entry.id] ?? "";
  } catch {
    /* fall through with empty text rather than refusing to reopen */
  }
  // deliberately reopening it means it is no longer dismissed
  if (entry.syncId) dismissed.delete(entry.syncId);
  const n: Note = {
    ...entry,
    text,
    savedText: entry.path ? text : "",
    syncId: entry.syncId ?? crypto.randomUUID(),
    syncEnabled: entry.syncEnabled ?? true,
    syncedAt: entry.syncedAt ?? 0,
    syncedText: entry.syncedText ?? "",
    cloudOnly: entry.cloudOnly ?? false,
    tier: entry.tier ?? "plain",
    sealed: false,
  };
  notes.push(n);
  selectNote(n.id);
  saveSessionSoon();
}

/* ------------------------------------------------------------- file paths */

async function openFile() {
  const picked = await openDialog({ multiple: false, directory: false });
  if (typeof picked !== "string") return;
  const existing = notes.find((n) => n.path === picked);
  if (existing) {
    selectNote(existing.id);
    return;
  }
  try {
    const f = await invoke<TextFile>("open_file", { path: picked });
    await addNote({
      path: picked,
      title: picked.split(/[\\/]/).pop() || "untitled",
      text: f.text,
      savedText: f.text,
      encoding: f.encoding,
      bom: f.bom,
      eol: f.eol,
    });
  } catch (e) {
    flash(`could not open: ${e}`);
  }
}

async function saveNote(forcePicker = false) {
  const n = active();
  if (!n) return;

  // The single most important guard in the app. Writing an encrypted note through
  // the ordinary save path would put its plaintext on disk and undo everything.
  if (encrypted(n)) {
    // It is already saved — continuously, in the vault. There is nothing for Ctrl+S
    // to do except offer the one export that keeps it encrypted.
    flash("already saved in the vault - exporting encrypted instead of .txt");
    await exportEncrypted();
    return;
  }

  let path = n.path;
  if (!path || forcePicker) {
    const picked = await saveDialog({
      defaultPath: path ?? `${n.title}.txt`,
      filters: [{ name: "Text", extensions: ["txt", "md", "log", "json", "csv"] }],
    });
    if (typeof picked !== "string") return;
    path = picked;
  }
  try {
    await invoke("save_file", {
      path,
      text: n.text,
      encoding: n.encoding,
      bom: n.bom,
      eol: n.eol,
    });
    n.path = path;
    n.title = path.split(/[\\/]/).pop() || n.title;
    n.savedText = n.text;
    await invoke("journal_snapshot", { id: n.id, text: n.text });
    renderTabs();
    renderStatus();
    saveSessionSoon();
    flash(`saved - ${n.encoding}${n.bom ? " BOM" : ""} - ${n.eol}`);
  } catch (e) {
    flash(`could not save: ${e}`);
  }
}

/** Writes a sealed file that is useless without the passphrase, and portable. */
async function exportEncrypted() {
  const n = active();
  if (!n || n.sealed) return;
  const picked = await saveDialog({
    defaultPath: `${titleFor(n)}.scribe`,
    filters: [{ name: "Encrypted Scribe note", extensions: ["scribe"] }],
  });
  if (typeof picked !== "string") return;

  const pass = await promptSecret("Passphrase for this file — it is the only way back in", "export");
  if (!pass) return;
  try {
    await invoke("export_encrypted", { path: picked, text: n.text, passphrase: pass });
    flash("exported, encrypted - the passphrase is not stored anywhere");
  } catch (e) {
    flash(String(e));
  }
}

/**
 * Deliberate, explicit decryption to a plain file. Encryption you cannot get back
 * out of is a trap, so this exists — but it says exactly what it is doing first.
 */
async function exportPlain() {
  const n = active();
  if (!n || n.sealed) return;
  if (encrypted(n)) {
    const ok = await askConsent(
      `Write "${titleFor(n)}" out as ordinary readable text? Anything on this machine will be able to read that file.`,
      "write plain text"
    );
    if (!ok) return;
  }
  const picked = await saveDialog({
    defaultPath: `${titleFor(n)}.txt`,
    filters: [{ name: "Text", extensions: ["txt", "md"] }],
  });
  if (typeof picked !== "string") return;
  try {
    await invoke("save_file", {
      path: picked,
      text: n.text,
      encoding: n.encoding,
      bom: n.bom,
      eol: n.eol,
    });
    flash("exported as plain text - that copy is not encrypted");
  } catch (e) {
    flash(`could not export: ${e}`);
  }
}

async function openEncrypted() {
  const picked = await openDialog({
    multiple: false,
    directory: false,
    filters: [{ name: "Encrypted Scribe note", extensions: ["scribe"] }],
  });
  if (typeof picked !== "string") return;
  const pass = await promptSecret("Passphrase for that file", "open");
  if (!pass) return;
  try {
    const text = await invoke<string>("import_encrypted", { path: picked, passphrase: pass });
    if (!(await ensureVault())) return;
    const name = picked.split(/[\\/]/).pop() ?? "imported";
    const n = makeNote({ title: name.replace(/\.scribe$/, ""), tier: "secure", text });
    n.syncEnabled = false;
    notes.push(n);
    await invoke("note_set_tier", { id: n.id, tier: "secure" });
    await seed(n);
    selectNote(n.id);
    saveSessionSoon();
    flash("opened into a secure note");
  } catch (e) {
    flash(String(e));
  }
}

/* ------------------------------------------------------------- flash line */

let flashTimer: number | null = null;
function flash(msg: string) {
  durabilityEl.textContent = msg;
  durabilityEl.removeAttribute("data-state");
  if (flashTimer !== null) clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    flashTimer = null;
    renderDurability();
  }, 3400);
}

/* ------------------------------------------------------------------ find */

let findTimer: number | null = null;

function toggleFind(show: boolean) {
  findbar.hidden = !show;
  if (!show) {
    findResults.hidden = true;
    editor.focus();
  } else {
    findInput.select();
    findInput.focus();
    runFind();
  }
}

function runFind() {
  const q = findInput.value;
  if (!q) {
    findResults.hidden = true;
    findCount.textContent = "";
    return;
  }
  const needle = q.toLowerCase();
  const hits: { note: Note; index: number; line: string; lineNo: number }[] = [];
  for (const n of notes) {
    const hay = n.text.toLowerCase();
    let from = 0;
    while (hits.length < 200) {
      const at = hay.indexOf(needle, from);
      if (at === -1) break;
      const start = n.text.lastIndexOf("\n", at - 1) + 1;
      let end = n.text.indexOf("\n", at);
      if (end === -1) end = n.text.length;
      let lineNo = 1;
      let idx = n.text.indexOf("\n");
      while (idx !== -1 && idx < start) {
        lineNo++;
        idx = n.text.indexOf("\n", idx + 1);
      }
      hits.push({ note: n, index: at, line: n.text.slice(start, end), lineNo });
      from = at + needle.length;
    }
  }
  const inNotes = new Set(hits.map((h) => h.note.id)).size;
  findCount.textContent = hits.length === 0 ? "no matches" : `${hits.length} in ${inNotes}`;
  findResults.hidden = hits.length === 0;
  findResults.replaceChildren(
    ...hits.slice(0, 80).map((h) => {
      const b = document.createElement("button");
      b.className = "hit";
      const where = document.createElement("span");
      where.className = "hit-where";
      where.textContent = `${titleFor(h.note)}:${h.lineNo}`;
      const line = document.createElement("span");
      line.className = "hit-line";
      const at = h.line.toLowerCase().indexOf(needle);
      if (at >= 0) {
        const mark = document.createElement("mark");
        mark.textContent = h.line.slice(at, at + q.length);
        line.append(
          document.createTextNode(h.line.slice(0, at)),
          mark,
          document.createTextNode(h.line.slice(at + q.length))
        );
      } else {
        line.textContent = h.line;
      }
      b.append(where, line);
      b.addEventListener("click", () => {
        if (h.note.id !== activeId) selectNote(h.note.id);
        editor.focus();
        editor.setSelectionRange(h.index, h.index + q.length);
        renderCaret();
      });
      return b;
    })
  );
}

/* ---------------------------------------------------- contextual consent */

let consentResolve: ((ok: boolean) => void) | null = null;

function askConsent(text: string, acceptLabel: string): Promise<boolean> {
  consentText.textContent = text;
  consentAccept.textContent = acceptLabel;
  consentEl.hidden = false;
  return new Promise((resolve) => {
    consentResolve = resolve;
  });
}

function answerConsent(ok: boolean) {
  consentEl.hidden = true;
  const r = consentResolve;
  consentResolve = null;
  editor.focus();
  if (r) r(ok);
}

/* -------------------------------------------------------------------- AI */

interface AiMsg {
  role: "user" | "assistant";
  content: string;
}

interface AiEdit {
  kind: string;
  text?: string;
  find?: string;
  replace?: string;
}

let aiBusy = false;
let aiLog: { who: string; text: string; cls: string }[] = [];
let aiHistory: AiMsg[] = [];

/** Same two tools the backend defines, for the local and bring-your-own-key paths. */
const AI_TOOLS = [
  {
    type: "function",
    function: {
      name: "edit_note",
      description:
        "Replace the entire note with new text. Use when asked to rewrite or restructure the whole note.",
      parameters: {
        type: "object",
        properties: { text: { type: "string", description: "The complete new note text." } },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "replace_text",
      description:
        "Replace the first exact occurrence of `find` with `replace`. Prefer this for small changes.",
      parameters: {
        type: "object",
        properties: {
          find: { type: "string", description: "Exact text to find, copied verbatim." },
          replace: { type: "string", description: "Text to put in its place." },
        },
        required: ["find", "replace"],
      },
    },
  },
];

const aiPanelOpen = () => !aiEl.hidden;

function aiProviderLabel(v: string): string {
  if (v === "scribe") {
    return settings.cloudTier === "plus" ? "Scribe v1" : "Scribe v1 (needs Plus)";
  }
  if (v === "local") return `On this machine - ${settings.aiLocalModel || "no model set"}`;
  return `Your key - ${settings.aiApiModel || "no model set"}`;
}

function renderAiModels() {
  aiModelSel.replaceChildren(
    ...(["scribe", "local", "api"] as const).map((v) => {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = aiProviderLabel(v);
      o.selected = settings.aiProvider === v;
      return o;
    })
  );
}

function renderAiLog() {
  aiLogEl.replaceChildren(
    ...aiLog.map((m) => {
      const d = document.createElement("div");
      d.className = `msg ${m.cls}`;
      if (m.who) {
        const who = document.createElement("span");
        who.className = "msg-who";
        who.textContent = m.who;
        d.appendChild(who);
      }
      d.appendChild(document.createTextNode(m.text));
      return d;
    })
  );
  aiLogEl.scrollTop = aiLogEl.scrollHeight;
}

function aiSay(who: string, text: string, cls = "assistant") {
  aiLog.push({ who, text, cls });
  renderAiLog();
}

/** Applies a model-proposed edit through the same path a keystroke takes, so it
 *  lands in the journal and Ctrl+Z undoes it like anything else. */
function applyAiEdit(edit: AiEdit): string | null {
  if (!active()) return null;
  if (edit.kind === "edit_note" && typeof edit.text === "string") {
    applyExternalEdit(0, editor.value.length, edit.text);
    return "rewrote the note";
  }
  if (edit.kind === "replace_text" && typeof edit.find === "string") {
    const at = editor.value.indexOf(edit.find);
    if (at === -1) return null;
    applyExternalEdit(at, at + edit.find.length, edit.replace ?? "");
    const shown = edit.find.length > 42 ? edit.find.slice(0, 42) + "..." : edit.find;
    return `replaced "${shown}"`;
  }
  return null;
}

function parseToolCall(message: Record<string, unknown>): AiEdit | null {
  const calls = message?.tool_calls as { function?: { name?: string; arguments?: string } }[];
  const call = calls?.[0]?.function;
  if (!call?.name) return null;
  try {
    const args = JSON.parse(call.arguments ?? "{}");
    if (call.name === "edit_note" && typeof args.text === "string") {
      return { kind: "edit_note", text: args.text };
    }
    if (call.name === "replace_text" && typeof args.find === "string") {
      return { kind: "replace_text", find: args.find, replace: String(args.replace ?? "") };
    }
  } catch {
    /* a malformed call means no edit, not a crash */
  }
  return null;
}

async function aiSend() {
  if (aiBusy) return;
  const prompt = aiInput.value.trim();
  if (!prompt) return;
  const note = active();
  if (!note) return;

  if (note.tier === "secure") {
    aiSay("", "This note is in the vault. Its contents are never sent to a model.", "error");
    return;
  }

  aiInput.value = "";
  aiSay("you", prompt, "user");
  aiHistory.push({ role: "user", content: prompt });
  aiBusy = true;
  aiHint.textContent = "thinking...";

  try {
    if (settings.aiProvider === "scribe") {
      await aiViaScribe(note);
    } else {
      await aiDirect(note);
    }
  } catch (e) {
    aiSay("", String(e), "error");
    aiHint.textContent = "";
  } finally {
    aiBusy = false;
  }
}

/** Hosted path: the account's key lives on the server, never in this binary. */
async function aiViaScribe(note: Note) {
  if (!settings.cloudToken) {
    aiSay("", "Sign in from settings (Ctrl+,) to use Scribe v1, or switch model above.", "error");
    aiHint.textContent = "";
    return;
  }
  const res = await cloudCall("/api/ai/chat", "POST", {
    messages: aiHistory.slice(-8),
    note: { title: titleFor(note), text: note.text },
    agentic: true,
  });
  const data = res.data as {
    error?: string;
    reply?: string;
    model?: string;
    edit?: AiEdit;
    creditsRemainingMicroUsd?: number;
  };
  if (res.status < 200 || res.status >= 300) {
    aiSay("", data.error ?? `Request failed (${res.status}).`, "error");
    aiHint.textContent = "";
    return;
  }
  if (data.reply) {
    aiSay(data.model ?? "scribe v1", data.reply, "assistant");
    aiHistory.push({ role: "assistant", content: data.reply });
  }
  if (data.edit) {
    const what = applyAiEdit(data.edit);
    aiSay("", what ? `Edit applied - ${what}. Ctrl+Z undoes it.` : "Suggested an edit that no longer matches the note.", "edit");
  }
  const left = data.creditsRemainingMicroUsd;
  aiHint.textContent =
    typeof left === "number" ? `$${(left / 1e6).toFixed(4)} of this month's credit left` : "";
}

/** Local or bring-your-own-key: the request goes straight from here, unmetered. */
async function aiDirect(note: Note) {
  const local = settings.aiProvider === "local";
  const endpoint = local ? settings.aiLocalEndpoint : settings.aiApiEndpoint;
  const model = local ? settings.aiLocalModel : settings.aiApiModel;
  if (!local && !settings.aiApiKey) {
    aiSay("", "No API key set - settings (Ctrl+,).", "error");
    aiHint.textContent = "";
    return;
  }

  const system = [
    "You are the assistant built into Scribe, a plain-text notepad.",
    "Answer about the note the user is looking at. Be brief; this is a side panel.",
    "When asked to change the note, call a tool rather than pasting the new text.",
    "",
    `Note title: ${titleFor(note)}`,
    "<<<NOTE",
    note.text.slice(0, 24000),
    "NOTE>>>",
  ].join("\n");

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (!local) headers["Authorization"] = `Bearer ${settings.aiApiKey}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, ...aiHistory.slice(-8)],
      tools: AI_TOOLS,
      tool_choice: "auto",
      stream: false,
    }),
  });

  if (!res.ok) {
    aiSay("", `${res.status} from ${local ? "the local model" : "the API"}.`, "error");
    aiHint.textContent = "";
    return;
  }
  const data = await res.json();
  const message = data?.choices?.[0]?.message ?? {};
  const reply: string = message.content ?? "";
  if (reply) {
    aiSay(model, reply, "assistant");
    aiHistory.push({ role: "assistant", content: reply });
  }
  const edit = parseToolCall(message);
  if (edit) {
    const what = applyAiEdit(edit);
    aiSay("", what ? `Edit applied - ${what}. Ctrl+Z undoes it.` : "Suggested an edit that no longer matches the note.", "edit");
  }
  if (!reply && !edit) aiSay("", "The model returned nothing.", "error");
  aiHint.textContent = local ? "running on this machine" : "billed to your own key";
}

function closeAi() {
  aiEl.hidden = true;
  editor.focus();
}

async function openAi() {
  if (!settings.aiEnabled) {
    if (settings.declinedAi) {
      flash("AI is off - settings (Ctrl+,) if you change your mind");
      return;
    }
    const ok = await askConsent(
      "AI is off. Turn it on? Nothing is sent anywhere until you pick a model and ask something.",
      "turn on"
    );
    if (!ok) {
      settings.declinedAi = true;
      await persistSettings();
      flash("left off - Scribe won't ask again");
      return;
    }
    settings.aiEnabled = true;
    await persistSettings();
  }

  aiEl.hidden = false;
  renderAiModels();
  if (aiLog.length === 0) {
    aiSay(
      "",
      "This panel can see the note you're looking at. Pick where the model runs above - Scribe v1 needs Plus, the other two are yours and unmetered.",
      "system"
    );
  }
  renderAiLog();
  aiInput.focus();
}

function aiAction() {
  if (aiPanelOpen()) closeAi();
  else void openAi();
}

/** Route a programmatic edit through the same input path a keystroke takes. */
function applyExternalEdit(start: number, end: number, text: string) {
  editor.focus();
  editor.setSelectionRange(start, end);
  if (!document.execCommand("insertText", false, text)) {
    editor.setRangeText(text, start, end, "end");
    editor.dispatchEvent(new Event("input"));
  }
}

/* -------------------------------------------------------- command palette */

interface Cmd {
  id: string;
  title: string;
  keys?: string;
  run: () => void;
}

function cycleEol() {
  const n = active();
  if (!n) return;
  n.eol = n.eol === "LF" ? "CRLF" : n.eol === "CRLF" ? "CR" : "LF";
  renderStatus();
  saveSessionSoon();
  flash(`will write ${n.eol}`);
}

function cycleEncoding() {
  const n = active();
  if (!n) return;
  const cycle: [string, boolean][] = [
    ["UTF-8", false],
    ["UTF-8", true],
    ["UTF-16LE", true],
    ["windows-1252", false],
  ];
  const at = cycle.findIndex(([e, bom]) => e === n.encoding && bom === n.bom);
  const [enc, bom] = cycle[(at + 1) % cycle.length];
  n.encoding = enc;
  n.bom = bom;
  renderStatus();
  saveSessionSoon();
  flash(`will write ${enc}${bom ? " with BOM" : ""}`);
}

function gotoLine(n: number) {
  const v = editor.value;
  let at = 0;
  for (let i = 1; i < n; i++) {
    const next = v.indexOf("\n", at);
    if (next === -1) {
      at = v.length;
      break;
    }
    at = next + 1;
  }
  editor.focus();
  editor.setSelectionRange(at, at);
  editor.scrollTop = Math.max(0, (n - 1) * lineHeight() - editor.clientHeight / 2);
  renderCaret();
}

function buildCommands(): Cmd[] {
  const cmds: Cmd[] = [
    { id: "new", title: "New note", keys: "Ctrl+N", run: () => void addNote() },
    {
      id: "library",
      title: "Library - every note, here and in the cloud",
      keys: "Ctrl+L",
      run: () => void openLibrary(),
    },
    { id: "new-cloud", title: "New cloud note", run: () => void newCloudNote() },
    {
      id: "new-secure",
      title: "New secure note - passphrase, never leaves this machine",
      run: () => void newEncryptedNote("secure"),
    },
    {
      id: "new-protected",
      title: "New protected note - encrypted at rest, agents can read it",
      run: () => void newEncryptedNote("protected"),
    },
    { id: "export-enc", title: "Export encrypted...", run: () => void exportEncrypted() },
    {
      id: "export-plain",
      title: "Export as plain text (decrypts it)...",
      run: () => void exportPlain(),
    },
    { id: "open-enc", title: "Open encrypted...", run: () => void openEncrypted() },
    { id: "open", title: "Open a file", keys: "Ctrl+O", run: () => void openFile() },
    { id: "save", title: "Save", keys: "Ctrl+S", run: () => void saveNote() },
    { id: "saveas", title: "Save as", keys: "Ctrl+Shift+S", run: () => void saveNote(true) },
    {
      id: "close",
      title: "Close this note (kept in the journal)",
      keys: "Ctrl+W",
      run: () => closeNote(activeId),
    },
    {
      id: "reopen",
      title: "Reopen the last closed note",
      keys: "Ctrl+Shift+T",
      run: () => void reopenClosed(),
    },
    { id: "find", title: "Find across every open note", keys: "Ctrl+F", run: () => toggleFind(true) },
    {
      id: "ai",
      title: aiPanelOpen() ? "Close the assistant" : "Ask a model about this note",
      keys: "Ctrl+J",
      run: () => aiAction(),
    },
    {
      id: "account",
      title: settings.cloudToken
        ? `Account - ${settings.cloudEmail} (${settings.cloudTier || "free"})`
        : "Sign in or create an account (optional)",
      run: openSheet,
    },
    {
      id: "wrap",
      title: settings.wrap ? "Turn soft wrap off" : "Turn soft wrap on",
      keys: "Alt+Z",
      run: async () => {
        settings.wrap = !settings.wrap;
        await persistSettings();
        renderStatus();
      },
    },
    {
      id: "nums",
      title: settings.lineNumbers ? "Hide line numbers" : "Show line numbers",
      run: async () => {
        settings.lineNumbers = !settings.lineNumbers;
        await persistSettings();
        renderGutter();
      },
    },
    {
      id: "zen",
      title: zenOn() ? "Leave zen mode" : "Zen mode - hide everything but the text",
      keys: "Ctrl+Shift+Z",
      run: () => setZen(!zenOn()),
    },
    { id: "bigger", title: "Bigger text", keys: "Ctrl+=", run: () => void nudgeFontSize(1) },
    { id: "smaller", title: "Smaller text", keys: "Ctrl+-", run: () => void nudgeFontSize(-1) },
    {
      id: "theme",
      title: `Theme: ${settings.theme} - switch to ${
        settings.theme === "system" ? "light" : settings.theme === "light" ? "dark" : "system"
      }`,
      run: () => void cycleTheme(),
    },
    { id: "eol", title: "Cycle line endings - LF, CRLF, CR", run: cycleEol },
    { id: "enc", title: "Cycle encoding", run: cycleEncoding },
    { id: "settings", title: "Settings", keys: "Ctrl+,", run: openSheet },
  ];

  if (settings.cloudToken) {
    cmds.push(
      {
        id: "sync-toggle",
        title: settings.syncOn ? "Turn sync off" : "Turn sync on",
        run: async () => {
          settings.syncOn = !settings.syncOn;
          await persistSettings();
          renderCloud();
          if (settings.syncOn) void syncNow(true);
          else flash("sync off - notes stay on this machine");
        },
      },
      { id: "sync-now", title: "Sync now", run: () => void syncNow(true) },
      {
        id: "sync-note",
        title: active()?.syncEnabled
          ? "Keep this note out of sync"
          : "Include this note in sync",
        run: () => {
          const n = active();
          if (!n) return;
          n.syncEnabled = !n.syncEnabled;
          saveSessionSoon();
          renderCloud();
          flash(n.syncEnabled ? "this note will sync" : "this note stays on this machine");
          if (n.syncEnabled) void syncNow(true);
        },
      }
    );
  }
  for (const n of notes) {
    if (n.id === activeId) continue;
    cmds.push({ id: `go:${n.id}`, title: `Switch to ${titleFor(n)}`, run: () => selectNote(n.id) });
  }
  return cmds;
}

let paletteCmds: Cmd[] = [];
let paletteSel = 0;

function filterCommands(q: string): Cmd[] {
  const line = q.trim().match(/^:?(\d+)$/);
  const all = buildCommands();
  const out: Cmd[] = [];
  if (line) {
    const n = Math.max(1, Math.min(totalLines, parseInt(line[1], 10)));
    out.push({ id: "goto", title: `Go to line ${n}`, keys: `of ${totalLines}`, run: () => gotoLine(n) });
  }
  const needle = q.trim().toLowerCase();
  if (!needle) return out.concat(all);
  // every query character in order — forgiving without being noisy
  return out.concat(
    all.filter((c) => {
      const t = c.title.toLowerCase();
      let i = 0;
      for (const ch of needle) {
        i = t.indexOf(ch, i);
        if (i === -1) return false;
        i++;
      }
      return true;
    })
  );
}

function renderPalette() {
  paletteCmds = filterCommands(paletteInput.value);
  if (paletteSel >= paletteCmds.length) paletteSel = Math.max(0, paletteCmds.length - 1);

  if (paletteCmds.length === 0) {
    const empty = document.createElement("div");
    empty.className = "palette-empty";
    empty.textContent = "No command matches that.";
    paletteList.replaceChildren(empty);
    return;
  }

  paletteList.replaceChildren(
    ...paletteCmds.map((c, i) => {
      const b = document.createElement("button");
      b.className = "cmd";
      b.setAttribute("role", "option");
      b.setAttribute("aria-selected", String(i === paletteSel));
      const t = document.createElement("span");
      t.className = "cmd-title";
      t.textContent = c.title;
      b.appendChild(t);
      if (c.keys) {
        const k = document.createElement("span");
        k.className = "cmd-keys";
        k.textContent = c.keys;
        b.appendChild(k);
      }
      b.addEventListener("click", () => {
        closePalette();
        c.run();
      });
      return b;
    })
  );
  paletteList.children[paletteSel]?.scrollIntoView({ block: "nearest" });
}

function openPalette() {
  paletteSel = 0;
  paletteInput.value = "";
  palette.hidden = false;
  paletteBackdrop.hidden = false;
  renderPalette();
  paletteInput.focus();
}

function closePalette() {
  palette.hidden = true;
  paletteBackdrop.hidden = true;
  editor.focus();
}

const paletteOpen = () => !palette.hidden;

/* ------------------------------------------------------------------ cloud */

let cloudAccount: CloudAccount | null = null;

const base = () => settings.cloudUrl.replace(/\/$/, "");

/** Goes through Rust, not the webview — see the note on `http_json`. */
async function cloudCall(
  path: string,
  method = "GET",
  body?: unknown
): Promise<{ status: number; data: Record<string, unknown> }> {
  const reply = await invoke<{ status: number; body: string }>("http_json", {
    method,
    url: `${base()}${path}`,
    token: settings.cloudToken,
    body: body === undefined ? null : JSON.stringify(body),
  });
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(reply.body);
  } catch {
    /* a non-JSON body is reported through the status alone */
  }
  return { status: reply.status, data };
}

async function cloudFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(init.body as string) : undefined;
  const { status, data } = await cloudCall(path, method, body);
  if (status < 200 || status >= 300) {
    throw new Error((data as { error?: string }).error ?? `Request failed (${status}).`);
  }
  return data as T;
}

async function refreshAccount(): Promise<void> {
  if (!settings.cloudToken) {
    cloudAccount = null;
    return;
  }
  try {
    cloudAccount = await cloudFetch<CloudAccount>("/api/account");
    if (cloudAccount.tier !== settings.cloudTier) {
      settings.cloudTier = cloudAccount.tier;
      await persistSettings();
    }
  } catch {
    // A dead token should not look like a working account.
    cloudAccount = null;
  }
  renderCloud();
}

async function cloudAuth(mode: "login" | "signup", email: string, password: string) {
  const data = await cloudFetch<{ token: string; account: { email: string; tier: string } }>(
    `/api/auth/${mode}`,
    { method: "POST", body: JSON.stringify({ email, password }) }
  );
  settings.cloudToken = data.token;
  settings.cloudEmail = data.account.email;
  settings.cloudTier = data.account.tier;
  await persistSettings();
  await refreshAccount();
}

async function cloudSignOut() {
  settings.cloudToken = "";
  settings.cloudEmail = "";
  settings.cloudTier = "";
  settings.syncOn = false;
  cloudAccount = null;
  await persistSettings();
}

const mb = (bytes: number) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;

/* ------------------------------------------------------------------- sync */

type SyncState = "off" | "idle" | "syncing" | "pending" | "synced" | "error";

/** "off" means the feature is off, and is only ever reached through the
 *  settings check below — a sync that simply hasn't run yet is "idle". */
let syncState: SyncState = "idle";
let syncMessage = "";
let syncing = false;
let syncTimer: number | null = null;

interface Manifest {
  notes: { id: string; title: string; bytes: number; deleted: boolean; updatedAt: number }[];
  storage: { usedBytes: number; limitBytes: number };
}

const byoOn = () => settings.byoStorage && Boolean(settings.byoEndpoint && settings.byoBucket);
const syncable = () => settings.syncOn && (byoOn() || Boolean(settings.cloudToken));

const byoConfig = () => ({
  endpoint: settings.byoEndpoint,
  bucket: settings.byoBucket,
  region: settings.byoRegion,
  accessKeyId: settings.byoAccessKeyId,
  secretAccessKey: settings.byoSecretAccessKey,
});

/**
 * Two backends behind one shape. The managed one gets conflict detection from the
 * server (409 against baseUpdatedAt); a plain bucket has no such endpoint, so the
 * check is a HEAD immediately before the write. That is a smaller window, not a
 * closed one — two devices writing the same note within the same second on
 * bring-your-own storage can still have a last-writer-wins outcome.
 */
async function backendList(): Promise<Manifest> {
  if (byoOn()) {
    const rows = await invoke<
      { id: string; title: string; bytes: number; updatedAt: number }[]
    >("byo_list", { config: byoConfig() });
    return {
      notes: rows.map((r) => ({ ...r, deleted: false })),
      storage: { usedBytes: rows.reduce((n, r) => n + r.bytes, 0), limitBytes: 0 },
    };
  }
  return cloudFetch<Manifest>("/api/notes");
}

async function backendGet(id: string): Promise<{ text: string; title: string; updatedAt: number }> {
  if (byoOn()) {
    const raw = await invoke<string>("byo_get", { config: byoConfig(), id });
    return JSON.parse(raw);
  }
  return cloudFetch(`/api/notes/${id}`);
}
const changedSinceSync = (n: Note) => n.text !== n.syncedText;

function setSync(state: SyncState, message = "") {
  syncState = state;
  syncMessage = message;
  if (state === "error" && message) {
    // surfaced to disk as well as the status bar, so a failure is diagnosable
    // without having to read the tooltip
    void invoke("ready", { info: JSON.stringify({ syncError: message }) }).catch(() => {});
  }
  renderCloud();
}

/**
 * Pull, then push, one note at a time.
 *
 * The rule everywhere below: never merge and never silently overwrite. When both
 * sides moved, the server's version is written into a brand new local note and the
 * local version keeps its identity. Two notes, nothing lost, no dialog.
 */
async function syncNow(manual = false) {
  if (!syncable() || syncing) return;
  syncing = true;
  setSync("syncing");

  try {
    const manifest = await backendList();
    const remote = new Map(manifest.notes.map((r) => [r.id, r]));

    // --- pull notes this device has never seen ---
    for (const r of manifest.notes) {
      if (r.deleted) continue;
      if (dismissed.has(r.id)) continue;
      if (notes.some((n) => n.syncId === r.id)) continue;
      const body = await backendGet(r.id);
      const n = await addNote(
        {
          title: body.title,
          text: body.text,
          syncId: r.id,
          syncedAt: body.updatedAt,
          syncedText: body.text,
        },
        false
      );
      await invoke("journal_snapshot", { id: n.id, text: n.text });
    }

    // --- reconcile every local note ---
    for (const n of [...notes]) {
      // Secure notes never leave the machine. This is enforced here rather than
      // relying on syncEnabled having been set correctly somewhere else.
      if (n.tier === "secure" || n.sealed) continue;
      if (!n.syncEnabled) continue;
      const r = remote.get(n.syncId);

      if (r?.deleted) {
        // Deleted elsewhere. Only honour it if this device has nothing unsent.
        if (!changedSinceSync(n)) closeNote(n.id);
        continue;
      }

      const serverMoved = r ? r.updatedAt > n.syncedAt : false;
      // A note that has never reached the server needs pushing even though its text
      // trivially "matches" the empty baseline. Empty scratch notes stay local until
      // they actually contain something.
      const neverSynced = n.syncedAt === 0;
      const localMoved = changedSinceSync(n) || (neverSynced && n.text.length > 0);

      if (serverMoved && !localMoved) {
        const body = await backendGet(n.syncId);
        n.text = body.text;
        n.syncedText = body.text;
        n.syncedAt = body.updatedAt;
        if (n.id === activeId) {
          const caret = editor.selectionStart;
          editor.value = n.text;
          editor.selectionStart = editor.selectionEnd = Math.min(caret, n.text.length);
        }
        await invoke("journal_snapshot", { id: n.id, text: n.text });
        continue;
      }

      if (!localMoved) continue;

      const res = await pushNote(n);
      if (res === "conflict") continue;
    }

    if (!byoOn()) await refreshAccount();
    setSync("synced");
  } catch (e) {
    let detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    // A bare "Failed to fetch" says nothing. Probe the public endpoint so the
    // report distinguishes "no network from this webview" from "this request".
    try {
      const probe = await fetch(`${base()}/api/config`);
      detail += ` | probe /api/config -> ${probe.status}`;
    } catch (pe) {
      detail += ` | probe also failed: ${pe instanceof Error ? pe.message : String(pe)}`;
    }
    setSync("error", detail);
    if (manual) flash(detail);
  } finally {
    syncing = false;
    renderCloud();
  }
}

async function pushNote(n: Note): Promise<"ok" | "conflict" | "error"> {
  if (byoOn()) return pushNoteByo(n);
  const res = await cloudCall(`/api/notes/${n.syncId}`, "PUT", {
    title: titleFor(n),
    text: n.text,
    baseUpdatedAt: n.syncedAt,
  }).catch(() => ({ status: 0, data: {} as Record<string, unknown> }));
  const data = res.data as {
    server?: { text: string; updatedAt: number };
    error?: string;
    updatedAt?: number;
  };

  if (res.status === 409 && data.server) {
    // Both sides moved. Keep the server's copy as a separate note, then let this
    // device's version take the server slot. Neither text is discarded.
    const copy = await addNote(
      {
        title: `${titleFor(n)} (from another device)`,
        text: data.server.text,
        syncId: crypto.randomUUID(),
        syncedAt: 0,
        syncedText: "",
      },
      false
    );
    await invoke("journal_snapshot", { id: copy.id, text: copy.text });
    n.syncedAt = data.server.updatedAt;
    flash("both versions kept - the other device's copy is a new note");
    const retry = await pushNote(n);
    return retry === "ok" ? "conflict" : retry;
  }

  if (res.status === 413) {
    setSync("error", data.error ?? "Out of storage.");
    flash(data.error ?? "Out of storage.");
    return "error";
  }
  if (res.status < 200 || res.status >= 300) {
    setSync("error", data.error ?? `Sync failed (${res.status}).`);
    return "error";
  }

  n.syncedAt = data.updatedAt ?? n.syncedAt;
  n.syncedText = n.text;
  saveSessionSoon();
  return "ok";
}

/** Same conflict rule as the managed backend: if the bucket moved on since the
 *  version we hold, keep both copies rather than overwrite. */
async function pushNoteByo(n: Note): Promise<"ok" | "conflict" | "error"> {
  try {
    const remote = await invoke<number>("byo_stat", { config: byoConfig(), id: n.syncId });
    if (remote > n.syncedAt) {
      const server = await backendGet(n.syncId);
      const copy = await addNote(
        {
          title: `${titleFor(n)} (from another device)`,
          text: server.text,
          syncId: crypto.randomUUID(),
          syncedAt: 0,
          syncedText: "",
        },
        false
      );
      await invoke("journal_snapshot", { id: copy.id, text: copy.text });
      n.syncedAt = server.updatedAt;
      flash("both versions kept - the other device's copy is a new note");
    }
    const updatedAt = await invoke<number>("byo_put", {
      config: byoConfig(),
      id: n.syncId,
      title: titleFor(n),
      text: n.text,
    });
    n.syncedAt = updatedAt;
    n.syncedText = n.text;
    saveSessionSoon();
    return "ok";
  } catch (e) {
    setSync("error", e instanceof Error ? e.message : String(e));
    return "error";
  }
}

/** Armed by typing, disarmed by itself — never a background poll. */
function scheduleSync() {
  if (!syncable()) return;
  setSync("pending");
  if (syncTimer !== null) clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => {
    syncTimer = null;
    void syncNow();
  }, 4000);
}

function renderCloud() {
  const n = active();
  if (!settings.cloudToken && !byoOn()) {
    cloudEl.hidden = true;
    badgeEl.hidden = true;
    return;
  }

  badgeEl.hidden = !settings.cloudToken;
  if (!settings.cloudToken) {
    cloudEl.hidden = false;
    cloudEl.dataset.state = settings.syncOn ? syncState : "off";
    cloudLabel.textContent = settings.syncOn ? `${syncState} · your bucket` : "sync off";
    cloudEl.title = syncMessage || `Your own bucket: ${settings.byoBucket}`;
    return;
  }
  const letter = (settings.cloudEmail || "?").trim().charAt(0).toUpperCase();
  badgeEl.textContent = letter;
  badgeEl.dataset.tier = settings.cloudTier || "free";
  badgeEl.title = `${settings.cloudEmail} — ${settings.cloudTier || "free"}. Click for usage.`;

  cloudEl.hidden = false;
  if (!settings.syncOn) {
    cloudEl.dataset.state = "off";
    cloudLabel.textContent = "sync off";
    cloudEl.title = "Sync is off. Click to turn it on.";
    return;
  }
  if (n && !n.syncEnabled) {
    cloudEl.dataset.state = "off";
    cloudLabel.textContent = "this note: local";
    cloudEl.title = "This note is kept out of sync. Click to include it.";
    return;
  }
  const labels: Record<SyncState, string> = {
    off: "sync off",
    idle: "ready",
    syncing: "syncing",
    pending: "unsent",
    synced: "synced",
    error: "sync error",
  };
  cloudEl.dataset.state = syncState;
  cloudLabel.textContent = labels[syncState];
  cloudEl.title = syncMessage || "Click to sync now.";
}

/* ---------------------------------------------------------------- library */

let libCloud: Manifest["notes"] | null = null;
let libError = "";

const libraryOpen = () => !libraryEl.hidden;

function group(name: string): HTMLDivElement {
  const g = document.createElement("div");
  const h = document.createElement("div");
  h.className = "lib-group-name";
  h.textContent = name;
  g.appendChild(h);
  return g;
}

function libItem(name: string, meta: string, tag: string, onOpen: () => void) {
  const b = document.createElement("button");
  b.className = "lib-item";
  const n = document.createElement("span");
  n.className = "lib-name";
  n.textContent = name;
  b.appendChild(n);
  if (tag) {
    const t = document.createElement("span");
    t.className = "lib-tag";
    t.textContent = tag;
    b.appendChild(t);
  }
  const m = document.createElement("span");
  m.className = "lib-meta";
  m.textContent = meta;
  b.append(m);
  b.addEventListener("click", onOpen);
  return b;
}

function renderLibrary() {
  libSub.textContent = settings.cloudToken
    ? `Signed in as ${settings.cloudEmail}. Notes here are on this machine; notes below that are only in the cloud open a temporary local copy.`
    : "Everything here is on this machine. An account adds a cloud list — entirely optional.";

  const open = group(nothingOpen() ? "Nothing open" : "Open now");
  const openList = document.createElement("div");
  openList.className = "lib-list";
  if (nothingOpen()) {
    const p = document.createElement("div");
    p.className = "lib-empty";
    p.textContent =
      "No notes open. Nothing is lost — anything you closed is below or in the cloud list. Start a new one whenever you like.";
    open.appendChild(p);
  }
  for (const n of notes) {
    openList.appendChild(
      libItem(
        titleFor(n),
        `${n.text.length} chars`,
        n.cloudOnly ? "cloud" : "",
        () => {
          selectNote(n.id);
          closeLibrary();
        }
      )
    );
  }
  open.appendChild(openList);

  const cloud = group("In the cloud");
  const cloudList = document.createElement("div");
  cloudList.className = "lib-list";

  if (!settings.cloudToken) {
    const p = document.createElement("div");
    p.className = "lib-empty";
    p.textContent =
      "Not signed in. Settings (Ctrl+,) has an Account section — free gives 500 MB of synced storage, and a code gives you Plus. Scribe works fully without it.";
    cloud.appendChild(p);
  } else if (libError) {
    const p = document.createElement("div");
    p.className = "lib-empty";
    p.textContent = `The cloud list is unavailable right now (${libError}). Your notes above are unaffected.`;
    cloud.appendChild(p);
  } else if (libCloud === null) {
    const p = document.createElement("div");
    p.className = "lib-empty";
    p.textContent = "Loading...";
    cloud.appendChild(p);
  } else {
    const notHere = libCloud.filter((r) => !notes.some((n) => n.syncId === r.id));
    if (notHere.length === 0) {
      const p = document.createElement("div");
      p.className = "lib-empty";
      p.textContent =
        libCloud.length === 0
          ? "Nothing in the cloud yet. New cloud note puts one there."
          : "Everything in the cloud is already open.";
      cloud.appendChild(p);
    } else {
      for (const r of notHere) {
        cloudList.appendChild(
          libItem(r.title, `${r.bytes} B`, "", () => void openCloudNote(r))
        );
      }
      cloud.appendChild(cloudList);
    }
  }

  const parts = [open];

  // Makes "nothing is lost" checkable rather than a claim: everything you closed
  // is listed here and one click away.
  const stillClosed = closedStack.filter((e) => !notes.some((n) => n.id === e.id));
  if (stillClosed.length) {
    const closed = group("Recently closed");
    const list = document.createElement("div");
    list.className = "lib-list";
    for (const e of [...stillClosed].reverse().slice(0, 25)) {
      list.appendChild(
        libItem(e.title || "untitled", "on this machine", e.tier === "secure" ? "vault" : "", () =>
          void reopenEntry(e)
        )
      );
    }
    closed.appendChild(list);
    parts.push(closed);
  }

  parts.push(cloud);
  libBody.replaceChildren(...parts);
}

/** Reopen one specific closed note, rather than whatever was closed last. */
async function reopenEntry(entry: SessionEntry) {
  const i = closedStack.findIndex((e) => e.id === entry.id);
  if (i >= 0) closedStack.splice(i, 1);
  if (entry.syncId) dismissed.delete(entry.syncId);

  let text = "";
  try {
    text = await invoke<string>("note_read", { id: entry.id });
  } catch {
    /* sealed, or nothing on disk */
  }
  const n: Note = {
    ...entry,
    text,
    savedText: entry.path ? text : "",
    syncId: entry.syncId ?? crypto.randomUUID(),
    syncEnabled: entry.syncEnabled ?? true,
    syncedAt: entry.syncedAt ?? 0,
    syncedText: entry.syncedText ?? "",
    cloudOnly: entry.cloudOnly ?? false,
    tier: entry.tier ?? "plain",
    sealed: entry.tier === "secure" && !vaultUnlocked,
  };
  notes.push(n);
  selectNote(n.id);
  closeLibrary();
  saveSessionSoon();
}

async function openLibrary() {
  libraryEl.hidden = false;
  document.body.classList.add("lib");
  libCloud = null;
  libError = "";
  renderLibrary();
  if (!settings.cloudToken) return;
  try {
    const m = await cloudFetch<Manifest>("/api/notes");
    libCloud = m.notes.filter((n) => !n.deleted);
  } catch (e) {
    libCloud = [];
    libError = e instanceof Error ? e.message : String(e);
  }
  if (libraryOpen()) renderLibrary();
}

function closeLibrary() {
  // With no notes there is nothing to reveal, so the Library stays put.
  if (nothingOpen()) return;
  libraryEl.hidden = true;
  document.body.classList.remove("lib");
  editor.focus();
}

/** Opening from the cloud list gives a temporary local copy: close it and the
 *  local copy goes, once the upload is confirmed. */
async function openCloudNote(r: { id: string; title: string }) {
  // opening it from the Library is the deliberate act that un-dismisses it
  dismissed.delete(r.id);
  const existing = notes.find((n) => n.syncId === r.id);
  if (existing) {
    selectNote(existing.id);
    closeLibrary();
    return;
  }
  try {
    const body = await cloudFetch<{ text: string; title: string; updatedAt: number }>(
      `/api/notes/${r.id}`
    );
    const n = await addNote({
      title: body.title,
      text: body.text,
      syncId: r.id,
      syncedAt: body.updatedAt,
      syncedText: body.text,
      cloudOnly: true,
    });
    await invoke("journal_snapshot", { id: n.id, text: n.text });
    closeLibrary();
  } catch (e) {
    flash(`couldn't open: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function newCloudNote() {
  if (!settings.cloudToken) {
    flash("sign in first - settings (Ctrl+,)");
    closeLibrary();
    openSheet();
    return;
  }
  if (!settings.syncOn) {
    settings.syncOn = true;
    await persistSettings();
    renderCloud();
  }
  await addNote({ title: "untitled", cloudOnly: true });
  closeLibrary();
  flash("cloud note - the local copy goes when you close it");
}

/* ------------------------------------------------------------- format bar */

/**
 * Formatting is Markdown, deliberately. Notes stay ordinary .txt that any editor
 * can open, the journal keeps working on plain text, and encoding and line endings
 * are unaffected. Font and size are *display* settings — how you see the text, not
 * something written into the file. Per-character colour would mean giving up plain
 * text, which is the one thing this app will not trade.
 */
const FONTS: [string, string][] = [
  ["Cascadia Mono", '"Cascadia Mono", Consolas, ui-monospace, monospace'],
  ["Consolas", 'Consolas, ui-monospace, monospace'],
  ["Segoe UI", '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif'],
  ["Georgia", 'Georgia, "Times New Roman", serif'],
  ["System", "system-ui, sans-serif"],
];

/** Wraps the selection, or drops the markers in and puts the caret between them. */
function wrapSelection(before: string, after = before) {
  const n = active();
  if (!n || n.sealed) return;
  const s = editor.selectionStart;
  const e = editor.selectionEnd;
  const sel = editor.value.slice(s, e);
  applyExternalEdit(s, e, `${before}${sel}${after}`);
  if (sel.length === 0) {
    const at = s + before.length;
    editor.setSelectionRange(at, at);
  }
}

/** Applies a prefix to every line the selection touches, toggling it off if present. */
function prefixLines(prefix: string, numbered = false) {
  const n = active();
  if (!n || n.sealed) return;
  const v = editor.value;
  const start = v.lastIndexOf("\n", editor.selectionStart - 1) + 1;
  let end = v.indexOf("\n", editor.selectionEnd);
  if (end === -1) end = v.length;

  const lines = v.slice(start, end).split("\n");
  const allHave = lines.every((l) => l.startsWith(prefix) || (numbered && /^\d+\. /.test(l)));
  const next = lines
    .map((l, i) => {
      if (allHave) return l.replace(numbered ? /^\d+\. / : new RegExp(`^${escapeRe(prefix)}`), "");
      return numbered ? `${i + 1}. ${l}` : `${prefix}${l}`;
    })
    .join("\n");

  applyExternalEdit(start, end, next);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const MARKS: [string, string, string, () => void][] = [
  ["B", "b", "Bold — **text**", () => wrapSelection("**")],
  ["I", "i", "Italic — *text*", () => wrapSelection("*")],
  ["S", "s", "Strikethrough — ~~text~~", () => wrapSelection("~~")],
  ["<>", "code", "Inline code — `text`", () => wrapSelection("`")],
  ["🔗", "", "Link — [text](url)", () => wrapSelection("[", "](url)")],
];

const BLOCKS: [string, string, () => void][] = [
  ["H1", "Heading 1", () => prefixLines("# ")],
  ["H2", "Heading 2", () => prefixLines("## ")],
  ["•", "Bullet list", () => prefixLines("- ")],
  ["1.", "Numbered list", () => prefixLines("", true)],
  ["☐", "Checklist", () => prefixLines("- [ ] ")],
  ["❝", "Quote", () => prefixLines("> ")],
  ["—", "Divider", () => wrapSelection("\n---\n", "")],
];

function buildFormatBar() {
  const marks = $<HTMLDivElement>("fmt-marks");
  marks.replaceChildren(
    ...MARKS.map(([label, cls, title, run]) => {
      const b = document.createElement("button");
      b.className = `fmt-btn ${cls}`;
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", () => {
        run();
        editor.focus();
      });
      return b;
    })
  );

  const blocks = $<HTMLDivElement>("fmt-blocks");
  blocks.replaceChildren(
    ...BLOCKS.map(([label, title, run]) => {
      const b = document.createElement("button");
      b.className = "fmt-btn";
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", () => {
        run();
        editor.focus();
      });
      return b;
    })
  );

  const font = $<HTMLSelectElement>("fmt-font");
  font.replaceChildren(
    ...FONTS.map(([name, stack]) => {
      const o = document.createElement("option");
      o.value = stack;
      o.textContent = name;
      o.selected = settings.editorFont === stack;
      return o;
    })
  );
  font.addEventListener("change", async () => {
    settings.editorFont = font.value;
    applyEditorFont();
    await persistSettings();
  });

  const size = $<HTMLSelectElement>("fmt-size");
  size.replaceChildren(
    ...[11, 12, 13, 14, 16, 18, 20, 24].map((n) => {
      const o = document.createElement("option");
      o.value = String(n);
      o.textContent = `${n}px`;
      o.selected = settings.fontSize === n;
      return o;
    })
  );
  size.addEventListener("change", async () => {
    settings.fontSize = Number(size.value);
    applyFontSize();
    await persistSettings();
  });
}

function applyEditorFont() {
  document.documentElement.style.setProperty(
    "--font-text",
    settings.editorFont || FONTS[0][1]
  );
  lineHeightCache = 0;
  renderGutter();
}

const formatBarOpen = () => !$<HTMLElement>("formatbar").hidden;

async function toggleFormatBar(on = !formatBarOpen()) {
  $<HTMLElement>("formatbar").hidden = !on;
  settings.formatBar = on;
  if (on) buildFormatBar();
  await persistSettings();
  editor.focus();
}

/* ---------------------------------------------------------------- menubar */

interface MenuItem {
  label?: string;
  keys?: string;
  run?: () => void;
  checked?: boolean;
  disabled?: boolean;
  sep?: boolean;
}

const SEP: MenuItem = { sep: true };

function exec(cmd: string) {
  editor.focus();
  document.execCommand(cmd);
}

const MENUS: { name: string; items: () => MenuItem[] }[] = [
  {
    name: "File",
    items: () => [
      { label: "New note", keys: "Ctrl+N", run: () => void addNote() },
      { label: "New cloud note", run: () => void newCloudNote() },
      { label: "New secure note", run: () => void newEncryptedNote("secure") },
      { label: "New protected note", run: () => void newEncryptedNote("protected") },
      { label: "Open file...", keys: "Ctrl+O", run: () => void openFile() },
      { label: "Open encrypted...", run: () => void openEncrypted() },
      SEP,
      { label: "Save", keys: "Ctrl+S", run: () => void saveNote() },
      { label: "Save as...", keys: "Ctrl+Shift+S", run: () => void saveNote(true) },
      SEP,
      { label: "Close note", keys: "Ctrl+W", run: () => closeNote(activeId) },
      {
        label: "Reopen closed note",
        keys: "Ctrl+Shift+T",
        disabled: closedStack.length === 0,
        run: () => void reopenClosed(),
      },
      SEP,
      { label: "Library", keys: "Ctrl+L", run: () => void openLibrary() },
    ],
  },
  {
    name: "Edit",
    items: () => [
      { label: "Undo", keys: "Ctrl+Z", run: () => exec("undo") },
      { label: "Redo", keys: "Ctrl+Y", run: () => exec("redo") },
      SEP,
      { label: "Cut", keys: "Ctrl+X", run: () => exec("cut") },
      { label: "Copy", keys: "Ctrl+C", run: () => exec("copy") },
      {
        label: "Paste",
        keys: "Ctrl+V",
        run: async () => {
          try {
            const t = await navigator.clipboard.readText();
            editor.focus();
            document.execCommand("insertText", false, t);
          } catch {
            flash("clipboard unavailable - Ctrl+V works");
          }
        },
      },
      SEP,
      { label: "Select all", keys: "Ctrl+A", run: () => editor.select() },
      { label: "Find...", keys: "Ctrl+F", run: () => toggleFind(true) },
    ],
  },
  {
    name: "Format",
    items: () => {
      const n = active();
      return [
        {
          label: "Format bar",
          keys: "Ctrl+Shift+F",
          checked: formatBarOpen(),
          run: () => void toggleFormatBar(),
        },
        { label: "Soft wrap", keys: "Alt+Z", checked: settings.wrap, run: () => void toggleWrap() },
        SEP,
        { label: "Bigger text", keys: "Ctrl+=", run: () => void nudgeFontSize(1) },
        { label: "Smaller text", keys: "Ctrl+-", run: () => void nudgeFontSize(-1) },
        {
          label: "Reset text size",
          keys: "Ctrl+0",
          run: () => {
            settings.fontSize = 14;
            applyFontSize();
            void persistSettings();
          },
        },
        SEP,
        ...(["LF", "CRLF", "CR"] as const).map((e) => ({
          label: `Line endings: ${e}`,
          checked: n?.eol === e,
          run: () => {
            if (!n) return;
            n.eol = e;
            renderStatus();
            saveSessionSoon();
            flash(`will write ${e}`);
          },
        })),
        SEP,
        { label: "Cycle encoding", run: cycleEncoding },
      ];
    },
  },
  {
    name: "View",
    items: () => [
      {
        label: "Line numbers",
        checked: settings.lineNumbers,
        run: async () => {
          settings.lineNumbers = !settings.lineNumbers;
          await persistSettings();
          renderGutter();
        },
      },
      { label: "Zen mode", keys: "Ctrl+Shift+Z", checked: zenOn(), run: () => setZen(!zenOn()) },
      SEP,
      ...(["system", "light", "dark"] as const).map((t) => ({
        label: `Theme: ${t}`,
        checked: settings.theme === t,
        run: async () => {
          settings.theme = t;
          applyTheme();
          await persistSettings();
        },
      })),
      SEP,
      { label: "Assistant", keys: "Ctrl+J", checked: aiPanelOpen(), run: () => aiAction() },
    ],
  },
  {
    name: "Cloud",
    items: () => {
      const n = active();
      const signedIn = Boolean(settings.cloudToken);
      return [
        { label: "Library", keys: "Ctrl+L", run: () => void openLibrary() },
        { label: "New cloud note", disabled: !signedIn, run: () => void newCloudNote() },
        SEP,
        { label: "Sync now", disabled: !signedIn, run: () => void syncNow(true) },
        {
          label: "Sync",
          checked: settings.syncOn,
          disabled: !signedIn,
          run: async () => {
            settings.syncOn = !settings.syncOn;
            await persistSettings();
            renderCloud();
            renderTop();
            if (settings.syncOn) void syncNow(true);
          },
        },
        {
          label: "Sync this note",
          checked: n?.syncEnabled ?? false,
          disabled: !signedIn || !n,
          run: () => {
            if (!n) return;
            n.syncEnabled = !n.syncEnabled;
            saveSessionSoon();
            renderCloud();
            if (n.syncEnabled) void syncNow(true);
          },
        },
        SEP,
        {
          label: signedIn ? `Account: ${settings.cloudEmail}` : "Sign in...",
          run: () => void refreshAccount().then(() => openSheet()),
        },
      ];
    },
  },
  {
    name: "Security",
    items: () => {
      const n = active();
      return [
        { label: "New secure note", run: () => void newEncryptedNote("secure") },
        { label: "New protected note", run: () => void newEncryptedNote("protected") },
        SEP,
        {
          label: "Move this note into a new secure note",
          disabled: !n || n.tier === "secure" || n.sealed,
          run: () => n && void moveIntoEncrypted(n, "secure"),
        },
        {
          label: "Move this note into a new protected note",
          disabled: !n || n.tier !== "plain",
          run: () => n && void moveIntoEncrypted(n, "protected"),
        },
        SEP,
        {
          label: "Export encrypted...",
          disabled: !n || n.sealed,
          run: () => void exportEncrypted(),
        },
        {
          label: "Export as plain text...",
          disabled: !n || n.sealed,
          run: () => void exportPlain(),
        },
        { label: "Open encrypted...", run: () => void openEncrypted() },
        SEP,
        {
          label: `This note: ${n?.tier ?? "plain"}`,
          disabled: true,
          run: () => {},
        },
        SEP,
        {
          label: vaultUnlocked ? "Lock the vault now" : "Unlock the vault",
          keys: vaultUnlocked ? "Ctrl+Shift+L" : "Ctrl+Shift+U",
          run: () => (vaultUnlocked ? void lockVault() : void ensureVault()),
        },
      ];
    },
  },
  {
    name: "Help",
    items: () => [
      { label: "All commands...", keys: "Ctrl+K", run: openPalette },
      { label: "Settings", keys: "Ctrl+,", run: openSheet },
      SEP,
      {
        label: "Where your notes are kept",
        run: () => {
          flash(storageDir);
        },
      },
    ],
  },
];

async function toggleWrap() {
  settings.wrap = !settings.wrap;
  await persistSettings();
  renderStatus();
}

let openMenu = -1;

function closeMenu() {
  openMenu = -1;
  menuPop.hidden = true;
  for (const b of Array.from(menubar.children)) b.setAttribute("aria-expanded", "false");
}

function showMenu(i: number) {
  const btn = menubar.children[i] as HTMLButtonElement;
  if (!btn) return;
  openMenu = i;
  for (const b of Array.from(menubar.children)) b.setAttribute("aria-expanded", "false");
  btn.setAttribute("aria-expanded", "true");

  menuPop.replaceChildren(
    ...MENUS[i].items().map((it) => {
      if (it.sep) {
        const d = document.createElement("div");
        d.className = "menu-sep";
        return d;
      }
      const b = document.createElement("button");
      b.className = "menu-item";
      if (it.checked) b.dataset.checked = "true";
      if (it.disabled) b.disabled = true;
      const l = document.createElement("span");
      l.className = "mi-label";
      l.textContent = it.label ?? "";
      b.appendChild(l);
      if (it.keys) {
        const k = document.createElement("span");
        k.className = "mi-keys";
        k.textContent = it.keys;
        b.appendChild(k);
      }
      b.addEventListener("click", () => {
        closeMenu();
        it.run?.();
      });
      return b;
    })
  );

  const r = btn.getBoundingClientRect();
  menuPop.hidden = false;
  menuPop.style.left = `${Math.min(r.left, window.innerWidth - menuPop.offsetWidth - 8)}px`;
  menuPop.style.top = `${r.bottom}px`;
}

function buildMenubar() {
  menubar.replaceChildren(
    ...MENUS.map((m, i) => {
      const b = document.createElement("button");
      b.className = "menu-top";
      b.textContent = m.name;
      b.setAttribute("aria-expanded", "false");
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        if (openMenu === i) closeMenu();
        else showMenu(i);
      });
      // once one menu is open, sliding across the bar opens the others
      b.addEventListener("mouseenter", () => {
        if (openMenu !== -1 && openMenu !== i) showMenu(i);
      });
      return b;
    })
  );
}

function renderTop() {
  const count = notes.length;
  const bits = [count === 0 ? "nothing open" : `${count} note${count === 1 ? "" : "s"}`];
  if (settings.cloudToken && settings.syncOn) bits.push("sync on");
  else if (settings.cloudToken) bits.push("sync off");
  else bits.push("local only");
  topState.textContent = bits.join("  ·  ");
}

/* --------------------------------------------------------------- settings */

async function persistSettings() {
  await invoke("settings_save", { settings }).catch(() => {});
}

function settingRow(
  name: string,
  note: string,
  on: boolean,
  onToggle: (() => void) | null,
  extra?: HTMLElement,
  hideSwitch = false
) {
  const wrap = document.createElement("div");
  wrap.className = "setting";

  const label = document.createElement("div");
  label.className = "setting-name";
  label.textContent = name;
  wrap.append(label);

  if (!hideSwitch) {
    const sw = document.createElement("button");
    sw.className = "switch";
    sw.setAttribute("aria-pressed", String(on));
    sw.textContent = onToggle === null ? "n/a" : on ? "on" : "off";
    if (onToggle === null) {
      sw.disabled = true;
      sw.style.opacity = "0.45";
    } else {
      sw.addEventListener("click", onToggle);
    }
    wrap.append(sw);
  }

  const desc = document.createElement("div");
  desc.className = "setting-note";
  desc.textContent = note;

  wrap.append(desc);
  if (extra) wrap.append(extra);
  return wrap;
}

function field(label: string, value: string, onChange: (v: string) => void, password = false) {
  const f = document.createElement("div");
  f.className = "field";
  const l = document.createElement("label");
  l.textContent = label;
  const i = document.createElement("input");
  i.type = password ? "password" : "text";
  i.value = value;
  i.spellcheck = false;
  i.addEventListener("change", async () => {
    onChange(i.value);
    await persistSettings();
  });
  f.append(l, i);
  return f;
}

function textInput(label: string, value: string, password = false) {
  const f = document.createElement("div");
  f.className = "field";
  const l = document.createElement("label");
  l.textContent = label;
  const i = document.createElement("input");
  i.type = password ? "password" : "text";
  i.value = value;
  i.spellcheck = false;
  f.append(l, i);
  return { field: f, input: i };
}

function accountPanel(): HTMLElement {
  const box = document.createElement("div");
  box.className = "sub";

  const note = document.createElement("div");
  note.className = "sub-note";

  if (!settings.cloudToken) {
    const email = textInput("Email", settings.cloudEmail);
    const pass = textInput("Password", "", true);
    const row = document.createElement("div");
    row.className = "seg";

    const go = async (mode: "login" | "signup") => {
      note.textContent = mode === "login" ? "Signing in..." : "Creating the account...";
      try {
        await cloudAuth(mode, email.input.value.trim(), pass.input.value);
        renderSettings();
        renderAiModels();
        flash(`signed in as ${settings.cloudEmail}`);
      } catch (e) {
        note.textContent = e instanceof Error ? e.message : String(e);
      }
    };

    for (const [mode, label] of [
      ["login", "Sign in"],
      ["signup", "Create account"],
    ] as const) {
      const b = document.createElement("button");
      b.textContent = label;
      b.addEventListener("click", () => void go(mode));
      row.appendChild(b);
    }

    const url = textInput("Server", settings.cloudUrl);
    url.input.addEventListener("change", async () => {
      settings.cloudUrl = url.input.value.trim();
      await persistSettings();
    });

    note.textContent =
      "Optional. Scribe is fully usable with no account — this only adds synced storage and the hosted model.";
    box.append(email.field, pass.field, row, url.field, note);
    return box;
  }

  const who = document.createElement("div");
  who.className = "setting-name";
  who.textContent = `${settings.cloudEmail} — ${settings.cloudTier || "free"}`;
  box.appendChild(who);

  if (cloudAccount) {
    const s = cloudAccount.storage;
    const c = cloudAccount.credits;
    const lines = [
      `Storage: ${mb(s.usedBytes)} of ${mb(s.limitBytes)}`,
      c.monthlyMicroUsd > 0
        ? `Credit: $${(c.remainingMicroUsd / 1e6).toFixed(4)} of $${(c.monthlyMicroUsd / 1e6).toFixed(2)} this month`
        : "Credit: Plus only",
      cloudAccount.syncAvailable ? "" : "Sync storage isn't configured on the server yet.",
    ].filter(Boolean);
    note.textContent = lines.join("\n");
    note.style.whiteSpace = "pre-line";
  } else {
    note.textContent = "Couldn't reach the server. Local notes are unaffected.";
  }
  box.appendChild(note);

  const code = textInput("Redeem a code", "");
  const redeem = document.createElement("button");
  redeem.className = "switch";
  redeem.textContent = "redeem";
  redeem.addEventListener("click", async () => {
    try {
      const r = await cloudFetch<{ message: string }>("/api/codes/redeem", {
        method: "POST",
        body: JSON.stringify({ code: code.input.value }),
      });
      await refreshAccount();
      renderSettings();
      renderAiModels();
      flash(r.message);
    } catch (e) {
      note.textContent = e instanceof Error ? e.message : String(e);
    }
  });
  const codeRow = document.createElement("div");
  codeRow.style.cssText = "display:flex;gap:8px;align-items:flex-end";
  code.field.style.flex = "1";
  codeRow.append(code.field, redeem);

  const syncBtn = document.createElement("button");
  syncBtn.className = "switch";
  syncBtn.setAttribute("aria-pressed", String(settings.syncOn));
  syncBtn.textContent = settings.syncOn ? "sync on" : "sync off";
  syncBtn.addEventListener("click", async () => {
    settings.syncOn = !settings.syncOn;
    await persistSettings();
    renderSettings();
    renderCloud();
    if (settings.syncOn) void syncNow(true);
  });

  const out = document.createElement("button");
  out.className = "switch";
  out.textContent = "sign out";
  out.addEventListener("click", async () => {
    await cloudSignOut();
    renderSettings();
    renderAiModels();
    flash("signed out — local notes untouched");
  });

  const btnRow = document.createElement("div");
  btnRow.style.cssText = "display:flex;gap:8px";
  btnRow.append(syncBtn, out);
  box.append(codeRow, btnRow);
  return box;
}

function byoPanel(): HTMLElement {
  const box = document.createElement("div");
  box.className = "sub";
  const bind = (label: string, get: () => string, set: (v: string) => void, pw = false) => {
    const t = textInput(label, get(), pw);
    t.input.addEventListener("change", async () => {
      set(t.input.value.trim());
      await persistSettings();
    });
    return t.field;
  };
  box.append(
    bind("Endpoint", () => settings.byoEndpoint, (v) => (settings.byoEndpoint = v)),
    bind("Bucket", () => settings.byoBucket, (v) => (settings.byoBucket = v)),
    bind("Region", () => settings.byoRegion, (v) => (settings.byoRegion = v)),
    bind("Access key ID", () => settings.byoAccessKeyId, (v) => (settings.byoAccessKeyId = v)),
    bind("Secret access key", () => settings.byoSecretAccessKey, (v) => (settings.byoSecretAccessKey = v), true)
  );
  const n = document.createElement("div");
  n.className = "sub-note";
  n.textContent =
    "Any S3-compatible bucket — your own R2, Backblaze B2, MinIO, S3. Used instead of the managed bucket, with no account and no quota. Keys are stored in settings.json on this machine.";

  const test = document.createElement("button");
  test.className = "switch";
  test.textContent = "test connection";
  test.addEventListener("click", async () => {
    n.textContent = "Writing a small object and reading it back...";
    try {
      const msg = await invoke<string>("byo_check", { config: byoConfig() });
      n.textContent = `Works. ${msg} Turn sync on and your notes go here.`;
      if (!settings.syncOn) {
        settings.syncOn = true;
        await persistSettings();
      }
      renderCloud();
    } catch (e) {
      n.textContent = `Didn't work: ${e instanceof Error ? e.message : String(e)}`;
    }
  });

  box.append(test, n);
  return box;
}

function aiSubPanel() {
  const box = document.createElement("div");
  box.className = "sub";

  const seg = document.createElement("div");
  seg.className = "seg";
  const choices: [Settings["aiProvider"], string][] = [
    ["local", "On this machine"],
    ["api", "Hosted API"],
  ];
  for (const [key, label] of choices) {
    const b = document.createElement("button");
    b.textContent = label;
    b.setAttribute("aria-pressed", String(settings.aiProvider === key));
    b.addEventListener("click", async () => {
      settings.aiProvider = key;
      await persistSettings();
      renderSettings();
    });
    seg.appendChild(b);
  }
  box.appendChild(seg);

  const note = document.createElement("div");
  note.className = "sub-note";

  if (settings.aiProvider === "local") {
    box.append(
      field("Endpoint", settings.aiLocalEndpoint, (v) => (settings.aiLocalEndpoint = v)),
      field("Model", settings.aiLocalModel, (v) => (settings.aiLocalModel = v))
    );
    note.textContent =
      "Any OpenAI-compatible server running on this computer - Ollama, llama.cpp, LM Studio. Nothing leaves the machine.";
  } else {
    box.append(
      field("Endpoint", settings.aiApiEndpoint, (v) => (settings.aiApiEndpoint = v)),
      field("Model", settings.aiApiModel, (v) => (settings.aiApiModel = v)),
      field("API key", settings.aiApiKey, (v) => (settings.aiApiKey = v), true)
    );
    note.textContent =
      "Selected text is sent to this endpoint when you press Ctrl+J, and only then. The key is stored in settings.json in the folder below.";
  }
  box.appendChild(note);
  return box;
}

function renderSettings() {
  settingRows.replaceChildren(
    settingRow(
      "Spelling and autocorrect",
      "Off means Scribe never alters what you typed. Passwords, log lines and code stay exactly as entered.",
      settings.autocorrect,
      async () => {
        settings.autocorrect = !settings.autocorrect;
        await persistSettings();
        renderSettings();
        renderStatus();
      }
    ),
    settingRow(
      "AI",
      "Ctrl+J acts on the selection. Run a model on this machine, or point it at an API.",
      settings.aiEnabled,
      async () => {
        settings.aiEnabled = !settings.aiEnabled;
        if (settings.aiEnabled) settings.declinedAi = false;
        await persistSettings();
        renderSettings();
      },
      settings.aiEnabled ? aiSubPanel() : undefined
    ),
    settingRow(
      "Account",
      "Entirely optional, and always the last step rather than the first. Free gives 500 MB of synced storage; Plus gives 20 GB and $0.75 of monthly credit for the hosted model. Plus is granted by a code — nothing here takes payment.",
      Boolean(settings.cloudToken),
      null,
      accountPanel(),
      true
    ),
    settingRow(
      "Your own storage",
      "Sync to a bucket you control instead of the managed one. No account, no quota, no server in the middle.",
      settings.byoStorage,
      async () => {
        settings.byoStorage = !settings.byoStorage;
        await persistSettings();
        renderSettings();
      },
      settings.byoStorage ? byoPanel() : undefined
    ),
    settingRow(
      "Soft wrap",
      "Off keeps long log lines on one line and scrolls sideways instead. On, the text narrows to a 72-character column, because lines wider than about 80 characters are measurably harder to read. Alt+Z toggles it.",
      settings.wrap,
      async () => {
        settings.wrap = !settings.wrap;
        await persistSettings();
        renderSettings();
        renderStatus();
      }
    ),
    settingRow(
      "Line numbers",
      "Shown when soft wrap is off. With wrap on, one line becomes several rows and a number beside each would be a lie.",
      settings.lineNumbers,
      async () => {
        settings.lineNumbers = !settings.lineNumbers;
        await persistSettings();
        renderSettings();
        renderGutter();
      }
    )
  );
  storagePathEl.textContent = storageDir;
}

function openSheet() {
  renderSettings();
  sheet.hidden = false;
  sheetBackdrop.hidden = false;
  $<HTMLButtonElement>("sheet-close").focus();
}

function closeSheet() {
  sheet.hidden = true;
  sheetBackdrop.hidden = true;
  editor.focus();
}

/* ---------------------------------------------------------------- welcome */

const WELCOME = `Scribe

This note is just text. Delete it - that's the whole onboarding.

Nothing was configured for you, and nothing will be asked later.
Spelling correction, AI and sync are off. They live in settings
(Ctrl+,) for whenever you want them, and Scribe won't raise them
again on its own.

Your text goes into a journal on every keystroke, before anything
calls it "saved". The strip at the bottom right is that journal:
amber marks are written, blue marks are flushed to disk. Kill
Scribe mid-sentence and the sentence comes back.

Press Ctrl+K. Everything Scribe can do is in there, with its
shortcut next to it, so nothing important lives only in this note
- which you are meant to delete. Type a number in that box to jump
to a line.

Three more worth knowing now:

  Ctrl+J          ask about this note, or have a model edit it
  Ctrl+Alt+Space  a new scratch note, from inside any other app
  Ctrl+Shift+Z    zen mode, which hides everything but the text

Files keep the encoding and line endings they came with. Scribe
won't quietly turn CRLF into LF, or a Windows-1252 file into
UTF-8. Both are shown in the status bar, and both are clickable.


An account is optional and always will be

There is no sign-up wall and nothing here stops working without
one. If you want notes on more than one machine, settings (Ctrl+,)
has an Account section: free gives 500 MB, and a code gives you
Plus - 20 GB and a monthly credit for the built-in model. Nothing
in Scribe takes payment.

Once you sign in, a cloud and a small round badge appear in the
status bar. The cloud tells you where your text is; click it to
sync now, or to keep the note you're reading out of sync entirely.
The badge is your account - click it for usage.

If the same note changes in two places, Scribe keeps both. The
other copy arrives as a new note ending in "(from another
device)". It will never merge them for you, and it will never pick
a winner quietly.

You can also point Scribe at your own S3-compatible bucket instead,
with no account at all.
`;

/* ------------------------------------------------------------------- boot */

async function main() {
  const b = await invoke<Boot>("boot");
  settings = b.settings;
  storageDir = b.storageDir;
  vaultExists = Boolean(b.vaultExists);
  vaultUnlocked = Boolean(b.vaultUnlocked);
  applyTheme();
  applyEditorFont();
  applyFontSize();
  if (settings.formatBar) void toggleFormatBar(true);
  defaultEol = await invoke<string>("default_eol");

  let restored = false;
  if (b.session) {
    try {
      const parsed = JSON.parse(b.session) as {
        activeId: string;
        entries: SessionEntry[];
        closed?: SessionEntry[];
        dismissed?: string[];
      };
      closedStack.push(...(parsed.closed ?? []));
      for (const id of parsed.dismissed ?? []) dismissed.add(id);
      for (const e of parsed.entries ?? []) {
        notes.push({
          ...e,
          // Notes from before sync existed get an id the server will accept.
          syncId: e.syncId ?? crypto.randomUUID(),
          syncEnabled: e.syncEnabled ?? true,
          syncedAt: e.syncedAt ?? 0,
          syncedText: e.syncedText ?? "",
          cloudOnly: e.cloudOnly ?? false,
          tier: e.tier ?? "plain",
          sealed: (b.sealed ?? []).includes(e.id),
          text: b.recovered[e.id] ?? "",
          // After a crash we cannot prove a file-backed note still matches its file,
          // so it starts marked as edited rather than pretending to be clean.
          savedText: "",
        });
      }
      if (notes.length) {
        activeId =
          parsed.activeId && notes.some((n) => n.id === parsed.activeId)
            ? parsed.activeId
            : notes[0].id;
        restored = true;
      }
    } catch {
      /* a damaged session file is not worth blocking startup over */
    }
  }

  // A first run gets the welcome note. Otherwise an empty session stays empty —
  // no note is invented on your behalf; the Library appears instead.
  if (!restored && b.firstRun) {
    const n = makeNote({ title: "welcome", text: WELCOME, savedText: WELCOME });
    notes.push(n);
    activeId = n.id;
    await seed(n);
    await persistSettings();
  }

  // Sync state is per account. Signing into a different one makes every "already
  // synced" marker a lie — the new account has none of these notes — so it is
  // cleared, which pushes everything up rather than silently stranding it.
  const who = settings.cloudEmail || "";
  if (settings.syncAccount !== who) {
    for (const n of notes) {
      // A fresh id too, not just fresh state: note ids are owned by an account
      // server-side, so reusing the old ones would collide with the old account.
      n.syncId = crypto.randomUUID();
      n.syncedAt = 0;
      n.syncedText = "";
    }
    settings.syncAccount = who;
    await persistSettings();
    saveSessionSoon();
  }

  selectNote(activeId);
  renderDurability();
  wireEvents();
  renderTop();
  // Never blocks startup: the app is fully usable while this is in flight, or if it fails.
  // finally, not then: whether the account lookup succeeds has no bearing on whether
  // your notes should be uploaded, and a rejection here used to skip the sync silently.
  void refreshAccount()
    .catch(() => {})
    .finally(() => {
      if (syncable()) void syncNow();
    });
  const nav = performance.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  void invoke("ready", {
    info: JSON.stringify({
      sinceNavigation: Math.round(performance.now()),
      moduleEvalToReady: Math.round(performance.now() - MODULE_T0),
      responseEnd: Math.round(nav?.responseEnd ?? -1),
      domInteractive: Math.round(nav?.domInteractive ?? -1),
    }),
  });
}

/* ----------------------------------------------------------------- events */

function wireEvents() {
  editor.addEventListener("input", () => {
    const n = active();
    if (!n) return;
    const next = editor.value;
    const sp = diff(n.text, next);
    n.text = next;
    if (sp.d !== 0 || sp.i.length !== 0) journal(n, sp);
    const tab = tabsEl.querySelector<HTMLElement>('[aria-selected="true"]');
    if (tab) tab.dataset.dirty = String(isDirty(n));
    scheduleCaret();
    saveSessionSoon();
    scheduleSync();
    if (!findbar.hidden) runFind();
  });

  cloudEl.addEventListener("click", async () => {
    if (!settings.syncOn) {
      settings.syncOn = true;
      await persistSettings();
      renderCloud();
      flash("sync on");
      void syncNow(true);
      return;
    }
    const n = active();
    if (n && !n.syncEnabled) {
      n.syncEnabled = true;
      saveSessionSoon();
      renderCloud();
      flash("this note will sync");
      void syncNow(true);
      return;
    }
    void syncNow(true);
  });

  badgeEl.addEventListener("click", () => {
    void refreshAccount().then(() => openSheet());
  });

  buildMenubar();
  window.addEventListener("click", () => {
    if (openMenu !== -1) closeMenu();
  });
  $<HTMLButtonElement>("lib-close").addEventListener("click", closeLibrary);
  $<HTMLButtonElement>("fmt-close").addEventListener("click", () => void toggleFormatBar(false));
  $<HTMLButtonElement>("lib-new").addEventListener("click", () => {
    void addNote().then(closeLibrary);
  });
  $<HTMLButtonElement>("lib-new-cloud").addEventListener("click", () => void newCloudNote());

  editor.addEventListener("keyup", scheduleCaret);
  editor.addEventListener("click", scheduleCaret);
  editor.addEventListener("scroll", () => {
    const n = active();
    if (n) n.scrollTop = editor.scrollTop;
    scheduleGutter();
  });

  window.addEventListener("resize", scheduleGutter);

  findInput.addEventListener("input", () => {
    if (findTimer !== null) clearTimeout(findTimer);
    findTimer = window.setTimeout(runFind, 90);
  });
  $<HTMLButtonElement>("find-close").addEventListener("click", () => toggleFind(false));
  $<HTMLButtonElement>("btn-find").addEventListener("click", () => toggleFind(findbar.hidden));
  $<HTMLButtonElement>("btn-new").addEventListener("click", () => void addNote());
  $<HTMLButtonElement>("btn-settings").addEventListener("click", openSheet);
  $<HTMLButtonElement>("sheet-close").addEventListener("click", closeSheet);
  sheetBackdrop.addEventListener("click", closeSheet);

  eolEl.addEventListener("click", cycleEol);
  encodingEl.addEventListener("click", cycleEncoding);

  // clicking the empty area beside a centred column should still put you in the text
  $<HTMLElement>("app").querySelector(".canvas")?.addEventListener("click", (e) => {
    if (e.target !== editor) editor.focus();
  });

  paletteInput.addEventListener("input", () => {
    paletteSel = 0;
    renderPalette();
  });
  paletteInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      paletteSel = Math.min(paletteSel + 1, paletteCmds.length - 1);
      renderPalette();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      paletteSel = Math.max(paletteSel - 1, 0);
      renderPalette();
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      const cmd = paletteCmds[paletteSel];
      closePalette();
      cmd?.run();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closePalette();
    }
  });
  paletteBackdrop.addEventListener("click", closePalette);

  aiModelSel.addEventListener("change", async () => {
    settings.aiProvider = aiModelSel.value as Settings["aiProvider"];
    await persistSettings();
    renderAiModels();
    aiHint.textContent = "";
  });
  $<HTMLButtonElement>("ai-close").addEventListener("click", closeAi);
  aiInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      void aiSend();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeAi();
    }
  });

  wrapEl.addEventListener("click", async () => {
    settings.wrap = !settings.wrap;
    await persistSettings();
    renderStatus();
  });

  window.addEventListener("keydown", (e) => {
    // the palette input owns every key while it is up
    if (paletteOpen()) return;

    // the consent bar owns Enter/Esc while it is up
    if (consentResolve) {
      if (e.key === "Enter") {
        e.preventDefault();
        answerConsent(true);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        answerConsent(false);
        return;
      }
    }

    if (e.key === "Escape") {
      if (openMenu !== -1) {
        closeMenu();
        return;
      }
      if (!sheet.hidden) {
        closeSheet();
        return;
      }
      if (libraryOpen()) {
        closeLibrary();
        return;
      }
      if (!findbar.hidden) {
        toggleFind(false);
        return;
      }
      if (aiPanelOpen()) {
        closeAi();
        return;
      }
      if (zenOn()) {
        setZen(false);
        return;
      }
    }

    const ctrl = e.ctrlKey || e.metaKey;
    if (!ctrl && !e.altKey) return;
    if (ctrl && e.altKey) return;

    const k = e.key.toLowerCase();

    if (ctrl && k === "k") {
      e.preventDefault();
      openPalette();
    } else if (ctrl && k === "l") {
      e.preventDefault();
      if (libraryOpen()) closeLibrary();
      else void openLibrary();
    } else if (ctrl && k === "g") {
      e.preventDefault();
      openPalette();
      paletteInput.value = String(caretLine);
      paletteInput.select();
      renderPalette();
    } else if (ctrl && e.shiftKey && k === "z") {
      e.preventDefault();
      setZen(!zenOn());
    } else if (ctrl && e.shiftKey && k === "f") {
      e.preventDefault();
      void toggleFormatBar();
    } else if (ctrl && e.shiftKey && k === "l") {
      e.preventDefault();
      void lockVault();
    } else if (ctrl && e.shiftKey && k === "u") {
      e.preventDefault();
      void ensureVault();
    } else if (ctrl && (e.key === "=" || e.key === "+")) {
      e.preventDefault();
      void nudgeFontSize(1);
    } else if (ctrl && e.key === "-") {
      e.preventDefault();
      void nudgeFontSize(-1);
    } else if (ctrl && e.key === "0") {
      e.preventDefault();
      settings.fontSize = 14;
      applyFontSize();
      void persistSettings();
      flash("text 14px");
    } else if (ctrl && e.shiftKey && k === "t") {
      e.preventDefault();
      void reopenClosed();
    } else if (ctrl && e.shiftKey && k === "s") {
      e.preventDefault();
      void saveNote(true);
    } else if (ctrl && k === "n") {
      e.preventDefault();
      void addNote();
    } else if (ctrl && k === "o") {
      e.preventDefault();
      void openFile();
    } else if (ctrl && k === "s") {
      e.preventDefault();
      void saveNote();
    } else if (ctrl && k === "w") {
      e.preventDefault();
      closeNote(activeId);
    } else if (ctrl && k === "f") {
      e.preventDefault();
      toggleFind(true);
    } else if (ctrl && k === "j") {
      e.preventDefault();
      void aiAction();
    } else if (ctrl && e.key === ",") {
      e.preventDefault();
      if (sheet.hidden) openSheet();
      else closeSheet();
    } else if (ctrl && e.key === "Tab") {
      e.preventDefault();
      const i = notes.findIndex((n) => n.id === activeId);
      selectNote(notes[(i + 1) % notes.length].id);
    } else if (e.altKey && k === "z") {
      e.preventDefault();
      settings.wrap = !settings.wrap;
      void persistSettings();
      renderStatus();
    }
  });

  // Tab indents; it should not walk focus out of the editor.
  editor.addEventListener("keydown", (e) => {
    if (e.key === "Tab" && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      document.execCommand("insertText", false, "\t");
    }
  });

  void listen("scribe://scratch", () => {
    void addNote({ title: "scratch" });
  });

  window.addEventListener("beforeunload", () => {
    void invoke("flush_all");
  });
}

void main();
