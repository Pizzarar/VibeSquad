// Remove team (docs/PLAN_BUGS_BATCH1.md block 1): the opt-in "Also delete worktrees + branches" step.
// Only linked git worktrees are touched, never a main checkout. Nothing is forced: `git worktree remove`
// refuses a dirty worktree and `git branch -d` refuses an unmerged branch, and both come back as "kept"
// with git's reason so the dialog can say why.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, fstatSync, openSync, readSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, linkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolveManagedScratchRoot, resolveManagedWorktreeRoot } from "./scratch-paths.mjs";
export { resolveManagedScratchRoot, resolveManagedWorktreeRoot };
import { acquireWorktreeRunLock } from "../runner/lock.mjs";
import { runnerHome } from "./backend/runner-client.mjs";
import { isAutoArchivedAgent, isAutoArchivedWorker, listRunnerAgentsSync } from "./backend/runner-backend.mjs";
import { reflogHasOwnCommit } from "./git-reflog.mjs";
import { gitCommonDirOf } from "./stale-runtime.mjs";
import {
  DEPS_INCOMPLETE_MARKER,
  ensureMainNodeModules,
  installedLockMatches,
  MAIN_DEPS_CLONE_LOCK_TIMEOUT_MS,
  withMainDepsLock,
  withMainDepsLockAsync,
} from "./deps-sync.mjs";
import { LOCK_TIMEOUT } from "./file-lock.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { buildCacheEnv, resolveManagedCacheRoot } from "./build-caches.mjs";
import { killTrees } from "./proc-tree.mjs";
import { WIN_GIT_TIMEOUT_EXIT, WIN_GIT_TIMEOUT_SENTINEL } from "./win-git-runner.mjs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROTECTED_BRANCHES = new Set(["main", "master"]);
const WIN_GIT_RUNNER = fileURLToPath(new URL("./win-git-runner.mjs", import.meta.url));
const WIN_BACKSTOP_EXTRA_MS = 35_000; // exceeds proc-tree's 30s TASKKILL_CEILING_MS so the wrapper finishes taskkill /T
const WIN_CIM_TIMEOUT_MS = 20_000; // generous for cold-start CIM on a loaded box; only runs after the 35s backstop
const WIN_SPAWN_SKEW_MS = 5_000;
const WIN_GIT_CHILD_IMAGES = /^(?:git(?:-[a-z0-9._-]+)?|sh|bash|dash|cmd|node|taskkill|powershell|pwsh|python(?:\d+(?:\.\d+)*)?|ssh|gpg|gpg-agent)\.exe$/i;

/**
 * idea-1393: snapshot Win32_Process (pid, ppid, CreationDate epoch ms, image Name) using the full SystemRoot PowerShell path
 * so the backstop kill can verify image names and creation times before calling taskkill /T /F. Returns null on failure.
 */
export function readWin32ProcessTable(run = spawnSync, env = process.env) {
  const psExe = env?.SystemRoot
    ? join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  let r;
  try {
    r = run(
      psExe,
      [
        "-NoProfile",
        "-Command",
        'Get-CimInstance Win32_Process | ForEach-Object { $c = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }; "$($_.ProcessId) $($_.ParentProcessId) $c $($_.Name)" }',
      ],
      { encoding: "utf8", windowsHide: true, timeout: WIN_CIM_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return null;
  }
  if (!r || r.error || r.status !== 0) return null;
  const table = new Map();
  for (const line of String(r.stdout ?? "").split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const createdMs = Number(m[3]);
    const name = m[4].trim();
    if (pid < 2 || pid === ppid || pid === process.pid) continue;
    table.set(pid, { pid, ppid, createdMs, name });
  }
  return table;
}

/**
 * idea-1393: select verified PIDs to tree-kill after a win32 outer backstop timeout, guarding against PID reuse.
 * - Live roots are killed/walked only if their image name matches (node.exe / git.exe) and CreationDate is within
 *   [spawnAtMs - 5s, backstopAtMs + 5s]; a reused PID is skipped along with its children.
 * - Dead roots (normal for the killed wrapper and cmd\git.exe) are not passed to taskkill; their direct surviving children
 *   are adopted only if their image name is a known git/wrapper child and CreationDate is in the same window.
 * - Fails closed: if CIM failed (table === null), returns [] (never kills unverified PIDs); descendants with unknown
 *   CreationDate (<= 0) or predating the spawn window are also skipped.
 */
export function selectWin32BackstopTargets({
  wrapperPid,
  gitPid,
  spawnAtMs,
  backstopAtMs,
  wrapperImage = basename(process.execPath),
  table,
}) {
  if (!table) return [];
  const minCreated = spawnAtMs - WIN_SPAWN_SKEW_MS;
  const maxCreated = backstopAtMs + WIN_SPAWN_SKEW_MS;
  const inWindow = (ms) => Number.isFinite(ms) && ms > 0 && ms >= minCreated && ms <= maxCreated;
  const byParent = new Map();
  for (const rec of table.values()) {
    let kids = byParent.get(rec.ppid);
    if (!kids) { kids = []; byParent.set(rec.ppid, kids); }
    kids.push(rec);
  }
  const targets = new Set();
  const seen = new Set();
  const queue = [];
  const rootSpecs = [
    { pid: gitPid, expectedImage: "git.exe" },
    { pid: wrapperPid, expectedImage: wrapperImage },
  ];
  for (const { pid, expectedImage } of rootSpecs) {
    if (!Number.isInteger(pid) || pid < 2) continue;
    const live = table.get(pid);
    if (live) {
      if (live.name.toLowerCase() === expectedImage.toLowerCase() && inWindow(live.createdMs)) {
        if (!seen.has(pid)) { seen.add(pid); targets.add(pid); queue.push(pid); }
      }
      // Else: PID was reused by an unrelated or out-of-window process; do not kill it or walk its children.
      continue;
    }
    // Root already exited: adopt only direct children matching known git/wrapper child images created in the window.
    for (const child of byParent.get(pid) ?? []) {
      if (!WIN_GIT_CHILD_IMAGES.test(child.name) || !inWindow(child.createdMs)) continue;
      if (!seen.has(child.pid)) { seen.add(child.pid); targets.add(child.pid); queue.push(child.pid); }
    }
  }
  while (queue.length) {
    const cur = queue.shift();
    for (const child of byParent.get(cur) ?? []) {
      if (seen.has(child.pid)) continue;
      if (!Number.isFinite(child.createdMs) || child.createdMs <= 0 || child.createdMs < minCreated) continue;
      seen.add(child.pid);
      targets.add(child.pid);
      queue.push(child.pid);
    }
  }
  return [...targets];
}

/**
 * Run git. Options (R1 retention): `env` extra environment (e.g. GIT_INDEX_FILE), `input` stdin, `buffer` returns the raw
 * stdout Buffer (untrimmed, for blob bytes). `timeoutMs` lowers the default timeout (idea-1059: the sweep's per-step budget).
 */
export function defaultGit(
  args,
  cwd,
  {
    env,
    replaceEnv = false,
    input,
    buffer = false,
    timeoutMs,
    platform = process.platform,
    exec = execFileSync,
    kill = killTrees,
    readProcTable = readWin32ProcessTable,
    now = Date.now,
    warn = console.warn,
    readFile = readFileSync,
    unlink = unlinkSync,
    backstopExtraMs = WIN_BACKSTOP_EXTRA_MS,
  } = {},
) {
  const base = buffer || input !== undefined ? 300_000 : 30_000;
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.min(base, Math.ceil(timeoutMs))) : base;
  const opts = {
    cwd,
    ...(buffer ? {} : { encoding: "utf8" }), // no encoding = Buffer out; "buffer" would also be used to encode a string `input` (ERR_UNKNOWN_ENCODING)
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input }),
    ...(env ? { env: replaceEnv ? { ...env } : { ...process.env, ...env } } : {}),
    windowsHide: true,
    maxBuffer: buffer ? 2 ** 31 : 64 << 20, // not `2 << 30`: that overflows int32 to a negative (ERR_OUT_OF_RANGE)
  };
  if (platform === "win32") {
    // idea-1219: on win32 execFileSync's own timeout kills git.exe before taskkill /T can walk its tree, so hook / `!`
    // alias / filter children survive and hold the worktree dir open (EPERM on removal). Delegate the timeout to
    // win-git-runner.mjs, which runs taskkill /T /F /PID <git> while git is still alive; the outer timeout is a backstop.
    const marker = join(tmpdir(), `vs-git-to-${process.pid}-${randomUUID()}.flag`);
    const spawnAtMs = now();
    let out;
    try {
      out = exec(process.execPath, [WIN_GIT_RUNNER, String(timeout), marker, ...args], {
        ...opts,
        timeout: Math.max(1, timeout + backstopExtraMs),
      });
    } catch (e) {
      let markerText = "";
      try { markerText = String(readFile(marker, "utf8")).trim(); } catch {}
      const backstopTimedOut = e?.code === "ETIMEDOUT";
      // idea-1393: win-git-runner exits WIN_GIT_TIMEOUT_EXIT (253, never returned by git or timeout(1)'s 124) on its own
      // timeout and writes WIN_GIT_TIMEOUT_SENTINEL to stderr if the marker could not be written. Requiring the marker,
      // exit 253, or the sentinel (when signal-killed) prevents a real git hook exit 124 from being misread as ETIMEDOUT.
      const stderrText = String(e?.stderr ?? "");
      const wrapperTimedOut =
        markerText === "ETIMEDOUT" ||
        e?.status === WIN_GIT_TIMEOUT_EXIT ||
        (e?.status === null && stderrText.includes(WIN_GIT_TIMEOUT_SENTINEL));
      if (backstopTimedOut) {
        // idea-1393: execFileSync's outer backstop kills only the node wrapper (and cmd\git.exe may already have exited),
        // leaving mingw64\bin\git.exe and its hook/alias children alive. Verify image names + CreationDate against the
        // spawn window before tree-killing so a reused PID cannot hit an unrelated process tree. Fail closed if CIM fails.
        const m = /^pid:(\d+)$/.exec(markerText);
        const gitPid = m ? Number(m[1]) : null;
        const table = readProcTable();
        if (!table) {
          const skipped = [gitPid, e.pid].filter((p) => Number.isInteger(p) && p >= 2);
          warn(
            `[vibesquad] win32 git backstop timed out; process table unavailable (CIM read failed), skipping unverified tree-kill for pid(s) ${skipped.length ? skipped.join(",") : "none"}`,
          );
        } else {
          const pids = selectWin32BackstopTargets({
            wrapperPid: e.pid,
            gitPid,
            spawnAtMs,
            backstopAtMs: now(),
            table,
          });
          if (pids.length) kill(pids, { sync: true, platform });
        }
      }
      if (wrapperTimedOut) {
        e.code = "ETIMEDOUT";
        e.killed = true;
      }
      throw e;
    } finally {
      try { unlink(marker); } catch {}
    }
    return buffer ? out : out.trim();
  }
  // idea-1210: off win32 git leads its own session/process group (`detached`), and once execFileSync's timeout fires we
  // SIGKILL that group via proc-tree (the group id survives git's death while any member lives).
  let out;
  try {
    out = exec("git", args, { ...opts, detached: true, timeout });
  } catch (e) {
    if (e?.code === "ETIMEDOUT" && Number.isInteger(e.pid)) kill([e.pid], { sync: true, platform });
    throw e;
  }
  return buffer ? out : out.trim();
}

/**
 * Async variant of `defaultGit` using `spawn` so server paths (e.g. `createManagedWorktreeAsync`, `linkNodeModulesAsync`)
 * never block the event loop on git subprocesses. Preserves `defaultGit`'s timeout, process-group/tree-kill, win32
 * `win-git-runner` backstop, `buffer`, `input`, `env`, and `replaceEnv` semantics.
 */
export function defaultGitAsync(
  args,
  cwd,
  {
    env,
    replaceEnv = false,
    input,
    buffer = false,
    timeoutMs,
    platform = process.platform,
    spawnImpl = spawn,
    kill = killTrees,
    readProcTable = readWin32ProcessTable,
    now = Date.now,
    warn = console.warn,
    readFile = readFileSync,
    unlink = unlinkSync,
    backstopExtraMs = WIN_BACKSTOP_EXTRA_MS,
  } = {},
) {
  const base = buffer || input !== undefined ? 300_000 : 30_000;
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(1, Math.min(base, Math.ceil(timeoutMs))) : base;
  const maxBuffer = buffer ? 2 ** 31 : 64 << 20;
  const spawnOpts = {
    cwd,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    ...(env ? { env: replaceEnv ? { ...env } : { ...process.env, ...env } } : {}),
    windowsHide: true,
  };
  const isWin = platform === "win32";
  const marker = isWin ? join(tmpdir(), `vs-git-to-${process.pid}-${randomUUID()}.flag`) : "";
  const cmd = isWin ? process.execPath : "git";
  const cmdArgs = isWin ? [WIN_GIT_RUNNER, String(timeout), marker, ...args] : args;
  const timerMs = isWin ? Math.max(1, timeout + backstopExtraMs) : timeout;
  const spawnAtMs = now();

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timedOut = false;
    let maxBufferErr = null;
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let timer = null;

    const cleanupMarker = () => {
      if (marker) { try { unlink(marker); } catch {} }
    };
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanupMarker();
      if (err) rejectPromise(err);
      else resolvePromise(val);
    };

    let child;
    try {
      child = spawnImpl(cmd, cmdArgs, isWin ? spawnOpts : { ...spawnOpts, detached: true });
    } catch (err) {
      finish(err);
      return;
    }

    const collect = (chunks, isOut) => (chunk) => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (isOut) outLen += b.length;
      else errLen += b.length;
      if ((isOut ? outLen : errLen) > maxBuffer) {
        if (!maxBufferErr) {
          maxBufferErr = Object.assign(new Error(`${isOut ? "stdout" : "stderr"} maxBuffer length exceeded`), {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            pid: child.pid,
          });
          if (Number.isInteger(child.pid)) kill([child.pid], { sync: false, platform });
          finish(maxBufferErr);
        }
        return;
      }
      chunks.push(b);
    };

    child.stdout?.on("data", collect(outChunks, true));
    child.stderr?.on("data", collect(errChunks, false));

    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => {}); // child may exit before consuming all stdin
      child.stdin.end(input);
    }

    timer = setTimeout(() => {
      timedOut = true;
      if (isWin) {
        // Same verified CIM backstop as defaultGit (idea-1393), without blocking the event loop on taskkill.
        let markerText = "";
        try { markerText = String(readFile(marker, "utf8")).trim(); } catch {}
        const m = /^pid:(\d+)$/.exec(markerText);
        const gitPid = m ? Number(m[1]) : null;
        const table = readProcTable();
        if (!table) {
          const skipped = [gitPid, child.pid].filter((p) => Number.isInteger(p) && p >= 2);
          warn(
            `[vibesquad] win32 git backstop timed out; process table unavailable (CIM read failed), skipping unverified tree-kill for pid(s) ${skipped.length ? skipped.join(",") : "none"}`,
          );
        } else {
          const pids = selectWin32BackstopTargets({
            wrapperPid: child.pid,
            gitPid,
            spawnAtMs,
            backstopAtMs: now(),
            table,
          });
          if (pids.length) kill(pids, { sync: false, platform });
        }
      } else if (Number.isInteger(child.pid)) {
        kill([child.pid], { sync: false, platform });
      }
      const stdoutBuf = Buffer.concat(outChunks);
      const stderrBuf = Buffer.concat(errChunks);
      const err = new Error(`git ${args.join(" ")} timed out after ${timeout}ms`);
      err.code = "ETIMEDOUT";
      err.killed = true;
      err.status = null;
      err.signal = null;
      err.stdout = buffer ? stdoutBuf : stdoutBuf.toString("utf8");
      err.stderr = buffer ? stderrBuf : stderrBuf.toString("utf8");
      err.pid = child.pid;
      finish(err);
    }, timerMs);

    child.on("error", (err) => {
      if (err && child.pid !== undefined && err.pid === undefined) err.pid = child.pid;
      finish(err);
    });

    child.on("close", (code, signal) => {
      if (maxBufferErr) {
        finish(maxBufferErr);
        return;
      }
      const stdoutBuf = Buffer.concat(outChunks);
      const stderrBuf = Buffer.concat(errChunks);
      const stdout = buffer ? stdoutBuf : stdoutBuf.toString("utf8");
      const stderr = buffer ? stderrBuf : stderrBuf.toString("utf8");
      if (code === 0 && !signal && !timedOut) {
        finish(null, buffer ? stdout : stdout.trim());
        return;
      }
      let markerText = "";
      if (isWin && marker) {
        try { markerText = String(readFile(marker, "utf8")).trim(); } catch {}
      }
      const stderrText = buffer ? stderrBuf.toString("utf8") : stderr;
      const wrapperTimedOut = isWin && (
        markerText === "ETIMEDOUT" ||
        code === WIN_GIT_TIMEOUT_EXIT ||
        (code === null && stderrText.includes(WIN_GIT_TIMEOUT_SENTINEL))
      );
      const err = new Error(
        `Command failed: git ${args.join(" ")}${stderrText.trim() ? `\n${stderrText.trim()}` : ""}`,
      );
      err.status = code;
      err.signal = signal;
      err.stdout = stdout;
      err.stderr = stderr;
      err.pid = child.pid;
      if (timedOut || wrapperTimedOut) {
        err.code = "ETIMEDOUT";
        err.killed = true;
      }
      finish(err);
    });
  });
}

const toAsyncGit = (git) => (git === defaultGit ? defaultGitAsync : async (args, cwd, opts) => git(args, cwd, opts));

function runGitStepsSync(gen, git) {
  let step = gen.next();
  while (!step.done) {
    const { args, cwd, opts, safe } = step.value;
    let ok = false;
    let val;
    try {
      val = git(args, cwd, opts);
      ok = true;
    } catch (err) {
      if (!safe) {
        step = gen.throw(err);
        continue;
      }
      val = null;
    }
    step = gen.next(safe && ok ? String(val ?? "") : val);
  }
  return step.value;
}

async function runGitStepsAsync(gen, gitAsync) {
  let step = gen.next();
  while (!step.done) {
    const { args, cwd, opts, safe } = step.value;
    let ok = false;
    let val;
    try {
      val = await gitAsync(args, cwd, opts);
      ok = true;
    } catch (err) {
      if (!safe) {
        step = gen.throw(err);
        continue;
      }
      val = null;
    }
    step = gen.next(safe && ok ? String(val ?? "") : val);
  }
  return step.value;
}

// idea-249 L1: git's stderr quotes host paths ('C:\\...\\wt' contains modified files) and execFileSync's message is the
// whole command line: the full text goes to the server log, the reason keeps git's first stderr line with paths masked.
export const QUOTED_HOST_PATH = /'(?:[A-Za-z]:[\\/]|\/|\\\\)[^']*'/g;
const gitError = (e) => {
  const first = String(e?.stderr ?? "").trim().split(/\r?\n/)[0];
  console.warn(`[vibesquad] git failed: ${String(e?.stderr || e?.message || e).trim()}`);
  return first ? first.replace(QUOTED_HOST_PATH, "'<path>'") : `git failed${Number.isInteger(e?.status) ? ` (exit ${e.status})` : ""}; see the server log`;
};

const tryGit = (git, args, cwd, opts) => {
  try {
    return String(git(args, cwd, opts) ?? "");
  } catch {
    return null;
  }
};

/**
 * Remove each worktree and its branch. `items` are { path, branch? } from the confirm dialog.
 * Returns one result per item: { path, branch, worktree: "removed" | "kept" | "missing", branchResult, reason? }.
 */
export function removeTeamWorktrees(items, { git = defaultGit, exists = existsSync, lstat, env = process.env } = {}) {
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const path = String(raw?.path ?? "").trim();
    let branch = String(raw?.branch ?? "").trim();
    const r = { path, branch: branch || null, worktree: "kept", branchResult: "kept" };
    out.push(r);
    if (!path || !isAbsolute(path)) {
      r.reason = "not an absolute path";
      continue;
    }
    if (!exists(path)) {
      r.worktree = "missing";
      r.reason = "folder already gone";
      continue;
    }
    let gitDir, commonDir;
    try {
      gitDir = resolve(path, git(["rev-parse", "--git-dir"], path));
      commonDir = resolve(path, git(["rev-parse", "--git-common-dir"], path));
    } catch (e) {
      r.reason = `not a git worktree (${gitError(e)})`;
      continue;
    }
    if (gitDir.toLowerCase() === commonDir.toLowerCase()) {
      r.reason = "main checkout, not a worktree";
      continue;
    }
    const repoRoot = dirname(commonDir);
    if (!branch) {
      try {
        const head = git(["rev-parse", "--abbrev-ref", "HEAD"], path);
        if (head && head !== "HEAD") branch = head;
      } catch {}
      r.branch = branch || null;
    }
    const guard = lockUnusedWorktree(path, { env, explainArchiveHold: true });
    if (guard.reason) {
      r.reason = guard.reason;
      continue;
    }
    try {
      guard.release.beat?.(false);
      // Detach dependency junctions before git can recurse into the main checkout's real dependencies.
      try {
        detachDependencyLinks(path, lstat ? { lstat } : {}); // `lstat`: test seam only
      } catch (e) {
        r.reason = `dependency link not detached (${e?.code ?? "error"})`;
        continue;
      }
      guard.release.beat?.(false);
      git(["worktree", "remove", path], repoRoot);
      r.worktree = "removed";
    } catch (e) {
      r.reason = gitError(e);
      continue;
    } finally {
      guard.release();
    }
    if (!branch) {
      r.branchResult = "none";
    } else if (PROTECTED_BRANCHES.has(branch.toLowerCase())) {
      r.branchResult = "kept";
      r.reason = `${branch} is never deleted`;
    } else {
      try {
        git(["branch", "-d", branch], repoRoot);
        r.branchResult = "deleted";
      } catch (e) {
        r.reason = gitError(e);
      }
    }
  }
  return out;
}

/**
 * A path segment safe to use as a folder name: strips trailing slashes and a trailing `.git`,
 * then keeps only `[A-Za-z0-9._-]` (runs of anything else collapse to a single `-`).
 */
function safeSlug(value) {
  let s = String(value ?? "");
  s = s.replace(/[\\/]+$/, "");
  s = s.replace(/\.git$/i, "");
  s = s.replace(/[^A-Za-z0-9._-]+/g, "-");
  s = s.replace(/^-+/, "").replace(/-+$/, "");
  return s;
}

/**
 * The managed sanctuary path for a repo + branch/unit, e.g.
 * `%LOCALAPPDATA%\VibeSquad\worktrees\main-project\bug-chaser-unit-1`.
 */
export function resolveManagedWorktreePath(repoRootOrName, branchOrUnit, env = process.env) {
  const repoName = safeSlug(basename(String(repoRootOrName)));
  const unitSlug = safeSlug(String(branchOrUnit));
  return resolve(resolveManagedWorktreeRoot(env), repoName, unitSlug);
}

/** Bounded timeout for `git fetch origin` in `vs worktree create` (idea-1376). */
export const WORKTREE_CREATE_FETCH_TIMEOUT_MS = 30_000;

const defaultStderrWarn = (line) => {
  process.stderr.write(`${String(line).replace(/[\r\n]+/g, " ").trim()}\n`);
};

const shortCommit = (sha) => (sha ? String(sha).trim().slice(0, 8) : "none");

/**
 * idea-1376: resolve the base ref for a new managed worktree when `--base` was not passed.
 * - When remote `origin` exists, runs a bounded `git fetch --quiet --no-tags origin` via `git` (`defaultGit`: 30s bound,
 *   win32 `win-git-runner` tree kill, POSIX detached process-group kill, `GIT_TERMINAL_PROMPT=0`) and returns
 *   `origin/<default>`. Never touches the main checkout's working tree or local default branch.
 * - When `git fetch origin` fails (offline / timeout), falls back to the local default branch and emits a single-line
 *   warning naming both shas (`local <branch>` and cached `origin/<branch>`).
 * - When no `origin` remote exists, uses the local default branch (`origin/HEAD` target -> checked-out branch -> `master`
 *   -> `main` -> `HEAD`, preserving idea-332) with no warning.
 */
function* resolveWorktreeBaseSteps(
  repoRoot,
  { warn = defaultStderrWarn, fetchTimeoutMs = WORKTREE_CREATE_FETCH_TIMEOUT_MS, fetch = true } = {},
) {
  function* commitOf(ref) {
    return (yield { args: ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd: repoRoot, safe: true })?.trim() || null;
  }
  const hasOrigin = (yield { args: ["remote", "get-url", "origin"], cwd: repoRoot, safe: true }) !== null;

  let fetchErr = null;
  let fetched = false;
  if (hasOrigin && fetch) {
    try {
      yield {
        args: ["fetch", "--quiet", "--no-tags", "origin"],
        cwd: repoRoot,
        opts: { timeoutMs: fetchTimeoutMs, env: { GIT_TERMINAL_PROMPT: "0" } },
      };
      fetched = true;
    } catch (e) {
      fetchErr = e;
    }
  }

  // Default branch name (idea-332 + idea-1376):
  // 1. refs/remotes/origin/HEAD symbolic target (set by `git clone` / `git remote set-head`) unless stale (idea-2001, below),
  // 2. when origin exists: main checkout's current branch if it exists on origin, else master/main on origin,
  // 3. main checkout's current local branch (idea-332: e.g. `dev` beats a stray `master`),
  // 4. local `master` / `main`, else null (`HEAD`).
  const symOrigin = (yield { args: ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], cwd: repoRoot, safe: true })?.trim() ?? "";
  const originHeadName = symOrigin.startsWith("origin/") ? symOrigin.slice("origin/".length) : "";
  const curBranch = (yield { args: ["symbolic-ref", "--quiet", "--short", "HEAD"], cwd: repoRoot, safe: true })?.trim() ?? "";

  // idea-2001/2037/2321: a stale origin/HEAD (Back-Room-Games: origin/HEAD -> origin/tui-b7f, diverged from the real `main`,
  // which lives on a second remote `local` and has no origin counterpart) must not beat the main checkout's own
  // branch. Skip origin/HEAD only when the checked-out branch is not on origin AND is plausibly the real default:
  // it is named main/master, or it is another remote's HEAD target. A feature branch checked out over an
  // origin default of `dev` (even if also pushed to a fork remote) therefore never hijacks the default.
  const headTargetSha = originHeadName ? (yield* commitOf(`refs/remotes/origin/${originHeadName}`)) || (yield* commitOf(`refs/heads/${originHeadName}`)) : null;
  function* onOtherRemoteDefault(name) {
    return ((yield { args: ["for-each-ref", "--format=%(refname)%09%(symref)", "refs/remotes/*/HEAD"], cwd: repoRoot, safe: true }) ?? "")
      .split(/\r?\n/)
      .some((line) => {
        const [ref, sym] = line.trim().split("\t");
        if (!ref || ref === "refs/remotes/origin/HEAD" || !sym) return false;
        const remote = ref.slice("refs/remotes/".length, -"/HEAD".length);
        return !!remote && sym === `refs/remotes/${remote}/${name}`;
      });
  }
  const originHeadStale =
    !!headTargetSha &&
    !!curBranch &&
    curBranch !== originHeadName &&
    !!(yield* commitOf(`refs/heads/${curBranch}`)) &&
    !(yield* commitOf(`refs/remotes/origin/${curBranch}`)) &&
    (curBranch === "main" || curBranch === "master" || (yield* onOtherRemoteDefault(curBranch)));

  let defaultBranch = null;
  if (headTargetSha && !originHeadStale) {
    defaultBranch = originHeadName;
  } else if (hasOrigin && curBranch && (yield* commitOf(`refs/remotes/origin/${curBranch}`))) {
    defaultBranch = curBranch;
  } else if (hasOrigin) {
    for (const b of ["master", "main"]) {
      if (yield* commitOf(`refs/remotes/origin/${b}`)) {
        defaultBranch = b;
        break;
      }
    }
  }
  if (!defaultBranch) {
    if (curBranch && (yield* commitOf(`refs/heads/${curBranch}`))) {
      defaultBranch = curBranch;
    } else {
      for (const b of ["master", "main"]) {
        if (yield* commitOf(`refs/heads/${b}`)) {
          defaultBranch = b;
          break;
        }
      }
    }
  }

  const localSha = defaultBranch ? (yield* commitOf(`refs/heads/${defaultBranch}`)) : (yield* commitOf("HEAD"));
  const originSha = defaultBranch ? (yield* commitOf(`refs/remotes/origin/${defaultBranch}`)) : null;

