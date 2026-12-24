// Phone pane branch deploy (@and P5a, docs/PLAN_ANDROID_PHONE_PANE_1219.md, threat model docs/lanes/android-app/PHONE_THREAT_MODEL.md).
// Picks a validated ref (checkRef), pins it to a commit sha, clones into managed scratch, runs a debug-signed preview APK
// build (--preview, --out inside scratch) in a scrubbed env and its own process group, installs and launches via DeviceHost.
// Never uses the release keystore, never touches dist-desktop/VibeSquad.apk, never touches the device's StreamLease.
// State: <vibesquadHome>/device-deploys/<project>/<slug>.json (slug from previewSlug(ref)).
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { ANDROID_TARGETS, resolveAndroidEnv } from "./build-android.mjs";
import { assertManagedScratchPath, createLocalScratch, resolveManagedScratchRoot } from "./managed-scratch.mjs";
import { previewSlug, readJson, safeNameOf } from "./preview-read.mjs";
import { PreviewError, checkRef, scrubbedEnv } from "./preview-safe.mjs";
import { killTree } from "./proc-tree.mjs";
import { vibesquadHome } from "./teams-file.mjs";

export const DEPLOY_PHASES = Object.freeze(["queued", "preparing", "building", "installing", "launching", "done", "failed", "cancelled"]);
export const TERMINAL_PHASES = Object.freeze(new Set(["done", "failed", "cancelled"]));
export const VALID_TARGETS = Object.freeze(["x86_64", "aarch64"]);
export const ANDROID_PACKAGE = "com.vibesquad.desktop";
export const ANDROID_ACTIVITY = "com.vibesquad.desktop.MainActivity";
export const DEFAULT_BUILD_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_MAX_CACHED_APKS = 5;
export const DEFAULT_ERROR_TAIL_BYTES = 4096;
export const DEFAULT_ERROR_TAIL_LINES = 40;
const MAX_CAPTURE_BYTES = 64 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/i;
const FAKE_FAIL_RE = /(?:^|\/)(?:fake[-_/])?fail(?:[-_/](preparing|building|installing|launching))?$/i;

export class DeployError extends Error {
  constructor(code, message, { status = 500, missing = null, job = null } = {}) {
    super(message);
    this.name = "DeployError";
    this.code = code;
    this.status = status;
    if (missing) this.missing = missing;
    if (job) this.job = job;
  }
}

export const deployStateDir = (project, home) => join(home ?? vibesquadHome(), "device-deploys", safeNameOf(project, "project"));
export const deployStateFile = (project, ref, home) => join(deployStateDir(project, home), `${previewSlug(ref)}.json`);
export const apkCacheDir = (project, home) => join(deployStateDir(project, home), "apks");

function writeJsonAtomic(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { flag: "wx" });
  try {
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

/**
 * Plain-text bounded error tail with ANSI stripped and secrets/home paths/serials redacted.
 * Never leaks more than existing device errors already show.
 */
export function sanitizeErrorTail(text, {
  maxBytes = DEFAULT_ERROR_TAIL_BYTES,
  maxLines = DEFAULT_ERROR_TAIL_LINES,
  homeDir = homedir(),
  scratchPath = null,
} = {}) {
  let s = String(text ?? "");
  // Strip ANSI escape sequences and control chars other than \n / \t.
  s = s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  if (scratchPath) {
    const esc = String(scratchPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(esc, "g"), "<scratch>");
  }
  if (homeDir) {
    const esc = String(homeDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(esc, "g"), "~");
  }
  // Redact generic home dirs, tokens, provider keys, keystore passwords, and raw device serials.
  s = s
    .replace(/\/home\/[A-Za-z0-9._-]+/g, "~")
    .replace(/\/Users\/[A-Za-z0-9._-]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g, "~")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1<redacted>")
    .replace(/\b(x-vibesquad-token|x-vs-[a-z-]+|authorization)\s*[:=]\s*\S+/gi, "$1: <redacted>")
    .replace(/\b((?:VS_KS_PASS|VS_DEBUG_KS_PASS|VIBESQUAD_[A-Z0-9_]+|VS_[A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASS)[A-Z0-9_]*|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN|AWS_SECRET_ACCESS_KEY|PASSWORD|PASS|SECRET|TOKEN|API_KEY))\s*=\s*\S+/gi, "$1=<redacted>")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,})\b/g, "<redacted>")
    .replace(/emulator-\d+/g, "emulator-<redacted>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}\b/g, "<addr>");

  const lines = s.trimEnd().split("\n");
  let truncated = false;
  let kept = lines;
  if (kept.length > maxLines) {
    kept = kept.slice(-maxLines);
    truncated = true;
  }
  let out = kept.join("\n").trim();
  const prefix = "… (truncated)\n";
  const budget = Math.max(64, maxBytes - (truncated ? Buffer.byteLength(prefix, "utf8") : 0));
  if (Buffer.byteLength(out, "utf8") > budget) {
    truncated = true;
    const raw = Buffer.from(out, "utf8");
    out = raw.subarray(raw.length - Math.max(32, maxBytes - Buffer.byteLength(prefix, "utf8"))).toString("utf8");
    // Drop a leading partial UTF-8 replacement char or half-line if cleanly separable.
    const nl = out.indexOf("\n");
    if (nl > 0 && nl < out.length - 1) out = out.slice(nl + 1);
  }
  return truncated ? `${prefix}${out}` : out;
}

