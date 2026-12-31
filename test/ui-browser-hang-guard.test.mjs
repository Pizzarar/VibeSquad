// Focused regression tests for @bug 1212I (idea-2425 / idea-2241 / idea-2369):
// browser tests must bound every step (including Playwright's kNoTimeout calls) and release
// both the static HTTP server (keep-alive sockets included) and the Chromium child process tree
// promptly on step timeout or node:test t.signal timeout, so the file process exits immediately
// instead of holding the event loop until the 900s per-file watchdog.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { test } from "node:test";
import {
  LOCK_WAIT_MS,
  MAX_CRASH_RELAUNCHES,
  REPO_ROOT,
  VITE_BUILD_MS,
  browserSkipReason,
  closeBrowser,
  closeServer,
  findBrowser,
  resolvePlaywright,
  withBrowserSession,
  withDefaultBrowserExecutable,
  withHeadlessGpuFlag,
  withSnapInProcessGpuFlag,
  withStepTimeout,
} from "../scripts/ui-overlap/env.mjs";

const ENV_URL = pathToFileURL(path.join(REPO_ROOT, "scripts", "ui-overlap", "env.mjs")).href;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

async function waitPidDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !pidAlive(pid);
}

/** Start a loopback HTTP server and open a persistent keep-alive TCP request that stays open. */
async function startKeepAliveServer() {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain", connection: "keep-alive" });
    res.end("ok");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const socket = net.createConnection({ host: "127.0.0.1", port });
  await new Promise((res, rej) => {
    socket.once("connect", () => {
      socket.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n");
    });
    socket.once("data", () => res());
    socket.once("error", rej);
  });
  return { server, baseUrl: `http://127.0.0.1:${port}`, socket };
}

test("withStepTimeout fails fast with the step name on deadline or AbortSignal and swallows late rejections", async () => {
  const t0 = Date.now();
  await assert.rejects(
    () => withStepTimeout("wait for disclosure", () => new Promise(() => {}), 60),
    /wait for disclosure timed out after 60ms/,
  );
  assert.ok(Date.now() - t0 < 1500, "step timeout rejects promptly");

  // Late rejection after timeout must not surface as an unhandled rejection.
  await assert.rejects(
    () =>
      withStepTimeout(
        "slow failing step",
        () => new Promise((_, rej) => setTimeout(() => rej(new Error("late boom")), 90).unref()),
        30,
      ),
    /slow failing step timed out after 30ms/,
  );
  await new Promise((r) => setTimeout(r, 120));

  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("test timed out")), 40).unref();
  await assert.rejects(
    () => withStepTimeout("goto demo", () => new Promise(() => {}), 5000, { signal: ac.signal }),
    /goto demo aborted/,
  );
});

test("closeServer destroys active keep-alive sockets instead of waiting for client disconnect", async () => {
  const { server, socket } = await startKeepAliveServer();
  try {
    assert.equal(server.listening, true);
    assert.equal(socket.destroyed, false);
    const t0 = Date.now();
    await closeServer(server, 500);
    assert.ok(Date.now() - t0 < 1500, "closeServer finishes promptly with active keep-alive client");
    assert.equal(server.listening, false);
  } finally {
    socket.destroy();
  }
});

test("withBrowserSession kills a wedged browser child (even without browser.process()) and closes keep-alive server on hung step", async () => {
  const { server, baseUrl, socket } = await startKeepAliveServer();
  let child = null;
  const fakeChromium = {
    async launch() {
      // Match Playwright's launchProcess: detached on POSIX, stdio pipes, and NO .process() method on Browser.
      child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        // Wedged CDP close: never resolves unless force-killed.
        close: () => new Promise(() => {}),
        newContext: async () => ({}),
      };
    },
  };

  try {
    const t0 = Date.now();
    await assert.rejects(
      () =>
        withBrowserSession(
          {
            chromium: fakeChromium,
            exe: process.execPath,
            ensure: false,
            serve: async () => ({ server, baseUrl }),
            stepTimeoutMs: 70,
            closeTimeoutMs: 200,
          },
          async ({ step }) => {
            await step("open Other projects disclosure", () => new Promise(() => {}));
          },
        ),
      /open Other projects disclosure timed out after 70ms/,
    );
    assert.ok(Date.now() - t0 < 3000, "session rejects and tears down promptly");
    assert.ok(child?.pid, "fake browser child was spawned");
    assert.equal(await waitPidDead(child.pid), true, "wedged browser child process was killed");
    assert.equal(server.listening, false, "HTTP server was closed");
  } finally {
    socket.destroy();
    if (child?.pid && pidAlive(child.pid)) {
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    }
  }
});

