// Routing by stakes (docs/PLAN_ROUTING_BY_STAKES.md): a spawn's `stakes` label picks a model + effort
// from a per-provider ladder, keyed by the provider the spawn ends up on AFTER the existing failover.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { automaticRung, capBlocksModel, customTierLadder, modelRowByKey, rungModels, PROVIDERS, TIERS, isExplicitOnlyModel, isNeonModel, isRegionGated, providerUsesThinkingSuffixes, registryRow, splitThinkingSuffix, DEFAULT_STAKES_LADDER, DEFAULT_TIER_LADDER } from "./provider-registry.mjs";
import { roleRungs } from "./headroom-spill.mjs";
import { availableSpawnModel, normalizeProviderFamily } from "./provider-failover.mjs";
import { migrateModelId } from "./model-ids.mjs";

import { STAKES_VALUES } from "./risk-classifier.mjs";
export { STAKES_VALUES };

export { DEFAULT_STAKES_LADDER, DEFAULT_TIER_LADDER };
export { reviewModelRequiresTierA } from "./provider-registry.mjs";

export function stakesLadderPath() {
  const base = process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
  return join(base, "stakes-ladder.json");
}

export function normalizeStakes(raw) {
  const s = String(raw ?? "").trim();
  return STAKES_VALUES.includes(s) ? s : "normal";
}

/** Defaults with per-provider/per-stakes rungs from ~/.vibesquad/stakes-ladder.json merged on top. Bad file = defaults. */
export function loadStakesLadder(file = stakesLadderPath()) {
  const out = {};
  for (const [fam, rungs] of Object.entries(DEFAULT_STAKES_LADDER)) out[fam] = { ...rungs };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return out;
  }
  const src = raw && typeof raw === "object" && raw.ladder && typeof raw.ladder === "object" ? raw.ladder : raw;
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [prov, rungs] of Object.entries(src)) {
    const fam = normalizeProviderFamily(prov);
    if (!fam || !rungs || typeof rungs !== "object") continue;
    for (const [stakes, rung] of Object.entries(rungs)) {
      if (!STAKES_VALUES.includes(stakes) || stakes === "normal" || !rung || typeof rung !== "object") continue;
      const clean = cleanRung(rung);
      if (!clean) continue;
      out[fam] = { ...(out[fam] ?? {}), [stakes]: clean };
    }
  }
  return out;
}

/**
 * Effort to launch for an explicit non-Neon Gemini lead model pin when no caller effort was passed.
 * Suffix-encoded pins keep their suffix effort; bare pins override unset or Neon's "high" default to
 * coordinator.effort ("medium") while preserving an explicitly saved lower profile effort (low/medium).
 */
export function nonNeonLeadPinEffort(provider, pinnedModel, { role, review, profileEffort } = {}) {
  const model = String(pinnedModel ?? "").trim();
  if (!model || review || role !== "lead") return undefined;
  const family = normalizeProviderFamily(provider);
  const geminiProvider = modelRowByKey("GEMINI_TOP_MODEL").provider;
  if (family !== geminiProvider || isNeonModel(model)) return undefined;
  if (PROVIDERS[family]?.coordinator?.roleEfforts?.lead !== "high") return undefined;
  const suffixEffort = providerUsesThinkingSuffixes(family) ? splitThinkingSuffix(model).effort : null;
  if (suffixEffort) return suffixEffort;
  const savedEffort = String(profileEffort ?? "").trim();
  if (savedEffort && savedEffort !== "high") return undefined;
  return PROVIDERS[family]?.coordinator?.effort ?? "medium";
}

/**
 * @param provider  provider the spawn ends up on (after failover)
 * @param profile   matched profile ({model, thinkingOptionId}) or null
 * @param stakes    raw stakes label; missing/unknown = normal
 * @param explicit  caller-passed fields that must be kept: true (both) or {model, effort} booleans; merged per field
 * @returns {{stakes, model, effort, reason: "ladder"|"explicit"|"explicit+ladder"|"default", apply: boolean}}
 *   apply = the ladder rewrites the spawn. On apply, model/effort are the rung's values for the fields the caller did not
 *   pass (undefined = leave that field alone, e.g. a rung without a model); otherwise they are the profile's.
 */
