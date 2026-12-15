import type { TeamDirection } from "./teams";

type SpendingLimit = Partial<Record<"maxUsd" | "maxUnits" | "maxTokens" | "maxMinutes", number>>;
type PromiseCap = { laneId: string; proposalId: string; title: string; limit: SpendingLimit; label: string };

export type LeaveProject = {
  id: string;
  name: string;
  direction: Required<Omit<TeamDirection, "priority" | "autonomy" | "releaseFreeze">> & {
    priority: TeamDirection["priority"] | null;
    autonomy: TeamDirection["autonomy"] | null;
    releaseFreeze: TeamDirection["releaseFreeze"] | null;
  };
  spendCap: SpendingLimit | PromiseCap[] | null;
  spendLabel: string;
  spend: Partial<Record<"usd" | "units" | "tokens" | "minutes", number>> | null;
  recordedSpendLabel: string;
  lanes: {
    id: string;
    name: string;
    leads: { id: string; name: string }[];
    plans: { path: string; title: string; blocks: { id: string; title: string; nextGate: string | null }[] }[];
    proposals: {
      id: string;
      title: string;
      authorizationState: "authorized";
      running: boolean;
      held: boolean;
      promise: {
        kind: "explore" | "deliver";
        spendingLimit?: SpendingLimit;
        acceptanceScene?: string;
        completionCondition?: string;
      } | null;
    }[];
  }[];
};

export type LeaveDigest = { projects: LeaveProject[]; studioBudget: string | null };

export async function fetchLeaveDigest({ project, signal }: { project?: string; signal?: AbortSignal } = {}): Promise<LeaveDigest> {
  const qs = project ? "?" + new URLSearchParams({ project }) : "";
  const response = await fetch("/__vibesquad/leave" + qs, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Could not load authorized work.");
  return response.json();
}
