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
