// Conference room image attachments (idea-2700 I1). Bytes live on disk under
// <root>/<roomId>/<uuid>.<ext>; the room record holds only metadata.
// Every name on disk is server-generated. The owner's file name is display-only.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INBOX_MEDIA_MAX_PER_CARD, sniffImage } from "./inbox.mjs";

/** 3.75 MiB raw is at most 5 MB as base64 (the Claude per-image limit). */
export const CONFERENCE_IMAGE_MAX_BYTES = 3.75 * 1024 * 1024;
export const CONFERENCE_IMAGES_MAX = INBOX_MEDIA_MAX_PER_CARD;
export const IMAGE_NAME_MAX = 120;
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AttachmentError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const isAttachmentId = id => typeof id === "string" && UUID.test(id);

/** Display name: control/format/separator characters stripped, at most 120 code points. */
export function imageName(raw, mime) {
  const chars = [...String(raw ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim()];
  return chars.slice(0, IMAGE_NAME_MAX).join("").trim() || `image.${EXT[mime] ?? "img"}`;
}

/** Magic bytes decide; the declared Content-Type must name the same allowlisted type. */
export function validateImage(contentType, bytes) {
  const mime = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new AttachmentError(400, "empty attachment");
  if (bytes.length > CONFERENCE_IMAGE_MAX_BYTES) throw new AttachmentError(413, "image too large (3.75 MiB max)");
  if (!EXT[mime]) throw new AttachmentError(400, "image types only (png, jpeg, webp)");
  if (sniffImage(bytes) !== mime) throw new AttachmentError(400, "file content is not the declared image type");
  return mime;
}

/** Written into the store root on first save. No marker, no sweep: an orphan sweep never runs in a dir it did not make. */
export const ROOT_MARKER = ".conference-attachments-root";
const TEMP = /\.tmp-[0-9a-f-]{36}$/i;

const lstatOrNull = path => {
  try { return lstatSync(path); }
  catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; throw e; }
};
const realOrNull = path => {
  try { return realpathSync(path); }
  catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; throw e; }
};
/** Unlink one entry without following it. A directory is never touched here. */
function unlinkEntry(path) {
  const stat = lstatOrNull(path);
  if (!stat || stat.isDirectory()) return false;
  try { unlinkSync(path); return true; }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

export function createAttachmentStore(root) {
  const fileName = image => {
    if (!isAttachmentId(image?.id) || !EXT[image?.mime]) throw new AttachmentError(404, "image not found");
    return `${image.id}.${EXT[image.mime]}`;
  };
  /**
   * <realRoot>/<roomId> only if it is a real directory (not a symlink) whose realpath is exactly that path.
   * realRoot is pinned by the caller once per operation.
   */
  const pinnedRoomDir = (realRoot, roomId) => {
    if (!realRoot || !isAttachmentId(roomId)) return null;
    const dir = join(realRoot, roomId);
    const stat = lstatOrNull(dir);
    if (!stat?.isDirectory() || realOrNull(dir) !== dir) return null;
    return dir;
  };
  /** Stray temps from a crash between write and rename. Saves are synchronous, so no live temp can exist here. */
  const reapTemps = dir => {
    for (const name of readdirSync(dir)) if (TEMP.test(name)) unlinkEntry(join(dir, name));
  };
  /**
   * The root as every op may use it: a real directory (not a symlink) holding this store's marker file.
   * save/read/remove/removeRoom/sweep all pin through here, so a root swapped for a link is refused, never followed.
   */
  const ownedRoot = () => {
    const stat = lstatOrNull(root);
    if (!stat?.isDirectory()) return null;
    const realRoot = realOrNull(root);
    if (!realRoot || !lstatOrNull(join(realRoot, ROOT_MARKER))?.isFile()) return null;
    return realRoot;
  };

  /** Write bytes tmp-then-rename under a pinned room dir. Returns the metadata record. */
  function save(roomId, { mime, name, bytes }) {
    if (!isAttachmentId(roomId)) throw new AttachmentError(400, "invalid room id");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    // Only a root this store owns outright gets the marker, and nothing is ever written through a symlinked root.
    if (!lstatSync(root).isDirectory()) throw new AttachmentError(500, "attachment store root is not a real directory");
    try { writeFileSync(join(realpathSync(root), ROOT_MARKER), "", { flag: "wx", mode: 0o600 }); }
    catch (e) { if (e.code !== "EEXIST") throw e; }
    const realRoot = ownedRoot();
    if (!realRoot) throw new AttachmentError(500, "attachment store root is not a real directory");
    try { mkdirSync(join(realRoot, roomId), { mode: 0o700 }); }
    catch (e) { if (e.code !== "EEXIST") throw e; }
    const dir = pinnedRoomDir(realRoot, roomId);
    if (!dir) throw new AttachmentError(400, "invalid attachment dir");
    reapTemps(dir);
    const record = {
      id: randomUUID(), name: imageName(name, mime), mime, bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const file = join(dir, fileName(record));
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
      renameSync(tmp, file);
    } catch (e) {
      unlinkEntry(tmp);
      throw e;
    }
    return record;
  }

  /**
   * Read one stored image; the resolved path must stay inside <root>/<roomId>/.
   * The bytes are served only if they still sniff as the recorded type and hash to the recorded sha256.
   */
  function read(roomId, image) {
    let fd;
    try {
      if (!isAttachmentId(roomId)) throw new AttachmentError(400, "invalid room id");
      const dir = pinnedRoomDir(ownedRoot(), roomId);
      if (!dir) throw new AttachmentError(404, "image not found");
      fd = openSync(join(dir, fileName(image)), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > CONFERENCE_IMAGE_MAX_BYTES) throw new AttachmentError(404, "image not found");
      const bytes = Buffer.alloc(stat.size);
      let used = 0;
      while (used < bytes.length) {
        const count = readSync(fd, bytes, used, bytes.length - used, null);
        if (!count) break;
        used += count;
      }
      const data = bytes.subarray(0, used);
      if (sniffImage(data) !== image.mime || typeof image.sha256 !== "string"
        || createHash("sha256").update(data).digest("hex") !== image.sha256) throw new AttachmentError(404, "image not found");
      return data;
    } catch (e) {
      if (e instanceof AttachmentError) throw e;
      throw new AttachmentError(404, "image not found");
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** Unlink these images' files (never following a link) from a real room dir. A symlinked root or room dir is left alone. */
  function remove(roomId, images) {
    const dir = pinnedRoomDir(ownedRoot(), roomId);
    if (!dir) return;
    for (const image of images ?? []) {
      try { unlinkEntry(join(dir, fileName(image))); }
      catch (e) { if (!(e instanceof AttachmentError)) console.warn("conference attachment cleanup failed", e); }
    }
  }

  /** Remove one room's entry: a symlink is unlinked itself, only a real room dir is removed recursively. */
  function removeEntry(realRoot, name) {
    if (!realRoot || !isAttachmentId(name)) return false;
    const path = join(realRoot, name);
    const stat = lstatOrNull(path);
    if (!stat) return false;
    if (!stat.isDirectory()) return unlinkEntry(path);
    if (realOrNull(path) !== path) return false;
    rmSync(path, { recursive: true, force: true }); // rm never follows links inside the tree
    return true;
  }

  function removeRoom(roomId) {
    removeEntry(ownedRoot(), roomId);
  }

  /**
   * Delete every room entry under the root whose room id is gone; reap stray temps in live rooms.
   * Only uuid names are ever touched, and only in a real root carrying the marker. Synchronous: no upload can interleave.
   */
  function sweep(liveRoomIds) {
    if (!Array.isArray(liveRoomIds)) return [];
    const realRoot = ownedRoot();
    if (!realRoot) return [];
    const live = new Set(liveRoomIds);
    const removed = [];
    for (const name of readdirSync(realRoot)) {
      if (!isAttachmentId(name)) continue;
      if (live.has(name)) {
        const dir = pinnedRoomDir(realRoot, name);
        if (dir) reapTemps(dir);
      } else if (removeEntry(realRoot, name)) removed.push(name);
    }
    return removed;
  }

  return { root, read, remove, removeRoom, save, sweep };
}
