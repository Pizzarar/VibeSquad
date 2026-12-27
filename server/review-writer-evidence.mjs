// idea-1782 / idea-1785 (@bug): the evidence review-writer.mjs judges writer runs by: the branch's commits from git and each
// candidate run's activity from its runner log. Both are records the Review caller cannot forge (the runner writes the log;
// git holds the commits). Read-only: `git log` / `rev-parse` / `merge-base` in the spawn's repo, runner log files, and
// (idea-2950 A, below Tier A) one `git ls-files -v` + `git status` and the ref / reflog files of each candidate run's
// worktree (observeRunWorktrees).
// Anything unreadable returns null (the caller then counts every candidate run, the pre-1782 rule).
import fs from "node:fs";
import path from "node:path";
import { runnerHome } from "./backend/runner-client.mjs";
import { gitExecOffLoop } from "./git-spawn.mjs";
import { resolveManagedWorktreePath, resolveManagedWorktreeRoot } from "./team-worktrees.mjs";
import { gitDirsFs, readHeadFs, resolveRefsFs } from "./git-refs-fs.mjs";
import { COMMIT_SLACK_AFTER_MS, REVIEW_RANGE_LABEL_KEYS, isCommitCapableNonWriter, isWriterRun, reviewFamilyOf, runActivityFromLog, shellMayWrite, worktreeNameOfCwd } from "./review-writer.mjs";

/** More commits than this between the fork point and the tip: not a unit branch, no evidence (fail closed). */
export const MAX_BRANCH_COMMITS = 1000;
/** A runner log larger than this is not read (rn-3420d9683a8e L6): null, so the run counts. Real logs reach 7+ MB. */
export const MAX_RUN_LOG_BYTES = 32 * 1024 * 1024;
/** Runner store dirs (live logs first, then imported ones), as push-guard.mjs RUNNER_LOG_DIRS. */
const LOG_DIRS = ["agents", "agents-archive"];
const RUNNER_ID_RE = /^rn-[A-Za-z0-9_-]{1,61}$/;
const REF_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9._/@~^-]{0,199}$/;
export const UPSTREAM_MAINLINES = ["refs/remotes/origin/HEAD", "refs/remotes/origin/master", "refs/remotes/origin/main"];
const MAINLINES = [...UPSTREAM_MAINLINES, "refs/heads/master", "refs/heads/main"];

const GIT_TIMEOUT_MS = 5000;
const LS_FILES_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Run git off-loop with a single 5s budget (no module-wide retry).
 * Returns { ok, out, code } (`code` is null on timeout / spawn error / wedged worker, numeric on normal git exit).
 */
export async function defaultGitResult(cwd, args, opts) {
  const r = await gitExecOffLoop(cwd, args, GIT_TIMEOUT_MS, opts).catch(() => null);
  return { ok: Boolean(r?.ok), out: r?.ok ? String(r.out ?? "") : null, code: r ? r.code : null };
}

export const defaultGit = async (cwd, args, opts) => (await defaultGitResult(cwd, args, opts)).out;

// A Hub can review a different worktree's range. Only this exclusion-only
// fallback reads the explicit tip. It never scopes runner evidence or Tier A.
export async function loadRangeWriterFamilies(cwd, labels, tip, git = defaultGit, explainedTip = "") {
  const raw = REVIEW_RANGE_LABEL_KEYS.map(key => String(labels?.[key] ?? "").trim()).find(Boolean);
  if (!cwd || !raw) return null;
  const refs = raw.split("..");
  if (refs.length > 2 || !refs.every(ref => REF_SAFE_RE.test(ref))) return null;
  const resolve = async ref => (await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]))?.trim();
  const end = refs.length === 2 ? await resolve(refs[1]) : tip;
  if (explainedTip && end === explainedTip) return null;
  const base = await resolve(refs[0]);
  if (![base, end].every(sha => /^[0-9a-f]{40,64}$/.test(sha ?? ""))) return null;
  if (await git(cwd, ["merge-base", "--is-ancestor", base, end]) !== "") return null;

  // Git parses the trailer block. Body prose, merge credits and the committer
  // are not authors. Reject a truncated walk instead of losing exclusions.
  const log = await git(cwd, ["log", "--no-merges", "-z", `--max-count=${MAX_BRANCH_COMMITS + 1}`,
    "--format=%an <%ae>%n%(trailers:key=Co-Authored-By,unfold)", `${base}..${end}`, "--"]);
  if (!log?.endsWith("\0")) return null;
  const commits = log.slice(0, -1).split("\0");
  if (commits.length > MAX_BRANCH_COMMITS) return null;
  const families = new Set();
  let unknownCoauthor = false;
  const addIdentity = identity => {
    const [name, email] = identity.split("<");
    let recognized = false;
    // Display names often include spaces (Claude Sonnet 5.5, OpenAI Codex).
    for (const token of [...name.split(/\s+/), email?.split("@")[0]]) {
      const family = reviewFamilyOf(token);
      if (!family) continue;
      families.add(family);
      recognized = true;
    }
    return recognized;
  };
  for (const commit of commits) {
    const [author, ...trailers] = commit.split("\n");
    addIdentity(author);
    // A human author without credits is neutral. Each explicit co-author
    // must resolve independently, even if another trailer names a known model.
    for (const trailer of trailers) {
      if (trailer && !addIdentity(trailer.slice(trailer.indexOf(":") + 1))) unknownCoauthor = true;
    }
  }
  return { families: [...families], unknownCoauthor };
}

/** A run's activity (review-writer.mjs runActivityFromLog) from its runner log; null when there is no readable log. */
export async function readRunActivity(id, opts = {}) {
  const { home = runnerHome(), maxBytes = MAX_RUN_LOG_BYTES } = opts;
  if (!RUNNER_ID_RE.test(String(id ?? ""))) return null;
  const actOpts = Object.hasOwn(opts, "redirectRoots") && opts.redirectRoots !== undefined
    ? { redirectRoots: opts.redirectRoots }
    : null;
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
    return runActivityFromLog(text, actOpts);
  }
  return null;
}

/**
 * idea-3677 / Solid223 H2: the roots a shell output redirect must NEVER land under (repo common dir, managed worktree
 * sanctuary root, and every path from `git worktree list --porcelain`). Returns null on any failure (fail closed: no
 * external redirect is allowed).
 */
