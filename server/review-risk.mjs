// Shared by Review admission and vs verdict. Never use a caller's delta base to
// discover risk. Resolve refs once and use the immutable pair for all git reads.
import { defaultGit, defaultGitResult, isCleanMerge, noopMergePairs, loadRepoRedirectRoots, loadRunWorktrees, partitionRunsByRepo, reviewScope, runLogNamesBranch, runLogShowsGitCommit, readRunActivity, MAX_BRANCH_COMMITS, UPSTREAM_MAINLINES } from "./review-writer-evidence.mjs";
import { CLAUDE_CROSS_LABEL, parseClaudeCrossLabel, cumulativeWriters, pairReviewVerdict, reviewFamilyOf, REVIEW_RANGE_LABEL_KEYS, reviewRangeBaseOf, worktreeNameOfCwd } from "./review-writer.mjs";
import { parseHistoryWaiverStamp } from "./review-waiver.mjs";
import { pairReviewWriters } from "./review-rule.mjs";
import { classifyRisk, reviewRisk } from "./risk-classifier.mjs";
import { isTargetStamp, parseVerdictLine, verifyReviewerChainScope } from "./verdict.mjs";

/** @returns {Promise<ReturnType<typeof reviewRisk> & { base: string, tip: string, branch: string, range: string[], narrowed?: boolean, nonCode?: boolean }>} */
export async function inspectReview(cwd, labels, expectedTip = "", { elevateOnPaths = true } = {}) {
  const git = (...args) => defaultGit(cwd, args);
  let tip = expectedTip;
  let branch = String(labels.branch || "").replace(/^origin\//, "");
  if (!tip) {
    const head = cwd && (await git("rev-parse", "--verify", "HEAD"))?.trim();
    // Non-code reviews have no commit range and cannot attest a Tier A code verdict.
    if (!head) return { ...reviewRisk([], labels), base: "", tip: "", branch: "", range: [] };
    const current = (await git("branch", "--show-current"))?.trim() || "";
    const target = branch || String(labels.unit || "").replace(/^origin\//, "");
    tip = head;
    if (target && target !== current) {
      const named = (await git("rev-parse", "--verify", "--quiet", `refs/heads/${target}^{commit}`))?.trim()
        || (await git("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${target}^{commit}`))?.trim();
      // A unit label can also be a task id. A branch label must resolve.
      if (branch && !named) throw new Error("Cannot resolve Review branch");
      if (named) {
        if (worktreeNameOfCwd(cwd) && named !== head) throw new Error("Review branch differs from its worktree tip");
        branch = target;
        tip = named;
      }
    }
    branch ||= current;
  }
  if (!/^[0-9a-f]{40,64}$/.test(tip)) throw new Error("Cannot resolve Review tip");
  const historicalRef = expectedTip ? labels["vs.review-base"] : reviewRangeBaseOf(labels);
  const scope = await reviewScope(cwd, tip, historicalRef);
  // idea-3162/3148: admission only. vs verdict (expectedTip) always rechecks the full promise.
  const delta = expectedTip ? null : await deltaReviewRange(cwd, labels, tip);
  // idea-3177: narrow only when the range base already has a binding PASS on this branch covering the branch up to it;
  // otherwise earlier, never-reviewed commits (and their writer families) stay in scope.
  const narrowed = Boolean(delta && (delta.base !== scope.base || delta.tip !== tip)) &&
    await basePassCovers(cwd, { base: delta.base, branch, fork: historicalRef ? (await reviewScope(cwd, tip, "")).base : scope.base });
  if (narrowed) {
    const range = [`${delta.base}..${delta.tip}`];
    let names = "";
    if (elevateOnPaths) {
      names = await reviewPaths(git, delta.tip, delta.base, range);
      // A narrower delta never lowers the risk of the branch it sits on (rn-3e2c7f16c1ab H2: landed endpoints too).
      // rn-6bb883c49166 H1: classify the whole branch, found without the delta base (on a landed branch a later-round base
      // makes the historical fork check return ""). No fork at all: reviewPaths scans the tip's whole history, never only the delta.
      const branchScope = historicalRef ? await reviewScope(cwd, tip, "") : scope;
      names += await reviewPaths(git, tip, branchScope.base, branchScope.range);
    }
    const risk = reviewRisk(names ? names.split("\0").filter(Boolean) : [], labels);
    return { ...risk, base: delta.base, tip: delta.tip, branch, range, narrowed: true };
  }
  const { base, range } = scope;
  // idea-2719 / idea-3175: a fresh worktree at an upstream mainline tip (0 commits ahead, no range label) has no branch
  // diff to scan. Apply only at admission (!expectedTip) and never when caller/policy stakes are already Tier A.
  // `vs verdict` (expectedTip) keeps full verification so a mainline tip carrying Tier A paths never passes via this path.
  if (!expectedTip && scope.atUpstream && !base && !scope.deltaBase) {
    const noDiff = reviewRisk([], labels);
    if (!noDiff.elevated) return { ...noDiff, base: "", tip: "", branch: "", range: [], nonCode: true };
  }
  // idea-3148: a landed tip whose fork cannot be proved is judged on the label range only at Review admission. `vs verdict`
  // (expectedTip) keeps the whole-history scan, so a stamped delta base never clears a landed Tier A tip.
  const deltaBase = scope.deltaBase && (base || !expectedTip) ? scope.deltaBase : "";
  const names = elevateOnPaths ? await reviewPaths(git, tip, base || deltaBase, base ? range : [`^${deltaBase}`, tip]) : "";
  const risk = reviewRisk(names ? names.split("\0").filter(Boolean) : [], labels);
  if (risk.elevated && !base) throw new Error("Tier A requires a verifiable full branch base");
  if (deltaBase) {
    // Risk above is judged on the proved fork..tip range (or, with no fork, the label range): a caller-named base newer
    // than the fork narrows only a non-Tier-A review, never a Tier A one.
    if (risk.elevated) throw new Error(`Tier A requires a verifiable full branch base: review range base narrows the proved fork ${base.slice(0, 12)}`);
    return { ...risk, base: deltaBase, tip, branch, range: [`${deltaBase}..${tip}`] };
  }
  return { ...risk, base, tip, branch, range };
}

/**
 * idea-3162/3148: the labelled reviewRange base..tip of a branch not yet on origin/master, or null (keep the full-branch
 * scope). Allowlist: one range value (aliases must agree), both ends resolve to commits, base is a strict ancestor of the
 * end, and the end is the reviewed branch tip. Writer evidence then covers every commit in the range, merges included,
 * through promiseWriterEvidence: no commit class is exempt from provenance. A landed tip keeps the reviewScope rules
 * (idea-3148 a24c10305): there a label base narrows only a non-Tier-A review, never a Tier A one.
 */
export async function deltaReviewRange(cwd, labels, branchTip, git = (...args) => defaultGit(cwd, args)) {
  const values = [...new Set(REVIEW_RANGE_LABEL_KEYS.map(key => String(labels?.[key] ?? "").trim()).filter(Boolean))];
  if (values.length !== 1) return null;
  const refs = values[0].split("..");
  if (refs.length > 2 || !refs.every(ref => /^[A-Za-z0-9][A-Za-z0-9._/@~^-]{0,199}$/.test(ref))) return null;
  const resolve = async ref => (await git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`))?.trim() ?? "";
  const base = await resolve(refs[0]);
  const tip = refs.length === 2 ? await resolve(refs[1]) : branchTip;
  if (![base, tip].every(sha => /^[0-9a-f]{40,64}$/.test(sha)) || base === tip || tip !== branchTip) return null;
  if (await git("merge-base", "--is-ancestor", base, tip) !== "") return null;
  // Solid62 M1: a tip already on any upstream mainline (origin/HEAD, origin/master, origin/main) keeps the full scope.
  for (const ref of UPSTREAM_MAINLINES) {
    const upstream = await resolve(ref);
    if (upstream && await git("merge-base", "--is-ancestor", tip, upstream) === "") return null;
  }
  return { base, tip };
}

/**
 * idea-3177: true only when the newest recorded verdict on exactly `base` (the merge gate's reader, push-guard
 * recordedVerdicts over this repo's own Squad logs and reviewer runner records) is a PASS recorded for `branch` whose reviewed
 * base is the branch's `fork` or an ancestor of it (coversStampedBase), so that PASS covers fork..base. A later FAIL, a PASS
 * for another branch or another tip, a PASS with no readable reviewed base, no provable fork, or any read error: false.
 */
export async function basePassCovers(cwd, { base, branch, fork }) {
  if (!cwd || !branch || !/^[0-9a-f]{40,64}$/.test(String(base ?? "")) || !/^[0-9a-f]{40,64}$/.test(String(fork ?? ""))) return false;
  try {
    const guard = await import("./push-guard.mjs");
    const { loadTeamsRegistry } = await import("./identity.mjs");
    const squads = await guard.repoSquads({ cwd, teams: loadTeamsRegistry() });
    if (!squads.length) return false;
    const recorded = await guard.recordedVerdicts({ tips: [base], home: guard.verdictHome(), squads,
      resolve: guard.resolveInRepo({ cwd }), tipTime: guard.commitTimeInRepo({ cwd }) });
    const v = recorded(base);
    if (v?.verdict !== "PASS" || v.mode === "pair" || v.branch !== branch) return false;
    const reviewedBase = v.reviewBase || parseVerdictLine(v.line)?.base || "";
    const from = reviewedBase && /^[0-9a-f]{7,64}$/.test(reviewedBase)
      ? (await defaultGit(cwd, ["rev-parse", "--verify", "--quiet", `${reviewedBase}^{commit}`]))?.trim() ?? "" : "";
    return Boolean(from) && from.startsWith(reviewedBase) && await coversStampedBase(cwd, from, fork);
  } catch {
    return false;
  }
}

async function reviewPaths(git, tip, base, range) {
  let names;
  if (!base) {
    // No mainline to compare against. Include deletions too, never let an
    // unavailable fork point turn an elevated change into ordinary work. idea-3177: list merge commits against each
    // parent too; plain `git log --name-only` shows no paths for merges, so a merge-resolution-only change went unseen.
    names = await git("log", "--format=", "--name-only", "-z", "--no-renames", "--diff-merges=separate", tip, "--");
  } else if (range.length > 1) {
    // (A no-fork label range is passed as [^base, tip] so it takes this per-commit path too.)
    // Inspect unit changes relative to clean merges. Combined diffs miss
    // resolutions that discard an upstream change by taking one parent.
    const paths = (...flags) => git("log", "--format=", "--name-only", "-z", "--no-renames", ...flags, ...range, "--");
    const changes = await paths("--max-parents=2", "--remerge-diff");
    // Git cannot remerge octopus merges. Include their full parent diffs.
    const octopus = await paths("--min-parents=3", "--diff-merges=separate");
    names = changes == null || octopus == null ? null : changes + octopus;
  } else {
    names = await git("diff", "--name-only", "-z", "--no-renames", ...range, "--");
  }
  if (names == null) throw new Error("Cannot inspect Review paths");
  return names;
}

async function describeUnexplained(cwd, commits, runs, stakes) {
  const limit = 5;
  // A lower-stakes branch run is context only. Stakes labels do not prove
  // who authored an unmatched commit and do not affect the admission check.
  const lowerStakesOnly = runs.length > 0 && runs.every(run => {
    const labels = run.labels ?? {};
    const stakes = /(?:^|\s)stakes=(\S+)/.exec(labels["vs.route"] ?? "")?.[1] ?? labels.stakes;
    return stakes === "normal" || stakes === "mechanical";
  });
  const reason = !runs.length ? "no writer history at all" : lowerStakesOnly
    ? "no writer run recorded for this commit (recorded branch writers ran at non-Tier-A stakes)"
    : "no writer run recorded for this commit";
  const restore = "recover the writer run history or have a recorded writer redo the work";
  const hint = lowerStakesOnly ? `respawn the writer at stakes=${stakes} and have them redo the work` : restore;
  const details = await Promise.all(commits.slice(0, limit).map(async ({ sha, isMerge }) => {
    const [names, refs] = await Promise.all([
      defaultGit(cwd, ["show", "--format=", "--name-only", "-z", "--no-renames", "--diff-merges=separate", sha, "--"]),
      defaultGit(cwd, ["for-each-ref", "--format=%(refname)", "--contains", sha,
        "refs/heads/master", "refs/heads/main", "refs/remotes/origin"]),
    ]);
    const paths = [...new Set(classifyRisk((names ?? "").split("\0").filter(Boolean)).matches.map(m => m.path))];
    const shownPaths = paths.slice(0, limit).map(path => JSON.stringify(path));
    if (paths.length > limit) shownPaths.push(`and ${paths.length - limit} more paths`);
    const refNames = refs?.split("\n") ?? [];
    const onOrigin = refNames.some(ref => ref.startsWith("refs/remotes/origin/"));
    const localBase = refNames.includes("refs/heads/master") || refNames.includes("refs/heads/main");
    const unpublished = refs !== null && !onOrigin && (isMerge || localBase);
    const why = unpublished ? `${isMerge ? "merge commit" : "local base commit"} not on origin; ${reason}` : reason;
    const pathText = shownPaths.join(", ") || (names === null ? "Tier A paths unavailable" : "no Tier A paths");
    return { line: `${sha.slice(0, 8)} (${pathText}) — ${why}`, unpublished };
  }));
  const lines = details.map(detail => detail.line);
  if (!lines.length) lines.push(runs.length ? "No writer run could be established for this scope." : reason);
  if (commits.length > limit) lines.push(`and ${commits.length - limit} more`);
  const hasUnpublished = details.some(detail => detail.unpublished);
  const pushHint = "push the intended base or integration to the upstream mainline first";
  const next = hasUnpublished ? `${pushHint}. If the commits remain in scope, ${hint}` : hint;
  lines.push(`Hint: ${next}, then retry the Review spawn.`);
  return lines.join("\n");
}

export async function promiseWriters(cwd, labels, review, agents, unitCwd = cwd, opts = {}) {
  return (await promiseWriterEvidence(cwd, labels, review, agents, unitCwd, opts)).families;
}

const SCAN_BASE_REFS = [
  ["refs/remotes/origin/master", "origin/master"],
  ["refs/remotes/origin/main", "origin/main"],
  ["refs/heads/master", "master"],
  ["refs/heads/main", "main"],
];

async function scanBaseRefOf(cwd, base) {
  if (!/^[0-9a-f]{40,64}$/.test(String(base ?? ""))) return "";
  // idea-3554: one git for-each-ref --contains call instead of up to 8 serial rev-parse + merge-base calls.
  const out = await defaultGit(cwd, [
    "for-each-ref", "--format=%(refname)", "--contains", base,
    ...SCAN_BASE_REFS.map(([ref]) => ref),
  ]);
  if (!out) return "";
  const hits = new Set(out.trim().split("\n").map(s => s.trim()).filter(Boolean));
  for (const [ref, label] of SCAN_BASE_REFS) {
    if (hits.has(ref)) return label;
  }
  return "";
}

const cleanText = (v) => String(v ?? "").replace(/[\x00-\x1f\x7f]+/g, "").trim();

// `cwd` is only the git context (linked worktrees share one object store and
// ref namespace). `unitCwd` is the reviewed unit's own spawn directory: its
// worktree name is one of the branch names writer runs are looked up by.
export async function promiseWriterEvidence(cwd, labels, review, agents, unitCwd = cwd, { waivedCommits = null, waivedWriters = [] } = {}) {
  // Include side parents and merge commits. Decorations recover contributing
  // unit branch names on stacked branches, even when the review cwd differs.
  const log = await defaultGit(cwd, ["log", "--decorate=full", "--format=%H%x1f%at%x1f%ct%x1f%P%x1f%D",
    `--max-count=${MAX_BRANCH_COMMITS + 1}`, ...review.range, "--"]);
  const lines = log?.trim().split("\n") ?? [];
  if (!log || lines.length > MAX_BRANCH_COMMITS) throw new Error("Incomplete Tier A commit history");
  const branches = new Set([review.branch]);
  const unpushedBranches = [];
  const seenUnpushed = new Set();
  const branchTips = new Map();
  const all = lines.map(line => {
    const [sha, author, committer, parents, refs = ""] = line.split("\x1f");
    for (const match of refs.matchAll(/refs\/heads\/([^, ]+)/g)) {
      const name = match[1];
      branches.add(name);
      if (!branchTips.has(name)) branchTips.set(name, sha);
      if (name !== review.branch && name !== "master" && name !== "main" && !seenUnpushed.has(name)) {
        seenUnpushed.add(name);
        unpushedBranches.push(name);
      }
    }
    // Keep merges in the evidence check unless clean (idea-3392) or a skippable two-parent no-op merge (idea-3572).
    return { sha, authorMs: Number(author) * 1000, commitMs: Number(committer) * 1000, inScope: true,
      isMerge: parents.includes(" ") };
  });
  const scannedShas = new Set(all.map(c => c.sha));
  const OID_RE = /^[0-9a-f]{40,64}$/;
  const rangeExclusions = (range) => {
    if (!Array.isArray(range) || !range.length) return null;
    const neg = [];
    let negated = false;
    for (const raw of range) {
      const tok = String(raw ?? "");
      if (tok === "--not") {
        negated = !negated;
        continue;
      }
      if (tok.startsWith("-") || tok.includes("...")) return null;
      if (tok.includes("..")) {
        if (negated) return null;
        const parts = tok.split("..");
        if (parts.length !== 2 || !OID_RE.test(parts[0]) || !OID_RE.test(parts[1])) return null;
        neg.push(`^${parts[0]}`);
      } else if (tok.startsWith("^")) {
        if (negated) return null;
        const ref = tok.slice(1);
        if (!OID_RE.test(ref)) return null;
        neg.push(`^${ref}`);
      } else {
        if (!OID_RE.test(tok)) return null;
        if (negated) neg.push(`^${tok}`);
      }
    }
    return neg.length ? [...new Set(neg)] : null;
  };
  // idea-3392: a clean merge (tree == git's own merge of its parents) adds no hand-written change, so it needs no writer
  // run and names no writer: a lead's batch `merge --no-ff` of reviewed units. Writers still come from the non-merge
  // commits. A resolved, edited or octopus merge, or any git error, stays in the check (fail closed).
  // idea-3572 / idea-3573: skip a two-parent no-op merge M (tree(M) == tree(A), dropped parent D) only when:
  //   (1) M has exactly 2 parents (enforced by noopMergePairs);
  //   (2') A is in the scanned commit set (`all`, built from `review.range`), so A itself is in scope;
  //   (3') no commit in `D ^A` is reachable from any ref excluded by `review.range` (`rev-list --count D ^A` ==
  //        `rev-list --count D ^A ...exclusions`), covering every excluded base.
  // Any missing/invalid base, unparseable range exclusion list, or git error fails closed (no skip). A itself remains in `commits`.
  const exclusions = rangeExclusions(review.range);
  const isSkippableNoopMerge = async (sha) => {
    if (!OID_RE.test(String(review.base ?? "")) || !exclusions) return false;
    const pairs = await noopMergePairs(cwd, sha);
    for (const { matched: a, dropped: d } of pairs) {
      if (!scannedShas.has(a)) continue;
      const [total, withoutExcluded] = await Promise.all([
        defaultGit(cwd, ["rev-list", "--count", d, `^${a}`, "--"]),
        defaultGit(cwd, ["rev-list", "--count", d, `^${a}`, ...exclusions, "--"]),
      ]);
      const t = total?.trim() ?? "";
      const w = withoutExcluded?.trim() ?? "";
      if (/^\d+$/.test(t) && t === w) return true;
    }
    return false;
  };
  const commits = [];
  for (const c of all) {
    if (!c.isMerge || !(await isCleanMerge(cwd, c.sha) || await isSkippableNoopMerge(c.sha))) commits.push(c);
  }
  // idea-2840: writer runs are matched by their worktree's git branch and by where the commits were made, not only by the
  // worktree's name (w2-2-a committed to onechat-w2-2-a).
  const worktrees = await loadRunWorktrees(cwd, agents);
  const redirectRoots = await loadRepoRedirectRoots(cwd, defaultGit);
  const result = await cumulativeWriters({ labels, cwd: unitCwd, branches, agents, commits, worktrees,
    waivedCommits, waivedWriters,
    namesBranch: (run, names, opts) => runLogNamesBranch(run.id, names, opts),
    logCommitted: (run, madeCommits) => runLogShowsGitCommit(run.id, madeCommits),
    partitionRuns: async runs => {
      const res = await partitionRunsByRepo(cwd, runs, defaultGit, { allowSwept: true });
      if (!res.ok) throw new Error("Cannot verify Tier A writer repositories");
      return res;
    },
    activityFor: async runs => {
      const activity = {};
      for (const run of runs) activity[run.id] = await readRunActivity(run.id, { redirectRoots });
      return activity;
    }, describeUnexplained: (unexplained, runs) => describeUnexplained(cwd, unexplained, runs, review.stakes) });
  // idea-3552 (L4): build promiseContext lazily only when a mixed-writer refusal is formatted,
  // avoiding extra git calls (scanBaseRefOf, rev-parse, first-parent log) on normal Tier A admissions.
  const rawRange = REVIEW_RANGE_LABEL_KEYS.map(k => cleanText(labels?.[k])).find(Boolean) || "";
  const rawRangeBase = reviewRangeBaseOf(labels);
  const scanBaseSha = String(review.base || "").slice(0, 9);
  const requestedRange = rawRange
    ? cleanText(rawRange.includes("..") ? rawRange : `${rawRange}..${review.tip.slice(0, 9)}`)
    : "";
  const riskClasses = [...(review.capabilities ?? [])];
  const reviewMatches = [...(review.matches ?? [])];
  const reviewRange = [...review.range];
  const contributors = result.contributors ?? [];
  let cachedPromiseContext = null;
  const loadPromiseContext = () => {
    if (!cachedPromiseContext) {
      cachedPromiseContext = (async () => {
        const scanBaseRef = (await scanBaseRefOf(cwd, review.base)) || "base";
        const requestedBaseSha = rawRangeBase
          ? (await defaultGit(cwd, ["rev-parse", "--verify", "--quiet", `${rawRangeBase}^{commit}`]))?.trim() || ""
          : "";
        const fpLog = unpushedBranches.length > 1
          ? await defaultGit(cwd, ["log", "--first-parent", "--decorate=full", "--format=%D",
            `--max-count=${MAX_BRANCH_COMMITS + 1}`, ...reviewRange, "--"])
          : null;
        const firstParentBranches = [];
        for (const line of fpLog?.trim().split("\n") ?? []) {
          for (const match of line.matchAll(/refs\/heads\/([^, ]+)/g)) {
            if (!firstParentBranches.includes(match[1])) firstParentBranches.push(match[1]);
          }
        }
        const unpushedBaseBranch =
          unpushedBranches.find(b => requestedBaseSha && branchTips.get(b) === requestedBaseSha)
          || firstParentBranches.find(b => unpushedBranches.includes(b))
          || unpushedBranches[0]
          || "";
        const pathCaps = new Map();
        for (const m of reviewMatches) {
          if (!pathCaps.has(m.path)) pathCaps.set(m.path, new Set());
          pathCaps.get(m.path).add(m.capability);
        }
        const elevatingPaths = [...pathCaps.entries()].map(([p, caps]) => ({ path: p, capabilities: [...caps].sort() }));
        return {
          scanBaseRef,
          scanBaseSha,
          requestedRange,
          riskClasses,
          elevatingPaths,
          unpushedBranches,
          unpushedBaseBranch,
          contributors,
        };
      })();
    }
    return cachedPromiseContext;
  };
  return { ...result, loadPromiseContext };
}

// A prospective writer can use its own labels for admission only. Review
// dispatch requires the runs selected by cumulative commit evidence.
export async function matchReviewWaiver(book, { reviewCaller, labels, env, cwd, review, writerLabels = /** @type {Record<string, string>[]} */ ([]) }) {
  const { team, lane } = labels;
  if (!team || !lane || !cwd || !book.hasPending()) return null;
  if (review !== null && (!review?.elevated || !review.tip || !review.base)) return null;
  if ((env?.VS_TEAM && env.VS_TEAM !== team) || (env?.VS_LANE && env.VS_LANE !== lane)) return null;
  // A writer may have no diff yet. Always bind to the real checkout, even
  // when a label names another approved branch pointing at the same commit.
  const checkout = async () => (await defaultGit(cwd, ["branch", "--show-current"]))?.trim();
  const branch = review ? review.branch : await checkout();
  if (!branch) return null;
  const promiseRef = labels["vs.promise-ref"] ?? env?.VS_PROMISE_REF;
  if (env?.VS_PROMISE_REF && promiseRef !== env.VS_PROMISE_REF) return null;
  const lookup = { team, lane, branch, promiseRef, writerLabels: review ? writerLabels : [labels] };
  const waiver = book.active(lookup);
  if (!waiver) return null;
  const caller = await reviewCaller?.();
  if (!(caller?.kind === "owner" || (caller?.kind === "agent" && caller.id &&
      caller.team === team && caller.lane === lane))) return null;
  // Verify the inspected Review branch after the asynchronous caller lookup.
  // Writers repeat this match at final admission, after acquiring a slot.
  if (review && await checkout() !== branch) return null;
  if ([labels.branch, labels.unit].some(name => name && String(name).replace(/^origin\//, "") !== branch)) return null;
  for (const key of REVIEW_RANGE_LABEL_KEYS) {
    if (!labels[key]) continue;
    if (!review) return null;
    const [, end, ...extra] = String(labels[key]).split("..");
    if (extra.length) return null;
    if (end !== undefined && end !== "HEAD" && end !== branch &&
        !(/^[0-9a-f]{7,64}$/.test(end) && review.tip.startsWith(end))) return null;
  }
  return book.active(lookup) === waiver ? waiver : null;
}

// idea-2909: match an owner-granted per-commit writer-history waiver for unexplained Tier A commits.
// Never waives reviewer independence; only covers the exact unexplained commit OIDs on this branch.
export async function matchHistoryWaiver(book, { reviewCaller, labels, env, cwd, review, commits = [] }) {
  const { team, lane } = labels ?? {};
  if (!team || !lane || !cwd || !book?.hasPending?.()) return null;
  if (!review?.elevated || !review.tip || !review.base || !review.branch) return null;
  if (!Array.isArray(commits) || !commits.length) return null;
  if ((env?.VS_TEAM && env.VS_TEAM !== team) || (env?.VS_LANE && env.VS_LANE !== lane)) return null;
  const lookup = { kind: "writer-history", team, lane, branch: review.branch, commits };
  const waiver = book.active(lookup);
  if (!waiver || !Array.isArray(waiver.writers) || !waiver.writers.length) return null;
  const caller = await reviewCaller?.();
  if (!(caller?.kind === "owner" || (caller?.kind === "agent" && caller.id &&
      caller.team === team && caller.lane === lane))) return null;
  const checkout = (await defaultGit(cwd, ["branch", "--show-current"]))?.trim();
  if (checkout !== review.branch) return null;
  if ([labels.branch, labels.unit].some(name => name && String(name).replace(/^origin\//, "") !== review.branch)) return null;
  return book.active(lookup) === waiver ? waiver : null;
}

export function reviewStamp(review, writers) {
  return {
    stakes: review.stakes,
    "vs.review-base": review.base,
    "vs.review-tip": review.tip,
    "vs.review-branch": review.branch,
    "vs.review-writers": writers.join("+"),
    "vs.risk": JSON.stringify(review.matches),
  };
}

/**
 * idea-3791: the stamped base covers today's recomputed base when it is that base, or a strict ancestor of it (part of the
 * reviewed range has since landed upstream, so the reviewed range is a superset of what is left). The tip is checked
 * separately and must be identical. A stamped base after today's base (a narrower range) or off its history never covers it.
 */
async function coversStampedBase(cwd, stampedBase, base) {
  if (!base || typeof stampedBase !== "string" || !/^[0-9a-f]{40,64}$/.test(stampedBase)) return false;
  if (stampedBase === base) return true;
  const r = await defaultGitResult(cwd, ["merge-base", "--is-ancestor", stampedBase, base]);
  return r.code === 0;
}

/**
 * `reviewed`: the commit the review was stamped for. It defaults to `tip`. It may differ only when the caller has already proved
 * that the review of `reviewed` covers `tip` (idea-2834 L1: `vs verdict` via server/review-equivalence.mjs reviewCoversTip,
 * after a fast-forward or a clean upstream merge). The stamp then has to match `reviewed`'s own scope, while stakes and writer
 * evidence are still checked on `tip`. Fail closed: a `reviewed` that is not an ancestor of `tip` refuses.
 */
export async function verifyReview(cwd, tip, agent, loadAgents, waiverAudit = undefined, { reviewed = tip, historyWaiverAudit = undefined, loadAgent = undefined } = {}) {
  const labels = agent.labels ?? {};
  // idea-3583: a mode=pair reviewer can never stand alone, at any stakes (normal/mechanical return early below).
  const stamp = parseClaudeCrossLabel(labels[CLAUDE_CROSS_LABEL]);
  if (stamp?.mode === "pair") {
    throw new Error("pair review requires a second reviewer from another writer family (usage: vs verdict <id1> <id2> --branch <b>)");
  }
  // idea-2719 / idea-3175: the hook-only, meta-protected non-code stamp (zero-commit atUpstream review) never attests a code tip.
  if (labels["vs.review-evidence"] === "non-code") {
    throw new Error("Non-code review cannot attest a code tip");
  }
  // W1: target-scoped reviews (including partial target stamps) and unverified replacement histories never attest master/main at any stakes.
  if (isTargetStamp(agent)) {
    throw new Error("Target-scoped review cannot attest master/main");
  }
  let cachedAgents = null;
  const getAgents = async () => {
    if (!cachedAgents) {
      const list = typeof loadAgents === "function" ? await loadAgents() : [];
      cachedAgents = Array.isArray(list) ? list : [];
    }
    return cachedAgents;
  };
  const resolveAgent = typeof loadAgent === "function"
    ? loadAgent
    : async (aid) => (await getAgents()).find(a => a?.id === aid) ?? null;
  const chainScope = await verifyReviewerChainScope({ id: agent?.id, agent, loadAgent: resolveAgent });
  if (!chainScope.ok || chainScope.reason !== "ordinary") {
    if (chainScope.reason === "target-scoped") {
      throw new Error("Target-scoped review cannot attest master/main");
    }
    throw new Error(`Unverified reviewer chain (${chainScope.reason}): ${chainScope.detail || "incomplete or ambiguous replacement history"}`);
  }
  const scopeLabels = { ...labels, branch: labels["vs.review-branch"] };
  const review = await inspectReview(cwd, scopeLabels, tip);
  if (!review.elevated) return;
  // Solid62 M2: the hook-only, meta-protected delta stamp marks a narrowed (base newer than the fork) review: never Tier A.
  if (labels["vs.review-evidence"] === "delta") throw new Error("Tier A requires full-promise review of this individual tip");
  if (labels.stakes !== review.stakes) throw new Error(`Review requires stakes=${review.stakes}`);
  let stamped = review;
  if (reviewed !== tip) {
    if (!/^[0-9a-f]{40,64}$/.test(String(reviewed ?? "")) ||
        (await defaultGit(cwd, ["merge-base", "--is-ancestor", reviewed, tip])) === null) {
      throw new Error("Tier A requires full-promise review of this individual tip");
    }
    stamped = await inspectReview(cwd, scopeLabels, reviewed);
  }
  if (labels["vs.review-tip"] !== reviewed || !(await coversStampedBase(cwd, labels["vs.review-base"], stamped.base)) ||
      REVIEW_RANGE_LABEL_KEYS.some(key => labels[key])) throw new Error("Tier A requires full-promise review of this individual tip");
  const reviewer = reviewFamilyOf(agent.provider, agent.model || labels["vs.model"]);
  // idea-2834/2817: look writers up from the reviewed unit, never the caller.
  // Admission ran in the review run's recorded cwd, so its worktree name (not
  // the merge worktree or main checkout this check runs in) names the unit.
  const unitCwd = typeof agent.cwd === "string" ? agent.cwd.trim() : "";
  let historyWaiverOpts = {};
  if (labels["vs.review-history-waiver"]) {
    const hw = parseHistoryWaiverStamp(labels["vs.review-history-waiver"]);
    if (!hw || !hw.writers?.length || hw.branch !== review.branch || hw.tip !== reviewed ||
        historyWaiverAudit?.(hw, stamped) !== true) {
      throw new Error("Unverified Tier A writer-history waiver");
    }
    historyWaiverOpts = { waivedCommits: hw.commits, waivedWriters: hw.writers };
  }
  const writers = await promiseWriters(cwd, labels, review, await getAgents(), unitCwd, historyWaiverOpts);
  // Both stamps are hook-only and protected against metadata edits. Recheck
  // their scope against the CLI target and the server's audited consumption.
  if (stamp?.mode === "waived") {
    if (reviewer && stamp.family === reviewer && stamp.branch === review.branch && stamp.tip === reviewed &&
        stamp.model === (agent.model || labels["vs.model"]) && stamp.scope.startsWith("waiver:") &&
        waiverAudit?.(stamp.scope.slice("waiver:".length), stamped, reviewer) === true) return;
    throw new Error("Unverified Tier A review waiver");
  }
  const stampedWriters = String(labels["vs.review-writers"] ?? "").split("+").filter(Boolean);
  if (reviewer && !writers.includes(reviewer) && !stampedWriters.includes(reviewer)) return;
  // idea-3379 (owner rule ny-4313066e): a same-family reviewer is binding only when BOTH hold: (1) the server's own
  // inspection of this tip says no independent family is required (requiresIndependent: not tierA-security by caller
  // stakes, vs.min-stakes or a path floor, re-derived here, never read from the stamp), and (2) the hook-only claude-cross
  // stamp (dropped from requests, re-stamped at final admission) records a mode=self|cross admission for this reviewer
  // family, model, branch and reviewed tip. Mixed writers (two families) and unknown writers still need an independent one.
  const model = agent.model || labels["vs.model"];
  const writerSet = new Set([...writers, ...stampedWriters]);
  if (reviewer && !review.requiresIndependent && writerSet.size === 1 && writerSet.has(reviewer) &&
      stamp && (stamp.mode === "self" || stamp.mode === "cross") && stamp.family === reviewer &&
      stamp.branch === review.branch && stamp.tip === reviewed && Boolean(model) && stamp.model === model) return;
  throw new Error(`reviewer-ineligible=${reviewer || "unknown"} Tier A requires an independent reviewer`);
}

/**
 * Verify a pair cross-review (idea-3583): 2+ distinct reviewer agents, all reviewing the exact
 * same full `base..tip` (no delta base, no stale tip), on a non-tierA-security range with 2+ known
 * writer families. Accepted only when the set of reviewer families covers every writer family
 * present (so each writer family is reviewed by a different present family). Fails closed.
 */
export async function verifyPairReview(cwd, tip, entries, loadAgents, { loadAgent = undefined } = {}) {
  if (!Array.isArray(entries) || entries.length < 2) {
    throw new Error("pair review requires at least two reviewers from different writer families");
  }
  let cachedAgents = null;
  const getAgents = async () => {
    if (!cachedAgents) {
      const list = typeof loadAgents === "function" ? await loadAgents() : [];
      cachedAgents = Array.isArray(list) ? list : [];
    }
    return cachedAgents;
  };
  const resolveAgent = typeof loadAgent === "function"
    ? loadAgent
    : async (aid) => (await getAgents()).find(a => a?.id === aid) ?? null;
  const seenIds = new Set();
  for (const e of entries) {
    const id = String(e?.id ?? e?.agent?.id ?? "").trim();
    if (!id || seenIds.has(id)) throw new Error("pair review requires distinct reviewer agents");
    if (isTargetStamp(e?.agent)) throw new Error("Target-scoped review cannot attest pair review");
    const chainScope = await verifyReviewerChainScope({ id, agent: e?.agent, loadAgent: resolveAgent });
    if (!chainScope.ok || chainScope.reason !== "ordinary") {
      if (chainScope.reason === "target-scoped") {
        throw new Error("Target-scoped review cannot attest pair review");
      }
      throw new Error(`Unverified reviewer chain (${chainScope.reason}): ${chainScope.detail || "incomplete or ambiguous replacement history"}`);
    }
    seenIds.add(id);
  }
  const firstLabels = entries[0].agent?.labels ?? {};
  const reviewBranch = String(firstLabels["vs.review-branch"] ?? "").trim();
  const review = await inspectReview(cwd, { ...firstLabels, branch: reviewBranch }, tip);
  if (review.requiresIndependent) {
    throw new Error("pair review is disallowed at tierA-security; a single independent reviewer is required");
  }
  if (!review.base || !review.tip) {
    throw new Error("pair review requires a verifiable full branch base");
  }
  const agents = await getAgents();
  const unitCwd = typeof entries[0].agent?.cwd === "string" ? entries[0].agent.cwd.trim() : "";
  const evidencedWriters = await promiseWriters(cwd, firstLabels, review, agents, unitCwd);
  const pairEvidenced = pairReviewWriters(evidencedWriters, { stakes: review.stakes });
  if (!pairEvidenced) {
    throw new Error(`pair review ineligible: expected 2+ known writer families, got ${evidencedWriters.join("+") || "none"}`);
  }
  const writerSet = new Set(pairEvidenced);
  const reviewerFamilies = new Set();
  for (const { agent, reviewed } of entries) {
    const labels = agent?.labels ?? {};
    if (reviewed !== tip || labels["vs.review-tip"] !== tip || labels["vs.review-base"] !== review.base ||
        labels["vs.review-branch"] !== review.branch || REVIEW_RANGE_LABEL_KEYS.some(key => labels[key]) ||
        labels["vs.review-evidence"] === "delta" || labels["vs.review-evidence"] === "non-code" ||
        isTargetStamp(agent)) {
      throw new Error("pair review requires full-range review of this exact tip by every reviewer");
    }
    if (review.elevated && labels.stakes !== review.stakes) {
      throw new Error(`Review requires stakes=${review.stakes}`);
    }
    const stampedRaw = String(labels["vs.review-writers"] ?? "").split("+").filter(Boolean);
    const stampedWriters = pairReviewWriters(stampedRaw, { stakes: review.stakes });
    if (!stampedWriters || stampedWriters.length !== writerSet.size || !stampedWriters.every(w => writerSet.has(w))) {
      throw new Error("pair review writer stamp does not match the range writers");
    }
    const model = agent.model || labels["vs.model"];
    const reviewer = reviewFamilyOf(agent.provider, model);
    const stamp = parseClaudeCrossLabel(labels[CLAUDE_CROSS_LABEL]);
    const stampWriters = pairReviewWriters(stamp?.writers, { stakes: review.stakes });
    if (!stamp || stamp.mode !== "pair" || !reviewer || stamp.family !== reviewer ||
        stamp.branch !== review.branch || stamp.tip !== tip || !model || stamp.model !== model ||
        !stampWriters || stampWriters.length !== writerSet.size || !stampWriters.every(w => writerSet.has(w))) {
      throw new Error(`reviewer-ineligible=${reviewer || "unknown"} pair review requires a valid mode=pair stamp for this tip`);
    }
    const pv = pairReviewVerdict({ family: reviewer, reviewerModel: model, writers: [...writerSet], stakes: review.stakes });
    if (!pv.ok) throw new Error(`reviewer-ineligible=${reviewer || "unknown"} ${pv.reason}`);
    reviewerFamilies.add(reviewer);
  }
  const missing = [...writerSet].filter(w => !reviewerFamilies.has(w));
  if (reviewerFamilies.size < 2 || missing.length) {
    throw new Error(`pair review incomplete: missing reviewer family for ${missing.join("+") || "second family"}`);
  }
  return { ok: true, writers: [...writerSet].sort(), reviewers: [...reviewerFamilies].sort(), base: review.base, tip };
}
