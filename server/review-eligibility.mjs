// Only an active owner waiver can count a same-family Review route as
// capacity for a new writer. Never count ordinary cross-line/self recovery.
import { canonicalFamily, capBlocksModel, familyOfProviderModel, HOSTED_POOLS, isModelCap, REVIEW_FAMILY_IDS, reviewModelRequiresTierA } from "./provider-registry.mjs";
import { roleRungs } from "./headroom-spill.mjs";
import { loadRoles } from "./profiles-v2.mjs";
import { liveQuotaUsage } from "./limits-read.mjs";
import { isModelCapUsage, poolQuota, readCappedProviders, readRoutingModes } from "./provider-failover.mjs";
import { REVIEWABLE_ROLES, reviewRuleFor, selfReviewCapable } from "./review-rule.mjs";
import { loadTierLadder, normalizeStakes, routeProviderFamily, stakesTier, STAKES_VALUES } from "./stakes-ladder.mjs";
import { ROLE_TABLE } from "./role-route.mjs";

export { REVIEWABLE_ROLES };

/** idea-2951: label on a writer admitted without an independent reviewer (value "self-review"). */
export const REVIEW_ADMISSION_LABEL = "vs.review-admission";

function snapshot(opts) {
  const roles = opts.roles ?? loadRoles(opts.profilesPath).roles;
  const ladder = opts.ladder ?? loadTierLadder();
  const routingModes = readRoutingModes(opts);
  const caps = readCappedProviders({ ...opts, cappedProviders: opts.caps ?? opts.cappedProviders,
    useDiskCaps: opts.caps == null, ignoreDiskCaps: opts.caps != null || opts.ignoreDiskCaps });
  const usage = opts.usageList ?? (opts.caps == null ? liveQuotaUsage() : []);
  return { roles, ladder, routingModes, caps, usage, now: opts.now ?? Date.now() };
}

function candidates(role, stakes, state, writers = [], pinnedOnly = null) {
  const def = state.roles[role] ?? ROLE_TABLE[role];
  const review = role === "review";
  const roleTier = review && def.tier === "top" ? "mid" : def.tier ?? "mid";
  const tier = stakesTier(stakes) ?? roleTier;
  const found = candidatesAt(role, def, tier, stakes, state, writers, pinnedOnly);
  // idea-2951: resolveRoute steps a mechanical Review up to the role tier when no
  // cheap Review route survives. Count the same routes here (grok-sub has no cheap rung).
  return review && !found.length && tier === "cheap" && roleTier !== "cheap"
    ? candidatesAt(role, def, roleTier, stakes, state, writers, pinnedOnly) : found;
}

function pinnedReviewEntries(pool, choices, stakes, q, usage, quotaOpts) {
  if (!q.hasRow || !q.autoCapOnly || typeof q.usedPct !== "number") return [];
  const pinQ = poolQuota(pool, usage, { ...quotaOpts, explicitPick: true });
  if (pinQ.overQuota || q.hard >= pinQ.hard || q.usedPct < q.hard || q.usedPct >= pinQ.hard) return [];
  const out = [];
  for (const { model } of choices) {
    const family = familyOfProviderModel(pool, model);
    if (!REVIEW_FAMILY_IDS.includes(family) || reviewModelRequiresTierA(model, stakes)) continue;
    if (out.some((entry) => entry.family === family)) continue;
    out.push({ family, pool, model, usedPct: q.usedPct, hard: q.hard, pinHard: pinQ.hard });
  }
  return out;
}

function candidatesAt(role, def, tier, stakes, state, writers, pinnedOnly = null) {
  const { ladder, routingModes, caps, usage, now } = state;
  const review = role === "review";
  const chain = def.providers ?? [];
  const pools = new Set(review ? reviewRuleFor(writers, { chain, ladder, routeOf: routeProviderFamily }).order : chain);
  const results = [];
  const modelCaps = [
    ...Object.keys(caps).filter(isModelCap),
    ...(Array.isArray(usage) ? usage.filter(isModelCapUsage).map((e) => e.id) : []),
  ];
  const modelCapped = (model, pool) => Boolean(model && modelCaps.some((cap) => capBlocksModel(cap, model, pool)));
  for (const pool of pools) {
    const choices = roleRungs(pool, tier, role, ladder[pool]?.[tier], {
      routingModes,
      writers,
      selectModel: (model) => (modelCapped(model, pool) ? null : model),
    });
    if (!choices.length) continue;
    // resolveRoute inserts hosted rungs only for a surviving direct route.
    for (const [id, host] of HOSTED_POOLS) if (host.direct === pool) pools.add(id);
    const quotaOpts = { stakes, role, now, cappedProviders: caps, ignoreDiskCaps: true, routingModes };
    const q = poolQuota(pool, usage, quotaOpts);
    if (q.overQuota) {
      if (review && pinnedOnly) {
        for (const entry of pinnedReviewEntries(pool, choices, stakes, q, usage, quotaOpts)) {
          if (!pinnedOnly.some((e) => e.pool === entry.pool && e.family === entry.family)) pinnedOnly.push(entry);
        }
      }
      continue;
    }
    for (const { model } of choices) {
      const family = familyOfProviderModel(pool, model);
      // roleRungs applies the top-tier line floor here and in the spawn walk.
      if (review && (!REVIEW_FAMILY_IDS.includes(family) || reviewModelRequiresTierA(model, stakes))) continue;
      results.push({ family, pool, model });
    }
  }
  return results;
}

