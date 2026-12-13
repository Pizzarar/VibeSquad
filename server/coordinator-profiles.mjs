// Browser-safe defaults shared by the offline picker, profiles API and failover bootstrap.
import { PROVIDERS, MODEL_FAMILIES, ROUTE_POOLS, ROLE_PROVIDER_CHAINS, poolOfKey } from "./provider-registry.mjs";
import { andList, planningDocsReviewText } from "./review-rule.mjs";

export const OPUS_COORDINATOR_LANES = Object.freeze(["vibesquad", "bug-chaser", "release-desk"]);

export function isOpusCoordinatorLane(lane) {
  return OPUS_COORDINATOR_LANES.includes(String(lane ?? "").trim().toLowerCase());
}

export function defaultClaudeCoordinatorProfile(role, lane) {
  const name = role === "lead" ? "Lead" : "Brainstorm";
  return `${name} - ${isOpusCoordinatorLane(lane) ? "Claude" : "Sonnet"}`;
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

// Preserve stored profile identities and adapter settings across registry updates.
const legacyIds = {
  claude: { lead: "agent_profile_mut29zs5_43hj7ob2leq", brainstorm: "agent_profile_mvtxojgu_d9xphn5qczt" },
  "antigravity-cli": { lead: "agent_profile_mvvfgdj7_7n0kl0cefr6", brainstorm: "agent_profile_mvvfejr0_bsr00nolmzo" },
};

export function coordinatorProviders(registry = PROVIDERS) {
  return Object.entries(registry).flatMap(([id, provider]) => {
    const active = provider.models.filter(m => m.status === "active");
    const model = active.find(m => m.family === provider.family && m.bestRoles?.some(r => r.stakes === "top"))
      ?? active[0] ?? provider.models.find(m => m.status === "trial");
    if (!model) return [];
    const label = coordinatorLabel(id, registry);
    // Codex negotiates its model from the live session. The catalog may differ by login.
    return [{ id, label, status: model.status, model: id === "codex" ? "" : model.id, disabled: false }];
  });
}

/** The provider's name in coordinator profile names ("Lead - Gemini"): antigravity-cli shows its model family. */
export function coordinatorLabel(id, registry = PROVIDERS) {
  const provider = registry[id];
  if (!provider) return id;
  return id === "antigravity-cli" ? MODEL_FAMILIES[provider.family]?.label ?? provider.label : provider.label;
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

export const COORDINATOR_PROFILES = ["lead", "brainstorm"].flatMap(role => {
  const profiles = orderedCoordinatorProviders(role).map(({ id: provider, label, model }) => ({
    id: legacyIds[provider]?.[role] ?? `agent_profile_${role}_${provider}`,
    name: `${role === "lead" ? "Lead" : "Brainstorm"} - ${label}`,
    role, provider, model,
    icon: role === "lead" ? "brain" : "flask",
    color: provider === "claude" ? "orange" : "emerald",
    modeId: PROVIDERS[provider].modes[0][0],
    ...(provider === "opencode" && { modeId: "build", thinkingOptionId: "high" }),
    ...(provider === "claude" && { modeId: "auto", thinkingOptionId: "medium" }),
    ...(provider === "antigravity-cli" && {
      modeId: "accept-edits", thinkingOptionId: "medium",
      featureValues: { ...PROVIDERS[provider].featureValues, shareMcp: "on" },
    }),
  }));
  const opus = profiles.find(p => p.provider === "claude");
  return [...profiles, {
    ...opus,
    id: `agent_profile_${role}_claude_sonnet`,
    name: defaultClaudeCoordinatorProfile(role),
    model: "claude-sonnet-5-5",
  }];
});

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
  if (pool?.modelPrefix) return `${PROVIDERS[pool.runner].label} Go`;
  return MODEL_FAMILIES[pool?.family || key]?.label;
}
