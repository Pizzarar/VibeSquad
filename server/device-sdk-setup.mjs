// Device SDK installer / prober (@and phone pane, P1b). Idempotent. Everything lives under ~/.vibesquad (no sudo, never /tmp).
//   node server/device-sdk-setup.mjs probe   [--json]
//   node server/device-sdk-setup.mjs install [--no-scrcpy] [--no-sdk]
// Host: VS_DEVICE_HOST=local|ssh:<alias> (same as server/device-host.mjs).
//  - ssh:<alias> (mediapp, Windows): REUSES the existing Android Studio SDK + AVDs; adds only scrcpy under %USERPROFILE%\.vibesquad\tools\scrcpy.
//  - local (forge layout, linux x86_64): JDK 17, cmdline-tools, platform-tools, emulator and one system image under ~/.vibesquad/cache/android-sdk
//    (or legacy ~/.vibesquad/android-sdk if it exists and the new default does not), scrcpy under ~/.vibesquad/tools/scrcpy.
// Every download is pinned (URL + sha256) and verified before it is unpacked. Nothing here opens a listener or an adb port.
// Implemented phone pane device host — Thanks to scrcpy by Genymobile (Romain Vimont).
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, lstatSync, readFileSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { killTree } from "./proc-tree.mjs";
import { resolveDefaultAndroidSdkRoot } from "./build-caches.mjs";
import { DeviceHostError, isUnderVsRoot, isVsLayout, realpathThroughMissing as hostRealpathThroughMissing, resolveVsRoot, vsAvdEnv } from "./device-host.mjs"; // ONE AVD env and ONE canonical-path comparison shared by install, probe and the local DeviceHost

const SCRCPY_VER = "v5.1";
const GH = "https://github.com";
/** Pinned downloads. sha256 values match the release's SHA256SUMS.txt (Genymobile/scrcpy v5.1), Adoptium's published digest, and a first-fetch hash for Google's cmdline-tools zip (Google publishes sha1 only). */
export const PINS = Object.freeze({
  scrcpy: Object.freeze({
    version: SCRCPY_VER,
    win64: { url: `${GH}/Genymobile/scrcpy/releases/download/${SCRCPY_VER}/scrcpy-win64-${SCRCPY_VER}.zip`, sha256: "c605b06a5875f54dcceecc499dcee0eca0e3102ecfacf738660c12dbcbdc78d4", dir: `scrcpy-win64-${SCRCPY_VER}` },
    linux: { url: `${GH}/Genymobile/scrcpy/releases/download/${SCRCPY_VER}/scrcpy-linux-x86_64-${SCRCPY_VER}.tar.gz`, sha256: "2baf9aa7ce484f23fea9acde48dc9d339a271c04ba36df301a6741ffa96e769e", dir: `scrcpy-linux-x86_64-${SCRCPY_VER}` },
  }),
  jdk17: Object.freeze({ version: "17.0.21.1+2", url: `${GH}/adoptium/temurin17-binaries/releases/download/jdk-17.0.21.1%2B2/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21.1_2.tar.gz`, sha256: "0b0ac5eab6db6abaec68c9913bcddb31321e5da411c45073d520d9c125e6f7b4", dir: "jdk-17.0.21.1+2" }),
  cmdlineTools: Object.freeze({ version: "17093898", url: "https://dl.google.com/android/repository/commandlinetools-linux-17093898_latest.zip", sha256: "c71a5ad028f8cd0ed744b0876beb0007f93d082a7ba3e215685bb2b6420da9d3" }),
  systemImage: "system-images;android-35;google_apis;x86_64",
  avdName: "vs_pixel_x86_64",
});

export class SetupError extends Error {
  constructor(code, message) { super(message); this.name = "SetupError"; this.code = code; }
}

const ALIAS_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const SSH_ARG_RE = /^[A-Za-z0-9._:/\\@=,+-]+$/;
const WIN_PATH_RE = /^[A-Za-z]:\\[A-Za-z0-9._\\-]+$/; // no spaces/quotes: safe inside a single-quoted PowerShell literal
const SHA_RE = /^[0-9a-f]{64}$/;

