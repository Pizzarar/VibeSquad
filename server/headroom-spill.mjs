import { priceFor } from "../runner/adapters/pricing.mjs";
import { routingMode, automaticRung, familyOfProviderModel, routingRow, rungFit, rungModels, DEFAULT_TIER_LADDER, ROUTE_POOLS, customProviders, normalizeProviderFamily, providerSwitchIds, isRegionGated, registryRow } from "./provider-registry.mjs";

// All switchable quota pools for hard caps, ladder pools for automatic routing,
// and only runners for catalog rows. Read custom registrations on each call.
export function poolIds(extra = [], scope = "all") {
  const ids = scope === "automatic"
    ? [...Object.keys(DEFAULT_TIER_LADDER), ...customProviders().keys()]
    : providerSwitchIds().filter(id => scope !== "runners" || !ROUTE_POOLS[id]);
  return [...new Set([...ids, ...[...extra].map(normalizeProviderFamily).filter(Boolean)])];
}

// Compare one million agent tokens using MODEL_RESEARCH_1213B §1's mix.
// Monthly caps convert list cost to a fraction of the shared meter. Missing
// list prices never count as free.
export function spillCost(row, now = Date.now(), lookup = priceFor) {
  const price = lookup(row?.priceRef && row.priceRef !== "plan" ? row.priceRef : row?.id, now);
  if (!price) return Infinity;
  const date = new Date(now);
  const band = row?.peakBands?.find(b => b.days.includes(date.getUTCDay())
    && b.startUtcHour <= date.getUTCHours() && date.getUTCHours() < b.endUtcHour);
  const list = 0.90 * (price.cachedRead ?? price.input) + 0.09 * price.input + 0.01 * price.output;
  return list / (row?.goMonthlyCap ?? 1) * (band?.multiplier ?? 1);
}

// Resolve a pool before ranking quota. The same meter gets one reservation,
// one margin and one spill position regardless of the number of models.
export function roleRungs(pool, tier, role, rung, {
  requestedTier = tier, stakes, routingModes, selectModel = (model) => model, explicit = false, writers = [], modality, now = Date.now(), lookup,
} = {}) {
  const eligible = [];
  for (const candidate of rungModels(rung)) {
    const model = selectModel(candidate.model, candidate.effort);
    if (model === null) continue;
    const row = routingRow(pool, model) ?? candidate.customRow;
    if (!automaticRung(pool, tier, role, model, requestedTier, row)) continue;
    const mode = routingMode(pool, model, routingModes);
    if (mode === "off" || (!explicit && mode === "manual-only")) continue;
    if (writers.length && writers.includes(familyOfProviderModel(pool, model))) continue;
    const fit = row && rungFit(row, tier, role, requestedTier);
    eligible.push({
      model, effort: candidate.effort, row,
      stakesFit: tier === "top" && !!(stakes && row && rungFit(row, stakes, role)),
      unsupported: !!(modality && row?.modalities && !row.modalities.includes(modality)),
      late: !!row?.lateFor?.includes(role),
      wildcard: fit?.role === "*",
      preferred: !!(row?.preferredFor?.includes(role) || row?.preferredFor?.includes(tier)),
    });
  }
  if (eligible.length > 1) {
    for (const c of eligible) c.cost = spillCost(c.row ?? { id: c.model }, now, lookup);
    eligible.sort((a, b) => Number(a.unsupported) - Number(b.unsupported)
      || Number(b.stakesFit) - Number(a.stakesFit)
      || Number(a.late) - Number(b.late)
      || a.cost - b.cost
      || Number(a.wildcard) - Number(b.wildcard)
      || Number(b.preferred) - Number(a.preferred));
  }
  return eligible;
}

export function isTemporaryExclusion(reason) {
  return reason === "reserved" || reason === "canary-in-flight";
}

export function spillRefusal(role, exclusions, reason = "all-capped") {
  return Object.assign(new Error(`No eligible pool for ${role}: ${JSON.stringify(exclusions)}`),
    { spawnRefused: true, code: "NO_ELIGIBLE_POOL", reason, role, exclusions });
}

// Candidates are already scoped to the requested role, tier and independent
// families. Keep chain order without pressure. On spill, a missing reading
// gets a bounded probe after measured headroom, never a fictitious margin.
export function rankSpill(candidates, { role, slots, modality, force = false, now = Date.now(), lookup, unknownSet, exclusions = {} } = {}) {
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
    const invalidMargin = c.margin != null && !Number.isFinite(c.margin);
    const noHeadroom = invalidMargin || (known && (!Number.isFinite(margin) || margin <= 0));
    const reason = c.exclude || quota.reason || (quota.overQuota && "capped")
      || (modality && row?.modalities && !row.modalities.includes(modality) && "modality")
      || slot?.blocked || (noHeadroom && "reserved");
    if (reason) {
      exclusions[pool] = reason;
      pressure = true;
      continue;
    }
    if (soft) pressure = true;
    eligible.push({ candidate: c, margin, soft: !!soft, known, unread: !!unknownSet?.has(pool), last: !!row?.spillLast, late: !!c.late, row });
  }
  // A healthy source stays first even if an unrelated tail pool is capped.
  if (pressure && (force || eligible[0]?.candidate !== candidates[0] || eligible[0]?.soft || !eligible[0]?.known)) {
    // Compare prices only within fully priced ties. Otherwise preserve the
    // original chain for that tie (a flat subscription has no list price).
    const unpriced = new Set();
    for (const e of eligible) {
      e.cost = spillCost(e.row ?? { id: e.candidate.model }, now, lookup);
      e.tie = [e.late, e.last, !!e.soft, e.margin].join("/");
      if (!Number.isFinite(e.cost)) unpriced.add(e.tie);
    }
    eligible.sort((a, b) =>
      Number(a.late) - Number(b.late)
      || (Number(a.last) - Number(b.last))
      || Number(a.soft) - Number(b.soft)
      || Number(b.known) - Number(a.known)
      || Number(a.unread) - Number(b.unread)
      || (b.margin - a.margin)
      || (a.known && !unpriced.has(a.tie) ? a.cost - b.cost : 0));
  }
  const pick = eligible[0]?.candidate;
  return { pick, source: candidates[0]?.pool, exclusions, chosen: pick?.pool, model: pick?.model };
}
