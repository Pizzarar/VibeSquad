import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, test } from "node:test";
import {
  BOUND_DIR_SUFFIX_LEN,
  captureDirIdentity,
  createBoundDir,
  createSnapStageDir,
  ensureSnapCommonDir,
  isOtherSnapCommonTmpdir,
  isSnapBrowser,
  isSnapVisibleTmpdir,
  isValidSnapName,
  removeBoundDir,
  resolveSnapLaunch,
  resolveSnapNameFromBinary,
  SNAP_COMMON_MAX_LEN,
  SNAP_OWNER_PID_FILE,
  SNAP_RUN_PREFIX,
  snapCommonDir,
  sweepStaleSnapRunDirs,
} from "../runner/browser-env.mjs";
import {
  applySnapSafeTmpdir,
  BROWSER_LOG_TAIL_BYTES,
  buildSnapIsolationWrapper,
  closeBrowser,
  createBrowserIsolation,
  formatBrowserCrashLog,
  isBrowserClosedError,
  isRealSnapChromium,
  persistBrowserCrashLog,
  resolveSnapName,
  SNAP_RUN_MAX_AGE_MS,
  snapRunDir,
  snapSafeTmpdir,
  withBrowserLogArgs,
  withBrowserSession,
  withDefaultBrowserExecutable,
} from "../scripts/ui-overlap/env.mjs";

const initialTmpdir = process.env.TMPDIR;
const initialVsTestTmpdir = process.env.VS_TEST_TMPDIR;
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
  // A snap launch can move TMPDIR into a fixture that cleanup just removed.
  assert.equal(process.env.TMPDIR, initialTmpdir, "test must restore TMPDIR");
  assert.equal(process.env.VS_TEST_TMPDIR, initialVsTestTmpdir, "test must restore VS_TEST_TMPDIR");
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
  const applied = nonSnap.applyOptions({ args: ["--no-sandbox"], env: { CUSTOM: "1", HOME: "/keep/me", XDG_DATA_HOME: "/keep/data" } });
  assert.equal(applied.executablePath, undefined);
  assert.equal(applied.env.CUSTOM, "1");
  assert.equal(applied.env.HOME, nonSnap.subdirs.home);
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
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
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

test("M1: snap isoDir reuse rejects regular files, broken symlinks, and symlinks escaping common or into hidden dirs", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-m1-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  const hiddenInCommon = path.join(fakeCommon, ".hidden");
  const outsideDir = mkTmp("vs-m1-outside-");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });
  fs.mkdirSync(hiddenInCommon, { recursive: true });

  const regFile = path.join(fakeCommon, "vs-pw-file");
  fs.writeFileSync(regFile, "not a dir");
  const linkOutside = path.join(fakeCommon, "vs-pw-link-out");
  fs.symlinkSync(outsideDir, linkOutside);
  const linkHidden = path.join(fakeCommon, "vs-pw-link-hidden");
  fs.symlinkSync(hiddenCache, linkHidden);
  const linkHiddenInCommon = path.join(fakeCommon, "vs-pw-link-dot");
  fs.symlinkSync(hiddenInCommon, linkHiddenInCommon);
  const linkBroken = path.join(fakeCommon, "vs-pw-broken");
  fs.symlinkSync(path.join(fakeCommon, "does-not-exist"), linkBroken);
  const realTargetInCommon = path.join(fakeCommon, "vs-pw-real-target");
  fs.mkdirSync(realTargetInCommon, { recursive: true });
  const outerLinkIntoCommon = path.join(outsideDir, "vs-pw-outer-link");
  fs.symlinkSync(realTargetInCommon, outerLinkIntoCommon);

  const rejected = [regFile, linkOutside, linkHidden, linkHiddenInCommon, linkBroken, outerLinkIntoCommon];
  for (const badTmp of rejected) {
    const iso = createBrowserIsolation({
      exe: "/snap/bin/chromium",
      isSnap: true,
      platform: "linux",
      home: fakeHome,
      snapCommon: fakeCommon,
      env: { TMPDIR: badTmp, VS_TEST_TMPDIR: hiddenCache },
      readHead: () => "",
    });
    assert.ok(iso, `expected snap isoDir under ${fakeCommon} when TMPDIR=${badTmp}`);
    try {
      const rel = path.relative(fakeCommon, iso.isoDir);
      assert.ok(rel.startsWith("vs-pw-"), `expected fresh vs-pw-* under ${fakeCommon} for ${badTmp}, got ${iso.isoDir}`);
      assert.ok(!iso.isoDir.startsWith(outsideDir + path.sep), `must not follow symlink outside common: ${iso.isoDir}`);
      assert.ok(!iso.isoDir.startsWith(hiddenCache + path.sep), `must not follow symlink into hidden cache: ${iso.isoDir}`);
      assert.ok(!iso.isoDir.startsWith(hiddenInCommon + path.sep), `must not follow symlink into hidden subdir: ${iso.isoDir}`);
      assert.ok(!iso.isoDir.startsWith(realTargetInCommon + path.sep), `must not reuse outer symlink pointing into common: ${iso.isoDir}`);
    } finally {
      iso.cleanup();
    }
  }

  // Symlinked snapCommon pointing outside home must be rejected (no non-hidden home fallback -> null).
  const linkCommonTarget = mkTmp("vs-m1-linkcommon-target-");
  const linkHome = mkTmp("vs-m1-linkhome-");
  const linkCommonParent = path.join(linkHome, "snap", "chromium");
  fs.mkdirSync(linkCommonParent, { recursive: true });
  const linkCommon = path.join(linkCommonParent, "common");
  fs.symlinkSync(linkCommonTarget, linkCommon);
  assert.equal(
    createBrowserIsolation({
      exe: "/snap/bin/chromium",
      isSnap: true,
      platform: "linux",
      home: linkHome,
      snapCommon: linkCommon,
      env: { TMPDIR: "/tmp", VS_TEST_TMPDIR: hiddenCache },
      readHead: () => "",
    }),
    null,
  );
  assert.deepEqual(fs.readdirSync(linkCommonTarget), []);
});

test("M1: cachedSnapRunDir is discarded if replaced by a regular file or symlink outside snap common", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-m1-cache-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  const outsideDir = mkTmp("vs-m1-cache-out-");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });

  const first = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: hiddenCache },
    readHead: () => "",
  });
  assert.ok(first);
  const firstRunDir = path.dirname(first.isoDir);
  first.cleanup();

  // Replace cachedSnapRunDir with a symlink escaping snap common.
  fs.rmSync(firstRunDir, { recursive: true, force: true });
  fs.symlinkSync(outsideDir, firstRunDir);
  const second = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: hiddenCache },
    readHead: () => "",
  });
  assert.ok(second);
  const secondRunDir = path.dirname(second.isoDir);
  assert.notEqual(secondRunDir, firstRunDir);
  assert.ok(fs.realpathSync(secondRunDir).startsWith(fs.realpathSync(fakeCommon) + path.sep));
  second.cleanup();

  // Replace cachedSnapRunDir with a regular file.
  fs.rmSync(secondRunDir, { recursive: true, force: true });
  fs.writeFileSync(secondRunDir, "regular file");
  const third = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: hiddenCache },
    readHead: () => "",
  });
  assert.ok(third);
  assert.notEqual(path.dirname(third.isoDir), secondRunDir);
  assert.ok(fs.realpathSync(path.dirname(third.isoDir)).startsWith(fs.realpathSync(fakeCommon) + path.sep));
  third.cleanup();
});

test("M2: snap Chromium never falls back to host /tmp when snapCommon is unavailable", { skip: process.platform !== "linux" }, async () => {
  const fakeHome = mkTmp("vs-m2-home-");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  const outsideDir = mkTmp("vs-m2-outside-");
  const linkToTmp = path.join(fakeHome, "tmp-link");
  fs.mkdirSync(hiddenCache, { recursive: true });
  fs.symlinkSync("/tmp", linkToTmp);

  // /tmp, hidden cache, outside dir, and symlink inside home -> /tmp all return null (no wrapper created).
  for (const env of [
    { TMPDIR: "/tmp", VS_TEST_TMPDIR: hiddenCache },
    { TMPDIR: hiddenCache, VS_TEST_TMPDIR: hiddenCache },
    { TMPDIR: outsideDir, VS_TEST_TMPDIR: outsideDir },
    { TMPDIR: linkToTmp, VS_TEST_TMPDIR: hiddenCache },
    {},
  ]) {
    const iso = createBrowserIsolation({
      exe: "/snap/bin/chromium",
      isSnap: true,
      platform: "linux",
      home: fakeHome,
      snapCommon: null,
      env,
      readHead: () => "",
    });
    assert.equal(iso, null, `expected null isolation when snapCommon=null and env=${JSON.stringify(env)}`);
  }

  // withDefaultBrowserExecutable fails closed when createIsolation returns null (never launches unisolated).
  let launchCalled = false;
  let persistentCalled = false;
  let serverCalled = false;
  const mod = {
    chromium: {
      launch: async () => { launchCalled = true; throw new Error("should not be called"); },
      launchPersistentContext: async () => { persistentCalled = true; throw new Error("should not be called"); },
      launchServer: async () => { serverCalled = true; throw new Error("should not be called"); },
    },
  };
  const wrapped = withDefaultBrowserExecutable(mod, {
    exe: "/snap/bin/chromium",
    applyTmpdir: () => {},
    isolateBrowser: true,
    createIsolation: () => null,
  });
  await assert.rejects(
    () => wrapped.chromium.launch({ args: ["--no-sandbox"] }),
    /Refusing unisolated browser launch.*no snap-visible isolation directory/i,
  );
  await assert.rejects(
    () => wrapped.chromium.launchPersistentContext("", { args: ["--no-sandbox"] }),
    /Refusing unisolated browser launch.*no snap-visible isolation directory/i,
  );
  await assert.rejects(
    () => wrapped.chromium.launchServer({ args: ["--no-sandbox"] }),
    /Refusing unisolated browser launch.*no snap-visible isolation directory/i,
  );
  assert.equal(launchCalled, false);
  assert.equal(persistentCalled, false);
  assert.equal(serverCalled, false);
});

test("M3: detects browser-shim/chromium and browser-shim/chromium-browser by their real target binary", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-m3-shim-");
  const realBin = path.join(root, "real-bin");
  const elfBin = path.join(root, "elf-bin");
  fs.mkdirSync(realBin, { recursive: true });
  fs.mkdirSync(elfBin, { recursive: true });

  const snapWrapper = path.join(realBin, "chromium-browser");
  fs.writeFileSync(snapWrapper, "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const fakeChrome = path.join(elfBin, "google-chrome");
  fs.writeFileSync(fakeChrome, "\x7fELF", { mode: 0o755 });

  const shimDir = path.resolve(import.meta.dirname, "..", "runner", "browser-shim");
  const shimChromium = path.join(shimDir, "chromium");
  const shimChromiumBrowser = path.join(shimDir, "chromium-browser");
  const existsSnap = (p) =>
    p === shimChromium ||
    p === shimChromiumBrowser ||
    p === snapWrapper ||
    p === "/usr/bin/snap" ||
    p === "/snap/chromium/current/bin/chromium.launcher";

  // Both shims resolve to real snap chromium when snap chromium is on PATH.
  assert.equal(
    isRealSnapChromium(shimChromium, { platform: "linux", env: { PATH: realBin }, exists: existsSnap }),
    true,
  );
  assert.equal(
    isRealSnapChromium(shimChromiumBrowser, { platform: "linux", env: { PATH: realBin }, exists: existsSnap }),
    true,
  );
  assert.equal(resolveSnapName(shimChromium, { platform: "linux", env: { PATH: realBin } }), "chromium");

  // When only non-snap google-chrome is present, neither shim is misclassified as snap
  // (even though browser-shim/chromium-browser contains the literal grep string '/snap/bin/').
  assert.equal(
    isRealSnapChromium(shimChromium, {
      platform: "linux",
      env: { PATH: elfBin },
      exists: (p) => p === shimChromium || p === fakeChrome || p === "/usr/bin/snap" || p === "/snap/chromium/current/bin/chromium.launcher",
    }),
    false,
  );
  assert.equal(
    isRealSnapChromium(shimChromiumBrowser, {
      platform: "linux",
      env: { PATH: elfBin },
      exists: (p) => p === shimChromiumBrowser || p === fakeChrome || p === "/usr/bin/snap" || p === "/snap/chromium/current/bin/chromium.launcher",
    }),
    false,
  );
});

test("M3: snap isolation rewrites hidden userDataDir and --user-data-dir args into isoDir/profile", { skip: process.platform !== "linux" }, async () => {
  const fakeHome = mkTmp("vs-m3-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenProf = path.join(fakeHome, ".cache", "pw-prof");
  const hiddenProf2 = path.join(fakeHome, ".vibesquad", "pw-prof-2");
  const visibleProf = path.join(fakeHome, "visible-prof");
  const linkToHidden = path.join(fakeHome, "link-prof");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenProf, { recursive: true });
  fs.mkdirSync(visibleProf, { recursive: true });
  fs.symlinkSync(hiddenProf, linkToHidden);

  const iso = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: "/tmp" },
    readHead: () => "",
  });
  assert.ok(iso);
  try {
    const expectedProfile = path.join(iso.isoDir, "profile");
    assert.equal(iso.resolveUserDataDir(hiddenProf), expectedProfile);
    assert.equal(iso.resolveUserDataDir(linkToHidden), expectedProfile);
    assert.equal(iso.resolveUserDataDir(visibleProf), visibleProf);
    assert.ok(fs.statSync(expectedProfile).isDirectory());

    const opts = iso.applyOptions({
      ignoreDefaultArgs: true,
      args: [
        `--user-data-dir=${hiddenProf}`,
        "--user-data-dir", hiddenProf2,
        `--user-data-dir=${linkToHidden}`,
        `--user-data-dir=${visibleProf}`,
        "--",
        `--user-data-dir=${hiddenProf}`,
      ],
    });
    assert.deepEqual(opts.args, [
      `--user-data-dir=${expectedProfile}`,
      "--user-data-dir", expectedProfile,
      `--user-data-dir=${expectedProfile}`,
      `--user-data-dir=${visibleProf}`,
      "--",
      `--user-data-dir=${hiddenProf}`,
    ]);
  } finally {
    iso.cleanup();
  }

  // Non-snap leaves hidden userDataDir and --user-data-dir untouched.
  const nonSnap = createBrowserIsolation({
    exe: "/usr/bin/google-chrome",
    baseDir: mkTmp("vs-m3-nonsnap-"),
    isSnap: false,
    platform: "linux",
    home: fakeHome,
  });
  try {
    assert.equal(nonSnap.resolveUserDataDir(hiddenProf), hiddenProf);
    const opts = nonSnap.applyOptions({ args: [`--user-data-dir=${hiddenProf}`] });
    assert.ok(opts.args.includes(`--user-data-dir=${hiddenProf}`));
  } finally {
    nonSnap.cleanup();
  }

  // withDefaultBrowserExecutable rewrites launchPersistentContext's userDataDir and args, and cleans up on close.
  let seenDir = null;
  let seenArgs = null;
  let createdIsoDir = null;
  const mod = {
    chromium: {
      launch: async () => { throw new Error("unused"); },
      launchPersistentContext: async (userDataDir, opts) => {
        seenDir = userDataDir;
        seenArgs = opts.args;
        const ctx = new EventEmitter();
        return ctx;
      },
    },
  };
  const wrapped = withDefaultBrowserExecutable(mod, {
    exe: "/snap/bin/chromium",
    applyTmpdir: () => {},
    isolateBrowser: true,
    createIsolation: (args) => {
      const created = createBrowserIsolation({
        ...args,
        isSnap: true,
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        env: { TMPDIR: "/tmp" },
        readHead: () => "",
      });
      createdIsoDir = created.isoDir;
      return created;
    },
  });
  const prevTmpdir = process.env.TMPDIR;
  try {
    // Force Node's TMPDIR to need snap staging regardless of the shell's temp root.
    process.env.TMPDIR = path.dirname(hiddenProf);
    const ctx = await wrapped.chromium.launchPersistentContext(hiddenProf, {
      args: [`--user-data-dir=${hiddenProf2}`],
    });
    const expectedProfile = path.join(createdIsoDir, "profile");
    assert.equal(process.env.TMPDIR, path.dirname(createdIsoDir), "launch must stage Node's TMPDIR");
    assert.equal(seenDir, expectedProfile);
    assert.ok(seenArgs.includes(`--user-data-dir=${expectedProfile}`));
    assert.ok(fs.existsSync(createdIsoDir));
    ctx.emit("close");
    assert.equal(fs.existsSync(createdIsoDir), false);
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  }
});

test("H1: applySnapSafeTmpdir resolves browser-shim/chromium and browser-shim/chromium-browser by their real target binary", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-h1-shim-");
  const fakeHome = path.join(root, "home");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  const realSnapBin = path.join(root, "snap-bin");
  const realElfBin = path.join(root, "elf-bin");
  fs.mkdirSync(hiddenCache, { recursive: true });
  fs.mkdirSync(realSnapBin, { recursive: true });
  fs.mkdirSync(realElfBin, { recursive: true });

  const snapWrapper = path.join(realSnapBin, "chromium-browser");
  fs.writeFileSync(snapWrapper, "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const fakeChrome = path.join(realElfBin, "google-chrome");
  fs.writeFileSync(fakeChrome, "\x7fELF", { mode: 0o755 });

  const shimDir = path.resolve(import.meta.dirname, "..", "runner", "browser-shim");
  const shimChromium = path.join(shimDir, "chromium");
  const shimChromiumBrowser = path.join(shimDir, "chromium-browser");

  // 1. browser-shim/chromium backed by snap chromium redirects hidden TMPDIR even though shim file lacks '/snap/bin/'.
  const snapTargetEnv = { TMPDIR: hiddenCache };
  const redirected = applySnapSafeTmpdir(shimChromium, {
    platform: "linux",
    home: fakeHome,
    env: { PATH: realSnapBin, TMPDIR: hiddenCache },
    targetEnv: snapTargetEnv,
    exists: (p) => p === shimChromium || p === snapWrapper,
  });
  assert.ok(redirected, "expected browser-shim/chromium backed by snap to redirect hidden TMPDIR");
  assert.equal(snapTargetEnv.TMPDIR, redirected);
  assert.notEqual(redirected, hiddenCache);

  // 2. browser-shim/chromium-browser backed by snap chromium also redirects hidden TMPDIR.
  const snapBrowserTargetEnv = { TMPDIR: hiddenCache };
  const redirectedBrowser = applySnapSafeTmpdir(shimChromiumBrowser, {
    platform: "linux",
    home: fakeHome,
    env: { PATH: realSnapBin, TMPDIR: hiddenCache },
    targetEnv: snapBrowserTargetEnv,
    exists: (p) => p === shimChromiumBrowser || p === snapWrapper,
  });
  assert.ok(redirectedBrowser, "expected browser-shim/chromium-browser backed by snap to redirect hidden TMPDIR");
  assert.equal(snapBrowserTargetEnv.TMPDIR, redirectedBrowser);

  // 3. Neither shim redirects TMPDIR when backed by non-snap google-chrome (even though chromium-browser mentions '/snap/bin/').
  for (const shim of [shimChromium, shimChromiumBrowser]) {
    const elfTargetEnv = { TMPDIR: hiddenCache };
    const result = applySnapSafeTmpdir(shim, {
      platform: "linux",
      home: fakeHome,
      env: { PATH: realElfBin, TMPDIR: hiddenCache },
      targetEnv: elfTargetEnv,
      exists: (p) => p === shim || p === fakeChrome,
    });
    assert.equal(result, null, `expected non-snap target behind ${path.basename(shim)} to keep TMPDIR`);
    assert.equal(elfTargetEnv.TMPDIR, hiddenCache);
  }

  // 4. Non-existent shim returns null and leaves TMPDIR untouched.
  const missingTargetEnv = { TMPDIR: hiddenCache };
  const missingRes = applySnapSafeTmpdir(shimChromium, {
    platform: "linux",
    home: fakeHome,
    env: { PATH: realSnapBin, TMPDIR: hiddenCache },
    targetEnv: missingTargetEnv,
    exists: (p) => p === snapWrapper,
  });
  assert.equal(missingRes, null);
  assert.equal(missingTargetEnv.TMPDIR, hiddenCache);
});

test("M2: snap isolation rewrites non-existent profile leaves under symlinks to hidden dirs", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-m2-leaf-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenCache = path.join(fakeHome, ".cache");
  const hiddenFile = path.join(hiddenCache, "some-file");
  const visibleDir = path.join(fakeHome, "visible-base");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });
  fs.writeFileSync(hiddenFile, "not a dir");
  fs.mkdirSync(visibleDir, { recursive: true });

  const linkHidden = path.join(fakeHome, "profile-link");
  fs.symlinkSync(hiddenCache, linkHidden);
  const linkHiddenFile = path.join(fakeHome, "file-link");
  fs.symlinkSync(hiddenFile, linkHiddenFile);
  const linkBrokenHidden = path.join(fakeHome, "broken-link");
  fs.symlinkSync(path.join(hiddenCache, "does-not-exist"), linkBrokenHidden);
  const linkVisible = path.join(fakeHome, "visible-link");
  fs.symlinkSync(visibleDir, linkVisible);

  const iso = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: "/tmp" },
    readHead: () => "",
  });
  assert.ok(iso);
  try {
    const expectedProfile = path.join(iso.isoDir, "profile");
    const newLeaf = path.join(linkHidden, "new-profile");
    const nestedLeaf = path.join(linkHidden, "a", "b", "c");
    const fileChild = path.join(linkHiddenFile, "child");
    const brokenLeaf = path.join(linkBrokenHidden, "new-profile");
    const visibleLeaf = path.join(linkVisible, "new-profile");

    assert.equal(iso.resolveUserDataDir(newLeaf), expectedProfile);
    assert.equal(iso.resolveUserDataDir(nestedLeaf), expectedProfile);
    assert.equal(iso.resolveUserDataDir(fileChild), expectedProfile);
    assert.equal(iso.resolveUserDataDir(brokenLeaf), expectedProfile);
    assert.equal(iso.resolveUserDataDir(visibleLeaf), visibleLeaf);

    const opts = iso.applyOptions({
      ignoreDefaultArgs: true,
      args: [
        `--user-data-dir=${newLeaf}`,
        "--user-data-dir", nestedLeaf,
        `--user-data-dir=${brokenLeaf}`,
        `--user-data-dir=${visibleLeaf}`,
      ],
    });
    assert.deepEqual(opts.args, [
      `--user-data-dir=${expectedProfile}`,
      "--user-data-dir", expectedProfile,
      `--user-data-dir=${expectedProfile}`,
      `--user-data-dir=${visibleLeaf}`,
    ]);
  } finally {
    iso.cleanup();
  }
});

