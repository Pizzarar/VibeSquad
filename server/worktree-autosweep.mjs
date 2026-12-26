// W1 auto-sweep (docs/PLAN_DISK_LIFECYCLE_1121.md, idea-464 part 2): when a lead merges a unit into a sanctuary repo's
// default branch, remove that unit's worktree, but only when it is merged, clean (untracked build output aside) and no live
// agent's cwd points at it. The branch ref is always kept. Leads merge in their own shells (no git hook is installed, and
// core.hooksPath is per clone), so the site is a server tick: it watches each repo's default-branch refs and, when a tip
// moves, reads the first-parent merge commits in prev..tip. A worktree is a candidate when its HEAD is a merged parent or
// its branch is named in the merge subject ("Merge branch 'x'", "Merge pull request #n from owner/x"); the full sweep
// checks (sweepMergedWorktrees) still decide. The first tick only records tips. idea-3470: a backlog pass (daily, and on the
// disk-low kick) walks every managed worktree through the same sweepMergedWorktrees rules, so merges made while the server
// was down, squash merges and trees kept earlier (live-cwd, fresh, ...) are retried; each pass logs one metric line.
// idea-2797 / idea-2253: on apply the roster is re-read right before each removal, and worktreeInUse keeps a tree a live
// process sits in, or with a git op under way / recent git activity, even when no roster cwd points there.
// Dry run by default (logs would-remove): removal needs `apply: true` (server: VS_WORKTREE_AUTOSWEEP=apply). An apply holds
// the sanctuary sweep lock (shared with `vs worktree sweep --apply`). In the server the synchronous git work (discovery and
// the sweep itself) runs in a worker thread, so the event loop is never blocked.
// idea-2040 (PLAN_INBOX_1211A A): the same tick sweeps managed scratch (server/managed-scratch.mjs) of the units the moved
// merges name, inside the same lock and after their worktrees: forge dirs in the heavy step, remote-host dirs afterwards
// through sweepRemoteScratchPhase (re-takes the lock, re-judges on forge in the worker, then the host checks and removes).
// idea-2537: retry pending merged scratch through the same checks on later ticks.
// idea-518: a tick with no merge or scratch retry spawns no git. Each repo's default-branch tips are read from .git with async fs (git-refs-fs.mjs),
// yielding to the event loop between repos; `git for-each-ref` is only the fallback when .git cannot be parsed. On Windows every
// git child costs a synchronous CreateProcess on the server loop (11-21: one per sanctuary repo every 2 min, ~5% of stall
// time), and a sweep is not latency-critical, so ticks are every 10 min and repo discovery is refreshed hourly.
import { execFile } from "node:child_process";
import { Worker } from "node:worker_threads";
import { sweepOwnerProject } from "./owner-action-sweep.mjs";
import { listRunnerAgentsSync } from "./backend/runner-backend.mjs";
import { gitDirsFs, resolveRefsFs } from "./git-refs-fs.mjs";
import { capCompileCache } from "./compile-cache-cap.mjs";
import { defaultRunRemotePs, judgeRemoteScratch, scratchCandidateFilter, sweepRemoteScratchPhase, sweepScratch } from "./managed-scratch.mjs";
import {
  acquireSweepLock,
  defaultGit,
  GIT_ACTIVITY_HOLD_MS,
  detectDefaultBranch,
  discoverSanctuaryRepos,
  holdAgentCwds,
  liveAgentCwds,
  resolveManagedScratchRoot,
  resolveManagedWorktreeRoot,
  sweepBases,
  sweepMergedWorktrees,
  throttledHoldCwds,
  throttledLiveCwds,
  throttledSweepLiveAgentIds,
  throttledSweepLiveCwds,
  sweepLiveAgentCwds,
  sweepLiveAgentIds,
  sweepIdleWorkerMs,
  worktreeInUse,
} from "./team-worktrees.mjs";

export const AUTOSWEEP_TICK_MS = 10 * 60_000;
export const AUTOSWEEP_REPO_CACHE_TTL_MS = 60 * 60_000;
export const AUTOSWEEP_BACKLOG_MS = 24 * 60 * 60_000;
const CACHE_TTL_MS = AUTOSWEEP_REPO_CACHE_TTL_MS;
const MAX_MERGES_PER_TICK = 200;

