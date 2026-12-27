import { SourceChatChip } from "./ContextChip";
import { decodeChatTransfer } from "./contextChipLogic";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PaseoAgent } from "./agentTypes";
import { DEMO } from "./demoFlag";
import { LaneStageBadges, useLaneStages } from "./LaneStageBadges";
import { useDraft } from "./drafts";
import { useFoldReady } from "./oneChatFoldReady";
import { openAgentInTab } from "./panes";
import { getTeams, useTeams } from "./teams";
import { auditCardPin, laneDisplayName, type Pin } from "./pins";
import { isRemote } from "./remoteSession";
import type { TeamView } from "./teams";
import { cardTypeLabel } from "./inboxCardType";
import { CardPayloadLine } from "./CardPayloadLine";
import type { InboxCard, InboxScope, TeamDef } from "./types";

export function isTouchMobileLayout(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return (
    window.matchMedia("(max-width: 600px)").matches ||
    (window.matchMedia("(pointer: coarse)").matches && window.innerWidth <= 900)
  );
}

/** R14-1: inbox card reveal scroll should be instant under reduced motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function isImeComposing(e: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  return Boolean(
    e.isComposing ||
      e.nativeEvent?.isComposing ||
      (e as any).keyCode === 229 ||
      (e.nativeEvent as any)?.keyCode === 229,
  );
}

export function shouldComposerSubmit(e: React.KeyboardEvent): boolean {
  if (e.key !== "Enter" && e.code !== "Enter" && e.code !== "NumpadEnter") return false;
  if (isImeComposing(e)) return false;
  if (e.ctrlKey || e.metaKey) return true;
  if (e.shiftKey || e.altKey) return false;
  return !isTouchMobileLayout();
}

export const INBOX_LANES = ["main-game", "ui-lab", "plugins", "vibesquad", "site-polish"] as const;
export const INBOX_SCOPES: InboxScope[] = ["art", "mechanic", "plugin", "UI", "infra", "docs", "other"];

const LANE_COLORS: Record<string, string> = {
  "main-game": "#e8a33d",
  "ui-lab": "#ff9e3d",
  plugins: "#7c9cf5",
  vibesquad: "#b07cf5",
  "site-polish": "#5cc9a7",
};

export function laneColor(laneId: string): string {
  return LANE_COLORS[laneId] ?? "#00f0ff";
}

// ---- Shared reactive Inbox store (syncs Sidebar badge, AgentDrawer dump, and TeamPage panel) ----

const DEMO_INBOX_KEY = "vibesquad.demo.inbox";
const INBOX_OPEN_KEY = "vibesquad.inbox.open";

// Seeded the first time the demo inbox is read so `` `idea-N` `` refs (PLAN_CONTEXT_REFS R1) can resolve in ?demo.
const DEMO_INBOX_SEED: InboxCard[] = [
  {
    id: "idea-729",
    text: "Context refs in chat: when an agent reply says \"my last message\" or points at an earlier turn or card, render it as a link (msg:-N / idea-N); hover/tap shows a compact popover with that message or card.",
    title: "Context refs in chat",
    teamId: "vibesquad",
    laneId: "ui-bois",
    scope: "UI",
    status: "parked",
    createdAt: new Date(Date.now() - 9 * 86_400_000).toISOString(),
    updatedAt: new Date(Date.now() - 9 * 86_400_000).toISOString(),
  },
];

let cardsState: InboxCard[] = [];
let inboxOpenState: boolean = (() => {
  try {
    return localStorage.getItem(INBOX_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
})();
let lastNoticeState = "";
let inboxLoadErrorState = "";
const listeners = new Set<() => void>();

function emitInbox() {
  listeners.forEach((l) => l());
}

export function subscribeInbox(l: () => void): () => void {
  listeners.add(l);
  return () => void listeners.delete(l);
}

export function getInboxCardsSnapshot(): InboxCard[] {
  return cardsState;
}

export function getInboxOpenSnapshot(): boolean {
  return inboxOpenState;
}

export function getInboxNoticeSnapshot(): string {
  return lastNoticeState;
}

export function getInboxLoadErrorSnapshot(): string {
  return inboxLoadErrorState;
}

export function setInboxOpen(open: boolean) {
  inboxOpenState = open;
  try {
    localStorage.setItem(INBOX_OPEN_KEY, open ? "1" : "0");
  } catch {}
  emitInbox();
}

export function toggleInboxOpen() {
  setInboxOpen(!inboxOpenState);
}

export function openAndScrollToInbox() {
  setInboxOpen(true);
  if (typeof document !== "undefined") {
    setTimeout(() => {
      const el = document.querySelector('[data-testid="idea-inbox"]');
      if (el && typeof (el as HTMLElement).scrollIntoView === "function") {
        (el as HTMLElement).scrollIntoView({ behavior: "smooth", block: "start" });
      }
    }, 40);
  }
}

/** Open ideas: parked, or accepted from triage (still actionable). Rejected/archived/handed-off leave the list. */
const isOpenIdea = (c: InboxCard) => c.status === "parked" || c.status === "accepted";