const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s'@]+@/gi;

  if (hasOrigin && fetchErr) {
    const firstErr = String(fetchErr?.stderr ?? fetchErr?.message ?? "offline")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    const why = firstErr ? firstErr.replace(URL_USERINFO, "$1<redacted>@").replace(QUOTED_HOST_PATH, "'<path>'") : "offline";
    const localLabel = defaultBranch || "HEAD";
    const originLabel = defaultBranch ? `origin/${defaultBranch}` : "origin/HEAD";
    const line = `Warning: git fetch origin failed (${why}); falling back to local ${localLabel} (${shortCommit(localSha)}; ${originLabel} is ${shortCommit(originSha)})`
      .replace(/[\r\n]+/g, " ")
      .trim();
    warn?.(line);
    const fallbackRef = defaultBranch && localSha ? defaultBranch : defaultBranch && originSha ? `origin/${defaultBranch}` : "HEAD";
    return { baseRef: fallbackRef, defaultBranch, fetched: false, localSha, originSha };
  }

  if (hasOrigin && defaultBranch && originSha) {
    return { baseRef: `origin/${defaultBranch}`, defaultBranch, fetched, localSha, originSha };
  }

  if (defaultBranch && localSha) {
    return { baseRef: defaultBranch, defaultBranch, fetched, localSha, originSha };
  }

  return { baseRef: "HEAD", defaultBranch, fetched, localSha, originSha };
}

export function resolveWorktreeBase(
  repoRoot,
  { git = defaultGit, warn = defaultStderrWarn, fetchTimeoutMs = WORKTREE_CREATE_FETCH_TIMEOUT_MS, fetch = true } = {},
) {
  return runGitStepsSync(resolveWorktreeBaseSteps(repoRoot, { warn, fetchTimeoutMs, fetch }), git);
}

function resolveWorktreeBaseAsync(
  repoRoot,
  { git = defaultGit, warn = defaultStderrWarn, fetchTimeoutMs = WORKTREE_CREATE_FETCH_TIMEOUT_MS, fetch = true } = {},
) {
  return runGitStepsAsync(resolveWorktreeBaseSteps(repoRoot, { warn, fetchTimeoutMs, fetch }), toAsyncGit(git));
}

// idea-3483, idea-3526: root-scoped non-cone sparse excludes for heavy committed review/media directories.
// Leading `/` anchors every rule to the repo root so public/, src-tauri/icons/, docs/guide/, docs/art/,
// docs/lanes/, test/ fixtures, and nested paths like assets/docs/shots/ always stay on disk.
export const SPARSE_EXCLUDE_PATTERNS = Object.freeze([
  "/docs/shots/**",
  "/docs/ux-*/**",
  "/artifacts/**",
  "/scratch/**",
]);
export const SPARSE_WIDEN_HINT =
  "sparse worktree (review/media dirs omitted: /docs/shots, /docs/ux-*, /artifacts, /scratch); widen with `git sparse-checkout disable`, or create with --full";

const SPARSE_EXCLUDE_DIR_RE = /^(?:artifacts|scratch|docs\/shots|docs\/ux-.+)$/;

/** True when `ref` has at least one tracked directory matched by SPARSE_EXCLUDE_PATTERNS. */
function* hasSparseExcludeDirsSteps(repoRoot, ref) {
  const out = yield { args: ["ls-tree", "-d", "--name-only", ref, "--", "artifacts", "scratch", "docs/"], cwd: repoRoot, safe: true };
  if (!out) return false;
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => SPARSE_EXCLUDE_DIR_RE.test(line));
}

function* applySparseSteps(dest, repoRoot) {
  // Ensure per-worktree config is enabled before writing sparse settings so core.sparseCheckout never leaks to main.
  if ((yield { args: ["config", "--local", "--get", "extensions.worktreeConfig"], cwd: repoRoot, safe: true })?.trim() !== "true") {
    yield { args: ["config", "--local", "extensions.worktreeConfig", "true"], cwd: repoRoot };
  }
  const patterns = ["/*", ...SPARSE_EXCLUDE_PATTERNS.map((p) => `!${p}`)].join("\n") + "\n";
  yield { args: ["sparse-checkout", "set", "--no-cone", "--stdin"], cwd: dest, opts: { input: patterns } };
  if ((yield { args: ["config", "--worktree", "--get", "core.sparseCheckout"], cwd: dest, safe: true })?.trim() !== "true") {
    throw new Error("core.sparseCheckout was not enabled in worktree config");
  }
  yield { args: ["checkout", "--force", "HEAD"], cwd: dest };
}

function needsNodeModulesRetry(repoRoot, dest) {
  if (isPnpmRepo(dest)) return false;
  const src = resolve(repoRoot, "node_modules");
  const dst = resolve(dest, "node_modules");
  try {
    if (!statSync(src).isDirectory()) return false;
  } catch {
    return false;
  }
  try {
    lstatSync(dst);
    return false;
  } catch {
    return true;
  }
}

function* isSameManagedWorktreeSteps(repoRoot, dest, cleanBranch) {
  if (!existsSync(dest)) return false;
  try {
    const top = (yield { args: ["rev-parse", "--show-toplevel"], cwd: dest, safe: true })?.trim();
    const normTop = top && normPath(resolve(dest, top));
    const normDest = normPath(dest);
    if (!normTop || !normDest || normTop !== normDest) return false;
    const wtCommon = (yield { args: ["rev-parse", "--git-common-dir"], cwd: dest, safe: true })?.trim();
    const repoCommon = (yield { args: ["rev-parse", "--git-common-dir"], cwd: repoRoot, safe: true })?.trim();
    const normWtCommon = wtCommon && normPath(resolve(dest, wtCommon));
    const normRepoCommon = repoCommon && normPath(resolve(repoRoot, repoCommon));
    if (!normWtCommon || !normRepoCommon || normWtCommon !== normRepoCommon) return false;
    return (yield { args: ["branch", "--show-current"], cwd: dest, safe: true })?.trim() === cleanBranch;
  } catch {
    return false;
  }
}

function nodeModulesRetryNote(cleanBranch, status) {
  if (status === "incomplete") {
    return `main node_modules is mid-sync (${DEPS_INCOMPLETE_MARKER}); rerun \`vs worktree create ${cleanBranch}\` after sync finishes or run \`npm ci\` in the worktree`;
  }
  if (status === "lock-timeout") {
    return `timed out waiting for main node_modules dependency lock; rerun \`vs worktree create ${cleanBranch}\` or run \`npm ci\` in the worktree`;
  }
  return undefined;
}

function* prepareManagedWorktreeCheckoutSteps(
  repoRoot,
  branch,
  { baseRef, full = false, orphan = false, env = process.env, warn = defaultStderrWarn, fetchTimeoutMs = WORKTREE_CREATE_FETCH_TIMEOUT_MS } = {},
) {
  const cleanBranch = String(branch ?? "").trim();
  if (!cleanBranch || cleanBranch.startsWith("-")) {
    throw new Error(`invalid worktree branch: ${JSON.stringify(branch)}`);
  }
  const hasExplicitBase = baseRef !== undefined && baseRef !== null;
  const explicitBase = hasExplicitBase ? String(baseRef).trim() : null;
  if (hasExplicitBase && (!explicitBase || explicitBase.startsWith("-"))) {
    throw new Error(`invalid worktree baseRef: ${JSON.stringify(baseRef)}`);
  }
  if (orphan && hasExplicitBase) {
    throw new Error("worktree create: cannot pass both --orphan and a base ref");
  }
  let explicitBaseCommit = null;
  if (explicitBase) {
    explicitBaseCommit = (yield { args: ["rev-parse", "--verify", "--quiet", `${explicitBase}^{commit}`], cwd: repoRoot, safe: true })?.trim() || null;
    if (!explicitBaseCommit) {
      const unborn = !(yield { args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], cwd: repoRoot, safe: true })?.trim();
      const hint = unborn ? " (repository has no commits yet; omit baseRef or pass --orphan to create an orphan worktree)" : "";
      throw new Error(`worktree baseRef not found: ${JSON.stringify(explicitBase)}${hint}`);
    }
  }
  const dest = resolveManagedWorktreePath(repoRoot, cleanBranch, env);
  const existingTip = (yield { args: ["rev-parse", "--verify", "--quiet", `refs/heads/${cleanBranch}^{commit}`], cwd: repoRoot, safe: true })?.trim() || null;
  let useSparse = false;
  let reused = false;
  let sparse = false;
  let useOrphan = false;
  if (existingTip) {
    if (orphan) {
      throw new Error(
        `worktree branch ${JSON.stringify(cleanBranch)} already exists at ${existingTip.slice(0, 8)}; --orphan requires a new branch name`,
      );
    }
    if (explicitBaseCommit && existingTip !== explicitBaseCommit) {
      throw new Error(
        `worktree branch ${JSON.stringify(cleanBranch)} already exists at ${existingTip.slice(0, 8)}, which differs from baseRef ${JSON.stringify(explicitBase)} (${explicitBaseCommit.slice(0, 8)}); omit baseRef to check out the existing branch as-is`,
      );
    }
    // Solid245 L5: if this exact managed worktree is already checked out on cleanBranch AND is missing
    // node_modules while main has one (e.g. after an incomplete or lock-timeout clone), reuse it to retry the clone.
    if ((yield* isSameManagedWorktreeSteps(repoRoot, dest, cleanBranch)) && needsNodeModulesRetry(repoRoot, dest)) {
      reused = true;
      sparse = (yield { args: ["config", "--worktree", "--get", "core.sparseCheckout"], cwd: dest, safe: true })?.trim() === "true";
    } else {
      useSparse = !full && (yield* hasSparseExcludeDirsSteps(repoRoot, existingTip));
      mkdirSync(dirname(dest), { recursive: true });
      yield { args: ["worktree", "add", ...(useSparse ? ["--no-checkout"] : []), dest, cleanBranch], cwd: repoRoot };
    }
  } else if (orphan) {
    useOrphan = true;
    mkdirSync(dirname(dest), { recursive: true });
    try {
      yield { args: ["worktree", "add", "--orphan", "-b", cleanBranch, dest], cwd: repoRoot };
    } catch (e) {
      const msg = String(e?.stderr ?? e?.message ?? e);
      if (/unknown option.*orphan/i.test(msg)) {
        throw new Error("worktree create --orphan requires git >= 2.42 (or create an initial commit on the repository first)");
      }
      throw e;
    }
  } else {
    const resolvedBase = explicitBase || (yield* resolveWorktreeBaseSteps(repoRoot, { warn, fetchTimeoutMs })).baseRef;
    const baseCommit = explicitBaseCommit || (yield { args: ["rev-parse", "--verify", "--quiet", `${resolvedBase}^{commit}`], cwd: repoRoot, safe: true })?.trim() || null;
    if (!baseCommit) {
      const unborn = !(yield { args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], cwd: repoRoot, safe: true })?.trim();
      if (!unborn) {
        throw new Error(`worktree baseRef not found: ${JSON.stringify(resolvedBase)}`);
      }
      // idea-561: unborn repo / empty origin has no commit to branch from; create an orphan worktree cleanly.
      useOrphan = true;
      warn?.(`worktree ${cleanBranch}: repository has no commits yet (unborn ${resolvedBase}); creating orphan worktree`);
      mkdirSync(dirname(dest), { recursive: true });
      try {
        yield { args: ["worktree", "add", "--orphan", "-b", cleanBranch, dest], cwd: repoRoot };
      } catch (e) {
        const msg = String(e?.stderr ?? e?.message ?? e);
        if (/unknown option.*orphan/i.test(msg)) {
          throw new Error(`worktree ${cleanBranch}: repository has no commits yet and git does not support \`git worktree add --orphan\` (requires git >= 2.42 or an initial commit)`);
        }
        throw e;
      }
    } else {
      useSparse = !full && (yield* hasSparseExcludeDirsSteps(repoRoot, resolvedBase));
      mkdirSync(dirname(dest), { recursive: true });
      yield { args: ["worktree", "add", "--no-track", ...(useSparse ? ["--no-checkout"] : []), "-b", cleanBranch, dest, resolvedBase], cwd: repoRoot };
    }
  }
  if (useSparse) {
    try {
      yield* applySparseSteps(dest, repoRoot);
      sparse = true;
    } catch (e) {
      // Fall back to a full checkout rather than leaving an empty tree; never unset core.sparseCheckout without --worktree.
      warn?.(`worktree ${cleanBranch}: sparse checkout failed (${String(e?.message ?? e).split(/\r?\n/)[0]}); using full checkout`);
      try {
        try { yield { args: ["sparse-checkout", "disable"], cwd: dest }; } catch {}
        if ((yield { args: ["config", "--worktree", "--get", "core.sparseCheckout"], cwd: dest, safe: true })?.trim() === "true") {
          try { yield { args: ["config", "--worktree", "--unset", "core.sparseCheckout"], cwd: dest }; } catch {}
          if ((yield { args: ["config", "--worktree", "--get", "core.sparseCheckout"], cwd: dest, safe: true })?.trim() === "true") {
            throw new Error("core.sparseCheckout still true in worktree config after disable");
          }
        }
        yield { args: ["checkout", "--force", "HEAD"], cwd: dest };
      } catch (e2) {
        // Never leave a registered worktree with an empty or still-sparse index.
        let removed = true;
        try { yield { args: ["worktree", "remove", "--force", dest], cwd: repoRoot }; } catch { removed = false; }
        let branchNote = "";
        if (!existingTip) {
          try { yield { args: ["branch", "-D", cleanBranch], cwd: repoRoot }; } catch { branchNote = `; new branch ${cleanBranch} could not be deleted`; }
        }
        throw new Error(`worktree ${cleanBranch}: checkout failed after sparse fallback (${String(e2?.message ?? e2).split(/\r?\n/)[0]}); ${removed ? "worktree registration removed" : `worktree remove FAILED, ${dest} is still registered (git worktree remove --force)`}${branchNote}, retry with --full`);
      }
    }
  }
  return { cleanBranch, dest, sparse, reused, orphan: useOrphan };
}

function prepareManagedWorktreeCheckout(
  repoRoot,
  branch,
  { baseRef, full = false, orphan = false, git = defaultGit, env = process.env, warn = defaultStderrWarn, fetchTimeoutMs = WORKTREE_CREATE_FETCH_TIMEOUT_MS } = {},
) {
  return runGitStepsSync(prepareManagedWorktreeCheckoutSteps(repoRoot, branch, { baseRef, full, orphan, env, warn, fetchTimeoutMs }), git);
}

function prepareManagedWorktreeCheckoutAsync(
  repoRoot,
  branch,
  { baseRef, full = false, orphan = false, git = defaultGit, env = process.env, warn = defaultStderrWarn, fetchTimeoutMs = WORKTREE_CREATE_FETCH_TIMEOUT_MS } = {},
) {
  return runGitStepsAsync(prepareManagedWorktreeCheckoutSteps(repoRoot, branch, { baseRef, full, orphan, env, warn, fetchTimeoutMs }), toAsyncGit(git));
}

function finalizeManagedWorktree(repoRoot, { cleanBranch, dest, sparse, reused, orphan = false }, { git, nodeModules, nodeModulesNote }) {
  const retryNote = nodeModulesNote ?? nodeModulesRetryNote(cleanBranch, nodeModules);
  let venv = "none";
  try {
    venv = linkVenv(repoRoot, dest, git);
  } catch {
    // best-effort: a worker can still build its own venv
  }
  return {
    path: dest,
    branch: cleanBranch,
    repoRoot: resolve(repoRoot),
    sparse,
    ...(orphan ? { orphan: true } : {}),
    ...(reused ? { reused: true } : {}),
    ...(sparse ? { sparseNote: SPARSE_WIDEN_HINT } : {}),
    nodeModules,
    ...(retryNote ? { nodeModulesNote: retryNote } : {}),
    venv,
  };
}

function setupPnpmForWorktree(cleanBranch, dest, { env, warn, pnpmInstall }) {
  // idea-1801: a root node_modules junction breaks pnpm (-r refuses, vite cannot resolve per-package deps): real install instead.
  let nodeModules;
  let nodeModulesNote;
  try {
    const r = pnpmInstall({ cwd: dest, env: { ...env, ...buildCacheEnv(env, { cwd: dest }) }, logPath: pnpmInstallLogPath(dest, env) });
    nodeModules = r?.started ? "pnpm-installing" : "pnpm-manual";
    nodeModulesNote = r?.note;
  } catch (e) {
    nodeModules = "pnpm-manual";
    nodeModulesNote = `pnpm install not started (${e?.message ?? e}): run \`pnpm install --frozen-lockfile --prefer-offline\` in the worktree`;
  }
  if (nodeModulesNote) warn(`worktree ${cleanBranch}: ${nodeModulesNote}`);
  return { nodeModules, nodeModulesNote };
}

/**
 * Create a managed worktree for `repoRoot` on `branch`, rooted under the sanctuary.
 * An existing local branch is checked out as-is (never reset); a new branch is based on `baseRef` when passed,
 * else `resolveWorktreeBase(repoRoot)` (`origin/<default>` after a bounded fetch, or local `<default>` with a warning).
 * When `full` is false (default) and the target ref contains heavy review/media dirs (SPARSE_EXCLUDE_PATTERNS),
 * configures per-worktree non-cone root-scoped sparse checkout without touching the main checkout.
 * Returns { path, branch, repoRoot, sparse, sparseNote?, reused?, nodeModules, nodeModulesNote?, venv }.
 */
export function createManagedWorktree(
  repoRoot,
  branch,
  { baseRef, full = false, orphan = false, git = defaultGit, env = process.env, warn = defaultStderrWarn, fetchTimeoutMs = WORKTREE_CREATE_FETCH_TIMEOUT_MS, pnpmInstall = defaultPnpmInstall, ensureDeps = ensureMainNodeModules, lockDir, lockTimeoutMs } = {},
) {
  const prep = prepareManagedWorktreeCheckout(repoRoot, branch, { baseRef, full, orphan, git, env, warn, fetchTimeoutMs });
  let nodeModules = "none";
  let nodeModulesNote;
  if (isPnpmRepo(prep.dest)) {
    ({ nodeModules, nodeModulesNote } = setupPnpmForWorktree(prep.cleanBranch, prep.dest, { env, warn, pnpmInstall }));
  } else {
    try {
      nodeModules = syncAndLinkNodeModules(repoRoot, prep.dest, { git, env, ensureDeps, warn, lockDir, lockTimeoutMs });
    } catch (err) {
      warn?.(`worktree ${prep.cleanBranch}: node_modules setup failed (${err?.message ?? err})`);
    }
  }
  return finalizeManagedWorktree(repoRoot, prep, { git, nodeModules, nodeModulesNote });
}

/**
 * Async variant of `createManagedWorktree` for server paths (e.g. `wave-loop.mjs`, Solid245 L4):
 * runs git setup asynchronously (`defaultGitAsync`) and waits on the shared dependency lock asynchronously
 * (`withMainDepsLockAsync`) so neither git checkout nor a busy `npm ci` freezes the server event loop.
 */
export async function createManagedWorktreeAsync(
  repoRoot,
  branch,
  { baseRef, full = false, orphan = false, git = defaultGit, env = process.env, warn = defaultStderrWarn, fetchTimeoutMs = WORKTREE_CREATE_FETCH_TIMEOUT_MS, pnpmInstall = defaultPnpmInstall, ensureDeps = ensureMainNodeModules, lockDir, lockTimeoutMs } = {},
) {
  const prep = await prepareManagedWorktreeCheckoutAsync(repoRoot, branch, { baseRef, full, orphan, git, env, warn, fetchTimeoutMs });
  let nodeModules = "none";
  let nodeModulesNote;
  if (isPnpmRepo(prep.dest)) {
    ({ nodeModules, nodeModulesNote } = setupPnpmForWorktree(prep.cleanBranch, prep.dest, { env, warn, pnpmInstall }));
  } else {
    try {
      nodeModules = await syncAndLinkNodeModulesAsync(repoRoot, prep.dest, { git, env, ensureDeps, warn, lockDir, lockTimeoutMs });
    } catch (err) {
      warn?.(`worktree ${prep.cleanBranch}: node_modules setup failed (${err?.message ?? err})`);
    }
  }
  return finalizeManagedWorktree(repoRoot, prep, { git, nodeModules, nodeModulesNote });
}

// Sync before linking so a successful first install also fixes a missing source directory.
// An offline install must still leave an existing shared tree available to the worker.
function syncAndLinkNodeModules(repoRoot, dest, { git, env, ensureDeps, warn, lockDir, lockTimeoutMs }) {
  const file = join(dest, "package-lock.json");
  try {
    if (existsSync(file)) {
      const lockfileText = readFileSync(file, "utf8");
      if (!installedLockMatches({ repoRoot, lockfileText })) {
        // Worktree creation already fetches when it needs a base. Use the local refs here,
        // including the cached origin tip if that fetch failed.
        const allowSync = (text) => {
          const { originSha, defaultBranch } = resolveWorktreeBase(repoRoot, { git, fetch: false });
          const ref = originSha ? `origin/${defaultBranch}` : "HEAD";
          const baseLock = tryGit(git, ["show", `${ref}:package-lock.json`], repoRoot, { buffer: true });
          if (baseLock?.toString().replace(/\r\n/g, "\n") === text.replace(/\r\n/g, "\n")) return true;
          warn?.(`worktree ${basename(dest)}: package-lock.json differs from the default branch (${ref}) and shared node_modules; linking the shared dependencies without syncing`);
          return false;
        };
        if (allowSync(lockfileText)) {
          const result = ensureDeps({ repoRoot, sourceDir: dest, env, logger: warn, allowSync, ...(lockDir ? { lockDir } : {}) });
          if (result?.error) throw new Error(result.error);
        }
      }
    }
  } catch (err) {
    warn?.(`worktree ${basename(dest)}: shared dependency sync failed, node_modules may be stale (${err.message ?? err})`);
  }
  const rootStatus = linkNodeModules(repoRoot, dest, git, { warn, env, ...(lockDir ? { lockDir } : {}), ...(lockTimeoutMs !== undefined ? { lockTimeoutMs } : {}) });
  const sub = linkSubPackageNodeModules(repoRoot, dest, { warn, git });
  return rootStatus === "no-source" && sub.count > 0 ? (sub.copied ? "copied" : "hardlinked") : rootStatus;
}

async function syncAndLinkNodeModulesAsync(repoRoot, dest, { git, env, ensureDeps, warn, lockDir, lockTimeoutMs = MAIN_DEPS_CLONE_LOCK_TIMEOUT_MS }) {
  const file = join(dest, "package-lock.json");
  const gitAsync = toAsyncGit(git);
  try {
    if (existsSync(file)) {
      const lockfileText = readFileSync(file, "utf8");
      if (!installedLockMatches({ repoRoot, lockfileText })) {
        const allowSyncAsync = async (text) => {
          const { originSha, defaultBranch } = await resolveWorktreeBaseAsync(repoRoot, { git, fetch: false });
          const ref = originSha ? `origin/${defaultBranch}` : "HEAD";
          let baseLock = null;
          try { baseLock = await gitAsync(["show", `${ref}:package-lock.json`], repoRoot, { buffer: true }); } catch {}
          if (baseLock?.toString().replace(/\r\n/g, "\n") === text.replace(/\r\n/g, "\n")) return true;
          warn?.(`worktree ${basename(dest)}: package-lock.json differs from the default branch (${ref}) and shared node_modules; linking the shared dependencies without syncing`);
          return false;
        };
        const allowSyncSync = (text) => {
          const { originSha, defaultBranch } = resolveWorktreeBase(repoRoot, { git, fetch: false });
          const ref = originSha ? `origin/${defaultBranch}` : "HEAD";
          const baseLock = tryGit(git, ["show", `${ref}:package-lock.json`], repoRoot, { buffer: true });
          if (baseLock?.toString().replace(/\r\n/g, "\n") === text.replace(/\r\n/g, "\n")) return true;
          warn?.(`worktree ${basename(dest)}: package-lock.json differs from the default branch (${ref}) and shared node_modules; linking the shared dependencies without syncing`);
          return false;
        };
        if (await allowSyncAsync(lockfileText)) {
          try {
            // Acquire the lock asynchronously first so waiting on a concurrent npm ci never stalls the event loop.
            await withMainDepsLockAsync(repoRoot, () => {
              if (installedLockMatches({ repoRoot, lockfileText })) return;
              const result = ensureDeps({ repoRoot, sourceDir: dest, env, logger: warn, allowSync: allowSyncSync, ...(lockDir ? { lockDir } : {}) });
              if (result?.error) throw new Error(result.error);
            }, { env, lockDir, timeoutMs: lockTimeoutMs });
          } catch (err) {
            if (err?.code === LOCK_TIMEOUT) {
              warn?.(`worktree ${basename(dest)}: timed out after ${lockTimeoutMs}ms waiting for shared dependency lock on main node_modules; skipping clone (retry or run \`npm ci\` in the worktree)`);
              return "lock-timeout";
            }
            throw err;
          }
        }
      }
    }
  } catch (err) {
    warn?.(`worktree ${basename(dest)}: shared dependency sync failed, node_modules may be stale (${err.message ?? err})`);
  }
  const rootStatus = await linkNodeModulesAsync(repoRoot, dest, git, { warn, env, ...(lockDir ? { lockDir } : {}), lockTimeoutMs });
  const sub = linkSubPackageNodeModules(repoRoot, dest, { warn, git });
  return rootStatus === "no-source" && sub.count > 0 ? (sub.copied ? "copied" : "hardlinked") : rootStatus;
}