/**
 * Scrubbed env for running branch Android preview build code.
 * Starts from preview-safe's scrubbedEnv(tmpDir) (zero inherited tokens, VS_, VIBESQUAD_, provider, or signing vars) and adds
 * ONLY explicit allowlisted Android/Java/Rust toolchain paths.
 */
export function buildScrubbedAndroidEnv(tmpDir, hostEnv = process.env, { home = homedir() } = {}) {
  const base = scrubbedEnv(tmpDir);
  const resolved = resolveAndroidEnv(hostEnv);
  const cargoHome = hostEnv.CARGO_HOME || join(home, ".cargo");
  const rustupHome = hostEnv.RUSTUP_HOME || join(home, ".rustup");
  const gradleHome = join(tmpDir, ".gradle");
  mkdirSync(gradleHome, { recursive: true });
  const extraBins = [
    join(cargoHome, "bin"),
    resolved.ANDROID_HOME ? join(resolved.ANDROID_HOME, "platform-tools") : "",
    resolved.JAVA_HOME ? join(resolved.JAVA_HOME, "bin") : "",
  ].filter(Boolean);
  const pathParts = [...new Set([...base.PATH.split(delimiter), ...extraBins].filter(Boolean))];
  return {
    ...base,
    PATH: pathParts.join(delimiter),
    ...(resolved.ANDROID_HOME ? { ANDROID_HOME: resolved.ANDROID_HOME, ANDROID_SDK_ROOT: resolved.ANDROID_HOME } : {}),
    ...(resolved.NDK_HOME ? { NDK_HOME: resolved.NDK_HOME, ANDROID_NDK_HOME: resolved.NDK_HOME } : {}),
    ...(resolved.JAVA_HOME ? { JAVA_HOME: resolved.JAVA_HOME } : {}),
    CARGO_HOME: cargoHome,
    RUSTUP_HOME: rustupHome,
    GRADLE_USER_HOME: gradleHome,
  };
}

/**
 * Preflight check for SDK, NDK, JDK and the Rust Android target BEFORE creating scratch or starting a build.
 * Throws DeployError("MISSING_TOOLCHAIN", ...) listing every missing prerequisite clearly.
 */