// ---------- pure parsers (tested directly) ----------
export function parseAvdList(text) {
  return String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[A-Za-z0-9_.-]+$/.test(l) && !/^(INFO|WARNING|ERROR)$/i.test(l));
}
export function parseAdbVersion(text) { return /Android Debug Bridge version ([\d.]+)/.exec(String(text))?.[1] ?? null; }
export function parseEmulatorVersion(text) { return /Android emulator version ([\d.]+)/.exec(String(text))?.[1] ?? null; }
export function parseScrcpyVersion(text) { return /^scrcpy\s+v?(\d+(?:\.\d+)*)/m.exec(String(text))?.[1] ?? null; }
/** `emulator -accel-check` prints "accel:\n<code>\n<message>\naccel". Usable = code 0 and the message says usable (not "not usable"). */
export function parseAccelCheck(text, exitCode = 0) {
  const raw = String(text ?? "");
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const i = lines.indexOf("accel:");
  const codeLine = i >= 0 ? lines[i + 1] : undefined;
  const code = codeLine !== undefined && /^-?\d+$/.test(codeLine) ? Number(codeLine) : null;
  const end = lines.indexOf("accel", i + 1);
  // Only the lines the emulator printed between the code and the closing "accel" (ssh banners / CLIXML noise sit outside them); no markers at all = unknown.
  const detail = i >= 0 ? lines.slice(i + 2, end > i ? end : undefined).join(" ").slice(0, 300) : "";
  const usable = exitCode === 0 && code === 0 && /\busable\b/i.test(detail) && !/\b(not usable|unusable|not installed|not enabled|disabled|failed)\b/i.test(detail);
  const kind = /WHPX/i.test(detail) ? "WHPX" : /KVM/i.test(detail) ? "KVM" : /HAXM|HVF|Hypervisor\.framework/i.test(detail) ? "other" : null;
  return { usable, kind, code, detail };
}

// ---------- process helper (argv only, own group, hard timeout, output capped) ----------
function runLocal(file, args, { timeoutMs = 60_000, input, env = process.env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(file, args, { shell: false, detached: process.platform !== "win32", windowsHide: true, env, cwd, stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"] }); }
    catch (e) { return reject(new SetupError("ESPAWN", `cannot start ${file}: ${e.message}`)); }
    let stdout = "", stderr = "", timedOut = false, done = false;
    const cap = (s, d) => (s.length < 4 * 1024 * 1024 ? s + d : s);
    child.stdout.on("data", (d) => { stdout = cap(stdout, d); });
    child.stderr.on("data", (d) => { stderr = cap(stderr, d); });
    if (input !== undefined) { child.stdin.on("error", () => {}); child.stdin.end(input); }
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid, { sync: true }); }, timeoutMs);
    const fin = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    child.on("error", (e) => fin(reject, new SetupError("ESPAWN", `cannot start ${file}: ${e.message}`)));
    child.on("close", (code, signal) => (timedOut ? fin(reject, new SetupError("ETIMEDOUT", `${file} timed out after ${timeoutMs}ms`)) : fin(resolve, { code: code ?? 1, signal, stdout, stderr })));
  });
}

