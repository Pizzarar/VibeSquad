// Client fetch helper for the full blocked/on-hold list of one lane (past the LANE_BLOCKED_CAP feed slice).
import type { SchedulerLaneBlockedUnit } from "./shellV2Logic.ts";

export const LANE_BLOCKED_PATH = "/__vibesquad/scheduler/lane-blocked";

export type FullLaneBlockedResult = {
  units: SchedulerLaneBlockedUnit[];
  total: number;
};

export async function fetchFullLaneBlocked(projectId: string, laneId: string): Promise<FullLaneBlockedResult> {
  const url = `${LANE_BLOCKED_PATH}?project=${encodeURIComponent(projectId)}&lane=${encodeURIComponent(laneId)}`;
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`Couldn't load the full list (HTTP ${res.status})`);
  const body = await res.json() as { units?: unknown; total?: unknown } | null;
  if (!body || !Array.isArray(body.units)) throw new Error("Unexpected response while loading full list");
  const units: SchedulerLaneBlockedUnit[] = [];
  for (const raw of body.units as Record<string, unknown>[]) {
    if (!raw || typeof raw.id !== "string" || !raw.id || typeof raw.goal !== "string") continue;
    const feature = typeof raw.feature === "string" ? raw.feature.trim() : "";
    units.push({
      id: raw.id,
      goal: raw.goal,
      reason: typeof raw.reason === "string" ? raw.reason : "",
      ...(feature ? { feature } : {}),
      ...(raw.needsOwner === true ? { needsOwner: true } : {}),
    });
  }
  const total = typeof body.total === "number" && Number.isFinite(body.total) ? Math.max(units.length, Math.floor(body.total)) : units.length;
  return { units, total };
}
