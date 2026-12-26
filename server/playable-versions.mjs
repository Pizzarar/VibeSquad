import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./brief-write.mjs";
import { currentHeldLock, updateJsonFile, withFileLock } from "./file-lock.mjs";
import { resolveManagedScratchRoot, resolveManagedWorktreeRoot } from "./scratch-paths.mjs";
import { fail, isPlainObject, isValidEvidenceId, isValidObjectRef, storePath } from "./playable-store.mjs";

export { isValidProjectSlug } from "./playable-store.mjs";

export function isValidVersionId(id) {
  return typeof id === "string" && /^pv_[a-z0-9_-]{6,32}$/.test(id);
}

export function isValidCommit(commit) {
  // SHA-1 ids/prefixes (7-40 hex) or a full SHA-256 object id (64 hex).
  return typeof commit === "string" && /^(?:[0-9a-fA-F]{7,40}|[0-9a-fA-F]{64})$/.test(commit);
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

/** C1 H4: roots an artifact may be hashed under (managed scratch + worktree sanctuary); opts.artifactRoots overrides. */
export function defaultArtifactRoots() {
  return [resolveManagedScratchRoot(), resolveManagedWorktreeRoot()];
}

/** Review M1: the roots one Squad's artifacts may be hashed under: `<base>/<project>` for each managed base (scratch + worktree
 * sanctuary, or `bases`). Squad ids compare case-insensitively (bindAgentTeam), so every case variant of the project folder
 * counts; another Squad's folder never does. A missing base allows nothing.
 * Review H1 (rn-65c21398d0f3): the folder name alone is not trusted. Each base is native-realpath'd, and a Squad root counts
 * only if it is a real directory (lstat: not a symlink) whose realpath is a direct child of the base's realpath. Returned
 * roots are those realpaths, so a symlinked Squad folder can never redirect hashing to another Squad or outside the base. */
export function squadArtifactRoots(project, bases = defaultArtifactRoots()) {
  if (typeof project !== "string" || !project || /[\\/]/.test(project) || project === "." || project.includes("..")) return [];
  const want = project.toLowerCase();
  const out = [];
  for (const base of Array.isArray(bases) ? bases : []) {
    if (typeof base !== "string" || !path.isAbsolute(base)) continue;
    let realBase;
    let names = [];
    try { realBase = realpathSync.native(base); names = readdirSync(realBase); } catch { continue; }
    for (const name of names) {
      if (name.toLowerCase() !== want) continue;
      const cand = path.join(realBase, name);
      try {
        const st = lstatSync(cand);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const real = realpathSync.native(cand);
        if (path.dirname(real) !== realBase || !sameNode(lstatSync(real), st)) continue;
        if (!out.includes(real)) out.push(real);
      } catch { /* vanished or unreadable: allows nothing */ }
    }
  }
  return out;
}

const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
// Review H1: domain-separated, length-prefixed digest input. A file and a directory never share a preimage, and no entry
// boundary is ambiguous (every variable field carries its 8-byte big-endian length).
const ARTIFACT_TAG = "vs-artifact-v1\0";
const frame = (h, data) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(buf.length));
  h.update(len);
  h.update(buf);
};
const sha256 = (buf) => createHash("sha256").update(buf).digest();
const inside = (root, p) => {
  const rel = path.relative(root, p);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
};
const sameNode = (a, b) => a.dev === b.dev && a.ino === b.ino;