/** idea-1801: a pnpm project (workspace file or pnpm lockfile at the root) must not get a node_modules junction. */
export function isPnpmRepo(dir) {
  return existsSync(resolve(dir, "pnpm-workspace.yaml")) || existsSync(resolve(dir, "pnpm-lock.yaml"));
}

export const PNPM_INSTALL_TIMEOUT_MS = 15 * 60_000;
const PNPM_WATCHDOG = fileURLToPath(new URL("./pnpm-install-watchdog.mjs", import.meta.url));

function pnpmInstallLogPath(dest, env) {
  return join(resolveManagedCacheRoot(env), "pnpm-install-logs", `${basename(dirname(dest))}-${basename(dest)}.log`);
}

/**
 * Start `pnpm install --frozen-lockfile --prefer-offline` in the worktree, DETACHED (spawn must not wait minutes; output goes
 * to a log file, bounded by PNPM_INSTALL_TIMEOUT_MS). Returns { started, note? }; never throws for a missing pnpm.
 * Test seam: createManagedWorktree({ pnpmInstall }).
 */
export function defaultPnpmInstall({ cwd, env, logPath, capMs = PNPM_INSTALL_TIMEOUT_MS }) {
  const shell = process.platform === "win32";
  const probe = spawnSync("pnpm", ["--version"], { cwd, env, encoding: "utf8", timeout: 10_000, shell });
  if (probe.error || probe.status !== 0) {
    return { started: false, note: "pnpm not found: run `pnpm install --frozen-lockfile --prefer-offline` in the worktree (no node_modules junction was made)" };
  }
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "a");
  try {
    // A detached node watchdog owns the cap and the process-group kill; the parent holds no timer, so the CLI exits at once.
    const child = spawn(process.execPath, [PNPM_WATCHDOG, String(capMs)], {
      cwd, env, detached: true, stdio: ["ignore", fd, fd], windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } finally {
    closeSync(fd);
  }
  return { started: true, note: `pnpm install running in the background (log: ${logPath}); wait for node_modules before running tests, rerun \`pnpm install --frozen-lockfile --prefer-offline\` if it failed` };
}

const NODE_MODULES_COPY_ROOT_FILES = new Set([".package-lock.json", ".vs-lock-sha256"]);
const NODE_MODULES_SKIP_PREFIXES = [".vs-old-", ".vs-new-"];
const NODE_MODULES_SKIP_CACHE_DIRS = new Set([".cache", ".vite"]);
const NM_CLONE_TMP_PREFIX = ".vs-nm-clone-";
const SUB_PACKAGE_SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".svelte-kit", ".next", "target", "out", "coverage", "artifacts", "scratch",
]);

function winSymlinkType(srcPath) {
  try {
    return statSync(srcPath).isDirectory() ? "junction" : "file";
  } catch {
    return "file";
  }
}

function cleanStaleNodeModulesClones(parentDir) {
  let entries;
  try {
    entries = readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.name.startsWith(NM_CLONE_TMP_PREFIX)) continue;
    try { rmSync(join(parentDir, e.name), { recursive: true, force: true }); } catch {}
  }
}

/**
 * Hardlink-clone a `node_modules` directory tree from `src` into `dst` (idea-2066).
 * Every directory is real and every regular file is hardlinked (sharing data blocks with `src` at ~1-2% disk overhead),
 * except root metadata files (`.package-lock.json`, `.vs-lock-sha256`) which are copied so an in-place write in the
 * worktree cannot mutate main's metadata. Tool cache directories (`.cache`, `.vite`) under `node_modules` are skipped
 * so vitest/vite/babel/eslint create worktree-local caches instead of writing into main's.
 * Built in a sibling `.vs-nm-clone-<uuid>` temp dir and renamed into place atomically.
 * On cross-device `EXDEV`, falls back to a real file copy (never a writable symlink into main).
 * Returns `"hardlinked" | "copied"`.
 */
export function cloneNodeModulesTree(src, dst, { repoRoot = null, dest = null, copyFile = copyFileSync, linkFile = linkSync } = {}) {
  if (lstatSync(join(src, DEPS_INCOMPLETE_MARKER), { throwIfNoEntry: false })) {
    throw Object.assign(
      new Error(`cannot clone ${src}: ${DEPS_INCOMPLETE_MARKER} is present (dependency sync incomplete)`),
      { code: "EDEPSINCOMPLETE" },
    );
  }
  const absRepo = repoRoot ? resolve(repoRoot) : null;
  const absDest = dest ? resolve(dest) : null;
  const tmp = resolve(dirname(dst), `${NM_CLONE_TMP_PREFIX}${randomUUID()}`);
  let copyOnly = false;
  const walk = (from, to, isRoot, forceCopy = false) => {
    mkdirSync(to, { recursive: true });
    const isNodeModulesDir = isRoot || basename(from) === "node_modules";
    for (const e of readdirSync(from, { withFileTypes: true })) {
      if (isRoot && NODE_MODULES_SKIP_PREFIXES.some((p) => e.name.startsWith(p))) {
        continue;
      }
      if (e.isDirectory() && isNodeModulesDir && NODE_MODULES_SKIP_CACHE_DIRS.has(e.name)) {
        continue;
      }
      const s = join(from, e.name);
      const d = join(to, e.name);
      if (e.isDirectory()) {
        // Isolate all other dot-folders directly under any node_modules (e.g. .tmp, .prisma) by copying instead of
        // hardlinking, except .bin, so in-place writes in the worktree never mutate main's files (Solid245 L3).
        const copySubtree = forceCopy || (isNodeModulesDir && e.name.startsWith(".") && e.name !== ".bin");
        walk(s, d, false, copySubtree);
      } else if (e.isSymbolicLink()) {
        let target = readlinkSync(s);
        if (absRepo && absDest && isAbsolute(target)) {
          const rel = relative(absRepo, target);
          if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
            const remapped = resolve(absDest, rel);
            if (existsSync(remapped)) target = remapped;
          }
        }
        symlinkSync(target, d, process.platform === "win32" ? winSymlinkType(s) : undefined);
      } else if (e.isFile()) {
        if (copyOnly || forceCopy || (isRoot && NODE_MODULES_COPY_ROOT_FILES.has(e.name))) {
          copyFile(s, d);
        } else {
          try {
            linkFile(s, d);
          } catch (err) {
            if (err?.code === "EMLINK") {
              copyFile(s, d);
            } else if (err?.code === "EXDEV") {
              copyOnly = true;
              copyFile(s, d);
            } else {
              throw err;
            }
          }
        }
      }
    }
  };
  try {
    walk(src, tmp, true);
    renameSync(tmp, dst);
    return copyOnly ? "copied" : "hardlinked";
  } catch (err) {
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

function* addGitExcludeSteps(repoRoot, pattern) {
  try {
    const common = resolve(repoRoot, yield { args: ["rev-parse", "--git-common-dir"], cwd: repoRoot });
    const exclude = resolve(common, "info", "exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    const cur = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (!cur.split(/\r?\n/).includes(pattern)) {
      appendFileSync(exclude, (cur && !cur.endsWith("\n") ? "\n" : "") + `${pattern}\n`);
    }
  } catch {}
}

function addGitExclude(repoRoot, pattern, git) {
  return runGitStepsSync(addGitExcludeSteps(repoRoot, pattern), git);
}

function addGitExcludeAsync(repoRoot, pattern, git) {
  return runGitStepsAsync(addGitExcludeSteps(repoRoot, pattern), toAsyncGit(git));
}

/**
 * Give the worktree its own hardlink-cloned `node_modules` from the main checkout (idea-2066, replacing the old
 * writable symlink/junction from idea-79). Isolates deletes (`rm -rf node_modules`), renames, package-folder swaps
 * during `npm install`, root lock metadata (`.package-lock.json`, `.vs-lock-sha256` are copied), and `.cache`/`.vite`
 * tool caches (skipped so tools write worktree-local caches). Hardlinks still share inodes with main, so in-place
 * writes or `chmod` on linked package files (e.g. `patch-package` or `node-gyp` rebuilds) are not isolated.
 * Runs under the shared dependency lock (`withMainDepsLock`) and refuses when `.vs-deps-incomplete` is present.
 * Falls back to a real copy on cross-device `EXDEV` (never a writable symlink into main).
 * Idempotent; never replaces an existing `node_modules`. Adds `/node_modules` and `.vs-nm-clone-*` to info/exclude.
 * Returns `"pnpm-manual" | "hardlinked" | "copied" | "exists" | "no-source" | "incomplete" | "lock-timeout"`.
 */
function cloneUnderMainDepsLock(repoRoot, dest, src, dst, git, { warn, copyFile, linkFile, excludeNodeModules = true }) {
  if (!existsSync(src) || !statSync(src).isDirectory()) return "no-source";
  cleanStaleNodeModulesClones(dest);
  if (lstatSync(dst, { throwIfNoEntry: false })) return "exists";
  if (lstatSync(join(src, DEPS_INCOMPLETE_MARKER), { throwIfNoEntry: false })) {
    warn?.(`worktree ${basename(dest)}: main node_modules is incomplete (${DEPS_INCOMPLETE_MARKER} present); skipping clone (rerun \`vs worktree create ${basename(dest)}\` after dependency sync finishes or run \`npm ci\`)`);
    return "incomplete";
  }
  let mode;
  try {
    mode = cloneNodeModulesTree(src, dst, { repoRoot, dest, ...(copyFile ? { copyFile } : {}), ...(linkFile ? { linkFile } : {}) });
  } catch (err) {
    if (err?.code === "EDEPSINCOMPLETE") {
      warn?.(`worktree ${basename(dest)}: main node_modules is incomplete (${DEPS_INCOMPLETE_MARKER} present); skipping clone (rerun \`vs worktree create ${basename(dest)}\` after dependency sync finishes or run \`npm ci\`)`);
      return "incomplete";
    }
    throw err;
  }
  if (mode === "copied") {
    warn?.(`worktree ${basename(dest)}: main node_modules is on a different volume; fell back to a full copy`);
  }
  if (excludeNodeModules) addGitExclude(repoRoot, "/node_modules", git);
  return mode;
}

export function linkNodeModules(
  repoRoot,
  dest,
  git = defaultGit,
  { warn, env = process.env, lockDir, lockTimeoutMs = MAIN_DEPS_CLONE_LOCK_TIMEOUT_MS, copyFile, linkFile } = {},
) {
  if (isPnpmRepo(dest)) return "pnpm-manual";
  const src = resolve(repoRoot, "node_modules");
  const dst = resolve(dest, "node_modules");
  if (!existsSync(src) || !statSync(src).isDirectory()) return "no-source";
  let present = false;
  try {
    lstatSync(dst);
    present = true;
  } catch {}
  if (present) {
    cleanStaleNodeModulesClones(dest);
    return "exists";
  }
  // Exclude temp clone dirs before cloning starts so a mid-clone crash never leaves a dirty worktree.
  addGitExclude(repoRoot, `${NM_CLONE_TMP_PREFIX}*`, git);
  try {
    return withMainDepsLock(
      repoRoot,
      () => cloneUnderMainDepsLock(repoRoot, dest, src, dst, git, { warn, copyFile, linkFile }),
      { env, lockDir, timeoutMs: lockTimeoutMs },
    );
  } catch (err) {
    if (err?.code === LOCK_TIMEOUT) {
      warn?.(`worktree ${basename(dest)}: timed out after ${lockTimeoutMs}ms waiting for shared dependency lock on main node_modules; skipping clone (rerun \`vs worktree create ${basename(dest)}\` or run \`npm ci\` in the worktree)`);
      return "lock-timeout";
    }
    throw err;
  }
}

/**
 * Async variant of `linkNodeModules` for server paths (Solid245 L4):
 * acquires the shared dependency lock via `withMainDepsLockAsync` (`setTimeout` polling) so waiting on a busy
 * `npm ci` never blocks the server event loop.
 */
export async function linkNodeModulesAsync(
  repoRoot,
  dest,
  git = defaultGit,
  { warn, env = process.env, lockDir, lockTimeoutMs = MAIN_DEPS_CLONE_LOCK_TIMEOUT_MS, copyFile, linkFile } = {},
) {
  if (isPnpmRepo(dest)) return "pnpm-manual";
  const src = resolve(repoRoot, "node_modules");
  const dst = resolve(dest, "node_modules");
  if (!existsSync(src) || !statSync(src).isDirectory()) return "no-source";
  let present = false;
  try {
    lstatSync(dst);
    present = true;
  } catch {}
  if (present) {
    cleanStaleNodeModulesClones(dest);
    return "exists";
  }
  await addGitExcludeAsync(repoRoot, `${NM_CLONE_TMP_PREFIX}*`, git);
  try {
    const mode = await withMainDepsLockAsync(
      repoRoot,
      () => cloneUnderMainDepsLock(repoRoot, dest, src, dst, git, { warn, copyFile, linkFile, excludeNodeModules: false }),
      { env, lockDir, timeoutMs: lockTimeoutMs },
    );
    if (mode === "hardlinked" || mode === "copied") {
      await addGitExcludeAsync(repoRoot, "/node_modules", git);
    }
    return mode;
  } catch (err) {
    if (err?.code === LOCK_TIMEOUT) {
      warn?.(`worktree ${basename(dest)}: timed out after ${lockTimeoutMs}ms waiting for shared dependency lock on main node_modules; skipping clone (rerun \`vs worktree create ${basename(dest)}\` or run \`npm ci\` in the worktree)`);
      return "lock-timeout";
    }
    throw err;
  }
}

/**
 * idea-2062: hardlink-clone sub-package `node_modules` (depth 1-2 beside a `package.json` in `dest`) when the main
 * checkout already has them, so monorepos / nested frontend packages have working dependencies in new worktrees.
 */
function linkSubPackageNodeModules(repoRoot, dest, { warn, git = defaultGit, maxDepth = 2 } = {}) {
  let count = 0;
  let copied = false;
  let excludedTmp = false;
  const scan = (relDir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(resolve(dest, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || SUB_PACKAGE_SKIP_DIRS.has(e.name)) continue;
      const rel = relDir ? join(relDir, e.name) : e.name;
      const pkgJson = resolve(dest, rel, "package.json");
      const srcNm = resolve(repoRoot, rel, "node_modules");
      const dstNm = resolve(dest, rel, "node_modules");
      if (existsSync(pkgJson) && existsSync(srcNm) && statSync(srcNm).isDirectory()) {
        cleanStaleNodeModulesClones(resolve(dest, rel));
        let present = false;
        try { lstatSync(dstNm); present = true; } catch {}
        if (!present) {
          if (!excludedTmp) {
            addGitExclude(repoRoot, `${NM_CLONE_TMP_PREFIX}*`, git);
            excludedTmp = true;
          }
          try {
            const mode = cloneNodeModulesTree(srcNm, dstNm, { repoRoot, dest });
            if (mode === "copied") {
              copied = true;
              warn?.(`worktree ${basename(dest)}: ${rel}/node_modules is on a different volume; fell back to a full copy`);
            }
            count++;
          } catch (err) {
            warn?.(`worktree ${basename(dest)}: ${rel}/node_modules setup failed (${err?.message ?? err})`);
          }
        }
      }
      if (depth < maxDepth) scan(rel, depth + 1);
    }
  };
  scan("", 1);
  return { count, copied };
}

/**
 * idea-1090: junction the worktree's .venv to the main checkout's, the same way as node_modules, so a Python project's
 * worktree runs its tests with the project's interpreter and packages instead of a bare python3. Only when the main
 * checkout has a real .venv directory (not a link); idempotent; never replaces a .venv (real or link) already in the
 * worktree; `/.venv` goes to info/exclude so the link stays untracked. Removal must detach it first (detachDependencyLinks).
 * Returns "linked" | "exists" | "no-source".
 */
export function linkVenv(repoRoot, dest, git = defaultGit) {
  return linkMainCheckoutDir(repoRoot, dest, ".venv", { git, realDirOnly: true });
}

/** Top-level folders a managed worktree links to the main checkout's copy. Every removal path detaches these first. */
export const DEPENDENCY_LINK_DIRS = Object.freeze(["node_modules", ".venv"]);

function linkMainCheckoutDir(repoRoot, dest, name, { git = defaultGit, realDirOnly = false } = {}) {
  const src = resolve(repoRoot, name);
  const link = resolve(dest, name);
  if (realDirOnly) {
    let st;
    try {
      st = lstatSync(src);
    } catch {
      return "no-source";
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return "no-source";
  } else if (!existsSync(src) || !statSync(src).isDirectory()) return "no-source";
  let present = false;
  try {
    lstatSync(link);
    present = true;
  } catch {}
  if (present) return "exists";
  symlinkSync(src, link, "junction");
  try {
    const common = resolve(repoRoot, git(["rev-parse", "--git-common-dir"], repoRoot));
    const exclude = resolve(common, "info", "exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    const cur = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (!cur.split(/\r?\n/).includes(`/${name}`)) {
      appendFileSync(exclude, (cur && !cur.endsWith("\n") ? "\n" : "") + `/${name}\n`);
    }
  } catch {}
  return "linked";
}

/** Remove only the link itself when <wt>/node_modules is a symlink/junction. Returns true if detached. */
export function unlinkNodeModulesLink(wtPath) {
  return unlinkWorktreeDirLink(wtPath, "node_modules");
}

/** Remove only the link itself when <wt>/<name> is a symlink/junction (never its target). Returns true if detached. */
function unlinkWorktreeDirLink(wtPath, name) {
  const link = resolve(wtPath, name);
  try {
    if (!lstatSync(link).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  try {
    unlinkSync(link);
  } catch {
    rmdirSync(link); // non-recursive: fails on a real dir rather than emptying it
  }
  return true;
}

/**
 * Detach every dependency link (DEPENDENCY_LINK_DIRS: node_modules, .venv) at the worktree root, link only, never the
 * target; a real folder of that name is left alone. Fails closed: an lstat error other than ENOENT (EPERM, EACCES,
 * EBUSY, ENAMETOOLONG, and ENOTDIR too: the root was already read as a worktree dir), an unlink that throws, or a link
 * still there afterwards (code ELINK) throws, so the caller must not remove the worktree. Paths go through toLongPath
 * (Windows >260 chars). `unlinkLink(absPath)` and `lstat(absPath)` are test seams. Returns the names detached.
 */
export function detachDependencyLinks(wtPath, { unlinkLink = unlinkLinkOnly, lstat = lstatSync } = {}) {
  const detached = [];
  for (const name of DEPENDENCY_LINK_DIRS) {
    const p = toLongPath(resolve(wtPath, name));
    let isLink = false;
    try {
      isLink = lstat(p).isSymbolicLink();
    } catch (e) {
      if (e?.code !== "ENOENT") throw e; // unreadable: not known to be link-free, so nothing may be removed
    }
    if (!isLink) continue;
    unlinkLink(p);
    let still = true;
    try {
      lstat(p);
    } catch (e) {
      if (e?.code === "ENOENT") still = false;
    }
    if (still) throw Object.assign(new Error(`${name} link still attached`), { code: "ELINK" });
    detached.push(name);
  }
  return detached;
}

function normWorktreePath(p) {
  let out = resolve(String(p));
  try {
    out = realpathSync(out);
  } catch {
    try { out = join(realpathSync(dirname(out)), basename(out)); } catch {}
  }
  out = out.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? out.toLowerCase() : out;
}

/**
 * Remove ONLY the single git worktree metadata entry under `<commonDir>/worktrees/<id>` whose `gitdir`
 * points to `wtPath/.git` (and is not locked, and whose working tree `wtPath` no longer exists).
 * Avoids repo-wide `git worktree prune`, which destroys metadata for other lanes' moved or mid-repair worktrees.
 */
export function pruneWorktreeEntry(repoRoot, wtPath) {
  if (!repoRoot || !wtPath) return false;
  if (existsSync(wtPath)) return false;
  const commonDir = gitCommonDirOf(repoRoot);
  if (!commonDir) return false;
  const worktreesDir = join(commonDir, "worktrees");
  let entries;
  try { entries = readdirSync(worktreesDir, { withFileTypes: true }); } catch { return false; }
  const target = normWorktreePath(wtPath);
  let removed = false;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const entryDir = join(worktreesDir, e.name);
    if (existsSync(join(entryDir, "locked"))) continue;
    let gitdirRaw;
    try { gitdirRaw = readFileSync(join(entryDir, "gitdir"), "utf8").trim(); } catch { continue; }
    if (!gitdirRaw) continue;
    const registeredWt = dirname(resolve(entryDir, gitdirRaw));
    if (normWorktreePath(registeredWt) !== target) continue;
    if (existsSync(registeredWt) || existsSync(wtPath)) continue;
    try {
      rmSync(entryDir, { recursive: true, force: true });
      removed = true;
    } catch {}
  }
  return removed;
}

/**
 * Parse `git worktree list --porcelain` into `[{ path, head, branch, bare, prunable }]`
 * where `branch` has the `refs/heads/` prefix stripped.
 */
export function listRepoWorktrees(repoRoot, { git = defaultGit } = {}) {
  const raw = String(git(["worktree", "list", "--porcelain"], repoRoot) ?? "");
  const out = [];
  for (const block of raw.split(/\n[ \t]*\n/)) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;
    let wt;
    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        wt = { path: line.slice("worktree ".length), head: "", branch: "", bare: false, prunable: false, locked: false };
        break;
      }
    }
    if (!wt) continue;
    for (const line of lines) {
      if (line.startsWith("HEAD ")) wt.head = line.slice(5).trim();
      else if (line.startsWith("branch ")) wt.branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
      else if (line === "bare") wt.bare = true;
      else if (line === "prunable" || line.startsWith("prunable ")) wt.prunable = true;
      else if (line === "locked" || line.startsWith("locked ")) wt.locked = true;
      else if (line === "detached") wt.detached = true;
    }
    out.push(wt);
  }
  return out;
}

// ── W1 (docs/PLAN_DISK_LIFECYCLE_1121.md; idea-464 parts 1+2, idea-424): sweep correctness ──────────────────────────
// Invariants (Tier A): never remove a dirty worktree, an unmerged one, or one a live agent's cwd points at; never delete a
// branch ref (the sweep's removal keeps every branch, so a wrong "merged" verdict can only cost a checkout, never a commit);
// the worktree itself goes through `git worktree remove` without --force, so git's own clean check is the last word.

/** Untracked build output: a worktree whose only untracked entries are these still counts as clean for the sweep. */
export const BUILD_OUTPUT_DIRS = Object.freeze(["node_modules", "target", ".godot", "dist", ".vite"]);
const BUILD_OUTPUT_SET = new Set(BUILD_OUTPUT_DIRS);

/** A worktree younger than this with no commit of its own is "fresh" (made for a unit that has not started): never swept. */
export const FRESH_GRACE_MS = 2 * 60 * 60_000;
/** Commits of the default branch scanned for a tree match (squash merges). */
const TREE_SCAN_MAX = 50_000;

/** Like tryGit but untrimmed (buffer mode): `status --porcelain` records start with a space (" M", " D") that trim() eats. */
const tryGitRaw = (git, args, cwd, env) => {
  try {
    const out = git(args, cwd, { buffer: true, ...(env ? { env } : {}) });
    return Buffer.isBuffer(out) ? out.toString("utf8") : String(out ?? "");
  } catch {
    return null;
  }
};
export const normPath = (p) => {
  let s;
  try {
    s = realpathSync.native(resolve(String(p)));
  } catch {
    return null; // unresolvable (missing / through a dangling link): fail closed — not inside anything, so never deleted
  }
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
};
/** Lexical containment (no realpath): the conservative fallback for keep-guards, where a cwd that does not
 *  resolve yet (an agent's not-yet-created subfolder) must still read as inside the worktree. */
const lexKey = (p) => {
  const s = resolve(String(p)).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? s.toLowerCase() : s;
};
const lexInside = (child, parent) => {
  const c = lexKey(child);
  const p = lexKey(parent);
  return c === p || c.startsWith(p + "/");
};
export const isInside = (child, parent) => {
  const c = normPath(child);
  const p = normPath(parent);
  if (!c || !p) return false; // an unresolvable path is not inside
  return c === p || c.startsWith(p + "/");
};

/**
 * Is `rel` (an untracked entry of `git ls-files --others --directory`, relative to `wtPath`) build output? One of its
 * segments must be a BUILD_OUTPUT_DIRS name, and the entry must sit at or under that segment. `target` counts only next to
 * a Cargo.toml (so a new `src/target/` source module is not mistaken for cargo output).
 */
export function isBuildOutputEntry(wtPath, rel) {
  const segs = String(rel).split(/[\\/]+/).filter(Boolean);
  if (!segs.length || segs.includes("..")) return false;
  for (let i = 0; i < segs.length; i++) {
    if (!BUILD_OUTPUT_SET.has(segs[i])) continue;
    if (segs[i] !== "target") return true;
    if (existsSync(resolve(wtPath, ...segs.slice(0, i), "Cargo.toml"))) return true;
  }
  return false;
}

const UNTRACKED_DIR_SCAN_MAX = 5_000;

/**
 * Split a wholly untracked folder `rel` (relative to `wtPath`, trailing slash) into its build-output subfolders and any
 * other entries, walking without following links and without descending into build output. Returns null (read as dirty)
 * on a read error or past UNTRACKED_DIR_SCAN_MAX entries.
 */
