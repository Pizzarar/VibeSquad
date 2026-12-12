import { automaticCoordinator, COORDINATOR_PROFILES, COORDINATOR_PROVIDERS, orderedCoordinatorProviders } from "../server/coordinator-profiles.mjs";
import type { ProfilesState } from "./profiles";

// Keep one choice per provider, preferring an explicitly saved custom profile on that provider.
// Reconcile on every render so a late profiles response can invalidate a saved or initial choice.
export function coordinatorChoices(
  { profiles, providers = COORDINATOR_PROVIDERS }: Pick<ProfilesState, "profiles" | "providers">,
  role: "lead" | "brainstorm",
  preferred = "",
) {
  const choices = orderedCoordinatorProviders(role, providers).flatMap(provider => {
    const { id, disabled, label, status } = provider;
    if (status !== "active" && status !== "trial") return [];
    const matches = profiles.filter(p => p.role === role && p.provider === id);
    const builtin = COORDINATOR_PROFILES.find(p => p.role === role && p.provider === id);
    const profile = matches.find(p => p.name === preferred) ?? matches.find(p => p.name === builtin?.name) ?? matches[0];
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
