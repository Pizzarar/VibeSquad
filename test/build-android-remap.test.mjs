// Rel23 (@rel 0.5 privacy gate): Android APK builds must remap host paths out of libvibesquad_desktop_lib.so
// via CARGO_ENCODED_RUSTFLAGS on the `tauri android build` child only, and fail closed BEFORE signing/staging
// if any built .so, jniLibs/**/*.so, deflated APK lib/**/*.so, or raw APK byte contains a host path.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  ANDROID_TARGETS,
  androidRustRemapChildEnv,
  buildAndroidApk,
  parseScanOnlyArgs,
  readZipEntries,
  readZipSoEntries,
  scanAndroidHostPaths,
  scanArtifactFile,
  withNoGradleDaemon,
} from "../server/build-android.mjs";
import { hostPathPrefixes } from "../server/rust-path-remap.mjs";

const base = process.env.TMPDIR || join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(base, { recursive: true });
const work = mkdtempSync(join(base, "vs-apk-remap-"));
after(() => rmSync(work, { recursive: true, force: true }));

const WIN_HOME = "C:\\Users\\faketestuser";
const WIN_REPO = "C:\\Users\\faketestuser\\projects\\VibeSquad";
const POSIX_HOME = "/home/faketestuser";
const winPrefixes = (env = {}) => hostPathPrefixes({ env, home: WIN_HOME, repoRoots: [WIN_REPO], platform: "win32" });
const posixPrefixes = (repoRoots = []) => hostPathPrefixes({ home: POSIX_HOME, repoRoots, platform: "linux" });

function makeZip(entries, { comment = Buffer.alloc(0) } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const method = entry.method ?? 0;
    const comp = method === 8 ? deflateRawSync(raw) : raw;
    const flags = entry.flags ?? 0;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(name.length, 26);
    locals.push(lfh, name, comp);
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(entry.declaredUncompSize ?? raw.length, 24);
    cdh.writeUInt16LE(name.length, 28);
    cdh.writeUInt32LE(offset, 42);
    centrals.push(cdh, name);
    offset += lfh.length + name.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, cdBuf, eocd, comment]);
}

function putFile(p, data) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
}

function stageRoot(name, { soData = "clean-so", apkEntries = [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: "clean-so", method: 8 }], apkName = "app-universal-release-unsigned.apk", jniSoData = null } = {}) {
  const root = join(work, name);
  const sdk = join(root, "sdk");
  mkdirSync(join(sdk, "build-tools", "1.0.0"), { recursive: true });
  if (soData !== null) putFile(join(root, "src-tauri", "target", "aarch64-linux-android", "release", "libvibesquad_desktop_lib.so"), soData);
  if (jniSoData !== null) putFile(join(root, "src-tauri", "gen", "android", "app", "src", "main", "jniLibs", "arm64-v8a", "libvibesquad_desktop_lib.so"), jniSoData);
  const apkPath = join(root, "src-tauri", "gen", "android", "app", "build", "outputs", "apk", "universal", "release", apkName);
  putFile(apkPath, makeZip(apkEntries));
  return { root, sdk, apkPath };
}

function captureLogs(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    return { result: fn(), logs };
  } catch (err) {
    err._capturedLogs = logs;
    throw err;
  } finally {
    console.log = orig;
  }
}

