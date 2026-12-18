import { gitDirsFs, readHeadFs, resolveRefsFs } from "./git-refs-fs.mjs";
import { gitExecOffLoop } from "./git-spawn.mjs";

const MASTER = "refs/remotes/origin/master";

// Workers normally run in their unit checkout. A reviewer may instead name a
// branch in a shared checkout. Never infer a unit from the shared main branch.
export async function workerBranchState(worker, cache) {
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
    // A merged worker can emit many more usage events. Re-read the refs but
    // avoid another git child for the same pair within one running episode.
    if (cache?.tip === tip && cache.base === base) return "merged";
    const { code } = await gitExecOffLoop(cwd, ["merge-base", "--is-ancestor", tip, base]);
    if (code === 0 && cache) Object.assign(cache, { tip, base });
    // Only exit 1 proves outstanding work. Missing objects, timeouts and
    // other errors must never turn into permission to steer an old worker.
    return code === 0 ? "merged" : code === 1 ? "unmerged" : "unknown";
  } catch {
    return "unknown";
  }
}