function splitUntrackedDir(wtPath, rel) {
  const build = [];
  const other = [];
  let seen = 0;
  const walk = (relDir) => {
    for (const d of readdirSync(toLongPath(resolve(wtPath, relDir)), { withFileTypes: true })) {
      if (++seen > UNTRACKED_DIR_SCAN_MAX) throw new Error("too many entries");
      const childRel = `${relDir}${d.name}`;
      if (d.isDirectory() && !d.isSymbolicLink() && isBuildOutputEntry(wtPath, `${childRel}/`)) build.push(`${childRel}/`);
      else if (d.isDirectory() && !d.isSymbolicLink()) walk(`${childRel}/`);
      else other.push(childRel);
    }
  };
  try {
    walk(String(rel).replace(/\\/g, "/").replace(/\/*$/, "/"));
  } catch {
    return null;
  }
  return { build, other };
}

/**
 * The worktree's dirt, split: tracked changes (always dirty), untracked build output (ignored), other untracked files
 * (dirty). `clean` is false when git can't read the tree.
 */
export function worktreeDirt(wtPath, { git = defaultGit } = {}) {
  // core.longpaths=true: a >260-char untracked file must not read as clean (idea-514); without it
  // `ls-files --others` silently omits deep paths and a dry-run sweep would say "would-remove".
  const longpaths = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
  // --no-optional-locks: status must not refresh (rewrite) the index. The sweep runs it with the step budget as its timeout;
  // a status killed mid-refresh would leave a stale .git/worktrees/<n>/index.lock that blocks every later git write there.
  const tracked = tryGit(git, [...longpaths, "--no-optional-locks", "status", "--porcelain", "--untracked-files=no"], wtPath);
  const others = tryGit(git, [...longpaths, "ls-files", "-z", "--others", "--exclude-standard", "--directory", "--no-empty-directory"], wtPath);
  if (tracked === null || others === null) return { clean: false, error: true, tracked: 0, untracked: [], buildOutput: [] };
  const trackedCount = tracked.split(/\r?\n/).filter((l) => l.trim()).length;
  const buildOutput = [];
  const untracked = [];
  for (const p of others.split("\0").filter(Boolean)) {
    if (isBuildOutputEntry(wtPath, p)) buildOutput.push(p);
    else if (/[\\/]$/.test(p)) {
      // `--directory` collapses a wholly untracked folder (sub/ holding only sub/dist/): look inside it.
      const x = splitUntrackedDir(wtPath, p);
      if (x) buildOutput.push(...x.build);
      if (!x || x.other.length) untracked.push(p);
    } else untracked.push(p);
  }
  return { clean: trackedCount === 0 && untracked.length === 0, error: false, tracked: trackedCount, untracked, buildOutput };
}

/**
 * The repo's default branch and the refs to test against: origin/HEAD's name when set, else main, else master (or
 * `preferred` alone). `refs` holds the local branch and origin's copy, whichever exist (origin is fetched first, throttled), plus the repo's vibesquad.sweepBases. idea-424: the old sweep tested a hardcoded `master`, which does not exist
 * in a main-only repo, so every merge-base call failed and read as unmerged.
 */
export function detectDefaultBranch(repoRoot, { git = defaultGit, preferred, fetch = true, now = Date.now() } = {}) {
  // idea-795: refresh origin/* first (throttled, failure ignored) so a base merged upstream is not read through a stale ref.
  if (fetch) refreshOriginRefs(repoRoot, { git, now });
  const has = (ref) => tryGit(git, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repoRoot) !== null;
  const names = [];
  if (preferred) names.push(String(preferred));
  else {
    const o = tryGit(git, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], repoRoot);
    const n = o ? o.trim().replace(/^origin\//, "") : "";
    if (n) names.push(n);
    for (const d of ["main", "master"]) if (!names.includes(d)) names.push(d);
  }
  for (const name of names) {
    const refs = [`refs/heads/${name}`, `refs/remotes/origin/${name}`].filter(has);
    if (refs.length) return { name, refs: [...refs, ...extraBaseRefs(repoRoot, git, refs)] };
  }
  return { name: null, refs: [] };
}

const FETCH_THROTTLE_MS = 3_600_000;
const lastFetchMem = new Map(); // fallback when the state file cannot be read or written
const fetchStateFile = () => join(process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"), "sweep-fetch.json");
const readFetchState = (file) => {
  try {
    const o = JSON.parse(readFileSync(file, "utf8"));
    return o && typeof o === "object" && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
};

/**
 * `git fetch origin` for the repo, at most once per hour per repo across processes (CLI runs, auto-sweep worker threads):
 * the last attempt time lives in <VIBESQUAD_HOME|~/.vibesquad>/sweep-fetch.json, keyed by the real path, and is written
 * (atomically) BEFORE the fetch, so success and failure both count and a dead remote is not retried every tick. Any
 * failure is swallowed: the sweep then reads the refs it already has, as before. Returns true when it fetched.
 */
export function refreshOriginRefs(repoRoot, { git = defaultGit, now = Date.now(), minIntervalMs = FETCH_THROTTLE_MS } = {}) {
  const key = normPath(repoRoot) ?? lexKey(repoRoot);
  const file = fetchStateFile();
  // Under a test runner the real ~/.vibesquad is off limits (test-guard): throttle in memory only, never touch the file.
  const disk = !isForbiddenRealHome(dirname(file));
  const memKey = `${file}\0${key}`; // a different VIBESQUAD_HOME in the same process must not inherit this one's stamp
  const diskStamp = disk ? readFetchState(file)[key] : undefined;
  const stamps = [typeof diskStamp === "number" ? diskStamp : undefined, lastFetchMem.get(memKey)].filter((n) => Number.isFinite(n));
  if (stamps.length && now - Math.max(...stamps) < minIntervalMs) return false;
  lastFetchMem.set(memKey, now);
  if (disk) {
    let tmp = null;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const next = { ...readFetchState(file), [key]: now };
      tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, JSON.stringify(next));
      renameSync(tmp, file);
    } catch {
      /* unwritable state: the in-memory stamp still throttles this process */
      if (tmp) try { unlinkSync(tmp); } catch { /* already gone */ }
    }
  }
  return tryGit(git, ["fetch", "--quiet", "--no-tags", "origin"], repoRoot, { env: { GIT_TERMINAL_PROMPT: "0" } }) !== null;
}

/**
 * Extra merge bases (e.g. an integration branch like efi-showoff) from the repo's own git config, multi-valued key
 * `vibesquad.sweepBases` (`git config --add vibesquad.sweepBases efi-showoff`). No other per-repo config store exists
 * (settings.json is global owner display only). Only plain branch names, and only the origin copy (the remote's word,
 * never a local ref someone can move) are accepted; unknown or malformed names add nothing (fail closed).
 */
function extraBaseRefs(repoRoot, git, have) {
  const out = tryGit(git, ["config", "--local", "--get-all", "vibesquad.sweepBases"], repoRoot) ?? "";
  const refs = [];
  for (const raw of out.split(/\r?\n/)) {
    const name = raw.trim().replace(/^origin\//, "");
    if (!name || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(name) || name.includes("..")) continue;
    const ref = `refs/remotes/origin/${name}`;
    if (have.includes(ref) || refs.includes(ref)) continue;
    if (tryGit(git, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repoRoot) !== null) refs.push(ref);
  }
  return refs;
}

// An unpushed local default can include the very work we are judging.
export function sweepBases({ name, refs }) {
  return refs.includes(`refs/remotes/origin/${name}`) ? refs.filter(r => r !== `refs/heads/${name}`) : refs;
}

// A throttled fetch attempt is not proof of success. Require the actual origin
// tip in a recent FETCH_HEAD before crediting rewritten history (idea-2792).
function freshOrigin(repoRoot, ref, git) {
  try {
    const path = resolve(repoRoot, git(["rev-parse", "--git-common-dir"], repoRoot).trim(), "FETCH_HEAD");
    const age = Date.now() - statSync(path).mtimeMs;
    if (age < -1000 || age >= FETCH_THROTTLE_MS) return null;
    const tip = git(["rev-parse", "--verify", ref], repoRoot).trim();
    if (!/^[a-f0-9]{40,64}$/.test(tip)) return null;
    const branch = ref.slice("refs/remotes/origin/".length);
    return readFileSync(path, "utf8").split("\n").some(line =>
      line.startsWith(tip + "\t") && line.includes("\tbranch '" + branch + "' of ")) ? tip : null;
  } catch {
    return null;
  }
}

// git cherry omits merges, including unique conflict resolutions. Index paths
// once per upstream tip, then compare candidate first-parent patches in full.
// NUL separates records (never part of a filename). Limit expensive comparisons
// on hot files. Exhausting a bound or losing any probe keeps the worktree.
function matchingPatches(repoRoot, head, tip, git, cache) {
  const run = (args, opts) => git(args, repoRoot, opts);
  const changes = (range, limit) => {
    const log = run(["log", "--diff-merges=first-parent", "--no-renames", "--name-only", "--format=%x00%H", `--max-count=${limit}`, range]);
    return log.split("\0").slice(1).map(record => {
      const [id, ...files] = record.trimEnd().split("\n");
      if (!/^[a-f0-9]{40,64}$/.test(id)) throw new Error("invalid commit");
      return [id, files.join("\n")];
    });
  };
  const patch = (id) => {
    const buf = run(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", id + "^1", id], { buffer: true });
    // Ignore blob ids and hunk offsets, preserving modes, binary data, context,
    // CRs, indentation and missing-newline markers (unlike patch-id alone).
    return buf.toString("latin1").replace(/^index [a-f0-9]+\.\.[a-f0-9]+/gm, "index")
      .replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/gm, "@@ -$1 +$2 @@");
  };
  const mine = changes(tip + ".." + head, 101);
  if (!mine.length || mine.length > 100) return false;
  const key = "paths:" + tip;
  if (!cache.has(key)) {
    const index = new Map();
    for (const [id, files] of changes(tip, TREE_SCAN_MAX)) {
      if (!index.has(files)) index.set(files, []);
      index.get(files).push(id);
    }
    cache.set(key, index);
  }
  const upstream = new Set(run(["rev-list", head + ".." + tip]).trim().split("\n"));
  let budget = 100;
  for (const [id, files] of mine) {
    const want = patch(id);
    if (!want) return false;
    const match = cache.get(key).get(files)?.find(c => upstream.has(c) && --budget >= 0 && patch(c) === want);
    if (!match) return false;
    upstream.delete(match);
  }
  return true;
}

/**
 * Is commit `head` merged into any of `refs`? In order: ancestry (fast-forward and merge-commit PRs), a tree match (head's
 * tree equals a commit on the default branch: squash merges), then `git cherry` (every non-merge commit patch-equivalent
 * upstream: cherry-picks, rebase merges). Any git error reads as not merged (fail closed). Returns { merged, how, ref }.
 */
export function mergedStatus(repoRoot, head, refs, { git = defaultGit, treeCache = new Map() } = {}) {
  const no = { merged: false, how: null, ref: null };
  if (!head || !refs?.length) return no;
  for (const ref of refs) {
    try {
      git(["merge-base", "--is-ancestor", head, ref], repoRoot);
      return { merged: true, how: "ancestor", ref };
    } catch (e) {
      if (e?.status !== 1 || e.signal) return no;
    }
  }
  const tips = new Map();
  for (const ref of refs) {
    const tip = ref.startsWith("refs/remotes/origin/") ? freshOrigin(repoRoot, ref, git) : ref;
    if (tip) tips.set(ref, tip);
  }
  const tree = tryGit(git, ["rev-parse", `${head}^{tree}`], repoRoot)?.trim();
  if (!tree) return no;
  for (const [ref, tip] of tips) {
    let byTree = treeCache.get(tip);
    if (!byTree) {
      const out = tryGit(git, ["log", "--format=%T %H", `--max-count=${TREE_SCAN_MAX}`, tip], repoRoot);
      // A failed (or step-timed-out) scan is not cached: an empty index would hide every tree match for the rest of the
      // repo's worktrees (Review-Gemini 1043 r1 #3). This head just gets no tree match (fail closed); the next one rescans.
      if (out === null) return no;
      byTree = new Map(); // tree -> commits on ref carrying it
      for (const line of out.split(/\r?\n/)) {
        const [t, c] = line.trim().split(" ");
        if (t && c) byTree.set(t, [...(byTree.get(t) ?? []), c]);
      }
      treeCache.set(tip, byTree);
    }
    // The matching commit must not be one head already contains: an empty commit, or work reverted back to the fork
    // point, has the base's tree but merged nothing. A merge-base error skips the commit (fail closed).
    for (const c of (byTree.get(tree) ?? []).slice(0, 8)) {
      const mb = tryGit(git, ["merge-base", c, head], repoRoot)?.trim();
      if (!mb) return no;
      if (mb !== c) return { merged: true, how: "tree", ref };
    }
  }
  // git cherry last: it patch-ids every upstream commit since the fork point, the slow check on old branches.
  for (const [ref, tip] of tips) {
    const out = tryGit(git, ["cherry", ref, head], repoRoot);
    if (out === null) return no;
    const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.some(l => !l.startsWith("- "))) continue;
    try {
      if (matchingPatches(repoRoot, head, tip, git, treeCache)) {
        return { merged: true, how: lines.length ? "cherry" : "merge-patch", ref };
      }
    } catch {
      return no;
    }
  }
  // idea-978: a squash merge whose base later moved on (tree differs) and whose commits were folded into one (cherry sees
  // no equivalent per commit): compare the branch's combined fork-point diff with each base commit's patch-id. Offline.
  for (const [ref, tip] of tips) {
    if (squashPatchMatch(repoRoot, head, tip, git, treeCache)) return { merged: true, how: "squash-patch", ref };
  }
  return { merged: false, how: null, ref: null };
}

const SQUASH_SCAN_MAX = 1500;
const SQUASH_CHUNK = 250;
const firstWord = (line) => line.trim().split(/\s+/)[0] ?? "";
const withNl = (t) => (t.endsWith("\n") ? t : t + "\n");
/**
 * The verbatim content of a diff: file headers, every added/removed line and the "\ No newline at end of file" markers. git
 * patch-id ignores whitespace, CR and EOF newlines; this does not (split on \n only, so a CR stays part of its line).
 */
const diffBody = (t) =>
  t
    .split("\n")
    .filter((l) => l.startsWith("diff --git ") || l.startsWith("\\ ") || ((l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++ ") && !l.startsWith("--- ")))
    .join("\n");

/**
 * patch-id -> non-merge commits on `ref`, scanned once per sweep (kept in the shared `cache`, like the tree index). Null on a
 * git error, and a null is not cached: a step timeout part way through must not disable the ref for the repo's other worktrees.
 */
function basePatchIds(repoRoot, ref, git, cache) {
  const key = `patch:${ref}`;
  if (cache.has(key)) return cache.get(key);
  // Chunked so no single git output nears defaultGit's buffer cap (a 1500-commit `log -p` is 66 MiB on a big repo); a git error
  // in any chunk disables the ref (fail closed).
  let map = new Map();
  for (let skip = 0; skip < SQUASH_SCAN_MAX; skip += SQUASH_CHUNK) {
    const log = tryGit(git, ["log", "-p", "--format=medium", "--no-ext-diff", "--no-merges", `--skip=${skip}`, `--max-count=${SQUASH_CHUNK}`, ref], repoRoot, { buffer: true });
    if (log === null) {
      map = null;
      break;
    }
    if (!log.trim()) break; // history exhausted
    const ids = tryGit(git, ["patch-id", "--stable"], repoRoot, { input: withNl(log) });
    if (ids === null) {
      map = null;
      break;
    }
    for (const line of ids.split(/\r?\n/)) {
      const [pid, c] = line.trim().split(/\s+/);
      if (pid && c) {
        map.set(pid, [...(map.get(pid) ?? []), c]);
      }
    }
    // A short chunk is the end of history. Count commits (`commit <sha>` headers), not patch-ids: an empty commit has no patch-id and would
    // end the scan early (idea-999).
    if ((log.match(/^commit [0-9a-f]{7,}/gm) ?? []).length < SQUASH_CHUNK) break;
  }
  if (map) cache.set(key, map);
  return map;
}

/**
 * Does a non-merge commit on `ref` that head does not contain carry head's whole fork-point diff, both by patch-id and verbatim
 * (patch-id ignores whitespace, so an unmerged indentation-only commit would otherwise read as merged)? Any git error = no.
 */
function squashPatchMatch(repoRoot, head, ref, git, cache) {
  const mb = tryGit(git, ["merge-base", head, ref], repoRoot)?.trim();
  if (!mb) return false;
  const diff = tryGit(git, ["diff", "--no-ext-diff", mb, head], repoRoot, { buffer: true });
  if (!diff || !diff.trim()) return false; // an empty combined diff merged nothing
  const want = firstWord(tryGit(git, ["patch-id", "--stable"], repoRoot, { input: withNl(diff) }) ?? "");
  if (!want) return false;
  const cands = basePatchIds(repoRoot, ref, git, cache)?.get(want);
  if (!cands) return false;
  const mine = diffBody(diff);
  for (const c of cands.slice(0, 8)) {
    const m2 = tryGit(git, ["merge-base", c, head], repoRoot)?.trim();
    if (!m2 || m2 === c) continue; // head already contains it: not a squash of head's work
    const shown = tryGit(git, ["show", "--format=", "--no-ext-diff", c], repoRoot, { buffer: true });
    if (shown && diffBody(shown) === mine) return true;
  }
  return false;
}

/**
 * How long a recently archived run can hold its checkout (idea-2682 follow-up window). For merged, clean worktrees the
 * sweep deliberately overrides this with the shorter idea-3484 idle rule (SWEEP_IDLE_WORKER_MS, sweepLiveAgentCwds): a
 * worker resumed after its tree was swept gets the graceful `worktree removed` refusal (410), not a broken run.
 */
export const ZERO_COMMIT_HOLD_MS = 24 * 60 * 60_000;

function withinArchiveHold(agent, now, holdMs) {
  const at = typeof agent.archivedAt === "number" ? agent.archivedAt : Date.parse(String(agent.archivedAt ?? ""));
  return !Number.isFinite(at) || now - at < holdMs;
}

function isLiveAgent(a, { now = Date.now(), holdMs = ZERO_COMMIT_HOLD_MS } = {}) {
  if (!a) return false;
  if (a.archivedAt || a.archived) {
    return isAutoArchivedAgent(a) && withinArchiveHold(a, now, holdMs);
  }
  return !(a.status === "closed" && a.resumable !== true && a.lost !== true);
}

/**
 * CWDs held by live or resumable agents, including auto-archived workers during their follow-up window (idea-2682).
 * Lost agents still hold their CWD: the roster represents them as closed with `lost: true`.
 * The worktree sweep uses sweepLiveAgentCwds instead: past SWEEP_IDLE_WORKER_MS an idle finished worker no longer holds a
 * merged clean tree, even inside this follow-up window (idea-3484 overrides idea-2682 there on purpose; see ZERO_COMMIT_HOLD_MS).
 */
export function liveAgentCwds(agents, { now = Date.now(), holdMs = ZERO_COMMIT_HOLD_MS } = {}) {
  const out = [];
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!isLiveAgent(a, { now, holdMs })) continue;
    const cwd = String(a.cwd ?? a.config?.cwd ?? "").trim();
    if (cwd) out.push(cwd);
  }
  return out;
}

/**
 * Agent IDs of live or resumable runs (same liveness predicate as liveAgentCwds). Used by managed scratch cleanup
 * (idea-2463) so a scratch dir created or reused by a live run whose cwd is elsewhere is never swept out from under it.
 */
export function liveAgentIds(agents, { now = Date.now(), holdMs = ZERO_COMMIT_HOLD_MS } = {}) {
  const out = [];
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!isLiveAgent(a, { now, holdMs })) continue;
    const id = String(a.id ?? "").trim();
    if (id) out.push(id);
  }
  return out;
}

/**
 * idea-3484: a worker idle (or auto-archived in its follow-up window) for this long no longer holds its worktree for the
 * sweep. Config: VS_SWEEP_IDLE_WORKER_HOURS (hours; 0/off disables the rule; anything unparseable disables it too).
 */
export const SWEEP_IDLE_WORKER_MS = 6 * 60 * 60_000;

export function sweepIdleWorkerMs(env = process.env) {
  const raw = String(env?.VS_SWEEP_IDLE_WORKER_HOURS ?? "").trim();
  if (!raw) return SWEEP_IDLE_WORKER_MS;
  const h = Number(raw);
  return Number.isFinite(h) && h > 0 ? h * 60 * 60_000 : null;
}

const NON_WORKER_PROFILE = /^\s*(lead|brainstorm|buddy|overlord)\b/i;
const stamp = (v) => (typeof v === "number" ? v : Date.parse(String(v ?? "")));

/**
 * idea-3484: is this roster record a worker that finished long ago (idle, or auto-archived), so its cwd should not keep its
 * worktree for the sweep? Fail closed (false = still live): any non-worker role or Lead/Buddy/Overlord profile, any status
 * but idle, an open tool or pending permission, no readable activity time, or activity newer than `idleMs`. Merged + clean
 * is the sweep's own verdict afterwards (unmerged / dirty trees are kept whatever this says), and the worktreeInUse probe
 * still keeps a tree a process sits in.
 */
export function idleFinishedWorker(agent, { now = Date.now(), idleMs = sweepIdleWorkerMs() } = {}) {
  if (!agent || !(Number.isFinite(idleMs) && idleMs > 0) || !Number.isFinite(now)) return false;
  if (agent.labels?.role !== "worker" || NON_WORKER_PROFILE.test(String(agent.labels?.profile ?? ""))) return false;
  if (agent.archivedAt || agent.archived) {
    if (!isAutoArchivedWorker(agent)) return false;
  } else if (agent.status !== "idle") return false;
  if (agent.bgHeld) return false; // idea-631: a background shell still runs in the park (review M2)
  if (agent.openToolSince || !Array.isArray(agent.pendingPermissions) || agent.pendingPermissions.length) return false;
  const times = [agent.lastActivityAt, agent.lastProgressAt, agent.lastPromptAt, agent.updatedAt, agent.archivedAt].map(stamp).filter(Number.isFinite);
  if (!times.length) return false;
  return now - Math.max(...times) >= idleMs;
}

/**
 * idea-3484: the live cwds the worktree sweep honours (CLI, server auto-sweep, owner sweep card): liveAgentCwds minus
 * idleFinishedWorker records. Holds (holdAgentCwds) keep the full live set.
 */
export function sweepLiveAgentCwds(agents, { now = Date.now(), holdMs = ZERO_COMMIT_HOLD_MS, idleMs = sweepIdleWorkerMs() } = {}) {
  const list = Array.isArray(agents) ? agents : [];
  return liveAgentCwds(list.filter((a) => !idleFinishedWorker(a, { now, idleMs })), { now, holdMs });
}

/**
 * idea-3793: the live agent IDs the scratch sweep honours: liveAgentIds minus idleFinishedWorker records,
 * reusing the same idleFinishedWorker rule as sweepLiveAgentCwds (idea-3484).
 */
export function sweepLiveAgentIds(agents, { now = Date.now(), holdMs = ZERO_COMMIT_HOLD_MS, idleMs = sweepIdleWorkerMs() } = {}) {
  const list = Array.isArray(agents) ? agents : [];
  return liveAgentIds(list.filter((a) => !idleFinishedWorker(a, { now, idleMs })), { now, holdMs });
}

/** idea-1043: For worktrees with no own commit, hold CWDs for other kinds of recent archives as well. */
export function holdAgentCwds(agents, { now = Date.now(), holdMs = ZERO_COMMIT_HOLD_MS } = {}) {
  const out = liveAgentCwds(agents, { now, holdMs });
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!a || !(a.archivedAt || a.archived) || isAutoArchivedAgent(a) || !withinArchiveHold(a, now, holdMs)) continue;
    const cwd = String(a.cwd ?? a.config?.cwd ?? "").trim();
    if (cwd) out.push(cwd);
  }
  return out;
}

/**
 * idea-1043: did anyone ever commit in this worktree? Read from its HEAD reflog (`<gitdir>/logs/HEAD`): a commit, amend,
 * cherry-pick, revert, am, rebase pick or a real (non fast-forward) merge counts; checkouts, resets and fast-forwards do
 * not. A tree made at origin/main for a read-only measurement has none, so "merged by ancestry" says nothing about it
 * being done. Unreadable reflog: null (callers treat it as zero-commit, the stricter side).
 */
export function worktreeHasOwnCommit(wtPath) {
  const gd = worktreeGitDir(wtPath);
  if (!gd) return null;
  let text;
  try {
    text = readFileSync(resolve(gd, "logs", "HEAD"), "utf8");
  } catch {
    return null;
  }
  return reflogHasOwnCommit(text);
}

/**
 * idea-2040: did anyone ever commit on `branch`? Read from the branch's own reflog (`<common dir>/logs/refs/heads/<branch>`,
 * written by a commit in any worktree): the same entries as worktreeHasOwnCommit. A branch created at origin/main and never
 * committed on is "merged" by ancestry alone, so the scratch sweep needs this. Unreadable: null (callers keep).
 */
export function branchHasOwnCommit(repoRoot, branch, { git = defaultGit } = {}) {
  const b = String(branch ?? "");
  if (!b || b.split("/").some((seg) => !seg || seg === "." || seg === "..")) return null;
  const common = tryGit(git, ["rev-parse", "--git-common-dir"], repoRoot)?.trim();
  if (!common) return null;
  let text;
  try {
    text = readFileSync(resolve(repoRoot, common, "logs", "refs", "heads", ...b.split("/")), "utf8");
  } catch {
    return null;
  }
  return reflogHasOwnCommit(text);
}

/** True when some cwd in `cwds` is `wtPath` or inside it. Conservative: a cwd that cannot be resolved yet
 *  (realpath fails) but is lexically inside still holds the tree, so a live agent's worktree is never removed. */
export const cwdHoldsWorktree = (wtPath, cwds) => (cwds ?? []).some((c) => c && (isInside(c, wtPath) || lexInside(c, wtPath)));

/**
 * idea-2253: how long a worktree's own git activity (HEAD / index / reflog / merge state mtimes) holds it. A lead whose roster
 * cwd is the main checkout but who merges in a merge worktree leaves no roster trace there; its git writes do.
 */
export const GIT_ACTIVITY_HOLD_MS = 6 * 60 * 60_000;
// An operation in progress (merge, cherry-pick, revert, rebase, bisect, a held index/HEAD lock) holds the tree at any age.
const GIT_OP_MARKERS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "index.lock", "HEAD.lock"];
const GIT_HEAD_REFLOG = join("logs", "HEAD");
const GIT_ACTIVITY_FILES = ["HEAD", "index", GIT_HEAD_REFLOG, "ORIG_HEAD", "FETCH_HEAD", "COMMIT_EDITMSG", "AUTO_MERGE"];
const REFLOG_TAIL_BYTES = 4096;
const REFLOG_MAX_TAIL_BYTES = 1024 * 1024;
const REFLOG_ENTRY_HEAD_RE = /^(?:[0-9a-f]{40} [0-9a-f]{40}|[0-9a-f]{64} [0-9a-f]{64}) .*<[^>]*> (\d{1,12}) [+-]\d{4}$/;