test("M3/M1/L1: launchPersistentContext and launchServer capture real Playwright-shaped stderr before deleting isoDir, and stay quiet on close/kill/asyncDispose", async () => {
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const isoRoot = mkTmp("vs-m3-crash-");
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
    const seedLog = (opts, text) => {
      const flag = opts.args?.find((a) => String(a).startsWith("--log-file="));
      const logFile = flag.slice("--log-file=".length);
      if (text) fs.writeFileSync(logFile, text);
      return path.dirname(logFile);
    };
    const mod = {
      chromium: {
        launch: async () => { throw new Error("unused"); },
        launchPersistentContext: async (_dir, opts) => {
          // Real Playwright BrowserContext does NOT expose browserLogsCollector on its own impl;
          // it exposes context.browser(), whose _connection.toImpl(owner) holds options.browserLogsCollector.
          // Real Playwright also disposes the dispatcher before emitting "close".
          const isCrash = opts.args.includes("--crash");
          let disposed = false;
          const collector = { recentLogs: () => (isCrash ? ["[pid=2][err] persistent stderr"] : []) };
          const ownerBrowser = {
            _connection: {
              toImpl: (b) => !disposed && b === ownerBrowser
                ? { options: { browserLogsCollector: collector } }
                : undefined,
            },
          };
          const ctx = new EventEmitter();
          ctx._isoDir = seedLog(opts, isCrash ? "FATAL persistent boom\n" : "");
          ctx._disposeDispatcher = () => { disposed = true; };
          ctx.browser = () => ownerBrowser;
          ctx._connection = { toImpl: () => (disposed ? undefined : { _browser: { options: {} } }) };
          ctx.close = async () => { disposed = true; ctx.emit("close"); };
          ctx[Symbol.asyncDispose] = async () => { await ctx.close(); };
          return ctx;
        },
        launchServer: async (opts) => {
          // Real Playwright BrowserServer is a plain EventEmitter (no _connection, no browser())
          // exposing .process() returning the ChildProcess whose .stderr streams Chromium stderr.
          const isCrash = opts.args.includes("--crash");
          const stderr = new PassThrough();
          const srv = new EventEmitter();
          srv._isoDir = seedLog(opts, isCrash ? "FATAL server boom\n" : "");
          srv.process = () => ({ stderr });
          srv.close = async () => { stderr.end(); srv.emit("close"); };
          srv.kill = async () => { stderr.end(); srv.emit("close"); };
          srv[Symbol.asyncDispose] = srv.close;
          return srv;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: "/usr/bin/google-chrome",
      applyTmpdir: () => {},
      isolateBrowser: true,
    });

    // 1. Simulated crash on launchPersistentContext reads stderr via eagerly-captured collector even after dispatcher disposal.
    const crashedCtx = await wrapped.chromium.launchPersistentContext(path.join(isoRoot, "p1"), { args: ["--crash"] });
    assert.ok(fs.existsSync(crashedCtx._isoDir));
    crashedCtx._disposeDispatcher();
    crashedCtx.emit("close");
    assert.equal(fs.existsSync(crashedCtx._isoDir), false);
    const ctxWarn = warns.find((w) => w.includes("FATAL persistent boom"));
    assert.ok(ctxWarn && ctxWarn.includes("persistent stderr"), `expected persistent crash warning, got ${JSON.stringify(warns)}`);
    const ctxSaved = ctxWarn.match(/log: ([^\n)]+)\)/)?.[1];
    assert.ok(ctxSaved && fs.existsSync(ctxSaved));
    assert.ok(fs.readFileSync(ctxSaved, "utf8").includes("FATAL persistent boom"));
    assert.ok(fs.readFileSync(ctxSaved, "utf8").includes("persistent stderr"));

    // 2. Simulated crash on launchServer captures stderr from server.process().stderr (including partial trailing line) and saves crash log.
    warns.length = 0;
    const crashedSrv = await wrapped.chromium.launchServer({ args: ["--crash"] });
    assert.ok(fs.existsSync(crashedSrv._isoDir));
    const srvStderr = crashedSrv.process().stderr;
    srvStderr.write("[pid=3][err] server stderr line 1\n");
    srvStderr.write("[pid=3][err] server trailing partial");
    crashedSrv.emit("close");
    assert.equal(fs.existsSync(crashedSrv._isoDir), false);
    const srvWarn = warns.find((w) => w.includes("FATAL server boom"));
    assert.ok(
      srvWarn && srvWarn.includes("server stderr line 1") && srvWarn.includes("server trailing partial"),
      `expected server crash warning, got ${JSON.stringify(warns)}`,
    );
    const srvSaved = srvWarn.match(/log: ([^\n)]+)\)/)?.[1];
    assert.ok(srvSaved && fs.existsSync(srvSaved));
    assert.ok(fs.readFileSync(srvSaved, "utf8").includes("FATAL server boom"));
    assert.ok(fs.readFileSync(srvSaved, "utf8").includes("server stderr line 1"));

    // 3. Normal close()/kill()/Symbol.asyncDispose() clean up isoDir without emitting crash warnings.
    warns.length = 0;
    const cleanCtx = await wrapped.chromium.launchPersistentContext(path.join(isoRoot, "p2"), { args: ["--crash"] });
    await cleanCtx.close();
    assert.equal(fs.existsSync(cleanCtx._isoDir), false);

    const disposedCtx = await wrapped.chromium.launchPersistentContext(path.join(isoRoot, "p3"), { args: ["--crash"] });
    await disposedCtx[Symbol.asyncDispose]();
    assert.equal(fs.existsSync(disposedCtx._isoDir), false);

    const cleanSrv = await wrapped.chromium.launchServer({ args: ["--crash"] });
    await cleanSrv.close();
    assert.equal(fs.existsSync(cleanSrv._isoDir), false);

    const killedSrv = await wrapped.chromium.launchServer({ args: ["--crash"] });
    await killedSrv.kill();
    assert.equal(fs.existsSync(killedSrv._isoDir), false);

    const disposedSrv = await wrapped.chromium.launchServer({ args: ["--crash"] });
    await disposedSrv[Symbol.asyncDispose]();
    assert.equal(fs.existsSync(disposedSrv._isoDir), false);
    assert.equal(warns.length, 0, `expected no warnings on ordinary teardown, got ${JSON.stringify(warns)}`);
  } finally {
    console.warn = origWarn;
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("H1 (Solid533): explicit executablePath takes precedence over channel and still isolates / fails closed", async () => {
  let launchCalled = false;
  let seenOpts = null;
  let isoRequestedFor = null;
  const mod = {
    chromium: {
      launch: async (opts) => {
        launchCalled = true;
        seenOpts = opts;
        const b = new EventEmitter();
        b.isConnected = () => true;
        b.newContext = async () => ({ browser: () => b });
        b.close = async () => { b.emit("disconnected"); };
        return b;
      },
      launchPersistentContext: async () => { launchCalled = true; throw new Error("should not be called"); },
      launchServer: async () => { launchCalled = true; throw new Error("should not be called"); },
    },
  };

  // 1. Fail closed when explicit snap executablePath is paired with channel and createIsolation returns null.
  const failClosed = withDefaultBrowserExecutable(mod, {
    exe: "/usr/bin/google-chrome",
    applyTmpdir: () => {},
    isolateBrowser: true,
    createIsolation: ({ exe }) => {
      isoRequestedFor = exe;
      return null;
    },
  });
  await assert.rejects(
    () => failClosed.chromium.launch({ executablePath: "/snap/bin/chromium", channel: "chrome", args: ["--no-sandbox"] }),
    /Refusing unisolated browser launch.*\/snap\/bin\/chromium/,
  );
  await assert.rejects(
    () => failClosed.chromium.launchPersistentContext("", { executablePath: "/snap/bin/chromium", channel: "chrome" }),
    /Refusing unisolated browser launch.*\/snap\/bin\/chromium/,
  );
  await assert.rejects(
    () => failClosed.chromium.launchServer({ executablePath: "/snap/bin/chromium", channel: "chrome" }),
    /Refusing unisolated browser launch.*\/snap\/bin\/chromium/,
  );
  assert.equal(isoRequestedFor, "/snap/bin/chromium");
  assert.equal(launchCalled, false);

  // 2. When channel is set WITHOUT executablePath, Playwright channel is preserved AND isolation still applies.
  const isoCalls = [];
  const channelIsoRoot = mkTmp("vs-h1-chan-");
  const channelOnly = withDefaultBrowserExecutable(mod, {
    exe: "/snap/bin/chromium",
    applyTmpdir: () => {},
    isolateBrowser: true,
    createIsolation: (args) => {
      isoCalls.push(args);
      return createBrowserIsolation({ ...args, baseDir: channelIsoRoot, isSnap: false });
    },
  });
  const b = await channelOnly.chromium.launch({ channel: "chrome", args: ["--no-sandbox"] });
  assert.equal(isoCalls.length, 1);
  assert.equal(isoCalls[0].exe, undefined);
  assert.equal(launchCalled, true);
  assert.equal(seenOpts.executablePath, undefined);
  assert.equal(seenOpts.channel, "chrome");
  assert.ok(seenOpts.env.HOME.startsWith(channelIsoRoot + path.sep));
  await b.close();

  // 3. Empty string executablePath behaves as unset (channel still wins, isolation still applies).
  launchCalled = false;
  isoCalls.length = 0;
  const b2 = await channelOnly.chromium.launch({ executablePath: "", channel: "chrome", args: ["--no-sandbox"] });
  assert.equal(isoCalls.length, 1);
  assert.equal(isoCalls[0].exe, undefined);
  assert.equal(launchCalled, true);
  assert.equal(seenOpts.channel, "chrome");
  assert.equal(seenOpts.executablePath, "");
  assert.ok(seenOpts.env.HOME.startsWith(channelIsoRoot + path.sep));
  await b2.close();
});

test("H2 (Solid533): applySnapSafeTmpdir refuses to sweep or mkdir when snap common is a symlink outside home or hidden", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-h2-tmpdir-");
  const fakeHome = path.join(root, "home");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  const hiddenCommonTarget = path.join(fakeHome, ".cache", "hidden-common");
  const outsideDir = mkTmp("vs-h2-outside-");
  fs.mkdirSync(hiddenCache, { recursive: true });
  fs.mkdirSync(hiddenCommonTarget, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, "snap", "chromium"), { recursive: true });

  // Place a stale vs-pw-* dir in both targets to prove applySnapSafeTmpdir never sweeps them.
  const old = new Date(Date.now() - SNAP_RUN_MAX_AGE_MS - 60_000);
  const outsideStale = path.join(outsideDir, "vs-pw-stale-out");
  const hiddenStale = path.join(hiddenCommonTarget, "vs-pw-stale-hidden");
  fs.mkdirSync(outsideStale);
  fs.mkdirSync(hiddenStale);
  fs.utimesSync(outsideStale, old, old);
  fs.utimesSync(hiddenStale, old, old);

  const linkCommon = path.join(fakeHome, "snap", "chromium", "common");

  // 1. Symlink pointing outside home: rejected as snapCommon (falls back to /tmp for hidden TMPDIR), neither sweeps nor creates dirs.
  fs.symlinkSync(outsideDir, linkCommon);
  const outEnv = { TMPDIR: hiddenCache };
  const outRes = applySnapSafeTmpdir("/snap/bin/chromium", {
    platform: "linux",
    home: fakeHome,
    snapCommon: linkCommon,
    env: outEnv,
    targetEnv: outEnv,
    readHead: () => "",
  });
  assert.equal(outRes, "/tmp");
  assert.equal(outEnv.TMPDIR, "/tmp");
  assert.deepEqual(fs.readdirSync(outsideDir), ["vs-pw-stale-out"]);

  // 2. Symlink pointing to a hidden dir inside home: rejected as snapCommon (falls back to /tmp), neither sweeps nor creates dirs.
  fs.unlinkSync(linkCommon);
  fs.symlinkSync(hiddenCommonTarget, linkCommon);
  const hiddenEnv = { TMPDIR: hiddenCache };
  const hiddenRes = applySnapSafeTmpdir("/snap/bin/chromium", {
    platform: "linux",
    home: fakeHome,
    snapCommon: linkCommon,
    env: hiddenEnv,
    targetEnv: hiddenEnv,
    readHead: () => "",
  });
  assert.equal(hiddenRes, "/tmp");
  assert.equal(hiddenEnv.TMPDIR, "/tmp");
  assert.deepEqual(fs.readdirSync(hiddenCommonTarget), ["vs-pw-stale-hidden"]);

  // 3. Real directory inside home: sweeps stale vs-pw-* and creates a fresh run dir.
  fs.unlinkSync(linkCommon);
  fs.mkdirSync(linkCommon);
  const validStale = path.join(linkCommon, "vs-pw-stale-ok");
  fs.mkdirSync(validStale);
  fs.writeFileSync(path.join(validStale, SNAP_OWNER_PID_FILE), "99999999\n");
  fs.utimesSync(validStale, old, old);
  const validEnv = { TMPDIR: hiddenCache };
  const validRes = applySnapSafeTmpdir("/snap/bin/chromium", {
    platform: "linux",
    home: fakeHome,
    snapCommon: linkCommon,
    env: validEnv,
    targetEnv: validEnv,
    readHead: () => "",
  });
  assert.ok(validRes && validRes.startsWith(fs.realpathSync(linkCommon) + path.sep));
  assert.equal(validEnv.TMPDIR, validRes);
  assert.equal(fs.existsSync(validStale), false);
  assert.equal(fs.existsSync(validRes), true);
  fs.rmSync(validRes, { recursive: true, force: true });
});

