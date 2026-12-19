// usa-128 (idea-2893) E1: full-cycle accepted-unit token accounting. Pure: no I/O, no clock.
//
// Joins every agent run's NATIVE token counts to the merged unit it worked on, by role (implement, fix, review across all
// rounds, digest), and reports tokens per ACCEPTED unit. Accepted = a distinct merged unit with a qualifying PASS verdict on the
// merged tip (verdict.mjs evaluateMergeVerdicts); units merged without one are reported separately as overrides.
//
// Rules (docs/research/harness-efficiency/carbon-slate-1220.md E1):
//   - each run (= its usage events) is counted exactly once: one claim wins, ordered by basis strength then unit order;
//   - failed/abandoned attempts (worker runs in a worktree whose unit never merged) stay in the numerator, never the denominator;
//   - fresh + cacheRead + cacheWrite == input wherever the provider supplied a cache split; a run with turns but no native
//     token counts is UNKNOWN (counted in unknownRuns), never estimated (no chars/4);
//   - role sums + unattributed reconcile to the day/pool totals the ledger snapshot reports.

export const ACCOUNTING_VERSION = 1;
export const ACCOUNTING_ROLES = ["implement", "fix", "review", "digest"];
export const CLAIM_BASIS_ORDER = ["worktree", "attribution", "verdict", "lane-window", "lane-proximity"]; // strongest first
// Coordination kinds belong to a lane, not to one unit: lane-coordinated totals include them, "unassigned" does not.
const COORDINATION_KINDS = new Set(["lead", "brainstorm"]);

const n0 = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
export const zeroTok = () => ({ runs: 0, turns: 0, inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, unknownRuns: 0, splitInexactInputTokens: 0, splitInexactSplitSum: 0 });

/** Fold one agent run into a token record. A run with turns but no native token counts adds to unknownRuns only. */
export function addAgentTok(t, a) {
  const input = n0(a.inputTokens), output = n0(a.outputTokens);
  const fresh = n0(a.freshInputTokens), read = n0(a.cacheReadTokens), write = n0(a.cacheWriteTokens);
  t.runs += 1;
  t.turns += n0(a.turns);
  t.costUsd += n0(a.costUsd);
  t.inputTokens += input;
  t.outputTokens += output;
  t.freshInputTokens += fresh;
  t.cacheReadTokens += read;
  t.cacheWriteTokens += write;
  if (n0(a.turns) > 0 && input + output === 0) t.unknownRuns += 1; // native counts absent: unknown, never chars/4
  // events whose cache split is absent or does not add up to input (compact/context events, ACP, clamped): reported, never hidden
  t.splitInexactInputTokens += n0(a.splitInexactInputTokens);
  t.splitInexactSplitSum += n0(a.splitInexactSplitSum);
  return t;
}

const sumTok = (into, from) => {
  for (const k of Object.keys(into)) into[k] += n0(from[k]);
  return into;
};
const withTotal = (t) => ({ ...t, totalTokens: t.inputTokens + t.outputTokens });

/** fresh+cacheRead+cacheWrite == input for the runs that supplied a split (`splitInputTokens` is the input of those runs). */
const splitIdentity = (t) => {
  const exactInput = t.inputTokens - t.splitInexactInputTokens;
  const exactSplit = t.freshInputTokens + t.cacheReadTokens + t.cacheWriteTokens - t.splitInexactSplitSum;
  return {
    exactInputTokens: exactInput, exactSplitSum: exactSplit, ok: exactInput === exactSplit, // fresh+read+write == input over every split-exact event
    splitInexactInputTokens: t.splitInexactInputTokens, // the remaining gap: input with no usable split (reported, not clamped away)
    splitInexactPct: pct(t.splitInexactInputTokens, t.inputTokens),
  };
};

const pct = (num, den) => (den > 0 ? Math.round((num / den) * 10000) / 100 : null);

// Attempt buckets: only `abandoned` is numerator. The rest are explained non-numerator spend.
export const ATTEMPT_BUCKETS = ["abandoned", "inFlight", "outsideWindow", "plainCommit"];
const NUMERATOR_BUCKETS = new Set(["abandoned"]);

