// @and P3 + idea-2868 L2: scrcpy demux / H.264 helpers / control encoding / input validation / DeviceStream as a thin
// StreamLease client (fake host with the lease API: server/device-fake.mjs; the real lease is covered by device-host-lease).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTROL, DeviceStream, MAX_CONFIG_BYTES, MAX_SPS_BYTES, MAX_TEXT_BYTES, MAX_VIDEO_DIM, ScrcpyDemuxer, avcCodecString, encodeKey, encodeScrcpyHeader,
  encodeScrcpyPacket, encodeScroll, encodeText, encodeTouch, i16fp, inputCost, nalToRbsp, parseSps, splitAnnexB, translateInput, u16fp,
  KEY_ACTION, iterAnnexB, parsePps, retargetTouch, validateParamSets,
} from "../server/device-stream.mjs";
import { createFakeDeviceHost, h264Config, h264Idr } from "../server/device-fake.mjs";

const ID = "dev_fakeemulator01";

test("demuxer: meta, codec, config/key/plain packets; any chunking gives the same events", () => {
  const data = Buffer.concat([
    encodeScrcpyHeader({ name: "Pixel X", width: 1080, height: 2400 }),
    encodeScrcpyPacket({ config: true, data: Buffer.from([0, 0, 0, 1, 0x67, 1]) }),
    encodeScrcpyPacket({ key: true, pts: 123456, data: Buffer.from([0, 0, 0, 1, 0x65, 2, 3]) }),
    encodeScrcpyPacket({ pts: 2 ** 40, data: Buffer.from([0, 0, 0, 1, 0x41, 9]) }),
  ]);
  const whole = new ScrcpyDemuxer().push(data);
  assert.deepEqual(whole.map((e) => e.type), ["meta", "codec", "packet", "packet", "packet"]);
  assert.equal(whole[0].name, "Pixel X");
  assert.deepEqual(whole[1], { type: "codec", codec: "h264", width: 1080, height: 2400 });
  assert.equal(whole[2].config, true);
  assert.deepEqual([whole[3].key, whole[3].pts, whole[3].config], [true, 123456, false]);
  assert.deepEqual([whole[4].key, whole[4].pts], [false, 2 ** 40]);
  for (const step of [1, 3, 7, 13]) {
    const d = new ScrcpyDemuxer();
    const ev = [];
    for (let i = 0; i < data.length; i += step) ev.push(...d.push(data.subarray(i, i + step)));
    assert.deepEqual(ev.map((e) => [e.type, e.data?.toString("hex")]), whole.map((e) => [e.type, e.data?.toString("hex")]), `step ${step}`);
  }
});

test("demuxer: refuses a non-H.264 codec, a zero-size and an oversize packet", () => {
  const meta = Buffer.alloc(64);
  const codec = Buffer.alloc(12); codec.writeUInt32BE(0x68323635, 0); // h265
  assert.throws(() => new ScrcpyDemuxer().push(Buffer.concat([meta, codec])), { code: "BAD_STREAM" });
  const ok = encodeScrcpyHeader({ name: "x", width: 16, height: 16 });
  const zero = Buffer.alloc(12);
  assert.throws(() => new ScrcpyDemuxer().push(Buffer.concat([ok, zero])), { code: "BAD_STREAM" });
  const big = Buffer.alloc(12); big.writeUInt32BE(1024 * 1024 + 1, 8);
  assert.throws(() => new ScrcpyDemuxer({ maxPacketBytes: 1024 * 1024 }).push(Buffer.concat([ok, big])), { code: "BAD_STREAM" });
});

test("Annex-B split, emulation-prevention removal, SPS -> size and codec string", () => {
  const cfg = h264Config(144, 256);
  const nals = splitAnnexB(cfg);
  assert.deepEqual(nals.map((n) => n.type), [7, 8]);
  const sps = parseSps(nals[0].data);
  assert.deepEqual([sps.width, sps.height, sps.profile, sps.level], [144, 256, 66, 30]);
  assert.equal(avcCodecString(sps), "avc1.42C01E");
  assert.deepEqual([...nalToRbsp(Buffer.from([0x67, 0, 0, 3, 1, 0, 0, 3, 0]))], [0, 0, 1, 0, 0, 0]);
  // 3-byte start codes and trailing zeros
  const n2 = splitAnnexB(Buffer.from([0, 0, 1, 0x65, 7, 0, 0, 0, 1, 0x41, 8, 0, 0]));
  assert.deepEqual(n2.map((n) => [n.type, n.data.length]), [[5, 2], [1, 2]]);
  assert.throws(() => parseSps(Buffer.from([0x67, 66])), { code: "BAD_SPS" });
  // a fake IDR is one NAL of type 5
  const idr = h264Idr(32, 32, 0, () => [128, 128, 128]);
  assert.deepEqual(splitAnnexB(idr).map((n) => n.type), [5]);
});

