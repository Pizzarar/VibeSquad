import { useSyncExternalStore } from "react";
import { workingSignalState, liveProjectState, liveClaim, liveness, unknownText, type Liveness, type RunnerLink } from "./workingSignalLogic";
import { DEMO } from "./paseo";
import { getRunnerLink, onRunnerLinkChange } from "./runnerBridge";
import "./workingSignal.css";

const QUERY = "(prefers-reduced-motion: reduce)";
const subscribe = (cb: () => void) => {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mq = window.matchMedia(QUERY);
  mq.addEventListener?.("change", cb);
  return () => mq.removeEventListener?.("change", cb);
};
const read = () => typeof window !== "undefined" && !!window.matchMedia && window.matchMedia(QUERY).matches;

/** Runner link for the signal. Demo has no runner, so it counts as up. */
export function useRunnerLink(): RunnerLink {
  const link = useSyncExternalStore(onRunnerLinkChange, getRunnerLink, () => "unknown" as RunnerLink);
  return DEMO ? "up" : link;
}

// The shell frame reports the shared scheduler feed here, so the frame's "Live" badge follows the same gate (default: unknown until the shared feed reports; never reset to fresh on unmount).
let stationSchedulerFresh = false;
const stationFreshListeners = new Set<() => void>();
export function reportStationSchedulerFresh(fresh: boolean) {
  if (stationSchedulerFresh === fresh) return;
  stationSchedulerFresh = fresh;
  stationFreshListeners.forEach(listener => listener());
}
export function useStationSchedulerFresh(): boolean {
  const fresh = useSyncExternalStore(cb => { stationFreshListeners.add(cb); return () => { stationFreshListeners.delete(cb); }; }, () => stationSchedulerFresh, () => false);
  return DEMO || fresh; // demo has no scheduler (same rule as the runner link above)
}

/** The one liveness read for components: scheduler snapshot fresh (present, no error) plus runner link up. */
export function useLiveness(schedulerFresh: boolean): Liveness {
  return liveness(useRunnerLink(), schedulerFresh);
}

/** THE renderer for the unknown state: amber, "Status unknown", with "last known N" when a retained count exists. Marked data-unknown so guards can find it. */
export function UnknownNote({ lastKnown, unit, text, className = "", testId }: { lastKnown?: number | null; unit?: string; text?: string; className?: string; testId?: string }) {
  const copy = text ?? unknownText(lastKnown, unit);
  return <span className={`vs-unknown ${className}`.trim()} data-unknown="true" data-testid={testId} role="status" title="No fresh scheduler snapshot or the runner link is not up: counts are last known, not live">{copy}</span>;
}

/** Project state word ("building" etc.) that never claims live work while the runner link is not up. */
export function LiveProjectState({ state, className, testId }: { state: "asleep" | "on hold" | "building" | "idle"; className?: string; testId?: string }) {
  const live = liveProjectState(useRunnerLink(), state);
  return <span className={className} data-state={live.state} data-warn={live.state === "stale" || live.state === "unknown" ? true : undefined} data-testid={testId}>{live.text}</span>;
}

/** Header state when there is no fresh scheduler snapshot: a warning, never "Building"; the roster count is shown as last known only. */
export function StatusUnknownState({ running, className }: { running: number | null | undefined; className?: string }) {
  const { lastKnown, n } = liveClaim("unknown", running);
  const count = Math.max(lastKnown, n);
  return <span className={className} data-state="unknown" data-warn data-testid="header-status-unknown" role="status"
    aria-label={`Status unknown${count > 0 ? ` · last known: ${count} ${count === 1 ? "agent" : "agents"}` : ""}`}
    title={`Status unknown: no fresh scheduler snapshot, counts are last known, not live`}>
    Status unknown{count > 0 ? ` · last known: ${count} ${count === 1 ? "agent" : "agents"}` : ""}
  </span>;
}

export function useWorkingSignal(running: number | null | undefined) {
  const reduced = useSyncExternalStore(subscribe, read, () => false);
  return workingSignalState(running, reduced, useRunnerLink());
}

/** Renders nothing when nothing runs. `labelled` forces the text; reduced motion always shows it. */
export function WorkingSignal({ running, labelled = false, marker, announce = true, className = "", testId }: {
  running: number | null | undefined; labelled?: boolean; className?: string; testId?: string;
  /** "dot": the live marker only (text stays screen-reader only). "label": the visible text only, shown in reduced motion; for a tile's text flow. */
  marker?: "dot" | "label";
  /** Set false inside interactive controls (`<button>`) so `role="status"` is not nested inside a button; sr-only text still contributes to the button's accessible name. */
  announce?: boolean;
}) {
  const s = useWorkingSignal(running);
  const role = announce ? "status" : undefined;
  if (marker === "label") return s.on && s.motion === "still"
    ? <span className={`vs-working-signal vs-working-label-only ${className}`.trim()} data-working="on" data-motion="still" data-testid={testId ?? "working-signal-label"}>{s.label}</span>
    : null;
  if (marker === "dot") return s.on
    ? <span className={`vs-working-signal ${className}`.trim()} data-working="on" data-motion={s.motion} data-testid={testId ?? "working-signal"}
        role={role} title={`${s.running} running`}><i aria-hidden="true" /><span className="vs-working-text vs-working-sr">{s.label}</span></span>
    : null;
  if (s.offline && labelled) return <span className={`vs-working-signal vs-working-offline ${className}`.trim()} data-working="offline" data-motion="off"
    data-testid={testId ?? "working-signal"} role={role}><i aria-hidden="true" /><span className="vs-working-text">{s.label}</span></span>;
  if (!s.on) return null;
  const textShown = labelled || s.motion === "still";
  return <span className={`vs-working-signal ${className}`.trim()} data-working="on" data-motion={s.motion}
    data-testid={testId ?? "working-signal"} role={role} title={`${s.running} running`}>
    <i aria-hidden="true" />
    <span className={textShown ? "vs-working-text" : "vs-working-text vs-working-sr"}>{s.label}</span>
  </span>;
}