function independent(family, stakes, state) {
  if (!REVIEW_FAMILY_IDS.includes(family)) return { eligible: [], reason: "writer-family-unknown" };
  const pinnedOnly = [];
  const eligible = candidates("review", stakes, state, [family], pinnedOnly);
  if (eligible.length) return { eligible, reason: "" };
  return pinnedOnly.length
    ? { eligible, reason: "no-independent-reviewer", pinnedReviewers: pinnedOnly }
    : { eligible, reason: "no-independent-reviewer" };
}

export function eligibleReviewersForWriter(writerFamily, opts = {}) {
  const family = canonicalFamily(writerFamily);
  const stakes = normalizeStakes(opts.stakes);
  const state = snapshot(opts);
  const result = independent(family, stakes, state);
  if (opts.allowSameFamily === true && result.reason === "no-independent-reviewer" && selfReviewCapable(family)) {
    const eligible = candidates("review", stakes, state).filter(c => c.family === family);
    if (eligible.length) return { eligible, reason: "", waived: true };
  }
  return result;
}

/**
 * idea-2951 writer admission. tierA-security keeps the independent-reviewer refusal (R0 hard gate: Tier A security
 * review independence; idea-3379 owner rule ny-4313066e: tierA-invariant no longer). Otherwise a
 * family that can review its own work (selfReviewCapable) starts anyway: its Review takes the
 * existing cross-line / binding self-review path (crossLineVerdict, mode=cross|self), which
 * queues the cross-family spot-check after merge. Unknown families and families with no
 * review lines still refuse. `selfReview: true` marks the admission for the caller's log/label.
 * @returns {{eligible: {family: string, pool: string, model: string}[], reason: string, waived?: boolean, selfReview?: boolean, independentReason?: string, pinnedReviewers?: {family: string, pool: string, model: string, usedPct: number, hard: number, pinHard: number}[]}}
 */
export function writerReviewAdmission(writerFamily, opts = {}) {
  const coverage = eligibleReviewersForWriter(writerFamily, opts);
  if (coverage.reason !== "no-independent-reviewer" || normalizeStakes(opts.stakes) === "tierA-security" ||
      !selfReviewCapable(canonicalFamily(writerFamily))) return coverage;
  return { eligible: [], reason: "", selfReview: true, independentReason: coverage.reason };
}

/**
 * Writer families the spawn hook admits (the picker's mirror of writerReviewAdmission): independent Review capacity,
 * including families selected by a model pin, or (idea-3379, owner ny-4313066e) a self-review-capable family below
 * tierA-security. tierA-security lists independent coverage only, so the picker refuses exactly where the hook does.
 */
export function reviewableWriterFamilies(opts = {}) {
  const state = snapshot(opts);
  return Object.fromEntries(STAKES_VALUES.map(stakes => [
    stakes, REVIEW_FAMILY_IDS.filter(family => !independent(family, stakes, state).reason ||
      (stakes !== "tierA-security" && selfReviewCapable(family))),
  ]));
}

export function reviewCoverageWarnings(opts = {}) {
  const state = snapshot(opts);
  const warnings = [];
  for (const stakes of STAKES_VALUES) {
    const families = new Set([...REVIEWABLE_ROLES].flatMap(role => candidates(role, stakes, state).map(c => c.family)));
    for (const writerFamily of families) {
      const { reason } = independent(writerFamily, stakes, state);
      if (reason) warnings.push({ writerFamily, stakes, reason });
    }
  }
  return warnings;
}

function formatPinnedReviewersNote(pinnedReviewers) {
  const list = Array.isArray(pinnedReviewers) ? pinnedReviewers.filter((r) => r && (r.pool || r.family)) : [];
  if (!list.length) return "";
  const seen = new Set();
  const labels = [];
  let minHard = Infinity;
  let maxPin = -Infinity;
  for (const r of list) {
    const key = `${r.pool ?? ""}:${r.family ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const name = r.pool && r.family && r.pool !== r.family ? `${r.pool}/${r.family}` : (r.pool || r.family);
    labels.push(typeof r.usedPct === "number" ? `${name} (${r.usedPct}%)` : name);
    if (typeof r.hard === "number" && r.hard < minHard) minHard = r.hard;
    if (typeof r.pinHard === "number" && r.pinHard > maxPin) maxPin = r.pinHard;
  }
  if (!labels.length) return "";
  const hard = Number.isFinite(minHard) ? minHard : 95;
  const pinHard = Number.isFinite(maxPin) ? maxPin : 99;
  return ` Excluded by the automatic quota line (${hard}-${pinHard}%): ${labels.join(", ")}; an Overlord-pinned review is still allowed up to ${pinHard}% (Tier A review independence is unchanged).`;
}

export function reviewerRefusal(family, reason, opts = {}) {
  const pinnedNote = reason === "no-independent-reviewer" ? formatPinnedReviewersNote(opts?.pinnedReviewers) : "";
  return Object.assign(new Error(`NO_ELIGIBLE_REVIEWER: cannot start writer ${family || "unknown"} (${reason}). Enable an independent Review route or wait for quota.${pinnedNote}`),
    { spawnRefused: true, code: "NO_ELIGIBLE_REVIEWER", writerFamily: family, reason, status: 400 });
}
