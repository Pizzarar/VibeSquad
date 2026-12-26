import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, createReadStream, fchmodSync, fstat as fsFstat, fstatSync, fsync as fsFsync,
  fsyncSync, futimesSync, linkSync, lstatSync, mkdirSync, openSync, read as fsRead, readdirSync,
  readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, write as fsWrite, writeSync,
} from "node:fs";
import { dirname, join, posix, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  commitJson, confinedStat, darkroomHome, manifestFor, openFile, resetDarkroomCache,
  safeMedia, safeProject, safeSegment, sourceRoot, stageJson, withUnitManifestLock,
  withUnitManifestLocks,
} from "./darkroom-assets.mjs";
import { isFileLockError, withFileLock } from "./file-lock.mjs";
import { confineReq, fsMime, setFileReadHeaders } from "./file-search.mjs";

const fstatAsync = promisify(fsFstat);
const fsyncAsync = promisify(fsFsync);
const readAsync = promisify(fsRead);
const writeAsync = promisify(fsWrite);

const defaultFsOps = {
  renameSync,
  linkSync,
  unlinkSync,
  mkdirSync,
  fchmodSync,
  futimesSync,
  writeAsync,
  fsyncAsync,
  fsyncDirAsync,
  commitJson,
  withFileLock,
  warn: (msg) => console.warn(msg),
};
let fsOps = defaultFsOps;

/** Test-only seam to simulate EXDEV, EPERM, mid-copy crashes, EEXIST races, or lock/commit failures. */
export function setTrashFsOpsForTest(overrides) {
  fsOps = overrides ? { ...defaultFsOps, ...overrides } : defaultFsOps;
}

const ALLOWED_SOURCES = new Set(["generated", "scratch", "repo-scratch", "project"]);
const TRASH_DIR_NAME = ".trash";
const TRASH_GITIGNORE = ".gitignore";
const TRASH_GITIGNORE_BODY = "*\n";
const TRASH_LOCK_BASE = ".op";
const TRASH_LOCK_FILE = ".op.lock";
const TRASH_LOCK_WAIT_MS = 15_000;
const TRASH_LOCK_STALE_MS = 30_000;
const META_FILE_NAME = "meta.json";
const MAX_META_BYTES = 64 * 1024;
const MAX_BATCH_ITEMS = 2000;
const MAX_HASH_CHUNK = 64 * 1024;
const MAX_TRASH_THUMB_BYTES = 5 * 1024 * 1024;
const SAFE_TRASH_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const TRASH_THUMB_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "image/x-icon",
  "image/bmp",
]);

export class DarkroomTrashError extends Error {
  constructor(status, message, { stateUnknown = false } = {}) {
    super(message);
    this.status = status;
    this.stateUnknown = stateUnknown;
  }
}

function failTrash(status, message, opts) {
  throw new DarkroomTrashError(status, message, opts);
}

function isSafeTrashId(id) {
  return typeof id === "string" && SAFE_TRASH_ID.test(id);
}

function safeIdLabel(name) {
  return String(name).replace(/[\p{Cc}/\\]/gu, "?").slice(0, 128);
}

function validateSource(source) {
  if (!ALLOWED_SOURCES.has(source)) {
    failTrash(400, "Invalid Darkroom source.");
  }
  return source;
}

function isSameFileIdentity(a, b) {
  return Boolean(
    a && b
    && !a.isSymbolicLink() && a.isFile()
    && !b.isSymbolicLink() && b.isFile()
    && a.dev === b.dev
    && a.ino === b.ino
    && a.size === b.size
    && a.mtimeMs === b.mtimeMs,
  );
}

function isSameFstatIdentity(fstat, expected) {
  return Boolean(
    fstat && expected
    && fstat.isFile()
    && fstat.dev === expected.dev
    && fstat.ino === expected.ino
    && fstat.size === expected.size
    && fstat.mtimeMs === expected.mtimeMs,
  );
}

function generatedUnitParts(relPath) {
  const [lane, unit, ...rest] = relPath.split("/");
  if (!lane || !unit || !rest.length) return null;
  const file = posix.normalize(rest.join("/").replaceAll("\\", "/"));
  if (file === "gallery.png" || !safeMedia(file)) return null;
  return { dir: `${lane}/${unit}`, file };
}

function resolveExistingRoot(home, cwd, project, source) {
  validateSource(source);
  try {
    if (source === "project") {
      const st = lstatSync(cwd, { throwIfNoEntry: false });
      if (!st) return null;
      if (st.isSymbolicLink() || !st.isDirectory()) failTrash(403, "Source root is redirected or invalid.");
      const real = realpathSync(cwd);
      return real === cwd ? real : failTrash(403, "Source root is redirected.");
    }
    const parts = source === "generated"
      ? [home, "generated", project]
      : source === "scratch"
        ? [home, "scratch", project]
        : [cwd, "scratch"];
    const root = sourceRoot(parts);
    if (root) return root;
    // sourceRoot returned null: distinguish a genuine symlink redirect from missing root.
    let current = realpathSync(parts[0]);
    for (const seg of parts.slice(1)) {
      const next = join(current, seg);
      const st = lstatSync(next, { throwIfNoEntry: false });
      if (!st) return null;
      if (st.isSymbolicLink() || !st.isDirectory()) failTrash(403, "Source root is redirected or invalid.");
      current = next;
    }
    failTrash(403, "Source root is redirected.");
  } catch (error) {
    if (error instanceof DarkroomTrashError) throw error;
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    failTrash(403, "Source root is redirected or inaccessible.");
  }
  return null;
}

function requireRoot(home, cwd, project, source) {
  const root = resolveExistingRoot(home, cwd, project, source);
  if (!root) {
    failTrash(404, "Source root not found.");
  }
  if (realpathSync(root) !== root) {
    failTrash(403, "Source root is redirected.");
  }
  return root;
}

function hasGitMarker(dir) {
  return Boolean(lstatSync(join(dir, ".git"), { throwIfNoEntry: false }));
}

function assertNoRootGit(root, source) {
  if (source !== "project" && hasGitMarker(root)) {
    failTrash(403, "Refusing to operate inside a git repository root.");
  }
}

function assertConfinedMediaPath(root, relPath, {
  source,
  mustExist = false,
  mustNotExist = false,
} = {}) {
  if (!safeMedia(relPath)) {
    failTrash(403, "Invalid or blocked media path.");
  }
  if (realpathSync(root) !== root) {
    failTrash(403, "Source root is redirected.");
  }
  assertNoRootGit(root, source);

  const parts = relPath.split("/");
  const leaf = parts[parts.length - 1];
  let parent = root;
  let missingParent = false;

  for (const part of parts.slice(0, -1)) {
    if (missingParent) continue;
    const st = confinedStat(parent, part, !mustExist);
    if (st === undefined) {
      missingParent = true;
      continue;
    }
    if (st === null || !st.isDirectory()) {
      failTrash(403, "Path traverses a symlink or non-directory.");
    }
    parent = join(parent, part);
    if (hasGitMarker(parent)) {
      failTrash(403, "Refusing path inside a nested git repository.");
    }
  }

  if (missingParent) {
    if (mustExist) failTrash(404, "Asset not found.");
    return { exists: false, missingParent: true, leafName: leaf, fullPath: join(root, relPath) };
  }

  const leafSt = confinedStat(parent, leaf, true);
  if (leafSt === null) {
    failTrash(403, "Target path is a symlink or redirected.");
  }
  if (mustExist) {
    if (!leafSt) failTrash(404, "Asset not found.");
    if (!leafSt.isFile()) failTrash(403, "Target path is not a regular file.");
  }
  if (mustNotExist && leafSt !== undefined) {
    failTrash(409, "Restore target already exists.");
  }
  return {
    exists: Boolean(leafSt),
    missingParent: false,
    stat: leafSt,
    parentDir: parent,
    leafName: leaf,
    fullPath: join(parent, leaf),
  };
}

