// @and idea-2868 L1: DeviceHost-owned StreamLease (docs/PLAN_PHONE_STREAM_LEASE_1224.md). Every test drives the host over an
// in-memory fake transport: a fake adb (forwards, listeners, forward --list, kill-server), a controllable fake scrcpy child
// (exits on kill, ignores kill = stuck, or fails to spawn), and fake forward sockets that speak just enough of scrcpy's
// tunnel_forward handshake (dummy byte on video, device meta once control connects). One real-process test at the end
// covers the default killTree path through LocalDeviceHost.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStdioForwardArgs, createHostWithTransport, LocalDeviceHost } from "../server/device-host.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, ms = 3000) => { const end = Date.now() + ms; while (!pred()) { if (Date.now() > end) return false; await sleep(5); } return true; };

let nextPid = 900_000;
/** Controllable scrcpy child. mode: "exits" (kill -> exit after exitDelayMs), "stuck" (ignores kill), "spawnError" (emits error, never exits). */
class FakeChild extends EventEmitter {
  exitCode = null; signalCode = null; kills = 0;
  constructor(serial, mode, exitDelayMs) { super(); this.pid = nextPid++; this.serial = serial; this.mode = mode; this.exitDelayMs = exitDelayMs; }
  exit(signal = "SIGKILL") { if (this.exitCode !== null || this.signalCode !== null) return; this.signalCode = signal; this.emit("exit", null, signal); }
}
class FakeSocket extends Duplex {
  constructor(port) { super(); this.port = port; }
  _read() {}
  _write(_c, _e, cb) { cb(); }
}

/** In-memory fake adb + device. `behavior`: "ok" (scrcpy answers), "hang" (video never gets the dummy byte). */
function fakeTransport({ devices = ["R1"], serverPort = 5137 } = {}) {
  const fx = {
    devices: [...devices], listeners: new Map(), forwards: new Map(), log: [], children: [], sockets: [],
    childMode: "exits", exitDelayMs: 0, behavior: "ok", removeFails: false, listFails: false,
    forwardHook: null, // async (serial, port, spec) => result | undefined (default handling)
    fwdAddr: "127.0.0.1", serverAddr: "127.0.0.1",
    adb: (rest) => fx.log.filter((e) => e.adb).map((e) => e.adb).filter((a) => rest.every((x, i) => x === undefined || a[i] === x)),
    index: (pred) => fx.log.findIndex(pred),
  };
  const ok = (stdout = "") => ({ code: 0, signal: null, stdout, stderr: "" });
  const fail = (stderr) => ({ code: 1, signal: null, stdout: "", stderr });
  let video = null;
  const t = {
    remote: false,
    async run(_file, args) {
      assert.equal(args[0], "-P"); assert.equal(args[1], String(serverPort));
      const a = args.slice(2);
      fx.log.push({ adb: a });
      await sleep(0);
      if (a[0] === "start-server") { fx.listeners.set(serverPort, [fx.serverAddr]); return ok(); }
      if (a[0] === "kill-server") { fx.listeners.clear(); fx.forwards.clear(); return ok(); }
      if (a[0] === "devices") return ok(`List of devices attached\n${fx.devices.map((d) => `${d}\tdevice\n`).join("")}`);
      if (a[0] !== "-s") return ok();
      const [, serial, kind, ...rest] = a;
      if (kind === "forward" && rest[0] === "--no-rebind") {
        const port = Number(rest[1].slice(4));
        if (fx.forwardHook) { const r = await fx.forwardHook(serial, port, rest[2]); if (r) return r; }
        fx.forwards.set(port, { serial, spec: rest[2] }); fx.listeners.set(port, [fx.fwdAddr]);
        return ok();
      }
      if (kind === "forward" && rest[0] === "--remove") {
        if (fx.removeFails) return fail("cannot remove");
        const port = Number(rest[1].slice(4));
        if (!fx.forwards.has(port)) return fail("listener not found");
        fx.forwards.delete(port); fx.listeners.delete(port);
        return ok();
      }
      if (kind === "forward" && rest[0] === "--list") {
        if (fx.listFails) return fail("list failed");
        return ok([...fx.forwards].map(([p, f]) => `${f.serial} tcp:${p} ${f.spec}\n`).join(""));
      }
      return ok(); // push, shell
    },
    async listeners(port) { return fx.listeners.get(port) ?? []; },
    spawn(_file, args) {
      const c = new FakeChild(args[args.indexOf("-s") + 1], fx.childMode, fx.exitDelayMs);
      c.args = args.slice(2);
      fx.children.push(c); fx.log.push({ spawn: c.serial });
      if (c.mode === "spawnError") setImmediate(() => c.emit("error", new Error("spawn ENOENT")));
      return c;
    },
    kill(c) {
      c.kills++; fx.log.push({ kill: c.serial });
      if (c.mode === "exits") { if (c.exitDelayMs) setTimeout(() => c.exit(), c.exitDelayMs); else setImmediate(() => c.exit()); }
    },
    connect(port) {
      const s = new FakeSocket(port);
      fx.sockets.push(s); fx.log.push({ connect: port });
      if (!fx.forwards.has(port)) { setImmediate(() => s.destroy()); return s; }
      if (fx.behavior === "ok") {
        if (!video || video.destroyed) { video = s; setImmediate(() => s.push(Buffer.from([0]))); }
        else { const v = video; video = null; setImmediate(() => v.push(Buffer.from("meta"))); }
      }
      return s;
    },
    portFree: async () => true,
    async stage(p, fn) { return { value: await fn(p), cleanup: "ok" }; },
    async sdkPaths() { return { adb: "/fake/adb", emulator: null, sdkRoot: "/fake" }; },
  };
  return { t, fx };
}

