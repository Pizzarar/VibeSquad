import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { reflogHasOwnCommit } from "./git-reflog.mjs";
import { gitDirsFs, readHeadFs, resolveRefsFs } from "./git-refs-fs.mjs";
import { gitExecOffLoop } from "./git-spawn.mjs";

const MASTER = "refs/remotes/origin/master";

// A newly cut unit already passes the ancestry check. Only suppress a live
// guard nudge when the unit itself has work on record and its tree is clean.
async function cleanCommittedUnit(cwd, dirs, branch) {
  try {
    if ((await readHeadFs(dirs))?.branch !== branch) return false;
    const log = await readFile(join(dirs.commonDir, "logs", "refs", "heads", branch), "utf8");
    if (!reflogHasOwnCommit(log)) return false;
    const status = await gitExecOffLoop(cwd, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]);
    return status.ok && !status.out;
  } catch {
    return false;
  }
}

// Workers normally run in their unit checkout. A reviewer may instead name a
// branch in a shared checkout. Never infer a unit from the shared main branch.
export async function workerBranchState(worker, { cache, requireCleanUnit = false } = {}) {
  const cwd = worker.cwd;
  if (!cwd) return "unknown";
  try {
    const dirs = await gitDirsFs(cwd);
    if (!dirs) return "unknown";
    const branch = worker.labels?.branch?.replace(/^origin\//, "") || (await readHeadFs(dirs))?.branch;
    if (!branch || branch === "master" || branch === "main") return "unknown";
    const ref = `refs/heads/${branch}`;
    const refs = await resolveRefsFs(dirs, [ref, MASTER]);
    const tip = refs?.get(ref);
    const base = refs?.get(MASTER);
    if (!tip || !base) return "unknown";
    // Cache ancestry only. A dirty tree need not move either ref.
    if (cache?.tip !== tip || cache.base !== base) {
      const { code } = await gitExecOffLoop(cwd, ["merge-base", "--is-ancestor", tip, base]);
      // Only exit 1 proves outstanding work for handoff.
      if (code !== 0) return code === 1 ? "unmerged" : "unknown";
      if (cache) Object.assign(cache, { tip, base });
    }
    if (requireCleanUnit && !(await cleanCommittedUnit(cwd, dirs, branch))) return "unfinished";
    return "merged";
  } catch {
    return "unknown";
  }
}
