// One Chat K1: file-locked per-team/lane commitment ledger (docs/PLAN_ONE_CHAT_CONTINUOUS.md).
// Single source of truth for owner commitments, revision CAS, idempotent intake, holds,
// supersession, and guarded ready_to_try transitions. Corrupt ledgers fail closed.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { withFileLock } from "./file-lock.mjs";
import { readReplyReceipt } from "./owner-replies.mjs";
import { readPreview, shasMatch } from "./preview-read.mjs";
export { shasMatch };

export const COMMITMENT_SCHEMA_VERSION = 1;
export const COMMITMENT_KINDS = Object.freeze(["feedback", "bug", "idea", "work", "ask"]);
export const COMMITMENT_ORIGINS = Object.freeze(["owner-intake"]);
export const BUILD_SOURCES = Object.freeze(["runtime", "preview"]);
export const COMMITMENT_STATES = Object.freeze([
  "noted",
  "claimed",
  "building",
  "ready_to_try",
  "held",
  "adopted",
  "superseded",
  "answered",
]);
export const TERMINAL_STATES = Object.freeze(["adopted", "superseded", "answered"]);
export const RELEASE_TARGET_STATES = Object.freeze(["noted", "claimed", "building", "ready_to_try"]);
export const ALLOWED_TRANSITIONS = Object.freeze({
  noted: Object.freeze(["claimed", "building", "held", "superseded", "answered"]),
  claimed: Object.freeze(["building", "held", "superseded"]),
  building: Object.freeze(["building", "ready_to_try", "held", "superseded"]),
  ready_to_try: Object.freeze(["building", "held", "adopted", "superseded"]),
  held: Object.freeze(["noted", "claimed", "building", "ready_to_try", "superseded", "answered"]),
  adopted: Object.freeze([]),
  superseded: Object.freeze([]),
  answered: Object.freeze([]),
});

export const MAX_TITLE_LENGTH = 120;
const MAX_META_LENGTH = 500;
const MAX_REF_LENGTH = 200;
export const COMMITMENT_ID_RE = /^cmt_[0-9a-z]+_[0-9a-f]{6}$/;
const LANE_PART_RE = /^[a-z0-9_-]+$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const SOURCE_TEXT_HASH_RE = /^[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;

export const COMMITMENT_ERROR_CODES = Object.freeze({
  INVALID: "COMMITMENT_INVALID",
  NOT_FOUND: "COMMITMENT_NOT_FOUND",
  IMMUTABLE: "COMMITMENT_IMMUTABLE",
  INVALID_TRANSITION: "COMMITMENT_INVALID_TRANSITION",
  REVISION_MISMATCH: "COMMITMENT_REVISION_MISMATCH",
  CORRUPT: "COMMITMENT_CORRUPT",
});

export class CommitmentError extends Error {
  constructor(message, code = COMMITMENT_ERROR_CODES.INVALID, statusCode = 400, details = undefined) {
    super(message);
    this.name = "CommitmentError";
    this.code = code;
    this.statusCode = statusCode;
    this.status = statusCode;
    if (details !== undefined) this.details = details;
  }
}

function fail(message, code = COMMITMENT_ERROR_CODES.INVALID, statusCode = 400, details = undefined) {
  throw new CommitmentError(message, code, statusCode, details);
}

const lower = (v) => String(v ?? "").trim().toLowerCase();

function resolveScope(scope, opts) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
    fail("Invalid commitment scope");
  }
  const teamId = lower(scope.teamId);
  const laneId = lower(scope.laneId);
  if (!LANE_PART_RE.test(teamId) || !LANE_PART_RE.test(laneId)) {
    fail("Invalid teamId or laneId");
  }
  const rootDir = opts?.rootDir ?? opts?.baseHome
    ?? process.env.VIBESQUAD_HOME ?? join(homedir(), ".vibesquad");
  if (typeof rootDir !== "string" || !rootDir.trim()) {
    fail("Invalid commitment ledger root");
  }
  const dir = join(rootDir, "commitments");
  const file = join(dir, `${teamId}.${laneId}.json`);
  return { teamId, laneId, rootDir, dir, file };
}

export function commitmentLedgerPath(scope, opts) {
  return resolveScope(scope, opts).file;
}

function checkLedgerPath(file) {
  const dir = dirname(file);
  for (const p of [dir, file]) {
    const stat = lstatSync(p, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || (p === file && stat && !stat.isFile())) {
      fail("Invalid commitment ledger path", COMMITMENT_ERROR_CODES.CORRUPT, 409);
    }
  }
}

function checkTimestamp(value, label = "timestamp") {
  if (typeof value !== "string" || !ISO_UTC_RE.test(value)) {
    fail(`Invalid ${label}`);
  }
  const d = new Date(value);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 19) !== value.slice(0, 19)) {
    fail(`Invalid ${label}`);
  }
}

function normalizeText(value, name, max, { required = true } = {}) {
  if (value === undefined) {
    if (required) fail(`${name} is required`);
    return undefined;
  }
  if (typeof value !== "string") fail(`${name} must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) fail(`${name} must be a non-empty string`);
  if (trimmed.length > max) fail(`${name} must be at most ${max} characters`);
  return trimmed;
}

/** Format an owner message into an auto-intake commitment title (<= maxLen chars, default 80). */
export function formatAutoIntakeTitle(text, maxLen = 80) {
  const limit = Math.min(MAX_TITLE_LENGTH, Math.max(2, Math.floor(maxLen)));
  const collapsed = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) fail("title must be a non-empty string");
  if (collapsed.length <= limit) return collapsed;
  const cut = collapsed.slice(0, limit - 1).trimEnd();
  return `${cut}…`;
}

function normalizeOptionalString(value, name, max) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") fail(`${name} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) fail(`${name} must be a non-empty string`);
  if (trimmed.length > max) fail(`${name} must be at most ${max} characters`);
  return trimmed;
}

function normalizeSha(value, { allowNull = false } = {}) {
  if (value === undefined) return undefined;
  if (allowNull && value === null) return null;
  if (typeof value !== "string" || !SHA_RE.test(value.trim())) {
    fail("Invalid git sha");
  }
  return value.trim().toLowerCase();
}

function checkId(id, name = "commitment id") {
  if (typeof id !== "string" || !COMMITMENT_ID_RE.test(id)) {
    fail(`Invalid ${name}`);
  }
  return id;
}

function generateId(existingIds, nowMs = Date.now()) {
  const epoch = Math.max(0, Math.floor(nowMs)).toString(36);
  let id;
  do {
    id = `cmt_${epoch}_${randomBytes(3).toString("hex")}`;
  } while (existingIds.has(id));
  return id;
}

function sourceKey(sourceMsgId, sourceIndex) {
  return `${sourceMsgId}\0${sourceIndex}`;
}

