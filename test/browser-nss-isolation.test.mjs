import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import {
  buildSnapIsolationWrapper,
  closeBrowser,
  createBrowserIsolation,
  formatBrowserCrashLog,
  isBrowserClosedError,
  isRealSnapChromium,
  persistBrowserCrashLog,
  resolveSnapName,
  withBrowserLogArgs,
  withBrowserSession,
  withDefaultBrowserExecutable,
} from "../scripts/ui-overlap/env.mjs";

const tmpRoots = [];
function mkTmp(prefix = "vs-nss-unit-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpRoots.length) {
    fs.rmSync(tmpRoots.pop(), { recursive: true, force: true });
  }
});

test("resolveSnapName extracts snap name from direct path, wrapper head, or falls back to chromium", () => {
  assert.equal(resolveSnapName("/snap/bin/chromium", { readHead: () => "" }), "chromium");
  assert.equal(resolveSnapName("/snap/chromium/3614/usr/lib/chromium-browser/chrome", { readHead: () => "" }), "chromium");
  assert.equal(resolveSnapName("/snap/bin/chromium-beta", { readHead: () => "" }), "chromium-beta");
  assert.equal(resolveSnapName("/usr/bin/chromium-browser", { readHead: () => "exec /snap/bin/chromium \"$@\"\n" }), "chromium");
  assert.equal(resolveSnapName("/shim/chromium-browser", { readHead: () => "if grep -q '/snap/bin/'; then\n" }), "chromium");
});

test("isRealSnapChromium guards against non-Linux, non-snap, and non-existent unit-test stubs", () => {
  const existsAll = () => true;
  const readSnap = () => "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n";
  assert.equal(isRealSnapChromium("/snap/bin/chromium", { platform: "darwin", exists: existsAll, readHead: () => "" }), false);
  assert.equal(isRealSnapChromium("/snap/safe/chromium-browser", { platform: "linux", exists: () => false, readHead: () => "" }), false);
  assert.equal(isRealSnapChromium("/usr/bin/google-chrome", { platform: "linux", exists: existsAll, readHead: () => "ELF" }), false);
  assert.equal(isRealSnapChromium("/usr/bin/chromium-browser", { platform: "linux", exists: existsAll, readHead: readSnap }), true);
  assert.equal(
    isRealSnapChromium("/snap/bin/chromium", {
      platform: "linux",
      exists: (p) => p !== "/snap/chromium/current/bin/chromium.launcher",
      readHead: () => "",
    }),
    false,
  );
  if (process.platform === "linux" && fs.existsSync("/snap/chromium/current/bin/chromium.launcher")) {
    if (fs.existsSync("/snap/bin/chromium")) assert.equal(isRealSnapChromium("/snap/bin/chromium"), true);
    if (fs.existsSync("/usr/bin/chromium-browser")) assert.equal(isRealSnapChromium("/usr/bin/chromium-browser"), true);
  }
});

test("buildSnapIsolationWrapper quotes isoDir safely, preserves exec/args, and sanitizes snap name", () => {
  const isoDir = "/home/u/snap/chromium/common/dir with 'quotes'";
  const script = buildSnapIsolationWrapper({ isoDir, snapName: "bad;name", snapBin: "/usr/bin/snap" });
  assert.ok(script.startsWith("#!/bin/sh\n"));
  assert.ok(script.includes("export VS_ISO_DIR='/home/u/snap/chromium/common/dir with '\\''quotes'\\'''"));
  assert.ok(script.includes("exec '/usr/bin/snap' run --shell chromium -c '"));
  assert.ok(script.includes('export HOME="$VS_ISO_DIR/home"'));
  assert.ok(script.includes('export XDG_DATA_HOME="$VS_ISO_DIR/data"'));
  assert.ok(script.includes('export XDG_CONFIG_HOME="$VS_ISO_DIR/config"'));
  assert.ok(script.includes('export XDG_CACHE_HOME="$VS_ISO_DIR/cache"'));
  assert.ok(script.includes('exec "$SNAP/bin/chromium.launcher" "$@"'));
});

