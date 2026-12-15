import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { withFileLock } from "./file-lock.mjs";
import {
  getVersion, isValidProjectSlug, isValidVersionId, protectVersion, unprotectVersion,
} from "./playable-versions.mjs";

const kinds = ["keep", "prefer", "protect"];
const statuses = ["active", "superseded", "revoked"];

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

export function isValidJudgmentId(id) {
  return typeof id === "string" && /^jdg_[a-z0-9_-]{6,32}$/.test(id);
}

export function parseObjectRef(ref) {
  if (typeof ref !== "string") return null;
  const split = ref.indexOf(":");
  if (split < 1) return null;
  const kind = ref.slice(0, split);
  const id = ref.slice(split + 1);
  if (!/^[a-z][a-z0-9-]*$/.test(kind) || !id.trim() || /[\r\n]/.test(id)) return null;
  return { kind, id };
}

export function isValidObjectRef(ref) {
  return parseObjectRef(ref) !== null;
}

function storeOptions({ homeDir, baseDir } = {}) {
  const home = homeDir || baseDir || process.env.VIBESQUAD_HOME || path.join(homedir(), ".vibesquad");
  return { homeDir: path.resolve(home) };
}

function storePath(project, { homeDir }) {
  if (!isValidProjectSlug(project)) fail("INVALID_PROJECT", "Invalid project slug");
  const base = path.resolve(homeDir, "playable-versions");
  const dir = path.resolve(base, project);
  const file = path.join(dir, "judgments.json");
  if (path.dirname(dir) !== base) fail("INVALID_PROJECT", "Project escapes playable-versions");
  for (const entry of [base, dir, file]) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fail("INVALID_STORE_PATH", "Unexpected symlink in playable-versions");
    }
  }
  return file;
}

function readStore(project, opts) {
  const file = storePath(project, opts);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { schemaVersion: 1, project, judgments: [] };
    throw error;
  }
  const store = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (store?.schemaVersion !== 1 || store.project !== project || !Array.isArray(store.judgments)
    || !store.judgments.every(j => j?.project === project && isValidJudgmentId(j.judgmentId)
      && isValidObjectRef(j.objectRef) && isValidVersionId(j.versionId) && kinds.includes(j.kind)
      && statuses.includes(j.status) && ["local", "broad"].includes(j.scope))) {
    fail("INVALID_STORE", "Invalid judgments store");
  }
  return store;
}

// All version operations run inside this outer lock. Keep it through post-commit
// reference cleanup so another judgment writer cannot interleave the two stores.
function changeStore(project, options, mutate) {
  // A caller can change its options while a lock is contended. Pin both stores to one root.
  const opts = storeOptions(options);
  const file = storePath(project, opts);
  return withFileLock(file, lock => {
    const store = readStore(project, opts);
    function commit() {
      const data = JSON.stringify(store, null, 2) + "\n";
      const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
      try {
        writeFileSync(tmp, data, { flag: "wx" });
        lock.assertOwned();
        renameSync(tmp, file);
      } catch (error) {
        if (error.code !== "EEXIST") rmSync(tmp, { force: true });
        throw error;
      }
    }
    return mutate(store.judgments, commit, opts);
  });
}

function checkTarget(objectRef, versionId, kind) {
  if (!isValidObjectRef(objectRef)) fail("INVALID_OBJECT_REF", "Invalid objectRef");
  if (!isValidVersionId(versionId)) fail("INVALID_VERSION_ID", "Invalid versionId");
  if (!kinds.includes(kind)) fail("INVALID_KIND", "Invalid judgment kind");
}

function findJudgment(judgments, id) {
  if (!isValidJudgmentId(id)) fail("INVALID_JUDGMENT_ID", "Invalid judgmentId");
  return judgments.find(j => j.judgmentId === id) ?? null;
}

function requireActive(judgments, id) {
  const judgment = findJudgment(judgments, id);
  if (!judgment) fail("JUDGMENT_NOT_FOUND", "Unknown judgmentId");
  if (judgment.status !== "active") fail("JUDGMENT_NOT_ACTIVE", "Judgment is " + judgment.status);
  return judgment;
}

async function releaseProtection(project, judgment, opts) {
  try {
    await unprotectVersion(project, judgment.versionId, "judgment:" + judgment.judgmentId, opts);
  } catch (error) {
    if (error.code !== "VERSION_NOT_FOUND") throw error;
  }
}

