// Storybook authoring mutations on the linked review worktree + storybook/review-* branch.
// Reuses the hardened repo/worktree/git-safety, confinement, tool-runner, and rollback helpers from marks.mjs.
// Never touches the main checkout. Never pushes. Enforces strict payload validation (no prototype pollution).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  APPLY_TOOL_MAX_OUTPUT,
  APPLY_TOOL_TIMEOUT_MS,
  MarkError,
  REVIEW_DIR,
  SHEET,
  assertNoGitRedirections,
  assertSafeRepo,
  assertSupportedRefFormat,
  buildStagedTx,
  clearStagedTx,
  commitIn,
  ensureSession,
  git,
  hasReviewTool,
  listMarks,
  locked,
  parseNulPaths,
  pendingRows,
  readSheet,
  recoverStagedTx,
  resolveInsideWorktree,
  rollbackWorktree,
  runReviewTool,
  snapshotWorktreeFiles,
  statusEntries,
  tail,
  writeStagedTx,
} from "./marks.mjs";
import { runGit } from "./git-read.mjs";
import { JsonSpanError, applyJsonEdits, parseJsonSpans } from "./json-span.mjs";

export const DATA_FILES = Object.freeze({
  questlines: "data/questlines.json",
  traders: "data/traders.json",
  squad: "data/squad.json",
  relations: "data/trader_relations.json",
  locations: "data/locations.json",
});

const ALLOWED_DATA_FILES = new Set(Object.values(DATA_FILES));
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ALLOWED_TASK_TYPES = new Set(["deliver", "kill", "extract", "reach", "other"]);

// Read-only lookup files for validating IDs during break fixes. Never writable by author.mjs (except locations, which is in DATA_FILES).
const READONLY_LOOKUP_FILES = Object.freeze({
  items: "data/items.json",
  enemies: "data/enemies.json",
  locations: "data/locations.json",
  rooms: "data/rooms.json",
  skills: "data/skills.json",
});
const ALLOWED_LOOKUP_FILES = new Set(Object.values(READONLY_LOOKUP_FILES));

export const QUEST_FIX_FIELDS = Object.freeze([
  "task.item_id",
  "task.enemy_id",
  "task.location",
  "task.room",
  "task.skill",
  "task.qty",
  "task.level",
]);
const QUEST_FIX_FIELD_SET = new Set(QUEST_FIX_FIELDS);
const QUEST_FIX_TASK_TYPES = Object.freeze({
  "task.item_id": new Set(["deliver"]),
  "task.enemy_id": new Set(["kill"]),
  "task.location": new Set(["kill", "extract"]),
  "task.room": new Set(["reach"]),
  "task.skill": new Set(["reach"]),
  "task.level": new Set(["reach"]),
  "task.qty": ALLOWED_TASK_TYPES,
});

export const LOCATION_FIX_FIELDS = Object.freeze([
  "enemy_pool.add",
  "boss.enemy_id",
]);
const LOCATION_FIX_FIELD_SET = new Set(LOCATION_FIX_FIELDS);

const MAX_TITLE = 200;
const MAX_DISPLAY = 120;
const MAX_DESC = 1000;
const MAX_TEXT = 4000;
const MAX_STEPS = 500;
const MAX_MEMBERS = 200;
const MAX_LINES = 500;
const MAX_QTY = 1_000_000;
const MAX_LEVEL = 10_000;
const MAX_REP = 100;

export const AUTHOR_ACTIONS = new Set([
  "quest-step-add",
  "quest-step-remove",
  "quest-step-reorder",
  "quest-step-update",
  "location-roster-fix",
  "character-add",
  "character-remove",
  "character-rename",
  "character-move",
  "line-add",
  "line-remove",
  "line-rename",
  "line-move",
  "undo",
]);

const NON_UNDO_ACTIONS = new Set([...AUTHOR_ACTIONS].filter((a) => a !== "undo"));
const SHA40_RE = /^[0-9a-f]{40}$/;
const STALE_UNDO_MSG = "Something else changed since, so this can't be undone here.";

const sameReal = (a, b) => (process.platform === "win32" ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);

/** Reject objects with prototype-pollution keys anywhere in an input tree (including own __proto__). */
export function assertNoForbiddenKeys(val, label = "payload", depth = 0) {
  if (depth > 20) throw new MarkError(`${label} is nested too deeply`, 400);
  if (val === null || typeof val !== "object") return;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) assertNoForbiddenKeys(val[i], `${label}[${i}]`, depth + 1);
    return;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) {
    throw new MarkError(`${label} must be a plain object`, 400);
  }
  for (const k of Object.getOwnPropertyNames(val)) {
    if (FORBIDDEN_KEYS.has(k)) throw new MarkError(`${label} contains forbidden key "${k}"`, 400);
    assertNoForbiddenKeys(val[k], `${label}.${k}`, depth + 1);
  }
}

function assertPlainObject(val, label, allowedKeys) {
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    throw new MarkError(`${label} must be an object`, 400);
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) {
    throw new MarkError(`${label} must be a plain object`, 400);
  }
  const keys = Object.getOwnPropertyNames(val);
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k)) throw new MarkError(`${label} contains forbidden key "${k}"`, 400);
    if (allowedKeys && !allowedKeys.has(k)) throw new MarkError(`Unknown field "${k}" in ${label}`, 400);
  }
  return val;
}

function reqId(obj, key, label = key) {
  const v = obj[key];
  if (typeof v !== "string" || !ID_RE.test(v)) {
    throw new MarkError(`${label} must match ${ID_RE} (lowercase letters, digits, _ or -, max 64 chars)`, 400);
  }
  return v;
}

function optId(obj, key, label = key) {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null || obj[key] === "") return undefined;
  return reqId(obj, key, label);
}

function reqStr(obj, key, maxLen, { allowEmpty = false } = {}) {
  const v = obj[key];
  if (typeof v !== "string") throw new MarkError(`${key} must be a string`, 400);
  const s = v.replace(/\r\n?/g, "\n").trim();
  if (!allowEmpty && !s) throw new MarkError(`${key} cannot be empty`, 400);
  if (s.length > maxLen) throw new MarkError(`${key} must be at most ${maxLen} characters`, 400);
  return s;
}

function optStr(obj, key, maxLen) {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) return "";
  return reqStr(obj, key, maxLen, { allowEmpty: true });
}

function optInt(obj, key, min, max) {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null || obj[key] === "") return undefined;
  const v = obj[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new MarkError(`${key} must be an integer between ${min} and ${max}`, 400);
  }
  return v;
}

function optNum(obj, key, min, max) {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null || obj[key] === "") return undefined;
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    throw new MarkError(`${key} must be a number between ${min} and ${max}`, 400);
  }
  return v;
}

const TASK_KEYS = new Set(["type", "item_id", "enemy_id", "location", "room", "skill", "qty", "level"]);

function validateTask(raw) {
  if (raw === undefined || raw === null) return undefined;
  const t = assertPlainObject(raw, "task", TASK_KEYS);
  if (!Object.hasOwn(t, "type") || typeof t.type !== "string" || !ALLOWED_TASK_TYPES.has(t.type)) {
    throw new MarkError(`task.type must be one of: ${[...ALLOWED_TASK_TYPES].join(", ")}`, 400);
  }
  const out = { type: t.type };
  for (const k of ["item_id", "enemy_id", "location", "room", "skill"]) {
    const v = optId(t, k, `task.${k}`);
    if (v !== undefined) out[k] = v;
  }
  const qty = optInt(t, "qty", 1, MAX_QTY);
  if (qty !== undefined) out.qty = qty;
  const level = optInt(t, "level", 1, MAX_LEVEL);
  if (level !== undefined) out.level = level;
  return out;
}

const ACTION_KEYS = {
  "quest-step-add": new Set(["action", "trader", "id", "title", "story", "task", "rep", "index"]),
  "quest-step-remove": new Set(["action", "trader", "id"]),
  "quest-step-reorder": new Set(["action", "trader", "id", "direction"]),
  "quest-step-update": new Set(["action", "trader", "id", "field", "value", "expectedSha", "expectedValue"]),
  "location-roster-fix": new Set(["action", "location", "field", "value", "expectedSha", "expectedValue"]),
  "character-add": new Set(["action", "kind", "id", "displayName", "description"]),
  "character-remove": new Set(["action", "kind", "id"]),
  "character-rename": new Set(["action", "kind", "id", "newId", "displayName", "description"]),
  "character-move": new Set(["action", "kind", "id", "direction"]),
  "line-add": new Set(["action", "speaker", "key", "text"]),
  "line-remove": new Set(["action", "target", "speaker", "key", "trader", "id"]),
  "line-rename": new Set(["action", "speaker", "key", "newKey"]),
  "line-move": new Set(["action", "speaker", "key", "direction", "toSpeaker", "toKey"]),
  undo: new Set(["action", "commit"]),
};

function reqSha40(obj, key) {
  const v = obj[key];
  if (typeof v !== "string" || !SHA40_RE.test(v)) {
    throw new MarkError(`${key} must be a 40-character lowercase hex commit hash`, 400);
  }
  return v;
}

function optExpectedValue(obj) {
  if (!Object.hasOwn(obj, "expectedValue")) return { has: false, value: undefined };
  const v = obj.expectedValue;
  if (v === null) return { has: true, value: null };
  if (typeof v === "string") {
    if (v.length > MAX_DISPLAY) throw new MarkError(`expectedValue must be at most ${MAX_DISPLAY} characters`, 400);
    return { has: true, value: v };
  }
  if (typeof v === "number" && Number.isFinite(v)) return { has: true, value: v };
  throw new MarkError("expectedValue must be a string, finite number, or null", 400);
}

/** Strictly validate and normalize an author mutation payload. Throws MarkError(400) on invalid input. */
export function validateAuthorPayload(raw) {
  assertNoForbiddenKeys(raw, "payload");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MarkError("Request body must be a JSON object", 400);
  }
  const action = raw.action;
  if (typeof action !== "string" || !AUTHOR_ACTIONS.has(action)) {
    throw new MarkError(`action must be one of: ${[...AUTHOR_ACTIONS].join(", ")}`, 400);
  }
  const p = assertPlainObject(raw, action, ACTION_KEYS[action]);
  switch (action) {
    case "quest-step-add": {
      const trader = reqId(p, "trader");
      const id = reqId(p, "id");
      const title = reqStr(p, "title", MAX_TITLE);
      const story = optStr(p, "story", MAX_TEXT);
      const task = validateTask(p.task);
      const rep = optNum(p, "rep", 0, MAX_REP) ?? 0.05;
      const index = optInt(p, "index", 0, MAX_STEPS);
      return { action, trader, id, title, story, ...(task ? { task } : {}), rep, ...(index !== undefined ? { index } : {}) };
    }
    case "quest-step-remove":
      return { action, trader: reqId(p, "trader"), id: reqId(p, "id") };
    case "quest-step-reorder": {
      const direction = p.direction;
      if (direction !== "up" && direction !== "down") {
        throw new MarkError('direction must be "up" or "down"', 400);
      }
      return { action, trader: reqId(p, "trader"), id: reqId(p, "id"), direction };
    }
    case "quest-step-update": {
      const trader = reqId(p, "trader");
      const id = reqId(p, "id");
      const field = p.field;
      if (typeof field !== "string" || !QUEST_FIX_FIELD_SET.has(field)) {
        throw new MarkError(`field must be one of: ${QUEST_FIX_FIELDS.join(", ")}`, 400);
      }
      let value;
      if (field === "task.qty") {
        const v = p.value;
        if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_QTY) {
          throw new MarkError(`value for task.qty must be an integer between 1 and ${MAX_QTY}`, 400);
        }
        value = v;
      } else if (field === "task.level") {
        const v = p.value;
        if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_LEVEL) {
          throw new MarkError(`value for task.level must be an integer between 1 and ${MAX_LEVEL}`, 400);
        }
        value = v;
      } else {
        value = reqId(p, "value", "value");
      }
      const expectedSha = reqSha40(p, "expectedSha");
      const exp = optExpectedValue(p);
      return { action, trader, id, field, value, expectedSha, ...(exp.has ? { expectedValue: exp.value } : {}) };
    }
    case "location-roster-fix": {
      const location = reqId(p, "location");
      const field = p.field;
      if (typeof field !== "string" || !LOCATION_FIX_FIELD_SET.has(field)) {
        throw new MarkError(`field must be one of: ${LOCATION_FIX_FIELDS.join(", ")}`, 400);
      }
      const value = reqId(p, "value", "value");
      const expectedSha = reqSha40(p, "expectedSha");
      const exp = optExpectedValue(p);
      return { action, location, field, value, expectedSha, ...(exp.has ? { expectedValue: exp.value } : {}) };
    }
    case "character-add": {
      const kind = p.kind;
      if (kind !== "trader" && kind !== "squad") {
        throw new MarkError('kind must be "trader" or "squad"', 400);
      }
      const id = reqId(p, "id");
      const displayName = reqStr(p, "displayName", MAX_DISPLAY);
      const description = optStr(p, "description", MAX_DESC);
      return { action, kind, id, displayName, description };
    }
    case "character-remove": {
      const kind = p.kind;
      if (kind !== "trader" && kind !== "squad") {
        throw new MarkError('kind must be "trader" or "squad"', 400);
      }
      return { action, kind, id: reqId(p, "id") };
    }
    case "character-rename": {
      const kind = p.kind;
      if (kind !== "trader" && kind !== "squad") {
        throw new MarkError('kind must be "trader" or "squad"', 400);
      }
      const id = reqId(p, "id");
      const hasNewId = Object.hasOwn(p, "newId") && p.newId !== undefined;
      const hasDisplayName = Object.hasOwn(p, "displayName") && p.displayName !== undefined;
      const hasDescription = Object.hasOwn(p, "description") && p.description !== undefined;
      if (!hasNewId && !hasDisplayName && !hasDescription) {
        throw new MarkError("Provide a new ID, display name, or description to update", 400);
      }
      const out = { action, kind, id };
      if (hasNewId) out.newId = reqId(p, "newId");
      if (hasDisplayName) out.displayName = reqStr(p, "displayName", MAX_DISPLAY);
      if (hasDescription) out.description = reqStr(p, "description", MAX_DESC, { allowEmpty: true });
      return out;
    }
    case "character-move": {
      const kind = p.kind;
      if (kind !== "trader" && kind !== "squad") {
        throw new MarkError('kind must be "trader" or "squad"', 400);
      }
      const direction = p.direction;
      if (direction !== "up" && direction !== "down") {
        throw new MarkError('direction must be "up" or "down"', 400);
      }
      return { action, kind, id: reqId(p, "id"), direction };
    }
    case "line-add":
      return {
        action,
        speaker: reqId(p, "speaker"),
        key: reqId(p, "key"),
        text: reqStr(p, "text", MAX_TEXT),
      };
    case "line-rename":
      return {
        action,
        speaker: reqId(p, "speaker"),
        key: reqId(p, "key"),
        newKey: reqId(p, "newKey"),
      };
    case "line-move": {
      const speaker = reqId(p, "speaker");
      const key = reqId(p, "key");
      const hasDir = Object.hasOwn(p, "direction") && p.direction !== undefined;
      const hasToSpeaker = Object.hasOwn(p, "toSpeaker") && p.toSpeaker !== undefined;
      const hasToKey = Object.hasOwn(p, "toKey") && p.toKey !== undefined;
      if (hasDir && (hasToSpeaker || hasToKey)) {
        throw new MarkError("line-move accepts either direction or toSpeaker/toKey, not both", 400);
      }
      if (!hasDir && !hasToSpeaker) {
        throw new MarkError("line-move requires either direction or toSpeaker", 400);
      }
      if (hasDir) {
        if (p.direction !== "up" && p.direction !== "down") {
          throw new MarkError('direction must be "up" or "down"', 400);
        }
        return { action, speaker, key, direction: p.direction };
      }
      const toSpeaker = reqId(p, "toSpeaker");
      const out = { action, speaker, key, toSpeaker };
      if (hasToKey) out.toKey = reqId(p, "toKey");
      return out;
    }
    case "line-remove": {
      const target = p.target ?? "relation";
      if (target === "relation") {
        if (Object.hasOwn(p, "trader") || Object.hasOwn(p, "id")) {
          throw new MarkError('line-remove with target "relation" accepts only speaker and key', 400);
        }
        return { action, target: "relation", speaker: reqId(p, "speaker"), key: reqId(p, "key") };
      }
      if (target === "quest-story") {
        if (Object.hasOwn(p, "speaker") || Object.hasOwn(p, "key")) {
          throw new MarkError('line-remove with target "quest-story" accepts only trader and id', 400);
        }
        return { action, target: "quest-story", trader: reqId(p, "trader"), id: reqId(p, "id") };
      }
      throw new MarkError('target must be "relation" or "quest-story"', 400);
    }
    case "undo": {
      const commit = p.commit;
      if (typeof commit !== "string" || !SHA40_RE.test(commit)) {
        throw new MarkError("commit must be a 40-character lowercase hex commit hash", 400);
      }
      return { action, commit };
    }
    default:
      throw new MarkError(`Unknown action: ${action}`, 400);
  }
}

