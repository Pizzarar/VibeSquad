import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeSync,
} from "node:fs";
import { join, posix, sep } from "node:path";
import {
  commitJson, confinedStat, darkroomHome, manifestFor, openFile, resetDarkroomCache,
  safeMedia, safeProject, safeSegment, sourceRoot, stageJson, withUnitManifestLock,
} from "./darkroom-assets.mjs";
import { confineReq } from "./file-search.mjs";

const ALLOWED_SOURCES = new Set(["generated", "scratch", "repo-scratch", "project"]);
const TRASH_DIR_NAME = ".trash";
const META_FILE_NAME = "meta.json";
const MAX_META_BYTES = 64 * 1024;
const MAX_BATCH_ITEMS = 2000;
const MAX_HASH_CHUNK = 64 * 1024;
const SAFE_TRASH_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export class DarkroomTrashError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function failTrash(status, message) {
  throw new DarkroomTrashError(status, message);
}

function isSafeTrashId(id) {
  return typeof id === "string" && SAFE_TRASH_ID.test(id);
}

function validateSource(source) {
  if (!ALLOWED_SOURCES.has(source)) {
    failTrash(400, "Invalid Darkroom source.");
  }
  return source;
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

function ensureParentDirsConfined(root, relPath, source) {
  assertNoRootGit(root, source);
  const parts = relPath.split("/");
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    if (!safeSegment(part)) failTrash(403, "Invalid restore path segment.");
    const target = join(parent, part);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (!existing) {
      mkdirSync(target, { mode: 0o755 });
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
  return parent;
}

function ensureTrashDir(root, create = false) {
  if (realpathSync(root) !== root) {
    failTrash(403, "Root is redirected.");
  }
  const trashPath = join(root, TRASH_DIR_NAME);
  const existing = lstatSync(trashPath, { throwIfNoEntry: false });
  if (!existing) {
    if (!create) return null;
    mkdirSync(trashPath, { mode: 0o700 });
  }
  const st = confinedStat(root, TRASH_DIR_NAME, false);
  if (!st?.isDirectory()) {
    failTrash(403, "Trash folder is a symlink or invalid.");
  }
  const realTrash = realpathSync(trashPath);
  if (!realTrash.startsWith(root + sep) || realTrash !== trashPath) {
    failTrash(403, "Trash folder escapes root.");
  }
  return trashPath;
}

function hashOpenedFile(fd, expectedSize) {
  const hash = createHash("sha256");
  const chunkSize = Math.min(MAX_HASH_CHUNK, Math.max(1, expectedSize || MAX_HASH_CHUNK));
  const buf = Buffer.allocUnsafe(chunkSize);
  let total = 0;
  while (true) {
    const bytesRead = readSync(fd, buf, 0, buf.length, total);
    if (bytesRead === 0) break;
    hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    total += bytesRead;
  }
  return { sha256: hash.digest("hex"), bytes: total };
}

function copyFileExclusive(srcFd, srcPath, destPath, expectedStat) {
  const destFd = openSync(
    destPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let committed = false;
  try {
    const chunkSize = Math.min(MAX_HASH_CHUNK, Math.max(1, expectedStat.size || MAX_HASH_CHUNK));
    const buf = Buffer.allocUnsafe(chunkSize);
    let pos = 0;
    while (true) {
      const bytesRead = readSync(srcFd, buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        offset += writeSync(destFd, buf, offset, bytesRead - offset);
      }
      pos += bytesRead;
    }
    fsyncSync(destFd);
    committed = true;
  } finally {
    closeSync(destFd);
    if (!committed) {
      try { unlinkSync(destPath); } catch { /* best effort */ }
    }
  }
  const curSrc = lstatSync(srcPath, { throwIfNoEntry: false });
  if (!curSrc || curSrc.isSymbolicLink() || !curSrc.isFile() || curSrc.dev !== expectedStat.dev || curSrc.ino !== expectedStat.ino) {
    try { unlinkSync(destPath); } catch { /* best effort */ }
    failTrash(403, "Source file changed during move.");
  }
  unlinkSync(srcPath);
}

function moveFileNoOverwrite(srcPath, destPath, expectedStat) {
  // Prefer hard link + unlink on the same filesystem: atomic AND fails with EEXIST
  // without overwriting an existing file or dangling symlink.
  try {
    linkSync(srcPath, destPath);
    const curSrc = lstatSync(srcPath, { throwIfNoEntry: false });
    if (!curSrc || curSrc.isSymbolicLink() || !curSrc.isFile() || curSrc.dev !== expectedStat.dev || curSrc.ino !== expectedStat.ino) {
      try { unlinkSync(destPath); } catch { /* best effort */ }
      failTrash(403, "Source file changed during move.");
    }
    unlinkSync(srcPath);
    return;
  } catch (error) {
    if (error?.code === "EEXIST") {
      failTrash(409, "Destination file already exists.");
    }
    if (error?.code !== "EXDEV" && error?.code !== "EPERM" && error?.code !== "ENOTSUP" && error?.code !== "EMLINK") {
      throw error;
    }
  }
  // Cross-device or non-hardlinkable filesystem fallback: O_EXCL copy + fsync + unlink.
  const opened = openSync(srcPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const fstat = fstatSync(opened);
    if (!fstat.isFile() || fstat.dev !== expectedStat.dev || fstat.ino !== expectedStat.ino) {
      failTrash(403, "Source file changed during move.");
    }
    copyFileExclusive(opened, srcPath, destPath, expectedStat);
  } finally {
    closeSync(opened);
  }
}

function readTrashMeta(entryDir, id) {
  const opened = openFile(entryDir, META_FILE_NAME);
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

function discardTemp(tmp) {
  try { unlinkSync(tmp); } catch { /* best effort */ }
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
  for (const name of names) {
    unlinkSync(join(entryDir, name));
  }
  rmdirSync(entryDir);
}

/**
 * Synchronously move a single confined media file into `<root>/.trash/<id>/`
 * with `meta.json` recording `{ id, originalRelPath, source, sha256, bytes, deletedAt }`.
 * Used both by the `/__vibesquad/darkroom/trash` route and by `pruneAssets`.
 */
export function moveToTrashSync(root, relPath, { source } = {}) {
  validateSource(source);
  const check = assertConfinedMediaPath(root, relPath, { source, mustExist: true });

  const opened = openFile(root, relPath);
  if (!opened) {
    failTrash(403, "Source asset is not allowed.");
  }
  let sha256;
  let bytes;
  let fileStat;
  try {
    if (opened.stat.dev !== check.stat.dev || opened.stat.ino !== check.stat.ino) {
      failTrash(403, "Source asset changed during inspection.");
    }
    ({ sha256, bytes } = hashOpenedFile(opened.fd, opened.stat.size));
    fileStat = opened.stat;
  } finally {
    closeSync(opened.fd);
  }

  const trashDir = ensureTrashDir(root, true);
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
  let staged;
  let moved = false;

  try {
    staged = stageJson(entryDir, META_FILE_NAME, meta);
    // Re-verify the source path immediately before moving.
    const latest = assertConfinedMediaPath(root, relPath, { source, mustExist: true });
    if (latest.stat.dev !== fileStat.dev || latest.stat.ino !== fileStat.ino) {
      failTrash(403, "Source asset changed before move.");
    }
    try {
      renameSync(check.fullPath, destPath);
    } catch (error) {
      if (error?.code !== "EXDEV") throw error;
      moveFileNoOverwrite(check.fullPath, destPath, fileStat);
    }
    moved = true;
    commitJson(staged);
    staged = undefined;
    return meta;
  } catch (error) {
    if (staged) discardTemp(staged.tmp);
    if (moved) {
      try {
        const trashedStat = lstatSync(destPath);
        moveFileNoOverwrite(destPath, check.fullPath, trashedStat);
      } catch {
        // Leave file safely inside .trash if rollback fails.
      }
    }
    try {
      if (readdirSync(entryDir).length === 0) rmdirSync(entryDir);
    } catch { /* best effort */ }
    throw error;
  }
}

/**
 * Synchronously restore a verified trash entry by ID back to its `originalRelPath`.
 * Refuses symlinks, `.git`, escapes, tampered checksums, or existing targets (409).
 */
export function restoreFromTrashEntrySync(root, id, { expectedSource } = {}) {
  if (!isSafeTrashId(id)) {
    failTrash(400, "Invalid trash entry id.");
  }
  const trashDir = ensureTrashDir(root, false);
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
  const openedPayload = openFile(entryDir, payloadName);
  if (!openedPayload) {
    failTrash(403, "Trash entry payload is missing or redirected.");
  }
  let payloadStat;
  try {
    const { sha256, bytes } = hashOpenedFile(openedPayload.fd, openedPayload.stat.size);
    if (sha256 !== meta.sha256 || bytes !== meta.bytes) {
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
  ensureParentDirsConfined(root, meta.originalRelPath, meta.source);
  const recheck = assertConfinedMediaPath(root, meta.originalRelPath, {
    source: meta.source,
    mustNotExist: true,
  });

  const payloadPath = join(entryDir, payloadName);
  moveFileNoOverwrite(payloadPath, recheck.fullPath || targetCheck.fullPath, payloadStat);

  try {
    unlinkEntryContents(entryDir, payloadName);
  } catch {
    // Payload is already restored cleanly; leave any unexpected file untouched.
  }

  return meta;
}

function clearGeneratedPrunedFlag(home, project, relPath) {
  const [lane, unit, ...rest] = relPath.split("/");
  if (!lane || !unit || !rest.length) return Promise.resolve();
  const root = sourceRoot([home, "generated", project]);
  if (!root) return Promise.resolve();
  const dir = `${lane}/${unit}`;
  const file = rest.join("/");
  return withUnitManifestLock(root, dir, (locked) => {
    if (!locked) return;
    const manifest = manifestFor(root, dir);
    const entry = manifest?.entries.get(file);
    if (entry && entry.pruned === true) {
      delete entry.pruned;
      commitJson(stageJson(root, `${dir}/manifest.json`, manifest.data));
    }
  }, { optional: true }).catch(() => {});
}

export function listTrashEntries({ home = darkroomHome(), cwd, project, source } = {}) {
  if (!safeProject(project)) failTrash(400, "Invalid project.");
  const sources = source ? [validateSource(source)] : [...ALLOWED_SOURCES];
  const items = [];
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
      if (!isSafeTrashId(name)) continue;
      let st;
      try {
        st = confinedStat(trashDir, name, true);
      } catch {
        continue;
      }
      if (!st?.isDirectory()) continue;
      try {
        const meta = readTrashMeta(join(trashDir, name), name);
        if (meta.source !== src) continue;
        items.push(meta);
        totalBytes += meta.bytes;
      } catch {
        // Skip corrupt or tampered metadata during listing.
      }
    }
  }

  items.sort((a, b) => {
    const cmp = b.deletedAt.localeCompare(a.deletedAt);
    return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
  });
  return { ok: true, items, totalBytes, count: items.length };
}

export function moveToTrash({ home = darkroomHome(), cwd, project, source, path }) {
  if (!safeProject(project)) failTrash(400, "Invalid project.");
  const root = requireRoot(home, cwd, project, source);
  return moveToTrashSync(root, path, { source });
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

  const meta = restoreFromTrashEntrySync(targetRoot, id, { expectedSource: targetSource });
  if (meta.source === "generated") {
    await clearGeneratedPrunedFlag(home, project, meta.originalRelPath);
  }
  return { ok: true, ...meta };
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

export function emptyTrash({ home = darkroomHome(), cwd, project, source, ids } = {}) {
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
  const targets = [];
  const requestedIds = ids ? new Set(ids) : null;
  const foundIds = new Set();

  // Preflight every entry before unlinking anything so any symlink/tampered entry
  // rejects the whole empty-trash call without partial deletion.
  for (const src of sources) {
    const root = resolveExistingRoot(home, cwd, project, src);
    if (!root) continue;
    const trashDir = ensureTrashDir(root, false);
    if (!trashDir) continue;
    const names = requestedIds ? [...requestedIds] : readdirSync(trashDir);
    for (const name of names) {
      const checked = preflightTrashEntryForDelete(trashDir, name);
      if (!checked) continue;
      foundIds.add(name);
      targets.push(checked);
    }
  }

  if (requestedIds) {
    for (const id of requestedIds) {
      if (!foundIds.has(id)) failTrash(404, "Trash entry not found.");
    }
  }

  let reclaimedCount = 0;
  let reclaimedBytes = 0;
  for (const target of targets) {
    unlinkEntryContents(target.entryDir, target.payloadName);
    reclaimedCount += 1;
    reclaimedBytes += target.bytes;
  }
  return { ok: true, reclaimedCount, reclaimedBytes };
}

export async function handleDarkroomTrash(req, res, roots, sendJson, readBody, owner, {
  vibesquadHome = darkroomHome(),
} = {}) {
  const fail = (status, error) => sendJson(res, status, { ok: false, error });
  if (!owner) return fail(403, "owner-only");

  const url = new URL(req.url, "http://x");
  const action = url.pathname.split("/").at(-1);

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
      return fail(400, "Invalid Darkroom trash request.");
    }
  }

  if (req.method !== "POST") return fail(405, "method not allowed");

  try {
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return fail(400, "Invalid request body.");
    }
    if (!safeProject(body.project)) return fail(400, "invalid project");
    const c = await confineReq(body.cwd, roots);
    if (c.error) return fail(c.status ?? 400, c.error);

    if (action === "trash") {
      if (Array.isArray(body.items)) {
        if (body.items.length === 0 || body.items.length > MAX_BATCH_ITEMS) {
          return fail(400, "Invalid items list.");
        }
        // Preflight every item before moving any file.
        const prepared = [];
        for (const item of body.items) {
          if (!item || typeof item !== "object") return fail(400, "Invalid item.");
          const root = requireRoot(vibesquadHome, c.cwd, body.project, item.source);
          assertConfinedMediaPath(root, item.path, { source: item.source, mustExist: true });
          prepared.push({ root, source: item.source, path: item.path });
        }
        const moved = [];
        try {
          for (const entry of prepared) {
            const meta = moveToTrashSync(entry.root, entry.path, { source: entry.source });
            moved.push({ root: entry.root, meta });
          }
        } catch (error) {
          for (const prev of moved.reverse()) {
            try { restoreFromTrashEntrySync(prev.root, prev.meta.id, { expectedSource: prev.meta.source }); } catch { /* best effort */ }
          }
          throw error;
        }
        const items = moved.map((m) => m.meta);
        const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
        return sendJson(res, 200, { ok: true, items, count: items.length, totalBytes });
      }
      const item = moveToTrash({
        home: vibesquadHome,
        cwd: c.cwd,
        project: body.project,
        source: body.source,
        path: body.path,
      });
      return sendJson(res, 200, { ok: true, item });
    }

    if (action === "restore") {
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
      const result = emptyTrash({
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
    if (error instanceof DarkroomTrashError) return fail(error.status, error.message);
    if (error?.status === 413) return fail(413, "Request payload too large.");
    return fail(400, "Invalid Darkroom trash request.");
  } finally {
    resetDarkroomCache();
  }
}