function hashSourceText(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

/**
 * Stable collision id for a reused clientMsgId carrying distinct text (`c:#<hash32>`),
 * hashing the full sourceMsgId and sourceText so long ids sharing a prefix never collapse
 * and the result always fits within MAX_REF_LENGTH.
 */
export function clientCollisionSourceId(sourceMsgId, sourceText) {
  const base = normalizeText(sourceMsgId, "sourceMsgId", MAX_REF_LENGTH, { required: true });
  const hash = createHash("sha256").update(`${base}\0${String(sourceText)}`).digest("hex").slice(0, 32);
  return `c:#${hash}`;
}

export function sourceMsgIdVariants(id) {
  const s = String(id ?? "").trim();
  if (!s) return [];
  if (s.startsWith("c:") || s.startsWith("r:")) {
    const bare = s.slice(2);
    return bare ? [s, bare] : [s];
  }
  return [s];
}

export function collisionCandidatesFor(sourceMsgId, { sourceText, title, fallbackSourceMsgId, receiptReply } = {}) {
  const out = [];
  if (fallbackSourceMsgId) out.push(fallbackSourceMsgId);
  if (typeof sourceMsgId === "string" && sourceMsgId.startsWith("c:") && !sourceMsgId.startsWith("c:#")) {
    if (typeof sourceText === "string" && sourceText.length > 0) {
      out.push(clientCollisionSourceId(sourceMsgId, sourceText));
    }
    if (typeof title === "string" && title.length > 0) {
      out.push(clientCollisionSourceId(sourceMsgId, title));
    }
    if (
      receiptReply
      && typeof receiptReply.clientMsgId === "string"
      && `c:${receiptReply.clientMsgId}` === sourceMsgId
      && typeof receiptReply.text === "string"
      && receiptReply.text.trim()
    ) {
      const receiptTrimmed = receiptReply.text.trim();
      const matchesReceipt = sourceText === undefined
        && (title === undefined || title === receiptTrimmed || title === formatAutoIntakeTitle(receiptTrimmed));
      if (matchesReceipt) {
        out.push(clientCollisionSourceId(sourceMsgId, receiptTrimmed));
        if (typeof receiptReply.sourceMsgId === "string" && receiptReply.sourceMsgId !== sourceMsgId) {
          out.push(receiptReply.sourceMsgId);
        }
      }
    }
  }
  return out;
}

function hasSourceMsgIdVariant(set, id) {
  return sourceMsgIdVariants(id).some((v) => set.has(v));
}

function sourceMsgIdMatches(a, b) {
  return sourceMsgIdVariants(b).includes(String(a ?? "").trim());
}

function validateCommitment(record, { allowRecoverableReady = false } = {}) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    fail("Invalid commitment record");
  }
  checkId(record.id);
  if (!COMMITMENT_KINDS.includes(record.kind)) fail("Invalid commitment kind");
  normalizeText(record.title, "title", MAX_TITLE_LENGTH, { required: true });
  if (!COMMITMENT_STATES.includes(record.state)) fail("Invalid commitment state");
  if (!Number.isSafeInteger(record.revision) || record.revision < 1) fail("Invalid commitment revision");
  if (
    !Number.isSafeInteger(record.buildRevision)
    || record.buildRevision < 0
    || (!allowRecoverableReady && record.buildRevision > record.revision)
  ) {
    fail("Invalid commitment buildRevision");
  }
  normalizeText(record.sourceMsgId, "sourceMsgId", MAX_REF_LENGTH, { required: true });
  if (!Number.isSafeInteger(record.sourceIndex) || record.sourceIndex < 0) fail("Invalid sourceIndex");
  checkTimestamp(record.createdAt, "createdAt");
  checkTimestamp(record.updatedAt, "updatedAt");

  if (record.waitReason !== undefined) normalizeOptionalString(record.waitReason, "waitReason", MAX_META_LENGTH);
  if (record.waitNext !== undefined) normalizeOptionalString(record.waitNext, "waitNext", MAX_META_LENGTH);
  if (record.workId !== undefined) normalizeOptionalString(record.workId, "workId", MAX_REF_LENGTH);
  if (record.ref !== undefined) normalizeOptionalString(record.ref, "ref", MAX_REF_LENGTH);
  if (record.sha !== undefined) normalizeSha(record.sha);
  if (record.previewRef !== undefined) normalizeOptionalString(record.previewRef, "previewRef", MAX_REF_LENGTH);
  if (record.parentId !== undefined) {
    checkId(record.parentId, "parentId");
    if (record.parentId === record.id) fail("Commitment cannot be its own parent");
  }
  if (record.buildSource !== undefined && !BUILD_SOURCES.includes(record.buildSource)) {
    fail(`Invalid commitment buildSource: ${record.buildSource}`);
  }
  if (record.origin !== undefined && !COMMITMENT_ORIGINS.includes(record.origin)) {
    fail(`Invalid commitment origin: ${record.origin}`);
  }
  if (record.sourceTextHash !== undefined) {
    if (typeof record.sourceTextHash !== "string" || !SOURCE_TEXT_HASH_RE.test(record.sourceTextHash)) {
      fail("Invalid commitment sourceTextHash");
    }
  }

  if (record.state === "superseded") {
    checkId(record.supersededBy, "supersededBy");
    if (record.supersededBy === record.id) fail("Commitment cannot supersede itself");
  } else if (record.supersededBy !== undefined) {
    fail("supersededBy is only valid when state is superseded");
  }

  if (record.state === "answered") {
    if (record.kind !== "ask") {
      fail("answered state is only valid for ask commitments");
    }
    if (record.note !== undefined) {
      normalizeOptionalString(record.note, "note", MAX_META_LENGTH);
    }
  } else if (record.note !== undefined) {
    fail("note is only valid when state is answered");
  }

  if (record.state === "ready_to_try" && !allowRecoverableReady) {
    if (record.buildRevision !== record.revision) {
      fail("ready_to_try commitment must have current buildRevision");
    }
    if (record.sha === undefined) {
      fail("ready_to_try commitment must have sha");
    }
  }

  if (record.state === "held") {
    if (record.heldFrom !== undefined && !RELEASE_TARGET_STATES.includes(record.heldFrom)) {
      fail("Invalid heldFrom state");
    }
  } else if (record.heldFrom !== undefined) {
    fail("heldFrom is only valid when state is held");
  }
}

function validateDocument(doc, teamId, laneId, { allowRecoverableReady = false } = {}) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    fail("Invalid ledger document");
  }
  if (doc.schemaVersion !== COMMITMENT_SCHEMA_VERSION || doc.teamId !== teamId || doc.laneId !== laneId) {
    fail("Invalid ledger header");
  }
  if (!Array.isArray(doc.commitments)) fail("Invalid commitments list");
  if (doc.commitments.length > 0 || doc.updatedAt !== "") {
    checkTimestamp(doc.updatedAt, "updatedAt");
  }
  const seenIds = new Set();
  const seenSources = new Set();
  for (const record of doc.commitments) {
    validateCommitment(record, { allowRecoverableReady });
    if (seenIds.has(record.id)) fail("Duplicate commitment id");
    seenIds.add(record.id);
    const sk = sourceKey(record.sourceMsgId, record.sourceIndex);
    if (seenSources.has(sk)) fail("Duplicate sourceMsgId+sourceIndex");
    seenSources.add(sk);
  }
  for (const record of doc.commitments) {
    if (record.supersededBy !== undefined && !seenIds.has(record.supersededBy)) {
      fail("supersededBy references unknown commitment");
    }
  }
}

function emptyDocument(teamId, laneId) {
  return {
    schemaVersion: COMMITMENT_SCHEMA_VERSION,
    teamId,
    laneId,
    updatedAt: "",
    commitments: [],
  };
}

function corruptError(cause) {
  return new CommitmentError(
    `Corrupt commitment ledger: ${cause?.message ?? "unreadable"}`,
    COMMITMENT_ERROR_CODES.CORRUPT,
    409,
  );
}

export function readLedger(scope, opts) {
  const { teamId, laneId, file } = resolveScope(scope, opts);
  checkLedgerPath(file);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return emptyDocument(teamId, laneId);
    if (err?.code === "EISDIR") throw corruptError(err);
    throw err;
  }
  let doc;
  try {
    doc = JSON.parse(raw.replace(/^\uFEFF/, ""));
    validateDocument(doc, teamId, laneId);
  } catch (err) {
    throw corruptError(err);
  }
  return doc;
}

/**
 * Strictly atomic ledger write: write exclusive .tmp, rename into place, and on any failure
 * unlink .tmp and rethrow. Never falls back to in-place writeFileSync on the target ledger.
 */
