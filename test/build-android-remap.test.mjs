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
  ANDROID_CARGO_MOBILE_LINK_ARGS,
  ANDROID_TARGETS,
  androidRustRemapChildEnv,
  assertAndroidSoNeeded,
  buildAndroidApk,
  checkAndroidSoNeeded,
  parseElfNeeded,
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

function makeElf64So(neededLibs = ["libandroid.so", "liblog.so", "libc.so"], { endian = "le", cls = 2 } = {}) {
  const is64 = cls === 2;
  const le = endian === "le";
  const strParts = [Buffer.from([0])];
  const strOffsets = [];
  let cursor = 1;
  for (const lib of neededLibs) {
    strOffsets.push(cursor);
    const b = Buffer.from(lib + "\0", "utf8");
    strParts.push(b);
    cursor += b.length;
  }
  const dynstr = Buffer.concat(strParts);
  const dynEntSize = is64 ? 16 : 8;
  const dynamic = Buffer.alloc((strOffsets.length + 1) * dynEntSize);
  strOffsets.forEach((off, i) => {
    const pos = i * dynEntSize;
    if (is64) {
      if (le) {
        dynamic.writeBigUInt64LE(1n, pos);
        dynamic.writeBigUInt64LE(BigInt(off), pos + 8);
      } else {
        dynamic.writeBigUInt64BE(1n, pos);
        dynamic.writeBigUInt64BE(BigInt(off), pos + 8);
      }
    } else if (le) {
      dynamic.writeUInt32LE(1, pos);
      dynamic.writeUInt32LE(off, pos + 4);
    } else {
      dynamic.writeUInt32BE(1, pos);
      dynamic.writeUInt32BE(off, pos + 4);
    }
  });
  // Last entry is already zeroed (DT_NULL).

  const ehSize = is64 ? 64 : 52;
  const shEntSize = is64 ? 64 : 40;
  const dynOff = ehSize;
  const strOff = dynOff + dynamic.length;
  const shOff = strOff + dynstr.length;
  const eh = Buffer.alloc(ehSize);
  eh[0] = 0x7f; eh[1] = 0x45; eh[2] = 0x4c; eh[3] = 0x46;
  eh[4] = cls;
  eh[5] = le ? 1 : 2;
  const w16 = (b, o, v) => (le ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
  const w32 = (b, o, v) => (le ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));
  const w64 = (b, o, v) => (le ? b.writeBigUInt64LE(BigInt(v), o) : b.writeBigUInt64BE(BigInt(v), o));
  if (is64) {
    w64(eh, 40, shOff);
    w16(eh, 58, shEntSize);
    w16(eh, 60, 3); // NULL, .dynamic, .dynstr
  } else {
    w32(eh, 32, shOff);
    w16(eh, 46, shEntSize);
    w16(eh, 48, 3);
  }
  const sh = Buffer.alloc(3 * shEntSize);
  // Section 1: SHT_DYNAMIC (type=6), link=2 (.dynstr)
  const s1 = shEntSize;
  w32(sh, s1 + 4, 6);
  if (is64) {
    w64(sh, s1 + 24, dynOff);
    w64(sh, s1 + 32, dynamic.length);
    w32(sh, s1 + 40, 2);
    w64(sh, s1 + 56, dynEntSize);
  } else {
    w32(sh, s1 + 16, dynOff);
    w32(sh, s1 + 20, dynamic.length);
    w32(sh, s1 + 24, 2);
    w32(sh, s1 + 36, dynEntSize);
  }
  // Section 2: SHT_STRTAB (type=3)
  const s2 = 2 * shEntSize;
  w32(sh, s2 + 4, 3);
  if (is64) {
    w64(sh, s2 + 24, strOff);
    w64(sh, s2 + 32, dynstr.length);
  } else {
    w32(sh, s2 + 16, strOff);
    w32(sh, s2 + 20, dynstr.length);
  }
  return Buffer.concat([eh, dynamic, dynstr, sh]);
}