test("control encoders match scrcpy's byte layout", () => {
  const t = encodeTouch({ action: 0, pointerId: 3, x: 100, y: 200, width: 1080, height: 2400, pressure: 1 });
  assert.equal(t.length, 32);
  assert.deepEqual([t[0], t[1], Number(t.readBigInt64BE(2)), t.readInt32BE(10), t.readInt32BE(14), t.readUInt16BE(18), t.readUInt16BE(20), t.readUInt16BE(22)], [CONTROL.INJECT_TOUCH, 0, 3, 100, 200, 1080, 2400, 0xffff]);
  const k = encodeKey({ action: 1, keycode: 4, metaState: 1 });
  assert.deepEqual([k.length, k[0], k[1], k.readInt32BE(2), k.readInt32BE(10)], [14, CONTROL.INJECT_KEYCODE, 1, 4, 1]);
  const s = encodeText("héllo");
  assert.deepEqual([s[0], s.readUInt32BE(1), s.subarray(5).toString("utf8")], [CONTROL.INJECT_TEXT, 6, "héllo"]);
  assert.throws(() => encodeText("x".repeat(MAX_TEXT_BYTES + 1)), { code: "BAD_INPUT" });
  const sc = encodeScroll({ x: 1, y: 2, width: 10, height: 20, hscroll: -1, vscroll: 1 });
  assert.deepEqual([sc.length, sc[0], sc.readInt16BE(13), sc.readInt16BE(15)], [21, CONTROL.INJECT_SCROLL, -32768, 0x7fff]);
});

test("translateInput: normalized coords -> frame pixels; tap/swipe/key sequences", () => {
  const size = { width: 1000, height: 2000 };
  const [tdown] = translateInput({ t: "touch", a: "down", p: 0, x: 0.5, y: 1 }, size);
  assert.deepEqual([tdown.buf.readInt32BE(10), tdown.buf.readInt32BE(14), tdown.buf.readUInt16BE(18)], [500, 1999, 1000]);
  const tap = translateInput({ t: "tap", x: 0, y: 0 }, size);
  assert.deepEqual(tap.map((e) => [e.buf[1], e.delayMs]), [[0, 0], [1, 40]]);
  const sw = translateInput({ t: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, ms: 160 }, size);
  assert.equal(sw[0].buf[1], 0); assert.equal(sw.at(-1).buf[1], 1);
  assert.equal(sw.at(-2).buf.readInt32BE(10), 999);
  const key = translateInput({ t: "key", key: "home" }, size);
  assert.deepEqual(key.map((e) => [e.buf[1], e.buf.readInt32BE(2)]), [[0, 3], [1, 3]]);
  assert.equal(translateInput({ t: "rotate" }, null)[0].buf[0], CONTROL.ROTATE_DEVICE);
  assert.equal(translateInput({ t: "key", code: 66, a: "down" }, null).length, 1);
});

test("translateInput: bad input is refused (BAD_INPUT / NO_VIDEO)", () => {
  const size = { width: 100, height: 100 };
  const bad = [
    null, [], "x", { t: "nope" }, { t: "touch", a: "down", p: 0, x: 1.5, y: 0 }, { t: "touch", a: "down", p: 0, x: NaN, y: 0 },
    { t: "touch", a: "toString", p: 0, x: 0, y: 0 }, { t: "touch", a: "down", p: 10, x: 0, y: 0 }, { t: "touch", a: "down", p: 0.5, x: 0, y: 0 },
    { t: "touch", a: "down", p: 0, x: 0, y: 0, pressure: 2 }, { t: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, ms: 10 },
    { t: "swipe", x1: 0, y1: 0, x2: 1, y2: 1, ms: 99999 }, { t: "scroll", x: 0, y: 0, dx: 5 }, { t: "key", key: "__proto__" },
    { t: "key", key: "constructor" }, { t: "key", code: 9999 }, { t: "key", code: -1 }, { t: "key", key: "home", meta: -1 },
    { t: "key", key: "home", a: "hold" }, { t: "text", s: "" }, { t: "text", s: 5 }, { t: "text", s: "a\u0000b" }, { t: "text", s: "x".repeat(301) },
  ];
  for (const m of bad) assert.throws(() => translateInput(m, size), { code: "BAD_INPUT" }, JSON.stringify(m));
  assert.throws(() => translateInput({ t: "tap", x: 0, y: 0 }, null), { code: "NO_VIDEO" });
  assert.ok(inputCost({ t: "text", s: "x".repeat(300) }) > inputCost({ t: "touch" }));
  assert.equal(inputCost({ t: "swipe" }), 8);
});

const waitFor = (em, ev, ms = 3000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(`timeout waiting for ${ev}`)), ms); em.once(ev, (x) => { clearTimeout(t); res(x); }); });