let keyN = 0;
async function setup(opts = {}) {
  const { t, fx } = fakeTransport(opts);
  const h = createHostWithTransport(t, { targetKey: `lease-test-${keyN++}`, scrcpyStopTimeoutMs: opts.stopMs ?? 40, leaseRetryMs: [5, 10, 15] });
  const ids = (await h.listDevices()).map((d) => d.id);
  return { h, fx, ids };
}
const LOPTS = { version: "3.3.1", serverPath: "/abs/scrcpy-server.jar", options: { max_size: 1280, control: true }, connectTimeoutMs: 2000, attemptTimeoutMs: 500, retryMs: 5 };
const fwdPorts = (fx, serial) => fx.adb(["-s", serial, "forward", "--no-rebind"]).map((a) => Number(a[4].slice(4)));

// ---- transitions -----------------------------------------------------------------------------------------------------
test("none -> starting -> active: push, fenced spawn, verified forward, video+control, R2 confirmed drop updates forwardPorts", async () => {
  const { h, fx, ids: [id] } = await setup();
  assert.equal(h.leaseState(id), "none");
  const lease = h.acquireStreamLease(id, LOPTS);
  assert.equal(lease.state, "starting"); assert.equal(h.leaseState(id), "starting");
  const { video, control } = await lease.start();
  assert.equal(lease.state, "active");
  assert.ok(video instanceof Duplex && control instanceof Duplex && video !== control);
  assert.deepEqual(lease.held, ["server"], "R2 confirmed drop: no forward held, only the running server");
  assert.equal(fx.forwards.size, 0, "forward removed after both connections were accepted");
  const push = fx.adb(["-s", "R1", "push"]);
  assert.deepEqual(push, [["-s", "R1", "push", "/abs/scrcpy-server.jar", "/data/local/tmp/vs-scrcpy-server.jar"]]);
  const c = fx.children[0];
  assert.deepEqual(c.args.slice(0, 7), ["-s", "R1", "shell", "CLASSPATH=/data/local/tmp/vs-scrcpy-server.jar", "app_process", "/", "com.genymobile.scrcpy.Server"]);
  assert.deepEqual(c.args.slice(-5), ["max_size=1280", "control=true", "tunnel_forward=true", "audio=false", "video_codec=h264"]);
  assert.ok(!fx.log.some((e) => e.adb?.includes("reverse")), "never adb reverse");
  const [port] = fwdPorts(fx, "R1");
  assert.match(fx.adb(["-s", "R1", "forward", "--no-rebind"])[0][5], /^localabstract:scrcpy_[0-7][0-9a-f]{7}$/);
  assert.ok(fx.index((e) => e.spawn) < fx.index((e) => e.adb?.[3] === "--no-rebind"), "spawn before forward");
  assert.deepEqual(fx.adb(["-s", "R1", "forward", "--remove"]), [["-s", "R1", "forward", "--remove", `tcp:${port}`]]);
  assert.ok(fx.adb(["-s", "R1", "forward", "--list"]).length >= 1, "R2 reconciles with forward --list");
  assert.deepEqual(await lease.stop(), { state: "closed" });
  assert.equal(c.kills, 1); assert.ok(video.destroyed && control.destroyed, "lease owns and closes the sockets");
  assert.equal(h.leaseState(id), "none");
  assert.deepEqual(await lease.stop(), { state: "closed" }, "stop after closed is a no-op");
});

