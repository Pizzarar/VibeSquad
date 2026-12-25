// Fake device for the phone pane (@and P3/P4, idea-2868 L2): a DeviceHost-shaped object with the same StreamLease API
// (acquireStreamLease / leaseState / retryLeaseStop / shutdown / verifyRecovery) whose "scrcpy server" is in-process and
// emits a real, decodable H.264 stream (I_PCM macroblocks, no encoder needed), so the P4 pane and its tests run against the
// exact wire format before a live emulator exists. Enabled only by VS_DEVICE_FAKE=1 (server/device-routes.mjs).
// It never runs adb, opens no socket and touches no file.
import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";
import { computeDeviceKey, loadOrCreateDeviceKeySalt } from "./device-host.mjs";
import { encodeScrcpyHeader, encodeScrcpyPacket, CONTROL } from "./device-stream.mjs";

// ---- minimal H.264 baseline writer: SPS, PPS and IDR slices made of I_PCM macroblocks ----------------------------
class BitWriter {
  bytes = []; cur = 0; n = 0;
  u(bits, v) { for (let i = bits - 1; i >= 0; i--) { this.cur = (this.cur << 1) | ((v >> i) & 1); if (++this.n === 8) { this.bytes.push(this.cur); this.cur = 0; this.n = 0; } } }
  ue(v) { const x = v + 1; const len = 32 - Math.clz32(x); this.u(len - 1, 0); this.u(len, x); }
  se(v) { this.ue(v <= 0 ? -2 * v : 2 * v - 1); }
  align0() { while (this.n) this.u(1, 0); }
  trailing() { this.u(1, 1); this.align0(); }
  byte(b) { this.bytes.push(b); }
}
/** RBSP -> NAL payload with emulation-prevention bytes, prefixed by a 4-byte start code and the NAL header. */
function nal(header, rbsp) {
  const out = [0, 0, 0, 1, header];
  let zeros = 0;
  for (const b of rbsp) {
    if (zeros >= 2 && b <= 3) { out.push(3); zeros = 0; }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}
export function h264Config(width, height) {
  const s = new BitWriter();
  s.u(8, 66); s.u(8, 0xc0); s.u(8, 30); // Baseline, constraint_set0+1, level 3.0 -> avc1.42C01E
  s.ue(0); s.ue(0); s.ue(2); s.ue(1); s.u(1, 0); // sps id, log2_max_frame_num-4, poc type 2, 1 ref, no gaps
  s.ue(width / 16 - 1); s.ue(height / 16 - 1);
  s.u(1, 1); s.u(1, 1); s.u(1, 0); s.u(1, 0); // frame_mbs_only, direct_8x8, no crop, no VUI
  s.trailing();
  const p = new BitWriter();
  p.ue(0); p.ue(0); p.u(1, 0); p.u(1, 0); p.ue(0); p.ue(0); p.ue(0); p.u(1, 0); p.u(2, 0); p.se(0); p.se(0); p.se(0);
  p.u(1, 0); p.u(1, 0); p.u(1, 0);
  p.trailing();
  return Buffer.concat([nal(0x67, s.bytes), nal(0x68, p.bytes)]);
}
/** One IDR frame. `pixel(mbx, mby, x, y)` -> [Y, Cb, Cr] (each 16..240); chroma is sampled at the 2x2 block's corner. */
export function h264Idr(width, height, idrId, pixel) {
  const w = new BitWriter();
  w.ue(0); w.ue(7); w.ue(0); w.u(4, 0); w.ue(idrId & 0xffff); // first_mb, slice_type I (all), pps id, frame_num, idr_pic_id
  w.u(1, 0); w.u(1, 0); w.se(0); // dec_ref_pic_marking (no_output_of_prior_pics, long_term_reference), slice_qp_delta
  const mbw = width / 16, mbh = height / 16;
  for (let my = 0; my < mbh; my++) for (let mx = 0; mx < mbw; mx++) {
    w.ue(25); w.align0(); // mb_type I_PCM, pcm_alignment_zero_bits
    const cb = [], cr = [];
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
      const [Y, U, V] = pixel(mx * 16 + x, my * 16 + y);
      w.byte(Y);
      if (!(x & 1) && !(y & 1)) { cb.push(U); cr.push(V); }
    }
    for (const b of cb) w.byte(b);
    for (const b of cr) w.byte(b);
  }
  w.trailing();
  return nal(0x65, w.bytes);
}