export function writeLedgerAtomic(file, text, { rename = renameSync } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${randomBytes(3).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
    for (let i = 0; i < 5; i++) {
      try {
        rename(tmp, file);
        return;
      } catch (err) {
        if (!["EPERM", "EBUSY", "EACCES"].includes(err?.code) || i === 4) {
          throw err;
        }
        const until = Date.now() + 20 * (i + 1);
        while (Date.now() < until);
      }
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const commitmentListeners = new Map(); // resolved rootDir -> Set<cb>
const commitmentDirWatchers = new Map();
const COMMITMENT_FILE_RE = /^([a-z0-9_-]+)\.([a-z0-9_-]+)\.json$/;
const COMMITMENT_WATCH_DEBOUNCE_MS = 25;

function defaultCommitmentRootDir() {
  return process.env.VIBESQUAD_HOME ?? join(homedir(), ".vibesquad");
}

function ledgerFileSig(file, updatedAt) {
  try {
    const st = statSync(file);
    return `${st.ino}:${st.mtimeMs}:${st.size}:${updatedAt}`;
  } catch {
    return "";
  }
}

function checkWatchedLedgerFile(entry, rootDir, teamId, laneId) {
  const key = `${teamId}.${laneId}`;
  const file = join(rootDir, "commitments", `${key}.json`);
  let updatedAt;
  try {
    const doc = readLedger({ teamId, laneId }, { rootDir });
    updatedAt = doc.updatedAt;
  } catch {
    return;
  }
  if (!updatedAt) return;
  const sig = ledgerFileSig(file, updatedAt);
  if (sig && entry.lastSig.get(key) === sig) return;
  if (sig) entry.lastSig.set(key, sig);
  notifyCommitmentChange({ teamId, laneId, updatedAt }, { rootDir });
}

function scheduleWatchedLedgerCheck(entry, rootDir, filename) {
  const raw = filename ? String(filename) : "";
  const names = [];
  if (raw) {
    const m = COMMITMENT_FILE_RE.exec(raw);
    if (!m) return;
    names.push([m[1], m[2]]);
  } else {
    try {
      for (const f of readdirSync(join(rootDir, "commitments"))) {
        const m = COMMITMENT_FILE_RE.exec(f);
        if (m) names.push([m[1], m[2]]);
      }
    } catch {
      return;
    }
  }
  for (const [teamId, laneId] of names) {
    const key = `${teamId}.${laneId}`;
    clearTimeout(entry.timers.get(key));
    const timer = setTimeout(() => {
      entry.timers.delete(key);
      checkWatchedLedgerFile(entry, rootDir, teamId, laneId);
    }, COMMITMENT_WATCH_DEBOUNCE_MS);
    timer.unref?.();
    entry.timers.set(key, timer);
  }
}

function nearestExistingAncestor(target) {
  let cur = resolve(target);
  let childName = "";
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return { dir: cur, childName: "" };
    childName = basename(cur);
    cur = parent;
  }
  return { dir: cur, childName };
}

function closeEntryWatchers(entry) {
  try { entry.watcher?.close(); } catch { /* already closed */ }
  try { entry.parentWatcher?.close(); } catch { /* already closed */ }
  entry.watcher = null;
  entry.parentWatcher = null;
  entry.dirIno = null;
}

function dirInodeOf(dir) {
  try {
    return statSync(dir).ino;
  } catch {
    return null;
  }
}

function attachCommitmentWatcher(entry, rootDir, { scanOnAttach = false } = {}) {
  if (!commitmentDirWatchers.has(rootDir)) return;
  closeEntryWatchers(entry);
  const dir = join(rootDir, "commitments");
  const isReplacedDir = (ino) => ino !== null && entry.dirIno !== null && ino !== entry.dirIno;

  if (existsSync(rootDir)) {
    try {
      const pw = watch(rootDir, { persistent: false }, (_ev, filename) => {
        if (!commitmentDirWatchers.has(rootDir)) return;
        if (!existsSync(rootDir)) {
          entry.lastSig.clear();
          attachCommitmentWatcher(entry, rootDir);
          return;
        }
        if (filename && String(filename) !== "commitments") return;
        const ino = dirInodeOf(dir);
        if (ino === null) {
          if (entry.watcher) {
            try { entry.watcher.close(); } catch { /* already closed */ }
            entry.watcher = null;
            entry.dirIno = null;
          }
          entry.lastSig.clear();
          return;
        }
        if (!entry.watcher || isReplacedDir(ino)) {
          attachCommitmentWatcher(entry, rootDir, { scanOnAttach: true });
        }
      });
      pw.on("error", () => {
        if (!commitmentDirWatchers.has(rootDir)) return;
        attachCommitmentWatcher(entry, rootDir);
      });
      entry.parentWatcher = pw;
    } catch {
      // Root unavailable; ignore without polling loops.
    }
  } else {
    const { dir: ancestor, childName } = nearestExistingAncestor(rootDir);
    if (!ancestor) return;
    try {
      const pw = watch(ancestor, { persistent: false }, (_ev, filename) => {
        if (!commitmentDirWatchers.has(rootDir)) return;
        if (filename && childName && String(filename) !== childName) return;
        if ((childName && existsSync(join(ancestor, childName))) || existsSync(rootDir) || existsSync(dir)) {
          attachCommitmentWatcher(entry, rootDir, { scanOnAttach: true });
        }
      });
      pw.on("error", () => {
        if (!commitmentDirWatchers.has(rootDir)) return;
        attachCommitmentWatcher(entry, rootDir);
      });
      entry.parentWatcher = pw;
    } catch {
      // Ancestor unavailable; ignore without polling loops.
    }
    return;
  }

  if (!existsSync(dir)) return;
  entry.dirIno = dirInodeOf(dir);
  try {
    const w = watch(dir, { persistent: false }, (ev, filename) => {
      if (!commitmentDirWatchers.has(rootDir)) return;
      if (ev === "rename") {
        const ino = dirInodeOf(dir);
        if (ino === null) {
          entry.lastSig.clear();
          attachCommitmentWatcher(entry, rootDir);
          return;
        }
        if (isReplacedDir(ino)) {
          entry.lastSig.clear();
          attachCommitmentWatcher(entry, rootDir, { scanOnAttach: true });
          return;
        }
      }
      scheduleWatchedLedgerCheck(entry, rootDir, filename);
    });
    w.on("error", () => {
      if (!commitmentDirWatchers.has(rootDir)) return;
      attachCommitmentWatcher(entry, rootDir);
    });
    entry.watcher = w;
    if (scanOnAttach) scheduleWatchedLedgerCheck(entry, rootDir, "");
  } catch {
    // Directory vanished or fs.watch unavailable; parent watcher will reattach if it reappears.
  }
}

function acquireCommitmentWatcher(rawRootDir) {
  const rootDir = resolve(rawRootDir);
  let entry = commitmentDirWatchers.get(rootDir);
  if (entry) {
    entry.refs += 1;
    if (!entry.watcher && !entry.parentWatcher) attachCommitmentWatcher(entry, rootDir);
    return entry;
  }
  entry = { refs: 1, watcher: null, parentWatcher: null, dirIno: null, timers: new Map(), lastSig: new Map() };
  commitmentDirWatchers.set(rootDir, entry);
  attachCommitmentWatcher(entry, rootDir);
  return entry;
}

function releaseCommitmentWatcher(rawRootDir) {
  const rootDir = resolve(rawRootDir);
  const entry = commitmentDirWatchers.get(rootDir);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  for (const timer of entry.timers.values()) clearTimeout(timer);
  entry.timers.clear();
  closeEntryWatchers(entry);
  commitmentDirWatchers.delete(rootDir);
}

/**
 * Subscribe to committed ledger mutations for any scope (`{ teamId, laneId, updatedAt }`).
 * Also watches `<rootDir>/commitments` (no polling) so separate-process writes such as
 * restart reconciliation push updates to connected clients. Listeners are scoped to their
 * resolved root directory. Returns an unsubscribe function.
 */
export function onCommitmentChange(cb, opts = {}) {
  if (typeof cb !== "function") return () => {};
  const listenerRoot = resolve(opts?.rootDir ?? opts?.baseHome ?? defaultCommitmentRootDir());
  let set = commitmentListeners.get(listenerRoot);
  if (!set) {
    set = new Set();
    commitmentListeners.set(listenerRoot, set);
  }
  set.add(cb);
  const watchRoot = opts?.watch === false ? null : listenerRoot;
  if (watchRoot) acquireCommitmentWatcher(watchRoot);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const cur = commitmentListeners.get(listenerRoot);
    if (cur) {
      cur.delete(cb);
      if (cur.size === 0) commitmentListeners.delete(listenerRoot);
    }
    if (watchRoot) releaseCommitmentWatcher(watchRoot);
  };
}

function notifyCommitmentChange(ev, meta = null) {
  const rootDir = resolve(meta?.rootDir ?? defaultCommitmentRootDir());
  if (meta?.sig) {
    const entry = commitmentDirWatchers.get(rootDir);
    if (entry) entry.lastSig.set(`${ev.teamId}.${ev.laneId}`, meta.sig);
  }
  const listeners = commitmentListeners.get(rootDir);
  if (!listeners) return;
  for (const cb of [...listeners]) {
    try {
      cb(ev);
    } catch {
      // Listener errors must not fail ledger mutations.
    }
  }
}

async function mutateLedger(scope, opts, edit) {
  const { teamId, laneId, rootDir, file } = resolveScope(scope, opts);
  checkLedgerPath(file);
  const lockOpts = opts?.lockOpts ?? {};
  let changedUpdatedAt = null;
  let changedSig = "";
  const result = await withFileLock(file, (lock) => {
    checkLedgerPath(file);
    let raw = null;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      if (err?.code === "EISDIR") throw corruptError(err);
      if (err?.code !== "ENOENT") throw err;
    }
    let doc;
    if (raw === null) {
      doc = emptyDocument(teamId, laneId);
    } else {
      try {
        doc = JSON.parse(raw.replace(/^\uFEFF/, ""));
        validateDocument(doc, teamId, laneId, {
          allowRecoverableReady: Boolean(opts?.allowRecoverableReady),
        });
      } catch (err) {
        throw corruptError(err);
      }
    }
    const nowMs = opts?.nowMs ?? Date.now();
    const now = new Date(nowMs).toISOString();
    const result = edit(doc, { now, nowMs });
    if (result?.dirty !== false) {
      doc.updatedAt = now;
      validateDocument(doc, teamId, laneId);
      lock.assertOwned();
      writeLedgerAtomic(file, JSON.stringify(doc, null, 2) + "\n");
      changedUpdatedAt = now;
      changedSig = ledgerFileSig(file, now);
    }
    return result;
  }, lockOpts);
  if (changedUpdatedAt !== null) {
    notifyCommitmentChange({ teamId, laneId, updatedAt: changedUpdatedAt }, { rootDir, sig: changedSig });
  }
  return result;
}

function findOrThrow(commitments, id) {
  checkId(id);
  const record = commitments.find((c) => c.id === id);
  if (!record) fail(`Commitment not found: ${id}`, COMMITMENT_ERROR_CODES.NOT_FOUND, 404);
  return record;
}

function assertMutable(record) {
  if (TERMINAL_STATES.includes(record.state)) {
    fail(
      `Commitment ${record.id} is immutable in state ${record.state}`,
      COMMITMENT_ERROR_CODES.IMMUTABLE,
      409,
      { id: record.id, state: record.state },
    );
  }
}

function assertExpectedRevision(record, expectedRevision) {
  if (expectedRevision === undefined) return;
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    fail("expectedRevision must be a positive integer");
  }
  if (record.revision !== expectedRevision) {
    fail(
      `Commitment ${record.id} revision mismatch: expected ${expectedRevision}, got ${record.revision}`,
      COMMITMENT_ERROR_CODES.REVISION_MISMATCH,
      409,
      { id: record.id, expectedRevision, actualRevision: record.revision },
    );
  }
}

function applyOptionalMeta(record, patch, { allowSha = true } = {}) {
  if (!patch || typeof patch !== "object") return;
  const specs = [
    ["waitReason", MAX_META_LENGTH],
    ["waitNext", MAX_META_LENGTH],
    ["workId", MAX_REF_LENGTH],
    ["ref", MAX_REF_LENGTH],
    ["previewRef", MAX_REF_LENGTH],
  ];
  for (const [field, max] of specs) {
    if (!(field in patch)) continue;
    const value = normalizeOptionalString(patch[field], field, max);
    if (value === null) delete record[field];
    else if (value !== undefined) record[field] = value;
  }
  if ("sha" in patch && patch.sha !== undefined) {
    if (!allowSha) {
      fail(
        "Cannot modify sha during revision, hold, release, or adopt",
        COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
        409,
      );
    }
    const sha = normalizeSha(patch.sha, { allowNull: true });
    if (sha === null) delete record.sha;
    else if (sha !== undefined) record.sha = sha;
  }
}

