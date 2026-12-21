import { automaticCoordinator, COORDINATOR_PROFILES, currentShippedLeadModel, COORDINATOR_PROVIDERS, inheritedCoordinatorProfile, orderedCoordinatorProviders, ownerCoordinatorChoice } from "../server/coordinator-profiles.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { providerOfRouteName } from "../server/provider-registry.mjs";
import type { ProfilesState } from "./profiles.ts";

// Keep one choice per provider, preferring an explicitly saved custom profile on that provider.
// Reconcile on every render so a late profiles response can invalidate a saved or initial choice.
export function coordinatorChoices(
  { profiles, providers = COORDINATOR_PROVIDERS }: Pick<ProfilesState, "profiles" | "providers">,
  role: "lead" | "brainstorm",
  preferred = "",
  lane?: string,
) {
  const choices = orderedCoordinatorProviders(role, providers).flatMap(provider => {
    const { id, disabled, label, status } = provider;
    if (status !== "active" && status !== "trial") return [];
    const matches = profiles.filter(p => p.role === role && p.provider === id);
    const builtin = COORDINATOR_PROFILES.find(p => p.role === role && p.provider === id);
    const defaultName = lane !== undefined && builtin ? inheritedCoordinatorProfile(role, lane, builtin.name) : builtin?.name;
    const profile = matches.find(p => p.name === preferred) ?? matches.find(p => p.name === defaultName) ?? matches.find(p => p.name === builtin?.name) ?? matches[0];
    const title = disabled ? `${label} is turned off. Turn it back on in Settings.` : undefined;
    return profile ? [{ name: profile.name, label, status, disabled, title, profile, automatic: automaticCoordinator(role, provider) }] : [];
  });
  const enabled = choices.filter(p => !p.disabled);
  const selected = enabled.find(p => p.name === preferred) ?? enabled.find(p => p.automatic);
  return { choices, selected, selectedProfile: selected?.name ?? "" };
}

// Add Buddy stores a profile name, so keep every custom profile even on a shared provider.
export function buddyProfileOptions(state: Pick<ProfilesState, "profiles" | "providers">, preferred: string) {
  const disabled = new Set(state.providers?.filter(p => p.disabled).map(p => p.id));
  const options = state.profiles.filter(p => p.role === "brainstorm");
  const fallback = coordinatorChoices(state, "brainstorm").selected?.profile;
  const selected = options.find(p => p.name === preferred && !disabled.has(p.provider)) ?? fallback;
  // Only the built-in default represents the role. Custom and manual picks use their own spawn settings.
  const viaRole = !!selected && selected === fallback && COORDINATOR_PROFILES.some(p =>
    p.role === "brainstorm" && p.name === selected.name && p.provider === selected.provider);
  return { options, disabled, selected, viaRole };
}

/** Switchers offer active destinations, in the registry's role order. */
export function coordinatorSwitchChoices(
  state: Pick<ProfilesState, "profiles" | "providers">,
  role: "lead" | "brainstorm",
  lane: string,
  preferred = "",
) {
  return coordinatorChoices(state, role, preferred, lane).choices
    .filter(choice => choice.status === "active" && !choice.disabled);
}

/** Include unavailable rows so the picker can explain why they cannot be selected. */
export function coordinatorProviderRows(
  state: Pick<ProfilesState, "profiles" | "providers">,
  role: "lead" | "brainstorm",
  lane: string,
  preferred = "",
) {
  const { choices } = coordinatorChoices(state, role, preferred, lane);
  return orderedCoordinatorProviders(role, state.providers).map(({ id, label, disabled, status }) => ({
    provider: id,
    label,
    reason: disabled ? "Turned off in Settings"
      : status !== "active" ? "Unavailable for switching"
      : !choices.some(choice => choice.profile.provider === id) ? "No profile for this role"
      : undefined,
  }));
}

export function selectCoordinator(
  choices: ReturnType<typeof coordinatorSwitchChoices>,
  preferred?: string,
  provider?: string,
) {
  return choices.find(choice => choice.name === preferred)
    ?? choices.find(choice => choice.profile.provider === provider)
    ?? choices.find(choice => choice.automatic)
    ?? choices[0];
}

/** idea-3109 r17 H3: the profile a Lead successor (dialog, Resume Overlord) prefers: the predecessor's owner choice (or the
 * one an automatic pick stood in for), "" = the default chain. */
export function successorPreferredProfile(lane: string, labels: Record<string, string | undefined> | undefined): string {
  const saved = ownerCoordinatorChoice(labels);
  return saved ? inheritedCoordinatorProfile("lead", lane, saved) : "";
}

/** idea-3109 r17 H3: the ONE successor pick shared by the Lead successor dialog (HandoffModal) and Resume / Start Overlord
 * (skyZonesLogic overlordProfile): the preferred profile when available, else the default Lead chain (Opus -> Sol -> Neon).
 * The predecessor's provider (often a fallback) never steers it. */
export function successorCoordinatorChoice(state: Pick<ProfilesState, "profiles" | "providers">, lane: string, preferred?: string) {
  const choices = coordinatorSwitchChoices(state, "lead", lane, preferred ?? "");
  const picked = selectCoordinator(choices, preferred || undefined)?.profile;
  // idea-3109 r5 H1: an automatic pick (not the owner's preferred profile) of a legacy shipped Lead model runs the current
  // shipped model with the saved effort kept, whether or not the saved record was ever migrated.
  const owned = !!picked && !!preferred && picked.name.toLowerCase() === preferred.toLowerCase();
  const current = picked && !owned ? currentShippedLeadModel(picked) : "";
  return { choices, picked: picked && current ? { ...picked, model: current } : picked };
}

export function nextProviderChoice<T>(choices: readonly T[], currentProvider: string, providerId: (choice: T) => string): T | undefined {
  const index = choices.findIndex(choice => providerId(choice) === currentProvider);
  const next = choices[(index + 1) % choices.length];
  return next && providerId(next) !== currentProvider ? next : undefined;
}

export function coordinatorProviderId(provider = ""): string {
  const id = provider.trim().toLowerCase().split("/")[0];
  return providerOfRouteName(id) || id;
}