test("L1 (Solid533): Browser Symbol.asyncDispose marks callerClosed and avoids false crash warnings", async () => {
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const isoRoot = mkTmp("vs-l1-dispose-");
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
    let createdIsoDir = null;
    const mod = {
      chromium: {
        launch: async (opts) => {
          const flag = opts.args?.find((a) => String(a).startsWith("--log-file="));
          const logFile = flag.slice("--log-file=".length);
          fs.writeFileSync(logFile, "FATAL should not warn\n");
          createdIsoDir = path.dirname(logFile);
          const b = new EventEmitter();
          b.connected = true;
          b.isConnected = () => b.connected;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => { b.connected = false; b.emit("disconnected"); };
          b[Symbol.asyncDispose] = async () => { await b.close(); };
          return b;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: "/usr/bin/google-chrome",
      applyTmpdir: () => {},
      isolateBrowser: true,
    });
    const browser = await wrapped.chromium.launch({ args: ["--no-sandbox"] });
    assert.ok(createdIsoDir && fs.existsSync(createdIsoDir));
    await browser[Symbol.asyncDispose]();
    assert.equal(fs.existsSync(createdIsoDir), false);
    assert.equal(warns.length, 0, `expected no crash warning on Symbol.asyncDispose, got ${JSON.stringify(warns)}`);
  } finally {
    console.warn = origWarn;
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("H1 (Solid537): withDefaultBrowserExecutable wraps and isolates channel-only and no-host-exe launches while preserving Playwright selection", async () => {
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const isoRoot = mkTmp("vs-s537-h1-");
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
    const seen = [];
    const makeFakeMod = () => ({
      chromium: {
        name: () => "chromium",
        executablePath: () => "/bundled/ms-playwright/chrome",
        launch: async (opts) => {
          seen.push(["launch", opts]);
          const b = new EventEmitter();
          b.isConnected = () => true;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => { b.emit("disconnected"); };
          return b;
        },
        launchPersistentContext: async (dir, opts) => {
          seen.push(["persistent", dir, opts]);
          const ctx = new EventEmitter();
          ctx.close = async () => { ctx.emit("close"); };
          return ctx;
        },
        launchServer: async (opts) => {
          seen.push(["server", opts]);
          const srv = new EventEmitter();
          srv.close = async () => { srv.emit("close"); };
          return srv;
        },
      },
    });

    // 1. Host discovery returns null (bundled Playwright Chromium): still wrapped & isolated, executablePath() preserved.
    const wrappedNull = withDefaultBrowserExecutable(makeFakeMod(), {
      exe: null,
      applyTmpdir: () => {},
      isolateBrowser: true,
    });
    assert.equal(wrappedNull.chromium.executablePath(), "/bundled/ms-playwright/chrome");

    const b1 = await wrappedNull.chromium.launch({ args: ["--no-sandbox"] });
    const l1 = seen.at(-1)[1];
    assert.equal(l1.executablePath, undefined);
    assert.ok(l1.env.HOME.startsWith(isoRoot + path.sep));
    assert.ok(l1.env.XDG_DATA_HOME.startsWith(isoRoot + path.sep));
    assert.ok(l1.args.some((a) => String(a).startsWith(`--log-file=${isoRoot}`)));
    await b1.close();

    const p1 = await wrappedNull.chromium.launchPersistentContext(path.join(isoRoot, "prof"), { args: [] });
    const lp1 = seen.at(-1)[2];
    assert.equal(lp1.executablePath, undefined);
    assert.ok(lp1.env.HOME.startsWith(isoRoot + path.sep));
    await p1.close();

    const s1 = await wrappedNull.chromium.launchServer({ channel: "chrome", args: [] });
    const ls1 = seen.at(-1)[1];
    assert.equal(ls1.executablePath, undefined);
    assert.equal(ls1.channel, "chrome");
    assert.ok(ls1.env.HOME.startsWith(isoRoot + path.sep));
    await s1.close();

    assert.deepEqual(fs.readdirSync(isoRoot).filter((n) => n.startsWith("vs-b-")), []);
  } finally {
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("H2 (Solid537): shim resolution uses effective launch env so caller browser overrides agree with isolation path", { skip: process.platform !== "linux" }, async () => {
  const root = mkTmp("vs-s537-h2-");
  const snapBinDir = path.join(root, "snap-bin");
  const elfBinDir = path.join(root, "elf-bin");
  fs.mkdirSync(snapBinDir, { recursive: true });
  fs.mkdirSync(elfBinDir, { recursive: true });

  const snapWrapper = path.join(snapBinDir, "chromium-browser");
  fs.writeFileSync(snapWrapper, "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const fakeChrome = path.join(elfBinDir, "google-chrome");
  fs.writeFileSync(fakeChrome, "\x7fELF", { mode: 0o755 });

  const shimChromiumBrowser = path.resolve(import.meta.dirname, "..", "runner", "browser-shim", "chromium-browser");
  const prevOverride = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const prevPath = process.env.PATH;
  try {
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = fakeChrome;
    process.env.PATH = elfBinDir;
    const isoInputs = [];
    const seenOpts = [];
    const mod = {
      chromium: {
        launch: async (opts) => {
          seenOpts.push(opts);
          const b = new EventEmitter();
          b.isConnected = () => true;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => { b.emit("disconnected"); };
          return b;
        },
      },
    };
    const isoBase = mkTmp("vs-s537-h2-iso-");
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: shimChromiumBrowser,
      applyTmpdir: () => {},
      isolateBrowser: true,
      createIsolation: (args) => {
        isoInputs.push(args);
        const snap = args.exe === snapWrapper;
        return createBrowserIsolation({ ...args, baseDir: isoBase, isSnap: snap });
      },
    });

    // 1. Caller opts.env overrides PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH to snapWrapper (even though parent env has fakeChrome).
    const b1 = await wrapped.chromium.launch({
      env: { ...process.env, PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: snapWrapper },
      args: ["--no-sandbox"],
    });
    assert.equal(isoInputs.at(-1).exe, snapWrapper);
    assert.ok(seenOpts.at(-1).executablePath.endsWith("launch.sh"), "expected snap wrapper for caller-overridden snap target");
    await b1.close();

    // 2. Caller opts.env provides a clean env with PATH=snapBinDir (omitting parent PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH).
    const b2 = await wrapped.chromium.launch({
      env: { PATH: snapBinDir },
      args: ["--no-sandbox"],
    });
    assert.equal(isoInputs.at(-1).exe, snapWrapper);
    assert.ok(seenOpts.at(-1).executablePath.endsWith("launch.sh"), "expected snap wrapper when child PATH resolves to snap");
    await b2.close();

    // 3. Default parent env resolves shim to non-snap fakeChrome and launches fakeChrome directly with env isolation.
    const b3 = await wrapped.chromium.launch({ args: ["--no-sandbox"] });
    assert.equal(isoInputs.at(-1).exe, fakeChrome);
    assert.equal(seenOpts.at(-1).executablePath, fakeChrome);
    assert.ok(seenOpts.at(-1).env.HOME.startsWith(isoBase + path.sep));
    await b3.close();
  } finally {
    if (prevOverride === undefined) delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    else process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = prevOverride;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
});

test("H3 (Solid537): non-snap isolation always overrides caller-supplied HOME and XDG_* including copied process.env", () => {
  const base = mkTmp("vs-s537-h3-");
  const iso = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: base, isSnap: false });
  try {
    const applied = iso.applyOptions({
      env: {
        ...process.env,
        CUSTOM_FLAG: "keep",
        HOME: "/home/account",
        XDG_DATA_HOME: "/home/account/.local/share",
        XDG_CONFIG_HOME: "/home/account/.config",
        XDG_CACHE_HOME: "/home/account/.cache",
      },
    });
    assert.equal(applied.env.CUSTOM_FLAG, "keep");
    assert.equal(applied.env.HOME, iso.subdirs.home);
    assert.equal(applied.env.XDG_DATA_HOME, iso.subdirs.data);
    assert.equal(applied.env.XDG_CONFIG_HOME, iso.subdirs.config);
    assert.equal(applied.env.XDG_CACHE_HOME, iso.subdirs.cache);
  } finally {
    iso.cleanup();
  }
});

test("M1 (Solid537): snapSafeTmpdir rejects visible symlink TMPDIR pointing to hidden dir, broken symlink, and non-dir", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-s537-m1-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenDir = path.join(fakeHome, ".cache", "vs-test-tmp");
  const visibleDir = path.join(fakeHome, "visible-tmp");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenDir, { recursive: true });
  fs.mkdirSync(visibleDir, { recursive: true });

  const linkToHidden = path.join(fakeHome, "vis-link-hidden");
  fs.symlinkSync(hiddenDir, linkToHidden);
  const linkBroken = path.join(fakeHome, "vis-link-broken");
  fs.symlinkSync(path.join(fakeHome, ".cache", "missing-target"), linkBroken);
  const regFile = path.join(fakeHome, "vis-file");
  fs.writeFileSync(regFile, "not a dir");
  const linkToTmp = path.join(fakeHome, "vis-link-tmp");
  fs.symlinkSync("/tmp", linkToTmp);

  const opts = { exe: "/snap/bin/chromium", snap: true, home: fakeHome, platform: "linux", snapCommon: fakeCommon };
  assert.equal(snapSafeTmpdir({ ...opts, tmpdir: linkToHidden }), fakeCommon);
  assert.equal(snapSafeTmpdir({ ...opts, tmpdir: path.join(linkToHidden, "nested-new") }), fakeCommon);
  assert.equal(snapSafeTmpdir({ ...opts, tmpdir: linkBroken }), fakeCommon);
  assert.equal(snapSafeTmpdir({ ...opts, tmpdir: regFile }), fakeCommon);
  assert.equal(snapSafeTmpdir({ ...opts, tmpdir: linkToTmp }), fakeCommon);
  assert.equal(snapSafeTmpdir({ ...opts, tmpdir: visibleDir }), null, "real visible directory is accepted");

  // Without snapCommon, symlink -> hidden dir still falls back to /tmp.
  assert.equal(snapSafeTmpdir({ ...opts, snapCommon: null, tmpdir: linkToHidden }), "/tmp");
});

test("M2 (Solid537): launch failure with missing/empty browser.log still persists Playwright error stderr", async () => {
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const isoRoot = mkTmp("vs-s537-m2-");
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
    const mod = {
      chromium: {
        launch: async () => {
          throw new Error(
            "browserType.launch: Target page, context or browser has been closed\n" +
            "Browser logs:\n\n" +
            "<launching> /snap/bin/chromium --no-sandbox\n" +
            "[pid=99][err] early stderr before log file opened",
          );
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: "/usr/bin/google-chrome",
      applyTmpdir: () => {},
      isolateBrowser: true,
    });
    let caught = null;
    try {
      await wrapped.chromium.launch({ args: ["--no-sandbox"] });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "expected launch to reject");
    const saved = caught.message.match(/\[browser-env\] browser log \(([^)]+)\)/)?.[1];
    assert.ok(saved && fs.existsSync(saved), `expected persisted crash report path in error: ${caught.message}`);
    const content = fs.readFileSync(saved, "utf8");
    assert.ok(content.includes("early stderr before log file opened"));
    assert.ok(!content.includes("<launching> /snap/bin/chromium"));
    assert.deepEqual(fs.readdirSync(isoRoot).filter((n) => n.startsWith("vs-b-")), []);
  } finally {
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("L1 (Solid537): combined crash report and persisted file are capped at <= 8 KiB total", () => {
  const base = mkTmp("vs-s537-l1-");
  const logFile = path.join(base, "browser.log");
  fs.writeFileSync(logFile, "A".repeat(12_000) + "\nchromium-tail-marker\n");
  const recentLogs = Array.from({ length: 30 }, (_, i) => `err-${i}-` + "B".repeat(600));
  recentLogs.push("final-utf8-\u{1F525}-marker");

  const formatted = formatBrowserCrashLog({ logFile, recentLogs });
  assert.ok(
    Buffer.byteLength(formatted, "utf8") <= BROWSER_LOG_TAIL_BYTES,
    `formatted report exceeded ${BROWSER_LOG_TAIL_BYTES} bytes: ${Buffer.byteLength(formatted, "utf8")}`,
  );
  assert.ok(formatted.includes("final-utf8-\u{1F525}-marker"));

  const huge = "x".repeat(20_000) + "tail-end";
  const saved = persistBrowserCrashLog(huge, { dir: base, pid: 1, now: 2 });
  assert.ok(saved && fs.existsSync(saved));
  const stat = fs.statSync(saved);
  assert.ok(stat.size <= BROWSER_LOG_TAIL_BYTES, `persisted file exceeded ${BROWSER_LOG_TAIL_BYTES} bytes: ${stat.size}`);
  assert.ok(fs.readFileSync(saved, "utf8").endsWith("tail-end\n"));
});

test("L2 (Solid537): setup write error removes partial vs-b-* directory", (t) => {
  const base = mkTmp("vs-s537-l2-");
  t.mock.method(fs, "writeSync", () => {
    throw new Error("ENOSPC: simulated wrapper write failure");
  });
  assert.throws(
    () => createBrowserIsolation({ exe: "/snap/bin/chromium", baseDir: base, isSnap: true, readHead: () => "" }),
    /ENOSPC/,
  );
  assert.deepEqual(fs.readdirSync(base), [], "partial vs-b-* directory must be cleaned up on setup failure");
});

test("H1 (Solid540): snap aliases resolve to real snap wrapper and unresolvable snap executables fail closed", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-s540-h1-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  fs.mkdirSync(fakeCommon, { recursive: true });

  // 1. Known alias /snap/bin/chromium-browser and arbitrary alias /snap/bin/chromium-alias resolve to "chromium"
  //    when /snap/chromium/current/bin/chromium.launcher exists, producing a snap wrapper (never wrapper: false).
  for (const aliasExe of ["/snap/bin/chromium-browser", "/snap/bin/chromium-alias"]) {
    const existsWithChromiumLauncher = (p) =>
      p === aliasExe ||
      p === "/usr/bin/snap" ||
      p === "/snap/chromium/current/bin/chromium.launcher" ||
      p === fakeCommon ||
      p === fakeHome;
    assert.equal(
      resolveSnapName(aliasExe, { exists: existsWithChromiumLauncher, readHead: () => "" }),
      "chromium",
    );
    assert.equal(
      isRealSnapChromium(aliasExe, { platform: "linux", exists: existsWithChromiumLauncher, readHead: () => "" }),
      true,
    );
    const iso = createBrowserIsolation({
      exe: aliasExe,
      platform: "linux",
      home: fakeHome,
      snapCommon: fakeCommon,
      env: { TMPDIR: "/tmp" },
      exists: existsWithChromiumLauncher,
      readHead: () => "",
    });
    assert.ok(iso, `expected snap isolation for ${aliasExe}`);
    try {
      assert.equal(iso.isSnap, true);
      assert.ok(iso.wrapperPath && fs.existsSync(iso.wrapperPath), `expected snap wrapper for ${aliasExe}`);
      const script = fs.readFileSync(iso.wrapperPath, "utf8");
      assert.ok(script.includes("run --shell chromium -c"), `expected resolved snap package name in wrapper: ${script}`);
    } finally {
      iso.cleanup();
    }
  }

  // 2. Confirmed snap executable whose launcher cannot be resolved MUST fail closed (return null),
  //    never silently falling through to non-snap launch (wrapperPath: null).
  for (const aliasExe of ["/snap/bin/chromium-browser", "/snap/bin/custom-alias"]) {
    const existsNoLauncher = (p) =>
      p === aliasExe ||
      p === "/usr/bin/snap" ||
      p === fakeCommon ||
      p === fakeHome;
    assert.equal(
      isRealSnapChromium(aliasExe, { platform: "linux", exists: existsNoLauncher, readHead: () => "" }),
      false,
    );
    const iso = createBrowserIsolation({
      exe: aliasExe,
      platform: "linux",
      home: fakeHome,
      snapCommon: fakeCommon,
      env: { TMPDIR: "/tmp" },
      exists: existsNoLauncher,
      readHead: () => "",
    });
    assert.equal(iso, null, `expected fail-closed null isolation when snap launcher missing for ${aliasExe}`);
  }
});

test("H2 (Solid540): snapSafeTmpdir, snapCommonDir, and createSnapStageDir reject common symlinks outside home", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-s540-h2-");
  const fakeHome = path.join(root, "home");
  const outsideDir = mkTmp("vs-s540-h2-out-");
  const hiddenDir = path.join(fakeHome, ".cache", "vs-test-tmp");
  const hiddenTarget = path.join(fakeHome, ".cache", "hidden-common");
  fs.mkdirSync(path.join(fakeHome, "snap", "chromium"), { recursive: true });
  fs.mkdirSync(hiddenDir, { recursive: true });
  fs.mkdirSync(hiddenTarget, { recursive: true });

  const old = new Date(Date.now() - SNAP_RUN_MAX_AGE_MS - 60_000);
  const outsideStale = path.join(outsideDir, "vs-pw-stale-outside");
  fs.mkdirSync(outsideStale);
  fs.utimesSync(outsideStale, old, old);

  const commonLink = path.join(fakeHome, "snap", "chromium", "common");
  fs.symlinkSync(outsideDir, commonLink);

  // 1. snapCommonDir and snapSafeTmpdir refuse the outside symlink (never return commonLink).
  assert.equal(snapCommonDir({ home: fakeHome, platform: "linux" }), null);
  assert.equal(
    snapSafeTmpdir({ exe: "/snap/bin/chromium", snap: true, tmpdir: hiddenDir, home: fakeHome, platform: "linux" }),
    "/tmp",
  );
  assert.equal(
    snapSafeTmpdir({ exe: "/snap/bin/chromium", snap: true, tmpdir: "/tmp", home: fakeHome, platform: "linux" }),
    null,
  );
  assert.equal(
    snapSafeTmpdir({
      exe: "/snap/bin/chromium",
      snap: true,
      tmpdir: hiddenDir,
      home: fakeHome,
      platform: "linux",
      snapCommon: commonLink,
    }),
    "/tmp",
  );

  // 2. createSnapStageDir refuses to sweep or create inside a symlink pointing outside home (with or without home).
  assert.throws(
    () => createSnapStageDir(commonLink, { home: fakeHome, platform: "linux", now: Date.now() }),
    /Refusing to sweep or create snap stage dir outside home/,
  );
  assert.throws(
    () => createSnapStageDir(commonLink, { now: Date.now() }),
    /Refusing to sweep or create snap stage dir/,
  );
  assert.throws(
    () => createSnapStageDir(outsideDir, { home: fakeHome, platform: "linux", now: Date.now() }),
    /Refusing to sweep or create snap stage dir outside home/,
  );
  assert.deepEqual(fs.readdirSync(outsideDir), ["vs-pw-stale-outside"], "outside directory must remain untouched");

  // 3. Symlink pointing to a hidden dir inside home is also rejected by snapCommonDir, snapSafeTmpdir, and createSnapStageDir.
  fs.unlinkSync(commonLink);
  fs.symlinkSync(hiddenTarget, commonLink);
  assert.equal(snapCommonDir({ home: fakeHome, platform: "linux" }), null);
  assert.equal(
    snapSafeTmpdir({ exe: "/snap/bin/chromium", snap: true, tmpdir: hiddenDir, home: fakeHome, platform: "linux" }),
    "/tmp",
  );
  assert.throws(
    () => createSnapStageDir(commonLink, { home: fakeHome, platform: "linux", now: Date.now() }),
    /Refusing to sweep or create snap stage dir outside home/,
  );
});

test("M1 (Solid540): prepareLaunch validates Node process.env.TMPDIR and child opts.env.TMPDIR independently", { skip: process.platform !== "linux" }, async () => {
  const fakeHome = mkTmp("vs-s540-m1-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const nodeHidden = path.join(fakeHome, ".cache", "node-hidden");
  const childHidden = path.join(fakeHome, ".cache", "child-hidden");
  const nodeVisible = path.join(fakeHome, "node-visible");
  const childVisible = path.join(fakeHome, "child-visible");
  for (const d of [fakeCommon, nodeHidden, childHidden, nodeVisible, childVisible]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const prevTmpdir = process.env.TMPDIR;
  const seenOpts = [];
  const mod = {
    chromium: {
      launch: async (opts) => {
        seenOpts.push(opts);
        const b = new EventEmitter();
        b.isConnected = () => true;
        b.newContext = async () => ({ browser: () => b });
        b.close = async () => { b.emit("disconnected"); };
        return b;
      },
    },
  };
  const wrapped = withDefaultBrowserExecutable(mod, {
    exe: "/snap/bin/chromium",
    applyTmpdir: (targetExe, opts) =>
      applySnapSafeTmpdir(targetExe, {
        ...opts,
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        readHead: () => "",
      }),
    isolateBrowser: true,
    createIsolation: (args) =>
      createBrowserIsolation({
        ...args,
        isSnap: true,
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        readHead: () => "",
      }),
  });

  try {
    // Case 1: Node TMPDIR is hidden, child opts.env.TMPDIR is visible -> Node TMPDIR gets redirected, child keeps visible.
    process.env.TMPDIR = nodeHidden;
    const b1 = await wrapped.chromium.launch({
      env: { TMPDIR: childVisible },
      args: ["--no-sandbox"],
    });
    assert.ok(
      process.env.TMPDIR.startsWith(fs.realpathSync(fakeCommon) + path.sep),
      `expected Node TMPDIR redirected under snap common, got ${process.env.TMPDIR}`,
    );
    assert.equal(seenOpts.at(-1).env.TMPDIR, childVisible, "visible child TMPDIR must be preserved");
    await b1.close();

    // Case 2: Node TMPDIR is visible, child opts.env.TMPDIR is hidden -> Node keeps visible, child TMPDIR gets redirected.
    process.env.TMPDIR = nodeVisible;
    const b2 = await wrapped.chromium.launch({
      env: { TMPDIR: childHidden, KEEP_ME: "yes" },
      args: ["--no-sandbox"],
    });
    assert.equal(process.env.TMPDIR, nodeVisible, "visible Node TMPDIR must be preserved");
    assert.ok(
      seenOpts.at(-1).env.TMPDIR.startsWith(fs.realpathSync(fakeCommon) + path.sep),
      `expected hidden child TMPDIR redirected under snap common, got ${seenOpts.at(-1).env.TMPDIR}`,
    );
    assert.equal(seenOpts.at(-1).env.KEEP_ME, "yes");
    await b2.close();
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  }
});

test("M2 (Solid540): stderr-only crash still persists report when Playwright disposes dispatcher before disconnected/close", async () => {
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const isoRoot = mkTmp("vs-s540-m2-");
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
    let rawBrowser = null;
    let rawCtx = null;
    const mod = {
      chromium: {
        launch: async () => {
          let disposed = false;
          const collector = { recentLogs: () => ["[pid=7][err] browser stderr-only crash"] };
          const b = new EventEmitter();
          b.connected = true;
          b.isConnected = () => b.connected;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => { disposed = true; b.connected = false; b.emit("disconnected"); };
          b._disposeBeforeEvent = () => { disposed = true; };
          b._connection = {
            toImpl: () => {
              if (disposed) throw new Error("Object has been disposed");
              return { options: { browserLogsCollector: collector } };
            },
          };
          rawBrowser = b;
          return b;
        },
        launchPersistentContext: async () => {
          let disposed = false;
          const collector = { recentLogs: () => ["[pid=8][err] persistent stderr-only crash"] };
          const owner = {
            _connection: {
              toImpl: () => (disposed ? undefined : { options: { browserLogsCollector: collector } }),
            },
          };
          const ctx = new EventEmitter();
          ctx.browser = () => (disposed ? null : owner);
          ctx._connection = { toImpl: () => undefined };
          ctx._disposeBeforeEvent = () => { disposed = true; };
          ctx.close = async () => { disposed = true; ctx.emit("close"); };
          rawCtx = ctx;
          return ctx;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: "/usr/bin/google-chrome",
      applyTmpdir: () => {},
      isolateBrowser: true,
    });

    // 1. Browser stderr-only crash with empty browser.log and disposed dispatcher before "disconnected".
    await wrapped.chromium.launch({ args: ["--no-sandbox"] });
    rawBrowser._disposeBeforeEvent();
    rawBrowser.connected = false;
    rawBrowser.emit("disconnected");
    const browserWarn = warns.find((w) => w.includes("browser stderr-only crash"));
    assert.ok(browserWarn, `expected browser stderr-only crash warning, got ${JSON.stringify(warns)}`);
    const browserSaved = browserWarn.match(/log: ([^\n)]+)\)/)?.[1];
    assert.ok(browserSaved && fs.existsSync(browserSaved));
    assert.ok(fs.readFileSync(browserSaved, "utf8").includes("browser stderr-only crash"));

    // 2. Persistent context stderr-only crash with empty browser.log and disposed dispatcher before "close".
    warns.length = 0;
    await wrapped.chromium.launchPersistentContext(path.join(isoRoot, "p-empty"), { args: ["--no-sandbox"] });
    rawCtx._disposeBeforeEvent();
    rawCtx.emit("close");
    const ctxWarn = warns.find((w) => w.includes("persistent stderr-only crash"));
    assert.ok(ctxWarn, `expected persistent stderr-only crash warning, got ${JSON.stringify(warns)}`);
    const ctxSaved = ctxWarn.match(/log: ([^\n)]+)\)/)?.[1];
    assert.ok(ctxSaved && fs.existsSync(ctxSaved));
    assert.ok(fs.readFileSync(ctxSaved, "utf8").includes("persistent stderr-only crash"));
  } finally {
    console.warn = origWarn;
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("L1 (Solid540): ENOSPC during profile dir creation in applyOptions cleans up vs-b-* immediately", { skip: process.platform !== "linux" }, async (t) => {
  const fakeHome = mkTmp("vs-s540-l1-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const fakeRunDir = path.join(fakeCommon, "vs-pw-run");
  const hiddenProf = path.join(fakeHome, ".cache", "hidden-prof");
  fs.mkdirSync(fakeRunDir, { recursive: true });
  fs.mkdirSync(hiddenProf, { recursive: true });

  const realMkdirSync = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (p, opts) => {
    if (String(p).endsWith(`${path.sep}profile`)) {
      const err = new Error("ENOSPC: no space left on device");
      err.code = "ENOSPC";
      throw err;
    }
    return realMkdirSync.call(fs, p, opts);
  });

  const mod = {
    chromium: {
      launch: async () => { throw new Error("should not reach launch"); },
    },
  };
  const wrapped = withDefaultBrowserExecutable(mod, {
    exe: "/snap/bin/chromium",
    applyTmpdir: () => {},
    isolateBrowser: true,
    createIsolation: (args) =>
      createBrowserIsolation({
        ...args,
        isSnap: true,
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        env: { TMPDIR: fakeRunDir },
        readHead: () => "",
      }),
  });

  await assert.rejects(
    () => wrapped.chromium.launch({ args: [`--user-data-dir=${hiddenProf}`] }),
    /ENOSPC/,
  );
  assert.deepEqual(
    fs.readdirSync(fakeRunDir).filter((n) => n.startsWith("vs-b-")),
    [],
    "vs-b-* directory must be cleaned up immediately when applyOptions throws",
  );
});

test("H1 (Solid543): sweepers and exit cleanup refuse deletion when base or target directory identity changes", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-s543-h1-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const outsideDir = mkTmp("vs-s543-h1-out-");
  fs.mkdirSync(fakeCommon, { recursive: true });

  // 1. Mid-sweep parent base swap in createSnapStageDir: pidAlive swaps `common` to a symlink -> outsideDir
  //    right before deletion; removeBoundDir must refuse to delete outsideDir/vs-pw-stale and refuse mkdtemp.
  const staleName = "vs-pw-stale-swap";
  const realStale = path.join(fakeCommon, staleName);
  const outsideStale = path.join(outsideDir, staleName);
  fs.mkdirSync(realStale, { recursive: true });
  fs.mkdirSync(outsideStale, { recursive: true });
  fs.writeFileSync(path.join(realStale, SNAP_OWNER_PID_FILE), "999999\n");
  fs.writeFileSync(path.join(outsideStale, "keep.txt"), "precious");
  const old = new Date(Date.now() - SNAP_RUN_MAX_AGE_MS - 60_000);
  fs.utimesSync(realStale, old, old);

  const movedCommon = path.join(root, "moved-common");
  let swapped = false;
  assert.throws(
    () =>
      createSnapStageDir(fakeCommon, {
        home: fakeHome,
        platform: "linux",
        now: Date.now(),
        pidAlive: () => {
          if (!swapped) {
            swapped = true;
            fs.renameSync(fakeCommon, movedCommon);
            fs.symlinkSync(outsideDir, fakeCommon);
          }
          return false;
        },
      }),
    /Refusing to create snap stage dir after base directory changed/,
  );
  assert.equal(fs.existsSync(path.join(outsideStale, "keep.txt")), true, "outside stale dir must not be deleted on parent swap");

  // Restore fakeCommon and test target entry swap mid-sweep (same path, different inode).
  fs.unlinkSync(fakeCommon);
  fs.renameSync(movedCommon, fakeCommon);
  const replacedStale = path.join(root, "replaced-stale");
  let targetSwapped = false;
  const createdAfterTargetSwap = createSnapStageDir(fakeCommon, {
    home: fakeHome,
    platform: "linux",
    now: Date.now(),
    pidAlive: () => {
      if (!targetSwapped) {
        targetSwapped = true;
        fs.renameSync(realStale, replacedStale);
        fs.mkdirSync(realStale);
        fs.writeFileSync(path.join(realStale, "new-inode.txt"), "do-not-delete");
      }
      return false;
    },
  });
  assert.equal(fs.existsSync(path.join(realStale, "new-inode.txt")), true, "recreated target with new inode must not be deleted");
  fs.rmSync(createdAfterTargetSwap, { recursive: true, force: true });

  // 2. snapRunDir exit cleanup refuses deletion if the created run dir is replaced by a different inode or symlink.
  const exitHooks = [];
  const runDir = snapRunDir(fakeCommon, {
    home: fakeHome,
    platform: "linux",
    onExit: (fn) => exitHooks.push(fn),
  });
  const movedRun = path.join(root, "moved-run");
  fs.renameSync(runDir, movedRun);
  fs.symlinkSync(outsideDir, runDir);
  for (const fn of exitHooks) fn();
  assert.equal(fs.existsSync(path.join(outsideStale, "keep.txt")), true, "exit cleanup must not follow swapped symlink");
  assert.equal(fs.lstatSync(runDir).isSymbolicLink(), true, "swapped symlink itself must not be removed");
  fs.unlinkSync(runDir);

  // Replace with a brand-new real directory (different inode) at the same path -> still refused.
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, "fresh.txt"), "keep");
  for (const fn of exitHooks) fn();
  assert.equal(fs.existsSync(path.join(runDir, "fresh.txt")), true, "exit cleanup must refuse different-inode directory");

  // 3. createBrowserIsolation cleanup refuses deletion if isoDir is swapped for a symlink or new inode.
  const isoBase = mkTmp("vs-s543-h1-iso-");
  const iso = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: isoBase, isSnap: false });
  const origIso = iso.isoDir;
  const movedIso = path.join(root, "moved-iso");
  fs.renameSync(origIso, movedIso);
  fs.mkdirSync(origIso);
  fs.writeFileSync(path.join(origIso, "sentinel.txt"), "keep");
  iso.cleanup();
  assert.equal(fs.existsSync(path.join(origIso, "sentinel.txt")), true, "isolation cleanup must refuse swapped directory");

  // 4. Direct removeBoundDir succeeds when identities match and refuses when parent identity changes.
  const directParent = mkTmp("vs-s543-h1-direct-");
  const directChild = path.join(directParent, "vs-pw-ok");
  fs.mkdirSync(directChild);
  const pId = captureDirIdentity(directParent);
  const cId = captureDirIdentity(directChild);
  assert.equal(removeBoundDir(cId, pId), true);
  assert.equal(fs.existsSync(directChild), false);
});

