// Independent automatic Review routes only. Cross-line/self review is a
// recovery path for work already written, never capacity for a new writer.
import { canonicalFamily, familyOfProviderModel, familyLines, HOSTED_POOLS, modelLineOf, REVIEW_FAMILY_IDS, reviewModelRequiresTierA } from "./provider-registry.mjs";
import { roleRungs } from "./headroom-spill.mjs";
import { loadRoles } from "./profiles-v2.mjs";
import { liveQuotaUsage } from "./limits-read.mjs";
import { poolQuota, readCappedProviders, readRoutingModes } from "./provider-failover.mjs";
import { REVIEWABLE_ROLES, reviewRuleFor } from "./review-rule.mjs";
import { loadTierLadder, normalizeStakes, routeProviderFamily, stakesTier, STAKES_VALUES } from "./stakes-ladder.mjs";
import { ROLE_TABLE } from "./role-route.mjs";

export { REVIEWABLE_ROLES };

function snapshot(opts) {
  const roles = opts.roles ?? loadRoles(opts.profilesPath).roles;
  const ladder = opts.ladder ?? loadTierLadder();
  const routingModes = readRoutingModes(opts);
  const caps = readCappedProviders({ ...opts, cappedProviders: opts.caps ?? opts.cappedProviders,
    useDiskCaps: opts.caps == null, ignoreDiskCaps: opts.caps != null || opts.ignoreDiskCaps });
  const usage = opts.usageList ?? (opts.caps == null ? liveQuotaUsage() : []);
  return { roles, ladder, routingModes, caps, usage, now: opts.now ?? Date.now() };
}

function candidates(role, stakes, state, writers = []) {
  const { roles, ladder, routingModes, caps, usage, now } = state;
  const def = roles[role] ?? ROLE_TABLE[role];
  const review = role === "review";
  const tier = stakesTier(stakes) ?? (review && def.tier === "top" ? "mid" : def.tier ?? "mid");
  const chain = def.providers ?? [];
  const pools = new Set(review ? reviewRuleFor(writers, { chain, ladder, routeOf: routeProviderFamily }).order : chain);
  const results = [];
  for (const pool of pools) {
    const choices = roleRungs(pool, tier, role, ladder[pool]?.[tier], { routingModes, writers });
    if (!choices.length) continue;
    // resolveRoute inserts hosted rungs only for a surviving direct route.
    for (const [id, host] of HOSTED_POOLS) if (host.direct === pool) pools.add(id);
    if (poolQuota(pool, usage, { stakes, role, now, cappedProviders: caps, ignoreDiskCaps: true, routingModes }).overQuota) continue;
    for (const { model } of choices) {
      const family = familyOfProviderModel(pool, model);
      if (review) {
        if (!REVIEW_FAMILY_IDS.includes(family) || reviewModelRequiresTierA(model, stakes)) continue;
        if (tier === "top") {
          const { reviewLines, weakest, tierAArms } = familyLines(family);
          const line = modelLineOf(family, model);
          if (reviewLines.length && (line === weakest || !(reviewLines.includes(line) || tierAArms.includes(line)))) continue;
        }
      }
      results.push({ family, pool, model });
    }
  }
  return results;
}

function independent(family, stakes, state) {
  if (!REVIEW_FAMILY_IDS.includes(family)) return { eligible: [], reason: "writer-family-unknown" };
  const eligible = candidates("review", stakes, state, [family]);
  return { eligible, reason: eligible.length ? "" : "no-independent-reviewer" };
}

export function eligibleReviewersForWriter(writerFamily, opts = {}) {
  return independent(canonicalFamily(writerFamily), normalizeStakes(opts.stakes), snapshot(opts));
}

/** Writer families with independent Review capacity, including families selected by a model pin. */
export function reviewableWriterFamilies(opts = {}) {
  const state = snapshot(opts);
  return Object.fromEntries(STAKES_VALUES.map(stakes => [
    stakes, REVIEW_FAMILY_IDS.filter(family => !independent(family, stakes, state).reason),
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

export function reviewerRefusal(family, reason) {
  return Object.assign(new Error(`NO_ELIGIBLE_REVIEWER: cannot start writer ${family || "unknown"} (${reason}). Enable an independent Review route or wait for quota.`),
    { spawnRefused: true, code: "NO_ELIGIBLE_REVIEWER", writerFamily: family, reason, status: 400 });
}