/**
 * Timestamp (epoch ms) of the last entry in a reflog file, reading only its tail (so `git gc` rewriting the file mtime
 * does not make an idle worktree look active). Returns null for a missing or empty file (no signal), falls back to the
 * file's mtime when a non-empty file's last entry cannot be parsed, and returns undefined when unreadable (fail closed).
 */
function reflogLastEntryMs(file) {
  let fd;
  try {
    fd = openSync(file, "r");
  } catch (e) {
    return e?.code === "ENOENT" ? null : undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return undefined;
    if (st.size === 0) return null;
    let win = Math.min(st.size, REFLOG_TAIL_BYTES);
    while (true) {
      const start = Math.max(0, st.size - win);
      const len = st.size - start;
      const buf = Buffer.allocUnsafe(len);
      let got = 0;
      while (got < len) {
        const n = readSync(fd, buf, got, len - got, start + got);
        if (n <= 0) return st.mtimeMs;
        got += n;
      }
      const trimmed = buf.toString("utf8").replace(/[\r\n]+$/, "");
      if (!trimmed) {
        if (start === 0 || win >= REFLOG_MAX_TAIL_BYTES) return st.mtimeMs;
        win = Math.min(st.size, win * 4);
        continue;
      }
      const nl = trimmed.lastIndexOf("\n");
      if (nl < 0 && start > 0) {
        if (win >= REFLOG_MAX_TAIL_BYTES) return st.mtimeMs;
        win = Math.min(st.size, win * 4);
        continue;
      }
      const last = nl >= 0 ? trimmed.slice(nl + 1) : trimmed;
      const tab = last.indexOf("\t");
      const head = tab >= 0 ? last.slice(0, tab) : last;
      const m = REFLOG_ENTRY_HEAD_RE.exec(head);
      if (!m) return st.mtimeMs;
      const ms = Number(m[1]) * 1000;
      return Number.isFinite(ms) ? ms : st.mtimeMs;
    }
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

/**
 * idea-2253: cwds of every process this user can inspect (Linux /proc/<pid>/cwd). null = unknown (callers keep): /proc
 * unreadable, or a cwd read failing with anything but "gone" / "not allowed". A process that exits mid-scan is skipped, and
 * so is one we may not inspect (EACCES/EPERM): another user's process, or a non-dumpable one of ours (ssh-agent, systemd
 * --user). Agents and their shells are ordinary dumpable processes of this user, so they are always readable.
 * Other platforms (incl. Windows, idea-3478): [] — Node/PowerShell expose no safe, privilege-free API to read arbitrary
 * other processes' cwds (Win32_Process omits cwd; reading the remote PEB requires NtQueryInformationProcess / SeDebug).
 * On Windows the OS enforces mandatory directory-cwd locking (rename/remove fails closed with EBUSY/EPERM when a process
 * sits inside the tree), alongside the git-op and 6h git-activity holds.
 */
export function readProcessCwds({ procRoot = "/proc", platform = process.platform } = {}) {
  if (platform !== "linux") return [];
  let names;
  try {
    names = readdirSync(procRoot);
  } catch {
    return null;
  }
  const out = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      out.push(readlinkSync(join(procRoot, name, "cwd")));
    } catch (e) {
      if (e?.code === "ENOENT" || e?.code === "ESRCH" || e?.code === "EACCES" || e?.code === "EPERM") continue;
      return null;
    }
  }
  return out;
}

/**
 * idea-2253: is a live agent using `wtPath` even though no roster cwd points at it? Signals, cheapest first:
 *   git-op-in-progress   a merge / cherry-pick / revert / rebase / bisect is under way, or index.lock / HEAD.lock is held;
 *   recent-git-activity  the worktree's HEAD, index or merge files changed within `activityMs`, or logs/HEAD's last entry
 *                        timestamp is within `activityMs` (or in the future). logs/HEAD reads only the file tail so `git gc`
 *                        rewriting its mtime does not hold idle trees; an unparseable non-empty log falls back to mtime,
 *                        and an empty or missing log gives no signal;
 *   live-process         some process's cwd is the worktree or inside it (Linux /proc; `procCwds` seam).
 * Returns the keep reason or null. Anything unreadable returns "in-use-unknown" (fail closed: keep).
 */
export function worktreeInUse(wtPath, { now = Date.now(), activityMs = GIT_ACTIVITY_HOLD_MS, procCwds = readProcessCwds } = {}) {
  const gd = worktreeGitDir(wtPath);
  if (!gd) return "in-use-unknown";
  try {
    if (!statSync(gd).isDirectory()) return "in-use-unknown";
  } catch {
    return "in-use-unknown";
  }
  for (const m of GIT_OP_MARKERS) {
    try {
      if (lstatSync(join(gd, m), { throwIfNoEntry: false })) return "git-op-in-progress";
    } catch {
      return "in-use-unknown";
    }
  }
  if (activityMs > 0) {
    for (const f of GIT_ACTIVITY_FILES) {
      const p = join(gd, f);
      if (f === GIT_HEAD_REFLOG) {
        const ts = reflogLastEntryMs(p);
        if (ts === undefined) return "in-use-unknown";
        if (ts !== null && now - ts < activityMs) return "recent-git-activity";
        continue;
      }
      let st;
      try {
        st = statSync(p, { throwIfNoEntry: false });
      } catch {
        return "in-use-unknown";
      }
      if (st && now - st.mtimeMs < activityMs) return "recent-git-activity";
    }
  }
  let cwds;
  try {
    cwds = procCwds();
  } catch {
    cwds = null;
  }
  if (!Array.isArray(cwds)) return "in-use-unknown";
  const real = normPath(wtPath);
  const lex = lexKey(wtPath);
  const under = (c, p) => p && (c === p || c.startsWith(p + "/"));
  for (const raw of cwds) {
    const c = String(raw ?? "").replace(/ \(deleted\)$/, "").replace(/\\/g, "/").replace(/\/+$/, "");
    const k = process.platform === "win32" ? c.toLowerCase() : c;
    if (under(k, real) || under(k, lex)) return "live-process";
  }
  return null;
}

function archiveHoldReason(paths, agents, { now, holdMs = ZERO_COMMIT_HOLD_MS }) {
  const holders = (Array.isArray(agents) ? agents : []).filter((a) => {
    if (!isLiveAgent(a, { now, holdMs })) return false;
    const cwd = String(a.cwd ?? a.config?.cwd ?? "").trim();
    return cwd && paths.some((p) => cwdHoldsWorktree(p, [cwd]));
  });
  if (!holders.length) return "live-cwd";
  if (!holders.every((a) => (a.archivedAt || a.archived) && isAutoArchivedAgent(a))) return "live-cwd";
  let until = -Infinity;
  for (const a of holders) {
    const at = typeof a.archivedAt === "number" ? a.archivedAt : Date.parse(String(a.archivedAt ?? ""));
    if (Number.isFinite(at)) until = Math.max(until, at + holdMs);
  }
  return Number.isFinite(until) ? `auto-archive follow-up hold until ${new Date(until).toISOString()}` : "live-cwd";
}

function holdingAgentIdsFor(paths, agents, { now, holdMs = ZERO_COMMIT_HOLD_MS }) {
  const ids = [];
  for (const a of Array.isArray(agents) ? agents : []) {
    if (!isLiveAgent(a, { now, holdMs })) continue;
    const cwd = String(a.cwd ?? a.config?.cwd ?? "").trim();
    if (cwd && paths.some((p) => cwdHoldsWorktree(p, [cwd]))) {
      const id = String(a.id ?? "").trim();
      if (id) ids.push(id);
    }
  }
  return ids;
}

/**
 * Call before the first destructive step and hold through removal (or atomic move-to-trash). Runner create/unarchive take
 * the same lock. `pick(agents, { now })` chooses the cwds that hold (default liveAgentCwds: the full live set, for scratch
 * and R1 retention); the merged-worktree sweep passes sweepLiveAgentCwds so idle finished workers do not hold (idea-3484 H1).
 * `explainArchiveHold` (idea-2785 L3): when every holding agent is an auto-archived worker in its follow-up window, return
 * `auto-archive follow-up hold until <ISO>` instead of the generic `live-cwd`.
 */
export function lockUnusedWorktree(wtPath, { env = process.env, alsoHold = [], alsoHoldAgentIds = [], pick = liveAgentCwds, pickIds = sweepLiveAgentIds, explainArchiveHold = false } = {}) {
  const home = runnerHome(env);
  let release;
  let reason;
  let holdingAgentIds = [];
  try {
    if (isForbiddenRealHome(home)) throw new Error("runner home unavailable to tests");
    release = acquireWorktreeRunLock(join(home, "agents"));
    if (!release) return { reason: "live-cwd-busy" };
    const agents = listRunnerAgentsSync({ env, requireComplete: true });
    const now = Date.now();
    const cwds = pick(agents, { now });
    if (!Array.isArray(cwds)) throw new Error("live cwd picker returned no list");
    const invalidCwd = cwds.find((cwd) => !isAbsolute(cwd));
    if (invalidCwd) {
      const agent = agents.find((a) => a.cwd?.trim() === invalidCwd && pick([a], { now }).length);
      throw new Error(`relative cwd in ${agent.id}.jsonl`);
    }
    const targets = [wtPath, ...alsoHold];
    if (targets.some((path) => cwdHoldsWorktree(path, cwds))) {
      holdingAgentIds = holdingAgentIdsFor(targets, agents, { now });
      reason = explainArchiveHold ? archiveHoldReason(targets, agents, { now }) : "live-cwd";
    } else if (alsoHoldAgentIds.length) {
      const liveIds = new Set(pickIds(agents, { now }));
      const hitIds = alsoHoldAgentIds.filter((id) => liveIds.has(id));
      if (hitIds.length) {
        holdingAgentIds = hitIds;
        reason = "live-creator";
      } else return { release };
    } else {
      return { release };
    }
  } catch (err) {
    // A partial roster can hide a run. Keep the diagnostic on one line, without echoing host paths from fs errors.
    const detail = err?.code
      ? `cannot read ${err.path ? basename(err.path) : "runner state"} (${err.code})`
      : String(err?.message ?? err).split(/\r?\n/, 1)[0];
    reason = `live-cwd-unknown (${detail})`;
    console.warn(`[vibesquad] worktree cleanup kept checkout: ${reason}`);
  }
  release?.();
  return holdingAgentIds.length ? { reason, holdingAgentIds } : { reason };
}

/**
 * idea-3232: guard scratch worktree teardown (`branch-preview`, `device-deploy`, `preview-hits`) so a live lead/agent
 * whose cwd sits inside `scratchPath` never gets a `"worktree removed"` error. When `<runnerHome>/agents` exists, takes
 * `lockUnusedWorktree` and refuses removal while any live/resumable agent holds the path, returning its IDs.
 * When no runner agents directory exists yet, no runner agent can hold the scratch checkout.
 */
export function guardScratchWorktreeRemoval(scratchPath, { env = process.env, warn = defaultStderrWarn } = {}) {
  const home = runnerHome(env);
  if (!existsSync(join(home, "agents"))) return { ok: true, release: () => {} };
  const guard = lockUnusedWorktree(scratchPath, { env, explainArchiveHold: true });
  if (guard.reason) {
    const who = guard.holdingAgentIds?.length ? `: ${guard.holdingAgentIds.join(", ")}` : "";
    warn?.(`scratch worktree kept (${guard.reason}${who}): ${scratchPath}`);
    return { ok: false, reason: guard.reason, holdingAgentIds: guard.holdingAgentIds ?? [] };
  }
  return { ok: true, release: guard.release };
}

export const DEFERRED_SCRATCH_CLEANUP_DELAY_MS = 30_000;
export const DEFERRED_SCRATCH_CLEANUP_MAX_DELAY_MS = 5 * 60_000;
export const DEFERRED_SCRATCH_CLEANUP_MAX_ATTEMPTS = 120;
const deferredScratchCleanups = new Map();

function deferredCleanupKey(scratchPath) {
  const abs = resolve(String(scratchPath));
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/** Cancel any pending deferred retry for `scratchPath` (e.g. when a new preview/verify reuses the path or removal succeeded). */
export function cancelDeferredScratchCleanup(scratchPath) {
  if (!scratchPath) return false;
  const key = deferredCleanupKey(scratchPath);
  const entry = deferredScratchCleanups.get(key);
  if (!entry) return false;
  if (entry.timer) clearTimeout(entry.timer);
  deferredScratchCleanups.delete(key);
  return true;
}

/**
 * Re-queue a skipped scratch worktree cleanup (when `guardScratchWorktreeRemoval` refused removal because a live
 * agent held the checkout) so it is retried with bounded exponential backoff instead of silently dropped forever.
 * Uses unref'd timers so pending retries never keep the server or test process alive.
 */
export function scheduleDeferredScratchCleanup(
  scratchPath,
  attemptFn,
  {
    delayMs = DEFERRED_SCRATCH_CLEANUP_DELAY_MS,
    maxDelayMs = DEFERRED_SCRATCH_CLEANUP_MAX_DELAY_MS,
    maxAttempts = DEFERRED_SCRATCH_CLEANUP_MAX_ATTEMPTS,
  } = {},
) {
  if (!scratchPath || typeof attemptFn !== "function") return false;
  const key = deferredCleanupKey(scratchPath);
  cancelDeferredScratchCleanup(scratchPath);
  const entry = {
    scratchPath: resolve(String(scratchPath)),
    attemptFn,
    attempts: 0,
    delayMs: Math.max(1, delayMs),
    maxDelayMs: Math.max(1, maxDelayMs),
    maxAttempts: Math.max(1, maxAttempts),
    timer: null,
  };
  const runOnce = () => {
    if (deferredScratchCleanups.get(key) !== entry) return { removed: true };
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (!existsSync(entry.scratchPath)) {
      deferredScratchCleanups.delete(key);
      return { removed: true };
    }
    entry.attempts += 1;
    let res = null;
    try {
      res = entry.attemptFn();
    } catch {
      res = { removed: false };
    }
    if (res?.removed || !existsSync(entry.scratchPath)) {
      if (deferredScratchCleanups.get(key) === entry) deferredScratchCleanups.delete(key);
      return { removed: true };
    }
    if (deferredScratchCleanups.get(key) !== entry) return { removed: false };
    if (entry.attempts >= entry.maxAttempts) {
      deferredScratchCleanups.delete(key);
      return { removed: false };
    }
    entry.delayMs = Math.min(entry.delayMs * 2, entry.maxDelayMs);
    arm();
    return { removed: false };
  };
  const arm = () => {
    entry.timer = setTimeout(runOnce, entry.delayMs);
    entry.timer.unref?.();
  };
  entry.runOnce = runOnce;
  deferredScratchCleanups.set(key, entry);
  arm();
  return true;
}

/** Run one immediate retry pass across all queued deferred scratch cleanups (test seam / manual flush). */
export function flushDeferredScratchCleanups() {
  const entries = [...deferredScratchCleanups.values()];
  let removed = 0;
  for (const entry of entries) {
    if (entry.runOnce()?.removed) removed += 1;
  }
  return { attempted: entries.length, removed, remaining: deferredScratchCleanups.size };
}

/** List scratch paths currently queued for deferred cleanup retry. */
export function pendingDeferredScratchCleanups() {
  return [...deferredScratchCleanups.values()].map((e) => e.scratchPath);
}

/**
 * `refs` minus any ref at the same commit as an earlier one (local master == origin/master: test it once) and any ref
 * that is an ancestor of another listed ref. A ref that
 * does not resolve is kept, so mergedStatus still sees it (and fails closed on it).
 */
function distinctRefs(repoRoot, refs, git) {
  const seen = new Set();
  const out = [];
  for (const ref of refs ?? []) {
    const id = tryGit(git, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repoRoot)?.trim();
    if (!id) {
      out.push({ ref, id: null });
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ ref, id });
  }
  // idea-1059: a ref that is an ancestor of another (a stale local main behind origin/main) adds no merged verdict the newer
  // ref lacks, but costs a full cherry + squash diff per unmerged worktree against a far-back fork point (EFI: a 5 MB diff
  // each, ~100 worktrees, minutes). Drop it. Unresolved refs and refs that diverged are kept.
  return out
    .filter((a) => !a.id || !out.some((b) => b !== a && b.id && b.id !== a.id && tryGit(git, ["merge-base", "--is-ancestor", a.id, b.id], repoRoot) !== null))
    .map((a) => a.ref);
}

/** The worktree's private git dir (from its `.git` file), or null. */
function worktreeGitDir(wtPath) {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(resolve(wtPath, ".git"), "utf8"));
    return m ? resolve(wtPath, m[1].trim()) : null;
  } catch {
    return null;
  }
}

/**
 * Fresh: created less than `graceMs` ago (its `.git` file's mtime) and HEAD never moved to another commit since then.
 * `git worktree add -b` writes two reflog lines (the creation, from the zero id, and a no-op "reset: moving to HEAD"), so
 * entries from the zero id or with old == new do not count. An unreadable age or reflog reads as fresh (kept).
 */
function isFreshWorktree(wtPath, now, graceMs) {
  if (!(graceMs > 0)) return false;
  let age;
  try {
    age = now - statSync(resolve(wtPath, ".git")).mtimeMs;
  } catch {
    return true; // unreadable: treat as fresh (kept)
  }
  if (age >= graceMs) return false;
  try {
    const lines = readFileSync(resolve(worktreeGitDir(wtPath), "logs", "HEAD"), "utf8").split(/\r?\n/).filter(Boolean);
    return !lines.some((l) => {
      const [oldId, newId] = l.split(" ");
      return !/^0+$/.test(oldId) && oldId !== newId;
    });
  } catch {
    return true;
  }
}

/**
 * Windows: prefix an absolute path with `\\?\` so node's fs APIs handle paths beyond MAX_PATH (~260 chars) — deep build
 * output like `src-tauri/gen/android/app/build/intermediates/...` (idea-514). The prefix also disables `..` normalization
 * (irrelevant here: every caller passes an already-resolved absolute path). A `\\.\` device path is passed through unchanged
 * (it is already absolute and long-path safe); empty input is rejected. Idempotent; a no-op on other platforms.
 */
export function toLongPath(p) {
  if (typeof p !== "string" || p.trim() === "") throw new TypeError("toLongPath: empty path");
  if (process.platform !== "win32") return p;
  if (p.startsWith("\\\\.\\")) return p; // Win32 device namespace
  const abs = resolve(p);
  if (abs.startsWith("\\\\?\\")) return abs;
  if (abs.startsWith("\\\\")) return "\\\\?\\UNC\\" + abs.slice(2);
  return "\\\\?\\" + abs;
}

/** Throw (code EESCAPE) unless `p` resolves (realpath) inside the normalized worktree root `wtRoot`; unresolvable = escape. */
function assertRealInside(p, wtRoot) {
  const real = normPath(p);
  if (!wtRoot || !real || !(real === wtRoot || real.startsWith(wtRoot + "/"))) {
    throw Object.assign(new Error(`removal escaped the worktree: ${p}`), { code: "EESCAPE" });
  }
}

/** idea-1059: a sweep step past its budget stops here (code ETIMEDOUT); the walk callers fail closed (nothing removed by git). */
function checkDeadline(deadline) {
  if (Date.now() > deadline) throw Object.assign(new Error("sweep step timed out"), { code: "ETIMEDOUT" });
}

/**
 * Delete `abs` without ever following a symlink or junction (a link is unlinked, never recursed into). `wtRoot` is the
 * worktree root as normalized by normPath (realpath). Before acting on any entry its parent folder must resolve inside
 * `wtRoot`, and before a directory is read the directory itself must too: a folder swapped for a junction mid-walk
 * (between a readdir and the descent into a child) resolves outside, so the walk aborts (throws EESCAPE) instead of
 * following it. `onListed(abs, names)` is a test seam called right after each readdir.
 */
export function removeTreeNoFollow(abs, wtRoot, onListed, deadline = Infinity, onBeat = null) {
  checkDeadline(deadline);
  onBeat?.();
  abs = toLongPath(abs);
  assertRealInside(dirname(abs), wtRoot);
  let st;
  try {
    st = lstatSync(abs);
  } catch (e) {
    if (e?.code === "ENOENT") return;
    throw e;
  }
  if (st.isSymbolicLink()) {
    unlinkLinkOnly(abs);
    return;
  }
  if (!st.isDirectory()) {
    try {
      unlinkSync(abs);
    } catch {
      chmodSync(abs, 0o666); // read-only build artifacts on Windows
      unlinkSync(abs);
    }
    return;
  }
  assertRealInside(abs, wtRoot); // a directory swapped for a junction since the lstat resolves outside here
  const names = readdirSync(abs);
  onListed?.(abs, names);
  // Each child re-checks its parent (`abs`) at its own entry, so `abs` swapped for a junction now aborts the walk.
  for (const name of names) removeTreeNoFollow(join(abs, name), wtRoot, onListed, deadline, onBeat);
  rmdirSync(abs);
}

/** Unlink a symlink or junction itself (never its target); throws when neither works. */
function unlinkLinkOnly(p) {
  p = toLongPath(p);
  try {
    unlinkSync(p);
  } catch {
    rmdirSync(p); // a junction: non-recursive, removes only the link
  }
}

/**
 * Detach every untracked link (symlink or junction) anywhere in the worktree, e.g. a gitignored node_modules junction into
 * the main checkout, which worktreeDirt never lists: `git worktree remove` deletes ignored content and must never reach a
 * link's target. Walks without following links. A link git tracks (mode 120000) is left alone: git removes a symlink
 * without following it. Fails closed: a read error, a git error, an unlink that fails or a link still present afterwards
 * throws, so the caller removes nothing.
 * Containment (idea-544, the removeTreeNoFollow pattern): each directory must resolve (realpath) inside the worktree right
 * before it is read, and each link's parent right before it is unlinked. A folder swapped for a junction after the readdir
 * that listed it resolves outside, so the walk throws EESCAPE instead of collecting (and later unlinking) links outside.
 * `onListed(dir, entries)` is a test seam called right after each readdir.
 */
function detachUntrackedLinks(wtPath, { git, unlinkLink = unlinkLinkOnly, onListed, deadline = Infinity, onBeat = null } = {}) {
  const wtRoot = normPath(wtPath);
  const links = [];
  const walk = (dir) => {
    checkDeadline(deadline);
    onBeat?.();
    assertRealInside(toLongPath(dir), wtRoot);
    const entries = readdirSync(toLongPath(dir), { withFileTypes: true });
    onListed?.(dir, entries);
    for (const d of entries) {
      const p = join(dir, d.name);
      if (dir === wtPath && d.name === ".git") continue;
      if (d.isSymbolicLink()) links.push(p);
      else if (d.isDirectory()) walk(p);
      else if (!d.isFile() && lstatSync(toLongPath(p)).isSymbolicLink()) links.push(p);
    }
  };
  walk(wtPath);
  if (!links.length) return;
  const tracked = new Set();
  for (const e of String(git(["ls-files", "-s", "-z"], wtPath) ?? "").split("\0")) {
    const tab = e.indexOf("\t");
    if (tab > 0 && e.startsWith("120000 ")) tracked.add(e.slice(tab + 1));
  }
  for (const p of links) {
    onBeat?.();
    if (tracked.has(relative(wtPath, p).replace(/\\/g, "/"))) continue;
    assertRealInside(dirname(toLongPath(p)), wtRoot); // an ancestor swapped for a junction since the walk resolves outside
    unlinkLink(p);
    let still = true;
    try {
      lstatSync(toLongPath(p));
    } catch (e) {
      if (e?.code === "ENOENT") still = false;
    }
    if (still) throw Object.assign(new Error(`link still attached: ${p}`), { code: "ELINK" });
  }
}

/**
 * The absolute path of build-output entry `rel` when it is safe to delete without following links: lexically under
 * `wtPath` (not the root itself), and its parent folder resolves (realpath) inside the worktree, so no link sits on the
 * way. The entry itself may be a link (removeTreeNoFollow only unlinks it). Else null (left alone).
 */