describe("androidRustRemapChildEnv", () => {
  test("uses CARGO_ENCODED_RUSTFLAGS (not --config build.rustflags) even when no rustflags env is set", () => {
    const baseEnv = { Path: "C:\\Windows", COMSPEC: "cmd.exe" };
    const r = androidRustRemapChildEnv(baseEnv, winPrefixes(), { targetTriple: ANDROID_TARGETS.aarch64, platform: "win32" });
    assert.equal(r.via, "CARGO_ENCODED_RUSTFLAGS");
    assert.deepEqual(r.cargoArgs, []);
    assert.equal(r.env.Path, "C:\\Windows");
    assert.equal(r.env.CARGO_ENCODED_RUSTFLAGS, r.flags.join("\x1f"));
    assert.equal("CARGO_ENCODED_RUSTFLAGS" in baseEnv, false);
  });

  test("preserves CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS (win32 case-insensitive) and drops the target var", () => {
    const env = { Path: "p", cargo_target_aarch64_linux_android_rustflags: "-C link-arg=-Wl,-z,max-page-size=16384  -C link-arg=-llog" };
    const r = androidRustRemapChildEnv(env, winPrefixes(), { targetTriple: ANDROID_TARGETS.aarch64, platform: "win32" });
    assert.equal(r.via, "CARGO_ENCODED_RUSTFLAGS");
    assert.deepEqual(r.cargoArgs, []);
    assert.equal(Object.keys(r.env).some((k) => k.toUpperCase() === "CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS"), false);
    const parts = r.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f");
    assert.deepEqual(parts.slice(0, 4), ["-C", "link-arg=-Wl,-z,max-page-size=16384", "-C", "link-arg=-llog"]);
    assert.deepEqual(parts.slice(4), r.flags);
  });

  test("preserves CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS for x86_64 preview target", () => {
    const env = { CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS: "-Cstrip=symbols" };
    const r = androidRustRemapChildEnv(env, posixPrefixes(), { targetTriple: ANDROID_TARGETS.x86_64, platform: "linux" });
    assert.equal(r.via, "CARGO_ENCODED_RUSTFLAGS");
    assert.equal("CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS" in r.env, false);
    assert.deepEqual(r.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f"), ["-Cstrip=symbols", ...r.flags]);
  });

  test("respects cargo precedence: CARGO_ENCODED_RUSTFLAGS > RUSTFLAGS > CARGO_TARGET_*_RUSTFLAGS", () => {
    const r1 = androidRustRemapChildEnv(
      { CARGO_ENCODED_RUSTFLAGS: "-Cenc", RUSTFLAGS: "-Cplain", CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: "-Ctgt" },
      posixPrefixes(),
      { targetTriple: ANDROID_TARGETS.aarch64, platform: "linux" },
    );
    assert.deepEqual(r1.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f"), ["-Cenc", ...r1.flags]);
    assert.equal("RUSTFLAGS" in r1.env, false);

    const spaced = hostPathPrefixes({ home: "C:\\Users\\Fake User", repoRoots: [], platform: "win32" });
    const r2 = androidRustRemapChildEnv(
      { RUSTFLAGS: "-Cplain -Ctwo", CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: "-Ctgt" },
      spaced,
      { targetTriple: ANDROID_TARGETS.aarch64, platform: "win32" },
    );
    assert.deepEqual(r2.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f"), ["-Cplain", "-Ctwo", ...r2.flags]);
    assert.equal("RUSTFLAGS" in r2.env, false);
  });

  test("empty prefixes leave env untouched with via: none", () => {
    const r = androidRustRemapChildEnv({ PATH: "/bin" }, [], { targetTriple: ANDROID_TARGETS.aarch64, platform: "linux" });
    assert.deepEqual(r, { env: { PATH: "/bin" }, cargoArgs: [], flags: [], via: "none" });
  });

  test("never introduces VS_KS_PASS into the rust build env", () => {
    const r = androidRustRemapChildEnv({ PATH: "/bin" }, winPrefixes(), { targetTriple: ANDROID_TARGETS.aarch64, platform: "win32" });
    assert.equal("VS_KS_PASS" in r.env, false);
    assert.doesNotMatch(r.env.CARGO_ENCODED_RUSTFLAGS, /VS_KS_PASS/);
  });
});

describe("readZipSoEntries", () => {
  test("reads stored and deflated lib/**/*.so entries, ignores others, tolerates fake EOCD in comment", () => {
    const buf = makeZip(
      [
        { name: "AndroidManifest.xml", data: "xml", method: 0 },
        { name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: "so-deflated", method: 8 },
        { name: "lib/arm64-v8a/libextra.so", data: "so-stored", method: 0 },
        { name: "assets/lib/not-native.so", data: "skip", method: 0 },
      ],
      { comment: Buffer.from("PK\x05\x06fake") },
    );
    const out = readZipSoEntries(buf);
    assert.deepEqual(
      out.map((e) => [e.name, e.data.toString("utf8")]),
      [
        ["lib/arm64-v8a/libvibesquad_desktop_lib.so", "so-deflated"],
        ["lib/arm64-v8a/libextra.so", "so-stored"],
      ],
    );
  });

  test("fails closed on invalid, encrypted, unsupported-method, corrupt-deflate, and mismatched-size archives", () => {
    assert.throws(() => readZipSoEntries(Buffer.from("tiny")), /not a valid zip/);
    assert.throws(() => readZipSoEntries(Buffer.alloc(64, 0x41)), /not a valid zip/);
    assert.throws(
      () => readZipSoEntries(makeZip([{ name: "lib/arm64-v8a/a.so", data: "x", flags: 0x0001 }])),
      /encrypted/,
    );
    assert.throws(
      () => readZipSoEntries(makeZip([{ name: "lib/arm64-v8a/a.so", data: "x", method: 99 }])),
      /unsupported compression/,
    );
    assert.throws(
      () => readZipSoEntries(makeZip([{ name: "lib/arm64-v8a/a.so", data: "x", declaredUncompSize: 999 }])),
      /size mismatch/,
    );
    const badDeflate = makeZip([{ name: "lib/arm64-v8a/a.so", data: "hello world hello world", method: 8 }]);
    badDeflate[badDeflate.indexOf(deflateRawSync(Buffer.from("hello world hello world")))] ^= 0xff;
    assert.throws(() => readZipSoEntries(badDeflate), /could not be inflated|size mismatch/);
  });
});

describe("scanAndroidHostPaths", () => {
  test("passes when built .so, jniLibs .so, and deflated APK .so contain only remapped paths", () => {
    const clean = Buffer.from("/cargo/registry/src/tokio/lib.rs\0/vibesquad/src-tauri/src/lib.rs\0");
    const { root, apkPath } = stageRoot("scan-clean", {
      soData: clean,
      jniSoData: clean,
      apkEntries: [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: clean, method: 8 }],
    });
    const logs = [];
    const res = scanAndroidHostPaths({
      rootDir: root,
      apkPath,
      prefixes: winPrefixes(),
      env: {},
      platform: "win32",
      log: (m) => logs.push(m),
    });
    assert.deepEqual(res, { scannedSoCount: 3, apkSoCount: 1, entryCount: 1, hits: {} });
    assert.match(logs[0], /0 hits \(3 \.so, 1 apk entries \+ apk bytes\)/);
  });

  test("fails closed with counts only (never username or path) on leaks in built .so, jniLibs .so, deflated APK .so, and raw APK bytes", () => {
    const leakCargo = Buffer.from("C:\\Users\\faketestuser\\.cargo\\registry\\src\\foo\\src\\lib.rs\0");
    const leakUtf16 = Buffer.from("C:/Users/FAKETESTUSER/.rustup/toolchains/stable/lib.rs\0", "utf16le");
    const clean = Buffer.from("/cargo/registry/src/ok.rs");

    const cases = [
      ["built-so", { soData: leakCargo, apkEntries: [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: clean, method: 8 }] }, { home: 1, cargo: 1 }],
      ["jni-so", { soData: clean, jniSoData: leakUtf16, apkEntries: [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: clean, method: 8 }] }, { home: 1, rustup: 1 }],
      ["deflated-apk-so", { soData: clean, apkEntries: [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: Buffer.concat([leakCargo, leakCargo]), method: 8 }] }, { home: 2, cargo: 2 }],
      ["secondary-apk-so", { soData: clean, apkEntries: [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: clean, method: 8 }, { name: "lib/arm64-v8a/libother.so", data: leakCargo, method: 8 }] }, { home: 1, cargo: 1 }],
    ];

    for (const [label, opts, expected] of cases) {
      const { root, apkPath } = stageRoot(`scan-leak-${label}`, opts);
      assert.throws(
        () => scanAndroidHostPaths({ rootDir: root, apkPath, prefixes: winPrefixes(), env: {}, platform: "win32", log: () => {} }),
        (err) => {
          assert.doesNotMatch(err.message, /faketestuser/i, label);
          assert.doesNotMatch(err.message, /C:\\Users/i, label);
          assert.ok(err.message.includes(JSON.stringify(expected)), `${label}: got ${err.message}`);
          return true;
        },
      );
    }

    // Raw APK bytes leak outside lib/**/*.so (e.g. uncompressed asset)
    const { root, apkPath } = stageRoot("scan-leak-raw-apk", {
      soData: clean,
      apkEntries: [
        { name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: clean, method: 8 },
        { name: "assets/info.txt", data: leakCargo, method: 0 },
      ],
    });
    assert.throws(
      () => scanAndroidHostPaths({ rootDir: root, apkPath, prefixes: winPrefixes(), env: {}, platform: "win32", log: () => {} }),
      (err) => {
        assert.doesNotMatch(err.message, /faketestuser/i);
        assert.match(err.message, /"home":2.*"cargo":2/); // caught in both extracted zip entry and raw APK bytes
        return true;
      },
    );

    // Deflated non-.so entry inside the APK (plain zip bytes do NOT contain the username)
    const repeatedLeak = Buffer.from("C:\\Users\\faketestuser\\.cargo\\registry\\src\\bar.rs\0".repeat(8));
    assert.equal(deflateRawSync(repeatedLeak).includes(Buffer.from("faketestuser")), false);
    const defNonSo = stageRoot("scan-leak-deflated-asset", {
      soData: clean,
      apkEntries: [
        { name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: clean, method: 8 },
        { name: "assets/meta.txt", data: repeatedLeak, method: 8 },
      ],
    });
    assert.throws(
      () => scanAndroidHostPaths({ rootDir: defNonSo.root, apkPath: defNonSo.apkPath, prefixes: winPrefixes(), env: {}, platform: "win32", log: () => {} }),
      (err) => {
        assert.doesNotMatch(err.message, /faketestuser/i);
        assert.ok(err.message.includes(JSON.stringify({ home: 8, cargo: 8 })));
        return true;
      },
    );
  });

  test("fails closed when zero .so files are found or prefixes are empty; respects CARGO_TARGET_DIR and dedupes symlinks", () => {
    const { root, apkPath } = stageRoot("scan-no-so", { soData: null, apkEntries: [{ name: "AndroidManifest.xml", data: "x" }] });
    assert.throws(
      () => scanAndroidHostPaths({ rootDir: root, apkPath, prefixes: winPrefixes(), env: {}, platform: "win32", log: () => {} }),
      /no \.so native libraries found/,
    );
    assert.throws(
      () => scanAndroidHostPaths({ rootDir: root, apkPath, prefixes: [], env: {}, platform: "win32", log: () => {} }),
      /no host path prefixes/,
    );

    // CARGO_TARGET_DIR holds a leaking .so
    const customTarget = join(work, "custom-target");
    putFile(join(customTarget, "aarch64-linux-android", "release", "libvibesquad_desktop_lib.so"), "C:\\Users\\faketestuser\\.cargo\\x");
    const c = stageRoot("scan-cargo-target", { soData: null });
    assert.throws(
      () => scanAndroidHostPaths({ rootDir: c.root, apkPath: c.apkPath, prefixes: winPrefixes(), env: { CARGO_TARGET_DIR: customTarget }, platform: "win32", log: () => {} }),
      /"home":1.*"cargo":1/,
    );

    // Symlinked jniLibs .so pointing to built .so is counted once (no double-counting)
    if (process.platform !== "win32") {
      const s = stageRoot("scan-symlink", { soData: "clean-so" });
      const jniDir = join(s.root, "src-tauri", "gen", "android", "app", "src", "main", "jniLibs", "arm64-v8a");
      mkdirSync(jniDir, { recursive: true });
      symlinkSync(
        join(s.root, "src-tauri", "target", "aarch64-linux-android", "release", "libvibesquad_desktop_lib.so"),
        join(jniDir, "libvibesquad_desktop_lib.so"),
      );
      const res = scanAndroidHostPaths({ rootDir: s.root, apkPath: s.apkPath, prefixes: posixPrefixes([s.root]), env: {}, platform: "linux", log: () => {} });
      assert.equal(res.scannedSoCount, 2); // 1 deduped disk .so + 1 APK .so
    }
  });
});

