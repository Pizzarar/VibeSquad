// Browser-safe defaults shared by the offline picker, profiles API and failover bootstrap.
import { PROVIDERS, MODEL_FAMILIES, ROUTE_POOLS, ROLE_PROVIDER_CHAINS, poolOfKey } from "./provider-registry.mjs";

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
    const label = id === "antigravity-cli" ? MODEL_FAMILIES[provider.family].label : provider.label;
    // Codex negotiates its model from the live session. The catalog may differ by login.
    return [{ id, label, status: model.status, model: id === "codex" ? "" : model.id, disabled: false }];
  });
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
  return orderedCoordinatorProviders(role).map(({ id: provider, label, model }) => ({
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
});

export function coordinatorBody(profile, lead, brainstorm) {
  const body = profile.role === "lead" ? lead : brainstorm;
  if (profile.provider !== "antigravity-cli") return body;
  return body + (profile.role === "lead"
    ? "\nYour planning docs are Gemini-written, so Review with provider=claude reviews them."
    : "\nBrainstorm on Gemini: the failover when Claude is capped, or picked with provider=antigravity-cli. Judge it like any role: first-try results, then fix-after-merge, then fit; $ only breaks ties.");
}

export function registryLabel(key, familyFirst = false) {
  if (familyFirst && MODEL_FAMILIES[key]?.label) return MODEL_FAMILIES[key].label;
  if (PROVIDERS[key]?.label) return PROVIDERS[key].label;
  const pool = ROUTE_POOLS[poolOfKey(key)];
  if (pool?.modelPrefix) return `${PROVIDERS[pool.runner].label} Go`;
  return MODEL_FAMILIES[pool?.family || key]?.label;
}
