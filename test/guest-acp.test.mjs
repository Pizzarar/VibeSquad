// idea-2831: Grok Build as a Conference guest over ACP (ask mode, every permission cancelled, throwaway cwd, hard timeout).
// A real node child running test/fixtures/fake-acp-guest.mjs stands in for `grok agent stdio` (never the real CLI).
import "./setup/hermetic.mjs";
import test from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Subscription login guard (same as the Review adapter): a valid unexpired grok auth file under HOME.
const fakeHome = mkdtempSync(path.join(os.tmpdir(), "vs-guest-home-"));
const authFile = path.join(fakeHome, ".grok", "auth.json");
const writeAuth = (expires) => { mkdirSync(path.dirname(authFile), { recursive: true }); writeFileSync(authFile, JSON.stringify({ "cursor::session": { expires_at: expires } })); };
writeAuth(new Date(Date.now() + 3600e3).toISOString());
process.env.HOME = fakeHome; delete process.env.USERPROFILE;
const council = await import("../server/council-ask.mjs");
const { PROVIDERS, getAllowedGuestTools } = await import("../server/provider-registry.mjs");

const FAKE = fileURLToPath(new URL("./fixtures/fake-acp-guest.mjs", import.meta.url));
const SEAT = { provider: "grok", model: "grok-sub/grok-4.7" };
const base = { disabledProviders: [], cappedProviders: {}, ignoreDiskCaps: true, platform: "linux" };
const work = mkdtempSync(path.join(os.tmpdir(), "vs-guest-acp-test-"));
test.after(() => rmSync(work, { recursive: true, force: true }));

function fakeSpawn(mode, out, spawned = []) {
  return (file, args, opts) => {
    assert.equal(file, "grok"); assert.deepEqual(args, ["agent", "stdio"]);
    const c = spawn(process.execPath, [FAKE], { ...opts, env: { ...opts.env, FAKE_MODE: mode, FAKE_OUT: out } });
    spawned.push(c);
    return c;
  };
}
const facts = (f) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("seat listed available when the pool is not capped; label and read-only tools", () => {
  const seat = council.findSeat(SEAT, base);
  assert.equal(seat.available, true);
  assert.equal(seat.reason, undefined);
  assert.deepEqual(seat.toolsAllowed, ["read_file"]);
  // 4.6 / 4.5 trial rows are outside the canary's scope.
  assert.equal(council.findSeat({ provider: "grok", model: "grok-sub/grok-4.6" }, base).available, false);
});

test("guestSeats: capped, disabled and known-full usage make the seat unavailable", () => {
  assert.equal(council.findSeat(SEAT, { ...base, cappedProviders: ["grok-sub"] }).reason, "capped");
  assert.equal(council.findSeat(SEAT, { ...base, disabledProviders: ["grok-sub"] }).reason, "disabled");
  const full = [{ id: "grok-sub", status: "ok", usedPct: 100, checkedAt: Date.now() }];
  assert.equal(council.findSeat(SEAT, { ...base, usageProviders: full }).available, false);
});

test("registry: the acp guest needs its canary record and an in-scope model; no tools-off claim", () => {
  const entry = PROVIDERS.grok;
  assert.equal(entry.oneShotToolsOff, undefined);
  assert.deepEqual(getAllowedGuestTools(entry, "grok-sub/grok-4.7"), ["read_file"]);
  assert.equal(getAllowedGuestTools(entry, "grok-sub/grok-4.5"), null);
  assert.equal(getAllowedGuestTools({ ...entry, guestCanary: undefined }, "grok-sub/grok-4.7"), null);
  assert.equal(getAllowedGuestTools({ ...entry, guestCanary: { probedAt: "x" } }, "grok-sub/grok-4.7"), null);
});

