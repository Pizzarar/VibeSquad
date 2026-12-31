// Read-only fixed-path suite progress snapshot reader (idea-4491, Work Order A).
// Reads only the existing machine-wide `npm test` slot files (primary + idea-1644 legacy cutover mirror)
// after directory safety checks and regular non-symlink file checks. Never writes, never scans directories,
// never derives heartbeats or event timestamps, and never exposes commands, paths, filenames, output, or PIDs.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import path from "node:path";
import {
  checkTestLockDir,
  QUEUE_BEAT_STALE_MS,
  readQueue,
  RETRY_CODES,
} from "../cli/fifo-queue.mjs";
import { SUITE_STALE_MS, suitePaths } from "../cli/suite-slot.mjs";
import { inspectProcess, START_TOLERANCE_MS } from "../runner/children.mjs";
import { pidAlive } from "../runner/lock.mjs";
import { spawnCaptureOffLoop } from "../runner/spawn-off-loop.mjs";

export { QUEUE_BEAT_STALE_MS, SUITE_STALE_MS };
export const CARD_QUIET_WINDOW_MS = 10 * 60 * 1000;
export const PROGRESS_START_SKEW_MS = START_TOLERANCE_MS; // 5_000 ms
export const PROGRESS_FUTURE_SKEW_MS = 5_000;
export const MAX_LOCK_BYTES = 64 * 1024;
export const MAX_LAST_BYTES = 256 * 1024;
export const MAX_QUEUE_BYTES = 1024 * 1024;
export const MAX_PROGRESS_READ_BYTES = 1024 * 1024;
export const MAX_PROGRESS_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_DISTINCT_FILES = 10_000;
export const MAX_CACHED_RUNS = 8;
export const INSPECT_CACHE_TTL_MS = 30_000;
export const WIN_INSPECT_TIMEOUT_MS = 10_000;
export const MAX_IN_FLIGHT_PROBES = 4;
export const MAX_READ_RETRIES = 2;

const MAX_PID = 2_147_483_647;
const PROGRESS_PREFIX = "vibesquad-npm-test-progress-";
const PROGRESS_SUFFIX = ".jsonl";
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_RDONLY = fsConstants.O_RDONLY ?? 0;

const DEFAULT_FS = {
  lstatSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
};

function hashKey(prefix, raw) {
  return `${prefix}_${createHash("sha256").update(String(raw)).digest("hex").slice(0, 16)}`;
}

function hashFilePath(file) {
  return createHash("sha256").update(file).digest("hex").slice(0, 24);
}

function isValidPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= MAX_PID;
}

/**
 * Bounded, read-only async Windows process creation-time probe routed off the request/event-loop thread
 * via `spawnCaptureOffLoop` (idea-545 / idea-4491 M2). Returns `{ name, createdMs }` or `null`.
 */
