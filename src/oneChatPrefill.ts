// One Chat fold (idea-3240, docs/PLAN_DESK_ONECHAT_FOLD.md F0): what other surfaces arm on the One Chat composer instead of
// owning an input. Both last for one send: the submit takes them, and a failed send puts them back.
// Only one is armed at a time, so the composer never shows one route and sends to another.
import { useSyncExternalStore } from "react";

/** A reply-to chip. The surface that sets it owns the route: `payload.send` gets the typed text and rejects on failure.
 *  It may return its own receipt line, for a route that accepts now and sends later (an undo window).
 *  `tone: "blocking"` = an agent is waiting on this reply (an answer, a deny): the amber "needs you" colour. `tone: "err"` = a chip
 *  that cannot send: a warning, not a target. Leave it out for anything the owner started (a riff, a handoff): neutral. */
export type OneChatChip = { label: string; tone?: "blocking" | "neutral" | "err"; payload: { send: (text: string) => void | string | Promise<void | string> } };
type Armed = { chip: OneChatChip | null; recipient: string | null };

let armed: Armed = { chip: null, recipient: null };
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => { listeners.add(l); return () => void listeners.delete(l); };
function put(next: Partial<Armed>) {
  armed = { ...armed, ...next };
  listeners.forEach(l => l());
}

export const getOneChatArmed = (): Armed => armed;
export const useOneChatArmed = (): Armed => useSyncExternalStore(subscribe, getOneChatArmed, getOneChatArmed);

/** Show "Answering: …" above the One Chat composer; the next send goes to its payload. null clears it. */
export const setOneChatChip = (chip: OneChatChip | null): void => put(chip ? { chip, recipient: null } : { chip });

/** Send the next One Chat message to this agent, then go back to the chat's own target. null cancels. */
export const setOneChatRecipient = (targetId: string | null): void => put(targetId ? { recipient: targetId, chip: null } : { recipient: null });

/** Per-fold switch, default ON. `localStorage vs.onechat.fold.<id>` = "0" (or "off") brings the old input back. */
export function oneChatFoldOn(id: string): boolean {
  try {
    const v = localStorage.getItem(`vs.onechat.fold.${id.toLowerCase()}`);
    return v !== "0" && v !== "off";
  } catch { return true; }
}