test("M1 (Solid543): symlink to snap Chromium is recognized identically by isolation, TMPDIR staging, and worker shim", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-s543-m1-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  const binDir = path.join(root, "bin");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const linkToSnapBin = path.join(binDir, "chromium-via-snap-bin");
  fs.symlinkSync("/snap/bin/chromium", linkToSnapBin);
  const linkToUsrBinSnap = path.join(binDir, "chromium-via-usr-snap");
  fs.symlinkSync("/usr/bin/snap", linkToUsrBinSnap);
  const realElf = path.join(binDir, "real-chrome");
  fs.writeFileSync(realElf, "\x7fELF", { mode: 0o755 });
  const linkToNonSnap = path.join(binDir, "chrome-link");
  fs.symlinkSync(realElf, linkToNonSnap);

  for (const snapLink of [linkToSnapBin, linkToUsrBinSnap]) {
    const existsWithSnap = (p) =>
      p === snapLink ||
      p === "/usr/bin/snap" ||
      p === "/snap/chromium/current/bin/chromium.launcher" ||
      p === fakeCommon ||
      p === fakeHome;

    // 1. Worker shim detector (`isSnapBrowser`, used by runner/browser-shim-run.mjs).
    assert.equal(isSnapBrowser(snapLink, { readHead: () => "" }), true, `isSnapBrowser must detect ${snapLink}`);

    // 2. Wrapper selection (`isRealSnapChromium`).
    assert.equal(
      isRealSnapChromium(snapLink, { platform: "linux", exists: existsWithSnap, readHead: () => "" }),
      true,
      `isRealSnapChromium must detect ${snapLink}`,
    );

    // 3. TMPDIR staging (`applySnapSafeTmpdir`).
    const targetEnv = { TMPDIR: hiddenCache };
    const redirected = applySnapSafeTmpdir(snapLink, {
      platform: "linux",
      home: fakeHome,
      snapCommon: fakeCommon,
      env: { TMPDIR: hiddenCache },
      targetEnv,
      exists: existsWithSnap,
      readHead: () => "",
    });
    assert.ok(
      redirected && redirected.startsWith(fs.realpathSync(fakeCommon) + path.sep),
      `applySnapSafeTmpdir must redirect for ${snapLink}, got ${redirected}`,
    );
    assert.equal(targetEnv.TMPDIR, redirected);
  }

  // Non-snap symlink returns false/null across all three paths.
  assert.equal(isSnapBrowser(linkToNonSnap), false);
  assert.equal(
    isRealSnapChromium(linkToNonSnap, {
      platform: "linux",
      exists: (p) => p === linkToNonSnap || p === realElf || p === "/usr/bin/snap" || p === "/snap/chromium/current/bin/chromium.launcher",
    }),
    false,
  );
  const nonSnapEnv = { TMPDIR: hiddenCache };
  assert.equal(
    applySnapSafeTmpdir(linkToNonSnap, {
      platform: "linux",
      home: fakeHome,
      snapCommon: fakeCommon,
      env: { TMPDIR: hiddenCache },
      targetEnv: nonSnapEnv,
    }),
    null,
  );
  assert.equal(nonSnapEnv.TMPDIR, hiddenCache);
});

test("M2 (Solid543): partial opts.env without TMPDIR still gets snap-safe child TMPDIR when parent TMPDIR is safe", { skip: process.platform !== "linux" }, async () => {
  const fakeHome = mkTmp("vs-s543-m2-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const nodeVisible = path.join(fakeHome, "node-visible");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(nodeVisible, { recursive: true });

  const prevTmpdir = process.env.TMPDIR;
  const seenOpts = [];
  const mod = {
    chromium: {
      launch: async (opts) => {
        seenOpts.push(opts);
        const b = new EventEmitter();
        b.isConnected = () => true;
        b.newContext = async () => ({ browser: () => b });
        b.close = async () => { b.emit("disconnected"); };
        return b;
      },
    },
  };
  const wrapped = withDefaultBrowserExecutable(mod, {
    exe: "/snap/bin/chromium",
    applyTmpdir: (targetExe, opts) =>
      applySnapSafeTmpdir(targetExe, {
        ...opts,
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        readHead: () => "",
      }),
    isolateBrowser: true,
    createIsolation: (args) =>
      createBrowserIsolation({
        ...args,
        isSnap: true,
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        readHead: () => "",
      }),
  });

  try {
    process.env.TMPDIR = nodeVisible;
    const b = await wrapped.chromium.launch({
      env: { CUSTOM_ONLY: "1" },
      args: ["--no-sandbox"],
    });
    const launchedEnv = seenOpts.at(-1).env;
    assert.equal(process.env.TMPDIR, nodeVisible, "safe parent process.env.TMPDIR must stay unchanged");
    assert.equal(launchedEnv.CUSTOM_ONLY, "1");
    assert.ok(
      typeof launchedEnv.TMPDIR === "string" && launchedEnv.TMPDIR.startsWith(fs.realpathSync(fakeCommon) + path.sep),
      `expected partial child env to receive snap-safe TMPDIR under ${fakeCommon}, got ${launchedEnv.TMPDIR}`,
    );
    assert.equal(launchedEnv.PATH, undefined, "partial child env must not be polluted with unrelated process.env keys");
    await b.close();
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  }
});

test("L1 (Solid543): repeated TMPDIR redirects and snapRunDir calls share one exit listener without MaxListenersExceededWarning", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-s543-l1-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });

  const warnings = [];
  const onWarning = (w) => warnings.push(w);
  process.on("warning", onWarning);
  const beforeListeners = process.listenerCount("exit");
  try {
    // 1. 15 repeated applySnapSafeTmpdir calls for the same snapCommon reuse one staging dir and add <= 1 exit listener.
    const seen = new Set();
    for (let i = 0; i < 15; i++) {
      const targetEnv = { TMPDIR: hiddenCache };
      const res = applySnapSafeTmpdir("/snap/bin/chromium", {
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        env: { TMPDIR: hiddenCache },
        targetEnv,
        readHead: () => "",
      });
      assert.ok(res && res.startsWith(fs.realpathSync(fakeCommon) + path.sep));
      seen.add(res);
    }
    assert.equal(seen.size, 1, "repeated redirects against the same snapCommon should reuse one process staging dir");

    // 2. 15 direct snapRunDir calls (using default module-level exit hook) never accumulate process exit listeners.
    const extraBase = mkTmp("vs-s543-l1-direct-");
    for (let i = 0; i < 15; i++) {
      const d = snapRunDir(extraBase);
      assert.ok(fs.existsSync(d));
    }
    const afterListeners = process.listenerCount("exit");
    assert.ok(
      afterListeners - beforeListeners <= 1,
      `expected at most 1 exit listener added across 30 calls, got +${afterListeners - beforeListeners}`,
    );
    const maxWarnings = warnings.filter((w) => w?.name === "MaxListenersExceededWarning");
    assert.equal(maxWarnings.length, 0, `unexpected MaxListenersExceededWarning: ${maxWarnings.map((w) => w.message).join("; ")}`);
  } finally {
    process.removeListener("warning", onWarning);
  }
});

test("H1 (Solid546): removeBoundDir stays FD-bound across concurrent ancestor swap and setup never falls back to path-only rmSync", { skip: process.platform !== "linux" }, (t) => {
  // 1. Concurrent ancestor swap while removeBoundDir is emptying targetDir:
  //    renaming the ancestor and putting a replacement directory at the original path must NEVER delete the replacement.
  const root = mkTmp("vs-s546-h1-");
  const ancestor = path.join(root, "ancestor");
  const parent = path.join(ancestor, "parent");
  const target = path.join(parent, "vs-b-target");
  const nested = path.join(target, "sub");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(target, "a.txt"), "orig-a");
  fs.writeFileSync(path.join(nested, "b.txt"), "orig-b");
  fs.symlinkSync("/etc/hostname", path.join(target, "link-inside"));

  const parentId = captureDirIdentity(parent);
  const targetId = captureDirIdentity(target);
  assert.ok(parentId && targetId);

  const movedAncestor = path.join(root, "ancestor-moved");
  const realReaddirSync = fs.readdirSync;
  let swappedDuringDelete = false;
  t.mock.method(fs, "readdirSync", (p, opts) => {
    if (!swappedDuringDelete && String(p).startsWith("/proc/self/fd/")) {
      swappedDuringDelete = true;
      fs.renameSync(ancestor, movedAncestor);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "precious.txt"), "do-not-delete");
    }
    return realReaddirSync.call(fs, p, opts);
  });

  assert.equal(removeBoundDir(targetId, parentId), true);
  assert.equal(swappedDuringDelete, true, "expected Linux FD-bound cleanup to enumerate via /proc/self/fd");
  assert.equal(
    fs.existsSync(path.join(target, "precious.txt")),
    true,
    "replacement directory at original pathname must remain untouched",
  );
  assert.equal(
    fs.existsSync(path.join(movedAncestor, "parent", "vs-b-target")),
    false,
    "original verified directory inode must be removed through its open parent fd",
  );

  // 2. Setup failure when identity capture of isoDir fails must throw without path-only fs.rmSync fallback.
  const base = mkTmp("vs-s546-h1-noid-");
  const rmCalls = [];
  const realRmSync = fs.rmSync;
  const realOpenSync = fs.openSync;
  t.mock.method(fs, "rmSync", (p, opts) => {
    rmCalls.push(String(p));
    return realRmSync.call(fs, p, opts);
  });
  t.mock.method(fs, "openSync", (p, flags, mode) => {
    if (String(p).includes(`${path.sep}vs-b-`)) {
      const err = new Error("ELOOP: simulated identity capture failure");
      err.code = "ELOOP";
      throw err;
    }
    return realOpenSync.call(fs, p, flags, mode);
  });

  assert.throws(
    () => createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: base, isSnap: false }),
    /Refusing to use isolation directory with unverified identity|Failed to create verified empty bound directory/,
  );
  assert.deepEqual(rmCalls, [], "must never fall back to unverified path-only fs.rmSync when identity capture fails");
});

test("H2 (Solid546): crash log reader rejects symlinks outside isoDir, does not block on FIFOs, and verifies isoDir identity", { skip: process.platform !== "linux" }, async () => {
  const root = mkTmp("vs-s546-h2-");
  const secretFile = path.join(root, "secret.txt");
  fs.writeFileSync(secretFile, "TOP_SECRET_CREDENTIAL_DO_NOT_LEAK\n");

  const isoBase = path.join(root, "iso-base");
  fs.mkdirSync(isoBase, { recursive: true });

  // 1. Direct formatBrowserCrashLog rejects symlinked browser.log -> secretFile with 0 leaked content.
  const iso1 = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: isoBase, isSnap: false });
  try {
    fs.unlinkSync(iso1.logFile);
    fs.symlinkSync(secretFile, iso1.logFile);
    const out = formatBrowserCrashLog({ logFile: iso1.logFile, isoDir: iso1.isoDir, isoId: iso1.isoId, logFileId: iso1.logFileId, recentLogs: [] });
    assert.equal(out, "", "symlinked browser.log must not be read");
    assert.ok(!out.includes("TOP_SECRET_CREDENTIAL_DO_NOT_LEAK"));
  } finally {
    iso1.cleanup();
  }

  // 2. Direct formatBrowserCrashLog rejects a FIFO without blocking and returns empty.
  const iso2 = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: isoBase, isSnap: false });
  try {
    fs.unlinkSync(iso2.logFile);
    execFileSync("mkfifo", [iso2.logFile]);
    const started = Date.now();
    const out = formatBrowserCrashLog({ logFile: iso2.logFile, isoDir: iso2.isoDir, isoId: iso2.isoId, logFileId: iso2.logFileId, recentLogs: [] });
    assert.equal(out, "", "FIFO browser.log must return empty without blocking");
    assert.ok(Date.now() - started < 2000, "FIFO read must not block");
  } finally {
    iso2.cleanup();
  }

  // 3. Direct formatBrowserCrashLog refuses to read if isoDir was swapped to a different inode.
  const iso3 = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: isoBase, isSnap: false });
  const movedIso3 = path.join(root, "moved-iso3");
  fs.renameSync(iso3.isoDir, movedIso3);
  fs.mkdirSync(iso3.isoDir, { recursive: true });
  fs.writeFileSync(iso3.logFile, "SPOOFED_LOG_CONTENT\n");
  try {
    const out = formatBrowserCrashLog({ logFile: iso3.logFile, isoDir: iso3.isoDir, isoId: iso3.isoId, logFileId: iso3.logFileId, recentLogs: [] });
    assert.equal(out, "", "swapped isoDir inode must not be read");
  } finally {
    iso3.cleanup();
  }

  // 4. End-to-end crash reporting via withDefaultBrowserExecutable leaks 0 bytes from symlinked browser.log and does not block on FIFO.
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    process.env.VS_TEST_TMPDIR = isoBase;
    let rawBrowser = null;
    const mod = {
      chromium: {
        launch: async (opts) => {
          const logFlag = opts.args.find((a) => String(a).startsWith("--log-file="));
          const logFile = logFlag.slice("--log-file=".length);
          if (opts.args.includes("--symlink-log")) {
            fs.unlinkSync(logFile);
            fs.symlinkSync(secretFile, logFile);
          }
          if (opts.args.includes("--fifo-log")) {
            fs.unlinkSync(logFile);
            execFileSync("mkfifo", [logFile]);
          }
          const b = new EventEmitter();
          b.connected = true;
          b.isConnected = () => b.connected;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => { b.connected = false; b.emit("disconnected"); };
          rawBrowser = b;
          return b;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: "/usr/bin/google-chrome",
      applyTmpdir: () => {},
      isolateBrowser: true,
    });

    await wrapped.chromium.launch({ args: ["--symlink-log"] });
    rawBrowser.connected = false;
    rawBrowser.emit("disconnected");
    assert.equal(warns.length, 0, `expected no crash output from symlinked browser.log, got ${JSON.stringify(warns)}`);

    await wrapped.chromium.launch({ args: ["--fifo-log"] });
    const fifoStart = Date.now();
    rawBrowser.connected = false;
    rawBrowser.emit("disconnected");
    assert.ok(Date.now() - fifoStart < 2000, "unexpected disconnect on FIFO browser.log must not block");
    assert.equal(warns.length, 0, `expected no crash output from FIFO browser.log, got ${JSON.stringify(warns)}`);
  } finally {
    console.warn = origWarn;
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("M1 (Solid546): replacing cached vs-pw-* dir inside snapCommon with a new directory invalidates cache", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-s546-m1-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });

  const first = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: hiddenCache },
    readHead: () => "",
  });
  assert.ok(first);
  const firstRunDir = path.dirname(first.isoDir);
  first.cleanup();

  // Replace cached vs-pw-* with a brand-new real directory (different inode) at the exact same pathname inside snapCommon.
  const movedRun = path.join(root, "moved-run");
  fs.renameSync(firstRunDir, movedRun);
  fs.mkdirSync(firstRunDir);

  const second = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: hiddenCache },
    readHead: () => "",
  });
  assert.ok(second);
  const secondRunDir = path.dirname(second.isoDir);
  assert.notEqual(secondRunDir, firstRunDir, "replaced directory with new inode must invalidate run-dir cache");
  assert.ok(fs.realpathSync(secondRunDir).startsWith(fs.realpathSync(fakeCommon) + path.sep));
  assert.deepEqual(fs.readdirSync(firstRunDir), [], "replaced directory must not receive new browser isolation files");
  second.cleanup();
});