export async function loadRepoRedirectRoots(cwd, git = defaultGit, env = process.env) {
  const raw = typeof cwd === "string" ? cwd.trim() : "";
  if (!raw || !path.isAbsolute(raw)) return null;
  const commonDir = await gitCommonDir(raw, git);
  if (!commonDir) return null;
  const wtList = await git(raw, ["worktree", "list", "--porcelain"]);
  if (wtList === null) return null;
  const roots = [commonDir, path.resolve(resolveManagedWorktreeRoot(env))];
  for (const line of wtList.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const p = line.slice("worktree ".length).trim();
    if (!p || !path.isAbsolute(p)) return null;
    roots.push(path.resolve(p));
  }
  // L1 (Solid299): also protect absolute paths git reads/executes outside the repo (core.fsmonitor, core.hooksPath,
  // core.attributesFile, core.excludesFile). Exit code 1 (null) means no matching keys.
  const cfg = await git(raw, ["config", "--get-regexp", "^core\\.(fsmonitor|hookspath|attributesfile|excludesfile)$"]);
  if (typeof cfg === "string" && cfg) {
    const home = env?.HOME || env?.USERPROFILE || "";
    for (const line of cfg.split("\n")) {
      const sp = line.indexOf(" ");
      if (sp < 0) continue;
      const key = line.slice(0, sp).trim().toLowerCase();
      const val = line.slice(sp + 1).trim();
      if (!val || /^(?:true|false)$/i.test(val)) continue;
      let candidate = val;
      if (key === "core.fsmonitor") {
        const m = /^"([^"]+)"|^'([^']+)'|^(\S+)/.exec(val);
        candidate = m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
      } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        candidate = val.slice(1, -1);
      }
      if (candidate.startsWith("~/") && home) candidate = path.join(home, candidate.slice(2));
      if (candidate && path.isAbsolute(candidate)) roots.push(path.resolve(candidate));
    }
  }
  return [...new Set(roots)];
}

// ---------------------------------------------------------------------------------------------------------------------
// idea-2840 (@bug P0): a writer run's branch comes from the git state of its worktree, not the worktree's name. Worktree
// w2-2-a committed to branch onechat-w2-2-a: matching by the name string missed it. Read-only, from the files git keeps per
// linked worktree (HEAD, logs/HEAD): no subprocess per run.
// ---------------------------------------------------------------------------------------------------------------------

/** HEAD reflog subjects of a move that MADE the new commit in this worktree (commit, merge, pull, rebase, cherry-pick...);
 * a fast-forward only moved HEAD to a commit made elsewhere. */
const MADE_HERE_RE = /^(?:commit|merge |cherry-pick|revert|rebase|am|pull)[^:]*: (?!Fast-forward$)/;
const CHECKOUT_RE = /^checkout: moving from \S+ to (\S+)$/;
/** A HEAD reflog larger than this is not read: the worktree counts as unreadable (fail closed). */
const MAX_HEAD_REFLOG_BYTES = 8 * 1024 * 1024;
const BRANCH_LOOKUP_BATCH = 16;

const realOrEmpty = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return "";
  }
};

/**
 * The git state of one run cwd, as seen from the review repo (common dir `want`):
 *   { branches, made, unreadable: false }  a linked worktree of this repo: `branches` = its HEAD branch plus every branch its
 *                                           HEAD reflog checked out (lowercased); `made` = shas its HEAD reflog shows made here;
 *   { branches: [], made, unreadable: true } a missing / unreadable worktree in this repo's sanctuary (fail closed upstream);
 *   null                                    not this repo's worktree (another repo's sanctuary or a non-git dir elsewhere).
 */
