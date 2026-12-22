import { createContext, useSyncExternalStore, type ReactNode } from "react";
import { isCountedAttention, withoutChatDecisionMirrors } from "./attentionItems.ts";
import type { BuildNeed } from "./ShellV2BuildTimelineStrip";
import type { DecisionItem } from "./BoringDecisionDesk";
import type { ChatDecisionState } from "./DecisionCard";
import type { NeedsYouRow } from "./BoringInbox";
import type { ProposedSlot } from "./shellV2Logic";
import { rightStackDecisions } from "./shellV2RightStackLogic.ts";

/**
 * The rail's Needs you is the one Needs-you surface (L1/N1, B4). Build-model gates (blocked promises, proposal approvals) reach the
 * rail through this context; attention rows are read straight from the selector below.
 */
export type CockpitNeeds = {
  /** Blocked promises and proposal approvals from the Build model (the model's decision and attention needs are not here). */
  extra: readonly BuildNeed[];
  /** The Direction queue / Decision Desk, for rows with no card action of their own. */
  onOpen: () => void;
  /** Opens an agent attention row (its lane chat). */
  openAttention?: (row: NeedsYouRow) => void;
  /** Opens a lane from a blocked card. */
  onOpenLane?: (projectId: string, laneId: string) => void;
  /** The project's pending proposal, for the card's Approve (opens ApprovalDialog). */
  proposal?: ProposedSlot;
  onRefresh?: () => void;
  /** Set only by the cockpit grid: the right stack then collapses at 0 asks and keeps the extras behind "More". */
  cockpit?: boolean;
  /** The More body: project filters, standing waivers, Done recently and Live status (not cards). */
  more?: ReactNode;
};
export const CockpitNeedsContext = createContext<CockpitNeeds>({ extra: [], onOpen: () => undefined });

export type CockpitNeedKind = "decision" | "offer" | "attention" | "blocked" | "proposal";
export type CockpitNeedCard = {
  id: string;
  kind: CockpitNeedKind;
  /** The lane or asker the card is about (small caps `<kind> · <who>`). */
  who: string;
  text: string;
  decision?: DecisionItem;
  offer?: ChatDecisionState;
  row?: NeedsYouRow;
  need?: BuildNeed;
};
export type CockpitNeedsInput = {
  /** Every open decision (any project); this project's are picked here. `projectId === null` keeps all of them (Home). */
  decisions: readonly DecisionItem[];
  projectId: string | null;
  /** The project's chat offers (answered ones are dropped). */
  offers: readonly ChatDecisionState[];
  /** False when the shown chat is not this project's (hub fallback): its offers are not listed and mirror nothing. */
  offersBelong?: boolean;
  /** The chat agent that asked the offers: its own `label` attention row is the same ask. */
  offerAgentId?: string;
  /** The project the chat belongs to for mirror suppression (the hub on Home); defaults to `projectId`. */
  chatProjectId?: string | null;
  /** Agent attention rows for the project (needsYouRows); finished ones are never cards. */
  attention: readonly NeedsYouRow[];
  /** Blocked promises and proposal approvals (BuildNeed ids `blocked:` / `proposal:`). */
  extra: readonly BuildNeed[];
};

const needKind = (id: string): CockpitNeedKind | null => id.startsWith("blocked:") ? "blocked" : id.startsWith("proposal:") ? "proposal" : null;

/**
 * THE Needs-you selector: the rail cards, the header count and the project's rail badge all read this list, so they cannot disagree.
 * Sources: logged decisions (right-stack filter, chat mirrors suppressed), unanswered chat offers, counted attention rows (a label
 * row whose agent already has a decision is the same ask, so it is dropped), blocked promises and proposals. Deduped by id.
 */
export function cockpitNeeds(input: CockpitNeedsInput): CockpitNeedCard[] {
  const { projectId } = input;
  const project = projectId?.toLowerCase() ?? null;
  const belong = input.offersBelong !== false;
  const offers = belong ? input.offers : [];
  const open = project === null ? input.decisions : input.decisions.filter(item => item.squad.toLowerCase() === project);
  const decisions = rightStackDecisions(belong ? withoutChatDecisionMirrors(open, input.chatProjectId === undefined ? project : input.chatProjectId, input.offers) : open, projectId);
  const askers = new Set(decisions.map(item => item.asker?.id ?? item.askerId));
  const unanswered = offers.filter(offer => !offer.answered);
  if (input.offerAgentId && unanswered.length) askers.add(input.offerAgentId);
  const cards = new Map<string, CockpitNeedCard>();
  const add = (card: CockpitNeedCard) => { if (!cards.has(card.id)) cards.set(card.id, card); };
  for (const offer of unanswered) add({ id: offer.id, kind: "offer", who: "chat", text: offer.summary, offer });
  for (const item of decisions) add({ id: item.id, kind: "decision", who: item.lane || item.squadName || item.squad, text: item.ask, decision: item });
  for (const row of input.attention) {
    if (!isCountedAttention(row.item)) continue;
    if (row.item.kind === "label" && askers.has(row.item.agent.id)) continue;
    add({ id: `attention:${row.item.id}`, kind: "attention", who: row.lane, text: row.who, row });
  }
  for (const need of input.extra) {
    const kind = needKind(need.id);
    if (kind) add({ id: need.id, kind, who: need.laneName, text: need.title, need });
  }
  return [...cards.values()];
}