/**
 * Idempotently add a commitment keyed by (sourceMsgId, sourceIndex).
 * Replaying the same (sourceMsgId, sourceIndex) returns the existing record with created: false.
 */
export async function addCommitment(scope, input, opts = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    fail("Invalid commitment input");
  }
  if (!COMMITMENT_KINDS.includes(input.kind)) fail(`Invalid commitment kind: ${input.kind}`);
  const title = normalizeText(input.title, "title", MAX_TITLE_LENGTH, { required: true });
  const sourceMsgId = normalizeText(input.sourceMsgId, "sourceMsgId", MAX_REF_LENGTH, { required: true });
  const fallbackSourceMsgId = input.fallbackSourceMsgId !== undefined
    ? normalizeText(input.fallbackSourceMsgId, "fallbackSourceMsgId", MAX_REF_LENGTH, { required: true })
    : undefined;
  if (!Number.isSafeInteger(input.sourceIndex) || input.sourceIndex < 0) {
    fail("sourceIndex must be a non-negative integer");
  }
  let origin;
  if (input.origin !== undefined) {
    if (!COMMITMENT_ORIGINS.includes(input.origin)) {
      fail(`Invalid commitment origin: ${input.origin}`);
    }
    origin = input.origin;
  }
  let sourceTextHash;
  if (input.sourceTextHash !== undefined) {
    if (typeof input.sourceTextHash !== "string" || !SOURCE_TEXT_HASH_RE.test(input.sourceTextHash)) {
      fail("Invalid commitment sourceTextHash");
    }
    sourceTextHash = input.sourceTextHash;
  } else if (input.sourceText !== undefined) {
    if (typeof input.sourceText !== "string") fail("sourceText must be a string");
    sourceTextHash = hashSourceText(input.sourceText);
  }

  const res = await mutateLedger(scope, opts, (doc, { now, nowMs }) => {
    let effectiveSourceMsgId = sourceMsgId;
    const findBySource = (id) =>
      doc.commitments.find((c) => c.sourceMsgId === id && c.sourceIndex === input.sourceIndex)
      ?? doc.commitments.find((c) => sourceMsgIdMatches(c.sourceMsgId, id) && c.sourceIndex === input.sourceIndex);
    const existing = findBySource(sourceMsgId);
    if (existing) {
      const samePayload = sourceTextHash === undefined
        || (existing.sourceTextHash !== undefined
          ? existing.sourceTextHash === sourceTextHash
          : existing.title === title);
      if (samePayload) {
        return { commitment: structuredClone(existing), created: false, dirty: false };
      }
      if (!fallbackSourceMsgId || fallbackSourceMsgId === sourceMsgId) {
        fail(
          `Conflicting text for existing sourceMsgId ${sourceMsgId}`,
          COMMITMENT_ERROR_CODES.INVALID,
          409,
        );
      }
      const existingFallback = findBySource(fallbackSourceMsgId);
      if (existingFallback) {
        if (existingFallback.sourceTextHash !== sourceTextHash) {
          fail(
            `Conflicting text for existing fallbackSourceMsgId ${fallbackSourceMsgId}`,
            COMMITMENT_ERROR_CODES.INVALID,
            409,
          );
        }
        return { commitment: structuredClone(existingFallback), created: false, dirty: false };
      }
      effectiveSourceMsgId = fallbackSourceMsgId;
    }
    const existingIds = new Set(doc.commitments.map((c) => c.id));
    const record = {
      id: generateId(existingIds, nowMs),
      kind: input.kind,
      title,
      state: "noted",
      revision: 1,
      sourceMsgId: effectiveSourceMsgId,
      sourceIndex: input.sourceIndex,
      buildRevision: 0,
      createdAt: now,
      updatedAt: now,
      ...(origin !== undefined ? { origin } : {}),
      ...(sourceTextHash !== undefined ? { sourceTextHash } : {}),
    };
    applyOptionalMeta(record, input);
    doc.commitments.push(record);
    return { commitment: structuredClone(record), created: true };
  });
  return { commitment: res.commitment, created: res.created };
}

export function getCommitment(scope, id, opts) {
  checkId(id);
  const doc = readLedger(scope, opts);
  const found = doc.commitments.find((c) => c.id === id);
  return found ? structuredClone(found) : null;
}

function asSet(val) {
  if (val === undefined) return null;
  return new Set(Array.isArray(val) ? val : [val]);
}

export function listCommitments(scope, filter = {}, opts) {
  const doc = readLedger(scope, opts);
  const states = asSet(filter.state);
  const kinds = asSet(filter.kind);
  let items = doc.commitments;
  if (states) items = items.filter((c) => states.has(c.state));
  if (kinds) items = items.filter((c) => kinds.has(c.kind));
  if (filter.sourceMsgId !== undefined) {
    items = items.filter((c) => c.sourceMsgId === filter.sourceMsgId);
  }
  if (filter.workId !== undefined) {
    items = items.filter((c) => c.workId === filter.workId);
  }
  if (filter.open === true || filter.includeTerminal === false) {
    items = items.filter((c) => !TERMINAL_STATES.includes(c.state));
  } else if (filter.open === false) {
    items = items.filter((c) => TERMINAL_STATES.includes(c.state));
  }
  if (filter.limit !== undefined) {
    if (!Number.isSafeInteger(filter.limit) || filter.limit < 0) fail("Invalid list limit");
    items = items.slice(0, filter.limit);
  }
  return structuredClone(items);
}

/**
 * Transition a commitment through non-guarded states (claimed, building, held, adopted).
 * Use markReady() for ready_to_try and supersedeCommitment() for superseded.
 */
export async function transitionCommitment(scope, id, nextState, patch = {}, opts = {}) {
  if (!COMMITMENT_STATES.includes(nextState)) fail(`Invalid target state: ${nextState}`);
  if (nextState === "ready_to_try") {
    fail("Use markReady() to transition to ready_to_try", COMMITMENT_ERROR_CODES.INVALID_TRANSITION, 409);
  }
  if (nextState === "superseded") {
    fail("Use supersedeCommitment() to transition to superseded", COMMITMENT_ERROR_CODES.INVALID_TRANSITION, 409);
  }
  if (nextState === "answered") {
    fail("Use answerCommitment() to transition to answered", COMMITMENT_ERROR_CODES.INVALID_TRANSITION, 409);
  }

  const res = await mutateLedger(scope, opts, (doc, { now }) => {
    const record = findOrThrow(doc.commitments, id);
    assertMutable(record);
    assertExpectedRevision(record, patch.expectedRevision ?? opts.expectedRevision);
    const allowed = ALLOWED_TRANSITIONS[record.state] ?? [];
    if (!allowed.includes(nextState)) {
      fail(
        `Invalid transition from ${record.state} to ${nextState}`,
        COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
        409,
        { id: record.id, from: record.state, to: nextState },
      );
    }
    if (nextState === "held") {
      record.heldFrom = record.state;
    } else if (record.state === "held") {
      delete record.heldFrom;
    }
    record.state = nextState;
    if (nextState === "building") {
      record.buildRevision = record.revision;
      delete record.buildSource;
    }
    applyOptionalMeta(record, patch, { allowSha: nextState !== "held" && nextState !== "adopted" });
    record.updatedAt = now;
    return { commitment: structuredClone(record) };
  });
  return { commitment: res.commitment };
}

/**
 * Record an owner revision on a mutable commitment (bumps revision by +1).
 * If currently ready_to_try, demotes to building so stale builds cannot remain ready.
 */
export async function reviseCommitment(scope, id, patch = {}, opts = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    fail("Invalid revision patch");
  }
  const res = await mutateLedger(scope, opts, (doc, { now }) => {
    const record = findOrThrow(doc.commitments, id);
    assertMutable(record);
    assertExpectedRevision(record, patch.expectedRevision ?? opts.expectedRevision);
    if (patch.title !== undefined) {
      record.title = normalizeText(patch.title, "title", MAX_TITLE_LENGTH, { required: true });
    }
    if (patch.kind !== undefined) {
      if (!COMMITMENT_KINDS.includes(patch.kind)) fail(`Invalid commitment kind: ${patch.kind}`);
      record.kind = patch.kind;
    }
    applyOptionalMeta(record, patch, { allowSha: false });
    delete record.sha;
    delete record.buildSource;
    record.revision += 1;
    if (record.state === "ready_to_try") {
      record.state = "building";
    }
    record.updatedAt = now;
    return { commitment: structuredClone(record) };
  });
  return { commitment: res.commitment };
}

/**
 * Atomically apply optional field edits (title/kind/meta) and/or a non-guarded state transition
 * under a single ledger lock so a rejected transition never commits a partial edit.
 */