function buildOutputTarget(wtPath, rel) {
  const base = resolve(wtPath);
  const abs = resolve(base, rel);
  const lex = (p) => {
    const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  if (!lex(abs).startsWith(lex(base) + "/")) return null;
  if (!isInside(dirname(abs), base)) return null;
  return abs;
}

const restoreSleepBuf = new Int32Array(new SharedArrayBuffer(4));

function acquireRestoreLock(agentsDir, waitMs = 2000) {
  const end = Date.now() + waitMs;
  for (;;) {
    const rel = acquireWorktreeRunLock(agentsDir);
    if (rel) return rel;
    const left = end - Date.now();
    if (left <= 0) return null;
    Atomics.wait(restoreSleepBuf, 0, 0, Math.min(20, left));
  }
}

/**
 * Remove one swept worktree and keep its branch. Under the runner lock, checks live cwds, `inUseProbe`, and
 * `approveRemoval`, then atomically moves the checkout to a sibling trash path (`git worktree move`) and releases the lock
 * right away so slow build-output deletes and `git worktree remove` never block unrelated spawns past the 10s retry window
 * (idea-2785 M1). On failure or leftover orphan dir, moves the checkout back to `wtPath` if nothing replaced it.
 * Falls back to in-place removal under the lock when `git worktree move` refuses submodules.
 * Returns { removed: true } or { removed: false, reason }.
 */
export function removeSweptWorktree(
  repoRoot,
  wtPath,
  { git = defaultGit, buildOutput = [], unlinkLink, force = false, onListed, onLinkWalkListed, deadline = Infinity, env = process.env, approveRemoval = null, livePick, inUseProbe = null } = {},
) {
  const guard = lockUnusedWorktree(wtPath, { env, ...(livePick ? { pick: livePick } : {}) });
  if (guard.reason) return { removed: false, reason: guard.reason };
  const agentsDir = join(runnerHome(env), "agents");
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    guard.release();
  };
  const beatIfDue = () => {
    if (!released) guard.release.beat?.(false);
  };
  const probeInUse = (target = wtPath) => {
    if (typeof inUseProbe !== "function") return null;
    try {
      return inUseProbe(target) || null;
    } catch {
      return "in-use-unknown";
    }
  };
  const wtAbs = resolve(wtPath);
  const longPaths = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
  let workPath = wtPath;
  let moved = false;
  const restoreIfMoved = () => {
    if (!moved) return;
    // Best-effort retake of the worktree-run lock (up to 2s) around the restore so a waking runner normally sees an atomic
    // transition from trashPath back to wtPath. If contention exceeds 2s, acquireRestoreLock returns null and we still restore
    // without the lock rather than stranding the checkout in trash; runner `_wakeLocked` handles that fallback race via its
    // post-trash-scan `statSync(cwd)` re-check.
    const releaseRestore = released ? acquireRestoreLock(agentsDir) : null;
    try {
      if (!existsSync(toLongPath(wtPath))) {
        git([...longPaths, "worktree", "move", workPath, wtPath], repoRoot);
      }
    } catch {
      // Leave at trash path for diagnostics rather than clobbering anything at wtPath.
    } finally {
      releaseRestore?.();
    }
    moved = false;
  };
  try {
    // U9 L1: check in-use before unlinking node_modules / build output so an active worktree never loses its deps.
    const busyBefore = probeInUse(wtPath);
    if (busyBefore) return { removed: false, reason: busyBefore };
    if (approveRemoval && !approveRemoval()) return { removed: false, reason: "target-changed" };
    // idea-2785 M1: move the worktree out of its live path while holding the lock, then release before the slow delete.
    const trashPath = join(dirname(wtAbs), `.vs-trash-${basename(wtAbs)}-${process.pid}-${Date.now()}`);
    try {
      git([...longPaths, "worktree", "move", wtPath, trashPath], repoRoot);
      workPath = trashPath;
      moved = true;
      release();
    } catch (e) {
      const msg = String(e?.stderr ?? e?.message ?? e);
      if (!/submodules/i.test(msg)) {
        return { removed: false, reason: gitError(e) };
      }
      // Submodule worktrees cannot be moved by git: fall back to removing in-place under the lock.
    }
    try {
      const workRoot = normPath(workPath);
      beatIfDue();
      // idea-1090: the root node_modules/.venv junctions first, by name (detachUntrackedLinks below would also find them).
      detachDependencyLinks(resolve(workPath), { unlinkLink });
      for (const rel of buildOutput) {
        beatIfDue();
        // Lexical containment, not realpath: a nested build-output link pointing outside must still be unlinked here,
        // before `git worktree remove` could walk it.
        const abs = buildOutputTarget(workPath, rel);
        if (abs) removeTreeNoFollow(abs, workRoot, onListed, deadline, beatIfDue); // `onListed`: test seam only
      }
      detachUntrackedLinks(resolve(workPath), { git, unlinkLink, onListed: onLinkWalkListed, deadline, onBeat: beatIfDue });
    } catch (e) {
      restoreIfMoved();
      return { removed: false, reason: `build output not removed (${e?.code ?? "error"})` };
    }
    // idea-3482 L1: re-probe right before `git worktree remove` (on the moved trash path too, since a process cwd
    // follows the directory inode across rename(2)). A throw fails closed ("in-use-unknown").
    const busyAfter = probeInUse(workPath);
    if (busyAfter) {
      restoreIfMoved();
      return { removed: false, reason: busyAfter };
    }
    try {
      beatIfDue();
      // `force` only for R1 retention, after its WIP is committed to refs/vs-archive/<unit> and re-verified.
      // core.longpaths=true: git deletes the whole tree (deep ignored build output included) and must not bail on
      // >260-char paths (idea-514, "Filename too long").
      git(
        [...longPaths, "worktree", "remove", ...(force ? ["--force"] : []), workPath],
        repoRoot,
      );
    } catch (e) {
      restoreIfMoved();
      return { removed: false, reason: gitError(e) };
    }
    // git may drop the worktree's metadata but leave the folder behind (a partial removal). Claim success
    // only when the directory is actually gone; otherwise restore (if moved) and report an orphan for the next sweep.
    if (existsSync(toLongPath(workPath))) {
      restoreIfMoved();
      return { removed: false, reason: "orphan" };
    }
    moved = false;
    return { removed: true };
  } finally {
    release();
  }
}

/** Bytes under `abs`, never following links (a node_modules junction counts as 0). */
export function dirBytesNoFollow(abs) {
  let total = 0;
  const stack = [abs];
  while (stack.length) {
    const p = toLongPath(stack.pop());
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      try {
        for (const name of readdirSync(p)) stack.push(join(p, name));
      } catch {}
    } else total += st.size;
  }
  return total;
}

export const SWEEP_LOCK_FILE = ".vs-sweep.lock";
const SWEEP_LOCK_STALE_MS = 2 * 60 * 60_000;
const SWEEP_LOCK_BEAT_MS = 60_000;
const TAKEOVER_STALE_MS = 60_000;

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};

/**
 * The sanctuary-wide apply lock (`<root>/.vs-sweep.lock`, { pid, at, nonce }), shared by `vs worktree sweep --apply` and
 * the auto-sweep, so two removers never race on `git worktree remove`.
 * - Create is atomic with full content: a private temp file is hard-linked into place (EEXIST when held), so no reader
 *   ever sees an empty or half-written lock.
 * - The holder heartbeats (`release.beat()`, called through the sweep; it bumps the file's mtime at most once a minute).
 *   Stale = the holder's pid is gone, or no heartbeat for staleMs (a hung holder or a reused pid). An unparseable lock is
 *   stale only after staleMs without a heartbeat.
 * - Takeover of a stale lock runs under a second exclusive file (`.takeover`), re-checks staleness there, and only then
 *   unlinks, so two takers never both win. A leftover `.takeover` older than a minute is cleared (that attempt still fails).
 * Returns a release function (with `.beat()` -> false once the lock is no longer ours), or null when another live sweep
 * holds it or the lock can't be written.
 */
export function acquireSweepLock(root = resolveManagedWorktreeRoot(), { pid = process.pid, clock = Date.now, staleMs = SWEEP_LOCK_STALE_MS, alive = pidAlive } = {}) {
  const dir = resolve(root);
  const file = join(dir, SWEEP_LOCK_FILE);
  const nonce = randomUUID();
  const body = JSON.stringify({ pid, at: clock(), nonce });
  const ours = () => {
    try {
      return readFileSync(file, "utf8") === body;
    } catch {
      return false;
    }
  };
  const create = () => {
    const tmp = join(dir, `${SWEEP_LOCK_FILE}.${nonce}.tmp`);
    writeFileSync(tmp, body, { flag: "wx" });
    try {
      linkSync(tmp, file);
      return true;
    } catch (e) {
      if (e?.code === "EEXIST") return false;
      throw e;
    } finally {
      try {
        unlinkSync(tmp);
      } catch {}
    }
  };
  const staleness = () => {
    let st;
    try {
      st = statSync(file);
    } catch (e) {
      return e?.code === "ENOENT" ? "gone" : false;
    }
    let held = null;
    try {
      held = JSON.parse(readFileSync(file, "utf8"));
    } catch {}
    const quiet = !(clock() - st.mtimeMs < staleMs);
    return held ? !alive(held.pid) || quiet : quiet;
  };
  const takeOver = () => {
    const t = `${file}.takeover`;
    try {
      writeFileSync(t, nonce, { flag: "wx" });
    } catch (e) {
      try {
        if (e?.code === "EEXIST" && !(clock() - statSync(t).mtimeMs < TAKEOVER_STALE_MS)) unlinkSync(t);
      } catch {}
      return false;
    }
    try {
      const s = staleness();
      if (s === "gone") return true;
      if (!s) return false;
      unlinkSync(file);
      return true;
    } catch {
      return false;
    } finally {
      try {
        unlinkSync(t);
      } catch {}
    }
  };
  try {
    mkdirSync(dir, { recursive: true });
    if (!create() && !(takeOver() && create())) return null;
  } catch {
    return null;
  }
  let lastBeat = clock();
  const release = () => {
    try {
      if (ours()) unlinkSync(file);
    } catch {}
  };
  release.beat = () => {
    if (!ours()) return false;
    if (clock() - lastBeat >= SWEEP_LOCK_BEAT_MS) {
      try {
        const t = new Date(clock());
        utimesSync(file, t, t);
        lastBeat = clock();
      } catch {
        return false;
      }
    }
    return true;
  };
  return release;
}

/**
 * A `refreshLiveCwds` for sweepMergedWorktrees: reads the roster with `readAgents()` at most every `intervalMs` and returns
 * liveAgentCwds of it, or null (unknown: nothing removed) when the read throws or comes back empty.
 */
export function throttledLiveCwds(readAgents, { intervalMs = 30_000, clock = Date.now, pick = liveAgentCwds } = {}) {
  let at = -Infinity;
  let cwds = null;
  return () => {
    if (clock() - at < intervalMs) return cwds;
    at = clock();
    try {
      const agents = readAgents();
      cwds = Array.isArray(agents) && agents.length ? pick(agents) : null;
    } catch {
      cwds = null;
    }
    return cwds;
  };
}

/** idea-2463: throttledLiveCwds for live/revivable agent IDs (scratch creator guard). */
export function throttledLiveAgentIds(readAgents, { intervalMs = 30_000, clock = Date.now, holdMs = ZERO_COMMIT_HOLD_MS } = {}) {
  return throttledLiveCwds(readAgents, { intervalMs, clock, pick: (agents) => liveAgentIds(agents, { now: clock(), holdMs }) });
}

/** idea-3793: throttledLiveCwds for live agent IDs with the sweep's idleFinishedWorker rule (sweepLiveAgentIds). */
export function throttledSweepLiveAgentIds(readAgents, { intervalMs = 30_000, clock = Date.now, holdMs = ZERO_COMMIT_HOLD_MS, idleMs = sweepIdleWorkerMs() } = {}) {
  return throttledLiveCwds(readAgents, { intervalMs, clock, pick: (agents) => sweepLiveAgentIds(agents, { now: clock(), holdMs, idleMs }) });
}

/** idea-3484: throttledLiveCwds with the sweep's rule (sweepLiveAgentCwds: idle finished workers do not hold). */
export function throttledSweepLiveCwds(readAgents, { intervalMs = 30_000, clock = Date.now, idleMs = sweepIdleWorkerMs() } = {}) {
  return throttledLiveCwds(readAgents, { intervalMs, clock, pick: (agents) => sweepLiveAgentCwds(agents, { now: clock(), idleMs }) });
}

/**
 * A `refreshHoldCwds` for sweepMergedWorktrees: like throttledLiveCwds but returns holdAgentCwds (live + archived < 24h) of
 * the roster, so a worker spawned and auto-archived during a long sweep still holds its zero-commit tree. `readAgents` must
 * include archived records.
 */
export function throttledHoldCwds(readAgents, { intervalMs = 30_000, clock = Date.now, holdMs = ZERO_COMMIT_HOLD_MS } = {}) {
  return throttledLiveCwds(readAgents, { intervalMs, clock, pick: (agents) => holdAgentCwds(agents, { now: clock(), holdMs }) });
}

/** idea-1059: the per-worktree budget of a sweep (merged check, dirt check, build-output delete). */
export const SWEEP_STEP_TIMEOUT_MS = 60_000;

/**
 * `git` bounded by `step.deadline`: each call gets the time left as timeoutMs; a timeout (or no time left) sets step.timedOut.
 * Every call through it is a read-only judgement call that a timeout may kill, so it runs with GIT_OPTIONAL_LOCKS=0: git
 * takes no optional lock (the index refresh of status/diff), and a kill leaves no stale index.lock behind (Review-Gemini 1043 r1).
 */
function stepGit(git, step, clock = Date.now) {
  const withEnv = (opts) => ({ ...(opts ?? {}), env: { ...(opts?.env ?? {}), GIT_OPTIONAL_LOCKS: "0" } });
  if (!Number.isFinite(step.deadline)) return (args, cwd, opts) => git(args, cwd, withEnv(opts));
  return (args, cwd, opts) => {
    const left = step.deadline - clock();
    if (left <= 0) {
      step.timedOut = true;
      throw Object.assign(new Error("sweep step timed out"), { code: "ETIMEDOUT" });
    }
    try {
      return git(args, cwd, { ...withEnv(opts), timeoutMs: left });
    } catch (e) {
      if (e?.code === "ETIMEDOUT" || e?.signal === "SIGTERM" || clock() >= step.deadline) step.timedOut = true;
      throw e;
    }
  };
}

/**
 * Sweep one repo's linked worktrees: remove those that are merged (ancestor / cherry / tree, see mergedStatus), clean (build
 * output aside) and not held by a live agent's cwd. The main checkout, default-branch checkouts, locked and prunable
 * worktrees are never touched. Options:
 *   targetBranch   default branch name; omitted: detectDefaultBranch (main or master). `targetRefs` overrides both.
 *   apply          false (default) reports only.
 *   liveCwds       live agents' cwds (liveAgentCwds). Required to apply: null/undefined keeps every worktree on apply.
 *   holdCwds       cwds that hold a worktree with no commit of its own (holdAgentCwds: live + archived < 24h); kept as
 *                  "in-use-no-commits". Omitted: liveCwds.
 *   sanctuaryRoot  when set, worktrees outside it are kept ("outside-sanctuary").
 *   only           optional predicate on the listed worktree (the auto-sweep's merged-unit filter).
 *   sizes          adds `bytes` to each would-remove/removed result.
 *   refreshLiveCwds  optional () => cwds | null, called right before each removal (see throttledLiveCwds); null or a
 *                  throw keeps the worktree ("live-cwd-unknown").
 *   refreshHoldCwds  optional () => cwds | null (see throttledHoldCwds), called right before removing a worktree with no
 *                  commit of its own: a hit keeps it ("in-use-no-commits"); null or a throw keeps it ("hold-cwd-unknown").
 *   heartbeat      optional () => bool (the sweep lock's beat): called per worktree; false before a removal keeps it
 *                  ("sweep-lock-lost").
 *   stepTimeoutMs  per-worktree budget (SWEEP_STEP_TIMEOUT_MS); past it the worktree is kept ("step-timeout"). 0 = none.
 *   clock          () => ms for the step budget (default Date.now); a test seam so budget tests need no real waiting (apply=false only: removal deadlines stay on Date.now).
 *   onProgress     optional (event) => void: { type: "repo" | "worktree" | "result", ... } as the sweep goes (CLI progress).
 *   approveRemoval optional predicate inside the runner lock, for revalidating a scoped approval.
 *   prune          false skips repo-wide worktree metadata pruning after a scoped apply.
 *   inUseProbe     optional (wtPath) => reason | null (worktreeInUse): checked last before a removal (and before a would-remove);
 *                  a reason keeps the tree, a throw keeps it ("in-use-unknown").
 *   removalLivePick (agents, { now }) => cwds: the roster rule lockUnusedWorktree applies under the runner lock at removal
 *                  (default sweepLiveAgentCwds, idea-3484: idle finished workers do not hold). Pass one with the caller's idleMs.
 * Returns { repoRoot, apply, defaultBranch, refs, results }. Branch refs are never deleted.
 */
export function sweepMergedWorktrees(
  repoRoot,
  {
    targetBranch,
    targetRefs,
    apply = false,
    git = defaultGit,
    liveCwds,
    holdCwds,
    sanctuaryRoot = null,
    only = null,
    sizes = false,
    freshGraceMs = FRESH_GRACE_MS,
    now = Date.now(),
    refreshLiveCwds = null,
    refreshHoldCwds = null,
    heartbeat = null,
    stepTimeoutMs = SWEEP_STEP_TIMEOUT_MS,
    clock = Date.now,
    onProgress = null,
    approveRemoval = null,
    prune = true,
    inUseProbe = null,
    removalLivePick = (agents, { now: t }) => sweepLiveAgentCwds(agents, { now: t }),
  } = {},
) {
  const repoRootAbs = resolve(repoRoot);
  const say = (ev) => {
    try {
      onProgress?.(ev);
    } catch {}
  };
  say({ type: "start", repoRoot: repoRootAbs }); // before the (throttled, 30s-bounded) fetch in detectDefaultBranch
  const def = targetRefs ? { name: targetBranch ?? null, refs: targetRefs } : detectDefaultBranch(repoRoot, { git, preferred: targetBranch });
  const testRefs = distinctRefs(repoRoot, targetRefs ?? sweepBases(def), git);
  const wts = listRepoWorktrees(repoRoot, { git });
  const treeCache = new Map();
  const liveKnown = Array.isArray(liveCwds);
  // Omitted holdCwds = liveCwds (older callers); the CLI and the auto-sweep pass holdAgentCwds of the full roster.
  if (holdCwds === undefined) holdCwds = liveCwds;
  const holdKnown = Array.isArray(holdCwds);
  const results = [];
  let removedAny = false;
  const todo = wts.filter((wt, i) => !(i === 0 || wt.bare || normPath(wt.path) === normPath(repoRootAbs)) && !(only && !only(wt)));
  say({ type: "repo", repoRoot: repoRootAbs, defaultBranch: def.name, worktrees: todo.length });
  todo.forEach((wt, i) => {
    if (heartbeat) heartbeat(); // keep a long sweep's lock fresh (ownership is re-checked before removing)
    const r = { path: wt.path, branch: wt.branch || null, head: wt.head || null };
    results.push(r);
    // idea-1059: every worktree gets a bounded budget. Its git calls run with the time left (defaultGit timeoutMs) and the
    // no-follow walks stop at the deadline; past it the worktree is kept ("step-timeout"), never half-judged as merged.
    const started = clock();
    const step = { deadline: Number.isFinite(stepTimeoutMs) && stepTimeoutMs > 0 ? started + stepTimeoutMs : Infinity, timedOut: false };
    const sgit = stepGit(git, step, clock);
    say({ type: "worktree", index: i + 1, total: todo.length, path: wt.path, branch: r.branch });
    const done = () => say({ type: "result", index: i + 1, total: todo.length, path: wt.path, branch: r.branch, action: r.action, reason: r.reason ?? null, ms: clock() - started });
    const keep = (reason) => Object.assign(r, { action: "kept", reason: step.timedOut ? "step-timeout" : reason });
    judge();
    done();
    function judge() {
      if (wt.prunable) return keep("prunable");
      if (wt.locked) return keep("locked");
      if (sanctuaryRoot && !isInside(wt.path, sanctuaryRoot)) return keep("outside-sanctuary");
      if (wt.branch && (PROTECTED_BRANCHES.has(wt.branch.toLowerCase()) || wt.branch === def.name)) return keep("default-branch");
      if (!def.refs.length) return keep("no-default-branch");

      const pinned = () => {
        try {
          return !!lstatSync(join(wt.path, ".vs-keep"), { throwIfNoEntry: false });
        } catch {
          return true;
        }
      };
      if (pinned()) return keep("pinned");
      // Cheap checks first; git status (worktreeDirt) runs only on a merged candidate.
      if (isFreshWorktree(wt.path, now, freshGraceMs)) return keep("fresh");
      if (liveKnown && cwdHoldsWorktree(wt.path, liveCwds)) return keep("live-cwd");
      const m = mergedStatus(repoRoot, wt.head, testRefs, { git: sgit, treeCache });
      if (step.timedOut) return keep("step-timeout");
      Object.assign(r, { merged: m.merged, mergedBy: m.how });
      if (!m.merged) return keep("unmerged");
      // idea-1043: no commit of its own (a read-only unit at origin/main) is "merged" by ancestry alone; it is done only once
      // no agent that may come back (holdCwds: live or archived < 24h) points at it.
      if (worktreeHasOwnCommit(wt.path) !== true) {
        r.ownCommit = false;
        if (holdKnown && cwdHoldsWorktree(wt.path, holdCwds)) return keep("in-use-no-commits");
      }
      const dirt = worktreeDirt(wt.path, { git: sgit });
      if (step.timedOut) return keep("step-timeout");
      r.clean = dirt.clean;
      if (dirt.buildOutput.length) r.buildOutput = dirt.buildOutput;
      if (!dirt.clean) {
        Object.assign(r, { merged: false, mergedBy: null });
        return keep(dirt.error ? "unreadable" : "dirty");
      }
      if (sizes) r.bytes = dirBytesNoFollow(wt.path);
      // idea-2253: a live agent using the tree without a roster cwd there (worktreeInUse). A throw keeps it.
      const inUse = () => {
        if (typeof inUseProbe !== "function") return null;
        try {
          return inUseProbe(wt.path) || null;
        } catch {
          return "in-use-unknown";
        }
      };
      if (!apply) {
        const u = inUse();
        if (u) return keep(u);
        r.action = "would-remove";
        if (!liveKnown) r.liveCheck = "unknown";
        return;
      }
      if (!liveKnown) return keep("live-cwd-unknown");
      if (heartbeat && !heartbeat()) return keep("sweep-lock-lost");
      if (refreshLiveCwds) {
        // Re-read the roster right before removing: a long sweep must not act on a roster taken minutes ago.
        let fresh;
        try {
          fresh = refreshLiveCwds();
        } catch {
          fresh = null;
        }
        if (!Array.isArray(fresh)) return keep("live-cwd-unknown");
        if (cwdHoldsWorktree(wt.path, fresh)) return keep("live-cwd");
      }
      if (r.ownCommit === false && refreshHoldCwds) {
        // idea-1043 (Review-Gemini r1 #2): holdCwds was read before the sweep began. A worker spawned in this tree and
        // auto-archived since then is in neither snapshot: re-read the hold set (live + archived < 24h) before removing.
        let fresh;
        try {
          fresh = refreshHoldCwds();
        } catch {
          fresh = null;
        }
        if (!Array.isArray(fresh)) return keep("hold-cwd-unknown");
        if (cwdHoldsWorktree(wt.path, fresh)) return keep("in-use-no-commits");
      }
      {
        // idea-2253: probed last, right before removal, so a process that cd'd in during the sweep is seen.
        const u = inUse();
        if (u) return keep(u);
      }
      if (pinned()) return keep("pinned");
      // The removal itself uses plain git (its own timeout): a `git worktree remove` killed half way would leave a half-deleted
      // tree that reads dirty forever. The build-output delete and link walk stop at the step deadline (nothing removed then).
      const res = removeSweptWorktree(repoRoot, wt.path, {
        git, buildOutput: dirt.buildOutput, deadline: step.deadline, livePick: removalLivePick,
        approveRemoval: approveRemoval && (() => approveRemoval(wt)),
        inUseProbe,
      });
      if (res.removed) {
        r.action = "removed";
        removedAny = true;
      } else keep(res.reason);
    }
  });

  if (apply && removedAny && prune) {
    for (const r of results) {
      if (r.action === "removed") pruneWorktreeEntry(repoRoot, r.path);
    }
  }
  return { repoRoot: repoRootAbs, apply, defaultBranch: def.name, refs: def.refs, results };
}

/**
 * Every repo with a linked worktree in the sanctuary (`<root>/<repo>/<unit>/.git` -> its common dir), plus the folders
 * there that are not worktrees (`orphans`: no `.git`; `dangling`: `.git` points at a git dir that is gone). The sweep only
 * reports orphans and dangling folders, it never deletes them (removal goes through `git worktree remove`).
 */
export function discoverSanctuaryRepos(root = resolveManagedWorktreeRoot(), { project } = {}) {
  const repos = new Map();
  const orphans = [];
  const dangling = [];
  const subdirs = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.isSymbolicLink())
        .map((d) => join(dir, d.name));
    } catch {
      return [];
    }
  };
  for (const group of subdirs(root)) {
    if (project !== undefined && basename(group) !== project) continue;
    for (const unit of subdirs(group)) {
      let st;
      try {
        st = lstatSync(join(unit, ".git"));
      } catch {
        orphans.push({ path: unit, group: basename(group) });
        continue;
      }
      if (!st.isFile()) continue; // a full clone: not a linked worktree, left alone
      const gd = worktreeGitDir(unit);
      if (!gd || !existsSync(gd)) {
        dangling.push({ path: unit, group: basename(group) });
        continue;
      }
      let common;
      try {
        common = resolve(gd, readFileSync(join(gd, "commondir"), "utf8").trim());
      } catch {
        common = resolve(gd, "..", "..");
      }
      const repoRoot = basename(common).toLowerCase() === ".git" ? dirname(common) : common;
      const key = normPath(repoRoot) ?? lexKey(repoRoot);
      if (!repos.has(key)) repos.set(key, { repoRoot, name: basename(repoRoot), sanctuaryWorktrees: 0 });
      repos.get(key).sanctuaryWorktrees++;
    }
  }
  return { root: resolve(root), repos: [...repos.values()], orphans, dangling };
}

/**
 * Sweep every repo that has worktrees in the sanctuary (idea-464 part 1), each against its own default branch. Same
 * options as sweepMergedWorktrees (sanctuaryRoot is `root`); `repoFilter(repo)` narrows the repos. `sizes` also sizes the
 * orphan folders. An apply holds the sanctuary sweep lock (acquireSweepLock); busy -> { busy: true } and nothing runs.
 * Returns { root, apply, repos: [sweep result + name], orphans, dangling, summary }.
 */
export function sweepAllRepos(opts = {}) {
  const { root = resolveManagedWorktreeRoot(), apply = false, scratchSweep = null } = opts;
  // idea-2040: `scratchSweep({ heartbeat, report })` (managed-scratch.mjs sweepScratch) runs after the worktrees, inside the
  // same lock, so a unit's worktree and its scratch are judged in one pass (`report` = the worktree result, for a dry run's
  // would-remove branches); its result is `scratch` on the report.
  const withScratch = (res, heartbeat) => {
    if (typeof scratchSweep !== "function") return res;
    let scratch;
    try {
      scratch = scratchSweep({ heartbeat, report: res });
    } catch (e) {
      scratch = { error: String(e?.message ?? e), results: [], remote: [] };
    }
    return { ...res, scratch, summary: { ...res.summary, scratch: scratchSummary(scratch, { apply }) } };
  };
  if (!apply) return withScratch(sweepAllReposUnlocked(opts), null);
  // One remover at a time across processes (the auto-sweep holds the same lock).
  const release = acquireSweepLock(root);
  if (!release) return { root: resolve(root), apply, busy: true, repos: [], orphans: [], dangling: [], summary: {} };
  try {
    return withScratch(sweepAllReposUnlocked({ ...opts, heartbeat: release.beat }), release.beat);
  } finally {
    release();
  }
}

/** Summarize merged scratch removal, report-only TTL eligibility, and kept reasons. An apply skips the read-only TTL
 * inventory, so `ttlEligible`/`ttlBytes` are omitted there (a 0 would claim "nothing eligible"). */
export function scratchSummary(scratch, { apply = false } = {}) {
  const s = { remove: 0, bytes: 0, ...(apply ? {} : { ttlEligible: 0, ttlBytes: 0 }), kept: {}, remotePending: (scratch?.remote ?? []).length };
  for (const x of scratch?.results ?? []) {
    if (x.action === "would-remove" || x.action === "removed" || x.action === "trashed") {
      s.remove++;
      s.bytes += x.bytes ?? 0;
    } else if (x.action === "ttl-eligible" && !apply) {
      s.ttlEligible++;
      s.ttlBytes += x.bytes ?? 0;
    } else if (x.action === "kept") s.kept[x.reason] = (s.kept[x.reason] ?? 0) + 1;
  }
  return s;
}

const TRASH_NAME = /^\.vs-trash-.+-(\d+)-(\d+)$/;

