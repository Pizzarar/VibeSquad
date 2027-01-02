// Browser-safe defaults shared by the offline picker, profiles API and failover bootstrap.
import { roleRungs } from "./headroom-spill.mjs";
import { DEFAULT_TIER_LADDER, PROVIDERS, MODEL_FAMILIES, ROUTE_POOLS, ROLE_PROVIDER_CHAINS, leadRequestOnlyModel, poolOfKey } from "./provider-registry.mjs";
import { andList, planningDocsReviewText } from "./review-rule.mjs";

/** idea-3109 r15 H4: a Lead whose profile was picked automatically (default chain, providers off), not by the owner.
 * Resume Overlord and Lead successors re-resolve the default chain for it instead of keeping the fallback. */
export const LEAD_PROFILE_AUTO_LABEL = "vs.profile-auto";
/** Same key as server/provider-failover.mjs FAILOVER_FROM_LABEL (browser-safe copy). */
export const LEAD_FAILOVER_FROM_LABEL = "vs.failover-from";

/** idea-3109 r18 H2: positive provenance. The coordinator profile was the owner's explicit choice (or inherits one). */
export const LEAD_PROFILE_OWNER_LABEL = "vs.profile-owner";
/** Explicit saved-model pick (e.g. Opus 5.5) carried as a handoff-only note; spawn admission does not read it. */
export const LEAD_MODEL_PICK_LABEL = "vs.lead-model-pick";

/** idea-3109 r18 H2: a profile the default chain can pick by itself (role names re-resolve by role anyway), so a bare label proves nothing. */
function defaultChainProfileName(name) {
  const n = String(name ?? "").trim().toLowerCase();
  return isShippedClaudeCoordinatorProfile(n) ||
    COORDINATOR_PROFILES.some((p) => p.name.toLowerCase() === n);
}

/** idea-3109 r16 H3 / r18 H2: the profile a coordinator successor (Lead handoff, Resume Overlord) inherits: the owner choice an
 * automatic pick stood in for (vs.failover-from), else the profile when positively marked as the owner's (vs.profile-owner)
 * or when only an explicit pick could have chosen it (a custom profile). A legacy default-chain label with no marker
 * (base automatic Start) and an automatic pick (vs.profile-auto) return "" = re-resolve the default chain.
 * @param {Record<string, string | undefined> | undefined} labels */
export function ownerCoordinatorChoice(labels) {
  const l = labels ?? {};
  const from = String(l[LEAD_FAILOVER_FROM_LABEL] ?? "").trim();
  if (from) return from;
  const profile = String(l.profile ?? "").trim();
  if (!profile || l[LEAD_PROFILE_AUTO_LABEL] === "1") return "";
  return l[LEAD_PROFILE_OWNER_LABEL] === "1" || !defaultChainProfileName(profile) ? profile : "";
}

/** idea-3109 r16 H3 / r18 H2: labels a successor spawn carries: the owner marker when it runs the owner's choice (preferred),
 * else automatic plus the choice it stands in for.
 * @param {string} picked @param {string | undefined} preferred @returns {Record<string, string>} */
export function automaticPickLabels(picked, preferred) {
  const want = String(preferred ?? "").trim();
  if (want && String(picked ?? "").trim().toLowerCase() === want.toLowerCase()) return { [LEAD_PROFILE_OWNER_LABEL]: "1" };
  return { [LEAD_PROFILE_AUTO_LABEL]: "1", ...(want ? { [LEAD_FAILOVER_FROM_LABEL]: want } : {}) };
}

/** idea-3109 r5 H1: models the shipped Lead profiles used to launch (by profile name). A saved copy still on one of them is a
 * legacy shipped record; migration only rewrites an unedited one, so an effort-only edit survives it. */
const LEGACY_LEAD_MODELS = Object.freeze({ "lead - codex": ["gpt-6.3-astra"], "lead - gemini": ["gemini-4-hydrogen-medium"] });

/** idea-3109 r5 H1: the shipped model an AUTOMATIC pick runs for a legacy shipped Lead profile (any effort), else "".
 * The caller keeps the saved effort and every other field; owner picks / custom profiles never call this.
 * @param {{ name?: string, role?: string, provider?: string, model?: string, modeId?: string } | undefined} profile */