const isDeferred = (card: InboxCard) => card.status === "parked" && Boolean(card.parkedAt);

export function useInboxCards(): InboxCard[] {
  return useSyncExternalStore(subscribeInbox, getInboxCardsSnapshot);
}

export function useInboxOpen(): boolean {
  return useSyncExternalStore(subscribeInbox, getInboxOpenSnapshot);
}

export function useInboxNotice(): string {
  return useSyncExternalStore(subscribeInbox, getInboxNoticeSnapshot);
}

export function useInboxLoadError(): string {
  return useSyncExternalStore(subscribeInbox, getInboxLoadErrorSnapshot);
}

let noticeTimer: ReturnType<typeof setTimeout> | null = null;
export function flashInboxNotice(msg: string) {
  lastNoticeState = msg;
  emitInbox();
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    lastNoticeState = "";
    emitInbox();
  }, 5000);
}

// A ref popover "Open in Inbox" (Normal mode) asks to open + highlight one card; the store carries the id
// to BoringAde (which flips to the overview's Idea Inbox tab) and to the IdeaInbox list (which flashes it).
let focusedCardId: string | null = null;
const focusListeners = new Set<() => void>();
function emitFocus() {
  focusListeners.forEach((l) => l());
}
export function focusInboxCard(id: string) {
  focusedCardId = id;
  emitFocus();
}
export function clearFocusedInboxCard() {
  focusedCardId = null;
  emitFocus();
}
export function subscribeFocusInboxCard(l: () => void): () => void {
  focusListeners.add(l);
  return () => void focusListeners.delete(l);
}
export const getFocusedInboxCardSnapshot = (): string | null => focusedCardId;
export function useFocusedInboxCard(): string | null {
  return useSyncExternalStore(subscribeFocusInboxCard, getFocusedInboxCardSnapshot);
}

// Fetch dedup: concurrent callers share one in-flight promise; `loadedOnce` lets a ref popover fetch once.
let inboxLoadedOnce = false;
let inboxFetch: Promise<InboxCard[]> | null = null;
export const isInboxLoadedOnce = () => inboxLoadedOnce;