/**
 * idea-4019: a sweep that crashed after `removeSweptWorktree` moved a checkout to `<group>/.vs-trash-<unit>-<pid>-<ts>` can
 * leave that folder behind once git has dropped the worktree entry. Apply only: remove such a folder when it sits directly in a
 * repo folder of the managed root, matches the name exactly, is a real directory (never a link), its pid is dead and it is not
 * a registered worktree any more (a registered one is judged by the normal sweep, which never loses unmerged work).
 */
export function cleanStaleTrash(root, { apply = false, alive = pidAlive, onBeat = null } = {}) {
  const out = [];
  if (!apply) return out;
  const rootAbs = resolve(root);
  const dirs = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  for (const g of dirs(rootAbs)) {
    const groupDir = join(rootAbs, g);
    for (const name of dirs(groupDir)) {
      const m = TRASH_NAME.exec(name);
      if (!m) continue;
      const path = join(groupDir, name);
      const pid = Number(m[1]);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      if (alive(pid)) {
        out.push({ path, action: "kept", reason: "trash-pid-alive" });
        continue;
      }
      let dotGit = null;
      try {
        dotGit = lstatSync(join(path, ".git"));
      } catch {}
      if (dotGit?.isFile()) {
        const gd = worktreeGitDir(path);
        if (gd && existsSync(gd)) {
          out.push({ path, action: "kept", reason: "trash-registered" });
          continue;
        }
      }
      try {
        removeTreeNoFollow(path, rootAbs, undefined, Infinity, onBeat);
        out.push({ path, action: "removed", reason: "stale-trash" });
      } catch (e) {
        out.push({ path, action: "kept", reason: `trash-remove-failed (${e?.code ?? "error"})` });
      }
    }
  }
  return out;
}

function sweepAllReposUnlocked({ root = resolveManagedWorktreeRoot(), apply = false, liveCwds, git = defaultGit, sizes = false, repoFilter = null, ...rest } = {}) {
  const trash = cleanStaleTrash(root, { apply, onBeat: rest.heartbeat });
  const d = discoverSanctuaryRepos(root);
  const repos = [];
  for (const repo of d.repos) {
    if (repoFilter && !repoFilter(repo)) continue;
    try {
      repos.push({ name: repo.name, ...sweepMergedWorktrees(repo.repoRoot, { apply, liveCwds, git, sanctuaryRoot: root, sizes, ...rest }) });
    } catch (e) {
      repos.push({ name: repo.name, repoRoot: repo.repoRoot, apply, error: gitError(e), results: [] });
    }
  }
  const orphans = d.orphans.map((o) => (sizes ? { ...o, bytes: dirBytesNoFollow(o.path) } : o));
  const summary = {};
  for (const r of repos) {
    const s = (summary[r.name] = { defaultBranch: r.defaultBranch ?? null, worktrees: r.results.length, remove: 0, bytes: 0, kept: {} });
    for (const x of r.results) {
      if (x.action === "would-remove" || x.action === "removed") {
        s.remove++;
        s.bytes += x.bytes ?? 0;
      } else s.kept[x.reason] = (s.kept[x.reason] ?? 0) + 1;
    }
  }
  for (const o of orphans) {
    const s = (summary[`orphans:${o.group}`] ??= { orphanFolders: 0, bytes: 0 });
    s.orphanFolders++;
    s.bytes += o.bytes ?? 0;
  }
  return { root: d.root, apply, repos, orphans, dangling: d.dangling, ...(trash.length ? { trash } : {}), summary };
}

/**
 * Audit the immediate subdirectories of `projectsDir` and clean up linked git worktrees that were
 * accidentally created directly inside `projects/`. Real top-level product checkouts (`.git` is a
 * directory) are never touched. Merged clean linked worktrees are removed; unmerged clean linked
 * worktrees are moved into the managed sanctuary; dirty linked worktrees are reported and left alone.
 * Returns { projectsDir, apply, items }.
 */
export function cleanupProjectsFolder(
  projectsDir,
  { apply = false, git = defaultGit, exists = existsSync, env = process.env } = {},
) {
  const projectsDirAbs = resolve(projectsDir);
  const items = [];
  let entries;
  try {
    entries = readdirSync(projectsDirAbs, { withFileTypes: true });
  } catch {
    return { projectsDir: projectsDirAbs, apply, items };
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = resolve(projectsDirAbs, entry.name);
    const dotGit = resolve(dirPath, ".git");

    let st;
    try {
      st = statSync(dotGit);
    } catch {
      items.push({ path: dirPath, kind: "other", action: "kept" });
      continue;
    }

    if (st.isDirectory()) {
      items.push({ path: dirPath, kind: "product", action: "kept" });
      continue;
    }
    if (!st.isFile()) {
      items.push({ path: dirPath, kind: "other", action: "kept" });
      continue;
    }

    // A `.git` file -> linked git worktree cluttering `projects/`.
    let commonDir, repoRoot, branch = "";
    try {
      commonDir = resolve(dirPath, git(["rev-parse", "--git-common-dir"], dirPath));
      repoRoot = dirname(commonDir);
      branch = String(git(["rev-parse", "--abbrev-ref", "HEAD"], dirPath) ?? "").trim();
    } catch {
      items.push({ path: dirPath, kind: "worktree", action: "kept", reason: "not-a-worktree" });
      continue;
    }

    let clean = false;
    try {
      clean = String(git(["status", "--porcelain"], dirPath) ?? "").trim() === "";
    } catch {
      clean = false;
    }

    let merged = false;
    if (branch && branch !== "HEAD") {
      for (const tb of ["master", "main"]) {
        try {
          git(["merge-base", "--is-ancestor", branch, tb], repoRoot);
          merged = true;
          break;
        } catch {
          // not an ancestor of this target; try the other
        }
      }
    }

    const base = { path: dirPath, kind: "worktree", branch: branch || null, clean, merged };
    if (clean && merged) {
      if (apply) {
        const [result] = removeTeamWorktrees([{ path: dirPath, branch }], { git, exists, env });
        items.push(result.worktree === "removed" ? { ...base, action: "removed-merged" } : { ...base, action: "kept", reason: result.reason });
      } else {
        items.push({ ...base, action: "would-remove-merged" });
      }
    } else {
      const targetPath = resolveManagedWorktreePath(repoRoot, basename(dirPath), env);
      if (apply && clean) {
        const guard = lockUnusedWorktree(dirPath, { env });
        if (guard.reason) {
          items.push({ ...base, action: "kept", reason: guard.reason });
          continue;
        }
        try {
          mkdirSync(dirname(targetPath), { recursive: true });
          git(["worktree", "move", dirPath, targetPath], repoRoot);
          items.push({ ...base, action: "moved-to-sanctuary", targetPath });
        } finally {
          guard.release();
        }
      } else {
        items.push({ ...base, action: apply ? "kept-dirty" : "would-move-to-sanctuary", targetPath });
      }
    }
  }
  return { projectsDir: projectsDirAbs, apply, items };
}

// ── R1 (docs/PLAN_DISK_LIFECYCLE_1121.md; idea-464 part 3): retention + restore ─────────────────────────────────────────
// An UNMERGED sanctuary worktree whose owner agents are all archived or lost (none live) and whose tree has not been touched
// for RETENTION_DAYS is archived: its WIP (tracked changes + untracked files, not ignored, not build output, not links) is
// committed to refs/vs-archive/<unit> (the branch never moves), then the tree is removed. `vs worktree restore <unit>`
// recreates the worktree on the branch and writes the WIP back byte-for-byte. Invariants (Tier A):
// - Dry run by default. Apply holds W1's sanctuary sweep lock, re-reads the roster right before each archive, and needs a
//   readable roster (unknown owner = nothing archived).
// - Never remove a tree before its archive commit is written, the ref created (create-only), and the WIP re-captured to the
//   identical tree. Any git error before removal fails closed (kept); the ref is only retired by a restore that verified.
// - Blobs are hashed with --no-filters and written back raw: no eol/LFS filter can change a byte across the round trip.
// - Links (symlinks/junctions) are never followed: sizing, scanning and deleting lstat; untracked links are recorded in the
//   archive (path + target) and recreated on restore, never archived through.
// - Owner = every roster agent whose cwd is inside the tree. Any live one (liveAgentCwds' predicate, so a resumable lost
//   agent counts as live) keeps the tree.

export const RETENTION_DAYS = 7;
export const ARCHIVE_REF_PREFIX = "refs/vs-archive/";
export const RESTORED_REF_PREFIX = "refs/vs-archive-restored/";
export const ARCHIVE_LEDGER_FILE = ".vs-archive.jsonl";
/** Untracked WIP larger than this is not archived (kept, "wip-too-large"): a human decides. */
export const WIP_MAX_BYTES = 1 << 30;
const DAY_MS = 86_400_000;
const NO_INDEX_WRITE = Object.freeze({ GIT_OPTIONAL_LOCKS: "0" });
const ARCHIVE_ENV = Object.freeze({
  GIT_AUTHOR_NAME: "VibeSquad retention",
  GIT_AUTHOR_EMAIL: "retention@vibesquad.invalid",
  GIT_COMMITTER_NAME: "VibeSquad retention",
  GIT_COMMITTER_EMAIL: "retention@vibesquad.invalid",
});
const OP_IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"];
const UNMERGED_XY = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const lexUnder = (rel, dir) => rel === dir || rel.startsWith(`${dir}/`);
const stripLongPrefix = (p) => String(p).replace(/^\\\\\?\\/, "");
const lexPath = (p) => String(p).replace(/\\/g, "/");

/** Normalized cwds of the roster, once per sweep (realpath per agent, not per agent x worktree). null = roster unknown. */
export function indexAgentCwds(agents) {
  if (!Array.isArray(agents) || !agents.length) return null;
  const out = [];
  for (const a of agents) {
    const cwd = String(a?.cwd ?? a?.config?.cwd ?? "").trim();
    if (!cwd) continue;
    out.push({ agent: a, cwd: normPath(cwd) ?? lexKey(cwd) }); // an unresolvable cwd still counts (lexically) as a holder
  }
  return out;
}

/**
 * The tree's owner state from the roster index (indexAgentCwds): "live" (some holder is live by liveAgentCwds' rule),
 * "archived" (every holder archived), "lost" (holders closed for good, or no roster agent references the tree), or
 * "unknown" (no roster). Returns { state, detail?, agents: ids }.
 */
export function worktreeOwner(wtPath, index) {
  if (!index) return { state: "unknown", agents: [] };
  const p = normPath(wtPath) ?? lexKey(wtPath);
  const holders = index.filter((x) => x.cwd && (x.cwd === p || x.cwd.startsWith(p + "/"))).map((x) => x.agent);
  const ids = holders.map((a) => a.id ?? null).filter(Boolean).slice(0, 8);
  if (!holders.length) return { state: "lost", detail: "no-record", agents: [] };
  if (holders.some((a) => liveAgentCwds([a]).length)) return { state: "live", agents: ids };
  if (holders.every((a) => a.archivedAt || a.archived)) return { state: "archived", agents: ids };
  return { state: "lost", detail: "closed", agents: ids };
}

/**
 * Walk the tree without following links: { bytes, buildBytes (inside BUILD_OUTPUT_DIRS folders, e.g. src-tauri/target),
 * buildDirs, links: [{ rel, target }], lastTouchMs, errors }. With `stopAfterMs`, returns { recent: true, lastTouchMs } as
 * soon as any entry's mtime is newer (an active tree is not walked to the end).
 */
export function scanWorktreeNoFollow(wtPath, { stopAfterMs = null } = {}) {
  const base = resolve(wtPath);
  let bytes = 0;
  let buildBytes = 0;
  let lastTouchMs = 0;
  let errors = 0;
  const links = [];
  const buildDirs = [];
  const stack = [{ abs: base, rel: "", build: false }];
  while (stack.length) {
    const { abs, rel, build } = stack.pop();
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      errors++;
      continue;
    }
    if (st.mtimeMs > lastTouchMs) lastTouchMs = st.mtimeMs;
    if (stopAfterMs != null && lastTouchMs > stopAfterMs) return { recent: true, lastTouchMs };
    if (st.isSymbolicLink()) {
      let target = null;
      try {
        target = stripLongPrefix(readlinkSync(abs));
      } catch {
        errors++;
      }
      if (rel) links.push({ rel, target });
      continue;
    }
    if (st.isDirectory()) {
      let inBuild = build;
      if (!build && rel && isBuildOutputEntry(base, `${rel}/`)) {
        inBuild = true;
        buildDirs.push(`${rel}/`);
      }
      let names;
      try {
        names = readdirSync(abs);
      } catch {
        errors++;
        continue;
      }
      for (const n of names) stack.push({ abs: join(abs, n), rel: rel ? `${rel}/${n}` : n, build: inBuild });
    } else {
      bytes += st.size;
      if (build) buildBytes += st.size;
    }
  }
  return { recent: false, bytes, buildBytes, buildDirs, links, lastTouchMs, errors };
}

/** Latest git-side touch of a worktree: its HEAD / index / HEAD reflog mtimes and HEAD's committer time. */
function gitTouchMs(wtPath, git) {
  let t = 0;
  const gd = worktreeGitDir(wtPath);
  if (gd) {
    for (const f of ["HEAD", "index", join("logs", "HEAD")]) {
      try {
        t = Math.max(t, statSync(resolve(gd, f)).mtimeMs);
      } catch {}
    }
  }
  const ct = Number(tryGit(git, ["log", "-1", "--format=%ct", "HEAD"], wtPath)?.trim());
  if (ct > 0) t = Math.max(t, ct * 1000);
  return t;
}

/** A merge / rebase / cherry-pick / revert / bisect in progress (state that lives only in the worktree's git dir). */
function gitOpInProgress(wtPath) {
  const gd = worktreeGitDir(wtPath);
  if (!gd) return true; // unreadable: fail closed
  return OP_IN_PROGRESS.some((f) => existsSync(resolve(gd, f)));
}

/**
 * What the archive would hold. Entries come from `git status` (tracked changes and untracked files, ignored excluded):
 * { rel, op: "file", mode } | { rel, op: "link", target } (a tracked symlink) | { rel, op: "del" }. Untracked build output
 * and anything at or under an untracked link (`links`, from scanWorktreeNoFollow) are left out. Fails closed (ok: false,
 * reason) on a git error, submodules, an unmerged index, a nested repo, a path through a link, or a special file.
 * Returns { ok, head, entries, dirtyFiles, untrackedBytes, untrackedLinks }.
 */
export function planWip(wtPath, { git = defaultGit, links = [] } = {}) {
  const base = resolve(wtPath);
  const fail = (reason) => ({ ok: false, reason });
  const head = tryGit(git, ["rev-parse", "--verify", "HEAD^{commit}"], base)?.trim();
  if (!head) return fail("unreadable");
  const staged = tryGit(git, ["ls-files", "-s", "-z"], base);
  if (staged === null) return fail("unreadable");
  const indexMode = new Map();
  const indexSha = new Map();
  for (const e of staged.split("\0")) {
    const tab = e.indexOf("\t");
    if (tab < 0) continue;
    const [mode, sha, stage] = e.slice(0, tab).split(" ");
    if (mode === "160000") return fail("submodules");
    if (stage !== "0") return fail("unmerged-index");
    indexMode.set(e.slice(tab + 1), mode);
    indexSha.set(e.slice(tab + 1), sha);
  }
  // idea-3483, idea-3526: skip-worktree entries (sparse checkout) are absent from disk by design: not raw-hashable.
  const flagged = tryGit(git, ["ls-files", "-v", "-z"], base);
  if (flagged === null) return fail("unreadable");
  const skipped = new Set(flagged.split("\0").filter((l) => /^[Ss] /.test(l)).map((l) => l.slice(2)));
  const untrackedLinks = links.filter((l) => indexMode.get(l.rel) !== "120000");
  // An untracked link must not stand at or over a tracked path (a tracked file or folder replaced by a link or junction):
  // the WIP cannot hold that change and a restore would collide with the recreated link. Fail closed.
  for (const rel of indexMode.keys()) if (untrackedLinks.some((l) => lexUnder(rel, l.rel))) return fail("untracked-link");
  // GIT_OPTIONAL_LOCKS=0: status must not refresh (rewrite) the index. A rewrite bumps the index mtime that gitTouchMs reads,
  // so a dry run would mark every stale tree "recent-touch" for the next `days` and a later apply would archive nothing.
  const st = tryGitRaw(git, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"], base, NO_INDEX_WRITE);
  if (st === null) return fail("unreadable");
  const entries = new Map();
  let untrackedBytes = 0;
  for (const rec of st.split("\0")) {
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const raw = rec.slice(3);
    if (UNMERGED_XY.has(xy)) return fail("unmerged-index");
    if (xy === "!!") continue;
    const untracked = xy === "??";
    const rel = raw.replace(/\/+$/, "");
    if (/[\r\n]/.test(rel)) return fail("odd-path");
    if (untracked && isBuildOutputEntry(base, raw)) continue;
    if (untrackedLinks.some((l) => lexUnder(rel, l.rel))) {
      if (!untracked) return fail("untracked-link"); // a tracked change (e.g. a staged delete) shadowed by a link
      continue; // recorded as a link, never archived through
    }
    if (untracked && raw.endsWith("/")) return fail("nested-repo"); // an embedded git repo: its content is not in the WIP
    const abs = resolve(base, rel);
    if (!isInside(dirname(abs), base)) return fail("path-through-link");
    let s;
    try {
      s = lstatSync(abs);
    } catch (e) {
      if (e?.code === "ENOENT") {
        entries.set(rel, { rel, op: "del" });
        continue;
      }
      return fail("unreadable");
    }
    if (s.isSymbolicLink()) {
      if (indexMode.get(rel) !== "120000") return fail("untracked-link");
      try {
        entries.set(rel, { rel, op: "link", target: readlinkSync(abs) });
      } catch {
        return fail("unreadable");
      }
    } else if (s.isFile()) {
      const mode = process.platform === "win32" ? (indexMode.get(rel) ?? "100644") : s.mode & 0o111 ? "100755" : "100644";
      entries.set(rel, { rel, op: "file", mode });
      if (untracked) untrackedBytes += s.size;
    } else if (s.isDirectory()) {
      if (untracked) return fail("nested-repo");
      entries.set(rel, { rel, op: "del" }); // a tracked file replaced by a folder: the folder's files are listed on their own
    } else return fail("special-file");
  }
  return { ok: true, head, entries: [...entries.values()], dirtyFiles: entries.size, untrackedBytes, untrackedLinks, indexMode, indexSha, skipped };
}

/**
 * Clean tracked files whose working bytes are the raw blob (`hash-object --no-filters` == index sha). A fresh checkout runs
 * the repo's filters (core.autocrlf, eol / ident attributes) and could write them differently (an agent's LF file under
 * autocrlf=true comes back CRLF), so restore rewrites these raw. Clean files that differ from their blob are already the
 * filtered checkout form and come back the same way. Returns [{ rel, sha }].
 */
function rawIdenticalClean(base, plan, git) {
  const dirty = new Set(plan.entries.map((e) => e.rel));
  const clean = [...plan.indexMode]
    .filter(([rel, mode]) => (mode === "100644" || mode === "100755") && !dirty.has(rel) && !plan.skipped?.has(rel) && !/[\r\n]/.test(rel))
    .map(([rel]) => rel);
  if (!clean.length) return [];
  const raw = String(git(["hash-object", "--no-filters", "--stdin-paths"], base, { input: clean.join("\n") + "\n" }))
    .split(/\r?\n/)
    .filter(Boolean);
  if (raw.length !== clean.length) throw new Error("hash-object count mismatch");
  return clean.flatMap((rel, i) => (raw[i] === plan.indexSha.get(rel) ? [{ rel, sha: raw[i] }] : []));
}
const RAW_MANIFEST = "clean-raw.txt";

/** Build the WIP tree for `plan` in a throwaway index (the worktree's own index is never touched); writes blobs raw. */
function captureWipTree(wtPath, plan, git) {
  const base = resolve(wtPath);
  const idx = join(tmpdir(), `vs-archive-${randomUUID()}.index`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    git(["read-tree", plan.head], base, { env });
    const files = plan.entries.filter((e) => e.op === "file");
    const shas = files.length
      ? String(git(["hash-object", "-w", "--no-filters", "--stdin-paths"], base, { input: files.map((e) => e.rel).join("\n") + "\n" }))
          .split(/\r?\n/)
          .filter(Boolean)
      : [];
    if (shas.length !== files.length) throw new Error("hash-object count mismatch");
    const zero = "0".repeat(plan.head.length);
    const lines = plan.entries.filter((e) => e.op === "del").map((e) => `0 ${zero}\t${e.rel}`);
    files.forEach((e, i) => lines.push(`${e.mode} ${shas[i]}\t${e.rel}`));
    for (const e of plan.entries.filter((x) => x.op === "link")) {
      lines.push(`120000 ${String(git(["hash-object", "-w", "--stdin"], base, { input: e.target })).trim()}\t${e.rel}`);
    }
    if (lines.length) git(["update-index", "--add", "--replace", "-z", "--index-info"], base, { env, input: lines.join("\0") + "\0" });
    return String(git(["write-tree"], base, { env })).trim();
  } finally {
    for (const f of [idx, `${idx}.lock`]) {
      try {
        unlinkSync(f);
      } catch {}
    }
  }
}

/** Ignored, non-build-output entries: `git worktree remove --force` deletes them and the archive does not hold them. */
function ignoredNonBuild(wtPath, git) {
  const out = tryGit(git, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], wtPath);
  if (out === null) return null;
  return out.split("\0").filter((p) => p && !isBuildOutputEntry(wtPath, p) && !isDependencyLink(wtPath, p));
}