test("ok run: ask mode, mcpServers [], throwaway empty cwd (not the repo), cleaned up", async () => {
  const out = path.join(work, "ok.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("ok", out), capOpts: base, timeoutMs: 5000 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, "hello owner");
  const [session, mode] = facts(out);
  assert.deepEqual(session.mcpServers, []);
  assert.equal(mode.mode, "ask");
  assert.match(session.paramsCwd, /vs-guest-acp-.*[\\/]cwd$/);
  assert.notEqual(path.resolve(session.paramsCwd), path.resolve(process.cwd()));
  assert.equal(existsSync(session.paramsCwd), false, "throwaway dir removed after the run");
});

test("a permission request / tool call is cancelled and logged; the run still completes", async () => {
  const out = path.join(work, "perm.jsonl");
  const warns = [];
  const orig = console.warn; console.warn = (...a) => warns.push(a.join(" "));
  let r;
  try { r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("perm", out), capOpts: base, timeoutMs: 5000 }); }
  finally { console.warn = orig; }
  assert.equal(r.ok, true, r.error);
  const reply = facts(out).find((f) => f.permissionReply);
  assert.deepEqual(reply.permissionReply, { outcome: { outcome: "cancelled" } });
  assert.ok(warns.some((w) => /permission-denied/.test(w) && /write \/etc\/x/.test(w)), warns.join("\n"));
  assert.ok(warns.some((w) => /tool-call/.test(w)));
});

test("hard timeout kills the guest process", async () => {
  const out = path.join(work, "hang.jsonl");
  const spawned = [];
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("hang", out, spawned), capOpts: base, timeoutMs: 600 });
  assert.equal(r.ok, false);
  assert.equal(r.timedOut, true);
  assert.equal(r.dispatched, true);
  const child = spawned[0];
  await new Promise((res) => (child.exitCode !== null || child.signalCode ? res() : child.once("exit", res)));
  assert.ok(child.exitCode !== null || child.signalCode, "child exited");
});

test("unavailable seat never spawns", async () => {
  let spawned = false;
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: () => { spawned = true; }, capOpts: { ...base, cappedProviders: ["grok-sub"] } });
  assert.equal(r.ok, false); assert.equal(r.dispatched, false); assert.equal(spawned, false);
});

// ---- idea-2700 merge (@conference): the Grok guest seat has no proven image transport ----
test("idea-2700: the grok seat reports images false and refuses images before spawn; empty images keep the text path", async () => {
  const { getGuestImageSpec, GUEST_PARSERS } = await import("../server/provider-registry.mjs");
  assert.equal(PROVIDERS.grok.oneShotGuest.images, undefined);
  assert.equal(getGuestImageSpec(PROVIDERS.grok, SEAT.model), null);
  const seat = council.findSeat(SEAT, base);
  assert.equal(seat.available, true);
  assert.equal(seat.images, false);
  // Even a grafted image spec cannot pass: no oneShotToolsOff.images proof, and acp is not an image-capable kind.
  const grafted = { ...PROVIDERS.grok, oneShotGuest: { ...PROVIDERS.grok.oneShotGuest, images: { mode: "stdin-stream-json", args: ["agent", "stdio"], parserKind: GUEST_PARSERS.plain } } };
  assert.equal(getGuestImageSpec(grafted, SEAT.model), null);
  let spawned = false;
  const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("x")]);
  const r = await council.runGuestSeat(SEAT, { prompt: "look", images: [{ mime: "image/png", data: PNG }], spawnImpl: () => { spawned = true; }, capOpts: base });
  assert.deepEqual([r.ok, r.dispatched, r.imagesRefused, r.error, spawned], [false, false, true, council.NO_IMAGES_REASON, false]);
  const out = path.join(work, "img-empty.jsonl");
  const ok = await council.runGuestSeat(SEAT, { prompt: "hi", images: [], spawnImpl: fakeSpawn("ok", out), capOpts: base, timeoutMs: 5000 });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.text, "hello owner");
  assert.equal(ok.parserKind, GUEST_PARSERS.plain);
  assert.equal(ok.images, undefined);
});

// ---- review rn-b4e788efaf1c fixes (M1-M5 + plain parser) ----
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitDead = async (pid) => { for (let i = 0; i < 60 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); };

test("M1: an unconfirmed or wrong mode refuses the run; no prompt is sent", async () => {
  for (const mode of ["nomode", "wrongmode", "otherses", "conflict"]) {
    const out = path.join(work, `m1-${mode}.jsonl`);
    const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn(mode, out), capOpts: base, timeoutMs: 8000 });
    assert.equal(r.ok, false, mode);
    assert.match(r.error, /did not confirm mode ask/, mode);
    assert.equal(facts(out).some((f) => f.prompted), false, `${mode}: prompt must not be sent`);
  }
});

