import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomic } from "./brief-write.mjs";
import { withFileLockSync } from "./file-lock.mjs";
import { vibesquadHome } from "./teams-file.mjs";

export const PREFERENCE_SCHEMA_VERSION = 1;
export const PREFERENCE_MODES = Object.freeze(["auto", "ask-first", "require-owner"]);
export const PREFERENCE_SOURCES = Object.freeze(["owner", "learned", "convention"]);
export const PROTECTED_CONSTRAINT_CATEGORIES = Object.freeze(["authority", "credential-protection", "safety"]);

const protectedEntry = entry => entry?.protected === true || PROTECTED_CONSTRAINT_CATEGORIES.includes(entry?.category);
const rank = entry => PREFERENCE_MODES.indexOf(entry.mode);
const find = (doc, key) => doc.preferences.find(entry => entry.key === key);

function fail(message, code = "PREFERENCE_INVALID", status = 400) {
  throw Object.assign(new Error(message), { code, status, statusCode: status });
}

function unreadable() {
  fail("Cannot read preference store", "PREFERENCES_UNREADABLE", 409);
}

function checkKey(key) {
  if (typeof key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(key)) fail("Invalid preference key");
}

function checkInput(input) {
  checkKey(input?.key);
  if (typeof input.category !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(input.category)) fail("Invalid preference category");
  if (input.protected !== undefined && typeof input.protected !== "boolean") fail("Invalid protected flag");
}

function checkValue(value) {
  let valid = false;
  try {
    const json = JSON.stringify(value);
    valid = !Array.isArray(value) && json !== undefined && Buffer.byteLength(json) <= 16384 &&
      isDeepStrictEqual(JSON.parse(json), value);
  } catch { /* Cyclic or otherwise unrepresentable value. */ }
  if (!valid) fail("Expected a JSON primitive or plain object up to 16 KiB");
}

function checkEntry(entry) {
  checkInput(entry);
  checkValue(entry.value);
  if (!PREFERENCE_MODES.includes(entry.mode) || !PREFERENCE_SOURCES.includes(entry.source) ||
      ![entry.consecutiveCorrections, entry.consecutiveAccepts].every(n => Number.isSafeInteger(n) && n >= 0) ||
      typeof entry.updatedAt !== "string" || !Number.isFinite(Date.parse(entry.updatedAt))) fail("Invalid preference entry");
  if (protectedEntry(entry)) entry.protected = true;
}

function location(scope, teamId, baseDir) {
  if (!["studio", "project"].includes(scope)) fail("Invalid preference scope");
  if (scope === "project" || teamId !== undefined) {
    if (typeof teamId !== "string" || teamId.includes("..") || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(teamId)) fail("Invalid team id");
  }
  const dir = join(baseDir, "preferences");
  return scope === "studio" ? join(dir, "studio.json") : join(dir, "projects", teamId + ".json");
}

function checkPath(baseDir, file) {
  for (const path of [baseDir, join(baseDir, "preferences"), dirname(file), file]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !(path === file ? stat.isFile() : stat.isDirectory())) unreadable();
  }
}

function empty(scope, teamId) {
  return { schemaVersion: PREFERENCE_SCHEMA_VERSION, scope, ...(scope === "studio" ? {} : { teamId }), updatedAt: "", preferences: [] };
}

export function readPreferences(scope, teamId, baseDir = vibesquadHome()) {
  const file = location(scope, teamId, baseDir);
  try {
    checkPath(baseDir, file);
    const doc = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (doc.schemaVersion !== PREFERENCE_SCHEMA_VERSION || doc.scope !== scope ||
        doc.teamId !== (scope === "studio" ? undefined : teamId) || !Array.isArray(doc.preferences) ||
        typeof doc.updatedAt !== "string" || !Number.isFinite(Date.parse(doc.updatedAt))) unreadable();
    const seen = new Set();
    for (const entry of doc.preferences) {
      checkEntry(entry);
      if (seen.has(entry.key)) unreadable();
      seen.add(entry.key);
    }
    return doc;
  } catch (error) {
    if (error.code === "ENOENT") return empty(scope, teamId);
    return { ...empty(scope, teamId), unreadable: true, error: "Cannot read preference store" };
  }
}

function load(scope, teamId, baseDir) {
  const doc = readPreferences(scope, teamId, baseDir);
  if (doc.unreadable) unreadable();
  return doc;
}

// Apply the same ordering to writes and reads. Changing the value type must
// never discard an enabled restriction or remove a numeric cap.
function floor(entry, previous) {
  if (!protectedEntry(entry) && !protectedEntry(previous)) return entry;
  const result = { ...entry, protected: true };
  if (!previous) return result;
  if (protectedEntry(previous)) result.category = previous.category;
  if (rank(previous) > rank(entry)) result.mode = previous.mode;
  if (previous.value === true) result.value = true;
  if (typeof previous.value === "number" && previous.value >= 0 &&
      (typeof entry.value !== "number" || entry.value < 0 || entry.value > previous.value)) result.value = previous.value;
  return result;
}

function enforce(entry, ...constraints) {
  // Either scope may have introduced protection after the other was written.
  if (!protectedEntry(entry) && !constraints.some(protectedEntry)) return entry;
  let strict = { ...entry, protected: true };
  for (const previous of constraints) {
    strict = floor(strict, previous);
    if (strict.mode !== entry.mode || strict.value !== entry.value || entry.protected === false) {
      fail("Cannot weaken a protected preference", "CONSTRAINT_NON_WEAKENING", 403);
    }
  }
  return strict;
}

