// Timeline promises store: one JSON file per team under <VIBESQUAD_HOME>/timeline-promises/<team>.json.
// Separate from proposal promises (vs proposal promise); never reads or mutates proposal state.
//
// Contract (GET /__vibesquad/timeline-promises?team=<teamId>):
//   { promises: Promise[] }
//   Promise = { id, title, detail, order, groups: [{ id, title }], parts: Part[], updatedAt }
//   Part    = { id, title, groupId, image: string|null, pieces: [{ id, text, done }], ready: boolean, working: [{ agentId, title }] }
//
// `ready` and `working` are derived at read time and never stored on disk.
// A corrupt store file throws TIMELINE_PROMISES_CORRUPT (status 500), never an empty list, and is never overwritten.

import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { updateJsonFileSync } from "./file-lock.mjs";
import { isLiveAgent } from "./identity.mjs";
import { RUNNING } from "./restart-request.mjs";

export const TIMELINE_PROMISES_PATH = "/__vibesquad/timeline-promises";
export const TIMELINE_PROMISES_DIR = "timeline-promises";

const TEAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function fail(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    && [Object.prototype, null].includes(Object.getPrototypeOf(v));
}

export function isValidTeamId(teamId) {
  return typeof teamId === "string" && TEAM_ID_RE.test(teamId);
}

export function isValidPromiseItemId(id) {
  return typeof id === "string" && SAFE_ID_RE.test(id) && !id.includes("..");
}

export function timelinePromisesHome({ homeDir, env = process.env } = {}) {
  return path.resolve(homeDir || env.VIBESQUAD_HOME || path.join(homedir(), ".vibesquad"));
}

export function timelinePromisesFile(teamId, opts = {}) {
  if (!isValidTeamId(teamId)) {
    throw fail("INVALID_TEAM_ID", `invalid team id "${String(teamId ?? "")}"`, 400);
  }
  const home = timelinePromisesHome(opts);
  const base = path.resolve(home, TIMELINE_PROMISES_DIR);
  const file = path.join(base, `${teamId.toLowerCase()}.json`);
  if (path.dirname(file) !== base) {
    throw fail("INVALID_TEAM_ID", `team id "${teamId}" escapes ${TIMELINE_PROMISES_DIR}`, 400);
  }
  for (const entry of [base, file]) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw fail("INVALID_STORE_PATH", `unexpected symlink in ${TIMELINE_PROMISES_DIR}`, 500);
    }
  }
  return file;
}

function requireNonEmptyString(value, field, code = "INVALID_PROMISE", status = 400) {
  if (typeof value !== "string" || !value.trim()) {
    throw fail(code, `${field} must be a non-empty string`, status);
  }
  return value.trim();
}

function normalizeImage(value, field, code, status) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw fail(code, `${field} must be a non-empty string or null`, status);
  }
  return value.trim();
}

/**
 * Validate and normalize one stored promise. Strips derived fields (`ready`, `working`) so they are never persisted.
 * When `allowStoredUpdatedAt` is true (reading from disk), preserves the stored `updatedAt` string.
 */
