import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ChatProposalApplyCard } from "./ChatProposalApplyCard";
import { groupWaiting, isWaiting, mergeWaiting, visibleWaiting, waitingKey, type WaitingRow } from "./proposalsWaiting";
import { setProposalCounts, setProposalStatus } from "./proposalCounts";
import type { ApplyItem } from "./proposalApplyLogic";
import { PhoneProposalApprovalContext } from "./ProposalApplyCard";
import { useSkin } from "./useSkin";

const POLL_MS = 15_000;
let waitingOwnerMounts = 0;

/** True while a BoringProposalsWaiting section is mounted and owns polling/local done/dismiss state. */
export const hasWaitingProposalsOwner = () => waitingOwnerMounts > 0;

/** Every open, promised, not-yet-authorized proposal across the Squad's lanes (A1 pending list). Each row is an A2 card. */
export function BoringProposalsWaiting({ teamIds, visibleIds, nameOf, onShowHidden, targetedAskId, onWaitingChange }: {
  teamIds: readonly string[];
  visibleIds: ReadonlySet<string>;
  nameOf?: (teamId: string) => string;
  /** One tap to widen the project filter so hidden proposals show. */
  onShowHidden?: () => void;
  /** Targeted proposal askId (`proposal:<teamId>:<laneId>:<proposalId>`) from Build jump. */
  targetedAskId?: string | null;
  /** Optional listener for already-loaded pending rows (e.g. Decide mock queue summary; zero extra fetches). */
  onWaitingChange?: (info: { rows: WaitingRow[]; hiddenByTeam: Record<string, number>; hidden: number; doneCount: number }) => void;
}) {
  const phoneApproval = useContext(PhoneProposalApprovalContext);
  const plain = useSkin() && !phoneApproval;
  const [rows, setRows] = useState<WaitingRow[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const touched = useRef(new Set<string>());
  const key = teamIds.join("|");
  const resolved = useRef(new Set<string>());  // Squads whose pending check has answered ok at least once
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (manual: boolean) => {
    if (typeof fetch !== "function" || teamIds.length === 0) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    if (manual) touched.current.clear();
    const settled = await Promise.all(teamIds.map(async (teamId) => {
      try {
        const res = await fetch(`/__vibesquad/proposals/find?${new URLSearchParams({ teamId, pending: "1" })}`, { signal: ac.signal });
        let body: { ok?: boolean; error?: string; items?: unknown } | null = null;
        try { body = await res.json(); } catch { /* not JSON: reported below with the status */ }
        // "HTTP 200" is never a failure: a success status with the wrong body says what was wrong with the body.
        if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
        if (!body) throw new Error("the reply was not JSON");
        if (!body.ok) throw new Error(body.error ?? "the server refused the request");
        if (!Array.isArray(body.items)) throw new Error("the reply had no proposal list");
        return { teamId, items: (body.items as ApplyItem[]).filter(isWaiting) };
      } catch (e) {
        // Ignore aborted polls so superseded or unmounted requests never report an error.
        if (ac.signal.aborted) return { teamId };
        return { teamId, error: (e as Error).message };
      }
    }));
    if (ac.signal.aborted) return;
    const fresh = settled.flatMap((s) => s.items?.map((i) => ({ ...i, teamId: s.teamId })) ?? []);
    const failed = new Set(settled.filter((s) => s.error).map((s) => s.teamId));
    for (const t of settled) if (!t.error) resolved.current.add(t.teamId);
    setProposalStatus(failed.size > 0 ? "error" : "ready");
    setErrors(Object.fromEntries(settled.filter((s) => s.error).map((s) => [s.teamId, s.error!])));
    // A failed Squad keeps its last rows rather than flickering to zero.
    setRows((prev) => mergeWaiting(prev, [...prev.filter((r) => failed.has(r.teamId)), ...fresh], touched.current));
  }, [teamIds]);

  useEffect(() => {
    // New Squads we have not heard from yet: not "all clear" until they answer. Polls and refreshes never go back to loading.
    if (teamIds.some((t) => !resolved.current.has(t))) setProposalStatus("loading");
    void load(false);
    const h = window.setInterval(() => void load(false), POLL_MS);
    return () => { window.clearInterval(h); abortRef.current?.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const [done, setDone] = useState<ReadonlySet<string>>(new Set());  // cards that no longer need action (authorized)
  const needs = useCallback((r: WaitingRow) => !done.has(waitingKey(r)), [done]);
  const shown = useMemo(() => visibleWaiting(rows, visibleIds, dismissed), [rows, visibleIds, dismissed]);
  const shownNeeding = useMemo(() => shown.filter(needs), [shown, needs]);
  const hiddenInfo = useMemo(() => {
    const byTeam: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      if (dismissed.has(waitingKey(r)) || !needs(r)) continue;
      if (visibleIds.has(r.teamId.toLowerCase())) continue;
      byTeam[r.teamId] = (byTeam[r.teamId] ?? 0) + 1;
      total += 1;
    }
    return { byTeam, total };
  }, [rows, visibleIds, dismissed, needs]);
  const hidden = hiddenInfo.total;
  const groups = useMemo(() => groupWaiting(shown), [shown]);
  const doneRows = shown.filter((r) => !needs(r));
  // Counts per Squad for the project pills and the Decide summary: every row that still needs action, filter-independent.
  const byTeam = useMemo(() => {
    const out: Record<string, number> = {};
    for (const r of rows) if (!dismissed.has(waitingKey(r)) && !done.has(waitingKey(r))) out[r.teamId.toLowerCase()] = (out[r.teamId.toLowerCase()] ?? 0) + 1;
    return out;
  }, [rows, dismissed, done]);
  useEffect(() => { setProposalCounts(byTeam); }, [byTeam]);
  useEffect(() => {
    onWaitingChange?.({ rows: shownNeeding, hiddenByTeam: hiddenInfo.byTeam, hidden: hiddenInfo.total, doneCount: doneRows.length });
  }, [shownNeeding, hiddenInfo, doneRows.length, onWaitingChange]);
  useEffect(() => {
    waitingOwnerMounts += 1;
    return () => { waitingOwnerMounts = Math.max(0, waitingOwnerMounts - 1); };
  }, []);
  const card = (r: WaitingRow) => {
    const askId = `proposal:${r.teamId.toLowerCase()}:${r.laneId}:${r.proposal.id}`;
    const targeted = targetedAskId === askId;
    return (
      <div key={waitingKey(r)} id={`boring-decision-card-${askId}`} tabIndex={-1}
        className={`boring-proposals-waiting-row${targeted ? " is-flash" : ""}`}
        data-ask-id={askId} data-targeted={targeted || undefined}
        data-testid={needs(r) ? "boring-proposals-waiting-row" : "boring-proposals-authorized-row"}
        data-squad={r.teamId} onClickCapture={(event) => {
          if (event.target instanceof Element && event.target.closest('[data-testid="proposal-apply-card"]')) {
            touched.current.add(waitingKey(r));
          }
        }}>
        <ChatProposalApplyCard teamId={r.teamId} laneId={r.laneId} proposalId={r.proposal.id}
          onActionable={(a) => setDone((d) => { const k = waitingKey(r); if (a === !d.has(k)) return d; const n = new Set(d); if (a) n.delete(k); else n.add(k); return n; })}
          onDismiss={() => setDismissed((d) => new Set(d).add(waitingKey(r)))} />
      </div>
    );
  };
  const errorTeams = Object.keys(errors).filter((t) => visibleIds.has(t.toLowerCase()));
  const anyError = Object.keys(errors).length > 0;
  if (shown.length === 0 && hidden === 0 && !anyError) return null;
  return (
    <section className="boring-proposals-waiting" data-testid="boring-proposals-waiting" aria-label="Proposals waiting for you">
      <div className="boring-decision-section-head">
        <h2 className="boring-decision-section-title">Proposals waiting for you · <span data-testid="boring-proposals-waiting-count">{anyError ? "—" : shownNeeding.length}</span></h2>
        <button type="button" className="boring-decision-refresh" data-testid="boring-proposals-waiting-refresh" onClick={() => void load(true)}>{anyError ? "Retry" : "Refresh proposals"}</button>
      </div>
      {hidden > 0 && (
        <p className="boring-decision-section-meta" data-testid="boring-proposals-waiting-hidden">
          {hidden} more in projects hidden by the filter.
        </p>
      )}
      {anyError && errorTeams.length === 0 && (
        <p role="alert" className="proposal-apply-error" data-testid="boring-proposals-waiting-error">Couldn't check proposals for some projects.</p>
      )}
      {errorTeams.map((t) => (
        <p key={t} role="alert" className="proposal-apply-error" data-testid="boring-proposals-waiting-error">
          Could not read proposals for {nameOf?.(t) ?? t}: {errors[t]}
        </p>
      ))}
      {hidden > 0 && onShowHidden && (
        <button type="button" className="boring-decision-pill-preset" data-testid="boring-proposals-waiting-show-hidden" onClick={onShowHidden}>
          Show hidden projects
        </button>
      )}
      {/* One flat keyed list under one parent: a card moving from waiting to "Just authorized" is reordered, never remounted (no lost Undo state). */}
      {[
        ...groups.filter((g) => g.rows.some(needs)).flatMap((g) => {
          const n = g.rows.filter(needs).length;
          return [
            <h3 key={`h:${g.teamId}`} className="boring-proposals-waiting-squad" data-testid={`boring-proposals-waiting-group-${g.teamId}`}>
              {nameOf?.(g.teamId) ?? g.teamId} · <span data-testid={`boring-proposals-waiting-group-count-${g.teamId}`}>{n}</span> {n === 1 ? "proposal" : "proposals"}
            </h3>,
            ...g.rows.filter(needs).map(card),
          ];
        }),
        ...(doneRows.length > 0 ? [
          <h3 key="h:done" className="boring-proposals-waiting-squad" data-testid="boring-proposals-authorized-heading">
            {plain ? "You just approved" : "Just authorized"} · <span data-testid="boring-proposals-authorized-count">{doneRows.length}</span>
          </h3>,
          ...doneRows.map(card),
        ] : []),
      ]}
    </section>
  );
}