async function worktreeState(cwd, want) {
  const dir = path.resolve(cwd);
  const ours = dir === resolveManagedWorktreePath(path.dirname(want), path.basename(dir));
  const unreadable = () => (ours ? { branches: [], made: new Set(), unreadable: true } : null);
  try {
    // Only the worktree's own .git: gitDirsFs walks up, and a removed worktree's leftover dir must not borrow a parent repo.
    await fs.promises.lstat(path.join(dir, ".git"));
  } catch {
    return unreadable();
  }
  const dirs = await gitDirsFs(dir);
  const common = dirs ? realOrEmpty(dirs.commonDir) : "";
  if (!common) return unreadable();
  if (common !== want) return null;
  const head = await readHeadFs(dirs);
  if (!head) return unreadable();
  let log = "";
  try {
    const file = path.join(dirs.gitDir, "logs", "HEAD");
    if ((await fs.promises.stat(file)).size > MAX_HEAD_REFLOG_BYTES) return unreadable();
    log = await fs.promises.readFile(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") return unreadable();
  }
  const branches = new Set();
  if (head.branch) branches.add(head.branch.toLowerCase());
  const made = new Set();
  for (const line of log.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const sha = line.split(" ")[1] ?? "";
    const subject = line.slice(tab + 1).trim();
    const moved = CHECKOUT_RE.exec(subject);
    if (moved && !/^[0-9a-f]{40,64}$/i.test(moved[1])) branches.add(moved[1].toLowerCase());
    if (/^[0-9a-f]{40,64}$/i.test(sha) && !/^0+$/.test(sha) && MADE_HERE_RE.test(subject)) made.add(sha.toLowerCase());
  }
  return { branches: [...branches], made, unreadable: false };
}

/**
 * idea-2840: run cwd -> worktreeState for every writer run whose cwd is a linked worktree path (review-writer.mjs
 * branchWriterRuns / widenBranchRuns read it). `repoCwd` names the repo: worktrees of another repo resolve to nothing.
 * An unreadable review repo resolves nothing (the name rule alone, as before).
 * @returns {Promise<Map<string, {branches: string[], made: Set<string>, unreadable: boolean}>>}
 */
export async function loadRunWorktrees(repoCwd, agents) {
  const out = new Map();
  const repo = repoCwd ? await gitDirsFs(path.resolve(String(repoCwd))) : null;
  const want = repo ? realOrEmpty(repo.commonDir) : "";
  if (!want) return out;
  const cwds = new Set();
  for (const raw of Array.isArray(agents) ? agents : []) {
    const a = raw?.agent ?? raw;
    if (!isWriterRun(a) && !isCommitCapableNonWriter(a)) continue;
    const cwd = typeof a.cwd === "string" ? a.cwd.trim() : "";
    if (cwd && path.isAbsolute(cwd) && worktreeNameOfCwd(cwd)) cwds.add(cwd);
  }
  const list = [...cwds];
  for (let i = 0; i < list.length; i += BRANCH_LOOKUP_BATCH) {
    await Promise.all(list.slice(i, i + BRANCH_LOOKUP_BATCH).map(async (cwd) => {
      const state = await worktreeState(cwd, want).catch(() => null);
      if (state) out.set(cwd, state);
    }));
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** idea-2841 M1: how long before a commit's time the shell call that made it may have started (pre-commit hooks, slow git). */
export const COMMIT_CALL_LEAD_MS = 15 * 60 * 1000;

/**
 * idea-2841 M1: whether a runner log shows a call that may have made a commit at one of `times`: a may-write call that is
 * not a structured file edit (a shell / opaque call; an Edit or Write tool never commits) starting at most
 * COMMIT_CALL_LEAD_MS before a time, up to COMMIT_SLACK_AFTER_MS after it. An unparseable log (null activity) = true.
 */
function logMayHaveCommitted(text, times) {
  const act = runActivityFromLog(text);
  if (!act || !Array.isArray(act.writeMs) || !Array.isArray(act.effectMs)) return true;
  const edits = [...act.effectMs];
  const calls = act.writeMs.filter((t) => {
    const i = edits.indexOf(t);
    if (i < 0) return true;
    edits.splice(i, 1);
    return false;
  });
  return times.some((c) => calls.some((t) => t >= c - COMMIT_CALL_LEAD_MS && t <= c + COMMIT_SLACK_AFTER_MS));
}

const GIT_COMMIT_CMD_RE = /\bgit\b[^;\n|&]*\b(?:commit|commit-tree|cherry-pick|revert|am|merge(?!-base)|rebase|pull)\b/;

/**
 * Solid277 L4 / Solid287 M2: true when a run's own runner log shows a non-read-only shell tool call executing a git
 * history-writing subcommand (commit, commit-tree, cherry-pick, revert, am, merge, rebase, pull) near any commit in
 * `commits`. Fails closed (returns true) when the log is missing, unreadable, too large, non-file, or corrupt, or when
 * a matching git call lacks a valid timestamp.
 *
 * Known gap: git aliases (e.g. `git ci`), wrapper scripts (`./scripts/commit.sh`, `npm run ...`, `make`), subagents,
 * and obfuscated shell commands (`git co$(echo mmit)`) are intentionally not detected here because ordinary UX Reviews
 * routinely run npm and build scripts and counting those would wrongly lock their family out of reviewing.
 */
export async function runLogShowsGitCommit(id, commits, { home = runnerHome(), maxBytes = MAX_RUN_LOG_BYTES } = {}) {
  const times = (Array.isArray(commits) ? commits : [])
    .flatMap((c) => [c?.authorMs, c?.commitMs])
    .filter(Number.isFinite);
  if (!times.length) return false;
  if (!RUNNER_ID_RE.test(String(id ?? ""))) return true;
  for (const dir of LOG_DIRS) {
    const file = path.join(home, dir, `${id}.jsonl`);
    let text;
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile() || st.size > maxBytes) return true;
      text = await fs.promises.readFile(file, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") continue;
      return true;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { return true; }
      if (!e || typeof e !== "object") return true;
      if (e.type !== "tool" || e.phase !== "call") continue;
      const kind = String(e.kind ?? "").trim();
      const name = String(e.name ?? "").trim();
      const cmd = kind === "execute"
        ? e.command
        : (name === "Bash" || name === "bash" || name === "PowerShell") ? e.input?.command : null;
      if (typeof cmd !== "string" || !cmd.trim() || !GIT_COMMIT_CMD_RE.test(cmd)) continue;
      const ts = Number(e.ts);
      if (!Number.isFinite(ts)) {
        if (shellMayWrite(cmd)) return true;
        continue;
      }
      if (!times.some((c) => ts >= c - COMMIT_CALL_LEAD_MS && ts <= c + COMMIT_SLACK_AFTER_MS)) continue;
      if (shellMayWrite(cmd)) return true;
    }
    return false;
  }
  return true;
}

/**
 * idea-2840: whether a run's own runner log names any of `names` (a branch, or a worktree on it) as a whole token: true /
 * false, or null when the log is missing, too big or unreadable (cannot tell). Used only for runs whose worktree is gone.
 * idea-2841 M1: with `times` (the in-scope own commit times inside the run's lifetime), a log that never names the branch
 * is false only when it also shows no call that may have made one of those commits (logMayHaveCommitted); else null, so
 * the run stays an extra writer: a candidate's overlapping lifetime must never hide an untraced committer.
 * @param {string} id
 * @param {string[]} names
 * @param {{ home?: string, maxBytes?: number, times?: number[] | null }} [opts]
 */
export async function runLogNamesBranch(id, names, { home = runnerHome(), maxBytes = MAX_RUN_LOG_BYTES, times = null } = {}) {
  if (!RUNNER_ID_RE.test(String(id ?? ""))) return null;
  const want = [...new Set((names ?? []).map((n) => String(n ?? "").trim()).filter(Boolean))];
  for (const dir of LOG_DIRS) {
    const file = path.join(home, dir, `${id}.jsonl`);
    let text;
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile()) continue;
      if (st.size > maxBytes) return null;
      text = await fs.promises.readFile(file, "utf8");
    } catch {
      continue;
    }
    const named = want.length > 0 && new RegExp(`(?<![\\w.-])(?:${want.map(escapeRe).join("|")})(?![\\w-])`, "i").test(text);
    if (named) return true;
    if (Array.isArray(times) && times.length && logMayHaveCommitted(text, times)) return null;
    return false;
  }
  return null;
}

/**
 * idea-2840 part 2: the `branch` label a writer spawn records when it has none: the current branch of the linked worktree it
 * runs in. "" for a reviewer / non-worker, a main checkout, a detached or unreadable HEAD, or master/main.
 */
