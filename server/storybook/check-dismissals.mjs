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

function fnv1a32(str, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * Pure, deterministic dismissal ID for a Storybook check finding.
 * Matches src/storybookLogic.ts `findingDismissId` byte-for-byte.
 * - Uses `f.id` directly when the check already provides a fact-scoped stable id (#17/#20/#21/#22).
 * - Otherwise hashes check + entityRef + source.path + line-number-scrubbed message so unrelated
 *   line shifts stay dismissed while changed items/givers/values surface the finding again.
 */
export function findingDismissId(f) {
  if (typeof f?.id === "string" && f.id.trim()) return f.id.trim();
  const check = typeof f?.check === "string" ? f.check.trim() : "";
  const ref = f?.entityRef && typeof f.entityRef.kind === "string" && typeof f.entityRef.id === "string"
    ? `${f.entityRef.kind}:${f.entityRef.id}`
    : "";
  const srcPath = typeof f?.source?.path === "string" ? f.source.path : "";
  const normMsg = String(f?.msg ?? "")
    .replace(/:\d+(?:-\d+)?\b/g, ":#")
    .replace(/\s+/g, " ")
    .trim();
  const key = `${check}\u0000${ref}\u0000${srcPath}\u0000${normMsg}`;
  return `check:${check}:${fnv1a32(key, 0x811c9dc5)}${fnv1a32(key, 0x01000193)}`;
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

function writeAtomicJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    fs.renameSync(tmp, filePath);
    renamed = true;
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
