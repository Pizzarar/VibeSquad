import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ChatProposalApplyCard } from "./ChatProposalApplyCard";
import { formatCompleteAge, formatIncompleteProposalsNote, formatProposalsErrorNote, groupWaiting, isWaiting, mergeWaiting, parsePendingProposalsReply, visibleWaiting, waitingKey, type WaitingRow } from "./proposalsWaiting";
import { mergeProposalIncompleteForTeams, pruneProposalReadiness, recordProposalComplete, registerProposalFetcher, setProposalCounts, useProposalCounts, useProposalLastCompleteAt } from "./proposalCounts";
import type { ApplyItem } from "./proposalApplyLogic";
import { PhoneProposalApprovalContext } from "./ProposalApplyCard";
import { useSkin } from "./useSkin";

const POLL_MS = 15_000;
let waitingOwnerMounts = 0;

/** True while a BoringProposalsWaiting section is mounted and owns polling/local done/dismiss state. */
export const hasWaitingProposalsOwner = () => waitingOwnerMounts > 0;

function normalizePollTeamIds(teamIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of teamIds) {
    const id = raw.trim();
    const key = id.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

/**
 * Shared background pending-proposal poll for Classic shells where BoringProposalsWaiting is not mounted.
 * Reuses proposalCounts, yields whenever a BoringProposalsWaiting instance is mounted, and skips restarting on project reorder.
 */
export function usePendingProposalsPoll(teamIds: readonly string[], enabled: boolean): void {
  const normalizedIds = useMemo(() => normalizePollTeamIds(teamIds), [teamIds]);
  const teamIdsKey = normalizedIds.join("|");
  const proposals = useProposalCounts();
  const proposalsRef = useRef(proposals);
  proposalsRef.current = proposals;

  useEffect(() => {
    if (!enabled || typeof fetch !== "function") return;
    if (!teamIdsKey) {
      if (!hasWaitingProposalsOwner()) {
        setProposalCounts({});
        pruneProposalReadiness([]);
      }
      return;
    }
    let alive = true;
    let ac: AbortController | null = null;
    const ids = teamIdsKey.split("|");
    const unregisterFetcher = registerProposalFetcher(ids);
    const activeKeys = new Set(ids.map((id) => id.toLowerCase()));
    if (!hasWaitingProposalsOwner()) {
      const pruned: Record<string, number> = {};
      for (const [k, v] of Object.entries(proposalsRef.current)) {
        if (activeKeys.has(k.toLowerCase())) pruned[k] = v;
      }
      setProposalCounts(pruned);
      pruneProposalReadiness(ids);
    }
    const load = async () => {
      if (hasWaitingProposalsOwner()) return;
      ac?.abort();
      const controller = new AbortController();
      ac = controller;
      const settled = await Promise.all(ids.map(async (teamId) => {
        try {
          const res = await fetch(`/__vibesquad/proposals/find?${new URLSearchParams({ teamId, pending: "1" })}`, { signal: controller.signal });
          const body = await res.json().catch(() => null);
          if (!res.ok) return null;
          const parsed = parsePendingProposalsReply(body);
          return {
            teamId,
            key: teamId.toLowerCase(),
            count: parsed.items.filter(isWaiting).length,
            complete: parsed.complete,
            skippedLanes: parsed.skippedLanes,
          };
        } catch {
          return null;
        }
      }));
      if (!alive || controller.signal.aborted || hasWaitingProposalsOwner()) return;
      const next: Record<string, number> = {};
      const errorTeamIds: string[] = [];
      const skippedByTeam: Record<string, string[]> = {};
      const nowMs = Date.now();
      settled.forEach((entry, index) => {
        if (!entry) {
          errorTeamIds.push(ids[index]);
          return;
        }
        if (entry.count > 0) next[entry.key] = entry.count;
        if (!entry.complete || entry.skippedLanes.length > 0) {
          skippedByTeam[entry.teamId] = entry.skippedLanes;
        } else {
          recordProposalComplete(entry.teamId, nowMs);
        }
      });
      setProposalCounts(next);
      mergeProposalIncompleteForTeams(ids, skippedByTeam, errorTeamIds.length > 0, errorTeamIds);
    };
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
      ac?.abort();
      unregisterFetcher();
    };
  }, [enabled, teamIdsKey]);
}

