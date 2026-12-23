import { useSyncExternalStore } from "react";
import type { DecisionOffer } from "./decisionLogic";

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
 * `chatAsk` carries the offer so Decide can list and answer it immediately.
 */
export function openDecideAt(askId?: string, chatAsk?: DecideTargetChatAsk): void {
  const normalized = askId?.trim() || null;
  currentTarget = {
    askId: normalized,
    seq: currentTarget.seq + 1,
    chatAsk: chatAsk ?? null,
    focusHeadingSeq: normalized ? currentTarget.focusHeadingSeq : currentTarget.focusHeadingSeq + 1,
  };
  pendingOpen = true;
  notify();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(OPEN_DECIDE_EVENT, { detail: { askId: normalized } }));
  }
}