// Retain the newest merge candidates if a lane leaves a large backlog for manual sweep.
const MAX_PENDING_SCRATCH = 256;
const RETRYABLE_SCRATCH_REASONS = new Set([
  "worktree-present", "live-cwd", "live-creator", "fresh", "open-handle",
  "live-cwd-unknown", "live-creator-unknown", "worktrees-unknown", "open-handle-unknown",
  "sweep-lock-lost", "sweep-busy", "remote-busy", "remote-unreachable", "rejudge-failed",
]);
const scratchKey = ({ host, project, unit, branch }) => JSON.stringify([host, project, unit, branch]);

/** Async git: resolves stdout, or null on any failure. */
function defaultGitAsync(args, cwd) {
  return new Promise((done) => {
    execFile("git", args, { cwd, timeout: 15_000, windowsHide: true, maxBuffer: 8 << 20 }, (err, stdout) => done(err ? null : String(stdout)));
  });
}

/** Default ref reader: Map(ref -> sha) straight from .git (no spawn), or null when .git cannot be parsed (caller falls back). */
async function defaultReadRefs(refs, repoRoot) {
  return resolveRefsFs(await gitDirsFs(repoRoot), refs);
}

const defaultYield = () => new Promise((r) => setImmediate(r));

const tryGit = (git, args, cwd) => {
  try {
    return String(git(args, cwd) ?? "");
  } catch {
    return null;
  }
};

/** Branch names a merge subject names: "Merge branch 'x' [into y]", "Merge remote-tracking branch 'origin/x'", "Merge pull request #n from owner/x". */
export function mergeSubjectBranches(subject) {
  const s = String(subject ?? "");
  const out = [];
  const m = /^Merge (?:remote-tracking )?branch '([^']+)'/.exec(s);
  if (m) out.push(m[1].replace(/^origin\//, ""));
  const pr = /^Merge pull request #\d+ from [^/\s]+\/(\S+)/.exec(s);
  if (pr) out.push(pr[1]);
  return out;
}

/** First-parent merge commits in prev..tip: [{ sha, parents (merged side only), branches }]. */
export function mergesBetween(repoRoot, prev, tip, { git = defaultGit } = {}) {
  const out = tryGit(git, ["log", "--first-parent", "--merges", `--max-count=${MAX_MERGES_PER_TICK}`, "--format=%H%x09%P%x09%s", `${prev}..${tip}`], repoRoot);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, parents = "", subject = ""] = line.split("\t");
      return { sha, parents: parents.split(" ").filter(Boolean).slice(1), branches: mergeSubjectBranches(subject) };
    });
}

/**
 * The synchronous (execFileSync) parts of a tick, callable in-process or from the worker thread. Arguments and results
 * are plain data (structured-clone safe); `git` and `discover` are only injectable in-process (tests).
 */