test("withBrowserLogArgs appends logging flags once and respects ignoreDefaultArgs", () => {
  assert.deepEqual(withBrowserLogArgs(["--no-sandbox"], "/x/b.log"), [
    "--no-sandbox",
    "--enable-logging",
    "--log-file=/x/b.log",
  ]);
  assert.deepEqual(withBrowserLogArgs(["--enable-logging=stderr", "--log-file=/custom.log"], "/x/b.log"), [
    "--enable-logging=stderr",
    "--log-file=/custom.log",
  ]);
  assert.deepEqual(withBrowserLogArgs(["--no-sandbox"], "/x/b.log", { ignoreDefaultArgs: true }), [
    "--no-sandbox",
  ]);
});

test("createBrowserIsolation handles non-snap env isolation, snap wrapper creation, and idempotent cleanup", () => {
  const base = mkTmp();
  const nonSnap = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: base, isSnap: false });
  assert.equal(nonSnap.isSnap, false);
  assert.equal(nonSnap.wrapperPath, null);
  for (const k of ["home", "data", "config", "cache"]) {
    assert.ok(fs.statSync(nonSnap.subdirs[k]).isDirectory());
  }
  const applied = nonSnap.applyOptions({ args: ["--no-sandbox"], env: { CUSTOM: "1", HOME: "/keep/me" } });
  assert.equal(applied.executablePath, undefined);
  assert.equal(applied.env.CUSTOM, "1");
  assert.equal(applied.env.HOME, "/keep/me");
  assert.equal(applied.env.XDG_DATA_HOME, nonSnap.subdirs.data);
  assert.equal(applied.env.XDG_CONFIG_HOME, nonSnap.subdirs.config);
  assert.equal(applied.env.XDG_CACHE_HOME, nonSnap.subdirs.cache);
  assert.equal(applied.env.PATH, undefined, "caller-supplied env object is not polluted with process.env");
  assert.ok(applied.args.includes(`--log-file=${nonSnap.logFile}`));
  nonSnap.cleanup();
  assert.equal(fs.existsSync(nonSnap.isoDir), false);
  nonSnap.cleanup(); // idempotent

  const snap = createBrowserIsolation({ exe: "/snap/bin/chromium", baseDir: base, isSnap: true, readHead: () => "" });
  assert.equal(snap.isSnap, true);
  assert.ok(snap.wrapperPath && fs.existsSync(snap.wrapperPath));
  assert.equal(fs.statSync(snap.wrapperPath).mode & 0o111, 0o100);
  const snapOpts = snap.applyOptions({ executablePath: "/snap/bin/chromium", args: [] });
  assert.equal(snapOpts.executablePath, snap.wrapperPath);
  assert.ok(snapOpts.args.includes("--enable-logging"));
  assert.ok(snapOpts.args.includes(`--log-file=${snap.logFile}`));
  snap.cleanup();
  assert.equal(fs.existsSync(snap.isoDir), false);
});