export async function recordJudgment(input, options) {
  const { project, objectRef, versionId, kind, scope = "local", note = null,
    preferredOver = [], createdBy = null, meta = {} } = input ?? {};
  checkTarget(objectRef, versionId, kind);
  if (scope !== "local") fail("INVALID_SCOPE", "New judgments must be local");
  const preferences = Array.isArray(preferredOver) ? [...preferredOver] : null;
  if (!preferences?.every(isValidVersionId)) {
    fail("INVALID_PREFERRED_OVER", "Expected an array of versionIds");
  }
  for (const field of [note, createdBy]) {
    if (field !== null && typeof field !== "string") fail("INVALID_FIELD", "Expected string or null");
  }
  if (!meta || typeof meta !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(meta))) {
    fail("INVALID_META", "Expected a plain metadata object");
  }

  return changeStore(project, options, async (judgments, commit, opts) => {
    const version = getVersion(project, versionId, opts);
    if (!version) fail("VERSION_NOT_FOUND", "Unknown versionId");
    if (version.status !== "ready") fail("VERSION_NOT_READY", "Version is " + version.status);

    const now = Date.now();
    let judgmentId;
    do {
      judgmentId = `jdg_${now.toString(36)}_${randomBytes(3).toString("hex")}`;
    } while (findJudgment(judgments, judgmentId));
    const judgment = {
      judgmentId, project, objectRef, versionId, kind, scope, status: "active", note, preferredOver: preferences,
      createdAt: new Date(now).toISOString(), createdBy, supersededBy: null, revokedAt: null, meta,
    };
    const prior = judgments.filter(j => j.objectRef === objectRef && j.kind === kind && j.status === "active");
    for (const old of prior) {
      old.status = "superseded";
      old.supersededBy = judgmentId;
    }
    judgments.push(judgment);

    // Overlap protections across the rename, even when both point to the same version.
    if (kind === "protect") await protectVersion(project, versionId, "judgment:" + judgmentId, opts);
    try {
      commit();
    } catch (error) {
      if (kind === "protect") await releaseProtection(project, judgment, opts).catch(() => {});
      throw error;
    }
    if (kind === "protect") {
      for (const old of prior) await releaseProtection(project, old, opts);
    }
    return judgment;
  });
}

export async function revokeJudgment(project, judgmentId, options) {
  return changeStore(project, options, async (judgments, commit, opts) => {
    const judgment = requireActive(judgments, judgmentId);
    judgment.status = "revoked";
    judgment.revokedAt = new Date().toISOString();
    commit();
    if (judgment.kind === "protect") await releaseProtection(project, judgment, opts);
    return judgment;
  });
}

export async function setJudgmentScope(project, judgmentId, scope, opts) {
  if (scope !== "local" && scope !== "broad") fail("INVALID_SCOPE", "Invalid judgment scope");
  return changeStore(project, opts, (judgments, commit) => {
    const judgment = requireActive(judgments, judgmentId);
    judgment.scope = scope;
    commit();
    return judgment;
  });
}

export function broadenJudgmentScope(project, judgmentId, opts) {
  return setJudgmentScope(project, judgmentId, "broad", opts);
}

export function listJudgments(project, filters = {}, opts) {
  const { objectRef, versionId, kind, status } = filters;
  if (objectRef !== undefined && !isValidObjectRef(objectRef)) fail("INVALID_OBJECT_REF", "Invalid objectRef");
  if (versionId !== undefined && !isValidVersionId(versionId)) fail("INVALID_VERSION_ID", "Invalid versionId");
  if (kind !== undefined && !kinds.includes(kind)) fail("INVALID_KIND", "Invalid judgment kind");
  if (status !== undefined && !statuses.includes(status)) fail("INVALID_STATUS", "Invalid judgment status");
  return readStore(project, storeOptions(opts)).judgments.filter(j =>
    (objectRef === undefined || j.objectRef === objectRef) &&
    (versionId === undefined || j.versionId === versionId) &&
    (kind === undefined || j.kind === kind) &&
    (status === undefined || j.status === status)
  ).reverse();
}

export function getJudgment(project, judgmentId, opts) {
  return findJudgment(readStore(project, storeOptions(opts)).judgments, judgmentId);
}

export function getObjectJudgmentSummary(project, objectRef, opts) {
  if (!isValidObjectRef(objectRef)) fail("INVALID_OBJECT_REF", "Invalid objectRef");
  const history = listJudgments(project, { objectRef }, opts);
  const active = { keep: null, prefer: null, protect: null };
  for (const judgment of history) {
    if (judgment.status === "active") active[judgment.kind] ??= judgment;
  }
  return { objectRef, active, history };
}