export const AUTOSWEEP_HEAVY = {
  ownerSweep: sweepOwnerProject,
  /** idea-2040: forge re-judgement of remote scratch candidates (judgeRemoteScratch), for sweepRemoteScratchPhase. */
  scratchJudge({ root, scratchRoot, keys, liveCwds, liveAgentIds: liveIds, now, git = defaultGit }) {
    return judgeRemoteScratch({ root: scratchRoot, keys, liveCwds, liveAgentIds: liveIds, now, git, worktreeRoot: root });
  },
  /** idea-3793 L3: complete runner roster read for the remote scratch phase (same reader as the local phase). */
  completeRoster({ readRoster = null, now = Date.now(), idleMs = sweepIdleWorkerMs() } = {}) {
    if (typeof readRoster !== "function") return { liveCwds: null, liveAgentIds: null };
    try {
      const agents = readRoster({ requireComplete: true });
      if (!Array.isArray(agents) || !agents.length) return { liveCwds: null, liveAgentIds: null };
      return {
        liveCwds: liveAgentCwds(agents, { now }),
        liveAgentIds: sweepLiveAgentIds(agents, { now, idleMs }),
      };
    } catch {
      return { liveCwds: null, liveAgentIds: null };
    }
  },
  /**
   * idea-3470 block B: node-compile-cache size cap (capCompileCache) over the tmp roots. Plain-data result only (no log
   * callback across the worker boundary). dryRun is set by the caller from the autosweep apply switch.
   */
  compileCacheCap({ roots, dryRun = true, capBytes, minAgeMs }) {
    const r = capCompileCache({ roots: roots ?? undefined, dryRun: dryRun !== false, capBytes, minAgeMs });
    return { removed: r.removed.length, freedBytes: r.freedBytes, totalBefore: r.totalBefore, totalAfter: r.totalAfter, errors: r.errors.length };
  },
  /** Sanctuary repos and their default branch: [{ repo: { name, repoRoot }, def: { name, refs } }]. */
  repos({ root, git = defaultGit, discover = discoverSanctuaryRepos }) {
    return discover(root).repos.map((r) => ({ repo: { name: r.name, repoRoot: r.repoRoot }, def: detectDefaultBranch(r.repoRoot, { git }) }));
  },
  /**
   * groups: [{ repo, def, moves: [{ ref, prev, tip }] }], one per repo (several moved refs of a repo are swept once).
   * With apply, holds the sweep lock for the whole call; busy -> { busy }. Returns { results: [{ repo, via, refs, ...r }] }.
   * idea-2040: with `scratchRoot`, also { scratch: { results, remote } }: managed scratch of the same merged units (records
   * whose branch a merge names or whose tip is a merged parent), judged after the worktrees under the same lock.
   * Review rn-7d380052aabd L3: with `refreshRoster` (apply), each scratch removal re-reads the roster right before it
   * (throttledLiveCwds over `readRoster`, the sync runner roster: the worker injects listRunnerAgentsSync); a missing reader
   * or an unreadable roster keeps the dir (live-cwd-unknown).
   */
  sweep({ root, groups, liveCwds, liveAgentIds: liveIds, holdCwds, apply, now, git = defaultGit, scratchRoot = null, pendingScratch = [], refreshRoster = false, readRoster = null, forceScratch = false, gitActivityMs = GIT_ACTIVITY_HOLD_MS, worktreeLiveCwds = liveCwds, idleMs = sweepIdleWorkerMs() }) {
    const release = apply ? acquireSweepLock(root) : () => {};
    if (!release) return { busy: true, results: [] };
    try {
      const results = [];
      // idea-2797: on apply, re-read the roster right before EACH worktree removal (intervalMs 0: no cached snapshot), the
      // same refreshLiveCwds/refreshHoldCwds hooks `vs worktree sweep --apply` passes. The reader is the injected roster
      // (worker: listRunnerAgentsSync) or the sync runner roster, read complete (worktree log dirs too, as lockUnusedWorktree
      // does). An unreadable (throw) or empty roster keeps the worktree (live-cwd-unknown / hold-cwd-unknown).
      const reader = typeof readRoster === "function" ? () => readRoster({ requireComplete: true }) : () => listRunnerAgentsSync({ requireComplete: true });
      // idea-3484 + idea-3793: worktrees use the sweep rule (sweepLiveAgentCwds); scratch cwd holds keep the full live set (liveCwds), while scratch holder IDs use sweepLiveAgentIds.
      const refreshLiveCwds = apply ? throttledSweepLiveCwds(reader, { intervalMs: 0, idleMs }) : null;
      const refreshHoldCwds = apply ? throttledHoldCwds(reader, { intervalMs: 0 }) : null;
      const scratchFilters = [];
      const generatedRepos = [];
      for (const { repo, def, moves, all = false } of groups) {
        const heads = new Map();
        const names = new Map();
        for (const { prev, tip } of moves) {
          for (const m of mergesBetween(repo.repoRoot, prev, tip, { git })) {
            for (const p of m.parents) heads.set(p, m.sha);
            for (const b of m.branches) names.set(b, m.sha);
          }
        }
        // idea-3470: a backlog group (`all`) judges every linked worktree of the repo, not only the merged units.
        if (!all && !heads.size && !names.size) continue;
        if (scratchRoot && (heads.size || names.size)) {
          scratchFilters.push(scratchCandidateFilter({ repoRoot: repo.repoRoot, heads, names, git }));
          generatedRepos.push({ project: repo.name, repoRoot: repo.repoRoot });
        }
        const res = sweepMergedWorktrees(repo.repoRoot, {
          apply,
          liveCwds: worktreeLiveCwds,
          holdCwds,
          git,
          sanctuaryRoot: root,
          targetBranch: def.name,
          targetRefs: sweepBases(def),
          now,
          only: all ? null : (wt) => heads.has(wt.head) || Boolean(wt.branch && names.has(wt.branch)),
          sizes: true, // idea-3470 metric: bytes measured before removal (would-free / freed GB)
          heartbeat: apply ? release.beat : null,
          refreshLiveCwds,
          refreshHoldCwds,
          // idea-2253: keep a tree a live process sits in, or with a git op under way / recent git activity, even with no
          // roster cwd there (a lead whose roster cwd is the main checkout merging in a merge worktree). Unknown keeps.
          inUseProbe: (p) => worktreeInUse(p, { now: Date.now(), activityMs: gitActivityMs }),
          removalLivePick: (agents, { now: t }) => sweepLiveAgentCwds(agents, { now: t, idleMs }), // idea-3484 H1
        });
        for (const r of res.results) {
          const via = (heads.get(r.head) ?? names.get(r.branch) ?? "").slice(0, 8);
          results.push({ repo: repo.name, via, refs: moves.map((m) => m.ref).join(","), ...r });
        }
      }
      if (!scratchRoot || (!scratchFilters.length && !pendingScratch.length && !forceScratch)) return { results };
      const retry = new Set(pendingScratch);
      const completeRoster = typeof readRoster === "function" ? () => readRoster({ requireComplete: true }) : null;
      let scratch;
      try {
        const s = sweepScratch({
          root: scratchRoot,
          apply,
          liveCwds,
          liveAgentIds: liveIds,
          idleMs,
          git,
          now,
          heartbeat: apply ? release.beat : null,
          refreshLiveCwds: apply && refreshRoster ? (completeRoster ? throttledLiveCwds(completeRoster, { intervalMs: 0 }) : () => null) : null,
          refreshLiveAgentIds: apply && refreshRoster ? (completeRoster ? throttledSweepLiveAgentIds(completeRoster, { intervalMs: 0, idleMs }) : () => null) : null,
          // forceScratch (disk alarm): inspect every local record; the per-unit judge keeps all .vs-keep / live-cwd / dirty / unmerged guards.
          only: (rec) => forceScratch || (rec.lane === undefined && retry.has(scratchKey(rec))) || scratchFilters.some((f) => f(rec)),
          // TTL inventory walks the whole scratch root. Leave it to the manual sweep to keep merge lock holds scoped.
          reportTtl: false,
          worktreeRoot: root,
          generatedRepos,
          dryRunGoneBranches: apply ? null : new Set(results.filter((r) => r.action === "would-remove" && r.branch).map((r) => r.branch)),
        });
        scratch = { results: s.results, remote: s.remote, ...(s.skipped ? { skipped: s.skipped } : {}) };
      } catch (e) {
        scratch = { error: String(e?.message ?? e), results: [], remote: [] };
      }
      return { results, scratch };
    } finally {
      release();
    }
  },
};