export async function setCommitment(scope, id, patch = {}, opts = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    fail("Invalid commitment patch");
  }
  const nextState = patch.state ?? patch.nextState;
  if (nextState !== undefined) {
    if (!COMMITMENT_STATES.includes(nextState)) fail(`Invalid target state: ${nextState}`);
    if (nextState === "ready_to_try") {
      fail("Use markReady() to transition to ready_to_try", COMMITMENT_ERROR_CODES.INVALID_TRANSITION, 409);
    }
    if (nextState === "superseded") {
      fail("Use supersedeCommitment() to transition to superseded", COMMITMENT_ERROR_CODES.INVALID_TRANSITION, 409);
    }
    if (nextState === "answered") {
      fail("Use answerCommitment() to transition to answered", COMMITMENT_ERROR_CODES.INVALID_TRANSITION, 409);
    }
  }
  const hasRevisionFields = patch.title !== undefined || patch.kind !== undefined;

  const res = await mutateLedger(scope, opts, (doc, { now }) => {
    const record = findOrThrow(doc.commitments, id);
    assertMutable(record);
    assertExpectedRevision(record, patch.expectedRevision ?? opts.expectedRevision);

    const stateAfterRevise = (hasRevisionFields && record.state === "ready_to_try")
      ? "building"
      : record.state;
    if (nextState !== undefined && (!hasRevisionFields || nextState !== stateAfterRevise)) {
      const allowed = ALLOWED_TRANSITIONS[stateAfterRevise] ?? [];
      if (!allowed.includes(nextState)) {
        fail(
          `Invalid transition from ${stateAfterRevise} to ${nextState}`,
          COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
          409,
          { id: record.id, from: stateAfterRevise, to: nextState },
        );
      }
    }

    if (patch.title !== undefined) {
      record.title = normalizeText(patch.title, "title", MAX_TITLE_LENGTH, { required: true });
    }
    if (patch.kind !== undefined) {
      if (!COMMITMENT_KINDS.includes(patch.kind)) fail(`Invalid commitment kind: ${patch.kind}`);
      record.kind = patch.kind;
    }
    const bumpsRevision = hasRevisionFields || nextState === undefined;
    applyOptionalMeta(record, patch, {
      allowSha: !bumpsRevision && nextState !== "held" && nextState !== "adopted",
    });
    if (bumpsRevision) {
      delete record.sha;
      delete record.buildSource;
      record.revision += 1;
      if (record.state === "ready_to_try") {
        record.state = "building";
      }
    }
    if (nextState !== undefined) {
      if (nextState !== record.state) {
        if (nextState === "held") {
          record.heldFrom = record.state;
        } else if (record.state === "held") {
          delete record.heldFrom;
        }
        record.state = nextState;
      }
      if (nextState === "building") {
        record.buildRevision = record.revision;
        delete record.buildSource;
      }
    }
    record.updatedAt = now;
    return { commitment: structuredClone(record) };
  });
  return { commitment: res.commitment };
}

export async function holdCommitment(scope, id, patch = {}, opts = {}) {
  return transitionCommitment(scope, id, "held", patch, opts);
}

export async function releaseCommitment(scope, id, patch = {}, opts = {}) {
  const { teamId, rootDir } = resolveScope(scope, opts);
  const res = await mutateLedger(scope, opts, (doc, { now }) => {
    const record = findOrThrow(doc.commitments, id);
    assertMutable(record);
    assertExpectedRevision(record, patch.expectedRevision ?? opts.expectedRevision);
    if (record.state !== "held") {
      fail(
        `Cannot release commitment ${record.id} from state ${record.state}`,
        COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
        409,
        { id: record.id, state: record.state },
      );
    }
    const previousPreviewRef = record.previewRef;
    applyOptionalMeta(record, patch, { allowSha: false });
    const previewRefChanged = record.previewRef !== previousPreviewRef;
    const hasRuntimeStampCheck =
      typeof opts?.getCurrentStampCommit === "function"
      || Object.hasOwn(opts ?? {}, "currentStampCommit");
    const hasPreviewStampCheck =
      typeof opts?.getPreviewStampCommit === "function"
      || Object.hasOwn(opts ?? {}, "previewStampCommit");
    let stampVerified = true;
    if (record.buildSource === "preview") {
      if (hasPreviewStampCheck || hasRuntimeStampCheck || previewRefChanged) {
        let previewStamp = null;
        if (typeof opts?.getPreviewStampCommit === "function") {
          previewStamp = opts.getPreviewStampCommit(structuredClone(record));
        } else if (Object.hasOwn(opts ?? {}, "previewStampCommit")) {
          previewStamp = opts.previewStampCommit;
        } else if (record.previewRef) {
          try {
            previewStamp = readPreview(teamId, record.previewRef, {
              home: rootDir,
              forCommitmentSha: record.sha,
            })?.pinnedSha ?? null;
          } catch {
            previewStamp = null;
          }
        }
        stampVerified = typeof previewStamp === "string"
          && record.sha !== undefined
          && shasMatch(record.sha, previewStamp);
      }
    } else if (hasRuntimeStampCheck) {
      const stampCommit = typeof opts?.getCurrentStampCommit === "function"
        ? opts.getCurrentStampCommit()
        : opts?.currentStampCommit;
      stampVerified = typeof stampCommit === "string"
        && record.sha !== undefined
        && shasMatch(record.sha, stampCommit);
    }
    const canRestoreReady =
      record.heldFrom === "ready_to_try"
      && record.buildRevision === record.revision
      && record.sha !== undefined
      && stampVerified;
    if (patch.state === "ready_to_try" && !canRestoreReady) {
      fail(
        "Use markReady() to transition to ready_to_try",
        COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
        409,
        { id: record.id, from: record.state, to: "ready_to_try" },
      );
    }
    let target = patch.state ?? record.heldFrom ?? "noted";
    if (!RELEASE_TARGET_STATES.includes(target)) {
      fail(
        `Invalid release target state: ${target}`,
        COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
        409,
        { id: record.id, to: target },
      );
    }
    // Never release back into ready_to_try unless held from a still-current verified ready_to_try.
    if (target === "ready_to_try" && !canRestoreReady) {
      target = "building";
    }
    delete record.heldFrom;
    record.state = target;
    if (target === "building") {
      record.buildRevision = record.revision;
      delete record.buildSource;
    }
    record.updatedAt = now;
    return { commitment: structuredClone(record) };
  });
  return { commitment: res.commitment };
}

/**
 * Supersede commitment `id` with `byId`: bumps revision on `id`, links supersededBy,
 * and transitions `id` to terminal state `superseded`.
 */
export async function supersedeCommitment(scope, id, byId, opts = {}) {
  checkId(id, "id");
  checkId(byId, "byId");
  if (id === byId) fail("Commitment cannot supersede itself");

  const res = await mutateLedger(scope, opts, (doc, { now }) => {
    const record = findOrThrow(doc.commitments, id);
    assertMutable(record);
    assertExpectedRevision(record, opts.expectedRevision);
    const replacement = findOrThrow(doc.commitments, byId);
    if (replacement.state === "superseded") {
      fail(
        `Replacement commitment ${byId} is already superseded`,
        COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
        409,
        { id, byId },
      );
    }
    delete record.heldFrom;
    record.state = "superseded";
    record.supersededBy = byId;
    record.revision += 1;
    record.updatedAt = now;
    return { commitment: structuredClone(record) };
  });
  return { commitment: res.commitment };
}

/**
 * Atomically split a mutable commitment into one or more child commitments sharing its sourceMsgId
 * (with derived sourceIndex values and parentId pointing to the parent), and supersede the parent
 * with the first created child.
 */
export async function splitCommitment(scope, id, children, opts = {}) {
  checkId(id, "id");
  if (!Array.isArray(children) || children.length === 0) {
    fail("split requires at least one child commitment");
  }
  const normalizedChildren = children.map((child) => {
    if (!child || typeof child !== "object" || Array.isArray(child)) {
      fail("Invalid split child commitment");
    }
    if (!COMMITMENT_KINDS.includes(child.kind)) {
      fail(`Invalid commitment kind: ${child.kind}`);
    }
    if (child.kind === "ask") {
      fail("kind=ask is reserved for owner intake and cannot be created via split");
    }
    const title = normalizeText(child.title, "title", MAX_TITLE_LENGTH, { required: true });
    return { ...child, title };
  });

  const res = await mutateLedger(scope, opts, (doc, { now, nowMs }) => {
    const parent = findOrThrow(doc.commitments, id);
    assertMutable(parent);
    assertExpectedRevision(parent, opts.expectedRevision);

    let maxSourceIndex = parent.sourceIndex;
    for (const c of doc.commitments) {
      if (c.sourceMsgId === parent.sourceMsgId && c.sourceIndex > maxSourceIndex) {
        maxSourceIndex = c.sourceIndex;
      }
    }
    let nextIndex = maxSourceIndex + 1;
    const existingIds = new Set(doc.commitments.map((c) => c.id));
    const created = [];

    for (const child of normalizedChildren) {
      const rec = {
        id: generateId(existingIds, nowMs),
        kind: child.kind,
        title: child.title,
        state: "noted",
        revision: 1,
        sourceMsgId: parent.sourceMsgId,
        sourceIndex: nextIndex++,
        parentId: parent.id,
        buildRevision: 0,
        createdAt: now,
        updatedAt: now,
      };
      applyOptionalMeta(rec, child);
      existingIds.add(rec.id);
      doc.commitments.push(rec);
      created.push(rec);
    }

    delete parent.heldFrom;
    parent.state = "superseded";
    parent.supersededBy = created[0].id;
    parent.revision += 1;
    parent.updatedAt = now;

    return {
      parent: structuredClone(parent),
      commitments: created.map((c) => structuredClone(c)),
    };
  });
  return { parent: res.parent, commitments: res.commitments };
}

/**
 * Guarded transition to ready_to_try.
 * Only succeeds when state === "building" AND buildRevision === revision AND stamp matches.
 * - Immutable states (adopted/superseded) throw COMMITMENT_IMMUTABLE.
 * - Other non-building states throw COMMITMENT_INVALID_TRANSITION.
 * - While building, a stale buildRevision or mismatched stamp refuses cleanly and leaves state === "building".
 */
