import type { LaneProposalStage, ProposalBuildAuthState } from "../server/proposals.mjs";

export type LaneStageSummary = {
  stage: LaneProposalStage;
  authorizationStates: ProposalBuildAuthState[];
};

export type StudioLaneStages = Record<string, Record<string, LaneStageSummary>>;

const stageLabels = {
  captured: "Captured",
  exploring: "Exploring",
  authorized: "Authorized",
};

const authorizationLabels = {
  stale: "Authorization stale",
  revoked: "Authorization revoked",
};

export function laneStageBadges(summary: LaneStageSummary) {
  const stageLabel = stageLabels[summary.stage];
  if (!stageLabel) return [];
  const badges: { kind: LaneProposalStage | keyof typeof authorizationLabels; label: string }[] = [
    { kind: summary.stage, label: stageLabel },
  ];
  for (const kind of ["stale", "revoked"] as const) {
    if (summary.authorizationStates.includes(kind)) badges.push({ kind, label: authorizationLabels[kind] });
  }
  return badges;
}