test("DeviceStream vs fake host: retries refused connects, then config + keyframes with SPS/PPS; removes the forward", async () => {
  const host = createFakeDeviceHost({ refuseConnects: 2, fps: 30 });
  let removed = 0;
  host.events.on("forward-removed", () => { removed++; });
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  const cfg = waitFor(s, "config");
  const pkt = waitFor(s, "packet");
  await s.start();
  const c = await cfg;
  assert.deepEqual(c, { codec: "avc1.42C01E", width: 144, height: 256 });
  const p = await pkt;
  assert.equal(p.key, true);
  assert.deepEqual(splitAnnexB(p.data).map((n) => n.type), [7, 8, 5], "keyframe carries SPS + PPS + IDR");
  assert.equal(removed, 1, "forward removed once both connections are up");
  assert.deepEqual(s.size, { width: 144, height: 256 });
  // control reaches the device
  for (const e of translateInput({ t: "tap", x: 0.5, y: 0.5 }, s.size)) s.sendControl(e.buf);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(host.controlLog.map((m) => [m.type, m.action, m.x, m.y]), [["touch", 0, 72, 128], ["touch", 1, 72, 128]]);
  const closed = waitFor(s, "closed");
  const stopped = s.stop();
  assert.deepEqual(await closed, { reason: "STOPPED" });
  assert.equal(s.sendControl(Buffer.from([1])), false);
  await stopped; // the server is confirmed gone only once stop() settles (Sol r3 H1)
  assert.equal(host.servers.size, 0, "scrcpy server stopped");
  assert.equal(host.leaseState(ID), "none", "the lease is closed and released");
  assert.equal(s.leaseState, "none");
});

test("DeviceStream: never answers -> CONNECT_TIMEOUT, server stopped, forward removed", async () => {
  const host = createFakeDeviceHost({ refuseConnects: 1e9 });
  const fwd = [];
  host.events.on("forward-removed", ({ port }) => fwd.push(port));
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5, connectTimeoutMs: 120 });
  const closed = waitFor(s, "closed");
  await assert.rejects(s.start(), { code: "CONNECT_TIMEOUT" });
  assert.equal((await closed).reason, "CONNECT_TIMEOUT");
  assert.equal(fwd.length, 1);
  assert.equal(host.servers.size, 0);
});

test("DeviceStream: missing server jar is SCRCPY_NOT_INSTALLED before anything runs on the device", async () => {
  const host = createFakeDeviceHost();
  const s = new DeviceStream(host, ID, { serverPath: "/nonexistent/vs-scrcpy-server" });
  await assert.rejects(s.start(), { code: "SCRCPY_NOT_INSTALLED" });
  assert.equal(host.servers.size, 0);
});

test("DeviceStream: a corrupt video stream tears the session down (BAD_STREAM)", async () => {
  const host = createFakeDeviceHost();
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  await s.start();
  await waitFor(s, "config");
  const closed = waitFor(s, "closed");
  const [srv] = host.servers;
  srv.video.push(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])); // zero-size packet header
  assert.equal((await closed).reason, "BAD_STREAM");
});

// ---- review fixes (Codex Sol Tier A FAIL 0/2/5/3) -------------------------------------------------------------------
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test("H1: stop() while spawnScrcpyServer / forward / connect / removeForward are pending releases everything, and only then settles", async () => {
  for (const phase of ["spawn", "forward", "connect"]) {
    const host = createFakeDeviceHost(phase === "connect" ? { acceptDelayMs: 1e6, delays: { remove: 30 } } : { delays: { [phase]: 40, remove: 30 } });
    // Count host acquisitions still in flight: stop() must not settle while one can still deliver a resource.
    const inFlight = () => host.leases.get(ID)?.inflight.size ?? 0;
    const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
    const started = s.start();
    let startSettled = false;
    started.catch(() => {}).finally(() => { startSettled = true; });
    await tick(phase === "connect" ? 20 : 10); // the host call is in flight
    if (phase !== "connect") assert.equal(inFlight(), 1, `${phase}: the lease step is really pending when stop() runs`);
    const stopped = s.stop("NO_VIEWERS");
    assert.ok(stopped instanceof Promise, "stop() returns the teardown promise");
    assert.equal(s.stop("AGAIN"), stopped, "a second stop() returns the same promise");
    await stopped;
    assert.equal(inFlight(), 0, `${phase}: stop() settled only after the pending lease step returned`);
    assert.equal(host.leaseState(ID), "none", `${phase}: lease closed`);
    assert.ok(startSettled, `${phase}: stop() settled only after start() finished unwinding`);
    assert.equal(host.servers.size, 0, `${phase}: the scrcpy server acquired after stop() was disposed on arrival`);
    assert.equal(host.forwards.size, 0, `${phase}: the forward acquired after stop() was removed before stop() settled`);
    await assert.rejects(started, { code: "CLOSED" });
  }
});

test("H1: a stop() racing the post-connect forward removal waits for it (no forward left behind)", async () => {
  const host = createFakeDeviceHost({ delays: { remove: 40 } });
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  const started = s.start(); started.catch(() => {});
  await new Promise((r) => host.events.once("forward", r));
  await tick(25); // connected, the R2 drop is in flight
  assert.equal(host.forwards.size, 1, "removal still in flight");
  await s.stop();
  await assert.rejects(started, { code: "CLOSED" });
  assert.equal(host.forwards.size, 0);
  assert.equal(host.servers.size, 0);
});