export async function spawnBranchLabel(labels, { cwd, title } = {}) {
  const l = labels ?? {};
  if (String(l.branch ?? "").trim()) return "";
  if (!isWriterRun({ labels: l, title, profile: l.profile, role: l.role })) return "";
  const dir = typeof cwd === "string" ? cwd.trim() : "";
  if (!dir || !path.isAbsolute(dir) || !worktreeNameOfCwd(dir)) return "";
  try {
    await fs.promises.lstat(path.join(dir, ".git"));
  } catch {
    return "";
  }
  const branch = (await readHeadFs(await gitDirsFs(dir)))?.branch ?? "";
  return branch && !/^(?:master|main)$/.test(branch) ? branch : "";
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
 * idea-2983: partition candidate runs into those sharing the review repo's git common dir (`sameRepo`) and those on disk
 * in a different valid git repo (`otherRepo`). Any missing, relative, unreadable, or non-git cwd (except a swept worktree
 * in *this* repo's managed sanctuary when `allowSwept` is true) fails closed (`ok: false`).
 */
export async function partitionRunsByRepo(cwd, runs, git = defaultGit, { allowSwept = false } = {}) {
  const want = await gitCommonDir(cwd, git);
  if (!want) return { ok: false, sameRepo: [], otherRepo: [] };
  const seen = new Map();
  const sameRepo = [];
  const otherRepo = [];
  for (const a of runs) {
    const raw = typeof a?.cwd === "string" ? a.cwd.trim() : "";
    if (!raw || !path.isAbsolute(raw)) return { ok: false, sameRepo: [], otherRepo: [] };
    const dir = path.resolve(raw);
    try {
      fs.lstatSync(dir);
    } catch (error) {
      if (allowSwept && error.code === "ENOENT" &&
          dir === resolveManagedWorktreePath(path.dirname(want), path.basename(dir))) {
        sameRepo.push(a);
        continue;
      }
      return { ok: false, sameRepo: [], otherRepo: [] };
    }
    if (!seen.has(dir)) seen.set(dir, await gitCommonDir(dir, git));
    const common = seen.get(dir);
    if (!common) return { ok: false, sameRepo: [], otherRepo: [] };
    if (common === want) sameRepo.push(a);
    else otherRepo.push(a);
  }
  return { ok: true, sameRepo, otherRepo };
}

/**
 * Live candidate directories must share the review repo's git common dir. W3 can retain a swept run when its recorded
 * directory is a missing worktree in the configured sanctuary namespace for that repo.
 */
export async function sameRepoAsRuns(cwd, runs, git, { allowSwept = false } = {}) {
  const res = await partitionRunsByRepo(cwd, runs, git, { allowSwept });
  return res.ok && res.otherRepo.length === 0;
}

/**
 * Resolve the upstream once. A local integration can contain commits still pending upstream.
 * idea-3148: for a tip already on the upstream, `deltaBase` is a caller-named base (a review-range label) newer than the
 * proved fork, or the label base when no fork can be proved. It never replaces `base`: inspectReview judges risk on the
 * proved fork..tip range and narrows the reviewed range to deltaBase..tip only when that is not Tier A.
 */
export async function reviewScope(cwd, tip, baseRef = "", git = defaultGit) {
  const { upstream, bases, mergedBase, deltaBase, atUpstream } = await upstreamReview(cwd, tip, baseRef, git);
  if (mergedBase != null) {
    return {
      base: mergedBase,
      range: mergedBase ? [`${mergedBase}..${tip}`] : [],
      ...(deltaBase ? { deltaBase } : {}),
      ...(atUpstream ? { atUpstream: true } : {}),
    };
  }
  if (upstream) return nearestFork(cwd, tip, upstream, bases, git);
  return reviewForkScope(cwd, tip, git);
}

/** Return the fork proved by the upstream merge, "" if unverifiable, or null if the tip is unmerged. */
export async function postMergeReviewBase(cwd, tip, baseRef = "", git = defaultGit) {
  return (await upstreamReview(cwd, tip, baseRef, git)).mergedBase ?? null;
}

async function upstreamReview(cwd, tip, baseRef, git) {
  for (const ref of UPSTREAM_MAINLINES) {
    const upstream = (await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]))?.trim();
    if (!upstream) continue;
    const bases = await mergeBases(cwd, tip, upstream, git);
    if (!bases) return { mergedBase: "" };
    if (bases[0] !== tip) return { upstream, bases };
    const fork = await historicalFork(cwd, tip, upstream, git);
    if (!baseRef) return { mergedBase: fork, ...(tip === upstream ? { atUpstream: true } : {}) };
    if (!REF_SAFE_RE.test(baseRef) || baseRef.includes("..")) return { mergedBase: "" };
    const base = (await git(cwd, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]))?.trim();
    // The tip is on the upstream, so a base that is its ancestor is on the upstream too (both range ends on origin).
    if (!base || base === tip || await git(cwd, ["merge-base", "--is-ancestor", base, tip]) === null) return { mergedBase: "" };
    if (!fork) return { mergedBase: "", deltaBase: base };
    if (await git(cwd, ["merge-base", "--is-ancestor", base, fork]) !== null) return { mergedBase: fork };
    if (await git(cwd, ["merge-base", "--is-ancestor", fork, base]) !== null) return { mergedBase: fork, deltaBase: base };
    return { mergedBase: "" };
  }
  return {};
}

async function historicalFork(cwd, tip, upstream, git) {
  // idea-3148: `--ancestry-path --first-parent` only follows first-parent edges, so a tip that reached the upstream as the
  // side parent of a lane catch-up merge that was then fast-forwarded (548d661f1 via 7e6cd3010) had no path and gave "".
  // Walk the upstream's own first-parent chain and take its oldest commit that contains the tip (full ancestry path). That
  // integration commit is fixed by upstream history, never by a caller label.
  const [chain, descendants] = await Promise.all([
    git(cwd, ["rev-list", "--first-parent", `${tip}..${upstream}`]),
    git(cwd, ["rev-list", "--ancestry-path", `${tip}..${upstream}`]),
  ]);
  if (chain == null || descendants == null) return "";
  const contains = new Set(descendants.split("\n").filter(Boolean));
  let integration = "";
  // Containment is monotonic along the chain (newest first): stop at the first commit without the tip.
  for (const sha of chain.split("\n")) {
    if (!contains.has(sha)) break;
    integration = sha;
  }
  if (!integration) return "";
  // The first upstream commit containing tip must have acquired it from a side parent.
  // If its first parent already contains tip, upstream history has no separate landing boundary.
  const fork = (await git(cwd, ["merge-base", "--all", `${integration}^1`, tip]))?.trim();
  if (!/^[0-9a-f]{40,64}$/.test(fork ?? "") || fork === tip) return "";
  return fork;
}

/**
 * Reflog subjects of a ref move that MADE a new commit on that ref, in the worktree that had it checked out. Fast-forwards,
 * resets, `branch: Created from`, pulls and rebases only point the ref at an existing commit (maybe a mainline one): never.
 * rn-24ee81d973c6 M1: an automatic `git merge` ("merge <x>: Merge made by ...") never commits the run's unstaged edits to
 * files the merge did not touch, so it is no proof the run committed its work: never an own commit. Any recovered commit with
 * two or more parents (`commit (merge)`) is dropped too (readOwnReflog) and writerRunsByEvidence ignores a merge-flagged one.
 */
const OWN_COMMIT_SUBJECT_RE = /^(?:commit(?: \((?:amend|initial)\))?: |cherry-pick: |revert: )/;
/** A commit made at a ref move has (to the second) the move's time; more apart = not made there (or a rewritten date). */
const REFLOG_COMMIT_SKEW_MS = 60 * 1000;

/** Own-commit entries of a reflog (`git log -g`, newest first, capped): sha -> { commitMs, merge }. null when unreadable. */
async function readOwnReflog(cwd, ref, git) {
  const out = await git(cwd, ["log", "-g", "--date=unix", "--format=%H%x1f%gd%x1f%ct%x1f%P%x1f%gs", `--max-count=${MAX_BRANCH_COMMITS}`, ref, "--"]); // rn-24ee81d973c6 L2: `--` = a file named HEAD is no ambiguity
  if (out === null) return null;
  const own = new Map();
  for (const line of out.split("\n").slice(0, MAX_BRANCH_COMMITS)) {
    const [sha, gd = "", ct = "", parents = "", ...rest] = line.trim().split("\x1f");
    if (!/^[0-9a-f]{40,64}$/.test(sha ?? "") || own.has(sha)) continue;
    const moved = /@\{(\d+)\}$/.exec(gd);
    const commitMs = /^\d+$/.test(ct) ? Number(ct) * 1000 : NaN;
    if (!moved || !Number.isFinite(commitMs) || !OWN_COMMIT_SUBJECT_RE.test(rest.join("\x1f"))) continue;
    if (Math.abs(Number(moved[1]) * 1000 - commitMs) > REFLOG_COMMIT_SKEW_MS) continue;
    if (parents.trim().split(/\s+/).length > 1) continue; // rn-24ee81d973c6 M1: a merge never proves the run's edits were committed
    own.set(sha, { commitMs, merge: false });
  }
  return own;
}

