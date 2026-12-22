// Shared by Review admission and vs verdict. Never use a caller's delta base to
// discover risk. Resolve refs once and use the immutable pair for all git reads.
import { defaultGit, loadRunWorktrees, reviewScope, runLogNamesBranch, sameRepoAsRuns, readRunActivity, MAX_BRANCH_COMMITS } from "./review-writer-evidence.mjs";
import { CLAUDE_CROSS_LABEL, parseClaudeCrossLabel, cumulativeWriters, reviewFamilyOf, REVIEW_RANGE_LABEL_KEYS, reviewRangeBaseOf, worktreeNameOfCwd } from "./review-writer.mjs";
import { classifyRisk, reviewRisk } from "./risk-classifier.mjs";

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
  const narrowed = Boolean(delta && (delta.base !== scope.base || delta.tip !== tip));
  const base = narrowed ? delta.base : scope.base;
  const range = narrowed ? [`${delta.base}..${delta.tip}`] : scope.range;
  let names = "";
  if (elevateOnPaths) {
    names = narrowed ? await git("diff", "--name-only", "-z", "--no-renames", ...range, "--") : await changedPaths(scope.base, scope.range);
    // A narrower delta never lowers the risk of the branch it sits on (rn-3e2c7f16c1ab H2: landed endpoints too).
    // rn-6bb883c49166 H1: classify the whole branch, found without the delta base (on a landed branch a later-round base
    // makes the historical fork check return ""). No fork at all: changedPaths scans the tip's whole history, never only the delta.
    if (narrowed && names != null) {
      const branch = historicalRef ? await reviewScope(cwd, tip, "") : scope;
      const branchNames = await changedPaths(branch.base, branch.range);
      names = branchNames == null ? null : names + branchNames;
    }
    if (names == null) throw new Error("Cannot inspect Review paths");
  }
  const risk = reviewRisk(names ? names.split("\0").filter(Boolean) : [], labels);
  if (risk.elevated && !base) throw new Error("Tier A requires a verifiable full branch base");
  return { ...risk, base, tip: narrowed ? delta.tip : tip, branch, range, ...(narrowed ? { narrowed: true } : {}) };

  async function changedPaths(base, range) {
    // No mainline to compare against. Include deletions too, never let an
    // unavailable fork point turn an elevated change into ordinary work.
    if (!base) return git("log", "--format=", "--name-only", "-z", "--no-renames", tip, "--");
    if (range.length === 1) return git("diff", "--name-only", "-z", "--no-renames", ...range, "--");
    // Inspect unit changes relative to clean merges. Combined diffs miss
    // resolutions that discard an upstream change by taking one parent.
    const paths = (...flags) => git("log", "--format=", "--name-only", "-z", "--no-renames", ...flags, ...range, "--");
    const changes = await paths("--max-parents=2", "--remerge-diff");
    // Git cannot remerge octopus merges. Include their full parent diffs.
    const octopus = await paths("--min-parents=3", "--diff-merges=separate");
    return changes == null || octopus == null ? null : changes + octopus;
  }
}

/**
 * idea-3162/3148: the labelled reviewRange base..tip, or null (keep the full-branch scope). Allowlist: one range value
 * (aliases must agree), both ends resolve to commits, base is a strict ancestor of the end, and the end is the reviewed
 * branch tip or already on origin/master and contains the branch tip (post-merge delta). Writer evidence then covers every commit in the range,
 * merges included, through promiseWriterEvidence: no commit class is exempt from provenance.
 */