export function resolveStakesRoute(provider, profile, stakes, explicit, opts = {}) {
  const s = normalizeStakes(stakes);
  const base = { stakes: s, model: profile?.model || undefined, effort: profile?.thinkingOptionId || undefined };
  const keep = explicit === true ? { model: true, effort: true } : { model: Boolean(explicit?.model), effort: Boolean(explicit?.effort) };
  if (keep.model && keep.effort) return { ...base, reason: "explicit", apply: false };
  const family = normalizeProviderFamily(provider);
  const geminiProvider = modelRowByKey("GEMINI_TOP_MODEL").provider;
  const scopedRole = opts.review ? "review" : (opts.role ?? profile?.role) === "lead" ? "lead" : null;
  const pinnedModel = keep.model ? String(opts.pinnedModel ?? (typeof explicit?.model === "string" ? explicit.model : "")).trim() : "";
  const pinnedLeadEffort = keep.effort
    ? undefined
    : nonNeonLeadPinEffort(family, pinnedModel, {
        role: scopedRole,
        review: opts.review,
        profileEffort: profile?.thinkingOptionId,
      });
  const profileEffort = String(profile?.thinkingOptionId ?? "").trim();
  const keepProfileLeadEffort = Boolean(
    scopedRole === "lead" &&
    family === geminiProvider &&
    profileEffort &&
    !pinnedLeadEffort &&
    (!profile?.provider || normalizeProviderFamily(profile.provider) === family),
  );
  // idea-3109 r13 H2: a Lead never takes the mechanical (cheap) rung; it keeps its profile model like normal stakes.
  const leadMechanical = s === "mechanical" && !opts.review && (opts.role ?? profile?.role) === "lead";
  if (s === "normal" || leadMechanical) {
    const resolvedNormalModel = (pinnedModel || undefined) ?? profile?.model;
    const neonLeadDefaultEffort =
      !keep.effort &&
      !keepProfileLeadEffort &&
      scopedRole === "lead" &&
      family === geminiProvider &&
      PROVIDERS[family]?.coordinator?.roleEfforts?.lead === "high" &&
      isNeonModel(resolvedNormalModel) &&
      !(providerUsesThinkingSuffixes(family) && splitThinkingSuffix(resolvedNormalModel).effort)
        ? "high"
        : undefined;
    const defaultLeadEffort = pinnedLeadEffort ?? neonLeadDefaultEffort;
    if (defaultLeadEffort) {
      return {
        stakes: s,
        model: undefined,
        effort: defaultLeadEffort,
        reason: keep.model || keep.effort ? "explicit+ladder" : "ladder",
        apply: true,
      };
    }
    return { ...base, reason: keep.model || keep.effort ? "explicit" : "default", apply: false };
  }
  const ladder = opts.ladder ?? loadStakesLadder();
  let rung = ladder[family]?.[s];
  // idea-3050: legacy Gemini lead/pre-check profiles use their registry-pinned role rungs at Tier A / mechanical unless overridden by a custom stakes ladder.
  if (family === geminiProvider && rung?.model === DEFAULT_STAKES_LADDER[family]?.[s]?.model) {
    const models = PROVIDERS[family]?.models ?? [];
    if (profile?.role === "lead" && stakesTier(s) === "top") {
      const leadRow = models.find((m) => m.status === "active" && m.bestRoles?.some((b) => b.role === "lead" && b.stakes === "top"));
      if (leadRow) {
        const fit = leadRow.bestRoles.find((b) => b.role === "lead" && b.stakes === "top");
        rung = { model: leadRow.routeId ?? leadRow.id, effort: fit?.thinking ?? "medium" };
      }
    } else if (stakesTier(s) === "cheap") {
      const precheckRow = models.find((m) => m.status === "active" && m.preferredFor?.includes("pre-check"));
      const precheckId = precheckRow?.routeId ?? precheckRow?.id;
      if (precheckId && profile?.model === precheckId) {
        const fit = precheckRow.bestRoles?.find((b) => b.stakes === "cheap" || b.stakes === "mechanical");
        rung = { model: precheckId, effort: fit?.thinking ?? "low" };
      }
    }
  }
  let ineligible = false;
  if (scopedRole && stakesTier(s) === "top") {
    const eligible = (candidate) => candidate?.model && automaticRung(family, "top", scopedRole, candidate.model);
    // 12-22 owner Lead 5.6 default: for a Lead request with no owner marker / trusted pin (opts.leadDefault, set by the spawn
    // hook), the BUILT-IN Tier A rung (never one from stakes-ladder.json, whatever it pins) yields to the Lead role rung head
    // (Opus 5.6 while it is active and advertised, else Opus 5.5). Every other request keeps the base rung.
    if (scopedRole === "lead" && opts.leadDefault === true && rung?.model && rung === DEFAULT_STAKES_LADDER[family]?.[s]) {
      const head = roleRungs(family, "top", "lead", DEFAULT_TIER_LADDER[family]?.top, {
        stakes: s, ...(opts.routingModes ? { routingModes: opts.routingModes } : {}),
        selectModel: (m, e) => (opts.caps?.some(c => capBlocksModel(c, m, family)) || availableSpawnModel(family, m, e) === null ? null : m),
      })[0];
      if (head?.model && head.model !== rung.model) rung = { ...rung, model: head.model };
    }
    // Preserve profile-only routes and effort-only overrides unless the legacy model is ineligible.
    const legacyRung = rung?.model ? rung : DEFAULT_STAKES_LADDER[family]?.[s];
    if (legacyRung?.model && !eligible(legacyRung)) {
      const roleRung = roleRungs(family, "top", scopedRole, DEFAULT_TIER_LADDER[family]?.top, {
        stakes: s,
        ...(opts.routingModes ? { routingModes: opts.routingModes } : {}),
      })[0];
      if (!roleRung) {
        ineligible = true;
        rung = undefined;
      } else {
        rung = !rung?.model && rung?.effort ? { ...roleRung, effort: rung.effort } : roleRung;
      }
    }
  }
  const model = keep.model || isRegionGated(rung?.model) ? undefined : rung?.model || undefined;
  // medium-all r2 H2 (owner 12-19): legacy writer and coordinator names (Lead, Brainstorm, Implement - Sonnet...) at tierA
  // drop a /high rung to medium, like their role names (role-route.mjs launchEffort caps any top /high rung, shipped or
  // from stakes-ladder.json); Review/UX Review names and Gemini Neon leads keep high when no saved profile effort is set.
  // An explicit caller effort (keep.effort) or a saved lead profile effort (thinkingOptionId) still wins.
  const resolvedModel = model ?? (pinnedModel || undefined) ?? profile?.model;
  const roleDefaultHigh = Boolean(
    scopedRole &&
    PROVIDERS[family]?.coordinator?.roleEfforts?.[scopedRole] === "high" &&
    (family !== geminiProvider || isNeonModel(resolvedModel)),
  );
  const topHigh = !opts.review && !roleDefaultHigh && stakesTier(s) === "top" && rung?.effort === "high";
  const effort = keep.effort || keepProfileLeadEffort ? undefined : pinnedLeadEffort ?? (topHigh ? "medium" : rung?.effort || undefined);
  if (!model && !effort) return { ...base, reason: keep.model || keep.effort ? "explicit" : "default", apply: false, ...(ineligible ? { ineligible: true } : {}) };
  return { stakes: s, model, effort, reason: keep.model || keep.effort ? "explicit+ladder" : "ladder", apply: true };
}

