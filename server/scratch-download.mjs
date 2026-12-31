import { closeSync, constants, fstatSync, lstatSync, openSync, read, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { ownerProof, useReadOnlyAuth } from "./auth.mjs";
import { isPathWithin, isProtectedPath } from "./protected-paths.mjs";
import { readRawBody } from "./request-body.mjs";
import { RELAY_MAX_RESPONSE_BYTES } from "./relay-tunnel.mjs";
import { resolveManagedScratchRoot } from "./scratch-paths.mjs";

export const SCRATCH_DOWNLOAD_PATH = "/__vibesquad/fs/download";
export const SCRATCH_ROOT_PATH = "/__vibesquad/fs/download-root";

const REFUSAL = "Only files in VibeSquad scratch folders can be downloaded";
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DIR_FLAGS = READ_FLAGS | constants.O_DIRECTORY;
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const statOptions = { bigint: true };
const fdPath = (fd) => `/proc/self/fd/${fd}`;
const assert = (condition) => { if (!condition) throw new Error(REFUSAL); };

function mountId(fd) {
  const id = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
  assert(id);
  return id;
}

function checkRoot(root, identity) {
  const entry = lstatSync(root, statOptions);
  assert(entry.isDirectory() && !entry.isSymbolicLink());
  assert(sameInode(identity, entry) && sameInode(identity, statSync(root, statOptions)));
  assert(realpathSync.native(root) === root);
}

function bindRoot(root, platform) {
  if (platform !== "linux" || root === "/" || !constants.O_NOFOLLOW || !constants.O_DIRECTORY || !constants.O_NONBLOCK) return null;
  try {
    const identity = lstatSync(root, statOptions);
    checkRoot(root, identity);
    const fd = openSync(root, DIR_FLAGS);
    try {
      assert(sameInode(identity, fstatSync(fd, statOptions)) && realpathSync.native(fdPath(fd)) === root);
      return { identity, mount: mountId(fd) };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Each open takes one name relative to an already opened directory. O_NOFOLLOW applies at every hop. */
function openScratchFile(path, root, { identity, mount }, secretsDir) {
  assert(typeof path === "string" && Buffer.byteLength(path) <= 4096 && path.startsWith(root + "/") && !/[\x00-\x1f\x7f\\]/.test(path));
  const segments = path.slice(root.length + 1).split("/");
  assert(segments.every((part) => part && part !== "." && part !== ".."));
  assert(!segments[0].startsWith("."));
  const protection = { scratchRoot: root, secretsDir };
  assert(!isProtectedPath(path, protection));

  checkRoot(root, identity);
  let dir = openSync(root, DIR_FLAGS);
  let file;
  try {
    assert(sameInode(identity, fstatSync(dir, statOptions)) && realpathSync.native(fdPath(dir)) === root && mountId(dir) === mount);
    let expected = root;
    for (const component of segments.slice(0, -1)) {
      const next = openSync(join(fdPath(dir), component), DIR_FLAGS);
      closeSync(dir);
      dir = next;
      expected = join(expected, component);
      assert(realpathSync.native(fdPath(dir)) === expected && mountId(dir) === mount);
    }

    const leaf = join(fdPath(dir), segments.at(-1));
    const entry = lstatSync(leaf, statOptions);
    assert(entry.isFile() && entry.nlink === 1n);
    assert(realpathSync.native(fdPath(dir)) === expected);
    file = openSync(leaf, READ_FLAGS);
    const st = fstatSync(file, statOptions);
    assert(st.isFile() && st.nlink === 1n && sameInode(entry, st));
    checkRoot(root, identity);
    const real = realpathSync.native(fdPath(file));
    assert(real === path && isPathWithin(root, real) && mountId(file) === mount && !isProtectedPath(real, protection));
    const out = { fd: file, size: Number(st.size) };
    file = undefined;
    return out;
  } finally {
    closeSync(dir);
    if (file !== undefined) closeSync(file);
  }
}

export function attachmentDisposition(filename) {
  const safe = filename.replace(/[\x00-\x1f\x7f/\\]/g, "_").toWellFormed();
  const fallback = safe.replace(/[^a-zA-Z0-9._ -]/g, "_");
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const readFd = promisify(read);

async function* fileChunks(fd, size) {
  let offset = 0;
  while (offset < size) {
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
    const { bytesRead } = await readFd(fd, buffer, 0, buffer.length, offset);
    if (!bytesRead) throw new Error("Scratch file shrank during download");
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function streamFile(res, fd, size) {
  try {
    await pipeline(fileChunks(fd, size), res);
  } catch {
    // pipeline destroys the response on a short read, I/O failure, or client disconnect.
  }
}

function json(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(value));
}

/** Constructed during API boot. A missing or unverifiable boot root disables downloads for this process. */
export function createScratchDownloadRoute({ root = resolveManagedScratchRoot(), platform = process.platform, secretsDir } = {}) {
  root = resolve(root);
  const binding = bindRoot(root, platform);
  return async function scratchDownload(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return json(res, 405, { error: "Method not allowed" });
    }
    // The POST owner gate checks cookie origin inside the credential lookup. Relay uses its authenticated device.
    useReadOnlyAuth(req);
    if (!ownerProof(req)) return json(res, 403, { error: "Owner access required" });
    if (req.url === SCRATCH_ROOT_PATH) return json(res, 200, { root: binding ? root : null });

    let file;
    let opened;
    try {
      assert(binding && /^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? ""));
      ({ path: file } = JSON.parse((await readRawBody(req, 32 * 1024)).toString("utf8")));
      opened = openScratchFile(file, root, binding, secretsDir);
    } catch (err) {
      return json(res, err?.status === 413 ? 413 : 403, { error: REFUSAL });
    }
    try {
      const { fd, size } = opened;
      if (size > RELAY_MAX_RESPONSE_BYTES) return json(res, 413, { error: "This file exceeds the 32 MiB download limit" });
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", size);
      res.setHeader("Content-Disposition", attachmentDisposition(basename(file)));
      await streamFile(res, fd, size);
    } finally {
      closeSync(opened.fd);
    }
  };
}
