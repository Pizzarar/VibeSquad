// Pure per-lane Crunch mode helpers (PLAN_LANE_CRUNCH L1, idea-1339).
// Keep node:/fs/lock imports out so src/ can mirror or import this module directly (test/client-bundle-guard.test.mjs).

function isRemoved(lane) {
  return String(lane?.state ?? "").toLowerCase() === "removed" || Boolean(lane?.removedAt);
}

/** Find a lane entry in `team.lanes[]` by id or alias (case-insensitive; live lane beats removed). */
export function findCrunchLane(team, laneId) {
  const key = String(laneId ?? "").trim().replace(/^@+/, "").trim().toLowerCase();
  const lanes = Array.isArray(team?.lanes) ? team.lanes : [];
  if (!key || !lanes.length) return undefined;
  const byId = lanes.filter((l) => String(l?.id ?? "").toLowerCase() === key);
  if (byId.length) return byId.find((l) => !isRemoved(l)) ?? byId[0];
  const byAlias = lanes.filter((l) => Array.isArray(l?.aliases) && l.aliases.some((a) => String(a ?? "").toLowerCase() === key));
  return byAlias.find((l) => !isRemoved(l)) ?? byAlias[0];
}

/** Explicit per-lane crunch flag (`true` | `false`), or `undefined` when absent / unknown lane (inherit Squad). */
export function laneCrunchFlag(team, laneId) {
  const lane = findCrunchLane(team, laneId);
  return typeof lane?.crunch === "boolean" ? lane.crunch : undefined;
}

/** Effective crunch for `(team, laneId)`: `lane.crunch ?? team.vibeMode === true` (absent/unknown lane = inherit). */
export function effectiveCrunch(team, laneId) {
  return laneCrunchFlag(team, laneId) ?? (team?.vibeMode === true);
}
