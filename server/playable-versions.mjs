import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileAtomic } from "./brief-write.mjs";
import { updateJsonFile, withFileLock } from "./file-lock.mjs";
import { fail, isPlainObject, isValidEvidenceId, isValidObjectRef, storePath } from "./playable-store.mjs";

export { isValidProjectSlug } from "./playable-store.mjs";

export function isValidVersionId(id) {
  return typeof id === "string" && /^pv_[a-z0-9_-]{6,32}$/.test(id);
}

export function isValidCommit(commit) {
  return typeof commit === "string" && /^[0-9a-fA-F]{7,40}$/.test(commit);
}

function emptyPark() {
  return { active: false, parkedAt: null, resumedAt: null, protectedVersionIds: [] };
}

function emptyStore(project) {
  return {
    schemaVersion: 1, project, versions: [],
    session: {
      pinnedVersionId: null, pinnedAt: null, pinnedTryOpId: null, pinnedTryKey: null, lastPlayedVersionId: null, lastPlayedAt: null,
      incomingVersionIds: [], reviewPosition: null, contextRefs: [], parked: emptyPark(),
    },
  };
}

function checkStore(store, project) {
  if (store?.schemaVersion !== 1 || store.project !== project || !Array.isArray(store.versions)
    || !Array.isArray(store.session?.incomingVersionIds)) {
    fail("INVALID_STORE", "Invalid playable versions store");
  }
  store.session.reviewPosition ??= null;
  store.session.pinnedTryOpId ??= null;
  store.session.pinnedTryKey ??= null;
  store.session.contextRefs ??= [];
  store.session.parked ??= emptyPark();
  return store;
}