export function currentShippedLeadModel(profile) {
  const name = String(profile?.name ?? "").trim().toLowerCase();
  const legacy = LEGACY_LEAD_MODELS[name];
  const model = String(profile?.model ?? "").trim().split("/").pop();
  if (!legacy?.includes(model) || (profile?.role && profile.role !== "lead")) return "";
  const def = COORDINATOR_PROFILES.find((p) => p.role === "lead" && p.name.toLowerCase() === name);
  if (!def || (profile?.provider && profile.provider !== def.provider)) return "";
  if (profile?.modeId && def.modeId && profile.modeId !== def.modeId) return "";
  return def.model === model ? "" : def.model;
}

export const OPUS_COORDINATOR_LANES = Object.freeze(["vibesquad", "bug-chaser", "release-desk"]);

export function isOpusCoordinatorLane(lane) {
  return OPUS_COORDINATOR_LANES.includes(String(lane ?? "").trim().toLowerCase());
}

const profileName = (role, label) => `${role === "lead" ? "Lead" : "Brainstorm"} - ${label}`;
const laneVariantProvider = Object.entries(PROVIDERS).find(([, p]) => p.coordinator?.laneVariant);

export function defaultClaudeCoordinatorProfile(role, lane) {
  const [id, provider] = laneVariantProvider;
  return profileName(role, role === "lead" || isOpusCoordinatorLane(lane) ? coordinatorLabel(id) : provider.coordinator.laneVariant.label);
}

/** Shipped Claude coordinator profiles (both labels, both roles), independent of the current default selection. */
export function isShippedClaudeCoordinatorProfile(name) {
  const [id, provider] = laneVariantProvider;
  const wanted = String(name ?? "").trim().toLowerCase();
  return ["lead", "brainstorm"].some(role =>
    [coordinatorLabel(id), provider.coordinator.laneVariant.label].some(label => profileName(role, label).toLowerCase() === wanted));
}

export function coordinatorProfileAlias(name, lane) {
  const role = name === "Lead" ? "lead" : name === "Brainstorm" || name === "Buddy" ? "brainstorm" : null;
  if (role) {
    const profile = COORDINATOR_PROFILES.find(p => p.role === role && p.provider === ROLE_PROVIDER_CHAINS[role][0]);
    return profile && inheritedCoordinatorProfile(role, lane, profile.name);
  }
  if (name === "RiffBot") return defaultClaudeCoordinatorProfile("brainstorm", "vibesquad");
}

export function inheritedCoordinatorProfile(role, lane, name) {
  return name.toLowerCase() === defaultClaudeCoordinatorProfile(role, "vibesquad").toLowerCase()
    ? defaultClaudeCoordinatorProfile(role, lane)
    : name;
}

// The profiles API and first-run checklist also consume this active/trial catalog.
export function coordinatorProviders(registry = PROVIDERS) {
  return Object.entries(registry).flatMap(([id, provider]) => {
    const active = provider.models.filter(m => m.status === "active");
    const model = active.find(m => m.family === provider.family && m.bestRoles?.some(r => r.stakes === "top"))
      ?? active[0] ?? provider.models.find(m => m.status === "trial");
    if (!model) return [];
    const label = coordinatorLabel(id, registry);
    // Providers that opt into negotiation select their model from the live catalog.
    return [{ id, label, status: model.status, model: provider.coordinator?.negotiateModel ? "" : model.id, disabled: false }];
  });
}

/** The registry's short label for coordinator profiles. */
export function coordinatorLabel(id, registry = PROVIDERS) {
  const provider = registry[id];
  return provider?.routeLabel ?? provider?.label ?? id;
}

export const COORDINATOR_PROVIDERS = coordinatorProviders();

export function automaticCoordinator(role, provider) {
  return provider?.status === "active" && ROLE_PROVIDER_CHAINS[role].includes(provider.id);
}

export function orderedCoordinatorProviders(role, providers = COORDINATOR_PROVIDERS) {
  const chain = ROLE_PROVIDER_CHAINS[role];
  const rank = id => chain.includes(id) ? chain.indexOf(id) : chain.length;
  return [...providers].sort((a, b) => rank(a.id) - rank(b.id));
}