const clampS = (v) => Math.max(16, Math.min(240, Math.round(v)));

/** The fake device's picture: a slowly cycling background, a white dot at the last touch, a bar flashed by keys/text. */
function makeScene(width, height) {
  const st = { t: 0, touch: null, flash: 0, rotated: false, events: [] };
  const draw = (idrId) => {
    const hue = (st.t % 120) / 120 * Math.PI * 2;
    const bgU = clampS(128 + 40 * Math.cos(hue)), bgV = clampS(128 + 40 * Math.sin(hue));
    return h264Idr(width, height, idrId, (x, y) => {
      if (st.touch && Math.abs(x - st.touch.x) < 8 && Math.abs(y - st.touch.y) < 8) return [235, 128, 128];
      if (st.flash > 0 && y < 16) return [200, 90, 160];
      return [clampS(60 + (y / height) * 80), bgU, bgV];
    });
  };
  return { st, draw };
}

/** Parses control messages the fake receives (for the scene and for tests). */
function parseControl(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const t = buf[i];
    if (t === CONTROL.INJECT_TOUCH && i + 32 <= buf.length) { out.push({ type: "touch", action: buf[i + 1], pointerId: Number(buf.readBigInt64BE(i + 2)), x: buf.readInt32BE(i + 10), y: buf.readInt32BE(i + 14), width: buf.readUInt16BE(i + 18), height: buf.readUInt16BE(i + 20) }); i += 32; }
    else if (t === CONTROL.INJECT_KEYCODE && i + 14 <= buf.length) { out.push({ type: "key", action: buf[i + 1], keycode: buf.readInt32BE(i + 2) }); i += 14; }
    else if (t === CONTROL.INJECT_TEXT && i + 5 <= buf.length) { const n = buf.readUInt32BE(i + 1); out.push({ type: "text", text: buf.subarray(i + 5, i + 5 + n).toString("utf8") }); i += 5 + n; }
    else if (t === CONTROL.INJECT_SCROLL && i + 21 <= buf.length) { out.push({ type: "scroll" }); i += 21; }
    else if (t === CONTROL.ROTATE_DEVICE || t === CONTROL.RESET_VIDEO) { out.push({ type: t === CONTROL.ROTATE_DEVICE ? "rotate" : "reset" }); i += 1; }
    else break; // fake only: messages are written whole, so a partial tail never happens in practice
  }
  return out;
}

class FakeSocket extends Duplex {
  constructor(onWrite) { super(); this.onWrite = onWrite; }
  _read() {}
  _write(c, _e, cb) { try { this.onWrite?.(c); } catch {} cb(); }
}

class FakeHostError extends Error {
  constructor(code, message) { super(message); this.name = "DeviceHostError"; this.code = code; }
}
// Same handshake reads as server/device-host.mjs (kept private there): the first byte, then "has unread bytes".
function readFirstByte(sock, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); sock.off("readable", onReadable); sock.off("end", onEnd); sock.off("error", onEnd); sock.off("close", onEnd); resolve(v); };
    const onReadable = () => { const b = sock.read(1); if (b) finish(b[0]); };
    const onEnd = () => finish(null);
    const t = setTimeout(onEnd, timeoutMs);
    sock.on("readable", onReadable); sock.once("end", onEnd); sock.once("error", onEnd); sock.once("close", onEnd);
    if (sock.destroyed || sock.readableEnded) onEnd(); else onReadable();
  });
}
function waitReadable(sock, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); sock.off("readable", onReadable); sock.off("end", onEnd); sock.off("error", onEnd); sock.off("close", onEnd); resolve(v); };
    const onReadable = () => { const b = sock.read(); if (b?.length) { sock.unshift(b); finish(true); } };
    const onEnd = () => finish(false);
    const t = setTimeout(onEnd, timeoutMs);
    sock.on("readable", onReadable); sock.once("end", onEnd); sock.once("error", onEnd); sock.once("close", onEnd);
    if (sock.destroyed || sock.readableEnded) onEnd(); else onReadable();
  });
}

