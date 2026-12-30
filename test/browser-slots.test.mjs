import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { acquireBrowserSlot, browserSlotCount, browserSlotsDir, DEFAULT_BROWSER_SLOTS } from "../scripts/ui-overlap/browser-slots.mjs";

const mk = () => fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "vs-slots-"));

test("browserSlotCount: default, override, junk falls back", () => {
  assert.equal(browserSlotCount({}), DEFAULT_BROWSER_SLOTS);
  assert.equal(browserSlotCount({ VS_BROWSER_SLOTS: "2" }), 2);
  assert.equal(browserSlotCount({ VS_BROWSER_SLOTS: "0" }), DEFAULT_BROWSER_SLOTS);
  assert.equal(browserSlotCount({ VS_BROWSER_SLOTS: "x" }), DEFAULT_BROWSER_SLOTS);
});

test("the cap holds: a third acquirer waits until a slot is released", async () => {
  const env = { VS_BROWSER_SLOTS_DIR: mk(), VS_BROWSER_SLOTS: "2" };
  const a = await acquireBrowserSlot({ env });
  const b = await acquireBrowserSlot({ env });
  assert.notEqual(a.slot, b.slot);
  let got = null;
  const p = acquireBrowserSlot({ env, pollMs: 20 }).then((s) => { got = s; });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(got, null, "still queued while both slots are held");
  a.release();
  a.release(); // idempotent
  await p;
  assert.equal(got.slot, a.slot);
  got.release(); b.release();
});

test("a slot held by a dead pid is reaped", async () => {
  const dir = mk();
  fs.writeFileSync(path.join(dir, "slot-0.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now() }));
  const s = await acquireBrowserSlot({ env: { VS_BROWSER_SLOTS_DIR: dir, VS_BROWSER_SLOTS: "1" } });
  assert.equal(s.slot, 0);
  s.release();
});

test("browser slot reaps a recycled PID when macOS reports a different process start", async (t) => {
  const env = { VS_BROWSER_SLOTS_DIR: mk(), VS_BROWSER_SLOTS: "1" };
  const file = path.join(env.VS_BROWSER_SLOTS_DIR, "slot-0.lock");
  const pid = process.pid + 1;
  const recorded = "Mon Dec 28 12:00:00 2026";
  let stdout = recorded;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "darwin" });
  t.mock.method(process, "kill", (candidate, signal) => {
    assert.equal(candidate, pid);
    assert.equal(signal, 0);
  });
  t.mock.method(childProcess, "spawnSync", (command, args) => {
    assert.equal(command, "/bin/ps");
    if (args[1] === String(process.pid)) return { status: 1, stdout: "" };
    assert.deepEqual(args, ["-p", String(pid), "-o", "lstart="]);
    return { status: stdout ? 0 : 1, stdout };
  });
  syncBuiltinESMExports();
  try {
    const acquire = () => acquireBrowserSlot({ env, waitMs: 0 });
    fs.writeFileSync(file, JSON.stringify({ pid, startedAt: Date.now(), processStart: recorded }));
    assert.equal((await acquire()).slot, -1, "matching process still owns the slot");
    stdout = "";
    assert.equal((await acquire()).slot, -1, "failed inspection preserves a live PID's slot");
    stdout = "Mon Dec 28 12:01:00 2026";
    const replacement = await acquire();
    assert.equal(replacement.slot, 0, "different process start proves PID reuse");
    replacement.release();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", originalPlatform);
  }
});