/**
 * @param {object} p
 * @param {Array}  p.agents    agentV2 summaries ({agentId, jobKind, lane, createdAt, provider, model, turns, costUsd, inputTokens, outputTokens,
 *                              freshInputTokens, cacheReadTokens, cacheWriteTokens, splitInexact*}).
 * @param {Array}  p.units     merged units in merge order: {sha, unit, lane, squad, mergedAtMs, tipPass: true|false|null, gated, reason}.
 *                              status: tipPass true = accepted; false = override when `gated` (a gated unit merge needs a PASS on its tip,
 *                              verdict.mjs evaluateMergeVerdicts), else ungated (PR merge / non-unit subject: the gate never applied); null = unknown.
 * @param {Map}    p.claims    sha -> [{ agentId, role: implement|fix|review|digest, basis: worktree|attribution|verdict|lane-window|lane-proximity }]
 * @param {Map}    p.attempts  agentId -> { role, bucket } (or a bare role = abandoned) for worker runs in a worktree whose unit never merged
 * @param {Function} p.poolOf  agent -> pool key (same key as ledger byPool)
 * @param {Function} [p.reasonOf] agent -> why it is unassigned (breakdown key)
 * @param {object} [p.rowsTotals] { totals, byPool } from the ledger snapshot for the same window; null = skip reconcile
 * @param {number} [p.windowFromMs] also report coverage for runs created / units merged at or after this time
 */