/** Cards per kind (the parity test and the header tooltip). */
export function cockpitNeedKinds(cards: readonly CockpitNeedCard[]): Record<CockpitNeedKind, number> {
  const out: Record<CockpitNeedKind, number> = { decision: 0, offer: 0, attention: 0, blocked: 0, proposal: 0 };
  for (const card of cards) out[card.kind] += 1;
  return out;
}

/** Blocked / proposal needs of the project on screen, published by the grid so the project's rail badge counts what its card list shows. */
let published: { projectId: string; extra: readonly BuildNeed[] } | null = null;
const listeners = new Set<() => void>();
export function publishCockpitExtras(next: { projectId: string; extra: readonly BuildNeed[] } | null) {
  const same = (published === null && next === null) || (published && next && published.projectId === next.projectId
    && published.extra.length === next.extra.length && published.extra.every((need, index) => need.id === next.extra[index]!.id));
  if (same) return;
  published = next;
  listeners.forEach(listener => listener());
}
export const usePublishedExtras = () => useSyncExternalStore(
  listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => published, () => null);

export const isDecisionDeskNeed = (need: BuildNeed) => need.id.startsWith("decision:");

export const RAIL_REVEAL_EVENT = "vs:rail-reveal-need";
export type RailReveal = { id: string; n: number };
let revealCount = 0;

/**
 * Opens the rail at one waiting need: expands the narrow-layout stack and the Needs you list, unfolds that row and scrolls it into view.
 * `id` is the rail row's id: a Decision Desk item id, a chat decision id, or a need id (`blocked:`, `attention:`, `proposal:`).
 */
export function openRailNeed(id: string) {
  window.dispatchEvent(new CustomEvent<RailReveal>(RAIL_REVEAL_EVENT, { detail: { id, n: ++revealCount } }));
}

/** The rail row id for a strip/Build need id (decision needs are listed under the bare Decision Desk id). */
export const railRowId = (needId: string) => needId.replace(/^decision:/, "");

/**
 * Opens the rail's Needs you at every layout and moves focus to its header. The rail itself expands (the compact chat mounts the
 * panels wrapper without the Needs you section, so "panels exist" is not "Needs you is mounted"); the promise resolves true only
 * once the Needs you list is mounted, open and focused, and false when it never appears (no rail, or not the owner).
 */
export function revealRailNeedsYou(id?: string): Promise<boolean> {
  if (id) {
    openRailNeed(id);
    return Promise.resolve(true);
  }
  if (!document.querySelector(".shell-v2-right-stack")) return Promise.resolve(false);
  window.dispatchEvent(new CustomEvent<RailReveal>(RAIL_REVEAL_EVENT, { detail: { id: "", n: ++revealCount } }));
  return new Promise(resolve => {
    let frames = 0;
    const settle = () => {
      const disclosure = document.querySelector<HTMLButtonElement>('.shell-v2-right-stack section[aria-label="Needs you"] .shell-v2-right-disclosure');
      if (disclosure && disclosure.getAttribute("aria-expanded") === "true") {
        disclosure.scrollIntoView({ block: "nearest" });
        disclosure.focus({ preventScroll: true });
        resolve(document.activeElement === disclosure);
      } else if (++frames > 30) resolve(false);
      else requestAnimationFrame(settle);
    };
    requestAnimationFrame(settle);
  });
}

/**
 * The one selector for the rail's Needs you number (idea-3189/3194). Scopes, deliberately not equal:
 *  - rail Needs you (this): the selected project's open chat offers + logged decisions + Build needs. Counts decisions.
 *  - header Decide (`attention.total`, shellV2AttentionCounts): every project plus agent alerts. It links to this list.
 *  - Timeline "Cards needing you": cards on the board with an owner ask. Counts cards, so it can differ.
 */
export const railNeedsCount = (parts: { openChatOffers: readonly unknown[]; decisions: readonly unknown[]; extra: readonly unknown[] }) =>
  parts.openChatOffers.length + parts.decisions.length + parts.extra.length;