/**
 * Verify a target data file is strictly inside the worktree with zero symlink components anywhere along its path.
 * Refuses path traversal, absolute paths, non-allowlisted paths, directories, and symlinks with 403.
 */
function assertSafeAllowlistedFile(wt, rel, allowSet, label) {
  if (typeof rel !== "string" || !allowSet.has(rel)) {
    throw new MarkError(`${label} is not allowed`, 403);
  }
  if (path.isAbsolute(rel) || rel.includes("\\") || rel.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    throw new MarkError("Invalid target data path", 403);
  }
  const realRoot = fs.realpathSync.native(path.resolve(wt));
  const parts = rel.split("/");
  for (let i = 0; i < parts.length; i++) {
    const cur = path.join(realRoot, ...parts.slice(0, i + 1));
    const isLast = i === parts.length - 1;
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) throw new MarkError(`Missing data file ${rel} in the review worktree`, 404);
    if (st.isSymbolicLink()) {
      throw new MarkError(`Data path ${rel} contains a symlink and cannot be written safely`, 403);
    }
    if (isLast) {
      if (!st.isFile()) throw new MarkError(`Data path ${rel} is not a regular file`, 403);
    } else {
      if (!st.isDirectory()) throw new MarkError(`Data path ${rel} parent is not a directory`, 403);
    }
    if (!sameReal(fs.realpathSync.native(cur), cur)) {
      throw new MarkError(`Data path ${rel} escapes the review worktree`, 403);
    }
  }
  const full = path.join(realRoot, ...parts);
  if (!full.startsWith(realRoot + path.sep)) {
    throw new MarkError(`Data path ${rel} escapes the review worktree`, 403);
  }
  return full;
}

export function assertSafeDataFile(wt, rel) {
  return assertSafeAllowlistedFile(wt, rel, ALLOWED_DATA_FILES, "Target data file");
}

function readLookupJson(wt, rel, { allowArray = false } = {}) {
  const full = assertSafeAllowlistedFile(wt, rel, ALLOWED_LOOKUP_FILES, "Lookup data file");
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(full, "utf8"));
  } catch {
    throw new MarkError(`${rel} is not valid JSON`, 409);
  }
  if (!doc || typeof doc !== "object" || (!allowArray && Array.isArray(doc))) {
    throw new MarkError(`${rel} has an unexpected top-level shape`, 409);
  }
  assertNoForbiddenKeys(doc, rel);
  return doc;
}

function readUtf8Strict(full, label) {
  const rawBytes = fs.readFileSync(full);
  const rawText = rawBytes.toString("utf8");
  if (!Buffer.from(rawText, "utf8").equals(rawBytes)) {
    throw new MarkError(`${label} is not valid UTF-8 text and cannot be edited safely.`, 409);
  }
  return rawText;
}

function readJsonChecked(wt, rel, { allowArray = false } = {}) {
  const full = assertSafeDataFile(wt, rel);
  const rawText = readUtf8Strict(full, rel);
  const mode = fs.lstatSync(full).mode & 0o777;
  let doc;
  try {
    doc = parseJsonSpans(rawText).root.value;
  } catch (err) {
    if (err instanceof JsonSpanError) throw new MarkError(err.message, err.status);
    throw new MarkError(`${rel} is not valid JSON`, 409);
  }
  if (!doc || typeof doc !== "object" || (!allowArray && Array.isArray(doc))) {
    throw new MarkError(`${rel} has an unexpected top-level shape`, 409);
  }
  assertNoForbiddenKeys(doc, rel);
  return { full, doc, rawText, mode };
}

function readOptionalJsonSafe(wt, rel) {
  if (typeof rel !== "string" || !rel || path.isAbsolute(rel) || rel.includes("\\")) {
    throw new MarkError(`Can't check references in ${String(rel)} because the path is invalid. Nothing was removed.`, 403);
  }
  const parts = rel.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new MarkError(`Can't check references in ${rel} because the path is invalid. Nothing was removed.`, 403);
  }
  const realRoot = fs.realpathSync.native(path.resolve(wt));
  for (let i = 0; i < parts.length; i++) {
    const cur = path.join(realRoot, ...parts.slice(0, i + 1));
    const isLast = i === parts.length - 1;
    const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!lst) return null;
    if (lst.isSymbolicLink()) {
      throw new MarkError(`Can't check references in ${rel} because it is a symlink. Nothing was removed.`, 403);
    }
    if (isLast) {
      if (!lst.isFile()) {
        throw new MarkError(`Can't check references in ${rel} because it is not a regular file. Nothing was removed.`, 409);
      }
    } else if (!lst.isDirectory()) {
      throw new MarkError(`Can't check references in ${rel} because its folder path is not a directory. Nothing was removed.`, 409);
    }
    if (!sameReal(fs.realpathSync.native(cur), cur)) {
      throw new MarkError(`Can't check references in ${rel} because it points outside the review copy. Nothing was removed.`, 403);
    }
  }
  const full = path.join(realRoot, ...parts);
  let rawBytes;
  try {
    rawBytes = fs.readFileSync(full);
  } catch {
    throw new MarkError(`Can't check references in ${rel} because it could not be read. Nothing was removed.`, 409);
  }
  const rawText = rawBytes.toString("utf8");
  if (!Buffer.from(rawText, "utf8").equals(rawBytes)) {
    throw new MarkError(`Can't check references in ${rel} because it is not valid UTF-8 text. Nothing was removed.`, 409);
  }
  let doc;
  try {
    doc = JSON.parse(rawText);
  } catch {
    throw new MarkError(`Can't check references in ${rel} because it is not valid JSON. Nothing was removed.`, 409);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new MarkError(`Can't check references in ${rel} because its format is unexpected. Nothing was removed.`, 409);
  }
  return doc;
}

const CODE_SCAN_EXTS = new Set([".gd", ".tscn", ".py", ".json"]);
const CODE_SCAN_SKIP_DIRS = new Set([".git", ".godot", "addons"]);
const OPEN_NOFOLLOW_NONBLOCK =
  fs.constants.O_RDONLY |
  (fs.constants.O_NOFOLLOW ?? 0) |
  (fs.constants.O_NONBLOCK ?? 0) |
  (fs.constants.O_CLOEXEC ?? 0);
const CODE_SCAN_CHUNK_BYTES = 256 * 1024;
export const CODE_SCAN_LIMITS = Object.freeze({
  maxFiles: 2000,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxMs: 4000,
  yieldSliceMs: 15,
});

