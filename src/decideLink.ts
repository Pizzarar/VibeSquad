import { useSyncExternalStore } from "react";
import { parseScopedChatAskId, scopedChatAskId, type DecisionOffer } from "./decisionLogic.ts";

export const OPEN_DECIDE_EVENT = "vs:open-decide";
export const SHOW_DECIDE_EVENT = "vs:show-decide";

export type DecideTargetChatAsk = {
  agentId: string;
  agentTitle: string;
  projectId: string;
  projectName: string;
  laneLabel?: string;
  offer: DecisionOffer;
};

export type DecideTarget = {
  askId: string | null;
  seq: number;
  chatAsk?: DecideTargetChatAsk | null;
  focusHeadingSeq: number;
};

let currentTarget: DecideTarget = { askId: null, seq: 0, chatAsk: null, focusHeadingSeq: 0 };
let consumedHeadingSeq = 0;
let pendingOpen = false;
const listeners = new Set<() => void>();

// Remembered unlogged chat asks discovered via jump, keyed by canonical ask id so they remain listed and counted
// on plain reopen (not only while they are the active jump target).
let rememberedChatAsks: ReadonlyMap<string, DecideTargetChatAsk> = new Map();
const rememberedListeners = new Set<() => void>();
const notifyRemembered = () => { for (const l of rememberedListeners) l(); };

export function getRememberedChatAsks(): ReadonlyMap<string, DecideTargetChatAsk> {
  return rememberedChatAsks;
}

export function rememberChatAsk(chatAsk: DecideTargetChatAsk): DecideTargetChatAsk {
  const canonicalId = scopedChatAskId(chatAsk.offer.id, chatAsk.projectId);
  const normalized: DecideTargetChatAsk = canonicalId === chatAsk.offer.id
    ? chatAsk
    : { ...chatAsk, offer: { ...chatAsk.offer, id: canonicalId } };
  const next = new Map(rememberedChatAsks);
  next.set(canonicalId, normalized);
  rememberedChatAsks = next;
  notifyRemembered();
  return normalized;
}

export function forgetRememberedChatAsk(askId: string, sourceRef?: string): void {
  if (!askId) return;
  const parsed = parseScopedChatAskId(askId);
  const matchesRef = (saved: DecideTargetChatAsk | undefined) => {
    if (!saved) return false;
    if (!sourceRef || !saved.offer.sourceRef) return true;
    return saved.offer.sourceRef === sourceRef;
  };
  let next: Map<string, DecideTargetChatAsk> | null = null;
  if (rememberedChatAsks.has(askId) && matchesRef(rememberedChatAsks.get(askId))) {
    next = new Map(rememberedChatAsks);
    next.delete(askId);
  }
  if (parsed.baseId !== askId && rememberedChatAsks.has(parsed.baseId) && matchesRef(rememberedChatAsks.get(parsed.baseId))) {
    next ??= new Map(rememberedChatAsks);
    next.delete(parsed.baseId);
  }
  if (next) {
    rememberedChatAsks = next;
    notifyRemembered();
  }
}

export function resetRememberedChatAsksForTest(): void {
  if (rememberedChatAsks.size === 0) return;
  rememberedChatAsks = new Map();
  notifyRemembered();
}

export function useRememberedChatAsks(): ReadonlyMap<string, DecideTargetChatAsk> {
  return useSyncExternalStore(
    (l) => { rememberedListeners.add(l); return () => { rememberedListeners.delete(l); }; },
    getRememberedChatAsks,
    getRememberedChatAsks,
  );
}

function notify() {
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function getDecideTarget(): DecideTarget {
  return currentTarget;
}

export function clearDecideTarget(): void {
  if (currentTarget.askId === null && !currentTarget.chatAsk) return;
  currentTarget = { ...currentTarget, askId: null, chatAsk: null };
  notify();
}

export function requestDecideHeadingFocus(): void {
  currentTarget = { ...currentTarget, askId: null, chatAsk: null, focusHeadingSeq: currentTarget.focusHeadingSeq + 1 };
  notify();
}

export function consumeDecideHeadingFocus(): boolean {
  if (currentTarget.focusHeadingSeq <= consumedHeadingSeq) return false;
  consumedHeadingSeq = currentTarget.focusHeadingSeq;
  return true;
}

export function consumePendingDecideOpen(): boolean {
  if (!pendingOpen) return false;
  pendingOpen = false;
  return true;
}

export function useDecideTarget(): DecideTarget {
  return useSyncExternalStore(subscribe, getDecideTarget, getDecideTarget);
}

/**
 * Open the One Decide page from anywhere in the app.
 * When `askId` is provided, the Decide page scrolls to, marks, and focuses that ask
 * (or shows a notice if it was already answered or closed).
 * When jumping from a chat card (including worker, Buddy, older, or other-project chats),
 * `chatAsk` carries the offer so Decide registers it in the shared outstanding-ask collection
 * (keeping it listed and counted even on a later plain reopen).
 */
export function openDecideAt(askId?: string, chatAsk?: DecideTargetChatAsk): void {
  const normalizedChat = chatAsk ? rememberChatAsk(chatAsk) : null;
  const rawId = askId?.trim() || null;
  const normalized = rawId && normalizedChat
    ? scopedChatAskId(rawId, normalizedChat.projectId)
    : rawId;
  currentTarget = {
    askId: normalized,
    seq: currentTarget.seq + 1,
    chatAsk: normalizedChat,
    focusHeadingSeq: normalized ? currentTarget.focusHeadingSeq : currentTarget.focusHeadingSeq + 1,
  };
  pendingOpen = true;
  notify();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(OPEN_DECIDE_EVENT, { detail: { askId: normalized } }));
  }
}
