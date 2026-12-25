import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PINS, SetupError, _fetchPinnedLocal, createSetupContext, installLocalSdk, installScrcpy, parseAccelCheck, parseAdbVersion, parseAvdList, parseEmulatorVersion, parseScrcpyVersion, probe, setup, toolPaths } from "../server/device-sdk-setup.mjs";

const base = process.env.TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "unit-and-phone-p1b");
mkdirSync(base, { recursive: true });
const tmp = mkdtempSync(join(base, "sdks-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

import { symlinkSync, realpathSync, readFileSync } from "node:fs";
const ok = (stdout = "", stderr = "", code = 0) => ({ code, stdout, stderr });
const ACCEL_OK = "accel:\n0\nWHPX(10.0.26300) is installed and usable.\naccel\n";
const ACCEL_NO = "accel:\n1\nWHPX is not installed or not enabled.\naccel\n";

test("pins: https, 64-hex sha256, avd name", () => {
  for (const p of [PINS.scrcpy.win64, PINS.scrcpy.linux, PINS.jdk17, PINS.cmdlineTools]) {
    assert.match(p.url, /^https:\/\//);
    assert.match(p.sha256, /^[0-9a-f]{64}$/);
  }
  assert.match(PINS.scrcpy.version, /^v\d+\.\d+/);
  assert.match(PINS.avdName, /^[A-Za-z0-9_.-]+$/);
  assert.throws(() => { PINS.scrcpy.version = "x"; });
});

test("parsers", () => {
  assert.deepEqual(parseAvdList("INFO    | x\nPixel_10a\r\nWear_OS_Large_Round\n\nbad name\n"), ["Pixel_10a", "Wear_OS_Large_Round"].filter(Boolean));
  assert.equal(parseAdbVersion("Android Debug Bridge version 1.0.41\nVersion 37.0.3"), "1.0.41");
  assert.equal(parseAdbVersion("nope"), null);
  assert.equal(parseEmulatorVersion("Android emulator version 37.3.10.0 (build_id 1)"), "37.3.10.0");
  assert.equal(parseScrcpyVersion("scrcpy 5.1 <https://github.com/Genymobile/scrcpy>\n    dependencies"), "5.1");
  assert.equal(parseScrcpyVersion(""), null);
});

test("accel-check: usable, unusable, missing markers, ssh banner noise, nonzero exit", () => {
  assert.deepEqual(parseAccelCheck(ACCEL_OK), { usable: true, kind: "WHPX", code: 0, detail: "WHPX(10.0.26300) is installed and usable." });
  const no = parseAccelCheck(ACCEL_NO);
  assert.equal(no.usable, false); assert.equal(no.code, 1);
  assert.equal(parseAccelCheck("KVM (version 12) is installed and usable.").usable, false); // no accel: markers => unknown, not usable
  const noisy = parseAccelCheck(`** WARNING: connection is not using a post-quantum key exchange algorithm.\n${ACCEL_OK}#< CLIXML <Objs`);
  assert.equal(noisy.usable, true);
  assert.equal(noisy.detail, "WHPX(10.0.26300) is installed and usable.");
  assert.equal(parseAccelCheck("accel:\n0\nKVM (version 12) is not usable.\naccel\n").usable, false);
  assert.equal(parseAccelCheck(ACCEL_OK, 3).usable, false);
  assert.equal(parseAccelCheck(undefined).usable, false);
});

test("context: host validation and sdk root", () => {
  assert.throws(() => createSetupContext({ host: "bogus" }), (e) => e.code === "BAD_HOST");
  assert.throws(() => createSetupContext({ host: "ssh:-oProxyCommand=x" }), (e) => e.code === "BAD_ALIAS");
  const l = createSetupContext({ host: "local", env: {}, home: "/h" });
  assert.equal(l.sdkRoot, "/h/.vibesquad/cache/android-sdk");
  assert.equal(toolPaths(l).scrcpy, `/h/.vibesquad/tools/scrcpy/${PINS.scrcpy.linux.dir}/scrcpy`);
  assert.equal(createSetupContext({ host: "local", env: { ANDROID_HOME: "/a" }, home: "/h" }).sdkRoot, "/a");
  assert.equal(createSetupContext({ host: "local", env: { ANDROID_SDK_ROOT: "/sr", ANDROID_HOME: "/a" }, home: "/h" }).sdkRoot, "/sr");
  assert.equal(createSetupContext({ host: "local", env: { VS_DEVICE_SDK_ROOT: "/v", ANDROID_SDK_ROOT: "/sr", ANDROID_HOME: "/a" }, home: "/h" }).sdkRoot, "/v");
  assert.equal(createSetupContext({ host: "local", sdkRoot: "/cfg", env: { VS_DEVICE_SDK_ROOT: "/v", ANDROID_SDK_ROOT: "/sr", ANDROID_HOME: "/a" }, home: "/h" }).sdkRoot, "/cfg");
  const s = createSetupContext({ host: "ssh:mediapp", env: {} });
  assert.equal(s.kind, "ssh"); assert.equal(s.os, "win"); assert.equal(s.sdkRoot, null);
});

function localCtx({ files = new Set(), runs = {}, calls = [], platform = "linux", arch = "x64" } = {}) {
  return createSetupContext({
    host: "local", env: {}, home: join(tmp, "lh"), platform, arch,
    exists: async (p) => files.has(p),
    runner: async (file, args) => { calls.push([file, ...args]); const r = runs[file]?.(args); if (!r) throw new SetupError("NOPE", `unexpected run ${file}`); return r; },
  });
}

test("probe: found tools, avds, accel usable (local, fakes)", async () => {
  const c = localCtx({});
  const t = toolPaths(c);
  const files = new Set([t.adb, t.emulator, t.scrcpy]);
  const ctx = localCtx({ files, runs: {
    [t.adb]: () => ok("Android Debug Bridge version 1.0.41\n"),
    [t.emulator]: (a) => (a[0] === "-version" ? ok("Android emulator version 37.3.10.0\n") : a[0] === "-list-avds" ? ok("Pixel_10a\n") : ok(ACCEL_OK)),
    [t.scrcpy]: () => ok("scrcpy 5.1 <x>\n"),
  } });
  const r = await probe(ctx);
  assert.equal(r.sdkPresent, true);
  assert.equal(r.adb.version, "1.0.41");
  assert.equal(r.emulator.version, "37.3.10.0");
  assert.deepEqual(r.avds, ["Pixel_10a"]);
  assert.equal(r.accel.usable, true);
  assert.equal(r.scrcpy.matchesPin, true);
});

test("probe: nothing installed reports found:false and never throws; accel failure and unusable accel are data", async () => {
  const empty = await probe(localCtx({}));
  assert.equal(empty.sdkPresent, false);
  assert.equal(empty.adb.found, false);
  assert.equal(empty.accel.checked, false);
  assert.deepEqual(empty.avds, []);
  const t = toolPaths(localCtx({}));
  const mk = (accel) => localCtx({ files: new Set([t.adb, t.emulator]), runs: {
    [t.adb]: () => ok("Android Debug Bridge version 1.0.41"),
    [t.emulator]: (a) => (a[0] === "-version" ? ok("Android emulator version 1.2.3") : a[0] === "-list-avds" ? ok("a\n") : accel()),
  } });
  const un = await probe(mk(() => ok(ACCEL_NO, "", 1)));
  assert.equal(un.accel.checked, true); assert.equal(un.accel.usable, false);
  const boom = await probe(mk(() => { throw new SetupError("ETIMEDOUT", "timed out"); }));
  assert.equal(boom.accel.checked, false); assert.match(boom.accel.detail, /timed out/);
  assert.equal(boom.avds[0], "a");
});

// --- download / verify / extract with a real tiny tarball, no network ---
function makeTarball(dir, top) {
  mkdirSync(join(dir, "src", top), { recursive: true });
  writeFileSync(join(dir, "src", top, "scrcpy"), "#!/bin/sh\necho 'scrcpy 5.1 fake'\n", { mode: 0o755 });
  const tgz = join(dir, "fixture.tgz");
  execFileSync("tar", ["-czf", tgz, "-C", join(dir, "src"), top]);
  return tgz;
}

test("verified download unpacks; sha mismatch refuses and leaves nothing; staging is cleaned", async () => {
  const dir = join(tmp, ".vibesquad", "dl");
  mkdirSync(dir, { recursive: true });
  const tgz = makeTarball(dir, "pkg-1");
  const goodSha = (await import("node:crypto")).createHash("sha256").update((await import("node:fs")).readFileSync(tgz)).digest("hex");
  const ctx = createSetupContext({ host: "local", env: {}, home: tmp, download: async (_u, dest) => copyFileSync(tgz, dest) });
  const root = join(dir, "root");
  const final = await _fetchPinnedLocal(ctx, { url: "https://github.com/x", sha256: goodSha, dir: "pkg-final" }, root, "tgz");
  assert.ok(existsSync(join(final, "scrcpy")));
  assert.deepEqual(readdirSync(root), ["pkg-final"]);
  const root2 = join(dir, "root2");
  await assert.rejects(_fetchPinnedLocal(ctx, { url: "https://github.com/x", sha256: "0".repeat(64), dir: "pkg-final" }, root2, "tgz"), (e) => e.code === "SHA256_MISMATCH");
  assert.deepEqual(readdirSync(root2), []); // nothing unpacked, stage removed
  await assert.rejects(_fetchPinnedLocal(ctx, { url: "u", sha256: "short", dir: "d" }, root2, "tgz"), (e) => e.code === "BAD_PIN");
});

test("download failure surfaces and cleans staging", async () => {
  const root = join(tmp, ".vibesquad", "dlfail");
  const ctx = createSetupContext({ host: "local", env: {}, home: tmp, download: async () => { throw new SetupError("DOWNLOAD_FAILED", "404"); } });
  await assert.rejects(_fetchPinnedLocal(ctx, { url: "https://github.com/x", sha256: "a".repeat(64), dir: "d" }, root, "tgz"), (e) => e.code === "DOWNLOAD_FAILED");
  assert.deepEqual(readdirSync(root), []);
});

test("installScrcpy local: idempotent when pinned version already runs (no download)", async () => {
  const t = toolPaths(localCtx({}));
  let downloads = 0;
  const ctx = createSetupContext({ host: "local", env: {}, home: join(tmp, "lh"), platform: "linux", arch: "x64", exists: async (p) => p === t.scrcpy, runner: async () => ok("scrcpy 5.1 x"), download: async () => { downloads++; } });
  const r = await installScrcpy(ctx);
  assert.deepEqual(r, { changed: false, path: t.scrcpy, version: "5.1" });
  assert.equal(downloads, 0);
});

test("installScrcpy local: unsupported platforms refuse before any download", async () => {
  let downloads = 0;
  for (const [platform, arch] of [["darwin", "arm64"], ["linux", "arm64"], ["win32", "x64"]]) {
    const ctx = createSetupContext({ host: "local", env: {}, home: "/h", platform, arch, exists: async () => false, runner: async () => ok(), download: async () => { downloads++; } });
    await assert.rejects(installScrcpy(ctx), (e) => e.code === "UNSUPPORTED_PLATFORM");
  }
  assert.equal(downloads, 0);
});

test("installLocalSdk: refuses over ssh and on non-linux", async () => {
  await assert.rejects(installLocalSdk(createSetupContext({ host: "ssh:mediapp", env: {} })), (e) => e.code === "SDK_REUSE_ONLY");
  await assert.rejects(installLocalSdk(localCtx({ platform: "darwin" })), (e) => e.code === "UNSUPPORTED_PLATFORM");
});

test("installLocalSdk: everything present is a no-op (no sdkmanager call)", async () => {
  const t = toolPaths(localCtx({}));
  const files = new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager, t.adb, t.emulator, join(t.sdkRoot, "system-images", "android-35", "google_apis", "x86_64", "system.img")]);
  const calls = [];
  const ctx = localCtx({ files, calls, runs: { [t.emulator]: () => ok(`${PINS.avdName}\n`) } });
  const r = await installLocalSdk(ctx);
  assert.deepEqual(r, { changed: false, done: [], revisions: {} });
  assert.deepEqual(calls.map((c) => c[0]), [t.emulator]);
});

test("installLocalSdk: missing packages -> licenses then sdkmanager with --sdk_root, then avd create; failure codes", async () => {
  const t = toolPaths(localCtx({}));
  const files = new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager]);
  const calls = [];
  const ctx = localCtx({ files, calls, runs: {
    [t.sdkmanager]: (a) => { if (!a.includes("--licenses")) for (const f of [t.adb, t.emulator, join(t.sdkRoot, "system-images", "android-35", "google_apis", "x86_64", "system.img")]) files.add(f); return ok(); },
    [t.emulator]: () => ok(""),
    [t.avdmanager]: () => ok(),
  } });
  const r = await installLocalSdk(ctx);
  assert.deepEqual(r.done, ["platform-tools", "emulator", PINS.systemImage, `avd:${PINS.avdName}`]);
  assert.deepEqual(calls[0], [t.sdkmanager, `--sdk_root=${t.sdkRoot}`, "--licenses"]);
  assert.deepEqual(calls[1].slice(0, 2), [t.sdkmanager, `--sdk_root=${t.sdkRoot}`]);
  assert.ok(calls[1].includes("platform-tools") && calls[1].includes(PINS.systemImage));
  const bad = localCtx({ files: new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager]), runs: { [t.sdkmanager]: (a) => (a.includes("--licenses") ? ok() : ok("", "boom", 1)) } });
  await assert.rejects(installLocalSdk(bad), (e) => e.code === "SDKMANAGER_FAILED");
});

