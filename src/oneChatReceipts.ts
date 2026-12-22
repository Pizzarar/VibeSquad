// One Chat fold F0 (idea-3240): one-line receipts for what the One Chat composer did besides messaging its own agent (a verb, a
// reply-to chip, a one-send recipient). In memory only, keyed by the chat's agent id; the Timeline places them by time.
import { useSyncExternalStore } from "react";
import { oneChatFoldOn } from "./oneChatPrefill";

export type OneChatReceipt = { id: string; ts: string; text: string; tone: "ok" | "err" };

const MAX_PER_CHAT = 50;
const NONE: readonly OneChatReceipt[] = [];
const byChat = new Map<string, readonly OneChatReceipt[]>();
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => { listeners.add(l); return () => void listeners.delete(l); };
let n = 0;

export function addOneChatReceipt(chatId: string, text: string, tone: OneChatReceipt["tone"] = "ok"): void {
  const receipt = { id: `ocr-${++n}`, ts: new Date().toISOString(), text, tone };
  byChat.set(chatId, [...getOneChatReceipts(chatId), receipt].slice(-MAX_PER_CHAT));
  listeners.forEach(l => l());
}

export const getOneChatReceipts = (chatId: string): readonly OneChatReceipt[] => byChat.get(chatId) ?? NONE;

/** `enabled` is false in every chat but One Chat, so no other timeline shows these. */
export function useOneChatReceipts(chatId: string | undefined, enabled: boolean): readonly OneChatReceipt[] {
  const on = enabled && oneChatFoldOn("f0");
  const get = () => (on && chatId ? getOneChatReceipts(chatId) : NONE);
  return useSyncExternalStore(subscribe, get, get);
}