test("M2 (Solid546): without snapCommon, safe parent TMPDIR populates partial child opts.env.TMPDIR (and vice versa)", { skip: process.platform !== "linux" }, async () => {
  const fakeHome = mkTmp("vs-s546-m2-home-");
  const nodeVisible = path.join(fakeHome, "node-visible");
  const childVisible = path.join(fakeHome, "child-visible");
  const hiddenCache = path.join(fakeHome, ".cache", "hidden-tmp");
  for (const d of [nodeVisible, childVisible, hiddenCache]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const prevTmpdir = process.env.TMPDIR;
  const seenOpts = [];
  const mod = {
    chromium: {
      launch: async (opts) => {
        seenOpts.push(opts);
        const b = new EventEmitter();
        b.isConnected = () => true;
        b.newContext = async () => ({ browser: () => b });
        b.close = async () => { b.emit("disconnected"); };
        return b;
      },
    },
  };
  const wrapped = withDefaultBrowserExecutable(mod, {
    exe: "/snap/bin/chromium",
    applyTmpdir: (targetExe, opts) =>
      applySnapSafeTmpdir(targetExe, {
        ...opts,
        platform: "linux",
        home: fakeHome,
        snapCommon: null,
        readHead: () => "",
      }),
    isolateBrowser: true,
    createIsolation: (args) =>
      createBrowserIsolation({
        ...args,
        isSnap: true,
        platform: "linux",
        home: fakeHome,
        snapCommon: null,
        readHead: () => "",
      }),
  });

  try {
    // 1. Safe parent TMPDIR + partial child opts.env without TMPDIR -> child receives snap-visible TMPDIR.
    process.env.TMPDIR = nodeVisible;
    const b1 = await wrapped.chromium.launch({
      env: { CUSTOM_ONLY: "1" },
      args: ["--no-sandbox"],
    });
    const env1 = seenOpts.at(-1).env;
    assert.equal(process.env.TMPDIR, nodeVisible);
    assert.equal(env1.CUSTOM_ONLY, "1");
    assert.equal(env1.TMPDIR, fs.realpathSync(nodeVisible), "partial child env must inherit validated snap-visible TMPDIR");
    assert.equal(env1.PATH, undefined, "partial child env must not be polluted with unrelated process.env keys");
    await b1.close();

    // 2. Hidden parent TMPDIR + safe child opts.env.TMPDIR -> Node process.env.TMPDIR is also upgraded to snap-visible.
    process.env.TMPDIR = hiddenCache;
    const b2 = await wrapped.chromium.launch({
      env: { TMPDIR: childVisible, KEEP: "yes" },
      args: ["--no-sandbox"],
    });
    const env2 = seenOpts.at(-1).env;
    assert.equal(process.env.TMPDIR, fs.realpathSync(childVisible), "Node process.env.TMPDIR must be upgraded to snap-visible dir");
    assert.equal(env2.TMPDIR, childVisible);
    assert.equal(env2.KEEP, "yes");
    await b2.close();
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  }
});

test("H1 (Solid550): sweepStaleSnapRunDirs and captureDirIdentity never follow a vs-pw-* symlink to a sibling", { skip: process.platform !== "linux" }, (t) => {
  const root = mkTmp("vs-s550-h1-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const siblingDir = path.join(fakeCommon, "important-sibling");
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(siblingDir, "keep.txt"), "do-not-delete");
  const old = new Date(Date.now() - SNAP_RUN_MAX_AGE_MS - 60_000);
  fs.utimesSync(siblingDir, old, old);

  // 1. Existing symlink vs-pw-link -> siblingDir: captureDirIdentity returns null and sweep does not delete sibling.
  const linkEntry = path.join(fakeCommon, "vs-pw-link");
  fs.symlinkSync(siblingDir, linkEntry);
  assert.equal(captureDirIdentity(linkEntry, { home: fakeHome, platform: "linux" }), null, "captureDirIdentity must reject symlinks");

  const baseId = captureDirIdentity(fakeCommon, { home: fakeHome, platform: "linux" });
  assert.ok(baseId);
  const res1 = sweepStaleSnapRunDirs(baseId, { home: fakeHome, platform: "linux", now: Date.now() });
  assert.equal(res1.removed, 0);
  assert.equal(fs.existsSync(path.join(siblingDir, "keep.txt")), true, "sibling dir must remain intact");

  // 2. Race: vs-pw-race is a real directory during readdirSync, then swapped to a symlink -> siblingDir before openSync.
  const raceEntry = path.join(fakeCommon, "vs-pw-race");
  fs.mkdirSync(raceEntry, { recursive: true });
  fs.utimesSync(raceEntry, old, old);
  const realOpenSync = fs.openSync;
  let swapped = false;
  t.mock.method(fs, "openSync", (p, flags, mode) => {
    if (!swapped && String(p).endsWith("/vs-pw-race")) {
      swapped = true;
      fs.rmSync(raceEntry, { recursive: true, force: true });
      fs.symlinkSync(siblingDir, raceEntry);
    }
    return realOpenSync.call(fs, p, flags, mode);
  });

  const res2 = sweepStaleSnapRunDirs(baseId, { home: fakeHome, platform: "linux", now: Date.now() });
  assert.equal(swapped, true, "expected sweep to open vs-pw-race directly via /proc/self/fd");
  assert.equal(res2.removed, 0, "swapped symlink must not be deleted or followed");
  assert.equal(fs.existsSync(path.join(siblingDir, "keep.txt")), true, "sibling dir must not be deleted after symlink swap");
  assert.equal(fs.lstatSync(raceEntry).isSymbolicLink(), true, "symlink itself must not be removed");
});

test("H2 (Solid550): replacing browser.log with a hard link to an outside file returns empty and leaks 0 bytes", { skip: process.platform !== "linux" }, async () => {
  const root = mkTmp("vs-s550-h2-");
  const secretFile = path.join(root, "outside-secret.txt");
  fs.writeFileSync(secretFile, "HARDLINK_SECRET_DO_NOT_LEAK\n");

  const isoBase = path.join(root, "iso-base");
  fs.mkdirSync(isoBase, { recursive: true });

  // 1. createBrowserIsolation pre-creates browser.log (0600) and rejects hard-linked browser.log (nlink > 1).
  const iso = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: isoBase, isSnap: false });
  try {
    assert.equal(fs.lstatSync(iso.logFile).mode & 0o777, 0o600);

    // Replace browser.log with a hard link to the outside secret file.
    fs.unlinkSync(iso.logFile);
    fs.linkSync(secretFile, iso.logFile);

    const out = formatBrowserCrashLog({
      logFile: iso.logFile,
      isoDir: iso.isoDir,
      isoId: iso.isoId,
      recentLogs: [],
    });
    assert.equal(out, "", "hard-linked browser.log must return empty");
    assert.ok(!out.includes("HARDLINK_SECRET_DO_NOT_LEAK"));
  } finally {
    iso.cleanup();
  }

  // 2. End-to-end crash reporting via withDefaultBrowserExecutable leaks 0 bytes from hard-linked browser.log.
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    process.env.VS_TEST_TMPDIR = isoBase;
    let rawBrowser = null;
    const mod = {
      chromium: {
        launch: async (opts) => {
          const logFlag = opts.args.find((a) => String(a).startsWith("--log-file="));
          const logFile = logFlag.slice("--log-file=".length);
          fs.unlinkSync(logFile);
          fs.linkSync(secretFile, logFile);
          const b = new EventEmitter();
          b.connected = true;
          b.isConnected = () => b.connected;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => { b.connected = false; b.emit("disconnected"); };
          rawBrowser = b;
          return b;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: "/usr/bin/google-chrome",
      applyTmpdir: () => {},
      isolateBrowser: true,
    });
    await wrapped.chromium.launch({ args: ["--no-sandbox"] });
    rawBrowser.connected = false;
    rawBrowser.emit("disconnected");
    assert.equal(warns.length, 0, `expected 0 leaked bytes from hard-linked browser.log, got ${JSON.stringify(warns)}`);
  } finally {
    console.warn = origWarn;
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("M1 (Solid550): removeBoundDir keeps target/child FDs open across rmdirSync and skips mismatched inode", { skip: process.platform !== "linux" }, (t) => {
  // 1. Nested subdirectory replaced with a different empty directory right before rmdirSync must NOT be deleted,
  //    and childFd must still be open when rmdirSync is reached.
  const root = mkTmp("vs-s550-m1-");
  const parent = path.join(root, "parent");
  const target = path.join(parent, "vs-b-m1");
  const sub = path.join(target, "nested-sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "f.txt"), "x");

  const parentId = captureDirIdentity(parent);
  const targetId = captureDirIdentity(target);
  const movedSub = path.join(root, "moved-sub");

  const openFds = new Set();
  const realOpenSync = fs.openSync;
  const realCloseSync = fs.closeSync;
  const realUnlinkSync = fs.unlinkSync;
  const realRmdirSync = fs.rmdirSync;
  let childFdSeen = null;
  let subReplaced = false;
  let rmdirCalledOnSub = false;

  t.mock.method(fs, "openSync", (p, flags, mode) => {
    const fd = realOpenSync.call(fs, p, flags, mode);
    openFds.add(fd);
    if (String(p).endsWith("/nested-sub")) childFdSeen = fd;
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd) => {
    openFds.delete(fd);
    return realCloseSync.call(fs, fd);
  });
  t.mock.method(fs, "unlinkSync", (p) => {
    const res = realUnlinkSync.call(fs, p);
    if (!subReplaced && String(p).endsWith("/f.txt")) {
      subReplaced = true;
      // Swap nested-sub to a brand-new empty directory right after it was emptied, before rmdirSync.
      fs.renameSync(sub, movedSub);
      fs.mkdirSync(sub);
    }
    return res;
  });
  t.mock.method(fs, "rmdirSync", (p) => {
    if (String(p).endsWith("/nested-sub")) rmdirCalledOnSub = true;
    return realRmdirSync.call(fs, p);
  });

  assert.equal(removeBoundDir(targetId, parentId), false, "mismatched nested subdir inode must abort removal");
  assert.equal(subReplaced, true);
  assert.notEqual(childFdSeen, null);
  assert.equal(rmdirCalledOnSub, false, "rmdirSync must not be called on replaced nested subdir");
  assert.equal(fs.existsSync(sub), true, "replacement empty nested subdir must remain intact");

  // 2. Normal removal keeps both childFd and targetFd open until after their respective rmdirSync calls.
  const root2 = mkTmp("vs-s550-m1-ok-");
  const parent2 = path.join(root2, "parent");
  const target2 = path.join(parent2, "vs-b-m1-ok");
  const sub2 = path.join(target2, "sub2");
  fs.mkdirSync(sub2, { recursive: true });
  const parentId2 = captureDirIdentity(parent2);
  const targetId2 = captureDirIdentity(target2);

  const openFds2 = new Set();
  let sub2Fd = null;
  let target2Fd = null;
  let sub2OpenAtRmdir = false;
  let target2OpenAtRmdir = false;

  t.mock.method(fs, "openSync", (p, flags, mode) => {
    const fd = realOpenSync.call(fs, p, flags, mode);
    openFds2.add(fd);
    if (String(p).startsWith("/proc/self/fd/") && String(p).endsWith("/sub2")) sub2Fd = fd;
    if (String(p).startsWith("/proc/self/fd/") && String(p).endsWith("/vs-b-m1-ok")) target2Fd = fd;
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd) => {
    openFds2.delete(fd);
    return realCloseSync.call(fs, fd);
  });
  t.mock.method(fs, "rmdirSync", (p) => {
    if (String(p).endsWith("/sub2")) sub2OpenAtRmdir = openFds2.has(sub2Fd);
    if (String(p).endsWith("/vs-b-m1-ok")) target2OpenAtRmdir = openFds2.has(target2Fd);
    return realRmdirSync.call(fs, p);
  });

  assert.equal(removeBoundDir(targetId2, parentId2), true);
  assert.equal(sub2OpenAtRmdir, true, "childFd must remain open across nested rmdirSync");
  assert.equal(target2OpenAtRmdir, true, "targetFd must remain open across top-level rmdirSync");
  assert.equal(fs.existsSync(target2), false);
});

test("M2 (Solid550): env.TMPDIR pointing to a replaced cachedSnapRunDir invalidates cache and allocates a fresh dir", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-s550-m2-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });

  // 1. Prime cachedSnapRunDir via applySnapSafeTmpdir (which sets targetEnv.TMPDIR to the cached run dir).
  const targetEnv = { TMPDIR: hiddenCache };
  const cachedDir = applySnapSafeTmpdir("/snap/bin/chromium", {
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: hiddenCache },
    targetEnv,
    readHead: () => "",
  });
  assert.ok(cachedDir && cachedDir.startsWith(fs.realpathSync(fakeCommon) + path.sep));
  assert.equal(targetEnv.TMPDIR, cachedDir);

  // 2. Replace cachedDir at the exact same pathname with a brand-new directory (different inode).
  const movedCached = path.join(root, "moved-cached");
  fs.renameSync(cachedDir, movedCached);
  fs.mkdirSync(cachedDir);

  // 3. createBrowserIsolation with env.TMPDIR still naming cachedDir must NOT reuse the replaced directory.
  const iso = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: cachedDir },
    readHead: () => "",
  });
  assert.ok(iso);
  try {
    const allocatedRunDir = path.dirname(iso.isoDir);
    assert.notEqual(allocatedRunDir, cachedDir, "replaced cachedSnapRunDir named by env.TMPDIR must not be reused");
    assert.ok(fs.realpathSync(allocatedRunDir).startsWith(fs.realpathSync(fakeCommon) + path.sep));
    assert.deepEqual(fs.readdirSync(cachedDir), [], "replaced directory must not receive new browser isolation files");
  } finally {
    iso.cleanup();
  }
});

test("M3 (Solid550): isSnapVisibleTmpdir rejects nonexistent TMPDIR and classifies /tmp/..foo as inside /tmp", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-s550-m3-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const existingVisible = path.join(fakeHome, "visible-tmp");
  const nonexistentVisible = path.join(fakeHome, "does-not-exist-tmp");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(existingVisible, { recursive: true });

  // 1. Existing visible dir is accepted; nonexistent dir is rejected.
  assert.equal(isSnapVisibleTmpdir(existingVisible, { home: fakeHome, platform: "linux" }), true);
  assert.equal(isSnapVisibleTmpdir(nonexistentVisible, { home: fakeHome, platform: "linux" }), false);

  // 2. /tmp/..foo is classified as inside /tmp (not outside /tmp).
  assert.equal(isSnapVisibleTmpdir("/tmp/..foo", { home: fakeHome, platform: "linux" }), false);
  assert.equal(
    snapSafeTmpdir({
      exe: "/snap/bin/chromium",
      snap: true,
      tmpdir: "/tmp/..foo",
      home: fakeHome,
      platform: "linux",
      snapCommon: fakeCommon,
    }),
    fs.realpathSync(fakeCommon),
    "/tmp/..foo must be redirected as a /tmp descendant",
  );
  assert.equal(
    snapSafeTmpdir({
      exe: "/snap/bin/chromium",
      snap: true,
      tmpdir: "/tmpfoo",
      home: fakeHome,
      platform: "linux",
      snapCommon: fakeCommon,
    }),
    null,
    "/tmpfoo is not under /tmp",
  );
});

test("H1 (Solid554): createBoundDir rejects non-empty or foreign-uid replacement races and binds identity from fstatSync", { skip: process.platform !== "linux" }, (t) => {
  const root = mkTmp("vs-s554-h1-");
  const base = path.join(root, "base");
  fs.mkdirSync(base, { recursive: true });
  const baseId = captureDirIdentity(base);

  // 1. Replacement race: immediately after mkdirSync creates the child, swap it with a non-empty directory.
  //    createBoundDir must reject the non-empty directory, retry with a fresh name, and leave the victim intact.
  const realMkdirSync = fs.mkdirSync;
  let swappedName = null;
  let swappedDir = null;
  t.mock.method(fs, "mkdirSync", (p, opts) => {
    const res = realMkdirSync.call(fs, p, opts);
    const s = String(p);
    if (!swappedName && s.startsWith("/proc/self/fd/") && s.includes("/vs-h1-")) {
      swappedName = path.basename(s);
      swappedDir = path.join(base, swappedName);
      const decoy = path.join(root, "nonempty-decoy");
      realMkdirSync.call(fs, decoy, { mode: 0o700 });
      fs.writeFileSync(path.join(decoy, "victim.txt"), "do-not-delete");
      fs.rmdirSync(swappedDir);
      fs.renameSync(decoy, swappedDir);
    }
    return res;
  });

  const created = createBoundDir(baseId, "vs-h1-", { ownerPid: process.pid });
  assert.ok(swappedName, "expected mkdirSync to create child via /proc/self/fd");
  assert.notEqual(path.basename(created.path), swappedName, "non-empty replacement directory must be rejected");
  assert.equal(fs.readFileSync(path.join(swappedDir, "victim.txt"), "utf8"), "do-not-delete");

  const st = fs.lstatSync(created.path);
  assert.equal(created.dev, st.dev);
  assert.equal(created.ino, st.ino);
  assert.equal(created.identity.dev, st.dev);
  assert.equal(created.identity.ino, st.ino);
  assert.equal(created.baseDev, baseId.dev);
  assert.equal(created.baseIno, baseId.ino);

  const pidPath = path.join(created.path, SNAP_OWNER_PID_FILE);
  assert.equal(fs.readFileSync(pidPath, "utf8").trim(), String(process.pid));
  assert.equal(fs.lstatSync(pidPath).mode & 0o777, 0o600);
  assert.equal(removeBoundDir(created.identity, baseId), true);
  assert.equal(fs.existsSync(path.join(swappedDir, "victim.txt")), true, "victim dir must remain untouched");

  // 2. Foreign UID race: if fstatSync on the newly opened child dir reports a foreign UID, createBoundDir fails closed.
  const realFstatSync = fs.fstatSync;
  const foreignUid = (typeof process.getuid === "function" ? process.getuid() : 1000) + 1;
  t.mock.method(fs, "mkdirSync", (p, opts) => realMkdirSync.call(fs, p, opts));
  t.mock.method(fs, "fstatSync", (fd) => {
    const fst = realFstatSync.call(fs, fd);
    if (fst.isDirectory() && fst.ino !== baseId.ino) {
      return Object.assign(Object.create(Object.getPrototypeOf(fst)), fst, { uid: foreignUid });
    }
    return fst;
  });
  assert.throws(
    () => createBoundDir(baseId, "vs-h1-uid-", { maxRetries: 2 }),
    /Failed to create verified empty bound directory/,
    "foreign-uid child directory must fail closed",
  );
});

test("M1 (Solid554): formatBrowserCrashLog reads unlinked+recreated browser.log inside verified isoDir while rejecting symlinks, FIFOs, hard links, and replaced isoDir", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-s554-m1-");
  const isoBase = path.join(root, "iso-base");
  fs.mkdirSync(isoBase, { recursive: true });
  const secretFile = path.join(root, "outside-secret.txt");
  fs.writeFileSync(secretFile, "SECRET_SHOULD_NOT_LEAK\n");

  const iso = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: isoBase, isSnap: false });
  try {
    const origIno = fs.lstatSync(iso.logFile).ino;
    // Simulate Chromium startup: hold old inode or create a new file, unlink browser.log, recreate with a new inode.
    const holdFd = fs.openSync(iso.logFile, fs.constants.O_RDONLY);
    try {
      fs.unlinkSync(iso.logFile);
      fs.writeFileSync(iso.logFile, "FATAL:nss_util.cc(146) Recreated Chromium log output\n", { mode: 0o600 });
    } finally {
      fs.closeSync(holdFd);
    }
    const newIno = fs.lstatSync(iso.logFile).ino;
    assert.notEqual(newIno, origIno, "test must exercise a genuinely different inode for recreated browser.log");

    const okOut = formatBrowserCrashLog({ logFile: iso.logFile, isoDir: iso.isoDir, isoId: iso.isoId, recentLogs: [] });
    assert.ok(okOut.includes("Recreated Chromium log output"), `expected recreated browser.log to be read, got: ${okOut}`);

    // 1. Symlink browser.log must be rejected.
    fs.unlinkSync(iso.logFile);
    fs.symlinkSync(secretFile, iso.logFile);
    assert.equal(formatBrowserCrashLog({ logFile: iso.logFile, isoDir: iso.isoDir, isoId: iso.isoId, recentLogs: [] }), "");

    // 2. FIFO browser.log must be rejected without blocking.
    fs.unlinkSync(iso.logFile);
    execFileSync("mkfifo", [iso.logFile]);
    assert.equal(formatBrowserCrashLog({ logFile: iso.logFile, isoDir: iso.isoDir, isoId: iso.isoId, recentLogs: [] }), "");

    // 3. Hard-linked browser.log (nlink > 1) must be rejected.
    fs.unlinkSync(iso.logFile);
    fs.linkSync(secretFile, iso.logFile);
    assert.equal(formatBrowserCrashLog({ logFile: iso.logFile, isoDir: iso.isoDir, isoId: iso.isoId, recentLogs: [] }), "");

    // 4. Replaced isoDir (different inode) must be rejected even with a normal nlink===1 browser.log inside.
    const movedIso = path.join(root, "moved-iso");
    fs.renameSync(iso.isoDir, movedIso);
    fs.mkdirSync(iso.isoDir, { mode: 0o700 });
    fs.writeFileSync(iso.logFile, "SPOOFED_ISO_DIR_LOG\n", { mode: 0o600 });
    assert.equal(formatBrowserCrashLog({ logFile: iso.logFile, isoDir: iso.isoDir, isoId: iso.isoId, recentLogs: [] }), "");
    // Restore original isoDir so cleanup() removes it cleanly.
    fs.rmSync(iso.isoDir, { recursive: true, force: true });
    fs.renameSync(movedIso, iso.isoDir);
  } finally {
    iso.cleanup();
  }
});

test("M2 (Solid554): removeBoundDir uses parent-FD-bound paths so mid-cleanup ancestor swaps cannot redirect removal", { skip: process.platform !== "linux" }, (t) => {
  const root = mkTmp("vs-s554-m2-");
  const anc = path.join(root, "anc");
  const parent = path.join(anc, "parent");
  const target = path.join(parent, "vs-b-m2");
  const nested = path.join(target, "nested");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "a.txt"), "hello");

  const parentId = captureDirIdentity(parent);
  const targetId = captureDirIdentity(target);
  const movedAnc = path.join(root, "anc-moved");

  const realUnlinkSync = fs.unlinkSync;
  const realRmdirSync = fs.rmdirSync;
  const unlinkPaths = [];
  const rmdirPaths = [];
  let swapped = false;

  t.mock.method(fs, "unlinkSync", (p) => {
    unlinkPaths.push(String(p));
    const res = realUnlinkSync.call(fs, p);
    if (!swapped && String(p).endsWith("/a.txt")) {
      swapped = true;
      // Swap ancestor mid-cleanup and plant a decoy tree at the original pathname.
      fs.renameSync(anc, movedAnc);
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, "decoy.txt"), "keep-me");
    }
    return res;
  });
  t.mock.method(fs, "rmdirSync", (p) => {
    rmdirPaths.push(String(p));
    return realRmdirSync.call(fs, p);
  });

  assert.equal(removeBoundDir(targetId, parentId), true);
  assert.equal(swapped, true);
  assert.ok(unlinkPaths.length > 0 && unlinkPaths.every((p) => p.startsWith("/proc/self/fd/")), `expected FD-bound unlinkSync paths, got ${JSON.stringify(unlinkPaths)}`);
  assert.ok(rmdirPaths.length >= 2 && rmdirPaths.every((p) => p.startsWith("/proc/self/fd/")), `expected FD-bound rmdirSync paths, got ${JSON.stringify(rmdirPaths)}`);
  assert.equal(fs.existsSync(path.join(movedAnc, "parent", "vs-b-m2")), false, "bound target must be removed");
  assert.equal(fs.readFileSync(path.join(nested, "decoy.txt"), "utf8"), "keep-me", "decoy at swapped ancestor path must remain untouched");
});

