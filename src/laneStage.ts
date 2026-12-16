export type LaneProposalStage = "captured" | "exploring" | "authorized";
export type ProposalBuildAuthState = "authorized" | "stale" | "revoked" | "none";

export type LaneStageSummary = {
  stage: LaneProposalStage;
  authorizationStates: ProposalBuildAuthState[];
  hasAuthorizedPromise?: boolean;
};

export type StudioLaneStages = Record<string, Record<string, LaneStageSummary>>;

export function projectHasAuthorizedWork(lanes: StudioLaneStages[string] | undefined): boolean | undefined {
  if (!lanes) return undefined;
  const summaries = Object.values(lanes);
  if (summaries.some(({ hasAuthorizedPromise }) => hasAuthorizedPromise === true)) return true;
  if (summaries.every(({ hasAuthorizedPromise }) => hasAuthorizedPromise === false)) return false;
  return undefined;
}

const stageLabels = {
  captured: "Captured",
  exploring: "Exploring",
  authorized: "Authorized",
};

export function laneStageBadges(summary: LaneStageSummary) {
  const stageLabel = stageLabels[summary.stage];
  if (!stageLabel || !Array.isArray(summary.authorizationStates)) return [];
  const badges: { kind: LaneProposalStage | "stale" | "revoked" | "stale-revoked"; label: string; description: string }[] = [
    { kind: summary.stage, label: stageLabel, description: `Lane stage: ${stageLabel}` },
  ];
  const stale = summary.authorizationStates.includes("stale");
  const revoked = summary.authorizationStates.includes("revoked");
  if (stale && revoked) {
    badges.push({ kind: "stale-revoked", label: "stale · revoked", description: "Lane authorizations are stale and revoked" });
  } else if (stale) {
    badges.push({ kind: "stale", label: "Authorization stale", description: "Lane authorization stale" });
  } else if (revoked) {
    badges.push({ kind: "revoked", label: "Authorization revoked", description: "Lane authorization revoked" });
  }
  return badges;
}
