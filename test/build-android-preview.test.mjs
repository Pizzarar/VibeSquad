import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { ANDROID_TARGETS, assertPreviewOutDir, buildAndroidApk, ensureAndroidBuildTaskCli, findDebugApk, parseBuildArgs, planBuild, previewFallback, readZipSoEntries } from "../server/build-android.mjs";

const base = process.env.TMPDIR || join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(base, { recursive: true });
const work = mkdtempSync(join(base, "bapk-"));
after(() => rmSync(work, { recursive: true, force: true }));
const scratchRoot = join(work, "scratch");
mkdirSync(join(scratchRoot, "proj", "unit"), { recursive: true });
const OUT = join(scratchRoot, "proj", "unit", "out");
const TAURI = "/x/tauri.js";
const plan = (argv) => planBuild(argv, { rootDir: "/repo", tauriCliJs: TAURI, scratchRoot, nodeExe: "node" });

describe("parseBuildArgs", () => {
  test("release flags unchanged", () => {
    assert.deepEqual(parseBuildArgs([]), { pinFirst: false, sideload: false, unsigned: false, preview: false, target: undefined, out: undefined });
    assert.equal(parseBuildArgs(["--debug"]).sideload, true);
    assert.equal(parseBuildArgs(["--sideload"]).sideload, true);
    assert.equal(parseBuildArgs(["--pin-first"]).pinFirst, true);
    assert.equal(parseBuildArgs(["--unsigned"]).unsigned, true);
  });
  test("preview parses --target/--out in both forms; default target aarch64", () => {
    assert.equal(parseBuildArgs(["--preview", "--out", "/a"]).target, "aarch64");
    const o = parseBuildArgs(["--preview", "--target=x86_64", "--out=/a"]);
    assert.equal(o.target, "x86_64");
    assert.equal(o.out, "/a");
  });
  test("rejects bad target, preview+sideload, preview without out, x86_64 without preview, out without preview", () => {
    assert.throws(() => parseBuildArgs(["--preview", "--target", "arm", "--out", "/a"]), /--target must be/);
    assert.throws(() => parseBuildArgs(["--preview", "--sideload", "--out", "/a"]), /cannot be combined/);
    assert.throws(() => parseBuildArgs(["--preview", "--debug", "--out", "/a"]), /cannot be combined/);
    assert.throws(() => parseBuildArgs(["--preview", "--unsigned", "--out", "/a"]), /cannot be combined/);
    assert.throws(() => parseBuildArgs(["--preview", "--pin-first", "--out", "/a"]), /cannot be combined/);
    assert.throws(() => parseBuildArgs(["--preview"]), /needs --out/);
    assert.throws(() => parseBuildArgs(["--target", "x86_64"]), /requires --preview/);
    assert.throws(() => parseBuildArgs(["--target", "both"]), /requires --preview/);
    assert.throws(() => parseBuildArgs(["--out", "/a"]), /only valid with --preview/);
    assert.throws(() => parseBuildArgs(["--preview", "--out"]), /needs a value/);
  });
  test("target map", () => {
    assert.equal(ANDROID_TARGETS.x86_64, "x86_64-linux-android");
    assert.equal(ANDROID_TARGETS.aarch64, "aarch64-linux-android");
  });
});

describe("planBuild: release path unchanged", () => {
  const releaseArgs = [TAURI, "android", "build", "--apk", "--target", "aarch64", "--ci", "--config", "src-tauri/tauri.android.conf.json"];
  for (const argv of [[], ["--debug"], ["--sideload"], ["--unsigned"], ["--pin-first"], ["--target", "aarch64"]]) {
    test(`argv ${JSON.stringify(argv)}`, () => {
      const p = plan(argv);
      assert.deepEqual(p.steps, [{ id: "build:aarch64", cmd: "node", args: releaseArgs }]);
      assert.deepEqual(p.outputs, ["/repo/dist-desktop/VibeSquad.apk", "/repo/dist-desktop/VibeSquad.apk.sha256"]);
    });
  }
  test("modes", () => {
    assert.equal(plan([]).mode, "release");
    assert.equal(plan(["--debug"]).mode, "sideload");
    assert.equal(plan(["--unsigned"]).mode, "unsigned");
  });
});