test("M3 (Solid554): after cachedSnapRunDir invalidation, launch preparation overrides TMPDIR for both Node and Chromium", { skip: process.platform !== "linux" }, async () => {
  const root = mkTmp("vs-s554-m3-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });

  // 1. Prime cachedSnapRunDir.
  const primedEnv = { TMPDIR: hiddenCache };
  const cachedDir = applySnapSafeTmpdir("/snap/bin/chromium", {
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: hiddenCache },
    targetEnv: primedEnv,
    readHead: () => "",
  });
  assert.ok(cachedDir);

  // 2. Replace cachedDir at the same pathname with a brand-new empty directory (still snap-visible, different inode).
  const movedCached = path.join(root, "moved-cached");
  fs.renameSync(cachedDir, movedCached);
  fs.mkdirSync(cachedDir, { mode: 0o700 });

  const prevTmpdir = process.env.TMPDIR;
  try {
    // 2a. Launch with explicit caller env containing the rejected cachedDir.
    process.env.TMPDIR = cachedDir;
    const seenOpts = [];
    const mod = {
      chromium: {
        launch: async (opts) => {
          seenOpts.push({ opts, nodeTmpdir: process.env.TMPDIR });
          const b = new EventEmitter();
          b.isConnected = () => true;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => { b.emit("disconnected"); };
          return b;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: "/snap/bin/chromium",
      applyTmpdir: () => {},
      isolateBrowser: true,
      createIsolation: ({ exe, env }) => createBrowserIsolation({
        exe,
        env,
        isSnap: true,
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        readHead: () => "",
      }),
    });

    const b1 = await wrapped.chromium.launch({ env: { TMPDIR: cachedDir, CUSTOM_FLAG: "1" } });
    await b1.close();
    assert.equal(seenOpts.length, 1);
    assert.notEqual(seenOpts[0].nodeTmpdir, cachedDir, "Node process.env.TMPDIR must be updated away from rejected dir");
    assert.notEqual(seenOpts[0].opts.env?.TMPDIR, cachedDir, "Chromium launch env.TMPDIR must be updated away from rejected dir");
    assert.equal(seenOpts[0].opts.env?.TMPDIR, seenOpts[0].nodeTmpdir);
    assert.equal(seenOpts[0].opts.env?.CUSTOM_FLAG, "1");
    assert.ok(fs.realpathSync(seenOpts[0].nodeTmpdir).startsWith(fs.realpathSync(fakeCommon) + path.sep));

    // 2b. Launch without explicit caller env while process.env.TMPDIR still points to the rejected cachedDir.
    process.env.TMPDIR = cachedDir;
    const b2 = await wrapped.chromium.launch({});
    await b2.close();
    assert.equal(seenOpts.length, 2);
    assert.notEqual(seenOpts[1].nodeTmpdir, cachedDir, "Node process.env.TMPDIR must be overridden on implicit-env launch");
    assert.notEqual(seenOpts[1].opts.env?.TMPDIR, cachedDir, "Chromium launch env.TMPDIR must be overridden on implicit-env launch");
    assert.equal(seenOpts[1].opts.env?.TMPDIR, seenOpts[1].nodeTmpdir);
    assert.deepEqual(fs.readdirSync(cachedDir), [], "rejected directory must remain untouched");
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  }
});

test("H1 (Solid558): createBoundDir enforces dev/mode/nlink checks and creates subdirs via open dirFd before closing", { skip: process.platform !== "linux" }, (t) => {
  const root = mkTmp("vs-s558-h1-");
  const base = path.join(root, "base");
  fs.mkdirSync(base, { recursive: true });
  const baseId = captureDirIdentity(base);

  const realOpenSync = fs.openSync;
  const realCloseSync = fs.closeSync;
  const realMkdirSync = fs.mkdirSync;
  const realFstatSync = fs.fstatSync;

  // 1. Subdirs passed to createBoundDir (and createBrowserIsolation) are created via /proc/self/fd/<dirFd>/<sub> while dirFd is open.
  const openFds = new Set();
  const mkdirCalls = [];
  const openMock = t.mock.method(fs, "openSync", (p, flags, mode) => {
    const fd = realOpenSync.call(fs, p, flags, mode);
    openFds.add(fd);
    return fd;
  });
  const closeMock = t.mock.method(fs, "closeSync", (fd) => {
    openFds.delete(fd);
    return realCloseSync.call(fs, fd);
  });
  const mkdirMock = t.mock.method(fs, "mkdirSync", (p, opts) => {
    const s = String(p);
    const m = s.match(/^\/proc\/self\/fd\/(\d+)\/(.+)$/);
    mkdirCalls.push({ path: s, fdOpen: m ? openFds.has(Number(m[1])) : false });
    return realMkdirSync.call(fs, p, opts);
  });

  const iso = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: base, isSnap: false });
  try {
    for (const name of ["home", "data", "config", "cache"]) {
      const subPath = iso.subdirs[name];
      assert.equal(fs.lstatSync(subPath).isDirectory(), true);
      assert.equal(fs.lstatSync(subPath).mode & 0o777, 0o700);
      const fdCall = mkdirCalls.find((c) => c.path.startsWith("/proc/self/fd/") && c.path.endsWith(`/${name}`));
      assert.ok(fdCall && fdCall.fdOpen, `expected ${name} subdir to be created via open /proc/self/fd/<dirFd>/${name}`);
      const pathnameCall = mkdirCalls.find((c) => c.path === subPath);
      assert.equal(pathnameCall, undefined, `must not do pathname-based mkdirSync for ${name} after dirFd closes`);
    }
  } finally {
    iso.cleanup();
    openMock.mock.restore();
    closeMock.mock.restore();
    mkdirMock.mock.restore();
  }

  // 2. Reject cross-device (dev !== baseStat.dev), wrong mode (mode !== 0o700), and non-empty nlink (nlink !== 2).
  let activePatch = null;
  const fstatMock = t.mock.method(fs, "fstatSync", (fd) => {
    const fst = realFstatSync.call(fs, fd);
    if (activePatch && fst.isDirectory() && fst.ino !== baseId.ino) {
      return Object.assign(Object.create(Object.getPrototypeOf(fst)), fst, activePatch);
    }
    return fst;
  });

  try {
    const badCases = [
      { label: "cross-device dev", patch: { dev: baseId.dev + 999 } },
      { label: "non-0o700 mode", patch: { mode: 0o40755 } },
      { label: "nlink !== 2", patch: { nlink: 3 } },
    ];
    for (const { label, patch } of badCases) {
      activePatch = patch;
      assert.throws(
        () => createBoundDir(baseId, "vs-s558-bad-", { maxRetries: 2 }),
        /Failed to create verified empty bound directory/,
        `createBoundDir must reject ${label}`,
      );
    }
  } finally {
    activePatch = null;
    fstatMock.mock.restore();
  }
});

