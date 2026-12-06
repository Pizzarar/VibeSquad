// idea-1782 / idea-1785 (@bug): the evidence review-writer.mjs judges writer runs by: the branch's commits from git and each
// candidate run's activity from its runner log. Both are records the Review caller cannot forge (the runner writes the log;
// git holds the commits). Read-only: `git log` / `rev-parse` / `merge-base` in the spawn's repo and runner log files.
// Anything unreadable returns null (the caller then counts every candidate run, the pre-1782 rule).
import fs from "node:fs";
import path from "node:path";
import { runnerHome } from "./backend/runner-client.mjs";
import { gitExecOffLoop } from "./git-spawn.mjs";
import { runActivityFromLog } from "./review-writer.mjs";

/** More commits than this between the fork point and the tip: not a unit branch, no evidence (fail closed). */
export const MAX_BRANCH_COMMITS = 1000;
/** A runner log larger than this is not read (rn-3420d9683a8e L6): null, so the run counts. Real logs reach 7+ MB. */
export const MAX_RUN_LOG_BYTES = 32 * 1024 * 1024;
/** Runner store dirs (live logs first, then imported ones), as push-guard.mjs RUNNER_LOG_DIRS. */
const LOG_DIRS = ["agents", "agents-archive"];
const RUNNER_ID_RE = /^rn-[A-Za-z0-9_-]{1,61}$/;
const REF_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9._/@~^-]{0,199}$/;
const MAINLINES = ["refs/remotes/origin/HEAD", "refs/remotes/origin/master", "refs/remotes/origin/main", "refs/heads/master", "refs/heads/main"];

const defaultGit = async (cwd, args) => {
  const r = await gitExecOffLoop(cwd, args, 5000).catch(() => null);
  return r?.ok ? String(r.out ?? "") : null;
};

/** A run's activity (review-writer.mjs runActivityFromLog) from its runner log; null when there is no readable log. */
export async function readRunActivity(id, { home = runnerHome(), maxBytes = MAX_RUN_LOG_BYTES } = {}) {
  if (!RUNNER_ID_RE.test(String(id ?? ""))) return null;
  for (const dir of LOG_DIRS) {
    const file = path.join(home, dir, `${id}.jsonl`);
    let text;
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile()) continue;
      if (st.size > maxBytes) return null; // too big to read on a spawn: cannot tell
      text = await fs.promises.readFile(file, "utf8");
    } catch {
      continue;
    }
    return runActivityFromLog(text);
  }
  return null;
}

/** The real path of a dir's git common dir (shared by every linked worktree of one repo); "" when not a git repo. */
async function gitCommonDir(dir, git) {
  const out = String((await git(dir, ["rev-parse", "--git-common-dir"])) ?? "").trim();
  if (!out) return "";
  try {
    return fs.realpathSync(path.resolve(dir, out));
  } catch {
    return "";
  }
}

/**
 * True when every candidate run's cwd is on disk and in the same repo (git common dir) as `cwd`. A run with no cwd, a gone
 * cwd (a swept worktree) or one in no git repo = false (cannot tell): otherwise a run planted in a look-alike repo could
 * stand in for real runs whose worktree is gone.
 */
async function sameRepoAsRuns(cwd, runs, git) {
  const want = await gitCommonDir(cwd, git);
  if (!want) return false;
  const seen = new Map();
  for (const a of runs) {
    const raw = typeof a?.cwd === "string" ? a.cwd.trim() : "";
    if (!raw || !path.isAbsolute(raw)) return false;
    const dir = path.resolve(raw);
    try {
      if (!fs.statSync(dir).isDirectory()) return false;
    } catch {
      return false;
    }
    if (!seen.has(dir)) seen.set(dir, await gitCommonDir(dir, git));
    if (seen.get(dir) !== want) return false;
  }
  return true;
}

/**
 * Evidence for one branch: { commits, activity, range, tip } or null (tip = the branch tip sha, idea-1798 spot-check).
 *   commits: the branch's own line fork-point..tip (--first-parent) as { sha, authorMs, commitMs, merge, inScope }; inScope =
 *            in base..tip when `base` is an ancestor of the tip (range = true), else every commit (range = false). The range
 *            end is always the tip. Commits a merge brings in (a back-merged mainline, another unit) are left out: their
 *            times overlap other worktrees' runs and would be mis-attributed. Leaving a commit out only lowers a run's last
 *            own commit time, so more of its may-write calls count (its own `git commit` call is one): never fewer writers.
 *   activity: runId -> runActivityFromLog(...) | null.
 * @param {{cwd: string, branch: string, base?: string, runs: any[], git?: (cwd: string, args: string[]) => Promise<string|null>, home?: string}} opts
 */