test("openPage bounds kNoTimeout Playwright setup calls (newContext / addInitScript / route / newPage / goto)", async () => {
  let closed = false;
  const fakeChromium = {
    async launch() {
      return {
        close: async () => { closed = true; },
        newContext: async () => ({
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
          addInitScript: async () => {},
          route: async () => {},
          newPage: () => new Promise(() => {}), // kNoTimeout in Playwright when renderer target wedges
        }),
      };
    },
  };

  await assert.rejects(
    () =>
      withBrowserSession(
        {
          chromium: fakeChromium,
          exe: process.execPath,
          ensure: false,
          serve: false,
          stepTimeoutMs: 60,
          closeTimeoutMs: 200,
        },
        async ({ openPage }) => {
          await openPage({ label: "u11-boot", routes: false, url: null });
        },
      ),
    /u11-boot: context\.newPage timed out after 60ms/,
  );
  assert.equal(closed, true, "browser closed after setup step timeout");
});

test("withBrowserSession defaults lockWaitMs to LOCK_WAIT_MS (>= VITE_BUILD_MS) and bounds ensureDist with an outer step deadline", async () => {
  assert.ok(LOCK_WAIT_MS >= VITE_BUILD_MS, `LOCK_WAIT_MS (${LOCK_WAIT_MS}) must be >= VITE_BUILD_MS (${VITE_BUILD_MS})`);
  assert.ok(LOCK_WAIT_MS + VITE_BUILD_MS + 5_000 < 900_000, "default ensureDist outer deadline stays under the 900s suite file watchdog");

  let observedLockWaitMs = null;
  const fakeChromium = {
    async launch() {
      return { close: async () => {}, newContext: async () => ({}) };
    },
  };

  await withBrowserSession(
    {
      chromium: fakeChromium,
      exe: process.execPath,
      ensure: async ({ lockWaitMs }) => {
        observedLockWaitMs = lockWaitMs;
      },
      serve: false,
    },
    async () => {},
  );
  assert.equal(observedLockWaitMs, LOCK_WAIT_MS, "withBrowserSession passes LOCK_WAIT_MS to ensure by default");
  assert.ok(observedLockWaitMs >= VITE_BUILD_MS, "default lockWaitMs waits at least a full VITE_BUILD_MS build");

  await assert.rejects(
    () =>
      withBrowserSession(
        {
          chromium: fakeChromium,
          exe: process.execPath,
          ensure: () => new Promise(() => {}),
          ensureTimeoutMs: 50,
          serve: false,
        },
        async () => {},
      ),
    /ensureDist timed out after 50ms/,
  );
});

test("closeBrowser falls back to killing browser.process() when graceful browser.close() hangs", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const fakeBrowser = {
      process: () => child,
      close: () => new Promise(() => {}),
    };
    const t0 = Date.now();
    await closeBrowser(fakeBrowser, { timeoutMs: 80 });
    assert.ok(Date.now() - t0 < 2000, "closeBrowser returns after timeoutMs fallback");
    assert.equal(await waitPidDead(child.pid), true, "child killed by fallback");
  } finally {
    if (pidAlive(child.pid)) {
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    }
  }
});

test("closeBrowser releases captured child handles when Playwright has disposed the browser", async () => {
  const disposed = () => { throw new TypeError("Cannot read properties of undefined (reading '_object')"); };
  let closeCalls = 0;
  const browser = {
    _connection: { toImpl: disposed },
    close() {
      closeCalls++;
      disposed();
    },
  };
  const cleanup = [];
  const child = {
    stdio: [{ destroy: () => cleanup.push("destroy") }],
    unref: () => cleanup.push("unref"),
  };

  await closeBrowser(browser, { extraProcs: [child] });
  assert.equal(closeCalls, 1);
  assert.deepEqual(cleanup, ["destroy", "unref"]);

  cleanup.length = 0;
  await closeBrowser(null, { extraProcs: [child] });
  assert.deepEqual(cleanup, ["destroy", "unref"]);
});