export function validatePromiseRecord(raw, { code = "INVALID_PROMISE", status = 400, updatedAt = null, allowStoredUpdatedAt = false } = {}) {
  if (!isPlainObject(raw)) throw fail(code, "promise must be a JSON object", status);
  const id = requireNonEmptyString(raw.id, "promise.id", code, status);
  if (!isValidPromiseItemId(id)) throw fail(code, `invalid promise.id "${id}"`, status);
  const title = requireNonEmptyString(raw.title, "promise.title", code, status);
  let detail = "";
  if (raw.detail !== undefined) {
    if (typeof raw.detail !== "string") throw fail(code, "promise.detail must be a string", status);
    detail = raw.detail;
  }
  if (typeof raw.order !== "number" || !Number.isFinite(raw.order)) {
    throw fail(code, "promise.order must be a finite number", status);
  }
  if (!Array.isArray(raw.groups)) throw fail(code, "promise.groups must be an array", status);
  const groupIds = new Set();
  const groups = raw.groups.map((g, gi) => {
    if (!isPlainObject(g)) throw fail(code, `promise.groups[${gi}] must be an object`, status);
    const gid = requireNonEmptyString(g.id, `promise.groups[${gi}].id`, code, status);
    if (!isValidPromiseItemId(gid)) throw fail(code, `invalid promise.groups[${gi}].id "${gid}"`, status);
    if (groupIds.has(gid)) throw fail(code, `duplicate group id "${gid}"`, status);
    groupIds.add(gid);
    const gtitle = requireNonEmptyString(g.title, `promise.groups[${gi}].title`, code, status);
    return { id: gid, title: gtitle };
  });

  if (!Array.isArray(raw.parts)) throw fail(code, "promise.parts must be an array", status);
  const partIds = new Set();
  const parts = raw.parts.map((p, pi) => {
    if (!isPlainObject(p)) throw fail(code, `promise.parts[${pi}] must be an object`, status);
    const pid = requireNonEmptyString(p.id, `promise.parts[${pi}].id`, code, status);
    if (!isValidPromiseItemId(pid)) throw fail(code, `invalid promise.parts[${pi}].id "${pid}"`, status);
    if (partIds.has(pid)) throw fail(code, `duplicate part id "${pid}"`, status);
    partIds.add(pid);
    const ptitle = requireNonEmptyString(p.title, `promise.parts[${pi}].title`, code, status);
    const groupId = requireNonEmptyString(p.groupId, `promise.parts[${pi}].groupId`, code, status);
    if (!groupIds.has(groupId)) throw fail(code, `promise.parts[${pi}].groupId "${groupId}" does not match any group`, status);
    const image = normalizeImage(p.image, `promise.parts[${pi}].image`, code, status);
    if (!Array.isArray(p.pieces)) throw fail(code, `promise.parts[${pi}].pieces must be an array`, status);
    const pieceIds = new Set();
    const pieces = p.pieces.map((pc, pci) => {
      if (!isPlainObject(pc)) throw fail(code, `promise.parts[${pi}].pieces[${pci}] must be an object`, status);
      const pcid = requireNonEmptyString(pc.id, `promise.parts[${pi}].pieces[${pci}].id`, code, status);
      if (!isValidPromiseItemId(pcid)) throw fail(code, `invalid promise.parts[${pi}].pieces[${pci}].id "${pcid}"`, status);
      if (pieceIds.has(pcid)) throw fail(code, `duplicate piece id "${pcid}" in part "${pid}"`, status);
      pieceIds.add(pcid);
      const text = requireNonEmptyString(pc.text, `promise.parts[${pi}].pieces[${pci}].text`, code, status);
      if (typeof pc.done !== "boolean") throw fail(code, `promise.parts[${pi}].pieces[${pci}].done must be a boolean`, status);
      return { id: pcid, text, done: pc.done };
    });
    return { id: pid, title: ptitle, groupId, image, pieces };
  });

  let storedUpdatedAt = updatedAt ?? new Date().toISOString();
  if (allowStoredUpdatedAt) {
    if (typeof raw.updatedAt !== "string" || !raw.updatedAt.trim()) {
      throw fail(code, "promise.updatedAt must be a non-empty string", status);
    }
    storedUpdatedAt = raw.updatedAt;
  }

  return { id, title, detail, order: raw.order, groups, parts, updatedAt: storedUpdatedAt };
}

function validateStoreDoc(data, file) {
  if (!isPlainObject(data) || !Array.isArray(data.promises)) {
    throw fail("TIMELINE_PROMISES_CORRUPT", `corrupt timeline promises store (${file}): expected { promises: [] }`, 500);
  }
  const seen = new Set();
  const promises = data.promises.map((p) => {
    const validated = validatePromiseRecord(p, {
      code: "TIMELINE_PROMISES_CORRUPT",
      status: 500,
      allowStoredUpdatedAt: true,
    });
    if (seen.has(validated.id)) {
      throw fail("TIMELINE_PROMISES_CORRUPT", `corrupt timeline promises store (${file}): duplicate promise id "${validated.id}"`, 500);
    }
    seen.add(validated.id);
    return validated;
  });
  return { promises };
}

export function readTimelinePromisesStore(teamId, opts = {}) {
  const file = timelinePromisesFile(teamId, opts);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { promises: [] };
    throw e;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw fail("TIMELINE_PROMISES_CORRUPT", `corrupt timeline promises store (${file}): ${e?.message ?? e}`, 500);
  }
  return validateStoreDoc(parsed, file);
}

/**
 * Live running agents in `teamId` whose `labels.part` strictly equals `"<promiseId>/<partId>"`.
 * Never guesses from titles. No match returns [].
 */
export function computePartWorking(agents, teamId, promiseId, partId) {
  if (!Array.isArray(agents) || !agents.length) return [];
  const wantTeam = String(teamId ?? "").trim().toLowerCase();
  const wantPart = `${promiseId}/${partId}`;
  const out = [];
  for (const a of agents) {
    if (!a || !isLiveAgent(a)) continue;
    const status = String(a.status ?? "").trim().toLowerCase();
    if (!RUNNING.has(status)) continue;
    const labels = a.labels ?? {};
    if (String(labels.team ?? "").trim().toLowerCase() !== wantTeam) continue;
    if (typeof labels.part !== "string" || labels.part.trim() !== wantPart) continue;
    out.push({
      agentId: String(a.id),
      title: String(a.title || a.name || a.id),
    });
  }
  return out;
}

export function projectTimelinePromise(stored, teamId, agents = []) {
  return {
    id: stored.id,
    title: stored.title,
    detail: stored.detail,
    order: stored.order,
    groups: stored.groups.map((g) => ({ id: g.id, title: g.title })),
    parts: stored.parts.map((p) => {
      const pieces = p.pieces.map((pc) => ({ id: pc.id, text: pc.text, done: pc.done }));
      return {
        id: p.id,
        title: p.title,
        groupId: p.groupId,
        image: p.image,
        pieces,
        ready: pieces.length > 0 && pieces.every((pc) => pc.done === true),
        working: computePartWorking(agents, teamId, stored.id, p.id),
      };
    }),
    updatedAt: stored.updatedAt,
  };
}