test("M1: the forward is removed only after the device accepted BOTH sockets (slow async accept, like ssh -W)", async () => {
  const host = createFakeDeviceHost({ acceptDelayMs: 25, fps: 30 });
  const order = [];
  host.events.on("forward-removed", () => order.push(`remove(controlAccepted=${Boolean([...host.servers][0]?.control)})`));
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  const cfg = waitFor(s, "config");
  await s.start();
  assert.deepEqual(order, ["remove(controlAccepted=true)"]);
  await cfg;
  s.sendControl(translateInput({ t: "key", key: "home" }, s.size)[0].buf);
  await tick(20);
  assert.deepEqual(host.controlLog.map((m) => m.type), ["key"], "the control channel survived the forward removal");
  await s.stop();
});

test("H2: config packets are capped on the header; codec-meta dimensions must be sane", () => {
  const hdr = encodeScrcpyHeader({ name: "x", width: 16, height: 16 });
  const cfgHead = Buffer.alloc(12); cfgHead.writeBigUInt64BE(1n << 63n, 0); cfgHead.writeUInt32BE(MAX_CONFIG_BYTES + 1, 8);
  assert.throws(() => new ScrcpyDemuxer().push(Buffer.concat([hdr, cfgHead])), { code: "BAD_STREAM" }, "refused before the payload arrives");
  const okHead = Buffer.alloc(12); okHead.writeBigUInt64BE(1n << 63n, 0); okHead.writeUInt32BE(MAX_CONFIG_BYTES, 8);
  assert.deepEqual(new ScrcpyDemuxer().push(Buffer.concat([hdr, okHead])).map((e) => e.type), ["meta", "codec"]);
  for (const [w, h] of [[0, 100], [100, 0], [MAX_VIDEO_DIM + 1, 100], [100, 0xffffffff], [4, 4]]) {
    const c = Buffer.alloc(12); c.writeUInt32BE(0x68323634, 0); c.writeUInt32BE(w, 4); c.writeUInt32BE(h, 8);
    assert.throws(() => new ScrcpyDemuxer().push(Buffer.concat([Buffer.alloc(64), c])), { code: "BAD_STREAM" }, `${w}x${h}`);
  }
});

test("H2: Annex-B NAL count is capped while scanning; SPS parsing reads a bounded prefix and never copies the whole NAL", () => {
  const many = Buffer.alloc(3 * 100_000); for (let i = 0; i < many.length; i += 3) many[i + 2] = 1; // 100k start codes
  assert.throws(() => splitAnnexB(many, { maxNals: 32 }), { code: "BAD_STREAM" });
  assert.equal(splitAnnexB(h264Config(144, 256), { maxNals: 2 }).length, 2);
  const sps = splitAnnexB(h264Config(144, 256))[0].data;
  const huge = Buffer.concat([sps, Buffer.alloc(4 * 1024 * 1024, 0x55)]); // valid SPS followed by 4 MiB of junk
  assert.ok(nalToRbsp(huge, MAX_SPS_BYTES).length <= MAX_SPS_BYTES);
  assert.deepEqual([parseSps(huge).width, parseSps(huge).height], [144, 256]);
  // a pic_order_cnt_type 1 cycle count past the spec max (255) is refused instead of looping
  const bits = [];
  const u = (n, v) => { for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  const ue = (v) => { const x = v + 1, len = 32 - Math.clz32(x); u(len - 1, 0); u(len, x); };
  u(8, 66); u(8, 0); u(8, 30); ue(0); ue(0); ue(1); u(1, 0); ue(0); ue(0); ue(100_000); // poc type 1, 100k cycle entries
  for (let i = 0; i < 64; i++) u(1, 1);
  const bytes = [0x67]; for (let i = 0; i < bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8).join("").padEnd(8, "0"), 2));
  assert.throws(() => parseSps(Buffer.from(bytes)), { code: "BAD_SPS", message: "bad poc cycle" });
});

test("H2: an SPS with insane dimensions closes the stream (BAD_STREAM) and is never published as config", async () => {
  const host = createFakeDeviceHost();
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  await s.start();
  await waitFor(s, "config");
  const configs = [];
  s.on("config", (c) => configs.push(c));
  const closed = waitFor(s, "closed");
  const [srv] = host.servers;
  srv.video.push(encodeScrcpyPacket({ config: true, data: h264Config(16 * 1000, 256) })); // 16000 px wide
  assert.equal((await closed).reason, "BAD_STREAM");
  assert.deepEqual(configs, []);
  assert.deepEqual(s.size, { width: 144, height: 256 }, "size unchanged");
  await s.stop();
});

test("L3: fixed-point encoders stay in range at the boundaries (0.99999, 1, scroll limits)", () => {
  assert.equal(u16fp(1), 0xffff);
  assert.equal(u16fp(0.99999), 65535);
  assert.equal(u16fp(0.999995), 0xffff);
  assert.equal(u16fp(0), 0);
  assert.equal(i16fp(1), 0x7fff);
  assert.equal(i16fp(0.99999), 0x7fff);
  assert.equal(i16fp(-1), -0x8000);
  assert.equal(i16fp(-0.99999), -32767);
  const size = { width: 100, height: 100 };
  const [sc] = translateInput({ t: "scroll", x: 0.5, y: 0.5, dx: 0.99999, dy: -0.99999 }, size);
  assert.deepEqual([sc.buf.readInt16BE(13), sc.buf.readInt16BE(15)], [0x7fff, -32767]);
  const [t] = translateInput({ t: "touch", a: "down", p: 0, x: 0.5, y: 0.5, pressure: 0.999995 }, size);
  assert.equal(t.buf.readUInt16BE(22), 0xffff);
});