test("subprocess exit proof: a timed-out browser test (both step timeout and t.signal timeout) exits promptly with no lingering child or server", async () => {
  const script = `
    import { test } from "node:test";
    import { spawn } from "node:child_process";
    import { createServer } from "node:http";
    import net from "node:net";
    import { withBrowserSession } from ${JSON.stringify(ENV_URL)};

    async function keepAliveServe() {
      const server = createServer((req, res) => {
        res.writeHead(200, { connection: "keep-alive" });
        res.end("ok");
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const port = server.address().port;
      const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
        sock.write("GET / HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: keep-alive\\r\\n\\r\\n");
      });
      sock.unref();
      return { server, baseUrl: "http://127.0.0.1:" + port };
    }

    function fakeChromium(tag) {
      return {
        async launch() {
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
          });
          console.log("SPAWNED_PID:" + tag + ":" + child.pid);
          return { close: () => new Promise(() => {}) };
        },
      };
    }

    test("case 1: hung step inside withBrowserSession", { timeout: 2000 }, async (t) => {
      await withBrowserSession(
        {
          signal: t.signal,
          chromium: fakeChromium("step"),
          exe: process.execPath,
          ensure: false,
          serve: keepAliveServe,
          stepTimeoutMs: 80,
          closeTimeoutMs: 150,
        },
        async ({ step }) => {
          await step("stalled-playwright-call", () => new Promise(() => {}));
        },
      );
    });

    test("case 2: unwrapped hang aborted by node:test t.signal timeout", { timeout: 150 }, async (t) => {
      await withBrowserSession(
        {
          signal: t.signal,
          chromium: fakeChromium("signal"),
          exe: process.execPath,
          ensure: false,
          serve: keepAliveServe,
          stepTimeoutMs: 5000,
          closeTimeoutMs: 150,
        },
        async () => {
          await new Promise(() => {}); // finally inside this callback never runs!
        },
      );
    });
  `;

  const slotDir = fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "vs-hang-guard-slots-"));
  const t0 = Date.now();
  const res = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      env: { ...process.env, VS_BROWSER_SLOTS_DIR: slotDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => (out += String(d)));
    proc.stderr.on("data", (d) => (err += String(d)));
    const guard = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error(`child node:test process hung past 8000ms!\nstdout:\n${out}\nstderr:\n${err}`));
    }, 8000);
    guard.unref();
    proc.on("error", (e) => { clearTimeout(guard); reject(e); });
    proc.on("close", (code, signal) => {
      clearTimeout(guard);
      resolve({ code, signal, out, err, elapsedMs: Date.now() - t0 });
    });
  });

  const spawnedPids = [...res.out.matchAll(/SPAWNED_PID:\w+:(\d+)/g)].map((m) => Number(m[1]));
  try {
    assert.notEqual(res.code, 0, "timed-out test subprocess exits non-zero");
    assert.ok(res.elapsedMs < 6000, `subprocess exited promptly in ${res.elapsedMs}ms`);
    assert.equal(spawnedPids.length, 2, `both test cases spawned browser children: ${res.out}`);
    for (const pid of spawnedPids) {
      assert.equal(await waitPidDead(pid), true, `spawned browser child pid ${pid} must not linger`);
    }
    assert.match(`${res.out}\n${res.err}`, /stalled-playwright-call timed out after 80ms/);
  } finally {
    for (const pid of spawnedPids) {
      if (pidAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
    fs.rmSync(slotDir, { recursive: true, force: true });
  }
});

const realPw = resolvePlaywright({ npx: false });
const realExe = findBrowser();
const realSkip = browserSkipReason({ pw: realPw, exe: realExe });

test("real Playwright + Chromium: a hung renderer evaluate under t.signal timeout kills Chromium and exits subprocess promptly", { skip: realSkip, timeout: 45000 }, async () => {
  const script = `
    import { test } from "node:test";
    import { createServer } from "node:http";
    import { findBrowser, resolvePlaywright, withBrowserSession } from ${JSON.stringify(ENV_URL)};

    const pw = resolvePlaywright({ npx: false });
    const exe = findBrowser();

    async function tinyServe() {
      const server = createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "keep-alive" });
        res.end("<!doctype html><html><body>hang-probe</body></html>");
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      return { server, baseUrl: "http://127.0.0.1:" + server.address().port };
    }

    test("hung renderer evaluate", { timeout: 15000 }, async (t) => {
      await withBrowserSession(
        {
          signal: t.signal,
          chromium: pw.chromium,
          exe,
          ensure: false,
          serve: tinyServe,
          stepTimeoutMs: 12000,
          closeTimeoutMs: 1000,
        },
        async ({ browser, baseUrl, step, openPage }) => {
          const bpPid = browser?._connection?.toImpl?.(browser)?.options?.browserProcess?.process?.pid;
          if (bpPid) console.log("REAL_BROWSER_PID:" + bpPid);
          const { page } = await openPage({ label: "probe", routes: false, url: baseUrl + "/" });
          await step("renderer-never-resolves", () => page.evaluate(() => new Promise(() => {})), 200);
        },
      );
    });
  `;

  const slotDir = fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "vs-hang-guard-slots-"));
  const t0 = Date.now();
  const res = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      env: { ...process.env, VS_BROWSER_SLOTS_DIR: slotDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => (out += String(d)));
    proc.stderr.on("data", (d) => (err += String(d)));
    const guard = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      reject(new Error(`real Playwright subprocess hung past 25000ms!\nstdout:\n${out}\nstderr:\n${err}`));
    }, 25000);
    guard.unref();
    proc.on("error", (e) => { clearTimeout(guard); reject(e); });
    proc.on("close", (code, signal) => {
      clearTimeout(guard);
      resolve({ code, signal, out, err, elapsedMs: Date.now() - t0 });
    });
  });

  const browserPid = Number(res.out.match(/REAL_BROWSER_PID:(\d+)/)?.[1] ?? 0);
  try {
    assert.notEqual(res.code, 0, "hung real browser test exits non-zero");
    assert.ok(res.elapsedMs < 20000, `real browser subprocess exited promptly in ${res.elapsedMs}ms`);
    assert.match(`${res.out}\n${res.err}`, /renderer-never-resolves timed out after 200ms/);
    if (browserPid > 0) {
      assert.equal(await waitPidDead(browserPid), true, `real Chromium pid ${browserPid} must not linger`);
    }
  } finally {
    fs.rmSync(slotDir, { recursive: true, force: true });
    if (browserPid > 0 && pidAlive(browserPid)) {
      try { process.kill(browserPid, "SIGKILL"); } catch {}
    }
  }
});