/**
 * idea-1782: the branch's own commits that `fork..tip` no longer reaches, as own-commit-time-only entries
 * { sha, authorMs, commitMs, merge, inScope: false, cwds }. A commit is kept only when
 *   - `refs/heads/<branch>`'s reflog shows it MADE on the branch (OWN_COMMIT_SUBJECT_RE, its commit time = the move's time),
 *   - the HEAD reflog of a candidate run's worktree shows it made THERE (cwds = those runs' cwds, as given): a commit made on
 *     the branch from another worktree, or a mainline commit, is credited to no run,
 *   - it is an ancestor of the tip (among its MAX_BRANCH_COMMITS newest) and not already loaded.
 * authorMs = commitMs: an author date survives amends and cherry-picks, so only the time the commit was made here counts.
 * Anything unreadable or truncated drops entries, never fails: fewer own commits only make more may-write calls count.
 */
async function reflogOwnCommits({ cwd, branch, tip, runs, loaded, git }) {
  const onBranch = await readOwnReflog(cwd, `refs/heads/${branch}`, git);
  if (!onBranch?.size) return [];
  const cand = new Map(); // sha -> { commitMs, merge, cwds }
  const byDir = new Map(); // resolved run cwd -> raw run cwds (writerRunsByEvidence matches the run's own cwd string)
  for (const a of runs) {
    const raw = typeof a?.cwd === "string" ? a.cwd.trim() : "";
    if (!raw) continue;
    const dir = path.resolve(raw);
    if (!byDir.has(dir)) byDir.set(dir, []);
    if (!byDir.get(dir).includes(raw)) byDir.get(dir).push(raw);
  }
  for (const [dir, raws] of byDir) {
    const here = await readOwnReflog(dir, "HEAD", git);
    if (!here) continue;
    for (const [sha, c] of onBranch) {
      if (loaded.has(sha) || here.get(sha)?.commitMs !== c.commitMs) continue;
      if (!cand.has(sha)) cand.set(sha, { ...c, cwds: [] });
      for (const r of raws) if (!cand.get(sha).cwds.includes(r)) cand.get(sha).cwds.push(r);
    }
  }
  if (!cand.size) return [];
  const anc = await git(cwd, ["rev-list", `--max-count=${MAX_BRANCH_COMMITS}`, tip]);
  if (anc === null) return [];
  const ancestors = new Set(anc.split("\n").map((s) => s.trim()).filter(Boolean));
  const out = [];
  for (const [sha, c] of cand) {
    if (ancestors.has(sha)) out.push({ sha, authorMs: c.commitMs, commitMs: c.commitMs, merge: c.merge, inScope: false, cwds: c.cwds });
  }
  return out;
}

/**
 * Evidence for one branch:{ commits, activity, range, tip } or null (tip = the branch tip sha, idea-1798 spot-check).
 *   commits: the branch's own line fork-point..tip (--first-parent) as { sha, authorMs, commitMs, merge, inScope }; inScope =
 *            in base..tip when `base` is an ancestor of the tip (range = true), else every commit (range = false). The range
 *            end is always the tip. Commits a merge brings in (a back-merged mainline, another unit) are left out: their
 *            times overlap other worktrees' runs and would be mis-attributed. Leaving a commit out only lowers a run's last
 *            own commit time, so more of its may-write calls count (its own `git commit` call is one): never fewer writers.
 *            idea-1782: plus reflogOwnCommits' entries (inScope:false, `cwds`): own commits the fork point no longer reaches
 *            (main merged the branch), only ever a run's last own commit time.
 *   activity: runId -> runActivityFromLog(...) | null.
 *   observed: runId -> observeRunWorktrees(...) ONLY when the caller opts in with `observe: true` (idea-2950 A, below Tier A
 *   only; rn-4fffb33a146e H1). Default: {} (no observation; every may-write call counts, the strict pre-2950 rule), so no
 *   caller (Tier A admission included) can clear a writer by observation without asking for it.
 * @param {{cwd: string, branch: string, base?: string, runs: any[], git?: (cwd: string, args: string[]) => Promise<string|null>, home?: string, observe?: boolean}} opts
 */