describe("buildAndroidApk remap wiring + fail-closed gate", () => {
  test("passes CARGO_ENCODED_RUSTFLAGS only to tauri android build, preserves target rustflags, never logs username or flags", () => {
    const root = join(work, "e2e-clean");
    const sdk = join(root, "sdk");
    mkdirSync(join(sdk, "build-tools", "1.0.0"), { recursive: true });
    // gen/android starts missing so `tauri android init` runs and we verify it does NOT receive CARGO_ENCODED_RUSTFLAGS.
    const calls = [];
    const exec = (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env || {} });
      if (args.includes("build") && args.includes("android")) {
        putFile(join(root, "src-tauri", "target", "aarch64-linux-android", "release", "libvibesquad_desktop_lib.so"), "clean-so");
        putFile(
          join(root, "src-tauri", "gen", "android", "app", "build", "outputs", "apk", "universal", "release", "app-universal-release-unsigned.apk"),
          makeZip([{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: "clean-so", method: 8 }]),
        );
      }
    };
    const { logs } = captureLogs(() =>
      buildAndroidApk({
        rootDir: root,
        home: POSIX_HOME,
        platform: "linux",
        env: {
          PATH: "/bin",
          ANDROID_HOME: sdk,
          CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: "-Clink-arg=-Wl,-z,max-page-size=16384",
        },
        exec,
        unsigned: true,
      }),
    );

    const npmCall = calls.find((c) => c.cmd === "npm");
    const initCall = calls.find((c) => c.args.includes("init"));
    const buildCall = calls.find((c) => c.args.includes("build") && c.args.includes("android"));
    assert.ok(npmCall && initCall && buildCall);
    assert.equal(npmCall.env.CARGO_ENCODED_RUSTFLAGS, undefined);
    assert.equal(initCall.env.CARGO_ENCODED_RUSTFLAGS, undefined);
    assert.equal(buildCall.env.VS_KS_PASS, undefined);
    assert.equal(buildCall.env.CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS, undefined);
    const parts = buildCall.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f");
    assert.equal(parts[0], "-Clink-arg=-Wl,-z,max-page-size=16384");
    assert.ok(parts.includes(`--remap-path-prefix=${POSIX_HOME}=/home`));
    assert.ok(parts.includes(`--remap-path-prefix=${POSIX_HOME}/.cargo=/cargo`));
    assert.ok(parts.includes(`--remap-path-prefix=${POSIX_HOME}/.rustup=/rustup`));
    assert.ok(parts.includes(`--remap-path-prefix=${root}=/vibesquad`));
    assert.equal(buildCall.args.some((a) => String(a).includes("remap-path-prefix")), false);
    assert.match(buildCall.env.GRADLE_OPTS, /(?:^|\s)-Dorg\.gradle\.daemon=false(?:\s|$)/);
    assert.equal(npmCall.env.GRADLE_OPTS, undefined);
    assert.equal(initCall.env.GRADLE_OPTS, undefined);

    const joined = logs.join("\n");
    assert.match(joined, /remapping \d+ host path prefixes \(home, repo, rustup, cargo\) via CARGO_ENCODED_RUSTFLAGS/);
    assert.doesNotMatch(joined, /faketestuser/i);
    assert.doesNotMatch(joined, /remap-path-prefix/);
    assert.match(joined, /host-path scan: 0 hits/);
    assert.equal(existsSync(join(root, "dist-desktop", "VibeSquad.apk")), true);
  });

  test("a leaking .so throws BEFORE signing and BEFORE staging (release and --unsigned)", () => {
    const leak = Buffer.from("/home/faketestuser/.cargo/registry/src/tokio-1.0/src/lib.rs\0");
    // Ensure the deflated APK zip bytes themselves do NOT contain the plaintext string; only the inflated .so does.
    const deflated = deflateRawSync(leak.toString("utf8").repeat(10));
    assert.equal(deflated.includes(Buffer.from("faketestuser")), false);

    for (const unsigned of [false, true]) {
      const { root, sdk } = stageRoot(`e2e-leak-${unsigned ? "unsigned" : "release"}`, {
        soData: "clean-so",
        apkEntries: [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: leak.toString("utf8").repeat(10), method: 8 }],
      });
      const calls = [];
      let caught = null;
      try {
        captureLogs(() =>
          buildAndroidApk({
            rootDir: root,
            home: POSIX_HOME,
            platform: "linux",
            env: { PATH: "/bin", ANDROID_HOME: sdk },
            exec: (cmd, args) => { calls.push([cmd, ...args]); },
            unsigned,
          }),
        );
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, `expected throw (unsigned=${unsigned})`);
      assert.match(caught.message, /hits by prefix:.*"home":10.*"cargo":10/);
      assert.doesNotMatch(caught.message, /faketestuser/i);
      assert.doesNotMatch((caught._capturedLogs || []).join("\n"), /faketestuser|remap-path-prefix/i);
      assert.equal(calls.some((c) => c.some((a) => /apksigner|sign|verify/.test(String(a)))), false, "must fail before signing");
      assert.equal(existsSync(join(root, "dist-desktop", "VibeSquad.apk")), false, "must fail before staging");
      assert.equal(existsSync(join(root, "dist-desktop", "VibeSquad.apk.sha256")), false);
    }
  });

  test("preview mode passes CARGO_ENCODED_RUSTFLAGS per ABI only to tauri android build without logging flags", () => {
    const { root } = stageRoot("e2e-preview", { soData: null });
    const scratchRoot = join(work, "scratch");
    const outDir = join(scratchRoot, "proj", "unit", "out");
    const calls = [];
    const exec = (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env || {} });
      const i = args.indexOf("--target");
      if (args.includes("build") && i > -1) {
        putFile(join(root, "src-tauri", "gen", "android", "app", "build", "outputs", "apk", "universal", "debug", "app-universal-debug.apk"), "debug-apk");
      }
    };
    const { logs } = captureLogs(() =>
      buildAndroidApk({
        rootDir: root,
        home: POSIX_HOME,
        platform: "linux",
        env: { PATH: "/bin", CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS: "-Cx86" },
        exec,
        preview: true,
        target: "both",
        outDir,
        scratchRoot,
      }),
    );
    const buildCalls = calls.filter((c) => c.args.includes("build") && c.args.includes("android"));
    assert.equal(buildCalls.length, 2);
    assert.equal(buildCalls[0].env.CARGO_ENCODED_RUSTFLAGS.split("\x1f")[0], "-Cx86");
    assert.equal(buildCalls[0].env.CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS, undefined);
    assert.ok(buildCalls[1].env.CARGO_ENCODED_RUSTFLAGS.includes(`--remap-path-prefix=${POSIX_HOME}/.cargo=/cargo`));
    assert.doesNotMatch(logs.join("\n"), /faketestuser|remap-path-prefix/i);
  });

  test("build-android.mjs source guard: scan before signing/staging, never logs remap.flags", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "server", "build-android.mjs"), "utf8");
    const body = src.slice(src.indexOf("export function buildAndroidApk("));
    const scanAt = body.indexOf("scanAndroidHostPaths({");
    assert.ok(scanAt > 0);
    for (const token of ["ensureAndroidKeystore({", "signAndVerifyApk({", "signSideloadApk({", "copyFileSync(apk, destApk)"]) {
      assert.ok(scanAt < body.indexOf(token), `scan must run before ${token}`);
    }
    assert.doesNotMatch(src, /console\.log\([^)]*remap\.flags/);
    assert.match(src, /gradlew\.bat --no-daemon \$\{fb\.task\}/);
    assert.match(src, /gradlew\.bat --no-daemon \$\{task\}/);
  });
});