test("idea-3395 / idea-2924: headless launches add --disable-gpu, openPage closes failed contexts, and unexpected disconnect does not cascade", async () => {
  // 1. withHeadlessGpuFlag adds --disable-gpu only for headless launches without an explicit GPU flag.
  assert.deepEqual(withHeadlessGpuFlag({ headless: true, args: ["--no-sandbox"] }).args, ["--no-sandbox", "--disable-gpu"]);
  assert.deepEqual(withHeadlessGpuFlag({ headless: true, args: ["--disable-gpu"] }).args, ["--disable-gpu"]);
  assert.deepEqual(withHeadlessGpuFlag({ headless: true, args: ["--enable-gpu"] }).args, ["--enable-gpu"]);
  assert.deepEqual(withHeadlessGpuFlag({ headless: false, args: ["--no-sandbox"] }).args, ["--no-sandbox"]);
  assert.deepEqual(withHeadlessGpuFlag({ headless: true, ignoreDefaultArgs: true, args: ["--no-sandbox"] }).args, ["--no-sandbox"]);

  // 1b. idea-4522: withSnapInProcessGpuFlag adds --in-process-gpu for headless snap launches so Chromium skips spawning a gpu-process child.
  assert.deepEqual(withSnapInProcessGpuFlag({ headless: true, args: ["--no-sandbox", "--disable-gpu"] }).args, ["--no-sandbox", "--disable-gpu", "--in-process-gpu"]);
  assert.deepEqual(withSnapInProcessGpuFlag({ headless: true, args: ["--disable-gpu", "--in-process-gpu"] }).args, ["--disable-gpu", "--in-process-gpu"]);
  assert.deepEqual(withSnapInProcessGpuFlag({ headless: true, args: ["--enable-gpu"] }).args, ["--enable-gpu"]);
  assert.deepEqual(withSnapInProcessGpuFlag({ headless: false, args: ["--no-sandbox", "--disable-gpu"] }).args, ["--no-sandbox", "--disable-gpu"]);
  assert.deepEqual(withSnapInProcessGpuFlag({ headless: true, ignoreDefaultArgs: true, args: ["--no-sandbox", "--disable-gpu"] }).args, ["--no-sandbox", "--disable-gpu"]);

  // 2. openPage closes the context if newPage times out instead of leaking it.
  let contextClosed = false;
  const fakeChromiumOpen = {
    async launch() {
      return {
        close: async () => {},
        newContext: async () => ({
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
          newPage: () => new Promise(() => {}),
          close: async () => { contextClosed = true; },
        }),
      };
    },
  };
  await assert.rejects(
    () =>
      withBrowserSession(
        { chromium: fakeChromiumOpen, exe: process.execPath, ensure: false, serve: false, stepTimeoutMs: 50, closeTimeoutMs: 200 },
        async ({ openPage }) => { await openPage({ label: "leak-check", routes: false, url: null }); },
      ),
    /leak-check: context\.newPage timed out after 50ms/,
  );
  assert.equal(contextClosed, true, "openPage closes the half-opened context on newPage timeout");

  // 3. Unexpected browser disconnect relaunches on the next newContext() (capped), never on intentional close().
  const { EventEmitter } = await import("node:events");
  const seenOpts = [];
  const made = [];
  const makeFakeBrowser = (id) => {
    const b = new EventEmitter();
    b.id = id;
    b.connected = true;
    b.closed = false;
    b.isConnected = () => b.connected;
    b.close = async () => { b.closed = true; b.connected = false; b.emit("disconnected"); };
    b.newContext = async () => {
      if (!b.connected) throw new Error("Target page, context or browser has been closed");
      return { browserId: id, browser: () => b };
    };
    made.push(b);
    return b;
  };
  const mod = {
    chromium: {
      launch: async (opts) => { seenOpts.push(opts); return makeFakeBrowser(made.length); },
    },
  };
  const wrapped = withDefaultBrowserExecutable(mod, { exe: "/bin/true", applyTmpdir: () => {} });
  const browser = await wrapped.chromium.launch({ headless: true, args: ["--no-sandbox"] });
  assert.deepEqual(seenOpts[0].args, ["--no-sandbox", "--disable-gpu"], "headless launch gets --disable-gpu");

  // Normal case uses browser 0, and context.browser() returns the proxy (w17 L3).
  const ctx0 = await browser.newContext();
  assert.equal(ctx0.browserId, 0);
  assert.equal(ctx0.browser(), browser, "context.browser() returns the wrapped browser proxy");

  // Unexpected crash disconnects browser 0; the next newContext relaunches browser 1 and logs the relaunch (w17 L4).
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    made[0].connected = false;
    made[0].emit("disconnected");
    const ctx1 = await browser.newContext();
    assert.equal(ctx1.browserId, 1, "relaunch isolates next test after unexpected crash");
    assert.equal(ctx1.browser(), browser, "relaunched context.browser() still returns the proxy");
    assert.equal(seenOpts.length, 2);
    assert.ok(warns.some((w) => /relaunching \(1\//.test(w)), `expected relaunch warning, got: ${JSON.stringify(warns)}`);
  } finally {
    console.warn = origWarn;
  }

  // Cap at MAX_CRASH_RELAUNCHES: after exhausting relaunches, dead browser errors propagate.
  for (let i = 1; i <= MAX_CRASH_RELAUNCHES; i++) {
    made[i].connected = false;
    made[i].emit("disconnected");
    if (i < MAX_CRASH_RELAUNCHES) {
      assert.equal((await browser.newContext()).browserId, i + 1);
    }
  }
  await assert.rejects(() => browser.newContext(), /has been closed/, "cap prevents infinite relaunch loop");

  // Intentional close() never relaunches.
  const b2 = await wrapped.chromium.launch({ headless: true });
  const raw2 = made.at(-1);
  await b2.close();
  assert.equal(raw2.closed, true);
  await assert.rejects(() => b2.newContext(), /has been closed/, "intentional close never relaunches");

  // closeBrowser() (graceful and force-kill paths) also marks the wrapper closed so newContext() never relaunches.
  const launchesBefore = seenOpts.length;
  const b3 = await wrapped.chromium.launch({ headless: true });
  const raw3 = made.at(-1);
  await closeBrowser(b3);
  assert.equal(raw3.closed, true);
  await assert.rejects(() => b3.newContext(), /has been closed/, "closeBrowser() marks wrapper closed");

  const b4 = await wrapped.chromium.launch({ headless: true });
  const raw4 = made.at(-1);
  raw4.process = () => ({ pid: 0, stdio: [], unref() {} });
  raw4.connected = false;
  await closeBrowser(b4, { force: true });
  await assert.rejects(() => b4.newContext(), /has been closed/, "force closeBrowser() marks wrapper closed");
  assert.equal(seenOpts.length, launchesBefore + 2, "neither closeBrowser path triggers a relaunch");

  // 4. idea-4522: withDefaultBrowserExecutable injects --in-process-gpu when createIsolation reports a snap browser.
  const snapSeen = [];
  const snapWrapped = withDefaultBrowserExecutable(
    { chromium: { launch: async (opts) => { snapSeen.push(opts); return makeFakeBrowser(made.length); } } },
    {
      exe: "/snap/bin/chromium",
      applyTmpdir: () => {},
      isolateBrowser: true,
      createIsolation: () => ({ isSnap: true, applyOptions: (o) => o, cleanup: () => {} }),
    },
  );
  await snapWrapped.chromium.launch({ headless: true, args: ["--no-sandbox"] });
  assert.deepEqual(snapSeen[0].args, ["--no-sandbox", "--disable-gpu", "--in-process-gpu"]);
  await snapWrapped.chromium.launch({ headless: false, args: ["--no-sandbox"] });
  assert.deepEqual(snapSeen[1].args, ["--no-sandbox"]);
});
