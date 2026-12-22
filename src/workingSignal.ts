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

export function workingSignalState(running: number | null | undefined, reducedMotion: boolean): WorkingSignalState {
  const count = typeof running === "number" && Number.isFinite(running) && running > 0 ? Math.floor(running) : 0;
  if (count === 0) return { on: false, motion: "off", running: 0, label: "Idle" };
  return { on: true, motion: reducedMotion ? "still" : "animated", running: count, label: reducedMotion ? "Running" : `${count} running` };
}

/** Copy for "N building" lines: never says zero while anything runs. */
export function runningCopy(building: number, running: number): string {
  const shown = Math.max(building, running);
  return shown > 0 ? `${shown} building` : "0 building · lanes idle";
}