test("L2: costing and validation never coerce hostile JSON values (no throw outside DeviceStreamError)", () => {
  const hostile = { toString: 1 }; // String(hostile) throws "Cannot convert object to primitive value"
  assert.equal(inputCost({ t: "text", s: hostile }), 1);
  for (const m of [5, "x", null, true]) assert.equal(inputCost(m), 1);
  for (const m of [{ t: "text", s: hostile }, { t: "touch", a: hostile, p: 0, x: 0, y: 0 }, { t: "key", key: hostile }, { t: "key", key: "home", a: hostile }]) {
    assert.throws(() => translateInput(m, { width: 10, height: 10 }), { code: "BAD_INPUT" }, JSON.stringify(Object.keys(m)));
  }
});

// ---- round 2 (Sol P3 r2) -------------------------------------------------------------------------------------------
const annexB = (...nals) => Buffer.concat(nals.flatMap((n) => [Buffer.from([0, 0, 0, 1]), n]));
const [SPS_144, PPS_0] = splitAnnexB(h264Config(144, 256)).map((n) => n.data);
const SPS_HUGE = splitAnnexB(h264Config(16 * 1000, 256))[0].data; // 16000 px wide
const SPS_OTHER = splitAnnexB(h264Config(288, 512))[0].data; // sane but a different size
const SPS_TRUNC = Buffer.from([0x67, 0x42]); // unparsable
/** Bit writer for hand-built parameter sets (H.264 exp-Golomb). */
class Bits {
  bits = [];
  u(n, v) { for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(v / 2 ** i) % 2); return this; }
  ue(v) { const x = v + 1, len = Math.floor(Math.log2(x)) + 1; this.u(len - 1, 0); this.u(len, x); return this; }
  se(v) { return this.ue(v > 0 ? 2 * v - 1 : -2 * v); }
  nal(header, { trailing = true } = {}) {
    const b = [...this.bits]; if (trailing) { b.push(1); while (b.length % 8) b.push(0); } else while (b.length % 8) b.push(0);
    const out = [header]; for (let i = 0; i < b.length; i += 8) out.push(parseInt(b.slice(i, i + 8).join(""), 2)); return Buffer.from(out);
  }
}
/** PPS (7.3.2.2) with the given ids; `tail` adds the High-profile fields; `sliceGroups`/`scaling` build refused variants. */
const mkPps = ({ ppsId = 0, spsId = 0, tail = false, sliceGroups = 0, scaling = false, qp = 0 } = {}) => {
  const w = new Bits().ue(ppsId).ue(spsId).u(1, 0).u(1, 0).ue(sliceGroups);
  w.ue(0).ue(0).u(1, 0).u(2, 0).se(qp).se(0).se(0).u(1, 1).u(1, 0).u(1, 0);
  if (tail || scaling) w.u(1, 1).u(1, scaling ? 1 : 0).se(0);
  return w;
};
/** SPS (Baseline) with a coded size of wMbs x hMbs macroblocks and a right/bottom crop in pixels (4:2:0 -> units of 2). */
const mkSps = ({ wMbs, hMbs, cropRight = 0, cropBottom = 0 }) => {
  const w = new Bits().u(8, 66).u(8, 0xc0).u(8, 30).ue(0).ue(0).ue(2).ue(1).u(1, 0).ue(wMbs - 1).ue(hMbs - 1).u(1, 1).u(1, 1);
  if (cropRight || cropBottom) w.u(1, 1).ue(0).ue(cropRight / 2).ue(0).ue(cropBottom / 2); else w.u(1, 0);
  return w.u(1, 0).nal(0x67);
};
const PPS_SPS5 = mkPps({ spsId: 5 }).nal(0x68); // a valid PPS referring to seq_parameter_set_id 5 (never sent)

/** The fake's mutable fail counters: the next n forward removals (`fail.remove`) / server stops (`fail.stop`) fail. */
function flakyHost(fail, opts = {}) {
  const host = createFakeDeviceHost({ leaseRetryMs: [5, 5], ...opts });
  Object.assign(host.fail, fail);
  return host;
}

