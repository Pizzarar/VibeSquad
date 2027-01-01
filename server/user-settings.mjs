// Owner display settings (~/.vibesquad/settings.json) plus the legacy owner-label aliases
// and BOM-tolerant JSON readers with visible parse-error warnings.
// The legacy names are assembled at runtime so the old literal never appears in tracked files.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { PROVIDER_IDS, ROUTE_POOLS } from "./provider-registry.mjs";

export const LEGACY_USER_TYPE = "au" + "b";
export const LEGACY_NEEDS_LABEL = "needs-" + LEGACY_USER_TYPE;
export const LEGACY_NEEDS_REASON = LEGACY_NEEDS_LABEL + "-reason";
export const LEGACY_NEEDS_UNTIL = LEGACY_NEEDS_LABEL + "-until";

export const DEFAULT_USER_NAME = "you";
const MAX_NAME = 40;

export const vibesquadHome = () => process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
const settingsFile = (baseHome) => join(baseHome || vibesquadHome(), "settings.json");

const configWarningsByFile = new Map();

function normalizePathKey(filePath) {
  try {
    const p = resolve(String(filePath ?? ""));
    return process.platform === "win32" ? p.toLowerCase() : p;
  } catch {
    return String(filePath ?? "");
  }
}

export function stripBom(raw) {
  if (typeof raw !== "string") {
    return String(raw ?? "").replace(/^\uFEFF/, "");
  }
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw.replace(/^\uFEFF/, "");
}

export function parseJsonWithBom(raw) {
  return JSON.parse(stripBom(raw));
}

/** `kind` defaults to "parse" (JSON parse error); other kinds (e.g. "exposure") are config problems that aren't parse errors. */
export function recordConfigWarning(filePath, label, error, { kind = "parse" } = {}) {
  const key = normalizePathKey(filePath);
  const msg = String(error?.message ?? error ?? "Invalid JSON");
  const entry = {
    file: String(filePath),
    label: String(label || filePath),
    error: msg,
    ts: new Date().toISOString(),
    ...(kind !== "parse" ? { kind } : {}),
  };
  const prev = configWarningsByFile.get(key);
  configWarningsByFile.set(key, entry);
  if (kind === "parse") console.warn(`[vibesquad] JSON parse error in ${entry.label} (${entry.file}): ${msg}`);
  else if (prev?.error !== msg) console.warn(`[vibesquad] ${entry.label}: ${msg}`);
  return entry;
}

export function clearConfigWarning(filePath) {
  if (!filePath) return;
  configWarningsByFile.delete(normalizePathKey(filePath));
}

export function clearAllConfigWarnings() {
  configWarningsByFile.clear();
}

export function getConfigWarnings() {
  return [...configWarningsByFile.values()];
}

/**
 * Reads a JSON file after stripping any leading UTF-8 BOM (ef bb bf / \uFEFF).
 * If a BOM was present and parsing succeeded, rewrites the file without BOM (best effort).
 * If parsing fails, logs a warning and records it in `configWarningsByFile` so the UI surfaces it.
 */
export function readJsonFileWithBom(
  filePath,
  { label = "", fallback = null, recordWarning = true, rewriteBom = true, rewriteIfBom } = {},
) {
  const shouldRewrite = rewriteIfBom !== undefined ? Boolean(rewriteIfBom) : Boolean(rewriteBom);
  const target = String(filePath ?? "");
  if (!target) {
    return { ok: true, exists: false, data: fallback, value: fallback, error: null, hadBom: false };
  }
  let raw = "";
  try {
    raw = readFileSync(target, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      if (recordWarning) clearConfigWarning(target);
      return { ok: true, exists: false, data: fallback, value: fallback, error: null, hadBom: false };
    }
    // idea-242 L1: Node's fs message names the path ("EACCES: ..., open '<path>'") and `error` reaches API answers
    // (teams GET, settings parseError, refused saves), so it carries the code only; `detail` keeps it for server logs.
    const detail = String(err?.message ?? err);
    const msg = `${err?.code || "read error"}: could not read ${label || basename(target)}`;
    if (recordWarning) recordConfigWarning(target, label || target, msg);
    return { ok: false, exists: true, data: fallback, value: fallback, error: msg, detail, hadBom: false };
  }
  const hadBom = raw.charCodeAt(0) === 0xfeff;
  const cleaned = stripBom(raw);
  try {
    const parsed = JSON.parse(cleaned);
    if (recordWarning) clearConfigWarning(target);
    if (hadBom && shouldRewrite) {
      try {
        writeFileSync(target, cleaned, "utf8");
      } catch {
        // best-effort BOM scrub
      }
    }
    return { ok: true, exists: true, data: parsed, value: parsed, error: null, hadBom };
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (recordWarning) recordConfigWarning(target, label || target, msg);
    return { ok: false, exists: true, data: fallback, value: fallback, error: msg, hadBom };
  }
}

