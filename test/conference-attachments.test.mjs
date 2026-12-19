import "./setup/hermetic.mjs";
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateJsonFile } from "../server/file-lock.mjs";
import { guestSeats } from "../server/council-ask.mjs";
import { CONFERENCE_ROOMS_KEEP, CONFERENCE_ROUNDS_KEEP, createConferenceRoom } from "../server/conference-room.mjs";
import { CONFERENCE_IMAGE_MAX_BYTES, CONFERENCE_IMAGES_MAX, imageName } from "../server/conference-attachments.mjs";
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
    method: "POST", headers: { ...headers, ...(mime ? { "content-type": mime } : {}) }, body: bytes,
  });
  return { status: res.status, ...await res.json() };
}
async function call(method, path, headers = owner) {
  const res = await fetch(url(path), { method, headers });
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
    method: "POST", headers: { ...owner, "content-type": "image/png" }, duplex: "half",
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
  // Orphan sweep: a stray dir (dead room id) and junk go on the next upload; live rooms stay.
  const stray = join(root, randomUUID());
  mkdirSync(stray);
  writeFileSync(join(stray, "x.png"), PNG());
  writeFileSync(join(root, "junk"), "x");
  const live = stored().at(-1).id;
  await upload(live, PNG(), "image/png");
  assert.equal(existsSync(stray), false);
  assert.equal(existsSync(join(root, "junk")), false);
  assert.equal(roomFiles(live).length, 1);
  // Archive keeps the files.
  await service.patch(live, { archived: true });
  assert.equal(roomFiles(live).length, 1);
});