function isInsideRealRoot(realRoot, candidateReal) {
  const normRoot = process.platform === "win32" ? String(realRoot).toLowerCase() : String(realRoot);
  const normCand = process.platform === "win32" ? String(candidateReal).toLowerCase() : String(candidateReal);
  if (normCand === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCand.startsWith(prefix);
}

function sameStatId(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

function verifyRootIntact(realRoot, rootStat) {
  let curReal;
  let curStat;
  try {
    curReal = fs.realpathSync.native(realRoot);
    curStat = fs.lstatSync(curReal, { bigint: true });
  } catch {
    return false;
  }
  return sameReal(curReal, realRoot) && curStat.isDirectory() && sameStatId(rootStat, curStat);
}

/**
 * Confirm an already-opened fd still resolves strictly inside the review copy root
 * (defending against parent-dir symlink swaps, root swaps, and swap-and-swap-back races).
 * Returns "ok", "changed" (single file replaced/vanished), or "escape" (root/path escape).
 */
function verifyOpenedFileConfined(realRoot, rootStat, abs, preLst, fdStat, fd) {
  if (!verifyRootIntact(realRoot, rootStat)) return "escape";
  let postReal;
  let postLst;
  try {
    postReal = fs.realpathSync.native(abs);
    postLst = fs.lstatSync(postReal, { bigint: true });
  } catch {
    return "changed";
  }
  if (!isInsideRealRoot(realRoot, postReal) || !sameReal(postReal, abs)) return "escape";
  if (process.platform === "linux") {
    let fdPath;
    try {
      fdPath = fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      // Only treat /proc/self/fd read failure as non-fatal when /proc/self/fd itself is absent.
      return fs.existsSync("/proc/self/fd") ? "changed" : "ok";
    }
    if (!isInsideRealRoot(realRoot, fdPath)) return "escape";
    if (!sameReal(fdPath, abs)) return "changed";
  }
  if (!sameStatId(preLst, fdStat)) return "changed";
  if (postLst.isSymbolicLink() || !postLst.isFile() || !sameStatId(fdStat, postLst)) return "changed";
  return "ok";
}

function readBoundedRegularFd(fd, maxBytes) {
  const chunks = [];
  let total = 0;
  while (total <= maxBytes) {
    const want = Math.min(CODE_SCAN_CHUNK_BYTES, maxBytes - total + 1);
    const buf = Buffer.allocUnsafe(want);
    const n = fs.readSync(fd, buf, 0, want, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) {
      return { exceeded: true, buf: null, bytes: maxBytes };
    }
    chunks.push(n === buf.length ? buf : buf.subarray(0, n));
  }
  return { exceeded: false, buf: total ? Buffer.concat(chunks, total) : Buffer.alloc(0), bytes: total };
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function countTokenInText(text, token) {
  let count = 0;
  for (const quote of ['"', "'"]) {
    const needle = `${quote}${token}${quote}`;
    let pos = 0;
    while (true) {
      const idx = text.indexOf(needle, pos);
      if (idx < 0) break;
      count++;
      pos = idx + needle.length;
    }
  }
  return count;
}

/**
 * Read-only, symlink-free, bounded async search across the review copy's game code/tests/data
 * for an exact quoted token (no shell, no regex). Optionally also scans for a bare `maybeToken`
 * reported only when no exact matches are found. Yields between slices to avoid stalling the server.
 */
export async function scanCodeReferences(wt, token, {
  maybeToken = "",
  excludeRel = "",
  maxFiles = CODE_SCAN_LIMITS.maxFiles,
  maxFileBytes = CODE_SCAN_LIMITS.maxFileBytes,
  maxTotalBytes = CODE_SCAN_LIMITS.maxTotalBytes,
  maxMs = CODE_SCAN_LIMITS.maxMs,
  yieldSliceMs = CODE_SCAN_LIMITS.yieldSliceMs,
  now = Date.now,
} = {}) {
  const res = {
    hits: 0,
    files: [],
    fileCount: 0,
    maybeHits: 0,
    maybeFiles: [],
    maybeFileCount: 0,
    incomplete: false,
  };
  if (typeof token !== "string" || !token) return res;
  const checkMaybe = typeof maybeToken === "string" && maybeToken.length > 0 && maybeToken !== token;
  let realRoot;
  let rootStat;
  try {
    realRoot = fs.realpathSync.native(path.resolve(wt));
    rootStat = fs.lstatSync(realRoot, { bigint: true });
  } catch {
    res.incomplete = true;
    return res;
  }
  if (!rootStat.isDirectory()) {
    res.incomplete = true;
    return res;
  }
  const deadline = now() + maxMs;
  let sliceStart = now();
  let filesScanned = 0;
  let bytesScanned = 0;
  const normExclude = excludeRel.replace(/\\/g, "/");
  const stack = [""];

  while (stack.length > 0) {
    if (now() > deadline) {
      res.incomplete = true;
      break;
    }
    const relDir = stack.pop();
    const absDir = relDir ? path.join(realRoot, relDir) : realRoot;
    let dirReal;
    let dirStat;
    try {
      dirReal = fs.realpathSync.native(absDir);
      dirStat = fs.lstatSync(dirReal, { bigint: true });
    } catch {
      res.incomplete = true;
      continue;
    }
    if (!isInsideRealRoot(realRoot, dirReal) || !sameReal(dirReal, absDir) || !dirStat.isDirectory()) {
      res.incomplete = true;
      continue;
    }
    if (relDir === "" && !sameStatId(rootStat, dirStat)) {
      res.incomplete = true;
      return res;
    }
    let entries;
    try {
      entries = fs.readdirSync(dirReal);
    } catch {
      res.incomplete = true;
      continue;
    }
    entries.sort();
    for (const name of entries) {
      if (now() > deadline) {
        res.incomplete = true;
        return res;
      }
      if (yieldSliceMs >= 0 && now() - sliceStart >= yieldSliceMs) {
        await yieldEventLoop();
        sliceStart = now();
        if (now() > deadline) {
          res.incomplete = true;
          return res;
        }
        if (!verifyRootIntact(realRoot, rootStat)) {
          res.incomplete = true;
          return res;
        }
      }
      const rel = relDir ? `${relDir}/${name}` : name;
      const abs = path.join(dirReal, name);
      let lst;
      try {
        lst = fs.lstatSync(abs, { bigint: true });
      } catch {
        res.incomplete = true;
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        if (CODE_SCAN_SKIP_DIRS.has(name)) continue;
        stack.push(rel);
        continue;
      }
      if (!lst.isFile()) continue;
      if (rel === normExclude) continue;
      if (!CODE_SCAN_EXTS.has(path.extname(name).toLowerCase())) continue;
      if (filesScanned >= maxFiles) {
        res.incomplete = true;
        return res;
      }
      if (lst.size > BigInt(maxFileBytes) || BigInt(bytesScanned) + lst.size > BigInt(maxTotalBytes)) {
        res.incomplete = true;
        continue;
      }
      const remainingBudget = Math.min(maxFileBytes, maxTotalBytes - bytesScanned);
      let fd = null;
      let readOut = null;
      let escapeDetected = false;
      try {
        fd = fs.openSync(abs, OPEN_NOFOLLOW_NONBLOCK);
        const st = fs.fstatSync(fd, { bigint: true });
        if (!st.isFile()) {
          // Swapped to non-regular file (FIFO, dir, device, etc.) between lstat and open.
          res.incomplete = true;
        } else {
          const confined = verifyOpenedFileConfined(realRoot, rootStat, abs, lst, st, fd);
          if (confined !== "ok") {
            res.incomplete = true;
            escapeDetected = confined === "escape";
          } else if (st.size > BigInt(maxFileBytes) || st.size > BigInt(remainingBudget)) {
            res.incomplete = true;
          } else {
            readOut = readBoundedRegularFd(fd, remainingBudget);
          }
        }
      } catch {
        res.incomplete = true;
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
      if (escapeDetected) {
        return res;
      }
      if (!readOut) {
        continue;
      }
      if (readOut.exceeded) {
        res.incomplete = true;
        continue;
      }
      filesScanned++;
      bytesScanned += readOut.bytes;
      const text = readOut.buf.toString("utf8");
      const n = countTokenInText(text, token);
      if (n > 0) {
        res.hits += n;
        res.fileCount++;
        if (res.files.length < 20) res.files.push(rel);
      }
      if (checkMaybe) {
        const m = countTokenInText(text, maybeToken);
        if (m > 0) {
          res.maybeHits += m;
          res.maybeFileCount++;
          if (res.maybeFiles.length < 20) res.maybeFiles.push(rel);
        }
      }
    }
  }
  if (!verifyRootIntact(realRoot, rootStat)) {
    res.incomplete = true;
  }
  return res;
}

function formatCodeRefFiles(files, totalFileCount) {
  if (!Array.isArray(files) || files.length === 0) return "";
  const shown = files.slice(0, 2).map((f) => path.posix.basename(String(f).replace(/\\/g, "/")));
  const total = Math.max(files.length, Number.isFinite(totalFileCount) ? totalFileCount : 0);
  const more = total - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(", ");
}

function codeRefFields(scan) {
  const hasExact = Boolean(scan && scan.hits > 0);
  const hasMaybeOnly = Boolean(scan && !hasExact && scan.maybeHits > 0);
  if (!scan || (!hasExact && !hasMaybeOnly && !scan.incomplete)) return {};
  if (hasExact) {
    const placeWord = scan.hits === 1 ? "place" : "places";
    const fileList = formatCodeRefFiles(scan.files, scan.fileCount);
    const fileSuffix = fileList ? `: ${fileList}` : "";
    const incompleteSuffix = scan.incomplete ? " (couldn't check everything)" : "";
    return {
      codeRefHits: scan.hits,
      codeRefIncomplete: Boolean(scan.incomplete),
      ...(scan.files.length ? { codeRefFiles: scan.files.slice(0, 10) } : {}),
      codeRefWarning: `Heads up: also mentioned in ${scan.hits} other ${placeWord} in game files${fileSuffix}${incompleteSuffix}.`,
    };
  }
  if (hasMaybeOnly) {
    const placeWord = scan.maybeHits === 1 ? "place" : "places";
    const fileList = formatCodeRefFiles(scan.maybeFiles, scan.maybeFileCount);
    const fileSuffix = fileList ? `: ${fileList}` : "";
    const incompleteSuffix = scan.incomplete ? " (couldn't check everything)" : "";
    return {
      codeRefHits: scan.maybeHits,
      codeRefPossible: true,
      codeRefIncomplete: Boolean(scan.incomplete),
      ...(scan.maybeFiles.length ? { codeRefFiles: scan.maybeFiles.slice(0, 10) } : {}),
      codeRefWarning: `Heads up: possibly used in ${scan.maybeHits} other ${placeWord} in game files${fileSuffix}${incompleteSuffix}.`,
    };
  }
  return {
    codeRefHits: 0,
    codeRefIncomplete: true,
    codeRefWarning: "Note: couldn't check everything for other mentions in game files.",
  };
}

const STRUCTURED_QUEST_REF_KEYS = new Set([
  "requires_quest",
  "requires-quest",
  "requires_step",
  "requires_steps",
  "unlocks",
  "depends_on",
  "after",
  "prev_step",
  "next_step",
  "prereq",
  "prereqs",
  "step_id",
  "quest_id",
]);

const STRUCTURED_LINE_REF_KEYS = new Set([
  "requires_line",
  "requires-line",
  "unlocks_line",
  "line_key",
  "depends_on",
  "after",
  "prereq",
  "prereqs",
]);

const STRUCTURED_SQUAD_REF_KEYS = new Set([
  "squad_id",
  "member_id",
  "squad",
  "requires_squad",
  "requires_member",
]);

function renameObjectKey(obj, fromKey, toKey) {
  const next = {};
  for (const k of Object.keys(obj)) {
    const newK = k === fromKey ? toKey : k;
    Object.defineProperty(next, newK, { value: obj[k], enumerable: true, configurable: true, writable: true });
  }
  return next;
}

function swapObjectKeys(obj, keyA, keyB) {
  const keys = Object.keys(obj);
  const ia = keys.indexOf(keyA);
  const ib = keys.indexOf(keyB);
  const tmp = keys[ia];
  keys[ia] = keys[ib];
  keys[ib] = tmp;
  const next = {};
  for (const k of keys) {
    Object.defineProperty(next, k, { value: obj[k], enumerable: true, configurable: true, writable: true });
  }
  return next;
}

function readContractEntries(contractsDoc) {
  const out = [];
  if (Array.isArray(contractsDoc?.contracts)) out.push(...contractsDoc.contracts);
  if (Array.isArray(contractsDoc?.templates)) out.push(...contractsDoc.templates);
  return out;
}

function findTraderReferences(wt, traderId) {
  const hits = [];
  const questDoc = readOptionalJsonSafe(wt, DATA_FILES.questlines);
  if (
    questDoc?.questlines
    && typeof questDoc.questlines === "object"
    && !Array.isArray(questDoc.questlines)
    && Object.hasOwn(questDoc.questlines, traderId)
  ) {
    const chain = questDoc.questlines[traderId];
    const stepCount = Array.isArray(chain?.steps) ? chain.steps.length : 0;
    if (stepCount > 0) {
      hits.push(`${stepCount} quest step${stepCount === 1 ? "" : "s"}`);
    } else {
      hits.push(`questline entry "${traderId}"`);
    }
  }
  const relDoc = readOptionalJsonSafe(wt, DATA_FILES.relations);
  const relTraders = relDoc?.traders && typeof relDoc.traders === "object" && !Array.isArray(relDoc.traders) ? relDoc.traders : {};
  if (Object.hasOwn(relTraders, traderId)) {
    const entry = relTraders[traderId];
    const lineCount = entry?.lines && typeof entry.lines === "object" && !Array.isArray(entry.lines) ? Object.keys(entry.lines).length : 0;
    const encCount = Array.isArray(entry?.encouragement) ? entry.encouragement.length : 0;
    const rivalCount = Array.isArray(entry?.rivals) ? entry.rivals.length : 0;
    if (lineCount > 0) {
      hits.push(`${lineCount} dialogue line${lineCount === 1 ? "" : "s"}`);
    }
    if (encCount > 0) {
      hits.push(`${encCount} encouragement line${encCount === 1 ? "" : "s"}`);
    }
    if (lineCount === 0 && encCount === 0) {
      if (rivalCount > 0) {
        hits.push(`relation entry with ${rivalCount} rival${rivalCount === 1 ? "" : "s"}`);
      } else {
        hits.push(`relation entry "${traderId}"`);
      }
    }
  }
  for (const [otherId, entry] of Object.entries(relTraders)) {
    if (otherId === traderId || !entry || typeof entry !== "object") continue;
    if (Array.isArray(entry.rivals) && entry.rivals.includes(traderId)) {
      hits.push(`listed as a rival of "${otherId}"`);
    }
  }
  const tradersDoc = readOptionalJsonSafe(wt, DATA_FILES.traders);
  const traders = tradersDoc?.traders && typeof tradersDoc.traders === "object" && !Array.isArray(tradersDoc.traders) ? tradersDoc.traders : {};
  for (const [otherId, entry] of Object.entries(traders)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    for (const stockKey of ["static_stock", "rotating_pool"]) {
      const rows = Array.isArray(entry[stockKey]) ? entry[stockKey] : [];
      for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        if (row.quest_req === traderId) {
          const itemLabel = typeof row.item_id === "string" && row.item_id.trim() ? ` "${row.item_id.trim()}"` : "";
          hits.push(`stock row${itemLabel} on "${otherId}" (quest_req)`);
        }
      }
    }
  }
  const contractsDoc = readOptionalJsonSafe(wt, "data/contracts.json");
  const contracts = readContractEntries(contractsDoc);
  for (const c of contracts) {
    if (!c || typeof c !== "object") continue;
    if (c.trader === traderId) {
      const label = typeof c.title === "string" && c.title.trim() ? `"${c.title.trim()}" (${c.id ?? "contract"})` : `"${c.id ?? "contract"}"`;
      hits.push(`contract ${label}`);
    }
  }
  return hits;
}

function findSquadReferences(wt, squadId) {
  const hits = [];
  const questDoc = readOptionalJsonSafe(wt, DATA_FILES.questlines);
  const questlines = questDoc?.questlines && typeof questDoc.questlines === "object" ? questDoc.questlines : {};
  for (const [tid, chain] of Object.entries(questlines)) {
    const steps = Array.isArray(chain?.steps) ? chain.steps : [];
    for (const s of steps) {
      if (!s || typeof s !== "object") continue;
      if (collectRefsInObject(s, squadId, STRUCTURED_SQUAD_REF_KEYS)) {
        hits.push(`quest step ${stepLabel(s, s.id)} (${tid})`);
      }
    }
  }
  const contractsDoc = readOptionalJsonSafe(wt, "data/contracts.json");
  for (const c of readContractEntries(contractsDoc)) {
    if (!c || typeof c !== "object") continue;
    if (collectRefsInObject(c, squadId, STRUCTURED_SQUAD_REF_KEYS)) {
      const label = typeof c.title === "string" && c.title.trim() ? `"${c.title.trim()}" (${c.id ?? "contract"})` : `"${c.id ?? "contract"}"`;
      hits.push(`contract ${label}`);
    }
  }
  const relDoc = readOptionalJsonSafe(wt, DATA_FILES.relations);
  const relTraders = relDoc?.traders && typeof relDoc.traders === "object" && !Array.isArray(relDoc.traders) ? relDoc.traders : {};
  for (const [tid, entry] of Object.entries(relTraders)) {
    if (!entry || typeof entry !== "object") continue;
    if (collectRefsInObject(entry, squadId, STRUCTURED_SQUAD_REF_KEYS)) {
      hits.push(`relation entry for "${tid}"`);
    }
  }
  return hits;
}

function refsIncludeId(value, targetId) {
  if (typeof value === "string") return value === targetId;
  if (Array.isArray(value)) return value.some((v) => typeof v === "string" && v === targetId);
  return false;
}

function collectRefsInObject(obj, targetId, keys) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (keys.has(k) && refsIncludeId(v, targetId)) return true;
    if (k === "requires" && v && typeof v === "object") {
      if (Array.isArray(v)) {
        if (v.some((entry) => entry && typeof entry === "object" && collectRefsInObject(entry, targetId, keys))) return true;
      } else {
        if (Array.isArray(v.quests) && v.quests.includes(targetId)) return true;
        if (Array.isArray(v.lines) && v.lines.includes(targetId)) return true;
        if (collectRefsInObject(v, targetId, keys)) return true;
      }
    }
    if (k === "outcomes" && Array.isArray(v)) {
      if (v.some((o) => o && typeof o === "object" && (
        refsIncludeId(o.unlocks, targetId) ||
        (o.requires && typeof o.requires === "object" && Array.isArray(o.requires.quests) && o.requires.quests.includes(targetId))
      ))) return true;
    }
  }
  return false;
}

function stepLabel(step, id) {
  const title = typeof step?.title === "string" && step.title.trim() ? step.title.trim() : "";
  return title ? `"${title}" (${id})` : `"${id}"`;
}

function findQuestStepReferences(wt, questDoc, targetId, { skipStepId = null } = {}) {
  const hits = [];
  const questlines = questDoc?.questlines && typeof questDoc.questlines === "object" ? questDoc.questlines : {};
  for (const [tid, chain] of Object.entries(questlines)) {
    const steps = Array.isArray(chain?.steps) ? chain.steps : [];
    for (const s of steps) {
      if (!s || typeof s !== "object" || s.id === skipStepId) continue;
      if (collectRefsInObject(s, targetId, STRUCTURED_QUEST_REF_KEYS)) {
        hits.push(`quest step ${stepLabel(s, s.id)} (${tid})`);
      }
    }
  }
  const contractsDoc = readOptionalJsonSafe(wt, "data/contracts.json");
  const contracts = Array.isArray(contractsDoc?.contracts) ? contractsDoc.contracts : [];
  for (const c of contracts) {
    if (!c || typeof c !== "object") continue;
    if (collectRefsInObject(c, targetId, STRUCTURED_QUEST_REF_KEYS)) {
      const label = typeof c.title === "string" && c.title.trim() ? `"${c.title.trim()}" (${c.id ?? "contract"})` : `"${c.id ?? "contract"}"`;
      hits.push(`contract ${label}`);
    }
  }
  return hits;
}

function findRelationLineReferences(wt, relDoc, speaker, key) {
  const fullId = `${speaker}.${key}`;
  const hits = [];
  const traders = relDoc?.traders && typeof relDoc.traders === "object" ? relDoc.traders : {};
  for (const [tid, entry] of Object.entries(traders)) {
    if (!entry || typeof entry !== "object") continue;
    if (collectRefsInObject(entry, fullId, STRUCTURED_LINE_REF_KEYS)) {
      hits.push(`relation entry for "${tid}"`);
    }
    const lines = entry.lines && typeof entry.lines === "object" ? entry.lines : null;
    if (lines) {
      for (const [lk, lv] of Object.entries(lines)) {
        if (tid === speaker && lk === key) continue;
        if (lv && typeof lv === "object" && collectRefsInObject(lv, fullId, STRUCTURED_LINE_REF_KEYS)) {
          hits.push(`line "${tid}.${lk}"`);
        }
      }
    }
  }
  const questDoc = readOptionalJsonSafe(wt, DATA_FILES.questlines);
  const questlines = questDoc?.questlines && typeof questDoc.questlines === "object" ? questDoc.questlines : {};
  for (const [tid, chain] of Object.entries(questlines)) {
    const steps = Array.isArray(chain?.steps) ? chain.steps : [];
    for (const s of steps) {
      if (!s || typeof s !== "object") continue;
      if (collectRefsInObject(s, fullId, STRUCTURED_LINE_REF_KEYS)) {
        hits.push(`quest step ${stepLabel(s, s.id)} (${tid})`);
      }
    }
  }
  return hits;
}

function describeReorderDependencies(steps, oldIdx, newIdx) {
  const moved = steps[newIdx];
  const displaced = steps[oldIdx];
  const movedLabel = stepLabel(moved, moved?.id);
  const displacedLabel = stepLabel(displaced, displaced?.id);
  const changes = [];
  const highIdx = Math.max(oldIdx, newIdx);
  if (newIdx < oldIdx) {
    changes.push(`${movedLabel} now comes before ${displacedLabel}.`);
  } else {
    changes.push(`${movedLabel} now comes after ${displacedLabel}.`);
  }
  if (collectRefsInObject(moved, displaced?.id, STRUCTURED_QUEST_REF_KEYS)) {
    changes.push(`${movedLabel} explicitly references ${displacedLabel}.`);
  }
  if (collectRefsInObject(displaced, moved?.id, STRUCTURED_QUEST_REF_KEYS)) {
    changes.push(`${displacedLabel} explicitly references ${movedLabel}.`);
  }
  if (highIdx + 1 < steps.length) {
    const afterStep = steps[highIdx + 1];
    changes.push(`${stepLabel(afterStep, afterStep.id)} now comes after ${stepLabel(steps[highIdx], steps[highIdx]?.id)}.`);
  }
  return changes;
}

function describeRemoveDependencies(steps, idx) {
  if (idx < 0 || idx >= steps.length - 1) return [];
  const removed = steps[idx];
  const next = steps[idx + 1];
  const prev = idx > 0 ? steps[idx - 1] : null;
  const changes = [];
  changes.push(prev
    ? `${stepLabel(next, next.id)} now comes after ${stepLabel(prev, prev.id)} instead of ${stepLabel(removed, removed?.id)}.`
    : `${stepLabel(next, next.id)} is now first and no longer comes after ${stepLabel(removed, removed?.id)}.`);
  const laterCount = steps.length - 1 - idx;
  if (laterCount > 1) {
    changes.push(`${laterCount} later steps moved up one position.`);
  }
  return changes;
}

function readValidIds(wt, kind) {
  if (kind === "item") {
    const doc = readLookupJson(wt, READONLY_LOOKUP_FILES.items);
    const list = Array.isArray(doc.items) ? doc.items : [];
    return new Set(list.map((x) => (typeof x?.id === "string" ? x.id : "")).filter(Boolean));
  }
  if (kind === "enemy") {
    const doc = readLookupJson(wt, READONLY_LOOKUP_FILES.enemies);
    const map = doc.enemies && typeof doc.enemies === "object" && !Array.isArray(doc.enemies) ? doc.enemies : {};
    return new Set(Object.keys(map));
  }
  if (kind === "location") {
    const doc = readLookupJson(wt, READONLY_LOOKUP_FILES.locations, { allowArray: true });
    const list = Array.isArray(doc) ? doc : (Array.isArray(doc.locations) ? doc.locations : []);
    return new Set(list.map((x) => (typeof x?.id === "string" ? x.id : "")).filter(Boolean));
  }
  if (kind === "room") {
    const doc = readLookupJson(wt, READONLY_LOOKUP_FILES.rooms);
    const map = doc.rooms && typeof doc.rooms === "object" && !Array.isArray(doc.rooms) ? doc.rooms : {};
    return new Set(Object.keys(map));
  }
  if (kind === "skill") {
    const doc = readLookupJson(wt, READONLY_LOOKUP_FILES.skills);
    const map = doc.skills && typeof doc.skills === "object" && !Array.isArray(doc.skills) ? doc.skills : {};
    return new Set(Object.keys(map));
  }
  return new Set();
}

function readMaxLevel(wt, kind, id) {
  if (!id) return null;
  if (kind === "room") {
    const doc = readLookupJson(wt, READONLY_LOOKUP_FILES.rooms);
    const cap = doc.rooms?.[id]?.max_level;
    return typeof cap === "number" && Number.isFinite(cap) ? cap : null;
  }
  if (kind === "skill") {
    const doc = readLookupJson(wt, READONLY_LOOKUP_FILES.skills);
    const cap = doc.skills?.[id]?.max_level;
    return typeof cap === "number" && Number.isFinite(cap) ? cap : null;
  }
  return null;
}

const STALE_FILE_MSG = "This file changed since you opened it. Refresh and try again.";

async function assertFileMatchesExpectedSha(wt, rel, expectedSha) {
  const typeRes = await runGit(wt, ["cat-file", "-t", expectedSha]);
  if (!typeRes.ok || typeRes.out.trim() !== "commit") {
    throw new MarkError(STALE_FILE_MSG, 409);
  }
  const expectedBlobRes = await runGit(wt, ["rev-parse", "--verify", `${expectedSha}:${rel}`]);
  const expectedBlob = expectedBlobRes.ok ? expectedBlobRes.out.trim() : "";
  if (!SHA40_RE.test(expectedBlob)) {
    throw new MarkError(STALE_FILE_MSG, 409);
  }
  const diskBlobRes = await runGit(wt, ["hash-object", "--", rel]);
  const diskBlob = diskBlobRes.ok ? diskBlobRes.out.trim() : "";
  if (!SHA40_RE.test(diskBlob) || expectedBlob !== diskBlob) {
    throw new MarkError(STALE_FILE_MSG, 409);
  }
}

export function writeTextAtomic(full, data, mode) {
  const dir = path.dirname(full);
  const base = path.basename(full);
  const tmp = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let targetMode = mode;
  if (targetMode === undefined) {
    const existing = fs.lstatSync(full, { throwIfNoEntry: false });
    targetMode = existing && existing.isFile() ? (existing.mode & 0o777) : 0o644;
  }
  try {
    fs.writeFileSync(tmp, data, { encoding: "utf8", mode: targetMode, flag: "wx" });
    fs.chmodSync(tmp, targetMode);
    fs.renameSync(tmp, full);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup errors */ }
    throw err;
  }
}

