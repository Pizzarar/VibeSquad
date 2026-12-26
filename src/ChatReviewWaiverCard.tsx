import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  formatSkipUntil,
  isOwnerCardVisible,
  OwnerActionCard,
  refreshDecisions,
  useDecideOwnsAction,
  type DecisionItem,
  type WaiverResult,
} from "./BoringDecisionDesk";
import { getTeams, type TeamView } from "./teams";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import "./chatReviewWaiverCard.css";

const NY_CARD_ID_RE = /\bny-[0-9a-f]{20}\b/gi;
const SETTLE_MS = 800;

export type RetainedWaiverOutcome =
  | { kind: "done"; result: WaiverResult }
  | { kind: "audit"; result: WaiverResult }
  | { kind: "gone" }
  | { kind: "unconfirmed" };

const isStickyOutcome = (outcome: RetainedWaiverOutcome): boolean =>
  outcome.kind === "audit" || outcome.kind === "unconfirmed";

/** Extract unique lowercase server-format ny-... decision card IDs mentioned in message text. */
export function extractWaiverCardIds(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(NY_CARD_ID_RE)) {
    const id = match[0].toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Filter live open decisions down to server-validated review-waiver cards in the given Squad. */
export function indexOpenWaiverDecisions(
  openDecisions: readonly DecisionItem[],
  teamId: string | undefined,
): Map<string, DecisionItem> {
  const map = new Map<string, DecisionItem>();
  if (!teamId) return map;
  const want = teamId.toLowerCase();
  for (const item of openDecisions) {
    if (!item || typeof item.id !== "string") continue;
    const id = item.id.toLowerCase();
    if (!/^ny-[0-9a-f]{20}$/.test(id)) continue;
    if (item.action?.verb !== "review-waiver") continue;
    if (typeof item.squad !== "string" || item.squad.toLowerCase() !== want) continue;
    if (!map.has(id)) map.set(id, item);
  }
  return map;
}

function viewForSquad(teamId: string): TeamView[] {
  const team = getTeams().find((t) => t.id.toLowerCase() === teamId.toLowerCase());
  if (!team) return [];
  return [{
    team,
    members: [],
    lanes: team.lanes.map((lane) => ({
      lane,
      lead: null,
      duplicateLeads: [],
      brainstorm: null,
      duplicateBrainstorms: [],
      topicBrainstorms: [],
      members: [],
    })),
    needsYou: 0,
    running: 0,
    unsorted: [],
  }];
}

function openInDecide(cardId: string, squad: string) {
  const safe = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(cardId) : cardId;
  const hosts = document.querySelectorAll<HTMLElement>(`[data-owner-action-card="${safe}"][data-surface="decide"]`);
  for (const host of hosts) {
    if (!isOwnerCardVisible(host)) continue;
    host.scrollIntoView?.({ block: "center" });
    if (!host.hasAttribute("tabindex")) host.tabIndex = -1;
    host.focus({ preventScroll: true });
    return;
  }
  const params = new URLSearchParams(window.location.search);
  params.set("view", "decisions");
  if (squad) params.set("team", squad);
  params.delete("agent");
  params.delete("focus");
  window.location.assign(`${window.location.pathname}?${params.toString()}`);
}

function formatSettledDoneLine(result: WaiverResult, fallbackLabel: string): string {
  const target = result.target;
  const what = target.branch || target.promiseRef || fallbackLabel;
  const uses = typeof result.maxUses === "number" && Number.isSafeInteger(result.maxUses) && result.maxUses >= 1
    ? (result.maxUses === 1 ? "once" : `${result.maxUses} times`)
    : "";
  const until = typeof result.expires === "number" && Number.isFinite(result.expires)
    ? `until ${formatSkipUntil(result.expires)}`
    : "";
  return ["Review skip allowed", what, uses, until].filter(Boolean).join(" · ");
}

function ensureCardVisible(el: HTMLElement | null, onScrollUp?: () => void, alwaysUnpin = false, alignEnd = false) {
  if (alwaysUnpin) onScrollUp?.();
  if (!el) return;
  const tl = el.closest(".timeline") as HTMLElement | null;
  if (!tl) {
    el.scrollIntoView?.({ block: "nearest" });
    return;
  }
  if (alignEnd) {
    const tr = tl.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const belowCard = tl.scrollHeight - (tl.scrollTop + (er.bottom - tr.top));
    if (er.height + belowCard + 8 <= tl.clientHeight) {
      tl.scrollTop = Math.max(0, tl.scrollHeight - tl.clientHeight);
      return;
    }
  }
  const tr = tl.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  const pad = 8;
  if (er.top < tr.top + pad) {
    // Disengage auto-follow before Timeline's MutationObserver runs stickToBottom().
    onScrollUp?.();
    tl.scrollTop = Math.max(0, tl.scrollTop - ((tr.top + pad) - er.top));
  } else if (er.bottom > tr.bottom - pad) {
    tl.scrollTop += er.bottom - (tr.bottom - pad);
  }
}

/** Non-interactive notice for read-only viewers so an inline ny- reference is never unexplained. */
export function ChatReviewWaiverReadOnly() {
  return (
    <div className="tl-waiver-slot">
      <div
        className="tl-waiver-card tl-waiver-card-readonly"
        data-testid="tl-waiver-card-readonly"
        aria-label="Review skip request"
      >
        <p className="tl-waiver-card-status">Only the owner device can allow this.</p>
      </div>
    </div>
  );
}

/**
 * Inline chat card for a live, server-validated review-waiver decision item.
 * Never displays raw card IDs, never constructs fields from message prose,
 * and respects owner role + read-only mode.
 */
export function ChatReviewWaiverCard({
  item,
  phoneChat = false,
  outcome,
  stillOpen,
  decisionsKnown,
  onOutcome,
  onClearOutcome,
  onRevealResult,
}: {
  item: DecisionItem;
  phoneChat?: boolean;
  outcome?: RetainedWaiverOutcome;
  stillOpen?: boolean;
  decisionsKnown?: boolean;
  onOutcome?: (next: RetainedWaiverOutcome) => void;
  onClearOutcome?: () => void;
  onRevealResult?: () => void;
}) {
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canDecide = role === "owner" && !readOnly;
  const decideOwns = useDecideOwnsAction(item.id);
  const views = useMemo(() => viewForSquad(item.squad), [item.squad]);
  const teamLabel = views[0]?.team.name || item.squadName || item.squad;
  const laneLabel = views[0]?.team.lanes.find((l) => l.id === item.lane)?.name || item.lane;
  const branch = typeof item.action?.args?.branch === "string" ? item.action.args.branch : "";
  const workLabel = [teamLabel, laneLabel, branch].filter(Boolean).join(" · ");

  const slotRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const resultFocusRef = useRef<HTMLParagraphElement>(null);
  const liveHeightRef = useRef(0);
  const collapseAnchorRef = useRef<{ prevSlotHeight: number; slotAboveViewport: boolean; prevScrollTop: number } | null>(null);
  const recordedLocallyRef = useRef(false);
  const prevOutcomeRef = useRef<RetainedWaiverOutcome | undefined>(outcome);
  const shouldFocusOutcomeRef = useRef(false);
  const [reservedHeight, setReservedHeight] = useState<number | null>(null);
  const [alignEnd, setAlignEnd] = useState(false);
  const [settled, setSettled] = useState(() => Boolean(outcome && !isStickyOutcome(outcome)));
  const unconfirmedResolved = Boolean(outcome?.kind === "unconfirmed" && decisionsKnown && stillOpen === false);

  const captureLiveHeight = useCallback(() => {
    if (outcome) return;
    const el = sectionRef.current;
    if (!el) return;
    // Never overwrite with a shorter height while an async preview/run request has collapsed the confirm UI.
    if (el.querySelector("button:disabled")) return;
    const h = el.getBoundingClientRect().height;
    if (h > 0) liveHeightRef.current = Math.ceil(h);
  }, [outcome]);

  const lockHeightForAction = useCallback((el: HTMLElement | null) => {
    if (!el || outcome) return;
    const h = el.getBoundingClientRect().height;
    if (h > 0) {
      const ceil = Math.ceil(h);
      liveHeightRef.current = ceil;
      setReservedHeight(ceil);
    }
  }, [outcome]);

  useEffect(() => {
    if (outcome) return;
    const el = sectionRef.current;
    if (!el) return;
    captureLiveHeight();
    let active = true;
    void document.fonts?.ready?.then(() => { if (active) captureLiveHeight(); });
    if (typeof ResizeObserver === "undefined") return () => { active = false; };
    const ro = new ResizeObserver(() => captureLiveHeight());
    ro.observe(el);
    return () => { active = false; ro.disconnect(); };
  }, [outcome, captureLiveHeight]);

  const recordOutcome = useCallback((next: RetainedWaiverOutcome) => {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    shouldFocusOutcomeRef.current = !active
      || active === document.body
      || active === document.documentElement
      || Boolean(sectionRef.current?.contains(active));
    recordedLocallyRef.current = true;
    captureLiveHeight();
    const reserve = liveHeightRef.current > 0 ? liveHeightRef.current : null;
    setReservedHeight((prev) => prev ?? reserve);
    if (reserve !== null) {
      const slot = slotRef.current;
      const tl = slot?.closest(".timeline") as HTMLElement | null;
      const cs = tl && typeof getComputedStyle === "function" ? getComputedStyle(tl) : null;
      const isBottomAligned = Boolean(cs && /end/.test(cs.justifyContent));
      const estimatedDelta = Math.max(0, reserve - 68);
      const nextScrollHeight = tl ? tl.scrollHeight - estimatedDelta : 0;
      const nextMaxScrollTop = tl ? Math.max(0, nextScrollHeight - tl.clientHeight) : 0;
      // Align the transient result card to flex-end whenever collapsing the reserve will clamp
      // scrollTop down or trigger safe flex-end bottom alignment, preventing a delayed jump at 0.8s.
      setAlignEnd(Boolean(tl && (nextMaxScrollTop < tl.scrollTop - 2 || (isBottomAligned && nextScrollHeight <= tl.clientHeight + 2))));
    } else {
      setAlignEnd(false);
    }
    setSettled(false);
    onOutcome?.(next);
  }, [captureLiveHeight, onOutcome]);

  const releaseReserve = useCallback(() => {
    const slot = slotRef.current;
    const tl = slot?.closest(".timeline") as HTMLElement | null;
    if (slot && tl) {
      const tr = tl.getBoundingClientRect();
      const sr = slot.getBoundingClientRect();
      collapseAnchorRef.current = {
        prevSlotHeight: sr.height,
        slotAboveViewport: sr.bottom <= tr.top + 1,
        prevScrollTop: tl.scrollTop,
      };
    }
    setAlignEnd(false);
    setReservedHeight(null);
  }, []);

  useEffect(() => {
    if (!outcome) {
      setSettled(false);
      return;
    }
    // Remounted cards with a retained outcome start settled/unreserved so they never show a blank gap or buttons.
    if (!recordedLocallyRef.current) {
      if (!isStickyOutcome(outcome)) setSettled(true);
      setReservedHeight(null);
      return;
    }
    const timer = window.setTimeout(() => {
      if (!isStickyOutcome(outcome)) setSettled(true);
      releaseReserve();
    }, SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [outcome, releaseReserve]);

  // While waiting on an unconfirmed outcome, re-check the live decisions feed when the owner returns.
  useEffect(() => {
    if (outcome?.kind !== "unconfirmed" || unconfirmedResolved || typeof window === "undefined") return;
    const onReturn = () => { void refreshDecisions(); };
    const onVis = () => { if (document.visibilityState === "visible") void refreshDecisions(); };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [outcome?.kind, unconfirmedResolved]);

  const onRevealResultRef = useRef(onRevealResult);
  onRevealResultRef.current = onRevealResult;

  // Compensate scroll when the temporary height reserve collapses so reading below is never yanked.
  useLayoutEffect(() => {
    const anchor = collapseAnchorRef.current;
    if (!anchor || reservedHeight !== null) return;
    collapseAnchorRef.current = null;
    const slot = slotRef.current;
    const tl = slot?.closest(".timeline") as HTMLElement | null;
    if (!slot || !tl) return;
    if (anchor.slotAboveViewport) {
      const nextSlotHeight = slot.getBoundingClientRect().height;
      const delta = anchor.prevSlotHeight - nextSlotHeight;
      if (delta > 0) tl.scrollTop = Math.max(0, anchor.prevScrollTop - delta);
    } else {
      ensureCardVisible(sectionRef.current, onRevealResultRef.current, true);
    }
  }, [reservedHeight]);

  const alignEndRef = useRef(false);
  alignEndRef.current = alignEnd;

  // Immediately after a local action resolves, move focus to the result (never stealing from the composer)
  // and scroll the entire result card into view inside the timeline scroller.
  useLayoutEffect(() => {
    const hadOutcome = Boolean(prevOutcomeRef.current);
    prevOutcomeRef.current = outcome;
    if (!outcome || hadOutcome || !recordedLocallyRef.current) return;
    const shouldFocus = shouldFocusOutcomeRef.current;
    shouldFocusOutcomeRef.current = false;
    if (shouldFocus) {
      const active = document.activeElement;
      const safeToFocus = !active
        || active === document.body
        || active === document.documentElement
        || Boolean(sectionRef.current?.contains(active));
      if (safeToFocus) resultFocusRef.current?.focus({ preventScroll: true });
    }
    ensureCardVisible(sectionRef.current, onRevealResultRef.current, true, alignEndRef.current);
  }, [outcome]);

  const outcomeLine = useMemo(() => {
    if (!outcome) return "";
    if (outcome.kind === "done") {
      return settled
        ? formatSettledDoneLine(outcome.result, laneLabel || teamLabel)
        : "Review skip allowed.";
    }
    if (outcome.kind === "gone") {
      return settled
        ? ["Review skip no longer open", branch || workLabel, "nothing to do"].filter(Boolean).join(" · ")
        : "This request is no longer open. It may already be answered, expired, or withdrawn. Nothing to do.";
    }
    if (outcome.kind === "unconfirmed") {
      return unconfirmedResolved
        ? "This request is no longer open. Open in Decide to check the result, or clear this note."
        : "Not confirmed. Open in Decide to see if it was allowed.";
    }
    return "This ran, but the result was not saved. Open in Decide and ask the Overlord to check it before dismissing.";
  }, [outcome, settled, unconfirmedResolved, laneLabel, teamLabel, branch, workLabel]);

  const liveAnnouncement = useMemo(() => {
    if (!outcome) return "";
    if (outcome.kind === "done") return formatSettledDoneLine(outcome.result, laneLabel || teamLabel);
    if (outcome.kind === "gone") return "This request is no longer open. It may already be answered, expired, or withdrawn. Nothing to do.";
    if (outcome.kind === "unconfirmed") {
      return unconfirmedResolved
        ? "This request is no longer open. Open in Decide to check the result, or clear this note."
        : "Not confirmed. Open in Decide to see if it was allowed.";
    }
    return "This ran, but the result was not saved. Open in Decide and ask the Overlord to check it before dismissing.";
  }, [outcome, unconfirmedResolved, laneLabel, teamLabel]);

  if (!canDecide) return null;

  const reservedStyle = reservedHeight !== null ? { minHeight: `${reservedHeight}px` } : undefined;
  const liveRegion = (
    <div
      className="tl-waiver-live"
      data-testid="tl-waiver-live"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      {liveAnnouncement}
    </div>
  );

  // Never mount interactive OwnerActionCard once an outcome (done, gone, audit, or unconfirmed) is recorded —
  // including after remounts caused by backstage folding, chat collapse, or history shifts.
  if (outcome) {
    const isSettled = settled && !isStickyOutcome(outcome);
    const className = isSettled
      ? "tl-waiver-card tl-waiver-card-settled"
      : outcome.kind === "done"
        ? "tl-waiver-card tl-waiver-card-settled"
        : "tl-waiver-card";
    return (
      <div className={alignEnd && reservedHeight !== null ? "tl-waiver-slot tl-waiver-slot-align-end" : "tl-waiver-slot"} ref={slotRef} style={reservedStyle}>
        {liveRegion}
        <section
          ref={sectionRef}
          className={className}
          data-testid="tl-waiver-card"
          data-waiver-state={unconfirmedResolved ? "resolved" : isSettled ? "settled" : outcome.kind}
          data-waiver-outcome={outcome.kind}
          aria-label="Review skip result"
        >
          {!isSettled && outcome.kind !== "done" && (
            <div className="tl-waiver-card-head">
              <strong className="tl-waiver-card-title">
                {outcome.kind === "audit"
                  ? "Review skip ran — result not saved"
                  : outcome.kind === "unconfirmed"
                    ? (unconfirmedResolved ? "Review skip no longer open" : "Review skip not confirmed")
                    : "Review skip no longer open"}
              </strong>
              {workLabel && <span className="tl-waiver-card-meta">{workLabel}</span>}
            </div>
          )}
          <p
            ref={resultFocusRef}
            tabIndex={-1}
            className={outcome.kind === "done" || unconfirmedResolved ? "tl-waiver-card-status" : "boring-owner-alert tl-waiver-result-alert"}
            role={outcome.kind === "done" || unconfirmedResolved ? undefined : "alert"}
          >
            {outcomeLine}
          </p>
          {isStickyOutcome(outcome) && (
            <div className="boring-decision-choices">
              <button
                type="button"
                data-testid="tl-waiver-open-decide"
                onClick={() => openInDecide(item.id, item.squad)}
              >
                Open in Decide
              </button>
              {unconfirmedResolved && onClearOutcome && (
                <button
                  type="button"
                  data-testid="tl-waiver-clear"
                  onClick={onClearOutcome}
                >
                  Clear
                </button>
              )}
            </div>
          )}
        </section>
      </div>
    );
  }

  if (decideOwns) {
    return (
      <div className="tl-waiver-slot" ref={slotRef}>
        {liveRegion}
        <section
          ref={sectionRef}
          className="tl-waiver-card tl-waiver-card-linked"
          data-testid="tl-waiver-card-linked"
          aria-label="Review skip request"
        >
          <div className="tl-waiver-card-head">
            <strong className="tl-waiver-card-title">Review skip waiting in Decide</strong>
            {workLabel && <span className="tl-waiver-card-meta">{workLabel}</span>}
          </div>
          <button
            type="button"
            data-testid="tl-waiver-open-decide"
            onClick={() => openInDecide(item.id, item.squad)}
          >
            Open in Decide
          </button>
        </section>
      </div>
    );
  }

  return (
    <div className="tl-waiver-slot" ref={slotRef} style={reservedStyle}>
      {liveRegion}
      <section
        ref={sectionRef}
        className="tl-waiver-card"
        data-testid="tl-waiver-card"
        aria-label="Review skip request"
        onPointerDownCapture={(ev) => {
          const btn = (ev.target as HTMLElement | null)?.closest?.("button");
          if (btn?.classList.contains("boring-waiver-approve") || (ev.target as HTMLElement | null)?.closest?.('[data-testid="phone-action-slide"]')) {
            lockHeightForAction(sectionRef.current);
          } else {
            captureLiveHeight();
          }
        }}
        onClickCapture={(ev) => {
          const btn = (ev.target as HTMLElement | null)?.closest?.("button");
          if (btn?.classList.contains("boring-waiver-approve")) {
            lockHeightForAction(sectionRef.current);
          } else {
            captureLiveHeight();
          }
        }}
      >
        <div className="tl-waiver-card-head">
          <strong className="tl-waiver-card-title">Allow a review skip?</strong>
          {workLabel && <span className="tl-waiver-card-meta">{workLabel}</span>}
        </div>
        <OwnerActionCard
          plain
          slotSurface="chat"
          slideConfirm={phoneChat}
          views={views}
          item={item}
          onSweep={() => {}}
          onCatchUp={() => {}}
          onOpenDecide={() => openInDecide(item.id, item.squad)}
          onWaiver={(result) => {
            recordOutcome({ kind: result.auditWarning ? "audit" : "done", result });
            void refreshDecisions();
          }}
          onWaiverGone={() => {
            recordOutcome({ kind: "gone" });
          }}
          onWaiverUnconfirmed={() => {
            recordOutcome({ kind: "unconfirmed" });
            void refreshDecisions();
          }}
        />
      </section>
    </div>
  );
}