/** Run one AUTOSWEEP_HEAVY step in a worker thread (the server path). Rejects on a worker error. */
export function runHeavyInWorker(name, args) {
  return new Promise((done, fail) => {
    // The worker shares the caller's runner home. Preloads can reset the inherited environment.
    const w = new Worker(new URL("./worktree-autosweep-worker.mjs", import.meta.url), {
      workerData: { name, args },
      execArgv: [],
    });
    let settled = false;
    w.once("message", (m) => {
      settled = true;
      if (m?.ok) done(m.value);
      else fail(new Error(m?.error ?? "worker failed"));
    });
    w.once("error", (e) => {
      if (!settled) fail(e);
      settled = true;
    });
    w.once("exit", (code) => {
      if (!settled) fail(new Error(`worker exited ${code}`));
    });
  });
}

const defaultLog = (text) =>
  import("./brainstorm.mjs").then((m) => m.appendVsLogEntry({ teamId: "vibesquad", laneId: "vibesquad", agent: "vibesquad-server", type: "metric", text }));

/**
 * The tick body. `listAgents()` -> the runner roster (cwd, archivedAt, status, resumable, lost). An unreadable or empty
 * roster skips the tick (fail closed: no live-cwd guard, no removal). `runHeavy(name, args)` runs an AUTOSWEEP_HEAVY step
 * (default: in-process with the injected git/discover; the server passes runHeavyInWorker).
 * Returns { skipped } or { apply, removed, wouldRemove, kept, results }.
 */