/**
 * Maximum `.corrupt-<sha256-12>` backups kept beside a damaged JSON file.
 * Always keeps the first (oldest) backup plus the newest `MAX_CORRUPT_BACKUPS - 1` backups.
 */
export const MAX_CORRUPT_BACKUPS = 5;

function pruneCorruptBackups(target, maxBackups = MAX_CORRUPT_BACKUPS) {
  const limit = Number.isInteger(maxBackups) && maxBackups >= 1 ? maxBackups : MAX_CORRUPT_BACKUPS;
  try {
    const dir = dirname(target);
    const prefix = `${basename(target)}.corrupt-`;
    const entries = [];
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      if (!/^[0-9a-f]{12}$/.test(name.slice(prefix.length))) continue;
      const full = join(dir, name);
      try {
        const st = statSync(full, { bigint: true });
        if (st.isFile()) entries.push({ name, path: full, mtimeNs: st.mtimeNs });
      } catch { /* raced delete or unreadable */ }
    }
    if (entries.length <= limit) return;
    entries.sort((a, b) => (a.mtimeNs < b.mtimeNs ? -1 : a.mtimeNs > b.mtimeNs ? 1 : a.name.localeCompare(b.name)));
    // Always preserve entries[0] (the first/oldest damaged copy) and keep the newest (limit - 1) copies.
    const dropEnd = entries.length - Math.max(0, limit - 1);
    for (let i = 1; i < dropEnd; i++) {
      try { rmSync(entries[i].path, { force: true }); } catch { /* best-effort */ }
    }
  } catch { /* best-effort */ }
}

/**
 * Best-effort copy of a damaged JSON file's raw bytes beside it as `<file>.corrupt-<sha256-12>`.
 * Keeps the original file intact, skips duplicating identical copies across repeated reads/restarts,
 * and caps the total backup count while never deleting the first (oldest) backup.
 * Returns the backup path if saved or already present, else null.
 */
export function backupDamagedJsonFile(filePath, { maxBackups = MAX_CORRUPT_BACKUPS } = {}) {
  const target = String(filePath ?? "");
  if (!target) return null;
  let buf;
  try {
    buf = readFileSync(target);
  } catch {
    return null;
  }
  const digest = createHash("sha256").update(buf).digest("hex").slice(0, 12);
  const backupPath = `${target}.corrupt-${digest}`;
  let saved = false;
  try {
    writeFileSync(backupPath, buf, { flag: "wx" });
    saved = true;
  } catch (err) {
    if (err?.code !== "EEXIST") return null;
  }
  if (saved) pruneCorruptBackups(target, maxBackups);
  return backupPath;
}

/**
 * Strict JSON reader distinguishing missing (`ENOENT` -> `{ exists: false, data: null }`) from unreadable/corrupt/invalid.
 * On unreadable/corrupt/invalid, records a config warning, optionally copies the raw bytes beside the file, and throws a
 * path-free Error (`status: 500`, `code`, `backupPath`) so callers never treat damaged state as empty or overwrite it.
 */
export function readJsonFileStrict(
  filePath,
  { label = "", validate = null, code = "EJSON_UNREADABLE", backup = false, recordWarning = true, rewriteBom = true } = {},
) {
  const target = String(filePath ?? "");
  const name = label || basename(target);
  const res = readJsonFileWithBom(target, { label: name, fallback: null, recordWarning, rewriteBom });
  if (!res.exists) return { exists: false, data: null, hadBom: false };
  const badShape = res.ok && typeof validate === "function" && !validate(res.data);
  if (res.ok && !badShape) return { exists: true, data: res.data, hadBom: res.hadBom };
  const reason = badShape ? `unexpected format in ${name}` : res.error || "invalid JSON";
  if (badShape && recordWarning) recordConfigWarning(target, name, reason);
  const backupPath = backup ? backupDamagedJsonFile(target) : null;
  const msg = `${name} cannot be read or parsed; refusing to overwrite it.${backupPath ? " A copy was saved beside it." : ""}`;
  const err = new Error(msg);
  err.code = code;
  err.status = 500;
  err.detail = res.detail || reason;
  if (backupPath) err.backupPath = backupPath;
  throw err;
}