test("M5: an oversized raw stream is refused before buffering and kills the guest", async () => {
  const out = path.join(work, "big.jsonl");
  const spawned = [];
  const { runGuestAcp } = await import("../server/guest-acp.mjs");
  await assert.rejects(runGuestAcp(PROVIDERS.grok, "grok-sub/grok-4.7", {
    prompt: "hi", maxRawBytes: 2048, signal: AbortSignal.timeout(8000),
    spawnImpl: (file, args, opts) => fakeSpawn("big", out, spawned)(file, args, { ...opts, env: { ...opts.env, FAKE_BIG: "100000" } }),
  }), /exceeded 2048 bytes/);
  const child = spawned[0];
  await new Promise((res) => (child.exitCode !== null || child.signalCode ? res() : child.once("exit", res)));
});

test("parser: plain JSON answers are not rewritten (explicit plain-text parser kind)", async () => {
  const out = path.join(work, "json.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("json", out), capOpts: base, timeoutMs: 5000 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.parserKind, "plain-text");
  assert.equal(council.parseGuestOutput(r.text, r.parserKind).text, '{"result":"x"}');
});

test("M4: timeout kills the whole tree and the dir is removed only after it closes", { skip: process.platform === "win32" && "POSIX process-tree teardown" }, async () => {
  const out = path.join(work, "tree.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("tree", out), capOpts: base, timeoutMs: 1500 });
  assert.equal(r.timedOut, true);
  const f = facts(out);
  const pid = f.find((x) => x.descendant).descendant;
  assert.equal(await waitDead(pid), true, "descendant killed");
  assert.equal(existsSync(f.find((x) => x.paramsCwd).paramsCwd), false);
});

test("M4: a CLI error exit still kills descendants and removes the dir", { skip: process.platform === "win32" && "POSIX process-tree teardown" }, async () => {
  const out = path.join(work, "treeexit.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("treeexit", out), capOpts: base, timeoutMs: 8000 });
  assert.equal(r.ok, false);
  const f = facts(out);
  assert.equal(await waitDead(f.find((x) => x.descendant).descendant), true, "descendant killed after leader exit");
  assert.equal(existsSync(f.find((x) => x.paramsCwd).paramsCwd), false);
});

test("M2: on-disk 100% usage makes the seat unavailable, listing and dispatch", async () => {
  const home = mkdtempSync(path.join(work, "home-"));
  const { LimitStore, GrokUsageStateStore, GROK_USAGE_STATE_FILE } = await import("../runner/limits.mjs");
  const dir = path.join(home, "runner");
  const at = Date.now();
  const w = { window: "weekly", usedPct: 100, resetsAt: new Date(at + 86400000).toISOString() };
  new LimitStore(path.join(dir, "limits.jsonl")).record({ provider: "grok-sub", ...w, source: "provider" }, at);
  new GrokUsageStateStore(path.join(dir, GROK_USAGE_STATE_FILE)).record({ status: "ok", checkedAt: new Date(at).toISOString(), ...w });
  const cap = { ...base, baseHome: home };
  assert.equal(council.findSeat(SEAT, cap).available, false);
  let spawned = false;
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: () => { spawned = true; }, capOpts: base, baseHome: home });
  assert.equal(r.ok, false); assert.equal(r.dispatched, false); assert.equal(spawned, false);
});

test("M3: an acp run always writes a usage meter; an interrupted run leaves meter_interrupted", async () => {
  const fs = await import("node:fs");
  const home = mkdtempSync(path.join(work, "meter-"));
  const ok = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("ok", path.join(work, "m3a.jsonl")), capOpts: base, baseHome: home, timeoutMs: 5000 });
  assert.equal(ok.usageRecorded, true);
  const dir = path.join(home, "runner", "agents-archive");
  const evs = (f) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  let files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.ok(evs(files[0]).some((e) => e.type === "meter_start") && evs(files[0]).some((e) => e.type === "turn_done" && e.costUsd === undefined));
  const hang = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("hang", path.join(work, "m3b.jsonl")), capOpts: base, baseHome: home, timeoutMs: 500 });
  assert.equal(hang.ok, false);
  files = fs.readdirSync(dir);
  assert.equal(files.length, 2);
  assert.ok(files.some((f) => evs(f).some((e) => e.type === "meter_interrupted")));
});

