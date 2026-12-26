import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatSkipUntil,
  OwnerActionCard,
  parseCardExpiryMs,
  refreshDecisions,
  useDecideOwnsAction,
  type DecisionItem,
  type WaiverResult,
} from "./BoringDecisionDesk";
import { getTeams, type TeamView } from "./teams";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import "./chatReviewWaiverCard.css";

const NY_CARD_ID_RE = /\bny-[0-9a-f]{20}\b/gi;
const SETTLE_MS = 2_500;

export type RetainedWaiverOutcome =
  | { kind: "done"; result: WaiverResult }
  | { kind: "audit"; result: WaiverResult }
  | { kind: "gone" }
  | { kind: "expired" };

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
  const host = document.querySelector<HTMLElement>(`[data-owner-action-card="${safe}"][data-surface="decide"]`);
  if (host) {
    host.scrollIntoView?.({ block: "center" });
    const firstBtn = host.querySelector<HTMLElement>("button:not(:disabled)");
    firstBtn?.focus({ preventScroll: true });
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

/**
 * Inline chat card for a live, server-validated review-waiver decision item.
 * Never displays raw card IDs, never constructs fields from message prose,
 * and respects owner role + read-only mode.
 */
export function ChatReviewWaiverCard({
  item,
  phoneChat = false,
  outcome,
  onOutcome,
}: {
  item: DecisionItem;
  phoneChat?: boolean;
  outcome?: RetainedWaiverOutcome;
  onOutcome?: (next: RetainedWaiverOutcome) => void;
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

  const sectionRef = useRef<HTMLElement>(null);
  const liveHeightRef = useRef(0);
  const [reservedHeight, setReservedHeight] = useState<number | null>(null);
  const [settled, setSettled] = useState(false);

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
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => captureLiveHeight());
    ro.observe(el);
    return () => ro.disconnect();
  }, [outcome, captureLiveHeight]);

  const recordOutcome = useCallback((next: RetainedWaiverOutcome) => {
    captureLiveHeight();
    setReservedHeight((prev) => prev ?? (liveHeightRef.current > 0 ? liveHeightRef.current : null));
    setSettled(false);
    onOutcome?.(next);
  }, [captureLiveHeight, onOutcome]);

  useEffect(() => {
    if (!outcome || outcome.kind === "audit") {
      setSettled(false);
      return;
    }
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [outcome]);

  if (!canDecide) return null;

  const reservedStyle = reservedHeight !== null ? { minHeight: `${reservedHeight}px` } : undefined;
  const expiresAtMs = parseCardExpiryMs(item);
  const alreadyExpired = !outcome && expiresAtMs !== null && expiresAtMs <= Date.now();

  if (outcome && settled && outcome.kind !== "audit") {
    const line = outcome.kind === "done"
      ? formatSettledDoneLine(outcome.result, laneLabel || teamLabel)
      : outcome.kind === "gone"
      ? ["Review skip no longer open", branch || workLabel].filter(Boolean).join(" · ")
      : ["Review skip request ended", branch || workLabel].filter(Boolean).join(" · ");
    return (
      <div className="tl-waiver-slot" style={reservedStyle}>
        <section
          ref={sectionRef}
          className="tl-waiver-card tl-waiver-card-settled"
          data-testid="tl-waiver-card"
          data-waiver-state="settled"
          data-waiver-outcome={outcome.kind}
          aria-label="Review skip result"
        >
          <p className="tl-waiver-card-status" role="status">{line}</p>
        </section>
      </div>
    );
  }

  if ((decideOwns && !outcome && !alreadyExpired)) {
    return (
      <div className="tl-waiver-slot">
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
            className="tl-waiver-open-decide"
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
    <div className="tl-waiver-slot" style={reservedStyle}>
      <section
        ref={sectionRef}
        className="tl-waiver-card"
        data-testid="tl-waiver-card"
        data-waiver-state={outcome?.kind ?? (alreadyExpired ? "expired" : undefined)}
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
          onWaiverExpired={() => {
            recordOutcome({ kind: "expired" });
          }}
        />
      </section>
    </div>
  );
}
