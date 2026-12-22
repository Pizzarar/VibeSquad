import { useSyncExternalStore } from "react";
import { workingSignalState } from "./workingSignal";
import "./workingSignal.css";

const QUERY = "(prefers-reduced-motion: reduce)";
const subscribe = (cb: () => void) => {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mq = window.matchMedia(QUERY);
  mq.addEventListener?.("change", cb);
  return () => mq.removeEventListener?.("change", cb);
};
const read = () => typeof window !== "undefined" && !!window.matchMedia && window.matchMedia(QUERY).matches;

export function useWorkingSignal(running: number | null | undefined) {
  const reduced = useSyncExternalStore(subscribe, read, () => false);
  return workingSignalState(running, reduced);
}

/** Renders nothing when nothing runs. `labelled` forces the text; reduced motion always shows it. */
export function WorkingSignal({ running, labelled = false, className = "", testId }: {
  running: number | null | undefined; labelled?: boolean; className?: string; testId?: string;
}) {
  const s = useWorkingSignal(running);
  if (!s.on) return null;
  return <span className={`vs-working-signal ${className}`.trim()} data-working="on" data-motion={s.motion}
    data-testid={testId ?? "working-signal"} role="status" title={`${s.running} running`}>
    <i aria-hidden="true" />
    <span className={labelled || s.motion === "still" ? "vs-working-text" : "vs-working-text vs-working-sr"}>{s.label}</span>
  </span>;
}