test("M1b: a mode notification for another session, or one conflicting with the set_mode reply, never confirms", async () => {
  // covered by the M1 loop above (otherses / conflict); the positive path still confirms for our own session
  const out = path.join(work, "m1b-ok.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("ok", out), capOpts: base, timeoutMs: 5000 });
  assert.equal(r.ok, true, r.error);
});

test("M2b: a healthy usage reading does not override a persistent manual cap; usageProviders never touch legacy seats", () => {
  const home = mkdtempSync(path.join(work, "capdisk-"));
  writeFileSync(path.join(home, "capped-providers.json"), JSON.stringify({ "grok-sub": { reason: "manual cap", updatedAt: new Date().toISOString() } }));
  const healthy = [{ id: "grok-sub", status: "ok", usedPct: 5, checkedAt: Date.now() }];
  const o = { disabledProviders: [], cappedProviders: {}, baseHome: home, cappedProvidersPath: path.join(home, "capped-providers.json"), useDiskCaps: true, usageProviders: healthy };
  assert.equal(council.findSeat(SEAT, o).reason, "capped");
  // legacy seat: explicit full usage must not change it (it previously got an empty usage list)
  const legacy = council.guestSeats({ ...base, usageProviders: [{ id: "claude", status: "ok", usedPct: 100, checkedAt: Date.now() }, { id: "gemini", status: "ok", usedPct: 100, checkedAt: Date.now() }, { id: "codex", status: "ok", usedPct: 100, checkedAt: Date.now() }] }).filter((s) => s.provider !== "grok");
  const none = council.guestSeats(base).filter((s) => s.provider !== "grok");
  assert.deepEqual(legacy.map((s) => [s.provider, s.model, s.reason]), none.map((s) => [s.provider, s.model, s.reason]));
});

test("M4b: the throwaway dir survives until the child closes; an expired wait leaves it and logs", async () => {
  const { runGuestAcp } = await import("../server/guest-acp.mjs");
  const { PassThrough } = await import("node:stream");
  const entry = PROVIDERS.grok;
  const mk = (closeAfterMs) => () => {
    const c = new EventEmitter();
    c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
    c.pid = undefined; c.exitCode = null; c.signalCode = null; c.kill = () => {
      if (closeAfterMs != null) setTimeout(() => { c.exitCode = 0; c.emit("exit", 0); c.emit("close", 0); }, closeAfterMs);
      return true;
    };
    return c;
  };
  for (const [closeAfter, closeWait, expectGone] of [[400, 3000, true], [null, 300, false]]) {
    const root = mkdtempSync(path.join(work, "reap-"));
    const logs = [];
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("stop")), 100);
    const p = runGuestAcp(entry, "grok-sub/grok-4.7", { prompt: "x", spawnImpl: mk(closeAfter), signal: ac.signal, tmpRoot: root, closeWaitMs: closeWait, log: (e, d) => logs.push(e) }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 250));
    const dirs = () => readdirSync(root).filter((n) => n.startsWith("vs-guest-acp-"));
    assert.equal(dirs().length, 1, "dir still exists before the child closes");
    await p;
    assert.equal(dirs().length, expectGone ? 0 : 1, expectGone ? "removed after close" : "left in place when close not confirmed");
    assert.equal(logs.includes("cleanup-deferred"), !expectGone);
  }
});