test("createBrowserIsolation never places snap isoDir under hidden VS_TEST_TMPDIR even after TMPDIR is already snap-safe", () => {
  const fakeHome = mkTmp("vs-snap-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const fakeRunDir = path.join(fakeCommon, "vs-pw-existing");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  const visibleTmp = path.join(fakeHome, "work", "tmp");
  fs.mkdirSync(fakeRunDir, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });
  fs.mkdirSync(visibleTmp, { recursive: true });

  // 1. After applySnapSafeTmpdir sets TMPDIR under snap common run dir, VS_TEST_TMPDIR under ~/.cache must be ignored.
  const isoAfterTmpdir = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { VS_TEST_TMPDIR: hiddenCache, TMPDIR: fakeRunDir },
    readHead: () => "",
  });
  try {
    assert.ok(
      isoAfterTmpdir.isoDir.startsWith(fakeRunDir + path.sep),
      `expected isoDir under ${fakeRunDir}, got ${isoAfterTmpdir.isoDir}`,
    );
    assert.ok(!isoAfterTmpdir.isoDir.startsWith(hiddenCache), "must not land under hidden VS_TEST_TMPDIR");
  } finally {
    isoAfterTmpdir.cleanup();
  }

  // 2. When TMPDIR is hidden/not under snap common, isoDir moves into a vs-pw-* run dir under snap common.
  const isoFromHidden = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { VS_TEST_TMPDIR: hiddenCache, TMPDIR: hiddenCache },
    readHead: () => "",
  });
  try {
    const rel = path.relative(fakeCommon, isoFromHidden.isoDir);
    assert.ok(rel.startsWith("vs-pw-"), `expected isoDir under ${fakeCommon}/vs-pw-*, got ${isoFromHidden.isoDir}`);
    assert.ok(!isoFromHidden.isoDir.startsWith(hiddenCache), "must not land under hidden VS_TEST_TMPDIR");
  } finally {
    isoFromHidden.cleanup();
  }

  // 3. When snap common is unavailable and TMPDIR is visible, pick visible TMPDIR over hidden VS_TEST_TMPDIR.
  const isoNoCommon = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: null,
    env: { VS_TEST_TMPDIR: hiddenCache, TMPDIR: visibleTmp },
    readHead: () => "",
  });
  try {
    assert.ok(
      isoNoCommon.isoDir.startsWith(visibleTmp + path.sep),
      `expected isoDir under ${visibleTmp}, got ${isoNoCommon.isoDir}`,
    );
    assert.ok(!isoNoCommon.isoDir.startsWith(hiddenCache), "must not land under hidden VS_TEST_TMPDIR");
  } finally {
    isoNoCommon.cleanup();
  }

  // 4. Non-snap Linux keeps using VS_TEST_TMPDIR.
  const isoNonSnap = createBrowserIsolation({
    exe: "/usr/bin/google-chrome",
    isSnap: false,
    platform: "linux",
    home: fakeHome,
    env: { VS_TEST_TMPDIR: hiddenCache, TMPDIR: visibleTmp },
  });
  try {
    assert.ok(
      isoNonSnap.isoDir.startsWith(hiddenCache + path.sep),
      `expected non-snap isoDir under ${hiddenCache}, got ${isoNonSnap.isoDir}`,
    );
  } finally {
    isoNonSnap.cleanup();
  }
});

test("formatBrowserCrashLog and persistBrowserCrashLog combine tails, skip <launching>, and bound size", () => {
  const base = mkTmp();
  const logFile = path.join(base, "browser.log");
  const lines = Array.from({ length: 60 }, (_, i) => `line-${i}`);
  lines.push("[1:1:FATAL:nss_util.cc(146)] nss_error=-8023");
  fs.writeFileSync(logFile, lines.join("\n"));
  const formatted = formatBrowserCrashLog({
    logFile,
    recentLogs: ["<launching> /snap/bin/chromium --huge-flags", "<launched> pid=42", "[pid=42][err] boom"],
    maxLines: 5,
    maxBytes: 256,
  });
  assert.ok(formatted.includes("-- chromium log --"));
  assert.ok(formatted.includes("nss_error=-8023"));
  assert.ok(!formatted.includes("line-0\n"));
  assert.ok(formatted.includes("-- playwright browser stderr --"));
  assert.ok(!formatted.includes("<launching>"));
  assert.ok(formatted.includes("[pid=42][err] boom"));

  const saved = persistBrowserCrashLog(formatted, { dir: base, pid: 99, now: 1234 });
  assert.ok(saved && saved.startsWith(base) && fs.existsSync(saved));
  assert.ok(fs.readFileSync(saved, "utf8").includes("nss_error=-8023"));
  assert.equal(formatBrowserCrashLog({ logFile: path.join(base, "missing.log"), recentLogs: [] }), "");
  assert.equal(persistBrowserCrashLog("", { dir: base }), null);
});

test("isBrowserClosedError recognizes Playwright browser-death errors only", () => {
  assert.equal(isBrowserClosedError(new Error("page.waitForTimeout: Target page, context or browser has been closed")), true);
  assert.equal(isBrowserClosedError(new Error("Target crashed")), true);
  assert.equal(isBrowserClosedError(new Error("AssertionError: expected 1 to equal 2")), false);
});