export async function markReady(scope, id, input, opts = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    fail("Invalid markReady input");
  }
  const { buildRevision, currentStampCommit, sha, previewRef, buildSource } = input;
  if (!Number.isSafeInteger(buildRevision) || buildRevision < 0) {
    fail("buildRevision must be a non-negative integer");
  }
  const normalizedBuildSource = buildSource === undefined ? "runtime" : buildSource;
  if (!BUILD_SOURCES.includes(normalizedBuildSource)) {
    fail(`Invalid commitment buildSource: ${normalizedBuildSource}`);
  }
  const normalizedSha = sha !== undefined ? normalizeSha(sha) : undefined;
  const normalizedPreviewRef = previewRef !== undefined
    ? normalizeOptionalString(previewRef, "previewRef", MAX_REF_LENGTH)
    : undefined;

  const res = await mutateLedger(scope, opts, (doc, { now }) => {
    const record = findOrThrow(doc.commitments, id);
    assertMutable(record);
    assertExpectedRevision(record, opts.expectedRevision);
    if (record.state !== "building") {
      fail(
        `Cannot markReady commitment ${record.id} from state ${record.state}`,
        COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
        409,
        { id: record.id, state: record.state },
      );
    }
    if (buildRevision !== record.revision) {
      return { ready: false, reason: "stale_revision", commitment: structuredClone(record), dirty: false };
    }
    if (buildRevision !== record.buildRevision) {
      return { ready: false, reason: "stale_build_revision", commitment: structuredClone(record), dirty: false };
    }
    const boundRef = record.previewRef ?? record.ref;
    if (boundRef && normalizedPreviewRef && boundRef !== normalizedPreviewRef) {
      return { ready: false, reason: "preview_ref_mismatch", commitment: structuredClone(record), dirty: false };
    }
    const effectivePreviewRef = normalizedPreviewRef === null ? undefined : (normalizedPreviewRef ?? boundRef);
    if (normalizedBuildSource === "preview" && !effectivePreviewRef) {
      return { ready: false, reason: "missing_preview_ref", commitment: structuredClone(record), dirty: false };
    }
    const targetSha = normalizedSha ?? record.sha;
    if (record.sha && normalizedSha && !shasMatch(record.sha, normalizedSha)) {
      return { ready: false, reason: "stamp_mismatch", commitment: structuredClone(record), dirty: false };
    }
    const resolvedStampCommit = currentStampCommit !== undefined
      ? currentStampCommit
      : (typeof opts?.getCurrentStampCommit === "function" ? opts.getCurrentStampCommit() : undefined);
    if (!targetSha || typeof resolvedStampCommit !== "string" || !shasMatch(targetSha, resolvedStampCommit)) {
      return { ready: false, reason: "stamp_mismatch", commitment: structuredClone(record), dirty: false };
    }
    record.state = "ready_to_try";
    record.buildRevision = buildRevision;
    record.buildSource = normalizedBuildSource;
    record.sha = targetSha;
    if (normalizedPreviewRef !== undefined) {
      if (normalizedPreviewRef === null) delete record.previewRef;
      else record.previewRef = normalizedPreviewRef;
    }
    record.updatedAt = now;
    return { ready: true, commitment: structuredClone(record) };
  });
  return res.ready
    ? { ready: true, commitment: res.commitment }
    : { ready: false, reason: res.reason, commitment: res.commitment };
}

export async function adoptCommitment(scope, id, opts = {}) {
  return transitionCommitment(scope, id, "adopted", {}, opts);
}

/**
 * Mark a plain-question `ask` commitment as `answered` (terminal, excluded from open lists/chips).
 * Reachable only from `noted` or pre-ready `held` (held from `noted`), and only for kind `ask`.
 * Idempotent: answering an already `answered` ask is a no-op success.
 */
export async function answerCommitment(scope, id, patch = {}, opts = {}) {
  checkId(id, "id");
  if (patch !== undefined && (typeof patch !== "object" || patch === null || Array.isArray(patch))) {
    fail("Invalid answer patch");
  }
  const normalizedNote = patch?.note !== undefined
    ? normalizeOptionalString(patch.note, "note", MAX_META_LENGTH)
    : undefined;
  if (normalizedNote === null) {
    fail("note must be a non-empty string");
  }
  const expectedRevision = patch?.expectedRevision ?? opts?.expectedRevision;

  const res = await mutateLedger(scope, opts, (doc, { now }) => {
    const record = findOrThrow(doc.commitments, id);
    if (record.state === "answered") {
      assertExpectedRevision(record, expectedRevision);
      return { commitment: structuredClone(record), alreadyAnswered: true, dirty: false };
    }
    assertMutable(record);
    assertExpectedRevision(record, expectedRevision);
    if (record.kind !== "ask") {
      fail(
        `Cannot mark ${record.kind} commitment ${record.id} as answered (only ask commitments can be answered)`,
        COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
        409,
        { id: record.id, kind: record.kind, state: record.state, reason: "kind_not_ask" },
      );
    }
    const canAnswerState =
      record.state === "noted"
      || (record.state === "held" && (record.heldFrom === undefined || record.heldFrom === "noted"));
    if (!canAnswerState) {
      fail(
        `Cannot mark commitment ${record.id} as answered from state ${record.state}`
          + (record.state === "held" && record.heldFrom ? ` (held from ${record.heldFrom})` : ""),
        COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
        409,
        { id: record.id, kind: record.kind, from: record.state, to: "answered", reason: "invalid_state" },
      );
    }
    delete record.heldFrom;
    record.state = "answered";
    if (normalizedNote !== undefined) record.note = normalizedNote;
    record.updatedAt = now;
    return { commitment: structuredClone(record), alreadyAnswered: false };
  });
  return { commitment: res.commitment, alreadyAnswered: Boolean(res.alreadyAnswered) };
}

/**
 * Wire a TS7b hit `resolved` event into the commitment ledger, transitioning linked `building`
 * commitment(s) to `ready_to_try` via markReady(). Fail-closed on missing SHA, missing previewRef,
 * missing scope, or stale buildRevision.
 */
export async function syncResolvedHitToCommitments(event, opts = {}) {
  const resolvedSha = typeof event?.resolvedSha === "string" ? event.resolvedSha.trim() : "";
  if (!SHA_RE.test(resolvedSha)) {
    return { updated: [], skipped: [{ reason: "missing_sha" }] };
  }
  const rawPreviewRef = opts?.previewRef ?? event?.previewRef ?? event?.ref;
  const previewRef = typeof rawPreviewRef === "string" ? rawPreviewRef.trim() : "";
  if (!previewRef || previewRef.length > MAX_REF_LENGTH) {
    return { updated: [], skipped: [{ reason: "missing_preview_ref" }] };
  }
  const teamId = lower(opts?.teamId ?? event?.project);
  const laneId = lower(opts?.laneId ?? opts?.lane ?? event?.laneId ?? event?.lane ?? event?.meta?.laneId ?? event?.meta?.lane);
  if (!LANE_PART_RE.test(teamId) || !LANE_PART_RE.test(laneId)) {
    return { updated: [], skipped: [{ reason: "missing_scope" }] };
  }
  const explicitBuildRev = opts?.buildRevision ?? event?.buildRevision ?? event?.meta?.buildRevision;
  if (!Number.isSafeInteger(explicitBuildRev) || explicitBuildRev <= 0) {
    return { updated: [], skipped: [{ reason: "missing_build_revision" }] };
  }
  const scope = { teamId, laneId };
  const ledgerOpts = opts?.rootDir || opts?.baseHome || opts?.home
    ? { ...opts, rootDir: opts.rootDir ?? opts.baseHome ?? opts.home }
    : opts;
  if (opts?.requireExistingLedger !== false && !existsSync(commitmentLedgerPath(scope, ledgerOpts))) {
    return { updated: [], skipped: [{ reason: "no_ledger" }] };
  }

  const explicitId = opts?.commitmentId ?? event?.commitmentId ?? event?.meta?.commitmentId;
  let candidates = [];
  if (explicitId !== undefined && explicitId !== null && String(explicitId).trim() !== "") {
    const cleanId = String(explicitId).trim();
    if (!COMMITMENT_ID_RE.test(cleanId)) {
      return { updated: [], skipped: [{ id: cleanId, reason: "invalid_commitment_id" }] };
    }
    const found = getCommitment(scope, cleanId, ledgerOpts);
    if (!found) {
      return { updated: [], skipped: [{ id: cleanId, reason: "not_found" }] };
    }
    candidates = [found];
  } else {
    candidates = listCommitments(scope, { state: "building" }, ledgerOpts).filter(
      (c) => c.previewRef === previewRef || (!c.previewRef && c.ref === previewRef),
    );
  }

  const hasExplicitStamp = Object.hasOwn(opts ?? {}, "currentStampCommit") && opts.currentStampCommit !== undefined;
  const getCurrentStampCommit = typeof opts?.getCurrentStampCommit === "function"
    ? opts.getCurrentStampCommit
    : () => readPreview(teamId, previewRef, { home: ledgerOpts?.rootDir })?.pinnedSha ?? null;
  const markReadyOpts = hasExplicitStamp ? ledgerOpts : { ...ledgerOpts, getCurrentStampCommit };
  const allowedIds = Array.isArray(opts?.allowedCommitmentIds) ? new Set(opts.allowedCommitmentIds) : null;

  const updated = [];
  const skipped = [];
  for (const c of candidates) {
    if (allowedIds && !allowedIds.has(c.id)) {
      skipped.push({ id: c.id, reason: "stale_build_revision", commitment: c });
      continue;
    }
    if (c.state === "ready_to_try") {
      skipped.push({ id: c.id, reason: "already_ready" });
      continue;
    }
    if (c.state !== "building") {
      skipped.push({ id: c.id, reason: "not_building", state: c.state });
      continue;
    }
    const res = await markReady(
      scope,
      c.id,
      {
        buildRevision: explicitBuildRev,
        ...(hasExplicitStamp ? { currentStampCommit: opts.currentStampCommit } : {}),
        sha: resolvedSha,
        previewRef,
        buildSource: "preview",
      },
      markReadyOpts,
    );
    if (res.ready) updated.push(res.commitment);
    else skipped.push({ id: c.id, reason: res.reason, commitment: res.commitment });
  }
  return { updated, skipped };
}

