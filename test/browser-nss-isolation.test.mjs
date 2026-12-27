import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, test } from "node:test";
import {
  applySnapSafeTmpdir,
  buildSnapIsolationWrapper,
  closeBrowser,
  createBrowserIsolation,
  formatBrowserCrashLog,
  isBrowserClosedError,
  isRealSnapChromium,
  persistBrowserCrashLog,
  resolveSnapName,
  SNAP_RUN_MAX_AGE_MS,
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
  const ctx = await wrapped.chromium.launchPersistentContext(hiddenProf, {
    args: [`--user-data-dir=${hiddenProf2}`],
  });
  const expectedProfile = path.join(createdIsoDir, "profile");
  assert.equal(seenDir, expectedProfile);
  assert.ok(seenArgs.includes(`--user-data-dir=${expectedProfile}`));
  assert.ok(fs.existsSync(createdIsoDir));
  ctx.emit("close");
  assert.equal(fs.existsSync(createdIsoDir), false);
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
  process.env.VS_TEST_TMPDIR = isoRoot;
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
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
          const isCrash = opts.args.includes("--crash");
          const ownerBrowser = {
            _connection: {
              toImpl: (b) => b === ownerBrowser
                ? { options: { browserLogsCollector: { recentLogs: () => (isCrash ? ["[pid=2][err] persistent stderr"] : []) } } }
                : undefined,
            },
          };
          const ctx = new EventEmitter();
          ctx._isoDir = seedLog(opts, isCrash ? "FATAL persistent boom\n" : "");
          ctx.browser = () => ownerBrowser;
          ctx._connection = { toImpl: () => ({ _browser: { options: {} } }) };
          ctx.close = async () => { ctx.emit("close"); };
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

    // 1. Simulated crash on launchPersistentContext reads stderr via context.browser() and saves crash log before cleanup.
    const crashedCtx = await wrapped.chromium.launchPersistentContext(path.join(isoRoot, "p1"), { args: ["--crash"] });
    assert.ok(fs.existsSync(crashedCtx._isoDir));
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

  // 2. When channel is set WITHOUT executablePath, Playwright channel still skips default executable & isolation.
  let channelIsoCalled = false;
  const channelOnly = withDefaultBrowserExecutable(mod, {
    exe: "/snap/bin/chromium",
    applyTmpdir: () => {},
    isolateBrowser: true,
    createIsolation: () => {
      channelIsoCalled = true;
      return null;
    },
  });
  const b = await channelOnly.chromium.launch({ channel: "chrome", args: ["--no-sandbox"] });
  assert.equal(channelIsoCalled, false);
  assert.equal(launchCalled, true);
  assert.equal(seenOpts.executablePath, undefined);
  assert.equal(seenOpts.channel, "chrome");
  await b.close();

  // 3. Empty string executablePath behaves as unset (channel still wins).
  launchCalled = false;
  channelIsoCalled = false;
  const b2 = await channelOnly.chromium.launch({ executablePath: "", channel: "chrome", args: ["--no-sandbox"] });
  assert.equal(channelIsoCalled, false);
  assert.equal(launchCalled, true);
  assert.equal(seenOpts.channel, "chrome");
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

  // 1. Symlink pointing outside home: returns null, leaves TMPDIR unchanged, neither sweeps nor creates dirs.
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
  assert.equal(outRes, null);
  assert.equal(outEnv.TMPDIR, hiddenCache);
  assert.deepEqual(fs.readdirSync(outsideDir), ["vs-pw-stale-out"]);

  // 2. Symlink pointing to a hidden dir inside home: returns null, leaves TMPDIR unchanged, neither sweeps nor creates dirs.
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
  assert.equal(hiddenRes, null);
  assert.equal(hiddenEnv.TMPDIR, hiddenCache);
  assert.deepEqual(fs.readdirSync(hiddenCommonTarget), ["vs-pw-stale-hidden"]);

  // 3. Real directory inside home: sweeps stale vs-pw-* and creates a fresh run dir.
  fs.unlinkSync(linkCommon);
  fs.mkdirSync(linkCommon);
  const validStale = path.join(linkCommon, "vs-pw-stale-ok");
  fs.mkdirSync(validStale);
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
  process.env.VS_TEST_TMPDIR = isoRoot;
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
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