test("withDefaultBrowserExecutable isolates launches, cleans up on close, and surfaces crash logs on disconnect/failure", async () => {
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const isoRoot = mkTmp("vs-iso-root-");
  process.env.VS_TEST_TMPDIR = isoRoot;
  try {
    const made = [];
    const seen = [];
    const makeFakeBrowser = (logText = "") => {
      const b = new EventEmitter();
      b.connected = true;
      b.isConnected = () => b.connected;
      b.close = async () => { b.connected = false; b.emit("disconnected"); };
      b.newContext = async () => {
        if (!b.connected) throw new Error("Target page, context or browser has been closed");
        return { browser: () => b };
      };
      b._connection = {
        toImpl: () => ({ options: { browserLogsCollector: { recentLogs: () => ["[pid=1][err] fatal stderr"] } } }),
      };
      b._seedLog = (opts) => {
        const flag = opts.args?.find((a) => String(a).startsWith("--log-file="));
        if (flag && logText) fs.writeFileSync(flag.slice("--log-file=".length), logText);
        return flag ? path.dirname(flag.slice("--log-file=".length)) : null;
      };
      made.push(b);
      return b;
    };
    const mod = {
      chromium: {
        launch: async (opts) => {
          seen.push(opts);
          if (opts.args?.includes("--fail-launch")) {
            const flag = opts.args.find((a) => String(a).startsWith("--log-file="));
            fs.writeFileSync(flag.slice("--log-file=".length), "FATAL launch boom\n");
            throw new Error("launch failed");
          }
          const b = makeFakeBrowser("FATAL:nss_util.cc(146) nss_error=-8023\n");
          b._isoDir = b._seedLog(opts);
          return b;
        },
        launchPersistentContext: async (_dir, opts) => {
          const ctx = new EventEmitter();
          ctx._isoDir = path.dirname(opts.args.find((a) => a.startsWith("--log-file=")).slice("--log-file=".length));
          return ctx;
        },
        launchServer: async (opts) => {
          const srv = new EventEmitter();
          srv._isoDir = path.dirname(opts.args.find((a) => a.startsWith("--log-file=")).slice("--log-file=".length));
          return srv;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, { exe: "/usr/bin/google-chrome", applyTmpdir: () => {}, isolateBrowser: true });

    // 1. Launch failure attaches log tail and cleans up isoDir.
    await assert.rejects(
      () => wrapped.chromium.launch({ args: ["--fail-launch"] }),
      /launch failed[\s\S]*FATAL launch boom/,
    );
    assert.deepEqual(fs.readdirSync(isoRoot).filter((n) => n.startsWith("vs-b-")), []);

    // 2. Normal close removes isoDir and emits no crash warning.
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      const b0 = await wrapped.chromium.launch({ headless: true, args: ["--no-sandbox"] });
      const raw0 = made.at(-1);
      assert.ok(raw0._isoDir && fs.existsSync(raw0._isoDir));
      await b0.close();
      assert.equal(fs.existsSync(raw0._isoDir), false);
      assert.equal(warns.length, 0);

      // 3. Unexpected disconnect surfaces log tail, saves log file, removes old isoDir, and relaunches into a new isoDir.
      const b1 = await wrapped.chromium.launch({ headless: true, args: ["--no-sandbox"] });
      const raw1 = made.at(-1);
      const oldIso = raw1._isoDir;
      assert.ok(fs.existsSync(oldIso));
      raw1.connected = false;
      raw1.emit("disconnected");
      assert.equal(fs.existsSync(oldIso), false);
      assert.ok(warns.some((w) => w.includes("nss_error=-8023") && w.includes("fatal stderr") && w.includes("log:")));

      await b1.newContext();
      const raw2 = made.at(-1);
      assert.notEqual(raw2._isoDir, oldIso);
      assert.ok(fs.existsSync(raw2._isoDir));
      await closeBrowser(b1);
      assert.equal(fs.existsSync(raw2._isoDir), false);
    } finally {
      console.warn = origWarn;
    }

    // 4. launchPersistentContext and launchServer clean up isoDir on "close".
    const pctx = await wrapped.chromium.launchPersistentContext(path.join(isoRoot, "prof"), { args: [] });
    assert.ok(fs.existsSync(pctx._isoDir));
    pctx.emit("close");
    assert.equal(fs.existsSync(pctx._isoDir), false);

    const srv = await wrapped.chromium.launchServer({ args: [] });
    assert.ok(fs.existsSync(srv._isoDir));
    srv.emit("close");
    assert.equal(fs.existsSync(srv._isoDir), false);

    // 5. withBrowserSession appends captured crash log on "Target page, context or browser has been closed" error.
    await assert.rejects(
      () => withBrowserSession({ chromium: wrapped.chromium, exe: "/usr/bin/google-chrome", ensure: null, serve: null }, async () => {
        throw new Error("page.waitForTimeout: Target page, context or browser has been closed");
      }),
      /Target page, context or browser has been closed[\s\S]*nss_error=-8023/,
    );
  } finally {
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});