describe("planBuild: preview", () => {
  test("x86_64 maps to Tauri --target x86_64, debug, outputs only under --out", () => {
    const p = plan(["--preview", "--target", "x86_64", "--out", OUT]);
    assert.equal(p.mode, "preview");
    assert.deepEqual(p.steps[0].args, [TAURI, "android", "build", "--apk", "--debug", "--target", "x86_64", "--ci", "--config", "src-tauri/tauri.android.conf.json"]);
    assert.deepEqual(p.outputs, [join(OUT, "VibeSquad-preview-x86_64.apk")]);
    assert.ok(!p.outputs.some((o) => o.includes("dist-desktop")));
  });
  test("both = x86_64 then aarch64; default target aarch64", () => {
    assert.deepEqual(plan(["--preview", "--target", "both", "--out", OUT]).steps.map((s) => s.abi), ["x86_64", "aarch64"]);
    assert.deepEqual(plan(["--preview", "--out", OUT]).steps.map((s) => s.abi), ["aarch64"]);
  });
  test("preview + sideload rejected", () => {
    assert.throws(() => plan(["--preview", "--sideload", "--out", OUT]), /cannot be combined/);
  });
  test("--out under /tmp, outside root, root itself, project-only, or .. rejected", () => {
    const opts = { scratchRoot, osTmp: "/tmp" };
    assert.throws(() => assertPreviewOutDir("/tmp/vs-out", opts), /temp directories/);
    assert.throws(() => assertPreviewOutDir("/var/tmp/x", opts), /temp directories/);
    assert.throws(() => assertPreviewOutDir(join(work, "elsewhere", "out"), opts), /must be inside/);
    assert.throws(() => assertPreviewOutDir(scratchRoot, opts), /must be inside/);
    assert.throws(() => assertPreviewOutDir(join(scratchRoot, "proj"), opts), /must be inside/);
    assert.throws(() => assertPreviewOutDir(`${scratchRoot}/proj/unit/../../x`, opts), /contains \.\./);
    assert.throws(() => assertPreviewOutDir("relative/out", opts), /absolute/);
  });
  test("symlink leaving the managed root rejected", () => {
    const outside = join(work, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(scratchRoot, "proj", "unit", "link"));
    assert.throws(() => assertPreviewOutDir(join(scratchRoot, "proj", "unit", "link", "o"), { scratchRoot, osTmp: "/tmp" }), /must be inside/);
  });
  test("a deeper dir under a unit is accepted", () => {
    assert.equal(assertPreviewOutDir(join(OUT, "deep"), { scratchRoot, osTmp: "/tmp" }), join(OUT, "deep"));
  });
});

describe("previewFallback", () => {
  test("per-ABI debug task, jniLibs dir and debug .so", () => {
    const a = previewFallback("aarch64", "/r");
    assert.equal(a.task, "assembleArm64Debug -x rustBuildArm64Debug");
    assert.equal(a.jniDir, "/r/src-tauri/gen/android/app/src/main/jniLibs/arm64-v8a");
    assert.equal(a.builtSo, "/r/src-tauri/target/aarch64-linux-android/debug/libvibesquad_desktop_lib.so");
    const x = previewFallback("x86_64", "/r");
    assert.equal(x.task, "assembleX86_64Debug -x rustBuildX86_64Debug");
    assert.equal(x.jniDir, "/r/src-tauri/gen/android/app/src/main/jniLibs/x86_64");
    assert.equal(x.builtSo, "/r/src-tauri/target/x86_64-linux-android/debug/libvibesquad_desktop_lib.so");
    assert.throws(() => previewFallback("arm", "/r"), /no preview fallback/);
  });

  test("honors CARGO_TARGET_DIR when passed via opts.env (idea-3755)", () => {
    const x = previewFallback("x86_64", "/r", { env: { CARGO_TARGET_DIR: "/shared-target" }, platform: "linux" });
    assert.equal(x.builtSo, "/shared-target/x86_64-linux-android/debug/libvibesquad_desktop_lib.so");
    const w = previewFallback("aarch64", "C:\\r", { env: { cargo_target_dir: "C:\\cache\\target" }, platform: "win32" });
    assert.equal(w.builtSo, join("C:\\cache\\target", "aarch64-linux-android", "debug", "libvibesquad_desktop_lib.so"));
  });
});

