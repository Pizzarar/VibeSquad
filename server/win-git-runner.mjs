// idea-1219: win32 sync-git wrapper for defaultGit (server/team-worktrees.mjs).
// execFileSync's own timeout kills only git.exe before taskkill /T can walk its process tree, leaving
// hook / `!` alias / filter children alive (holding the worktree dir open -> EPERM on removal).
// Running git under this wrapper lets us own the timeout and run `taskkill /T /F /PID <git>` via
// proc-tree's killTree while git is still alive, then mark the timeout and exit non-zero.
//
// Usage: node win-git-runner.mjs <timeoutMs> <markerPath> [...gitArgs]
import { spawn } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { killTree } from "./proc-tree.mjs";

// idea-1393: distinct exit code (never used by git or timeout(1)'s 124) + stderr sentinel when the marker write fails,
// so defaultGit can distinguish a wrapper timeout from a real git hook exiting 124.
export const WIN_GIT_TIMEOUT_EXIT = 253;
export const WIN_GIT_TIMEOUT_SENTINEL = "[vs-win-git-runner:ETIMEDOUT]";

/**
 * Exit preserving `signal` when git died by a signal (idea-1393).
 * Off win32: re-raise via process.kill(pid, signal) so callers see e.signal === signal (fallback 128+n if non-fatal).
 * On win32: process.kill(pid, sig) calls TerminateProcess(..., 1) which loses the signal and collides with git exit 1
 * (e.g. check-ignore / diff --quiet), so exit with POSIX 128+signum (128 if unknown).
 */
export function exitForSignal(
  signal,
  {
    platform = process.platform,
    pid = process.pid,
    kill = process.kill.bind(process),
    exit = process.exit.bind(process),
    signals = osConstants.signals,
  } = {},
) {
  const num = signals?.[signal];
  const code = Number.isInteger(num) && num > 0 ? 128 + num : 128;
  if (platform !== "win32") {
    try { kill(pid, signal); } catch {}
  }
  exit(code);
}

export function runWinGit({
  timeoutMs = 30_000,
  markerPath = "",
  gitArgs = [],
  spawnImpl = spawn,
  killTreeImpl = killTree,
  writeFile = writeFileSync,
  unlink = unlinkSync,
  exit = process.exit.bind(process),
  kill = process.kill.bind(process),
  platform = process.platform,
  pid = process.pid,
  signals = osConstants.signals,
  stderrWrite = (s) => process.stderr.write(s),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const child = spawnImpl("git", gitArgs, { stdio: "inherit", windowsHide: true });
  let timedOut = false;
  // idea-1393: record git's pid so defaultGit's outer backstop can still taskkill /T git's tree if the wrapper is killed first.
  if (markerPath && Number.isInteger(child.pid)) {
    try { writeFile(markerPath, `pid:${child.pid}`); } catch {}
  }

  const timer = setTimer(() => {
    timedOut = true;
    if (Number.isInteger(child.pid)) killTreeImpl(child.pid, { sync: true });
    let marked = false;
    if (markerPath) {
      try { writeFile(markerPath, "ETIMEDOUT"); marked = true; } catch {}
    }
    if (!marked) {
      try { stderrWrite(`${WIN_GIT_TIMEOUT_SENTINEL}\n`); } catch {}
    }
    exit(WIN_GIT_TIMEOUT_EXIT);
  }, timeoutMs);
  timer?.unref?.();

  child.on("error", (err) => {
    clearTimer(timer);
    if (timedOut) return;
    if (markerPath) { try { unlink(markerPath); } catch {} }
    try { stderrWrite(`${err?.message || err}\n`); } catch {}
    exit(127);
  });

  child.on("exit", (code, signal) => {
    clearTimer(timer);
    if (timedOut) return;
    if (markerPath) { try { unlink(markerPath); } catch {} }
    if (signal) {
      exitForSignal(signal, { platform, pid, kill, exit, signals });
      return;
    }
    exit(code ?? 1);
  });
  return child;
}

const selfPath = fileURLToPath(import.meta.url);
const isMain = Boolean(process.argv[1]) && (
  process.platform === "win32"
    ? resolve(process.argv[1]).toLowerCase() === resolve(selfPath).toLowerCase()
    : resolve(process.argv[1]) === resolve(selfPath)
);

if (isMain) {
  runWinGit({
    timeoutMs: Math.max(1, Number(process.argv[2]) || 30_000),
    markerPath: process.argv[3] || "",
    gitArgs: process.argv.slice(4),
  });
}