export async function refreshInboxCards(): Promise<InboxCard[]> {
  if (DEMO) {
    try {
      let raw = localStorage.getItem(DEMO_INBOX_KEY);
      if (!raw) {
        raw = JSON.stringify(DEMO_INBOX_SEED);
        localStorage.setItem(DEMO_INBOX_KEY, raw);
      }
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) {
        inboxLoadErrorState = "Could not load Inbox (unexpected demo data).";
        emitInbox();
        return cardsState;
      }
      cardsState = parsed as InboxCard[];
      inboxLoadedOnce = true;
      inboxLoadErrorState = "";
      emitInbox();
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : String(err ?? "");
      inboxLoadErrorState = detail
        ? `Could not load Inbox (${detail}).`
        : "Could not load Inbox.";
      emitInbox();
    }
    return cardsState;
  }
  if (inboxFetch) return inboxFetch; // one in-flight fetch shared by every caller
  inboxFetch = (async () => {
    try {
      const res = await fetch("/__vibesquad/inbox");
      let body: { ok?: boolean; cards?: unknown; error?: unknown } | null = null;
      let parseFailed = false;
      try {
        body = await res.json();
      } catch {
        parseFailed = true;
      }
      if (res.ok && !parseFailed && body && Array.isArray(body.cards)) {
        cardsState = body.cards;
        inboxLoadedOnce = true;
        inboxLoadErrorState = "";
        emitInbox();
      } else {
        const serverError = typeof body?.error === "string" && body.error.trim() ? body.error.trim() : "";
        inboxLoadErrorState = serverError
          || (!res.ok ? `Could not load Inbox (HTTP ${res.status}).`
            : parseFailed ? "Could not load Inbox (invalid JSON response)."
            : "Could not load Inbox (unexpected response).");
        emitInbox();
      }
    } catch (err) {
      /* keep the last known cards; loadedOnce stays false so the next open retries */
      const detail = err instanceof Error && err.message ? err.message : String(err ?? "");
      inboxLoadErrorState = detail
        ? `Could not load Inbox (${detail}).`
        : "Could not load Inbox (network error).";
      emitInbox();
    } finally {
      inboxFetch = null;
    }
    return cardsState;
  })();
  return inboxFetch;
}

export async function parkIdeasInInbox(opts: {
  text?: string;
  ideas?: string[];
  teamId?: string;
  defaultLaneId?: string;
  laneId?: string;
  source?: string;
  splitDump?: boolean;
}): Promise<{ added: InboxCard[]; cards: InboxCard[]; summary: string }> {
  const { source, ...rest } = opts;
  const reqBody = isRemote()
    ? { ...rest, laneId: opts.laneId || opts.defaultLaneId }
    : { ...opts, laneId: opts.laneId || opts.defaultLaneId, ...(source !== undefined ? { source } : {}) };
  const res = await fetch("/__vibesquad/inbox", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(reqBody),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error ?? `Inbox park failed (${res.status})`);
  }
  const added: InboxCard[] = Array.isArray(body.added) ? body.added : [];
  const cards: InboxCard[] = Array.isArray(body.cards) ? body.cards : cardsState;
  const summary: string = body.summary || `parked ${added.length} ideas → Inbox`;
  if (Array.isArray(body.cards)) {
    inboxLoadedOnce = true;
    inboxLoadErrorState = "";
  }
  cardsState = cards;
  flashInboxNotice(summary);
  emitInbox();
  return { added, cards, summary };
}

export async function triageInbox(body: {
  action: "merge" | "bounce" | "update" | "delete" | "archive";
  targetId?: string;
  sourceIds?: string[];
  cardId?: string;
  teamId?: string;
  laneId?: string;
  scope?: InboxScope;
  /** parkedAt: null with status "parked" lifts an explicit park; the server sets the stamp itself otherwise. */
  patch?: Partial<Omit<InboxCard, "parkedAt">> & { parkedAt?: string | null };
  archive?: boolean;
}): Promise<{ card?: InboxCard; cards: InboxCard[] }> {
  const res = await fetch("/__vibesquad/inbox/triage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error ?? `Inbox triage failed (${res.status})`);
  }
  if (Array.isArray(data.cards)) {
    cardsState = data.cards;
    inboxLoadedOnce = true;
    inboxLoadErrorState = "";
    emitInbox();
  } else {
    await refreshInboxCards();
  }
  return { card: data.card, cards: cardsState };
}

