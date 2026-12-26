// Phone pane branch deploy (@and P5a, docs/PLAN_ANDROID_PHONE_PANE_1219.md, threat model docs/lanes/android-app/PHONE_THREAT_MODEL.md).
// Picks a validated ref (checkRef), pins it to a commit sha, clones into managed scratch, runs a debug-signed preview APK
// build (--preview, --out inside scratch) in a scrubbed env and its own process group, installs and launches via DeviceHost.
// Never uses the release keystore, never touches dist-desktop/VibeSquad.apk, never touches the device's StreamLease.
// State: <vibesquadHome>/device-deploys/<project>/<jobId>.json (one file per job, bounded retention).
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
import { basename, delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { pidAlive as defaultPidAlive, readLock, tryCreateLock } from "../runner/lock.mjs";
import { ANDROID_TARGETS, resolveAndroidEnv } from "./build-android.mjs";
import { isLockStale, processStart as defaultProcessStart, reapStaleLock, withFileLock } from "./file-lock.mjs";
import { DEVICE_KEY_RE } from "./device-host.mjs";
import { gitExecOffLoop } from "./git-spawn.mjs";
import { assertManagedScratchPath, createLocalScratch, removeLocalScratch, resolveManagedScratchRoot } from "./managed-scratch.mjs";
import { previewSlug, readJson, safeNameOf } from "./preview-read.mjs";
import { PreviewError, checkRef, scrubbedEnv } from "./preview-safe.mjs";
import { killTree } from "./proc-tree.mjs";
import { vibesquadHome } from "./teams-file.mjs";
import {
  cancelDeferredScratchCleanup,
  guardScratchWorktreeRemoval,
  pruneWorktreeEntry,
  scheduleDeferredScratchCleanup,
} from "./team-worktrees.mjs";

export const DEPLOY_PHASES = Object.freeze(["queued", "preparing", "building", "installing", "launching", "done", "failed", "cancelled"]);
export const TERMINAL_PHASES = Object.freeze(new Set(["done", "failed", "cancelled"]));
export const VALID_TARGETS = Object.freeze(["x86_64", "aarch64"]);
export const ANDROID_PACKAGE = "com.vibesquad.desktop";
export const ANDROID_ACTIVITY = "com.vibesquad.desktop.MainActivity";
export const DEFAULT_BUILD_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_MAX_CACHED_APKS = 5;
export const DEFAULT_MAX_RETAINED_JOBS = 50;
export const DEFAULT_CANCEL_WAIT_MS = 1500;
export const DEFAULT_SHUTDOWN_WAIT_MS = 2000;
export const DEFAULT_ERROR_TAIL_BYTES = 4096;
export const DEFAULT_ERROR_TAIL_LINES = 40;
export const JOB_ID_RE = /^dep_[A-Za-z0-9_-]{4,64}$/;
export { DEVICE_KEY_RE };
const LEGACY_DEVICE_LOCK_RE = /^device-dev_[A-Za-z0-9._-]+\.lock$/;
const MAX_CAPTURE_BYTES = 64 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const FAKE_FAIL_RE = /(?:^|\/)(?:fake[-_/])?fail(?:[-_/](preparing|building|installing|launching))?$/i;
const RESULT_UNKNOWN_MESSAGE = "This build ended, but its result could not be saved.";

export class DeployError extends Error {
  constructor(code, message, { status = 500, missing = null, job = null, otherServer = false } = {}) {
    super(message);
    this.name = "DeployError";
    this.code = code;
    this.status = status;
    if (missing) this.missing = missing;
    if (job) this.job = job;
    if (otherServer) this.otherServer = true;
  }
}

export const deployStateDir = (project, home) => join(home ?? vibesquadHome(), "device-deploys", safeNameOf(project, "project"));
export const deployStateFile = (project, jobId, home) => join(deployStateDir(project, home), `${safeNameOf(jobId, "jobId")}.json`);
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
    .replace(/\bdk_[0-9a-f]{64}\b/gi, "<device-key>")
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

function cleanupScratch(repoRoot, scratchPath, scratchRoot, { home, env = process.env, defer = true } = {}) {
  if (!scratchPath) return { removed: true };
  let info = null;
  if (scratchRoot) {
    try {
      info = assertManagedScratchPath(scratchPath, scratchRoot);
    } catch (e) {
      if (e?.code === "ENOENT") {
        // Directory already removed: still derive project/unit if lexically under scratchRoot so its registry record is dropped.
        try {
          const rootR = realpathSync.native(resolve(scratchRoot));
          const rel = relative(rootR, resolve(scratchPath));
          const segs = rel.split(sep);
          if (rel && !rel.startsWith("..") && segs.length === 2 && !segs.some((s) => !s || s.startsWith("."))) {
            info = { project: segs[0], unit: segs[1] };
          }
        } catch {}
      } else {
        // Refused (escape/link): do not delete anything outside managed scratch.
        return { removed: false, reason: "outside-managed-scratch" };
      }
    }
  }
  const guardEnv = home ? { ...env, VIBESQUAD_HOME: home } : env;
  const guard = guardScratchWorktreeRemoval(scratchPath, { env: guardEnv });
  if (!guard.ok) {
    if (defer) {
      scheduleDeferredScratchCleanup(scratchPath, () =>
        cleanupScratch(repoRoot, scratchPath, scratchRoot, { home, env, defer: false }),
      );
    }
    return { removed: false, reason: guard.reason, holdingAgentIds: guard.holdingAgentIds };
  }
  cancelDeferredScratchCleanup(scratchPath);
  try {
    if (repoRoot) {
      try { git(repoRoot, "worktree", "remove", "--force", scratchPath); } catch { /* not registered or already gone */ }
    }
    try { rmSync(join(scratchPath, "node_modules"), { force: true }); } catch {}
    if (scratchRoot) {
      try {
        removeLocalScratch({ root: scratchRoot, path: scratchPath, project: info?.project ?? null, unit: info?.unit ?? null });
      } catch { /* already gone or refused */ }
    } else {
      try { rmSync(scratchPath, { recursive: true, force: true }); } catch {}
    }
    if (repoRoot) {
      pruneWorktreeEntry(repoRoot, scratchPath);
    }
    return { removed: true };
  } finally {
    guard.release();
  }
}

/**
 * True ONLY when we can prove the owning process is gone (PID dead, OR PID alive with a different OS start identity).
 * When unsure (missing start identity on a live PID, or unreadable OS start), returns false so we leave the job alone.
 */
function isOwnerProvablyDead(pid, recordedStart, { alive = defaultPidAlive, getProcessStart = defaultProcessStart } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (!alive(pid)) return true;
  if (typeof recordedStart !== "string" || !recordedStart) return false;
  const current = getProcessStart(pid);
  if (!current) return false;
  return current !== recordedStart;
}

/**
 * True ONLY when `pid` is alive and its OS process start identity matches `recordedStart`.
 * Prevents killing an unrelated process that reused `buildPid`.
 */
function isExactProcessMatch(pid, recordedStart, { alive = defaultPidAlive, getProcessStart = defaultProcessStart } = {}) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  if (!alive(pid)) return false;
  if (typeof recordedStart !== "string" || !recordedStart) return false;
  const current = getProcessStart(pid);
  return Boolean(current && current === recordedStart);
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeTextAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { flag: "wx" });
  try {
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

function compareRecRecency(a, b) {
  const keyOf = (r) => {
    const primary = String(r?.finishedAt ?? r?.updatedAt ?? r?.startedAt ?? "");
    const updated = String(r?.updatedAt ?? "");
    const started = String(r?.startedAt ?? "");
    return [primary, updated, started];
  };
  const ka = keyOf(a);
  const kb = keyOf(b);
  for (let i = 0; i < 3; i++) {
    if (ka[i] !== kb[i]) return ka[i] > kb[i] ? 1 : -1;
  }
  return 0;
}

function publicView(rec, { otherServer = false, busy = false, deviceId = null } = {}) {
  if (!rec) return null;
  const view = {
    jobId: rec.jobId,
    deviceId: deviceId ?? rec.deviceId,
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
  if (otherServer) view.otherServer = true;
  if (busy) view.busy = true;
  return view;
}

function unknownResultView(rec, { deviceId = null } = {}) {
  if (!rec) return null;
  return publicView({
    ...rec,
    phase: "failed",
    code: "RESULT_UNKNOWN",
    error: RESULT_UNKNOWN_MESSAGE,
    finishedAt: rec.finishedAt ?? null,
  }, { deviceId });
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
  deviceLockStaleMs = undefined,
  maxCachedApks = DEFAULT_MAX_CACHED_APKS,
  maxRetainedJobs = DEFAULT_MAX_RETAINED_JOBS,
  cancelWaitMs = DEFAULT_CANCEL_WAIT_MS,
  shutdownWaitMs = DEFAULT_SHUTDOWN_WAIT_MS,
  errorTailBytes = DEFAULT_ERROR_TAIL_BYTES,
  errorTailLines = DEFAULT_ERROR_TAIL_LINES,
  checkToolchain = checkAndroidToolchain,
  builder = null, // optional test seam: async ({ cwd, outDir, target, ref, sha, env, signal, onSpawn }) => apkPath
  onBeforePruneUnlink = null, // optional test seam for L1 cache prune/pin race
  onAcquireCacheLock = null, // optional test seam for L1 cache acquire handshake
  onBeforePeerLockRecheck = null, // optional test seam for peer record-read / lock-recheck race
  fakeStepDelayMs = 25,
  now = Date.now,
  pidAlive = defaultPidAlive,
  getProcessStart = defaultProcessStart,
} = {}) {
  const projectName = safeNameOf(project ?? basename(resolve(repoRoot)), "project");
  const getScratchRoot = () => scratchRoot ?? resolveManagedScratchRoot(env);
  const nowIso = () => new Date(now()).toISOString();
  const ownProcessStart = getProcessStart(process.pid) ?? null;
  const procCheckOpts = { alive: pidAlive, getProcessStart };
  const resolvedDeviceLockStaleMs = deviceLockStaleMs ?? Math.max(buildTimeoutMs + 6 * 60_000, 60_000);
  const deviceLockStaleOpts = { staleMs: resolvedDeviceLockStaleMs, alive: pidAlive, checkProcessStart: true, getProcessStart, keepProvenLive: true };

  const activeByDevice = new Map(); // deviceId -> live job control (also reserved synchronously before listDevices, and kept while an unabortable install settles)
  const activeByDeviceKey = new Map(); // deviceKey -> live job control
  const latestByDeviceKey = new Map(); // deviceKey -> latest persisted rec
  const deviceKeyById = new Map(); // deviceId -> stable opaque deviceKey (never logged or returned)
  const byJobId = new Map(); // jobId -> rec
  const hostQueues = new Map(); // hostKey -> tail Promise (one build at a time per host in-process)
  const inUseApks = new Map(); // apk basename -> count (in-process pin defense in depth)

  const isValidDeviceKey = (key) => typeof key === "string" && DEVICE_KEY_RE.test(key);
  const isRecOwnedByThisProcess = (rec) => Boolean(
    rec
    && rec.serverPid === process.pid
    && (!rec.serverProcessStart || rec.serverProcessStart === ownProcessStart),
  );
  const isRecActiveOtherLive = (rec) => {
    if (!rec || TERMINAL_PHASES.has(rec.phase)) return false;
    if (isRecOwnedByThisProcess(rec)) return false;
    return !isOwnerProvablyDead(rec.serverPid, rec.serverProcessStart, procCheckOpts);
  };

  function tryComputeDeviceKey(host, deviceId) {
    if (!host || typeof host.deviceKey !== "function") return null;
    try {
      const key = host.deviceKey(deviceId, { home });
      if (!isValidDeviceKey(key)) return null;
      deviceKeyById.set(deviceId, key);
      return key;
    } catch {
      return null;
    }
  }

  function requireDeviceKey(host, deviceId) {
    const key = tryComputeDeviceKey(host, deviceId);
    if (!key) {
      throw new DeployError("DEVICE_KEY_UNAVAILABLE", "cannot compute a stable device key for deploy locking", { status: 503 });
    }
    return key;
  }

  function rememberDeviceKey(deviceId, host) {
    return Boolean(tryComputeDeviceKey(host, deviceId));
  }

  function resolveDeviceKey(deviceId, host = null) {
    if (host) {
      const k = tryComputeDeviceKey(host, deviceId);
      if (k) return k;
    }
    return deviceKeyById.get(deviceId) ?? null;
  }

  function recordLatestForKey(rec) {
    if (!rec || !isValidDeviceKey(rec.deviceKey)) return;
    const prev = latestByDeviceKey.get(rec.deviceKey);
    if (prev && rec.jobId === prev.jobId && TERMINAL_PHASES.has(prev.phase) && !TERMINAL_PHASES.has(rec.phase)) {
      return;
    }
    if (!prev || compareRecRecency(rec, prev) >= 0) {
      latestByDeviceKey.set(rec.deviceKey, { ...rec });
    }
  }

  function pruneRetainedJobs() {
    const dir = deployStateDir(projectName, home);
    if (!existsSync(dir)) return;
    const finished = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const full = join(dir, f);
      const rec = readJson(full);
      if (!rec || typeof rec.jobId !== "string") continue;
      if (!TERMINAL_PHASES.has(rec.phase)) continue;
      finished.push({ full, jobId: rec.jobId, sortKey: String(rec.finishedAt ?? rec.updatedAt ?? "") });
    }
    finished.sort((a, b) => (b.sortKey < a.sortKey ? -1 : b.sortKey > a.sortKey ? 1 : 0));
    const keep = Math.max(0, maxRetainedJobs);
    for (const old of finished.slice(keep)) {
      try { rmSync(old.full, { force: true }); } catch {}
      const latestForKey = [...latestByDeviceKey.values()].some((r) => r.jobId === old.jobId);
      if (!latestForKey) byJobId.delete(old.jobId);
    }
  }

  function safeErrorCode(e) {
    return typeof e?.code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(e.code) ? e.code : "UNKNOWN";
  }

  function rememberRecInMemory(rec) {
    byJobId.set(rec.jobId, { ...rec });
    recordLatestForKey(rec);
  }

  function saveRec(rec) {
    rec.updatedAt = nowIso();
    const file = deployStateFile(projectName, rec.jobId, home);
    writeJsonAtomic(file, rec);
    rememberRecInMemory(rec);
    if (TERMINAL_PHASES.has(rec.phase)) pruneRetainedJobs();
  }

  function saveRecBestEffort(rec, label) {
    try {
      saveRec(rec);
      return true;
    } catch (e) {
      console.error(`[device-deploy] failed to save ${label} job ${rec.jobId} (${safeErrorCode(e)})`);
      try { rememberRecInMemory(rec); } catch {}
      return false;
    }
  }

  function releaseLive(live, deviceId) {
    if (live.deviceKey && activeByDeviceKey.get(live.deviceKey) === live) {
      activeByDeviceKey.delete(live.deviceKey);
    }
    if (activeByDevice.get(deviceId) === live) {
      activeByDevice.delete(deviceId);
    }
    const unlock = live.releaseDeviceLock;
    live.releaseDeviceLock = null;
    if (unlock) {
      try { unlock(); } catch {}
    }
  }

  /**
   * Reconcile any in-flight state files left behind by a provably dead server process: mark them failed/INTERRUPTED,
   * kill any build process whose pid+start identity matches, and clean up any leftover managed scratch (including registry).
   * Jobs owned by a live server (or when owner liveness/identity cannot be proven) are left untouched.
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
        // Never touch our own active jobs, a live peer server's jobs, or any job whose owner death cannot be proven.
        if (rec.serverPid === process.pid && (!rec.serverProcessStart || rec.serverProcessStart === ownProcessStart)) {
          continue;
        }
        if (!isOwnerProvablyDead(rec.serverPid, rec.serverProcessStart, procCheckOpts)) {
          continue;
        }
        if (isExactProcessMatch(rec.buildPid, rec.buildProcessStart, procCheckOpts)) {
          killTree(rec.buildPid, { sync: true });
        }
        let scratchCleaned = true;
        if (rec.scratch) {
          scratchCleaned = false;
          try {
            const res = cleanupScratch(rec.repoRoot ?? repoRoot, rec.scratch, getScratchRoot(), { home, env });
            scratchCleaned = Boolean(res?.removed);
          } catch { /* outside managed scratch or already gone */ }
        }
        rec.phase = "failed";
        rec.code = "INTERRUPTED";
        rec.error = "deploy interrupted by server restart";
        rec.finishedAt = nowIso();
        rec.updatedAt = rec.finishedAt;
        rec.buildPid = null;
        rec.buildProcessStart = null;
        if (scratchCleaned) rec.scratch = null;
        writeJsonAtomic(full, rec);
        recovered++;
      }
      byJobId.set(rec.jobId, { ...rec });
      recordLatestForKey(rec);
    }
    const lockFiles = readdirSync(dir).filter((f) => f.startsWith("device-") && f.endsWith(".lock"));
    for (const f of lockFiles) {
      const lockPath = join(dir, f);
      const info = readLock(lockPath);
      let mtime = null;
      try { mtime = statSync(lockPath).mtimeMs; } catch {}
      if (mtime !== null && isLockStale(info, mtime, deviceLockStaleOpts)) {
        reapStaleLock(lockPath, info, mtime, deviceLockStaleOpts);
      }
    }
    pruneRetainedJobs();
    return { recovered };
  }

  reconcileOnStart();

  function deviceSlotLockFile(deviceKey) {
    if (!isValidDeviceKey(deviceKey)) {
      throw new DeployError("DEVICE_KEY_UNAVAILABLE", "cannot compute a stable device key for deploy locking", { status: 503 });
    }
    return join(deployStateDir(projectName, home), `device-${deviceKey}.lock`);
  }

  function readBusyJobFromLock(info, expectedDeviceKey) {
    if (!info || typeof info.jobId !== "string" || !info.jobId) return null;
    if (!isValidDeviceKey(expectedDeviceKey)) return null;
    if (info.deviceKey !== expectedDeviceKey) return null;
    try {
      const rec = readJson(deployStateFile(projectName, info.jobId, home));
      if (!rec || !isValidDeviceKey(rec.deviceKey) || rec.deviceKey !== expectedDeviceKey) return null;
      return rec;
    } catch {
      return null;
    }
  }

  /**
   * Checks for any live old-style per-device lock (`device-dev_*.lock`) written by older VS servers before salted
   * deviceKey lock names existed. Old locks cannot be matched to one phone safely, so any live legacy lock refuses a
   * new deploy (with no job record attached, so another phone's details are never leaked). Uses the existing
   * `isLockStale` liveness rules and never deletes lock files owned by other processes.
   *
   * Race note: `acquireDeviceSlotLock` creates our own `device-<dk>.lock` first (O_EXCL) and then calls this scan,
   * so two new servers stay strictly serialized and any already-created old lock (including a freshly created,
   * still-unwritten file within `isLockStale`'s unreadable grace) is caught. An already-running old server does not
   * check `device-<dk>.lock`, so the irreducible window where it creates a `device-dev_*.lock` after this scan
   * finishes remains until no old server process is running.
   */
  function findLiveLegacyDeviceLock() {
    const dir = deployStateDir(projectName, home);
    let names;
    try {
      names = readdirSync(dir);
    } catch (e) {
      if (e?.code === "ENOENT") return null;
      throw e;
    }
    for (const f of names) {
      if (!LEGACY_DEVICE_LOCK_RE.test(f)) continue;
      const lockPath = join(dir, f);
      const info = readLock(lockPath);
      let mtime = null;
      try { mtime = statSync(lockPath).mtimeMs; } catch { continue; }
      if (isLockStale(info, mtime, deviceLockStaleOpts)) continue;
      return { lockPath, info };
    }
    return null;
  }

  /**
   * Returns live lock info when another VS server process currently holds deviceKey's occupancy lock (or any live
   * legacy `device-dev_*.lock`), else null.
   * Re-reads the peer's persisted job record from disk (validated strictly against deviceKey) so GET/cancel stay truthful.
   */
  function getPeerLockState(deviceKey) {
    if (!isValidDeviceKey(deviceKey)) return null;
    let lockFile;
    try {
      lockFile = deviceSlotLockFile(deviceKey);
    } catch {
      return null;
    }
    if (existsSync(lockFile)) {
      const info = readLock(lockFile);
      let mtime = null;
      try { mtime = statSync(lockFile).mtimeMs; } catch { mtime = null; }
      if (mtime !== null && !isLockStale(info, mtime, deviceLockStaleOpts)) {
        const isOwn = info?.pid === process.pid && (!info.processStart || info.processStart === ownProcessStart);
        if (isOwn) return null;
        const rec = readBusyJobFromLock(info, deviceKey);
        return { info, rec };
      }
    }
    const legacy = findLiveLegacyDeviceLock();
    if (legacy) {
      return { info: legacy.info, rec: null, legacy: true };
    }
    return null;
  }

  /**
   * Atomically acquire the cross-process per-device occupancy lock (O_EXCL via tryCreateLock) keyed on stable deviceKey.
   * No check-then-act gap: creates first, only inspects/reaps on contention.
   * Proven live owners (live PID with matching processStart) never expire by age;
   * provably dead owners (dead PID or mismatched processStart) are reaped immediately;
   * unsure owners (live PID with missing or unreadable processStart) expire after resolvedDeviceLockStaleMs.
   */
  function acquireDeviceSlotLock(deviceKey, jobId, deviceId) {
    const lockFile = deviceSlotLockFile(deviceKey);
    mkdirSync(dirname(lockFile), { recursive: true });
    const token = randomBytes(8).toString("hex");
    const body = { token, processStart: ownProcessStart, jobId, deviceKey };
    const isStopLock = (info) => typeof info?.jobId === "string" && info.jobId.startsWith("practice-stop-");
    const busyLockMessage = (info, running, isPeer) => {
      if (running?.code === "CANCELLED_INSTALL_IN_FLIGHT") {
        return "a previous install for this device is still in progress";
      }
      if (isStopLock(info)) {
        return isPeer
          ? "another VibeSquad server is stopping this device"
          : "this device is currently stopping";
      }
      return isPeer
        ? "another VibeSquad server is already deploying to this device"
        : "a deploy is already running for this device";
    };

    let lastCreateError = null;
    let sawLockFile = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      let created = false;
      try {
        created = tryCreateLock(lockFile, process.pid, { body, budgetMs: 0 });
      } catch (e) {
        lastCreateError = e;
        created = false;
      }
      if (created) {
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          const cur = readLock(lockFile);
          if (cur?.pid === process.pid && cur?.token === token) {
            try { rmSync(lockFile, { force: true }); } catch {}
          }
        };
        let legacy = null;
        try {
          legacy = findLiveLegacyDeviceLock();
        } catch (e) {
          release();
          throw e;
        }
        if (legacy) {
          release();
          throw new DeployError("DEPLOY_BUSY", "another VibeSquad server is already deploying to this device", {
            status: 409,
            otherServer: true,
            job: null,
          });
        }
        return release;
      }
      const info = readLock(lockFile);
      let mtime = null;
      try { mtime = statSync(lockFile).mtimeMs; } catch {}
      if (mtime === null) continue;
      sawLockFile = true;
      if (isLockStale(info, mtime, deviceLockStaleOpts)) {
        if (reapStaleLock(lockFile, info, mtime, deviceLockStaleOpts)) continue;
      }
      const running = readBusyJobFromLock(info, deviceKey);
      const isPeer = !(info?.pid === process.pid && (!info.processStart || info.processStart === ownProcessStart));
      throw new DeployError("DEPLOY_BUSY", busyLockMessage(info, running, isPeer), {
        status: 409,
        otherServer: isPeer,
        job: running ? publicView(running, isPeer ? { otherServer: true, busy: true, deviceId } : { busy: true, deviceId }) : null,
      });
    }
    if (!sawLockFile && lastCreateError) {
      throw new DeployError("LOCK_FAILED", `could not acquire device lock: ${String(lastCreateError?.code || lastCreateError?.message || lastCreateError)}`, {
        status: 503,
      });
    }
    const info = readLock(lockFile);
    const running = readBusyJobFromLock(info, deviceKey);
    const isPeer = !(info?.pid === process.pid && (!info.processStart || info.processStart === ownProcessStart));
    throw new DeployError("DEPLOY_BUSY", busyLockMessage(info, running, isPeer), {
      status: 409,
      otherServer: isPeer,
      job: running ? publicView(running, isPeer ? { otherServer: true, busy: true, deviceId } : { busy: true, deviceId }) : null,
    });
  }

  function cacheFileFor(sha, target) {
    if (!SHA_RE.test(sha) || !VALID_TARGETS.includes(target)) return null;
    return join(apkCacheDir(projectName, home), `${sha.toLowerCase()}-${target}.apk`);
  }

  const apkShaFile = (apkPath) => `${apkPath}.sha256`;

  function verifyCachedApk(apkPath) {
    if (!apkPath || !existsSync(apkPath)) return false;
    const shaPath = apkShaFile(apkPath);
    if (!existsSync(shaPath)) return false;
    try {
      const st = lstatSync(apkPath);
      const shaSt = lstatSync(shaPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size === 0) return false;
      if (!shaSt.isFile() || shaSt.isSymbolicLink()) return false;
      const expected = readFileSync(shaPath, "utf8").trim().split(/\s+/)[0];
      if (!SHA256_RE.test(expected)) return false;
      return sha256File(apkPath) === expected.toLowerCase();
    } catch {
      return false;
    }
  }

  /** Pin an APK against eviction across processes (this server + peer servers sharing home). */
  function pinApk(apkPath) {
    const base = basename(apkPath);
    const dir = dirname(apkPath);
    mkdirSync(dir, { recursive: true });
    const pinFile = join(dir, `${base}.use.${process.pid}.${randomBytes(4).toString("hex")}`);
    writeJsonAtomic(pinFile, { pid: process.pid, processStart: ownProcessStart, createdAt: now() });
    inUseApks.set(base, (inUseApks.get(base) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { rmSync(pinFile, { force: true }); } catch {}
      const n = (inUseApks.get(base) ?? 1) - 1;
      if (n <= 0) inUseApks.delete(base);
      else inUseApks.set(base, n);
    };
  }

  const apkCacheLockTarget = () => join(apkCacheDir(projectName, home), ".cache");
  const withApkCacheLock = (fn) => withFileLock(apkCacheLockTarget(), fn, { checkProcessStart: true, keepProvenLive: true, alive: pidAlive, getProcessStart });

  /** Acquire and pin a verified cached APK under the cross-process cache lock (closes prune vs pin TOCTOU). */
  async function acquireCachedApk(sha, target) {
    const p = cacheFileFor(sha, target);
    if (!p || !existsSync(apkCacheDir(projectName, home))) return null;
    if (onAcquireCacheLock) await onAcquireCacheLock(p);
    return withApkCacheLock(() => {
      if (!existsSync(p)) return null;
      const releasePin = pinApk(p);
      if (!verifyCachedApk(p)) {
        releasePin();
        return null;
      }
      const t = now() / 1000;
      try { utimesSync(p, t, t); } catch {}
      return { apkPath: p, releasePin };
    });
  }

  /** Store built APK + sha256 sidecar atomically, pin it and prune under the cross-process cache lock. */
  async function storeCachedApk(sha, target, builtApkPath) {
    const dest = cacheFileFor(sha, target);
    if (!dest) return { apkPath: builtApkPath, releasePin: () => {} };
    const dir = dirname(dest);
    mkdirSync(dir, { recursive: true });
    const tmp = `${dest}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    copyFileSync(builtApkPath, tmp);
    let digest;
    try {
      digest = sha256File(tmp);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch {}
      throw e;
    }
    return withApkCacheLock(async (lock) => {
      try {
        lock.assertOwned();
        renameSync(tmp, dest);
      } catch (e) {
        try { rmSync(tmp, { force: true }); } catch {}
        throw e;
      }
      writeTextAtomic(apkShaFile(dest), `${digest}\n`);
      const releasePin = pinApk(dest);
      await pruneApkCacheLocked(lock);
      return { apkPath: dest, releasePin };
    });
  }

  function pruneApkCacheLocked(lock = null) {
    const dir = apkCacheDir(projectName, home);
    if (!existsSync(dir)) return;
    const pinned = new Set();
    for (const [name, count] of inUseApks) {
      if (count > 0) pinned.add(name);
    }
    const names = readdirSync(dir);
    for (const name of names) {
      const idx = name.indexOf(".use.");
      if (idx <= 0) continue;
      const apkName = name.slice(0, idx);
      const pinPath = join(dir, name);
      const info = readJson(pinPath);
      if (info && isOwnerProvablyDead(info.pid, info.processStart, procCheckOpts)) {
        try { rmSync(pinPath, { force: true }); } catch {}
      } else {
        // Owner is alive or unsure: never evict this APK.
        pinned.add(apkName);
      }
    }
    const entries = [];
    for (const name of names) {
      if (!name.endsWith(".apk")) continue;
      const p = join(dir, name);
      try {
        const st = lstatSync(p);
        if (st.isFile() && !st.isSymbolicLink()) entries.push({ name, p, mtimeMs: st.mtimeMs });
      } catch {}
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const victims = entries.slice(Math.max(0, maxCachedApks));
    if (onBeforePruneUnlink) {
      return (async () => {
        for (const old of victims) {
          if (pinned.has(old.name)) continue;
          await onBeforePruneUnlink(old.name);
          lock?.assertOwned();
          try { rmSync(old.p, { force: true }); } catch {}
          try { rmSync(apkShaFile(old.p), { force: true }); } catch {}
        }
      })();
    }
    for (const old of victims) {
      if (pinned.has(old.name)) continue;
      lock?.assertOwned();
      try { rmSync(old.p, { force: true }); } catch {}
      try { rmSync(apkShaFile(old.p), { force: true }); } catch {}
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

  /** Cross-process lock for host build serialization (cancellable while queued behind another server). */
  async function acquireCrossProcessBuildLock(hostKey, signal) {
    const lockFile = join(deployStateDir(projectName, home), `build-${safeNameOf(hostKey, "host")}.lock`);
    mkdirSync(dirname(lockFile), { recursive: true });
    const token = randomBytes(8).toString("hex");
    const body = { token, processStart: ownProcessStart };
    const staleMs = Math.max(buildTimeoutMs + 60_000, 60_000);
    const staleOpts = { staleMs, alive: pidAlive, checkProcessStart: true, getProcessStart, keepProvenLive: true };

    while (true) {
      if (signal?.aborted) return null;
      let created = false;
      try {
        created = tryCreateLock(lockFile, process.pid, { body, budgetMs: 0 });
      } catch {
        created = false;
      }
      if (created) {
        return () => {
          const cur = readLock(lockFile);
          if (cur?.pid === process.pid && cur?.token === token) {
            try { rmSync(lockFile, { force: true }); } catch {}
          }
        };
      }
      const info = readLock(lockFile);
      let mtime = null;
      try { mtime = statSync(lockFile).mtimeMs; } catch {}
      if (mtime !== null && isLockStale(info, mtime, staleOpts)) {
        if (reapStaleLock(lockFile, info, mtime, staleOpts)) continue;
      }
      await new Promise((resolveWait) => {
        if (signal?.aborted) return resolveWait();
        const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolveWait(); }, 25);
        t.unref?.();
        const onAbort = () => { clearTimeout(t); resolveWait(); };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  /** Wait for this host's build slot (in-process + cross-process); aborts cleanly if cancelled while queued. */
  async function withHostBuildSlot(hostKey, signal, fn) {
    const prev = hostQueues.get(hostKey) ?? Promise.resolve();
    let release;
    const myTurn = new Promise((r) => { release = r; });
    const next = prev.then(() => myTurn, () => myTurn);
    hostQueues.set(hostKey, next);

    // Wait for prior in-process build OR abort signal while queued.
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
    let releaseCrossLock = null;
    try {
      releaseCrossLock = await acquireCrossProcessBuildLock(hostKey, signal);
      if (!releaseCrossLock || signal?.aborted) return { skipped: true };
      return await fn();
    } finally {
      try { releaseCrossLock?.(); } catch {}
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
   * Start a deploy job for `deviceId` and `ref`. Reserves the per-device slot synchronously BEFORE any await,
   * validates ref/device/toolchain, releases the slot on every early failure, then kicks off the async pipeline.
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
      const msg = existing.installStillRunning
        ? "a previous install for this device is still in progress"
        : "a deploy is already running for this device";
      throw new DeployError("DEPLOY_BUSY", msg, {
        status: 409,
        job: existing.rec ? publicView(existing.rec) : null,
      });
    }

    // Reserve per-device slot synchronously (both in-process and cross-process when key is already known) BEFORE any await (H1, M1).
    const jobId = `dep_${randomBytes(8).toString("base64url")}`;
    const ac = new AbortController();
    const startedAt = nowIso();
    let rec = {
      jobId,
      deviceId,
      deviceKey: null,
      project: projectName,
      ref,
      slug: previewSlug(ref),
      sha: "",
      target: target ?? null,
      phase: "queued",
      reusedApk: false,
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      code: null,
      error: null,
      serverPid: process.pid,
      serverProcessStart: ownProcessStart,
      buildPid: null,
      buildProcessStart: null,
      scratch: null,
      repoRoot,
    };
    const live = {
      jobId,
      deviceKey: null,
      reserving: true,
      rec,
      abortController: ac,
      cancelRequested: false,
      shutdownRequested: false,
      terminal: false,
      installStillRunning: false,
      scratchPath: null,
      releaseDeviceLock: null,
      done: null,
    };
    activeByDevice.set(deviceId, live);

    let isFake;
    let isFakeFailRef;
    let resolvedTarget;
    let sha;
    let slug;
    let deviceKey = null;
    let releaseDeviceLock = null;
    const reserveByKey = (key) => {
      const existingByKey = activeByDeviceKey.get(key);
      if (existingByKey && existingByKey !== live) {
        const msg = existingByKey.installStillRunning
          ? "a previous install for this device is still in progress"
          : "a deploy is already running for this device";
        throw new DeployError("DEPLOY_BUSY", msg, {
          status: 409,
          job: existingByKey.rec ? publicView(existingByKey.rec, { busy: true, deviceId }) : null,
        });
      }
      activeByDeviceKey.set(key, live);
      live.deviceKey = key;
      if (live.rec) live.rec.deviceKey = key;
      try {
        releaseDeviceLock = acquireDeviceSlotLock(key, jobId, deviceId);
        live.releaseDeviceLock = releaseDeviceLock;
      } catch (e) {
        if (activeByDeviceKey.get(key) === live) activeByDeviceKey.delete(key);
        live.deviceKey = null;
        if (live.rec) live.rec.deviceKey = null;
        throw e;
      }
    };
    try {
      const knownKey = tryComputeDeviceKey(host, deviceId);
      if (knownKey) {
        deviceKey = knownKey;
        reserveByKey(deviceKey);
      }

      let devices;
      try {
        devices = await host.listDevices();
      } catch {
        if (ac.signal.aborted || live.cancelRequested || live.shutdownRequested) {
          throw new DeployError(
            live.shutdownRequested ? "INTERRUPTED" : "CANCELLED",
            live.shutdownRequested ? "deploy interrupted by server shutdown" : "deploy cancelled",
            { status: live.shutdownRequested ? 503 : 409 },
          );
        }
        throw new DeployError("HOST_ERROR", "device host unavailable", { status: 503 });
      }
      if (ac.signal.aborted || live.cancelRequested || live.shutdownRequested) {
        throw new DeployError(
          live.shutdownRequested ? "INTERRUPTED" : "CANCELLED",
          live.shutdownRequested ? "deploy interrupted by server shutdown" : "deploy cancelled",
          { status: live.shutdownRequested ? 503 : 409 },
        );
      }
      const dev = devices.find((d) => d.id === deviceId && d.state === "device");
      if (!dev) {
        throw new DeployError("UNKNOWN_DEVICE", "no such device online", { status: 404 });
      }

      if (!deviceKey) {
        deviceKey = requireDeviceKey(host, deviceId);
        reserveByKey(deviceKey);
      }

      resolvedTarget = target ?? (dev.kind === "emulator" ? "x86_64" : "aarch64");
      isFake = host.kind === "fake";
      sha = resolveRefSha(ref, isFake);
      slug = previewSlug(ref);

      // Check verified APK cache before preflight: if we already have a verified cached APK for this exact sha+target,
      // we don't need the build SDK. (Also re-checked on the actual build path in case the cache misses after queue wait.)
      isFakeFailRef = isFake && FAKE_FAIL_RE.test(ref);
      const hasValidCache = !isFakeFailRef && verifyCachedApk(cacheFileFor(sha, resolvedTarget));
      if (!hasValidCache && !isFake && !builder) {
        checkToolchain({ target: resolvedTarget, env });
      }

      rec.deviceKey = deviceKey;
      rec.slug = slug;
      rec.sha = sha;
      rec.target = resolvedTarget;
      rec.updatedAt = nowIso();
      live.rec = rec;
      live.reserving = false;
      saveRec(rec);
    } catch (e) {
      releaseLive(live, deviceId);
      throw e;
    }

    const setPhase = (phase) => {
      if (live.terminal || TERMINAL_PHASES.has(rec.phase)) return;
      rec.phase = phase;
      saveRec(rec);
    };

    const checkCancelled = () => {
      if (live.cancelRequested || live.shutdownRequested || live.terminal || ac.signal.aborted) {
        throw new DeployError(
          live.shutdownRequested ? "INTERRUPTED" : "CANCELLED",
          live.shutdownRequested ? "deploy interrupted by server shutdown" : "deploy cancelled",
        );
      }
    };

    const hostKey = String(host.targetKey ?? host.kind ?? "default");

    live.done = (async () => {
      let scratchPath = null;
      let releaseApkPin = null;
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

          // Re-check and pin verified cache once we hold the host build slot (an earlier queued job may have just built this sha).
          const cached = isFakeFailRef ? null : await acquireCachedApk(sha, resolvedTarget);
          if (cached) {
            rec.reusedApk = true;
            apkToInstall = cached.apkPath;
            releaseApkPin = cached.releasePin;
            return;
          }

          // Re-check Android toolchain on the path that actually builds (cache may have missed after queue wait).
          if (!isFake && !builder) {
            checkToolchain({ target: resolvedTarget, env });
          }

          const sRoot = getScratchRoot();
          const unit = safeNameOf(`deploy-${slug.slice(0, 50)}-${randomBytes(3).toString("hex")}`, "unit");
          const sc = createLocalScratch({ root: sRoot, project: projectName, unit, branch: ref, repoRoot });
          assertManagedScratchPath(sc.path, sRoot);
          scratchPath = sc.path;
          live.scratchPath = scratchPath;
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
            rec.buildProcessStart = pid ? (getProcessStart(pid) ?? null) : null;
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
          rec.buildProcessStart = null;
          checkCancelled();

          if (!builtApk || !existsSync(builtApk)) {
            throw new DeployError("BUILD_FAILED", "builder did not produce an APK file");
          }
          // Copy to bounded cache + sha256 sidecar and pin BEFORE scratch cleanup removes scratchPath.
          const stored = await storeCachedApk(sha, resolvedTarget, builtApk);
          apkToInstall = stored.apkPath;
          releaseApkPin = stored.releasePin;
        });

        checkCancelled();
        setPhase("installing");

        if (isFakeFailRef && FAKE_FAIL_RE.exec(ref)?.[1]?.toLowerCase() === "installing") {
          throw new DeployError("INSTALL_FAILED", "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: fake install error]");
        }
        try {
          await host.install(deviceId, apkToInstall, { signal: ac.signal });
        } catch (e) {
          checkCancelled();
          throw new DeployError(
            e?.code ?? "INSTALL_FAILED",
            sanitizeErrorTail(e?.message ?? "adb install failed", { maxBytes: errorTailBytes, maxLines: errorTailLines, scratchPath }),
          );
        }

        // Release APK pin as soon as install has settled.
        try { releaseApkPin?.(); } catch {}
        releaseApkPin = null;

        // After cancel or shutdown is accepted, launch MUST NEVER run (M3).
        checkCancelled();
        setPhase("launching");

        if (isFakeFailRef && FAKE_FAIL_RE.exec(ref)?.[1]?.toLowerCase() === "launching") {
          throw new DeployError("LAUNCH_FAILED", "Error: Activity class does not exist (fake launch error)");
        }
        const launchRes = await host.shell(deviceId, ["am", "start", "-n", `${ANDROID_PACKAGE}/${ANDROID_ACTIVITY}`], { signal: ac.signal });
        checkCancelled();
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
        live.terminal = true;
        rec.phase = "done";
        rec.finishedAt = nowIso();
        rec.code = null;
        rec.error = null;
        saveRecBestEffort(rec, "done");
      } catch (e) {
        if (!live.terminal) {
          live.terminal = true;
          if (live.shutdownRequested) {
            rec.phase = "failed";
            rec.code = "INTERRUPTED";
            rec.error = "deploy interrupted by server shutdown";
          } else if (live.cancelRequested || ac.signal.aborted) {
            rec.phase = "cancelled";
            rec.code = "CANCELLED";
            rec.error = "deploy cancelled";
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
          rec.buildProcessStart = null;
          saveRecBestEffort(rec, "terminal");
        }
      } finally {
        try {
          try { releaseApkPin?.(); } catch {}
          releaseApkPin = null;
          if (rec.buildPid) {
            try { killTree(rec.buildPid, { sync: true }); } catch {}
            rec.buildPid = null;
            rec.buildProcessStart = null;
          }
          if (scratchPath) {
            let cleaned = false;
            try {
              const res = cleanupScratch(repoRoot, scratchPath, getScratchRoot(), { home, env });
              cleaned = Boolean(res?.removed);
            } catch (e) {
              console.error(`[device-deploy] failed to clean scratch for job ${rec.jobId} (${safeErrorCode(e)})`);
            }
            scratchPath = null;
            live.scratchPath = null;
            if (cleaned) rec.scratch = null;
            saveRecBestEffort(rec, "cleanup");
          }
        } finally {
          live.installStillRunning = false;
          releaseLive(live, deviceId);
        }
      }
    })();

    return publicView(rec, { deviceId });
  }

  function findLatestRecordForKey(deviceKey, { diskOnly = false } = {}) {
    if (!isValidDeviceKey(deviceKey)) return null;
    let best = diskOnly ? null : (latestByDeviceKey.get(deviceKey) ?? null);
    const dir = deployStateDir(projectName, home);
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".json")) continue;
        const rec = readJson(join(dir, f));
        if (!rec || typeof rec.jobId !== "string" || !isValidDeviceKey(rec.deviceKey) || rec.deviceKey !== deviceKey) {
          continue;
        }
        if (best && rec.jobId === best.jobId && TERMINAL_PHASES.has(best.phase) && !TERMINAL_PHASES.has(rec.phase)) {
          continue;
        }
        if (!best || compareRecRecency(rec, best) >= 0) {
          best = rec;
        }
      }
    }
    if (best && !isRecActiveOtherLive(best)) recordLatestForKey(best);
    return best;
  }

  function getDeployStatus(deviceId, { host = null } = {}) {
    const live = activeByDevice.get(deviceId);
    if (live) {
      return {
        job: live.rec ? publicView(live.rec, { busy: true, deviceId }) : null,
        busy: true,
        otherServer: false,
      };
    }
    const deviceKey = resolveDeviceKey(deviceId, host);
    if (!deviceKey) {
      return { job: null, busy: false, otherServer: false };
    }
    const liveByKey = activeByDeviceKey.get(deviceKey);
    if (liveByKey) {
      return {
        job: liveByKey.rec ? publicView(liveByKey.rec, { busy: true, deviceId }) : null,
        busy: true,
        otherServer: false,
      };
    }
    const peer = getPeerLockState(deviceKey);
    if (peer) {
      return {
        job: peer.rec ? publicView(peer.rec, { otherServer: true, busy: true, deviceId }) : null,
        busy: true,
        otherServer: true,
      };
    }
    const latest = findLatestRecordForKey(deviceKey);
    if (!latest) {
      return { job: null, busy: false, otherServer: false };
    }
    if (isRecActiveOtherLive(latest)) {
      // Re-check the lock in case another server took the lock and saved this record
      // between our initial lock check and reading the record from disk.
      // If unlocked, re-read from disk so a peer that saved its final result and released
      // the lock in between returns the saved result instead of RESULT_UNKNOWN; if the
      // fresh record changed or disappeared, reflect that and re-check the lock for a
      // still-active record so a new lock always reads as busy.
      let cur = latest;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (onBeforePeerLockRecheck) {
          onBeforePeerLockRecheck({ method: "getDeployStatus", stage: "lock", deviceId, deviceKey, jobId: cur.jobId, attempt });
        }
        const peerAfter = getPeerLockState(deviceKey);
        if (peerAfter) {
          return {
            job: peerAfter.rec ? publicView(peerAfter.rec, { otherServer: true, busy: true, deviceId }) : null,
            busy: true,
            otherServer: true,
          };
        }
        if (onBeforePeerLockRecheck) {
          onBeforePeerLockRecheck({ method: "getDeployStatus", stage: "reread", deviceId, deviceKey, jobId: cur.jobId, attempt });
        }
        const fresh = findLatestRecordForKey(deviceKey, { diskOnly: true });
        if (!fresh) {
          return { job: null, busy: false, otherServer: false };
        }
        if (!isRecActiveOtherLive(fresh)) {
          return {
            job: publicView(fresh, { deviceId }),
            busy: false,
            otherServer: false,
          };
        }
        const unchanged = fresh.jobId === cur.jobId && fresh.phase === cur.phase && fresh.updatedAt === cur.updatedAt;
        cur = fresh;
        if (unchanged) {
          const peerFinal = getPeerLockState(deviceKey);
          if (peerFinal) {
            return {
              job: peerFinal.rec ? publicView(peerFinal.rec, { otherServer: true, busy: true, deviceId }) : null,
              busy: true,
              otherServer: true,
            };
          }
          return {
            job: unknownResultView(cur, { deviceId }),
            busy: false,
            otherServer: false,
          };
        }
      }
      const peerFinal = getPeerLockState(deviceKey);
      if (peerFinal) {
        return {
          job: peerFinal.rec ? publicView(peerFinal.rec, { otherServer: true, busy: true, deviceId }) : null,
          busy: true,
          otherServer: true,
        };
      }
      return {
        job: unknownResultView(cur, { deviceId }),
        busy: false,
        otherServer: false,
      };
    }
    return {
      job: publicView(latest, { deviceId }),
      busy: false,
      otherServer: false,
    };
  }

  function getDeploy(deviceId, opts = {}) {
    return getDeployStatus(deviceId, opts).job;
  }

  function getDeployById(deviceId, jobId, { host = null } = {}) {
    const live = activeByDevice.get(deviceId);
    if (live?.rec?.jobId === jobId) {
      return publicView(live.rec, live.installStillRunning ? { busy: true, deviceId } : { deviceId });
    }
    const deviceKey = resolveDeviceKey(deviceId, host);
    if (!deviceKey) return null;
    const liveByKey = activeByDeviceKey.get(deviceKey);
    if (liveByKey?.rec?.jobId === jobId) {
      return publicView(liveByKey.rec, liveByKey.installStillRunning ? { busy: true, deviceId } : { deviceId });
    }
    const peer = getPeerLockState(deviceKey);
    if (peer && !peer.legacy && peer?.info?.jobId === jobId) {
      return peer.rec ? publicView(peer.rec, { otherServer: true, busy: true, deviceId }) : null;
    }
    const resolvePeerRecordView = (rec, { fromDisk = true } = {}) => {
      if (!isRecActiveOtherLive(rec)) return publicView(rec, { deviceId });
      // Re-check the lock in case another server took the lock for this job
      // between our initial lock check and reading the record from disk.
      if (onBeforePeerLockRecheck) {
        onBeforePeerLockRecheck({ method: "getDeployById", stage: "lock", deviceId, deviceKey, jobId, attempt: 0 });
      }
      const peerAfter = getPeerLockState(deviceKey);
      if (peerAfter && !peerAfter.legacy && peerAfter.info?.jobId === jobId) {
        return peerAfter.rec ? publicView(peerAfter.rec, { otherServer: true, busy: true, deviceId }) : null;
      }
      // If unlocked for this job, re-read from disk in case the owner saved its final
      // result and released the lock between our record read and lock check.
      if (onBeforePeerLockRecheck) {
        onBeforePeerLockRecheck({ method: "getDeployById", stage: "reread", deviceId, deviceKey, jobId, attempt: 0 });
      }
      let fresh = null;
      try {
        fresh = readJson(deployStateFile(projectName, jobId, home));
      } catch {
        fresh = null;
      }
      if (fresh && fresh.jobId === jobId && isValidDeviceKey(fresh.deviceKey) && fresh.deviceKey === deviceKey) {
        if (!isRecActiveOtherLive(fresh)) return publicView(fresh, { deviceId });
        const peerFinal = getPeerLockState(deviceKey);
        if (peerFinal && !peerFinal.legacy && peerFinal.info?.jobId === jobId) {
          return peerFinal.rec ? publicView(peerFinal.rec, { otherServer: true, busy: true, deviceId }) : null;
        }
        return unknownResultView(fresh, { deviceId });
      }
      return fromDisk ? null : unknownResultView(rec, { deviceId });
    };
    const cached = byJobId.get(jobId);
    if (cached && isValidDeviceKey(cached.deviceKey) && cached.deviceKey === deviceKey && TERMINAL_PHASES.has(cached.phase)) {
      return publicView(cached, { deviceId });
    }
    try {
      const diskRec = readJson(deployStateFile(projectName, jobId, home));
      if (diskRec && diskRec.jobId === jobId && isValidDeviceKey(diskRec.deviceKey) && diskRec.deviceKey === deviceKey) {
        return resolvePeerRecordView(diskRec, { fromDisk: true });
      }
    } catch {
      // Invalid jobId or missing record file.
    }
    if (cached && isValidDeviceKey(cached.deviceKey) && cached.deviceKey === deviceKey) {
      return resolvePeerRecordView(cached, { fromDisk: false });
    }
    return null;
  }

  const MAINLINE_REFS = new Set(["master", "main", "origin/master", "origin/main"]);
  const DEPLOY_APP_NAME = "VibeSquad";
  const repoLabel = basename(resolve(repoRoot));

  /** Lists recent branch refs from the exact repoRoot that startDeploy builds from. */
  async function listRefs({ limit = 12 } = {}) {
    const fmt = "--format=%(refname:short)%09%(objectname)%09%(committerdate:iso-strict)%09%(subject)";
    const res = await gitExecOffLoop(
      repoRoot,
      ["for-each-ref", "--sort=-committerdate", fmt, "refs/heads", "refs/remotes/origin/master", "refs/remotes/origin/main"],
      10_000,
      { maxBuffer: 4 * 1024 * 1024 },
    );
    if (!res.ok) {
      return { app: DEPLOY_APP_NAME, repo: repoLabel, options: [] };
    }
    const seen = new Set();
    const mainline = [];
    const others = [];
    for (const line of res.out.split("\n")) {
      if (!line) continue;
      const [ref, _sha, updatedAt, ...subjectParts] = line.split("\t");
      const trimmedRef = ref?.trim();
      if (!trimmedRef || seen.has(trimmedRef)) continue;
      try {
        checkRef(trimmedRef);
      } catch {
        continue;
      }
      seen.add(trimmedRef);
      const rawSubject = subjectParts.join(" ").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 120);
      const entry = {
        ref: trimmedRef,
        title: rawSubject || trimmedRef,
        updatedAt: updatedAt?.trim() || "",
        landed: MAINLINE_REFS.has(trimmedRef),
      };
      if (entry.landed) mainline.push(entry);
      else others.push(entry);
    }
    // Keep the newest mainline first, followed by newest feature branches.
    mainline.sort((a, b) => (b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : 0));
    const options = [...mainline.slice(0, 1), ...others].slice(0, Math.max(1, limit));
    return { app: DEPLOY_APP_NAME, repo: repoLabel, options };
  }

  async function cancelDeploy(deviceId, expectedJobId, { host = null } = {}) {
    if (typeof expectedJobId !== "string" || !JOB_ID_RE.test(expectedJobId)) {
      throw new DeployError("BAD_JOB_ID", "cancel requires a valid jobId", { status: 400 });
    }
    const live = activeByDevice.get(deviceId);
    if (!live || live.terminal) {
      const deviceKey = resolveDeviceKey(deviceId, host);
      const peer = getPeerLockState(deviceKey);
      if (peer) {
        throw new DeployError(
          "DEPLOY_BUSY",
          "Another VibeSquad server is running this build. Cancel it from that server.",
          {
            status: 409,
            otherServer: true,
            job: peer.rec ? publicView(peer.rec, { otherServer: true, busy: true, deviceId }) : null,
          },
        );
      }
      throw new DeployError("NO_ACTIVE_DEPLOY", "no deploy in progress for this device", {
        status: 409,
        job: getDeploy(deviceId, { host }),
      });
    }
    if (live.reserving) {
      // Synchronous check-and-set: no await between matching jobId, writing the cancelled record, and releasing slot+lock.
      // Safe because no build, scratch, install, or launch has started while reserving, and startDeploy checks ac.signal.aborted
      // immediately when listDevices settles (resolve or reject) without touching any newer job's slot, lock, or record.
      if (live.jobId !== expectedJobId) {
        throw new DeployError("JOB_MISMATCH", "a newer build is now running for this device and was not cancelled", {
          status: 409,
          job: live.rec ? publicView(live.rec, { busy: true, deviceId }) : null,
        });
      }
      live.cancelRequested = true;
      live.terminal = true;
      live.rec.phase = "cancelled";
      live.rec.code = "CANCELLED";
      live.rec.error = "deploy cancelled";
      live.rec.finishedAt = nowIso();
      live.rec.buildPid = null;
      live.rec.buildProcessStart = null;
      live.abortController.abort("cancelled");
      try {
        if (isValidDeviceKey(live.rec.deviceKey)) {
          saveRecBestEffort(live.rec, "cancelled");
        } else {
          live.rec.updatedAt = live.rec.finishedAt;
        }
      } finally {
        releaseLive(live, deviceId);
      }
      return publicView(live.rec, { deviceId });
    }
    // Synchronous check-and-set: no await between verifying expectedJobId and setting cancelRequested.
    if (live.rec?.jobId !== expectedJobId) {
      throw new DeployError("JOB_MISMATCH", "a newer build is now running for this device and was not cancelled", {
        status: 409,
        job: live.rec ? publicView(live.rec, { busy: true, deviceId }) : null,
      });
    }
    live.cancelRequested = true;
    if (live.rec.buildPid) {
      try { killTree(live.rec.buildPid, { sync: true }); } catch {}
    }
    live.abortController.abort("cancelled");

    let timer;
    const settled = await Promise.race([
      live.done.then(() => true, () => true),
      new Promise((r) => { timer = setTimeout(() => r(false), cancelWaitMs); timer.unref?.(); }),
    ]);
    clearTimeout(timer);

    if (!settled && !live.terminal) {
      // Install (or shell) ignored AbortSignal and could not be stopped safely: report truthfully and keep
      // activeByDevice occupied until live.done settles so no new deploy to this device can overlap it (M3).
      live.terminal = true;
      live.installStillRunning = true;
      live.rec.phase = "cancelled";
      live.rec.code = "CANCELLED_INSTALL_IN_FLIGHT";
      live.rec.error = "deploy cancelled while install was in progress; the install could not be stopped safely and may still complete on the device";
      live.rec.finishedAt = nowIso();
      live.rec.buildPid = null;
      live.rec.buildProcessStart = null;
      saveRecBestEffort(live.rec, "cancelled");
    }
    return publicView(live.rec, { deviceId });
  }

  async function closeAll() {
    const jobs = [...activeByDevice.values()];
    for (const live of jobs) {
      live.shutdownRequested = true;
      if (live.rec?.buildPid) {
        try { killTree(live.rec.buildPid, { sync: true }); } catch {}
      }
      live.abortController.abort("shutdown");
    }
    const waitable = jobs.filter((j) => j.done);
    if (waitable.length) {
      let timer;
      await Promise.race([
        Promise.allSettled(waitable.map((j) => j.done)),
        new Promise((r) => { timer = setTimeout(r, shutdownWaitMs); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
    }
    for (const live of jobs) {
      if (live.rec && !live.reserving && !live.terminal) {
        live.terminal = true;
        live.rec.phase = "failed";
        live.rec.code = "INTERRUPTED";
        live.rec.error = "deploy interrupted by server shutdown (install may still be in progress on the device)";
        live.rec.finishedAt = nowIso();
        live.rec.buildPid = null;
        live.rec.buildProcessStart = null;
        if (live.scratchPath) {
          let cleaned = false;
          try {
            const res = cleanupScratch(repoRoot, live.scratchPath, getScratchRoot(), { home, env });
            cleaned = Boolean(res?.removed);
          } catch (e) {
            console.error(`[device-deploy] failed to clean scratch for job ${live.rec.jobId} (${safeErrorCode(e)})`);
          }
          if (cleaned) {
            live.scratchPath = null;
            live.rec.scratch = null;
          }
        }
        saveRecBestEffort(live.rec, "interrupted");
      }
    }
    return jobs.filter((j) => j.rec && !j.reserving).map((j) => ({ jobId: j.rec.jobId, deviceId: j.rec.deviceId, phase: j.rec.phase }));
  }

  /**
   * Acquire the cross-server per-device occupancy lock for stopping a practice phone.
   * Reuses the same `device-<deviceKey>.lock` file and stale-reap rules as deploy.
   */
  function acquireDeviceStopLock(deviceId, host) {
    const deviceKey = resolveDeviceKey(deviceId, host);
    if (!deviceKey) {
      throw new DeployError("DEVICE_KEY_UNAVAILABLE", "cannot compute a stable device key for deploy locking", { status: 503 });
    }
    const existingByKey = activeByDeviceKey.get(deviceKey);
    if (existingByKey) {
      throw new DeployError("DEPLOY_BUSY", "a deploy is already running for this device", {
        status: 409,
        otherServer: false,
        job: existingByKey.rec ? publicView(existingByKey.rec, { busy: true, deviceId }) : null,
      });
    }
    const jobId = `practice-stop-${randomBytes(6).toString("hex")}`;
    return acquireDeviceSlotLock(deviceKey, jobId, deviceId);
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
    getDeployStatus,
    getDeployById,
    listRefs,
    cancelDeploy,
    rememberDeviceKey,
    readBusyJobFromLock,
    acquireDeviceStopLock,
    reconcileOnStart,
    closeAll,
    listCachedApks,
    waitForDeploy,
  };
}
