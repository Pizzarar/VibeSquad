// Final-mock Overlord chat: what the skinned right-side chat does differently. The value is null everywhere else,
// so every other transcript and composer keeps its own look.
import { createContext } from "react";
import { isFailedTool, isRunningTool, type ToolEntry } from "./toolRuns";

/** `trafficSlot` is the place in the composer's prompt row where the transcript puts its "Agent traffic N" button. */
export type MockChat = { trafficSlot: HTMLElement | null };
export const MockChatContext = createContext<MockChat | null>(null);

/** "5 tools, 1 failed, 2 still running". A tool left open by a turn that already ended is not called running. */
export function toolRunSummary<E extends ToolEntry>(entries: readonly E[], isOpen: (entry: E) => boolean): string {
  const tools = entries.filter(({ item }) => item?.type === "tool_call");
  if (!tools.length) return entries.some(({ item }) => item?.type === "todo") ? "Plan" : "Thinking";
  const failed = tools.filter(({ item }) => isFailedTool(item)).length;
  const running = tools.filter(entry => isRunningTool(entry.item) && isOpen(entry)).length;
  return [`${tools.length} ${tools.length === 1 ? "tool" : "tools"}`, failed && `${failed} failed`, running && `${running} still running`]
    .filter(Boolean).join(", ");
}

/** One picker label: "gemini-4-neon, medium thinking". */
export function mockPickerLabel({ provider, model, thinking }: { provider?: string; model: string; thinking?: string }): string {
  const next = provider?.startsWith("→ ") ? "→ " : "";
  const name = model === "Default" ? `${provider || "Default"}${provider ? " default" : ""}` : `${next}${model}`;
  return thinking && thinking !== "Default" ? `${name}, ${thinking.toLowerCase()} thinking` : name;
}

/** Splits prose at bare `msg:-N` / `idea-N` mentions. Part of a longer word, path or number is left alone. */
export function splitBareRefs(text: string): { text: string; ref: boolean }[] {
  const out: { text: string; ref: boolean }[] = [];
  let last = 0;
  for (const match of text.matchAll(/(?<![\w\-/.:#@])(?:msg:-(?:1\d|20|[1-9])|idea-[1-9]\d*)(?![\w\-/:#@]|\.\w)/g)) {
    if (match.index > last) out.push({ text: text.slice(last, match.index), ref: false });
    out.push({ text: match[0], ref: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), ref: false });
  return out;
}

export type ChatScrollSpot = { el: HTMLElement; offset: number } | "bottom" | null;

/** Where the reader is: at the newest message, or at a message and how far it sits from the top edge. */
export function readChatSpot(list: HTMLElement | null | undefined): ChatScrollSpot {
  if (!list) return null;
  if (list.scrollHeight - list.scrollTop - list.clientHeight < 60) return "bottom";
  const top = list.getBoundingClientRect().top;
  const el = [...list.children].find((child): child is HTMLElement => child instanceof HTMLElement && child.getBoundingClientRect().bottom > top + 1 && child.offsetHeight > 0);
  return el ? { el, offset: el.getBoundingClientRect().top - top } : null;
}

export function restoreChatSpot(list: HTMLElement | null | undefined, spot: ChatScrollSpot) {
  if (!list || !spot) return;
  if (spot === "bottom") list.scrollTop = list.scrollHeight;
  else if (spot.el.isConnected) list.scrollTop += spot.el.getBoundingClientRect().top - list.getBoundingClientRect().top - spot.offset;
}
