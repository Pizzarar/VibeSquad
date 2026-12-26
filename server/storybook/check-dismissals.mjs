// Storybook game-data check dismissals store (PLAN_CONTENT_CHECKS.md B2).
// Stored server-side in <vs home>/storybook/<project>/check-dismissals.json, never in the project repo.
// Schema: { version: 1, dismissals: [{ id, reason, by, at }] }.
// A damaged file is never silently overwritten or read as "nothing dismissed": reads report { damaged: true, error }
// and writes refuse with 409 so the file stays untouched until repaired.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataHome } from "./git-read.mjs";

export const CHECK_DISMISSALS_VERSION = 1;
export const CHECK_DISMISSALS_MAX = 5000;
export const CHECK_ID_MAX_LEN = 512;
export const CHECK_REASON_MAX_LEN = 240;

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const safeProject = (project) => String(project ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "_");

export function checkDismissalsPath(project, { home } = {}) {
  const h = home || dataHome();
  return path.join(h, "storybook", safeProject(project), "check-dismissals.json");
}

const FSYNC_IGNORE_CODES = new Set(["EINVAL", "ENOSYS", "EROFS", "EBADF", "EPERM", "EISDIR"]);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const UTF8 = new TextEncoder();

function rotr(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/** Pure-JS SHA-256 hex digest (UTF-8). Matches src/storybookLogic.ts byte-for-byte. */
function sha256Hex(str) {
  const bytes = UTF8.encode(String(str));
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
}

/**
 * Pure, deterministic dismissal ID for a Storybook check finding.
 * Matches src/storybookLogic.ts `findingDismissId` byte-for-byte.
 * - Uses `f.id` directly when <= CHECK_ID_MAX_LEN; hashes longer ids with SHA-256 so they stay dismissable/sendable.
 * - Without `f.id`, hashes check + entityRef + source.path + (source.line only when entityRef is absent) + verbatim
 *   whitespace-normalized message so unrelated line shifts on entity-anchored findings stay dismissed while duplicate
 *   line-less findings (#8 TODOs, #3 repeated quotes) and numeric facts (#12 ids) never collide or stay hidden.
 */
export function findingDismissId(f) {
  const check = typeof f?.check === "string" ? f.check.trim() : "";
  const safeCheck = check.slice(0, 32);
  if (typeof f?.id === "string" && f.id.trim()) {
    const rawId = f.id.trim();
    if (rawId.length <= CHECK_ID_MAX_LEN) return rawId;
    return `check:${safeCheck}:h:${sha256Hex(rawId)}`;
  }
  const hasRef = Boolean(
    f?.entityRef
    && typeof f.entityRef.kind === "string" && f.entityRef.kind
    && typeof f.entityRef.id === "string" && f.entityRef.id,
  );
  const refKind = hasRef ? f.entityRef.kind : "";
  const refId = hasRef ? f.entityRef.id : "";
  const srcPath = typeof f?.source?.path === "string" ? f.source.path : "";
  const srcLine = !hasRef && f?.source?.line != null ? String(f.source.line) : "";
  const normMsg = String(f?.msg ?? "").replace(/\s+/g, " ").trim();
  const key = JSON.stringify([check, refKind, refId, srcPath, srcLine, normMsg]);
  return `check:${safeCheck}:${sha256Hex(key)}`;
}

/** Validate a check-dismissals payload. Returns { ok: true, data } or { ok: false, error }. */
export function validateCheckDismissalsFile(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: "file must be a JSON object" };
  if (raw.version !== CHECK_DISMISSALS_VERSION) {
    return { ok: false, error: `unsupported version (expected ${CHECK_DISMISSALS_VERSION})` };
  }
  if (!Array.isArray(raw.dismissals)) return { ok: false, error: "dismissals must be an array" };
  const byId = new Map();
  for (let i = 0; i < raw.dismissals.length; i++) {
    const d = raw.dismissals[i];
    const at = `dismissals[${i}]`;
    if (!isPlainObject(d)) return { ok: false, error: `${at} must be an object` };
    if (typeof d.id !== "string" || !d.id.trim() || d.id.length > CHECK_ID_MAX_LEN) {
      return { ok: false, error: `${at}.id must be a non-empty string (<= ${CHECK_ID_MAX_LEN} chars)` };
    }
    if (typeof d.reason !== "string" || d.reason.length > CHECK_REASON_MAX_LEN) {
      return { ok: false, error: `${at}.reason must be a string (<= ${CHECK_REASON_MAX_LEN} chars)` };
    }
    if (typeof d.by !== "string" || !d.by.trim() || d.by.length > 120) {
      return { ok: false, error: `${at}.by must be a non-empty string (<= 120 chars)` };
    }
    if (typeof d.at !== "string" || !d.at.trim() || Number.isNaN(Date.parse(d.at))) {
      return { ok: false, error: `${at}.at must be a valid ISO timestamp` };
    }
    const id = d.id.trim();
    byId.delete(id);
    byId.set(id, { id, reason: d.reason, by: d.by.trim(), at: d.at.trim() });
  }
  return { ok: true, data: { version: CHECK_DISMISSALS_VERSION, dismissals: [...byId.values()] } };
}