// Atomic replacement lets readers take a snapshot without creating a lock or file.
function readStore(project, opts) {
  const file = storePath(project, "versions", opts);
  try {
    return checkStore(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")), project);
  } catch (error) {
    if (error.code === "ENOENT") return emptyStore(project);
    throw error;
  }
}

async function changeStore(project, opts, mutate, heldLock = null) {
  let result;
  const file = storePath(project, "versions", opts);
  if (heldLock) {
    let raw = null;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const store = checkStore(raw === null ? emptyStore(project) : JSON.parse(raw.replace(/^\uFEFF/, "")), project);
    result = mutate(store);
    heldLock.assertOwned();
    writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
    return result;
  }
  await updateJsonFile(file, (store) => {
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
  session.previousPinnedVersionId = next
    ? (previous && findVersion(store, previous)?.status === "ready" ? previous : null)
    : null;
  session.pinnedVersionId = next;
  session.pinnedAt = next ? now : null;
  session.pinnedTryOpId = null;
  session.pinnedTryKey = null;
  // Unpinning or selecting a version outside the queue acknowledges no pending builds.
  const index = session.incomingVersionIds.indexOf(next);
  if (index !== -1) session.incomingVersionIds.splice(0, index + 1);
  return session;
}

export function pinJudgingSession(project, versionId, opts) {
  return changeStore(project, opts, store => setPin(store, readyVersion(store, versionId).versionId));
}

export function updateVersionLaunch(project, versionId, { runnablePath, launchScript, meta } = {}, opts) {
  return changeStore(project, opts, (store) => {
    const version = findVersion(store, versionId);
    if (!version) return null;
    if (runnablePath !== undefined) version.runnablePath = runnablePath;
    if (launchScript !== undefined) version.launchScript = launchScript;
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      version.meta = { ...(version.meta ?? {}), ...meta };
    }
    // Restarting a stopped preview deliberately reactivates its persistent pin.
    version.status = "ready";
    const { session } = store;
    if (session.pinnedVersionId && session.pinnedVersionId !== versionId && !session.incomingVersionIds.includes(versionId)) {
      session.incomingVersionIds.push(versionId);
    }
    return structuredClone(version);
  });
}

/** Make a stopped preview unselectable without deleting its persistent version history. */
export function pruneVersion(project, versionId, opts, heldLock = null) {
  return changeStore(project, opts, (store) => {
    const version = findVersion(store, versionId);
    if (!version) return null;
    version.status = "pruned";
    if (store.session.previousPinnedVersionId === versionId) {
      store.session.previousPinnedVersionId = null;
    }
    store.session.incomingVersionIds = store.session.incomingVersionIds.filter(id => id !== versionId);
    return structuredClone(version);
  }, heldLock);
}

/** Undo a registration whose preview failed before its running state could be committed. */
export function rollbackVersionRegistration(project, versionId, opts) {
  return changeStore(project, opts, (store) => {
    const index = store.versions.findIndex(v => v.versionId === versionId);
    if (index === -1) return { versionId, removed: false };
    const version = store.versions[index];
    const { session } = store;
    const referenced = version.lastPlayedAt || version.protectedBy.length > 0
      || session.pinnedVersionId === versionId || session.lastPlayedVersionId === versionId;
    if (referenced) {
      version.status = "pruned";
      if (session.pinnedVersionId === versionId) {
        const previous = session.previousPinnedVersionId;
        const fallback = previous && previous !== versionId ? findVersion(store, previous) : null;
        session.pinnedVersionId = fallback?.status === "ready" ? fallback.versionId : null;
        session.pinnedAt = session.pinnedVersionId ? new Date().toISOString() : null;
        session.pinnedTryOpId = null;
        session.pinnedTryKey = null;
        session.previousPinnedVersionId = null;
      }
      if (session.lastPlayedVersionId === versionId) {
        session.lastPlayedVersionId = null;
        session.lastPlayedAt = null;
      }
    } else {
      store.versions.splice(index, 1);
    }
    session.incomingVersionIds = session.incomingVersionIds.filter(id => id !== versionId);
    return { versionId, removed: !referenced };
  });
}

export function pinJudgingSessionGuarded(project, versionId, { guard, wrap, tryOpId, tryKey, ...opts } = {}) {
  const file = storePath(project, "versions", opts);
  return withFileLock(file, async (lock) => {
    const run = async () => {
      let raw = null;
      try {
        raw = readFileSync(file, "utf8");
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
      }
      const store = checkStore(
        raw === null ? emptyStore(project) : JSON.parse(raw.replace(/^\uFEFF/, "")),
        project,
      );
      const version = readyVersion(store, versionId);
      if (typeof guard === "function") await guard(structuredClone(version));
      const cleanTryOpId = typeof tryOpId === "string" && tryOpId.trim() ? tryOpId.trim() : null;
      const cleanTryKey = typeof tryKey === "string" && tryKey.trim() ? tryKey.trim() : null;
      const newTryOpId = cleanTryOpId ?? `try_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
      const currentPinned = store.session.pinnedVersionId ?? null;
      const currentReadyPinned = currentPinned && findVersion(store, currentPinned)?.status === "ready"
        ? currentPinned
        : null;
      let previousPinnedVersionId;
      let session;
      if (currentPinned === version.versionId) {
        if (store.session.pinnedTryOpId) {
          const rawPreserved = store.session.previousPinnedVersionId ?? null;
          const preserved = rawPreserved && findVersion(store, rawPreserved)?.status === "ready"
            ? rawPreserved
            : null;
          previousPinnedVersionId = preserved === version.versionId
            ? version.versionId
            : (preserved ?? null);
          const sameRetry = Boolean(cleanTryKey && store.session.pinnedTryKey === cleanTryKey);
          if (!sameRetry) {
            store.session.pinnedTryOpId = newTryOpId;
            store.session.pinnedTryKey = cleanTryKey;
            lock.assertOwned();
            writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
          } else if (cleanTryOpId) {
            store.session.pinnedTryOpId = cleanTryOpId;
            lock.assertOwned();
            writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
          }
        } else {
          // New Try on an already-selected ordinary pin must not inherit the ordinary pin's undo target.
          previousPinnedVersionId = currentPinned;
          store.session.previousPinnedVersionId = currentPinned;
          store.session.pinnedTryOpId = cleanTryOpId ?? newTryOpId;
          store.session.pinnedTryKey = cleanTryKey;
          lock.assertOwned();
          writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
        }
        session = store.session;
      } else {
        previousPinnedVersionId = currentReadyPinned;
        session = setPin(store, version.versionId);
        session.pinnedTryOpId = newTryOpId;
        session.pinnedTryKey = cleanTryKey;
        lock.assertOwned();
        writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
      }
      return { session, previousPinnedVersionId, version, tryOpId: session.pinnedTryOpId };
    };
    return typeof wrap === "function" ? await wrap(run) : await run();
  });
}

export function restoreJudgingPinIfMatch(
  project,
  { previousVersionId = null, expectedVersionId = null, expectedTryOpId = null, matchVersion, guard } = {},
  opts,
) {
  return changeStore(project, opts, (store) => {
    const currentPinned = store.session.pinnedVersionId ?? null;
    const cleanTryOpId = typeof expectedTryOpId === "string" && expectedTryOpId.trim() ? expectedTryOpId.trim() : null;
    let matchesTryPin = false;
    if (cleanTryOpId) {
      matchesTryPin = Boolean(
        currentPinned
        && (!expectedVersionId || currentPinned === expectedVersionId)
        && store.session.pinnedTryOpId === cleanTryOpId,
      );
    } else if (expectedVersionId) {
      matchesTryPin = currentPinned === expectedVersionId;
    } else if (currentPinned) {
      const currentVer = findVersion(store, currentPinned);
      matchesTryPin = Boolean(currentVer && typeof matchVersion === "function" && matchVersion(structuredClone(currentVer)));
    }
    if (matchesTryPin && typeof guard === "function" && !guard(structuredClone(store.session))) {
      matchesTryPin = false;
    }
    if (!matchesTryPin) {
      return { session: store.session, pinRestored: false, restoredVersionId: null };
    }
    const storedPrev = store.session.previousPinnedVersionId ?? null;
    let cleanPrevious = typeof previousVersionId === "string" && previousVersionId.trim()
      ? previousVersionId.trim()
      : storedPrev;
    if (cleanPrevious && cleanPrevious === currentPinned) {
      if (storedPrev && storedPrev !== currentPinned) {
        cleanPrevious = storedPrev;
      } else if (storedPrev !== currentPinned) {
        cleanPrevious = null;
      }
    }
    let target = null;
    if (cleanPrevious) {
      const prevVer = findVersion(store, cleanPrevious);
      if (prevVer?.status === "ready") {
        target = prevVer.versionId;
      } else if (prevVer && prevVer.status !== "pruned") {
        target = readyVersion(store, cleanPrevious).versionId;
      }
    }
    const session = setPin(store, target);
    if (target && target === currentPinned) {
      session.pinnedTryOpId = null;
      session.pinnedTryKey = null;
    }
    return { session, pinRestored: true, restoredVersionId: target };
  });
}

export function unpinJudgingSession(project, opts) {
  return changeStore(project, opts, store => setPin(store, null));
}

export function isProtectedVersion(version, session) {
  return (version.protectedBy?.length ?? 0) > 0 || version.versionId === session.pinnedVersionId
    || version.versionId === session.lastPlayedVersionId;
}

async function changeProtection(project, versionId, ref, protect, opts, onChange) {
  if (typeof ref !== "string" || !ref.trim()) fail("INVALID_REF", "Expected a non-empty protection ref");
  return changeStore(project, opts, store => {
    const version = protect ? readyVersion(store, versionId) : requireVersion(store, versionId);
    const refs = new Set(version.protectedBy);
    if (protect) {
      // Detect new ownership under this lock so evidence rollback preserves existing refs.
      if (!refs.has(ref)) onChange?.();
      refs.add(ref);
    } else {
      onChange?.();
      refs.delete(ref);
    }
    version.protectedBy = [...refs];
    return version;
  });
}

export function protectVersion(project, versionId, ref, opts, onAdded) {
  return changeProtection(project, versionId, ref, true, opts, onAdded);
}

export function unprotectVersion(project, versionId, ref, opts, beforeRelease) {
  return changeProtection(project, versionId, ref, false, opts, beforeRelease);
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

function reviewChanges({ reviewPosition, contextRefs }) {
  const changes = {};
  if (reviewPosition === null) changes.reviewPosition = null;
  else if (reviewPosition !== undefined) {
    if (!isPlainObject(reviewPosition)) fail("INVALID_REVIEW_POSITION", "Expected a review position object");
    const position = {};
    for (const [key, value] of Object.entries(reviewPosition)) {
      if (key === "updatedAt" || value === undefined) continue;
      if (!["objectRef", "promiseRef", "evidenceId", "cursor", "note"].includes(key)
        || (value !== null && (typeof value !== "string"
          || (key === "evidenceId" && !isValidEvidenceId(value))
          || (key.endsWith("Ref") && !isValidObjectRef(value))))) {
        fail("INVALID_REVIEW_POSITION", "Invalid review position field " + key);
      }
      position[key] = value;
    }
    changes.reviewPosition = position;
  }
  if (contextRefs !== undefined) {
    const refs = Array.isArray(contextRefs) ? [...new Set(contextRefs)] : null;
    if (!refs?.every(isValidObjectRef)) fail("INVALID_CONTEXT_REFS", "Expected an array of object refs");
    changes.contextRefs = refs;
  }
  return changes;
}

function applyReview(session, changes, now) {
  if (changes.reviewPosition) changes.reviewPosition.updatedAt = now;
  return Object.assign(session, changes);
}

export async function updateReviewPosition(project, input = {}, opts) {
  const changes = reviewChanges(input);
  return changeStore(project, opts, ({ session }) => applyReview(session, changes, new Date().toISOString()));
}

// The park reference and the session move together in a single versions.json replacement.
function setParkProtection({ versions, session }, targets) {
  const previous = new Set(session.parked.protectedVersionIds);
  for (const version of versions) {
    if (targets.has(version.versionId)) {
      if (!version.protectedBy.includes("session:park")) version.protectedBy.push("session:park");
    } else if (previous.has(version.versionId)) {
      version.protectedBy = version.protectedBy.filter(ref => ref !== "session:park");
    }
  }
}

export async function parkJudgingSession(project, { extraVersionIds = [], ...input } = {}, opts) {
  const changes = reviewChanges(input);
  const extras = Array.isArray(extraVersionIds) ? [...new Set(extraVersionIds)] : null;
  if (!extras?.every(isValidVersionId)) fail("INVALID_VERSION_ID", "Expected an array of versionIds");
  return changeStore(project, opts, store => {
    const { session } = store;
    const targets = new Set([session.pinnedVersionId, session.lastPlayedVersionId].filter(Boolean));
    for (const id of targets) requireVersion(store, id);
    for (const id of extras) {
      readyVersion(store, id);
      targets.add(id);
    }
    const now = new Date().toISOString();
    applyReview(session, changes, now);
    setParkProtection(store, targets);
    session.parked = { active: true, parkedAt: now, resumedAt: null, protectedVersionIds: [...targets] };
    return session;
  });
}

export function resumeJudgingSession(project, opts) {
  return changeStore(project, opts, store => {
    setParkProtection(store, new Set());
    const { pinnedVersionId, lastPlayedVersionId, reviewPosition, contextRefs, incomingVersionIds, parked } = store.session;
    parked.active = false;
    parked.resumedAt = new Date().toISOString();
    parked.protectedVersionIds = [];
    return { pinnedVersionId, lastPlayedVersionId, reviewPosition, contextRefs, incomingVersionIds, parked };
  });
}