export function listTimelinePromises(teamId, { agents = [], ...opts } = {}) {
  const { promises } = readTimelinePromisesStore(teamId, opts);
  const sorted = promises
    .map((p, idx) => ({ p, idx }))
    .sort((a, b) => (a.p.order - b.p.order) || (a.idx - b.idx))
    .map(({ p }) => projectTimelinePromise(p, teamId, agents));
  return sorted;
}

function mutateStore(teamId, opts, fn) {
  const file = timelinePromisesFile(teamId, opts);
  mkdirSync(path.dirname(file), { recursive: true });
  let result;
  try {
    updateJsonFileSync(file, (data) => {
      const doc = validateStoreDoc(data, file);
      const next = fn(doc);
      result = next.result;
      return { promises: next.promises };
    }, { fallback: { promises: [] } });
  } catch (e) {
    if (e instanceof SyntaxError) {
      throw fail("TIMELINE_PROMISES_CORRUPT", `corrupt timeline promises store (${file}): ${e.message}`, 500);
    }
    throw e;
  }
  return { file, ...result };
}

export function importTimelinePromise(teamId, rawPromise, { now = () => new Date().toISOString(), ...opts } = {}) {
  const record = validatePromiseRecord(rawPromise, { updatedAt: now() });
  return mutateStore(teamId, opts, (doc) => {
    const promises = doc.promises.slice();
    const idx = promises.findIndex((p) => p.id === record.id);
    const replaced = idx >= 0;
    if (replaced) promises[idx] = record;
    else promises.push(record);
    return { promises, result: { promise: record, replaced } };
  });
}

export function parsePromiseRef(raw, expectedParts) {
  const parts = String(raw ?? "").trim().split("/");
  if (parts.length !== expectedParts || parts.some((p) => !isValidPromiseItemId(p))) {
    const shape = expectedParts === 3 ? "<promiseId>/<partId>/<pieceId>" : "<promiseId>/<partId>";
    throw fail("INVALID_PROMISE_REF", `expected ${shape}, got "${String(raw ?? "")}"`, 400);
  }
  return parts;
}

export function setTimelinePromisePiece(teamId, promiseId, partId, pieceId, done, { now = () => new Date().toISOString(), ...opts } = {}) {
  if (typeof done !== "boolean") throw fail("INVALID_PIECE_STATE", "done must be a boolean", 400);
  return mutateStore(teamId, opts, (doc) => {
    const promises = doc.promises.slice();
    const pi = promises.findIndex((p) => p.id === promiseId);
    if (pi < 0) throw fail("PROMISE_NOT_FOUND", `promise "${promiseId}" not found for team "${teamId}"`, 404);
    const promise = promises[pi];
    const parti = promise.parts.findIndex((p) => p.id === partId);
    if (parti < 0) throw fail("PART_NOT_FOUND", `part "${partId}" not found in promise "${promiseId}"`, 404);
    const part = promise.parts[parti];
    const pci = part.pieces.findIndex((pc) => pc.id === pieceId);
    if (pci < 0) throw fail("PIECE_NOT_FOUND", `piece "${pieceId}" not found in "${promiseId}/${partId}"`, 404);
    const updatedPiece = { ...part.pieces[pci], done };
    const updatedPieces = part.pieces.slice();
    updatedPieces[pci] = updatedPiece;
    const updatedParts = promise.parts.slice();
    updatedParts[parti] = { ...part, pieces: updatedPieces };
    const updatedPromise = { ...promise, parts: updatedParts, updatedAt: now() };
    promises[pi] = updatedPromise;
    return { promises, result: { promise: updatedPromise, part: updatedParts[parti], piece: updatedPiece } };
  });
}

export function slugifyPieceId(text, existingIds = new Set()) {
  const base = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "") || "piece";
  if (!existingIds.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!existingIds.has(candidate)) return candidate;
  }
}

export function addTimelinePromisePiece(teamId, promiseId, partId, text, { now = () => new Date().toISOString(), ...opts } = {}) {
  const cleanText = requireNonEmptyString(text, "piece text");
  return mutateStore(teamId, opts, (doc) => {
    const promises = doc.promises.slice();
    const pi = promises.findIndex((p) => p.id === promiseId);
    if (pi < 0) throw fail("PROMISE_NOT_FOUND", `promise "${promiseId}" not found for team "${teamId}"`, 404);
    const promise = promises[pi];
    const parti = promise.parts.findIndex((p) => p.id === partId);
    if (parti < 0) throw fail("PART_NOT_FOUND", `part "${partId}" not found in promise "${promiseId}"`, 404);
    const part = promise.parts[parti];
    const existingIds = new Set(part.pieces.map((pc) => pc.id));
    const piece = { id: slugifyPieceId(cleanText, existingIds), text: cleanText, done: false };
    const updatedParts = promise.parts.slice();
    updatedParts[parti] = { ...part, pieces: [...part.pieces, piece] };
    const updatedPromise = { ...promise, parts: updatedParts, updatedAt: now() };
    promises[pi] = updatedPromise;
    return { promises, result: { promise: updatedPromise, part: updatedParts[parti], piece } };
  });
}
