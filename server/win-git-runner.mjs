// idea-1219: win32 sync-git wrapper for defaultGit (server/team-worktrees.mjs).
// execFileSync's own timeout kills only git.exe before taskkill /T can walk its process tree, leaving
// hook / `!` alias / filter children alive (holding the worktree dir open -> EPERM on removal).
// Running git under this wrapper lets us own the timeout and run `taskkill /T /F /PID <git>` via
// proc-tree's killTree while git is still alive, then mark the timeout and exit non-zero.
//
// Usage: node win-git-runner.mjs <timeoutMs> <markerPath> [...gitArgs]
import { spawn } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { killTree } from "./proc-tree.mjs";

const timeoutMs = Math.max(1, Number(process.argv[2]) || 30_000);
const markerPath = process.argv[3] || "";
const gitArgs = process.argv.slice(4);

const child = spawn("git", gitArgs, { stdio: "inherit", windowsHide: true });
let timedOut = false;
// idea-1393: record git's pid so defaultGit's outer backstop can still taskkill /T git's tree if the wrapper is killed first.
if (markerPath && Number.isInteger(child.pid)) {
  try { writeFileSync(markerPath, `pid:${child.pid}`); } catch {}
}

const timer = setTimeout(() => {
  timedOut = true;
  if (Number.isInteger(child.pid)) killTree(child.pid, { sync: true });
  if (markerPath) {
    try { writeFileSync(markerPath, "ETIMEDOUT"); } catch {}
  }
  process.exit(124);
}, timeoutMs);
timer.unref?.();

child.on("error", (err) => {
  clearTimeout(timer);
  if (timedOut) return;
  if (markerPath) { try { unlinkSync(markerPath); } catch {} }
  try { process.stderr.write(`${err?.message || err}\n`); } catch {}
  process.exit(127);
});

child.on("exit", (code) => {
  clearTimeout(timer);
  if (timedOut) return;
  if (markerPath) { try { unlinkSync(markerPath); } catch {} }
  process.exit(code ?? 1);
});
