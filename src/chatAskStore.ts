// Shared store for server-indexed open `vs:decision` chat asks returned by GET /__vibesquad/decisions.
// Keeps Classic (`BoringAde` top-bar badge, `QuickWinsUi` tab title), Shell v2 (`useCockpitAttention`),
// and One Decide (`BoringDecisionDesk`) in agreement without loading every agent transcript into the browser.
import { useSyncExternalStore } from "react";
import { isClosedMirrorRef, offerSourceRefAmbiguity } from "./closedMirrors";
import type { ChatDecisionState } from "./DecisionCard";
import type { DecideTargetChatAsk } from "./decideLink";
import { ambiguousChatAskBases, parseScopedChatAskId, scopedChatAskId } from "./decisionLogic.ts";
import { isDecisionDismissed } from "./pinActions";
import type { TeamView } from "./teams";

export type ServerChatAsk = {
  projectId: string;
  projectName: string;
  laneLabel?: string;
  agentId: string;
  agentTitle: string;
  offer: ChatDecisionState;
  ts?: number;
};

type ChatAskStoreState = {
  asks: readonly ServerChatAsk[];
  /** True when the decisions endpoint returned an authoritative `chatAsks` array (skips browser transcript scans). */
  authoritative: boolean;
  /** True when the server's chat-ask scan completed cleanly (agents reachable and no read failure). */
  ok: boolean;
  /** Count of chats that could not be completely read (permanent lookup/read failures or dropped oversized lines). */
  unreadable: number;
};

let state: ChatAskStoreState = { asks: [], authoritative: false, ok: false, unreadable: 0 };
const listeners = new Set<() => void>();
const notify = () => {
  for (const fn of listeners) fn();
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};

export function setServerChatAsks(asks: readonly ServerChatAsk[], authoritative: boolean, ok = authoritative, unreadable = 0): void {
  const safeUnreadable = typeof unreadable === "number" && Number.isFinite(unreadable) && unreadable > 0 ? Math.floor(unreadable) : 0;
  state = { asks, authoritative, ok, unreadable: safeUnreadable };
  notify();
}

export function resetServerChatAsksForTest(): void {
  state = { asks: [], authoritative: false, ok: false, unreadable: 0 };
  notify();
}

export function getServerChatAsks(): readonly ServerChatAsk[] {
  return state.asks;
}

export function useOpenChatAsks(): readonly ServerChatAsk[] {
  return useSyncExternalStore(subscribe, () => state.asks, () => state.asks);
}

export function useChatAsksAuthoritative(): boolean {
  return useSyncExternalStore(subscribe, () => state.authoritative, () => false);
}

export function useChatAsksOk(): boolean {
  return useSyncExternalStore(subscribe, () => state.ok, () => false);
}

export function useChatAsksUnreadable(): number {
  return useSyncExternalStore(subscribe, () => state.unreadable, () => 0);
}

/**
 * Merge server-indexed chat asks with remembered jumped asks for local badge counts (Classic top-bar,
 * tab title, Home fallback). Respects dismissals with the same ambiguous-base-id safety as Decide.
 */
export function buildLocalChatOffersByProject(
  serverAsks: readonly ServerChatAsk[],
  remembered: ReadonlyMap<string, DecideTargetChatAsk>,
  views: readonly TeamView[],
  closedMirrorRefsByProject?: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, ChatDecisionState[]> {
  const scopeEntries: { baseId: string; scope: string }[] = [];
  const rawByProj = new Map<string, { id: string; sourceRef?: string; summary?: string }[]>();
  const noteRaw = (proj: string, id: string, sourceRef: string | undefined, summary: string | undefined) => {
    const canonicalId = scopedChatAskId(id, proj);
    scopeEntries.push({ baseId: parseScopedChatAskId(canonicalId).baseId, scope: proj });
    const list = rawByProj.get(proj) ?? [];
    list.push({ id: canonicalId, sourceRef, summary });
    rawByProj.set(proj, list);
  };
  for (const entry of serverAsks) {
    noteRaw(entry.projectId.toLowerCase(), entry.offer.id, entry.offer.sourceRef, entry.offer.summary);
  }
  for (const saved of remembered.values()) {
    const proj = saved.projectId.toLowerCase();
    if (!proj) continue;
    noteRaw(proj, saved.offer.id, saved.offer.sourceRef, saved.offer.summary);
  }
  const ambiguous = ambiguousChatAskBases(scopeEntries);
  const ambigByProj = new Map<string, ReturnType<typeof offerSourceRefAmbiguity>>();
  for (const [proj, list] of rawByProj) ambigByProj.set(proj, offerSourceRefAmbiguity(list));

  const byProject = new Map<string, ChatDecisionState[]>();
  const indexByProject = new Map<string, Map<string, number>>();
  const add = (projRaw: string, rawOffer: ChatDecisionState, fromRemembered = false) => {
    const proj = projRaw.toLowerCase();
    const canonicalId = scopedChatAskId(rawOffer.id, proj);
    const { baseId } = parseScopedChatAskId(canonicalId);
    const ambig = ambigByProj.get(proj);
    const closedMirror = closedMirrorRefsByProject
      ? isClosedMirrorRef(
          closedMirrorRefsByProject as Map<string, Set<string>>,
          proj,
          rawOffer.sourceRef,
          rawOffer.sourceRef ? {
            summary: rawOffer.summary,
            ambiguous: Boolean(ambig?.shared.has(rawOffer.sourceRef)),
            duplicateSummary: Boolean(ambig?.duplicateSummary.has(rawOffer.sourceRef)),
          } : undefined,
        )
      : false;
    const answered = rawOffer.answered || closedMirror || isDecisionDismissed(canonicalId, [], {
      allowLegacyBase: !ambiguous.has(baseId),
      sourceRef: rawOffer.sourceRef,
    });
    const offer: ChatDecisionState = canonicalId === rawOffer.id && answered === rawOffer.answered
      ? rawOffer
      : { ...rawOffer, id: canonicalId, answered };
    const list = byProject.get(proj) ?? [];
    const idxMap = indexByProject.get(proj) ?? new Map<string, number>();
    const existingIdx = idxMap.get(canonicalId);
    if (existingIdx != null) {
      const existing = list[existingIdx];
      if (existing.answered && !offer.answered) {
        const sameOccurrence = fromRemembered && (!offer.sourceRef || !existing.sourceRef || existing.sourceRef === offer.sourceRef);
        if (!sameOccurrence) list[existingIdx] = offer;
      }
      return;
    }
    idxMap.set(canonicalId, list.length);
    indexByProject.set(proj, idxMap);
    list.push(offer);
    byProject.set(proj, list);
  };

  for (const entry of serverAsks) {
    add(entry.projectId, entry.offer);
  }
  for (const saved of remembered.values()) {
    const view = saved.projectId ? views.find((v) => v.team.id.toLowerCase() === saved.projectId.toLowerCase()) : undefined;
    const proj = view?.team.id ?? saved.projectId;
    add(proj, { ...saved.offer, answered: false }, true);
  }
  return byProject;
}