export function writeJsonAtomic(full, doc) {
  writeTextAtomic(full, JSON.stringify(doc, null, 2) + "\n");
}

function commitJsonEdit(full, rawText, mode, ops, expectedDoc) {
  let nextText;
  try {
    nextText = applyJsonEdits(rawText, ops, expectedDoc);
  } catch (err) {
    if (err instanceof JsonSpanError) throw new MarkError(err.message, err.status);
    throw err;
  }
  writeTextAtomic(full, nextText, mode);
}

/** Verify HEAD is still the expected storybook/review-* branch (never detached, never another branch). */
async function assertOnReviewBranch(wt, expectedBranch) {
  if (typeof expectedBranch !== "string" || !expectedBranch.startsWith("storybook/review-")) {
    throw new MarkError("Refusing to commit outside a storybook/review-* branch.", 409);
  }
  const r = await runGit(wt, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const curBranch = r.ok ? r.out.trim() : "";
  if (curBranch !== expectedBranch) {
    throw new MarkError(`Review worktree switched away from ${expectedBranch} (now on ${curBranch || "detached HEAD"}). Nothing was committed.`, 409);
  }
}

/** Verify a docs/review/* path stays inside the worktree with no traversal or symlink segments. */
function assertSafeReviewPath(wt, rel) {
  if (typeof rel !== "string" || !rel.startsWith(`${REVIEW_DIR}/`)) {
    throw new MarkError("Refusing to touch a path outside docs/review/.", 403);
  }
  if (path.isAbsolute(rel) || rel.includes("\\") || rel.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    throw new MarkError("Invalid review path.", 403);
  }
  const realRoot = fs.realpathSync.native(path.resolve(wt));
  const parts = rel.split("/");
  for (let i = 0; i < parts.length; i++) {
    const cur = path.join(realRoot, ...parts.slice(0, i + 1));
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new MarkError(`Review path ${rel} contains a symlink and cannot be written safely`, 403);
    }
    if (!sameReal(fs.realpathSync.native(cur), cur)) {
      throw new MarkError(`Review path ${rel} escapes the review worktree`, 403);
    }
  }
  const full = path.join(realRoot, ...parts);
  if (!full.startsWith(realRoot + path.sep)) {
    throw new MarkError(`Review path ${rel} escapes the review worktree`, 403);
  }
  return full;
}

function readMarksIfPresent(wt) {
  const full = resolveInsideWorktree(wt, SHEET);
  if (!full) return { exists: false, marks: [] };
  const st = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!st) return { exists: false, marks: [] };
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new MarkError(`${SHEET} is not a regular file in the review worktree`, 403);
  }
  return { exists: true, marks: listMarks(readSheet(wt)) };
}

function formatLostMarks(lost) {
  return lost.map((m) => ({
    file: m.file,
    line: m.line,
    data_path: m.data_path,
    status: m.status,
    ...(m.note ? { note: m.note } : {}),
    ...(m.rewrite ? { rewrite: m.rewrite } : {}),
  }));
}