// ---- review rn-c8082eb89a42 fixes (M1 re-verify before prompt, M4 distinct kill result) ----
test("M1c: ask confirmed, then set_model reports default => no prompt is sent", async () => {
  const out = path.join(work, "m1c.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("modeflip", out), capOpts: base, timeoutMs: 8000 });
  assert.equal(r.ok, false);
  assert.match(r.error, /before prompt, not ask/);
  assert.equal(facts(out).some((f) => f.prompted), false, "prompt must not be sent");
});

test("M1d: default notification then a set_model reply still saying ask => no prompt (receive order)", async () => {
  const out = path.join(work, "m1d.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("modeorder", out), capOpts: base, timeoutMs: 8000 });
  assert.equal(r.ok, false);
  assert.match(r.error, /before prompt, not ask|left required mode ask/);
  assert.equal(facts(out).some((f) => f.prompted), false);
});

// idea-2852: the POSIX group-poll asserts need real signals; native win32 hosts run only the injected-taskkill test below.
test("M4c: killPidTreeWait reports closed | timeout (posix poll)", { skip: process.platform === "win32" }, async () => {
  const { killPidTreeWait } = await import("../runner/spawn.mjs");
  const sleeper = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  const t0 = Date.now();
  // group signalled, but the probe still sees it alive for 300 ms => closed only after that
  const r1 = await killPidTreeWait(sleeper.pid, { timeoutMs: 3000, pollMs: 20, posix: { aliveImpl: () => Date.now() - t0 < 300 } });
  assert.equal(r1, "closed");
  assert.ok(Date.now() - t0 >= 280, "waited for the probe");
  assert.equal(await waitDead(sleeper.pid), true);
  assert.equal(await killPidTreeWait(2 ** 30, { timeoutMs: 200, pollMs: 20, posix: { aliveImpl: () => true } }), "timeout");
});

test("M4c: killPidTreeWait reports closed | timeout | failed (injected win32 taskkill)", async () => {
  const { killPidTreeWait } = await import("../runner/spawn.mjs");
  const { EventEmitter } = await import("node:events");
  const tk = (code, err) => () => { const k = new EventEmitter(); k.unref = () => {}; setTimeout(() => err ? k.emit("error", new Error("x")) : k.emit("close", code), 10); return k; };
  assert.equal(await killPidTreeWait(4242, { platform: "win32", spawnImpl: tk(0) }), "closed");
  assert.equal(await killPidTreeWait(4242, { platform: "win32", spawnImpl: tk(1) }), "failed");
  assert.equal(await killPidTreeWait(4242, { platform: "win32", spawnImpl: tk(128) }), "failed", "taskkill 128 (leader not found) is not confirmed closure");
  assert.equal(await killPidTreeWait(4242, { platform: "win32", spawnImpl: tk(0, true), killImpl: () => {} }), "failed");
  assert.equal(await killPidTreeWait(4242, { platform: "win32", timeoutMs: 100, spawnImpl: () => { const k = new EventEmitter(); k.unref = () => {}; return k; } }), "timeout");
});

test("M4c: leader exited but tree not closed => dir kept and logged; confirmed closed => removed", async () => {
  const { reapChild, runGuestAcp } = await import("../server/guest-acp.mjs");
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const entry = PROVIDERS.grok;
  for (const [treeAliveMs, expectGone] of [[400, true], [Infinity, false]]) {
    const root = mkdtempSync(path.join(work, "tree-"));
    const logs = [];
    const mk = () => () => {
      const c = new EventEmitter();
      c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
      c.pid = 2 ** 22 - 7; c.exitCode = 0; c.signalCode = null; c.kill = () => true; // leader already exited
      return c;
    };
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("stop")), 100);
    const t0 = Date.now();
    const p = runGuestAcp(entry, "grok-sub/grok-4.7", { prompt: "x", spawnImpl: mk(), signal: ac.signal, tmpRoot: root, closeWaitMs: 800, treeOpts: { platform: "linux", killImpl: () => {}, posix: { aliveImpl: () => Date.now() - t0 < treeAliveMs, readTable: () => [], selfPid: 1 } }, log: (e) => logs.push(e) }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 250));
    const dirs = () => readdirSync(root).filter((n) => n.startsWith("vs-guest-acp-"));
    assert.equal(dirs().length, 1, "dir exists while the tree is alive (leader already exited)");
    await p;
    assert.equal(dirs().length, expectGone ? 0 : 1);
    assert.equal(logs.includes("cleanup-deferred"), !expectGone);
  }
});


