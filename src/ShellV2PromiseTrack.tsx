// What remains of the Promise track column (removed 12-22, ny-bc1d0fce477c16b12c24: its list lives in Timeline's Coming).
// Still-used helpers stay here so their importers (Timeline, Right stack, ADE) need no edit.
import { useEffect, useId, useRef, useState } from "react";
import { ProposalApplyCard } from "./ProposalApplyCard";
import type { ApplyItem } from "./proposalApplyLogic";
import type { WaitingRow } from "./proposalsWaiting";
import type { ProposedSlot } from "./shellV2Logic";
import { countsAsNeedsYou, type TeamView } from "./teams";
import { dedupedLoader, listenTabReturn } from "./tabReturn";

export const explorationStages = { captured: "Captured", exploring: "Exploring", authorized: "Authorized", unknown: "Stage unavailable" };

export function usePendingPromises(projectIds: readonly string[]) {
  const scope = projectIds.join("|");
  const [result, setResult] = useState({ scope, rows: [] as WaitingRow[], error: false, loadedAt: null as number | null });
  const [tick, setTick] = useState(0);
  // When the first attempt began for this scope and retry: with no success yet, the board judges a stall from this age.
  const [started, setStarted] = useState(() => ({ scope, at: Date.now() }));
  useEffect(() => {
    setStarted({ scope, at: Date.now() });
    const ids = scope ? scope.split("|") : [];
    let current = true;
    let revision = 0;
    async function load() {
      const at = ++revision;
      const results = await Promise.allSettled(ids.map(async teamId => {
        const query = new URLSearchParams({ teamId, pending: "1" });
        const response = await fetch(`/__vibesquad/proposals/find?${query}`);
        const body = await response.json();
        if (!response.ok || !body?.ok || !Array.isArray(body.items)) throw new Error("Could not load proposals");
        return (body.items as ApplyItem[]).filter(item => typeof item?.laneId === "string"
          && typeof item.proposal?.id === "string").map(item => ({ ...item, teamId }));
      }));
      if (!current || at !== revision) return;
      setResult(previous => ({
        scope,
        rows: results.flatMap((entry, index) => entry.status === "fulfilled" ? entry.value
          : previous.scope === scope ? previous.rows.filter(row => row.teamId === ids[index]) : []),
        error: results.some(entry => entry.status === "rejected"),
        // Time of the last load where every project answered: the board says how old its proposals are from this.
        loadedAt: results.every(entry => entry.status === "fulfilled") ? Date.now() : previous.scope === scope ? previous.loadedAt : null,
      }));
    }
    const onReturn = dedupedLoader(load);
    onReturn();
    if (!ids.length) return;
    const timer = window.setInterval(load, 30_000);
    const stopListening = listenTabReturn(onReturn);
    return () => { current = false; window.clearInterval(timer); stopListening(); };
  }, [scope, tick]);
  return {
    rows: result.scope === scope ? result.rows : [],
    error: result.scope === scope && result.error,
    loadedAt: result.scope === scope ? result.loadedAt : null,
    startedAt: started.scope === scope ? started.at : null,
    refresh: () => setTick(value => value + 1),
  };
}

export function ApprovalDialog({ slot, close, refresh }: { slot: ProposedSlot; close: () => void; refresh: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="shell-v2-approval" aria-labelledby={titleId} onClose={close}>
    <div className="shell-v2-spend-head"><h3 id={titleId}>Approve Promise</h3>
      <button type="button" onClick={() => dialog.current?.close()}>Close</button></div>
    <ProposalApplyCard teamId={slot.row.teamId} laneId={slot.row.laneId} proposalId={slot.row.proposal.id}
      onDismiss={() => dialog.current?.close()} onActionable={actionable => { if (!actionable) refresh(); }} />
  </dialog>;
}

const laneUrgency = ["Needs you", "Running", "Error", "Idle"] as const;

type LaneMembers = TeamView["lanes"][number]["members"];
const liveLaneMembers = (members: LaneMembers) =>
  members.filter(({ kind, agent }) => kind !== "old-lead" && !agent.archivedAt && !agent.archived);
/** The one activity rule for a lane (any live Lead, Brainstorm or worker running). Track rows, Exploring rows and the Selected card all read it. */
export const liveLaneRunning = (members: LaneMembers) =>
  liveLaneMembers(members).some(({ agent }) => agent.status === "running");
/** The one live-state rule for a lane: the track row, the Exploring row and the Selected card cannot disagree. */
export function liveLaneState(members: LaneMembers): typeof laneUrgency[number] {
  const live = liveLaneMembers(members);
  if (live.some((member) => countsAsNeedsYou(member, members))) return "Needs you";
  if (liveLaneRunning(members)) return "Running";
  return live.some(({ agent }) => agent.status === "error") ? "Error" : "Idle";
}
