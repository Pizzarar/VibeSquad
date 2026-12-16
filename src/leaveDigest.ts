import type { TeamDirection } from "./teams";

type SpendingLimit = Partial<Record<"maxUsd" | "maxUnits" | "maxTokens" | "maxMinutes", number>>;
type PromiseCap = { laneId: string; proposalId: string; title: string; limit: SpendingLimit; label: string };

export type LeaveProject = {
  id: string;
  name: string;
  keepBuilding: boolean | null;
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

export type LeaveDigest = {
  projects: LeaveProject[];
  studioBudget: string | null;
  autonomyLive: boolean;
  quietHours: { start: string; end: string; reason: "disabled" | "expired" | "in-window" | "outside-window" } | null;
};

// Use the current or next occurrence, including both sides of a local DST change.
export function localQuietHours(window: LeaveDigest["quietHours"], now = Date.now()) {
  if (!window) return "Quiet hours unavailable";
  const day = 86_400_000;
  const utc = (clock: string) => {
    const [hours, minutes] = clock.split(":").map(Number);
    return Math.floor(now / day) * day + (hours * 60 + minutes) * 60_000;
  };
  let start = utc(window.start);
  let end = utc(window.end);
  if (end < start) end += day;
  if (now >= end) { start += day; end += day; }
  else if (now < end - day) { start -= day; end -= day; }
  const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  const state = window.reason === "expired" ? " (expired)" : window.reason === "disabled" ? " (off)" : "";
  return "Quiet hours" + state + " · " + clock.format(start) + " – " + clock.format(end);
}

export async function fetchLeaveDigest({ project, signal }: { project?: string; signal?: AbortSignal } = {}): Promise<LeaveDigest> {
  const qs = project ? "?" + new URLSearchParams({ project }) : "";
  const response = await fetch("/__vibesquad/leave" + qs, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Could not load authorized work.");
  return response.json();
}