export function createWorktreeAutoSweep({
  root = resolveManagedWorktreeRoot(),
  listAgents,
  git = defaultGit,
  log = defaultLog,
  discover = discoverSanctuaryRepos,
  gitAsync = defaultGitAsync,
  readRefs = defaultReadRefs,
  yieldLoop = defaultYield,
  now = () => Date.now(),
  apply = false,
  runHeavy = null,
  scratchRoot = resolveManagedScratchRoot(),
  runPs = defaultRunRemotePs,
  readRoster = null,
  gitActivityMs = GIT_ACTIVITY_HOLD_MS,
  idleMs = sweepIdleWorkerMs(), // idea-3484: VS_SWEEP_IDLE_WORKER_HOURS; null = rule off
  backlogEveryMs = AUTOSWEEP_BACKLOG_MS,
  afterBacklog = null,
} = {}) {
  // In-process steps get `readRoster` (tests; null: a scratch removal on apply is kept, live-cwd-unknown); the worker
  // path loads listRunnerAgentsSync itself (worktree-autosweep-worker.mjs).
  const heavy = runHeavy ?? (async (name, args) => AUTOSWEEP_HEAVY[name]({ ...args, git, discover, readRoster }));
  const tips = new Map(); // `${repoRoot}|${ref}` -> last seen sha
  const pendingScratch = new Map(); // key -> last reported keep reason
  let repoCache = { at: -Infinity, repos: [] }; // discovery + default branch, refreshed every CACHE_TTL_MS
  let backlogAt = -Infinity; // idea-3470: last backlog pass that ran
  let ticked = false; // the baseline tick at start only records tips; the first backlog pass is the next tick (or a forced one)
  const say = (text) => {
    try {
      Promise.resolve(log(text)).catch(() => {});
    } catch {}
  };

  async function tick({ forceScratch = false, backlog: forceBacklog = false } = {}) {
    // idea-3470: once every backlogEveryMs (daily) and on the disk-low kick, walk every managed worktree (not just the merges
    // seen since start) through the same sweepMergedWorktrees rules as `vs worktree sweep`; kept trees are retried each pass.
    const backlog = forceBacklog || (ticked && Number.isFinite(backlogEveryMs) && now() - backlogAt >= backlogEveryMs); // Infinity = never on schedule
    ticked = true;
    if (now() - repoCache.at > CACHE_TTL_MS) repoCache = { at: now(), repos: await heavy("repos", { root }) };
    const byRepo = new Map(); // repoRoot -> { repo, def, moves }
    // Moved tips are committed only after a sweep ran: a skipped (roster unreadable, lock busy) or failed tick retries the
    // same prev..tip range next time.
    const pending = [];
    let first = true;
    for (const { repo, def } of repoCache.repos) {
      if (!def.refs.length) continue;
      if (!first) await yieldLoop(); // one repo per macrotask: a big sanctuary never holds the loop for the whole scan
      first = false;
      let pairs = null;
      try {
        const m = await readRefs(def.refs, repo.repoRoot);
        if (m) pairs = [...m];
      } catch {}
      if (!pairs) {
        const out = await gitAsync(["for-each-ref", "--format=%(refname)%09%(objectname)", ...def.refs], repo.repoRoot);
        if (out === null) continue;
        pairs = out
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => line.trim().split("\t"));
      }
      for (const [ref, tip] of pairs) {
        if (!ref || !tip) continue;
        const key = `${repo.repoRoot.toLowerCase()}|${ref}`;
        const prev = tips.get(key);
        if (!prev) tips.set(key, tip); // baseline
        if (!prev || prev === tip) continue;
        pending.push([key, tip]);
        if (!byRepo.has(repo.repoRoot)) byRepo.set(repo.repoRoot, { repo, def, moves: [] });
        byRepo.get(repo.repoRoot).moves.push({ ref, prev, tip });
      }
    }
    if (backlog) {
      for (const { repo, def } of repoCache.repos) {
        if (!def.refs.length) continue;
        if (!byRepo.has(repo.repoRoot)) byRepo.set(repo.repoRoot, { repo, def, moves: [] });
        byRepo.get(repo.repoRoot).all = true;
      }
    }
    if (!byRepo.size && !pendingScratch.size && !forceScratch && !backlog) return { apply, removed: 0, wouldRemove: 0, kept: 0, results: [] };

    let agents;
    try {
      agents = await listAgents();
    } catch {
      agents = null;
    }
    // An empty roster reads as unreadable too: the roster fold returns [] when it cannot read the runner logs.
    if (!Array.isArray(agents) || !agents.length) {
      say("worktree-autosweep skipped: agent roster unreadable, no live-cwd guard");
      return { skipped: "agents-unreadable" };
    }
    const res = await heavy("sweep", { root, groups: [...byRepo.values()], liveCwds: liveAgentCwds(agents, { now: now() }), liveAgentIds: sweepLiveAgentIds(agents, { now: now(), idleMs }), worktreeLiveCwds: sweepLiveAgentCwds(agents, { now: now(), idleMs }), idleMs, holdCwds: holdAgentCwds(agents, { now: now() }), apply, now: now(), scratchRoot, pendingScratch: [...pendingScratch.keys()], refreshRoster: apply, forceScratch, gitActivityMs });
    if (res.busy) {
      say("worktree-autosweep skipped: another sweep holds the sanctuary lock");
      return { skipped: "sweep-busy" };
    }
    if (!res.scratch?.error) {
      for (const [key, tip] of pending) tips.set(key, tip);
    }
    if (backlog) backlogAt = now();
    for (const r of res.results) {
      const unit = r.branch ?? r.head?.slice(0, 8) ?? "?";
      // A backlog pass judges hundreds of trees: per-unit lines only for merge-driven results and real removals; the
      // metric line below carries the counts.
      if (!r.via && r.action !== "removed") continue;
      say(
        r.action === "removed" || r.action === "would-remove"
          ? `worktree-autosweep ${r.action} repo=${r.repo} unit=${unit} merge=${r.via} ref=${r.refs} merged-by=${r.mergedBy} branch-kept`
          : `worktree-autosweep kept repo=${r.repo} unit=${unit} merge=${r.via} ref=${r.refs} reason=${r.reason}`,
      );
    }
    const removed = res.results.filter((r) => r.action === "removed").length;
    const wouldRemove = res.results.filter((r) => r.action === "would-remove").length;
    const metric = passMetric(res.results, { apply, pass: backlog ? "backlog" : "merge" });
    if (backlog && typeof afterBacklog === "function") {
      // Hook point (idea-3470 block B): the compile-cache cap runs here, after each backlog pass, before the metric line so
      // its GB figures fold into it (a returned `text`). Errors never fail the pass; the metric line is logged either way.
      try {
        const extra = await afterBacklog({ apply, metric, runHeavy: heavy });
        if (typeof extra?.text === "string" && extra.text) metric.text += ` ${extra.text}`;
        if (extra?.compileCache) metric.compileCache = extra.compileCache;
      } catch (e) {
        say(`worktree-autosweep after-backlog error: ${e?.message ?? e}`);
      }
    }
    if (backlog || metric.considered) say(metric.text);
    const out = { apply, pass: metric.pass, removed, wouldRemove, kept: res.results.length - removed - wouldRemove, results: res.results, metric };
    if (!res.scratch) return out;
    if (res.scratch.error) say(`scratch-autosweep error: ${res.scratch.error}`);
    if (res.scratch.error || res.scratch.skipped) return { ...out, scratch: [] };

    const judged = res.scratch.results ?? [];
    let scratch = judged.filter((r) => r.action !== "remote-check");
    if (res.scratch.remote?.length) {
      try {
        // H4 + idea-3793 L3: the forge re-judge keeps a unit whose sanctuary worktree holds a live cwd or live holder;
        // read the same complete roster as the local phase (an unreadable or empty roster keeps every remote candidate on apply).
        let remoteLiveCwds = null;
        let remoteLiveIds = null;
        if (apply) {
          try {
            const roster = await heavy("completeRoster", { refreshRoster: true, now: now(), idleMs });
            remoteLiveCwds = Array.isArray(roster?.liveCwds) ? roster.liveCwds : null;
            remoteLiveIds = Array.isArray(roster?.liveAgentIds) ? roster.liveAgentIds : null;
          } catch {}
        }
        const remote = await sweepRemoteScratchPhase({
          candidates: res.scratch.remote,
          apply,
          root: scratchRoot,
          lockRoot: root,
          runPs,
          now: now(),
          liveCwds: remoteLiveCwds,
          liveAgentIds: remoteLiveIds,
          judge: (keys, cwds, ids) => heavy("scratchJudge", { root, scratchRoot, keys, liveCwds: cwds, liveAgentIds: ids, now: now() }),
        });
        scratch = scratch.concat(remote.results);
      } catch (e) {
        say(`scratch-autosweep remote error: ${e?.message ?? e}`);
      }
    }
    // Rebuild from this pass: absent records and terminal outcomes leave the queue.
    // A remote candidate without a final result stays queued for its next host check.
    const next = new Map();
    for (const r of judged) {
      if (r.action !== "remote-check") continue;
      const key = scratchKey(r);
      next.set(key, pendingScratch.get(key));
    }
    for (const r of scratch) {
      if (r.lane !== undefined) {
        say(`generated-autosweep ${r.action} unit=${r.project}/${r.lane}/${r.unit}${r.files ? ` files=${r.files}` : ""}${r.reason ? ` reason=${r.reason}` : ""}`);
        continue;
      }
      const key = scratchKey(r);
      if (r.action === "kept" && RETRYABLE_SCRATCH_REASONS.has(r.reason)) {
        next.set(key, r.reason);
        if (pendingScratch.has(key) && pendingScratch.get(key) === r.reason) continue;
      } else {
        next.delete(key);
      }
      const what = `host=${r.host} unit=${r.project}/${r.unit} branch=${r.branch ?? "?"}`;
      say(
        r.action === "removed" || r.action === "would-remove" || r.action === "trashed"
          ? `scratch-autosweep ${r.action} ${what}${r.bytes ? ` bytes=${r.bytes}${r.capped ? "+" : ""}` : ""}`
          : `scratch-autosweep ${r.action} ${what}${r.reason ? ` reason=${r.reason}` : ""}`,
      );
    }
    // Preserve queue age across scans so overflow drops the oldest, not registry sort order.
    for (const key of pendingScratch.keys()) {
      if (!next.has(key)) pendingScratch.delete(key);
    }
    for (const [key, reason] of next) pendingScratch.set(key, reason);
    const overflow = pendingScratch.size - MAX_PENDING_SCRATCH;
    if (overflow > 0) {
      const oldest = pendingScratch.keys();
      for (let i = 0; i < overflow; i++) pendingScratch.delete(oldest.next().value);
      say(`scratch-autosweep retry limit: ${overflow} unit(s) left for vs worktree sweep`);
    }
    return { ...out, scratch };
  }

  return { tick, backlog: () => tick({ backlog: true }) };
}