export function checkAndroidToolchain({ target = "x86_64", env = process.env, exec = execFileSync, home = homedir() } = {}) {
  const triple = ANDROID_TARGETS[target];
  if (!triple) throw new DeployError("BAD_TARGET", `unsupported target ${JSON.stringify(target)} (want x86_64 or aarch64)`, { status: 400 });
  const resolved = resolveAndroidEnv(env);
  const missing = [];
  const exe = process.platform === "win32" ? ".exe" : "";

  // 1. Android SDK
  const sdkHome = resolved.ANDROID_HOME;
  const hasSdk = Boolean(
    sdkHome
    && existsSync(sdkHome)
    && (existsSync(join(sdkHome, "platform-tools")) || existsSync(join(sdkHome, "platforms")) || existsSync(join(sdkHome, "build-tools"))),
  );
  if (!hasSdk) missing.push("Android SDK (set ANDROID_HOME/ANDROID_SDK_ROOT)");

  // 2. Android NDK
  const ndkHome = resolved.NDK_HOME;
  if (!ndkHome || !existsSync(ndkHome)) missing.push("Android NDK (set NDK_HOME/ANDROID_NDK_HOME or install under <sdk>/ndk)");

  // 3. JDK
  const javaInHome = resolved.JAVA_HOME ? join(resolved.JAVA_HOME, "bin", `java${exe}`) : "";
  let hasJava = Boolean(javaInHome && existsSync(javaInHome));
  if (!hasJava) {
    try {
      exec(`java${exe}`, ["-version"], { env: resolved, stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
      hasJava = true;
    } catch { /* missing */ }
  }
  if (!hasJava) missing.push("JDK (set JAVA_HOME or install JDK 17+)");

  // 4. Rust target via rustup
  const cargoBin = join(env.CARGO_HOME || join(home, ".cargo"), "bin");
  const rustupBin = existsSync(join(cargoBin, `rustup${exe}`)) ? join(cargoBin, `rustup${exe}`) : `rustup${exe}`;
  try {
    const out = String(exec(rustupBin, ["target", "list", "--installed"], { env: resolved, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 }) ?? "");
    const installed = new Set(out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    if (!installed.has(triple)) missing.push(`Rust target ${triple} (run: rustup target add ${triple})`);
  } catch {
    missing.push(`Rust toolchain / target ${triple} (rustup not found)`);
  }

  if (missing.length) {
    throw new DeployError(
      "MISSING_TOOLCHAIN",
      `Cannot build Android preview APK: missing ${missing.join("; ")}`,
      { status: 503, missing },
    );
  }
  return { ok: true, target, triple, sdkHome, ndkHome, javaHome: resolved.JAVA_HOME || null };
}

/**
 * Run argv (no shell) in its own process group, capturing a bounded tail of stdout+stderr.
 * Kills the entire process group on timeout, AbortSignal cancel/shutdown, AND normal exit (no orphan grandchildren).
 */
export function runBuildProcess(argv, {
  cwd,
  env,
  timeoutMs = DEFAULT_BUILD_TIMEOUT_MS,
  signal = null,
  maxCaptureBytes = MAX_CAPTURE_BYTES,
  onSpawn = null,
} = {}) {
  return new Promise((resolveDone) => {
    if (signal?.aborted) {
      return resolveDone({ code: null, signal: "SIGKILL", timedOut: false, cancelled: true, output: "" });
    }
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return resolveDone({ code: 1, signal: null, timedOut: false, cancelled: false, output: String(e?.message ?? e) });
    }
    try { onSpawn?.(child.pid ?? null); } catch {}

    let chunks = [];
    let bytes = 0;
    const push = (buf) => {
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
      chunks.push(b);
      bytes += b.length;
      while (bytes > maxCaptureBytes && chunks.length > 1) {
        bytes -= chunks.shift().length;
      }
      if (bytes > maxCaptureBytes && chunks.length === 1) {
        chunks[0] = chunks[0].subarray(chunks[0].length - maxCaptureBytes);
        bytes = chunks[0].length;
      }
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);

    let timedOut = false;
    let cancelled = false;
    let done = false;
    const killGroup = () => {
      if (child.pid) killTree(child.pid, { sync: true });
    };
    const onAbort = () => {
      cancelled = true;
      killGroup();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    timer.unref?.();

    const finish = (code, sig) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      killGroup();
      resolveDone({
        code: code ?? (timedOut || cancelled ? null : 1),
        signal: sig ?? null,
        timedOut,
        cancelled,
        output: Buffer.concat(chunks).toString("utf8"),
      });
    };
    child.once("error", (e) => {
      push(`\n${e?.message ?? e}`);
      finish(1, null);
    });
    child.once("close", (code, sig) => finish(code, sig));
  });
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function cleanupScratch(repoRoot, scratchPath) {
  if (!scratchPath) return;
  if (repoRoot) {
    try { git(repoRoot, "worktree", "remove", "--force", scratchPath); } catch { /* not registered or already gone */ }
  }
  try { rmSync(join(scratchPath, "node_modules"), { force: true }); } catch {}
  try { rmSync(scratchPath, { recursive: true, force: true }); } catch {}
  if (repoRoot) {
    try { git(repoRoot, "worktree", "prune"); } catch {}
  }
}

/** Check if a pid from a prior crashed server still looks like our preview build process before signalling it. */
function isOurStaleBuildPid(pid, scratchPath) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try { process.kill(pid, 0); } catch { return false; }
  let cmd = null;
  try { cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" "); } catch { /* non-Linux */ }
  if (cmd === null) return false;
  return cmd.includes("build-android.mjs") || (Boolean(scratchPath) && cmd.includes(scratchPath));
}

function publicView(rec) {
  if (!rec) return null;
  return {
    jobId: rec.jobId,
    deviceId: rec.deviceId,
    project: rec.project,
    ref: rec.ref,
    slug: rec.slug,
    sha: rec.sha,
    target: rec.target,
    phase: rec.phase,
    reusedApk: Boolean(rec.reusedApk),
    startedAt: rec.startedAt,
    updatedAt: rec.updatedAt,
    finishedAt: rec.finishedAt ?? null,
    code: rec.code ?? null,
    error: rec.error ?? null,
  };
}

/**
 * createDeviceDeployManager(opts) -> { startDeploy, getDeploy, getDeployById, cancelDeploy, reconcileOnStart, closeAll, listCachedApks }.
 * Manages branch -> build -> install -> launch jobs with per-host build serialization, bounded APK cache, managed scratch
 * cleanup, scrubbed build env, process-group cancel/timeout, and restart recovery.
 */
export function createDeviceDeployManager({
  repoRoot = resolve(import.meta.dirname, ".."),
  project = null,
  home = undefined,
  scratchRoot = undefined,
  env = process.env,
  buildTimeoutMs = DEFAULT_BUILD_TIMEOUT_MS,
  maxCachedApks = DEFAULT_MAX_CACHED_APKS,
  errorTailBytes = DEFAULT_ERROR_TAIL_BYTES,
  errorTailLines = DEFAULT_ERROR_TAIL_LINES,
  checkToolchain = checkAndroidToolchain,
  builder = null, // optional test seam: async ({ cwd, outDir, target, ref, sha, env, signal, onSpawn }) => apkPath
  fakeStepDelayMs = 25,
  now = Date.now,
} = {}) {
  const projectName = safeNameOf(project ?? basename(resolve(repoRoot)), "project");
  const getScratchRoot = () => scratchRoot ?? resolveManagedScratchRoot(env);
  const nowIso = () => new Date(now()).toISOString();

  const activeByDevice = new Map(); // deviceId -> live job control
  const latestByDevice = new Map(); // deviceId -> latest persisted rec
  const byJobId = new Map(); // jobId -> rec
  const hostQueues = new Map(); // hostKey -> tail Promise (one build at a time per host)

  function saveRec(rec) {
    rec.updatedAt = nowIso();
    const file = deployStateFile(projectName, rec.ref, home);
    writeJsonAtomic(file, rec);
    latestByDevice.set(rec.deviceId, { ...rec });
    byJobId.set(rec.jobId, { ...rec });
  }

  /**
   * Reconcile any in-flight state files left behind by a previous server process: mark them failed/INTERRUPTED,
   * kill any verified-stale build process, and clean up any leftover managed scratch.
   */
  function reconcileOnStart() {
    const dir = deployStateDir(projectName, home);
    if (!existsSync(dir)) return { recovered: 0 };
    let recovered = 0;
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const full = join(dir, f);
      const rec = readJson(full);
      if (!rec || typeof rec.jobId !== "string" || typeof rec.deviceId !== "string") continue;
      if (!TERMINAL_PHASES.has(rec.phase)) {
        if (rec.serverPid !== process.pid && isOurStaleBuildPid(rec.buildPid, rec.scratch)) {
          killTree(rec.buildPid, { sync: true });
        }
        if (rec.scratch) {
          try {
            assertManagedScratchPath(rec.scratch, getScratchRoot());
            cleanupScratch(rec.repoRoot ?? repoRoot, rec.scratch);
          } catch { /* outside managed scratch or already gone */ }
        }
        rec.phase = "failed";
        rec.code = "INTERRUPTED";
        rec.error = "deploy interrupted by server restart";
        rec.finishedAt = nowIso();
        rec.updatedAt = rec.finishedAt;
        rec.buildPid = null;
        rec.scratch = null;
        writeJsonAtomic(full, rec);
        recovered++;
      }
      byJobId.set(rec.jobId, { ...rec });
      const prev = latestByDevice.get(rec.deviceId);
      if (!prev || String(rec.updatedAt ?? "") >= String(prev.updatedAt ?? "")) {
        latestByDevice.set(rec.deviceId, { ...rec });
      }
    }
    return { recovered };
  }

  reconcileOnStart();

  function cacheFileFor(sha, target) {
    if (!SHA_RE.test(sha) || !VALID_TARGETS.includes(target)) return null;
    return join(apkCacheDir(projectName, home), `${sha.toLowerCase()}-${target}.apk`);
  }

  function findCachedApk(sha, target) {
    const p = cacheFileFor(sha, target);
    if (!p || !existsSync(p)) return null;
    try {
      const st = lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink() || st.size === 0) return null;
      const t = now() / 1000;
      try { utimesSync(p, t, t); } catch {}
      return p;
    } catch { return null; }
  }

  function storeCachedApk(sha, target, builtApkPath) {
    const dest = cacheFileFor(sha, target);
    if (!dest) return null;
    const dir = dirname(dest);
    mkdirSync(dir, { recursive: true });
    const tmp = `${dest}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    copyFileSync(builtApkPath, tmp);
    try {
      renameSync(tmp, dest);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch {}
      throw e;
    }
    pruneApkCache();
    return dest;
  }

  function pruneApkCache() {
    const dir = apkCacheDir(projectName, home);
    if (!existsSync(dir)) return;
    const entries = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".apk")) continue;
      const p = join(dir, name);
      try {
        const st = lstatSync(p);
        if (st.isFile() && !st.isSymbolicLink()) entries.push({ p, mtimeMs: st.mtimeMs });
      } catch {}
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of entries.slice(Math.max(0, maxCachedApks))) {
      try { rmSync(old.p, { force: true }); } catch {}
    }
  }

  function listCachedApks() {
    const dir = apkCacheDir(projectName, home);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((n) => n.endsWith(".apk")).sort();
  }

  function resolveRefSha(ref, isFake) {
    try {
      const sha = git(repoRoot, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
      if (SHA_RE.test(sha)) return sha;
    } catch { /* fall through */ }
    if (isFake) {
      return createHash("sha256").update(`fake-ref:${ref}`).digest("hex").slice(0, 40);
    }
    throw new DeployError("BAD_REF", `unknown ref: ${ref}`, { status: 400 });
  }

  /** Wait for this host's build slot; aborts cleanly if cancelled while queued. */
  async function withHostBuildSlot(hostKey, signal, fn) {
    const prev = hostQueues.get(hostKey) ?? Promise.resolve();
    let release;
    const myTurn = new Promise((r) => { release = r; });
    const next = prev.then(() => myTurn, () => myTurn);
    hostQueues.set(hostKey, next);

    // Wait for prior build OR abort signal while queued.
    let aborted = false;
    if (signal) {
      await new Promise((resolveWait) => {
        if (signal.aborted) { aborted = true; return resolveWait(); }
        const onAbort = () => { aborted = true; resolveWait(); };
        signal.addEventListener("abort", onAbort, { once: true });
        prev.finally(() => {
          signal.removeEventListener("abort", onAbort);
          resolveWait();
        });
      });
    } else {
      await prev.catch(() => {});
    }

    if (aborted || signal?.aborted) {
      release();
      if (hostQueues.get(hostKey) === next) hostQueues.delete(hostKey);
      return { skipped: true };
    }
    try {
      return await fn();
    } finally {
      release();
      if (hostQueues.get(hostKey) === next) hostQueues.delete(hostKey);
    }
  }

  async function runFakeBuild({ outDir, target, ref, host, signal }) {
    const waitStep = (ms) => new Promise((res, rej) => {
      if (signal?.aborted) return rej(new DeployError("CANCELLED", "deploy cancelled"));
      const t = setTimeout(res, ms);
      const onAbort = () => { clearTimeout(t); rej(new DeployError("CANCELLED", "deploy cancelled")); };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    await waitStep(fakeStepDelayMs);
    const failMatch = FAKE_FAIL_RE.exec(ref);
    if (failMatch && (!failMatch[1] || failMatch[1].toLowerCase() === "building")) {
      throw new DeployError("BUILD_FAILED", "error[E0425]: cannot find value `fake_broken` in this scope\n> Task :app:compileX86_64DebugKotlin FAILED");
    }
    if (host?.deployFail?.build > 0) {
      host.deployFail.build--;
      throw new DeployError("BUILD_FAILED", "FAILURE: Build failed with an exception.\n* What went wrong:\nExecution failed for task ':app:assembleDebug' (fake build error)");
    }
    mkdirSync(outDir, { recursive: true });
    const apkPath = join(outDir, `VibeSquad-preview-${target}.apk`);
    writeFileSync(apkPath, `FAKE_APK:${ref}:${target}\n`);
    return apkPath;
  }

  async function runRealBuild({ cwd, outDir, target, env: buildEnv, signal, onSpawn }) {
    const script = join(cwd, "server", "build-android.mjs");
    if (!existsSync(script)) {
      throw new DeployError("BUILD_FAILED", "branch does not contain server/build-android.mjs");
    }
    const r = await runBuildProcess(
      [process.execPath, script, "--preview", "--target", target, "--out", outDir],
      { cwd, env: buildEnv, timeoutMs: buildTimeoutMs, signal, onSpawn },
    );
    if (r.cancelled) throw new DeployError("CANCELLED", "deploy cancelled");
    if (r.timedOut) {
      const tail = sanitizeErrorTail(r.output, { maxBytes: errorTailBytes, maxLines: errorTailLines, scratchPath: cwd });
      throw new DeployError("BUILD_TIMEOUT", `preview build timed out after ${Math.round(buildTimeoutMs / 1000)}s${tail ? `\n${tail}` : ""}`);
    }
    if (r.code !== 0) {
      const tail = sanitizeErrorTail(r.output, { maxBytes: errorTailBytes, maxLines: errorTailLines, scratchPath: cwd });
      throw new DeployError("BUILD_FAILED", tail || `preview build failed (exit ${r.code})`);
    }
    const apkPath = join(outDir, `VibeSquad-preview-${target}.apk`);
    if (!existsSync(apkPath)) {
      throw new DeployError("BUILD_FAILED", `preview build exited 0 but did not produce ${basename(apkPath)}`);
    }
    return apkPath;
  }

  /**
   * Start a deploy job for `deviceId` and `ref`. Validates ref, checks device online, checks concurrency, runs toolchain
   * preflight (when not fake/custom builder), then kicks off the async deploy pipeline and returns promptly with the job.
   */
  async function startDeploy({ host, deviceId, ref, target = null } = {}) {
    try {
      checkRef(ref);
    } catch (e) {
      throw new DeployError("BAD_REF", e instanceof PreviewError ? e.message : `invalid ref: ${JSON.stringify(ref)}`, { status: 400 });
    }
    if (target !== null && target !== undefined && !VALID_TARGETS.includes(target)) {
      throw new DeployError("BAD_TARGET", `target must be x86_64 or aarch64 (got ${JSON.stringify(target)})`, { status: 400 });
    }

    const existing = activeByDevice.get(deviceId);
    if (existing) {
      throw new DeployError("DEPLOY_BUSY", "a deploy is already running for this device", {
        status: 409,
        job: publicView(existing.rec),
      });
    }

    let devices;
    try {
      devices = await host.listDevices();
    } catch (e) {
      throw new DeployError("HOST_ERROR", "device host unavailable", { status: 503 });
    }
    const dev = devices.find((d) => d.id === deviceId && d.state === "device");
    if (!dev) {
      throw new DeployError("UNKNOWN_DEVICE", "no such device online", { status: 404 });
    }

    const resolvedTarget = target ?? (dev.kind === "emulator" ? "x86_64" : "aarch64");
    const isFake = host.kind === "fake";
    const sha = resolveRefSha(ref, isFake);
    const slug = previewSlug(ref);

    // Check APK cache before preflight: if we already have a cached APK for this exact sha+target, we don't need the build SDK.
    const isFakeFailRef = isFake && FAKE_FAIL_RE.test(ref);
    const cachedAtStart = isFakeFailRef ? null : findCachedApk(sha, resolvedTarget);
    if (!cachedAtStart && !isFake && !builder) {
      checkToolchain({ target: resolvedTarget, env });
    }

    const startedAt = nowIso();
    const jobId = `dep_${randomBytes(8).toString("base64url")}`;
    const rec = {
      jobId,
      deviceId,
      project: projectName,
      ref,
      slug,
      sha,
      target: resolvedTarget,
      phase: "queued",
      reusedApk: false,
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      code: null,
      error: null,
      serverPid: process.pid,
      buildPid: null,
      scratch: null,
      repoRoot,
    };

    const ac = new AbortController();
    const live = {
      rec,
      abortController: ac,
      shutdownRequested: false,
      done: null,
    };
    activeByDevice.set(deviceId, live);
    saveRec(rec);

    const setPhase = (phase) => {
      if (TERMINAL_PHASES.has(rec.phase)) return;
      rec.phase = phase;
      saveRec(rec);
    };

    const checkCancelled = () => {
      if (ac.signal.aborted) {
        throw new DeployError(
          live.shutdownRequested ? "INTERRUPTED" : "CANCELLED",
          live.shutdownRequested ? "deploy interrupted by server shutdown" : "deploy cancelled",
        );
      }
    };

    const hostKey = String(host.targetKey ?? host.kind ?? "default");

    live.done = (async () => {
      let scratchPath = null;
      try {
        let apkToInstall = null;

        await withHostBuildSlot(hostKey, ac.signal, async () => {
          checkCancelled();
          setPhase("preparing");

          if (isFakeFailRef) {
            const m = FAKE_FAIL_RE.exec(ref);
            if (m?.[1]?.toLowerCase() === "preparing") {
              throw new DeployError("PREPARE_FAILED", "fake prepare error: git checkout failed");
            }
          }

          // Re-check cache once we hold the host build slot (an earlier queued job may have just built this sha!).
          const cached = isFakeFailRef ? null : findCachedApk(sha, resolvedTarget);
          if (cached) {
            rec.reusedApk = true;
            apkToInstall = cached;
            return;
          }

          const sRoot = getScratchRoot();
          const unit = safeNameOf(`deploy-${slug.slice(0, 50)}-${randomBytes(3).toString("hex")}`, "unit");
          const sc = createLocalScratch({ root: sRoot, project: projectName, unit, branch: ref, repoRoot });
          assertManagedScratchPath(sc.path, sRoot);
          scratchPath = sc.path;
          rec.scratch = scratchPath;
          saveRec(rec);

          // In fake mode without a custom builder, skip git worktree add if ref was synthesized; otherwise checkout exact sha.
          if (!isFake || builder) {
            if (existsSync(join(scratchPath, ".git"))) git(scratchPath, "checkout", "--detach", "--force", sha);
            else git(repoRoot, "worktree", "add", "--detach", "--force", scratchPath, sha);
            const nm = join(scratchPath, "node_modules");
            if (!existsSync(nm) && existsSync(join(repoRoot, "node_modules"))) {
              symlinkSync(join(repoRoot, "node_modules"), nm, "dir");
            }
          }

          checkCancelled();
          setPhase("building");

          const tmpHome = join(scratchPath, ".vs-home");
          const buildEnv = buildScrubbedAndroidEnv(tmpHome, env);
          // Placed under <tmpHome>/.vibesquad/scratch/<project>/<unit> so build-android.mjs's assertPreviewOutDir
          // passes with HOME=tmpHome and ZERO VIBESQUAD_* / VS_* variables in the child env.
          const outDir = join(tmpHome, ".vibesquad", "scratch", projectName, unit);
          mkdirSync(outDir, { recursive: true });

          const onSpawn = (pid) => {
            rec.buildPid = pid;
            saveRec(rec);
          };

          let builtApk;
          if (builder) {
            builtApk = await builder({
              cwd: scratchPath,
              outDir,
              target: resolvedTarget,
              ref,
              sha,
              env: buildEnv,
              signal: ac.signal,
              timeoutMs: buildTimeoutMs,
              onSpawn,
              runBuildProcess,
            });
          } else if (isFake) {
            builtApk = await runFakeBuild({ outDir, target: resolvedTarget, ref, host, signal: ac.signal });
          } else {
            builtApk = await runRealBuild({ cwd: scratchPath, outDir, target: resolvedTarget, env: buildEnv, signal: ac.signal, onSpawn });
          }

          rec.buildPid = null;
          checkCancelled();

          if (!builtApk || !existsSync(builtApk)) {
            throw new DeployError("BUILD_FAILED", "builder did not produce an APK file");
          }
          // Copy to bounded cache BEFORE scratch cleanup removes scratchPath.
          apkToInstall = storeCachedApk(sha, resolvedTarget, builtApk) ?? builtApk;
        });

        checkCancelled();
        setPhase("installing");

        if (isFakeFailRef && FAKE_FAIL_RE.exec(ref)?.[1]?.toLowerCase() === "installing") {
          throw new DeployError("INSTALL_FAILED", "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: fake install error]");
        }
        try {
          await host.install(deviceId, apkToInstall);
        } catch (e) {
          throw new DeployError(
            e?.code ?? "INSTALL_FAILED",
            sanitizeErrorTail(e?.message ?? "adb install failed", { maxBytes: errorTailBytes, maxLines: errorTailLines, scratchPath }),
          );
        }

        checkCancelled();
        setPhase("launching");

        if (isFakeFailRef && FAKE_FAIL_RE.exec(ref)?.[1]?.toLowerCase() === "launching") {
          throw new DeployError("LAUNCH_FAILED", "Error: Activity class does not exist (fake launch error)");
        }
        const launchRes = await host.shell(deviceId, ["am", "start", "-n", `${ANDROID_PACKAGE}/${ANDROID_ACTIVITY}`]);
        if (launchRes && launchRes.code !== 0) {
          throw new DeployError(
            "LAUNCH_FAILED",
            sanitizeErrorTail(launchRes.stderr || launchRes.stdout || `am start exited ${launchRes.code}`, {
              maxBytes: errorTailBytes,
              maxLines: errorTailLines,
              scratchPath,
            }),
          );
        }

        checkCancelled();
        rec.phase = "done";
        rec.finishedAt = nowIso();
        rec.code = null;
        rec.error = null;
        saveRec(rec);
      } catch (e) {
        if (ac.signal.aborted && !live.shutdownRequested) {
          rec.phase = "cancelled";
          rec.code = "CANCELLED";
          rec.error = "deploy cancelled";
        } else if (live.shutdownRequested) {
          rec.phase = "failed";
          rec.code = "INTERRUPTED";
          rec.error = "deploy interrupted by server shutdown";
        } else {
          rec.phase = "failed";
          rec.code = e?.code ?? "DEPLOY_FAILED";
          rec.error = sanitizeErrorTail(e?.message ?? String(e), {
            maxBytes: errorTailBytes,
            maxLines: errorTailLines,
            scratchPath,
          });
        }
        rec.finishedAt = nowIso();
        rec.buildPid = null;
        saveRec(rec);
      } finally {
        if (rec.buildPid) {
          killTree(rec.buildPid, { sync: true });
          rec.buildPid = null;
        }
        if (scratchPath) {
          cleanupScratch(repoRoot, scratchPath);
          rec.scratch = null;
          saveRec(rec);
        }
        if (activeByDevice.get(deviceId) === live) activeByDevice.delete(deviceId);
      }
    })();

    return publicView(rec);
  }

  function getDeploy(deviceId) {
    const live = activeByDevice.get(deviceId);
    if (live) return publicView(live.rec);
    const latest = latestByDevice.get(deviceId);
    return latest ? publicView(latest) : null;
  }

  function getDeployById(deviceId, jobId) {
    const rec = byJobId.get(jobId);
    if (!rec || rec.deviceId !== deviceId) return null;
    return publicView(rec);
  }

  async function cancelDeploy(deviceId) {
    const live = activeByDevice.get(deviceId);
    if (!live) {
      throw new DeployError("NO_ACTIVE_DEPLOY", "no deploy in progress for this device", {
        status: 409,
        job: getDeploy(deviceId),
      });
    }
    if (live.rec.buildPid) killTree(live.rec.buildPid, { sync: true });
    live.abortController.abort("cancelled");
    await live.done;
    return publicView(live.rec);
  }

  async function closeAll() {
    const jobs = [...activeByDevice.values()];
    for (const live of jobs) {
      live.shutdownRequested = true;
      if (live.rec.buildPid) killTree(live.rec.buildPid, { sync: true });
      live.abortController.abort("shutdown");
    }
    await Promise.allSettled(jobs.map((j) => j.done));
    return jobs.map((j) => ({ jobId: j.rec.jobId, deviceId: j.rec.deviceId, phase: j.rec.phase }));
  }

  /** Wait for an active deploy on deviceId to settle (test helper). */
  async function waitForDeploy(deviceId) {
    const live = activeByDevice.get(deviceId);
    if (live) await live.done;
    return getDeploy(deviceId);
  }

  return {
    startDeploy,
    getDeploy,
    getDeployById,
    cancelDeploy,
    reconcileOnStart,
    closeAll,
    listCachedApks,
    waitForDeploy,
  };
}