function targetFileFor(cmd) {
  switch (cmd.action) {
    case "quest-step-add":
    case "quest-step-remove":
    case "quest-step-reorder":
    case "quest-step-update":
      return DATA_FILES.questlines;
    case "location-roster-fix":
      return DATA_FILES.locations;
    case "character-add":
    case "character-remove":
    case "character-rename":
    case "character-move":
      return cmd.kind === "trader" ? DATA_FILES.traders : DATA_FILES.squad;
    case "line-add":
    case "line-rename":
    case "line-move":
      return DATA_FILES.relations;
    case "line-remove":
      return cmd.target === "quest-story" ? DATA_FILES.questlines : DATA_FILES.relations;
    default:
      throw new MarkError(`Unknown action: ${cmd.action}`, 400);
  }
}

async function applyMutation(wt, cmd, scanOpts = {}) {
  const rel = targetFileFor(cmd);
  const { full, doc, rawText, mode } = readJsonChecked(wt, rel, { allowArray: rel === DATA_FILES.locations });
  const ops = [];

  if (cmd.action === "quest-step-add") {
    if (!doc.questlines || typeof doc.questlines !== "object" || Array.isArray(doc.questlines)) {
      throw new MarkError(`${rel} has no questlines map`, 409);
    }
    if (!Object.hasOwn(doc.questlines, cmd.trader)) {
      // Allow adding the first quest step for a known trader.
      const tr = readJsonChecked(wt, DATA_FILES.traders);
      if (!tr.doc.traders || typeof tr.doc.traders !== "object" || !Object.hasOwn(tr.doc.traders, cmd.trader)) {
        throw new MarkError(`Unknown trader "${cmd.trader}"`, 404);
      }
      doc.questlines[cmd.trader] = { steps: [] };
      ops.push({ op: "set", path: ["questlines", cmd.trader], value: { steps: [] } });
    }
    for (const [tid, chain] of Object.entries(doc.questlines)) {
      const steps = Array.isArray(chain?.steps) ? chain.steps : [];
      if (steps.some((s) => s?.id === cmd.id)) {
        throw new MarkError(`Quest step id "${cmd.id}" already exists (under ${tid})`, 409);
      }
    }
    const chain = doc.questlines[cmd.trader];
    if (!chain || typeof chain !== "object" || Array.isArray(chain)) {
      throw new MarkError(`Questline for "${cmd.trader}" is invalid`, 409);
    }
    if (!Array.isArray(chain.steps)) {
      chain.steps = [];
      ops.push({ op: "set", path: ["questlines", cmd.trader, "steps"], value: [] });
    }
    if (chain.steps.length >= MAX_STEPS) {
      throw new MarkError(`Questline "${cmd.trader}" already has the maximum of ${MAX_STEPS} steps`, 400);
    }
    const step = {
      id: cmd.id,
      title: cmd.title,
      story: cmd.story,
      ...(cmd.task ? { task: cmd.task } : {}),
      rep: cmd.rep,
    };
    const at = cmd.index === undefined ? chain.steps.length : Math.min(cmd.index, chain.steps.length);
    chain.steps.splice(at, 0, step);
    ops.push({ op: "insert", path: ["questlines", cmd.trader, "steps"], index: at, value: step });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `add quest step ${cmd.id} to ${cmd.trader}`,
      result: { trader: cmd.trader, id: cmd.id, index: at + 1, count: chain.steps.length },
    };
  }

  if (cmd.action === "quest-step-remove") {
    if (!doc.questlines || typeof doc.questlines !== "object" || !Object.hasOwn(doc.questlines, cmd.trader)) {
      throw new MarkError(`Unknown questline trader "${cmd.trader}"`, 404);
    }
    const steps = doc.questlines[cmd.trader]?.steps;
    if (!Array.isArray(steps)) throw new MarkError(`Questline "${cmd.trader}" has no steps array`, 409);
    const idx = steps.findIndex((s) => s?.id === cmd.id);
    if (idx < 0) throw new MarkError(`Quest step "${cmd.id}" not found under "${cmd.trader}"`, 404);
    const refs = findQuestStepReferences(wt, doc, cmd.id, { skipStepId: cmd.id });
    if (refs.length > 0) {
      throw new MarkError(
        `Can't remove ${stepLabel(steps[idx], cmd.id)} because other parts of the story still point to it: ${refs.join(", ")}.`,
        409,
      );
    }
    const dependencyChanges = describeRemoveDependencies(steps, idx);
    const codeScan = await scanCodeReferences(wt, cmd.id, { ...scanOpts, excludeRel: rel });
    steps.splice(idx, 1);
    ops.push({ op: "delete", path: ["questlines", cmd.trader, "steps", idx] });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `remove quest step ${cmd.id} from ${cmd.trader}`,
      result: {
        trader: cmd.trader,
        id: cmd.id,
        count: steps.length,
        ...(dependencyChanges.length ? { dependencyChanges, dependencyNote: dependencyChanges.join(" ") } : {}),
        ...codeRefFields(codeScan),
      },
    };
  }

  if (cmd.action === "quest-step-reorder") {
    if (!doc.questlines || typeof doc.questlines !== "object" || !Object.hasOwn(doc.questlines, cmd.trader)) {
      throw new MarkError(`Unknown questline trader "${cmd.trader}"`, 404);
    }
    const steps = doc.questlines[cmd.trader]?.steps;
    if (!Array.isArray(steps)) throw new MarkError(`Questline "${cmd.trader}" has no steps array`, 409);
    const idx = steps.findIndex((s) => s?.id === cmd.id);
    if (idx < 0) throw new MarkError(`Quest step "${cmd.id}" not found under "${cmd.trader}"`, 404);
    const nextIdx = cmd.direction === "up" ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= steps.length) {
      throw new MarkError(`Cannot move quest step "${cmd.id}" further ${cmd.direction}`, 400);
    }
    const tmp = steps[idx];
    steps[idx] = steps[nextIdx];
    steps[nextIdx] = tmp;
    const dependencyChanges = describeReorderDependencies(steps, idx, nextIdx);
    ops.push({ op: "swap", path: ["questlines", cmd.trader, "steps"], indexA: idx, indexB: nextIdx });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `move quest step ${cmd.id} ${cmd.direction} in ${cmd.trader}`,
      result: {
        trader: cmd.trader,
        id: cmd.id,
        from: idx + 1,
        to: nextIdx + 1,
        dependencyChanges,
        dependencyNote: dependencyChanges.join(" "),
      },
    };
  }

  if (cmd.action === "quest-step-update") {
    if (!doc.questlines || typeof doc.questlines !== "object" || !Object.hasOwn(doc.questlines, cmd.trader)) {
      throw new MarkError(`Unknown questline trader "${cmd.trader}"`, 404);
    }
    const steps = doc.questlines[cmd.trader]?.steps;
    if (!Array.isArray(steps)) throw new MarkError(`Questline "${cmd.trader}" has no steps array`, 409);
    const stepIdx = steps.findIndex((s) => s?.id === cmd.id);
    const step = stepIdx >= 0 ? steps[stepIdx] : null;
    if (!step) throw new MarkError(`Quest step "${cmd.id}" not found under "${cmd.trader}"`, 404);
    if (!step.task || typeof step.task !== "object" || Array.isArray(step.task) || !ALLOWED_TASK_TYPES.has(step.task.type)) {
      throw new MarkError(`Quest step "${cmd.id}" has no editable task`, 409);
    }
    const allowedTypes = QUEST_FIX_TASK_TYPES[cmd.field];
    if (!allowedTypes.has(step.task.type)) {
      throw new MarkError(`Field "${cmd.field}" cannot be changed on a "${step.task.type}" task`, 400);
    }
    const subField = cmd.field.slice("task.".length);
    const before = Object.hasOwn(step.task, subField) ? (step.task[subField] ?? null) : null;
    if (Object.hasOwn(cmd, "expectedValue") && before !== cmd.expectedValue) {
      throw new MarkError(STALE_FILE_MSG, 409);
    }
    const lookupKind = {
      item_id: "item",
      enemy_id: "enemy",
      location: "location",
      room: "room",
      skill: "skill",
    }[subField];
    if (lookupKind) {
      const valid = readValidIds(wt, lookupKind);
      if (!valid.has(cmd.value)) {
        throw new MarkError(`Unknown ${lookupKind} id "${cmd.value}"`, 400);
      }
    } else if (subField === "level") {
      const roomCap = readMaxLevel(wt, "room", step.task.room);
      const skillCap = readMaxLevel(wt, "skill", step.task.skill);
      const cap = [roomCap, skillCap].filter((x) => x !== null).sort((a, b) => a - b)[0] ?? null;
      if (cap !== null && cmd.value > cap) {
        throw new MarkError(`Level must be at most ${cap} (the cap in game data)`, 400);
      }
    }
    if (before === cmd.value) {
      throw new MarkError("That value is already saved.", 409);
    }
    step.task[subField] = cmd.value;
    ops.push({ op: "set", path: ["questlines", cmd.trader, "steps", stepIdx, "task", subField], value: cmd.value });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `fix ${cmd.id} ${cmd.field} to ${cmd.value}`,
      result: { trader: cmd.trader, id: cmd.id, field: cmd.field, before, after: cmd.value },
    };
  }

  if (cmd.action === "location-roster-fix") {
    const isTopArray = Array.isArray(doc);
    const list = isTopArray ? doc : (Array.isArray(doc.locations) ? doc.locations : null);
    if (!list) throw new MarkError(`${rel} has no locations array`, 409);
    const locIdx = list.findIndex((l) => l && typeof l === "object" && l.id === cmd.location);
    const loc = locIdx >= 0 ? list[locIdx] : null;
    if (!loc) throw new MarkError(`Unknown location "${cmd.location}"`, 404);
    const locPath = isTopArray ? [locIdx] : ["locations", locIdx];
    const validEnemies = readValidIds(wt, "enemy");
    if (!validEnemies.has(cmd.value)) {
      throw new MarkError(`Unknown enemy id "${cmd.value}"`, 400);
    }
    if (cmd.field === "enemy_pool.add") {
      if (!Array.isArray(loc.enemy_pool)) {
        loc.enemy_pool = [];
        ops.push({ op: "set", path: [...locPath, "enemy_pool"], value: [] });
      }
      if (loc.enemy_pool.some((p) => p?.id === cmd.value)) {
        throw new MarkError(`Enemy "${cmd.value}" is already in ${cmd.location}'s roster`, 409);
      }
      const maxTime = Number.isFinite(loc.default_raid_seconds) && loc.default_raid_seconds > 0
        ? loc.default_raid_seconds
        : 600;
      const entry = { id: cmd.value, tier: 1, min_time_seconds: 0, max_time_seconds: maxTime, weight: 1 };
      const insertAt = loc.enemy_pool.length;
      loc.enemy_pool.push(entry);
      ops.push({ op: "insert", path: [...locPath, "enemy_pool"], index: insertAt, value: entry });
      commitJsonEdit(full, rawText, mode, ops, doc);
      return {
        file: rel,
        summary: `add ${cmd.value} to ${cmd.location} roster`,
        result: { location: cmd.location, field: cmd.field, added: cmd.value },
      };
    }
    if (cmd.field === "boss.enemy_id") {
      const before = loc.boss && typeof loc.boss === "object" ? (loc.boss.enemy_id ?? null) : null;
      if (Object.hasOwn(cmd, "expectedValue") && before !== cmd.expectedValue) {
        throw new MarkError(STALE_FILE_MSG, 409);
      }
      if (before === cmd.value) {
        throw new MarkError("That value is already saved.", 409);
      }
      if (loc.boss && typeof loc.boss === "object" && !Array.isArray(loc.boss)) {
        loc.boss.enemy_id = cmd.value;
        ops.push({ op: "set", path: [...locPath, "boss", "enemy_id"], value: cmd.value });
      } else {
        loc.boss = { enemy_id: cmd.value };
        ops.push({ op: "set", path: [...locPath, "boss"], value: { enemy_id: cmd.value } });
      }
      commitJsonEdit(full, rawText, mode, ops, doc);
      return {
        file: rel,
        summary: `set ${cmd.location} boss to ${cmd.value}`,
        result: { location: cmd.location, field: cmd.field, before, after: cmd.value },
      };
    }
    throw new MarkError(`Unsupported location field: ${cmd.field}`, 400);
  }

  if (cmd.action === "character-add") {
    if (cmd.kind === "trader") {
      if (!doc.traders || typeof doc.traders !== "object" || Array.isArray(doc.traders)) {
        throw new MarkError(`${rel} has no traders map`, 409);
      }
      if (Object.hasOwn(doc.traders, cmd.id)) {
        throw new MarkError(`Trader "${cmd.id}" already exists`, 409);
      }
      if (Object.keys(doc.traders).length >= MAX_MEMBERS) {
        throw new MarkError(`Maximum of ${MAX_MEMBERS} traders reached`, 400);
      }
      const traderObj = {
        display_name: cmd.displayName,
        description: cmd.description,
        level_0: false,
        sell_ratio: 0.5,
        static_stock: [],
        rotating_pool: [],
      };
      doc.traders[cmd.id] = traderObj;
      ops.push({ op: "set", path: ["traders", cmd.id], value: traderObj });
      commitJsonEdit(full, rawText, mode, ops, doc);
      return {
        file: rel,
        summary: `add trader ${cmd.id}`,
        result: { kind: "trader", id: cmd.id, displayName: cmd.displayName },
      };
    }
    if (!Array.isArray(doc.members)) {
      throw new MarkError(`${rel} has no members array`, 409);
    }
    if (doc.members.some((m) => m?.id === cmd.id)) {
      throw new MarkError(`Squad member "${cmd.id}" already exists`, 409);
    }
    if (doc.members.length >= MAX_MEMBERS) {
      throw new MarkError(`Maximum of ${MAX_MEMBERS} squad members reached`, 400);
    }
    const memberObj = {
      id: cmd.id,
      callsign: cmd.displayName,
      name: cmd.displayName,
      bio: cmd.description,
      trait_text: "",
      key: "",
      size: 0,
      unlock: "",
    };
    const insertAt = doc.members.length;
    doc.members.push(memberObj);
    ops.push({ op: "insert", path: ["members"], index: insertAt, value: memberObj });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `add squad member ${cmd.id}`,
      result: { kind: "squad", id: cmd.id, displayName: cmd.displayName },
    };
  }

  if (cmd.action === "character-remove") {
    if (cmd.kind === "trader") {
      if (!doc.traders || typeof doc.traders !== "object" || Array.isArray(doc.traders)) {
        throw new MarkError(`${rel} has no traders map`, 409);
      }
      if (!Object.hasOwn(doc.traders, cmd.id)) {
        throw new MarkError(`Trader "${cmd.id}" not found`, 404);
      }
      const entry = doc.traders[cmd.id];
      const displayName = typeof entry?.display_name === "string" && entry.display_name.trim() ? entry.display_name.trim() : cmd.id;
      const refs = findTraderReferences(wt, cmd.id);
      if (refs.length > 0) {
        throw new MarkError(
          `Can't remove trader "${displayName}" because other parts of the story still point to them: ${refs.join(", ")}.`,
          409,
        );
      }
      const codeScan = await scanCodeReferences(wt, cmd.id, { ...scanOpts, excludeRel: rel });
      delete doc.traders[cmd.id];
      ops.push({ op: "delete", path: ["traders", cmd.id] });
      commitJsonEdit(full, rawText, mode, ops, doc);
      return {
        file: rel,
        summary: `remove trader ${cmd.id}`,
        result: { kind: "trader", id: cmd.id, displayName, count: Object.keys(doc.traders).length, ...codeRefFields(codeScan) },
      };
    }
    if (!Array.isArray(doc.members)) {
      throw new MarkError(`${rel} has no members array`, 409);
    }
    const idx = doc.members.findIndex((m) => m?.id === cmd.id);
    if (idx < 0) {
      throw new MarkError(`Squad member "${cmd.id}" not found`, 404);
    }
    const entry = doc.members[idx];
    const displayName = (typeof entry?.callsign === "string" && entry.callsign.trim())
      || (typeof entry?.name === "string" && entry.name.trim())
      || cmd.id;
    const refs = findSquadReferences(wt, cmd.id);
    if (refs.length > 0) {
      throw new MarkError(
        `Can't remove squad member "${displayName}" because other parts of the story still point to them: ${refs.join(", ")}.`,
        409,
      );
    }
    const codeScan = await scanCodeReferences(wt, cmd.id, { ...scanOpts, excludeRel: rel });
    doc.members.splice(idx, 1);
    ops.push({ op: "delete", path: ["members", idx] });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `remove squad member ${cmd.id}`,
      result: { kind: "squad", id: cmd.id, displayName, count: doc.members.length, ...codeRefFields(codeScan) },
    };
  }

  if (cmd.action === "character-rename") {
    if (cmd.kind === "trader") {
      if (!doc.traders || typeof doc.traders !== "object" || Array.isArray(doc.traders)) {
        throw new MarkError(`${rel} has no traders map`, 409);
      }
      if (!Object.hasOwn(doc.traders, cmd.id)) {
        throw new MarkError(`Trader "${cmd.id}" not found`, 404);
      }
      const entry = doc.traders[cmd.id];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new MarkError(`Trader "${cmd.id}" entry is invalid`, 409);
      }
      const oldDisplay = typeof entry.display_name === "string" ? entry.display_name : cmd.id;
      const oldDesc = typeof entry.description === "string" ? entry.description : "";
      const idChanged = cmd.newId !== undefined && cmd.newId !== cmd.id;
      const nameChanged = cmd.displayName !== undefined && cmd.displayName !== oldDisplay;
      const descChanged = cmd.description !== undefined && cmd.description !== oldDesc;
      if (!idChanged && !nameChanged && !descChanged) {
        throw new MarkError("That value is already saved.", 409);
      }
      let codeScan = null;
      if (idChanged) {
        if (Object.hasOwn(doc.traders, cmd.newId)) {
          throw new MarkError(`Trader "${cmd.newId}" already exists`, 409);
        }
        const refs = findTraderReferences(wt, cmd.id);
        if (refs.length > 0) {
          throw new MarkError(
            `Can't change trader ID "${cmd.id}" to "${cmd.newId}" because other parts of the story still point to "${cmd.id}": ${refs.join(", ")}. You can still rename the display name.`,
            409,
          );
        }
        codeScan = await scanCodeReferences(wt, cmd.id, { ...scanOpts, excludeRel: rel });
      }
      if (nameChanged) {
        entry.display_name = cmd.displayName;
        ops.push({ op: "set", path: ["traders", cmd.id, "display_name"], value: cmd.displayName });
      }
      if (descChanged) {
        entry.description = cmd.description;
        ops.push({ op: "set", path: ["traders", cmd.id, "description"], value: cmd.description });
      }
      if (idChanged) {
        doc.traders = renameObjectKey(doc.traders, cmd.id, cmd.newId);
        ops.push({ op: "rename-key", path: ["traders"], fromKey: cmd.id, toKey: cmd.newId });
      }
      commitJsonEdit(full, rawText, mode, ops, doc);
      const nextDisplay = nameChanged ? cmd.displayName : oldDisplay;
      return {
        file: rel,
        summary: idChanged ? `rename trader ${cmd.id} to ${cmd.newId}` : `rename trader ${cmd.id}`,
        result: {
          kind: "trader",
          id: cmd.id,
          ...(idChanged ? { newId: cmd.newId } : {}),
          displayName: nextDisplay,
          ...(descChanged ? { description: cmd.description } : {}),
          ...codeRefFields(codeScan),
        },
      };
    }
    if (!Array.isArray(doc.members)) {
      throw new MarkError(`${rel} has no members array`, 409);
    }
    const idx = doc.members.findIndex((m) => m?.id === cmd.id);
    if (idx < 0) {
      throw new MarkError(`Squad member "${cmd.id}" not found`, 404);
    }
    const entry = doc.members[idx];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new MarkError(`Squad member "${cmd.id}" entry is invalid`, 409);
    }
    const oldDisplay = typeof entry.callsign === "string" ? entry.callsign : (typeof entry.name === "string" ? entry.name : cmd.id);
    const oldDesc = typeof entry.bio === "string" ? entry.bio : "";
    const idChanged = cmd.newId !== undefined && cmd.newId !== cmd.id;
    const nameChanged = cmd.displayName !== undefined && cmd.displayName !== oldDisplay;
    const descChanged = cmd.description !== undefined && cmd.description !== oldDesc;
    if (!idChanged && !nameChanged && !descChanged) {
      throw new MarkError("That value is already saved.", 409);
    }
    let codeScan = null;
    if (idChanged) {
      if (doc.members.some((m) => m?.id === cmd.newId)) {
        throw new MarkError(`Squad member "${cmd.newId}" already exists`, 409);
      }
      const refs = findSquadReferences(wt, cmd.id);
      if (refs.length > 0) {
        throw new MarkError(
          `Can't change squad member ID "${cmd.id}" to "${cmd.newId}" because other parts of the story still point to "${cmd.id}": ${refs.join(", ")}. You can still rename the display name.`,
          409,
        );
      }
      codeScan = await scanCodeReferences(wt, cmd.id, { ...scanOpts, excludeRel: rel });
    }
    if (nameChanged) {
      const prevCallsign = entry.callsign;
      entry.callsign = cmd.displayName;
      ops.push({ op: "set", path: ["members", idx, "callsign"], value: cmd.displayName });
      if (!entry.name || entry.name === prevCallsign) {
        entry.name = cmd.displayName;
        ops.push({ op: "set", path: ["members", idx, "name"], value: cmd.displayName });
      }
    }
    if (descChanged) {
      entry.bio = cmd.description;
      ops.push({ op: "set", path: ["members", idx, "bio"], value: cmd.description });
    }
    if (idChanged) {
      entry.id = cmd.newId;
      ops.push({ op: "set", path: ["members", idx, "id"], value: cmd.newId });
    }
    commitJsonEdit(full, rawText, mode, ops, doc);
    const nextDisplay = nameChanged ? cmd.displayName : oldDisplay;
    return {
      file: rel,
      summary: idChanged ? `rename squad member ${cmd.id} to ${cmd.newId}` : `rename squad member ${cmd.id}`,
      result: {
        kind: "squad",
        id: cmd.id,
        ...(idChanged ? { newId: cmd.newId } : {}),
        displayName: nextDisplay,
        ...(descChanged ? { description: cmd.description } : {}),
        ...codeRefFields(codeScan),
      },
    };
  }

  if (cmd.action === "character-move") {
    if (cmd.kind === "trader") {
      if (!doc.traders || typeof doc.traders !== "object" || Array.isArray(doc.traders)) {
        throw new MarkError(`${rel} has no traders map`, 409);
      }
      const keys = Object.keys(doc.traders);
      const idx = keys.indexOf(cmd.id);
      if (idx < 0) throw new MarkError(`Trader "${cmd.id}" not found`, 404);
      const nextIdx = cmd.direction === "up" ? idx - 1 : idx + 1;
      if (nextIdx < 0 || nextIdx >= keys.length) {
        throw new MarkError(`Cannot move trader "${cmd.id}" further ${cmd.direction}`, 400);
      }
      const otherKey = keys[nextIdx];
      const displayName = typeof doc.traders[cmd.id]?.display_name === "string" && doc.traders[cmd.id].display_name.trim()
        ? doc.traders[cmd.id].display_name.trim()
        : cmd.id;
      doc.traders = swapObjectKeys(doc.traders, cmd.id, otherKey);
      ops.push({ op: "swap-keys", path: ["traders"], keyA: cmd.id, keyB: otherKey });
      commitJsonEdit(full, rawText, mode, ops, doc);
      return {
        file: rel,
        summary: `move trader ${cmd.id} ${cmd.direction}`,
        result: { kind: "trader", id: cmd.id, displayName, from: idx + 1, to: nextIdx + 1, count: keys.length },
      };
    }
    if (!Array.isArray(doc.members)) {
      throw new MarkError(`${rel} has no members array`, 409);
    }
    const idx = doc.members.findIndex((m) => m?.id === cmd.id);
    if (idx < 0) throw new MarkError(`Squad member "${cmd.id}" not found`, 404);
    const nextIdx = cmd.direction === "up" ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= doc.members.length) {
      throw new MarkError(`Cannot move squad member "${cmd.id}" further ${cmd.direction}`, 400);
    }
    const entry = doc.members[idx];
    const displayName = (typeof entry?.callsign === "string" && entry.callsign.trim())
      || (typeof entry?.name === "string" && entry.name.trim())
      || cmd.id;
    const tmp = doc.members[idx];
    doc.members[idx] = doc.members[nextIdx];
    doc.members[nextIdx] = tmp;
    ops.push({ op: "swap", path: ["members"], indexA: idx, indexB: nextIdx });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `move squad member ${cmd.id} ${cmd.direction}`,
      result: { kind: "squad", id: cmd.id, displayName, from: idx + 1, to: nextIdx + 1, count: doc.members.length },
    };
  }

  if (cmd.action === "line-add") {
    if (!doc.traders || typeof doc.traders !== "object" || Array.isArray(doc.traders)) {
      throw new MarkError(`${rel} has no traders map`, 409);
    }
    if (!Object.hasOwn(doc.traders, cmd.speaker)) {
      const tr = readJsonChecked(wt, DATA_FILES.traders);
      if (!tr.doc.traders || typeof tr.doc.traders !== "object" || !Object.hasOwn(tr.doc.traders, cmd.speaker)) {
        throw new MarkError(`Unknown speaker "${cmd.speaker}"`, 404);
      }
      doc.traders[cmd.speaker] = { rivals: [], lines: {} };
      ops.push({ op: "set", path: ["traders", cmd.speaker], value: { rivals: [], lines: {} } });
    }
    const entry = doc.traders[cmd.speaker];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new MarkError(`Relations entry for "${cmd.speaker}" is invalid`, 409);
    }
    if (!entry.lines || typeof entry.lines !== "object" || Array.isArray(entry.lines)) {
      entry.lines = {};
      ops.push({ op: "set", path: ["traders", cmd.speaker, "lines"], value: {} });
    }
    if (Object.hasOwn(entry.lines, cmd.key)) {
      throw new MarkError(`Line "${cmd.key}" already exists for "${cmd.speaker}"`, 409);
    }
    if (Object.keys(entry.lines).length >= MAX_LINES) {
      throw new MarkError(`Speaker "${cmd.speaker}" already has the maximum of ${MAX_LINES} lines`, 400);
    }
    entry.lines[cmd.key] = cmd.text;
    ops.push({ op: "set", path: ["traders", cmd.speaker, "lines", cmd.key], value: cmd.text });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `add line ${cmd.speaker}.${cmd.key}`,
      result: { speaker: cmd.speaker, key: cmd.key, text: cmd.text },
    };
  }

  if (cmd.action === "line-remove") {
    if (cmd.target === "quest-story") {
      if (!doc.questlines || typeof doc.questlines !== "object" || !Object.hasOwn(doc.questlines, cmd.trader)) {
        throw new MarkError(`Unknown questline trader "${cmd.trader}"`, 404);
      }
      const steps = doc.questlines[cmd.trader]?.steps;
      if (!Array.isArray(steps)) throw new MarkError(`Questline "${cmd.trader}" has no steps array`, 409);
      const stepIdx = steps.findIndex((s) => s?.id === cmd.id);
      const step = stepIdx >= 0 ? steps[stepIdx] : null;
      if (!step) throw new MarkError(`Quest step "${cmd.id}" not found under "${cmd.trader}"`, 404);
      if (!String(step.story ?? "").trim()) {
        throw new MarkError(`Quest step "${cmd.id}" has no story line to remove`, 400);
      }
      step.story = "";
      ops.push({ op: "set", path: ["questlines", cmd.trader, "steps", stepIdx, "story"], value: "" });
      commitJsonEdit(full, rawText, mode, ops, doc);
      return {
        file: rel,
        summary: `remove story line from ${cmd.id}`,
        result: { target: "quest-story", trader: cmd.trader, id: cmd.id },
      };
    }
    if (!doc.traders || typeof doc.traders !== "object" || !Object.hasOwn(doc.traders, cmd.speaker)) {
      throw new MarkError(`Unknown speaker "${cmd.speaker}"`, 404);
    }
    const lines = doc.traders[cmd.speaker]?.lines;
    if (!lines || typeof lines !== "object" || !Object.hasOwn(lines, cmd.key)) {
      throw new MarkError(`Line "${cmd.key}" not found for "${cmd.speaker}"`, 404);
    }
    const refs = findRelationLineReferences(wt, doc, cmd.speaker, cmd.key);
    if (refs.length > 0) {
      throw new MarkError(
        `Can't remove line "${cmd.key}" for "${cmd.speaker}" because other parts of the story still point to it: ${refs.join(", ")}.`,
        409,
      );
    }
    const codeScan = await scanCodeReferences(wt, `${cmd.speaker}.${cmd.key}`, { ...scanOpts, maybeToken: cmd.key, excludeRel: rel });
    delete lines[cmd.key];
    ops.push({ op: "delete", path: ["traders", cmd.speaker, "lines", cmd.key] });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `remove line ${cmd.speaker}.${cmd.key}`,
      result: {
        target: "relation",
        speaker: cmd.speaker,
        key: cmd.key,
        ...codeRefFields(codeScan),
      },
    };
  }

  if (cmd.action === "line-rename") {
    if (!doc.traders || typeof doc.traders !== "object" || !Object.hasOwn(doc.traders, cmd.speaker)) {
      throw new MarkError(`Unknown speaker "${cmd.speaker}"`, 404);
    }
    const lines = doc.traders[cmd.speaker]?.lines;
    if (!lines || typeof lines !== "object" || Array.isArray(lines) || !Object.hasOwn(lines, cmd.key)) {
      throw new MarkError(`Line "${cmd.key}" not found for "${cmd.speaker}"`, 404);
    }
    if (cmd.newKey === cmd.key) {
      throw new MarkError("That value is already saved.", 409);
    }
    if (Object.hasOwn(lines, cmd.newKey)) {
      throw new MarkError(`Line "${cmd.newKey}" already exists for "${cmd.speaker}"`, 409);
    }
    const refs = findRelationLineReferences(wt, doc, cmd.speaker, cmd.key);
    if (refs.length > 0) {
      throw new MarkError(
        `Can't rename line "${cmd.key}" for "${cmd.speaker}" because other parts of the story still point to it: ${refs.join(", ")}.`,
        409,
      );
    }
    const codeScan = await scanCodeReferences(wt, `${cmd.speaker}.${cmd.key}`, { ...scanOpts, maybeToken: cmd.key, excludeRel: rel });
    doc.traders[cmd.speaker].lines = renameObjectKey(lines, cmd.key, cmd.newKey);
    ops.push({ op: "rename-key", path: ["traders", cmd.speaker, "lines"], fromKey: cmd.key, toKey: cmd.newKey });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `rename line ${cmd.speaker}.${cmd.key} to ${cmd.newKey}`,
      result: {
        target: "relation",
        speaker: cmd.speaker,
        key: cmd.key,
        newKey: cmd.newKey,
        ...codeRefFields(codeScan),
      },
    };
  }

  if (cmd.action === "line-move") {
    if (!doc.traders || typeof doc.traders !== "object" || !Object.hasOwn(doc.traders, cmd.speaker)) {
      throw new MarkError(`Unknown speaker "${cmd.speaker}"`, 404);
    }
    const lines = doc.traders[cmd.speaker]?.lines;
    if (!lines || typeof lines !== "object" || Array.isArray(lines) || !Object.hasOwn(lines, cmd.key)) {
      throw new MarkError(`Line "${cmd.key}" not found for "${cmd.speaker}"`, 404);
    }
    if (cmd.direction) {
      const keys = Object.keys(lines);
      const idx = keys.indexOf(cmd.key);
      const nextIdx = cmd.direction === "up" ? idx - 1 : idx + 1;
      if (nextIdx < 0 || nextIdx >= keys.length) {
        throw new MarkError(`Cannot move line "${cmd.key}" further ${cmd.direction}`, 400);
      }
      const otherKey = keys[nextIdx];
      doc.traders[cmd.speaker].lines = swapObjectKeys(lines, cmd.key, otherKey);
      ops.push({ op: "swap-keys", path: ["traders", cmd.speaker, "lines"], keyA: cmd.key, keyB: otherKey });
      commitJsonEdit(full, rawText, mode, ops, doc);
      return {
        file: rel,
        summary: `move line ${cmd.speaker}.${cmd.key} ${cmd.direction}`,
        result: {
          target: "relation",
          speaker: cmd.speaker,
          key: cmd.key,
          from: idx + 1,
          to: nextIdx + 1,
          count: keys.length,
        },
      };
    }
    const destKey = cmd.toKey ?? cmd.key;
    if (cmd.toSpeaker === cmd.speaker) {
      if (destKey === cmd.key) throw new MarkError("That value is already saved.", 409);
      throw new MarkError("Pick a different speaker, or use rename to change the line ID.", 400);
    }
    if (!Object.hasOwn(doc.traders, cmd.toSpeaker)) {
      const tr = readJsonChecked(wt, DATA_FILES.traders);
      if (!tr.doc.traders || typeof tr.doc.traders !== "object" || !Object.hasOwn(tr.doc.traders, cmd.toSpeaker)) {
        throw new MarkError(`Unknown speaker "${cmd.toSpeaker}"`, 404);
      }
      doc.traders[cmd.toSpeaker] = { rivals: [], lines: {} };
      ops.push({ op: "set", path: ["traders", cmd.toSpeaker], value: { rivals: [], lines: {} } });
    }
    const destEntry = doc.traders[cmd.toSpeaker];
    if (!destEntry || typeof destEntry !== "object" || Array.isArray(destEntry)) {
      throw new MarkError(`Relations entry for "${cmd.toSpeaker}" is invalid`, 409);
    }
    if (!Object.hasOwn(destEntry, "lines")) {
      destEntry.lines = {};
      ops.push({ op: "set", path: ["traders", cmd.toSpeaker, "lines"], value: {} });
    } else if (!destEntry.lines || typeof destEntry.lines !== "object" || Array.isArray(destEntry.lines)) {
      throw new MarkError(`Relations lines for "${cmd.toSpeaker}" are invalid`, 409);
    }
    if (Object.hasOwn(destEntry.lines, destKey)) {
      throw new MarkError(`Line "${destKey}" already exists for "${cmd.toSpeaker}"`, 409);
    }
    if (Object.keys(destEntry.lines).length >= MAX_LINES) {
      throw new MarkError(`Speaker "${cmd.toSpeaker}" already has the maximum of ${MAX_LINES} lines`, 400);
    }
    const refs = findRelationLineReferences(wt, doc, cmd.speaker, cmd.key);
    if (refs.length > 0) {
      throw new MarkError(
        `Can't move line "${cmd.key}" from "${cmd.speaker}" because other parts of the story still point to it: ${refs.join(", ")}.`,
        409,
      );
    }
    const codeScan = await scanCodeReferences(wt, `${cmd.speaker}.${cmd.key}`, { ...scanOpts, maybeToken: cmd.key, excludeRel: rel });
    const text = lines[cmd.key];
    delete lines[cmd.key];
    destEntry.lines[destKey] = text;
    ops.push({ op: "delete", path: ["traders", cmd.speaker, "lines", cmd.key] });
    ops.push({ op: "set", path: ["traders", cmd.toSpeaker, "lines", destKey], value: text });
    commitJsonEdit(full, rawText, mode, ops, doc);
    return {
      file: rel,
      summary: `move line ${cmd.speaker}.${cmd.key} to ${cmd.toSpeaker}.${destKey}`,
      result: {
        target: "relation",
        speaker: cmd.speaker,
        key: cmd.key,
        toSpeaker: cmd.toSpeaker,
        toKey: destKey,
        ...codeRefFields(codeScan),
      },
    };
  }

  throw new MarkError(`Unsupported action: ${cmd.action}`, 400);
}