test("Linux slots record and compare /proc start ticks", { skip: process.platform !== "linux" }, async () => {
  const env = { VS_BROWSER_SLOTS_DIR: mk(), VS_BROWSER_SLOTS: "1" };
  const file = path.join(env.VS_BROWSER_SLOTS_DIR, "slot-0.lock");
  const stat = fs.readFileSync("/proc/self/stat", "utf8");
  const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const acquire = () => acquireBrowserSlot({ env, waitMs: 0 });
  const holder = await acquire();
  const info = JSON.parse(fs.readFileSync(file, "utf8"));
  try {
    assert.equal(info.processStart, ticks);
    assert.equal((await acquire()).slot, -1);
    fs.writeFileSync(file, JSON.stringify({ ...info, processStart: String(Number(ticks) + 1) }));
    const replacement = await acquire();
    assert.equal(replacement.slot, 0);
    holder.release();
    assert.ok(fs.existsSync(file));
    replacement.release();
  } finally {
    holder.release();
  }
});

test("wait budget exhausted: proceeds without a slot instead of deadlocking", async () => {
  const env = { VS_BROWSER_SLOTS_DIR: mk(), VS_BROWSER_SLOTS: "1" };
  const a = await acquireBrowserSlot({ env });
  const b = await acquireBrowserSlot({ env, waitMs: 100, pollMs: 20 });
  assert.equal(b.slot, -1);
  a.release();
});