/**
 * createFakeDeviceHost({ width, height, fps, devices, refuseConnects, acceptDelayMs, delays, leaseRetryMs }) -> object with
 * the DeviceHost stream-lease API (docs/PLAN_PHONE_STREAM_LEASE_1224.md): acquireStreamLease(id, opts) -> {deviceId, state,
 * held, start() -> {video, control}, stop()}, leaseState(id), retryLeaseStop(id), shutdown(), verifyRecovery(), listDevices().
 *
 * Test controls: `controlLog` (every parsed control message), `servers` / `forwards` / `leases` (live state), `fail.remove`
 * and `fail.stop` (mutable counters: the next n forward removals / server stops fail, so a lease can be forced `stuck`),
 * `events` (EventEmitter: spawned, forward, forward-removed, remove-failed, server-stopped, stop-failed, lease-closed,
 * lease-stuck, shutdown, adb-killed), `calls` (shutdown / verifyRecovery / retryLeaseStop / stopPasses counts).
 * `refuseConnects: n` drops the first n connections without the dummy byte (the real "server not ready yet" path).
 *
 * Accept is asynchronous, like adb forward / `ssh -W`: the device side accepts a connection `acceptDelayMs` later, only if
 * the forward still exists then. scrcpy order is kept: video accepted -> dummy byte; control accepted -> device meta, codec
 * meta, config, frames. `delays: {push, spawn, forward, remove, stop}` (ms) slow the lease steps down (cancellation tests).
 * Like the real host, every start step after an await is fenced and a stop pass waits for in-flight steps, so nothing a
 * start acquires after stop() survives; a stop pass retries `leaseRetryMs` times, then the lease ends `stuck`.
 */