export function cleanupCreatedDirs(root, createdDirs) {
  for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
    const dir = createdDirs[i];
    try {
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      const real = realpathSync(dir);
      if (!real.startsWith(root + sep) || real !== dir) continue;
      rmdirSync(dir);
    } catch {
      // Non-empty or already removed; leave untouched.
    }
  }
}

function ensureParentDirsConfined(root, relPath, source) {
  assertNoRootGit(root, source);
  const parts = relPath.split("/");
  let parent = root;
  const createdDirs = [];
  try {
    for (const part of parts.slice(0, -1)) {
      if (!safeSegment(part)) failTrash(403, "Invalid restore path segment.");
      const target = join(parent, part);
      const existing = lstatSync(target, { throwIfNoEntry: false });
      if (!existing) {
        try {
          fsOps.mkdirSync(target, { mode: 0o755 });
          createdDirs.push(target);
        } catch (error) {
          if (error?.code !== "EEXIST") throw error;
        }
      }
      const st = confinedStat(parent, part, false);
      if (!st?.isDirectory()) {
        failTrash(403, "Restore path traverses a symlink or non-directory.");
      }
      if (hasGitMarker(target)) {
        failTrash(403, "Refusing to restore inside a nested git repository.");
      }
      parent = target;
    }
    return { parent, createdDirs };
  } catch (error) {
    cleanupCreatedDirs(root, createdDirs);
    throw error;
  }
}

function ensureTrashGitignore(trashPath) {
  const target = join(trashPath, TRASH_GITIGNORE);
  const expectedBytes = Buffer.from(TRASH_GITIGNORE_BODY, "utf8");
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing) {
    const st = confinedStat(trashPath, TRASH_GITIGNORE, false);
    if (!st?.isFile()) {
      failTrash(403, "Trash ignore file is a symlink or invalid.");
    }
    let opened;
    try {
      opened = openFile(trashPath, TRASH_GITIGNORE);
      if (opened && opened.stat.size === expectedBytes.length) {
        const current = readFileSync(opened.fd);
        if (current.equals(expectedBytes)) return "ok";
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    } finally {
      if (opened) closeSync(opened.fd);
    }
  }
  const tmp = join(trashPath, `${TRASH_GITIGNORE}.${randomUUID()}.tmp`);
  let fd;
  let fdClosed = false;
  let committed = false;
  let wasReset = Boolean(existing);
  try {
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    writeSync(fd, expectedBytes);
    fsyncSync(fd);
    closeSync(fd);
    fdClosed = true;
    const preRename = lstatSync(target, { throwIfNoEntry: false });
    if (preRename) {
      const st = confinedStat(trashPath, TRASH_GITIGNORE, false);
      if (!st?.isFile()) {
        failTrash(403, "Trash ignore file is a symlink or invalid.");
      }
      wasReset = true;
    }
    fsOps.renameSync(tmp, target);
    committed = true;
    return wasReset ? "reset" : "created";
  } finally {
    if (fd !== undefined && !fdClosed) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    if (fd !== undefined && !committed) {
      discardTemp(tmp);
    }
  }
}

