import { createContext } from "react";
import type { BuildNeed } from "./ShellV2BuildTimelineStrip";

/**
 * The rail's Needs you is the one Needs-you surface (L1/N1). The Build page used to list gating needs of its own: Decision Desk
 * items (the rail already shows those) plus blocked promises, agent attention rows and proposal approvals (which only the Build
 * model reads). The grid hands the second group to the rail through this context so nothing the owner could act on disappears.
 */
export type CockpitNeeds = { extra: readonly BuildNeed[]; onOpen: () => void };
export const CockpitNeedsContext = createContext<CockpitNeeds>({ extra: [], onOpen: () => undefined });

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

/** Opens the rail's Needs you (expanding the narrow-layout stack and the section if needed) and moves focus to it. */
export function revealRailNeedsYou(id?: string) {
  if (id) {
    openRailNeed(id);
    return true;
  }
  const stack = document.querySelector<HTMLElement>(".shell-v2-right-stack");
  if (!stack) return false;
  const toggle = stack.querySelector<HTMLButtonElement>(".shell-v2-right-toggle");
  if (toggle && toggle.getAttribute("aria-expanded") === "false" && !stack.querySelector(".shell-v2-right-panels")) toggle.click();
  const open = () => {
    const disclosure = stack.querySelector<HTMLButtonElement>('section[aria-label="Needs you"] .shell-v2-right-disclosure');
    if (!disclosure) return false;
    if (disclosure.getAttribute("aria-expanded") === "false") disclosure.click();
    disclosure.scrollIntoView({ block: "nearest" });
    disclosure.focus({ preventScroll: true });
    return true;
  };
  if (!open()) requestAnimationFrame(open);
  return true;
}

/**
 * The one selector for the rail's Needs you number (idea-3189/3194). Scopes, deliberately not equal:
 *  - rail Needs you (this): the selected project's open chat offers + logged decisions + Build needs. Counts decisions.
 *  - header Decide (`attention.total`, shellV2AttentionCounts): every project plus agent alerts. It links to this list.
 *  - Timeline "Cards needing you": cards on the board with an owner ask. Counts cards, so it can differ.
 */
export const railNeedsCount = (parts: { openChatOffers: readonly unknown[]; decisions: readonly unknown[]; extra: readonly unknown[] }) =>
  parts.openChatOffers.length + parts.decisions.length + parts.extra.length;