const gb = (bytes) => (bytes / 1e9).toFixed(2);

/**
 * idea-3470: one metric per sweep pass: considered / removed / would-remove / kept by reason, and GB freed (removed) or
 * would free (report mode), from the sizes measured before removal.
 */
export function passMetric(results, { apply, pass }) {
  const kept = {};
  let removed = 0;
  let wouldRemove = 0;
  let freed = 0;
  let wouldFree = 0;
  for (const r of results) {
    if (r.action === "removed") {
      removed++;
      freed += r.bytes ?? 0;
    } else if (r.action === "would-remove") {
      wouldRemove++;
      wouldFree += r.bytes ?? 0;
    } else kept[r.reason ?? "?"] = (kept[r.reason ?? "?"] ?? 0) + 1;
  }
  const keptText = Object.entries(kept)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${String(k).replace(/\s+/g, "_")}:${n}`)
    .join(",");
  const text =
    `worktree-autosweep pass=${pass} mode=${apply ? "apply" : "report"} considered=${results.length} removed=${removed} ` +
    `would-remove=${wouldRemove} freed-gb=${gb(freed)} would-free-gb=${gb(wouldFree)} kept=${keptText || "none"}`;
  return { pass, apply, considered: results.length, removed, wouldRemove, freedBytes: freed, wouldFreeBytes: wouldFree, kept, text };
}

/**
 * idea-3470 block B wiring: an afterBacklog hook that caps the compile caches after each backlog pass, in the worker
 * (runHeavy). Deletes are owner-gated: it only removes with the autosweep apply switch (VS_WORKTREE_AUTOSWEEP=apply);
 * report mode measures and logs would-free GB. Returns { text, compileCache } for the pass metric line.
 */
export function compileCacheAfterBacklog({ roots = null, capBytes, minAgeMs } = {}) {
  return async ({ apply, runHeavy }) => {
    const dryRun = !apply;
    const r = await runHeavy("compileCacheCap", { roots, dryRun, capBytes, minAgeMs });
    const text = dryRun
      ? `cache-would-free-gb=${gb(r.freedBytes)} cache-gb=${gb(r.totalBefore)}`
      : `cache-freed-gb=${gb(r.freedBytes)} cache-gb=${gb(r.totalAfter)}`;
    return { text: r.errors ? `${text} cache-errors=${r.errors}` : text, compileCache: { ...r, dryRun } };
  };
}

/**
 * Server wiring: one tick every AUTOSWEEP_TICK_MS against the runner roster, git work in a worker. Returns { stop, tick, trigger }.
 * The roster includes archived records (idea-1043): a recently archived worker still holds its zero-commit worktree.
 * listAgents() is called only for a default-branch move or pending scratch.
 */
export function startWorktreeAutoSweep({ runner, tickMs = AUTOSWEEP_TICK_MS, ...rest } = {}) {
  const sweep = createWorktreeAutoSweep({ listAgents: () => runner.listAgents({ filter: { includeArchived: true } }), runHeavy: runHeavyInWorker, ...rest });
  let running = false;
  let stopped = false;
  let queued = null; // { opts, promise, resolve, reject } — an alarm trigger that arrived mid-tick runs once after it
  const run = (opts = {}) => {
    if (stopped) return { skipped: "stopped" };
    if (running) {
      if (opts.forceScratch || opts.backlog) {
        if (!queued) {
          let resolve, reject;
          const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
          promise.catch(() => {}); // callers that only inspect `.queued` never get an unhandled rejection
          queued = { opts: { forceScratch: Boolean(opts.forceScratch), backlog: Boolean(opts.backlog) }, promise, resolve, reject };
        } else {
          queued.opts.forceScratch ||= Boolean(opts.forceScratch);
          queued.opts.backlog ||= Boolean(opts.backlog);
        }
        return { queued: true, result: queued.promise };
      }
      return { skipped: "sweep-busy" };
    }
    running = true;
    const p = sweep.tick(opts);
    // Attach logging/cleanup without masking `p`'s rejection from callers that await trigger() (e.g. disk alarm).
    p.catch((e) => console.warn(`[vibesquad] worktree-autosweep: ${e?.message ?? e}`))
      .finally(() => {
        running = false;
        if (!stopped && queued) {
          const next = queued;
          queued = null;
          Promise.resolve(run(next.opts)).then(next.resolve, next.reject);
        }
      });
    return p;
  };
  run(); // baseline the tips at start
  const t = setInterval(() => run(), tickMs);
  t.unref?.();
  // `trigger` goes through the same `running` guard as the schedule; `tick` stays for callers that want the raw body.
  return {
    stop: () => {
      stopped = true;
      clearInterval(t);
      if (queued) {
        const q = queued;
        queued = null;
        q.resolve({ skipped: "stopped" });
      }
    },
    tick: sweep.tick,
    trigger: (opts = {}) => run({ forceScratch: Boolean(opts.forceScratch), backlog: Boolean(opts.backlog) }),
  };
}