export function createFakeDeviceHost({ width = 144, height = 256, fps = 10, name = "VS Fake Phone", refuseConnects = 0, acceptDelayMs = 0, delays = {},
  leaseRetryMs = [5, 10, 20], home = undefined, targetKey = "fake", devices = [{ id: "dev_fakeemulator01", serial: "dev_fakeemulator01", state: "device", kind: "emulator" }] } = {}) {
  const controlLog = [];
  const installLog = [];
  const shellLog = [];
  const forwards = new Map(); // port -> srv
  const servers = new Set();
  const leases = new Map(); // deviceId -> lease record
  const ownedEmulators = new Set();
  const bootCalls = [];
  const stopCalls = [];
  let liveDevices = devices.map((d) => ({ ...d, serial: d.serial || d.id }));
  let nextEmuSeq = 1;
  const events = new EventEmitter();
  const fail = { remove: 0, stop: 0 };
  const practice = { bootError: null, stopFail: 0 };
  const deployFail = { install: 0, launch: 0, build: 0 };
  const calls = { shutdown: 0, verifyRecovery: 0, retryLeaseStop: 0, stopPasses: 0, bootEmulator: 0, stopEmulator: 0 };
  let refuse = refuseConnects;
  let nextPort = 40000;
  let shutting = 0;
  const wait = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
  const known = (id) => { if (!liveDevices.some((d) => d.id === id)) throw new FakeHostError("UNKNOWN_DEVICE", "unknown device id"); };
  const startVideo = (srv) => {
    const v = srv.video;
    let idr = 0;
    const frame = () => { if (srv.stopped) return; const scene = srv.scene; scene.st.t++; if (scene.st.flash > 0) scene.st.flash--; v.push(encodeScrcpyPacket({ key: true, pts: idr * Math.round(1e6 / fps), data: scene.draw(idr++) })); };
    const sendConfig = () => v.push(encodeScrcpyPacket({ config: true, data: h264Config(srv.size.width, srv.size.height) }));
    srv.reset = () => { sendConfig(); frame(); };
    // ROTATE_DEVICE: the screen size swaps and the encoder restarts with a new config (like scrcpy on a rotation).
    srv.rotate = () => { srv.size = { width: srv.size.height, height: srv.size.width }; srv.scene = makeScene(srv.size.width, srv.size.height); sendConfig(); frame(); };
    v.push(encodeScrcpyHeader({ name, width, height }));
    sendConfig();
    frame();
    srv.timer = setInterval(frame, Math.round(1000 / fps));
    srv.timer.unref?.();
  };
  const onControl = (srv, buf) => {
    for (const m of parseControl(buf)) {
      controlLog.push(m);
      const st = srv.scene.st;
      if (m.type === "touch") {
        // scrcpy Controller.injectTouch: a position for another screen size is dropped BEFORE the pointer state changes.
        if (m.width !== srv.size.width || m.height !== srv.size.height) { m.ignored = true; continue; }
        if (m.action === 1) srv.pointers.delete(m.pointerId); else srv.pointers.add(m.pointerId);
      }
      if (m.type === "rotate") srv.rotate?.();
      if (m.type === "touch" && m.action !== 1) st.touch = { x: m.x, y: m.y };
      if (m.type === "key" || m.type === "text") st.flash = 3;
      if (m.type === "reset") srv.reset?.();
    }
  };
  const openSocket = (lease, port) => {
    if (!forwards.has(port)) throw new FakeHostError("BAD_ARGS", "not a forward this lease created");
    const sock = new FakeSocket();
    lease.streams.add(sock);
    const accept = () => {
      if (sock.destroyed) return;
      const srv = forwards.get(port); // the forward must still exist when the device side accepts
      if (!srv || srv.stopped || srv.accepted >= 2 || refuse > 0) { if (refuse > 0) refuse--; sock.push(null); return; }
      srv.accepted++;
      if (srv.accepted === 1) { srv.video = sock; sock.push(Buffer.from([0])); return; } // dummy byte
      sock.onWrite = (buf) => onControl(srv, buf);
      srv.control = sock;
      startVideo(srv); // device meta only after the control socket is accepted (scrcpy Server.scrcpy order)
    };
    if (acceptDelayMs > 0) { const t = setTimeout(accept, acceptDelayMs); sock.once("close", () => clearTimeout(t)); } else setImmediate(accept);
    return sock;
  };
  /** A start/stop step whose side effect may land after stop(): stop passes wait for every one in flight. */
  const step = (lease, fn) => {
    const p = (async () => fn())();
    lease.inflight.add(p);
    p.finally(() => lease.inflight.delete(p)).catch(() => {});
    return p;
  };
  const fence = (lease) => {
    if (shutting) throw new FakeHostError("HOST_STOPPING", "device host is shutting down");
    if (lease.state !== "starting") throw new FakeHostError("LEASE_STOPPED", "stream lease was stopped while starting");
  };
  const held = (lease) => {
    const h = [];
    if (lease.srv && !lease.srvGone) h.push("server");
    if (lease.ports.size) h.push("forward");
    return h;
  };
  const removePort = (lease, port) => step(lease, async () => {
    await wait(delays.remove);
    if (fail.remove > 0) { fail.remove--; events.emit("remove-failed", { deviceId: lease.deviceId, port }); return false; }
    forwards.delete(port); lease.ports.delete(port);
    events.emit("forward-removed", { deviceId: lease.deviceId, port });
    return true;
  });
  const stopServer = async (lease) => {
    const srv = lease.srv;
    if (!srv || lease.srvGone) return true;
    if (fail.stop > 0) { fail.stop--; events.emit("stop-failed", { deviceId: lease.deviceId }); return false; }
    srv.stopped = true; clearInterval(srv.timer); srv.video?.push(null); srv.video?.destroy(); srv.control?.destroy();
    await wait(delays.stop);
    servers.delete(srv); lease.srvGone = true;
    events.emit("server-stopped", { deviceId: lease.deviceId });
    return true;
  };
  async function stopPass(lease) {
    lease.state = "stopping";
    calls.stopPasses++;
    for (const s of lease.streams) { try { s.destroy(); } catch { /* gone */ } }
    lease.streams.clear();
    for (const w of [0, ...leaseRetryMs]) {
      if (w) await wait(w);
      await Promise.allSettled([...lease.inflight]);
      await stopServer(lease);
      for (const port of [...lease.ports]) await removePort(lease, port);
      if (lease.inflight.size) continue;
      if (!held(lease).length) {
        lease.state = "closed";
        if (leases.get(lease.deviceId) === lease) leases.delete(lease.deviceId);
        events.emit("lease-closed", { deviceId: lease.deviceId });
        return { state: "closed" };
      }
    }
    lease.state = "stuck";
    const e = new FakeHostError("TEARDOWN_FAILED", `stream teardown for ${lease.deviceId} not confirmed: ${held(lease).join(", ")} still held; POST /reset retries`);
    e.deviceId = lease.deviceId; e.held = held(lease);
    events.emit("lease-stuck", { deviceId: lease.deviceId, held: e.held });
    throw e;
  }
  function stopLease(lease) {
    if (lease.stopP) return lease.stopP;
    if (lease.state === "closed") return Promise.resolve({ state: "closed" });
    const p = stopPass(lease).finally(() => { if (lease.stopP === p) lease.stopP = null; });
    lease.stopP = p;
    p.catch(() => {});
    return p;
  }
  async function stopAll() {
    const ls = [...leases.values()];
    await Promise.allSettled(ls.map(stopLease));
    return ls.filter((l) => l.state === "stuck").map((l) => l.deviceId);
  }
  async function leaseStart(lease) {
    const o = lease.opts;
    try {
      fence(lease);
      if (!o.skipPush) { await step(lease, () => wait(delays.push)); fence(lease); }
      await step(lease, async () => {
        await wait(delays.spawn); // like a real spawn: the server exists even if stop() ran meanwhile (the stop pass disposes it)
        // size = the screen size touches must carry; pointers = scrcpy's PointersState (a slot is retired only by an applied up).
        const srv = { accepted: 0, video: null, control: null, timer: null, stopped: false, scene: makeScene(width, height), size: { width, height }, pointers: new Set() };
        servers.add(srv); lease.srv = srv;
        events.emit("spawned", { deviceId: lease.deviceId });
      });
      fence(lease);
      const port = await step(lease, async () => {
        await wait(delays.forward); // like adb: the forward is created even if the server dies meanwhile
        const p = nextPort++;
        forwards.set(p, lease.srv); lease.ports.add(p);
        events.emit("forward", { deviceId: lease.deviceId, port: p });
        return p;
      });
      fence(lease);
      const deadline = Date.now() + o.connectTimeoutMs;
      const left = () => Math.min(o.attemptTimeoutMs, Math.max(1, deadline - Date.now()));
      let video = null;
      while (!video) {
        fence(lease);
        if (Date.now() > deadline) throw new FakeHostError("CONNECT_TIMEOUT", "scrcpy server did not answer in time");
        const s = openSocket(lease, port);
        const b = await readFirstByte(s, left());
        fence(lease);
        if (b === 0) video = s;
        else { s.destroy(); lease.streams.delete(s); await wait(o.retryMs); fence(lease); }
      }
      const control = openSocket(lease, port);
      const ready = await waitReadable(video, Math.max(1, deadline - Date.now()));
      fence(lease);
      if (!ready) throw new FakeHostError("CONNECT_TIMEOUT", "scrcpy server did not accept the control socket in time");
      if (control.destroyed || control.readableEnded) throw new FakeHostError("CONTROL_CLOSED", "control socket closed while connecting");
      await removePort(lease, port); // R2: a failed drop keeps the port for stop()
      fence(lease);
      lease.state = "active";
      return { video, control };
    } catch (e) {
      let stopErr = null;
      if (lease.state === "starting") await stopLease(lease).catch((x) => { stopErr = x; });
      else if (lease.stopP) await lease.stopP.catch((x) => { stopErr = x; });
      if (lease.state === "stuck" || stopErr?.code === "TEARDOWN_FAILED") {
        const t = new FakeHostError("TEARDOWN_FAILED", `stream start failed (${e?.code ?? "error"}) and its teardown for ${lease.deviceId} was not confirmed; POST /reset retries`);
        t.deviceId = lease.deviceId; t.held = held(lease); t.leaseState = lease.state; t.startCode = e?.code; t.cause = e;
        throw t;
      }
      throw e;
    }
  }
  const ms = (v, d) => (Number.isInteger(v) && v > 0 && v <= 600_000 ? v : d);
  const waitAbortable = (ms, signal) => new Promise((res, rej) => {
    if (signal?.aborted) return rej(new FakeHostError("ABORTED", "operation aborted"));
    if (!ms || ms <= 0) return res();
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); res(); }, ms);
    const onAbort = () => { clearTimeout(t); rej(new FakeHostError("ABORTED", "operation aborted")); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  const host = {
    kind: "fake", targetKey, controlLog, installLog, shellLog, bootCalls, stopCalls, servers, forwards, leases, ownedEmulators, events, fail, deployFail, calls, practice,
    setDevices(next) { liveDevices = next.map((d) => ({ ...d, serial: d.serial || d.id })); },
    removeDevice(id) { liveDevices = liveDevices.filter((d) => d.id !== id); },
    async listDevices() { return liveDevices.map((d) => ({ ...d, serial: d.serial || d.id })); },
    deviceKey(id, { home: callHome } = {}) {
      const dev = liveDevices.find((d) => d.id === id);
      if (!dev) throw new FakeHostError("UNKNOWN_DEVICE", "unknown device id");
      const salt = loadOrCreateDeviceKeySalt(callHome ?? home);
      return computeDeviceKey(salt, host.targetKey, dev.serial);
    },
    async bootEmulator(avdName, opts = {}) {
      calls.bootEmulator++;
      bootCalls.push({ avdName, opts, at: Date.now() });
      if (shutting) throw new FakeHostError("HOST_SHUTTING_DOWN", "device host is shutting down");
      if (typeof avdName !== "string" || !/^[A-Za-z0-9_.-]+$/.test(avdName) || avdName.startsWith("-")) {
        throw new FakeHostError("BAD_AVD", "unsafe AVD name");
      }
      await waitAbortable(delays.boot ?? 0, opts.signal);
      if (practice.bootError) {
        const spec = practice.bootError;
        const err = new FakeHostError(spec.code ?? "BOOT_FAILED", spec.message ?? "fake boot error");
        if (spec.unconfirmed) err.unconfirmed = true;
        if (spec.unregistered) err.unregistered = true;
        if (spec.ownedEmulatorId) {
          const id = spec.ownedEmulatorId;
          ownedEmulators.add(id);
          if (!spec.unregistered && !liveDevices.some((d) => d.id === id)) {
            liveDevices.push({ id, serial: id, state: "device", kind: "emulator" });
          }
          err.ownedEmulatorId = id;
        }
        throw err;
      }
      const id = `dev_fakepractice${String(nextEmuSeq++).padStart(2, "0")}`;
      ownedEmulators.add(id);
      liveDevices.push({ id, serial: id, state: "device", kind: "emulator" });
      events.emit("emulator-booted", { deviceId: id, avdName });
      return { id };
    },
    async stopEmulator(id, opts = {}) {
      calls.stopEmulator++;
      stopCalls.push({ id, opts, at: Date.now() });
      if (!ownedEmulators.has(id)) throw new FakeHostError("NOT_OURS", "this host did not boot that emulator");
      await wait(delays.emuStop ?? 0);
      if (practice.stopFail > 0) {
        practice.stopFail--;
        throw new FakeHostError("EMU_STOP_FAILED", "fake emulator stop not confirmed; ownership kept");
      }
      ownedEmulators.delete(id);
      liveDevices = liveDevices.filter((d) => d.id !== id);
      events.emit("emulator-stopped", { deviceId: id });
    },
    async install(id, apkPath, { signal = null } = {}) {
      known(id);
      if (typeof apkPath !== "string" || !/\.apk$/i.test(apkPath)) throw new FakeHostError("BAD_ARGS", "install needs a .apk path");
      await waitAbortable(delays.install ?? 25, signal);
      installLog.push({ id, apkPath, at: Date.now() });
      if (deployFail.install > 0) {
        deployFail.install--;
        throw new FakeHostError("INSTALL_FAILED", "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: fake install error]");
      }
      events.emit("installed", { deviceId: id, apkPath });
      return { ok: true, stageCleanup: "ok" };
    },
    async shell(id, argv, { signal = null } = {}) {
      known(id);
      if (!Array.isArray(argv) || argv.length === 0) throw new FakeHostError("BAD_ARGS", "shell needs a non-empty argv");
      await waitAbortable(delays.launch ?? 20, signal);
      shellLog.push({ id, argv: [...argv], at: Date.now() });
      if (argv[0] === "am" && argv[1] === "start" && deployFail.launch > 0) {
        deployFail.launch--;
        return { code: 1, stdout: "", stderr: "Error: Activity class {com.vibesquad.desktop/com.vibesquad.desktop.MainActivity} does not exist (fake launch error)" };
      }
      events.emit("shell", { deviceId: id, argv: [...argv] });
      return { code: 0, stdout: argv[0] === "am" ? "Starting: Intent { cmp=com.vibesquad.desktop/.MainActivity }\n" : "", stderr: "" };
    },
    acquireStreamLease(id, opts = {}) {
      if (shutting) throw new FakeHostError("HOST_STOPPING", "device host is shutting down");
      if (leases.has(id)) throw new FakeHostError("LEASE_BUSY", "that device already has a stream lease");
      known(id);
      const lease = { deviceId: id, state: "starting", srv: null, srvGone: false, ports: new Set(), streams: new Set(), inflight: new Set(), stopP: null, startP: null,
        opts: { skipPush: !!opts.skipPush, connectTimeoutMs: ms(opts.connectTimeoutMs, 15_000), attemptTimeoutMs: ms(opts.attemptTimeoutMs, 3000), retryMs: ms(opts.retryMs, 150) } };
      leases.set(id, lease);
      return Object.freeze({
        deviceId: id,
        get state() { return lease.state; },
        get held() { return held(lease); },
        start: () => { lease.startP ??= leaseStart(lease); return lease.startP; },
        stop: () => stopLease(lease),
      });
    },
    leaseState(id) { return leases.get(id)?.state ?? "none"; },
    retryLeaseStop(id) {
      calls.retryLeaseStop++;
      const lease = leases.get(id);
      const state = lease?.state ?? "none";
      if (state !== "stuck" && state !== "stopping") {
        const e = new FakeHostError("LEASE_NOT_STUCK", `no stuck stream teardown for that device (state ${state})`);
        e.state = state;
        return Promise.reject(e);
      }
      return stopLease(lease);
    },
    /** One final stop pass per lease; a lease left stuck skips the (pretend) adb kill-server and throws SHUTDOWN_UNCONFIRMED. */
    async shutdown() {
      calls.shutdown++;
      shutting++;
      try {
        events.emit("shutdown", { leases: leases.size });
        const stuck = await stopAll();
        if (stuck.length) {
          const e = new FakeHostError("SHUTDOWN_UNCONFIRMED", `stream teardown unconfirmed for ${stuck.join(", ")}; adb kill-server skipped and their forwards kept, retry /reset or shutdown()`);
          e.stuck = stuck;
          throw e;
        }
        events.emit("adb-killed", {});
        return { stopped: true };
      } finally { shutting--; }
    },
    /** No adb server to verify here. */
    async verifyRecovery() { calls.verifyRecovery++; return { recovered: true }; },
  };
  return host;
}