const apkRootOf = (root) => join(root, "src-tauri", "gen", "android", "app", "build", "outputs", "apk");
const put = (p, body = "x") => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
const fakeRoot = (name) => { const r = join(work, name); mkdirSync(join(r, "src-tauri", "gen", "android"), { recursive: true }); return r; };

describe("findDebugApk", () => {
  test("picks newest signed debug APK, skips -unsigned, ignores release, null when none", () => {
    const r = fakeRoot("fd1");
    assert.equal(findDebugApk(r), null);
    put(join(apkRootOf(r), "universal", "release", "rel.apk"));
    assert.equal(findDebugApk(r), null);
    put(join(apkRootOf(r), "universal", "debug", "app-universal-debug-unsigned.apk"));
    assert.equal(findDebugApk(r), null);
    put(join(apkRootOf(r), "universal", "debug", "app-universal-debug.apk"));
    assert.equal(findDebugApk(r), join(apkRootOf(r), "universal", "debug", "app-universal-debug.apk"));
  });
  test("newest mtime wins across flavors and within one dir, regardless of directory or name order", () => {
    const r = fakeRoot("fd1b");
    const at = (p, sec) => { put(p); utimesSync(p, sec, sec); };
    const a = join(apkRootOf(r), "universal", "debug", "a-old.apk");
    const z = join(apkRootOf(r), "x86_64", "debug", "z-mid.apk");
    const m = join(apkRootOf(r), "arm64", "debug", "m-new.apk");
    at(a, 1_000_000); at(z, 2_000_000); at(m, 3_000_000);
    assert.equal(findDebugApk(r), m); // the "universal"-first scan order does not beat a newer file elsewhere
    utimesSync(a, 4_000_000, 4_000_000);
    assert.equal(findDebugApk(r), a);
    const b = join(apkRootOf(r), "universal", "debug", "b-newest.apk");
    at(b, 5_000_000);
    assert.equal(findDebugApk(r), b);
    at(join(apkRootOf(r), "universal", "debug", "c-newest-unsigned.apk"), 9_000_000); // newer but -unsigned: skipped
    assert.equal(findDebugApk(r), b);
  });
});

function makePreviewApk(abi, payload) {
  const jni = abi === "x86_64" ? "x86_64" : "arm64-v8a";
  const name = Buffer.from(`lib/${jni}/libvibesquad_desktop_lib.so`, "utf8");
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const comp = deflateRawSync(raw);
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(8, 8);
  lfh.writeUInt32LE(comp.length, 18);
  lfh.writeUInt32LE(raw.length, 22);
  lfh.writeUInt16LE(name.length, 26);
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt32LE(comp.length, 20);
  cdh.writeUInt32LE(raw.length, 24);
  cdh.writeUInt16LE(name.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length + name.length, 12);
  eocd.writeUInt32LE(lfh.length + name.length + comp.length, 16);
  return Buffer.concat([lfh, name, comp, cdh, name, eocd]);
}
const readSoPayload = (apkPath) => readZipSoEntries(readFileSync(apkPath))[0].data.toString("utf8");

