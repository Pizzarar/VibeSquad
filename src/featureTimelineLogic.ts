// Feature Timeline data (idea-3140, idea-3420): the owner sees features and their state, not lanes.
// Pure. No UI, no fetch. Contract shared with Desk164 (UI). Do not change without telling it.
import type { WorkState } from "./quietFold.ts";
import type { SchedulerStatus } from "./shellV2Logic.ts";
import type { WaitingRow } from "./proposalsWaiting.ts";
import type { TeamView } from "./teams.ts";

export type FeatureRow = {
  key: string; name: string;
  nameSource: "work" | "promise" | "proposal" | "unit" | "job" | "lane";
  state: WorkState;
  next: string | null;
  reason: string | null; reasonCode: string | null;
  ask: { id: string | null; text: string } | null;
  tool: { name: string; since: number } | null;
  agentIds: string[]; laneIds: string[];
  dismissAgent: { id: string; reason: string } | null;
};
export type ComingRow = { key: string; name: string; source: "promise" | "work" | "proposal" | "laneNext"; state: string; awaitingOwnerOk: boolean; laneId: string };
export type FeatureTimeline = {
  known: boolean;
  shown: FeatureRow[]; quiet: FeatureRow[]; coming: ComingRow[];
  counts: { now: number | null; needsYou: number | null; coming: number | null; done: number | null };
};
export type FeatureTimelineInput = {
  status: SchedulerStatus | null;
  projectId: string;
  pending: readonly WaitingRow[];
  views: readonly TeamView[];
  now: number;
};

/** STUB: real logic lands next; returns an unknown, empty timeline. */
export function buildFeatureTimeline(_input: FeatureTimelineInput): FeatureTimeline {
  return { known: false, shown: [], quiet: [], coming: [], counts: { now: null, needsYou: null, coming: null, done: null } };
}
