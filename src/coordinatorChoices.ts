import { COORDINATOR_PROFILES, COORDINATOR_PROVIDERS } from "../server/coordinator-profiles.mjs";
import type { ProfilesState } from "./profiles";

// Keep one choice per provider, preferring an explicitly saved custom profile on that provider.
// Reconcile on every render so a late profiles response can invalidate a saved or initial choice.
export function coordinatorChoices(
  { profiles, providers = COORDINATOR_PROVIDERS }: Pick<ProfilesState, "profiles" | "providers">,
  role: "lead" | "brainstorm",
  preferred = "",
) {
  const choices = providers.flatMap(({ id, disabled, label, status }) => {
    if (status !== "active" && status !== "trial") return [];
    const matches = profiles.filter(p => p.role === role && p.provider === id);
    const builtin = COORDINATOR_PROFILES.find(p => p.role === role && p.provider === id);
    const profile = matches.find(p => p.name === preferred) ?? matches.find(p => p.name === builtin?.name) ?? matches[0];
    return profile ? [{ name: profile.name, label, status, disabled, profile }] : [];
  });
  const enabled = choices.filter(p => !p.disabled);
  const selected = enabled.find(p => p.name === preferred) ?? enabled.find(p => p.status === "active");
  return { choices, selected, selectedProfile: selected?.name ?? "" };
}