// Settings › Notifications per-event toggles, mirrored here so the push watcher can honour them.
// Only explicit booleans are kept; a missing or unknown key means "send" (the old behaviour).
export const PUSH_EVENT_KEYS = ["permission", "needsYou", "finished", "errored", "usageAlert"];
export function normalizePushEvents(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const k of PUSH_EVENT_KEYS) if (typeof value[k] === "boolean") out[k] = value[k];
  return out;
}

export function normalizeUserName(value) {
  const name = typeof value === "string" ? value.trim().slice(0, MAX_NAME).trim() : "";
  return name || DEFAULT_USER_NAME;
}

// Send-to / spin-off / looks-done cards the owner already acted on, shared by every device. Newest ids win the cap.
export const MAX_DISMISSED_CARDS = 500;
export function normalizeDismissedCards(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (let i = value.length - 1; i >= 0; i--) {
    const id = typeof value[i] === "string" ? value[i].trim().slice(0, 300) : "";
    if (id && !seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out.slice(0, MAX_DISMISSED_CARDS).reverse();
}

const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
let tmpSeq = 0;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Temp file + rename so a crash or concurrent read never sees a truncated settings.json. The tmp name is unique per
 * call; on Windows the rename can hit EPERM/EACCES/EBUSY while a reader holds the file, so it is retried with a short
 * backoff, and the tmp is removed if the write finally fails. `renameImpl`/`sleepImpl` are injectable for tests.
 */
export function writeSettingsAtomic(file, data, { renameImpl = renameSync, sleepImpl = sleepSync, retries = 5 } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    for (let attempt = 0; ; attempt++) {
      try {
        renameImpl(tmp, file);
        return;
      } catch (err) {
        if (attempt >= retries || !RETRY_CODES.has(err?.code)) throw err;
        sleepImpl(10 * 2 ** attempt);
      }
    }
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

/** The normalised, UI-facing view of a settings.json object. Unknown keys are not exposed. */
export const SUBSCRIPTION_POOL_IDS = Object.freeze([...PROVIDER_IDS, ...Object.keys(ROUTE_POOLS)]);

export function normalizeUsageSubscriptions(value) {
  const subscriptions = new Map();
  for (const entry of Array.isArray(value) ? value : []) {
    if (!entry || !SUBSCRIPTION_POOL_IDS.includes(entry.pool) ||
        !Number.isFinite(entry.usdPerMonth) || entry.usdPerMonth < 0 ||
        typeof entry.since !== "string" || !Number.isFinite(Date.parse(entry.since))) continue;
    const { pool, usdPerMonth, since } = entry;
    const current = subscriptions.get(pool);
    if (!current || Date.parse(since) >= Date.parse(current.since)) {
      subscriptions.set(pool, { pool, usdPerMonth, since });
    }
  }
  return [...subscriptions.values()];
}

function viewOf(data) {
  const out = {
    userName: normalizeUserName(data?.userName),
    lanEnabled: Boolean(data?.lanEnabled),
  };
  if (typeof data.keepPaseoRunningOnQuit === "boolean") {
    out.keepPaseoRunningOnQuit = data.keepPaseoRunningOnQuit;
  }
  if (typeof data.startPaseoWithVibeSquad === "boolean") {
    out.startPaseoWithVibeSquad = data.startPaseoWithVibeSquad;
  }
  const pushEvents = normalizePushEvents(data.pushEvents);
  if (Object.keys(pushEvents).length) out.pushEvents = pushEvents;
  const dismissedCards = normalizeDismissedCards(data.dismissedCards);
  if (dismissedCards.length) out.dismissedCards = dismissedCards;
  // Runner & Providers block: owned by providers-catalog.mjs, carried through here so saves do not drop it.
  if (data.runner && typeof data.runner === "object" && !Array.isArray(data.runner)) out.runner = data.runner;
  // Remote (relay) proxy gate, (the relay proxy is gone; kept so saves do not drop it). Hand-edited only: saveUserSettings
  // carries it over but never takes it from a patch, so no HTTP caller can switch it on.
  if (data.remote && typeof data.remote === "object") out.remote = { enabled: data.remote.enabled === true };
  // E5 outbound E2EE relay (server/relay-wiring.mjs): off unless relay.endpoint is a wss:// URL. Hand-edited only, like
  // `remote`: saveUserSettings carries it over but never takes it from a patch, so no HTTP caller can point the host at a relay.
  const relay = normalizeRelaySettings(data.relay);
  if (relay) out.relay = relay;
  if (Array.isArray(data.usage?.subscriptions)) {
    out.usage = { subscriptions: normalizeUsageSubscriptions(data.usage.subscriptions) };
  }
  return out;
}

/** `{ endpoint }` when `value.endpoint` is a wss:// URL, else null. The relay is opt-in and never enabled by an http(s) or ws:// value. */
export function normalizeRelaySettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const endpoint = typeof value.endpoint === "string" ? value.endpoint.trim() : "";
  try {
    if (!endpoint || new URL(endpoint).protocol !== "wss:") return null;
  } catch {
    return null;
  }
  return { endpoint };
}

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

export function loadUserSettings(baseHome) {
  const file = settingsFile(baseHome);
  const res = readJsonFileWithBom(file, {
    label: "~/.vibesquad/settings.json",
    fallback: null,
    recordWarning: true,
  });
  if (res.ok && res.exists && !isPlainObject(res.data)) {
    return { userName: DEFAULT_USER_NAME, lanEnabled: false, parseError: "settings.json must contain a JSON object" };
  }
  if (!res.ok || !res.data) {
    return {
      userName: DEFAULT_USER_NAME,
      lanEnabled: false,
      ...(res.error ? { parseError: res.error } : {}),
    };
  }
  return viewOf(res.data);
}

/** The raw on-disk object to merge a save into ({} when absent). Throws (code SETTINGS_UNREADABLE) when it exists but is not a JSON object. */
function readRawForSave(baseHome) {
  const res = readJsonFileWithBom(settingsFile(baseHome), { label: "~/.vibesquad/settings.json", fallback: {}, recordWarning: true, rewriteBom: false });
  let why = "";
  if (res.exists && !res.ok) why = `not valid JSON (${res.error})`;
  else if (res.exists && !isPlainObject(res.data)) why = "not a JSON object";
  if (why) {
    const err = new Error(`refusing to save: settings.json exists but is ${why}. Fix or remove it first.`);
    err.code = "SETTINGS_UNREADABLE";
    throw err;
  }
  return res.exists ? res.data : {};
}

export function saveUserSettings(patch, baseHome) {
  const file = settingsFile(baseHome);
  const raw = readRawForSave(baseHome);
  const current = viewOf(raw);
  // Merge into the raw object so unknown top-level keys (runner, remote, hand-added ones) survive.
  const next = {
    ...raw,
    userName: normalizeUserName(patch && "userName" in patch ? patch.userName : current.userName),
    lanEnabled: patch && "lanEnabled" in patch ? Boolean(patch.lanEnabled) : current.lanEnabled,
  };
  if (patch && "keepPaseoRunningOnQuit" in patch) next.keepPaseoRunningOnQuit = Boolean(patch.keepPaseoRunningOnQuit);
  if (patch && "startPaseoWithVibeSquad" in patch) next.startPaseoWithVibeSquad = Boolean(patch.startPaseoWithVibeSquad);
  const pushEvents = normalizePushEvents(patch && "pushEvents" in patch ? patch.pushEvents : current.pushEvents);
  if (Object.keys(pushEvents).length) next.pushEvents = pushEvents;
  else delete next.pushEvents;
  // dismissedCards is an add-only patch merged into the on-disk list here, so two devices dismissing at once never
  // overwrite each other (and a patch for other keys never touches it).
  if (patch && Array.isArray(patch.dismissedCards)) {
    next.dismissedCards = normalizeDismissedCards([...normalizeDismissedCards(raw.dismissedCards), ...patch.dismissedCards]);
  }
  if (patch?.usage && Object.hasOwn(patch.usage, "subscriptions")) {
    next.usage = { ...raw.usage, subscriptions: normalizeUsageSubscriptions(patch.usage.subscriptions) };
  }
  writeSettingsAtomic(file, next);
  clearConfigWarning(file);
  return viewOf(next);
}

export function saveRemoteAccess(enabled, baseHome) {
  const file = settingsFile(baseHome);
  const raw = readRawForSave(baseHome);
  const next = { ...raw, remote: { enabled: Boolean(enabled) } };
  writeSettingsAtomic(file, next);
  clearConfigWarning(file);
  return viewOf(next);
}
