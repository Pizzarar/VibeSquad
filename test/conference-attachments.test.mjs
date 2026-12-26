import "./setup/hermetic.mjs";
import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateJsonFile } from "../server/file-lock.mjs";
import { guestSeats } from "../server/council-ask.mjs";
import { CONFERENCE_ROOMS_KEEP, CONFERENCE_ROUNDS_KEEP, createConferenceRoom } from "../server/conference-room.mjs";
import { CONFERENCE_IMAGE_MAX_BYTES, CONFERENCE_IMAGES_MAX, ROOT_MARKER, createAttachmentStore, imageName } from "../server/conference-attachments.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const caps = () => ({ disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true });
const guest = guestSeats(caps()).find(s => s.available);
const spec = { title: "Shots", squad: "alpha", lineup: [guest] };
const final = () => ({ ok: true, text: "ok\n\n```slate\nsummary\n```" });
let opts, service, root;
beforeEach(() => {
  opts = { baseHome: mkdtempSync(join(tmpdir(), "conference-img-")), capOpts: caps(), runGuest: async () => final() };
  root = join(opts.baseHome, "conference-attachments");
  service = createConferenceRoom(opts);
});
const stored = () => JSON.parse(readFileSync(join(opts.baseHome, "conference-rooms.json"), "utf8")).rooms;

const pad = (head, size = 64) => Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), 7)]);
const PNG = (size) => pad(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), size);
const JPEG = () => pad(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
const WEBP = () => pad(Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "latin1"));
const GIF = () => pad(Buffer.from("GIF89a", "latin1"));
const SVG = () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

const middleware = createVibesquadMiddleware(process.env.VIBESQUAD_HOME, {
  get conferenceRoom() { return service; },
  verifyAgent: async ({ id }) => ({ id, team: "alpha", role: "lead" }),
});
const srv = http.createServer((req, res) => middleware(req, res, () => { res.writeHead(404).end(); }));
await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
after(() => new Promise(resolve => srv.close(resolve)));
const owner = { "x-vibesquad-token": getLocalToken() };
const url = path => `http://127.0.0.1:${srv.address().port}/__vibesquad/conference/${path}`;
async function upload(roomId, bytes, mime, name = "shot.png", headers = owner) {
  const res = await fetch(url(`rooms/${roomId}/attachments?name=${encodeURIComponent(name)}`), {
    method: "POST", headers: { connection: "close", ...headers, ...(mime ? { "content-type": mime } : {}) }, body: bytes,
  });
  return { status: res.status, ...await res.json() };
}
async function call(method, path, headers = owner) {
  const res = await fetch(url(path), { method, headers: { connection: "close", ...headers } });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, headers: res.headers, ...(type.startsWith("application/json") ? await res.json() : { body: Buffer.from(await res.arrayBuffer()) }) };
}
const roomFiles = id => existsSync(join(root, id)) ? readdirSync(join(root, id)).sort() : [];