test("H1 r2 (lease): a failed forward removal keeps the port; stop() retries, ends stuck (TEARDOWN_FAILED); retryLeaseStop finishes it", async () => {
  const host = flakyHost({ remove: 1e9 });
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  await s.start();
  assert.equal(host.forwards.size, 1, "the post-connect drop failed: the lease keeps the port");
  await assert.rejects(s.stop(), { code: "TEARDOWN_FAILED", deviceId: ID });
  assert.deepEqual(s.held, ["forward"], "the forward is retained, not forgotten");
  assert.equal(s.leaseState, "stuck");
  assert.equal(host.forwards.size, 1);
  assert.equal(host.servers.size, 0, "what could be released was released");
  assert.equal(s.stop(), s.stop(), "repeat stop() calls share one promise (no fresh pass from the stream)");
  await assert.rejects(host.retryLeaseStop(ID), { code: "TEARDOWN_FAILED" });
  host.fail.remove = 0;
  assert.deepEqual(await host.retryLeaseStop(ID), { state: "closed" });
  assert.deepEqual(s.held, []);
  assert.equal(s.leaseState, "none");
  assert.equal(host.forwards.size, 0);
});

test("H1 r2 (lease): transient removal / server-stop failures are retried inside one stop(), which resolves only once both are confirmed", async () => {
  const host = flakyHost({ remove: 2, stop: 2 }, { leaseRetryMs: [5, 5, 5] });
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  await s.start();
  assert.deepEqual(s.held, ["server", "forward"], "the post-connect drop failed once: the port stays with the lease");
  assert.equal(host.forwards.size, 1);
  await s.stop();
  assert.deepEqual(s.held, []);
  assert.equal(host.forwards.size, 0);
  assert.equal(host.servers.size, 0);
  assert.deepEqual(host.fail, { remove: 0, stop: 0 }, "both failures were used up by retries");
  assert.equal(host.calls.stopPasses, 1, "one stop pass");
});

test("Sol r3 H1: stop() settles only after the async server stop() resolved (launcher exit), not when the kill was sent", async () => {
  const host = createFakeDeviceHost({ delays: { stop: 60 } });
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  await s.start();
  assert.equal(host.servers.size, 1);
  const t0 = Date.now();
  await s.stop();
  assert.equal(host.servers.size, 0, "the scrcpy server was confirmed gone before stop() settled");
  assert.ok(Date.now() - t0 >= 50, "stop() waited for the launcher exit");
  assert.deepEqual(s.held, []);
});

test("Sol r3 H1 (lease): a server that never confirms its stop keeps the handle, ends stuck; retryLeaseStop finishes it", async () => {
  const host = flakyHost({ stop: 1e9 });
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  await s.start();
  await assert.rejects(s.stop(), { code: "TEARDOWN_FAILED" });
  assert.ok(s.held.includes("server"), "the server handle is retained");
  assert.equal(host.servers.size, 1);
  host.fail.stop = 0;
  await host.retryLeaseStop(ID);
  assert.deepEqual(s.held, []);
  assert.equal(host.servers.size, 0);
});

test("H1 r2 (lease): a stop() during startup with a failing removal does not settle clean; start() surfaces TEARDOWN_FAILED", async () => {
  const host = flakyHost({ remove: 1e9 }, { delays: { forward: 40 } });
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  const started = s.start(); started.catch(() => {});
  await tick(10); // forward step pending
  await assert.rejects(s.stop(), { code: "TEARDOWN_FAILED" });
  // TEARDOWN_FAILED is kept as is (not CLOSED): the caller must learn the device needs a reset.
  await assert.rejects(started, { code: "TEARDOWN_FAILED" });
  assert.deepEqual(s.held, ["forward"], "the late forward is retained and reported");
  assert.equal(host.forwards.size, 1);
  host.fail.remove = 0;
  await host.retryLeaseStop(ID);
  assert.equal(host.forwards.size, 0);
});

test("L2: a second stream on a leased device is refused LEASE_BUSY and never touches the first lease", async () => {
  const host = createFakeDeviceHost();
  const a = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  await a.start();
  const b = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  await assert.rejects(b.start(), { code: "LEASE_BUSY" });
  assert.equal(b.leaseState, "none");
  assert.equal(host.leaseState(ID), "active", "the first lease is untouched by the refused stream");
  assert.equal(host.servers.size, 1);
  await a.stop();
  assert.equal(host.leaseState(ID), "none");
});

test("L2: an unknown device is UNKNOWN_DEVICE with no lease pinned; a stream only ever calls acquireStreamLease on the host", async () => {
  const host = createFakeDeviceHost();
  const seen = [];
  const spy = new Proxy(host, { get(t, k) { if (typeof t[k] === "function") seen.push(String(k)); return t[k]; } });
  const s = new DeviceStream(spy, "dev_nosuchdevice", { skipPush: true });
  await assert.rejects(s.start(), { code: "UNKNOWN_DEVICE" });
  assert.equal(host.leases.size, 0);
  const ok = new DeviceStream(spy, ID, { skipPush: true, retryMs: 5 });
  await ok.start();
  await ok.stop();
  assert.deepEqual([...new Set(seen)], ["acquireStreamLease"], "DeviceStream never runs adb, forwards, spawns or kills itself");
});