test("R2 failed drop keeps the port pinned for stop(); stop removes it by lease.serial", async () => {
  const { h, fx, ids: [id] } = await setup();
  fx.removeFails = true;
  const lease = h.acquireStreamLease(id, LOPTS);
  await lease.start();
  assert.equal(lease.state, "active", "a failed R2 drop is not a start failure");
  assert.deepEqual(lease.held, ["server", "forward"]);
  const [port] = fwdPorts(fx, "R1");
  assert.ok(fx.forwards.has(port));
  await assert.rejects(h.removeForward(id, port), { code: "LEASE_OWNED" }, "public removeForward cannot touch a lease's forward");
  fx.removeFails = false;
  assert.deepEqual(await lease.stop(), { state: "closed" });
  assert.equal(fx.forwards.size, 0);
  assert.deepEqual(fx.adb(["-s", "R1", "forward", "--remove"]).at(-1), ["-s", "R1", "forward", "--remove", `tcp:${port}`]);
});

test("acquire guards: vanished id -> UNKNOWN_DEVICE (no pin); LEASE_BUSY while starting/stopping/stuck; bad options -> BAD_ARGS (no pin)", async () => {
  const { h, fx, ids: [id] } = await setup({ devices: ["R1", "R2"] });
  assert.throws(() => h.acquireStreamLease("dev_nope", LOPTS), { code: "UNKNOWN_DEVICE" });
  assert.throws(() => h.acquireStreamLease("dev_nope", LOPTS), { code: "UNKNOWN_DEVICE" }, "still UNKNOWN_DEVICE, never LEASE_BUSY: nothing was pinned");
  assert.equal(h.leaseState("dev_nope"), "none");
  for (const bad of [{ ...LOPTS, version: "x" }, { ...LOPTS, options: { "tunnel_forward": "false" } }, { ...LOPTS, options: { max_size: "1 2" } }, { version: "3.3.1" }]) {
    assert.throws(() => h.acquireStreamLease(id, bad), { code: "BAD_ARGS" });
    assert.equal(h.leaseState(id), "none");
  }
  const lease = h.acquireStreamLease(id, LOPTS);
  assert.throws(() => h.acquireStreamLease(id, LOPTS), { code: "LEASE_BUSY" }, "starting");
  await lease.start();
  assert.throws(() => h.acquireStreamLease(id, LOPTS), { code: "LEASE_BUSY" }, "active");
  fx.children[0].exitDelayMs = 30;
  const p = lease.stop();
  assert.equal(lease.state, "stopping");
  assert.throws(() => h.acquireStreamLease(id, LOPTS), { code: "LEASE_BUSY" }, "stopping");
  await p;
  const l2 = h.acquireStreamLease(id, LOPTS); // closed -> none -> acquirable again
  fx.childMode = "stuck";
  await l2.start();
  await assert.rejects(l2.stop(), { code: "TEARDOWN_FAILED" });
  assert.equal(h.leaseState(id), "stuck");
  assert.throws(() => h.acquireStreamLease(id, LOPTS), { code: "LEASE_BUSY" }, "stuck");
});

test("start failure after spawn: forward error or connect timeout kills the child and cleans forward --list", async () => {
  const { h, fx, ids: [id] } = await setup();
  fx.forwardHook = async () => ({ code: 1, signal: null, stdout: "", stderr: "error: device offline" });
  await assert.rejects(h.acquireStreamLease(id, LOPTS).start(), { code: "FORWARD_FAILED" });
  assert.equal(fx.children[0].kills, 1); assert.equal(h.leaseState(id), "none");
  fx.forwardHook = null; fx.behavior = "hang";
  await assert.rejects(h.acquireStreamLease(id, { ...LOPTS, connectTimeoutMs: 60, attemptTimeoutMs: 20 }).start(), { code: "CONNECT_TIMEOUT" });
  assert.equal(fx.children[1].kills, 1);
  // fwdPorts lists every --no-rebind attempt: [0] is sub-case 1's refused forward (never landed, nothing to remove),
  // the last one is sub-case 2's landed forward, which the timeout cleanup must remove and confirm via --list.
  const ports = fwdPorts(fx, "R1");
  assert.equal(ports.length, 2);
  assert.equal(fx.adb(["-s", "R1", "forward", "--remove", `tcp:${ports[0]}`]).length, 0, "refused forward is not removed");
  const port = ports[1];
  assert.equal(fx.forwards.size, 0, "forward removed");
  assert.equal(fx.adb(["-s", "R1", "forward", "--remove", `tcp:${port}`]).length, 1);
  assert.ok(fx.adb(["-s", "R1", "forward", "--list"]).length >= 1, "cleanup confirms via forward --list");
  assert.ok(fx.sockets.every((s) => s.destroyed), "every attempt socket destroyed");
  assert.equal(h.leaseState(id), "none");
});