/** A root .venv/node_modules link (idea-1090): not lost on archive, restore relinks it. */
function isDependencyLink(wtPath, rel) {
  const name = String(rel).replace(/[\\/]+$/, "");
  if (!DEPENDENCY_LINK_DIRS.includes(name)) return false;
  try {
    return lstatSync(resolve(wtPath, name)).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The untracked links an archive records for restore: not inside build output and not gitignored (ignored content is not
 * archived either; the node_modules junction is recreated by linkNodeModules). null on a git error.
 */
function linksToRecord(wtPath, links, buildDirs, git) {
  const cands = links.filter((l) => l.target && !isBuildOutputEntry(wtPath, l.rel) && !(buildDirs ?? []).some((b) => lexUnder(l.rel, b.replace(/\/+$/, ""))));
  if (!cands.length) return [];
  let out;
  try {
    out = String(git(["check-ignore", "-z", "--stdin"], wtPath, { input: cands.map((l) => l.rel).join("\0") + "\0" }));
  } catch (e) {
    if (e?.status !== 1) return null; // 1 = none ignored; anything else is an error
    out = "";
  }
  const ignored = new Set(out.split("\0").filter(Boolean));
  return cands.filter((l) => !ignored.has(l.rel)).map((l) => ({ rel: l.rel, target: l.target }));
}

/** Order-free identity of a link list (path + target), so a retargeted or swapped link reads as a change. */
const linkKey = (links) => JSON.stringify(links.map((l) => [l.rel, l.target ?? null]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
const archiveRef = (unit) => `${ARCHIVE_REF_PREFIX}${unit}`;
const refExists = (git, repo, ref) => tryGit(git, ["rev-parse", "--verify", "--quiet", ref], repo) !== null;

function appendLedger(root, entry) {
  if (!root) return true;
  try {
    mkdirSync(root, { recursive: true });
    appendFileSync(join(root, ARCHIVE_LEDGER_FILE), JSON.stringify(entry) + "\n");
    return true;
  } catch (e) {
    console.warn(`[vibesquad] archive ledger not written: ${e?.message ?? e}`);
    return false;
  }
}

/**
 * Archive one worktree (the retention sweep has already decided it is a candidate): commit its index tree and its WIP tree
 * (parents: HEAD, index commit) to refs/vs-archive/<unit> (create-only), re-capture the WIP and compare, then remove the
 * tree (build output and untracked links first, never followed; then `git worktree remove --force`). The branch ref never
 * moves and is never deleted. `beforeRef()` (live re-check, lock heartbeat) returns a keep reason or null.
 * Returns { archived, reason?, ref, commit, removed, removeReason? }.
 */
export function archiveWorktree(
  repoRoot,
  wtPath,
  { git = defaultGit, branch, unit = basename(resolve(wtPath)), scan, owner = null, ledgerRoot = null, beforeRef = null, now = Date.now() } = {},
) {
  const base = resolve(wtPath);
  const ref = archiveRef(unit);
  const keep = (reason) => ({ archived: false, reason, ref });
  if (!branch) return keep("no-branch");
  if (tryGit(git, ["check-ref-format", ref], repoRoot) === null) return keep("bad-unit-name");
  if (refExists(git, repoRoot, ref)) return keep("archive-ref-exists");
  if (gitOpInProgress(base)) return keep("git-op-in-progress");
  const sc = scan ?? scanWorktreeNoFollow(base);
  if (sc.errors) return keep("scan-error");
  const links = sc.links;
  const plan = planWip(base, { git, links });
  if (!plan.ok) return keep(plan.reason);
  if (plan.untrackedBytes > WIP_MAX_BYTES) return keep("wip-too-large");
  const recordLinks = linksToRecord(base, plan.untrackedLinks, sc.buildDirs, git);
  if (!recordLinks) return keep("unreadable");
  let commit, wipTree, indexTree;
  try {
    indexTree = String(git(["write-tree"], base)).trim();
    wipTree = captureWipTree(base, plan, git);
    const indexCommit = String(git(["commit-tree", indexTree, "-p", plan.head, "-F", "-"], base, { env: ARCHIVE_ENV, input: `vs-archive index ${unit}\n` })).trim();
    // Optional third parent: the raw-identical clean file list (rawIdenticalClean), in a commit so gc keeps it.
    const same = rawIdenticalClean(base, plan, git);
    let rawCommit = null;
    if (same.length) {
      const list = same.map((x) => `${x.sha} ${x.rel}`).join("\n") + "\n";
      const blob = String(git(["hash-object", "-w", "--no-filters", "--stdin"], base, { input: list })).trim();
      const tree = String(git(["mktree"], base, { input: `100644 blob ${blob}\t${RAW_MANIFEST}\n` })).trim();
      rawCommit = String(git(["commit-tree", tree, "-F", "-"], base, { env: ARCHIVE_ENV, input: `vs-archive raw ${unit}\n` })).trim();
    }
    const meta = {
      v: 1,
      unit,
      repo: resolve(repoRoot),
      path: base,
      branch,
      head: plan.head,
      index: indexCommit,
      raw: rawCommit,
      links: recordLinks,
      dirtyFiles: plan.dirtyFiles,
      owner,
      at: new Date(now).toISOString(),
    };
    commit = String(
      git(["commit-tree", wipTree, "-p", plan.head, "-p", indexCommit, ...(rawCommit ? ["-p", rawCommit] : []), "-F", "-"], base, {
        env: ARCHIVE_ENV,
        input: `vs-archive ${unit}\n\n${JSON.stringify(meta)}\n`,
      }),
    ).trim();
  } catch (e) {
    return keep(`archive-failed: ${gitError(e)}`);
  }
  const why = beforeRef ? beforeRef() : null;
  if (why) return keep(why);
  try {
    git(["update-ref", "-m", `vs-archive ${unit}`, ref, commit, ""], repoRoot); // "" = must not exist yet
  } catch (e) {
    return keep(`archive-ref-failed: ${gitError(e)}`);
  }
  // Re-capture: anything written since the first capture (or an index / HEAD change) means the archive is stale.
  let same = false;
  try {
    const sc2 = scanWorktreeNoFollow(base);
    const plan2 = planWip(base, { git, links: sc2.links });
    same =
      !sc2.errors &&
      linkKey(sc2.links) === linkKey(links) &&
      plan2.ok &&
      plan2.head === plan.head &&
      captureWipTree(base, plan2, git) === wipTree &&
      String(git(["write-tree"], base)).trim() === indexTree;
  } catch {}
  if (!same) {
    tryGit(git, ["update-ref", "-d", ref, commit], repoRoot);
    return keep("changed-during-archive");
  }
  const entry = { op: "archive", unit, repo: resolve(repoRoot), path: base, branch, head: plan.head, ref, commit, at: new Date(now).toISOString() };
  if (!appendLedger(ledgerRoot, entry)) {
    tryGit(git, ["update-ref", "-d", ref, commit], repoRoot);
    return keep("archive-ledger-unwritable");
  }
  const rollback = (reason) => {
    const rolledBack = tryGit(git, ["update-ref", "-d", ref, commit], repoRoot) !== null;
    appendLedger(ledgerRoot, { ...entry, op: "archive-rollback", rolledBack, reason });
    return keep(reason);
  };
  // The re-capture walks the whole tree again. Re-check the live CWD and sweep lock before removing.
  const why2 = beforeRef ? beforeRef() : null;
  if (why2) return rollback(why2);
  const res = removeSweptWorktree(repoRoot, base, { git, buildOutput: sc.buildDirs ?? [], force: true });
  if (res.reason?.startsWith("live-cwd")) return rollback(res.reason);
  if (res.removed) pruneWorktreeEntry(repoRoot, base);
  return { archived: true, ref, commit, removed: res.removed, ...(res.removed ? {} : { removeReason: res.reason }) };
}

/**
 * Retention over every sanctuary repo (or `repoFilter`'s): unmerged, owner archived/lost, untouched for `days`. Dry run by
 * default: each candidate is reported as "would-archive" with { repo, unit, branch, ownerState, lastTouchAgeDays, bytes,
 * buildBytes, dirtyFiles, untrackedBytes, links, ignoredLost }. `agents` is the full roster (archived included);
 * `refreshAgents()` re-reads it right before each archive. Apply holds the sweep lock (busy -> { busy: true }).
 */
export function retentionSweep(opts = {}) {
  const { root = resolveManagedWorktreeRoot(), apply = false } = opts;
  if (!apply) return retentionSweepUnlocked(opts);
  const release = acquireSweepLock(root);
  if (!release) return { root: resolve(root), apply, busy: true, repos: [], candidates: [], summary: {} };
  try {
    return retentionSweepUnlocked({ ...opts, heartbeat: release.beat });
  } finally {
    release();
  }
}

function retentionSweepUnlocked({
  root = resolveManagedWorktreeRoot(),
  apply = false,
  agents,
  refreshAgents = null,
  git = defaultGit,
  days = RETENTION_DAYS,
  now = Date.now(),
  repoFilter = null,
  heartbeat = null,
  freshGraceMs = FRESH_GRACE_MS,
} = {}) {
  const cutoff = now - days * DAY_MS;
  const index = indexAgentCwds(agents);
  const d = discoverSanctuaryRepos(root);
  const repos = [];
  for (const repo of d.repos) {
    if (repoFilter && !repoFilter(repo)) continue;
    const results = [];
    const entry = { name: repo.name, repoRoot: repo.repoRoot, results };
    repos.push(entry);
    try {
      const def = detectDefaultBranch(repo.repoRoot, { git });
      entry.defaultBranch = def.name;
      const testRefs = distinctRefs(repo.repoRoot, def.refs, git);
      const treeCache = new Map();
      const wts = listRepoWorktrees(repo.repoRoot, { git });
      wts.forEach((wt, i) => {
        if (i === 0 || wt.bare || normPath(wt.path) === normPath(repo.repoRoot)) return;
        if (heartbeat) heartbeat();
        const r = { repo: repo.name, unit: basename(wt.path), path: wt.path, branch: wt.branch || null };
        results.push(r);
        const keep = (reason) => Object.assign(r, { action: "kept", reason });
        if (wt.prunable) return keep("prunable");
        if (wt.locked) return keep("locked");
        if (!isInside(wt.path, root)) return keep("outside-sanctuary");
        if (!wt.branch) return keep("no-branch");
        if (PROTECTED_BRANCHES.has(wt.branch.toLowerCase()) || wt.branch === def.name) return keep("default-branch");
        if (!def.refs.length) return keep("no-default-branch");
        if (isFreshWorktree(wt.path, now, freshGraceMs)) return keep("fresh");
        const owner = worktreeOwner(wt.path, index);
        r.ownerState = owner.state;
        if (owner.detail) r.ownerDetail = owner.detail;
        if (owner.agents.length) r.ownerAgents = owner.agents;
        if (owner.state === "live") return keep("live-cwd");
        if (owner.state === "unknown" && apply) return keep("roster-unknown");
        const m = mergedStatus(repo.repoRoot, wt.head, testRefs, { git, treeCache });
        if (m.merged) return keep("merged"); // W1's sweep removes it
        if (gitOpInProgress(wt.path)) return keep("git-op-in-progress");
        const unit = r.unit;
        if (refExists(git, repo.repoRoot, archiveRef(unit))) return keep("archive-ref-exists");
        const gt = gitTouchMs(wt.path, git);
        const sc = gt > cutoff ? { recent: true, lastTouchMs: gt } : scanWorktreeNoFollow(wt.path, { stopAfterMs: cutoff });
        const touch = Math.max(gt, sc.lastTouchMs ?? 0);
        r.lastTouchAt = new Date(touch).toISOString();
        r.lastTouchAgeDays = Math.round(((now - touch) / DAY_MS) * 10) / 10;
        if (sc.recent) return keep("recent-touch");
        if (sc.errors) return keep("scan-error");
        const plan = planWip(wt.path, { git, links: sc.links });
        if (!plan.ok) return keep(plan.reason);
        Object.assign(r, { bytes: sc.bytes, buildBytes: sc.buildBytes, dirtyFiles: plan.dirtyFiles, untrackedBytes: plan.untrackedBytes });
        const rec = linksToRecord(wt.path, plan.untrackedLinks, sc.buildDirs, git);
        const ign = ignoredNonBuild(wt.path, git);
        if (ign === null || rec === null) return keep("unreadable");
        r.links = rec.length;
        r.ignoredLost = ign.length;
        if (ign.length) r.ignoredSample = ign.slice(0, 5);
        if (plan.untrackedBytes > WIP_MAX_BYTES) return keep("wip-too-large");
        if (!apply) {
          r.action = "would-archive";
          if (owner.state === "unknown") r.liveCheck = "unknown";
          return;
        }
        const res = archiveWorktree(repo.repoRoot, wt.path, {
          git,
          branch: wt.branch,
          unit,
          scan: sc,
          owner: { state: owner.state, agents: owner.agents },
          ledgerRoot: root,
          now,
          beforeRef: () => {
            if (heartbeat && !heartbeat()) return "sweep-lock-lost";
            if (!refreshAgents) return null;
            let fresh;
            try {
              fresh = indexAgentCwds(refreshAgents());
            } catch {
              fresh = null;
            }
            const o = worktreeOwner(wt.path, fresh);
            if (o.state === "unknown") return "roster-unknown";
            return o.state === "live" ? "live-cwd" : null;
          },
        });
        if (!res.archived) return keep(res.reason);
        Object.assign(r, { action: "archived", ref: res.ref, commit: res.commit, removed: res.removed });
        if (!res.removed) r.removeReason = res.removeReason;
      });
    } catch (e) {
      entry.error = gitError(e);
    }
  }
  const candidates = [];
  const summary = { candidates: 0, bytes: 0, buildBytes: 0, dirtyFiles: 0, repos: {} };
  for (const r of repos) {
    const s = (summary.repos[r.name] = { worktrees: r.results.length, candidates: 0, bytes: 0, buildBytes: 0, kept: {} });
    for (const x of r.results) {
      if (x.action === "would-archive" || x.action === "archived") {
        candidates.push(x);
        s.candidates++;
        s.bytes += x.bytes ?? 0;
        s.buildBytes += x.buildBytes ?? 0;
        summary.candidates++;
        summary.bytes += x.bytes ?? 0;
        summary.buildBytes += x.buildBytes ?? 0;
        summary.dirtyFiles += x.dirtyFiles ?? 0;
      } else s.kept[x.reason] = (s.kept[x.reason] ?? 0) + 1;
    }
  }
  return { root: d.root, apply, days, rosterKnown: Boolean(index), repos, candidates, summary };
}

function readLedger(root) {
  try {
    return readFileSync(join(root, ARCHIVE_LEDGER_FILE), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Raw bytes of each blob (one `git cat-file --batch`). */
function readBlobs(repo, shas, git) {
  const map = new Map();
  if (!shas.length) return map;
  const out = git(["cat-file", "--batch"], repo, { input: shas.join("\n") + "\n", buffer: true });
  let pos = 0;
  for (const sha of shas) {
    const nl = out.indexOf(0x0a, pos);
    const [id, type, size] = out.subarray(pos, nl).toString("utf8").split(" ");
    if (id !== sha || type !== "blob") throw new Error(`blob ${sha} unreadable`);
    const n = Number(size);
    map.set(sha, out.subarray(nl + 1, nl + 1 + n));
    pos = nl + 1 + n + 1;
  }
  return map;
}

/**
 * `vs worktree restore <unit>`: find refs/vs-archive/<unit> (the ledger's repos, every sanctuary repo, or `repoRoot`),
 * recreate the worktree at its old path on its branch (the branch must still point at the archived HEAD; a deleted branch is
 * recreated there), write the WIP back raw (deletions, files, modes, tracked links), restore the index, recreate untracked
 * links whose target exists, then re-capture and compare with the archive. Only a verified restore retires the ref (moved to
 * refs/vs-archive-restored/<unit>/<ms>, never deleted outright). Holds the sweep lock. Returns { ok, reason?, ... }.
 */
export function restoreArchivedWorktree(unit, { root = resolveManagedWorktreeRoot(), repoRoot = null, git = defaultGit, now = Date.now(), lock = true, env = process.env, pnpmInstall = defaultPnpmInstall, ensureDeps = ensureMainNodeModules, warn = defaultStderrWarn } = {}) {
  const name = String(unit ?? "").trim();
  const ref = archiveRef(name);
  const fail = (reason, extra = {}) => ({ ok: false, unit: name, reason, ...extra });
  if (!name || /[\\/]/.test(name) || tryGit(git, ["check-ref-format", ref], repoRoot ?? root) === null) return fail("bad-unit-name");
  const seen = new Map();
  const consider = (p) => {
    const k = normPath(p) ?? lexKey(p);
    if (!seen.has(k)) seen.set(k, p);
  };
  if (repoRoot) consider(resolve(repoRoot));
  else {
    for (const e of readLedger(root)) if (e.op === "archive" && e.unit === name) consider(e.repo);
    for (const r of discoverSanctuaryRepos(root).repos) consider(r.repoRoot);
  }
  const hits = [...seen.values()].filter((r) => existsSync(r) && refExists(git, r, ref));
  if (!hits.length) return fail("no-archive");
  if (hits.length > 1) return fail("ambiguous", { repos: hits });
  const repo = hits[0];
  const release = lock ? acquireSweepLock(root) : () => {};
  if (!release) return fail("sweep-lock-busy");
  try {
    return restoreUnlocked(name, ref, repo, { root, git, now, fail, env, pnpmInstall, ensureDeps, warn });
  } finally {
    release();
  }
}

function restoreUnlocked(unit, ref, repo, { root, git, now, fail, env, pnpmInstall, ensureDeps, warn }) {
  let commit, meta, parents;
  try {
    commit = String(git(["rev-parse", "--verify", `${ref}^{commit}`], repo)).trim();
    const body = String(git(["cat-file", "commit", commit], repo));
    const sep = body.indexOf("\n\n");
    parents = body
      .slice(0, sep)
      .split("\n")
      .filter((l) => l.startsWith("parent "))
      .map((l) => l.slice(7).trim());
    const line = body
      .slice(sep + 2)
      .split("\n")
      .find((l) => l.startsWith("{"));
    meta = JSON.parse(line);
  } catch (e) {
    return fail(`archive-unreadable: ${e?.message ?? e}`);
  }
  if (meta?.v !== 1 || meta.unit !== unit || !meta.branch || !isAbsolute(String(meta.path)) || parents[0] !== meta.head || parents[1] !== meta.index || (parents[2] ?? null) !== (meta.raw ?? null) || parents.length > 3) {
    return fail("archive-metadata-mismatch");
  }
  const dest = resolve(meta.path);
  const out = { unit, repoRoot: repo, path: dest, branch: meta.branch, commit };
  try {
    lstatSync(dest);
    return fail("path-exists", out);
  } catch (e) {
    if (e?.code !== "ENOENT") return fail("path-unreadable", out);
  }
  const tip = tryGit(git, ["rev-parse", "--verify", "--quiet", `refs/heads/${meta.branch}^{commit}`], repo)?.trim();
  if (!tip) {
    if (tryGit(git, ["branch", meta.branch, meta.head], repo) === null) return fail("branch-recreate-failed", out);
    out.branchRecreated = true;
  } else if (tip !== meta.head) return fail("branch-moved", { ...out, tip, archivedHead: meta.head });
  try {
    mkdirSync(dirname(dest), { recursive: true });
    git(["worktree", "add", dest, meta.branch], repo);
  } catch (e) {
    return fail(`worktree-add-failed: ${gitError(e)}`, out);
  }
  try {
    applyWip(dest, meta.head, commit, git);
    if (meta.raw) applyRawClean(dest, meta.raw, git);
    git(["read-tree", `${meta.index}^{tree}`], dest);
    tryGit(git, ["update-index", "-q", "--refresh"], dest);
  } catch (e) {
    return fail(`apply-failed: ${e?.code ?? gitError(e)}`, out); // the tree stays for inspection; the ref stays
  }
  const links = { restored: [], skipped: [] };
  for (const l of Array.isArray(meta.links) ? meta.links : []) {
    const abs = resolve(dest, l.rel);
    if (!lexPath(abs).startsWith(lexPath(dest) + "/")) {
      links.skipped.push({ rel: l.rel, why: "outside-tree" });
      continue;
    }
    const tgt = isAbsolute(l.target) ? l.target : resolve(dirname(abs), l.target);
    if (!existsSync(tgt)) {
      links.skipped.push({ rel: l.rel, why: "target-missing", target: l.target });
      continue;
    }
    try {
      lstatSync(abs);
      links.skipped.push({ rel: l.rel, why: "exists" });
      continue;
    } catch {}
    try {
      mkdirSync(dirname(abs), { recursive: true });
      if (!isInside(dirname(abs), dest)) throw Object.assign(new Error("path through link"), { code: "ELINK" });
      symlinkSync(l.target, abs, process.platform === "win32" ? (statSync(tgt).isDirectory() ? "junction" : "file") : undefined);
      links.restored.push(l.rel);
    } catch (e) {
      links.skipped.push({ rel: l.rel, why: `link-failed (${e?.code ?? "error"})` });
    }
  }
  out.links = links;
  // Verify: the restored tree re-captures to the archived WIP tree, and the index to the archived index tree.
  let verified = false;
  try {
    const wipTree = String(git(["rev-parse", `${commit}^{tree}`], repo)).trim();
    const indexTree = String(git(["rev-parse", `${meta.index}^{tree}`], repo)).trim();
    const sc = scanWorktreeNoFollow(dest);
    const plan = planWip(dest, { git, links: sc.links });
    verified = plan.ok && plan.head === meta.head && captureWipTree(dest, plan, git) === wipTree && String(git(["write-tree"], dest)).trim() === indexTree;
  } catch {}
  out.verified = verified;
  if (!verified) return fail("verify-mismatch", out); // ref kept: the archive still holds the WIP
  // idea-2468: attach deps / start background pnpmInstall only after verification passes, so a failed restore never
  // triggers an install and the verification scan never races node_modules writes.
  if (isPnpmRepo(dest)) {
    // idea-1801: pnpm repos need a real install, never a junction; same background install as create
    try {
      const r = pnpmInstall({ cwd: dest, env: { ...env, ...buildCacheEnv(env, { cwd: dest }) }, logPath: pnpmInstallLogPath(dest, env) });
      out.nodeModules = r?.started ? "pnpm-installing" : "pnpm-manual";
      if (r?.note) out.nodeModulesNote = r.note;
    } catch (e) {
      out.nodeModules = "pnpm-manual";
      out.nodeModulesNote = `pnpm install not started (${e?.message ?? e}): run \`pnpm install --frozen-lockfile --prefer-offline\` in the worktree`;
    }
  } else {
    try {
      out.nodeModules = syncAndLinkNodeModules(repo, dest, { git, env, ensureDeps, warn });
    } catch (err) {
      warn?.(`worktree ${unit}: node_modules setup failed (${err?.message ?? err})`);
    }
  }
  try {
    linkVenv(repo, dest, git); // idea-1090: ignored, so not archived; recreated like node_modules
  } catch {}
  const retired = `${RESTORED_REF_PREFIX}${unit}/${now}`;
  if (tryGit(git, ["update-ref", "-m", `vs-archive restored ${unit}`, retired, commit, ""], repo) !== null) {
    tryGit(git, ["update-ref", "-d", ref, commit], repo);
    out.retiredRef = retired;
  }
  appendLedger(root, { op: "restore", unit, repo, path: dest, branch: meta.branch, commit, at: new Date(now).toISOString() });
  return { ok: true, ...out };
}

/** Rewrite raw the clean files the archive saw byte-equal to their blob, where the filtered checkout wrote them otherwise. */
function applyRawClean(dest, rawCommit, git) {
  const base = resolve(dest);
  const out = git(["cat-file", "blob", `${rawCommit}:${RAW_MANIFEST}`], base, { buffer: true });
  const list = (Buffer.isBuffer(out) ? out.toString("utf8") : String(out))
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ sha: l.slice(0, l.indexOf(" ")), rel: l.slice(l.indexOf(" ") + 1) }));
  if (!list.length) return;
  const now = String(git(["hash-object", "--no-filters", "--stdin-paths"], base, { input: list.map((x) => x.rel).join("\n") + "\n" }))
    .split(/\r?\n/)
    .filter(Boolean);
  if (now.length !== list.length) throw Object.assign(new Error("hash-object count mismatch"), { code: "EHASH" });
  const fix = list.filter((x, i) => now[i] !== x.sha);
  if (!fix.length) return;
  const blobs = readBlobs(base, [...new Set(fix.map((x) => x.sha))], git);
  for (const x of fix) {
    const abs = resolve(base, x.rel);
    if (!lexPath(abs).startsWith(lexPath(base) + "/")) throw Object.assign(new Error("outside tree"), { code: "EOUTSIDE" });
    if (!isInside(dirname(abs), base)) throw Object.assign(new Error("path through link"), { code: "ELINK" });
    if (!lstatSync(abs).isFile()) throw Object.assign(new Error("not a plain file"), { code: "ENOTFILE" });
    writeFileSync(abs, blobs.get(x.sha)); // an overwrite keeps the checkout's mode bits
  }
}

/** Write the archived WIP (diff HEAD -> WIP commit) into a fresh checkout of HEAD: deletions first, then raw blobs. */
function applyWip(dest, head, commit, git) {
  const raw = String(git(["diff-tree", "-r", "-z", "--no-renames", head, commit], dest));
  const parts = raw.split("\0");
  const dels = [];
  const writes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) (\w)/.exec(parts[i]);
    if (!m) throw Object.assign(new Error("unparsed diff-tree record"), { code: "EDIFF" });
    const rel = parts[i + 1];
    if (m[5] === "D") dels.push(rel);
    else writes.push({ rel, mode: m[2], sha: m[4] });
  }
  const base = resolve(dest);
  const target = (rel) => {
    const abs = resolve(base, rel);
    if (!lexPath(abs).startsWith(lexPath(base) + "/")) throw Object.assign(new Error("outside tree"), { code: "EOUTSIDE" });
    return abs;
  };
  for (const rel of dels) {
    const abs = target(rel);
    if (!isInside(dirname(abs), base)) throw Object.assign(new Error("path through link"), { code: "ELINK" });
    try {
      unlinkSync(abs);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    // Drop folders the deletions emptied (git tracks no empty folders; the archived tree had none there).
    for (let dir = dirname(abs); dir !== base && isInside(dir, base); dir = dirname(dir)) {
      try {
        if (readdirSync(dir).length) break;
        rmdirSync(dir);
      } catch {
        break;
      }
    }
  }
  const blobs = readBlobs(base, [...new Set(writes.map((w) => w.sha))], git);
  const symlinks = tryGit(git, ["config", "--bool", "core.symlinks"], base)?.trim() !== "false";
  for (const w of writes) {
    if (w.mode === "160000") throw Object.assign(new Error("submodule in archive"), { code: "ESUBMODULE" });
    const abs = target(w.rel);
    mkdirSync(dirname(abs), { recursive: true });
    if (!isInside(dirname(abs), base)) throw Object.assign(new Error("path through link"), { code: "ELINK" });
    try {
      const st = lstatSync(abs);
      if (st.isDirectory() && !st.isSymbolicLink()) throw Object.assign(new Error("folder in the way"), { code: "EISDIR" });
      unlinkLinkOnly(abs);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    const bytes = blobs.get(w.sha);
    if (w.mode === "120000" && symlinks) symlinkSync(bytes.toString("utf8"), abs);
    else {
      writeFileSync(abs, bytes);
      if (w.mode === "100755" && process.platform !== "win32") chmodSync(abs, 0o755);
    }
  }
}

/**
 * idea-3484: the land-or-drop list. From a sweep report (sweepAllRepos / sweepMergedWorktrees results) and the full roster
 * (archived rows too), the kept unmerged and dirty worktrees grouped by lane: branch, commits ahead of the default branch,
 * last commit age, owner agent (the newest roster agent whose cwd is in the tree). Read-only: runs `git rev-list --count`
 * and `git log -1` only. Lane comes from the owner's labels ("?" when no roster agent points at the tree).
 * Returns { total, lanes: [{ lane, items: [...] }] }, lanes by item count, items by last commit age (oldest first).
 */
export function landOrDropReport(report, agents, { git = defaultGit, now = Date.now(), reasons = ["unmerged", "dirty"] } = {}) {
  const want = new Set(reasons);
  const index = indexAgentCwds(agents) ?? [];
  const recent = (a) => Math.max(...[a.lastActivityAt, a.updatedAt, a.archivedAt, a.createdAt].map(stamp).filter(Number.isFinite), -Infinity);
  const byLane = new Map();
  let total = 0;
  for (const repo of report?.repos ?? (report?.results ? [report] : [])) {
    const base = (repo.refs ?? [])[0] ?? null;
    for (const r of repo.results ?? []) {
      if (r.action !== "kept" || !want.has(r.reason)) continue;
      const p = normPath(r.path) ?? lexKey(r.path);
      const holders = index.filter((x) => x.cwd === p || x.cwd.startsWith(p + "/")).map((x) => x.agent).sort((a, b) => recent(b) - recent(a));
      const owner = holders[0] ?? null;
      const ahead = base && r.head ? Number(tryGit(git, ["rev-list", "--count", `${base}..${r.head}`], repo.repoRoot)?.trim()) : NaN;
      const ct = r.head ? Number(tryGit(git, ["log", "-1", "--format=%ct", r.head], repo.repoRoot)?.trim()) : NaN;
      const lane = String(owner?.labels?.lane ?? "").trim() || "?";
      const item = {
        repo: repo.name ?? basename(repo.repoRoot ?? ""), path: r.path, branch: r.branch ?? null, reason: r.reason,
        ahead: Number.isFinite(ahead) ? ahead : null,
        lastCommitAgeH: Number.isFinite(ct) && ct > 0 ? Math.max(0, Math.round((now - ct * 1000) / 3_600_000)) : null,
        owner: owner ? { id: owner.id ?? null, title: owner.title ?? null, role: owner.labels?.role ?? null, status: owner.archivedAt ? "archived" : owner.status ?? null } : null,
      };
      if (!byLane.has(lane)) byLane.set(lane, []);
      byLane.get(lane).push(item);
      total++;
    }
  }
  const lanes = [...byLane].map(([lane, items]) => ({ lane, items: items.sort((a, b) => (b.lastCommitAgeH ?? -1) - (a.lastCommitAgeH ?? -1)) }));
  lanes.sort((a, b) => b.items.length - a.items.length || a.lane.localeCompare(b.lane));
  return { total, lanes };
}

/** idea-3484: landOrDropReport as short markdown (one table per lane). */
export function formatLandOrDrop(rep) {
  const cell = (v) => String(v ?? "?").replace(/\|/g, "/").replace(/[\r\n]+/g, " ");
  const out = [`# Land or drop: ${rep.total} kept worktree(s) (unmerged / dirty)`, ""];
  for (const { lane, items } of rep.lanes) {
    out.push(`## @${lane} (${items.length})`, "", "| branch | why | ahead | last commit | owner |", "|---|---|---|---|---|");
    for (const it of items) {
      const age = it.lastCommitAgeH == null ? "?" : it.lastCommitAgeH < 48 ? `${it.lastCommitAgeH}h` : `${Math.round(it.lastCommitAgeH / 24)}d`;
      const owner = it.owner ? `${it.owner.id} ${it.owner.title ?? ""} (${it.owner.status ?? "?"})`.trim() : "none";
      out.push(`| ${cell(it.branch ?? basename(it.path))} | ${cell(it.reason)} | ${cell(it.ahead)} | ${age} | ${cell(owner)} |`);
    }
    out.push("");
  }
  return out.join("\n");
}