test("M1 r2: validateParamSets checks EVERY SPS and PPS; parse failure is BAD_STREAM, never a fallback", () => {
  const ok = validateParamSets(annexB(SPS_144, PPS_0));
  assert.deepEqual([ok.sps.length, ok.pps, ok.sps[0].width, ok.sps[0].height, ok.sps[0].spsId], [1, 1, 144, 256, 0]);
  const bad = (buf, re, o) => assert.throws(() => validateParamSets(buf, o), { code: "BAD_STREAM", message: re });
  bad(annexB(SPS_144, SPS_HUGE, PPS_0), /bad SPS size 16000x256/); // the SECOND SPS is insane
  bad(annexB(SPS_144, SPS_TRUNC, PPS_0), /unparsable SPS/);
  bad(annexB(SPS_144, SPS_OTHER, PPS_0), /SPS size 288x512 != 144x256/);
  bad(annexB(SPS_144, PPS_SPS5), /PPS refers to unknown SPS 5/);
  bad(annexB(SPS_144, Buffer.from([0x68])), /unparsable PPS/);
  bad(annexB(SPS_OTHER), /SPS size 288x512 != 144x256/, { expectSize: { width: 144, height: 256 } });
  bad(annexB(...Array(40).fill(PPS_0), SPS_144), /more than 32 parameter sets/);
  assert.equal(validateParamSets(annexB(PPS_0), { knownSpsIds: new Set([0]) }).pps, 1);
  // a media packet: slices are skipped (no list kept), parameter sets inside are checked
  const slices = annexB(...Array(5000).fill(Buffer.from([0x41, 0x9a, 0x00, 0x10])));
  assert.deepEqual(validateParamSets(slices), { sps: [], pps: 0 });
  assert.equal([...iterAnnexB(slices)].length, 5000);
  assert.deepEqual(parsePps(PPS_SPS5), { ppsId: 0, spsId: 5 });
});

/** Start a stream on the fake host and wait for its first config. */
async function started() {
  const host = createFakeDeviceHost({ fps: 1 }); // the first keyframe at once, the next one a second later
  const s = new DeviceStream(host, ID, { skipPush: true, retryMs: 5 });
  const cfg = waitFor(s, "config"), first = waitFor(s, "packet");
  await s.start();
  await cfg; await first;
  const [srv] = host.servers;
  return { host, s, srv };
}

test("M1 r2: a config packet whose second SPS is insane, unparsable or a different size closes the stream; nothing is published", async () => {
  for (const [name, data] of [["insane", annexB(SPS_144, SPS_HUGE, PPS_0)], ["unparsable", annexB(SPS_144, SPS_TRUNC, PPS_0)],
    ["mismatch", annexB(SPS_144, SPS_OTHER, PPS_0)], ["no PPS", annexB(SPS_144)], ["no SPS", annexB(PPS_0)], ["dangling PPS", annexB(SPS_144, PPS_SPS5)]]) {
    const { s, srv } = await started();
    const configs = [], packets = [];
    s.on("config", (c) => configs.push(c)); s.on("packet", (p) => packets.push(p));
    const closed = waitFor(s, "closed");
    srv.video.push(encodeScrcpyPacket({ config: true, data }));
    srv.video.push(encodeScrcpyPacket({ key: true, data: annexB(Buffer.from([0x65, 0x88])) }));
    assert.equal((await closed).reason, "BAD_STREAM", name);
    assert.deepEqual(configs, [], `${name}: never published as config`);
    assert.deepEqual(packets, [], `${name}: no keyframe carries it`);
    assert.deepEqual(s.size, { width: 144, height: 256 }, name);
    await s.stop();
  }
});

test("M1 r2: in-band SPS/PPS in media packets are validated too (insane, unparsable, size change, dangling PPS -> BAD_STREAM)", async () => {
  for (const [name, data] of [["insane", annexB(SPS_HUGE, PPS_0, Buffer.from([0x65, 0x88]))], ["unparsable", annexB(SPS_TRUNC, Buffer.from([0x65, 0x88]))],
    ["size change", annexB(SPS_OTHER, PPS_0, Buffer.from([0x65, 0x88]))], ["dangling PPS", annexB(PPS_SPS5, Buffer.from([0x65, 0x88]))]]) {
    const { s, srv } = await started();
    const packets = [];
    s.on("packet", (p) => packets.push(p));
    const closed = waitFor(s, "closed");
    srv.video.push(encodeScrcpyPacket({ key: true, data }));
    assert.equal((await closed).reason, "BAD_STREAM", name);
    assert.deepEqual(packets, [], `${name}: not delivered`);
    await s.stop();
  }
  // a valid in-band repeat of the current parameter sets passes, and the keyframe still carries the validated config
  const { s, srv } = await started();
  const pkt = waitFor(s, "packet");
  const idr = annexB(SPS_144, PPS_0, Buffer.from([0x65, 0x88]));
  srv.video.push(encodeScrcpyPacket({ key: true, data: idr }));
  const p = await pkt;
  assert.ok(p.data.subarray(0, s.config.data.length).equals(s.config.data));
  assert.ok(p.data.subarray(s.config.data.length).equals(idr));
  assert.equal(s.closed, false);
  await s.stop();
});