async function getStagedFiles(wt) {
  const r = await runGit(wt, ["diff", "--cached", "--name-only", "--no-renames", "-z"]);
  if (!r.ok) {
    throw new MarkError("Could not inspect staged files in the review worktree.", 500);
  }
  return parseNulPaths(r.out);
}

async function assertNoStagedFiles(wt) {
  const staged = await getStagedFiles(wt);
  if (staged.length > 0) {
    throw new MarkError(
      `Unexpected staged file${staged.length === 1 ? "" : "s"} in the review worktree (${staged.slice(0, 5).join(", ")}). Unstage or commit them before making this change.`,
      409,
    );
  }
}

/**
 * Execute one validated authoring mutation inside the linked review worktree, sync tools/review_pack.py --write when
 * present, and commit on storybook/review-*. Rolls back cleanly on any error. Never touches the main checkout.
 */
async function authorIn(wt, branch, cmd, toolOpts = {}, expectedCommonDir = null, scanOpts = {}) {
  const wtInfo = assertSafeRepo(wt, { expectedCommonDir });
  await assertSupportedRefFormat(wt);
  assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, branch);
  await assertOnReviewBranch(wt, branch);
  await recoverStagedTx(wt, wtInfo.gitDirReal);

  const relFile = targetFileFor(cmd);
  // Pre-check target path confinement before snapshotting or mutating anything.
  assertSafeDataFile(wt, relFile);

  // Refuse before editing or committing pending marks if anything unexpected is already staged in the index.
  await assertNoStagedFiles(wt);

  // S3: refuse if the target data file already has uncommitted changes instead of committing them under the author subject.
  const initialStatus = await statusEntries(wt);
  if (initialStatus.some((e) => e.file === relFile)) {
    throw new MarkError("Something else changed this file. Press Refresh, then try again.", 409);
  }

  // Refuse stale break fixes when the target file changed since the caller read the snapshot.
  if (cmd.expectedSha) {
    await assertFileMatchesExpectedSha(wt, relFile, cmd.expectedSha);
  }

  // S1: commit pending owner marks first through commitIn so they are never swept into the author commit or lost silently.
  let marksCommitted = null;
  if ((await pendingRows(wt)) > 0) {
    await assertOnReviewBranch(wt, branch);
    const mc = await commitIn(wt, branch, { reason: "committed before authoring edit", expectedCommonDir });
    if (mc?.committed) {
      marksCommitted = { committed: mc.committed, subject: mc.subject, lost: mc.lost ?? 0 };
    }
    await assertNoStagedFiles(wt);
  }

  const headBefore = await git(wt, ["rev-parse", "HEAD"]);
  const preStatus = await statusEntries(wt);
  const { preUntracked, preDeleted, preDirty, savedBuffers: rollbackBuffers, savedModes } = snapshotWorktreeFiles(wt, preStatus, {
    includeReviewUntracked: true,
    extraFiles: [relFile],
  });
  const preReviewDirty = new Map();
  for (const { file } of preStatus) {
    if (!file.startsWith(`${REVIEW_DIR}/`)) continue;
    preReviewDirty.set(file, rollbackBuffers.has(file) ? rollbackBuffers.get(file) : null);
  }

  const marksSnapBefore = readMarksIfPresent(wt);
  let txGitDir = null;

  try {
    const mutated = await applyMutation(wt, cmd, scanOpts);
    let reviewPackState = "absent";
    if (hasReviewTool(wt)) {
      const written = await runReviewTool(wt, ["tools/review_pack.py", "--write"], toolOpts);
      if (written.missing) {
        reviewPackState = "missing";
      } else if (written.timedOut) {
        throw new MarkError("Updating the review pack timed out. Nothing was changed.", 504);
      } else if (!written.ok) {
        throw new MarkError(`review_pack --write failed (exit ${written.code ?? "?"}): ${tail(written.out) || "no output"}. Nothing was changed.`, 409);
      } else {
        reviewPackState = "ok";
      }
    }

    // S1: check whether any owner marks vanished after applying the edit + review_pack --write.
    let lostMarks = [];
    if (marksSnapBefore.marks.length > 0) {
      const marksSnapAfter = readMarksIfPresent(wt);
      const rawLost = marksSnapBefore.marks.filter(
        (m) => !marksSnapAfter.marks.some((a) => a.key === m.key && a.status === m.status),
      );
      lostMarks = formatLostMarks(rawLost);
    }

    const postStatus = await statusEntries(wt);
    const toCommit = [...new Set(
      postStatus
        .map((e) => e.file)
        .filter((f) => {
          if (f === mutated.file) return true;
          if (!(reviewPackState === "ok" && f.startsWith(`${REVIEW_DIR}/`))) return false;
          if (!preReviewDirty.has(f)) return true;
          const before = preReviewDirty.get(f);
          const full = resolveInsideWorktree(wt, f);
          const afterLst = full ? fs.lstatSync(full, { throwIfNoEntry: false }) : null;
          const after = afterLst && !afterLst.isSymbolicLink() && afterLst.isFile() ? fs.readFileSync(full) : null;
          if (before === null && after === null) return false;
          if (before && after && before.equals(after)) return false;
          return true;
        }),
    )].sort();
    if (!toCommit.length) {
      throw new MarkError("Nothing to change.", 409);
    }

    const wtCommitInfo = assertSafeRepo(wt, { expectedCommonDir });
    assertNoGitRedirections(wtCommitInfo.gitDirReal, wtCommitInfo.commonDirReal, branch);
    await assertOnReviewBranch(wt, branch);
    await assertNoStagedFiles(wt);
    txGitDir = wtCommitInfo.gitDirReal;
    const tx = await buildStagedTx(wt, { kind: "author", headBefore, files: toCommit, preUntracked, preDeleted, preDirty, savedBuffers: rollbackBuffers, savedModes });
    writeStagedTx(txGitDir, tx);
    await git(wt, ["add", "-A", "--", ...toCommit], { literalPathspecs: true });
    const staged = [...new Set(await getStagedFiles(wt))].sort();
    if (!staged.length) {
      throw new MarkError("Nothing to change.", 409);
    }
    const unexpected = staged.filter((f) => f !== mutated.file && !(reviewPackState === "ok" && f.startsWith(`${REVIEW_DIR}/`)));
    if (unexpected.length) {
      throw new MarkError(`Unexpected staged file${unexpected.length === 1 ? "" : "s"} (${unexpected.slice(0, 5).join(", ")}). Nothing was committed.`, 409);
    }

    const stagedSet = new Set(staged);
    const skippedReviewDirty = [...preReviewDirty.keys()]
      .filter((f) => !stagedSet.has(f))
      .sort();

    const subject = `storybook author ${branch.replace(/^storybook\/review-/, "")}: ${mutated.summary}`;
    const body = [
      `Authoring action: ${cmd.action}`,
      `Changed files: ${staged.join(", ")}`,
      reviewPackState === "ok"
        ? (skippedReviewDirty.length
          ? `Ran tools/review_pack.py --write; left pre-existing dirty review file(s) out of this commit: ${skippedReviewDirty.join(", ")}.`
          : "Ran tools/review_pack.py --write to keep the review pack in sync.")
        : reviewPackState === "missing"
          ? "review_pack --write NOT run (python not found)."
          : "No tools/review_pack.py present in repository.",
      lostMarks.length
        ? `WARNING: ${lostMarks.length} mark(s) did not survive this edit: ${lostMarks.slice(0, 5).map((m) => `${m.file}:${m.line} ${m.data_path} (${m.status})`).join("; ")}`
        : "",
    ].filter(Boolean).join("\n");
    await assertOnReviewBranch(wt, branch);
    await git(wt, ["commit", "--only", "-q", "-m", subject, "-m", body, "--", ...staged], { literalPathspecs: true });
    const leftStaged = (await getStagedFiles(wt)).filter((f) => stagedSet.has(f));
    if (leftStaged.length) {
      throw new MarkError(`Commit left file(s) staged in the index (${leftStaged.slice(0, 5).join(", ")}). Nothing was kept.`, 500);
    }
    const committed = await git(wt, ["rev-parse", "HEAD"]);
    if (txGitDir) {
      clearStagedTx(txGitDir);
      txGitDir = null;
    }
    return {
      branch,
      committed,
      subject,
      action: cmd.action,
      file: mutated.file,
      files: staged,
      reviewPack: reviewPackState,
      result: mutated.result,
      ...(marksCommitted ? { marksCommitted } : {}),
      ...(lostMarks.length ? { lostMarks, lostCount: lostMarks.length } : {}),
    };
  } catch (err) {
    await rollbackWorktree(wt, headBefore, preUntracked, rollbackBuffers, { preDeleted, savedModes });
    if (txGitDir) clearStagedTx(txGitDir);
    if (marksCommitted?.committed) {
      const mcLost = marksCommitted.lost ?? 0;
      const lostNote = mcLost > 0 ? ` (${mcLost} mark${mcLost === 1 ? "" : "s"} lost in review_pack --write)` : "";
      const note = `Your pending marks were saved first (${String(marksCommitted.committed).slice(0, 8)})${lostNote}.`;
      if (err instanceof MarkError) {
        throw new MarkError(`${err.message} ${note}`, err.status);
      }
      throw new MarkError(`${err?.message ?? String(err)} ${note}`, 500);
    }
    throw err;
  }
}