describe("buildAndroidApk preview (stubbed exec)", () => {
  const stub = (r, { failTauri = false } = {}) => {
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, args]);
      const i = args.indexOf("--target");
      if (args.includes("build") && i > -1) {
        if (failTauri) throw new Error("symlink");
        put(join(apkRootOf(r), "universal", "debug", "app-universal-debug.apk"), makePreviewApk(args[i + 1], `apk-${args[i + 1]}`));
      }
    };
    return { calls, exec };
  };
  test("writes only under --out, never dist-desktop, never touches release dirs; both = two APKs", async () => {
    const r = fakeRoot("fd2");
    put(join(apkRootOf(r), "universal", "release", "keep.apk"), "release");
    const { calls, exec } = stub(r);
    const out = join(OUT, "bb");
    const res = await buildAndroidApk({ rootDir: r, exec, preview: true, target: "both", outDir: out, scratchRoot, env: {}, home: "/home/faketestuser", platform: "linux" });
    assert.deepEqual(res.apkPaths, [join(out, "VibeSquad-preview-x86_64.apk"), join(out, "VibeSquad-preview-aarch64.apk")]);
    assert.equal(readSoPayload(res.apkPaths[0]), "apk-x86_64");
    assert.equal(readSoPayload(res.apkPaths[1]), "apk-aarch64"); // no stale pick from the first ABI
    assert.equal(readFileSync(join(apkRootOf(r), "universal", "release", "keep.apk"), "utf8"), "release");
    assert.equal(existsSync(join(r, "dist-desktop")), false);
    assert.equal(calls.filter(([, a]) => a.includes("--debug")).length, 2);
  });
  test("non-Windows tauri failure propagates; Windows with built .so runs the debug gradle task", async () => {
    const r = fakeRoot("fd3");
    const out = join(OUT, "cc");
    await assert.rejects(() => buildAndroidApk({ rootDir: r, exec: stub(r, { failTauri: true }).exec, preview: true, target: "x86_64", outDir: out, scratchRoot, env: {}, platform: "linux" }), /symlink/);
    const fb = previewFallback("x86_64", r);
    put(fb.builtSo, "so");
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, args]);
      if (args.includes("--target")) throw new Error("symlink");
      if (cmd === "cmd.exe") put(join(apkRootOf(r), "universal", "debug", "app-universal-debug.apk"), makePreviewApk("x86_64", "gradle"));
    };
    const res = await buildAndroidApk({ rootDir: r, exec, preview: true, target: "x86_64", outDir: out, scratchRoot, env: {}, home: "C:\\Users\\faketestuser", platform: "win32" });
    assert.equal(readFileSync(join(fb.jniDir, "libvibesquad_desktop_lib.so"), "utf8"), "so");
    assert.ok(calls.some(([c, a]) => c === "cmd.exe" && a[3].includes("assembleX86_64Debug")));
    assert.equal(readSoPayload(res.apkPaths[0]), "gradle");
    assert.equal(existsSync(join(r, "dist-desktop")), false);
  });
  test("Windows preview symlink fallback finds debug .so in CARGO_TARGET_DIR (idea-3755)", async () => {
    const r = fakeRoot("fd3-cargo-target");
    const customTarget = join(work, "preview-cargo-target");
    const out = join(OUT, "cc-cargo-target");
    put(join(customTarget, "x86_64-linux-android", "debug", "libvibesquad_desktop_lib.so"), "so-from-cache");
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, args]);
      if (args.includes("--target")) throw new Error("symlink");
      if (cmd === "cmd.exe") put(join(apkRootOf(r), "universal", "debug", "app-universal-debug.apk"), makePreviewApk("x86_64", "gradle-cache"));
    };
    const fb = previewFallback("x86_64", r);
    const res = await buildAndroidApk({
      rootDir: r,
      exec,
      preview: true,
      target: "x86_64",
      outDir: out,
      scratchRoot,
      env: { CARGO_TARGET_DIR: customTarget },
      home: "C:\\Users\\faketestuser",
      platform: "win32",
    });
    assert.equal(readFileSync(join(fb.jniDir, "libvibesquad_desktop_lib.so"), "utf8"), "so-from-cache");
    assert.ok(calls.some(([c, a]) => c === "cmd.exe" && a[3].includes("assembleX86_64Debug")));
    assert.equal(readSoPayload(res.apkPaths[0]), "gradle-cache");
  });
  test("per-ABI stub dirs: the stale debug dir of every flavor is deleted before each ABI; release dirs survive", async () => {
    const r = fakeRoot("fd5");
    const flavorOf = { x86_64: "x86_64", aarch64: "arm64" };
    put(join(apkRootOf(r), "universal", "release", "keep.apk"), "release");
    put(join(apkRootOf(r), "x86_64", "release", "keep2.apk"), "release2");
    // A stale debug APK from an earlier build, with a FUTURE mtime so only the delete (not mtime order) can keep it from winning.
    const stale = join(apkRootOf(r), "arm64", "debug", "stale-arm64-debug.apk");
    put(stale, "stale");
    utimesSync(stale, 4_000_000_000, 4_000_000_000);
    const seenBefore = [];
    const exec = (cmd, args) => {
      const i = args.indexOf("--target");
      if (!(args.includes("build") && i > -1)) return;
      const abi = args[i + 1];
      seenBefore.push([abi, ["x86_64", "arm64", "universal"].filter((f) => existsSync(join(apkRootOf(r), f, "debug")))]);
      put(join(apkRootOf(r), flavorOf[abi], "debug", `app-${abi}-debug.apk`), makePreviewApk(abi, `apk-${abi}`));
    };
    const out = join(OUT, "dd");
    const res = await buildAndroidApk({ rootDir: r, exec, preview: true, target: "both", outDir: out, scratchRoot, env: {}, home: "/home/faketestuser", platform: "linux" });
    assert.deepEqual(seenBefore, [["x86_64", []], ["aarch64", []]]); // nothing debug left standing when each ABI starts, the second ABI sees no x86_64 leftovers
    assert.equal(readSoPayload(res.apkPaths[0]), "apk-x86_64");
    assert.equal(readSoPayload(res.apkPaths[1]), "apk-aarch64");
    assert.equal(existsSync(stale), false);
    assert.equal(readFileSync(join(apkRootOf(r), "universal", "release", "keep.apk"), "utf8"), "release");
    assert.equal(readFileSync(join(apkRootOf(r), "x86_64", "release", "keep2.apk"), "utf8"), "release2");
  });
  test("preview fails closed on a host-path leak in the debug APK or its debug .so and never copies to --out (M1)", async () => {
    const leak = "/home/faketestuser/.cargo/registry/src/foo/lib.rs\0";
    const r1 = fakeRoot("fd-leak-apk");
    const out1 = join(OUT, "leak-apk");
    const exec1 = (_cmd, args) => {
      if (args.includes("build") && args.includes("--target")) {
        put(join(apkRootOf(r1), "universal", "debug", "app-universal-debug.apk"), makePreviewApk("aarch64", leak.repeat(4)));
      }
    };
    await assert.rejects(
      () => buildAndroidApk({ rootDir: r1, exec: exec1, preview: true, target: "aarch64", outDir: out1, scratchRoot, env: {}, home: "/home/faketestuser", platform: "linux" }),
      (err) => {
        assert.match(err.message, /hits by prefix:.*"home":4.*"cargo":4/);
        assert.doesNotMatch(err.message, /faketestuser/i);
        return true;
      },
    );
    assert.equal(existsSync(join(out1, "VibeSquad-preview-aarch64.apk")), false);

    // Leak only in the built debug .so on disk (APK entry itself is clean)
    const r2 = fakeRoot("fd-leak-so");
    const out2 = join(OUT, "leak-so");
    const exec2 = (_cmd, args) => {
      if (args.includes("build") && args.includes("--target")) {
        put(join(r2, "src-tauri", "target", "aarch64-linux-android", "debug", "libvibesquad_desktop_lib.so"), leak);
        put(join(apkRootOf(r2), "universal", "debug", "app-universal-debug.apk"), makePreviewApk("aarch64", "/cargo/clean.rs"));
      }
    };
    await assert.rejects(
      () => buildAndroidApk({ rootDir: r2, exec: exec2, preview: true, target: "aarch64", outDir: out2, scratchRoot, env: {}, home: "/home/faketestuser", platform: "linux" }),
      /hits by prefix:.*"home":1.*"cargo":1/,
    );
    assert.equal(existsSync(join(out2, "VibeSquad-preview-aarch64.apk")), false);
  });
  test("out dir that escapes via symlink is refused before any write", async () => {
    const r = fakeRoot("fd4");
    const outside = join(work, "outside2");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(scratchRoot, "proj", "unit", "lnk2"));
    const { exec } = stub(r);
    await assert.rejects(() => buildAndroidApk({ rootDir: r, exec, preview: true, outDir: join(scratchRoot, "proj", "unit", "lnk2", "o"), scratchRoot, env: {} }), /must be inside/);
  });
});