describe("withNoGradleDaemon (idea-3766)", () => {
  test("sets -Dorg.gradle.daemon=false in GRADLE_OPTS, preserves other options, replaces daemon=true, folds win32 key case", () => {
    assert.equal(withNoGradleDaemon({}, { platform: "linux" }).GRADLE_OPTS, "-Dorg.gradle.daemon=false");
    assert.equal(
      withNoGradleDaemon({ GRADLE_OPTS: "-Xmx4g -Dorg.gradle.daemon=true -Dfile.encoding=UTF-8" }, { platform: "linux" }).GRADLE_OPTS,
      "-Xmx4g -Dfile.encoding=UTF-8 -Dorg.gradle.daemon=false",
    );
    const win = withNoGradleDaemon({ gradle_opts: "-Xmx2g" }, { platform: "win32" });
    assert.equal(win.GRADLE_OPTS, "-Xmx2g -Dorg.gradle.daemon=false");
    assert.equal("gradle_opts" in win, false);
  });

  test("Windows preview symlink fallback passes --no-daemon and GRADLE_OPTS=-Dorg.gradle.daemon=false", () => {
    const { root } = stageRoot("gradle-fallback-preview", { soData: null });
    const scratchRoot = join(work, "scratch-gd");
    const outDir = join(scratchRoot, "proj", "unit", "out");
    putFile(join(root, "src-tauri", "target", "x86_64-linux-android", "debug", "libvibesquad_desktop_lib.so"), "so");
    const calls = [];
    const exec = (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env || {} });
      if (args.includes("--target")) throw new Error("symlink");
      if (cmd === "cmd.exe") {
        putFile(join(root, "src-tauri", "gen", "android", "app", "build", "outputs", "apk", "universal", "debug", "app-universal-debug.apk"), "debug-apk");
      }
    };
    captureLogs(() =>
      buildAndroidApk({ rootDir: root, home: WIN_HOME, platform: "win32", env: { PATH: "p" }, exec, preview: true, target: "x86_64", outDir, scratchRoot }),
    );
    const gradleCall = calls.find((c) => c.cmd === "cmd.exe" && c.args.some((a) => String(a).includes("gradlew.bat")));
    assert.ok(gradleCall, "expected gradlew.bat fallback invocation");
    assert.match(gradleCall.args[3], /gradlew\.bat --no-daemon assembleX86_64Debug/);
    assert.match(gradleCall.env.GRADLE_OPTS, /-Dorg\.gradle\.daemon=false/);
  });
});