export function buildAcceptedUnitAccounting({ agents = [], units = [], claims = new Map(), attempts = new Map(), poolOf = () => "unknown", reasonOf = (a) => a.jobKind ?? "unknown", rowsTotals = null, windowFromMs = null } = {}) {
  const byId = new Map(agents.map((a) => [a.agentId, a]));
  const unitIdx = new Map(units.map((u, i) => [u.sha, i]));
  const rank = (b) => { const i = CLAIM_BASIS_ORDER.indexOf(b); return i < 0 ? CLAIM_BASIS_ORDER.length : i; };
  const all = [];
  for (const [sha, list] of claims) for (const c of list) if (byId.has(c.agentId) && unitIdx.has(sha)) all.push({ sha, ...c });
  all.sort((x, y) => rank(x.basis) - rank(y.basis) || unitIdx.get(x.sha) - unitIdx.get(y.sha));
  const owner = new Map(); // each agent (= its usage events) goes to exactly one (unit, role)
  for (const c of all) if (!owner.has(c.agentId)) owner.set(c.agentId, c);
  // A review run that verdicts several units' tips is counted once (owner above); the other units record it as shared coverage
  // (reviewShared) so their review is not reported missing, without double counting its tokens.
  const sharedReview = new Map(); // sha -> count of review runs owned by another unit
  for (const c of all) {
    const o = owner.get(c.agentId);
    if (c.role === "review" && o && o.role === "review" && o.sha !== c.sha && c.basis !== "lane-window") sharedReview.set(c.sha, (sharedReview.get(c.sha) ?? 0) + 1);
  }

  const statusOf = (u) => (u.tipPass === true ? "accepted" : u.tipPass === false ? (u.gated === false ? "ungated" : "override") : "unknown");
  const rows = new Map(units.map((u) => [u.sha, {
    sha: u.sha, unit: u.unit ?? null, lane: u.lane ?? null, squad: u.squad ?? null, mergedAtMs: u.mergedAtMs ?? null,
    status: statusOf(u), ...(u.reason ? { reason: u.reason } : {}),
    roles: Object.fromEntries(ACCOUNTING_ROLES.map((r) => [r, zeroTok()])),
    claimBasis: {},
  }]));
  const attemptTok = Object.fromEntries(ATTEMPT_BUCKETS.map((b) => [b, Object.fromEntries(ACCOUNTING_ROLES.map((r) => [r, zeroTok()]))]));
  const unattributed = { total: zeroTok(), byKind: {}, byReason: {} };
  const win = { agentsTotal: 0, unassigned: 0 };
  const abandonedNames = new Map(); // worktree name -> spend: diagnostics for the abandoned numerator
  const laneTok = new Map();
  const grand = zeroTok();
  const grandByPool = new Map();
  const tokOf = (a) => n0(a.inputTokens) + n0(a.outputTokens);

  for (const a of agents) {
    addAgentTok(grand, a);
    const pk = poolOf(a);
    addAgentTok(grandByPool.get(pk) ?? grandByPool.set(pk, zeroTok()).get(pk), a);
    addAgentTok(laneTok.get(a.lane ?? "-") ?? laneTok.set(a.lane ?? "-", zeroTok()).get(a.lane ?? "-"), a);
    const inWin = windowFromMs !== null && (a.createdAt ?? 0) >= windowFromMs;
    if (inWin) win.agentsTotal += tokOf(a);
    const c = owner.get(a.agentId);
    if (c) {
      const row = rows.get(c.sha);
      addAgentTok(row.roles[c.role], a);
      row.claimBasis[c.basis] = (row.claimBasis[c.basis] ?? 0) + 1;
      continue;
    }
    const at = attempts.get(a.agentId);
    if (at) {
      const { role, bucket, name } = typeof at === "string" ? { role: at, bucket: "abandoned" } : at;
      if (bucket === "abandoned" && name) { const g = abandonedNames.get(name) ?? abandonedNames.set(name, { name, runs: 0, totalTokens: 0 }).get(name); g.runs += 1; g.totalTokens += tokOf(a); }
      addAgentTok(attemptTok[bucket][role], a);
      if (inWin && bucket === "outsideWindow") win.unassigned += tokOf(a);
      continue;
    }
    addAgentTok(unattributed.total, a);
    addAgentTok(unattributed.byKind[a.jobKind ?? "unknown"] ??= zeroTok(), a);
    const reason = reasonOf(a);
    addAgentTok(unattributed.byReason[reason] ??= zeroTok(), a);
    if (inWin && !COORDINATION_KINDS.has(a.jobKind)) win.unassigned += tokOf(a);
  }

  const unitRows = [...rows.values()].map((r) => {
    const direct = zeroTok();
    for (const role of ACCOUNTING_ROLES) sumTok(direct, r.roles[role]);
    return { ...r, roles: Object.fromEntries(ACCOUNTING_ROLES.map((k) => [k, withTotal(r.roles[k])])), direct: withTotal(direct), reviewShared: sharedReview.get(r.sha) ?? 0, reviewTokensMissing: (r.roles.review.runs === 0 || r.roles.review.runs === r.roles.review.unknownRuns) && !sharedReview.get(r.sha) };
  });
  const cohort = (pred) => {
    const sel = unitRows.filter(pred);
    const roles = Object.fromEntries(ACCOUNTING_ROLES.map((k) => [k, zeroTok()]));
    const direct = zeroTok();
    for (const r of sel) for (const k of ACCOUNTING_ROLES) { sumTok(roles[k], r.roles[k]); sumTok(direct, r.roles[k]); }
    return { units: sel.length, roles: Object.fromEntries(ACCOUNTING_ROLES.map((k) => [k, withTotal(roles[k])])), direct: withTotal(direct) };
  };
  const accepted = cohort((r) => r.status === "accepted");
  const overrides = cohort((r) => r.status === "override");
  const ungated = cohort((r) => r.status === "ungated");
  const unknownUnits = unitRows.filter((r) => r.status === "unknown").length;
  const overrideReasons = {};
  for (const r of unitRows) if (r.status === "override" || r.status === "ungated") { const k = `${r.status}:${r.reason ?? "?"}`; overrideReasons[k] = (overrideReasons[k] ?? 0) + 1; }

  const attemptsOut = {};
  for (const b of ATTEMPT_BUCKETS) {
    const d = zeroTok();
    for (const role of ACCOUNTING_ROLES) sumTok(d, attemptTok[b][role]);
    attemptsOut[b] = { numerator: NUMERATOR_BUCKETS.has(b), roles: Object.fromEntries(ACCOUNTING_ROLES.map((k) => [k, withTotal(attemptTok[b][k])])), direct: withTotal(d) };
  }
  const attemptsTotal = zeroTok();
  for (const b of ATTEMPT_BUCKETS) sumTok(attemptsTotal, attemptsOut[b].direct);
  const abandoned = attemptsOut.abandoned.direct;

  const numeratorTokens = accepted.direct.totalTokens + abandoned.totalTokens;
  const perAccepted = accepted.units ? {
    directAttemptTokens: Math.round(numeratorTokens / accepted.units),
    acceptedOnlyTokens: Math.round(accepted.direct.totalTokens / accepted.units),
    inclusiveOfOverridesTokens: Math.round((numeratorTokens + overrides.direct.totalTokens) / (accepted.units + overrides.units)),
  } : null;

  const acceptedByLane = new Map();
  for (const r of unitRows) if (r.status === "accepted") acceptedByLane.set(r.lane ?? "-", (acceptedByLane.get(r.lane ?? "-") ?? 0) + 1);
  const lanes = [...laneTok].map(([lane, t]) => {
    const acc = acceptedByLane.get(lane) ?? 0;
    const total = t.inputTokens + t.outputTokens;
    return { lane, acceptedUnits: acc, totalTokens: total, tokensPerAcceptedUnit: acc ? Math.round(total / acc) : null };
  }).sort((a, b) => b.totalTokens - a.totalTokens);
  const grandTotal = grand.inputTokens + grand.outputTokens;
  const acceptedAll = [...acceptedByLane.values()].reduce((s, v) => s + v, 0);
  const laneCoordinated = { totalTokens: grandTotal, acceptedUnits: acceptedAll, tokensPerAcceptedUnit: acceptedAll ? Math.round(grandTotal / acceptedAll) : null, lanes };

  // coverage gates: <=5% tokens unassigned, <=5% accepted units missing reviewer tokens (else block savings claims)
  const tk = (t) => t.inputTokens + t.outputTokens;
  const unattribTok = tk(unattributed.total);
  const coordTok = [...COORDINATION_KINDS].reduce((s, k) => s + (unattributed.byKind[k] ? tk(unattributed.byKind[k]) : 0), 0);
  const unassignedTok = unattribTok - coordTok + tk(attemptsOut.outsideWindow.direct); // outsideWindow: cannot be judged, so it counts as unassigned
  const acceptedRows = unitRows.filter((r) => r.status === "accepted");
  const missingReviewer = acceptedRows.filter((r) => r.reviewTokensMissing).length;
  const winRows = windowFromMs === null ? [] : acceptedRows.filter((r) => (r.mergedAtMs ?? 0) >= windowFromMs);
  const winMissing = winRows.filter((r) => r.reviewTokensMissing).length;
  const reasons = Object.entries(unattributed.byReason).filter(([k]) => !COORDINATION_KINDS.has(k)).map(([reason, t]) => ({ reason, runs: t.runs, totalTokens: tk(t), pct: pct(tk(t), grandTotal) })).sort((a, b) => b.totalTokens - a.totalTokens);
  if (tk(attemptsOut.outsideWindow.direct)) reasons.push({ reason: "unmerged-window (worktree run outside the git log window)", runs: attemptsOut.outsideWindow.direct.runs, totalTokens: tk(attemptsOut.outsideWindow.direct), pct: pct(tk(attemptsOut.outsideWindow.direct), grandTotal) });
  reasons.sort((a, b) => b.totalTokens - a.totalTokens);
  const coverage = {
    unattributedTokens: unattribTok, coordinationTokens: coordTok, unassignedTokens: unassignedTok,
    unattributedPct: pct(unattribTok, grandTotal), unassignedPct: pct(unassignedTok, grandTotal),
    unassignedReasons: reasons.slice(0, 12),
    acceptedUnits: acceptedRows.length, unitsMissingReviewerTokens: missingReviewer, unitsMissingReviewerTokensPct: pct(missingReviewer, acceptedRows.length),
    windowed: windowFromMs === null ? null : {
      fromMs: windowFromMs, totalTokens: win.agentsTotal, unassignedTokens: win.unassigned, unassignedPct: pct(win.unassigned, win.agentsTotal),
      acceptedUnits: winRows.length, unitsMissingReviewerTokens: winMissing, unitsMissingReviewerTokensPct: pct(winMissing, winRows.length),
    },
    gate: { maxUnassignedPct: 5, maxMissingReviewerPct: 5 },
  };
  coverage.savingsClaimsBlocked = (coverage.unassignedPct ?? 0) > 5 || (coverage.unitsMissingReviewerTokensPct ?? 0) > 5;

  const roleSum = zeroTok();
  for (const r of unitRows) for (const k of ACCOUNTING_ROLES) sumTok(roleSum, r.roles[k]);
  const recon = zeroTok();
  sumTok(recon, roleSum); sumTok(recon, attemptsTotal); sumTok(recon, unattributed.total);
  const KEYS = ["inputTokens", "outputTokens", "freshInputTokens", "cacheReadTokens", "cacheWriteTokens", "turns"];
  const delta = (a, b) => Object.fromEntries(KEYS.map((k) => [k, n0(a[k]) - n0(b[k])]));
  const zeroDelta = (d) => KEYS.every((k) => d[k] === 0);
  const vsAgents = delta(recon, grand);
  const reconcile = { accountedVsAgents: { delta: vsAgents, ok: zeroDelta(vsAgents) } };
  if (rowsTotals?.totals) {
    const d = delta(recon, rowsTotals.totals);
    reconcile.vsDayTotals = { delta: d, ok: zeroDelta(d) };
    const pools = {};
    let poolsOk = true;
    for (const [pk, t] of grandByPool) {
      const dp = delta(t, rowsTotals.byPool?.[pk] ?? {});
      pools[pk] = { delta: dp, ok: zeroDelta(dp) };
      if (!pools[pk].ok) poolsOk = false;
    }
    reconcile.vsPoolTotals = { pools, ok: poolsOk };
  }
  reconcile.ok = Object.values(reconcile).every((x) => x.ok);
  reconcile.splitIdentity = splitIdentity(grand);

  return {
    version: ACCOUNTING_VERSION,
    note: "native tokens only (input = fresh + cacheRead + cacheWrite on split-exact events; splitInexact* = events with no usable split); unknownRuns = turns with no native counts, never estimated",
    accepted, overrides, ungated, unknownUnits, overrideReasons,
    attempts: { topAbandoned: [...abandonedNames.values()].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 25), buckets: attemptsOut, direct: withTotal(attemptsTotal), numeratorBuckets: [...NUMERATOR_BUCKETS] },
    unattributed: { ...withTotal(unattributed.total), byKind: Object.fromEntries(Object.entries(unattributed.byKind).map(([k, t]) => [k, withTotal(t)])) },
    perAcceptedUnit: perAccepted,
    laneCoordinated,
    coverage,
    reconcile,
    totals: withTotal(grand),
    units: unitRows,
  };
}