// --- ssh (mediapp) with a fake powershell channel ---
const decodeScript = (b64) => Buffer.from(b64, "base64").toString("utf16le");
function sshCtx({ scrcpyInstalled = false, hashFail = false, calls = [], scrcpyExit = 0 } = {}) {
  let installed = scrcpyInstalled;
  const tools = (p) => p.endsWith("scrcpy.exe") ? installed : true;
  const ps = async (script) => {
    calls.push(script);
    if (script.startsWith("Write-Output $env:USERPROFILE")) return ok("C:\\Users\\alice\n\nC:\\Users\\alice\\AppData\\Local\\Android\\Sdk\n");
    if (script.startsWith("Test-Path")) return ok(tools(/'(.*)'/.exec(script)[1]) ? "True\n" : "False\n");
    if (script.includes("Invoke-WebRequest")) {
      if (hashFail) return ok("", "SHA256_MISMATCH got deadbeef", 1);
      installed = true; return ok("INSTALL_OK\n");
    }
    const payload = JSON.parse(Buffer.from(/FromBase64String\('([^']+)'\)/.exec(script)[1], "base64").toString("utf8"));
    if (payload.exe.endsWith("scrcpy.exe")) return ok("scrcpy 5.1 <x>\n", "", scrcpyExit);
    if (payload.exe.endsWith("adb.exe")) return ok("Android Debug Bridge version 1.0.41\n");
    if (payload.args[0] === "-version") return ok("Android emulator version 37.3.10.0\n");
    if (payload.args[0] === "-list-avds") return ok("Pixel_10a\nPixel_10_Pro_XL\n");
    return ok(ACCEL_OK);
  };
  return createSetupContext({ host: "ssh:mediapp", env: {}, ps });
}

test("ssh: probe resolves profile + Android Studio SDK, reports typed data", async () => {
  const r = await probe(sshCtx({ scrcpyInstalled: true }));
  assert.equal(r.host, "ssh:mediapp");
  assert.equal(r.sdkRoot, "C:\\Users\\alice\\AppData\\Local\\Android\\Sdk");
  assert.deepEqual(r.avds, ["Pixel_10a", "Pixel_10_Pro_XL"]);
  assert.equal(r.accel.usable, true);
  assert.equal(r.scrcpy.path, "C:\\Users\\alice\\.vibesquad\\tools\\scrcpy\\scrcpy-win64-v5.1\\scrcpy.exe");
});

test("ssh: installScrcpy script pins url + sha256, checks hash before extracting, cleans up; then reports installed", async () => {
  const calls = [];
  const r = await setup(sshCtx({ calls }));
  assert.equal(r.steps.scrcpy.changed, true);
  assert.equal(r.steps.sdk, undefined); // ssh never installs an SDK
  const script = calls.find((s) => s.includes("Invoke-WebRequest"));
  assert.ok(script.includes(PINS.scrcpy.win64.url) && script.includes(PINS.scrcpy.win64.sha256));
  assert.ok(script.indexOf("Get-FileHash") < script.indexOf("Expand-Archive"));
  assert.ok(script.includes("finally{Remove-Item"));
  assert.ok(script.includes("C:\\Users\\alice\\.vibesquad\\tools\\scrcpy"));
  assert.ok(!/\/tmp|\$env:TEMP/i.test(script));
  assert.equal(r.probe.scrcpy.matchesPin, true);
  // second run: already pinned -> no download
  const again = await installScrcpy(sshCtx({ scrcpyInstalled: true, calls: (calls.length = 0, calls) }));
  assert.equal(again.changed, false);
  assert.ok(!calls.some((s) => s.includes("Invoke-WebRequest")));
});

test("ssh: remote hash mismatch is SHA256_MISMATCH", async () => {
  await assert.rejects(installScrcpy(sshCtx({ hashFail: true })), (e) => e.code === "SHA256_MISMATCH");
});

test("ssh: unsafe profile path (spaces) refused; unsafe args refused before any ssh", async () => {
  const sp = createSetupContext({ host: "ssh:mediapp", env: {}, ps: async () => ok("C:\\Users\\Bad Name\nC:\\x\n") });
  await assert.rejects(probe(sp), (e) => e.code === "REMOTE_PROFILE");
  let sent = 0;
  const ctx = createSetupContext({ host: "ssh:mediapp", env: {}, ps: async () => { sent++; return ok(); } });
  await assert.rejects(ctx.run("adb.exe", ["a b"]), (e) => e.code === "ARGS_UNSAFE");
  await assert.rejects(ctx.run("adb.exe", ["x;y\"z"]), (e) => e.code === "ARGS_UNSAFE");
  await assert.rejects(ctx.run("C:\\a b\\adb.exe", []), (e) => e.code === "ARGS_UNSAFE");
  await assert.rejects(ctx.exists("C:\\a'; calc; '"), (e) => e.code === "ARGS_UNSAFE");
  assert.equal(sent, 0);
});

test("only pinned https hosts are fetched by the default downloader", async () => {
  const ctx = createSetupContext({ host: "local", env: {}, home: tmp });
  await assert.rejects(ctx.download("http://evil.example/x", join(tmp, "x")), (e) => e.code === "BAD_URL");
  await assert.rejects(ctx.download("https://evil.example/x", join(tmp, "x")), (e) => e.code === "BAD_URL");
});

test("M4 local: a symlink under ~/.vibesquad that leaves the root is refused before anything is written", async () => {
  const home = join(tmp, "m4home"); const outside = join(tmp, "m4outside");
  mkdirSync(join(home, ".vibesquad"), { recursive: true }); mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(home, ".vibesquad", "tools"));          // tools -> outside
  let downloads = 0;
  const ctx = createSetupContext({ host: "local", env: {}, home, platform: "linux", arch: "x64", exists: async () => false, runner: async () => ok(), download: async () => { downloads++; } });
  await assert.rejects(installScrcpy(ctx), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.equal(downloads, 0);
  assert.deepEqual(readdirSync(outside), [], "nothing written through the link");
  // a dangling link is refused too (mkdir would create its target)
  rmSync(join(home, ".vibesquad", "tools")); symlinkSync(join(tmp, "m4-not-there"), join(home, ".vibesquad", "tools"));
  await assert.rejects(installScrcpy(ctx), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.equal(existsSync(join(tmp, "m4-not-there")), false);
  // the final target being a link out of the root is refused as well
  rmSync(join(home, ".vibesquad", "tools"));
  mkdirSync(join(home, ".vibesquad", "tools", "scrcpy"), { recursive: true });
  symlinkSync(outside, join(home, ".vibesquad", "tools", "scrcpy", PINS.scrcpy.linux.dir));
  await assert.rejects(installScrcpy(ctx), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.deepEqual(readdirSync(outside), []);
});

test("M4 local: an SDK root override that resolves outside ~/.vibesquad is refused by installLocalSdk (direct and via symlink)", async () => {
  const home = join(tmp, "m4home2"); const outside = join(tmp, "m4sdk-out");
  mkdirSync(join(home, ".vibesquad"), { recursive: true }); mkdirSync(outside, { recursive: true });
  const mk = (sdkRoot) => createSetupContext({ host: "local", env: {}, home, sdkRoot, platform: "linux", arch: "x64", exists: async () => false, runner: async () => { throw new Error("must not run"); }, download: async () => { throw new Error("must not download"); } });
  await assert.rejects(installLocalSdk(mk(outside)), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  symlinkSync(outside, join(home, ".vibesquad", "android-sdk"));
  await assert.rejects(installLocalSdk(mk(join(home, ".vibesquad", "android-sdk"))), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.deepEqual(readdirSync(outside), []);
});

test("M4 ssh: the install script refuses a root outside %USERPROFILE%\\.vibesquad and any reparse point on the path", async () => {
  const calls = [];
  await installScrcpy(sshCtx({ calls }));
  const script = calls.find((c) => c.includes("Invoke-WebRequest"));
  assert.ok(script.includes("$vs=Join-Path $env:USERPROFILE '.vibesquad'"));
  assert.ok(script.includes("StartsWith($vs+'\\'"), "root must stay under $vs");
  assert.ok(script.includes("ReparsePoint"));
  const iLink = script.indexOf("Assert-NoLink $root"), iNew = script.indexOf("New-Item"), iFinal = script.indexOf("Assert-NoLink $final"), iRm = script.indexOf("Remove-Item -Recurse -Force $final");
  assert.ok(iLink > 0 && iLink < iNew, "root checked before anything is created");
  assert.ok(iFinal > 0 && iFinal < iRm, "final target checked before it is removed");
});

test("L1: scrcpy version output with a nonzero exit is not 'already installed' and not a successful install", async () => {
  const home = join(tmp, "l1"); let downloads = 0;
  const t2 = toolPaths(createSetupContext({ host: "local", env: {}, home }));
  const ctx2 = createSetupContext({ host: "local", env: {}, home, platform: "linux", arch: "x64", exists: async (p) => p === t2.scrcpy, runner: async () => ok("scrcpy 5.1 x", "", 3), download: async () => { downloads++; throw new SetupError("DOWNLOAD_FAILED", "stop"); } });
  await assert.rejects(installScrcpy(ctx2), (e) => e.code === "DOWNLOAD_FAILED"); // pinned text + exit 3 did not count as installed
  assert.equal(downloads, 1);
  // ssh: after a successful install script the version check exits 1 -> SCRCPY_VERIFY_FAILED
  const calls = [];
  await assert.rejects(installScrcpy(sshCtx({ scrcpyExit: 1, calls })), (e) => e.code === "SCRCPY_VERIFY_FAILED"); // installed, but the check exits 1
  assert.ok(calls.some((c) => c.includes("Invoke-WebRequest")), "pinned text with exit 1 did not count as already installed");
});

test("R2-M4: a symlinked ~/.vibesquad that resolves outside the profile is not a trusted root", async () => {
  const home = join(tmp, "r2home"); const outside = join(tmp, "r2-outside-root");
  mkdirSync(home, { recursive: true }); mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(home, ".vibesquad"));
  let downloads = 0;
  const ctx = createSetupContext({ host: "local", env: {}, home, platform: "linux", arch: "x64", exists: async () => false, runner: async () => ok(), download: async () => { downloads++; } });
  await assert.rejects(installScrcpy(ctx), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.equal(downloads, 0);
  assert.deepEqual(readdirSync(outside), [], "nothing written into the link target");
});

test("R2-M4: avdmanager/sdkmanager children get AVD and user homes under ~/.vibesquad; inherited ANDROID_* overrides are replaced", async () => {
  const home = join(tmp, "r2avd");
  const t = toolPaths(createSetupContext({ host: "local", env: {}, home }));
  const files = new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager, t.adb, t.emulator, join(t.sdkRoot, "system-images", "android-35", "google_apis", "x86_64", "system.img")]);
  const envs = [];
  const evil = { ANDROID_AVD_HOME: "/etc/evil-avd", ANDROID_USER_HOME: "/etc/evil-user", ANDROID_SDK_HOME: "/etc/evil-sdk", ANDROID_EMULATOR_HOME: "/etc/evil-emu", PATH: "/usr/bin" };
  const ctx = createSetupContext({ host: "local", env: evil, home, platform: "linux", arch: "x64", exists: async (p) => files.has(p),
    runner: async (file, args, o) => { envs.push({ file, env: o?.env }); return file === t.emulator ? ok("") : ok(); } });
  const r = await installLocalSdk(ctx);
  assert.ok(r.done.includes(`avd:${PINS.avdName}`));
  const avdCall = envs.find((e) => e.file === t.avdmanager);
  assert.equal(avdCall.env.ANDROID_AVD_HOME, join(home, ".vibesquad", "android-user", "avd"));
  assert.equal(avdCall.env.ANDROID_USER_HOME, join(home, ".vibesquad", "android-user"));
  for (const k of ["ANDROID_SDK_HOME", "ANDROID_EMULATOR_HOME"]) assert.equal(avdCall.env[k], undefined, k);
  for (const e of envs.filter((x) => x.env)) assert.ok(!JSON.stringify(e.env).includes("/etc/evil"), `${e.file} env must not carry the inherited overrides`);
  assert.ok(existsSync(join(home, ".vibesquad", "android-user", "avd")));
});

test("R2-L1: matchesPin is false when the pinned-version binary exits nonzero", async () => {
  const ctx = createSetupContext({ host: "local", env: {}, home: join(tmp, "r2l1"), platform: "linux", arch: "x64", exists: async () => true,
    runner: async (file) => (/scrcpy/.test(file) ? ok("scrcpy 5.1 x", "", 2) : ok("Android Debug Bridge version 1.0.41\n")) });
  const r = await probe(ctx);
  assert.equal(r.scrcpy.version, "5.1");
  assert.equal(r.scrcpy.matchesPin, false);
});

test("R3-M4: ~/.vibesquad that resolves to the profile itself (or a link to it) is refused: it must be a STRICT child", async () => {
  const home = join(tmp, "r3home"); mkdirSync(home, { recursive: true });
  symlinkSync(home, join(home, ".vibesquad")); // .vibesquad -> the profile itself
  let downloads = 0;
  const ctx = createSetupContext({ host: "local", env: {}, home, platform: "linux", arch: "x64", exists: async () => false, runner: async () => ok(), download: async () => { downloads++; } });
  await assert.rejects(installScrcpy(ctx), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.equal(downloads, 0);
});

test("R3-M4: a symlinked <sdkRoot>/licenses is refused before sdkmanager --licenses runs", async () => {
  const home = join(tmp, "r3lic"); const outside = join(tmp, "r3lic-out");
  mkdirSync(outside, { recursive: true });
  const t = toolPaths(createSetupContext({ host: "local", env: {}, home }));
  mkdirSync(t.sdkRoot, { recursive: true });
  symlinkSync(outside, join(t.sdkRoot, "licenses"));
  const calls = [];
  const files = new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager]); // packages missing -> licenses step would run
  const ctx = createSetupContext({ host: "local", env: {}, home, platform: "linux", arch: "x64", exists: async (p) => files.has(p), runner: async (f, a) => { calls.push([f, ...a]); return ok(); } });
  await assert.rejects(installLocalSdk(ctx), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.ok(!calls.some((c) => c.includes("--licenses")), "sdkmanager --licenses never ran");
  assert.deepEqual(readdirSync(outside), []);
});

test("R3-M5: one AVD env: an AVD created by install is visible to probe and the local DeviceHost boots with the same env", async () => {
  const { LocalDeviceHost, resetDeviceHostRegistry, vsAvdEnv: avdEnvOf } = await import("../server/device-host.mjs");
  const home = join(tmp, "r3avd"); mkdirSync(home, { recursive: true });
  const t = toolPaths(createSetupContext({ host: "local", env: {}, home }));
  const files = new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager, t.adb, t.emulator, join(t.sdkRoot, "system-images", "android-35", "google_apis", "x86_64", "system.img")]);
  const seen = [];
  const avdDir = (env) => env?.ANDROID_AVD_HOME;
  const runner = async (file, args, o) => {
    seen.push({ file, args, env: o?.env });
    if (file === t.avdmanager) { mkdirSync(avdDir(o.env), { recursive: true }); writeFileSync(join(avdDir(o.env), `${PINS.avdName}.ini`), "x"); return ok(); }
    if (file === t.emulator && args[0] === "-list-avds") { const d = avdDir(o?.env) ?? join(home, ".android", "avd"); return ok(existsSync(d) ? readdirSync(d).filter((n) => n.endsWith(".ini")).map((n) => n.replace(/\.ini$/, "")).join("\n") : ""); }
    if (file === t.emulator) return ok("accel:\n0\nWHPX(1) is installed and usable.\naccel\n");
    return ok("Android Debug Bridge version 1.0.41\n");
  };
  const evil = { ANDROID_AVD_HOME: join(tmp, "elsewhere-avd"), PATH: process.env.PATH };
  const ctx = createSetupContext({ host: "local", env: evil, home, platform: "linux", arch: "x64", exists: async (p) => files.has(p), runner });
  await installLocalSdk(ctx);
  const pr = await probe(ctx);
  assert.deepEqual(pr.avds, [PINS.avdName], "probe sees the AVD install created (same AVD home)");
  const want = avdEnvOf(home);
  assert.equal(pr.avds.length, 1);
  assert.equal(seen.filter((x) => x.args?.[0] === "-list-avds").every((x) => x.env.ANDROID_AVD_HOME === want.ANDROID_AVD_HOME), true);
  // the local DeviceHost (default VS layout) boots the emulator with that same env
  resetDeviceHostRegistry();
  const pn = join(tmp, "r3avd-procnet"); mkdirSync(pn, { recursive: true });
  writeFileSync(join(pn, "tcp"), "  sl  local_address rem_address   st\n   0: 0100007F:1411 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 1\n");
  const h = new LocalDeviceHost({ sdkRoot: t.sdkRoot, home, env: evil, procNetDir: pn });
  const child = h; void child;
  const envLog = join(tmp, "r3avd-boot-env.json");
  mkdirSync(join(t.sdkRoot, "emulator"), { recursive: true }); mkdirSync(join(t.sdkRoot, "platform-tools"), { recursive: true });
  const sh = (f, body) => { writeFileSync(f, `#!${process.execPath}\n${body}\n`); chmodSync(f, 0o755); };
  sh(t.emulator, `require("fs").writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({avd:process.env.ANDROID_AVD_HOME,user:process.env.ANDROID_USER_HOME})); process.exit(1);`);
  sh(t.adb, `process.stdout.write("List of devices attached\\n"); process.exit(0);`);
  await h.bootEmulator(PINS.avdName, { timeoutMs: 5000, pollMs: 50 }).catch(() => {});
  const got = JSON.parse(readFileSync(envLog, "utf8"));
  assert.equal(got.avd, want.ANDROID_AVD_HOME);
  assert.equal(got.user, want.ANDROID_USER_HOME);
  resetDeviceHostRegistry();
});

test("R3-M6: install verifies each package landed (sdkmanager success alone is not trusted) and reports revisions", async () => {
  const t = toolPaths(localCtx({}));
  const files = new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager]);
  const ctx = localCtx({ files, runs: { [t.sdkmanager]: () => ok(), [t.emulator]: () => ok(""), [t.avdmanager]: () => ok() } }); // sdkmanager "succeeds" but installs nothing
  await assert.rejects(installLocalSdk(ctx), (e) => e.code === "SDKMANAGER_VERIFY_FAILED");
});

