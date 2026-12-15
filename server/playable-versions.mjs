import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { updateJsonFile } from "./file-lock.mjs";

export function isValidVersionId(id) {
  return typeof id === "string" && /^pv_[a-z0-9_-]{6,32}$/.test(id);
}

export function isValidProjectSlug(project) {
  return typeof project === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(project)
    && !project.includes("..") && !project.endsWith(".");
}

export function isValidCommit(commit) {
  return typeof commit === "string" && /^[0-9a-fA-F]{7,40}$/.test(commit);
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function storePath(project, { homeDir, baseDir } = {}) {
  if (!isValidProjectSlug(project)) fail("INVALID_PROJECT", "Invalid project slug");
  const home = homeDir || baseDir || process.env.VIBESQUAD_HOME || path.join(homedir(), ".vibesquad");
  const base = path.resolve(home, "playable-versions");
  const dir = path.resolve(base, project);
  const file = path.join(dir, "versions.json");
  if (path.dirname(dir) !== base) fail("INVALID_PROJECT", "Project escapes playable-versions");
  for (const entry of [base, dir, file]) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fail("INVALID_STORE_PATH", "Unexpected symlink in playable-versions");
    }
  }
  return file;
}

function emptyStore(project) {
  return {
    schemaVersion: 1, project, versions: [],
    session: {
      pinnedVersionId: null, pinnedAt: null, lastPlayedVersionId: null, lastPlayedAt: null,
      incomingVersionIds: [],
    },
  };
}

function checkStore(store, project) {
  if (store?.schemaVersion !== 1 || store.project !== project || !Array.isArray(store.versions)
    || !Array.isArray(store.session?.incomingVersionIds)) {
    fail("INVALID_STORE", "Invalid playable versions store");
  }
  return store;
}