test("M2 (Solid558): valid child TMPDIR does not mask a replaced Node process.env.TMPDIR cached run dir", { skip: process.platform !== "linux" }, async () => {
  const root = mkTmp("vs-s558-m2-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  const validChildTmp = path.join(fakeCommon, "valid-child-tmp");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });
  fs.mkdirSync(validChildTmp, { recursive: true });

  // 1. Prime cachedSnapRunDir and record its identity.
  const primedEnv = { TMPDIR: hiddenCache };
  const cachedDir = applySnapSafeTmpdir("/snap/bin/chromium", {
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: hiddenCache },
    targetEnv: primedEnv,
    readHead: () => "",
  });
  assert.ok(cachedDir);

  // 2. Replace cachedDir at the same pathname with a brand-new directory (different inode, still snap-visible).
  const movedCached = path.join(root, "moved-cached");
  fs.renameSync(cachedDir, movedCached);
  fs.mkdirSync(cachedDir, { mode: 0o700 });

  const prevTmpdir = process.env.TMPDIR;
  try {
    // Node's process.env.TMPDIR points to the replaced cached run dir, while child opts.env.TMPDIR is valid.
    process.env.TMPDIR = cachedDir;
    const seen = [];
    const mod = {
      chromium: {
        launch: async (opts) => {
          seen.push({ nodeTmpdir: process.env.TMPDIR, childTmpdir: opts.env?.TMPDIR, custom: opts.env?.CUSTOM });
          const b = new EventEmitter();
          b.isConnected = () => true;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => { b.emit("disconnected"); };
          return b;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: "/snap/bin/chromium",
      applyTmpdir: () => {},
      isolateBrowser: true,
      createIsolation: ({ exe, env }) => createBrowserIsolation({
        exe,
        env,
        isSnap: true,
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        readHead: () => "",
      }),
    });

    const browser = await wrapped.chromium.launch({ env: { TMPDIR: validChildTmp, CUSTOM: "ok" } });
    await browser.close();

    assert.equal(seen.length, 1);
    assert.notEqual(seen[0].nodeTmpdir, cachedDir, "Node process.env.TMPDIR must be replaced with a fresh snapRunDir");
    assert.ok(
      fs.realpathSync(seen[0].nodeTmpdir).startsWith(fs.realpathSync(fakeCommon) + path.sep),
      `expected fresh Node TMPDIR under ${fakeCommon}, got ${seen[0].nodeTmpdir}`,
    );
    assert.ok(path.basename(seen[0].nodeTmpdir).startsWith(SNAP_RUN_PREFIX));
    assert.equal(seen[0].childTmpdir, validChildTmp, "valid child TMPDIR should remain usable");
    assert.equal(seen[0].custom, "ok");
    assert.deepEqual(fs.readdirSync(cachedDir), [], "replaced cached dir must remain untouched");
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  }
});

test("M3 (Solid558/Solid564 H2): snapCommonDir enforces exact 107-byte Unix socket budget for 6-hex run dir suffixes", { skip: process.platform !== "linux" }, () => {
  const socketTail = "/org.chromium.Chromium.XXXXXX/SingletonSocket";
  const runDirSegmentLen = 1 + SNAP_RUN_PREFIX.length + BOUND_DIR_SUFFIX_LEN;
  assert.equal(BOUND_DIR_SUFFIX_LEN, 6);
  assert.equal(SNAP_COMMON_MAX_LEN, 107 - runDirSegmentLen - socketTail.length);
  assert.equal(SNAP_COMMON_MAX_LEN, 49);

  // Construct virtual home paths so <home>/snap/chromium/common has lengths 45, 49, 50, 54, and 59 bytes.
  const suffix = "/snap/chromium/common"; // 21 bytes
  const homeForLen = (commonLen) => {
    const homeLen = commonLen - suffix.length;
    return "/h/" + "a".repeat(homeLen - 3);
  };

  for (const len of [45, 49]) {
    const homeN = homeForLen(len);
    const commonN = path.join(homeN, "snap", "chromium", "common");
    assert.equal(Buffer.byteLength(commonN, "utf8"), len);
    assert.equal(
      snapCommonDir({ home: homeN, platform: "linux", exists: () => true }),
      commonN,
      `${len}-byte common path fits within 107-byte socket budget and must be accepted`,
    );
  }
  const home49 = homeForLen(49);
  const common49 = path.join(home49, "snap", "chromium", "common");
  assert.equal(Buffer.byteLength(common49, "utf8") + runDirSegmentLen + socketTail.length, 107);

  for (const len of [50, 54, 59]) {
    const homeN = homeForLen(len);
    const commonN = path.join(homeN, "snap", "chromium", "common");
    assert.equal(Buffer.byteLength(commonN, "utf8"), len);
    assert.equal(
      snapCommonDir({ home: homeN, platform: "linux", exists: () => true }),
      null,
      `${len}-byte common path exceeds 107-byte socket budget and must be rejected`,
    );
  }

  // Verify actual createBoundDir run-dir name matches SNAP_RUN_PREFIX + BOUND_DIR_SUFFIX_LEN.
  const base = mkTmp("vs-s558-m3-");
  const created = createBoundDir(base, SNAP_RUN_PREFIX);
  try {
    const name = path.basename(created.path);
    assert.equal(name.length, SNAP_RUN_PREFIX.length + BOUND_DIR_SUFFIX_LEN);
    const maxSocketPath = `${common49}/${name}${socketTail}`;
    assert.equal(Buffer.byteLength(maxSocketPath, "utf8"), 107);
  } finally {
    removeBoundDir(created.identity, captureDirIdentity(base));
  }
});

test("L1 (Solid558): Linux bound cleanup removes files and subdirectories containing literal backslashes", { skip: process.platform !== "linux" }, () => {
  const base = mkTmp("vs-s558-l1-");
  const iso = createBrowserIsolation({ exe: "/usr/bin/google-chrome", baseDir: base, isSnap: false });
  const backslashFile = path.join(iso.isoDir, "weird\\name.txt");
  const backslashSubdir = path.join(iso.isoDir, "sub\\dir");
  const backslashNested = path.join(backslashSubdir, "inner\\leaf.txt");
  fs.writeFileSync(backslashFile, "backslash-file");
  fs.mkdirSync(backslashSubdir, { mode: 0o700 });
  fs.writeFileSync(backslashNested, "nested-backslash-file");

  assert.equal(fs.existsSync(backslashFile), true);
  assert.equal(fs.existsSync(backslashNested), true);

  iso.cleanup();
  assert.equal(fs.existsSync(iso.isoDir), false, "isolation dir with backslash filenames must be removed cleanly on Linux");
});

test("H2 (Solid561): launch.sh is created exclusively via open dirFd with O_EXCL|O_NOFOLLOW and 0o700, never overwriting symlinks or existing files", { skip: process.platform !== "linux" }, (t) => {
  const base = mkTmp("vs-s561-h2-");
  const victim = path.join(base, "victim.txt");
  fs.writeFileSync(victim, "ORIGINAL_VICTIM_CONTENT");

  const realOpenSync = fs.openSync;
  const realCloseSync = fs.closeSync;
  const realWriteFileSync = fs.writeFileSync;

  const openFds = new Set();
  const launchOpenCalls = [];
  const wrapperWriteFileCalls = [];
  let injectMode = null;

  const openMock = t.mock.method(fs, "openSync", (p, flags, mode) => {
    const s = String(p);
    const m = s.match(/^\/proc\/self\/fd\/(\d+)\/launch\.sh$/);
    if (m) {
      if (injectMode === "symlink") {
        fs.symlinkSync(victim, `${s}`);
      } else if (injectMode === "existing") {
        const seedFd = realOpenSync.call(fs, s, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
        try { fs.writeSync(seedFd, "PREEXISTING_SENTINEL"); } finally { realCloseSync.call(fs, seedFd); }
      }
      launchOpenCalls.push({
        path: s,
        flags,
        mode,
        fdOpen: openFds.has(Number(m[1])),
      });
    }
    const fd = realOpenSync.call(fs, p, flags, mode);
    openFds.add(fd);
    return fd;
  });
  const closeMock = t.mock.method(fs, "closeSync", (fd) => {
    openFds.delete(fd);
    return realCloseSync.call(fs, fd);
  });
  const writeFileMock = t.mock.method(fs, "writeFileSync", (p, data, opts) => {
    if (String(p).endsWith("/launch.sh")) wrapperWriteFileCalls.push(String(p));
    return realWriteFileSync.call(fs, p, data, opts);
  });

  try {
    // 1. Normal snap isolation creates launch.sh exclusively through open dirFd with 0o700 and no pathname writeFileSync.
    const iso = createBrowserIsolation({ exe: "/snap/bin/chromium", baseDir: base, isSnap: true, readHead: () => "" });
    try {
      assert.equal(launchOpenCalls.length, 1);
      const call = launchOpenCalls[0];
      assert.equal(call.fdOpen, true, "launch.sh must be opened while dirFd is still open");
      const requiredFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
      assert.equal(call.flags & requiredFlags, requiredFlags, "launch.sh must use O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW");
      assert.equal(call.mode, 0o700);
      assert.deepEqual(wrapperWriteFileCalls, [], "launch.sh must never be written by pathname via writeFileSync");
      const st = fs.lstatSync(iso.wrapperPath);
      assert.equal(st.isFile() && !st.isSymbolicLink() && st.nlink === 1, true);
      assert.equal(st.mode & 0o777, 0o700);
      const body = fs.readFileSync(iso.wrapperPath, "utf8");
      assert.ok(body.includes(`VS_ISO_DIR='${iso.isoDir}'`));
    } finally {
      iso.cleanup();
    }

    // 2. Pre-existing symlink at launch.sh cannot be followed or truncate outside file.
    injectMode = "symlink";
    launchOpenCalls.length = 0;
    assert.throws(
      () => createBrowserIsolation({ exe: "/snap/bin/chromium", baseDir: base, isSnap: true, readHead: () => "" }),
      /Failed to create verified empty bound directory/,
    );
    assert.equal(fs.readFileSync(victim, "utf8"), "ORIGINAL_VICTIM_CONTENT");

    // 3. Pre-existing regular file at launch.sh cannot be overwritten.
    injectMode = "existing";
    launchOpenCalls.length = 0;
    assert.throws(
      () => createBoundDir(captureDirIdentity(base), "vs-s561-file-", {
        maxRetries: 2,
        files: [{ name: "launch.sh", content: "#!/bin/sh\necho overwritten\n", mode: 0o700 }],
      }),
      /Failed to create verified empty bound directory/,
    );
    const createdDirs = fs.readdirSync(base).filter((n) => n.startsWith("vs-s561-file-"));
    assert.ok(createdDirs.length > 0);
    for (const d of createdDirs) {
      const f = path.join(base, d, "launch.sh");
      assert.equal(fs.readFileSync(f, "utf8"), "PREEXISTING_SENTINEL");
    }
  } finally {
    injectMode = null;
    openMock.mock.restore();
    closeMock.mock.restore();
    writeFileMock.mock.restore();
  }
});

test("M2 (Solid561/Solid564 H2): snapCommonDir enforces SNAP_COMMON_MAX_LEN on the canonical realpathSync path", { skip: process.platform !== "linux" }, (t) => {
  const shortHome = "/h/s";
  const shortCommon = path.join(shortHome, "snap", "chromium", "common"); // 25 bytes <= 49
  const longHome = "/h/s/real-home-dir";
  const longCommon = path.join(longHome, "snap", "chromium", "common-very-long-target"); // 56 bytes > 49
  const exactHome = "/h/r";
  const exactCommon = path.join(exactHome, "snap", "chromium", "common-12345678901234567890123"); // 49 bytes
  assert.ok(Buffer.byteLength(shortCommon, "utf8") <= SNAP_COMMON_MAX_LEN);
  assert.ok(Buffer.byteLength(longCommon, "utf8") > SNAP_COMMON_MAX_LEN);
  assert.equal(Buffer.byteLength(exactCommon, "utf8"), SNAP_COMMON_MAX_LEN);

  let mode = "too-long";
  const realLstatSync = fs.lstatSync;
  const realStatSync = fs.statSync;
  const realRealpathSync = fs.realpathSync;
  const makeStat = ({ dir = true, symlink = false } = {}) => ({
    isDirectory: () => dir,
    isSymbolicLink: () => symlink,
  });

  const lstatMock = t.mock.method(fs, "lstatSync", (p) => {
    const s = String(p);
    if (s === shortCommon) return makeStat({ dir: false, symlink: true });
    if (s === shortHome || s === longHome || s === exactHome) return makeStat({ dir: true });
    return realLstatSync.call(fs, p);
  });
  const statMock = t.mock.method(fs, "statSync", (p) => {
    if (String(p) === shortCommon) return makeStat({ dir: true });
    return realStatSync.call(fs, p);
  });
  const realpathMock = t.mock.method(fs, "realpathSync", (p) => {
    const s = String(p);
    if (mode === "too-long") {
      if (s === shortHome) return longHome;
      if (s === shortCommon) return longCommon;
    } else if (mode === "exact") {
      if (s === shortHome) return exactHome;
      if (s === shortCommon) return exactCommon;
    }
    return realRealpathSync.call(fs, p);
  });

  try {
    // Short symlink (25 bytes) resolving to >49-byte canonical path must be rejected.
    mode = "too-long";
    assert.equal(
      snapCommonDir({ home: shortHome, platform: "linux", exists: (p) => p === shortCommon }),
      null,
      "short symlink resolving past SNAP_COMMON_MAX_LEN must be rejected",
    );

    // Solid689 M2: a symlinked common dir is rejected outright, even when its canonical path would fit.
    mode = "exact";
    assert.equal(
      snapCommonDir({ home: shortHome, platform: "linux", exists: (p) => p === shortCommon }),
      null,
      "symlinked common dir must be rejected even when the canonical path fits",
    );
  } finally {
    lstatMock.mock.restore();
    statMock.mock.restore();
    realpathMock.mock.restore();
  }
});

test("M3 (Solid561): /var/tmp is treated as not snap-visible and redirected away for snap Chromium", { skip: process.platform !== "linux" }, async () => {
  const root = mkTmp("vs-s561-m3-");
  const fakeHome = path.join(root, "home");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const linkToVarTmp = path.join(fakeHome, "link-var-tmp");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.symlinkSync("/var/tmp", linkToVarTmp);

  // 1. Direct /var/tmp, /var/tmp/sub, /var/tmp/..foo, and symlink -> /var/tmp are not snap-visible.
  for (const bad of ["/var/tmp", "/var/tmp/sub", "/var/tmp/..foo", linkToVarTmp]) {
    assert.equal(isSnapVisibleTmpdir(bad, { home: fakeHome, platform: "linux" }), false, `expected ${bad} to be rejected as not snap-visible`);
    assert.equal(
      snapSafeTmpdir({ exe: "/snap/bin/chromium", snap: true, tmpdir: bad, home: fakeHome, platform: "linux", snapCommon: fakeCommon }),
      fakeCommon,
      `expected ${bad} to redirect to snapCommon`,
    );
    assert.equal(
      snapSafeTmpdir({ exe: "/snap/bin/chromium", snap: true, tmpdir: bad, home: fakeHome, platform: "linux", snapCommon: null }),
      "/tmp",
      `expected ${bad} to fall back to /tmp when snapCommon is unavailable`,
    );
  }

  // Sibling prefix /var/tmpfoo is not under /var/tmp.
  assert.equal(
    snapSafeTmpdir({ exe: "/snap/bin/chromium", snap: true, tmpdir: "/var/tmpfoo", home: fakeHome, platform: "linux", snapCommon: fakeCommon }),
    null,
  );

  // 2. End-to-end snap launch redirects TMPDIR=/var/tmp to a vs-pw-* dir under fakeCommon.
  const prevTmpdir = process.env.TMPDIR;
  try {
    process.env.TMPDIR = "/var/tmp";
    const seen = [];
    const mod = {
      chromium: {
        launch: async (opts) => {
          seen.push({ nodeTmpdir: process.env.TMPDIR, childTmpdir: opts.env?.TMPDIR });
          const b = new EventEmitter();
          b.isConnected = () => true;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => { b.emit("disconnected"); };
          return b;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, {
      exe: "/snap/bin/chromium",
      applyTmpdir: () => {},
      isolateBrowser: true,
      createIsolation: ({ exe, env }) => createBrowserIsolation({
        exe,
        env,
        isSnap: true,
        platform: "linux",
        home: fakeHome,
        snapCommon: fakeCommon,
        readHead: () => "",
      }),
    });

    const b = await wrapped.chromium.launch({ env: { TMPDIR: "/var/tmp" } });
    await b.close();
    assert.equal(seen.length, 1);
    assert.ok(seen[0].nodeTmpdir.startsWith(fs.realpathSync(fakeCommon) + path.sep), `expected Node TMPDIR under ${fakeCommon}, got ${seen[0].nodeTmpdir}`);
    assert.ok(seen[0].childTmpdir.startsWith(fs.realpathSync(fakeCommon) + path.sep), `expected child TMPDIR under ${fakeCommon}, got ${seen[0].childTmpdir}`);
    assert.ok(path.basename(seen[0].nodeTmpdir).startsWith(SNAP_RUN_PREFIX));
    assert.ok(path.basename(seen[0].childTmpdir).startsWith(SNAP_RUN_PREFIX));
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  }
});

test("M1 (Solid564): closeBrowser captures, persists, and warns browser.log diagnostic before removing isoDir when close() rejects", async () => {
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const isoRoot = mkTmp("vs-s564-m1-");
  const warns = [];
  const origWarn = console.warn;
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
    let seenIsoDir = null;
    let seenLogFile = null;
    let isoExistedDuringWarn = false;
    console.warn = (...a) => {
      if (seenIsoDir && fs.existsSync(seenIsoDir)) isoExistedDuringWarn = true;
      warns.push(a.join(" "));
    };
    const mod = {
      chromium: {
        launch: async (opts) => {
          const flag = opts.args?.find((a) => String(a).startsWith("--log-file="));
          assert.ok(flag, "expected --log-file flag on isolated launch");
          seenLogFile = flag.slice("--log-file=".length);
          seenIsoDir = path.dirname(seenLogFile);
          fs.writeFileSync(seenLogFile, "close-failure-diagnostic\n");
          const b = new EventEmitter();
          b.isConnected = () => true;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => {
            throw new Error("close RPC failed");
          };
          return b;
        },
      },
    };
    const wrapped = withDefaultBrowserExecutable(mod, { exe: "/usr/bin/google-chrome", applyTmpdir: () => {}, isolateBrowser: true });
    const browser = await wrapped.chromium.launch({ headless: true, args: ["--no-sandbox"] });
    assert.ok(seenIsoDir && fs.existsSync(seenIsoDir));

    await closeBrowser(browser);

    assert.equal(fs.existsSync(seenIsoDir), false, "isoDir must be removed after closeBrowser");
    assert.equal(isoExistedDuringWarn, true, "diagnostic warning must fire before isoDir is removed");
    const matching = warns.find((w) => w.includes("close-failure-diagnostic"));
    assert.ok(matching, `expected close-failure-diagnostic warning, got: ${JSON.stringify(warns)}`);
    const savedMatch = matching.match(/\(log:\s*([^)]+)\)/);
    assert.ok(savedMatch, `expected persisted crash log path in warning, got: ${matching}`);
    assert.ok(fs.existsSync(savedMatch[1]), "persisted crash log file must exist");
    const savedBody = fs.readFileSync(savedMatch[1], "utf8");
    assert.ok(savedBody.includes("close-failure-diagnostic"), "persisted crash log must contain browser.log diagnostic");
  } finally {
    console.warn = origWarn;
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("M1 (Solid567): closeBrowser and persistentContext preserve browser.log when disconnected/close fires before close() rejects", async () => {
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const isoRoot = mkTmp("vs-s567-m1-");
  const origWarn = console.warn;
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
    // (a) Regular browser emits `disconnected` before `close()` rejects.
    const warnsA = [];
    let isoDirA = null;
    let isoExistedDuringWarnA = false;
    console.warn = (...a) => {
      if (isoDirA && fs.existsSync(isoDirA)) isoExistedDuringWarnA = true;
      warnsA.push(a.join(" "));
    };
    const modA = {
      chromium: {
        launch: async (opts) => {
          const logFile = opts.args.find((a) => String(a).startsWith("--log-file=")).slice("--log-file=".length);
          isoDirA = path.dirname(logFile);
          fs.writeFileSync(logFile, "disconnect-before-close-reject\n");
          const b = new EventEmitter();
          b.isConnected = () => true;
          b.newContext = async () => ({ browser: () => b });
          b.close = async () => {
            b.emit("disconnected");
            throw new Error("close rejected after disconnect");
          };
          return b;
        },
      },
    };
    const wrappedA = withDefaultBrowserExecutable(modA, { exe: "/usr/bin/google-chrome", applyTmpdir: () => {}, isolateBrowser: true });
    const browserA = await wrappedA.chromium.launch({ headless: true, args: ["--no-sandbox"] });
    await closeBrowser(browserA);
    assert.equal(fs.existsSync(isoDirA), false, "isoDir cleaned up after closeBrowser settles");
    assert.equal(isoExistedDuringWarnA, true, "browser.log must still exist when warning fires");
    const matchA = warnsA.find((w) => w.includes("disconnect-before-close-reject"));
    assert.ok(matchA, `expected disconnect-before-close-reject in ${JSON.stringify(warnsA)}`);
    const savedA = matchA.match(/\(log:\s*([^)]+)\)/)?.[1];
    assert.ok(savedA && fs.readFileSync(savedA, "utf8").includes("disconnect-before-close-reject"));

    // (b) Persistent context writes to browser.log, emits `close`, and `close()` rejects.
    const warnsB = [];
    let isoDirB = null;
    let isoExistedDuringWarnB = false;
    console.warn = (...a) => {
      if (isoDirB && fs.existsSync(isoDirB)) isoExistedDuringWarnB = true;
      warnsB.push(a.join(" "));
    };
    const modB = {
      chromium: {
        launch: async () => { throw new Error("unused"); },
        launchPersistentContext: async (_dir, opts) => {
          const logFile = opts.args.find((a) => String(a).startsWith("--log-file=")).slice("--log-file=".length);
          isoDirB = path.dirname(logFile);
          const ctx = new EventEmitter();
          ctx.close = async () => {
            fs.writeFileSync(logFile, "persistent-close-failure-log\n");
            ctx.emit("close");
            throw new Error("persistent close rejected");
          };
          return ctx;
        },
      },
    };
    const wrappedB = withDefaultBrowserExecutable(modB, { exe: "/usr/bin/google-chrome", applyTmpdir: () => {}, isolateBrowser: true });
    const pctx = await wrappedB.chromium.launchPersistentContext(path.join(isoRoot, "prof"), { args: [] });
    await assert.rejects(() => pctx.close(), /persistent close rejected/);
    assert.equal(fs.existsSync(isoDirB), false, "persistent isoDir cleaned up after close settles");
    assert.equal(isoExistedDuringWarnB, true, "persistent browser.log must still exist when warning fires");
    const matchB = warnsB.find((w) => w.includes("persistent-close-failure-log"));
    assert.ok(matchB, `expected persistent-close-failure-log in ${JSON.stringify(warnsB)}`);
    const savedB = matchB.match(/\(log:\s*([^)]+)\)/)?.[1];
    assert.ok(savedB && fs.readFileSync(savedB, "utf8").includes("persistent-close-failure-log"));
  } finally {
    console.warn = origWarn;
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("M2 (Solid567): createBrowserIsolation overrides inherited CHROME_CONFIG_HOME and CHROME_USER_DATA_DIR for non-snap and snap", () => {
  const base = mkTmp("vs-s567-m2-");
  const inheritedConfig = path.join(base, "shared-config");
  const inheritedUdd = path.join(base, "shared-udd");

  for (const isSnap of [false, true]) {
    const iso = createBrowserIsolation({
      exe: isSnap ? "/snap/bin/chromium" : "/usr/bin/google-chrome",
      baseDir: base,
      isSnap,
      readHead: () => "",
    });
    try {
      const noUdd = iso.applyOptions({
        args: ["--no-sandbox"],
        env: { CHROME_CONFIG_HOME: inheritedConfig, CHROME_USER_DATA_DIR: inheritedUdd },
      });
      assert.equal(noUdd.env.CHROME_CONFIG_HOME, iso.subdirs.config);
      assert.equal(noUdd.env.CHROME_USER_DATA_DIR, iso.subdirs.userData);
      assert.ok(fs.statSync(iso.subdirs.userData).isDirectory());

      const withUdd = iso.applyOptions({
        args: ["--no-sandbox", "--user-data-dir=/custom/prof"],
        env: { CHROME_CONFIG_HOME: inheritedConfig, CHROME_USER_DATA_DIR: inheritedUdd },
      });
      assert.equal(withUdd.env.CHROME_CONFIG_HOME, iso.subdirs.config);
      assert.equal(withUdd.env.CHROME_USER_DATA_DIR, undefined);
      if (isSnap) {
        assert.equal(withUdd.env.VS_CLEAR_CHROME_USER_DATA_DIR, "1");
        const script = fs.readFileSync(iso.wrapperPath, "utf8");
        assert.ok(script.includes('export CHROME_CONFIG_HOME="$VS_ISO_DIR/config"'));
        assert.ok(script.includes("unset CHROME_USER_DATA_DIR"));
        assert.ok(script.includes('export CHROME_USER_DATA_DIR="$VS_ISO_DIR/user-data"'));
      }
    } finally {
      iso.cleanup();
    }
  }
});

test("M1 (Solid570): concurrent close() calls keep browser.log intact until all closes settle", async () => {
  const isoRoot = mkTmp("vs-s570-m1-");
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const origWarn = console.warn;
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
    // (a) wrapBrowser: second close() resolves while first close() is pending and then rejects.
    const warnsA = [];
    let isoDirA = null;
    let isoExistedDuringWarnA = false;
    console.warn = (...a) => {
      if (isoDirA && fs.existsSync(isoDirA)) isoExistedDuringWarnA = true;
      warnsA.push(a.join(" "));
    };
    let rejectFirstA;
    let callNumA = 0;
    const modA = {
      chromium: {
        launch: async (opts) => {
          const logFile = opts.args.find((a) => String(a).startsWith("--log-file=")).slice("--log-file=".length);
          isoDirA = path.dirname(logFile);
          fs.writeFileSync(logFile, "concurrent-wrap-close-log\n");
          const b = new EventEmitter();
          b.isConnected = () => true;
          b.newContext = async () => ({ browser: () => b });
          b.close = () => {
            callNumA++;
            if (callNumA === 1) {
              return new Promise((_res, rej) => { rejectFirstA = rej; });
            }
            return Promise.resolve();
          };
          return b;
        },
      },
    };
    const wrappedA = withDefaultBrowserExecutable(modA, { exe: "/usr/bin/google-chrome", applyTmpdir: () => {}, isolateBrowser: true });
    const browserA = await wrappedA.chromium.launch({ headless: true, args: ["--no-sandbox"] });
    const p1A = browserA.close();
    const p2A = browserA.close();
    await p2A;
    assert.equal(fs.existsSync(isoDirA), true, "wrapBrowser isoDir must survive while first close() is still pending");
    rejectFirstA(new Error("first close rejected"));
    await assert.rejects(() => p1A, /first close rejected/);
    assert.equal(fs.existsSync(isoDirA), false, "wrapBrowser isoDir cleaned up after all concurrent closes settle");
    assert.equal(isoExistedDuringWarnA, true, "browser.log must still exist when warning fires");
    const matchA = warnsA.find((w) => w.includes("concurrent-wrap-close-log"));
    assert.ok(matchA, `expected concurrent-wrap-close-log in ${JSON.stringify(warnsA)}`);
    const savedA = matchA.match(/\(log:\s*([^)]+)\)/)?.[1];
    assert.ok(savedA && fs.readFileSync(savedA, "utf8").includes("concurrent-wrap-close-log"));

    // (b) bindIsolatedClose: second close() resolves while first close() is pending and then rejects.
    const warnsB = [];
    let isoDirB = null;
    let isoExistedDuringWarnB = false;
    console.warn = (...a) => {
      if (isoDirB && fs.existsSync(isoDirB)) isoExistedDuringWarnB = true;
      warnsB.push(a.join(" "));
    };
    let rejectFirstB;
    let callNumB = 0;
    const modB = {
      chromium: {
        launch: async () => { throw new Error("unused"); },
        launchPersistentContext: async (_dir, opts) => {
          const logFile = opts.args.find((a) => String(a).startsWith("--log-file=")).slice("--log-file=".length);
          isoDirB = path.dirname(logFile);
          fs.writeFileSync(logFile, "concurrent-persistent-close-log\n");
          const ctx = new EventEmitter();
          ctx.close = () => {
            callNumB++;
            if (callNumB === 1) {
              return new Promise((_res, rej) => { rejectFirstB = rej; });
            }
            return Promise.resolve();
          };
          return ctx;
        },
      },
    };
    const wrappedB = withDefaultBrowserExecutable(modB, { exe: "/usr/bin/google-chrome", applyTmpdir: () => {}, isolateBrowser: true });
    const pctx = await wrappedB.chromium.launchPersistentContext(path.join(isoRoot, "prof"), { args: [] });
    const p1B = pctx.close();
    const p2B = pctx.close();
    await p2B;
    assert.equal(fs.existsSync(isoDirB), true, "bindIsolatedClose isoDir must survive while first close() is still pending");
    rejectFirstB(new Error("first persistent close rejected"));
    await assert.rejects(() => p1B, /first persistent close rejected/);
    assert.equal(fs.existsSync(isoDirB), false, "bindIsolatedClose isoDir cleaned up after all concurrent closes settle");
    assert.equal(isoExistedDuringWarnB, true, "persistent browser.log must still exist when warning fires");
    const matchB = warnsB.find((w) => w.includes("concurrent-persistent-close-log"));
    assert.ok(matchB, `expected concurrent-persistent-close-log in ${JSON.stringify(warnsB)}`);
    const savedB = matchB.match(/\(log:\s*([^)]+)\)/)?.[1];
    assert.ok(savedB && fs.readFileSync(savedB, "utf8").includes("concurrent-persistent-close-log"));
  } finally {
    console.warn = origWarn;
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("M1 (Solid573): overlapping closeBrowser() calls share activeCloseCount and preserve browser.log", async () => {
  const isoRoot = mkTmp("vs-s573-m1-");
  const prevTmp = process.env.VS_TEST_TMPDIR;
  const origWarn = console.warn;
  try {
    process.env.VS_TEST_TMPDIR = isoRoot;
    // (a) wrapBrowser: second closeBrowser() resolves before first closeBrowser() rejects.
    const warnsA = [];
    let isoDirA = null;
    let isoExistedDuringWarnA = false;
    console.warn = (...a) => {
      if (isoDirA && fs.existsSync(isoDirA)) isoExistedDuringWarnA = true;
      warnsA.push(a.join(" "));
    };
    let rejectFirstA;
    let callNumA = 0;
    const modA = {
      chromium: {
        launch: async (opts) => {
          const logFile = opts.args.find((a) => String(a).startsWith("--log-file=")).slice("--log-file=".length);
          isoDirA = path.dirname(logFile);
          fs.writeFileSync(logFile, "overlapping-closeBrowser-wrap-log\n");
          const b = new EventEmitter();
          b.isConnected = () => true;
          b.newContext = async () => ({ browser: () => b });
          b.close = () => {
            callNumA++;
            if (callNumA === 1) {
              return new Promise((_res, rej) => { rejectFirstA = rej; });
            }
            return Promise.resolve();
          };
          return b;
        },
      },
    };
    const wrappedA = withDefaultBrowserExecutable(modA, { exe: "/usr/bin/google-chrome", applyTmpdir: () => {}, isolateBrowser: true });
    const browserA = await wrappedA.chromium.launch({ headless: true, args: ["--no-sandbox"] });
    const p1A = closeBrowser(browserA);
    const p2A = closeBrowser(browserA);
    await p2A;
    assert.equal(fs.existsSync(isoDirA), true, "wrapBrowser isoDir must survive while first closeBrowser() is still pending");
    rejectFirstA(new Error("first closeBrowser rejected"));
    await p1A;
    assert.equal(fs.existsSync(isoDirA), false, "wrapBrowser isoDir cleaned up after all overlapping closeBrowser() calls settle");
    assert.equal(isoExistedDuringWarnA, true, "browser.log must still exist when warning fires");
    const matchA = warnsA.find((w) => w.includes("overlapping-closeBrowser-wrap-log"));
    assert.ok(matchA, `expected overlapping-closeBrowser-wrap-log in ${JSON.stringify(warnsA)}`);
    const savedA = matchA.match(/\(log:\s*([^)]+)\)/)?.[1];
    assert.ok(savedA && fs.readFileSync(savedA, "utf8").includes("overlapping-closeBrowser-wrap-log"));

    // (b) bindIsolatedClose: second closeBrowser() resolves before first closeBrowser() rejects.
    const warnsB = [];
    let isoDirB = null;
    let isoExistedDuringWarnB = false;
    console.warn = (...a) => {
      if (isoDirB && fs.existsSync(isoDirB)) isoExistedDuringWarnB = true;
      warnsB.push(a.join(" "));
    };
    let rejectFirstB;
    let callNumB = 0;
    const modB = {
      chromium: {
        launch: async () => { throw new Error("unused"); },
        launchPersistentContext: async (_dir, opts) => {
          const logFile = opts.args.find((a) => String(a).startsWith("--log-file=")).slice("--log-file=".length);
          isoDirB = path.dirname(logFile);
          fs.writeFileSync(logFile, "overlapping-closeBrowser-persistent-log\n");
          const ctx = new EventEmitter();
          ctx.close = () => {
            callNumB++;
            if (callNumB === 1) {
              return new Promise((_res, rej) => { rejectFirstB = rej; });
            }
            return Promise.resolve();
          };
          return ctx;
        },
      },
    };
    const wrappedB = withDefaultBrowserExecutable(modB, { exe: "/usr/bin/google-chrome", applyTmpdir: () => {}, isolateBrowser: true });
    const pctx = await wrappedB.chromium.launchPersistentContext(path.join(isoRoot, "prof"), { args: [] });
    const p1B = closeBrowser(pctx);
    const p2B = closeBrowser(pctx);
    await p2B;
    assert.equal(fs.existsSync(isoDirB), true, "bindIsolatedClose isoDir must survive while first closeBrowser() is still pending");
    rejectFirstB(new Error("first persistent closeBrowser rejected"));
    await p1B;
    assert.equal(fs.existsSync(isoDirB), false, "bindIsolatedClose isoDir cleaned up after all overlapping closeBrowser() calls settle");
    assert.equal(isoExistedDuringWarnB, true, "persistent browser.log must still exist when warning fires");
    const matchB = warnsB.find((w) => w.includes("overlapping-closeBrowser-persistent-log"));
    assert.ok(matchB, `expected overlapping-closeBrowser-persistent-log in ${JSON.stringify(warnsB)}`);
    const savedB = matchB.match(/\(log:\s*([^)]+)\)/)?.[1];
    assert.ok(savedB && fs.readFileSync(savedB, "utf8").includes("overlapping-closeBrowser-persistent-log"));
  } finally {
    console.warn = origWarn;
    if (prevTmp === undefined) delete process.env.VS_TEST_TMPDIR;
    else process.env.VS_TEST_TMPDIR = prevTmp;
  }
});

test("M2 (Solid573): Playwright snap isolation rewrites /tmp and /var/tmp --user-data-dir into isoDir/profile", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-s573-m2-home-");
  const fakeCommon = path.join(fakeHome, "snap", "chromium", "common");
  const visibleProf = path.join(fakeHome, "visible-prof");
  fs.mkdirSync(fakeCommon, { recursive: true });
  fs.mkdirSync(visibleProf, { recursive: true });

  const iso = createBrowserIsolation({
    exe: "/snap/bin/chromium",
    isSnap: true,
    platform: "linux",
    home: fakeHome,
    snapCommon: fakeCommon,
    env: { TMPDIR: "/tmp" },
    readHead: () => "",
  });
  assert.ok(iso);
  try {
    const expectedProfile = path.join(iso.isoDir, "profile");
    assert.equal(iso.resolveUserDataDir("/tmp/pw-direct-tmp"), expectedProfile);
    assert.equal(iso.resolveUserDataDir("/var/tmp/pw-direct-vartmp"), expectedProfile);
    assert.equal(iso.resolveUserDataDir(visibleProf), visibleProf);

    const opts = iso.applyOptions({
      ignoreDefaultArgs: true,
      args: [
        "--user-data-dir=/tmp/pw-arg-tmp",
        "--user-data-dir", "/var/tmp/pw-arg-vartmp",
        `--user-data-dir=${visibleProf}`,
        "--",
        "--user-data-dir=/tmp/after-dash",
      ],
    });
    assert.deepEqual(opts.args, [
      `--user-data-dir=${expectedProfile}`,
      "--user-data-dir", expectedProfile,
      `--user-data-dir=${visibleProf}`,
      "--",
      "--user-data-dir=/tmp/after-dash",
    ]);
  } finally {
    iso.cleanup();
  }
});

test("M4 (Solid573): Playwright and worker shim resolve snap run chromium-alt identically", () => {
  const wrapper = "/custom/bin/chromium-browser";
  for (const head of [
    '#!/bin/sh\nexec snap run chromium-alt "$@"\n',
    '#!/bin/sh\nexec "snap" "run" "chromium-alt" "$@"\n',
    '#!/bin/sh\nexec /usr/bin/snap run --beta chromium-alt "$@"\n',
  ]) {
    assert.equal(resolveSnapNameFromBinary(wrapper, { readHead: () => head }), "chromium-alt");
    assert.equal(resolveSnapName(wrapper, { readHead: () => head }), "chromium-alt");
  }
  const existsWithLauncher = (p) =>
    p === "/snap/chromium-alt/current/bin/chromium.launcher" || p === wrapper || p === "/usr/bin/snap";
  assert.equal(
    resolveSnapName(wrapper, { exists: existsWithLauncher, readHead: () => '#!/bin/sh\nexec snap run chromium-alt "$@"\n' }),
    "chromium-alt",
  );
  // Unresolvable dynamic snap name fails closed instead of silently picking chromium.
  assert.equal(
    resolveSnapName(wrapper, { readHead: () => '#!/bin/sh\nexec snap run "$TARGET_SNAP" "$@"\n' }),
    null,
  );
});

test("H1 & M1 (Solid577): backslash-newline snap wrappers match and missing wrapper snap app fails closed", () => {
  const wrapper = "/custom/bin/chromium-browser";
  const contHead = '#!/bin/sh\nexec snap \\\n  run chromium "$@"\n';
  assert.equal(resolveSnapNameFromBinary(wrapper, { readHead: () => contHead }), "chromium");
  assert.equal(resolveSnapName(wrapper, { readHead: () => contHead }), "chromium");

  // Even when the default `chromium` snap IS installed, a wrapper explicitly naming an uninstalled
  // snap app must fail closed (return null) instead of substituting `chromium`.
  const existsOnlyDefaultChromium = (p) =>
    p === wrapper ||
    p === "/usr/bin/snap" ||
    p === "/snap/chromium/current/bin/chromium.launcher";

  for (const head of [
    '#!/bin/sh\nexec snap run chromium-missing "$@"\n',
    '#!/bin/sh\nexec snap \\\n  run chromium-missing "$@"\n',
    '#!/bin/sh\nexec /snap/bin/chromium-missing "$@"\n',
  ]) {
    assert.equal(resolveSnapNameFromBinary(wrapper, { readHead: () => head }), "chromium-missing");
    assert.equal(
      resolveSnapName(wrapper, { exists: existsOnlyDefaultChromium, readHead: () => head }),
      null,
      `expected null when wrapper snap app is missing for: ${head}`,
    );
    assert.equal(
      isRealSnapChromium(wrapper, { platform: "linux", exists: existsOnlyDefaultChromium, readHead: () => head }),
      false,
    );
    assert.equal(
      createBrowserIsolation({
        exe: wrapper,
        isSnap: true,
        platform: "linux",
        baseDir: mkTmp("vs-s577-m1-"),
        exists: existsOnlyDefaultChromium,
        readHead: () => head,
      }),
      null,
    );
  }
});

test("H1 & M1 (Solid580): POSIX intra-word line continuation and Playwright/shim /snap/bin/custom-alias parity", () => {
  // H1: POSIX shell removes backslash-newline completely (""), so intra-word continuations match.
  const wrapper = "/custom/bin/chromium-browser";
  for (const head of [
    '#!/bin/sh\nexec sn\\\nap run chromium "$@"\n',
    '#!/bin/sh\nexec /usr/bin/sn\\\nap run chromium "$@"\n',
    '#!/bin/sh\nexec snap \\\n  run chromium "$@"\n',
  ]) {
    assert.equal(isSnapBrowser(wrapper, { readHead: () => head }), true, `expected isSnapBrowser=true for: ${head}`);
    assert.equal(resolveSnapNameFromBinary(wrapper, { readHead: () => head }), "chromium", `expected chromium for: ${head}`);
    assert.equal(resolveSnapName(wrapper, { readHead: () => head }), "chromium", `expected chromium for: ${head}`);
  }
  // Word-gluing without whitespace must follow POSIX semantics (snaprun != snap run).
  assert.equal(
    isSnapBrowser(wrapper, { readHead: () => '#!/bin/sh\nexec snap\\\nrun chromium "$@"\n' }),
    false,
  );

  // M1: Playwright resolveSnapName and shim resolveSnapLaunch agree identically for /snap/bin/custom-alias.
  const aliasExe = "/snap/bin/custom-alias";
  const cases = [
    {
      label: "only default chromium snap installed",
      exists: (p) => p === aliasExe || p === "/usr/bin/snap" || p === "/snap/chromium/current/bin/chromium.launcher",
      expected: "chromium",
    },
    {
      label: "custom-alias snap installed with launcher",
      exists: (p) => p === aliasExe || p === "/usr/bin/snap" || p === "/snap/custom-alias/current/bin/chromium.launcher",
      expected: "custom-alias",
    },
    {
      label: "custom-alias snap exists without launcher",
      exists: (p) => p === aliasExe || p === "/usr/bin/snap" || p === "/snap/custom-alias/current" || p === "/snap/chromium/current/bin/chromium.launcher",
      expected: null,
    },
    {
      label: "no snap launchers installed",
      exists: (p) => p === aliasExe || p === "/usr/bin/snap",
      expected: null,
    },
  ];
  for (const { label, exists, expected } of cases) {
    const pwName = resolveSnapName(aliasExe, { platform: "linux", exists, readHead: () => "" });
    const shimLaunch = resolveSnapLaunch(aliasExe, {
      platform: "linux",
      env: {},
      exists,
      isExec: (p) => p === "/usr/bin/snap",
      readHead: () => "",
    });
    const shimName = shimLaunch ? shimLaunch.snapName : null;
    assert.equal(pwName, expected, `Playwright resolveSnapName (${label})`);
    assert.equal(shimName, expected, `shim resolveSnapLaunch (${label})`);
    assert.equal(pwName, shimName, `Playwright and shim must match (${label})`);
  }
});

test("M1 (Solid582): snapCommonDir, snapSafeTmpdir, and createBrowserIsolation stage under ~/snap/<snapName>/common", { skip: process.platform !== "linux" }, () => {
  // 1. Validate snap instance names (including parallel instances with underscore) and reject traversal/invalid names.
  for (const good of ["chromium", "chromium-beta", "chromium-alt", "chromium_alt", "chromium_2", "chromium-beta_alt1"]) {
    assert.equal(isValidSnapName(good), true, `expected valid snap name: ${good}`);
  }
  for (const bad of ["", null, undefined, ".", "..", "../evil", "chromium/../evil", "chromium/sub", "chromium\\sub", "_chromium", "chromium_", "chromium__alt", "chromium_a_b", "Chromium", "chromium alt"]) {
    assert.equal(isValidSnapName(bad), false, `expected invalid snap name: ${String(bad)}`);
  }

  // 2. snapCommonDir stages under ~/snap/<snapName>/common and rejects invalid/traversal snap names.
  const home = mkTmp("vs-s582-m1-");
  const shortHome = "/h/s";
  const betaCommon = path.join(shortHome, "snap", "chromium-beta", "common");
  const altCommon = path.join(shortHome, "snap", "chromium_alt", "common");
  assert.ok(Buffer.byteLength(betaCommon, "utf8") <= SNAP_COMMON_MAX_LEN);
  assert.ok(Buffer.byteLength(altCommon, "utf8") <= SNAP_COMMON_MAX_LEN);

  // Use a real short temp home so lstat/realpath succeed without mocks.
  const shortBase = Buffer.byteLength(path.join(os.tmpdir(), "vm1-XXXXXX", "snap", "chromium-beta", "common"), "utf8") <= SNAP_COMMON_MAX_LEN
    ? os.tmpdir()
    : "/tmp";
  const realShortHome = fs.mkdtempSync(path.join(shortBase, "vm1-"));
  tmpRoots.push(realShortHome);
  const realBetaCommon = path.join(realShortHome, "snap", "chromium-beta", "common");
  const realAltCommon = path.join(realShortHome, "snap", "chromium_alt", "common");
  const hiddenTmp = path.join(realShortHome, ".cache", "tmp");
  fs.mkdirSync(realBetaCommon, { recursive: true });
  fs.mkdirSync(realAltCommon, { recursive: true });
  fs.mkdirSync(hiddenTmp, { recursive: true });

  assert.equal(snapCommonDir({ home: realShortHome, platform: "linux", snapName: "chromium-beta" }), realBetaCommon);
  assert.equal(snapCommonDir({ home: realShortHome, platform: "linux", snapName: "chromium_alt" }), realAltCommon);
  for (const bad of ["../evil", "chromium/../other", "foo/bar", "foo\\bar", "", null, "Chromium", "chromium__alt"]) {
    assert.equal(snapCommonDir({ home: realShortHome, platform: "linux", snapName: bad }), null, `snapCommonDir must reject ${String(bad)}`);
    assert.equal(ensureSnapCommonDir({ home: realShortHome, platform: "linux", snapName: bad }), null, `ensureSnapCommonDir must reject ${String(bad)}`);
  }

  // 3. snapSafeTmpdir resolves ~/snap/<snapName>/common from exe (and rejects unresolvable dynamic wrapper).
  assert.equal(
    snapSafeTmpdir({ exe: "/snap/bin/chromium-beta", snap: true, tmpdir: hiddenTmp, home: realShortHome, platform: "linux" }),
    realBetaCommon,
  );
  assert.equal(
    snapSafeTmpdir({ exe: "/snap/bin/chromium_alt", snap: true, tmpdir: hiddenTmp, home: realShortHome, platform: "linux" }),
    realAltCommon,
  );
  const altWrapper = path.join(home, "alt-wrapper");
  fs.writeFileSync(altWrapper, '#!/bin/sh\nexec snap run chromium_alt "$@"\n', { mode: 0o755 });
  assert.equal(resolveSnapNameFromBinary(altWrapper), "chromium_alt");
  assert.equal(
    snapSafeTmpdir({ exe: altWrapper, snap: true, tmpdir: hiddenTmp, home: realShortHome, platform: "linux" }),
    realAltCommon,
  );
  const dynWrapper = path.join(home, "dyn-wrapper");
  fs.writeFileSync(dynWrapper, '#!/bin/sh\nexec snap run "$TARGET_SNAP" "$@"\n', { mode: 0o755 });
  assert.equal(
    snapSafeTmpdir({ exe: dynWrapper, snap: true, tmpdir: hiddenTmp, home: realShortHome, platform: "linux" }),
    "/tmp",
  );

  // 4. createBrowserIsolation stages alternate snap under ~/snap/<snapName>/common (not ~/snap/chromium/common).
  const existsAlt = (p) =>
    p === altWrapper ||
    p === "/usr/bin/snap" ||
    p === "/snap/chromium_alt/current/bin/chromium.launcher" ||
    fs.existsSync(p);
  const isoAlt = createBrowserIsolation({
    exe: altWrapper,
    platform: "linux",
    home: realShortHome,
    exists: existsAlt,
    env: { TMPDIR: hiddenTmp, VS_TEST_TMPDIR: hiddenTmp },
  });
  assert.ok(isoAlt, "expected isolation for alternate snap chromium_alt");
  try {
    assert.equal(isoAlt.snapCommon, realAltCommon);
    assert.ok(isoAlt.isoDir.startsWith(realAltCommon + path.sep), `expected isoDir under ${realAltCommon}, got ${isoAlt.isoDir}`);
    const wrapperScript = fs.readFileSync(isoAlt.wrapperPath, "utf8");
    assert.match(wrapperScript, /snap' run --shell chromium_alt -c '/);
  } finally {
    isoAlt.cleanup();
  }

  // 5. buildSnapIsolationWrapper accepts parallel instance names with underscore and rejects traversal.
  assert.match(
    buildSnapIsolationWrapper({ isoDir: realAltCommon, snapName: "chromium_alt" }),
    /run --shell chromium_alt -c '/,
  );
  assert.match(
    buildSnapIsolationWrapper({ isoDir: realAltCommon, snapName: "../evil" }),
    /run --shell chromium -c '/,
  );
});

test("M2 (Solid582): ensureSnapCommonDir provisions missing ~/snap/<snapName>/common and rejects symlinks/non-dirs", { skip: process.platform !== "linux" }, () => {
  const shortBase = Buffer.byteLength(path.join(os.tmpdir(), "vm2-XXXXXX", "snap", "chromium-beta", "common"), "utf8") <= SNAP_COMMON_MAX_LEN
    ? os.tmpdir()
    : "/tmp";
  const freshHome = fs.mkdtempSync(path.join(shortBase, "vm2-"));
  tmpRoots.push(freshHome);

  // 1. Fresh home with no ~/snap directory provisions validated real dirs for chromium and alternate snaps.
  const expectedDefault = path.join(freshHome, "snap", "chromium", "common");
  const expectedAlt = path.join(freshHome, "snap", "chromium_alt", "common");
  assert.equal(fs.existsSync(path.join(freshHome, "snap")), false);
  assert.equal(ensureSnapCommonDir({ home: freshHome, platform: "linux", snapName: "chromium" }), expectedDefault);
  assert.equal(ensureSnapCommonDir({ home: freshHome, platform: "linux", snapName: "chromium_alt" }), expectedAlt);
  for (const dir of [
    path.join(freshHome, "snap"),
    path.join(freshHome, "snap", "chromium"),
    expectedDefault,
    path.join(freshHome, "snap", "chromium_alt"),
    expectedAlt,
  ]) {
    const lst = fs.lstatSync(dir);
    assert.equal(lst.isSymbolicLink(), false, `${dir} must not be a symlink`);
    assert.equal(lst.isDirectory(), true, `${dir} must be a real directory`);
  }

  // 2. Symlinked ~/snap (both outside and inside home), ~/snap/<snapName>, and ~/snap/<snapName>/common are rejected.
  const outsideTarget = mkTmp("vs-s582-m2-out-");

  const symSnapHome = fs.mkdtempSync(path.join(shortBase, "vm2-"));
  tmpRoots.push(symSnapHome);
  fs.symlinkSync(outsideTarget, path.join(symSnapHome, "snap"));
  assert.equal(ensureSnapCommonDir({ home: symSnapHome, platform: "linux", snapName: "chromium" }), null);

  const symSnapInHome = fs.mkdtempSync(path.join(shortBase, "vm2-"));
  tmpRoots.push(symSnapInHome);
  const insideOther = path.join(symSnapInHome, "other");
  fs.mkdirSync(insideOther, { recursive: true });
  fs.symlinkSync(insideOther, path.join(symSnapInHome, "snap"));
  assert.equal(ensureSnapCommonDir({ home: symSnapInHome, platform: "linux", snapName: "chromium" }), null);

  const symNameHome = fs.mkdtempSync(path.join(shortBase, "vm2-"));
  tmpRoots.push(symNameHome);
  fs.mkdirSync(path.join(symNameHome, "snap"), { recursive: true });
  fs.symlinkSync(outsideTarget, path.join(symNameHome, "snap", "chromium"));
  assert.equal(ensureSnapCommonDir({ home: symNameHome, platform: "linux", snapName: "chromium" }), null);

  const symCommonHome = fs.mkdtempSync(path.join(shortBase, "vm2-"));
  tmpRoots.push(symCommonHome);
  fs.mkdirSync(path.join(symCommonHome, "snap", "chromium"), { recursive: true });
  fs.symlinkSync(outsideTarget, path.join(symCommonHome, "snap", "chromium", "common"));
  assert.equal(ensureSnapCommonDir({ home: symCommonHome, platform: "linux", snapName: "chromium" }), null);

  const symCommonInsideHome = fs.mkdtempSync(path.join(shortBase, "vm2-"));
  tmpRoots.push(symCommonInsideHome);
  const insideCommon = path.join(symCommonInsideHome, "alt-common");
  fs.mkdirSync(insideCommon, { recursive: true });
  fs.mkdirSync(path.join(symCommonInsideHome, "snap", "chromium"), { recursive: true });
  fs.symlinkSync(insideCommon, path.join(symCommonInsideHome, "snap", "chromium", "common"));
  assert.equal(ensureSnapCommonDir({ home: symCommonInsideHome, platform: "linux", snapName: "chromium" }), null);

  // 3. Non-directory file at ~/snap, ~/snap/<snapName>, or ~/snap/<snapName>/common is rejected.
  const fileSnapHome = fs.mkdtempSync(path.join(shortBase, "vm2-"));
  tmpRoots.push(fileSnapHome);
  fs.writeFileSync(path.join(fileSnapHome, "snap"), "not a dir");
  assert.equal(ensureSnapCommonDir({ home: fileSnapHome, platform: "linux", snapName: "chromium" }), null);

  // 4. Home exceeding SNAP_COMMON_MAX_LEN returns null without creating ~/snap.
  const longHome = path.join(mkTmp("vs-s582-m2-long-"), "a".repeat(30));
  fs.mkdirSync(longHome, { recursive: true });
  assert.equal(ensureSnapCommonDir({ home: longHome, platform: "linux", snapName: "chromium" }), null);
  assert.equal(fs.existsSync(path.join(longHome, "snap")), false, "must not create ~/snap when path exceeds SNAP_COMMON_MAX_LEN");
});

test("M1 (Solid689): snapSafeTmpdir moves TMPDIR off another snap's common dir onto the selected snap's", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-s689-m1-");
  const chromCommon = path.join(fakeHome, "snap", "chromium", "common");
  const altCommon = path.join(fakeHome, "snap", "chromium_alt", "common");
  fs.mkdirSync(chromCommon, { recursive: true });
  fs.mkdirSync(altCommon, { recursive: true });
  const base = { exe: "/snap/bin/chromium_alt", snap: true, home: fakeHome, platform: "linux", snapName: "chromium_alt" };
  assert.equal(snapSafeTmpdir({ ...base, tmpdir: path.join(chromCommon, "vs-pw-x"), snapCommon: altCommon }), altCommon);
  assert.equal(snapSafeTmpdir({ ...base, tmpdir: path.join(chromCommon, "vs-pw-x"), snapCommon: null }), "/tmp");
  // Same snap's common dir stays put.
  assert.equal(snapSafeTmpdir({ ...base, tmpdir: path.join(altCommon, "vs-pw-x"), snapCommon: altCommon }), null);
});

test("M2 (Solid689): applySnapSafeTmpdir never stages through a symlinked common dir inside home", { skip: process.platform !== "linux" }, () => {
  // Prefer VS_TEST_TMPDIR/TMPDIR/os.tmpdir(), falling back to /tmp only when the path exceeds SNAP_COMMON_MAX_LEN
  // (otherwise the length cap would null the lookup before the symlink check runs).
  const preferredBase = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || os.tmpdir();
  const fits = (dir) =>
    Buffer.byteLength(path.join(dir, "vs689-XXXXXX", "snap", "chromium", "common"), "utf8") <= SNAP_COMMON_MAX_LEN;
  const shortBase = fits(preferredBase) ? preferredBase : (fits(os.tmpdir()) ? os.tmpdir() : "/tmp");
  const fakeHome = fs.mkdtempSync(path.join(shortBase, "vs689-"));
  tmpRoots.push(fakeHome);
  const target = path.join(fakeHome, "visible-target");
  const hiddenCache = path.join(fakeHome, ".cache", "vs-test-tmp");
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(hiddenCache, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, "snap", "chromium"), { recursive: true });
  fs.symlinkSync(target, path.join(fakeHome, "snap", "chromium", "common"));
  assert.ok(Buffer.byteLength(path.join(fakeHome, "snap", "chromium", "common")) <= SNAP_COMMON_MAX_LEN);
  assert.equal(snapCommonDir({ home: fakeHome, platform: "linux" }), null);
  const env = { TMPDIR: hiddenCache };
  const res = applySnapSafeTmpdir("/snap/bin/chromium", { platform: "linux", home: fakeHome, env, targetEnv: env, readHead: () => "" });
  assert.equal(res, "/tmp");
  assert.deepEqual(fs.readdirSync(target), [], "must not create a run dir through the symlink");
});

