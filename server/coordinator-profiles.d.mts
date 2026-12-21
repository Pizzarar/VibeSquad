type CoordinatorRole = "lead" | "brainstorm";
export const LEAD_PROFILE_AUTO_LABEL: "vs.profile-auto";
export const LEAD_FAILOVER_FROM_LABEL: "vs.failover-from";
export const OPUS_COORDINATOR_LANES: readonly string[];
export function isOpusCoordinatorLane(lane?: string): boolean;
export function defaultClaudeCoordinatorProfile(role: CoordinatorRole, lane?: string): string;
export function isShippedClaudeCoordinatorProfile(name: string): boolean;
export function coordinatorProfileAlias(name: string, lane?: string): string | undefined;
export function inheritedCoordinatorProfile(role: CoordinatorRole, lane: string | undefined, name: string): string;
export type CoordinatorProvider = { id: string; label: string; status: "active" | "trial"; model: string; disabled: boolean };
export const COORDINATOR_PROVIDERS: CoordinatorProvider[];
export function automaticCoordinator(role: "lead" | "brainstorm", provider: CoordinatorProvider | undefined): boolean;
export function orderedCoordinatorProviders(role: "lead" | "brainstorm", providers?: CoordinatorProvider[]): CoordinatorProvider[];
export const COORDINATOR_PROFILES: {
  id: string; name: string; role: "lead" | "brainstorm"; provider: string; model: string;
  icon: string; color: string; modeId: string; thinkingOptionId?: string; featureValues?: Record<string, unknown>;
}[];
export function coordinatorBody(profile: typeof COORDINATOR_PROFILES[number], lead: string, brainstorm: string): string;
export function registryLabel(key: string, familyFirst?: boolean): string | undefined;
