import { useSyncExternalStore, type ReactNode } from "react";
import type { SchedulerWork } from "./shellV2Logic";

const workspaceQuery = "(min-width: 768px)";
const workspaceFits = () => window.matchMedia?.(workspaceQuery)?.matches ?? false;

function subscribeViewport(notify: () => void) {
  const query = window.matchMedia?.(workspaceQuery);
  query?.addEventListener("change", notify);
  return () => query?.removeEventListener("change", notify);
}

export function useShellV2Workspace() {
  return useSyncExternalStore(subscribeViewport, workspaceFits, () => false);
}

export function WorkspaceVignette() {
  return <span className="shell-v2-slot-vignette" data-weird-slot="vignette" aria-hidden="true" />;
}

export function WorkspaceEmpty({ children }: { children: ReactNode }) {
  return <div className="shell-v2-workspace-empty"><WorkspaceVignette /><p>{children}</p></div>;
}

const noLaneTarget = "No conversation for this lane yet.";
const tasteUnavailable = "Keep and Reject require a playable version linked to this Promise card.";

export function SelectedPromiseCard({ work, stateLabel, canOpen = true, project, lane, onOpenLane }: {
  stateLabel?: string;
  canOpen?: boolean;
  work: SchedulerWork;
  project: string;
  lane: string;
  onOpenLane: () => void;
}) {
  return (
    <article className="shell-v2-selected-card" data-testid="shell-v2-selected-card" data-work-id={work.workId}>
      <p className="shell-v2-card-state">{stateLabel ?? work.state}</p>
      <h3>{work.nextAction?.trim() || work.promiseRef || work.workId}</h3>
      <p>{project} · {lane}</p>
      {work.promiseRef && <p className="shell-v2-card-reference">{work.promiseRef}</p>}
      <div className="shell-v2-card-actions">
        <button type="button" onClick={onOpenLane} disabled={!canOpen} title={canOpen ? undefined : noLaneTarget}>Open lane</button>
        <span className="shell-v2-taste-actions" title={tasteUnavailable}>
          <button type="button" disabled aria-describedby="shell-v2-taste-reason">Keep</button>
          <button type="button" disabled aria-describedby="shell-v2-taste-reason">Reject</button>
        </span>
      </div>
      <p id="shell-v2-taste-reason">{tasteUnavailable}</p>
    </article>
  );
}

/** Selected card for a lane row on the track (exploring / live lane): it has no scheduler work item, so show the lane itself. */
export function SelectedLaneCard({ canOpen = true, state, stage, project, lane, onOpenLane }: {
  canOpen?: boolean;
  state: string;
  stage: string | null;
  project: string;
  lane: string;
  onOpenLane: () => void;
}) {
  return (
    <article className="shell-v2-selected-card shell-v2-selected-lane-card" data-testid="shell-v2-selected-lane-card" data-lane={lane}>
      <p className="shell-v2-card-state">{state}</p>
      {stage && <p className="shell-v2-card-stage" data-testid="shell-v2-selected-lane-stage">{stage}</p>}
      <h3>{lane}</h3>
      <p>{project}</p>
      <div className="shell-v2-card-actions">
        <button type="button" onClick={onOpenLane} disabled={!canOpen} title={canOpen ? undefined : noLaneTarget}>Open lane</button>
      </div>
    </article>
  );
}