export async function inspectProcessWin32Async(
  pid,
  { timeoutMs = WIN_INSPECT_TIMEOUT_MS, spawnCapture = spawnCaptureOffLoop } = {},
) {
  if (!isValidPid(pid)) return null;
  const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.Name + '|' + [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() }`;
  try {
    const stdout = await spawnCapture(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeoutMs },
    );
    const m = /^(.+)\|(\d+)\s*$/m.exec(String(stdout ?? ""));
    return m ? { name: m[1].trim().toLowerCase(), createdMs: Number(m[2]) } : null;
  } catch {
    return null;
  }
}

function finiteNum(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveNum(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function cleanAgentId(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value !== value.trim()) return null;
  return value;
}

function hasInvalidAgentId(value) {
  return value !== null && value !== undefined && value !== "" && cleanAgentId(value) === null;
}

function sameRun(a, b) {
  return !!a && !!b && a.pid === b.pid && a.startedAt === b.startedAt;
}

function sameLockIdentity(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (!sameRun(a, b)) return false;
  if (a.source !== b.source || a.lockFile !== b.lockFile) return false;
  if (a.agentId !== b.agentId || a.rawAgentId !== b.rawAgentId) return false;
  if (a.full !== b.full || a.mirrorOf !== b.mirrorOf) return false;
  if (a.ino > 0 || b.ino > 0) {
    if (a.dev !== b.dev || a.ino !== b.ino) return false;
  } else if (a.birthtimeMs > 0 || b.birthtimeMs > 0) {
    if (a.birthtimeMs !== b.birthtimeMs) return false;
  } else if (a.mtimeMs !== b.mtimeMs) {
    return false;
  }
  if (a.size !== null && b.size !== null && a.size !== b.size) return false;
  return true;
}

function probeKeyForHolder(holder) {
  return `${holder.source}|${holder.lockFile}|${holder.pid}|${holder.startedAt}|${holder.dev}|${holder.ino}|${holder.birthtimeMs}`;
}

function pathLibFor(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * Derive fixed primary/legacy paths via `suitePaths` (cli/suite-slot.mjs).
 * When simulating win32 paths on a POSIX host (tests), normalize separators with path.win32.
 */
function resolvePaths({ dir, env, legacyDir, platform }) {
  const base = suitePaths(dir, { env, legacyDir });
  if (platform === process.platform) return base;
  const p = pathLibFor(platform);
  const joinIf = (d, file) => (d && file ? p.join(d, path.basename(file)) : null);
  const resolvedDir = dir ?? base.dir;
  const resolvedLegacyDir = legacyDir !== undefined ? legacyDir : base.legacyLock ? p.dirname(base.legacyLock) : null;
  return {
    dir: resolvedDir,
    lock: p.join(resolvedDir, path.basename(base.lock)),
    last: p.join(resolvedDir, path.basename(base.last)),
    queue: p.join(resolvedDir, path.basename(base.queue)),
    legacyLock: joinIf(resolvedLegacyDir, base.legacyLock),
    legacyLast: joinIf(resolvedLegacyDir, base.legacyLast),
  };
}

/** Derive the fixed progress JSONL path from a validated integer PID only. */
function deriveProgressPath(dir, pid, platform) {
  if (!isValidPid(pid) || typeof dir !== "string" || !dir) return null;
  const p = pathLibFor(platform);
  const name = `${PROGRESS_PREFIX}${pid}${PROGRESS_SUFFIX}`;
  const full = p.join(dir, name);
  if (p.dirname(full) !== dir && p.dirname(full) !== p.normalize(dir)) return null;
  if (p.basename(full) !== name) return null;
  return full;
}

function matchesInode(lst, fst) {
  if (!lst || !fst) return false;
  if (lst.ino > 0 && fst.ino > 0) {
    return lst.dev === fst.dev && lst.ino === fst.ino;
  }
  return true;
}

function isRegularNonSymlink(st) {
  return !!st && !st.isSymbolicLink() && st.isFile();
}

/**
 * Inspect a lock directory using `checkTestLockDir`.
 * Returns `{ status: "ok" | "missing" | "unsafe" | "error", why?: string, code?: string }`.
 */
function inspectLockDir(dir, { platform, uid, fs }) {
  if (!dir) return { status: "missing" };
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if (e?.code === "ENOENT") return { status: "missing" };
    if (RETRY_CODES.includes(e?.code)) return { status: "error", code: e.code, why: e.message };
    return { status: "unsafe", code: e?.code, why: `cannot stat (${e?.code || e?.message})` };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    const why = checkTestLockDir(dir, { platform, uid, lstat: () => st });
    return { status: "unsafe", why: why || "not a directory" };
  }
  const why = checkTestLockDir(dir, { platform, uid, lstat: () => st });
  if (why) return { status: "unsafe", why };
  return { status: "ok" };
}

/**
 * Open a fixed regular, non-symlink file and read up to `maxBytes` bytes.
 * Returns:
 * - `{ status: "ok", buf, stat }`
 * - `{ status: "missing" }`
 * - `{ status: "unsafe", reason }`
 * - `{ status: "too-large", size }`
 * - `{ status: "error", code, retryable }`
 */
function readRegularFile(file, { fs, maxBytes }) {
  let lst;
  try {
    lst = fs.lstatSync(file);
  } catch (e) {
    if (e?.code === "ENOENT") return { status: "missing" };
    return { status: "error", code: e?.code ?? "EIO", retryable: RETRY_CODES.includes(e?.code) };
  }
  if (!isRegularNonSymlink(lst)) {
    return { status: "unsafe", reason: lst.isSymbolicLink() ? "symlink" : "not-regular-file" };
  }
  let fd;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
  } catch (e) {
    if (e?.code === "ENOENT") return { status: "missing" };
    if (e?.code === "ELOOP") return { status: "unsafe", reason: "symlink" };
    return { status: "error", code: e?.code ?? "EIO", retryable: RETRY_CODES.includes(e?.code) };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || !matchesInode(lst, fst)) {
      return { status: "unsafe", reason: fst.isFile() ? "file-changed" : "not-regular-file" };
    }
    if (fst.size > maxBytes) {
      return { status: "too-large", size: fst.size };
    }
    if (fst.size === 0) {
      return { status: "ok", buf: Buffer.alloc(0), stat: fst };
    }
    const buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = fs.readSync(fd, buf, offset, fst.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { status: "ok", buf: offset === fst.size ? buf : buf.subarray(0, offset), stat: fst };
  } catch (e) {
    if (e?.code === "ENOENT") return { status: "missing" };
    return { status: "error", code: e?.code ?? "EIO", retryable: RETRY_CODES.includes(e?.code) };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

function parseJsonObject(buf) {
  try {
    const text = buf.toString("utf8").replace(/^\uFEFF/, "");
    const obj = JSON.parse(text);
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

function readJsonFile(file, { fs, maxBytes }) {
  const res = readRegularFile(file, { fs, maxBytes });
  if (res.status !== "ok") return res;
  const data = parseJsonObject(res.buf);
  if (!data) return { status: "corrupt", stat: res.stat };
  return { status: "ok", data, stat: res.stat };
}

function parseLockRecord(data, stat, { dir, lockFile, source }) {
  const pid = data?.pid;
  const startedAt = positiveNum(data?.startedAt);
  if (!isValidPid(pid) || startedAt === null) return null;
  return {
    source,
    dir,
    lockFile,
    pid,
    startedAt,
    agentId: cleanAgentId(data.agentId),
    rawAgentId: typeof data.agentId === "string" ? data.agentId : null,
    full: typeof data.full === "boolean" ? data.full : null,
    mirrorOf: typeof data.mirrorOf === "string" ? data.mirrorOf : null,
    dev: finiteNum(stat?.dev) ?? 0,
    ino: finiteNum(stat?.ino) ?? 0,
    birthtimeMs: finiteNum(stat?.birthtimeMs) ?? 0,
    mtimeMs: finiteNum(stat?.mtimeMs) ?? startedAt,
    size: finiteNum(stat?.size) ?? null,
  };
}

function parseLastRecord(data, { source }) {
  const pid = data?.pid;
  const startedAt = positiveNum(data?.startedAt);
  if (!isValidPid(pid) || startedAt === null) return null;
  const died = data.died === true;
  const finishedAt = positiveNum(data.finishedAt);
  return {
    source,
    pid,
    startedAt,
    finishedAt,
    agentId: cleanAgentId(data.agentId),
    rawAgentId: typeof data.agentId === "string" ? data.agentId : null,
    full: typeof data.full === "boolean" ? data.full : null,
    died,
    reason: died ? (data.reason === "stale" ? "holder-stale" : "holder-died") : null,
    result: {
      tests: finiteNum(data.tests),
      pass: finiteNum(data.pass),
      fail: finiteNum(data.fail),
      failingFileCount: Array.isArray(data.failingFiles) ? data.failingFiles.length : 0,
      exitCode: finiteNum(data.exitCode),
      signal: typeof data.signal === "string" && data.signal ? data.signal : null,
      incomplete: data.incomplete === true,
      orphaned: data.orphaned === true,
      died,
    },
  };
}

function makeEmptyCursor(startedAt) {
  return {
    startedAt,
    dev: 0,
    ino: 0,
    birthtimeMs: 0,
    mtimeMs: 0,
    offset: 0,
    lastEventAt: null,
    files: new Set(),
    filesCapped: false,
    reporterSeen: false,
    lastFilesSeen: null,
    lastFilesSeenIncomplete: false,
  };
}

function isSameProgressFile(cursor, stat) {
  if (!cursor.reporterSeen) return false;
  if (cursor.ino > 0 && stat.ino > 0) {
    if (cursor.dev !== stat.dev || cursor.ino !== stat.ino) return false;
  } else if (cursor.birthtimeMs > 0 && stat.birthtimeMs > 0 && cursor.birthtimeMs !== stat.birthtimeMs) {
    return false;
  }
  return stat.size >= cursor.offset;
}

function metadataPredatesRun(stat, startedAt, startSkewMs) {
  if (!Number.isFinite(startedAt)) return false;
  const floor = startedAt - startSkewMs;
  if (Number.isFinite(stat?.mtimeMs) && stat.mtimeMs < floor) return true;
  if (Number.isFinite(stat?.birthtimeMs) && stat.birthtimeMs > 0 && stat.birthtimeMs < floor) return true;
  return false;
}

function readProgressChunk(fd, offset, length, fs) {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function makeBaseItem({ key, phase, agentId, full, source, reason = null }) {
  return {
    key,
    phase,
    agentId: agentId ?? null,
    full: full ?? null,
    source,
    reason,
    joinedAt: null,
    beatAt: null,
    startedAt: null,
    lastEventAt: null,
    finishedAt: null,
    position: null,
    total: null,
    filesSeen: null,
    filesSeenIncomplete: false,
    result: null,
  };
}

function resultToItem(rec) {
  const item = makeBaseItem({
    key: hashKey("r", `${rec.pid}:${rec.startedAt}`),
    phase: rec.died ? "stale" : "finished",
    agentId: rec.agentId,
    full: rec.full,
    source: rec.source,
    reason: rec.died ? rec.reason : null,
  });
  item.startedAt = rec.startedAt;
  item.finishedAt = rec.finishedAt;
  item.result = { ...rec.result };
  return item;
}

function pickNewerLast(primaryLast, legacyLast) {
  if (!legacyLast) return primaryLast ?? null;
  if (!primaryLast) return legacyLast;
  return legacyLast.startedAt > primaryLast.startedAt ? legacyLast : primaryLast;
}

function isCausalWaitMatch(waitEntry, record) {
  if (!waitEntry || !record) return false;
  const recordRawAgentId = record.rawAgentId !== undefined ? record.rawAgentId : record.agentId;
  if (hasInvalidAgentId(waitEntry.agentId) || hasInvalidAgentId(recordRawAgentId)) return false;
  if (cleanAgentId(waitEntry.agentId) !== cleanAgentId(recordRawAgentId)) return false;
  if (!isValidPid(waitEntry.pid) || waitEntry.pid !== record.pid) return false;
  const joinedAt = positiveNum(waitEntry.at);
  if (joinedAt === null || !Number.isFinite(record.startedAt)) return false;
  if (record.startedAt < joinedAt) return false;
  if (record.finishedAt != null && record.finishedAt < record.startedAt) return false;
  return true;
}

/**
 * Create a stateful read-only suite progress reader with per-run incremental progress cursors
 * and cached process-start inspection for PID reuse detection.
 */
export function createSuiteProgressReader(options = {}) {
  const {
    dir,
    env = process.env,
    legacyDir,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
    now = () => Date.now(),
    alive = pidAlive,
    inspect = alive === pidAlive ? inspectProcess : () => null,
    inspectAsync = null,
    inspectTimeoutMs = WIN_INSPECT_TIMEOUT_MS,
    fs = DEFAULT_FS,
    beatStaleMs = QUEUE_BEAT_STALE_MS,
    staleMs = SUITE_STALE_MS,
    progressStartSkewMs = PROGRESS_START_SKEW_MS,
    progressFutureSkewMs = PROGRESS_FUTURE_SKEW_MS,
    maxLockBytes = MAX_LOCK_BYTES,
    maxLastBytes = MAX_LAST_BYTES,
    maxQueueBytes = MAX_QUEUE_BYTES,
    maxProgressReadBytes = MAX_PROGRESS_READ_BYTES,
    maxProgressTotalBytes = MAX_PROGRESS_TOTAL_BYTES,
    maxDistinctFiles = MAX_DISTINCT_FILES,
    maxCachedRuns = MAX_CACHED_RUNS,
    inspectCacheTtlMs = INSPECT_CACHE_TTL_MS,
    maxInFlightProbes = MAX_IN_FLIGHT_PROBES,
    maxReadRetries = MAX_READ_RETRIES,
  } = options;

  const effectiveMaxInFlightProbes = Math.max(1, Math.floor(Number(maxInFlightProbes) || MAX_IN_FLIGHT_PROBES));
  const effectiveMaxReadRetries = Math.max(0, Math.floor(Number.isFinite(maxReadRetries) ? maxReadRetries : MAX_READ_RETRIES));

  const hasCustomInspect = typeof options.inspect === "function";
  const effectiveInspectAsync =
    typeof inspectAsync === "function"
      ? inspectAsync
      : hasCustomInspect
        ? (pid) => inspect(pid)
        : alive !== pidAlive
          ? () => null
          : platform === "win32"
            ? (pid) => inspectProcessWin32Async(pid, { timeoutMs: inspectTimeoutMs })
            : (pid) => inspectProcess(pid, { platform });

  const runCache = new Map();
  const inspectCache = new Map();
  const inspectInFlight = new Map();
  let activeInFlightProbes = 0;
  let cacheGen = 0;

  function rememberRun(cacheKey, cursor) {
    runCache.delete(cacheKey);
    runCache.set(cacheKey, cursor);
    while (runCache.size > maxCachedRuns) {
      const oldest = runCache.keys().next().value;
      runCache.delete(oldest);
    }
  }

  function inspectProcessCached(holder, currentTime) {
    if (!inspect || !holder || !isValidPid(holder.pid)) return null;
    const key = probeKeyForHolder(holder);
    const hit = inspectCache.get(key);
    if (hit && currentTime - hit.at < inspectCacheTtlMs) return hit.value;
    let value = null;
    try {
      const raw = inspect(holder.pid);
      if (raw && Number.isFinite(raw.createdMs)) {
        value = { createdMs: raw.createdMs };
      }
    } catch {
      value = null;
    }
    if (value !== null) {
      if (inspectCache.size >= 32) inspectCache.clear();
      inspectCache.set(key, { at: currentTime, value });
    }
    return value;
  }

  async function inspectProcessCachedAsync(holder, currentTime) {
    if (!effectiveInspectAsync || !holder || !isValidPid(holder.pid)) {
      return { proc: null, probeSkipped: false, awaited: false };
    }
    const key = probeKeyForHolder(holder);
    const hit = inspectCache.get(key);
    if (hit && currentTime - hit.at < inspectCacheTtlMs) {
      return { proc: hit.value, probeSkipped: false, awaited: false };
    }
    const pending = inspectInFlight.get(key);
    if (pending) {
      const proc = await pending;
      return { proc, probeSkipped: false, awaited: true };
    }
    if (activeInFlightProbes >= effectiveMaxInFlightProbes) {
      return { proc: null, probeSkipped: true, awaited: false };
    }

    const genAtStart = cacheGen;
    activeInFlightProbes++;
    const probe = (async () => {
      let value = null;
      try {
        const raw = await effectiveInspectAsync(holder.pid);
        if (raw && Number.isFinite(raw.createdMs)) {
          value = { createdMs: raw.createdMs };
        }
      } catch {
        value = null;
      }
      if (cacheGen === genAtStart && value !== null) {
        if (inspectCache.size >= 32) inspectCache.clear();
        inspectCache.set(key, { at: now(), value });
      }
      return value;
    })().finally(() => {
      activeInFlightProbes = Math.max(0, activeInFlightProbes - 1);
      if (inspectInFlight.get(key) === probe) inspectInFlight.delete(key);
    });

    inspectInFlight.set(key, probe);
    const proc = await probe;
    return { proc, probeSkipped: false, awaited: true };
  }

  function evaluateHolderWithProc(holder, proc, currentTime) {
    if (proc && proc.createdMs > holder.startedAt + progressStartSkewMs) {
      return { status: "stale", reason: "pid-reused", unverified: false };
    }
    if (currentTime - holder.mtimeMs >= staleMs) {
      return { status: "stale", reason: "holder-stale", unverified: false };
    }
    return { status: "live", reason: null, unverified: false };
  }

  function evaluateHolder(holder, currentTime) {
    if (!holder) return null;
    if (!alive(holder.pid)) {
      return { status: "stale", reason: "holder-dead", unverified: false };
    }
    const proc = inspectProcessCached(holder, currentTime);
    return evaluateHolderWithProc(holder, proc, currentTime);
  }

  async function evaluateHolderAsync(holder, currentTime) {
    if (!holder) return { evaluation: null, awaited: false };
    if (!alive(holder.pid)) {
      return { evaluation: { status: "stale", reason: "holder-dead", unverified: false }, awaited: false };
    }
    const { proc, probeSkipped, awaited } = await inspectProcessCachedAsync(holder, currentTime);
    const evalTime = awaited ? Math.max(currentTime, now()) : currentTime;
    if (awaited && !proc && !alive(holder.pid)) {
      return { evaluation: { status: "stale", reason: "holder-dead", unverified: false }, awaited };
    }
    const ev = evaluateHolderWithProc(holder, proc, evalTime);
    return {
      evaluation: probeSkipped ? { ...ev, unverified: true } : ev,
      awaited,
    };
  }

  function selectHolder(primaryHolder, primaryEval, legacyHolder, legacyEval, paths) {
    if (!primaryHolder && !legacyHolder) return null;
    if (primaryHolder && !legacyHolder) return { holder: primaryHolder, evaluation: primaryEval };
    if (!primaryHolder && legacyHolder) return { holder: legacyHolder, evaluation: legacyEval };

    if (sameRun(primaryHolder, legacyHolder)) {
      return { holder: primaryHolder, evaluation: primaryEval };
    }

    const legacyIsMirror = !!legacyHolder.mirrorOf && legacyHolder.mirrorOf === paths.lock;
    const primaryLive = primaryEval.status === "live";
    const legacyLive = legacyEval.status === "live";

    // Prefer a real legacy holder over a transient primary claim under mirror contention.
    if (legacyLive && !legacyIsMirror) {
      return { holder: legacyHolder, evaluation: legacyEval };
    }
    if (primaryLive && !legacyLive) {
      return { holder: primaryHolder, evaluation: primaryEval };
    }
    if (legacyLive && !primaryLive) {
      return { holder: legacyHolder, evaluation: legacyEval };
    }
    if (primaryLive && legacyLive) {
      return { holder: primaryHolder, evaluation: primaryEval };
    }
    return legacyHolder.startedAt > primaryHolder.startedAt
      ? { holder: legacyHolder, evaluation: legacyEval }
      : { holder: primaryHolder, evaluation: primaryEval };
  }

  /**
   * Read the progress JSONL for a live holder using a bounded per-run cursor.
   * Returns:
   * - `{ phase: "running", lastEventAt, filesSeen, filesSeenIncomplete }`
   * - `{ phase: "acquired", lastEventAt: null, filesSeen: null, filesSeenIncomplete: false }`
   */
  function readProgressForHolder(holder, currentTime) {
    const cacheKey = `${holder.dir}|${holder.pid}|${holder.startedAt}`;
    const existing = runCache.get(cacheKey) ?? null;

    const handoffFallback = () => {
      if (existing?.reporterSeen) {
        return {
          phase: "running",
          lastEventAt: existing.lastEventAt,
          filesSeen: existing.lastFilesSeenIncomplete ? null : existing.lastFilesSeen,
          filesSeenIncomplete: existing.lastFilesSeenIncomplete,
        };
      }
      return {
        phase: "acquired",
        lastEventAt: null,
        filesSeen: null,
        filesSeenIncomplete: false,
      };
    };

    const progressPath = deriveProgressPath(holder.dir, holder.pid, platform);
    if (!progressPath) return handoffFallback();

    let lst;
    try {
      lst = fs.lstatSync(progressPath);
    } catch (e) {
      // Missing during cleanup-before-finishSlot keeps a same-run running snapshot intact.
      if (e?.code === "ENOENT") return handoffFallback();
      return handoffFallback();
    }
    if (!isRegularNonSymlink(lst)) {
      return handoffFallback();
    }

    let fd;
    try {
      fd = fs.openSync(progressPath, O_RDONLY | O_NOFOLLOW);
    } catch (e) {
      if (e?.code === "ENOENT") return handoffFallback();
      return handoffFallback();
    }

    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || !matchesInode(lst, fst)) {
        return handoffFallback();
      }
      if (metadataPredatesRun(fst, holder.startedAt, progressStartSkewMs)) {
        return {
          phase: "acquired",
          lastEventAt: null,
          filesSeen: null,
          filesSeenIncomplete: false,
        };
      }

      const canReuse = existing && isSameProgressFile(existing, fst);
      const cursor = canReuse ? existing : makeEmptyCursor(holder.startedAt);
      const unchanged =
        canReuse &&
        fst.size === cursor.offset &&
        fst.mtimeMs === cursor.mtimeMs;

      if (!unchanged) {
        const startOffset = cursor.offset;
        let seekOffset = startOffset;
        let skipPartialHead = false;
        let unreadTail = false;

        if (fst.size > maxProgressTotalBytes) {
          cursor.filesCapped = true;
          const tailStart = Math.max(startOffset, fst.size - maxProgressReadBytes);
          if (tailStart > startOffset) {
            seekOffset = tailStart;
            skipPartialHead = true;
          }
        }

        const remaining = fst.size - seekOffset;
        if (remaining > 0) {
          const toRead = Math.min(remaining, maxProgressReadBytes);
          const buf = readProgressChunk(fd, seekOffset, toRead, fs);
          const lastNl = buf.lastIndexOf(0x0a);

          if (lastNl >= 0) {
            const slice = buf.subarray(0, lastNl + 1);
            let text = slice.toString("utf8");
            if (skipPartialHead) {
              const firstNl = text.indexOf("\n");
              text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
            }

            const lines = text.split("\n");
            const eventReadTime = Math.max(currentTime, now());
            let sawOldEvent = false;
            let nextLastEventAt = cursor.lastEventAt;
            let nextFilesCapped = cursor.filesCapped;
            const newFileHashes = new Set();

            for (const rawLine of lines) {
              const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
              if (!line.trim()) continue;
              let ev;
              try {
                ev = JSON.parse(line);
              } catch {
                continue;
              }
              if (!ev || typeof ev !== "object") continue;
              const t = positiveNum(ev.t);
              if (t === null) continue;
              if (t < holder.startedAt - progressStartSkewMs) {
                sawOldEvent = true;
                break;
              }
              if (t > eventReadTime + progressFutureSkewMs) {
                continue;
              }
              if (nextLastEventAt === null || t > nextLastEventAt) {
                nextLastEventAt = t;
              }
              if (typeof ev.file === "string" && ev.file && !nextFilesCapped) {
                const h = hashFilePath(ev.file);
                if (!cursor.files.has(h) && !newFileHashes.has(h)) {
                  if (cursor.files.size + newFileHashes.size < maxDistinctFiles) {
                    newFileHashes.add(h);
                  } else {
                    nextFilesCapped = true;
                  }
                }
              }
            }

            if (sawOldEvent) {
              runCache.delete(cacheKey);
              return {
                phase: "acquired",
                lastEventAt: null,
                filesSeen: null,
                filesSeenIncomplete: false,
              };
            }

            for (const h of newFileHashes) cursor.files.add(h);
            cursor.lastEventAt = nextLastEventAt;
            cursor.filesCapped = nextFilesCapped;
            cursor.offset = seekOffset + lastNl + 1;
            // Only mark incomplete when unread bytes exceed our chunk cap, not for a torn trailing line at EOF.
            unreadTail = seekOffset + buf.length < fst.size;
          } else if (toRead >= maxProgressReadBytes) {
            // Single line exceeded maxProgressReadBytes; advance past it so polls cannot wedge.
            cursor.filesCapped = true;
            cursor.offset = seekOffset + buf.length;
            unreadTail = cursor.offset < fst.size;
          } else {
            // Partial first/trailing line with no newline yet: leave offset unchanged.
            unreadTail = false;
          }
        }

        cursor.dev = fst.dev ?? 0;
        cursor.ino = fst.ino ?? 0;
        cursor.birthtimeMs = finiteNum(fst.birthtimeMs) ?? 0;
        cursor.mtimeMs = finiteNum(fst.mtimeMs) ?? 0;
        cursor.reporterSeen = true;
        cursor.lastFilesSeenIncomplete = cursor.filesCapped || unreadTail;
        cursor.lastFilesSeen =
          cursor.lastFilesSeenIncomplete || cursor.lastEventAt === null
            ? null
            : cursor.files.size;
      }

      rememberRun(cacheKey, cursor);
      return {
        phase: "running",
        lastEventAt: cursor.lastEventAt,
        filesSeen: cursor.lastFilesSeenIncomplete ? null : cursor.lastFilesSeen,
        filesSeenIncomplete: cursor.lastFilesSeenIncomplete,
      };
    } catch {
      return handoffFallback();
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  function readRawSources(currentTime) {
    const paths = resolvePaths({ dir, env, legacyDir, platform });
    const pLib = pathLibFor(platform);

    const primaryDirStatus = inspectLockDir(paths.dir, { platform, uid, fs });
    if (primaryDirStatus.status === "unsafe") {
      return {
        unavailable: {
          observedAt: currentTime,
          available: false,
          unavailableReason: "unsafe-lock-dir",
          queueTotal: 0,
          source: "none",
          items: [],
        },
      };
    }
    if (primaryDirStatus.status === "error") {
      return {
        unavailable: {
          observedAt: currentTime,
          available: false,
          unavailableReason: "read-error",
          queueTotal: 0,
          source: "none",
          items: [],
        },
      };
    }

    const legacyDirPath = paths.legacyLock ? pLib.dirname(paths.legacyLock) : null;
    const legacyDirStatus = inspectLockDir(legacyDirPath, { platform, uid, fs });
    const legacyUsable = legacyDirStatus.status === "ok";
    const primaryUsable = primaryDirStatus.status === "ok";

    // 1. Read claims (locks) BEFORE results (last.json).
    let primaryHolder = null;
    if (primaryUsable) {
      const lockRes = readJsonFile(paths.lock, { fs, maxBytes: maxLockBytes });
      if (lockRes.status === "ok") {
        primaryHolder = parseLockRecord(lockRes.data, lockRes.stat, {
          dir: paths.dir,
          lockFile: paths.lock,
          source: "primary",
        });
      } else if (lockRes.status === "error" || lockRes.status === "unsafe" || lockRes.status === "too-large") {
        return {
          unavailable: {
            observedAt: currentTime,
            available: false,
            unavailableReason: lockRes.status === "error" ? "read-error" : "lock-unsafe",
            queueTotal: 0,
            source: "none",
            items: [],
          },
        };
      }
    }

    let legacyHolder = null;
    if (legacyUsable && paths.legacyLock) {
      const lockRes = readJsonFile(paths.legacyLock, { fs, maxBytes: maxLockBytes });
      if (lockRes.status === "ok") {
        legacyHolder = parseLockRecord(lockRes.data, lockRes.stat, {
          dir: legacyDirPath,
          lockFile: paths.legacyLock,
          source: "legacy",
        });
      }
    }

    // 2. Read results (last.json) after claims.
    let primaryLast = null;
    if (primaryUsable) {
      const lastRes = readJsonFile(paths.last, { fs, maxBytes: maxLastBytes });
      if (lastRes.status === "ok") {
        primaryLast = parseLastRecord(lastRes.data, { source: "primary" });
      } else if (lastRes.status === "error" || lastRes.status === "unsafe" || lastRes.status === "too-large") {
        return {
          unavailable: {
            observedAt: currentTime,
            available: false,
            unavailableReason: lastRes.status === "error" ? "read-error" : "result-unsafe",
            queueTotal: 0,
            source: "none",
            items: [],
          },
        };
      }
    }

    let legacyLast = null;
    if (legacyUsable && paths.legacyLast) {
      const lastRes = readJsonFile(paths.legacyLast, { fs, maxBytes: maxLastBytes });
      if (lastRes.status === "ok") {
        legacyLast = parseLastRecord(lastRes.data, { source: "legacy" });
      }
    }

    // 3. Read FIFO queue via safe bounded read fed into cli/fifo-queue.mjs `readQueue`.
    let queueFold = { known: new Set(), live: [], joined: [] };
    if (primaryUsable) {
      const qRes = readRegularFile(paths.queue, { fs, maxBytes: maxQueueBytes });
      if (qRes.status === "ok") {
        const qText = qRes.buf.toString("utf8");
        queueFold = readQueue(paths, {
          alive,
          now: currentTime,
          beatStaleMs,
          includeJoined: true,
          read: () => qText,
        });
      } else if (qRes.status === "error" || qRes.status === "unsafe" || qRes.status === "too-large") {
        return {
          unavailable: {
            observedAt: currentTime,
            available: false,
            unavailableReason: qRes.status === "error" ? "read-error" : "queue-unsafe",
            queueTotal: 0,
            source: "none",
            items: [],
          },
        };
      }
    }

    return {
      unavailable: null,
      paths,
      primaryHolder,
      legacyHolder,
      primaryLast,
      legacyLast,
      queueFold,
    };
  }

  function finalizeSnapshot(currentTime, raw, primaryEval, legacyEval, attempt) {
    const { paths, primaryHolder, legacyHolder, primaryLast, legacyLast, queueFold } = raw;
    const chosen = selectHolder(primaryHolder, primaryEval, legacyHolder, legacyEval, paths);

    const lastCandidates = [primaryLast, legacyLast].filter(Boolean);
    const newestLast = pickNewerLast(primaryLast, legacyLast);

    let activeRunItem = null;
    let activeRunMatchTarget = null;
    let matchedLast = null;
    const activeCacheKeys = new Set();

    if (chosen) {
      const { holder, evaluation } = chosen;
      const cacheKey = `${holder.dir}|${holder.pid}|${holder.startedAt}`;
      matchedLast = lastCandidates.find((rec) => sameRun(rec, holder)) ?? null;

      if (matchedLast) {
        // Result-before-release: same-run recorded result wins over a still-visible lock.
        activeRunItem = resultToItem(matchedLast);
        activeRunMatchTarget = matchedLast;
        runCache.delete(cacheKey);
      } else if (evaluation.status === "live") {
        const prog = evaluation.unverified
          ? {
              phase: "acquired",
              lastEventAt: null,
              filesSeen: null,
              filesSeenIncomplete: false,
            }
          : readProgressForHolder(holder, currentTime);

        // Recheck exact lock identity after reading reporter before publishing.
        const recheck = readJsonFile(holder.lockFile, { fs, maxBytes: maxLockBytes });
        if (recheck.status === "ok") {
          const recheckHolder = parseLockRecord(recheck.data, recheck.stat, {
            dir: holder.dir,
            lockFile: holder.lockFile,
            source: holder.source,
          });
          if (!recheckHolder) {
            runCache.delete(cacheKey);
            if (attempt < effectiveMaxReadRetries) return { kind: "retry" };
            return {
              kind: "done",
              snapshot: {
                observedAt: currentTime,
                available: false,
                unavailableReason: "lock-unsafe",
                queueTotal: 0,
                source: "none",
                items: [],
              },
            };
          }
          if (!sameLockIdentity(recheckHolder, holder)) {
            runCache.delete(cacheKey);
            return { kind: "retry" };
          }
          activeRunItem = makeBaseItem({
            key: hashKey("r", `${holder.pid}:${holder.startedAt}`),
            phase: prog.phase,
            agentId: holder.agentId,
            full: holder.full,
            source: holder.source,
          });
          activeRunItem.startedAt = holder.startedAt;
          activeRunItem.lastEventAt = prog.lastEventAt;
          activeRunItem.filesSeen = prog.filesSeen;
          activeRunItem.filesSeenIncomplete = prog.filesSeenIncomplete;
          activeRunMatchTarget = holder;
          if (prog.phase === "running") activeCacheKeys.add(cacheKey);
        } else if (recheck.status === "missing") {
          // Lock vanished while reading reporter: recheck result before deciding finished vs cleared.
          runCache.delete(cacheKey);
          const lastFile = holder.source === "legacy" ? paths.legacyLast : paths.last;
          const postLastRes = lastFile ? readJsonFile(lastFile, { fs, maxBytes: maxLastBytes }) : { status: "missing" };
          const postLast = postLastRes.status === "ok" ? parseLastRecord(postLastRes.data, { source: holder.source }) : null;
          if (sameRun(postLast, holder)) {
            matchedLast = postLast;
            activeRunItem = resultToItem(postLast);
            activeRunMatchTarget = postLast;
          }
          // Else: cancelled / vanished with no result -> observation cleared.
        } else {
          // Transient error or unsafe/corrupt lock recheck: fail closed, never publish unverified evidence.
          const reason = recheck.status === "error" ? "read-error" : "lock-unsafe";
          return {
            kind: "done",
            snapshot: {
              observedAt: currentTime,
              available: false,
              unavailableReason: reason,
              queueTotal: 0,
              source: "none",
              items: [],
            },
          };
        }
      } else {
        // Stale holder (dead, pid reused, or past SUITE_STALE_MS): do not attach reporter evidence.
        runCache.delete(cacheKey);
        activeRunItem = makeBaseItem({
          key: hashKey("r", `${holder.pid}:${holder.startedAt}`),
          phase: "stale",
          agentId: holder.agentId,
          full: holder.full,
          source: holder.source,
          reason: evaluation.reason,
        });
        activeRunItem.startedAt = holder.startedAt;
        activeRunMatchTarget = holder;
      }
    }

    // Evict cursors for runs that are no longer active.
    for (const k of runCache.keys()) {
      if (!activeCacheKeys.has(k)) runCache.delete(k);
    }

    // 5. Collapse live queue rows against active holder or missed-acquire result (causal time check).
    const liveIds = new Set(queueFold.live.map((e) => e.id));
    const collapsedIds = new Set();

    if (activeRunMatchTarget) {
      for (const entry of queueFold.live) {
        if (isCausalWaitMatch(entry, activeRunMatchTarget)) {
          collapsedIds.add(entry.id);
        }
      }
    }

    let missedAcquireResult = null;
    if (!activeRunItem && newestLast) {
      for (const entry of queueFold.live) {
        if (isCausalWaitMatch(entry, newestLast)) {
          collapsedIds.add(entry.id);
          missedAcquireResult = newestLast;
        }
      }
    }

    const remainingLive = queueFold.live.filter((e) => !collapsedIds.has(e.id));
    const queueTotal = remainingLive.length;

    const items = [];
    if (activeRunItem) items.push(activeRunItem);

    for (let i = 0; i < remainingLive.length; i++) {
      const e = remainingLive[i];
      const item = makeBaseItem({
        key: hashKey("w", e.id),
        phase: "waiting",
        agentId: cleanAgentId(e.agentId),
        full: null,
        source: "primary",
      });
      item.joinedAt = positiveNum(e.at);
      item.beatAt = positiveNum(e.beat);
      item.position = i + 1;
      item.total = queueTotal;
      items.push(item);
    }

    // Dead or beat-expired entries still present in queue.
    for (const e of queueFold.joined) {
      if (liveIds.has(e.id) || collapsedIds.has(e.id)) continue;
      const reason = !alive(e.pid) ? "waiter-dead" : "waiter-expired";
      const item = makeBaseItem({
        key: hashKey("w", e.id),
        phase: "stale",
        agentId: cleanAgentId(e.agentId),
        full: null,
        source: "primary",
        reason,
      });
      item.joinedAt = positiveNum(e.at);
      item.beatAt = positiveNum(e.beat);
      items.push(item);
    }

    // Recorded last result (if not already emitted as activeRunItem).
    if (!activeRunItem && (missedAcquireResult || newestLast)) {
      items.push(resultToItem(missedAcquireResult ?? newestLast));
    }

    const sources = new Set(items.map((it) => it.source));
    const source =
      sources.size === 0 ? "none" : sources.size === 2 ? "both" : [...sources][0];

    return {
      kind: "done",
      snapshot: {
        observedAt: currentTime,
        available: true,
        unavailableReason: null,
        queueTotal,
        source,
        items,
      },
    };
  }

  function readOnce(attempt = 0) {
    const currentTime = now();
    const raw = readRawSources(currentTime);
    if (raw.unavailable) return raw.unavailable;
    const primaryEval = evaluateHolder(raw.primaryHolder, currentTime);
    const legacyEval = evaluateHolder(raw.legacyHolder, currentTime);
    const step = finalizeSnapshot(currentTime, raw, primaryEval, legacyEval, attempt);
    if (step.kind === "retry") {
      if (attempt < effectiveMaxReadRetries) return readOnce(attempt + 1);
      return {
        observedAt: Math.max(currentTime, now()),
        available: false,
        unavailableReason: "read-error",
        queueTotal: 0,
        source: "none",
        items: [],
      };
    }
    return step.snapshot;
  }

  async function readOnceAsync(attempt = 0) {
    const startTime = now();
    const raw = readRawSources(startTime);
    if (raw.unavailable) return raw.unavailable;
    const [primaryRes, legacyRes] = await Promise.all([
      evaluateHolderAsync(raw.primaryHolder, startTime),
      evaluateHolderAsync(raw.legacyHolder, startTime),
    ]);

    const anyAwaited = primaryRes.awaited || legacyRes.awaited;
    let effectiveTime = startTime;
    let effectiveRaw = raw;
    let primaryEval = primaryRes.evaluation;
    let legacyEval = legacyRes.evaluation;

    if (anyAwaited) {
      effectiveTime = Math.max(startTime, now());
      const postRaw = readRawSources(effectiveTime);
      if (postRaw.unavailable) return postRaw.unavailable;

      const primarySame = sameLockIdentity(raw.primaryHolder, postRaw.primaryHolder);
      const legacySame = sameLockIdentity(raw.legacyHolder, postRaw.legacyHolder);

      if (!primarySame || !legacySame) {
        if (attempt < effectiveMaxReadRetries) {
          return readOnceAsync(attempt + 1);
        }
        if (!postRaw.primaryHolder && !postRaw.legacyHolder) {
          effectiveRaw = postRaw;
          primaryEval = null;
          legacyEval = null;
        } else {
          return {
            observedAt: effectiveTime,
            available: false,
            unavailableReason: "read-error",
            queueTotal: 0,
            source: "none",
            items: [],
          };
        }
      } else {
        effectiveRaw = postRaw;
      }
    }

    const step = finalizeSnapshot(effectiveTime, effectiveRaw, primaryEval, legacyEval, attempt);
    if (step.kind === "retry") {
      if (attempt < effectiveMaxReadRetries) return readOnceAsync(attempt + 1);
      return {
        observedAt: Math.max(effectiveTime, now()),
        available: false,
        unavailableReason: "read-error",
        queueTotal: 0,
        source: "none",
        items: [],
      };
    }
    return step.snapshot;
  }

  return {
    read: () => readOnce(0),
    readAsync: () => readOnceAsync(0),
    clearCache: () => {
      cacheGen++;
      runCache.clear();
      inspectCache.clear();
      inspectInFlight.clear();
    },
  };
}

/** One-shot read-only snapshot convenience wrapper. */
export function readSuiteProgress(options = {}) {
  return createSuiteProgressReader(options).read();
}