// Atomic replacement lets readers take a snapshot without creating a lock or file.
function readStore(project, opts) {
  const file = storePath(project, opts);
  try {
    return checkStore(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")), project);
  } catch (error) {
    if (error.code === "ENOENT") return emptyStore(project);
    throw error;
  }
}

async function changeStore(project, opts, mutate) {
  let result;
  await updateJsonFile(storePath(project, opts), (store) => {
    result = mutate(checkStore(store, project));
  }, { fallback: emptyStore(project) });
  return result;
}

function findVersion(store, id) {
  if (!isValidVersionId(id)) fail("INVALID_VERSION_ID", "Invalid versionId");
  return store.versions.find(v => v.versionId === id) ?? null;
}

function requireVersion(store, id) {
  const version = findVersion(store, id);
  if (!version) fail("VERSION_NOT_FOUND", "Unknown versionId");
  return version;
}

function readyVersion(store, id) {
  const version = requireVersion(store, id);
  if (version.status !== "ready") fail("VERSION_NOT_READY", "Version is " + version.status);
  return version;
}

// Keep the list and its judging queue consistent even across concurrent registrations.
export function getVersionHistory(project, opts) {
  const { versions, session } = readStore(project, opts);
  return { versions: versions.reverse(), session };
}

export function listVersions(project, opts) {
  return getVersionHistory(project, opts).versions;
}

export function getVersion(project, versionId, opts) {
  return findVersion(readStore(project, opts), versionId);
}

export function getJudgingSession(project, opts) {
  return readStore(project, opts).session;
}

export async function registerVersion(input, opts) {
  const { project, commit, kind, versionId, branch = null, label = null, runnablePath = null,
    launchScript = null, createdBy = null, meta = {} } = input ?? {};
  if (!isValidCommit(commit)) fail("INVALID_COMMIT", "Expected a 7–40 character hex commit");
  if (!["worktree", "artifact", "ref"].includes(kind)) fail("INVALID_KIND", "Invalid version kind");
  if (versionId !== undefined && !isValidVersionId(versionId)) fail("INVALID_VERSION_ID", "Invalid versionId");
  for (const field of [branch, label, runnablePath, launchScript, createdBy]) {
    if (field !== null && typeof field !== "string") fail("INVALID_FIELD", "Expected string or null");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) fail("INVALID_META", "Expected metadata object");

  return changeStore(project, opts, (store) => {
    const now = Date.now();
    let id = versionId;
    if (id === undefined) {
      do {
        id = `pv_${now.toString(36)}_${randomBytes(3).toString("hex")}`;
      } while (findVersion(store, id));
    } else if (findVersion(store, id)) {
      fail("DUPLICATE_VERSION_ID", "VersionId already registered");
    }
    const version = {
      versionId: id, project, commit: commit.toLowerCase(), branch, label, kind, runnablePath, launchScript,
      createdAt: new Date(now).toISOString(), createdBy, protectedBy: [], lastPlayedAt: null, status: "ready", meta,
    };
    store.versions.push(version);
    const session = store.session;
    if (session.pinnedVersionId && !session.incomingVersionIds.includes(id)) session.incomingVersionIds.push(id);
    return version;
  });
}

function recordPlayed(session, version, now) {
  version.lastPlayedAt = now;
  session.lastPlayedVersionId = version.versionId;
  session.lastPlayedAt = now;
  return session;
}

export function markVersionPlayed(project, versionId, opts) {
  return changeStore(project, opts, store => recordPlayed(store.session, readyVersion(store, versionId), new Date().toISOString()));
}

function setPin(store, next) {
  const { session } = store;
  const previous = session.pinnedVersionId;
  if (previous === next) return session;
  const now = new Date().toISOString();
  // A build that went missing during judging must still be possible to leave.
  if (previous) recordPlayed(session, requireVersion(store, previous), now);
  session.pinnedVersionId = next;
  session.pinnedAt = next ? now : null;
  // Unpinning or selecting a version outside the queue acknowledges no pending builds.
  const index = session.incomingVersionIds.indexOf(next);
  if (index !== -1) session.incomingVersionIds.splice(0, index + 1);
  return session;
}

export function pinJudgingSession(project, versionId, opts) {
  return changeStore(project, opts, store => setPin(store, readyVersion(store, versionId).versionId));
}

export function unpinJudgingSession(project, opts) {
  return changeStore(project, opts, store => setPin(store, null));
}

export function isProtectedVersion(version, session) {
  return (version.protectedBy?.length ?? 0) > 0 || version.versionId === session.pinnedVersionId
    || version.versionId === session.lastPlayedVersionId;
}

async function changeProtection(project, versionId, ref, protect, opts) {
  if (typeof ref !== "string" || !ref.trim()) fail("INVALID_REF", "Expected a non-empty protection ref");
  return changeStore(project, opts, store => {
    const version = protect ? readyVersion(store, versionId) : requireVersion(store, versionId);
    const refs = new Set(version.protectedBy);
    if (protect) refs.add(ref);
    else refs.delete(ref);
    version.protectedBy = [...refs];
    return version;
  });
}

export function protectVersion(project, versionId, ref, opts) {
  return changeProtection(project, versionId, ref, true, opts);
}

export function unprotectVersion(project, versionId, ref, opts) {
  return changeProtection(project, versionId, ref, false, opts);
}

export async function pruneVersions(project, { keepUnprotected = 10, apply = false } = {}, opts) {
  if (!Number.isInteger(keepUnprotected) || keepUnprotected < 0) {
    fail("INVALID_KEEP", "keepUnprotected must be a non-negative integer");
  }
  if (typeof apply !== "boolean") fail("INVALID_APPLY", "apply must be a boolean");

  function prune({ versions, session }) {
    const pruned = [], keptProtected = [], keptUnprotected = [];
    // Append order under the lock breaks ties even for same-millisecond registrations.
    for (let i = versions.length - 1; i >= 0; i--) {
      const version = versions[i];
      if (isProtectedVersion(version, session)) keptProtected.push(version.versionId);
      else if (version.status === "ready") {
        if (keptUnprotected.length < keepUnprotected) keptUnprotected.push(version.versionId);
        else {
          pruned.push(version.versionId);
          if (apply) version.status = "pruned";
        }
      }
    }
    if (apply && pruned.length) {
      const removed = new Set(pruned);
      session.incomingVersionIds = session.incomingVersionIds.filter(id => !removed.has(id));
    }
    return { applied: apply, keepUnprotected, pruned, keptUnprotected, keptProtected };
  }

  return apply ? changeStore(project, opts, prune) : prune(readStore(project, opts));
}
