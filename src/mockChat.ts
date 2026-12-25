// Final-mock Overlord chat: what the skinned right-side chat does differently. The value is null everywhere else,
// so every other transcript and composer keeps its own look.
import { createContext } from "react";
import { isFailedTool, isRunningTool, isWorkEntry, type ToolEntry } from "./toolRuns.ts";

/** `trafficSlot` is the place in the composer's prompt row where the transcript puts its "Agent traffic N" button.
 *  `active` is false when the chat stays mounted while hidden (phone tab switch), so dictation stops right away.
 *  `shortPicker` shows only the model name on narrow phone rows while keeping provider + thinking in aria-label/title.
 *  `keepDecisionApply` keeps the real ProposalApplyCard inside vs:decision cards (phone chats need Apply in place; desktop Overlord keeps Decide links only). */
export type MockChat = { trafficSlot: HTMLElement | null; active?: boolean; shortPicker?: boolean; keepDecisionApply?: boolean };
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

/** The backstage fold leaves out a failed or open tool, which would cut the steps around it into several lines.
    When a stretch of steps is only partly in the fold, take all of it out, so it shows as one tool line with one total. */
export function unfoldMixedWork<E extends ToolEntry>(entries: readonly E[], folded: Map<E, unknown>) {
  for (let start = 0; start < entries.length;) {
    let end = start;
    while (end < entries.length && isWorkEntry(entries[end])) end++;
    const steps = entries.slice(start, end);
    if (steps.some(step => folded.has(step)) && steps.some(step => folded.get(step) !== folded.get(steps[0]))) steps.forEach(step => folded.delete(step));
    start = end + 1;
  }
}

/** One picker label: "gemini-4-neon, medium thinking". */
export function mockPickerLabel({ provider, model, thinking }: { provider?: string; model: string; thinking?: string }): string {
  const next = provider?.startsWith("→ ") ? "→ " : "";
  const name = model === "Default" ? `${provider || "Default"}${provider ? " default" : ""}` : `${next}${model}`;
  return thinking && thinking !== "Default" ? `${name}, ${thinking.toLowerCase()} thinking` : name;
}

/** Short phone picker label: model name only (no trailing date stamp or thinking text); full text stays in aria-label/title. */
export function mockPhonePickerLabel({ provider, model }: { provider?: string; model: string; thinking?: string }): string {
  const next = provider?.startsWith("→ ") ? "→ " : "";
  if (model === "Default") return `${provider || "Default"}${provider ? " default" : ""}`;
  return `${next}${model.replace(/-\d{8}$/, "")}`;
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