test("P1b/final-M4: a symlinked FILE inside <sdkRoot>/licenses is refused before sdkmanager --licenses runs (outside link and in-tree link)", async () => {
  for (const [name, mkTarget] of [["out", (home, outside) => join(outside, "android-sdk-license")], ["in", (home) => join(home, ".vibesquad", "elsewhere-file")]]) {
    const home = join(tmp, `m4f-${name}`); const outside = join(tmp, `m4f-${name}-out`);
    mkdirSync(outside, { recursive: true });
    const t = toolPaths(createSetupContext({ host: "local", env: {}, home }));
    mkdirSync(join(t.sdkRoot, "licenses"), { recursive: true });
    const target = mkTarget(home, outside); writeFileSync(target, "original\n");
    symlinkSync(target, join(t.sdkRoot, "licenses", "android-sdk-license"));
    const calls = [];
    const files = new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager]); // packages missing -> the licenses step would run
    const ctx = createSetupContext({ host: "local", env: {}, home, platform: "linux", arch: "x64", exists: async (p) => files.has(p), runner: async (f, a) => { calls.push([f, ...a]); return ok(); } });
    await assert.rejects(installLocalSdk(ctx), (e) => e.code === "PATH_OUTSIDE_VSHOME", name);
    assert.ok(!calls.some((c) => c.includes("--licenses")), `sdkmanager --licenses never ran (${name})`);
    assert.equal(readFileSync(target, "utf8"), "original\n");
  }
  // a regular license file is fine (the step proceeds to sdkmanager)
  const home = join(tmp, "m4f-ok"); const t = toolPaths(createSetupContext({ host: "local", env: {}, home }));
  mkdirSync(join(t.sdkRoot, "licenses"), { recursive: true }); writeFileSync(join(t.sdkRoot, "licenses", "android-sdk-license"), "x");
  const calls = [];
  const files = new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager]);
  const ctx = createSetupContext({ host: "local", env: {}, home, platform: "linux", arch: "x64", exists: async (p) => files.has(p), runner: async (f, a) => { calls.push([f, ...a]); return ok(); } });
  await installLocalSdk(ctx).catch(() => {}); // later steps may fail on the fakes; only the licenses gate matters here
  assert.ok(calls.some((c) => c.includes("--licenses")), "a regular license file does not block sdkmanager");
});