/** Send = deliver: the card (and any merged sources) goes to its lane's live Buddy, or the Overlord when it has no lane. */
export async function sendInboxCardClient(opts: { cardId: string }): Promise<{ card: InboxCard; cards: InboxCard[]; already: boolean }> {
  const res = await fetch("/__vibesquad/inbox/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(opts),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error ?? `Send failed (${res.status})`);
  }
  if (Array.isArray(data.cards)) {
    cardsState = data.cards;
    inboxLoadedOnce = true;
    inboxLoadErrorState = "";
  } else if (data.card) {
    cardsState = cardsState.map((c) => (c.id === data.card.id ? data.card : c));
  }
  if (!data.already) flashInboxNotice(`Sent #${opts.cardId} → @${data.lane ?? data.card?.deliveredLane ?? "lane"}`);
  emitInbox();
  return { card: data.card, cards: cardsState, already: Boolean(data.already) };
}

export const SidebarInboxBadge = memo(function SidebarInboxBadge({ onSelect }: { onSelect?: () => void }) {
  const cards = useInboxCards();
  const loadError = useInboxLoadError();
  const loadedOnce = isInboxLoadedOnce();
  const open = useInboxOpen();
  const parkedCount = useMemo(() => cards.filter(isOpenIdea).length, [cards]);

  useEffect(() => {
    void refreshInboxCards();
  }, []);

  const badgeCount = loadError && !loadedOnce ? "!" : loadError ? `${parkedCount}!` : String(parkedCount);
  const title = loadError
    ? `Inbox load error: ${loadError}`
    : "Open Idea Inbox on Team Page (0 tokens while parked)";

  return (
    <button
      className={`btn ghost small sidebar-inbox-badge ${open ? "on" : ""}`}
      onClick={() => {
        if (onSelect) onSelect();
        else openAndScrollToInbox();
      }}
      title={title}
      data-testid="sidebar-inbox-badge"
    >
      <span>📥 Inbox ({badgeCount})</span>
    </button>
  );
});

/** True when a click landed on a control inside the card (checkbox, selects, buttons): those keep their own behaviour. */
export const isInboxControlClick = (target: EventTarget | null): boolean =>
  target instanceof Element && !!target.closest("button, select, input, label, a, textarea");

