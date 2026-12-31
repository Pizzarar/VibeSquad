// Shared by the server and PATH guards. Keep this module free of server startup dependencies.
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";

export const testTempRoot = home => resolve(home, ".cache", "vs-test-tmp");
// Runner-owned 0700 parent for Codex Implement/Planner writer temp grants (idea-4120b).
// Intentionally outside ~/.cache and ~/.vibesquad so it is not a worker-writable managed root.
export const codexWriterTempRoot = home => resolve(home, ".vs-codex-tmp");

/**
 * The root folder that holds all managed git worktrees, kept out of the user's `projects` folder.
 *   - VIBESQUAD_WORKTREES_DIR (when set) wins.
 *   - On Windows with LOCALAPPDATA: `%LOCALAPPDATA%\VibeSquad\worktrees`.
 *   - Otherwise: `~/.vibesquad/worktrees`.
 */
export function resolveManagedWorktreeRoot(env = process.env, home = homedir()) {
  if (env.VIBESQUAD_WORKTREES_DIR) {
    return resolve(env.VIBESQUAD_WORKTREES_DIR);
  }
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    return resolve(env.LOCALAPPDATA, "VibeSquad", "worktrees");
  }
  return resolve(home, ".vibesquad", "worktrees");
}

/**
 * idea-2040 (PLAN_INBOX_1211A block A): the managed scratch root, a sibling of the worktree sanctuary under the same managed
 * base (`~/.vibesquad/scratch`, `%LOCALAPPDATA%\VibeSquad\scratch`). Unit scratch lives at `<root>/<project>/<unit>`
 * (server/managed-scratch.mjs). VIBESQUAD_SCRATCH_DIR (when set) wins.
 */
export function resolveManagedScratchRoot(env = process.env, home = homedir()) {
  if (env.VIBESQUAD_SCRATCH_DIR) return resolve(env.VIBESQUAD_SCRATCH_DIR);
  return resolve(dirname(resolveManagedWorktreeRoot(env, home)), "scratch");
}