test("concurrent stop() mid-start disposes late arrivals: a forward landing after stop() is pinned, removed, never connected", async () => {
  const { h, fx, ids: [id] } = await setup();
  let land;
  fx.forwardHook = (serial, port, spec) => new Promise((r) => { land = () => { fx.forwards.set(port, { serial, spec }); fx.listeners.set(port, ["127.0.0.1"]); r({ code: 0, signal: null, stdout: "", stderr: "" }); }; });
  const lease = h.acquireStreamLease(id, LOPTS);
  const started = lease.start();
  assert.ok(await waitFor(() => land));
  const stopped = lease.stop();
  assert.equal(lease.state, "stopping");
  await sleep(10);
  land(); // the forward exec answers after stop() began
  assert.deepEqual(await stopped, { state: "closed" });
  await assert.rejects(started, { code: "LEASE_STOPPED" });
  assert.equal(fx.forwards.size, 0, "late forward removed by the stop pass");
  assert.equal(fx.sockets.length, 0, "no connect after stop");
  assert.equal(fx.children[0].kills, 1);
  assert.equal(h.leaseState(id), "none");
});

test("vanished device: listDevices keeps the id pinned while leased; stop removes the forward by lease.serial; next listDevices reaps", async () => {
  const { h, fx, ids: [id] } = await setup();
  fx.removeFails = true;
  const lease = h.acquireStreamLease(id, LOPTS);
  await lease.start();
  const [port] = fwdPorts(fx, "R1");
  fx.devices = []; // unplugged
  assert.deepEqual(await h.listDevices(), []);
  assert.throws(() => h.acquireStreamLease(id, LOPTS), { code: "LEASE_BUSY" }, "id still pinned (not reaped) while the lease lives");
  fx.removeFails = false;
  assert.deepEqual(await lease.stop(), { state: "closed" });
  assert.deepEqual(fx.adb(["-s", "R1", "forward", "--remove"]).at(-1), ["-s", "R1", "forward", "--remove", `tcp:${port}`], "removed via the lease's own serial");
  await h.listDevices();
  assert.throws(() => h.acquireStreamLease(id, LOPTS), { code: "UNKNOWN_DEVICE" }, "reaped once the lease closed");
});

test("spawn `error` settles the child at once: no scrcpyStopTimeoutMs stall", async () => {
  const { h, fx, ids: [id] } = await setup({ stopMs: 1500 });
  fx.childMode = "spawnError";
  const lease = h.acquireStreamLease(id, LOPTS);
  await lease.start();
  await sleep(5);
  assert.deepEqual(lease.held, [], "an errored child is not held");
  const t0 = Date.now();
  assert.deepEqual(await lease.stop(), { state: "closed" });
  assert.ok(Date.now() - t0 < 500, `stop took ${Date.now() - t0}ms`);
});

test("stuck locks only its device: a second device still acquires and streams", async () => {
  const { h, fx, ids: [a, b] } = await setup({ devices: ["R1", "R2"] });
  fx.childMode = "stuck";
  const la = h.acquireStreamLease(a, LOPTS);
  await la.start();
  await assert.rejects(la.stop(), (e) => e.code === "TEARDOWN_FAILED" && e.deviceId === a && e.held.includes("server"));
  assert.equal(h.leaseState(a), "stuck");
  assert.equal(h.poisoned, false, "stuck is per-device, not host poison");
  fx.childMode = "exits";
  const lb = h.acquireStreamLease(b, LOPTS);
  await lb.start();
  assert.equal(lb.state, "active");
  assert.equal(h.leaseState(a), "stuck");
  await lb.stop();
  assert.equal(fx.children[0].kills, 4, "stuck pass: 1 + 3 retries, bounded");
});

// ---- review points ---------------------------------------------------------------------------------------------------
test("RP1: #stopP clears on settle; retryLeaseStop from stuck runs a fresh pass (never replays the old rejection)", async () => {
  const { h, fx, ids: [id] } = await setup();
  fx.childMode = "stuck";
  const lease = h.acquireStreamLease(id, LOPTS);
  await lease.start();
  const first = lease.stop();
  await assert.rejects(first, { code: "TEARDOWN_FAILED" });
  assert.equal(h.leaseState(id), "stuck");
  await assert.rejects(h.retryLeaseStop(id), { code: "TEARDOWN_FAILED" }, "still stuck: a fresh pass ran and failed again");
  assert.equal(fx.children[0].kills, 8, "the retry really ran (1 + 3 kills per pass)");
  fx.children[0].mode = "exits";
  const again = h.retryLeaseStop(id);
  assert.notEqual(again, first);
  assert.deepEqual(await again, { state: "closed" });
  assert.equal(h.leaseState(id), "none");
});