function fsyncDir(dirPath) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = fs.openSync(dirPath, "r");
  } catch (err) {
    if (FSYNC_IGNORE_CODES.has(err?.code) || err?.code === "ENOENT") return;
    throw err;
  }
  try {
    fs.fsyncSync(fd);
  } catch (err) {
    if (!FSYNC_IGNORE_CODES.has(err?.code)) throw err;
  } finally {
    fs.closeSync(fd);
  }
}

function writeAtomicJson(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let renamed = false;
  try {
    const fd = fs.openSync(tmp, "wx");
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2) + "\n", "utf8");
      try {
        fs.fsyncSync(fd);
      } catch (err) {
        if (!FSYNC_IGNORE_CODES.has(err?.code)) throw err;
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
    renamed = true;
    fsyncDir(dir);
  } finally {
    if (!renamed) {
      try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    }
  }
  return filePath;
}

function damagedResult(reason) {
  return {
    ok: false,
    exists: true,
    damaged: true,
    error: `Saved dismissals file (check-dismissals.json) is damaged (${reason}). It was kept untouched so nothing was overwritten.`,
    dismissals: [],
  };
}

/**
 * Read dismissals for a project. Never hides a damaged file behind an empty list.
 * Returns { ok, exists, damaged, error, dismissals }.
 */
export function readCheckDismissals(project, opts = {}) {
  const filePath = checkDismissalsPath(project, opts);
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (e) {
    if (e?.code === "ENOENT") return { ok: true, exists: false, damaged: false, error: null, dismissals: [] };
    return damagedResult(String(e?.code || "unreadable"));
  }
  if (!stat.isFile()) return damagedResult("not a regular file");
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    return damagedResult(String(e?.code || "unreadable"));
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return damagedResult("invalid JSON");
  }
  const v = validateCheckDismissalsFile(parsed);
  if (!v.ok) return damagedResult(v.error);
  return { ok: true, exists: true, damaged: false, error: null, dismissals: v.data.dismissals };
}

/**
 * Add or undo a check dismissal. Refuses to overwrite a damaged file (throws 409 code="damaged").
 */
export function updateCheckDismissal(project, input = {}, opts = {}) {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id || id.length > CHECK_ID_MAX_LEN) {
    const err = new Error(`id must be a non-empty string (<= ${CHECK_ID_MAX_LEN} chars)`);
    err.status = 400;
    throw err;
  }
  const undo = Boolean(input.undo);
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== "string") {
    const err = new Error("reason must be a string");
    err.status = 400;
    throw err;
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length > CHECK_REASON_MAX_LEN) {
    const err = new Error(`reason exceeds ${CHECK_REASON_MAX_LEN} chars (${reason.length})`);
    err.status = 400;
    throw err;
  }
  const by = typeof input.by === "string" && input.by.trim() ? input.by.trim().slice(0, 120) : "owner";
  const at = typeof input.at === "string" && input.at.trim() && !Number.isNaN(Date.parse(input.at))
    ? input.at.trim()
    : new Date().toISOString();

  const cur = readCheckDismissals(project, opts);
  if (cur.damaged) {
    const err = new Error(cur.error);
    err.status = 409;
    err.code = "damaged";
    throw err;
  }

  let next = cur.dismissals.filter((d) => d.id !== id);
  if (!undo) {
    next.push({ id, reason, by, at });
  }
  const cap = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : CHECK_DISMISSALS_MAX;
  if (next.length > cap) next = next.slice(next.length - cap);

  writeAtomicJson(checkDismissalsPath(project, opts), { version: CHECK_DISMISSALS_VERSION, dismissals: next });
  return { ok: true, dismissals: next };
}

/**
 * Keep a damaged dismissals file aside (never deleted) and start a fresh empty store atomically.
 * Refuses with 409 code="not_damaged" if the current file is healthy or absent.
 */
export function resetDamagedCheckDismissals(project, opts = {}) {
  const cur = readCheckDismissals(project, opts);
  if (!cur.damaged) {
    const err = new Error("Saved dismissals file is not damaged.");
    err.status = 409;
    err.code = "not_damaged";
    throw err;
  }
  const filePath = checkDismissalsPath(project, opts);
  const dir = path.dirname(filePath);
  const now = opts.now instanceof Date ? opts.now : new Date();
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
  const backupName = `check-dismissals.damaged-${stamp}-${randomBytes(3).toString("hex")}.json`;
  const backupPath = path.join(dir, backupName);
  fs.renameSync(filePath, backupPath);
  fsyncDir(dir);
  writeAtomicJson(filePath, { version: CHECK_DISMISSALS_VERSION, dismissals: [] });
  return { ok: true, backupName, dismissals: [] };
}