test("M1 (Solid693): snapSafeTmpdir and isOtherSnapCommonTmpdir reject symlinks into another snap's common dir", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-s693-m1-");
  const chromCommon = path.join(fakeHome, "snap", "chromium", "common");
  const chromRun = path.join(chromCommon, "vs-pw-other");
  const altCommon = path.join(fakeHome, "snap", "chromium_alt", "common");
  const visibleDir = path.join(fakeHome, "visible-tmp");
  fs.mkdirSync(chromRun, { recursive: true });
  fs.mkdirSync(altCommon, { recursive: true });
  fs.mkdirSync(visibleDir, { recursive: true });

  const linkToChromCommon = path.join(fakeHome, "link-to-chrom-common");
  const linkToChromRun = path.join(fakeHome, "link-to-chrom-run");
  const chainedLink = path.join(fakeHome, "chained-link-to-chrom");
  const linkToAltCommon = path.join(fakeHome, "link-to-alt-common");
  fs.symlinkSync(chromCommon, linkToChromCommon);
  fs.symlinkSync(chromRun, linkToChromRun);
  fs.symlinkSync(linkToChromCommon, chainedLink);
  fs.symlinkSync(altCommon, linkToAltCommon);

  const base = { exe: "/snap/bin/chromium_alt", snap: true, home: fakeHome, platform: "linux", snapName: "chromium_alt" };
  for (const bad of [
    chromCommon,
    chromRun,
    linkToChromCommon,
    linkToChromRun,
    path.join(linkToChromCommon, "nested-new"),
    chainedLink,
  ]) {
    assert.equal(isOtherSnapCommonTmpdir(bad, { home: fakeHome, platform: "linux", snapName: "chromium_alt" }), true, bad);
    assert.equal(snapSafeTmpdir({ ...base, tmpdir: bad, snapCommon: altCommon }), altCommon, bad);
    assert.equal(snapSafeTmpdir({ ...base, tmpdir: bad, snapCommon: null }), "/tmp", bad);
  }

  for (const ok of [altCommon, linkToAltCommon, visibleDir]) {
    assert.equal(isOtherSnapCommonTmpdir(ok, { home: fakeHome, platform: "linux", snapName: "chromium_alt" }), false, ok);
    assert.equal(snapSafeTmpdir({ ...base, tmpdir: ok, snapCommon: altCommon }), null, ok);
  }
});