function ensureTrashDir(root, create = false, { onNote } = {}) {
  if (realpathSync(root) !== root) {
    failTrash(403, "Root is redirected.");
  }
  const trashPath = join(root, TRASH_DIR_NAME);
  const existing = lstatSync(trashPath, { throwIfNoEntry: false });
  const trashExisted = Boolean(existing);
  if (!existing) {
    if (!create) return null;
    try {
      fsOps.mkdirSync(trashPath, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  const st = confinedStat(root, TRASH_DIR_NAME, false);
  if (!st?.isDirectory()) {
    failTrash(403, "Trash folder is a symlink or invalid.");
  }
  const realTrash = realpathSync(trashPath);
  if (!realTrash.startsWith(root + sep) || realTrash !== trashPath) {
    failTrash(403, "Trash folder escapes root.");
  }
  if (create) {
    const gitignoreState = ensureTrashGitignore(trashPath);
    const note = gitignoreState === "reset"
      ? 'Reset .trash/.gitignore because its contents did not match "*".'
      : gitignoreState === "created" && trashExisted
        ? "Recreated missing .trash/.gitignore to keep trashed files ignored."
        : null;
    if (note) {
      fsOps.warn?.(`[darkroom-trash] ${note}`);
      onNote?.(note);
    }
  }
  return trashPath;
}

function assertTrashLockSafe(trashDir) {
  const lockFile = join(trashDir, TRASH_LOCK_FILE);
  const st = lstatSync(lockFile, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) {
    failTrash(403, "Trash lock path is a symlink or invalid.");
  }
}

async function withTrashLock(root, fn, { create = false, onNote } = {}) {
  const trashDir = ensureTrashDir(root, create, { onNote });
  if (!trashDir) return fn(null);
  assertTrashLockSafe(trashDir);
  try {
    return await fsOps.withFileLock(
      join(trashDir, TRASH_LOCK_BASE),
      () => fn(trashDir),
      {
        timeoutMs: TRASH_LOCK_WAIT_MS,
        staleMs: TRASH_LOCK_STALE_MS,
        checkProcessStart: true,
        keepProvenLive: true,
      },
    );
  } catch (error) {
    if (isFileLockError(error)) {
      failTrash(503, "Darkroom trash is busy; please try again.");
    }
    throw error;
  }
}

async function withTrashLocks(roots, fn) {
  const ordered = [...new Set(roots)].sort();
  const lockedTrashDirs = new Map();
  const acquire = (idx) => idx >= ordered.length
    ? fn(lockedTrashDirs)
    : withTrashLock(ordered[idx], (trashDir) => {
      if (trashDir) lockedTrashDirs.set(ordered[idx], trashDir);
      return acquire(idx + 1);
    }, { create: false });
  return acquire(0);
}

async function fsyncDirAsync(dir) {
  let fd;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    await fsOps.fsyncAsync(fd);
  } catch {
    // Best-effort directory fsync (unsupported on some platforms/filesystems).
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

async function writeAllAsync(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await fsOps.writeAsync(fd, buffer, offset, buffer.length - offset);
    if (bytesWritten <= 0) failTrash(500, "Failed to write trash metadata.");
    offset += bytesWritten;
  }
}

async function writeMetaDurable(entryDir, meta) {
  const json = JSON.stringify(meta) + "\n";
  const payload = Buffer.from(json, "utf8");
  if (payload.length > MAX_META_BYTES) {
    failTrash(403, "Trash metadata exceeds maximum size.");
  }
  const target = join(entryDir, META_FILE_NAME);
  const tmp = `${target}.${randomUUID()}.tmp`;
  const fd = openSync(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let fdClosed = false;
  let committed = false;
  try {
    await writeAllAsync(fd, payload);
    await fsOps.fsyncAsync(fd);
    closeSync(fd);
    fdClosed = true;
    renameSync(tmp, target);
    committed = true;
    await fsOps.fsyncDirAsync(entryDir);
  } finally {
    if (!fdClosed) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    if (!committed) {
      discardTemp(tmp);
    }
  }
}

async function hashOpenedFileAsync(fd) {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(MAX_HASH_CHUNK);
  let pos = 0;
  while (true) {
    const { bytesRead } = await readAsync(fd, buf, 0, buf.length, pos);
    if (bytesRead === 0) break;
    hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return { sha256: hash.digest("hex"), bytes: pos };
}

function isHardLinkFallbackCode(error) {
  const code = error?.code;
  return code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EMLINK" || code === "ENOSYS";
}

function undoLinkedDest(destPath, expectedStat) {
  try {
    const cur = lstatSync(destPath, { throwIfNoEntry: false });
    if (!cur || cur.isSymbolicLink() || !cur.isFile()) return true;
    if (expectedStat && (cur.dev !== expectedStat.dev || cur.ino !== expectedStat.ino)) return true;
    fsOps.unlinkSync(destPath);
    return true;
  } catch {
    return false;
  }
}

function safeTimestampsSeconds(stat) {
  const mtimeSec = Number.isFinite(stat?.mtimeMs) ? Math.max(0, stat.mtimeMs / 1000) : null;
  const atimeSec = Number.isFinite(stat?.atimeMs) ? Math.max(0, stat.atimeMs / 1000) : mtimeSec;
  if (mtimeSec === null || atimeSec === null) return null;
  return { atimeSec, mtimeSec };
}

function applySafeMetadataToFd(fd, stat) {
  const safeMode = stat.mode & 0o777;
  fsOps.fchmodSync(fd, safeMode);
  const times = safeTimestampsSeconds(stat);
  if (times) {
    fsOps.futimesSync(fd, times.atimeSec, times.mtimeSec);
  }
}

function stripSpecialModeBitsIfNeeded(destPath, expectedStat) {
  if ((expectedStat.mode & 0o7000) === 0) return;
  let fd;
  try {
    fd = openSync(destPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== expectedStat.dev || st.ino !== expectedStat.ino) return;
    applySafeMetadataToFd(fd, expectedStat);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

async function copyFileExclusiveAsync(srcFd, srcPath, destPath, expectedStat, {
  verifySource,
  verifyDest,
  expectedSha256,
  preserveMetadata = false,
} = {}) {
  verifyDest?.();
  const destDir = dirname(destPath);
  const tmpPath = join(destDir, `.vs-copy-${randomUUID()}.tmp`);
  let tmpFd;
  let tmpCreated = false;
  let tmpClosed = false;
  let linked = false;
  let srcUnlinked = false;
  let tmpStat;
  try {
    tmpFd = openSync(
      tmpPath,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    tmpCreated = true;

    const srcHash = createHash("sha256");
    const buf = Buffer.allocUnsafe(MAX_HASH_CHUNK);
    let pos = 0;
    while (true) {
      const { bytesRead } = await readAsync(srcFd, buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      const chunk = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      srcHash.update(chunk);
      await writeAllAsync(tmpFd, chunk);
      pos += bytesRead;
    }
    const streamSha256 = srcHash.digest("hex");
    if (preserveMetadata) {
      applySafeMetadataToFd(tmpFd, expectedStat);
    }
    await fsOps.fsyncAsync(tmpFd);
    tmpStat = await fstatAsync(tmpFd);
    if (!tmpStat.isFile() || tmpStat.size !== expectedStat.size || pos !== expectedStat.size) {
      failTrash(403, "Source file changed during move.");
    }
    // Re-hash the fsynced temp file via its fd before linking it into place
    // (catches write/copy corruption; buffered read may be served from the page cache).
    const { sha256: tempSha256, bytes: tempBytes } = await hashOpenedFileAsync(tmpFd);
    if (
      tempBytes !== expectedStat.size
      || tempSha256 !== streamSha256
      || (expectedSha256 && tempSha256 !== expectedSha256)
    ) {
      failTrash(403, "Copied file failed integrity check.");
    }
    closeSync(tmpFd);
    tmpClosed = true;

    const srcFstat = await fstatAsync(srcFd);
    if (!isSameFstatIdentity(srcFstat, expectedStat)) {
      failTrash(403, "Source file changed during move.");
    }

    // Strictly synchronous through destination link (no await between rechecks and link).
    verifySource?.();
    const curSrcBeforeLink = lstatSync(srcPath, { throwIfNoEntry: false });
    if (!isSameFileIdentity(curSrcBeforeLink, expectedStat)) {
      failTrash(403, "Source file changed during move.");
    }
    verifyDest?.();
    try {
      fsOps.linkSync(tmpPath, destPath);
      linked = true;
    } catch (error) {
      if (error instanceof DarkroomTrashError) throw error;
      if (error?.code === "EEXIST") {
        failTrash(409, "Destination file already exists.");
      }
      if (isHardLinkFallbackCode(error)) {
        failTrash(501, "Target filesystem does not support hard links; original file was kept intact.");
      }
      throw error;
    }

    // Sync the destination directory before removing the source so power loss
    // cannot lose the moved file between the two steps.
    await fsOps.fsyncDirAsync(destDir);

    // Recheck source after directory sync, then unlink synchronously.
    const srcFstatAfterSync = await fstatAsync(srcFd);
    if (!isSameFstatIdentity(srcFstatAfterSync, expectedStat)) {
      failTrash(403, "Source file changed during move.");
    }
    verifySource?.();
    const curSrc = lstatSync(srcPath, { throwIfNoEntry: false });
    if (!isSameFileIdentity(curSrc, expectedStat)) {
      failTrash(403, "Source file changed during move.");
    }
    fsOps.unlinkSync(srcPath);
    linked = false;
    srcUnlinked = true;
  } catch (error) {
    if (linked) {
      const undone = undoLinkedDest(destPath, tmpStat);
      if (!undone) {
        failTrash(500, "Could not finish moving file; current state is unknown.", { stateUnknown: true });
      }
    }
    throw error;
  } finally {
    if (tmpFd !== undefined && !tmpClosed) {
      try { closeSync(tmpFd); } catch { /* best effort */ }
    }
    if (tmpCreated) {
      discardTemp(tmpPath);
    }
  }
  try {
    await fsOps.fsyncDirAsync(destDir);
  } catch {
    failTrash(500, "Could not finish syncing moved file; current state is unknown.", { stateUnknown: true });
  }
}

async function moveFileNoOverwriteAsync(srcPath, destPath, expectedStat, {
  verifySource,
  verifyDest,
  expectedSha256,
  preserveMetadata = false,
} = {}) {
  verifyDest?.();
  // Prefer hard link + unlink on the same filesystem: atomic AND fails with EEXIST
  // without overwriting an existing file or dangling symlink.
  let linkSucceeded = false;
  try {
    fsOps.linkSync(srcPath, destPath);
    linkSucceeded = true;
  } catch (error) {
    if (error instanceof DarkroomTrashError) throw error;
    if (error?.code === "EEXIST") {
      failTrash(409, "Destination file already exists.");
    }
    if (!isHardLinkFallbackCode(error)) {
      throw error;
    }
  }
  if (linkSucceeded) {
    try {
      verifySource?.();
      const curSrc = lstatSync(srcPath, { throwIfNoEntry: false });
      if (!isSameFileIdentity(curSrc, expectedStat)) {
        failTrash(403, "Source file changed during move.");
      }
      fsOps.unlinkSync(srcPath);
    } catch (error) {
      // Never treat unlink failure (including EPERM) as "cannot hard-link".
      const undone = undoLinkedDest(destPath, expectedStat);
      if (!undone) {
        failTrash(500, "Could not finish moving file; current state is unknown.", { stateUnknown: true });
      }
      throw error;
    }
    if (preserveMetadata) {
      stripSpecialModeBitsIfNeeded(destPath, expectedStat);
    }
    return;
  }
  // Cross-device or non-hardlinkable filesystem fallback: copy to temp in dest dir,
  // fsync, re-hash temp fd, linkSync (never overwrites), fsync dest dir, recheck source synchronously, unlink source.
  const opened = openSync(srcPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const fstat = await fstatAsync(opened);
    if (!isSameFstatIdentity(fstat, expectedStat)) {
      failTrash(403, "Source file changed during move.");
    }
    await copyFileExclusiveAsync(opened, srcPath, destPath, expectedStat, {
      verifySource,
      verifyDest,
      expectedSha256,
      preserveMetadata,
    });
  } finally {
    closeSync(opened);
  }
}

function readTrashMeta(entryDir, id) {
  let opened;
  try {
    opened = openFile(entryDir, META_FILE_NAME);
  } catch (error) {
    if (error?.code === "ENOENT") failTrash(404, "Trash metadata is missing.");
    failTrash(403, "Trash metadata is invalid or redirected.");
  }
  if (!opened) failTrash(403, "Trash metadata is invalid or redirected.");
  try {
    if (opened.stat.size > MAX_META_BYTES) {
      failTrash(403, "Trash metadata exceeds maximum size.");
    }
    let meta;
    try {
      meta = JSON.parse(readFileSync(opened.fd, "utf8"));
    } catch {
      failTrash(400, "Trash metadata is corrupt.");
    }
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
      failTrash(400, "Trash metadata is invalid.");
    }
    if (meta.id !== id) {
      failTrash(403, "Trash metadata id mismatch.");
    }
    if (typeof meta.originalRelPath !== "string" || !safeMedia(meta.originalRelPath)) {
      failTrash(403, "Trash metadata has invalid originalRelPath.");
    }
    if (!ALLOWED_SOURCES.has(meta.source)) {
      failTrash(403, "Trash metadata has invalid source.");
    }
    if (typeof meta.sha256 !== "string" || !SHA256_RE.test(meta.sha256)) {
      failTrash(400, "Trash metadata has invalid sha256.");
    }
    if (typeof meta.bytes !== "number" || !Number.isSafeInteger(meta.bytes) || meta.bytes < 0) {
      failTrash(400, "Trash metadata has invalid bytes.");
    }
    if (typeof meta.deletedAt !== "string" || !meta.deletedAt) {
      failTrash(400, "Trash metadata has invalid deletedAt.");
    }
    return {
      id: meta.id,
      originalRelPath: meta.originalRelPath,
      source: meta.source,
      sha256: meta.sha256,
      bytes: meta.bytes,
      deletedAt: meta.deletedAt,
    };
  } finally {
    closeSync(opened.fd);
  }
}

function classifyMetaError(error) {
  if (error instanceof DarkroomTrashError) {
    if (error.message === "Trash metadata is missing.") return "missing metadata";
    if (error.message === "Trash metadata is corrupt.") return "corrupt metadata";
    return "invalid metadata";
  }
  return "unreadable entry";
}

function discardTemp(tmp) {
  try { fsOps.unlinkSync(tmp); } catch { /* best effort */ }
}

function unlinkEntryContents(entryDir, payloadName) {
  const names = readdirSync(entryDir);
  for (const name of names) {
    if (name !== META_FILE_NAME && name !== payloadName) {
      failTrash(403, "Unexpected file inside trash entry.");
    }
    const st = confinedStat(entryDir, name, false);
    if (!st?.isFile()) {
      failTrash(403, "Trash entry contains a symlink or non-file.");
    }
  }
  // Unlink payload BEFORE meta.json so a failure never leaves an orphaned payload.
  const ordered = names.filter((n) => n !== META_FILE_NAME);
  if (names.includes(META_FILE_NAME)) ordered.push(META_FILE_NAME);
  let unlinkedAny = false;
  try {
    for (const name of ordered) {
      fsOps.unlinkSync(join(entryDir, name));
      unlinkedAny = true;
    }
    rmdirSync(entryDir);
  } catch (error) {
    if (unlinkedAny) {
      failTrash(500, "Could not finish removing trash entry; current state is unknown.", { stateUnknown: true });
    }
    throw error;
  }
}

/**
 * Asynchronously move a single confined media file into `<root>/.trash/<id>/`
 * with durably committed `meta.json` written BEFORE the payload move.
 * Used by both `/__vibesquad/darkroom/trash` and `pruneAssets`.
 */
export async function moveToTrashEntry(root, relPath, { source, expectedStat, onNote } = {}) {
  validateSource(source);
  // Preflight confinement before creating .trash/ or .gitignore so rejected paths leave no trace.
  const preflight = assertConfinedMediaPath(root, relPath, { source, mustExist: true });
  if (expectedStat && !isSameFileIdentity(preflight.stat, expectedStat)) {
    failTrash(403, "Source asset changed before move.");
  }
  return withTrashLock(root, async (trashDir) => {
    const check = assertConfinedMediaPath(root, relPath, { source, mustExist: true });
    if (expectedStat && !isSameFileIdentity(check.stat, expectedStat)) {
      failTrash(403, "Source asset changed before move.");
    }

    const opened = openFile(root, relPath);
    if (!opened) {
      failTrash(403, "Source asset is not allowed.");
    }
    let sha256;
    let bytes;
    let fileStat;
    try {
      if (!isSameFstatIdentity(opened.stat, check.stat)) {
        failTrash(403, "Source asset changed during inspection.");
      }
      ({ sha256, bytes } = await hashOpenedFileAsync(opened.fd));
      const afterHash = await fstatAsync(opened.fd);
      if (!isSameFstatIdentity(afterHash, opened.stat) || bytes !== opened.stat.size) {
        failTrash(403, "Source asset changed during inspection.");
      }
      fileStat = opened.stat;
    } finally {
      closeSync(opened.fd);
    }

    const id = randomUUID();
    const entryDir = join(trashDir, id);
    mkdirSync(entryDir, { mode: 0o700 });
    if (!confinedStat(trashDir, id, false)?.isDirectory()) {
      failTrash(403, "Created trash entry is invalid.");
    }

    const deletedAt = new Date().toISOString();
    const meta = {
      id,
      originalRelPath: relPath,
      source,
      sha256,
      bytes,
      deletedAt,
    };
    const payloadName = posix.basename(relPath);
    if (!safeSegment(payloadName)) {
      try { rmdirSync(entryDir); } catch { /* best effort */ }
      failTrash(403, "Invalid media file name.");
    }
    const destPath = join(entryDir, payloadName);
    let metaWritten = false;
    let payloadMoved = false;

    try {
      // Commit durable metadata BEFORE moving payload so a crash never leaves
      // an orphaned payload without meta.json.
      await writeMetaDurable(entryDir, meta);
      metaWritten = true;

      // Re-verify confinement and inode/size/mtime immediately before moving.
      const latest = assertConfinedMediaPath(root, relPath, { source, mustExist: true });
      if (!isSameFileIdentity(latest.stat, fileStat)) {
        failTrash(403, "Source asset changed before move.");
      }
      try {
        fsOps.renameSync(latest.fullPath, destPath);
        payloadMoved = true;
      } catch (error) {
        if (error?.code !== "EXDEV") throw error;
        await moveFileNoOverwriteAsync(latest.fullPath, destPath, fileStat, {
          expectedSha256: sha256,
          preserveMetadata: true,
          verifySource: () => {
            const cur = assertConfinedMediaPath(root, relPath, { source, mustExist: true });
            if (!isSameFileIdentity(cur.stat, fileStat)) {
              failTrash(403, "Source file changed during move.");
            }
          },
        });
        payloadMoved = true;
      }
      await fsOps.fsyncDirAsync(entryDir);
      return meta;
    } catch (error) {
      if (metaWritten) {
        // Keep meta.json whenever any payload remains (or entry contents cannot be verified).
        try {
          const remaining = readdirSync(entryDir);
          if (!remaining.some((name) => name !== META_FILE_NAME)) {
            fsOps.unlinkSync(join(entryDir, META_FILE_NAME));
          }
        } catch { /* best effort */ }
      }
      try {
        if (readdirSync(entryDir).length === 0) rmdirSync(entryDir);
      } catch { /* best effort */ }
      if (payloadMoved) {
        failTrash(500, "Could not confirm whether the file finished moving to trash.", { stateUnknown: true });
      }
      throw error;
    }
  }, { create: true, onNote });
}

/**
 * Asynchronously restore a verified trash entry by ID back to its `originalRelPath`.
 * Refuses symlinks, `.git`, escapes, tampered checksums, or existing targets (409).
 * On failure after creating parent directories, removes only the empty ones it created.
 */
export async function restoreFromTrashEntry(root, id, { expectedSource } = {}) {
  if (!isSafeTrashId(id)) {
    failTrash(400, "Invalid trash entry id.");
  }
  return withTrashLock(root, async (trashDir) => {
    if (!trashDir) failTrash(404, "Trash entry not found.");

    const entryStat = confinedStat(trashDir, id, true);
    if (entryStat === undefined) failTrash(404, "Trash entry not found.");
    if (!entryStat?.isDirectory()) {
      failTrash(403, "Trash entry is a symlink or invalid.");
    }

    const entryDir = join(trashDir, id);
    const meta = readTrashMeta(entryDir, id);
    if (expectedSource && meta.source !== expectedSource) {
      failTrash(403, "Trash entry source does not match request.");
    }

    const payloadName = posix.basename(meta.originalRelPath);
    if (!safeSegment(payloadName)) {
      failTrash(403, "Trash entry payload name is invalid.");
    }
    let openedPayload;
    try {
      openedPayload = openFile(entryDir, payloadName);
    } catch {
      failTrash(403, "Trash entry payload is missing or redirected.");
    }
    if (!openedPayload) {
      failTrash(403, "Trash entry payload is missing or redirected.");
    }
    let payloadStat;
    try {
      const { sha256, bytes } = await hashOpenedFileAsync(openedPayload.fd);
      const afterHash = await fstatAsync(openedPayload.fd);
      if (
        !isSameFstatIdentity(afterHash, openedPayload.stat)
        || sha256 !== meta.sha256
        || bytes !== meta.bytes
      ) {
        failTrash(403, "Trash entry payload failed integrity check.");
      }
      payloadStat = openedPayload.stat;
    } finally {
      closeSync(openedPayload.fd);
    }

    // Preflight restore target before creating any missing parent directories.
    const targetCheck = assertConfinedMediaPath(root, meta.originalRelPath, {
      source: meta.source,
      mustNotExist: true,
    });
    const { createdDirs } = ensureParentDirsConfined(root, meta.originalRelPath, meta.source);
    try {
      const recheck = assertConfinedMediaPath(root, meta.originalRelPath, {
        source: meta.source,
        mustNotExist: true,
      });
      const payloadStatNow = confinedStat(entryDir, payloadName, false);
      if (!isSameFileIdentity(payloadStatNow, payloadStat)) {
        failTrash(403, "Trash entry payload changed during restore.");
      }
      const payloadPath = join(entryDir, payloadName);
      await moveFileNoOverwriteAsync(payloadPath, recheck.fullPath || targetCheck.fullPath, payloadStat, {
        expectedSha256: meta.sha256,
        preserveMetadata: true,
        verifySource: () => {
          const cur = confinedStat(entryDir, payloadName, false);
          if (!isSameFileIdentity(cur, payloadStat)) {
            failTrash(403, "Trash entry payload changed during restore.");
          }
        },
        verifyDest: () => {
          assertConfinedMediaPath(root, meta.originalRelPath, {
            source: meta.source,
            mustNotExist: true,
          });
        },
      });
    } catch (error) {
      cleanupCreatedDirs(root, createdDirs);
      throw error;
    }

    try {
      unlinkEntryContents(entryDir, payloadName);
    } catch {
      // Payload is already restored cleanly; leave any unexpected file untouched.
    }

    return meta;
  }, { create: false });
}

function clearGeneratedPrunedFlagLocked(root, dir, file) {
  const manifest = manifestFor(root, dir);
  const entry = manifest?.entries.get(file);
  if (entry && entry.pruned === true) {
    delete entry.pruned;
    fsOps.commitJson(stageJson(root, `${dir}/manifest.json`, manifest.data));
  }
}

function inspectTrashTopLevel(trashDir, src, name) {
  if (name === TRASH_GITIGNORE || name === TRASH_LOCK_FILE) {
    let st;
    try {
      st = confinedStat(trashDir, name, false);
    } catch {
      return { kind: "symlink", error: "Refusing symlink or non-file inside .trash." };
    }
    if (!st?.isFile()) {
      return { kind: "symlink", error: "Refusing symlink or non-file inside .trash." };
    }
    return { kind: "skip" };
  }

  let st;
  try {
    st = confinedStat(trashDir, name, true);
  } catch {
    return { kind: "symlink", error: "Refusing symlink or non-directory inside .trash." };
  }
  if (st === undefined) return { kind: "skip" };
  if (st === null) {
    return { kind: "symlink", error: "Refusing symlink or non-directory inside .trash." };
  }

  if (!isSafeTrashId(name)) {
    return {
      kind: "unreadable",
      entry: {
        source: src,
        id: safeIdLabel(name),
        reason: st.isDirectory() ? "invalid entry name" : "unexpected file",
      },
    };
  }
  if (!st.isDirectory()) {
    return {
      kind: "unreadable",
      entry: { source: src, id: safeIdLabel(name), reason: "unexpected file" },
    };
  }

  const entryDir = join(trashDir, name);
  let childNames;
  try {
    childNames = readdirSync(entryDir);
  } catch {
    return {
      kind: "unreadable",
      entry: { source: src, id: name, reason: "unreadable entry" },
    };
  }

  // Always scan every child for symlinks or redirection first so symlinks fail closed.
  let nonFileChild = false;
  const childSizes = new Map();
  for (const child of childNames) {
    let childSt;
    try {
      childSt = confinedStat(entryDir, child, false);
    } catch {
      return { kind: "symlink", error: "Refusing symlink or non-file inside trash entry." };
    }
    if (!childSt) {
      return { kind: "symlink", error: "Refusing symlink or non-file inside trash entry." };
    }
    if (!childSt.isFile()) {
      nonFileChild = true;
    } else {
      childSizes.set(child, childSt.size);
    }
  }
  if (nonFileChild) {
    return {
      kind: "unreadable",
      entry: { source: src, id: name, reason: "unexpected file in entry" },
    };
  }

  if (!childNames.includes(META_FILE_NAME)) {
    return {
      kind: "unreadable",
      entry: { source: src, id: name, reason: "missing metadata" },
    };
  }

  let meta;
  try {
    meta = readTrashMeta(entryDir, name);
  } catch (error) {
    return {
      kind: "unreadable",
      entry: { source: src, id: name, reason: classifyMetaError(error) },
    };
  }

  if (meta.source !== src) {
    return {
      kind: "unreadable",
      entry: { source: src, id: name, reason: "invalid metadata" },
    };
  }

  const payloadName = posix.basename(meta.originalRelPath);
  if (!safeSegment(payloadName)) {
    return {
      kind: "unreadable",
      entry: { source: src, id: name, reason: "invalid metadata" },
    };
  }

  for (const child of childNames) {
    if (child !== META_FILE_NAME && child !== payloadName) {
      return {
        kind: "unreadable",
        entry: { source: src, id: name, reason: "unexpected file in entry" },
      };
    }
  }

  if (!childNames.includes(payloadName)) {
    return {
      kind: "unreadable",
      entry: { source: src, id: name, reason: "missing payload" },
    };
  }

  return {
    kind: "valid",
    entry: meta,
    target: { entryDir, payloadName, bytes: childSizes.get(payloadName) ?? 0 },
  };
}

function hasLiveFileAtPath(root, relPath, source) {
  try {
    const check = assertConfinedMediaPath(root, relPath, { source });
    return Boolean(check.exists && check.stat?.isFile());
  } catch {
    return false;
  }
}

export function listTrashEntries({ home = darkroomHome(), cwd, project, source } = {}) {
  if (!safeProject(project)) failTrash(400, "Invalid project.");
  const sources = source ? [validateSource(source)] : [...ALLOWED_SOURCES];
  const items = [];
  const unreadable = [];
  let totalBytes = 0;

  for (const src of sources) {
    let root;
    try {
      root = resolveExistingRoot(home, cwd, project, src);
    } catch {
      continue;
    }
    if (!root) continue;
    let trashDir;
    try {
      trashDir = ensureTrashDir(root, false);
    } catch {
      continue;
    }
    if (!trashDir) continue;
    let names;
    try {
      names = readdirSync(trashDir);
    } catch {
      continue;
    }
    for (const name of names) {
      const inspected = inspectTrashTopLevel(trashDir, src, name);
      if (inspected.kind === "skip") continue;
      if (inspected.kind === "symlink") {
        unreadable.push({ source: src, id: safeIdLabel(name), reason: "unreadable entry" });
        continue;
      }
      if (inspected.kind === "unreadable") {
        unreadable.push(inspected.entry);
        continue;
      }
      const liveExists = hasLiveFileAtPath(root, inspected.entry.originalRelPath, src);
      items.push(liveExists ? { ...inspected.entry, liveExists: true } : inspected.entry);
      totalBytes += inspected.entry.bytes;
    }
  }

  items.sort((a, b) => {
    const cmp = b.deletedAt.localeCompare(a.deletedAt);
    return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
  });
  return { ok: true, items, totalBytes, count: items.length, ...(unreadable.length ? { unreadable } : {}) };
}

export async function moveToTrash({ home = darkroomHome(), cwd, project, source, path, onNote }) {
  if (!safeProject(project)) failTrash(400, "Invalid project.");
  const root = requireRoot(home, cwd, project, source);
  const gen = source === "generated" ? generatedUnitParts(path) : null;
  if (!gen) {
    return moveToTrashEntry(root, path, { source, onNote });
  }
  return withUnitManifestLock(root, gen.dir, async (locked) => {
    let staged;
    if (locked) {
      const manifest = manifestFor(root, gen.dir);
      const entry = manifest?.entries.get(gen.file);
      if (entry && entry.pruned !== true) {
        entry.pruned = true;
        staged = stageJson(root, `${gen.dir}/manifest.json`, manifest.data);
      }
    }
    let meta;
    try {
      meta = await moveToTrashEntry(root, path, { source, onNote });
      if (staged) {
        fsOps.commitJson(staged);
        staged = undefined;
      }
      return meta;
    } catch (error) {
      if (staged) discardTemp(staged.tmp);
      if (meta) {
        try {
          await restoreFromTrashEntry(root, meta.id, { expectedSource: source });
        } catch {
          failTrash(500, "Could not update manifest and failed to restore trashed file; it remains safe in .trash.", { stateUnknown: true });
        }
      }
      throw error;
    }
  }, { optional: true });
}

export async function restoreFromTrash({ home = darkroomHome(), cwd, project, source, id }) {
  if (!safeProject(project)) failTrash(400, "Invalid project.");
  if (!isSafeTrashId(id)) failTrash(400, "Invalid trash entry id.");

  let targetRoot;
  let targetSource;
  if (source !== undefined && source !== null && source !== "") {
    targetSource = validateSource(source);
    targetRoot = requireRoot(home, cwd, project, targetSource);
  } else {
    const matches = [];
    for (const src of ALLOWED_SOURCES) {
      const root = resolveExistingRoot(home, cwd, project, src);
      if (!root) continue;
      const trashDir = ensureTrashDir(root, false);
      if (!trashDir) continue;
      const st = confinedStat(trashDir, id, true);
      if (st === null) failTrash(403, "Trash entry is a symlink or invalid.");
      if (st !== undefined) matches.push({ root, source: src });
    }
    if (matches.length === 0) failTrash(404, "Trash entry not found.");
    if (matches.length > 1) failTrash(400, "Trash entry id is ambiguous; specify source.");
    targetRoot = matches[0].root;
    targetSource = matches[0].source;
  }

  let gen = null;
  if (targetSource === "generated") {
    const trashDir = ensureTrashDir(targetRoot, false);
    if (trashDir) {
      const entryStat = confinedStat(trashDir, id, true);
      if (entryStat?.isDirectory()) {
        try {
          const preview = readTrashMeta(join(trashDir, id), id);
          if (preview.source === "generated") gen = generatedUnitParts(preview.originalRelPath);
        } catch {
          // Let restoreFromTrashEntry surface the authoritative error.
        }
      }
    }
  }

  if (!gen) {
    const meta = await restoreFromTrashEntry(targetRoot, id, { expectedSource: targetSource });
    return { ok: true, ...meta };
  }

  return withUnitManifestLock(targetRoot, gen.dir, async (locked) => {
    const meta = await restoreFromTrashEntry(targetRoot, id, { expectedSource: targetSource });
    if (locked) {
      try {
        clearGeneratedPrunedFlagLocked(targetRoot, gen.dir, gen.file);
      } catch (error) {
        if (isFileLockError(error)) {
          failTrash(503, "File was restored, but its manifest is busy; please retry.", { stateUnknown: true });
        }
        failTrash(500, "File was restored, but its manifest could not be updated to clear the pruned flag.", { stateUnknown: true });
      }
    }
    return { ok: true, ...meta };
  }, { optional: true });
}

function preflightTrashEntryForDelete(trashDir, id) {
  if (!isSafeTrashId(id)) {
    failTrash(403, "Invalid trash entry id inside .trash.");
  }
  const st = confinedStat(trashDir, id, true);
  if (st === undefined) return null;
  if (!st?.isDirectory()) {
    failTrash(403, "Refusing symlink or non-directory inside .trash.");
  }
  const entryDir = join(trashDir, id);
  const meta = readTrashMeta(entryDir, id);
  const payloadName = posix.basename(meta.originalRelPath);
  if (!safeSegment(payloadName)) {
    failTrash(403, "Trash entry payload name is invalid.");
  }
  const names = readdirSync(entryDir);
  let payloadBytes = 0;
  for (const name of names) {
    if (name !== META_FILE_NAME && name !== payloadName) {
      failTrash(403, "Unexpected file inside trash entry.");
    }
    const childSt = confinedStat(entryDir, name, false);
    if (!childSt?.isFile()) {
      failTrash(403, "Refusing symlink or non-file inside trash entry.");
    }
    if (name === payloadName) payloadBytes = childSt.size;
  }
  return { entryDir, payloadName, bytes: payloadBytes };
}

export async function emptyTrash({ home = darkroomHome(), cwd, project, source, ids } = {}) {
  if (!safeProject(project)) failTrash(400, "Invalid project.");
  if (ids !== undefined) {
    if (!Array.isArray(ids) || ids.length > MAX_BATCH_ITEMS) {
      failTrash(400, "Invalid ids list.");
    }
    for (const id of ids) {
      if (!isSafeTrashId(id)) failTrash(400, "Invalid trash entry id.");
    }
  }

  const sources = source ? [validateSource(source)] : [...ALLOWED_SOURCES];
  const requestedIds = ids ? new Set(ids) : null;
  const rootEntries = [];
  const rootsToLock = [];
  for (const src of sources) {
    const root = resolveExistingRoot(home, cwd, project, src);
    if (!root) continue;
    const trashDir = ensureTrashDir(root, false);
    if (!trashDir) continue;
    rootEntries.push({ src, root });
    rootsToLock.push(root);
  }

  return withTrashLocks(rootsToLock, async (lockedTrashDirs) => {
    const targets = [];
    const unreadable = [];
    const foundIds = new Set();

    // Preflight every entry before unlinking anything so symlinks always fail
    // closed while unreadable regular entries are reported and skipped on sweep.
    for (const { src, root } of rootEntries) {
      const trashDir = lockedTrashDirs.get(root);
      if (!trashDir) continue;
      if (requestedIds) {
        for (const name of requestedIds) {
          const checked = preflightTrashEntryForDelete(trashDir, name);
          if (!checked) continue;
          foundIds.add(name);
          targets.push(checked);
        }
      } else {
        const names = readdirSync(trashDir);
        for (const name of names) {
          const inspected = inspectTrashTopLevel(trashDir, src, name);
          if (inspected.kind === "skip") continue;
          if (inspected.kind === "symlink") {
            failTrash(403, inspected.error);
          }
          if (inspected.kind === "unreadable") {
            unreadable.push(inspected.entry);
            continue;
          }
          targets.push(inspected.target);
        }
      }
    }

    if (requestedIds) {
      for (const id of requestedIds) {
        if (!foundIds.has(id)) failTrash(404, "Trash entry not found.");
      }
    }

    let reclaimedCount = 0;
    let reclaimedBytes = 0;
    try {
      for (const target of targets) {
        unlinkEntryContents(target.entryDir, target.payloadName);
        reclaimedCount += 1;
        reclaimedBytes += target.bytes;
      }
    } catch (error) {
      if (error instanceof DarkroomTrashError && error.stateUnknown) throw error;
      if (
        reclaimedCount === 0
        && error instanceof DarkroomTrashError
        && error.status >= 400
        && error.status < 500
      ) {
        throw error;
      }
      failTrash(500, "Could not confirm whether all trash items were deleted.", { stateUnknown: true });
    }
    return { ok: true, reclaimedCount, reclaimedBytes, ...(unreadable.length ? { unreadable } : {}) };
  });
}

export function openTrashThumb({ home = darkroomHome(), cwd, project, source, id } = {}) {
  if (!safeProject(project)) failTrash(400, "Invalid project.");
  if (!isSafeTrashId(id)) failTrash(400, "Invalid trash entry id.");

  let targetRoot;
  let targetSource;
  if (source !== undefined && source !== null && source !== "") {
    targetSource = validateSource(source);
    targetRoot = requireRoot(home, cwd, project, targetSource);
  } else {
    const matches = [];
    for (const src of ALLOWED_SOURCES) {
      const root = resolveExistingRoot(home, cwd, project, src);
      if (!root) continue;
      const trashDir = ensureTrashDir(root, false);
      if (!trashDir) continue;
      const st = confinedStat(trashDir, id, true);
      if (st === null) failTrash(403, "Trash entry is a symlink or invalid.");
      if (st !== undefined) matches.push({ root, source: src });
    }
    if (matches.length === 0) failTrash(404, "Trash entry not found.");
    if (matches.length > 1) failTrash(400, "Trash entry id is ambiguous; specify source.");
    targetRoot = matches[0].root;
    targetSource = matches[0].source;
  }

  const trashDir = ensureTrashDir(targetRoot, false);
  if (!trashDir) failTrash(404, "Trash entry not found.");
  const entryStat = confinedStat(trashDir, id, true);
  if (entryStat === undefined) failTrash(404, "Trash entry not found.");
  if (!entryStat?.isDirectory()) failTrash(403, "Trash entry is a symlink or invalid.");
  const entryDir = join(trashDir, id);
  const meta = readTrashMeta(entryDir, id);
  if (meta.source !== targetSource) failTrash(403, "Trash entry source mismatch.");
  const payloadName = posix.basename(meta.originalRelPath);
  if (!safeSegment(payloadName)) failTrash(403, "Trash entry payload name is invalid.");
  const mime = fsMime(payloadName);
  if (!TRASH_THUMB_MIMES.has(mime)) failTrash(415, "Only image previews are supported.");

  let opened;
  try {
    opened = openFile(entryDir, payloadName);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") failTrash(404, "Trash entry payload not found.");
    failTrash(403, "Trash entry payload is a symlink or invalid.");
  }
  if (!opened) failTrash(403, "Trash entry payload is a symlink or invalid.");
  if (opened.stat.size > MAX_TRASH_THUMB_BYTES) {
    closeSync(opened.fd);
    failTrash(413, "Trash preview is too large.");
  }
  return {
    fd: opened.fd,
    stat: opened.stat,
    mime,
    modifiedAt: meta.deletedAt || opened.stat.mtime.toISOString(),
  };
}

export async function handleDarkroomTrash(req, res, roots, sendJson, readBody, owner, {
  vibesquadHome = darkroomHome(),
} = {}) {
  const fail = (status, error, extra) => sendJson(res, status, extra ? { ok: false, error, ...extra } : { ok: false, error });
  if (!owner) return fail(403, "owner-only");

  const url = new URL(req.url, "http://x");
  const action = url.pathname.split("/").at(-1);

  if (action === "trash-thumb") {
    if (req.method !== "GET") return fail(405, "method not allowed");
    try {
      const params = url.searchParams;
      if (params.has("path")) return fail(400, "path parameter is not allowed");
      const project = params.get("project");
      if (!safeProject(project)) return fail(400, "invalid project");
      const c = await confineReq(params.get("cwd"), roots);
      if (c.error) return fail(c.status ?? 400, c.error);
      const id = params.get("id");
      const source = params.get("source") || undefined;
      const thumb = openTrashThumb({ home: vibesquadHome, cwd: c.cwd, project, source, id });
      setFileReadHeaders(res, { mime: thumb.mime, modifiedAt: thumb.modifiedAt, size: thumb.stat.size });
      await pipeline(createReadStream(null, { fd: thumb.fd }), res).catch(() => {});
      return;
    } catch (error) {
      if (error instanceof DarkroomTrashError) return fail(error.status, error.message);
      if (isFileLockError(error)) return fail(503, "Darkroom is busy; please try again.");
      return fail(403, "Trash preview is unavailable.");
    }
  }

  if (action === "trash" && req.method === "GET") {
    try {
      const params = url.searchParams;
      const project = params.get("project");
      if (!safeProject(project)) return fail(400, "invalid project");
      const c = await confineReq(params.get("cwd"), roots);
      if (c.error) return fail(c.status ?? 400, c.error);
      const source = params.get("source") || undefined;
      const result = listTrashEntries({ home: vibesquadHome, cwd: c.cwd, project, source });
      return sendJson(res, 200, result);
    } catch (error) {
      if (error instanceof DarkroomTrashError) return fail(error.status, error.message);
      if (isFileLockError(error)) return fail(503, "Darkroom is busy; please try again.");
      return fail(400, "Invalid Darkroom trash request.");
    }
  }

  if (req.method !== "POST") return fail(405, "method not allowed");

  let mutationStarted = false;
  try {
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return fail(400, "Invalid request body.");
    }
    if (!safeProject(body.project)) return fail(400, "invalid project");
    const c = await confineReq(body.cwd, roots);
    if (c.error) return fail(c.status ?? 400, c.error);

    if (action === "trash") {
      const warnings = [];
      const onNote = (note) => {
        if (!warnings.includes(note)) warnings.push(note);
      };
      if (Array.isArray(body.items)) {
        if (body.items.length === 0 || body.items.length > MAX_BATCH_ITEMS) {
          return fail(400, "Invalid items list.");
        }
        // Preflight every item, drop duplicate paths, and collect generated unit locks in sorted order.
        const prepared = [];
        const seen = new Set();
        const lockMap = new Map();
        for (const item of body.items) {
          if (!item || typeof item !== "object") return fail(400, "Invalid item.");
          const root = requireRoot(vibesquadHome, c.cwd, body.project, item.source);
          const check = assertConfinedMediaPath(root, item.path, { source: item.source, mustExist: true });
          if (seen.has(check.fullPath)) continue;
          seen.add(check.fullPath);
          const gen = item.source === "generated" ? generatedUnitParts(item.path) : null;
          if (gen) {
            const key = `${root}\0${gen.dir}`;
            if (!lockMap.has(key)) lockMap.set(key, { key, root, dir: gen.dir });
          }
          prepared.push({ root, source: item.source, path: item.path, gen });
        }
        const items = await withUnitManifestLocks(lockMap.values(), async (unlockedKeys) => {
          const units = new Map();
          const staged = [];
          const committed = [];
          const moved = [];
          try {
            for (const entry of prepared) {
              const check = assertConfinedMediaPath(entry.root, entry.path, { source: entry.source, mustExist: true });
              entry.stat = check.stat;
              if (!entry.gen) continue;
              const unitKey = `${entry.root}\0${entry.gen.dir}`;
              if (unlockedKeys.has(unitKey)) continue;
              if (!units.has(unitKey)) {
                const manifest = manifestFor(entry.root, entry.gen.dir);
                units.set(unitKey, {
                  root: entry.root,
                  dir: entry.gen.dir,
                  manifest,
                  prevData: manifest ? structuredClone(manifest.data) : null,
                  changed: false,
                });
              }
              const record = units.get(unitKey);
              const manifestEntry = record.manifest?.entries.get(entry.gen.file);
              if (manifestEntry && manifestEntry.pruned !== true) {
                manifestEntry.pruned = true;
                record.changed = true;
              }
            }
            for (const { root, dir, manifest, prevData, changed } of units.values()) {
              if (changed) {
                const item = stageJson(root, `${dir}/manifest.json`, manifest.data);
                staged.push({ ...item, root, manifestPath: `${dir}/manifest.json`, prevData });
              }
            }
            for (const entry of prepared) {
              mutationStarted = true;
              const meta = await moveToTrashEntry(entry.root, entry.path, {
                source: entry.source,
                expectedStat: entry.stat,
                onNote,
              });
              moved.push({ root: entry.root, meta });
            }
            while (staged.length) {
              const item = staged.pop();
              fsOps.commitJson(item);
              committed.push(item);
            }
            return moved.map((m) => m.meta);
          } catch (error) {
            for (const s of staged) discardTemp(s.tmp);
            const rollbackErrors = [];
            for (const item of committed.reverse()) {
              try {
                fsOps.commitJson(stageJson(item.root, item.manifestPath, item.prevData));
              } catch (rbErr) {
                rollbackErrors.push(rbErr);
              }
            }
            for (const prev of moved.reverse()) {
              try {
                await restoreFromTrashEntry(prev.root, prev.meta.id, { expectedSource: prev.meta.source });
              } catch (rbErr) {
                rollbackErrors.push(rbErr);
              }
            }
            if (rollbackErrors.length > 0) {
              failTrash(500, "Trash batch failed and rollback was incomplete; some files or manifests may need review.", { stateUnknown: true });
            }
            throw error;
          }
        }, { optional: true });
        const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
        return sendJson(res, 200, {
          ok: true,
          items,
          count: items.length,
          totalBytes,
          ...(warnings.length ? { warnings } : {}),
        });
      }
      mutationStarted = true;
      const item = await moveToTrash({
        home: vibesquadHome,
        cwd: c.cwd,
        project: body.project,
        source: body.source,
        path: body.path,
        onNote,
      });
      return sendJson(res, 200, { ok: true, item, ...(warnings.length ? { warnings } : {}) });
    }

    if (action === "restore") {
      mutationStarted = true;
      const result = await restoreFromTrash({
        home: vibesquadHome,
        cwd: c.cwd,
        project: body.project,
        source: body.source,
        id: body.id,
      });
      return sendJson(res, 200, result);
    }

    if (action === "empty-trash") {
      mutationStarted = true;
      const result = await emptyTrash({
        home: vibesquadHome,
        cwd: c.cwd,
        project: body.project,
        source: body.source || undefined,
        ids: body.ids,
      });
      return sendJson(res, 200, result);
    }

    return fail(404, "unknown darkroom trash action");
  } catch (error) {
    if (error instanceof DarkroomTrashError) {
      return fail(error.status, error.message, error.stateUnknown ? { stateUnknown: true } : undefined);
    }
    if (isFileLockError(error)) return fail(503, "Darkroom is busy; please try again.");
    if (error?.status === 413) return fail(413, "Request payload too large.");
    if (mutationStarted) {
      return fail(500, "Could not finish the trash action; current state is unknown.", { stateUnknown: true });
    }
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      return fail(500, "Could not finish moving file; original copy was kept intact.");
    }
    return fail(400, "Invalid Darkroom trash request.");
  } finally {
    resetDarkroomCache();
  }
}