test("RP2: two concurrent retryLeaseStop calls from stuck move stuck -> stopping once and share ONE pass", async () => {
  const { h, fx, ids: [id] } = await setup();
  fx.childMode = "stuck";
  const lease = h.acquireStreamLease(id, LOPTS);
  await lease.start();
  await assert.rejects(lease.stop(), { code: "TEARDOWN_FAILED" });
  const c = fx.children[0];
  const before = c.kills;
  c.mode = "exits"; c.exitDelayMs = 20;
  const p1 = h.retryLeaseStop(id);
  assert.equal(h.leaseState(id), "stopping");
  const p2 = h.retryLeaseStop(id);
  const p3 = lease.stop(); // the handle joins too
  assert.equal(p1, p2); assert.equal(p1, p3);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { state: "closed" }); assert.deepEqual(r2, { state: "closed" });
  assert.equal(c.kills - before, 1, "one pass, one kill");
  // and the matching 503 case: both callers share the same rejection
  const l2 = h.acquireStreamLease(id, LOPTS);
  fx.childMode = "stuck";
  await l2.start();
  await assert.rejects(l2.stop(), { code: "TEARDOWN_FAILED" });
  const c2 = fx.children[1], k2 = c2.kills;
  const q1 = h.retryLeaseStop(id), q2 = h.retryLeaseStop(id);
  assert.equal(q1, q2);
  const res = await Promise.allSettled([q1, q2]);
  assert.deepEqual(res.map((r) => r.reason?.code), ["TEARDOWN_FAILED", "TEARDOWN_FAILED"]);
  assert.equal(c2.kills - k2, 4, "one shared pass (1 + 3 retries), not two");
});

test("retryLeaseStop outside stuck/stopping: LEASE_NOT_STUCK with the state (routes map it to 409); while stopping it joins", async () => {
  const { h, fx, ids: [id] } = await setup();
  await assert.rejects(h.retryLeaseStop(id), (e) => e.code === "LEASE_NOT_STUCK" && e.state === "none");
  const lease = h.acquireStreamLease(id, LOPTS);
  await assert.rejects(h.retryLeaseStop(id), (e) => e.code === "LEASE_NOT_STUCK" && e.state === "starting");
  await lease.start();
  await assert.rejects(h.retryLeaseStop(id), (e) => e.code === "LEASE_NOT_STUCK" && e.state === "active");
  fx.children[0].exitDelayMs = 20;
  const p = lease.stop();
  assert.equal(h.retryLeaseStop(id), p, "stopping: joins the in-flight pass");
  await p;
  await assert.rejects(h.retryLeaseStop(id), (e) => e.code === "LEASE_NOT_STUCK" && e.state === "none", "closed reads none");
});

test("RP4: shutdown() with a stuck lease skips kill-server, keeps #forwards pinned, throws SHUTDOWN_UNCONFIRMED naming it; a later /reset or shutdown() succeeds", async () => {
  const { h, fx, ids: [a, b] } = await setup({ devices: ["R1", "R2"] });
  fx.childMode = "stuck"; fx.removeFails = true;
  const la = h.acquireStreamLease(a, LOPTS);
  await la.start();
  const [port] = fwdPorts(fx, "R1");
  await assert.rejects(h.shutdown(), (e) => e.code === "SHUTDOWN_UNCONFIRMED" && e.message.includes(a) && JSON.stringify(e.stuck) === JSON.stringify([a]));
  assert.equal(fx.adb(["kill-server"]).length, 0, "adb kill-server skipped");
  assert.ok(fx.forwards.has(port), "forward kept on the device host");
  await assert.rejects(h.removeForward(a, port), { code: "LEASE_OWNED" }, "#forwards still pins the lease port (not cleared)");
  assert.equal(h.leaseState(a), "stuck");
  // the shutdown fence is released: other work continues
  assert.equal((await h.listDevices()).length, 2);
  // /reset path
  fx.children[0].mode = "exits"; fx.removeFails = false;
  assert.deepEqual(await h.retryLeaseStop(a), { state: "closed" });
  assert.equal(fx.forwards.size, 0);
  // shutdown() retry path: a new stuck lease, then a later shutdown() succeeds once it can stop
  fx.childMode = "stuck";
  const lb = h.acquireStreamLease(b, LOPTS);
  await lb.start();
  await assert.rejects(h.shutdown(), { code: "SHUTDOWN_UNCONFIRMED" });
  fx.children[1].mode = "exits";
  assert.deepEqual(await h.shutdown(), { stopped: true });
  assert.equal(h.leaseState(b), "none");
  assert.equal(fx.adb(["kill-server"]).length >= 1, true, "kill-server only once nothing is stuck");
  const lastKill = fx.log.findLastIndex((e) => e.kill === "R2"), firstKS = fx.index((e) => e.adb?.[0] === "kill-server");
  assert.ok(lastKill < firstKS, "lease stopped before kill-server");
});

