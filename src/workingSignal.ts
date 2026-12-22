// One "this scope is doing its thing right now" signal, shared by the project rail, the header and the Timeline rows.
// Pure on purpose: callers pass the count of runner-confirmed running agents in their scope (roster status "running",
// the same source as TeamView.running and the Timeline board's agent roles). No count, no light.
export type WorkingSignalState = {
  on: boolean;
  /** "animated" only when something runs and motion is allowed; "still" shows a solid dot plus the label. */
  motion: "animated" | "still" | "off";
  running: number;
  label: string;
};

export type RunnerLink = "up" | "down" | "unknown";

const agents = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`;

/** The signal moves only while a runner is connected: a stale cached roster never pulses. `offline` marks a known-down runner. */
export function workingSignalState(running: number | null | undefined, reducedMotion: boolean, runner: RunnerLink = "up"): WorkingSignalState & { offline: boolean } {
  const count = typeof running === "number" && Number.isFinite(running) && running > 0 ? Math.floor(running) : 0;
  if (runner !== "up") return { on: false, motion: "off", running: 0, label: runner === "down" ? "Runner offline" : "Idle", offline: runner === "down" && count > 0 };
  if (count === 0) return { on: false, motion: "off", running: 0, label: "Idle", offline: false };
  return { on: true, motion: reducedMotion ? "still" : "animated", running: count, label: reducedMotion ? "Running" : `${agents(count)} running`, offline: false };
}

/** Running agents that may be shown: zero unless the runner is connected (the cached roster is stale otherwise). */
export function liveRunning(running: number | null | undefined, runner: RunnerLink): number {
  return runner === "up" && typeof running === "number" && Number.isFinite(running) && running > 0 ? Math.floor(running) : 0;
}

/** Build-flow chip: lanes (work slices) and agents are different units, so each is labelled. Never says zero while agents run. */
export function runningCopy(buildingLanes: number, running: number): string {
  const lanes = `${buildingLanes} ${buildingLanes === 1 ? "lane" : "lanes"} building`;
  if (running > 0 && buildingLanes > 0) return `${agents(running)} running · ${lanes}`;
  if (running > 0) return `${agents(running)} running`;
  return buildingLanes > 0 ? lanes : "0 building · lanes idle";
}

/** Timeline pulse copy from distinct agents: builders/reviewers vs leads and Buddies. */
export function agentsCopy(building: number, working: number): string {
  if (building > 0) return `${agents(building)} building`;
  if (working > 0) return `${working} working · nothing building`;
  return "0 agents building · quiet";
}

/** Build-flow chip when the runner link is not up: no live claim, retained scheduler state is labelled last known. */
export function lastKnownCopy(link: RunnerLink, buildingLanes: number): string {
  const head = link === "down" ? "Runner offline" : "Runner status unknown";
  return buildingLanes > 0 ? `${head} · last known: ${buildingLanes} ${buildingLanes === 1 ? "lane" : "lanes"} building` : head;
}