test("PNG, JPEG and WebP are stored by uuid with metadata only; GET serves bytes inline with nosniff", async () => {
  const room = await service.create(spec);
  assert.deepEqual(room.pendingImages, []);
  assert.equal(existsSync(root), false, "no attachments dir until the first upload");
  const inputs = [[PNG(), "image/png", "png"], [JPEG(), "image/jpeg; charset=binary", "jpg"], [WEBP(), "image/webp", "webp"]];
  const added = [];
  for (const [bytes, mime, ext] of inputs) {
    const res = await upload(room.id, bytes, mime, "../../etc/passwd." + ext);
    assert.equal(res.status, 200, res.error);
    const { image } = res;
    assert.deepEqual(Object.keys(image).sort(), ["bytes", "id", "mime", "name", "sha256"]);
    assert.match(image.id, /^[0-9a-f-]{36}$/);
    assert.equal(image.mime, mime.split(";")[0]);
    assert.equal(image.bytes, bytes.length);
    assert.equal(image.name, "../../etc/passwd." + ext, "the name is display-only");
    assert.ok(existsSync(join(root, room.id, `${image.id}.${ext}`)));
    added.push([image, bytes]);
  }
  assert.deepEqual(roomFiles(room.id), added.map(([i]) => `${i.id}.${{ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[i.mime]}`).sort());
  assert.ok(!roomFiles(room.id).some(f => f.includes("passwd")), "stored name never derives from the owner name");
  const raw = readFileSync(join(opts.baseHome, "conference-rooms.json"), "utf8");
  for (const [, bytes] of added) assert.ok(!raw.includes(bytes.toString("base64").slice(0, 40)), "no binary in the room JSON");
  assert.deepEqual(stored()[0].pendingImages, added.map(([i]) => i));
  for (const [image, bytes] of added) {
    const res = await call("GET", `rooms/${room.id}/attachments/${image.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, bytes);
    assert.equal(res.headers.get("content-type"), image.mime);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-disposition"), /^inline\b/);
    assert.match(res.headers.get("content-security-policy"), /sandbox/);
  }
});

test("refuses SVG, GIF, renamed text, type mismatch, missing type (400), oversize (413) and a 5th image (400)", async () => {
  const { id } = await service.create(spec);
  for (const [bytes, mime] of [
    [SVG(), "image/svg+xml"], [SVG(), "image/png"], [GIF(), "image/gif"], [GIF(), "image/png"],
    [Buffer.from("hello, I am a text file"), "image/png"], [PNG(), "image/jpeg"], [JPEG(), "image/webp"],
    [PNG(), undefined], [PNG(), "text/html"], [Buffer.alloc(0), "image/png"],
  ]) assert.equal((await upload(id, bytes, mime)).status, 400, `${mime} ${bytes.subarray(0, 6)}`);
  assert.equal((await upload(id, PNG(CONFERENCE_IMAGE_MAX_BYTES + 1), "image/png")).status, 413);
  // Chunked (no Content-Length) bodies hit the route's own raw reader cap.
  const big = PNG(CONFERENCE_IMAGE_MAX_BYTES + 1);
  const chunked = await fetch(url(`rooms/${id}/attachments?name=big.png`), {
    method: "POST", headers: { connection: "close", ...owner, "content-type": "image/png" }, duplex: "half",
    body: new ReadableStream({ start(c) { for (let i = 0; i < big.length; i += 65536) c.enqueue(big.subarray(i, i + 65536)); c.close(); } }),
  });
  assert.deepEqual({ status: chunked.status, ...await chunked.json() }, { status: 413, ok: false, error: "image too large (3.75 MiB max)" });
  assert.equal(CONFERENCE_IMAGE_MAX_BYTES, 3_932_160);
  assert.deepEqual(roomFiles(id), [], "refused uploads leave nothing on disk");
  assert.equal((await upload(id, PNG(CONFERENCE_IMAGE_MAX_BYTES), "image/png")).status, 200, "exactly the cap is fine");
  for (let i = 1; i < CONFERENCE_IMAGES_MAX; i++) assert.equal((await upload(id, PNG(), "image/png")).status, 200);
  assert.deepEqual(await upload(id, PNG(), "image/png"), { status: 400, ok: false, error: "at most 4 images per pitch" });
  assert.equal(stored()[0].pendingImages.length, 4);
  assert.equal(roomFiles(id).length, 4);
  // The service refuses oversize bytes too, whatever the route reader let through.
  await assert.rejects(service.addImage(id, { mime: "image/png", bytes: PNG(CONFERENCE_IMAGE_MAX_BYTES + 1) }), { status: 413 });
});

test("concurrent uploads never exceed the pending cap or leave stray files", async () => {
  const { id } = await service.create(spec);
  const results = await Promise.all(Array.from({ length: 7 }, () => upload(id, PNG(), "image/png")));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 200, 200, 200, 400, 400, 400]);
  assert.equal(stored()[0].pendingImages.length, 4);
  assert.deepEqual(roomFiles(id), stored()[0].pendingImages.map(i => `${i.id}.png`).sort());
});

test("every attachment route refuses non-owners", async () => {
  const { id } = await service.create(spec);
  const { image } = await upload(id, PNG(), "image/png");
  const agent = { "x-vs-agent-id": "rn-test", "x-vs-agent-token": "verified" };
  for (const headers of [{}, agent, { ...owner, ...agent }, { "x-vibesquad-token": "wrong" }]) {
    assert.equal((await upload(id, PNG(), "image/png", "x.png", headers)).status, 403);
    assert.equal((await call("GET", `rooms/${id}/attachments/${image.id}`, headers)).status, 403);
    assert.equal((await call("DELETE", `rooms/${id}/attachments/${image.id}`, headers)).status, 403);
  }
  assert.equal(stored()[0].pendingImages.length, 1);
  assert.equal(roomFiles(id).length, 1);
});

test("traversal, odd ids, tampered records and symlinks never escape the room directory", async () => {
  const { id } = await service.create(spec);
  const { image } = await upload(id, PNG(), "image/png");
  writeFileSync(join(opts.baseHome, "secret.png"), PNG());
  for (const path of [
    `rooms/${id}/attachments/..%2F..%2Fconference-rooms.json`, `rooms/${id}/attachments/${image.id}.png`,
    `rooms/${id}/attachments/%2e%2e`, `rooms/..%2F${id}/attachments/${image.id}`, `rooms/${id}/attachments/${image.id}/x`,
  ]) assert.equal((await call("GET", path)).status, 404, path);
  assert.equal((await call("GET", `rooms/${id}/attachments/${randomUUID()}`)).status, 404);
  assert.equal((await call("GET", `rooms/${randomUUID()}/attachments/${image.id}`)).status, 404);
  assert.equal((await upload("not-a-room", PNG(), "image/png")).status, 404);
  // A tampered record cannot steer the path.
  await updateJsonFile(join(opts.baseHome, "conference-rooms.json"), ({ rooms }) => {
    rooms[0].pendingImages.push({ id: "../../secret", name: "x", mime: "image/png", bytes: 1, sha256: "" },
      { id: randomUUID(), name: "x", mime: "text/html", bytes: 1, sha256: "" });
  });
  assert.equal((await call("GET", `rooms/${id}/attachments/..%2F..%2Fsecret`)).status, 404);
  const htmlId = stored()[0].pendingImages[2].id;
  assert.equal((await call("GET", `rooms/${id}/attachments/${htmlId}`)).status, 404);
  // A file swapped for a symlink to outside is refused.
  const file = join(root, id, `${image.id}.png`);
  rmSync(file);
  symlinkSync(join(opts.baseHome, "secret.png"), file);
  assert.equal((await call("GET", `rooms/${id}/attachments/${image.id}`)).status, 404);
  // A room dir swapped for a symlink is refused for writes too.
  rmSync(join(root, id), { recursive: true });
  const outside = mkdtempSync(join(tmpdir(), "conference-outside-"));
  symlinkSync(outside, join(root, id));
  assert.equal((await upload(id, PNG(), "image/png")).status, 400);
  assert.deepEqual(readdirSync(outside), []);
});

test("names drop control characters and cap at 120; DELETE removes pending images only", async () => {
  assert.equal(imageName("a\u0000b\u001b[31mc‮ d.png\n", "image/png"), "ab[31mcd.png");
  assert.equal(imageName("\u0007\t ", "image/jpeg"), "image.jpg");
  assert.equal([...imageName("界".repeat(200) + "😀", "image/png")].length, 120);
  const { id } = await service.create(spec);
  const { image } = await upload(id, PNG(), "image/png", "x".repeat(300) + "\r\n.png");
  assert.equal(image.name, "x".repeat(120));
  const second = (await upload(id, JPEG(), "image/jpeg", "keep.jpg")).image;
  const deleted = await call("DELETE", `rooms/${id}/attachments/${image.id}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.room.pendingImages, [second]);
  assert.deepEqual(roomFiles(id), [`${second.id}.jpg`]);
  assert.equal((await call("DELETE", `rooms/${id}/attachments/${image.id}`)).status, 404);
  assert.equal((await call("PATCH", `rooms/${id}/attachments/${second.id}`)).status, 405);
  // Starting a round moves staged images onto that round; they can no longer be deleted but still serve.
  const { round, room } = await service.round(id, { message: "look" });
  assert.deepEqual(round.images, [second]);
  assert.deepEqual(room.pendingImages, []);
  const { headers: _h, ...sent } = await call("DELETE", `rooms/${id}/attachments/${second.id}`);
  assert.deepEqual(sent, { status: 409, ok: false, error: "image was already sent with a pitch" });
  assert.equal((await call("GET", `rooms/${id}/attachments/${second.id}`)).status, 200);
  const next = await service.round(id, { message: "again" });
  assert.equal(next.round.images, undefined, "images belong to one pitch only");
});

test("pending images survive a restart (fresh createConferenceRoom)", async () => {
  const { id } = await service.create(spec);
  const { image } = await upload(id, WEBP(), "image/webp", "after-restart.webp");
  service = createConferenceRoom({ ...opts });
  assert.deepEqual(service.get(id).pendingImages, [image]);
  const res = await call("GET", `rooms/${id}/attachments/${image.id}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, WEBP());
});

test("eviction removes the room dir, round trim removes dropped files, upload sweeps orphan dirs", async () => {
  opts.runGuest = async () => final();
  const first = await service.create(spec);
  const a = (await upload(first.id, PNG(), "image/png")).image;
  // Round trim: the first round's image goes once it falls out of the kept window.
  const keep = await service.create(spec);
  const b = (await upload(keep.id, PNG(), "image/png")).image;
  await service.round(keep.id, { message: "0" });
  for (let i = 1; i < CONFERENCE_ROUNDS_KEEP; i++) await service.round(keep.id, { message: String(i) });
  assert.deepEqual(roomFiles(keep.id), [`${b.id}.png`]);
  await service.round(keep.id, { message: "drops round 0" });
  assert.deepEqual(roomFiles(keep.id), []);
  assert.equal(service.get(keep.id).rounds.length, CONFERENCE_ROUNDS_KEEP);
  // Eviction: filling the room list drops the oldest room and its files.
  assert.deepEqual(roomFiles(first.id), [`${a.id}.png`]);
  for (let i = 3; i <= CONFERENCE_ROOMS_KEEP; i++) await service.create({ ...spec, title: String(i) });
  assert.ok(existsSync(join(root, first.id)));
  await service.create({ ...spec, title: "evicts first" });
  assert.equal(stored().some(r => r.id === first.id), false);
  assert.equal(existsSync(join(root, first.id)), false);
  // Orphan sweep: a stray dir (dead room id) goes on the next upload; live rooms, the marker and non-uuid names stay.
  const stray = join(root, randomUUID());
  mkdirSync(stray);
  writeFileSync(join(stray, "x.png"), PNG());
  writeFileSync(join(root, "junk"), "x");
  const live = stored().at(-1).id;
  await upload(live, PNG(), "image/png");
  assert.equal(existsSync(stray), false);
  assert.equal(existsSync(join(root, "junk")), true, "sweep only ever touches uuid names");
  assert.equal(existsSync(join(root, ROOT_MARKER)), true);
  assert.equal(roomFiles(live).length, 1);
  // Archive keeps the files.
  await service.patch(live, { archived: true });
  assert.equal(roomFiles(live).length, 1);
});

// ---- Review fixes (rn-abf5f781798c): deletes are contained against symlinks, temps are reaped, bad room files never sweep.

const tree = dir => readdirSync(dir, { recursive: true }).map(String).sort();
/** A dir that looks like ~/.vibesquad: a token, the room file and a uuid-named dir that must all survive. */
function victimHome() {
  const dir = mkdtempSync(join(tmpdir(), "conference-victim-"));
  writeFileSync(join(dir, "local-token"), "secret");
  writeFileSync(join(dir, "conference-rooms.json"), "{}");
  mkdirSync(join(dir, randomUUID()));
  writeFileSync(join(dir, randomUUID()), "uuid-named file");
  return dir;
}
const present = p => { try { lstatSync(p); return true; } catch { return false; } };
/** Run fn with one node:fs export replaced (named ESM imports included). */
async function withFsFault(name, shouldFail, fn) {
  const real = fs[name];
  const m = mock.method(fs, name, function (...args) {
    if (shouldFail(...args)) throw Object.assign(new Error(`injected ${name} failure`), { code: "EIO" });
    return real.apply(this, args);
  });
  syncBuiltinESMExports();
  try { return await fn(); }
  finally { m.mock.restore(); syncBuiltinESMExports(); }
}

/** Every path under dir with its bytes (files) or kind (dirs/links), so a changed byte anywhere shows up. */
const snapshotTree = dir => tree(dir).map(n => {
  const p = join(dir, n), st = lstatSync(p);
  return [n, st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : readFileSync(p).toString("hex")];
});

test("a symlinked store root is refused by every op: nothing outside it is read, written or deleted", async () => {
  const victim = victimHome();
  const before = tree(victim);
  symlinkSync(victim, root);
  const store = createAttachmentStore(root);
  assert.deepEqual(store.sweep([]), []);
  // Saving through the link is refused and never blesses the target with the marker.
  const roomId = randomUUID();
  assert.throws(() => store.save(roomId, { mime: "image/png", name: "x.png", bytes: PNG() }), e => e.status === 500 && /not a real directory/.test(e.message));
  assert.equal(existsSync(join(victim, ROOT_MARKER)), false);
  assert.deepEqual(tree(victim), before);
  // Same through the service: the upload fails and writes nothing into the link target.
  const { id } = await service.create(spec);
  assert.equal((await upload(id, PNG(), "image/png")).status, 500);
  assert.deepEqual(tree(victim), before);
  // Even a marker planted in the target does not make a symlinked root usable.
  writeFileSync(join(victim, ROOT_MARKER), "");
  assert.deepEqual(store.sweep([]), []);
  assert.throws(() => store.save(roomId, { mime: "image/png", name: "x.png", bytes: PNG() }), /not a real directory/);
  assert.ok(before.every(n => existsSync(join(victim, n))));
});

test("a marked root swapped for a symlink: read, remove, DELETE, removeRoom, eviction, save and sweep all refuse", async () => {
  const first = await service.create(spec);
  const { image } = await upload(first.id, PNG(), "image/png");
  // The link target is a copy of the real root (marker, room dir and same-named image included) plus a dead uuid dir.
  const victim = mkdtempSync(join(tmpdir(), "conference-victim-"));
  renameSync(root, join(victim, "real"));
  for (const n of readdirSync(join(victim, "real"))) renameSync(join(victim, "real", n), join(victim, n));
  rmSync(join(victim, "real"), { recursive: true });
  mkdirSync(join(victim, randomUUID()));
  writeFileSync(join(victim, "local-token"), "secret");
  symlinkSync(victim, root);
  const before = snapshotTree(victim);
  assert.ok(before.some(([n]) => n === `${first.id}/${image.id}.png`));
  const store = createAttachmentStore(root);
  // read: the same-named file in the target is never served.
  assert.throws(() => store.read(first.id, image), e => e.status === 404);
  assert.equal((await call("GET", `rooms/${first.id}/attachments/${image.id}`)).status, 404);
  // remove / removeRoom / sweep / save leave the target alone.
  store.remove(first.id, [image]);
  store.removeRoom(first.id);
  assert.deepEqual(store.sweep([]), []);
  assert.throws(() => store.save(first.id, { mime: "image/png", name: "x", bytes: PNG() }), /not a real directory/);
  assert.deepEqual(snapshotTree(victim), before);
  // DELETE updates the record only.
  const del = await call("DELETE", `rooms/${first.id}/attachments/${image.id}`);
  assert.equal(del.status, 200);
  assert.deepEqual(del.room.pendingImages, []);
  assert.deepEqual(snapshotTree(victim), before);
  // Eviction of the oldest room (removeRoom on a full list) deletes nothing in the target.
  for (let i = 2; i <= CONFERENCE_ROOMS_KEEP + 1; i++) await service.create({ ...spec, title: String(i) });
  assert.equal(stored().some(r => r.id === first.id), false, "the first room was evicted");
  assert.deepEqual(snapshotTree(victim), before);
  assert.ok(lstatSync(root).isSymbolicLink(), "the link itself is left in place");
});

test("read re-sniffs and re-hashes: tampered, retyped or unhashed files are never served", async () => {
  const { id } = await service.create(spec);
  const { image } = await upload(id, PNG(200), "image/png");
  const file = join(root, id, `${image.id}.png`);
  const store = createAttachmentStore(root);
  assert.equal(store.read(id, image).length, 200);
  assert.equal((await call("GET", `rooms/${id}/attachments/${image.id}`)).status, 200);
  // Same type, different bytes: the sha256 no longer matches.
  writeFileSync(file, PNG(201));
  assert.throws(() => store.read(id, image), e => e.status === 404);
  assert.equal((await call("GET", `rooms/${id}/attachments/${image.id}`)).status, 404);
  // Bytes of another type under the png name.
  writeFileSync(file, JPEG());
  assert.throws(() => store.read(id, image), e => e.status === 404);
  writeFileSync(file, SVG());
  assert.throws(() => store.read(id, image), e => e.status === 404);
  // Original bytes back: served again; a record without a hash (or a wrong one) is refused.
  writeFileSync(file, PNG(200));
  assert.equal(store.read(id, image).length, 200);
  assert.throws(() => store.read(id, { ...image, sha256: undefined }), e => e.status === 404);
  assert.throws(() => store.read(id, { ...image, sha256: "0".repeat(64) }), e => e.status === 404);
  assert.throws(() => store.read(id, { ...image, mime: "image/webp" }), e => e.status === 404);
});

test("readRawBody's 413 carries the caller's message, else a generic one", async () => {
  const { PassThrough } = await import("node:stream");
  const { readRawBody } = await import("../server/request-body.mjs");
  for (const [args, message] of [[[], "payload too large"], [["image too large (3.75 MiB max)"], "image too large (3.75 MiB max)"]]) {
    const req = new PassThrough();
    const read = readRawBody(req, 4, ...args);
    req.write(Buffer.alloc(8));
    await assert.rejects(read, e => e.status === 413 && e.message === message);
    req.destroy();
  }
  const req = new PassThrough();
  const read = readRawBody(req, 4);
  req.end(Buffer.alloc(4));
  assert.equal((await read).length, 4);
});

test("a real root without the marker is never swept; the first save writes the marker", () => {
  mkdirSync(root);
  const dead = join(root, randomUUID());
  mkdirSync(dead);
  const store = createAttachmentStore(root);
  assert.deepEqual(store.sweep([]), [], "no marker, no sweep");
  assert.ok(existsSync(dead));
  const roomId = randomUUID();
  store.save(roomId, { mime: "image/png", name: "x.png", bytes: PNG() });
  assert.ok(lstatSync(join(root, ROOT_MARKER)).isFile());
  assert.deepEqual(store.sweep([roomId]), [dead.split("/").at(-1)]);
  assert.equal(existsSync(dead), false);
  assert.equal(store.sweep("not-an-array").length, 0);
});

test("DELETE, round trim and eviction never delete through a symlinked room dir", async () => {
  const { id } = await service.create(spec);
  const { image } = await upload(id, PNG(), "image/png");
  const sent = (await upload(id, JPEG(), "image/jpeg")).image;
  // Swap the real room dir for a symlink onto an outside dir holding same-named files.
  const outside = mkdtempSync(join(tmpdir(), "conference-outside-"));
  renameSync(join(root, id), join(outside, "moved"));
  for (const f of readdirSync(join(outside, "moved"))) renameSync(join(outside, "moved", f), join(outside, f));
  rmSync(join(outside, "moved"), { recursive: true });
  symlinkSync(outside, join(root, id));
  const before = tree(outside);
  assert.deepEqual(before, [`${image.id}.png`, `${sent.id}.jpg`].sort());
  // DELETE updates the record but leaves the link target alone.
  const del = await call("DELETE", `rooms/${id}/attachments/${image.id}`);
  assert.equal(del.status, 200);
  assert.deepEqual(del.room.pendingImages, [sent]);
  assert.deepEqual(tree(outside), before);
  // Round trim drops the round carrying `sent`; still nothing outside goes.
  for (let i = 0; i <= CONFERENCE_ROUNDS_KEEP; i++) await service.round(id, { message: String(i) });
  assert.equal(service.get(id).rounds.some(r => r.images), false, "the image round was trimmed");
  assert.deepEqual(tree(outside), before);
  // removeRoom unlinks the symlink itself, never its target.
  createAttachmentStore(root).removeRoom(id);
  assert.equal(existsSync(join(root, id)), false);
  assert.deepEqual(tree(outside), before);
});

test("symlinked names inside a marked root: sweep and remove unlink the link, never the target", async () => {
  const { id } = await service.create(spec);
  const { image } = await upload(id, PNG(), "image/png"); // writes the marker
  const outsideDir = mkdtempSync(join(tmpdir(), "conference-outside-"));
  writeFileSync(join(outsideDir, "keep.txt"), "x");
  const outsideFile = join(outsideDir, "file.png");
  writeFileSync(outsideFile, PNG());
  const linkDir = randomUUID(), linkFile = randomUUID();
  symlinkSync(outsideDir, join(root, linkDir));
  symlinkSync(outsideFile, join(root, linkFile));
  symlinkSync(outsideDir, join(root, "not-a-uuid"));
  // A file in a live room swapped for a link to outside: remove unlinks only the link.
  const file = join(root, id, `${image.id}.png`);
  rmSync(file);
  symlinkSync(outsideFile, file);
  const store = createAttachmentStore(root);
  store.remove(id, [image]);
  assert.equal(present(file), false, "the link itself is gone");
  assert.ok(existsSync(outsideFile));
  assert.deepEqual(store.sweep([id]).sort(), [linkDir, linkFile].sort());
  assert.deepEqual(tree(outsideDir), ["file.png", "keep.txt"]);
  assert.ok(lstatSync(join(root, "not-a-uuid")).isSymbolicLink(), "non-uuid names are never touched");
  assert.ok(existsSync(join(root, id)), "the live room stays");
});

test("stray temps are reaped on the next save and on sweep; a failed rename leaves no temp", async () => {
  const { id } = await service.create(spec);
  await upload(id, PNG(), "image/png");
  const stray = () => {
    const name = `${randomUUID()}.png.tmp-${randomUUID()}`;
    writeFileSync(join(root, id, name), PNG());
    return name;
  };
  const temps = () => roomFiles(id).filter(n => n.includes(".tmp-"));
  stray();
  assert.equal(temps().length, 1);
  assert.equal((await upload(id, PNG(), "image/png")).status, 200);
  assert.deepEqual(temps(), [], "the next save reaps a crash leftover");
  stray();
  createAttachmentStore(root).sweep([id]);
  assert.deepEqual(temps(), [], "sweep reaps temps in live rooms");
  assert.equal(roomFiles(id).length, 2);
  // Injected failure between write and rename: the save throws and leaves nothing behind.
  await withFsFault("renameSync", src => String(src).includes(".tmp-"), async () => {
    assert.throws(() => createAttachmentStore(root).save(id, { mime: "image/png", name: "x", bytes: PNG() }), /injected renameSync/);
    assert.equal((await upload(id, PNG(), "image/png")).status, 500);
  });
  assert.deepEqual(temps(), []);
  assert.equal(roomFiles(id).length, 2);
});

test("a missing, truncated or malformed room file never deletes attachment dirs", async () => {
  const roomsFile = join(opts.baseHome, "conference-rooms.json");
  const { id } = await service.create(spec);
  const { image } = await upload(id, PNG(), "image/png");
  const dead = join(root, randomUUID());
  mkdirSync(dead);
  writeFileSync(join(dead, "x.png"), PNG());
  const good = readFileSync(roomsFile, "utf8");
  const snapshot = () => tree(root);
  const before = snapshot();
  const corruptions = {
    missing: () => rmSync(roomsFile),
    truncated: () => writeFileSync(roomsFile, good.slice(0, good.length >> 1)),
    "rooms object": () => writeFileSync(roomsFile, JSON.stringify({ rooms: { [id]: JSON.parse(good).rooms[0] } })),
    "rooms null": () => writeFileSync(roomsFile, JSON.stringify({ rooms: null })),
    "rooms string": () => writeFileSync(roomsFile, JSON.stringify({ rooms: "x".repeat(CONFERENCE_ROOMS_KEEP + 1) })),
  };
  for (const [label, corrupt] of Object.entries(corruptions)) {
    corrupt();
    assert.notEqual((await upload(id, PNG(), "image/png")).status, 200, `${label}: upload`);
    assert.notEqual((await call("DELETE", `rooms/${id}/attachments/${image.id}`)).status, 200, `${label}: delete`);
    await assert.rejects(service.round(id, { message: "trim?" }), `${label}: round`);
    if (label === "missing") await service.create(spec); // starts a fresh list: nothing to evict
    else await assert.rejects(service.create(spec), `${label}: create (evict)`);
    // The store refuses to sweep from whatever a bad read yields.
    let live;
    try { live = JSON.parse(readFileSync(roomsFile, "utf8")).rooms; } catch { live = undefined; }
    if (!Array.isArray(live)) assert.deepEqual(createAttachmentStore(root).sweep(live), [], `${label}: sweep`);
    assert.deepEqual(snapshot(), before, `${label}: nothing deleted`);
    writeFileSync(roomsFile, good);
  }
  // A well-formed write followed by a malformed list (an entry without a string id) skips the sweep.
  const rooms = JSON.parse(good).rooms;
  writeFileSync(roomsFile, JSON.stringify({ rooms: [...rooms, { id: 5 }] }));
  assert.equal((await upload(id, PNG(), "image/png")).status, 200);
  assert.ok(existsSync(dead), "malformed list: no sweep");
});

test("removeRoom and remove never run when the locked room write throws", async () => {
  const roomsFile = join(opts.baseHome, "conference-rooms.json");
  const failRoomWrite = path => String(path).startsWith(roomsFile);
  const first = await service.create(spec);
  const { image } = await upload(first.id, PNG(), "image/png");
  // removeImage: the splice runs under the lock, the write fails, the file stays.
  await withFsFault("writeFileSync", failRoomWrite, () =>
    assert.rejects(service.removeImage(first.id, image.id), /injected writeFileSync/));
  assert.deepEqual(roomFiles(first.id), [`${image.id}.png`]);
  assert.deepEqual(stored()[0].pendingImages, [image]);
  // Round trim: the image round falls out of the window, but the failed write keeps its file.
  for (let i = 0; i < CONFERENCE_ROUNDS_KEEP; i++) await service.round(first.id, { message: String(i) });
  assert.deepEqual(roomFiles(first.id), [`${image.id}.png`]);
  await withFsFault("writeFileSync", failRoomWrite, () =>
    assert.rejects(service.round(first.id, { message: "drops round 0" }), /injected writeFileSync/));
  assert.deepEqual(roomFiles(first.id), [`${image.id}.png`]);
  // Eviction: the oldest room is spliced out under the lock, the write fails, its dir stays.
  for (let i = 2; i <= CONFERENCE_ROOMS_KEEP; i++) await service.create({ ...spec, title: String(i) });
  await withFsFault("writeFileSync", failRoomWrite, () =>
    assert.rejects(service.create({ ...spec, title: "would evict" }), /injected writeFileSync/));
  assert.ok(stored().some(r => r.id === first.id));
  assert.deepEqual(roomFiles(first.id), [`${image.id}.png`]);
});

test("oversize bodies: a declared or streamed overflow gets 413 and an endless body loses its connection", async () => {
  const { id } = await service.create(spec);
  const path = `/__vibesquad/conference/rooms/${id}/attachments?name=x.png`;
  const token = owner["x-vibesquad-token"];
  /** Raw socket client: writes `chunk` until the server closes the connection or `max` bytes went out. */
  const stream = (head, max) => new Promise((resolve, reject) => {
    const sock = net.connect(srv.address().port, "127.0.0.1");
    let sent = 0, reply = "", closed = false;
    const chunk = Buffer.alloc(64 * 1024, 7);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`connection still open after ${sent} bytes`)); }, 20_000);
    const pump = () => {
      while (!closed && sent < max) {
        sent += chunk.length;
        if (!sock.write(head === "chunked" ? Buffer.concat([Buffer.from(chunk.length.toString(16) + "\r\n"), chunk, Buffer.from("\r\n")]) : chunk)) return sock.once("drain", pump);
      }
    };
    sock.on("data", d => { reply += d.toString("latin1"); });
    sock.on("error", () => {});
    sock.on("close", () => { closed = true; clearTimeout(timer); resolve({ sent, reply }); });
    sock.on("connect", () => {
      sock.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${srv.address().port}\r\nx-vibesquad-token: ${token}\r\ncontent-type: image/png\r\n`
        + (head === "chunked" ? "transfer-encoding: chunked\r\n" : `content-length: ${head}\r\n`) + "\r\n");
      pump();
    });
  });
  const max = 64 * 1024 * 1024;
  // Chunked and never-ending: the reader stops at the cap and the connection is dropped after a bounded drain.
  const chunked = await stream("chunked", max);
  assert.ok(chunked.sent < max, `server kept reading: ${chunked.sent} ${chunked.reply.slice(0, 120)}`);
  // Declared far over the cap: the middleware gate answers 413 and drops the connection instead of draining it all.
  const declared = await stream(String(10 * 1024 * 1024 * 1024), max);
  assert.ok(declared.sent < max, `server kept reading: ${declared.sent}`);
  assert.match(declared.reply, /^HTTP\/1\.1 413/);
  assert.deepEqual(roomFiles(id), []);
});