test("RP6: host-wide rollback and verifyRecovery stop #leases first and never drop #forwards pinned by a lease in #leases", async () => {
  const { h, fx, ids: [a, c, b] } = await setup({ devices: ["R1", "R2", "R3"] });
  // a: will be stuck with a pinned forward; c: a normal lease
  fx.childMode = "stuck"; fx.removeFails = true;
  const la = h.acquireStreamLease(a, LOPTS);
  await la.start();
  const [pa] = fwdPorts(fx, "R1");
  fx.childMode = "exits"; fx.removeFails = false;
  const lc = h.acquireStreamLease(c, LOPTS);
  await lc.start();
  // b: a plain forward whose listener is wildcard and whose --remove fails -> #rollbackForward kill-server branch
  fx.removeFails = true; fx.fwdAddr = "0.0.0.0";
  await assert.rejects(h.forward(b, "localabstract:x"), { code: "ADB_NONLOOPBACK" });
  fx.fwdAddr = "127.0.0.1";
  const ks = fx.index((e) => e.adb?.[0] === "kill-server");
  assert.ok(ks > 0, "rollback killed our adb server");
  assert.ok(fx.index((e) => e.kill === "R2") < ks && fx.index((e) => e.kill === "R1") < ks, "both leases were stopped before kill-server");
  assert.equal(h.leaseState(c), "none", "the normal lease closed first");
  assert.equal(h.leaseState(a), "stuck");
  assert.equal(h.poisoned, false);
  await assert.rejects(h.removeForward(a, pa), { code: "LEASE_OWNED" }, "the stuck lease's forward stays pinned through the rollback's forward clear");
  // verifyRecovery: a fresh pass on the stuck lease first, then the kill-server proof; the pin survives
  fx.listFails = true; // the forward cannot be confirmed gone, so the stuck lease keeps it pinned through verifyRecovery
  const killsBefore = fx.children[0].kills, logLen = fx.log.length;
  const r = await h.verifyRecovery();
  assert.deepEqual(r, { recovered: true, stuck: [a] });
  assert.ok(fx.children[0].kills > killsBefore, "verifyRecovery stopped the lease first");
  const tail = fx.log.slice(logLen);
  assert.ok(tail.findIndex((e) => e.kill === "R1") < tail.findIndex((e) => e.adb?.[0] === "kill-server"));
  await assert.rejects(h.removeForward(a, pa), { code: "LEASE_OWNED" }, "verifyRecovery kept the pin");
  fx.children[0].mode = "exits"; fx.removeFails = false; fx.listFails = false;
  const killsAfterRecovery = fx.children[0].kills;
  assert.deepEqual(await h.retryLeaseStop(a), { state: "closed" });
  assert.ok(fx.children[0].kills > killsAfterRecovery, "verifyRecovery orphaned nothing: the lease still owned its child and /reset killed it");
});

test("RP7: shutdown() during readFirstByte trips the fence, kills the spawned child and cleans forward --list via lease.serial", async () => {
  const { h, fx, ids: [id] } = await setup();
  fx.behavior = "hang"; // the dummy byte never comes
  const lease = h.acquireStreamLease(id, { ...LOPTS, connectTimeoutMs: 4000, attemptTimeoutMs: 4000 });
  const started = lease.start();
  started.catch(() => {});
  assert.ok(await waitFor(() => fx.sockets.length === 1), "start is waiting in readFirstByte");
  const [port] = fwdPorts(fx, "R1");
  const t0 = Date.now();
  const shut = h.shutdown();
  await assert.rejects(started, (e) => e.code === "HOST_SHUTTING_DOWN" || e.code === "LEASE_STOPPED");
  assert.ok(Date.now() - t0 < 2000, "did not wait out the 4 s attempt");
  assert.deepEqual(await shut, { stopped: true });
  assert.equal(fx.children[0].kills, 1, "spawned child killed");
  assert.ok(fx.sockets[0].destroyed);
  const rm = fx.index((e) => e.adb?.join(" ") === `-s R1 forward --remove tcp:${port}`);
  const ls = fx.log.findIndex((e, i) => i > rm && e.adb?.join(" ") === "-s R1 forward --list");
  assert.ok(rm >= 0 && ls > rm, "teardown removed the forward by lease.serial and reconciled with forward --list");
  assert.ok(rm < fx.index((e) => e.adb?.[0] === "kill-server"), "before kill-server");
  assert.equal(h.leaseState(id), "none");
});

