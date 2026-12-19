// Conference room image attachments (idea-2700 I1). Bytes live on disk under
// <root>/<roomId>/<uuid>.<ext>; the room record holds only metadata.
// Every name on disk is server-generated. The owner's file name is display-only.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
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

function inside(parent, child) {
  const rel = relative(parent, child);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export function createAttachmentStore(root) {
  const roomDir = roomId => {
    if (!isAttachmentId(roomId)) throw new AttachmentError(400, "invalid room id");
    return join(root, roomId);
  };
  const fileName = image => {
    if (!isAttachmentId(image?.id) || !EXT[image?.mime]) throw new AttachmentError(404, "image not found");
    return `${image.id}.${EXT[image.mime]}`;
  };

  /** Write bytes tmp-then-rename under a realpath-checked room dir. Returns the metadata record. */
  function save(roomId, { mime, name, bytes }) {
    const dir = roomDir(roomId);
    mkdirSync(dir, { recursive: true });
    const realRoot = realpathSync(root);
    const realDir = realpathSync(dir);
    if (!inside(realRoot, realDir) || relative(realRoot, realDir) !== roomId) throw new AttachmentError(400, "invalid attachment dir");
    const record = {
      id: randomUUID(), name: imageName(name, mime), mime, bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const file = join(realDir, fileName(record));
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
      renameSync(tmp, file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return record;
  }

  /** Read one stored image; the resolved path must stay inside <root>/<roomId>/. */
  function read(roomId, image) {
    const dir = roomDir(roomId);
    let fd;
    try {
      const realDir = realpathSync(dir);
      const target = realpathSync(join(dir, fileName(image)));
      if (!inside(realpathSync(root), realDir) || !inside(realDir, target) || relative(realDir, target) !== fileName(image)) {
        throw new AttachmentError(404, "image not found");
      }
      fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > CONFERENCE_IMAGE_MAX_BYTES) throw new AttachmentError(404, "image not found");
      const bytes = Buffer.alloc(stat.size);
      let used = 0;
      while (used < bytes.length) {
        const count = readSync(fd, bytes, used, bytes.length - used, null);
        if (!count) break;
        used += count;
      }
      return bytes.subarray(0, used);
    } catch (e) {
      if (e instanceof AttachmentError) throw e;
      throw new AttachmentError(404, "image not found");
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  function remove(roomId, images) {
    if (!isAttachmentId(roomId)) return;
    for (const image of images ?? []) {
      try { rmSync(join(roomDir(roomId), fileName(image)), { force: true }); }
      catch (e) { if (!(e instanceof AttachmentError)) console.warn("conference attachment cleanup failed", e); }
    }
  }

  function removeRoom(roomId) {
    if (isAttachmentId(roomId)) rmSync(roomDir(roomId), { recursive: true, force: true });
  }

  /** Delete every entry under the root whose room id is gone. Synchronous on purpose: no upload can interleave. */
  function sweep(liveRoomIds) {
    const live = new Set(liveRoomIds);
    let entries;
    try { entries = readdirSync(root); }
    catch (e) { if (e.code === "ENOENT") return []; throw e; }
    const removed = entries.filter(name => !live.has(name));
    for (const name of removed) rmSync(join(root, name), { recursive: true, force: true });
    return removed;
  }

  return { root, read, remove, removeRoom, save, sweep };
}
