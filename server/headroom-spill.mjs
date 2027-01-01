import { OWNER_ROLE_CHAINS, ROLE_PROVIDER_CHAINS, TIER_PROVIDER_CHAINS, TIERS, compareRoleRank, spillCost, routingMode, automaticRung, familyOfProviderModel, routingRow, rungFit, rungModels, DEFAULT_TIER_LADDER, ROUTE_POOLS, customProviders, normalizeProviderFamily, providerSwitchIds, isRegionGated, registryRow, catalogFallbacks } from "./provider-registry.mjs";

function ownerRoleRank(role, pool) {
  const chain = role && OWNER_ROLE_CHAINS[role];
  if (!chain) return 0;
  const i = chain.indexOf(pool);
  return i >= 0 ? i : chain.length;
}

// All switchable quota pools for hard caps, ladder pools for automatic routing,
// and only runners for catalog rows. Read custom registrations on each call.
export function poolIds(extra = [], scope = "all") {
  const ids = scope === "automatic"
    ? [...Object.keys(DEFAULT_TIER_LADDER), ...customProviders().keys()]
    : providerSwitchIds().filter(id => scope !== "runners" || !ROUTE_POOLS[id]);
  return [...new Set([...ids, ...[...extra].map(normalizeProviderFamily).filter(Boolean)])];
}

export { spillCost } from "./provider-registry.mjs";

// Resolve a pool before ranking quota. The same meter gets one reservation,
// one margin and one spill position regardless of the number of models.
export function roleRungs(pool, tier, role, rung, {
  requestedTier = tier, stakes, routingModes, selectModel = (model) => model, modeEffort, explicit = false, writers = [], modality, now = Date.now(), lookup,
} = {}) {
  const eligible = [];
  for (const candidate of rungModels(rung)) {
    const model = selectModel(candidate.model, candidate.effort);
    if (model === null) continue;
    const row = routingRow(pool, model) ?? candidate.customRow;
    const fallback = model !== candidate.model && tier === "cheap" && catalogFallbacks(pool, candidate.model).includes(model);
    const fitModel = fallback ? candidate.model : model;
    const rungRow = fallback ? routingRow(pool, fitModel) : row;
    if (!automaticRung(pool, tier, role, fitModel, requestedTier, rungRow)) continue;
    const effort = fallback ? "" : (modeEffort ? modeEffort(model, candidate.effort) : candidate.effort);
    const mode = routingMode(pool, model, routingModes, effort);
    if (mode === "off" || (!explicit && mode === "manual-only")) continue;
    if (writers.length && writers.includes(familyOfProviderModel(pool, model))) continue;
    const fit = rungRow && rungFit(rungRow, tier, role, requestedTier);
    const rolePreferred = !!rungRow?.preferredFor?.includes(role);
    const tierPreferred = !!rungRow?.preferredFor?.includes(tier);
    eligible.push({
      model, effort: candidate.effort, row, stakes, tier, requestedTier,
      stakesFit: tier === "top" && !!(stakes && row && rungFit(row, stakes, role)),
      unsupported: !!(modality && row?.modalities && !row.modalities.includes(modality)),
      late: !!row?.lateFor?.includes(role),
      wildcard: fit?.role === "*",
      rolePreferred,
      tierPreferred,
      preferred: rolePreferred || tierPreferred,
    });
  }
  if (eligible.length > 1) {
    for (const c of eligible) c.cost = spillCost(c.row ?? { id: c.model }, now, lookup);
    eligible.sort((a, b) => Number(a.unsupported) - Number(b.unsupported)
      || Number(b.stakesFit) - Number(a.stakesFit)
      || Number(b.rolePreferred) - Number(a.rolePreferred)
      || Number(b.tierPreferred) - Number(a.tierPreferred)
      || compareRoleRank(a, b, role));
  }
  return eligible;
}

// A preferred mid-rung role model promotes its pool ahead of owner-chain order in rankRoleWalk,
// and breaks ties ahead of compareRoleRank (after owner-chain/known/unread/last/cheap) in rankSpill.
function prefersMidRole(candidate, role) {
  return candidate.tier === "mid" && candidate.requestedTier === "mid" && candidate.row?.preferredFor?.includes(role);
}