test("fence: acquire and start refuse while a shutdown is pending; an acquired-but-unstarted lease closes on shutdown", async () => {
  const { h, ids: [id] } = await setup({ devices: ["R1", "R2"] });
  const idle = h.acquireStreamLease(id, LOPTS);
  const shut = h.shutdown();
  assert.throws(() => h.acquireStreamLease(id, LOPTS), { code: "HOST_SHUTTING_DOWN" });
  await assert.rejects(idle.start(), { code: "HOST_SHUTTING_DOWN" });
  assert.deepEqual(await shut, { stopped: true });
  assert.equal(h.leaseState(id), "none");
});

// ---- L1 review follow-ups (L2 unit) -------------------------------------------------------------------------------
test("L1 review M1: a start error whose teardown ends stuck surfaces TEARDOWN_FAILED (cause = the start error), so a start-only caller learns to reset", async () => {
  const { h, fx, ids: [id] } = await setup();
  fx.childMode = "stuck"; // the killed launcher never exits
  fx.forwardHook = async () => ({ code: 1, signal: null, stdout: "", stderr: "error: device offline" });
  const lease = h.acquireStreamLease(id, LOPTS);
  const err = await lease.start().then(() => null, (e) => e);
  assert.equal(err?.code, "TEARDOWN_FAILED", `start must not swallow the failed teardown (got ${err?.code})`);
  assert.equal(err.cause?.code, "FORWARD_FAILED"); assert.equal(err.startCode, "FORWARD_FAILED");
  assert.equal(err.leaseState, "stuck"); assert.deepEqual(err.held, ["server"]); assert.equal(err.deviceId, id);
  assert.equal(h.leaseState(id), "stuck");
  assert.throws(() => h.acquireStreamLease(id, LOPTS), { code: "LEASE_BUSY" }, "a retried start is refused until reset");
  fx.children[0].mode = "exits";
  assert.deepEqual(await h.retryLeaseStop(id), { state: "closed" });
  // a start error whose teardown IS confirmed keeps its own code
  fx.childMode = "exits";
  await assert.rejects(h.acquireStreamLease(id, LOPTS).start(), { code: "FORWARD_FAILED" });
  assert.equal(h.leaseState(id), "none");
});

test("L1 review L2: after verifyRecovery stopped the adb server, a stuck lease's reset re-verifies the server (loopback) before any teardown adb", async () => {
  const { h, fx, ids: [id] } = await setup();
  fx.removeFails = true;
  const lease = h.acquireStreamLease(id, LOPTS);
  await lease.start(); // R2 drop failed: the forward stays pinned
  fx.listFails = true;
  await assert.rejects(lease.stop(), { code: "TEARDOWN_FAILED" });
  assert.equal(h.leaseState(id), "stuck");
  assert.deepEqual((await h.verifyRecovery()).stuck, [id]);
  // our server is gone now (kill-server). A wildcard server comes up on restart: the reset must refuse to talk to it.
  fx.removeFails = false; fx.listFails = false; fx.serverAddr = "0.0.0.0";
  let mark = fx.log.length;
  await assert.rejects(h.retryLeaseStop(id), { code: "TEARDOWN_FAILED" });
  let tail = fx.log.slice(mark);
  assert.equal(tail[0]?.adb?.[0], "start-server", "the reset restarted the server through #ensureServer first");
  assert.ok(!tail.some((e) => e.adb?.[2] === "forward"), "no teardown adb ran against an unverified (wildcard) server");
  assert.equal(h.leaseState(id), "stuck");
  // a loopback server: verified, then the teardown runs and the lease closes
  fx.serverAddr = "127.0.0.1";
  mark = fx.log.length;
  assert.deepEqual(await h.retryLeaseStop(id), { state: "closed" });
  tail = fx.log.slice(mark);
  const ss = tail.findIndex((e) => e.adb?.[0] === "start-server"), fw = tail.findIndex((e) => e.adb?.[2] === "forward");
  assert.ok(ss >= 0 && fw > ss, "start-server (+ loopback verify) before the forward teardown");
});

test("L1 review L1: createHostWithTransport stays a test seam: no server/ or src/ module but device-host.mjs names it", async () => {
  const { readdirSync, statSync } = await import("node:fs");
  const root = new URL("../", import.meta.url).pathname;
  const hits = [];
  const walk = (dir) => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) { if (n !== "node_modules") walk(p); continue; }
      if (!/\.(m?js|cjs|ts|tsx)$/.test(n)) continue;
      if (readFileSync(p, "utf8").includes("createHostWithTransport")) hits.push(p.slice(root.length));
    }
  };
  for (const d of ["server", "src", "scripts"]) if (existsSync(join(root, d))) walk(join(root, d));
  assert.deepEqual(hits, ["server/device-host.mjs"]);
});