// Read a regular file without following a link: O_NOFOLLOW where the OS has it, and the opened fd must be the lstat'd node.
function readNoFollow(abs, expect) {
  const fd = openSync(abs, fsConstants.O_RDONLY | NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !sameNode(st, expect)) throw new Error("artifact entry changed during hashing");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** C1: SHA-256 of a built artifact: a file's bytes, or a directory tree (sorted relative paths, file bytes and symlink targets,
 * symlinks never followed). H4: the target must be an absolute path whose real location sits under one of `roots` (each
 * realpath'd); the target itself may not be a symlink; every directory is re-checked to be its own real path before it is
 * listed, and files are opened no-follow and matched to their lstat node. null when missing, unreadable, or outside the roots.
 * Review H2 (Hub49, carded as hardening): after the walk the root and target realpaths are re-verified and every visited
 * directory must have sat inside the root; any change fails closed (null).
 * Residual: Node has no openat/fd-relative traversal, so an ancestor swapped and swapped back between two checks can still
 * race a path-based walk. Accepted for the local single-user threat model; `onDirDone(dir)` is a test seam only. */
export function hashArtifact(target, { roots = defaultArtifactRoots(), onDirDone = null } = {}) {
  if (typeof target !== "string" || !target || !path.isAbsolute(target)) return null;
  try {
    const realRoots = [];
    for (const r of Array.isArray(roots) ? roots : []) {
      if (typeof r !== "string" || !path.isAbsolute(r)) continue;
      try { realRoots.push(realpathSync.native(r)); } catch { /* a missing root allows nothing */ }
    }
    const lexical = path.resolve(target);
    const top = lstatSync(lexical);
    if (top.isSymbolicLink()) return null;
    const real = realpathSync.native(lexical);
    const root = realRoots.find(r => inside(r, real) && real !== r);
    if (!root) return null;
    if (!sameNode(lstatSync(real), top)) return null;
    if (top.isFile()) {
      const fh = createHash("sha256").update(`${ARTIFACT_TAG}file\0`);
      frame(fh, readNoFollow(real, top));
      return fh.digest("hex");
    }
    if (!top.isDirectory()) return null;
    const h = createHash("sha256").update(`${ARTIFACT_TAG}dir\0`);
    // Each entry: a one-byte type, then the framed relative path, then (link/file) the framed target or content digest.
    const entry = (type, rel, payload = null) => { h.update(type); frame(h, rel); if (payload !== null) frame(h, payload); };
    // Review H2 (rn-65c21398d0f3): names are raw bytes (readdir as Buffers) and children are opened by Buffer path, so two
    // non-UTF-8 names never collapse to one decoded string. Paths and relative names stay Buffers end to end.
    const SEP = Buffer.from(path.sep);
    const SLASH = Buffer.from("/");
    const rootBuf = Buffer.from(root);
    const rootPrefix = root.endsWith(path.sep) ? rootBuf : Buffer.concat([rootBuf, SEP]);
    const insideBuf = (p) => p.equals(rootBuf) || (p.length > rootPrefix.length && p.subarray(0, rootPrefix.length).equals(rootPrefix));
    const walk = (dir, rel, expect) => {
      // A directory swapped for a link (here or above) after its lstat changes its real path or node: refuse.
      if (!realpathSync.native(dir, { encoding: "buffer" }).equals(dir) || !insideBuf(dir) || !sameNode(lstatSync(dir), expect)) {
        throw new Error("artifact directory changed during hashing");
      }
      const dirPrefix = dir.subarray(dir.length - SEP.length).equals(SEP) ? dir : Buffer.concat([dir, SEP]);
      for (const name of readdirSync(dir, { encoding: "buffer" }).sort(Buffer.compare)) {
        const abs = Buffer.concat([dirPrefix, name]);
        const r = rel ? Buffer.concat([rel, SLASH, name]) : name;
        const st = lstatSync(abs);
        if (st.isDirectory()) { entry("d", r); walk(abs, r, st); }
        else if (st.isSymbolicLink()) entry("l", r, readlinkSync(abs, { encoding: "buffer" }));
        else if (st.isFile()) entry("f", r, sha256(readNoFollow(abs, st)));
      }
      if (typeof onDirDone === "function") onDirDone(dir.toString());
    };
    walk(realpathSync.native(lexical, { encoding: "buffer" }), null, top);
    // H2: re-verify after hashing: the root and target still resolve where they did, and the target is the same node.
    if (realpathSync.native(root) !== root || realpathSync.native(lexical) !== real || !sameNode(lstatSync(real), top)) return null;
    return h.digest("hex");
  } catch {
    return null;
  }
}

export async function registerVersion(input, opts) {
  const { project, commit, kind, versionId, branch = null, label = null, runnablePath = null,
    launchScript = null, createdBy = null, meta = {}, artifactHash: givenHash = null } = input ?? {};
  if (!isValidCommit(commit)) fail("INVALID_COMMIT", "Expected a 7–40 or 64 character hex commit");
  if (!["worktree", "artifact", "ref"].includes(kind)) fail("INVALID_KIND", "Invalid version kind");
  if (versionId !== undefined && !isValidVersionId(versionId)) fail("INVALID_VERSION_ID", "Invalid versionId");
  for (const field of [branch, label, runnablePath, launchScript, createdBy]) {
    if (field !== null && typeof field !== "string") fail("INVALID_FIELD", "Expected string or null");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) fail("INVALID_META", "Expected metadata object");
  if (givenHash !== null && !(typeof givenHash === "string" && /^[0-9a-fA-F]{64}$/.test(givenHash))) {
    fail("INVALID_ARTIFACT_HASH", "artifactHash must be a 64-character hex SHA-256 or null");
  }
  // C1: bind verdicts to the built bytes. Only an artifact build is hashed (a worktree is a live checkout, not a build).
  // H3: the digest is always derived from the registered bytes; a supplied one is only a check and must match exactly.
  // M1: only the registering Squad's own managed folders count (`<base>/<project>`), never another Squad's path.
  const artifactHash = kind === "artifact"
    ? hashArtifact(runnablePath, { roots: squadArtifactRoots(project, opts?.artifactRoots ?? defaultArtifactRoots()) })
    : null;
  if (givenHash && givenHash.toLowerCase() !== artifactHash) {
    fail("ARTIFACT_HASH_MISMATCH", "artifactHash does not match the registered artifact bytes");
  }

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
      artifactHash,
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

/** Clear dead preview launch fields without changing version status or judging session state. */
export function clearVersionLaunch(project, versionId, opts, heldLock = null) {
  const lock = heldLock ?? currentHeldLock(storePath(project, "versions", opts));
  return changeStore(project, opts, (store) => {
    const version = findVersion(store, versionId);
    if (!version) return null;
    version.runnablePath = null;
    version.launchScript = null;
    version.meta = { ...(version.meta ?? {}), port: null, url: null };
    return structuredClone(version);
  }, lock);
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