// One lock covers both scopes so a project edit cannot race a studio change
// or slip between the promotion conflict scan and the atomic replacement.
function write(scope, teamId, actor, baseDir, edit) {
  if (actor?.kind !== "owner") fail("Only the owner may change preferences", "PREFERENCE_OWNER_ONLY", 403);
  const file = location(scope, teamId, baseDir);
  const lockPath = join(baseDir, "preferences", "store");
  checkPath(baseDir, file);
  checkPath(baseDir, lockPath + ".lock");
  return withFileLockSync(lockPath, lock => {
    const studio = load("studio", undefined, baseDir);
    const doc = scope === "studio" ? studio : load("project", teamId, baseDir);
    const entry = edit(doc, studio);
    entry.updatedAt = doc.updatedAt = new Date().toISOString();
    checkEntry(entry);
    const index = doc.preferences.findIndex(item => item.key === entry.key);
    if (index < 0) doc.preferences.push(entry);
    else doc.preferences[index] = entry;
    checkPath(baseDir, file);
    mkdirSync(dirname(file), { recursive: true });
    lock.assertOwned();
    writeFileAtomic(file, JSON.stringify(doc, null, 2) + "\n");
    return { ok: true, preference: entry };
  });
}

export function setPreference(scope, input, actor, teamId, baseDir = vibesquadHome()) {
  return write(scope, teamId, actor, baseDir, (doc, studio) => {
    checkInput(input);
    checkValue(input.value);
    const previous = find(doc, input.key);
    const inherited = scope === "project" ? find(studio, input.key) : undefined;
    const entry = {
      key: input.key, category: input.category, value: input.value,
      mode: input.mode === undefined ? (previous ?? inherited)?.mode ?? "auto" : input.mode,
      source: input.source === undefined ? "owner" : input.source,
      ...(input.protected === undefined ? {} : { protected: input.protected }),
      consecutiveCorrections: 0, consecutiveAccepts: 0,
    };
    if (!PREFERENCE_MODES.includes(entry.mode)) fail("Invalid preference mode");
    return enforce(entry, previous, inherited);
  });
}

export function recordPreferenceFeedback(teamId, input, actor, baseDir = vibesquadHome()) {
  return write("project", teamId, actor, baseDir, (doc, studio) => {
    checkInput(input);
    if (!["correction", "accept"].includes(input.outcome)) fail("Invalid feedback outcome");
    if (input.value !== undefined) checkValue(input.value);
    const inherited = find(studio, input.key);
    const local = find(doc, input.key);
    const entry = local ? floor(local, inherited) : {
      key: input.key, category: input.category, value: null, mode: "auto", source: "convention",
      ...inherited, consecutiveCorrections: 0, consecutiveAccepts: 0,
    };
    if (entry.category !== input.category) fail("Feedback category does not match preference");
    const next = { ...entry };
    if (input.value !== undefined && entry.source !== "owner") next.value = input.value;
    if (input.outcome === "correction") {
      next.consecutiveCorrections++;
      next.consecutiveAccepts = 0;
      if (next.consecutiveCorrections >= 2 && next.source !== "owner" &&
          !(protectedEntry(next) && next.mode === "require-owner")) {
        next.mode = "ask-first";
        next.source = "learned";
      }
    } else {
      next.consecutiveAccepts++;
      next.consecutiveCorrections = 0;
      if (next.source === "learned" && next.consecutiveAccepts >= 3 && !protectedEntry(next)) next.mode = "auto";
    }
    return enforce(next, entry);
  });
}

export function resolveEffectivePreferences(teamId, baseDir = vibesquadHome()) {
  const studio = readPreferences("studio", undefined, baseDir);
  const project = readPreferences("project", teamId, baseDir);
  if (studio.unreadable || project.unreadable) {
    return { ...empty("effective", teamId), unreadable: true, error: "Cannot read preference store" };
  }
  const merged = new Map(studio.preferences.map(entry => [entry.key, entry]));
  for (const entry of project.preferences) merged.set(entry.key, floor(entry, merged.get(entry.key)));
  return {
    ...empty("effective", teamId), preferences: [...merged.values()],
    updatedAt: studio.updatedAt > project.updatedAt ? studio.updatedAt : project.updatedAt,
  };
}

export function promotePreferenceToStudio(teamId, key, opts, actor, baseDir = vibesquadHome()) {
  return write("studio", teamId, actor, baseDir, studio => {
    checkKey(key);
    const local = find(load("project", teamId, baseDir), key);
    if (!local) fail("Project preference not found", "PREFERENCE_NOT_FOUND", 404);
    const entry = enforce(local, find(studio, key));
    const conflicts = [];
    for (const name of readdirSync(join(baseDir, "preferences", "projects")).sort()) {
      if (!name.endsWith(".json") || name === teamId + ".json") continue;
      const otherTeam = name.slice(0, -5);
      const other = find(load("project", otherTeam, baseDir), key);
      if (other && (other.mode !== entry.mode || !isDeepStrictEqual(other.value, entry.value))) {
        conflicts.push({ teamId: otherTeam, mode: other.mode, value: other.value });
      }
    }
    if (conflicts.length && opts?.force !== true) {
      throw Object.assign(new Error("Conflicting project preferences"), {
        status: 409, statusCode: 409, code: "PREFERENCE_PROMOTION_CONFLICT", conflicts,
      });
    }
    return entry;
  });
}