/** Every open, promised, not-yet-authorized proposal across the Squad's lanes (A1 pending list). Each row is an A2 card. */
export function BoringProposalsWaiting({ teamIds, visibleIds, nameOf, laneNameOf, hideIncompleteNotice = false, reloadSeq = 0, onShowHidden, targetedAskId, onWaitingChange }: {
  teamIds: readonly string[];
  visibleIds: ReadonlySet<string>;
  nameOf?: (teamId: string) => string;
  /** Resolve a lane id to its human title. */
  laneNameOf?: (teamId: string, laneId: string) => string;
  /** Suppress the inline incomplete/error notice when Decide already renders one for a targeted unknown proposal. */
  hideIncompleteNotice?: boolean;
  /** Increment to force a manual reload from a parent alert button. */
  reloadSeq?: number;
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
  const [skippedByTeam, setSkippedByTeam] = useState<Record<string, string[]>>({});
  const lastCompleteAt = useProposalLastCompleteAt(teamIds);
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
        let body: { ok?: boolean; error?: string; items?: unknown; complete?: unknown; skippedLanes?: unknown } | null = null;
        try { body = await res.json(); } catch { /* not JSON: reported below with the status */ }
        // "HTTP 200" is never a failure: a success status with the wrong body says what was wrong with the body.
        if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
        const parsed = parsePendingProposalsReply(body);
        return { teamId, items: parsed.items.filter(isWaiting), complete: parsed.complete, skippedLanes: parsed.skippedLanes };
      } catch (e) {
        // Ignore aborted polls so superseded or unmounted requests never report an error.
        if (ac.signal.aborted) return { teamId };
        return { teamId, error: (e as Error).message };
      }
    }));
    if (ac.signal.aborted) return;
    const fresh = settled.flatMap((s) => s.items?.map((i) => ({ ...i, teamId: s.teamId })) ?? []);
    const failed = new Set(settled.filter((s) => s.error).map((s) => s.teamId));
    const nextSkipped: Record<string, string[]> = {};
    const nowMs = Date.now();
    for (const s of settled) {
      if (!s.error && s.items) {
        resolved.current.add(s.teamId);
        if (s.complete === false || (s.skippedLanes && s.skippedLanes.length > 0)) {
          nextSkipped[s.teamId] = s.skippedLanes ?? [];
        } else {
          recordProposalComplete(s.teamId, nowMs);
        }
      }
    }
    setSkippedByTeam(nextSkipped);
    mergeProposalIncompleteForTeams(teamIds, nextSkipped, failed.size > 0, [...failed]);
    setErrors(Object.fromEntries(settled.filter((s) => s.error).map((s) => [s.teamId, s.error!])));
    // A failed Squad keeps its last rows rather than flickering to zero.
    setRows((prev) => mergeWaiting(prev, [...prev.filter((r) => failed.has(r.teamId)), ...fresh], touched.current));
  }, [teamIds]);

  useEffect(() => {
    const unregisterFetcher = typeof fetch === "function" && teamIds.length > 0 ? registerProposalFetcher(teamIds) : () => {};
    void load(false);
    const h = window.setInterval(() => void load(false), POLL_MS);
    return () => { window.clearInterval(h); abortRef.current?.abort(); unregisterFetcher(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const lastReloadSeq = useRef(reloadSeq);
  useEffect(() => {
    if (reloadSeq === lastReloadSeq.current) return;
    lastReloadSeq.current = reloadSeq;
    void load(true);
  }, [reloadSeq, load]);

  const [done, setDone] = useState<ReadonlySet<string>>(new Set());  // cards that no longer need action (authorized)
  const needs = useCallback((r: WaitingRow) => !done.has(waitingKey(r)), [done]);
  const shown = useMemo(() => visibleWaiting(rows, visibleIds, dismissed), [rows, visibleIds, dismissed]);
  const shownNeeding = useMemo(() => shown.filter(needs), [shown, needs]);
  const hiddenInfo = useMemo(() => {
    const byTeam: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      if (errors[r.teamId]) continue;
      if (dismissed.has(waitingKey(r)) || !needs(r)) continue;
      if (visibleIds.has(r.teamId.toLowerCase())) continue;
      byTeam[r.teamId] = (byTeam[r.teamId] ?? 0) + 1;
      total += 1;
    }
    return { byTeam, total };
  }, [rows, errors, visibleIds, dismissed, needs]);
  const hidden = hiddenInfo.total;
  const groups = useMemo(() => groupWaiting(shown), [shown]);
  const doneRows = shown.filter((r) => !needs(r));
  // Counts per Squad for the project pills and the Decide summary: every fresh row that still needs action, filter-independent.
  const byTeam = useMemo(() => {
    const out: Record<string, number> = {};
    for (const r of rows) {
      if (errors[r.teamId]) continue;
      if (!dismissed.has(waitingKey(r)) && !done.has(waitingKey(r))) out[r.teamId.toLowerCase()] = (out[r.teamId.toLowerCase()] ?? 0) + 1;
    }
    return out;
  }, [rows, errors, dismissed, done]);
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
  const incompleteTeams = Object.keys(skippedByTeam);
  const anyIncomplete = incompleteTeams.length > 0;
  const isPartial = anyError || anyIncomplete;
  const allSkippedLabels = incompleteTeams.flatMap((t) =>
    skippedByTeam[t].map((lane) => {
      const laneLabel = laneNameOf?.(t, lane) ?? lane;
      return teamIds.length > 1 ? `${nameOf?.(t) ?? t}/${laneLabel}` : laneLabel;
    }),
  );
  const freshShownCount = shownNeeding.filter((r) => !errors[r.teamId]).length;
  const hasStaleShown = shownNeeding.some((r) => Boolean(errors[r.teamId]));
  const countLabel = isPartial ? (freshShownCount > 0 ? `${freshShownCount}+` : "—") : shownNeeding.length;
  if (shown.length === 0 && hidden === 0 && !anyError && !anyIncomplete) return null;
  return (
    <section className="boring-proposals-waiting" data-testid="boring-proposals-waiting" aria-label="Proposals waiting for you">
      <div className="boring-decision-section-head">
        <h2 className="boring-decision-section-title">Proposals waiting for you · <span data-testid="boring-proposals-waiting-count" title={isPartial && freshShownCount > 0 ? `At least ${freshShownCount}; some proposals couldn't be checked` : undefined}>{countLabel}</span></h2>
        {!(hideIncompleteNotice && isPartial) && (
          <button type="button" className="boring-decision-refresh" data-testid="boring-proposals-waiting-refresh" onClick={() => void load(true)}>{isPartial ? "Retry proposals" : "Refresh proposals"}</button>
        )}
      </div>
      {hidden > 0 && (
        <p className="boring-decision-section-meta" data-testid="boring-proposals-waiting-hidden">
          {hidden} more in projects hidden by the filter.
        </p>
      )}
      {!hideIncompleteNotice && anyIncomplete && !anyError && (
        <p role="status" className="proposal-apply-error" data-testid="boring-proposals-waiting-incomplete" data-last-complete-at={lastCompleteAt === null ? undefined : String(lastCompleteAt)}>
          {formatIncompleteProposalsNote(allSkippedLabels, lastCompleteAt, Date.now(), { knownCount: freshShownCount, hasStaleRows: hasStaleShown })}
        </p>
      )}
      {!hideIncompleteNotice && anyError && errorTeams.length === 0 && (
        <p role="alert" className="proposal-apply-error" data-testid="boring-proposals-waiting-error" data-last-complete-at={lastCompleteAt === null ? undefined : String(lastCompleteAt)}>
          {formatProposalsErrorNote(lastCompleteAt, Date.now(), { knownCount: freshShownCount, hasStaleRows: hasStaleShown })}
        </p>
      )}
      {!hideIncompleteNotice && errorTeams.map((t) => (
        <p key={t} role="alert" className="proposal-apply-error" data-testid="boring-proposals-waiting-error" data-last-complete-at={lastCompleteAt === null ? undefined : String(lastCompleteAt)}>
          Couldn&apos;t read proposals in {nameOf?.(t) ?? t}. {shownNeeding.some((r) => r.teamId === t) ? "Showing cached proposals (may be out of date). " : ""}{lastCompleteAt === null ? "It hasn't loaded successfully yet." : `Last complete refresh ${formatCompleteAge(lastCompleteAt)}.`}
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
          const groupRows = g.rows.filter(needs);
          const n = groupRows.filter((r) => !errors[r.teamId]).length;
          const groupPartial = Boolean(skippedByTeam[g.teamId]?.length || errors[g.teamId]);
          const groupCountLabel = groupPartial ? (n > 0 ? `${n}+` : "—") : n;
          return [
            <h3 key={`h:${g.teamId}`} className="boring-proposals-waiting-squad" data-testid={`boring-proposals-waiting-group-${g.teamId}`}>
              {nameOf?.(g.teamId) ?? g.teamId} · <span data-testid={`boring-proposals-waiting-group-count-${g.teamId}`} title={groupPartial && n > 0 ? `At least ${n}; some proposals couldn't be checked` : undefined}>{groupCountLabel}</span> {n === 1 && !groupPartial ? "proposal" : "proposals"}
            </h3>,
            ...groupRows.map(card),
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