describe("parseScanOnlyArgs + scanArtifactFile + --scan-only CLI", () => {
  test("parses --scan-only (both forms) with optional --home and --platform; rejects conflicts and bad values", () => {
    assert.equal(parseScanOnlyArgs([]), null);
    assert.deepEqual(parseScanOnlyArgs(["--scan-only", "a.apk"]), { scanOnly: "a.apk" });
    assert.deepEqual(parseScanOnlyArgs(["--scan-only=a.so", "--home=C:\\Users\\x", "--platform", "win32"]), {
      scanOnly: "a.so",
      home: "C:\\Users\\x",
      platform: "win32",
    });
    assert.throws(() => parseScanOnlyArgs(["--scan-only"]), /needs a value/);
    assert.throws(() => parseScanOnlyArgs(["--scan-only=a.apk", "--unsigned"]), /cannot be combined/);
    assert.throws(() => parseScanOnlyArgs(["--scan-only=a.apk", "--platform", "bsd"]), /must be win32/);
  });

  test("scanArtifactFile passes clean .apk/.so and fails closed on leaking UTF-8/UTF-16LE .so and deflated APK entries", () => {
    const cleanSo = join(work, "scan-file-clean.so");
    putFile(cleanSo, "/cargo/registry/src/ok.rs\0");
    assert.deepEqual(scanArtifactFile(cleanSo, { prefixes: winPrefixes(), log: () => {} }), {
      kind: "so",
      scannedSoCount: 1,
      entryCount: 0,
      hits: {},
    });

    const leakSo = join(work, "scan-file-leak.so");
    putFile(leakSo, Buffer.concat([
      Buffer.from("C:\\Users\\faketestuser\\.cargo\\registry\\src\\a.rs\0"),
      Buffer.from("c:/users/FAKETESTUSER/.cargo/registry/src/b.rs\0", "utf16le"),
    ]));
    assert.throws(
      () => scanArtifactFile(leakSo, { prefixes: winPrefixes(), log: () => {} }),
      (err) => {
        assert.doesNotMatch(err.message, /faketestuser/i);
        assert.ok(err.message.includes(JSON.stringify({ home: 2, cargo: 2 })));
        return true;
      },
    );

    const noSoApk = join(work, "scan-file-no-so.apk");
    putFile(noSoApk, makeZip([{ name: "AndroidManifest.xml", data: "x" }]));
    assert.throws(() => scanArtifactFile(noSoApk, { prefixes: winPrefixes(), log: () => {} }), /no lib\/\*\*\/\*\.so/);
    const badTxt = join(work, "bad.txt");
    putFile(badTxt, "x");
    assert.throws(() => scanArtifactFile(badTxt, { prefixes: winPrefixes(), log: () => {} }), /\.apk or \.so/);
    assert.throws(() => scanArtifactFile(join(work, "missing.apk"), { prefixes: winPrefixes(), log: () => {} }), /not found/);
  });

  test("CLI `node server/build-android.mjs --scan-only` exits 0 on clean APK and 1 with counts only on leaking APK", () => {
    const script = join(import.meta.dirname, "..", "server", "build-android.mjs");
    const cleanApk = join(work, "cli-clean.apk");
    putFile(cleanApk, makeZip([{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: "/cargo/ok.rs", method: 8 }]));
    const ok = spawnSync(process.execPath, [script, "--scan-only", cleanApk, "--home", WIN_HOME, "--platform", "win32"], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /scan-only: 0 hits/);
    assert.doesNotMatch(ok.stdout + ok.stderr, /faketestuser/i);

    const leakApk = join(work, "cli-leak.apk");
    putFile(
      leakApk,
      makeZip([{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: "C:\\Users\\faketestuser\\.cargo\\registry\\src\\x.rs\0".repeat(3), method: 8 }]),
    );
    const bad = spawnSync(process.execPath, [script, "--scan-only", leakApk, "--home", WIN_HOME, "--platform", "win32"], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /hits by prefix: \{"home":3,"cargo":3\}/);
    assert.doesNotMatch(bad.stdout + bad.stderr, /faketestuser/i);
  });

  test("readZipEntries returns both .so and non-.so entries", () => {
    const zip = makeZip([
      { name: "lib/arm64-v8a/a.so", data: "so", method: 8 },
      { name: "assets/b.txt", data: "txt", method: 8 },
    ]);
    assert.deepEqual(readZipEntries(zip).map((e) => e.name), ["lib/arm64-v8a/a.so", "assets/b.txt"]);
  });
});