function resolveStampCommit(opts) {
  if (typeof opts?.getCurrentStampCommit === "function") return opts.getCurrentStampCommit();
  if (Object.hasOwn(opts ?? {}, "currentStampCommit")) return opts.currentStampCommit;
  if (Object.hasOwn(opts ?? {}, "stamp")) {
    return typeof opts.stamp === "string" ? opts.stamp : (opts.stamp?.commit ?? null);
  }
  return undefined;
}

/** A successful preview refresh invalidates only preview-built readiness bound to the old SHA, across every lane ledger. */
export async function demoteStalePreviewCommitments({ teamId, previewRef, previewSha }, opts = {}) {
  const cleanRef = normalizeText(previewRef, "previewRef", MAX_REF_LENGTH);
  const cleanSha = normalizeSha(previewSha);
  const { teamId: cleanTeamId, dir } = resolveScope({ teamId, laneId: "preview" }, opts);
  if (!existsSync(dir)) return { demoted: [] };
  const prefix = `${cleanTeamId}.`;
  const laneIds = readdirSync(dir)
    .filter((file) => file.startsWith(prefix) && file.endsWith(".json"))
    .map((file) => file.slice(prefix.length, -".json".length))
    .filter((laneId) => LANE_PART_RE.test(laneId))
    .sort();
  const demoted = [];
  const errors = [];
  for (const laneId of laneIds) {
    try {
      const res = await mutateLedger({ teamId: cleanTeamId, laneId }, { ...opts, allowRecoverableReady: true }, (doc, { now }) => {
        const laneDemoted = [];
        for (const record of doc.commitments) {
          if (
            record.state === "ready_to_try"
            && record.buildSource === "preview"
            && record.previewRef === cleanRef
            && (!record.sha || !shasMatch(record.sha, cleanSha))
          ) {
            const previous = structuredClone(record);
            record.state = "building";
            delete record.buildSource;
            delete record.sha;
            record.updatedAt = now;
            laneDemoted.push({
              id: record.id,
              from: "ready_to_try",
              to: "building",
              reason: "stamp_mismatch",
              demotedAt: now,
              previous,
            });
          }
        }
        return { dirty: laneDemoted.length > 0, demoted: laneDemoted };
      });
      const laneEntries = res.demoted.map((entry) => ({ laneId, ...entry }));
      demoted.push(...laneEntries);
      opts?.onLaneDemoted?.(laneEntries);
    } catch (err) {
      errors.push({ laneId, err });
    }
  }
  if (errors.length > 0) throw errors[0].err;
  return { demoted };
}

/** Roll back a failed refresh without stranding readiness demoted from the still-pinned original SHA. */
export async function rollbackPreviewRefreshCommitments(
  { teamId, previewRef, failedSha, restoredSha, demoted = [] },
  opts = {},
) {
  const cleanRef = normalizeText(previewRef, "previewRef", MAX_REF_LENGTH);
  const cleanFailedSha = normalizeSha(failedSha);
  const cleanRestoredSha = normalizeSha(restoredSha, { allowNull: true });
  const sameShaRollback = cleanRestoredSha !== null && cleanRestoredSha !== undefined
    && shasMatch(cleanFailedSha, cleanRestoredSha);
  const { teamId: cleanTeamId, dir } = resolveScope({ teamId, laneId: "preview" }, opts);
  if (!existsSync(dir)) return { restored: [], demoted: [] };
  const originals = new Map();
  for (const entry of demoted) {
    const previous = entry?.previous;
    if (
      entry?.laneId && entry?.id && previous?.state === "ready_to_try"
      && previous.buildSource === "preview" && previous.previewRef === cleanRef
      && previous.sha && shasMatch(previous.sha, cleanRestoredSha)
    ) {
      originals.set(`${entry.laneId}\0${entry.id}`, entry);
    }
  }
  const prefix = `${cleanTeamId}.`;
  const laneIds = readdirSync(dir)
    .filter((file) => file.startsWith(prefix) && file.endsWith(".json"))
    .map((file) => file.slice(prefix.length, -".json".length))
    .filter((laneId) => LANE_PART_RE.test(laneId))
    .sort();
  const restored = [];
  const rolledBackPromotions = [];
  const errors = [];
  for (const laneId of laneIds) {
    try {
      const res = await mutateLedger({ teamId: cleanTeamId, laneId }, { ...opts, allowRecoverableReady: true }, (doc, { now }) => {
        const laneRestored = [];
        const laneDemoted = [];
        for (const record of doc.commitments) {
          const original = originals.get(`${laneId}\0${record.id}`);
          const previous = original?.previous;
          let didRestore = false;
          if (original && record.revision === previous.revision && record.buildRevision === previous.buildRevision) {
            const unchangedDemotion = record.state === "building"
              && record.sha === undefined && record.buildSource === undefined
              && record.updatedAt === original.demotedAt;
            const promotedFailedSha = record.state === "ready_to_try"
              && record.buildSource === "preview" && record.previewRef === cleanRef
              && record.sha && shasMatch(record.sha, cleanFailedSha);
            if (unchangedDemotion || promotedFailedSha) {
              record.state = previous.state;
              record.sha = previous.sha;
              record.buildSource = previous.buildSource;
              record.updatedAt = now;
              laneRestored.push({ id: record.id, from: "building", to: "ready_to_try" });
              didRestore = true;
            }
          }
          if (
            !sameShaRollback && !didRestore && record.state === "ready_to_try" && record.buildSource === "preview"
            && record.previewRef === cleanRef && record.sha && shasMatch(record.sha, cleanFailedSha)
          ) {
            record.state = "building";
            delete record.buildSource;
            delete record.sha;
            record.updatedAt = now;
            laneDemoted.push({ id: record.id, from: "ready_to_try", to: "building", reason: "refresh_rollback" });
          }
        }
        return { dirty: laneRestored.length > 0 || laneDemoted.length > 0, restored: laneRestored, demoted: laneDemoted };
      });
      restored.push(...res.restored.map((entry) => ({ laneId, ...entry })));
      rolledBackPromotions.push(...res.demoted.map((entry) => ({ laneId, ...entry })));
    } catch (err) {
      errors.push({ laneId, err });
    }
  }
  if (errors.length > 0) throw errors[0].err;
  return { restored, demoted: rolledBackPromotions };
}

/**
 * K3: Reconcile the commitment ledger against W1 owner-reply receipts and the runtime build stamp
 * on restart or lead handoff:
 * - Unsent drafts (and unsettled pending deliveries) stay untouched and never create commitments.
 * - Accepted messages are deduped by sourceMsgId (replayed messages never create a second commitment).
 * - Held commitments remain held across restart/handoff.
 * - ready_to_try commitments stay ready_to_try only when build finished, revision is current, and
 *   the runtime build stamp matches; otherwise they demote back to building.
 */