export async function loadWriterEvidence({ cwd: rawCwd, branch, base = "", runs = [], git = defaultGit, home, observe = false } = {}) {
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
  const gitResult = async (args) => {
    if (git === defaultGit) return defaultGitResult(cwd, args);
    const out = await git(cwd, args);
    return { ok: out !== null, out, code: out !== null ? 0 : null };
  };
  const revParseResult = async (ref) => {
    const r = await gitResult(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    const sha = String(r.out ?? "").trim();
    return { sha: /^[0-9a-f]{40,64}$/.test(sha) ? sha : "", code: r.code };
  };
  const revParse = async (ref) => (await revParseResult(ref)).sha;
  const tip = (await revParse(`refs/heads/${b}`)) || (await revParse(`refs/remotes/origin/${b}`));
  if (!tip) return null;
  const { base: fork, range: revisions } = await reviewForkScope(cwd, tip, git);
  if (!fork) return null; // no mainline to fork from (or every one already holds the tip): cannot scope, fail closed
  const log = await git(cwd, ["log", "--first-parent", "--format=%H%x1f%at%x1f%ct%x1f%P", `--max-count=${MAX_BRANCH_COMMITS + 1}`, ...revisions]);
  if (log === null) return null;
  const commits = [];
  for (const line of log.split("\n")) {
    const [sha, at, ct, parents = ""] = line.trim().split("\x1f");
    if (!/^[0-9a-f]{40,64}$/.test(sha ?? "")) continue;
    commits.push({ sha, authorMs: Number(at) * 1000, commitMs: Number(ct) * 1000, merge: parents.trim().split(/\s+/).length > 1, inScope: true });
  }
  if (commits.length > MAX_BRANCH_COMMITS) return null;
  let range = false;
  let rangeError = "";
  const baseRef = String(base ?? "").trim();
  if (baseRef) {
    if (!REF_SAFE_RE.test(baseRef) || baseRef.includes("..")) {
      rangeError = "base-invalid";
    } else {
      const baseRes = await revParseResult(baseRef);
      const baseSha = baseRes.sha;
      // Only an ancestor of the tip narrows the scope; anything else (unknown, unrelated, the tip's descendant) = fail closed.
      // rn-3420d9683a8e H1: the tip itself is an empty range: it would scope out the commit that explains the writer.
      if (!baseSha) {
        rangeError = baseRes.code === null && git === defaultGit ? "base-timeout" : "base-unresolvable";
      } else if (baseSha === tip) {
        rangeError = "base-at-tip";
      } else {
        const ancRes = await gitResult(["merge-base", "--is-ancestor", baseSha, tip]);
        if (!ancRes.ok) {
          rangeError = ancRes.code === null ? (git === defaultGit ? "merge-base-timeout" : "merge-base-failed") : "not-ancestor";
        } else {
          const rangeRes = await gitResult(["rev-list", `--max-count=${MAX_BRANCH_COMMITS + 1}`, `${baseSha}..${tip}`]);
          if (!rangeRes.ok) {
            rangeError = rangeRes.code === null && git === defaultGit ? "rev-list-timeout" : "rev-list-failed";
          } else {
            // In scope = the branch's own commits (fork..tip) that are also in base..tip: mainline commits a back-merge or a
            // base below the fork point brings into base..tip are not branch commits and are dropped by the intersection.
            const set = new Set(String(rangeRes.out ?? "").split("\n").map((s) => s.trim()).filter(Boolean));
            // A truncated list (--max-count hit) may miss branch commits; one sharing no commit with the branch scopes nothing.
            // Either way the range cannot be trusted: record the reason and never widen silently.
            if (set.size > MAX_BRANCH_COMMITS) rangeError = "range-truncated";
            else if (!commits.some((c) => set.has(c.sha))) rangeError = "range-empty-on-branch";
            else {
              for (const c of commits) c.inScope = set.has(c.sha);
              range = true;
            }
          }
        }
      }
    }
  }
  // idea-1782 (BRG hub-b4b3, probe rn-2a10c572eb22): once main has merged the branch, the fork point is the review base and
  // the branch's earlier own commits sit below it. Their runs then had no own commit and every may-write call they ever made
  // counted. Give those commits back from the reflogs, ONLY as own-commit times (inScope:false + cwds): never in scope, never
  // unexplained, never a change to `range`. A missing / unreadable reflog adds nothing (the pre-fix result).
  if (commits.length) commits.push(...(await reflogOwnCommits({ cwd, branch: b, tip, runs, loaded: new Set(commits.map((c) => c.sha)), git })));
  const redirectRoots = await loadRepoRedirectRoots(cwd, git);
  const activity = {};
  for (const a of runs) {
    const id = String(a?.id ?? "");
    if (id && !(id in activity)) activity[id] = await readRunActivity(id, { home: home ?? runnerHome(), redirectRoots });
  }
  const observed = observe === true ? await observeRunWorktrees(runs, activity, { git, branch: b }) : {};
  return { commits, activity, observed, range, tip, ...(rangeError ? { rangeError } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------
// idea-2950 A (gate audit 12-19 row 19): host-observed file changes, BELOW TIER A ONLY (resolveWriterFamilies routing;
// review-risk.mjs / cumulativeWriters never take an observation, rn-1db3cb58c13a scope cut). A run whose only late tool
// calls MAY have written (a shell command off the read-only allowlist, a cap-cut ACP command, an unknown tool) is no writer
// when its worktree shows nothing those calls could have left: on the reviewed branch, `git status` clean (untracked files
// included), no index entry hidden by assume-unchanged / skip-worktree, and no HEAD / branch / stash ref or reflog change
// since (review-writer.mjs observedNoChangeSince). "Since" is the kernel clock (file mtimes), never a git date: a commit or
// reflog entry can carry any date (rn-1db3cb58c13a H1). Fail closed (null = no observation, the calls count): no .git of its
// own, another branch or a detached HEAD, a missing / empty / malformed / unreadable reflog, a reflog whose last entry is not
// the ref's value (a move with logging off), a stash ref without a reflog or the reverse, any read error.
// Accepted residuals (below Tier A only): an opaque command that writes outside this worktree (another worktree, a
// subagent elsewhere) or copies its edits out and discards them here (checkout -- / rm, no ref move); a same-uid process
// that rewrites mtimes. A structured edit tool aimed outside the cwd was never counted either.
// ---------------------------------------------------------------------------------------------------------------------

const ABSENT = Symbol("absent");

/**
 * A reflog file's entries [{ sha, ms }] (sha = the entry's new value), oldest first. ABSENT when the file does not exist
 * (ENOENT); null when it is unreadable, too big, empty or has a malformed line: missing history proves nothing. `oidLen`
 * (40 sha1 / 64 sha256, the repo's object id length): an entry whose ids are any other length is malformed
 * (rn-4fffb33a146e M1); any other `oidLen` = every file malformed.
 */
async function readReflog(file, oidLen = 0) {
  let text;
  try {
    if ((await fs.promises.stat(file)).size > MAX_HEAD_REFLOG_BYTES) return null;
    text = await fs.promises.readFile(file, "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? ABSENT : null;
  }
  if (oidLen !== 40 && oidLen !== 64) return null;
  const entry = new RegExp(`^([0-9a-f]{${oidLen}}) ([0-9a-f]{${oidLen}}) .*> (\\d{1,12}) [+-]\\d{4}(?:\\t|$)`);
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    // "<old> <new> <name> <<email>> <unix seconds> <+-hhmm>\t<message>"
    const m = entry.exec(line);
    if (!m) return null;
    out.push({ sha: m[2], ms: Number(m[3]) * 1000 });
  }
  return out.length ? out : null;
}

/** mtime (ms, kernel clock) of `file`; ABSENT on ENOENT, null on any other error. */
async function mtimeMs(file) {
  try {
    return (await fs.promises.lstat(file)).mtimeMs;
  } catch (error) {
    return error?.code === "ENOENT" ? ABSENT : null;
  }
}

/**
 * The index file's identity (inode, size, mtime, ctime), or null (missing / unreadable). Taken before the flag read and
 * after `git status`: a different value means the two reads may have seen different indexes (rn-4fffb33a146e M2).
 */
async function indexStamp(file) {
  try {
    const st = await fs.promises.lstat(file, { bigint: true });
    if (!st.isFile()) return null;
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

/** Porcelain v2 output that a real `git status` printed for a clean tree: a branch header and no entry. */
function statusIsClean(out) {
  if (typeof out !== "string") return null;
  const recs = out.split("\0").filter(Boolean);
  if (!recs.some((r) => r.startsWith("# branch.oid "))) return null; // not git status output: cannot tell
  return recs.every((r) => r.startsWith("# "));
}

function validSkippedPath(p) {
  if (!p || p.startsWith("/") || p.includes("\\") || p.includes("\uFFFD")) return false;
  const clean = p.endsWith("/") ? p.slice(0, -1) : p;
  if (!clean || clean.endsWith("/")) return false;
  for (const seg of clean.split("/")) {
    if (!seg || seg === "." || seg === "..") return false;
  }
  return true;
}

/**
 * `git ls-files -v -z --sparse` output: returns `{ skipped, probe }` (`skipped`: the `S` paths, empty when none;
 * `probe`: one valid non-skipped `H` file path used as a positive control for `sparse-checkout check-rules`) when no
 * entry is hidden by a lowercase assume-unchanged tag and every record is well-formed (rn-1db3cb58c13a H3, Solid199 M1);
 * `false` on any lowercase assume-unchanged tag; `null` when it is not ls-files output or a record is malformed.
 */
function parseIndexVisibility(out) {
  if (typeof out !== "string") return null;
  const skipped = [];
  let probe = "";
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    if (!/^[A-Za-z?] /.test(rec)) return null;
    const tag = rec[0];
    const file = rec.slice(2);
    if (!file) return null;
    if (/[a-z]/.test(tag)) return false;
    if (tag === "S") {
      if (!validSkippedPath(file)) return null;
      skipped.push(file);
    } else if (!probe && tag === "H" && !file.endsWith("/") && validSkippedPath(file)) {
      probe = file;
    }
  }
  return { skipped, probe };
}

/**
 * Solid151 M1 / Solid199 L1: an `S` (skip-worktree) entry cannot hide a working-tree edit only when sparse checkout is
 * active for this worktree (`core.sparseCheckout=true`) AND git's own matcher (`sparse-checkout check-rules -z`)
 * reports none of the skipped paths match the sparse patterns. A valid included (`H`) `probe` path is sent alongside
 * `skipped` and must be echoed back as the sole match (`${probe}\0`), so a git stub/wrapper that drops stdin (producing
 * `""`) fails closed instead of misclassifying all `S` entries as excluded. Fail closed on any git error or match.
 */
async function skippedOutsideSparse(dir, skipped, probe, git) {
  if (!probe) return false;
  const cfg = await git(dir, ["config", "--bool", "--get", "core.sparseCheckout"]);
  if (typeof cfg !== "string" || cfg.trim() !== "true") return false;
  const input = `${probe}\0${skipped.join("\0")}\0`;
  const matched = await git(dir, ["sparse-checkout", "check-rules", "-z"], { input, maxBuffer: LS_FILES_MAX_BUFFER });
  return matched === `${probe}\0`;
}

/**
 * Solid151 M1: true only when nothing exists on disk at any skipped path (`lstat`, so dangling symlinks count as
 * existing) and no parent directory along the path was replaced by a file or symlink. Caches ancestor `lstat` results
 * so thousands of excluded paths under a few absent directories require only a handful of syscalls.
 */
async function allSkippedAbsentOnDisk(dir, skipped) {
  const cache = new Map(); // rel -> "absent" | "dir" | "bad"
  for (const raw of skipped) {
    if (!raw || raw.includes("\uFFFD")) return false;
    const clean = raw.endsWith("/") ? raw.slice(0, -1) : raw;
    const parts = clean.split("/");
    let cur = "";
    let absent = false;
    for (let i = 0; i < parts.length; i++) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      const isLast = i === parts.length - 1;
      let state = cache.get(cur);
      if (state === undefined) {
        try {
          const st = await fs.promises.lstat(path.join(dir, cur));
          state = st.isDirectory() ? "dir" : "bad";
        } catch (err) {
          state = err?.code === "ENOENT" ? "absent" : "bad";
        }
        cache.set(cur, state);
      }
      if (state === "absent") {
        absent = true;
        break;
      }
      if (isLast || state !== "dir") return false;
    }
    if (!absent) return false;
  }
  return true;
}

/**
 * One worktree's observation on `branch`: { clean: true, lastMoveMs } (lastMoveMs = newest mtime of HEAD, the branch ref,
 * refs/stash, their reflogs, packed-refs and the refs/ + logs/refs/ dirs, or of any of those reflogs' entries),
 * { clean: false } (changes present), or null (cannot observe: see the block comment). Status is read before the refs: a
 * commit landing in between shows as a move.
 */
export async function observeWorktree(dir, git = defaultGit, { branch = "" } = {}) {
  const b = String(branch ?? "").trim();
  if (!b || !REF_SAFE_RE.test(b)) return null;
  try {
    await fs.promises.lstat(path.join(dir, ".git")); // its own .git: a removed worktree must not borrow a parent repo
  } catch {
    return null;
  }
  const dirs = await gitDirsFs(dir);
  if (!dirs) return null;
  if ((await readHeadFs(dirs))?.branch !== b) return null; // another branch or detached: not the reviewed branch's worktree
  // Both reads must see one index: no flag set between them (rn-4fffb33a146e M2). defaultGit runs --no-optional-locks, so
  // status does not rewrite the index on refresh and an untouched index keeps its stamp.
  const indexFile = path.join(dirs.gitDir, "index");
  const stampBefore = await indexStamp(indexFile);
  if (!stampBefore) return null;
  const vis = parseIndexVisibility(await git(dir, ["-c", "core.fsmonitor=false", "ls-files", "-v", "-z", "--sparse"],
    { maxBuffer: LS_FILES_MAX_BUFFER }));
  if (!vis) return null;
  if (vis.skipped.length > 0 && !(await skippedOutsideSparse(dir, vis.skipped, vis.probe, git))) return null;
  const clean = statusIsClean(await git(dir, ["-c", "core.fsmonitor=false", "status", "--porcelain=v2",
    "--branch", "-z", "--untracked-files=all", "--ignore-submodules=none"]));
  if (clean === null) return null;
  if (vis.skipped.length > 0 && !(await allSkippedAbsentOnDisk(dir, vis.skipped))) return null;
  if ((await indexStamp(indexFile)) !== stampBefore) return null;
  if (!clean) return { clean: false };
  const branchRef = `refs/heads/${b}`;
  const refs = await resolveRefsFs(dirs, ["HEAD", branchRef, "refs/stash"]);
  if (!refs || !refs.get("HEAD") || refs.get(branchRef) !== refs.get("HEAD")) return null;
  // The repo's object id length, from HEAD's value: reflog ids of any other length are malformed (rn-4fffb33a146e M1).
  const oidLen = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(refs.get("HEAD")) ? refs.get("HEAD").length : 0;
  if (!oidLen) return null;
  const times = [];
  // Every reflog must end at its ref's value: a ref moved with logging off (core.logAllRefUpdates=false) is unrecorded.
  const logged = async (file, sha) => {
    const log = await readReflog(file, oidLen);
    if (!Array.isArray(log) || log[log.length - 1].sha !== sha) return false;
    for (const e of log) times.push(e.ms);
    return true;
  };
  if (!(await logged(path.join(dirs.gitDir, "logs", "HEAD"), refs.get("HEAD")))) return null;
  if (!(await logged(path.join(dirs.commonDir, "logs", ...branchRef.split("/")), refs.get(branchRef)))) return null;
  const stashLog = path.join(dirs.commonDir, "logs", "refs", "stash");
  if (refs.get("refs/stash")) {
    if (!(await logged(stashLog, refs.get("refs/stash")))) return null;
  } else if ((await readReflog(stashLog, oidLen)) !== ABSENT) return null; // a reflog for no ref (or an unreadable one): cannot tell
  const required = [path.join(dirs.gitDir, "HEAD"), path.join(dirs.gitDir, "logs", "HEAD"),
    path.join(dirs.commonDir, "logs", ...branchRef.split("/")), path.join(dirs.commonDir, "refs"),
    path.join(dirs.commonDir, "logs", "refs")];
  // Loose refs may be packed (absent); the refs/ and logs/refs/ dir mtimes catch a stash ref / reflog created or removed.
  const optional = [path.join(dirs.commonDir, ...branchRef.split("/")), path.join(dirs.commonDir, "refs", "stash"), stashLog,
    path.join(dirs.commonDir, "packed-refs")];
  for (const [file, must] of [...required.map((f) => [f, true]), ...optional.map((f) => [f, false])]) {
    const t = await mtimeMs(file);
    if (t === null || (t === ABSENT && must)) return null;
    if (t !== ABSENT) times.push(t);
  }
  if (!times.every(Number.isFinite)) return null;
  let lastMoveMs = -Infinity;
  for (const t of times) if (t > lastMoveMs) lastMoveMs = t; // no spread: a long reflog must not overflow the stack
  return { clean: true, lastMoveMs };
}

/**
 * idea-2950 A (below Tier A only): runId -> observeWorktree of the run's worktree on `branch` (the reviewed branch), for
 * each run with a may-write call that is not a structured edit (the only calls an observation can clear). The run's cwd
 * must be absolute and the same dir its runner log judged the calls against (activity.cwd); otherwise null. One
 * observation per worktree.
 * @param {any[]} runs @param {Record<string, any>} activity @param {{ git?: Function, branch?: string }} [opts]
 */
export async function observeRunWorktrees(runs, activity, { git = defaultGit, branch = "" } = {}) {
  const out = {};
  const byDir = new Map();
  for (const a of Array.isArray(runs) ? runs : []) {
    const id = String(a?.id ?? "");
    if (!id || id in out) continue;
    const act = activity?.[id];
    out[id] = null;
    if (!act || !Array.isArray(act.writeMs) || !Array.isArray(act.effectMs) || act.writeMs.length <= act.effectMs.length) continue;
    const raw = typeof a.cwd === "string" ? a.cwd.trim() : "";
    const logged = typeof act.cwd === "string" ? act.cwd.trim() : "";
    if (!raw || !logged || !path.isAbsolute(raw) || !path.isAbsolute(logged)) continue;
    const dir = path.resolve(raw);
    if (dir !== path.resolve(logged)) continue;
    if (!byDir.has(dir)) byDir.set(dir, observeWorktree(dir, git, { branch }).catch(() => null));
    out[id] = await byDir.get(dir);
  }
  return out;
}

const OID_RE = /^[0-9a-f]{40,64}$/;

/**
 * idea-3392: true only when `sha` is a two-parent merge whose tree is exactly git's own merge of its parents
 * (`merge-tree --write-tree`, clean): it carries no hand-written resolution, so it needs no writer run (a lead's
 * `git merge --no-ff` batch). Octopus merges, conflicts, edited trees and any git error return false (fail closed).
 */
export async function isCleanMerge(cwd, sha, git = defaultGit) {
  if (!OID_RE.test(String(sha))) return false;
  const parents = (await git(cwd, ["rev-list", "--parents", "-n", "1", sha]))?.trim().split(/\s+/);
  if (!parents || parents[0] !== sha || parents.length !== 3 || !parents.every(p => OID_RE.test(p))) return false;
  const [tree, merged] = await Promise.all([
    git(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{tree}`]),
    git(cwd, ["merge-tree", "--write-tree", "--no-messages", parents[1], parents[2]]),
  ]);
  const want = tree?.trim();
  const got = merged?.split("\n")[0].trim();
  return !!want && OID_RE.test(want) && got === want;
}

/**
 * idea-3572: returns `{ matched, dropped }` pairs for a two-parent merge `sha` where `tree(sha) === tree(matched)`.
 * Returns [] for non-merges, octopus merges, real resolutions, edited merges, bad ids or any git error (fail closed).
 * Callers must check (2') `matched` is in the scanned commit set built from `review.range` and (3') no commit in
 * `dropped ^matched` is reachable from any ref excluded by `review.range` before skipping `sha`.
 */
export async function noopMergePairs(cwd, sha, git = defaultGit) {
  if (!OID_RE.test(String(sha))) return [];
  const parents = (await git(cwd, ["rev-list", "--parents", "-n", "1", sha]))?.trim().split(/\s+/);
  if (!parents || parents[0] !== sha || parents.length !== 3 || !parents.every(p => OID_RE.test(p))) return [];
  const rawTrees = await Promise.all(parents.map(p => git(cwd, ["rev-parse", "--verify", "--quiet", `${p}^{tree}`])));
  const trees = rawTrees.map(t => t?.trim() ?? "");
  if (!trees.every(t => OID_RE.test(t))) return [];
  const [, p1, p2] = parents;
  const pairs = [];
  if (trees[1] === trees[0]) pairs.push({ matched: p1, dropped: p2 });
  if (trees[2] === trees[0]) pairs.push({ matched: p2, dropped: p1 });
  return pairs;
}

export async function isNoopMerge(cwd, sha, git = defaultGit) {
  return (await noopMergePairs(cwd, sha, git)).length > 0;
}

export async function reviewFork(cwd, tip, git = defaultGit) {
  return (await reviewForkScope(cwd, tip, git)).base;
}

async function mergeBases(cwd, tip, main, git) {
  const bases = (await git(cwd, ["merge-base", "--all", tip, main]))?.trim().split("\n");
  return bases?.every(sha => /^[0-9a-f]{40,64}$/.test(sha)) ? bases : null;
}

async function nearestFork(cwd, tip, main, bases, git, best = { base: "", range: [], count: Infinity }) {
  for (const base of bases) {
    // rn-80f82116e662 L1: a failed or odd count is no count (Number("") = 0 would win).
    const raw = (await git(cwd, ["rev-list", "--count", `${base}..${tip}`]))?.trim();
    if (!raw || !/^\d+$/.test(raw) || Number(raw) >= best.count) continue;
    // A single base still identifies the review stamp. In a criss-cross
    // history exclude the mainline itself to cover every shared parent.
    best = { base, range: bases.length > 1 ? [tip, "--not", main] : [`${base}..${tip}`], count: Number(raw) };
  }
  return best;
}

async function reviewForkScope(cwd, tip, git) {
  // First-parent evidence can also be requested for a merged tip. Keep looking
  // for the nearest usable fork if a mainline already contains the tip.
  let best = { base: "", range: [], count: Infinity };
  const judged = new Set();
  for (const ref of MAINLINES) {
    const main = (await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]))?.trim();
    if (!main || !/^[0-9a-f]{40,64}$/.test(main) || main === tip || judged.has(main)) continue;
    judged.add(main);
    const bases = await mergeBases(cwd, tip, main, git);
    if (!bases || bases[0] === tip) continue;
    best = await nearestFork(cwd, tip, main, bases, git, best);
  }
  return best;
}