export const IdeaInbox = memo(function IdeaInbox({ team, view, onOpenLane }: { team: TeamDef; view?: TeamView; onOpenLane?: (pin: Pin) => void | Promise<unknown> }) {
  const open = useInboxOpen();
  const cards = useInboxCards();
  const loadError = useInboxLoadError();
  const loadedOnce = isInboxLoadedOnce();
  const notice = useInboxNotice();
  const [retrying, setRetrying] = useState(false);
  const [stageRefreshTick, setStageRefreshTick] = useState(0);
  const laneStages = useLaneStages(open, stageRefreshTick);
  const [draft, setDraft, clearDraft] = useDraft("inbox:draft");
  // One Chat fold F11 (idea-3240, flag vs.onechat.fold.f11, default ON): with One Chat on screen ideas are parked by typing `/idea <text>`
  // there, so the box is replaced by a hint. Live: the box comes back when One Chat's composer leaves the screen (minimizing the chat keeps
  // its composer, so the hint stays). A saved draft stays (flag-off undo) but the hidden box cannot send it.
  const parkInOneChat = useFoldReady("f11", open);
  const [laneFilter, setLaneFilter] = useState<string>("all");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [deferredOpen, setDeferredOpen] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);

  // R13-1: a ref popover's "Open in Inbox" (Normal mode) asks to reveal + flash one card.
  const focusedCard = useFocusedInboxCard();
  // R14-1/Code-M1: the highlight timer lives in a ref, so clearFocusedInboxCard (which re-runs this effect
  // and would run its cleanup) can't cancel the very timer that clears the highlight.
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!focusedCard) return;
    setInboxOpen(true);
    setDeferredOpen(true);
    setHighlightId(focusedCard);
    const id = focusedCard;
    if (highlightTimer.current != null) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlightId(null), 2000);
    requestAnimationFrame(() => {
      document.getElementById(`inbox-card-${id}`)?.scrollIntoView({
        block: "center",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    });
    clearFocusedInboxCard();
  }, [focusedCard]);
  useEffect(
    () => () => {
      if (highlightTimer.current != null) clearTimeout(highlightTimer.current);
    },
    [],
  );

  const openAuditChat = (pin: Pin) => {
    setError("");
    void Promise.resolve(onOpenLane?.(pin)).catch((e) => setError(`Could not open ${pin.lane.name}: ${e}`));
  };

  const handleSend = async (cardId: string) => {
    if (sendingId) return;
    setSendingId(cardId);
    setError("");
    try {
      await sendInboxCardClient({ cardId });
    } catch (e) {
      setError(String(e));
    } finally {
      setSendingId(null);
    }
  };

  const handleRetryLoad = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await refreshInboxCards();
    } finally {
      setRetrying(false);
    }
  };

  useEffect(() => {
    void refreshInboxCards();
    if (DEMO) return;
    const refreshWhenVisible = () => {
      if (document.hidden) return;
      void refreshInboxCards();
      setStageRefreshTick(tick => tick + 1);
    };
    const t = setInterval(refreshWhenVisible, 12_000);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, []);

  const parkedCards = useMemo(() => cards.filter(isOpenIdea), [cards]);
  useTeams();
  const laneName = (id: string) => laneDisplayName(getTeams(), id);
  const teamLaneIds = useMemo(() => new Set((team.lanes ?? []).map((l) => l.id.toLowerCase())), [team]);

  const filteredCards = useMemo(() => {
    if (laneFilter === "all") return parkedCards;
    if (laneFilter === "team") {
      return parkedCards.filter(
        (c) =>
          teamLaneIds.has(c.laneId.toLowerCase()) ||
          c.teamId.toLowerCase() === team.id.toLowerCase() ||
          false,
      );
    }
    return parkedCards.filter((c) => c.laneId.toLowerCase() === laneFilter.toLowerCase());
  }, [parkedCards, laneFilter, teamLaneIds, team.id]);

  const handlePark = useCallback(async () => {
    const trimmed = draft.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError("");
    try {
      await parkIdeasInInbox({
        text: trimmed,
        splitDump: true,
        defaultLaneId: team.lanes[0]?.id || "vibesquad",
        teamId: team.id,
        source: "ui",
      });
      clearDraft();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [draft, busy, team, clearDraft]);

  const handleBounce = async (cardId: string, newLane: string) => {
    if (!newLane) return;
    setError("");
    try {
      await triageInbox({ action: "bounce", cardId, teamId: team.id, laneId: newLane });
      flashInboxNotice(`Bounced #${cardId} → ${newLane}`);
    } catch (e) {
      setError(String(e));
    }
  };

  const handleMerge = async (targetId: string, sourceIds: string[]) => {
    if (!targetId || !sourceIds.length) return;
    setError("");
    try {
      const card = parkedCards.find((c) => c.id === targetId);
      await triageInbox({
        action: "merge",
        targetId,
        sourceIds,
        teamId: team.id,
        laneId: card?.laneId || team.lanes[0]?.id || "vibesquad",
      });
      setSelectedIds((prev) => prev.filter((id) => !sourceIds.includes(id) && id !== targetId));
      flashInboxNotice(`Merged ${sourceIds.map((s) => `#${s}`).join(", ")} → #${targetId}`);
    } catch (e) {
      setError(String(e));
    }
  };

  const handleDefer = async (card: InboxCard) => {
    setError("");
    setBusy(true);
    try {
      await triageInbox({ action: "update", cardId: card.id, patch: { status: "parked" } });
      setDeferredOpen(true);
      setSelectedIds(ids => ids.filter(id => id !== card.id));
      flashInboxNotice(`Deferred #${card.id}`);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleArchive = async (cardId: string) => {
    setError("");
    try {
      const card = parkedCards.find((c) => c.id === cardId);
      await triageInbox({
        action: "archive",
        cardId,
        teamId: team.id,
        laneId: card?.laneId || team.lanes[0]?.id || "vibesquad",
      });
      setSelectedIds((prev) => prev.filter((id) => id !== cardId));
      flashInboxNotice(`Archived #${cardId}`);
    } catch (e) {
      setError(String(e));
    }
  };

  const toggleSelect = (cardId: string) => {
    setSelectedIds((prev) => (prev.includes(cardId) ? prev.filter((id) => id !== cardId) : [...prev, cardId]));
  };

  const mergeSelected = async () => {
    if (selectedIds.length < 2) return;
    const [targetId, ...sourceIds] = selectedIds;
    await handleMerge(targetId, sourceIds);
  };

  const deferred = filteredCards.filter(isDeferred);
  const renderCards = (group: InboxCard[]) => group.map((card) => {
    const transfer = decodeChatTransfer(card.text);
    const relatedCard = card.relatedCardId
      ? parkedCards.find((c) => c.id === card.relatedCardId)
      : undefined;
    const otherCards = parkedCards.filter((c) => c.id !== card.id);
    const isSelected = selectedIds.includes(card.id);
    const isHighlighted = highlightId === card.id;
    const lColor = laneColor(card.laneId);

    const auditPin = view && onOpenLane ? auditCardPin(view, card) : null;
    return (
      <div
        key={card.id}
        id={`inbox-card-${card.id}`}
        className={`inbox-card ${isSelected ? "selected" : ""} ${isHighlighted ? "highlighted" : ""}`}
        data-testid={`inbox-card-${card.id}`}
        {...(auditPin && {
          role: "link",
          tabIndex: 0,
          title: `Open ${auditPin.lane.name} chat`,
          "data-audit-finding": "true",
          onClick: (e: React.MouseEvent) => {
            if (!isInboxControlClick(e.target)) openAuditChat(auditPin);
          },
          onKeyDown: (e: React.KeyboardEvent) => {
            if (e.key === "Enter" && e.target === e.currentTarget) openAuditChat(auditPin);
          },
        })}
      >
        <div className="inbox-card-top">
          <label className="inbox-card-check" title="Select to merge multiple cards">
            <input
              type="checkbox"
              checked={isSelected}
              onChange={() => toggleSelect(card.id)}
            />
            <span className="inbox-id-badge">#{card.id}</span>
          </label>
          <span
            className="inbox-lane-pill"
            style={{ color: lColor, borderColor: lColor }}
          >
            {laneName(card.laneId)}
          </span>
          <LaneStageBadges summary={laneStages?.[card.teamId]?.[card.laneId]} prefixLane />
          <span className={`inbox-scope-badge scope-${card.scope.toLowerCase()}`}>
            {card.scope}
          </span>
          {cardTypeLabel(card.cardType) && (
            <span className="inbox-scope-badge boring-decision-type-badge" data-testid="inbox-type-badge">
              {cardTypeLabel(card.cardType)}
            </span>
          )}
          <strong className="inbox-card-title">{card.title}</strong>
          {(card as { source?: string }).source === "alpha-tester" && (
            <span className="inbox-tester-badge" data-testid="inbox-tester-badge" title="Submitted by an alpha tester device">
              ALPHA TESTER
              {testerDeviceNameOf(card) ? ` · ${testerDeviceNameOf(card)}` : ""}
            </span>
          )}
          {card.status === "accepted" && <span className="inbox-merged-badge">accepted</span>}
          {card.mergedFromIds && card.mergedFromIds.length > 0 && (
            <span className="inbox-merged-badge" title={`Merged from: ${card.mergedFromIds.join(", ")}`}>
              merged ({card.mergedFromIds.map((id) => `#${id}`).join(", ")})
            </span>
          )}
          <div className="inbox-card-triage">
            {!isDeferred(card) && (
              <button type="button" className="btn small" disabled={busy}
                onClick={() => void handleDefer(card)} data-testid={`inbox-defer-${card.id}`}>Defer</button>
            )}
            {card.deliveredAt && card.deliveredTo ? (
              <button
                className="inbox-merged-badge inbox-delivered-tag"
                onClick={() => openAgentInTab(card.deliveredTo!)}
                title={`Delivered to ${card.deliveredToTitle || card.deliveredTo}: open the chat`}
                data-testid={`inbox-delivered-${card.id}`}
              >
                → @{card.deliveredLane || card.laneId} · delivered
              </button>
            ) : (
              <button
                className="btn small ok inbox-send-btn"
                disabled={sendingId === card.id}
                onClick={() => void handleSend(card.id)}
                title={
                  !card.laneId || card.laneId === "_unassigned"
                    ? "Send to the Overlord to route (no lane yet)"
                    : `Send this card (and anything merged into it) to @${card.laneId}'s Buddy`
                }
                data-testid={`inbox-send-${card.id}`}
              >
                {sendingId === card.id ? "Sending…" : "➤ Send"}
              </button>
            )}
            <select
              className="inbox-select"
              value=""
              aria-label={`Move ${card.id} to another team`}
              onChange={(e) => {
                if (e.target.value) void handleBounce(card.id, e.target.value);
              }}
            >
              <option value="">Move to team ▾</option>
              {INBOX_LANES.filter((l) => l !== card.laneId).map((l) => (
                <option key={l} value={l}>
                  → {laneName(l)}
                </option>
              ))}
            </select>
            {otherCards.length > 0 && (
              <select
                className="inbox-select"
                value=""
                aria-label={`Merge ${card.id} into another card`}
                onChange={(e) => {
                  if (e.target.value) void handleMerge(e.target.value, [card.id]);
                }}
              >
                <option value="">Merge into ▾</option>
                {otherCards.map((other) => (
                  <option key={other.id} value={other.id}>
                    #{other.id} · {other.title}
                  </option>
                ))}
              </select>
            )}
            <button
              className="btn ghost small inbox-archive-btn"
              title="Archive idea card"
              onClick={() => void handleArchive(card.id)}
            >
              × Archive
            </button>
          </div>
        </div>

        <CardPayloadLine cardType={card.cardType} payload={card.payload} className="inbox-card-payload" testId="inbox-card-payload" />

        <div className="inbox-card-text">{transfer && <SourceChatChip {...transfer} />}{transfer?.body ?? card.text}</div>

        {card.summaryNote && (
          <div className="inbox-card-summary-note" data-testid={`inbox-card-note-${card.id}`}>
            📝 Saved summary: {card.summaryNote}
          </div>
        )}

        {card.relatedCardId && (
          <div className="inbox-related-row">
            <button
              className="inbox-related-chip"
              onClick={() => {
                setDeferredOpen(true);
                setHighlightId(card.relatedCardId ?? null);
                setTimeout(() => setHighlightId(null), 2000);
              }}
              title={card.relatedReason || `Goes with #${card.relatedCardId}`}
            >
              ↳ goes with #{card.relatedCardId}
              {relatedCard ? ` (${relatedCard.title})` : ""}
            </button>
            {relatedCard && (
              <button
                className="btn small ok inbox-oneclick-merge"
                onClick={() => void handleMerge(card.relatedCardId!, [card.id])}
                title={`Merge #${card.id} into #${card.relatedCardId}`}
              >
                Merge
              </button>
            )}
          </div>
        )}
      </div>
    );
  });

  return (
    <section className="idea-inbox" data-testid="idea-inbox">
      <div className="inbox-header">
        <button className="cast-toggle inbox-toggle" onClick={toggleInboxOpen}>
          <span>
            {open ? "▾" : "▸"} 📥 IDEA INBOX (
            {loadError && !loadedOnce ? "unavailable" : loadError ? `${parkedCards.length} · load error` : parkedCards.length})
          </span>
          <span className="inbox-zero-cost muted small">0 TOKENS AT REST · CHEAP SORTER</span>
        </button>
        {notice && (
          <span className="inbox-notice" role="status" data-testid="inbox-notice">
            {notice}
          </span>
        )}
      </div>

      {open && (
        <div className="inbox-body">
          {parkInOneChat ? (
            <div className="muted small" data-testid="inbox-park-in-onechat">
              Park an idea: type <code>/idea &lt;text&gt;</code> in the chat box on the right. A pasted dump is split into cards just like the old box did.
            </div>
          ) : (
          <div className="inbox-composer">
            <textarea
              className="inbox-input"
              rows={draft.includes("\n") ? Math.min(5, draft.split(/\r?\n/).length) : 1}
              value={draft}
              placeholder="Type an idea or paste a multi-line dump (Enter to park · Shift+Enter for another line · 0 agents spawned)…"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (shouldComposerSubmit(e)) {
                  e.preventDefault();
                  void handlePark();
                }
              }}
            />
            <button className="btn ok inbox-park-btn" disabled={busy || !draft.trim()} onClick={() => void handlePark()}>
              {busy ? "Parking…" : "+ Park Idea"}
            </button>
          </div>
          )}

          {loadError && (
            <div className="stat-alert small inbox-load-error" role="alert" data-testid="inbox-load-error">
              <span>
                {loadError}
                {loadedOnce ? " Showing the last loaded cards." : ""}
              </span>
              <button
                type="button"
                className="btn ghost small"
                disabled={retrying}
                onClick={() => void handleRetryLoad()}
                data-testid="inbox-load-retry"
              >
                {retrying ? "Retrying…" : "Retry"}
              </button>
            </div>
          )}

          {error && <div className="stat-alert small">{error}</div>}

          <div className="inbox-toolbar">
            <div className="inbox-filters">
              <button
                className={`tchip ${laneFilter === "all" ? "on" : ""}`}
                onClick={() => setLaneFilter("all")}
              >
                All teams ({loadError && !loadedOnce ? "—" : parkedCards.length})
              </button>
              <button
                className={`tchip ${laneFilter === "team" ? "on" : ""}`}
                onClick={() => setLaneFilter("team")}
              >
                {team.name}
              </button>
              {INBOX_LANES.map((lane) => {
                const count = parkedCards.filter((c) => c.laneId.toLowerCase() === lane).length;
                return (
                  <button
                    key={lane}
                    className={`tchip ${laneFilter === lane ? "on" : ""}`}
                    onClick={() => setLaneFilter(lane)}
                  >
                    {laneName(lane)} ({loadError && !loadedOnce ? "—" : count})
                  </button>
                );
              })}
            </div>

            {selectedIds.length >= 2 && (
              <button className="btn small ok" onClick={() => void mergeSelected()}>
                Merge selected ({selectedIds.length}) → #{selectedIds[0]}
              </button>
            )}
          </div>

          {filteredCards.length === 0 ? (
            loadError ? (
              <div className="muted small inbox-empty" data-testid="inbox-load-empty">
                Inbox could not be loaded. Fix the issue above and click Retry.
              </div>
            ) : (
              <div className="muted small inbox-empty">
                {parkInOneChat
                  ? "No parked ideas in this filter. Type /idea <text> in the chat box on the right, or use [📥 Park in Inbox] in any brainstorm chat."
                  : "No parked ideas in this filter. Type above or use [📥 Park in Inbox] in any brainstorm chat."}
              </div>
            )
          ) : (
            <div className="inbox-card-list">
              {renderCards(filteredCards.filter(card => !isDeferred(card)))}
              {deferred.length > 0 && (
                <section data-testid="inbox-deferred" aria-label="Deferred">
                  <button type="button" className="btn small" aria-expanded={deferredOpen}
                    onClick={() => setDeferredOpen(!deferredOpen)}>
                    {deferredOpen ? "▾" : "▸"} Deferred ({deferred.length})
                  </button>
                  {deferredOpen && renderCards(deferred)}
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
});

/** E6a flattens server-owned meta onto the card (card.testerDeviceName); older shapes nest it under card.meta. */
function testerDeviceNameOf(card: unknown): string {
  const c = card as { testerDeviceName?: unknown; meta?: { testerDeviceName?: unknown } };
  const v = c.testerDeviceName ?? c.meta?.testerDeviceName;
  return typeof v === "string" ? v : "";
}