export async function reconcileCommitments(scope, opts = {}) {
  const { teamId, laneId, rootDir } = resolveScope(scope, opts);
  const receipt = opts.receipt !== undefined
    ? opts.receipt
    : readReplyReceipt({ teamId, laneId, baseHome: rootDir });

  const replayedItems = opts.replayedItems ?? [];
  if (!Array.isArray(replayedItems)) fail("replayedItems must be an array");
  const normalizedReplay = replayedItems.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail("Invalid replayed commitment item");
    if (!COMMITMENT_KINDS.includes(item.kind)) fail(`Invalid commitment kind: ${item.kind}`);
    const title = normalizeText(item.title, "title", MAX_TITLE_LENGTH, { required: true });
    const sourceMsgId = normalizeText(item.sourceMsgId, "sourceMsgId", MAX_REF_LENGTH, { required: true });
    if (!Number.isSafeInteger(item.sourceIndex) || item.sourceIndex < 0) {
      fail("sourceIndex must be a non-negative integer");
    }
    if (item.origin !== undefined && !COMMITMENT_ORIGINS.includes(item.origin)) {
      fail(`Invalid commitment origin: ${item.origin}`);
    }
    if (item.sourceTextHash !== undefined) {
      if (typeof item.sourceTextHash !== "string" || !SOURCE_TEXT_HASH_RE.test(item.sourceTextHash)) {
        fail("Invalid commitment sourceTextHash");
      }
    }
    if (item.sourceText !== undefined && typeof item.sourceText !== "string") {
      fail("sourceText must be a string");
    }
    const fallbackSourceMsgId = item.fallbackSourceMsgId !== undefined
      ? normalizeText(item.fallbackSourceMsgId, "fallbackSourceMsgId", MAX_REF_LENGTH, { required: true })
      : undefined;
    return { ...item, title, sourceMsgId, ...(fallbackSourceMsgId !== undefined ? { fallbackSourceMsgId } : {}) };
  });

  const acceptedIds = new Set();
  if (typeof receipt?.reply?.sourceMsgId === "string" && receipt.reply.sourceMsgId.trim()) {
    acceptedIds.add(receipt.reply.sourceMsgId.trim());
  }
  if (Array.isArray(opts.acceptedMessages)) {
    for (const msg of opts.acceptedMessages) {
      const id = typeof msg === "string" ? msg.trim() : String(msg?.sourceMsgId ?? "").trim();
      if (id) acceptedIds.add(id);
    }
  }

  const pendingReply = receipt?.pending?.reply;
  const pendingSourceMsgIds = new Set();
  const addPending = (id) => {
    for (const v of sourceMsgIdVariants(id)) pendingSourceMsgIds.add(v);
  };
  if (typeof pendingReply?.sourceMsgId === "string" && pendingReply.sourceMsgId.trim()) {
    addPending(pendingReply.sourceMsgId.trim());
  }
  if (typeof pendingReply?.replySourceMsgId === "string" && pendingReply.replySourceMsgId.trim()) {
    addPending(pendingReply.replySourceMsgId.trim());
  }
  if (Number.isSafeInteger(pendingReply?.seq)) {
    addPending(receipt?.gen ? `r:${receipt.gen}:${pendingReply.seq}` : `r:${pendingReply.seq}`);
  }
  const isPendingSourceMsgId = (id) => hasSourceMsgIdVariant(pendingSourceMsgIds, id);
  for (const id of [...acceptedIds]) {
    if (isPendingSourceMsgId(id)) acceptedIds.delete(id);
  }

  const previewStampResolver = typeof opts.getPreviewStampCommit === "function"
    ? opts.getPreviewStampCommit
    : (rec) => {
        if (!rec?.previewRef) return null;
        try {
          return readPreview(teamId, rec.previewRef, { home: rootDir, forCommitmentSha: rec.sha })?.pinnedSha ?? null;
        } catch {
          return null;
        }
      };

  const res = await mutateLedger(scope, { ...opts, allowRecoverableReady: true }, (doc, { now, nowMs }) => {
    // M1 (idea-3093): resolve runtime build stamp inside the locked ledger mutation.
    const resolvedStamp = resolveStampCommit(opts);
    const stampCommit = typeof resolvedStamp === "string" && resolvedStamp.trim()
      ? resolvedStamp.trim()
      : null;
    let dirty = false;
    const preExistingSourceMsgIds = new Set(doc.commitments.map((c) => c.sourceMsgId));
    const dedupedSourceMsgIds = new Set();
    const unrecordedSourceMsgIds = new Set();
    const added = [];

    const isRecordedIn = (set, id, meta) =>
      hasSourceMsgIdVariant(set, id)
      || collisionCandidatesFor(id, meta).some((cid) => hasSourceMsgIdVariant(set, cid));

    for (const sourceMsgId of acceptedIds) {
      if (isRecordedIn(preExistingSourceMsgIds, sourceMsgId, { receiptReply: receipt?.reply })) {
        dedupedSourceMsgIds.add(sourceMsgId);
      } else {
        unrecordedSourceMsgIds.add(sourceMsgId);
      }
    }

    const existingIds = new Set(doc.commitments.map((c) => c.id));
    for (const item of normalizedReplay) {
      if (isPendingSourceMsgId(item.sourceMsgId)) {
        continue;
      }
      const meta = {
        sourceText: item.sourceText,
        title: item.title,
        fallbackSourceMsgId: item.fallbackSourceMsgId,
        receiptReply: receipt?.reply,
      };
      if (isRecordedIn(preExistingSourceMsgIds, item.sourceMsgId, meta)) {
        dedupedSourceMsgIds.add(item.sourceMsgId);
        continue;
      }
      const candidates = [item.sourceMsgId, ...collisionCandidatesFor(item.sourceMsgId, meta)];
      const dupInBatch = doc.commitments.some(
        (c) => c.sourceIndex === item.sourceIndex && candidates.some((id) => sourceMsgIdMatches(c.sourceMsgId, id)),
      );
      if (dupInBatch) {
        dedupedSourceMsgIds.add(item.sourceMsgId);
        continue;
      }
      const record = {
        id: generateId(existingIds, nowMs),
        kind: item.kind,
        title: item.title,
        state: "noted",
        revision: 1,
        sourceMsgId: item.sourceMsgId,
        sourceIndex: item.sourceIndex,
        buildRevision: 0,
        createdAt: now,
        updatedAt: now,
        ...(item.origin !== undefined ? { origin: item.origin } : {}),
        ...(item.sourceTextHash !== undefined ? { sourceTextHash: item.sourceTextHash } : {}),
      };
      applyOptionalMeta(record, item);
      existingIds.add(record.id);
      doc.commitments.push(record);
      added.push(structuredClone(record));
      unrecordedSourceMsgIds.delete(item.sourceMsgId);
      dirty = true;
    }

    const held = [];
    const ready = [];
    const demoted = [];

    for (const record of doc.commitments) {
      if (record.state === "held") {
        if (record.buildRevision > record.revision) {
          record.buildRevision = 0;
          delete record.sha;
          record.updatedAt = now;
          dirty = true;
        }
        held.push(structuredClone(record));
        continue;
      }
      if (record.state === "ready_to_try") {
        let reason = null;
        const wasPreviewSource = record.buildSource === "preview";
        if (!record.sha || record.buildRevision < 1) {
          reason = "build_incomplete";
        } else if (record.buildRevision !== record.revision) {
          reason = "stale_revision";
        } else if (wasPreviewSource) {
          // Preview-verified commitments must match a live/pinned preview build stamp.
          const previewStamp = record.previewRef ? previewStampResolver(structuredClone(record)) : null;
          if (!previewStamp) {
            reason = "missing_stamp";
          } else if (!shasMatch(record.sha, previewStamp)) {
            reason = "stamp_mismatch";
          }
        } else if (opts?.runtimeStampMismatch) {
          reason = "stamp_mismatch";
        } else if (!stampCommit) {
          reason = "missing_stamp";
        } else if (!shasMatch(record.sha, stampCommit)) {
          reason = "stamp_mismatch";
        }
        if (reason) {
          record.state = "building";
          delete record.buildSource;
          // A runtime stamp mismatch demotes readiness, but the SHA still binds this build revision.
          // Preview stamp mismatches clear record.sha so a restored pin or new preview build can
          // markReady at the same revision without being trapped by a failed refresh SHA.
          if (reason !== "stamp_mismatch" || wasPreviewSource) delete record.sha;
          if (record.buildRevision > record.revision) {
            record.buildRevision = 0;
          }
          record.updatedAt = now;
          dirty = true;
          demoted.push({ id: record.id, from: "ready_to_try", to: "building", reason });
        } else {
          ready.push(structuredClone(record));
        }
      } else if (record.buildRevision > record.revision) {
        record.buildRevision = 0;
        delete record.sha;
        record.updatedAt = now;
        dirty = true;
      }
    }

    return {
      dirty,
      summary: {
        teamId,
        laneId,
        stampCommit,
        receipt: receipt
          ? {
              gen: receipt.gen ?? null,
              seq: receipt.seq ?? 0,
              reply: receipt.reply ? structuredClone(receipt.reply) : null,
              hasPending: Boolean(receipt.pending),
            }
          : null,
        ...(opts.draft !== undefined ? { draft: structuredClone(opts.draft) } : {}),
        draftUntouched: true,
        added,
        dedupedSourceMsgIds: [...dedupedSourceMsgIds],
        unrecordedSourceMsgIds: [...unrecordedSourceMsgIds],
        held,
        ready,
        demoted,
        open: structuredClone(doc.commitments.filter((c) => !TERMINAL_STATES.includes(c.state))),
      },
    };
  });

  return res.summary;
}

/** Convenience bound handle for a single (teamId, laneId) ledger. */
export function openCommitmentLedger(scope, defaultOpts = {}) {
  const merged = (opts) => (opts ? { ...defaultOpts, ...opts } : defaultOpts);
  return {
    path: commitmentLedgerPath(scope, defaultOpts),
    read: (opts) => readLedger(scope, merged(opts)),
    add: (input, opts) => addCommitment(scope, input, merged(opts)),
    get: (id, opts) => getCommitment(scope, id, merged(opts)),
    list: (filter, opts) => listCommitments(scope, filter, merged(opts)),
    transition: (id, nextState, patch, opts) => transitionCommitment(scope, id, nextState, patch, merged(opts)),
    revise: (id, patch, opts) => reviseCommitment(scope, id, patch, merged(opts)),
    set: (id, patch, opts) => setCommitment(scope, id, patch, merged(opts)),
    hold: (id, patch, opts) => holdCommitment(scope, id, patch, merged(opts)),
    release: (id, patch, opts) => releaseCommitment(scope, id, patch, merged(opts)),
    supersede: (id, byId, opts) => supersedeCommitment(scope, id, byId, merged(opts)),
    split: (id, children, opts) => splitCommitment(scope, id, children, merged(opts)),
    markReady: (id, input, opts) => markReady(scope, id, input, merged(opts)),
    adopt: (id, opts) => adoptCommitment(scope, id, merged(opts)),
    answer: (id, patch, opts) => answerCommitment(scope, id, patch, merged(opts)),
    reconcile: (opts) => reconcileCommitments(scope, merged(opts)),
  };
}
