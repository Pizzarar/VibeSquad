import { useSyncExternalStore } from "react";
import { workingSignalState, type RunnerLink } from "./workingSignal";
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

export function useWorkingSignal(running: number | null | undefined) {
  const reduced = useSyncExternalStore(subscribe, read, () => false);
  return workingSignalState(running, reduced, useRunnerLink());
}

/** Renders nothing when nothing runs. `labelled` forces the text; reduced motion always shows it. */
export function WorkingSignal({ running, labelled = false, className = "", testId }: {
  running: number | null | undefined; labelled?: boolean; className?: string; testId?: string;
}) {
  const s = useWorkingSignal(running);
  if (s.offline && labelled) return <span className={`vs-working-signal vs-working-offline ${className}`.trim()} data-working="offline" data-motion="off"
    data-testid={testId ?? "working-signal"} role="status"><i aria-hidden="true" /><span className="vs-working-text">{s.label}</span></span>;
  if (!s.on) return null;
  return <span className={`vs-working-signal ${className}`.trim()} data-working="on" data-motion={s.motion}
    data-testid={testId ?? "working-signal"} role="status" title={`${s.running} running`}>
    <i aria-hidden="true" />
    <span className={labelled || s.motion === "still" ? "vs-working-text" : "vs-working-text vs-working-sr"}>{s.label}</span>
  </span>;
}