export async function loadWriterEvidence({ cwd: rawCwd, branch, base = "", runs = [], git = defaultGit, home } = {}) {
  const b = String(branch ?? "").trim();
  if (!rawCwd || !b || !REF_SAFE_RE.test(b)) return null;
  const cwd = path.resolve(String(rawCwd));
  try {
    if (!fs.statSync(cwd).isDirectory()) return null;
  } catch {
    return null;
  }
  // rn-3420d9683a8e H2: the commits must come from the repo the candidate runs worked in. A Review cwd in some other repo
  // (a look-alike with the same branch name) would let the caller hand in its own history. Every candidate run's cwd must be on
  // disk must share the Review cwd's git common dir (a linked worktree of the same repo does).
  if (runs.length && !(await sameRepoAsRuns(cwd, runs, git))) return null;
  const revParse = async (ref) => {
    const out = await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    const sha = String(out ?? "").trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : "";
  };
  const tip = (await revParse(`refs/heads/${b}`)) || (await revParse(`refs/remotes/origin/${b}`));
  if (!tip) return null;
  // Fork point = the NEAREST mainline merge-base (fewest branch commits): a stale origin/main must not pull merged mainline
  // history into the branch's commits.
  let fork = "";
  let forkCount = Infinity;
  const judged = new Set(); // origin/HEAD, origin/master and master are often one sha: judge it once
  for (const ref of MAINLINES) {
    const main = await revParse(ref);
    if (!main || main === tip || judged.has(main)) continue;
    judged.add(main);
    const mb = String((await git(cwd, ["merge-base", tip, main])) ?? "").trim();
    // mb === tip: this mainline already holds the branch (merged, or a fast-forward); it says nothing about the fork point.
    if (!/^[0-9a-f]{40,64}$/.test(mb) || mb === tip) continue;
    // rn-80f82116e662 L1: a failed or odd count (null, "", "abc") is no count: Number("") = 0 would win the fork point.
    const raw = String((await git(cwd, ["rev-list", "--count", `${mb}..${tip}`])) ?? "").trim();
    if (!/^\d+$/.test(raw)) continue;
    const n = Number(raw);
    if (n < forkCount) {
      fork = mb;
      forkCount = n;
    }
  }
  if (!fork) return null; // no mainline to fork from (or every one already holds the tip): cannot scope, fail closed
  const log = await git(cwd, ["log", "--first-parent", "--format=%H%x1f%at%x1f%ct%x1f%P", `--max-count=${MAX_BRANCH_COMMITS + 1}`, `${fork}..${tip}`]);
  if (log === null) return null;
  const commits = [];
  for (const line of log.split("\n")) {
    const [sha, at, ct, parents = ""] = line.trim().split("\x1f");
    if (!/^[0-9a-f]{40,64}$/.test(sha ?? "")) continue;
    commits.push({ sha, authorMs: Number(at) * 1000, commitMs: Number(ct) * 1000, merge: parents.trim().split(/\s+/).length > 1, inScope: true });
  }
  if (commits.length > MAX_BRANCH_COMMITS) return null;
  let range = false;
  const baseRef = String(base ?? "").trim();
  if (baseRef && REF_SAFE_RE.test(baseRef) && !baseRef.includes("..")) {
    const baseSha = await revParse(baseRef);
    // Only an ancestor of the tip narrows the scope; anything else (unknown, unrelated, the tip's descendant) = whole branch.
    // rn-3420d9683a8e H1: the tip itself is an empty range: it would scope out the commit that explains the writer.
    const isAnc = baseSha && baseSha !== tip ? await git(cwd, ["merge-base", "--is-ancestor", baseSha, tip]) : null;
    if (baseSha && baseSha !== tip && isAnc !== null) {
      const inRange = await git(cwd, ["rev-list", `--max-count=${MAX_BRANCH_COMMITS + 1}`, `${baseSha}..${tip}`]);
      if (inRange !== null) {
        // In scope = the branch's own commits (fork..tip) that are also in base..tip: mainline commits a back-merge or a
        // base below the fork point brings into base..tip are not branch commits and are dropped by the intersection.
        const set = new Set(inRange.split("\n").map((s) => s.trim()).filter(Boolean));
        // A truncated list (--max-count hit) may miss branch commits; one sharing no commit with the branch scopes nothing.
        // Either way the range cannot be trusted: whole branch.
        if (set.size <= MAX_BRANCH_COMMITS && commits.some((c) => set.has(c.sha))) {
          for (const c of commits) c.inScope = set.has(c.sha);
          range = true;
        }
      }
    }
  }
  const activity = {};
  for (const a of runs) {
    const id = String(a?.id ?? "");
    if (id && !(id in activity)) activity[id] = await readRunActivity(id, { home: home ?? runnerHome() });
  }
  return { commits, activity, range, tip };
}