test("outside a test context no slot is taken or waited on", async () => {
  const dir = mk();
  const { spawnSync } = await import("node:child_process");
  const env = { ...process.env, VS_BROWSER_SLOTS_DIR: dir, VS_BROWSER_SLOTS: "1" };
  delete env.NODE_TEST_CONTEXT;
  const mod = new URL("../scripts/ui-overlap/browser-slots.mjs", import.meta.url).href;
  const code = `const m=await import(${JSON.stringify(mod)});const a=await m.acquireBrowserSlot();const b=await m.acquireBrowserSlot({waitMs:5000});console.log(JSON.stringify([a.slot,b.slot]));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "[-1,-1]");
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a reaped holder cannot free the reaper's slot (pid + token ownership)", async () => {
  const env = { VS_BROWSER_SLOTS_DIR: mk(), VS_BROWSER_SLOTS: "1" };
  const old = await acquireBrowserSlot({ env });
  const file = path.join(env.VS_BROWSER_SLOTS_DIR, "slot-0.lock");
  fs.rmSync(file); // reaped (same pid here, as in-process holders share it)
  const fresh = await acquireBrowserSlot({ env });
  assert.equal(fresh.slot, 0);
  old.release(); // stale holder releases late
  assert.ok(fs.existsSync(file), "the reaper's slot survives the old holder's release");
  fresh.release();
  assert.ok(!fs.existsSync(file));
});

test("withBrowserSession releases its slot on launch throw and on body throw", async () => {
  const { withBrowserSession } = await import("../scripts/ui-overlap/env.mjs");
  const dir = mk();
  const prev = { d: process.env.VS_BROWSER_SLOTS_DIR, n: process.env.VS_BROWSER_SLOTS };
  process.env.VS_BROWSER_SLOTS_DIR = dir; process.env.VS_BROWSER_SLOTS = "1";
  try {
    const base = { exe: "/bin/true", ensure: async () => {}, serve: null, stepTimeoutMs: 5_000, launchTimeoutMs: 5_000, closeTimeoutMs: 2_000 };
    const fakeBrowser = { on() {}, close: async () => {}, process: () => null, contexts: () => [] };
    await assert.rejects(withBrowserSession({ ...base, chromium: { name() { return "chromium"; }, launch: async () => { throw new Error("launch boom"); } } }, async () => {}), /launch boom/);
    assert.deepEqual(fs.readdirSync(dir), [], "slot freed after launch throw");
    await assert.rejects(withBrowserSession({ ...base, chromium: { name() { return "chromium"; }, launch: async () => fakeBrowser } }, async () => { throw new Error("body boom"); }), /body boom/);
    assert.deepEqual(fs.readdirSync(dir), [], "slot freed after body throw");
  } finally {
    for (const [k, v] of [["VS_BROWSER_SLOTS_DIR", prev.d], ["VS_BROWSER_SLOTS", prev.n]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("browserSlotsDir: default is the shared account-home dir; only VS_BROWSER_SLOTS_DIR overrides", () => {
  const opts = { platform: "linux", home: "/home/acct" };
  const shared = path.join(opts.home, ".cache", "vibesquad-test-lock", "browser-slots");
  assert.equal(browserSlotsDir({}, opts), shared);
  assert.equal(browserSlotsDir({ VIBESQUAD_TEST_LOCK_DIR: "/hermetic/x" }, opts), shared);
  assert.equal(
    browserSlotsDir({ LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local", VIBESQUAD_TEST_LOCK_DIR: "D:\\h" }, { platform: "win32", home: "C:\\Users\\a" }),
    "C:\\Users\\a\\AppData\\Local\\vibesquad-test-lock/browser-slots".replace("/", path.sep),
  );
  assert.equal(browserSlotsDir({ VS_BROWSER_SLOTS_DIR: "/custom", VIBESQUAD_TEST_LOCK_DIR: "/h" }, opts), path.resolve("/custom"));
});

test("browserSlotsDir resolves relative and trailing-slash overrides", () => {
  const dir = path.resolve("browser-slots");
  assert.equal(browserSlotsDir({ VS_BROWSER_SLOTS_DIR: "  ./other/../browser-slots/  " }), dir);
  assert.equal(browserSlotsDir({ VS_BROWSER_SLOTS_DIR: dir + path.sep }), dir);
});

test("browserSlotsDir: two hermetic test processes resolve the same slots dir", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = path.resolve(import.meta.dirname, "..");
  const code = 'import("./scripts/ui-overlap/browser-slots.mjs").then(m=>console.log(JSON.stringify({d:m.browserSlotsDir(),l:process.env.VIBESQUAD_TEST_LOCK_DIR})))';
  const run = () => {
    const env = { ...process.env };
    delete env.VIBESQUAD_TEST_LOCK_DIR; delete env.VS_BROWSER_SLOTS_DIR; delete env.VIBESQUAD_HOME; delete env.VIBESQUAD_RUNTIME_DIR;
    return JSON.parse(execFileSync(process.execPath, ["--import", "./test/setup/hermetic.mjs", "-e", code], { cwd: root, env, encoding: "utf8" }).trim().split("\n").pop());
  };
  const a = run(), b = run();
  assert.notEqual(a.l, b.l, "hermetic preload gives each process its own lock dir");
  assert.equal(a.d, b.d);
  assert.ok(!a.d.startsWith(a.l));
});

test("idea-3367: launchPersistentContext and launchServer take a slot like launch, freed on close and on launch throw", async () => {
  const { withDefaultBrowserExecutable } = await import("../scripts/ui-overlap/env.mjs");
  const { EventEmitter } = await import("node:events");
  const dir = mk();
  const prev = { d: process.env.VS_BROWSER_SLOTS_DIR, n: process.env.VS_BROWSER_SLOTS };
  process.env.VS_BROWSER_SLOTS_DIR = dir; process.env.VS_BROWSER_SLOTS = "2";
  try {
    const made = {};
    const chromium = {
      launch: async () => (made.launch = new EventEmitter()),
      launchPersistentContext: async () => (made.persistent = new EventEmitter()),
      launchServer: async () => (made.server = new EventEmitter()),
    };
    const wrapped = withDefaultBrowserExecutable({ chromium }, { exe: "/bin/true", applyTmpdir: () => {} }).chromium;
    const held = () => fs.readdirSync(dir).length;
    await wrapped.launchPersistentContext("/ud", {});
    assert.equal(held(), 1, "persistent context holds a slot");
    made.persistent.emit("close");
    assert.equal(held(), 0, "freed on context close");
    await wrapped.launchServer({});
    assert.equal(held(), 1, "launchServer holds a slot");
    made.server.emit("close");
    assert.equal(held(), 0, "freed on server close");
    await wrapped.launch({});
    assert.equal(held(), 1, "launch still holds a slot");
    made.launch.emit("disconnected");
    assert.equal(held(), 0);
    const boom = { chromium: { launch: async () => {}, launchServer: async () => { throw new Error("srv boom"); }, launchPersistentContext: async () => { throw new Error("ctx boom"); } } };
    const w2 = withDefaultBrowserExecutable(boom, { exe: "/bin/true", applyTmpdir: () => {} }).chromium;
    await assert.rejects(w2.launchServer({}), /srv boom/);
    await assert.rejects(w2.launchPersistentContext("/ud", {}), /ctx boom/);
    assert.equal(held(), 0, "slots freed after launch throw");
  } finally {
    for (const [k, v] of [["VS_BROWSER_SLOTS_DIR", prev.d], ["VS_BROWSER_SLOTS", prev.n]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("idea-3367: a browser crash or disconnect frees the slot (context/server close, browser disconnected), and a second event is harmless", async () => {
  const { withDefaultBrowserExecutable } = await import("../scripts/ui-overlap/env.mjs");
  const { EventEmitter } = await import("node:events");
  const dir = mk();
  const prev = { d: process.env.VS_BROWSER_SLOTS_DIR, n: process.env.VS_BROWSER_SLOTS };
  process.env.VS_BROWSER_SLOTS_DIR = dir; process.env.VS_BROWSER_SLOTS = "3";
  try {
    const made = [];
    const mkEm = () => { const e = new EventEmitter(); made.push(e); return e; };
    const chromium = { launch: async () => mkEm(), launchPersistentContext: async () => mkEm(), launchServer: async () => mkEm() };
    const wrapped = withDefaultBrowserExecutable({ chromium }, { exe: "/bin/true", applyTmpdir: () => {} }).chromium;
    await wrapped.launch({}); await wrapped.launchPersistentContext("/ud", {}); await wrapped.launchServer({});
    assert.equal(fs.readdirSync(dir).length, 3);
    made[0].emit("disconnected"); // browser crash / connection drop
    made[1].emit("close"); // persistent context closed under us
    made[2].emit("close"); // BrowserServer process died
    assert.equal(fs.readdirSync(dir).length, 0, "all three slots freed");
    // A later holder takes a slot file BEFORE the earlier holders repeat their events.
    await wrapped.launch({});
    assert.deepEqual(fs.readdirSync(dir), ["slot-0.lock"], "later holder reuses the freed slot file");
    const lockFile = path.join(dir, "slot-0.lock");
    const before = fs.readFileSync(lockFile, "utf8");
    made[0].emit("disconnected"); made[1].emit("close"); made[2].emit("close");
    assert.deepEqual(fs.readdirSync(dir), ["slot-0.lock"], "repeat events from earlier holders leave the later holder's slot alone");
    assert.equal(fs.readFileSync(lockFile, "utf8"), before, "slot file is still owned by the later holder");
    made[3].emit("disconnected");
    assert.equal(fs.readdirSync(dir).length, 0, "the later holder's own event frees it");
  } finally {
    for (const [k, v] of [["VS_BROWSER_SLOTS_DIR", prev.d], ["VS_BROWSER_SLOTS", prev.n]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("idea-3501: queued session passes when slot wait exceeds workTimeoutMs, and a stuck holder past slotWaitMs warns and proceeds without a slot", async () => {
  const { withBrowserSession } = await import("../scripts/ui-overlap/env.mjs");
  const dir = mk();
  const prev = { d: process.env.VS_BROWSER_SLOTS_DIR, n: process.env.VS_BROWSER_SLOTS };
  process.env.VS_BROWSER_SLOTS_DIR = dir; process.env.VS_BROWSER_SLOTS = "1";
  try {
    const fakeBrowser = { on() {}, close: async () => {}, process: () => null, contexts: () => [] };
    const chromium = { name() { return "chromium"; }, launch: async () => fakeBrowser };
    const base = { exe: "/bin/true", ensure: async () => {}, serve: null, stepTimeoutMs: 5_000, launchTimeoutMs: 5_000, closeTimeoutMs: 2_000 };

    // Fake slot holder keeps the only slot busy for 1500ms (> workTimeoutMs of 1000ms), then releases it.
    const holder = await acquireBrowserSlot({ env: { VS_BROWSER_SLOTS_DIR: dir, VS_BROWSER_SLOTS: "1" } });
    assert.equal(holder.slot, 0);
    setTimeout(() => holder.release(), 1500);

    let ran = false;
    await withBrowserSession({ ...base, chromium, workTimeoutMs: 1_000, slotWaitMs: 5_000 }, async () => {
      await new Promise((r) => setTimeout(r, 50));
      ran = true;
    });
    assert.equal(ran, true, "queued session completes when work fits workTimeoutMs even though slot wait exceeded it");

    // Work that genuinely exceeds workTimeoutMs still times out after the slot is held.
    await assert.rejects(
      withBrowserSession({ ...base, chromium, workTimeoutMs: 100, slotWaitMs: 5_000 }, async () => {
        await new Promise((r) => setTimeout(r, 400));
      }),
      /browser session timed out after 100ms/,
    );

    // A dead/stuck holder that outlasts slotWaitMs logs a warning and proceeds without a slot (soft fallback),
    // while throwOnTimeout: true still throws when explicitly requested.
    const stuck = await acquireBrowserSlot({ env: { VS_BROWSER_SLOTS_DIR: dir, VS_BROWSER_SLOTS: "1" } });
    try {
      const warns = [];
      const origWarn = console.warn;
      console.warn = (...a) => warns.push(a.join(" "));
      let proceeded = false;
      try {
        await withBrowserSession({ ...base, chromium, workTimeoutMs: 5_000, slotWaitMs: 200 }, async () => {
          proceeded = true;
        });
      } finally {
        console.warn = origWarn;
      }
      assert.equal(proceeded, true, "withBrowserSession proceeds without a slot after slotWaitMs");
      assert.equal(warns.length, 1, "logs one clear warning when proceeding without a slot");
      assert.match(warns[0], /timed out waiting for a browser slot after \d+ms \(limit 200ms\); proceeding without a slot/);

      await assert.rejects(
        acquireBrowserSlot({ env: { VS_BROWSER_SLOTS_DIR: dir, VS_BROWSER_SLOTS: "1" }, waitMs: 200, pollMs: 20, throwOnTimeout: true }),
        /Timed out waiting for a browser slot after \d+ms \(limit 200ms\)/,
      );
    } finally {
      stuck.release();
    }
    assert.deepEqual(fs.readdirSync(dir), [], "all slots released");
  } finally {
    for (const [k, v] of [["VS_BROWSER_SLOTS_DIR", prev.d], ["VS_BROWSER_SLOTS", prev.n]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("resolveWorkTimeoutMs: 120s only for real browser in test context; 0 for explicit 0, fake browser, or outside test context", async () => {
  const { DEFAULT_WORK_TIMEOUT_MS, resolveWorkTimeoutMs } = await import("../scripts/ui-overlap/env.mjs");
  const realChromium = { name() { return "chromium"; } };
  const fakeChromium = { launch: async () => {} };

  assert.equal(resolveWorkTimeoutMs({ chromium: realChromium }), DEFAULT_WORK_TIMEOUT_MS);
  assert.equal(DEFAULT_WORK_TIMEOUT_MS, 120_000);
  assert.equal(resolveWorkTimeoutMs({ workTimeoutMs: 0, chromium: realChromium }), 0);
  assert.equal(resolveWorkTimeoutMs({ chromium: fakeChromium }), 0);

  const { spawnSync } = await import("node:child_process");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const mod = new URL("../scripts/ui-overlap/env.mjs", import.meta.url).href;
  const code = `const m=await import(${JSON.stringify(mod)});console.log(m.resolveWorkTimeoutMs({chromium:{name:()=>"chromium"}}));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "0");
});