test("M2 r2: key steps carry their held-key state (down/up, press = down + up)", () => {
  assert.deepEqual(translateInput({ t: "key", key: "home", a: "down", meta: 1 }).map((x) => x.key), [{ action: KEY_ACTION.down, keycode: 3, metaState: 1 }]);
  assert.deepEqual(translateInput({ t: "key", code: 29, a: "up" }).map((x) => x.key), [{ action: KEY_ACTION.up, keycode: 29, metaState: 0 }]);
  assert.deepEqual(translateInput({ t: "key", key: "back" }).map((x) => x.key.action), [KEY_ACTION.down, KEY_ACTION.up]);
});

// ---- round 3 (Sol P3 r3) -------------------------------------------------------------------------------------------
test("M2 r3: coded (not just cropped) SPS dimensions must be 8..8192, in config and in-band", async () => {
  const hugeCoded = mkSps({ wMbs: 600, hMbs: 16, cropRight: 9600 - 144 }); // 9600 px coded, cropped to 144
  assert.deepEqual([parseSps(hugeCoded).width, parseSps(hugeCoded).codedWidth], [144, 9600]);
  assert.throws(() => validateParamSets(annexB(hugeCoded, PPS_0)), { code: "BAD_STREAM", message: /bad SPS coded size 9600x256/ });
  const tallCoded = mkSps({ wMbs: 9, hMbs: 600, cropBottom: 9600 - 256 });
  assert.throws(() => validateParamSets(annexB(tallCoded, PPS_0)), { code: "BAD_STREAM", message: /coded size 144x9600/ });
  const edge = mkSps({ wMbs: 512, hMbs: 16, cropRight: 8192 - 144 }); // coded exactly 8192: allowed
  assert.equal(validateParamSets(annexB(edge, PPS_0)).sps[0].codedWidth, 8192);
  for (const [where, push] of [["config", (srv) => srv.video.push(encodeScrcpyPacket({ config: true, data: annexB(hugeCoded, PPS_0) }))],
    ["in-band", (srv) => srv.video.push(encodeScrcpyPacket({ key: true, data: annexB(hugeCoded, PPS_0, Buffer.from([0x65, 0x88])) }))]]) {
    const { s, srv } = await started();
    const seen = [];
    s.on("config", (c) => seen.push(c)); s.on("packet", (p) => seen.push(p));
    const closed = waitFor(s, "closed");
    push(srv);
    assert.equal((await closed).reason, "BAD_STREAM", where);
    assert.deepEqual(seen, [], `${where}: nothing forwarded`);
    await s.stop();
  }
});

test("M2 r3: the PPS is fully parsed: truncated, padded, out-of-range, FMO and scaling-matrix PPS are refused, never forwarded", async () => {
  assert.deepEqual(parsePps(PPS_0), { ppsId: 0, spsId: 0 }, "the fake encoder's PPS");
  assert.deepEqual(parsePps(mkPps({ tail: true }).nal(0x68)), { ppsId: 0, spsId: 0 }, "High-profile tail accepted");
  const refused = {
    truncated: PPS_0.subarray(0, 2),
    "no stop bit": mkPps().nal(0x68, { trailing: false }),
    "cut mid-field": new Bits().ue(0).ue(0).u(1, 0).nal(0x68),
    "trailing data": Buffer.concat([PPS_0, Buffer.from([0x80])]),
    "qp out of range": mkPps({ qp: 40 }).nal(0x68),
    "slice groups": mkPps({ sliceGroups: 1 }).nal(0x68),
    "scaling matrix": mkPps({ scaling: true }).nal(0x68),
    "too long": Buffer.concat([Buffer.from([0x68]), Buffer.alloc(80, 0xff)]),
  };
  for (const [name, nal] of Object.entries(refused)) {
    assert.throws(() => parsePps(nal), { code: "BAD_SPS" }, name);
    assert.throws(() => validateParamSets(annexB(SPS_144, nal)), { code: "BAD_STREAM", message: /unparsable PPS/ }, name);
  }
  const { s, srv } = await started();
  const seen = [];
  s.on("config", (c) => seen.push(c)); s.on("packet", (p) => seen.push(p));
  const closed = waitFor(s, "closed");
  srv.video.push(encodeScrcpyPacket({ key: true, data: annexB(refused.truncated, Buffer.from([0x65, 0x88])) }));
  assert.equal((await closed).reason, "BAD_STREAM");
  assert.deepEqual(seen, []);
  await s.stop();
});

test("M3 r3: retargetTouch maps a point to the current size and stays in frame", () => {
  const t = { action: 1, pointerId: 2, x: 143, y: 255, width: 144, height: 256, pressure: 0 };
  assert.equal(retargetTouch(t, { width: 144, height: 256 }), t, "same size: untouched");
  assert.deepEqual(retargetTouch(t, { width: 256, height: 144 }), { ...t, x: 255, y: 143, width: 256, height: 144 });
  assert.deepEqual(retargetTouch({ ...t, x: 0, y: 0 }, { width: 256, height: 144 }), { ...t, x: 0, y: 0, width: 256, height: 144 });
  assert.equal(retargetTouch(t, null), t, "no size yet: untouched");
});