/**
 * S5: One-step undo for an authoring commit. Only allowed when targetCommit is still HEAD of the review branch and was
 * produced by the author path (single-parent, storybook author subject, valid Authoring action body, allowed files only).
 * Restores data via a new revert commit — never resets or rewrites history.
 */
async function undoAuthorIn(wt, branch, targetCommit, expectedCommonDir = null) {
  const wtInfo = assertSafeRepo(wt, { expectedCommonDir });
  await assertSupportedRefFormat(wt);
  assertNoGitRedirections(wtInfo.gitDirReal, wtInfo.commonDirReal, branch);
  await assertOnReviewBranch(wt, branch);
  await recoverStagedTx(wt, wtInfo.gitDirReal);

  const head = await git(wt, ["rev-parse", "HEAD"]);
  if (head !== targetCommit) {
    throw new MarkError(STALE_UNDO_MSG, 409);
  }

  // Must be a single-parent commit (never undo root or merge commits).
  const parentsLine = await git(wt, ["rev-list", "--parents", "-n", "1", targetCommit]);
  const parentTokens = parentsLine.split(/\s+/).filter(Boolean);
  if (parentTokens.length !== 2 || parentTokens[0] !== targetCommit) {
    throw new MarkError(STALE_UNDO_MSG, 409);
  }
  const parent = parentTokens[1];

  // Must be an author commit created by authorIn.
  const subjectRaw = await git(wt, ["show", "-s", "--format=%s", targetCommit]);
  const bodyRaw = await git(wt, ["show", "-s", "--format=%b", targetCommit]);
  const subjMatch = /^storybook author [^\s:]+:\s*(.+)$/.exec(subjectRaw);
  const actionMatch = /^Authoring action:\s*([a-z0-9-]+)\s*$/m.exec(bodyRaw);
  if (!subjMatch || !actionMatch || !NON_UNDO_ACTIONS.has(actionMatch[1])) {
    throw new MarkError(STALE_UNDO_MSG, 409);
  }
  const origSummary = subjMatch[1].trim();
  const origAction = actionMatch[1];

  // Every touched file must be in the fixed data allowlist or docs/review/.
  const touchedRes = await runGit(wt, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", "-z", targetCommit]);
  if (!touchedRes.ok) {
    throw new MarkError(STALE_UNDO_MSG, 409);
  }
  const touched = parseNulPaths(touchedRes.out);
  if (!touched.length) {
    throw new MarkError(STALE_UNDO_MSG, 409);
  }
  for (const f of touched) {
    if (!ALLOWED_DATA_FILES.has(f) && !f.startsWith(`${REVIEW_DIR}/`)) {
      throw new MarkError(STALE_UNDO_MSG, 409);
    }
    if (ALLOWED_DATA_FILES.has(f)) assertSafeDataFile(wt, f);
    else assertSafeReviewPath(wt, f);
  }

  // Refuse before editing if anything unexpected is already staged in the index.
  await assertNoStagedFiles(wt);

  // Refuse if there are pending marks or unsaved edits on any file being reverted.
  if ((await pendingRows(wt)) > 0) {
    throw new MarkError("Save your pending marks first before undoing this change.", 409);
  }
  const preStatus = await statusEntries(wt);
  const dirtyFiles = new Set(preStatus.map((e) => e.file));
  for (const f of touched) {
    if (dirtyFiles.has(f)) {
      throw new MarkError("Something else changed this file. Press Refresh, then try again.", 409);
    }
  }

  const headBefore = head;
  const { preUntracked, preDeleted, preDirty, savedBuffers, savedModes } = snapshotWorktreeFiles(wt, preStatus, { extraFiles: touched });
  for (const { xy, file } of preStatus) {
    if (xy === "??") continue;
    const full = resolveInsideWorktree(wt, file);
    const lst = full ? fs.lstatSync(full, { throwIfNoEntry: false }) : null;
    if (lst?.isSymbolicLink()) {
      throw new MarkError(`${file} is a symlink and cannot be undone safely.`, 403);
    }
  }
  for (const f of touched) {
    const full = resolveInsideWorktree(wt, f);
    const lst = full ? fs.lstatSync(full, { throwIfNoEntry: false }) : null;
    if (lst?.isSymbolicLink()) {
      throw new MarkError(`${f} is a symlink and cannot be undone safely.`, 403);
    }
  }

  let txGitDir = null;
  try {
    const touchedSet = new Set(touched);
    txGitDir = wtInfo.gitDirReal;
    const tx = await buildStagedTx(wt, { kind: "undo", headBefore, files: touched, preUntracked, preDeleted, preDirty, savedBuffers, savedModes });
    writeStagedTx(txGitDir, tx);
    for (const f of touched) {
      const existsInParent = (await runGit(wt, ["cat-file", "-e", `${parent}:${f}`])).ok;
      if (existsInParent) {
        await git(wt, ["checkout", parent, "--", f], { literalPathspecs: true });
      } else {
        const full = assertSafeReviewPath(wt, f);
        fs.rmSync(full, { force: true });
        await runGit(wt, ["rm", "--cached", "--ignore-unmatch", "--", f], { literalPathspecs: true });
      }
    }

    const wtCommitInfo = assertSafeRepo(wt, { expectedCommonDir });
    assertNoGitRedirections(wtCommitInfo.gitDirReal, wtCommitInfo.commonDirReal, branch);
    await assertOnReviewBranch(wt, branch);
    const staged = [...new Set(await getStagedFiles(wt))].sort();
    if (!staged.length) {
      throw new MarkError("Nothing changed to undo.", 409);
    }
    const unexpected = staged.filter((f) => !touchedSet.has(f));
    if (unexpected.length) {
      throw new MarkError(`Unexpected staged file${unexpected.length === 1 ? "" : "s"} (${unexpected.slice(0, 5).join(", ")}). Nothing was undone.`, 409);
    }

    const undoSubject = `storybook undo ${branch.replace(/^storybook\/review-/, "")}: ${origSummary}`;
    const undoBody = [
      `Reverted authoring commit ${targetCommit}`,
      `Original action: ${origAction}`,
      `Changed files: ${staged.join(", ")}`,
    ].join("\n");
    await assertOnReviewBranch(wt, branch);
    await git(wt, ["commit", "--only", "-q", "-m", undoSubject, "-m", undoBody, "--", ...staged], { literalPathspecs: true });
    const stagedSet = new Set(staged);
    const leftStaged = (await getStagedFiles(wt)).filter((f) => stagedSet.has(f));
    if (leftStaged.length) {
      throw new MarkError(`Undo left file(s) staged in the index (${leftStaged.slice(0, 5).join(", ")}). Nothing was undone.`, 500);
    }
    const committed = await git(wt, ["rev-parse", "HEAD"]);
    clearStagedTx(txGitDir);
    txGitDir = null;
    const dataFiles = staged.filter((f) => ALLOWED_DATA_FILES.has(f));
    return {
      branch,
      committed,
      reverted: targetCommit,
      subject: undoSubject,
      action: "undo",
      file: dataFiles[0] ?? staged[0],
      files: staged,
      reviewPack: "reverted",
      result: { reverted: targetCommit, originalAction: origAction },
    };
  } catch (err) {
    await rollbackWorktree(wt, headBefore, preUntracked, savedBuffers, { preDeleted, savedModes });
    if (txGitDir) clearStagedTx(txGitDir);
    throw err;
  }
}

/**
 * Authoring API core, bound to one project repo. Serialized with the same per-repo lock as marksFor.
 *   mutate(payload) -> {branch, committed, subject, action, file, files, reviewPack, result, marksCommitted?, lostMarks?, lostCount?, reverted?}
 */
export function authorFor(
  repo,
  { now = () => new Date(), toolTimeoutMs = APPLY_TOOL_TIMEOUT_MS, toolMaxOutputBytes = APPLY_TOOL_MAX_OUTPUT, pythons, codeScan, ...o } = {},
) {
  const toolOpts = { timeoutMs: toolTimeoutMs, maxOutputBytes: toolMaxOutputBytes, ...(pythons ? { pythons } : {}) };
  const scanOpts = codeScan && typeof codeScan === "object" ? codeScan : {};
  return {
    mutate: (payload) => {
      let cmd;
      try {
        cmd = validateAuthorPayload(payload);
      } catch (err) {
        return Promise.reject(err);
      }
      return locked(repo, async () => {
        const repoInfo = assertSafeRepo(repo, { allowedGitRoots: o.allowedGitRoots });
        if (cmd.action === "undo") {
          const ses = await ensureSession(repo, { ...o, now: now(), create: false });
          if (!ses.path) throw new MarkError(STALE_UNDO_MSG, 409);
          return undoAuthorIn(ses.path, ses.branch, cmd.commit, repoInfo.commonDirReal);
        }
        const ses = await ensureSession(repo, { ...o, now: now(), create: true });
        return authorIn(ses.path, ses.branch, cmd, toolOpts, repoInfo.commonDirReal, scanOpts);
      });
    },
  };
}