// ---- transports ------------------------------------------------------------------------------------------------------
test("buildStdioForwardArgs: our hardening options first, then caller sshArgs, then -W 127.0.0.1:<port> -- alias", () => {
  const ours = ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ExitOnForwardFailure=yes"];
  assert.deepEqual(buildStdioForwardArgs("devbox", 40123), [...ours, "-W", "127.0.0.1:40123", "--", "devbox"]);
  const caller = ["-o", "ClearAllForwardings=no", "-L", "9:localhost:9"];
  const a = buildStdioForwardArgs("devbox", 1, caller);
  assert.ok(a.indexOf("ClearAllForwardings=yes") < a.indexOf("ClearAllForwardings=no"), "ssh keeps the first value");
  assert.deepEqual(a.slice(-4), ["-W", "127.0.0.1:1", "--", "devbox"]);
  for (const bad of ["", "-oProxyCommand=x", "a b", "me;id", "a/b", null, 5]) assert.throws(() => buildStdioForwardArgs(bad, 40123), { code: "BAD_ALIAS" });
  for (const bad of [0, -1, 65536, 1.5, "40123", NaN]) assert.throws(() => buildStdioForwardArgs("devbox", bad), { code: "BAD_ARGS" });
});

test("real process: LocalDeviceHost lease start failure tree-kills the real scrcpy launcher and removes its forward", async () => {
  const root = mkdtempSync(join(tmpdir(), "lease-real-"));
  mkdirSync(join(root, "platform-tools")); mkdirSync(join(root, "procnet"));
  for (const f of ["tcp", "tcp6"]) writeFileSync(join(root, "procnet", f), "  sl  local_address rem_address   st\n");
  const log = join(root, "calls.log"), pidf = join(root, "scrcpy.pid");
  const adb = join(root, "platform-tools", "adb");
  writeFileSync(adb, `#!${process.execPath}
const fs=require("fs"); let a=process.argv.slice(2); const P=a[1]; a=a.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a)+"\\n");
const tcp=${JSON.stringify(join(root, "procnet", "tcp"))};
const listen=(p)=>fs.appendFileSync(tcp,"   0: 0100007F:"+Number(p).toString(16).toUpperCase().padStart(4,"0")+" 00000000:0000 0A 0\\n");
const drop=(p)=>{ const hx=":"+Number(p).toString(16).toUpperCase().padStart(4,"0")+" "; fs.writeFileSync(tcp, fs.readFileSync(tcp,"utf8").split("\\n").filter((l,i)=>i===0||!l.includes(hx)).join("\\n")); };
if(a[0]==="start-server") listen(P);
else if(a[0]==="devices") process.stdout.write("List of devices attached\\nR1\\tdevice\\n");
else if(a[0]==="-s"&&a[2]==="forward"&&a[3]==="--no-rebind") listen(a[4].slice(4));
else if(a[0]==="-s"&&a[2]==="forward"&&a[3]==="--remove") drop(a[4].slice(4));
else if(a[0]==="-s"&&a[2]==="forward"&&a[3]==="--list") process.stdout.write("");
else if(a[0]==="-s"&&a.includes("app_process")){ fs.writeFileSync(${JSON.stringify(pidf)}, String(process.pid)); setInterval(()=>{},1000); }
`);
  chmodSync(adb, 0o755);
  const h = new LocalDeviceHost({ sdkRoot: root, procNetDir: join(root, "procnet"), env: { PATH: process.env.PATH, HOME: root }, scrcpyStopTimeoutMs: 3000, leaseRetryMs: [5, 10, 15] });
  const [d] = await h.listDevices();
  // Nothing answers on the forward's 127.0.0.1 port, so the connect loop times out.
  await assert.rejects(h.acquireStreamLease(d.id, { ...LOPTS, skipPush: true, connectTimeoutMs: 200, attemptTimeoutMs: 50 }).start(), { code: "CONNECT_TIMEOUT" });
  assert.ok(existsSync(pidf), "the launcher really started");
  const pid = Number(readFileSync(pidf, "utf8"));
  assert.throws(() => process.kill(pid, 0), "launcher killed and reaped before stop resolved");
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const fwd = calls.find((c) => c[3] === "--no-rebind");
  assert.ok(calls.some((c) => c[3] === "--remove" && c[4] === fwd[4]) && calls.some((c) => c[3] === "--list"));
  assert.equal(h.leaseState(d.id), "none");
});
