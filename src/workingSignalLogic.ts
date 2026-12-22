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
  if (runner !== "up") return { on: false, motion: "off", running: 0, label: runner === "down" ? "Runner offline" : "Status unknown", offline: runner === "down" && count > 0 };
  if (count === 0) return { on: false, motion: "off", running: 0, label: "Idle", offline: false };
  return { on: true, motion: reducedMotion ? "still" : "animated", running: count, label: reducedMotion ? "Running" : `${agents(count)} running`, offline: false };
}

/**
 * THE gate. Every owner-facing "something is running / building / working" claim reads its roster-derived value through here.
 * `n` is the value only while the runner link is confirmed up; otherwise it is 0 and the cached value is `lastKnown`, which may
 * only be shown with a "last known" qualifier (see `lastKnownText`). `note` is the link status line ("Runner offline" /
 * "Runner status unknown") for surfaces that need to say something instead.
 * test/liveness-gate-guard.test.mjs fails if a cockpit surface reads a roster running count without this.
 */
export type LiveClaim = { up: boolean; n: number; lastKnown: number; note: string };
export function liveClaim(link: RunnerLink, value: number | null | undefined): LiveClaim {
  const count = typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const up = link === "up";
  return { up, n: up ? count : 0, lastKnown: up ? 0 : count, note: up ? "" : link === "down" ? "Runner offline" : "Runner status unknown" };
}

/** Running agents that may be shown: zero unless the runner is connected (the cached roster is stale otherwise). */
export function liveRunning(running: number | null | undefined, runner: RunnerLink): number {
  return liveClaim(runner, running).n;
}

/** A live phrase when the link is up, otherwise the same phrase marked as last known. */
export function lastKnownText(link: RunnerLink, text: string): string {
  return link === "up" ? text : `last known: ${text}`;
}

/** Project state ("building" is a live claim) as shown to the owner: with the link not up, "building" becomes "last known". */
export function liveProjectState<S extends string>(link: RunnerLink, state: S): { state: S | "stale" | "unknown"; text: string; short: string } {
  if (state === "idle" && link !== "up") return { state: "unknown", text: "status unknown", short: "unknown" };
  if (state === "building" && link !== "up") return { state: "stale", text: "last known: building", short: "last known" };
  return { state, text: state, short: state };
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

/**
 * THE liveness gate for claims about scheduler state (active / ready / building counts, "nothing active", "none queued", "0 blocked").
 * `known` is true only when the scheduler snapshot is fresh (present, last read did not fail) AND the runner link is confirmed up.
 * Every surface that says "empty", prints a count or names an activity reads `known` from here; when it is false the surface shows
 * `UnknownNote` (WorkingSignal.tsx) or "— unknown", never a number, and retained values are labelled last known.
 * test/liveness-gate-guard.test.mjs and test/desk-unknown-gate-browser.test.mjs fail if a surface claims without it.
 */
export type Liveness = { known: boolean; schedulerKnown: boolean; link: RunnerLink; note: string };
export function liveness(link: RunnerLink, schedulerFresh: boolean): Liveness {
  const note = link === "down" ? "Runner offline" : link === "unknown" ? "Runner status unknown" : "Status unknown";
  return { known: link === "up" && schedulerFresh, schedulerKnown: schedulerFresh, link, note };
}

/** Unknown-state copy: always "Status unknown", with "last known N" only when a retained count exists. */
export function unknownText(lastKnown?: number | null, unit = ""): string {
  const n = typeof lastKnown === "number" && Number.isFinite(lastKnown) && lastKnown > 0 ? Math.floor(lastKnown) : 0;
  return n > 0 ? `Status unknown · last known ${n}${unit ? ` ${unit}` : ""}` : "Status unknown";
}