export async function deltaReviewRange(cwd, labels, branchTip, git = (...args) => defaultGit(cwd, args)) {
  const values = [...new Set(REVIEW_RANGE_LABEL_KEYS.map(key => String(labels?.[key] ?? "").trim()).filter(Boolean))];
  if (values.length !== 1) return null;
  const refs = values[0].split("..");
  if (refs.length > 2 || !refs.every(ref => /^[A-Za-z0-9][A-Za-z0-9._/@~^-]{0,199}$/.test(ref))) return null;
  const resolve = async ref => (await git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`))?.trim() ?? "";
  const base = await resolve(refs[0]);
  const tip = refs.length === 2 ? await resolve(refs[1]) : branchTip;
  if (![base, tip].every(sha => /^[0-9a-f]{40,64}$/.test(sha)) || base === tip) return null;
  if (await git("merge-base", "--is-ancestor", base, tip) !== "") return null;
  if (tip !== branchTip) {
    const origin = await resolve("refs/remotes/origin/master");
    if (!origin || await git("merge-base", "--is-ancestor", tip, origin) !== "") return null;
    // rn-3e2c7f16c1ab H2: a landed endpoint stands in for the live branch only when it already contains it, so no
    // later branch commit escapes provenance or path risk.
    if (await git("merge-base", "--is-ancestor", branchTip, tip) !== "") return null;
  }
  return { base, tip };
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

export async function promiseWriters(cwd, labels, review, agents, unitCwd = cwd) {
  return (await promiseWriterEvidence(cwd, labels, review, agents, unitCwd)).families;
}

// `cwd` is only the git context (linked worktrees share one object store and
// ref namespace). `unitCwd` is the reviewed unit's own spawn directory: its
// worktree name is one of the branch names writer runs are looked up by.
export async function promiseWriterEvidence(cwd, labels, review, agents, unitCwd = cwd) {
  // Include side parents and merge commits. Decorations recover contributing
  // unit branch names on stacked branches, even when the review cwd differs.
  const log = await defaultGit(cwd, ["log", "--decorate=full", "--format=%H%x1f%at%x1f%ct%x1f%P%x1f%D",
    `--max-count=${MAX_BRANCH_COMMITS + 1}`, ...review.range, "--"]);
  const lines = log?.trim().split("\n") ?? [];
  if (!log || lines.length > MAX_BRANCH_COMMITS) throw new Error("Incomplete Tier A commit history");
  const branches = new Set([review.branch]);
  const commits = lines.map(line => {
    const [sha, author, committer, parents, refs = ""] = line.split("\x1f");
    for (const match of refs.matchAll(/refs\/heads\/([^, ]+)/g)) branches.add(match[1]);
    // Keep merges in the evidence check. The parent count is for diagnostics only.
    return { sha, authorMs: Number(author) * 1000, commitMs: Number(committer) * 1000, inScope: true,
      isMerge: parents.includes(" ") };
  });
  // idea-2840: writer runs are matched by their worktree's git branch and by where the commits were made, not only by the
  // worktree's name (w2-2-a committed to onechat-w2-2-a).
  const worktrees = await loadRunWorktrees(cwd, agents);
  return cumulativeWriters({ labels, cwd: unitCwd, branches, agents, commits, worktrees,
    namesBranch: (run, names) => runLogNamesBranch(run.id, names), activityFor: async runs => {
    if (!await sameRepoAsRuns(cwd, runs, defaultGit, { allowSwept: true })) throw new Error("Cannot verify Tier A writer repositories");
    const activity = {};
    for (const run of runs) activity[run.id] = await readRunActivity(run.id);
    return activity;
  }, describeUnexplained: (unexplained, runs) => describeUnexplained(cwd, unexplained, runs, review.stakes) });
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
 * `reviewed`: the commit the review was stamped for. It defaults to `tip`. It may differ only when the caller has already proved
 * that the review of `reviewed` covers `tip` (idea-2834 L1: `vs verdict` via server/review-equivalence.mjs reviewCoversTip,
 * after a fast-forward or a clean upstream merge). The stamp then has to match `reviewed`'s own scope, while stakes and writer
 * evidence are still checked on `tip`. Fail closed: a `reviewed` that is not an ancestor of `tip` refuses.
 */
export async function verifyReview(cwd, tip, agent, loadAgents, waiverAudit = undefined, { reviewed = tip } = {}) {
  const labels = agent.labels ?? {};
  const scopeLabels = { ...labels, branch: labels["vs.review-branch"] };
  const review = await inspectReview(cwd, scopeLabels, tip);
  if (!review.elevated) return;
  if (labels.stakes !== review.stakes) throw new Error(`Review requires stakes=${review.stakes}`);
  let stamped = review;
  if (reviewed !== tip) {
    if (!/^[0-9a-f]{40,64}$/.test(String(reviewed ?? "")) ||
        (await defaultGit(cwd, ["merge-base", "--is-ancestor", reviewed, tip])) === null) {
      throw new Error("Tier A requires full-promise review of this individual tip");
    }
    stamped = await inspectReview(cwd, scopeLabels, reviewed);
  }
  if (labels["vs.review-tip"] !== reviewed || labels["vs.review-base"] !== stamped.base ||
      REVIEW_RANGE_LABEL_KEYS.some(key => labels[key])) throw new Error("Tier A requires full-promise review of this individual tip");
  const reviewer = reviewFamilyOf(agent.provider, agent.model || labels["vs.model"]);
  // idea-2834/2817: look writers up from the reviewed unit, never the caller.
  // Admission ran in the review run's recorded cwd, so its worktree name (not
  // the merge worktree or main checkout this check runs in) names the unit.
  const unitCwd = typeof agent.cwd === "string" ? agent.cwd.trim() : "";
  const writers = await promiseWriters(cwd, labels, review, await loadAgents(), unitCwd);
  // Both stamps are hook-only and protected against metadata edits. Recheck
  // their scope against the CLI target and the server's audited consumption.
  const stamp = parseClaudeCrossLabel(labels[CLAUDE_CROSS_LABEL]);
  if (stamp?.mode === "waived") {
    if (reviewer && stamp.family === reviewer && stamp.branch === review.branch && stamp.tip === reviewed &&
        stamp.model === (agent.model || labels["vs.model"]) && stamp.scope.startsWith("waiver:") &&
        waiverAudit?.(stamp.scope.slice("waiver:".length), stamped, reviewer) === true) return;
    throw new Error("Unverified Tier A review waiver");
  }
  if (!reviewer || writers.includes(reviewer) || String(labels["vs.review-writers"] ?? "").split("+").includes(reviewer)) {
    throw new Error(`reviewer-ineligible=${reviewer || "unknown"} Tier A requires an independent reviewer`);
  }
}