// ---- review fixes idea-2831 (mid-turn mode exit, same-chunk update, canary binding, login, junk frames, cleanup) ----
test("mid-turn: a mode update away from ask after prompt dispatch kills the guest and fails the ask", async () => {
  const out = path.join(work, "midturn.jsonl");
  const spawned = [];
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("midturn", out, spawned), capOpts: base, timeoutMs: 8000 });
  assert.equal(r.ok, false);
  assert.match(r.error, /left required mode ask/);
  assert.ok(!r.timedOut);
  assert.ok(facts(out).some((f) => f.prompted));
  const child = spawned[0];
  await new Promise((res) => (child.exitCode !== null || child.signalCode ? res() : child.once("exit", res)));
});

test("same-chunk: a mode update right behind the session/new reply is not dropped", async () => {
  // reply says default, update (same chunk) says ask => no set_mode needed, prompt proceeds
  const a = path.join(work, "sc-ask.jsonl");
  const ra = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("samechunk-ask", a), capOpts: base, timeoutMs: 8000 });
  assert.equal(ra.ok, true, ra.error);
  assert.equal(facts(a).some((f) => f.mode), false, "set_mode skipped: newest update already says ask");
  // reply says ask, update (same chunk) says default => set_mode must still be sent
  const b = path.join(work, "sc-default.jsonl");
  const rb = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("samechunk-default", b), capOpts: base, timeoutMs: 8000 });
  assert.equal(rb.ok, true, rb.error);
  assert.equal(facts(b).some((f) => f.mode === "ask"), true, "set_mode ask sent because the newest update said default");
});

test("mode evidence from initialize does not count: session/new omits mode => set_mode is sent", async () => {
  const out = path.join(work, "initmode.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("initmode", out), capOpts: base, timeoutMs: 8000 });
  assert.equal(r.ok, true, r.error);
  assert.equal(facts(out).some((f) => f.mode === "ask"), true, "set_mode ask sent");
});

test("canary is bound to the ask mode and launch command", () => {
  const e = PROVIDERS.grok;
  assert.deepEqual(getAllowedGuestTools(e, "grok-sub/grok-4.7"), ["read_file"]);
  const withSpec = (patch) => ({ ...e, oneShotGuest: { ...e.oneShotGuest, ...patch } });
  assert.equal(getAllowedGuestTools(withSpec({ mode: "default" }), "grok-sub/grok-4.7"), null);
  assert.equal(getAllowedGuestTools(withSpec({ args: ["agent", "stdio", "--yolo"] }), "grok-sub/grok-4.7"), null);
  assert.equal(getAllowedGuestTools(withSpec({ cli: "other" }), "grok-sub/grok-4.7"), null);
  assert.equal(getAllowedGuestTools({ ...e, guestCanary: { ...e.guestCanary, mode: undefined } }, "grok-sub/grok-4.7"), null);
  assert.equal(getAllowedGuestTools({ ...e, guestCanary: { ...e.guestCanary, executable: "x" } }, "grok-sub/grok-4.7"), null);
  // argument boundaries: ["agent stdio"] must not match the canary for ["agent","stdio"]
  assert.equal(getAllowedGuestTools(withSpec({ args: ["agent stdio"] }), "grok-sub/grok-4.7"), null);
  assert.equal(getAllowedGuestTools(withSpec({ args: ["stdio", "agent"] }), "grok-sub/grok-4.7"), null);
  assert.equal(getAllowedGuestTools({ ...e, guestCanary: { ...e.guestCanary, args: ["agent stdio"] } }, "grok-sub/grok-4.7"), null);
  assert.equal(getAllowedGuestTools({ ...e, guestCanary: { probedAt: "a", transcriptRef: "b", summary: "c" } }, "grok-sub/grok-4.7"), null);
});

test("login: a missing or expired Grok subscription login refuses before spawn", async () => {
  for (const expires of [null, new Date(Date.now() - 1000).toISOString()]) {
    if (expires) writeAuth(expires); else rmSync(authFile, { force: true });
    let spawned = false;
    const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: () => { spawned = true; }, capOpts: base, timeoutMs: 3000 });
    assert.equal(r.ok, false);
    assert.match(r.error, /Grok subscription login unavailable or expired/);
    assert.equal(r.dispatched, false);
    assert.equal(spawned, false);
  }
  writeAuth(new Date(Date.now() + 3600e3).toISOString());
});

test("junk frames: non-object JSON lines are ignored, the run still completes", async () => {
  const out = path.join(work, "junk.jsonl");
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: fakeSpawn("junk", out), capOpts: base, timeoutMs: 8000 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, "hello owner");
});