describe("ensureAndroidBuildTaskCli", () => {
  const sample = (exe) => [
    `        val executable = """${exe}""";`,
    `        val args = listOf("tauri", "android", "android-studio-script");`,
  ].join("\n");

  test("patches bare 'tauri' arg to tauri.js path when executable is node, and is idempotent", () => {
    const p = join(work, "bt1", "BuildTask.kt");
    put(p, sample("/usr/bin/node"));
    assert.equal(ensureAndroidBuildTaskCli(p, "/repo/node_modules/@tauri-apps/cli/tauri.js"), true);
    assert.match(readFileSync(p, "utf8"), /listOf\("\/repo\/node_modules\/@tauri-apps\/cli\/tauri\.js", "android", "android-studio-script"\)/);
    assert.equal(ensureAndroidBuildTaskCli(p, "/repo/node_modules/@tauri-apps/cli/tauri.js"), false);
  });

  test("escapes '$' in Kotlin string literal and leaves non-node or missing files untouched", () => {
    const p = join(work, "bt2", "BuildTask.kt");
    put(p, sample("/usr/bin/node"));
    assert.equal(ensureAndroidBuildTaskCli(p, "/opt/$vs/tauri.js"), true);
    assert.ok(readFileSync(p, "utf8").includes('listOf("/opt/\\$vs/tauri.js", "android", "android-studio-script")'));

    const p2 = join(work, "bt3", "BuildTask.kt");
    put(p2, sample("npx"));
    assert.equal(ensureAndroidBuildTaskCli(p2, "/repo/tauri.js"), false);
    assert.equal(readFileSync(p2, "utf8"), sample("npx"));

    assert.equal(ensureAndroidBuildTaskCli(join(work, "missing", "BuildTask.kt"), "/repo/tauri.js"), false);
  });

  test("fails fast with an actionable error when Tauri changes BuildTask.kt format (idea-3744)", () => {
    const pArgs = join(work, "bt-drift-args", "BuildTask.kt");
    put(pArgs, [
      `        val executable = """/usr/bin/node""";`,
      `        val args = listOf("tauri", "android", "new-script-name");`,
    ].join("\n"));
    assert.throws(
      () => ensureAndroidBuildTaskCli(pArgs, "/repo/node_modules/@tauri-apps/cli/tauri.js"),
      /cannot patch .*BuildTask\.kt.*ensureAndroidBuildTaskCli/i,
    );

    const pExe = join(work, "bt-drift-exe", "BuildTask.kt");
    put(pExe, `        val exe = "/usr/bin/node"\n        val args = listOf("tauri", "android", "android-studio-script")\n`);
    assert.throws(
      () => ensureAndroidBuildTaskCli(pExe, "/repo/node_modules/@tauri-apps/cli/tauri.js"),
      /cannot patch .*BuildTask\.kt.*ensureAndroidBuildTaskCli/i,
    );
  });
});