// ---------------------------------------------------------------------------------------------------------------------
// Tier ladder (docs/PLAN_PROFILES_ROLE_ONLY.md P5a): provider -> tier -> {model, effort}. Stakes pick a tier
// (tierA-* -> top, mechanical -> cheap, normal -> the role's default tier, see server/role-route.mjs). Same override
// file as above; its old per-stakes keys are read onto top/cheap. The per-stakes view above (DEFAULT_STAKES_LADDER,
// loadStakesLadder, resolveStakesRoute) stays as-is for the live spawn hook until P5c switches it to resolveRoute.
// Override rungs naming explicit-only models are dropped.

export { TIERS } from "./provider-registry.mjs";

/** Old per-stakes override keys -> tier, in apply order (later wins): tierA-security beats tierA-invariant on top. */
const LEGACY_STAKES_TIER_KEYS = [
  ["mechanical", "cheap"],
  ["tierA-invariant", "top"],
  ["tierA-security", "top"],
];


/** Provider family for routing: provider-failover's families plus deepseek ids/keys -> opencode. "" when blank. */
export function routeProviderFamily(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  for (const [provider, entry] of Object.entries(PROVIDERS)) {
    if (entry.capAliases?.some(a => s === a || s.startsWith(a + "/") || s.startsWith(a + "-"))) return provider;
  }
  // A normalized pool (including effort-suffixed ids) wins over a model
  // lookup, which can strip the suffix and find the direct runner instead.
  const normalized = normalizeProviderFamily(s);
  if (PROVIDERS[normalized]?.capPool) return PROVIDERS[normalized].capPool;
  if (normalized !== s) return normalized;
  // A registered bare model may have no provider prefix (e.g. a GPT id).
  const row = registryRow(s);
  return row && row.provider === row.pool ? row.pool : normalized;
}