test("P1b/r6-L2: <sdkRoot>/licenses itself being an IN-TREE symlink is refused before sdkmanager --licenses runs", async () => {
  const home = join(tmp, "l2dir"); const t = toolPaths(createSetupContext({ host: "local", env: {}, home }));
  mkdirSync(t.sdkRoot, { recursive: true });
  const real = join(home, ".vibesquad", "real-licenses"); mkdirSync(real, { recursive: true });
  symlinkSync(real, join(t.sdkRoot, "licenses"));
  const calls = [];
  const files = new Set([join(t.jdkHome, "bin", "java"), t.sdkmanager]);
  const ctx = createSetupContext({ host: "local", env: {}, home, platform: "linux", arch: "x64", exists: async (p) => files.has(p), runner: async (f, a) => { calls.push([f, ...a]); return ok(); } });
  await assert.rejects(installLocalSdk(ctx), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.ok(!calls.some((c) => c.includes("--licenses")), "sdkmanager --licenses never ran");
});

test("P1b/final-M5: probe passes the shared AVD env when ~/.vibesquad is a link to a strict child of the profile and the SDK path is the real one", async () => {
  const home = join(tmp, "m5probe"); mkdirSync(join(home, "data", "vs", "cache", "android-sdk"), { recursive: true });
  symlinkSync(join(home, "data", "vs"), join(home, ".vibesquad"));
  const sdkRoot = join(home, "data", "vs", "cache", "android-sdk");
  const envs = [];
  const t = toolPaths(createSetupContext({ host: "local", env: {}, home, sdkRoot }));
  const files = new Set([t.adb, t.emulator]);
  const ctx = createSetupContext({ host: "local", env: {}, home, sdkRoot, platform: "linux", arch: "x64", exists: async (p) => files.has(p), runner: async (f, a, o) => { if (f === t.emulator) envs.push(o?.env); return f === t.emulator ? (a[0] === "-version" ? ok("Android emulator version 1.2.3\n") : a[0] === "-list-avds" ? ok("A\n") : ok(ACCEL_OK)) : ok("Android Debug Bridge version 1.0.41\n"); } });
  await probe(ctx);
  const avd = envs.filter((e) => e?.ANDROID_AVD_HOME);
  assert.ok(avd.length >= 2, "list-avds and accel-check ran with the VS AVD env");
  assert.equal(avd[0].ANDROID_AVD_HOME, join(home, ".vibesquad", "android-user", "avd"));
});

test("idea-3737: default SDK path uses managed cache root, falls back to legacy folder only when new is absent, and keeps strict symlink checks", async () => {
  const home = join(tmp, "sdk3737");
  const legacy = join(home, ".vibesquad", "android-sdk");
  const next = join(home, ".vibesquad", "cache", "android-sdk");
  mkdirSync(legacy, { recursive: true });
  assert.equal(createSetupContext({ host: "local", env: {}, home }).sdkRoot, legacy, "legacy exists, new absent");
  mkdirSync(next, { recursive: true });
  assert.equal(createSetupContext({ host: "local", env: {}, home }).sdkRoot, next, "both exist -> new wins");
  assert.equal(createSetupContext({ host: "local", env: { ANDROID_HOME: "/a" }, home }).sdkRoot, "/a");
  assert.equal(createSetupContext({ host: "local", env: { VS_DEVICE_SDK_ROOT: "/v", ANDROID_SDK_ROOT: "/sr", ANDROID_HOME: "/a" }, home }).sdkRoot, "/v");

  const outside = join(tmp, "sdk3737-out");
  mkdirSync(outside, { recursive: true });
  const mk = (sdkRoot, env = {}) => createSetupContext({ host: "local", env, home, sdkRoot, platform: "linux", arch: "x64", exists: async () => false, runner: async () => { throw new Error("must not run"); }, download: async () => { throw new Error("must not download"); } });

  // symlinked cache dir escaping ~/.vibesquad
  const hCacheLink = join(tmp, "sdk3737-cachelink");
  mkdirSync(join(hCacheLink, ".vibesquad"), { recursive: true });
  symlinkSync(outside, join(hCacheLink, ".vibesquad", "cache"));
  const ctxCacheLink = createSetupContext({ host: "local", env: {}, home: hCacheLink, platform: "linux", arch: "x64", exists: async () => false, runner: async () => { throw new Error("must not run"); }, download: async () => { throw new Error("must not download"); } });
  await assert.rejects(installLocalSdk(ctxCacheLink), (e) => e.code === "PATH_OUTSIDE_VSHOME");

  // symlinked cache/android-sdk escaping ~/.vibesquad and dangling symlink
  const hSdkLink = join(tmp, "sdk3737-sdklink");
  mkdirSync(join(hSdkLink, ".vibesquad", "cache"), { recursive: true });
  symlinkSync(outside, join(hSdkLink, ".vibesquad", "cache", "android-sdk"));
  const ctxSdkLink = createSetupContext({ host: "local", env: {}, home: hSdkLink, platform: "linux", arch: "x64", exists: async () => false, runner: async () => { throw new Error("must not run"); }, download: async () => { throw new Error("must not download"); } });
  await assert.rejects(installLocalSdk(ctxSdkLink), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  rmSync(join(hSdkLink, ".vibesquad", "cache", "android-sdk"));
  symlinkSync(join(tmp, "sdk3737-dangling"), join(hSdkLink, ".vibesquad", "cache", "android-sdk"));
  const ctxDangling = createSetupContext({ host: "local", env: {}, home: hSdkLink, platform: "linux", arch: "x64", exists: async () => false, runner: async () => { throw new Error("must not run"); }, download: async () => { throw new Error("must not download"); } });
  await assert.rejects(installLocalSdk(ctxDangling), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.equal(existsSync(join(tmp, "sdk3737-dangling")), false);

  // VIBESQUAD_WORKTREES_DIR outside ~/.vibesquad: with legacy present it falls back to legacy; without legacy it is refused
  assert.equal(mk(undefined, { VIBESQUAD_WORKTREES_DIR: join(outside, "worktrees") }).sdkRoot, legacy);
  const hNoLegacy = join(tmp, "sdk3737-nolegacy");
  mkdirSync(join(hNoLegacy, ".vibesquad"), { recursive: true });
  const ctxCustomOut = createSetupContext({ host: "local", env: { VIBESQUAD_WORKTREES_DIR: join(outside, "worktrees") }, home: hNoLegacy, platform: "linux", arch: "x64", exists: async () => false, runner: async () => { throw new Error("must not run"); }, download: async () => { throw new Error("must not download"); } });
  assert.equal(ctxCustomOut.sdkRoot, join(outside, "cache", "android-sdk"));
  await assert.rejects(installLocalSdk(ctxCustomOut), (e) => e.code === "PATH_OUTSIDE_VSHOME");
  assert.deepEqual(readdirSync(outside), []);
});