function makeZip(entries, { comment = Buffer.alloc(0), zip64Eocd = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const method = entry.method ?? 0;
    const comp = method === 8 ? deflateRawSync(raw) : raw;
    const dataDesc = Boolean(entry.dataDescriptor);
    const flags = (entry.flags ?? 0) | (dataDesc ? 0x0008 : 0);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    // When bit-3 data descriptor is set, local file header stores 0 for crc/sizes and follows data with PK\x07\x08.
    lfh.writeUInt32LE(dataDesc ? 0 : comp.length, 18);
    lfh.writeUInt32LE(dataDesc ? 0 : raw.length, 22);
    lfh.writeUInt16LE(name.length, 26);
    locals.push(lfh, name, comp);
    let dd = Buffer.alloc(0);
    if (dataDesc) {
      dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(0, 4);
      dd.writeUInt32LE(comp.length, 8);
      dd.writeUInt32LE(raw.length, 12);
      locals.push(dd);
    }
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
    offset += lfh.length + name.length + comp.length + dd.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(zip64Eocd ? 0xffff : entries.length, 10);
  eocd.writeUInt32LE(zip64Eocd ? 0xffffffff : cdBuf.length, 12);
  eocd.writeUInt32LE(zip64Eocd ? 0xffffffff : offset, 16);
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

async function captureLogs(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    return { result: await fn(), logs };
  } catch (err) {
    err._capturedLogs = logs;
    throw err;
  } finally {
    console.log = orig;
  }
}

describe("androidRustRemapChildEnv", () => {
  test("uses CARGO_ENCODED_RUSTFLAGS (not --config build.rustflags) and prepends cargo-mobile2 Android link args", () => {
    const baseEnv = { Path: "C:\\Windows", COMSPEC: "cmd.exe" };
    const r = androidRustRemapChildEnv(baseEnv, winPrefixes(), { targetTriple: ANDROID_TARGETS.aarch64, platform: "win32" });
    assert.equal(r.via, "CARGO_ENCODED_RUSTFLAGS");
    assert.deepEqual(r.cargoArgs, []);
    assert.equal(r.env.Path, "C:\\Windows");
    assert.deepEqual(r.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f"), [...ANDROID_CARGO_MOBILE_LINK_ARGS, ...r.flags]);
    assert.deepEqual(ANDROID_CARGO_MOBILE_LINK_ARGS, ["-Clink-arg=-landroid", "-Clink-arg=-llog", "-Clink-arg=-lOpenSLES"]);
    assert.equal("CARGO_ENCODED_RUSTFLAGS" in baseEnv, false);
  });

  test("preserves CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS (win32 case-insensitive), keeps missing cargo-mobile2 link args, and drops the target var", () => {
    const env = { Path: "p", cargo_target_aarch64_linux_android_rustflags: "-C link-arg=-Wl,-z,max-page-size=16384  -C link-arg=-llog" };
    const r = androidRustRemapChildEnv(env, winPrefixes(), { targetTriple: ANDROID_TARGETS.aarch64, platform: "win32" });
    assert.equal(r.via, "CARGO_ENCODED_RUSTFLAGS");
    assert.deepEqual(r.cargoArgs, []);
    assert.equal(Object.keys(r.env).some((k) => k.toUpperCase() === "CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS"), false);
    const parts = r.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f");
    // -Clink-arg=-llog was already present in split form (`-C`, `link-arg=-llog`), so only landroid + lOpenSLES are prepended.
    assert.deepEqual(parts.slice(0, 6), ["-Clink-arg=-landroid", "-Clink-arg=-lOpenSLES", "-C", "link-arg=-Wl,-z,max-page-size=16384", "-C", "link-arg=-llog"]);
    assert.deepEqual(parts.slice(6), r.flags);
  });

  test("preserves CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS for x86_64 preview target", () => {
    const env = { CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS: "-Cstrip=symbols" };
    const r = androidRustRemapChildEnv(env, posixPrefixes(), { targetTriple: ANDROID_TARGETS.x86_64, platform: "linux" });
    assert.equal(r.via, "CARGO_ENCODED_RUSTFLAGS");
    assert.equal("CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS" in r.env, false);
    assert.deepEqual(r.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f"), [...ANDROID_CARGO_MOBILE_LINK_ARGS, "-Cstrip=symbols", ...r.flags]);
  });

  test("does not duplicate cargo-mobile2 link args when already present in CARGO_TARGET_*_RUSTFLAGS", () => {
    const env = { CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: "-Clink-arg=-landroid -Clink-arg=-llog -Clink-arg=-lOpenSLES" };
    const r = androidRustRemapChildEnv(env, posixPrefixes(), { targetTriple: ANDROID_TARGETS.aarch64, platform: "linux" });
    assert.deepEqual(r.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f"), ["-Clink-arg=-landroid", "-Clink-arg=-llog", "-Clink-arg=-lOpenSLES", ...r.flags]);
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
    assert.throws(
      () => readZipEntries(makeZip([{ name: "lib/arm64-v8a/a.so", data: "x" }], { zip64Eocd: true })),
      /ZIP64/,
    );
  });

  test("reads bit-3 data-descriptor entries (zeroed local sizes, trailing PK\\x07\\x08 descriptor, true sizes in CD)", () => {
    const zip = makeZip([
      { name: "lib/arm64-v8a/libdeflated.so", data: "hello-descriptor-deflated", method: 8, dataDescriptor: true },
      { name: "lib/arm64-v8a/libstored.so", data: "hello-descriptor-stored", method: 0, dataDescriptor: true },
      { name: "assets/info.txt", data: "asset-dd", method: 8, dataDescriptor: true },
    ]);
    const out = readZipEntries(zip);
    assert.deepEqual(
      out.map((e) => [e.name, e.data.toString("utf8")]),
      [
        ["lib/arm64-v8a/libdeflated.so", "hello-descriptor-deflated"],
        ["lib/arm64-v8a/libstored.so", "hello-descriptor-stored"],
        ["assets/info.txt", "asset-dd"],
      ],
    );
  });
});

describe("parseElfNeeded + checkAndroidSoNeeded (H1 guard)", () => {
  test("parses ELF64 LE, ELF64 BE, and ELF32 LE DT_NEEDED entries", () => {
    const libs = ["libandroid.so", "libdl.so", "liblog.so", "libm.so", "libc.so"];
    assert.deepEqual(parseElfNeeded(makeElf64So(libs, { endian: "le", cls: 2 })), { ok: true, needed: libs });
    assert.deepEqual(parseElfNeeded(makeElf64So(libs, { endian: "be", cls: 2 })), { ok: true, needed: libs });
    assert.deepEqual(parseElfNeeded(makeElf64So(libs, { endian: "le", cls: 1 })), { ok: true, needed: libs });
  });

  test("fails closed when libandroid.so or liblog.so is missing; passes when both are present", () => {
    const logs = [];
    const warns = [];
    const ok = checkAndroidSoNeeded({
      buf: makeElf64So(["libandroid.so", "liblog.so", "libc.so"]),
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
    });
    assert.deepEqual(ok, { checked: true, needed: ["libandroid.so", "liblog.so", "libc.so"] });
    assert.match(logs[0], /NEEDED guard: OK \(libandroid\.so, liblog\.so, libc\.so\)/);
    assert.equal(warns.length, 0);

    assert.throws(
      () => checkAndroidSoNeeded({ buf: makeElf64So(["libandroid.so", "libc.so"]), log: () => {}, warn: () => {} }),
      /missing required DT_NEEDED libraries: liblog\.so/,
    );
    assert.throws(
      () => checkAndroidSoNeeded({ buf: makeElf64So(["libc.so"]), log: () => {}, warn: () => {} }),
      /missing required DT_NEEDED libraries: libandroid\.so, liblog\.so/,
    );
  });

  test("fails soft to a warning on non-ELF or malformed binaries", () => {
    const warns = [];
    const res = checkAndroidSoNeeded({ buf: Buffer.from("not-an-elf"), log: () => {}, warn: (m) => warns.push(m) });
    assert.equal(res.checked, false);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /NEEDED guard skipped/);

    assert.equal(parseElfNeeded(Buffer.from("tiny")).ok, false);
    const noSh = Buffer.alloc(64);
    noSh.write("\x7fELF\x02\x01", 0, "binary");
    assert.equal(parseElfNeeded(noSh).ok, false);
  });

  test("assertAndroidSoNeeded falls back to the APK .so entry when disk .so is absent", () => {
    const { root, apkPath } = stageRoot("needed-apk-fallback", {
      soData: null,
      apkEntries: [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: makeElf64So(["libandroid.so", "libc.so"]), method: 8 }],
    });
    assert.throws(
      () => assertAndroidSoNeeded({ rootDir: root, apkPath, env: {}, platform: "linux", log: () => {}, warn: () => {} }),
      /missing required DT_NEEDED libraries: liblog\.so/,
    );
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
  test("passes CARGO_ENCODED_RUSTFLAGS only to tauri android build, preserves target rustflags, never logs username or flags", async () => {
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
    const { logs } = await captureLogs(() =>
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
    assert.deepEqual(parts.slice(0, 4), [...ANDROID_CARGO_MOBILE_LINK_ARGS, "-Clink-arg=-Wl,-z,max-page-size=16384"]);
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

  test("a leaking .so throws BEFORE signing and BEFORE staging (release, --unsigned, --sideload, --debug)", async () => {
    const leak = Buffer.from("/home/faketestuser/.cargo/registry/src/tokio-1.0/src/lib.rs\0");
    // Ensure the deflated APK zip bytes themselves do NOT contain the plaintext string; only the inflated .so does.
    const deflated = deflateRawSync(leak.toString("utf8").repeat(10));
    assert.equal(deflated.includes(Buffer.from("faketestuser")), false);

    const modes = [
      ["release", {}],
      ["unsigned", { unsigned: true }],
      ["sideload", { sideload: true }],
      ["debug", { debug: true }],
    ];
    for (const [label, opts] of modes) {
      const { root, sdk } = stageRoot(`e2e-leak-${label}`, {
        soData: "clean-so",
        apkEntries: [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: leak.toString("utf8").repeat(10), method: 8 }],
      });
      const calls = [];
      let caught = null;
      try {
        await captureLogs(() =>
          buildAndroidApk({
            rootDir: root,
            home: POSIX_HOME,
            platform: "linux",
            env: { PATH: "/bin", ANDROID_HOME: sdk },
            exec: (cmd, args) => { calls.push([cmd, ...args]); },
            ...opts,
          }),
        );
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, `expected throw (${label})`);
      assert.match(caught.message, /hits by prefix:.*"home":10.*"cargo":10/);
      assert.doesNotMatch(caught.message, /faketestuser/i);
      assert.doesNotMatch((caught._capturedLogs || []).join("\n"), /faketestuser|remap-path-prefix/i);
      assert.equal(calls.some((c) => c.some((a) => /apksigner|sign|verify/.test(String(a)))), false, `${label}: must fail before signing`);
      assert.equal(existsSync(join(root, "dist-desktop", "VibeSquad.apk")), false, `${label}: must fail before staging`);
      assert.equal(existsSync(join(root, "dist-desktop", "VibeSquad.apk.sha256")), false, `${label}: no sidecar`);
    }
  });

  test("a built .so missing libandroid.so or liblog.so fails closed before signing/staging", async () => {
    const badSo = makeElf64So(["libc.so"]);
    const { root, sdk } = stageRoot("e2e-needed-missing", {
      soData: badSo,
      apkEntries: [{ name: "lib/arm64-v8a/libvibesquad_desktop_lib.so", data: badSo, method: 8 }],
    });
    const calls = [];
    await assert.rejects(
      () => buildAndroidApk({
        rootDir: root,
        home: POSIX_HOME,
        platform: "linux",
        env: { PATH: "/bin", ANDROID_HOME: sdk },
        exec: (cmd, args) => { calls.push([cmd, ...args]); },
      }),
      /missing required DT_NEEDED libraries: libandroid\.so, liblog\.so/,
    );
    assert.equal(calls.some((c) => c.some((a) => /apksigner|sign|verify/.test(String(a)))), false);
    assert.equal(existsSync(join(root, "dist-desktop", "VibeSquad.apk")), false);
  });

  test("preview mode passes CARGO_ENCODED_RUSTFLAGS per ABI with cargo-mobile2 link args, scans debug APK, and never logs flags", async () => {
    const { root } = stageRoot("e2e-preview", { soData: null });
    const scratchRoot = join(work, "scratch");
    const outDir = join(scratchRoot, "proj", "unit", "out");
    const calls = [];
    const exec = (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env || {} });
      const i = args.indexOf("--target");
      if (args.includes("build") && i > -1) {
        const abi = args[i + 1];
        const jni = abi === "x86_64" ? "x86_64" : "arm64-v8a";
        putFile(
          join(root, "src-tauri", "gen", "android", "app", "build", "outputs", "apk", "universal", "debug", "app-universal-debug.apk"),
          makeZip([{ name: `lib/${jni}/libvibesquad_desktop_lib.so`, data: "/cargo/ok.rs", method: 8 }]),
        );
      }
    };
    const { logs } = await captureLogs(() =>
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
    assert.deepEqual(buildCalls[0].env.CARGO_ENCODED_RUSTFLAGS.split("\x1f").slice(0, 4), [...ANDROID_CARGO_MOBILE_LINK_ARGS, "-Cx86"]);
    assert.equal(buildCalls[0].env.CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS, undefined);
    assert.deepEqual(buildCalls[1].env.CARGO_ENCODED_RUSTFLAGS.split("\x1f").slice(0, 3), [...ANDROID_CARGO_MOBILE_LINK_ARGS]);
    assert.ok(buildCalls[1].env.CARGO_ENCODED_RUSTFLAGS.includes(`--remap-path-prefix=${POSIX_HOME}/.cargo=/cargo`));
    assert.doesNotMatch(logs.join("\n"), /faketestuser|remap-path-prefix/i);
  });

  test("build-android.mjs source guard: scan before signing/staging and before preview copy, never logs remap.flags", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "server", "build-android.mjs"), "utf8");
    const body = src.slice(src.indexOf("export async function buildAndroidApk("));
    const previewBody = body.slice(body.indexOf('if (plan.mode === "preview")'), body.indexOf("// Step 4:"));
    const previewScanAt = previewBody.indexOf("scanAndroidHostPaths({");
    assert.ok(previewScanAt > 0 && previewScanAt < previewBody.indexOf("copyFileSync(built, dest)"), "preview scan must run before copyFileSync");
    const releaseBody = body.slice(body.indexOf("// Step 4:"));
    const scanAt = releaseBody.indexOf("scanAndroidHostPaths({");
    assert.ok(scanAt > 0);
    for (const token of ["assertAndroidSoNeeded({", "ensureAndroidKeystore({", "signAndVerifyApk({", "signSideloadApk({", "copyFileSync(apk, destApk)"]) {
      assert.ok(scanAt < releaseBody.indexOf(token), `scan must run before ${token}`);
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

  test("Windows preview symlink fallback passes --no-daemon and GRADLE_OPTS=-Dorg.gradle.daemon=false", async () => {
    const { root } = stageRoot("gradle-fallback-preview", { soData: null });
    const scratchRoot = join(work, "scratch-gd");
    const outDir = join(scratchRoot, "proj", "unit", "out");
    putFile(join(root, "src-tauri", "target", "x86_64-linux-android", "debug", "libvibesquad_desktop_lib.so"), "so");
    const calls = [];
    const exec = (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env || {} });
      if (args.includes("--target")) throw new Error("symlink");
      if (cmd === "cmd.exe") {
        putFile(
          join(root, "src-tauri", "gen", "android", "app", "build", "outputs", "apk", "universal", "debug", "app-universal-debug.apk"),
          makeZip([{ name: "lib/x86_64/libvibesquad_desktop_lib.so", data: "debug-so", method: 8 }]),
        );
      }
    };
    await captureLogs(() =>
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