// Re-rank the actual rungs after tier, model availability and writer
// filtering. Explicit provider preferences and stored custom orders win.
export function isRegistryOrder(role, providers) {
  const defaults = ROLE_PROVIDER_CHAINS[role];
  return Array.isArray(defaults) && defaults.length === providers?.length && defaults.every((p, i) => p === providers[i]);
}

export function rankRoleWalk(order, role, choice, now = Date.now(), lookup) {
  const ranked = order.map(pool => {
    const pick = choice(pool);
    return { pool, ...pick, cost: spillCost(pick?.row ?? { id: pick?.model }, now, lookup) };
  });
  if (ranked.some(c => !c.row)) return order; // user-supplied ladder model
  return ranked.sort((a, b) => Number(b.tier === "cheap" && b.preferred) - Number(a.tier === "cheap" && a.preferred)
    || Number(!!prefersMidRole(b, role)) - Number(!!prefersMidRole(a, role))
    || ((a.tier !== "cheap" || b.tier !== "cheap") && ownerRoleRank(role, a.pool) - ownerRoleRank(role, b.pool))
    || compareRoleRank(a, b, role, false)).map(c => c.pool);
}

// Registry-only previews for generated notes and usage reports. No live
// modes, quota or custom ladders. A tier alone never implies normal stakes.
export function defaultRankedRungs(role, tier, stakes) {
  const providers = ROLE_PROVIDER_CHAINS[role];
  if (!Array.isArray(providers) || !TIERS.includes(tier)) return [];
  const picks = new Map();
  for (const pool of TIER_PROVIDER_CHAINS[tier] ?? providers) {
    if (!providers.includes(pool)) continue;
    const [pick] = roleRungs(pool, tier, role, DEFAULT_TIER_LADDER[pool]?.[tier], { stakes });
    if (pick) picks.set(pool, pick);
  }
  return rankRoleWalk([...picks.keys()], role, pool => picks.get(pool)).map(pool => ({ pool, ...picks.get(pool) }));
}

export function isTemporaryExclusion(reason) {
  return reason === "reserved" || reason === "canary-in-flight";
}

export function spillRefusal(role, exclusions, reason = "all-capped", { nextResetAt = null } = {}) {
  const suffix = nextResetAt ? `; next reset: ${nextResetAt}` : "";
  return Object.assign(new Error(`No eligible pool for ${role}: ${JSON.stringify(exclusions)}${suffix}`),
    { spawnRefused: true, code: "NO_ELIGIBLE_POOL", reason, role, exclusions, ...(nextResetAt ? { nextResetAt } : {}) });
}