/** The tier stakes force, or null when the role's default tier applies (normal / missing / unknown). */
// Parity with src/roleSpawn.ts tierFor pinned by test/walk-mapping-parity.test.mjs.
export function stakesTier(stakes) {
  const s = normalizeStakes(stakes);
  if (s === "tierA-security" || s === "tierA-invariant") return "top";
  if (s === "mechanical") return "cheap";
  return null;
}

export function cleanRung(rung) {
  if (!rung || typeof rung !== "object" || Array.isArray(rung)) return null;
  const clean = {};
  if (typeof rung.model === "string" && rung.model.trim()) clean.model = migrateModelId(rung.model.trim());
  if (typeof rung.effort === "string" && rung.effort.trim()) clean.effort = rung.effort.trim();
  const row = registryRow(clean.model);
  if (row && (isRegionGated(row) || row.status !== "active")) return null;
  if (isExplicitOnlyModel(clean.model)) return null;
  return clean;
}

/**
 * Defaults with ~/.vibesquad/stakes-ladder.json merged on top, field by field (an override rung's model/effort replace
 * the default's; fields it omits keep the default). Tier keys (top/mid/cheap) win over old per-stakes keys for the same
 * tier. Unknown providers in the file get their own rungs. Read-only: never rewrites the file. Bad file = defaults.
 */
export function loadTierLadder(file = stakesLadderPath()) {
  const out = {};
  for (const [fam, rungs] of Object.entries({ ...DEFAULT_TIER_LADDER, ...customTierLadder() })) {
    out[fam] = {};
    for (const [tier, rung] of Object.entries(rungs)) out[fam][tier] = { ...rung };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return out;
  }
  const src = raw && typeof raw === "object" && raw.ladder && typeof raw.ladder === "object" ? raw.ladder : raw;
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [prov, rungs] of Object.entries(src)) {
    const fam = routeProviderFamily(prov);
    if (!fam || !rungs || typeof rungs !== "object" || Array.isArray(rungs)) continue;
    const merged = {};
    for (const [stakesKey, tier] of LEGACY_STAKES_TIER_KEYS) {
      const clean = cleanRung(rungs[stakesKey]);
      if (clean) merged[tier] = { ...(merged[tier] ?? {}), ...clean };
    }
    for (const tier of TIERS) {
      const clean = cleanRung(rungs[tier]);
      if (clean) merged[tier] = { ...(merged[tier] ?? {}), ...clean };
    }
    if (!Object.keys(merged).length) continue;
    out[fam] = out[fam] ?? {};
    for (const [tier, rung] of Object.entries(merged)) {
      const head = out[fam][tier];
      // A stored model pins this rung. Preserve that candidate's own effort
      // and metadata. Effort-only edits apply to every candidate.
      if (rung.model) {
        const candidates = rungModels(head);
        const selected = candidates.find(r => r.model === rung.model);
        const slot = { ...(selected ?? (head?.effort ? { effort: head.effort } : {})), ...rung };
        // Keep the custom catalog for explicit-pin validation in the browser.
        // Only the pinned model remains available for automatic selection.
        if (head?.customRow && head.alternatives) slot.customRows = candidates.map(r => r.customRow);
        delete slot.alternatives;
        out[fam][tier] = slot;
      } else {
        const slot = { ...head, ...rung };
        if (slot.alternatives && rung.effort) slot.alternatives = slot.alternatives.map(r => ({ ...r, effort: rung.effort }));
        out[fam][tier] = slot;
      }
    }
  }
  return out;
}