export function coordinatorProfiles(registry = PROVIDERS) {
  // Worker-only adapters reject Lead and Brainstorm even on an explicit trial pick.
  const providers = coordinatorProviders(registry).filter(({ id }) => !registry[id].readOnlyWorker);
  return ["lead", "brainstorm"].flatMap(role => {
    const profiles = orderedCoordinatorProviders(role, providers).map(({ id: provider, label, model }) => {
      const { coordinator = {}, roleMode, roleEffort, modes, featureValues } = registry[provider];
      // Generated aliases and handoffs must use the same top model as a
      // role spawn when several models in one pool can coordinate.
      // 12-22 owner Lead 5.6 default: the pack row (and the profiles.json row seeded from it) keeps the pre-5.6 model; only a
      // Lead request takes Opus 5.6, at spawn time (lead-handoff currentLeadModel), so a worker or Buddy naming it is unchanged.
      const top = registry === PROVIDERS && !coordinator.negotiateModel
        ? roleRungs(provider, "top", role, DEFAULT_TIER_LADDER[provider]?.top, { selectModel: (m) => (leadRequestOnlyModel(m) ? null : m) })[0] : null;
      const effort = coordinator.roleEfforts?.[role] ?? coordinator.effort ?? roleEffort;
      return {
        id: coordinator.ids?.[role] ?? `agent_profile_${role}_${provider}`,
        name: profileName(role, label),
        role, provider, model: top?.model ?? model,
        icon: role === "lead" ? "brain" : "flask",
        color: coordinator.color ?? "emerald",
        modeId: roleMode ?? modes[0][0],
        ...(effort && { thinkingOptionId: effort }),
        ...(coordinator.featureValues && { featureValues: { ...featureValues, ...coordinator.featureValues } }),
      };
    });
    const variants = profiles.flatMap(profile => {
      const provider = registry[profile.provider];
      const variant = provider.coordinator?.laneVariant;
      if (!variant) return [];
      const model = provider.models.find(m => m.status === "active" && m.family === provider.family
        && m.bestRoles?.some(r => r.stakes === variant.stakes));
      return model ? [{
        ...profile,
        id: `agent_profile_${role}_${variant.idSuffix}`,
        name: profileName(role, variant.label),
        model: model.id,
      }] : [];
    });
    return [...profiles, ...variants];
  });
}

export const COORDINATOR_PROFILES = coordinatorProfiles();

// U4 (@mod PLAN_AGNOSTIC_FIX_1212): the per-provider tail is derived from the registry for every provider, no per-family case.
// Lead: who reviews its planning docs (server/review-rule.mjs, the rule the server routes Review by).
// Brainstorm: where it sits on the Brainstorm chain (ROLE_PROVIDER_CHAINS.brainstorm); the chain head gets no tail.
export function coordinatorBody(profile, lead, brainstorm) {
  if (profile.role === "lead") {
    const docs = planningDocsReviewText(PROVIDERS[profile.provider]?.family ?? "");
    return docs ? `${lead}\n${docs}` : lead;
  }
  const chain = ROLE_PROVIDER_CHAINS.brainstorm;
  const i = chain.indexOf(profile.provider);
  if (i === 0) return brainstorm;
  const name = coordinatorLabel(profile.provider);
  const before = chain.slice(0, Math.max(i, 0)).map((id) => coordinatorLabel(id));
  const where = i > 0
    ? `the failover when ${andList(before)} ${before.length > 1 ? "are" : "is"} capped, or picked with provider=${profile.provider}`
    : `not on the automatic Brainstorm chain; runs only when picked with provider=${profile.provider}`;
  return `${brainstorm}\nBrainstorm on ${name}: ${where}. Judge it like any role: first-try results, then fix-after-merge, then fit; $ only breaks ties.`;
}

export function registryLabel(key, familyFirst = false) {
  if (familyFirst && MODEL_FAMILIES[key]?.label) return MODEL_FAMILIES[key].label;
  if (PROVIDERS[key]?.label) return PROVIDERS[key].label;
  const pool = ROUTE_POOLS[poolOfKey(key)];
  if (pool?.modelPrefix) return pool.label;
  return MODEL_FAMILIES[pool?.family || key]?.label;
}