test("cleanup: abort kill already took the tree (tree-kill reports failed, nothing alive) => dir still removed", async () => {
  const { reapChild } = await import("../server/guest-acp.mjs");
  const child = { pid: 2 ** 22 - 9, exitCode: 0, signalCode: null };
  const gone = { platform: "linux", killImpl: () => { const e = new Error("gone"); e.code = "ESRCH"; throw e; }, posix: { aliveImpl: () => false, readTable: () => [], selfPid: 1 } };
  assert.equal(await reapChild(child, { closeWaitMs: 300, treeOpts: gone }), true);
  // still alive after a failed kill => not confirmed
  const stuck = { platform: "win32", spawnImpl: () => { const k = new (EventEmitter)(); k.unref = () => {}; setTimeout(() => k.emit("close", 1), 5); return k; }, posix: { aliveImpl: () => true } };
  assert.equal(await reapChild(child, { closeWaitMs: 300, treeOpts: stuck }), false);
  // win32, leader exited: taskkill exit 5 (denied) and 128 (leader not found) are never confirmation
  for (const code of [5, 128]) {
    const w = { platform: "win32", spawnImpl: () => { const k = new EventEmitter(); k.unref = () => {}; setTimeout(() => k.emit("close", code), 5); return k; } };
    assert.equal(await reapChild(child, { closeWaitMs: 300, treeOpts: w }), false, `taskkill ${code}`);
  }
});

test("cleanup: abort + teardown share ONE tree kill; unconfirmed kill leaves the scratch dir", async () => {
  const kills = [];
  const treeOpts = { platform: "win32", spawnImpl: (...a) => { kills.push(a); const k = new EventEmitter(); k.unref = () => {}; setTimeout(() => k.emit("close", 128), 5); return k; } };
  const { runGuestAcp } = await import("../server/guest-acp.mjs");
  const root = path.join(work, "one-teardown"); mkdirSync(root, { recursive: true });
  const ac = new AbortController(); setTimeout(() => ac.abort(new Error("stop")), 100);
  const logs = [];
  const spawnImpl = () => { const c = new EventEmitter(); c.pid = 4242; c.exitCode = 0; c.stdin = { write() {}, on() {} }; c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); return c; };
  await assert.rejects(runGuestAcp(PROVIDERS.grok, "grok-sub/grok-4.7", { prompt: "x", spawnImpl, signal: ac.signal, tmpRoot: root, treeOpts, closeWaitMs: 300, log: (e) => logs.push(e), loginCheck: () => {} }), /stop/);
  assert.equal(kills.length, 1, "one taskkill, not abort + teardown");
  assert.ok(logs.includes("cleanup-deferred"));
  assert.ok(readdirSync(root).some((d) => d.startsWith("vs-guest-acp-")), "dir left in place");
});


test("win32: the grok guest seat is unavailable (fail closed, platform injected, global untouched)", async () => {
  const find = (opts) => council.guestSeats(opts).find((s) => s.model === SEAT.model);
  const win = find({ ...base, platform: "win32" });
  assert.equal(win.available, false);
  assert.equal(win.reason, council.GROK_WIN32_REASON);
  assert.match(win.reason, /POSIX-only/);
  assert.equal(find({ ...base, platform: "linux" }).available, true);
  const ineligible = council.guestSeats({ ...base, platform: "win32" }).filter((x) => x.provider === SEAT.provider && x.model !== SEAT.model && x.reason);
  for (const x of ineligible) if (getAllowedGuestTools(PROVIDERS.grok, x.model) === null) assert.notEqual(x.reason, council.GROK_WIN32_REASON, x.model + " keeps its own unavailable reason");
  let spawns = 0;
  const r = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: () => { spawns++; throw new Error("must not spawn"); }, capOpts: { ...base, platform: "win32" }, timeoutMs: 3000 });
  assert.equal(r.ok, false);
  assert.equal(r.dispatched, false);
  assert.equal(spawns, 0, "no spawn attempt on win32");
});