// Candidates are already scoped to the requested role, tier and independent
// families. Keep chain order without pressure. On spill, a missing reading
// gets a bounded probe after measured headroom, never a fictitious margin.
export function rankSpill(candidates, { role, useScores = true, useOwnerChain = useScores, customOrder = false, slots, modality, force = false, now = Date.now(), lookup, unknownSet, exclusions = {} } = {}) {
  const eligible = [];
  let pressure = force;
  for (const c of candidates) {
    const { pool, model, quota = {} } = c;
    const row = c.row ?? registryRow(model);
    if (isRegionGated(row)) {
      exclusions[c.profile?.name ?? model] = "region-blocked";
      pressure = true;
      continue;
    }
    const known = Number.isFinite(quota.usedPct) || Number.isFinite(c.margin);
    const slot = slots?.state(pool, role, known && !quota.overQuota);
    // Reserve one percentage point per concurrent dispatch. A second pick
    // cannot spend the final point while a reading is catching up.
    const reserved = slot?.count ?? 0;
    const margin = known ? (c.margin ?? (quota.hard - quota.usedPct)) - reserved : null;
    const soft = quota.softOverQuota || (known && quota.softThreshold != null && quota.usedPct + reserved >= quota.softThreshold);
    const fallbackWeekly = Boolean(c.fallbackWeekly ?? (quota.fallbackWeekly && quota.fallbackWeeklyOverQuota));
    const fallbackWeeklyPct = Number.isFinite(c.fallbackWeeklyUsedPct) ? c.fallbackWeeklyUsedPct
      : Number.isFinite(quota.fallbackWeeklyUsedPct) ? quota.fallbackWeeklyUsedPct
      : Number.isFinite(quota.usedPct) ? quota.usedPct : Infinity;
    const invalidMargin = c.margin != null && !Number.isFinite(c.margin);
    const noHeadroom = invalidMargin || (known && (!Number.isFinite(margin) || margin <= 0));
    const reason = c.exclude || (quota.status === "unknown" && quota.overQuota && "quota-unknown")
      || quota.reason || (quota.overQuota && "capped")
      || (modality && row?.modalities && !row.modalities.includes(modality) && "modality")
      || slot?.blocked || (noHeadroom && "reserved");
    if (reason) {
      exclusions[pool] = reason;
      pressure = true;
      continue;
    }
    if (soft || fallbackWeekly) pressure = true;
    eligible.push({ candidate: c, stakes: c.stakes, tier: c.tier, requestedTier: c.requestedTier, margin, soft: !!soft, fallbackWeekly, fallbackWeeklyPct, known, unread: !!unknownSet?.has(pool), last: !!row?.spillLast, late: !!c.late, preferred: c.preferred, row });
  }
  // A healthy source stays first even if an unrelated tail pool is capped.
  if (pressure && (force || eligible[0]?.candidate !== candidates[0] || eligible[0]?.soft || eligible[0]?.fallbackWeekly || !eligible[0]?.known)) {
    // Legacy pins and stored overrides retain margin-based spill.
    const rankedRole = useScores ? role : undefined;
    const spilled = force || eligible[0]?.candidate !== candidates[0] || eligible[0]?.soft || eligible[0]?.fallbackWeekly;
    const ownerRole = useOwnerChain && (useScores || spilled) ? role : undefined;
    // A flat plan with no price must not demote a legacy preference.
    const unpriced = new Set();
    for (const e of eligible) {
      e.cost = spillCost(e.row ?? { id: e.candidate.model }, now, lookup);
      if (!Number.isFinite(e.cost)) unpriced.add(e.margin);
      e.lateProbe = !customOrder && e.late && !e.known && !e.row?.roleScores?.[rankedRole]
        && !OWNER_ROLE_CHAINS[ownerRole]?.includes(e.candidate.pool);
    }
    eligible.sort((a, b) =>
      Number(a.fallbackWeekly) - Number(b.fallbackWeekly)
      || (a.fallbackWeekly && b.fallbackWeekly ? a.fallbackWeeklyPct - b.fallbackWeeklyPct : 0)
      || Number(a.lateProbe) - Number(b.lateProbe)
      || Number(a.soft) - Number(b.soft)
      || ((a.tier !== "cheap" || b.tier !== "cheap") && ownerRoleRank(ownerRole, a.candidate.pool) - ownerRoleRank(ownerRole, b.candidate.pool))
      || Number(b.known) - Number(a.known)
      || Number(a.unread) - Number(b.unread)
      || Number(!customOrder && a.last && !OWNER_ROLE_CHAINS[role]?.includes(a.candidate.pool)) - Number(!customOrder && b.last && !OWNER_ROLE_CHAINS[role]?.includes(b.candidate.pool))
      || Number(useScores && b.tier === "cheap" && b.preferred) - Number(useScores && a.tier === "cheap" && a.preferred)
      || Number(!!prefersMidRole(b, rankedRole)) - Number(!!prefersMidRole(a, rankedRole))
      || (customOrder
        ? (b.margin ?? 0) - (a.margin ?? 0)
          || (a.known && !unpriced.has(a.margin) ? (a.cost ?? Infinity) - (b.cost ?? Infinity) : 0)
        : compareRoleRank(a, b, rankedRole, a.known && !unpriced.has(a.margin))));
  }
  const pick = eligible[0]?.candidate;
  return { pick, source: candidates[0]?.pool, exclusions, chosen: pick?.pool, model: pick?.model };
}