async function sha256File(path) {
  const h = createHash("sha256");
  await pipeline(createReadStream(path), h);
  return h.digest("hex");
}
/** Default downloader (node fetch, follows redirects). Tests inject a fake; no test touches the network. */
async function fetchToFile(url, dest) {
  if (!/^https:\/\/(github\.com|dl\.google\.com)\//.test(url)) throw new SetupError("BAD_URL", "only pinned github.com / dl.google.com https URLs are downloaded");
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new SetupError("DOWNLOAD_FAILED", `GET ${url} -> ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

// ---------- context: where commands run ----------
const psEncode = (script) => {
  const cmd = `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
  if (cmd.length > 7500) throw new SetupError("ARGS_TOO_LONG", "remote command too long");
  return cmd;
};

/**
 * Builds the execution context. `run(file,args,opts)` -> {code,stdout,stderr}; `exists(path)`; `ps(script)` (ssh only).
 * Tests pass `runner`, `exists`, `download` fakes instead of real ones.
 */
export function createSetupContext(config = {}) {
  const env = config.env ?? process.env;
  const spec = String(config.host ?? env.VS_DEVICE_HOST ?? "local").trim() || "local";
  if (spec === "local") {
    const platform = config.platform ?? process.platform;
    const home = config.home ?? homedir();
    const sdkRoot = config.sdkRoot ?? env.VS_DEVICE_SDK_ROOT ?? env.ANDROID_SDK_ROOT ?? env.ANDROID_HOME ?? resolveDefaultAndroidSdkRoot(env, home);
    return {
      kind: "local", target: "local", os: platform === "win32" ? "win" : "posix", platform, arch: config.arch ?? process.arch,
      sdkRoot, home, vsHome: join(home, ".vibesquad"), sep: platform === "win32" ? "\\" : "/",
      run: config.runner ?? ((f, a, o) => runLocal(f, a, { ...o, env: o?.env ?? env })),
      exists: config.exists ?? (async (p) => existsSync(p)),
      download: config.download ?? fetchToFile,
      sha256: config.sha256 ?? sha256File,
      env,
    };
  }
  if (!spec.startsWith("ssh:")) throw new SetupError("BAD_HOST", `VS_DEVICE_HOST must be local or ssh:<alias>, got "${spec}"`);
  const alias = spec.slice(4);
  if (!ALIAS_RE.test(alias)) throw new SetupError("BAD_ALIAS", "unsafe ssh alias");
  const sshBin = config.sshBin ?? "ssh";
  const sshOpts = ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", ...(config.sshArgs ?? [])]; // ours first: ssh keeps the first value
  const ps = config.ps ?? (async (script, o = {}) => runLocal(sshBin, [...sshOpts, "--", alias, psEncode(script)], { timeoutMs: o.timeoutMs ?? 60_000, env: { PATH: env.PATH ?? "", HOME: env.HOME ?? "" } }));
  const run = config.runner ?? (async (file, args, o = {}) => {
    for (const a of args) if (typeof a !== "string" || !SSH_ARG_RE.test(a) || a.endsWith("\\")) throw new SetupError("ARGS_UNSAFE", `arg not allowed over ssh: "${String(a).slice(0, 40)}"`);
    if (!WIN_PATH_RE.test(file) && !/^[A-Za-z0-9._-]+$/.test(file)) throw new SetupError("ARGS_UNSAFE", "bad remote executable");
    const payload = Buffer.from(JSON.stringify({ exe: file, args }), "utf8").toString("base64");
    return ps(`$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}'))|ConvertFrom-Json; $a=@($p.args); & $p.exe @a 2>&1 | Out-String -Width 4096; exit $LASTEXITCODE`, o);
  });
  const exists = config.exists ?? (async (p) => {
    if (!WIN_PATH_RE.test(p)) throw new SetupError("ARGS_UNSAFE", "bad remote path");
    const r = await ps(`Test-Path -LiteralPath '${p}'`, { timeoutMs: 30_000 });
    return r.code === 0 && /True/.test(r.stdout);
  });
  return { kind: "ssh", target: spec, alias, os: "win", platform: "win32", arch: "x64", sdkRoot: config.sdkRoot ?? env.VS_DEVICE_SDK_ROOT ?? null, home: null, sep: "\\", run, exists, ps, env };
}

/** Remote %USERPROFILE% / default Android Studio SDK location (ssh). */
async function resolveSshPaths(ctx) {
  if (ctx.home) return ctx;
  const r = await ctx.ps("Write-Output $env:USERPROFILE; Write-Output (Join-Path $env:LOCALAPPDATA 'Android\\Sdk')", { timeoutMs: 30_000 });
  const [home, sdk] = String(r.stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (r.code !== 0 || !WIN_PATH_RE.test(home ?? "")) throw new SetupError("REMOTE_PROFILE", `cannot read remote profile path (got "${String(home).slice(0, 60)}"; profile paths with spaces are not supported)`);
  ctx.home = home;
  ctx.vsHome = `${home}\\.vibesquad`;
  ctx.sdkRoot = ctx.sdkRoot ?? (WIN_PATH_RE.test(sdk ?? "") ? sdk : null);
  return ctx;
}

const exeSuffix = (ctx) => (ctx.os === "win" ? ".exe" : "");
const J = (ctx, ...p) => p.join(ctx.sep);
export function toolPaths(ctx) {
  const x = exeSuffix(ctx);
  const sdk = ctx.sdkRoot;
  const scrcpyDir = ctx.os === "win" ? PINS.scrcpy.win64.dir : PINS.scrcpy.linux.dir;
  return {
    sdkRoot: sdk,
    adb: sdk ? J(ctx, sdk, "platform-tools", `adb${x}`) : null,
    emulator: sdk ? J(ctx, sdk, "emulator", `emulator${x}`) : null,
    sdkmanager: sdk ? J(ctx, sdk, "cmdline-tools", "latest", "bin", ctx.os === "win" ? "sdkmanager.bat" : "sdkmanager") : null,
    avdmanager: sdk ? J(ctx, sdk, "cmdline-tools", "latest", "bin", ctx.os === "win" ? "avdmanager.bat" : "avdmanager") : null,
    scrcpyRoot: J(ctx, ctx.vsHome, "tools", "scrcpy"),
    scrcpy: J(ctx, ctx.vsHome, "tools", "scrcpy", scrcpyDir, `scrcpy${x}`),
    jdkHome: J(ctx, ctx.vsHome, "tools", PINS.jdk17.dir),
  };
}

// ---------- probe ----------
async function tool(ctx, path, args, parse) {
  const out = { path, found: false, version: null };
  if (!path) return out;
  try {
    if (!(await ctx.exists(path))) return out;
    out.found = true;
    const r = await ctx.run(path, args, { timeoutMs: 30_000 });
    out.version = parse(`${r.stdout}\n${r.stderr}`);
    out.code = r.code;
    if (r.code !== 0 && !out.version) out.error = `exit ${r.code}`;
  } catch (e) { out.found = out.found || false; out.error = String(e.message ?? e).slice(0, 200); }
  return out;
}

/** Local VS-managed layout: probe the emulator with the same AVD env the installer created AVDs under (and the local DeviceHost boots with). */
const probeEnv = (ctx, t) => (ctx.kind === "local" && isVsLayout(t.sdkRoot, ctx.home) ? { env: { ...ctx.env, ...vsAvdEnv(ctx.home) } } : {});
/** Typed probe result; never throws for a missing tool (it reports found:false). */
export async function probe(ctx) {
  if (ctx.kind === "ssh") await resolveSshPaths(ctx);
  const t = toolPaths(ctx);
  const [adb, emulator, scrcpy] = await Promise.all([
    tool(ctx, t.adb, ["version"], parseAdbVersion),
    tool(ctx, t.emulator, ["-version"], parseEmulatorVersion),
    tool(ctx, t.scrcpy, ["--version"], parseScrcpyVersion),
  ]);
  const pinned = PINS.scrcpy.version.replace(/^v/, "");
  const res = {
    host: ctx.target, sdkRoot: t.sdkRoot, sdkPresent: adb.found,
    adb, emulator,
    scrcpy: { ...scrcpy, pinned, matchesPin: scrcpy.version === pinned && scrcpy.code === 0 },
    avds: [], accel: { checked: false, usable: false, kind: null, code: null, detail: "emulator not installed" },
  };
  if (emulator.found) {
    try {
      const l = await ctx.run(t.emulator, ["-list-avds"], { timeoutMs: 30_000, ...probeEnv(ctx, t) });
      res.avds = l.code === 0 ? parseAvdList(l.stdout) : [];
    } catch (e) { res.avdError = String(e.message).slice(0, 200); }
    try {
      const a = await ctx.run(t.emulator, ["-accel-check"], { timeoutMs: 30_000, ...probeEnv(ctx, t) });
      res.accel = { checked: true, ...parseAccelCheck(`${a.stdout}\n${a.stderr}`, a.code) };
    } catch (e) { res.accel = { checked: false, usable: false, kind: null, code: null, detail: `accel-check failed: ${String(e.message).slice(0, 160)}` }; }
  }
  return res;
}

// ---------- install ----------
/** The installer, probe and local DeviceHost share ONE canonical comparison (device-host.mjs: resolveVsRoot / realpathThroughMissing / isUnderVsRoot); its errors are re-thrown as SetupError with the same code. */
const asSetupError = (fn) => { try { return fn(); } catch (e) { if (e instanceof DeviceHostError) throw new SetupError(e.code, e.message); throw e; } };
const realpathThroughMissing = (p) => asSetupError(() => hostRealpathThroughMissing(p));
/** Local writes must land under the real ~/.vibesquad: every existing ancestor is realpath'd, so a symlink that leaves the root (or an env override outside it) is refused BEFORE anything is written. */
export function assertWithinVsHome(ctx, dest, what = "destination") {
  mkdirSync(ctx.vsHome, { recursive: true });
  // A symlinked ~/.vibesquad must not become the trusted root: it has to resolve to a strict child of the (real) profile directory.
  const { root } = asSetupError(() => resolveVsRoot(ctx.home));
  const real = realpathThroughMissing(dest);
  if (!isUnderVsRoot(real, root)) throw new SetupError("PATH_OUTSIDE_VSHOME", `${what} ${dest} resolves to ${real}, outside ${root}; refusing to write there`);
}
/** `sdkmanager --licenses` writes into <sdkRoot>/licenses: the dir AND every existing entry in it must be a real file/dir under ~/.vibesquad (no symlinks, nothing resolving outside), else it would write through the link. */
export function assertLicensesSafe(ctx, dir) {
  assertWithinVsHome(ctx, dir, "SDK licenses dir");
  try { if (lstatSync(dir).isSymbolicLink()) throw new SetupError("PATH_OUTSIDE_VSHOME", `${dir} is a symlink; refusing to run sdkmanager --licenses (it would write through it)`); }
  catch (e) { if (e instanceof SetupError) throw e; if (e?.code !== "ENOENT") throw new SetupError("PATH_UNRESOLVABLE", `cannot stat ${dir}: ${e?.code ?? e?.message}`); }
  let names = [];
  try { names = readdirSync(dir); } catch (e) { if (e?.code === "ENOENT") return; throw new SetupError("PATH_UNRESOLVABLE", `cannot read ${dir}: ${e?.code ?? e?.message}`); }
  for (const n of names) {
    const f = join(dir, n);
    if (lstatSync(f).isSymbolicLink()) throw new SetupError("PATH_OUTSIDE_VSHOME", `${f} is a symlink inside the SDK licenses dir; refusing to run sdkmanager --licenses (it would write through it)`);
    assertWithinVsHome(ctx, f, "SDK license file");
  }
}
const tmpName = (p) => `${p}-${randomBytes(4).toString("hex")}`;

/** Download + sha256-verify + extract a pinned archive into `<destRoot>/<pin.dir>`. Local only. */
export async function _fetchPinnedLocal(ctx, pin, destRoot, kind) {
  const final = join(destRoot, pin.dir);
  if (!SHA_RE.test(pin.sha256)) throw new SetupError("BAD_PIN", "pin sha256 malformed");
  assertWithinVsHome(ctx, destRoot, "install root"); assertWithinVsHome(ctx, final, "install target");
  mkdirSync(destRoot, { recursive: true });
  assertWithinVsHome(ctx, destRoot, "install root"); // re-check after mkdir
  const stage = join(destRoot, tmpName(".dl"));
  mkdirSync(stage, { recursive: true });
  try {
    const file = join(stage, kind === "zip" ? "a.zip" : "a.tgz");
    await ctx.download(pin.url, file);
    const got = await ctx.sha256(file);
    if (got !== pin.sha256) throw new SetupError("SHA256_MISMATCH", `${pin.url}: expected ${pin.sha256}, got ${got}; refusing to unpack`);
    const x = join(stage, "x");
    mkdirSync(x);
    const r = kind === "zip" ? await ctx.run("unzip", ["-q", file, "-d", x], { timeoutMs: 600_000 }) : await ctx.run("tar", ["-xzf", file, "-C", x], { timeoutMs: 600_000 });
    if (r.code !== 0) throw new SetupError("EXTRACT_FAILED", `${kind} extract failed: ${r.stderr.trim().slice(0, 200)}`);
    const tops = readdirSync(x);
    if (tops.length !== 1) throw new SetupError("EXTRACT_FAILED", `expected one top-level dir in the archive, found ${tops.length}`);
    assertWithinVsHome(ctx, final, "install target");
    rmSync(final, { recursive: true, force: true });
    renameSync(join(x, tops[0]), final);
    return final;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** scrcpy: pinned, verified. Idempotent (skips when the pinned version already runs). */
export async function installScrcpy(ctx) {
  if (ctx.kind === "ssh") await resolveSshPaths(ctx);
  const t = toolPaths(ctx);
  const have = await tool(ctx, t.scrcpy, ["--version"], parseScrcpyVersion);
  const pinned = PINS.scrcpy.version.replace(/^v/, "");
  if (have.version === pinned && have.code === 0) return { changed: false, path: t.scrcpy, version: pinned };
  if (ctx.kind === "ssh") {
    const pin = PINS.scrcpy.win64;
    if (!WIN_PATH_RE.test(t.scrcpyRoot) || !SHA_RE.test(pin.sha256)) throw new SetupError("BAD_PIN", "bad remote path or pin");
    if (!t.scrcpyRoot.toLowerCase().startsWith(`${ctx.vsHome}\\`.toLowerCase()) || t.scrcpyRoot.split("\\").includes("..")) throw new SetupError("PATH_OUTSIDE_VSHOME", "scrcpy root is not under %USERPROFILE%\\.vibesquad");
    const id = randomBytes(4).toString("hex");
    // The remote box downloads straight from the pinned URL and compares the sha256 BEFORE Expand-Archive; any mismatch deletes it and fails.
    const script = [
      "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'",
      `$vs=Join-Path $env:USERPROFILE '.vibesquad';$root='${t.scrcpyRoot}';$dl=Join-Path $root '.dl-${id}'`,
      // Refuse to write through a junction/symlink: no existing path from $root up to $vs (inclusive) may be a reparse point, and $root must stay under $vs.
      "if(-not $root.StartsWith($vs+'\\',[StringComparison]::OrdinalIgnoreCase)){throw 'PATH_OUTSIDE_VSHOME'}",
      "function Assert-NoLink($p){$c=$p;while($c -and $c.Length -ge $vs.Length){if(Test-Path -LiteralPath $c){if((Get-Item -LiteralPath $c -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw \"PATH_LINK $c\"}};if($c -ieq $vs){break};$c=Split-Path $c -Parent}}",
      "Assert-NoLink $root",
      "New-Item -ItemType Directory -Force -Path $dl|Out-Null",
      "Assert-NoLink $dl",
      "try{",
      `$f=Join-Path $dl 'a.zip';Invoke-WebRequest -UseBasicParsing -Uri '${pin.url}' -OutFile $f`,
      `$h=(Get-FileHash -Algorithm SHA256 -LiteralPath $f).Hash.ToLower()`,
      `if($h -ne '${pin.sha256}'){throw "SHA256_MISMATCH got $h"}`,
      "Expand-Archive -LiteralPath $f -DestinationPath (Join-Path $dl 'x')",
      "$top=@(Get-ChildItem (Join-Path $dl 'x'));if($top.Count -ne 1){throw 'EXTRACT_SHAPE'}",
      `$final=Join-Path $root '${pin.dir}';Assert-NoLink $final;if(Test-Path $final){Remove-Item -Recurse -Force $final}`,
      "Move-Item -LiteralPath $top[0].FullName -Destination $final",
      "}finally{Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $dl}",
      "Write-Output INSTALL_OK",
    ].join("\n");
    const r = await ctx.ps(script, { timeoutMs: 600_000 });
    if (r.code !== 0 || !/INSTALL_OK/.test(r.stdout)) throw new SetupError(/SHA256_MISMATCH/.test(`${r.stdout}${r.stderr}`) ? "SHA256_MISMATCH" : "SCRCPY_INSTALL_FAILED", `scrcpy install over ssh failed: ${`${r.stderr}${r.stdout}`.trim().slice(0, 300)}`);
  } else {
    if (ctx.platform !== "linux" || ctx.arch !== "x64") throw new SetupError("UNSUPPORTED_PLATFORM", `local scrcpy install supports linux x86_64 only (this is ${ctx.platform}/${ctx.arch}); use VS_DEVICE_HOST=ssh:<alias> for a Windows host`);
    await _fetchPinnedLocal(ctx, PINS.scrcpy.linux, t.scrcpyRoot, "tgz");
  }
  const after = await tool(ctx, t.scrcpy, ["--version"], parseScrcpyVersion);
  if (after.version !== pinned || after.code !== 0) throw new SetupError("SCRCPY_VERIFY_FAILED", `scrcpy installed but reports version ${after.version ?? "none"} (exit ${after.code ?? "?"}), expected ${pinned} with exit 0`);
  return { changed: true, path: t.scrcpy, version: pinned };
}

/** Pkg.Revision from an installed package's source.properties (null when unreadable). Local only. */
function readPkgRevision(dir) {
  try { return /^Pkg\.Revision=(.+)$/m.exec(readFileSync(join(dir, "source.properties"), "utf8"))?.[1]?.trim() ?? null; } catch { return null; }
}

/** Local (forge) layout: JDK 17 + cmdline-tools + platform-tools + emulator + one system image + one AVD. Idempotent, step by step. */
export async function installLocalSdk(ctx) {
  if (ctx.kind !== "local") throw new SetupError("SDK_REUSE_ONLY", "an ssh host reuses its existing SDK; the installer never installs an SDK over ssh");
  if (ctx.platform !== "linux" || ctx.arch !== "x64") throw new SetupError("UNSUPPORTED_PLATFORM", `local SDK install supports linux x86_64 only (this is ${ctx.platform}/${ctx.arch})`);
  const t = toolPaths(ctx);
  const done = [];
  assertWithinVsHome(ctx, t.sdkRoot, "SDK root (VS_DEVICE_SDK_ROOT / ANDROID_SDK_ROOT / ANDROID_HOME)");
  const toolsRoot = join(ctx.vsHome, "tools");
  if (!(await ctx.exists(join(t.jdkHome, "bin", "java")))) { await _fetchPinnedLocal(ctx, PINS.jdk17, toolsRoot, "tgz"); done.push("jdk17"); }
  // AVDs and the emulator/adb user state are created under ~/.vibesquad only: inherited ANDROID_AVD_HOME / ANDROID_USER_HOME /
  // ANDROID_SDK_HOME / ANDROID_EMULATOR_HOME could point avdmanager anywhere, so the child gets our own (and the others are dropped).
  const avdEnv = vsAvdEnv(ctx.home), avdHome = avdEnv.ANDROID_AVD_HOME;
  assertWithinVsHome(ctx, avdHome, "AVD home");
  mkdirSync(avdHome, { recursive: true });
  assertWithinVsHome(ctx, avdHome, "AVD home");
  const env = { ...ctx.env, JAVA_HOME: t.jdkHome, ANDROID_SDK_ROOT: t.sdkRoot, ...avdEnv, PATH: `${join(t.jdkHome, "bin")}:${ctx.env.PATH ?? ""}` };
  delete env.ANDROID_SDK_HOME; delete env.ANDROID_EMULATOR_HOME; delete env.ANDROID_HOME;
  if (!(await ctx.exists(t.sdkmanager))) {
    const parent = join(t.sdkRoot, "cmdline-tools");
    assertWithinVsHome(ctx, parent, "cmdline-tools dir");
    mkdirSync(parent, { recursive: true });
    const got = await _fetchPinnedLocal(ctx, { ...PINS.cmdlineTools, dir: "cmdline-tools" }, join(ctx.vsHome, "tools", ".clt"), "zip");
    assertWithinVsHome(ctx, join(parent, "latest"), "cmdline-tools target");
    rmSync(join(parent, "latest"), { recursive: true, force: true });
    renameSync(got, join(parent, "latest"));
    done.push("cmdline-tools");
  }
  const sm = (args, o = {}) => ctx.run(t.sdkmanager, [`--sdk_root=${t.sdkRoot}`, ...args], { timeoutMs: 1_800_000, env, ...o });
  const needPkgs = []; let revisions = {};
  if (!(await ctx.exists(t.adb))) needPkgs.push("platform-tools");
  if (!(await ctx.exists(t.emulator))) needPkgs.push("emulator");
  if (!(await ctx.exists(join(t.sdkRoot, ...PINS.systemImage.split(";"), "system.img")))) needPkgs.push(PINS.systemImage);
  if (needPkgs.length) {
    assertLicensesSafe(ctx, join(t.sdkRoot, "licenses")); // sdkmanager --licenses writes here; a symlinked dir or license file is refused
    const lic = await sm(["--licenses"], { input: "y\n".repeat(40), timeoutMs: 120_000 });
    if (lic.code !== 0) throw new SetupError("LICENSE_FAILED", `sdkmanager --licenses failed: ${lic.stderr.trim().slice(0, 200)}`);
    const r = await sm(needPkgs);
    if (r.code !== 0) throw new SetupError("SDKMANAGER_FAILED", `sdkmanager ${needPkgs.join(" ")} failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    done.push(...needPkgs);
    // Verify after install. sdkmanager cannot pin a platform-tools/emulator revision or check a digest (see DEVICE_HOST.md:
    // documented residual, TOFU via Google's repository over TLS); the system image id is exact. What we CAN do: confirm each
    // package really landed and record the revision it reports, so a surprise is visible in the install result.
    const markers = { "platform-tools": t.adb, emulator: t.emulator, [PINS.systemImage]: join(t.sdkRoot, ...PINS.systemImage.split(";"), "system.img") };
    for (const pkg of needPkgs) if (!(await ctx.exists(markers[pkg]))) throw new SetupError("SDKMANAGER_VERIFY_FAILED", `sdkmanager reported success but ${pkg} is not installed (${markers[pkg]} missing)`);
    revisions = Object.fromEntries(needPkgs.map((pkg) => [pkg, readPkgRevision(join(t.sdkRoot, ...(pkg === PINS.systemImage ? PINS.systemImage.split(";") : [pkg])))]));
  }
  const avds = parseAvdList((await ctx.run(t.emulator, ["-list-avds"], { timeoutMs: 30_000, env })).stdout);
  if (!avds.includes(PINS.avdName)) {
    const r = await ctx.run(t.avdmanager, ["create", "avd", "-n", PINS.avdName, "-k", PINS.systemImage, "-d", "pixel", "--force"], { timeoutMs: 120_000, env, input: "no\n" });
    if (r.code !== 0) throw new SetupError("AVD_FAILED", `avdmanager create failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    done.push(`avd:${PINS.avdName}`);
  }
  return { changed: done.length > 0, done, revisions };
}

/** One entry point: ssh = scrcpy only; local = SDK then scrcpy. Returns {steps, probe}. */
export async function setup(ctx, { scrcpy = true, sdk = ctx.kind === "local" } = {}) {
  const steps = {};
  if (sdk) steps.sdk = await installLocalSdk(ctx);
  if (scrcpy) steps.scrcpy = await installScrcpy(ctx);
  return { steps, probe: await probe(ctx) };
}

// ---------- CLI ----------
async function main(argv) {
  const [cmd, ...flags] = argv;
  const ctx = createSetupContext({});
  if (cmd === "probe") {
    console.log(JSON.stringify(await probe(ctx), null, 2));
  } else if (cmd === "install") {
    const out = await setup(ctx, { scrcpy: !flags.includes("--no-scrcpy"), sdk: ctx.kind === "local" && !flags.includes("--no-sdk") });
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.error("usage: node server/device-sdk-setup.mjs probe|install [--no-scrcpy] [--no-sdk]   (VS_DEVICE_HOST=local|ssh:<alias>, VS_DEVICE_SDK_ROOT)");
    process.exitCode = 2;
  }
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`[device-sdk-setup] ${e.code ?? "ERROR"}: ${e.message}`); process.exitCode = 1; });
}