test("win32: the provider view's guestCapable follows the same platform rule", async () => {
  const { providerModesView } = await import("../server/profiles.mjs");
  const settings = { modes: {}, modelModes: {} };
  const flat = (v) => v.providers.flatMap((p) => p.models).find((m) => m.id === SEAT.model);
  assert.equal(flat(providerModesView(settings, { platform: "linux" })).guestCapable, true);
  assert.equal(flat(providerModesView(settings, { platform: "win32" })).guestCapable, false);
});

test("L4: grok ACP seat withholds raw stderr and ACP error text while still classifying quota", async () => {
  const { PassThrough } = await import("node:stream");
  const SECRET = "SK_GROK_STDERR_LEAK_7788";
  const mkExitSpawn = (stderr, code = 1) => () => {
    const c = new EventEmitter();
    c.pid = undefined; c.exitCode = null; c.signalCode = null;
    c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
    c.kill = () => { if (c.exitCode === null) { c.exitCode = code; c.emit("exit", code, null); c.emit("close", code, null); } return true; };
    queueMicrotask(() => {
      if (stderr) c.stderr.write(stderr);
      c.stderr.end();
      c.exitCode = code;
      c.emit("exit", code, null);
      c.emit("close", code, null);
    });
    return c;
  };
  const mkRpcErrSpawn = (message, rpcCode = -32000) => () => {
    const c = new EventEmitter();
    c.pid = undefined; c.exitCode = null; c.signalCode = null;
    c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
    c.kill = () => { if (c.exitCode === null) { c.exitCode = 1; c.emit("exit", 1, null); c.emit("close", 1, null); } return true; };
    let buf = "";
    c.stdin.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      c.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: rpcCode, message } }) + "\n");
    });
    return c;
  };
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    // 1) Non-quota stderr exit with secret: withheld from error and logs.
    const rawFail = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: mkExitSpawn(`fatal secret ${SECRET}`), capOpts: base, timeoutMs: 3000 });
    assert.equal(rawFail.ok, false);
    assert.equal(rawFail.errorCode, undefined);
    assert.equal(rawFail.error, "grok exited (1) before answering");
    assert.doesNotMatch(JSON.stringify(rawFail), new RegExp(SECRET));

    // 2) Quota stderr exit with >5 KB preamble + secret: classified as exhausted, raw text withheld.
    const preamble = "warning: grok startup noise\n".repeat(220);
    const quotaFail = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: mkExitSpawn(`${preamble}You've hit the weekly limit ${SECRET}`), capOpts: base, timeoutMs: 3000 });
    assert.equal(quotaFail.ok, false);
    assert.equal(quotaFail.errorCode, council.GUEST_QUOTA_EXHAUSTED_CODE);
    assert.equal(quotaFail.error, council.GUEST_QUOTA_EXHAUSTED_ERROR);
    assert.doesNotMatch(JSON.stringify(quotaFail), new RegExp(SECRET));

    // 3) Non-quota JSON-RPC error with secret: withheld.
    const rpcFail = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: mkRpcErrSpawn(`boom ${SECRET}`, -32000), capOpts: base, timeoutMs: 3000 });
    assert.equal(rpcFail.ok, false);
    assert.equal(rpcFail.errorCode, undefined);
    assert.equal(rpcFail.error, "ACP error (-32000)");
    assert.doesNotMatch(JSON.stringify(rpcFail), new RegExp(SECRET));

    // 4) Quota JSON-RPC error with secret: classified as exhausted, raw text withheld.
    const rpcQuota = await council.runGuestSeat(SEAT, { prompt: "hi", spawnImpl: mkRpcErrSpawn(`You've hit the weekly limit ${SECRET}`, -32001), capOpts: base, timeoutMs: 3000 });
    assert.equal(rpcQuota.ok, false);
    assert.equal(rpcQuota.errorCode, council.GUEST_QUOTA_EXHAUSTED_CODE);
    assert.equal(rpcQuota.error, council.GUEST_QUOTA_EXHAUSTED_ERROR);
    assert.doesNotMatch(JSON.stringify(rpcQuota), new RegExp(SECRET));

    assert.doesNotMatch(warns.join("\n"), new RegExp(SECRET));
    assert.ok(warns.some((w) => /stderr bytes withheld/.test(w)), warns.join("\n"));
  } finally {
    console.warn = origWarn;
  }
});
