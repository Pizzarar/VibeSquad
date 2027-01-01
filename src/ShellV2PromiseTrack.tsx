// What remains of the Promise track column (removed 12-22, ny-bc1d0fce477c16b12c24: its list lives in Timeline's Coming).
// Still-used helpers stay here so their importers (Timeline, Right stack, ADE) need no edit.
import { useEffect, useId, useRef, useState } from "react";
import { ProposalApplyCard } from "./ProposalApplyCard";
import { mergeProposalIncompleteForTeams, recordProposalComplete, registerProposalFetcher, useProposalLastCompleteAt } from "./proposalCounts";
import { parsePendingProposalsReply, type WaitingRow } from "./proposalsWaiting";
import type { ProposedSlot } from "./shellV2Logic";
import { countsAsNeedsYou, type TeamView } from "./teams";
import { dedupedLoader, listenTabReturn } from "./tabReturn";

export const explorationStages = { captured: "Captured", exploring: "Exploring", authorized: "Authorized", unknown: "Stage unavailable" };

export function usePendingPromises(projectIds: readonly string[]) {
  const scope = projectIds.join("|");
  const sharedIds = scope ? scope.split("|") : [];
  const lastCompleteAt = useProposalLastCompleteAt(sharedIds);
  const [result, setResult] = useState({
    scope,
    rows: [] as WaitingRow[],
    freshCount: 0,
    hasStaleRows: false,
    error: false,
    complete: true,
    skippedLanes: [] as string[],
    skippedByTeam: {} as Record<string, string[]>,
    loadedAt: null as number | null,
  });
  const [tick, setTick] = useState(0);
  // When the first attempt began for this scope and retry: with no success yet, the board judges a stall from this age.
  const [started, setStarted] = useState(() => ({ scope, at: Date.now() }));
  useEffect(() => {
    setStarted({ scope, at: Date.now() });
    const ids = scope ? scope.split("|") : [];
    if (!ids.length || typeof fetch !== "function") return;
    const unregisterFetcher = registerProposalFetcher(ids);
    let current = true;
    let revision = 0;
    async function load() {
      const at = ++revision;
      const results = await Promise.allSettled(ids.map(async teamId => {
        const query = new URLSearchParams({ teamId, pending: "1" });
        const response = await fetch(`/__vibesquad/proposals/find?${query}`);
        const body = await response.json();
        if (!response.ok) throw new Error("Could not load proposals");
        const parsed = parsePendingProposalsReply(body);
        return {
          teamId,
          rows: parsed.items.map(item => ({ ...item, teamId })),
          complete: parsed.complete,
          skippedLanes: parsed.skippedLanes,
        };
      }));
      if (!current || at !== revision) return;
      const fulfilled = results.flatMap(entry => entry.status === "fulfilled" ? [entry.value] : []);
      const errorTeamIds = ids.filter((_, index) => results[index].status === "rejected");
      const anyError = errorTeamIds.length > 0;
      const anyIncomplete = fulfilled.some(entry => !entry.complete || entry.skippedLanes.length > 0);
      const allComplete = !anyError && !anyIncomplete;
      const skippedByTeam: Record<string, string[]> = {};
      const skippedLanes: string[] = [];
      const nowMs = Date.now();
      for (const entry of fulfilled) {
        if (entry.complete && entry.skippedLanes.length === 0) {
          recordProposalComplete(entry.teamId, nowMs);
        }
        if (entry.skippedLanes.length > 0) {
          skippedByTeam[entry.teamId] = entry.skippedLanes;
          for (const laneId of entry.skippedLanes) {
            const label = ids.length > 1 ? `${entry.teamId}/${laneId}` : laneId;
            if (!skippedLanes.includes(label)) skippedLanes.push(label);
          }
        }
      }
      mergeProposalIncompleteForTeams(ids, skippedByTeam, anyError, errorTeamIds);
      setResult(previous => {
        const prevSame = previous.scope === scope;
        const freshCount = fulfilled.reduce((sum, entry) => sum + entry.rows.length, 0);
        const rows = results.flatMap((entry, index) => entry.status === "fulfilled" ? entry.value.rows
          : prevSame ? previous.rows.filter(row => row.teamId === ids[index]) : []);
        const hasStaleRows = rows.length > freshCount;
        return {
          scope,
          rows,
          freshCount,
          hasStaleRows,
          error: anyError,
          complete: !anyIncomplete,
          skippedLanes,
          skippedByTeam,
          // Time of the last load where every project answered completely: never advances on error or incomplete.
          loadedAt: allComplete ? nowMs : prevSame ? previous.loadedAt : null,
        };
      });
    }
    const onReturn = dedupedLoader(load);
    onReturn();
    const timer = window.setInterval(load, 30_000);
    const stopListening = listenTabReturn(onReturn);
    return () => { current = false; window.clearInterval(timer); stopListening(); unregisterFetcher(); };
  }, [scope, tick]);
  return {
    rows: result.scope === scope ? result.rows : [],
    freshCount: result.scope === scope ? result.freshCount : 0,
    hasStaleRows: result.scope === scope && result.hasStaleRows,
    error: result.scope === scope && result.error,
    complete: result.scope === scope ? result.complete : true,
    skippedLanes: result.scope === scope ? result.skippedLanes : [],
    skippedByTeam: result.scope === scope ? result.skippedByTeam : {},
    loadedAt: result.scope === scope ? result.loadedAt : lastCompleteAt,
    lastCompleteAt,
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
