import { revealRailNeedsYou } from "./shellV2CockpitNeeds";
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DirectionQueueSummary } from "./ShellV2DirectionQueue";
import { BoringDecisionDesk, type DecisionItem } from "./BoringDecisionDesk";
import { buildDecisionPills, filterDecisionItems, visibleSquadIds, type DecisionFilterOverrides } from "./decisionFilter";
import { APPLY_DELAY_MS } from "./proposalApplyLogic";
import { useProposalCounts } from "./proposalCounts";
import { UNASSIGNED } from "./teams";
import { derived } from "./ui";
import "./shellV2Cockpit.css";

export function ShellV2DecideSheet({ count, children, queueOnly, projectId, onOpenQueue, toRail }: {
  count: number;
  /** Cockpit: the right rail is the one place to answer, so the header control is a count plus a link to it (the sheet is the fallback when no rail is mounted). */
  toRail?: boolean;
  children: ReactNode;
  queueOnly: ReadonlyMap<string, number>;
  projectId?: string;
  onOpenQueue: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useEffect(() => {
    const sheet = dialog.current;
    if (!open || !sheet) return;
    sheet.showModal();
    return () => {
      sheet.close();
      trigger.current?.focus();
    };
  }, [open]);

  const close = () => setOpen(false);
  return <>
    <button type="button" className="shell-v2-link" ref={trigger} aria-haspopup="dialog" aria-expanded={open}
      data-testid="shell-v2-decide-open" title={toRail ? `${count} open across all projects: go to Needs you in the rail` : `${count} open across all projects`}
      onClick={() => { if (!(toRail && revealRailNeedsYou())) setOpen(true); }}>
      Decide{count > 0 && <span className="shell-v2-decide-count">{count}</span>}
    </button>
    {open && createPortal(
      <dialog ref={dialog} className="shell-v2-decide-sheet" aria-labelledby={titleId} data-testid="shell-v2-decide-sheet"
        style={{ "--shell-v2-undo-duration": `${APPLY_DELAY_MS}ms` } as CSSProperties}
        onCancel={event => { event.preventDefault(); close(); }}
        onClick={event => { if (event.target === event.currentTarget) close(); }}>
        <div className="shell-v2-decide-panel">
          <header className="shell-v2-decide-heading">
            <h2 id={titleId}>Decide</h2>
            {count > 0 && <span>{count} open across all projects</span>}
            <button type="button" className="btn" autoFocus onClick={close}>Close</button>
          </header>
          <div className="shell-v2-decide-body">
            <DirectionQueueSummary counts={queueOnly} projectId={projectId} onOpen={id => { close(); onOpenQueue(id); }} />
            {children}
          </div>
        </div>
      </dialog>, document.body)}
  </>;
}

/** Use the Decision Desk’s existing approval cards, decision delivery and Undo controls in the cockpit. */
export function ShellV2Decide({ items, count, queueOnly, projectId, onOpenQueue, toRail }: {
  toRail?: boolean;
  items: DecisionItem[];
  count: number;
  queueOnly: ReadonlyMap<string, number>;
  projectId?: string;
  onOpenQueue: (id: string) => void;
}) {
  const allViews = derived().views;
  const views = useMemo(() => allViews.filter(view => view.team.id !== UNASSIGNED.id), [allViews]);
  const proposals = useProposalCounts();
  const [overrides, updateOverrides] = useState<DecisionFilterOverrides>({});
  const pills = useMemo(() => buildDecisionPills(views, [], items, overrides, proposals), [views, items, overrides, proposals]);
  const visibleIds = useMemo(() => visibleSquadIds(pills.all), [pills]);
  const visibleItems = useMemo(() => filterDecisionItems(items, visibleIds), [items, visibleIds]);
  const waitingProposals = [...visibleIds].reduce((total, id) => total + (proposals[id] ?? 0), 0);
  const totalProposals = Object.values(proposals).reduce((total, count) => total + count, 0);

  return <ShellV2DecideSheet count={count} toRail={toRail} queueOnly={queueOnly} projectId={projectId} onOpenQueue={onOpenQueue}>
    <BoringDecisionDesk views={views} inWorkspace hasQueueAttention={queueOnly.size > 0} now={Date.now()} undoMs={APPLY_DELAY_MS}
      scope={{ overrides, updateOverrides, pills, visibleIds, visibleItems, portfolioItems: items, waitingProposals, totalProposals }} />
  </ShellV2DecideSheet>;
}
