// One Chat fold F14 (idea-3240, flag vs.onechat.fold.f14, default ON, needs f0): the "Brief updated" ping BriefEditor sends to the
// brainstorm agent is unchanged; this only shows it as one muted system line in the One Chat timeline, so the owner sees it went out.
// It is a receipt, not a chat message: it never counts as an owner message and is not sent anywhere.
import { foldTarget } from "./oneChatFoldReady";
import { addOneChatReceipt } from "./oneChatReceipts";

const lines = (n: number) => `${n} line${n === 1 ? "" : "s"}`;

/** Owner-readable form of briefDiffSummary ("header +3" -> "3 lines added to header"). Display only: the agent still gets the raw summary. */
export function humanBriefSummary(summary: string): string {
  return summary.split(", ").map((part) => {
    const m = /^(.*?) (?:\+(\d+))?(?: ?−(\d+))?$/.exec(part);
    const add = m?.[2] ? Number(m[2]) : 0;
    const del = m?.[3] ? Number(m[3]) : 0;
    if (!m || (!add && !del) || !m[1]) return part;
    const bits = [add && `${lines(add)} added`, del && `${lines(del)} removed`].filter(Boolean).join(", ");
    return `${bits} ${add && !del ? "to" : "in"} ${m[1]}`;
  }).join("; ");
}

/** Call after the ping was sent. Returns true if a note was added (One Chat on screen and F14 + F0 on). */
export function noteBriefPing(agentName: string, summary: string): boolean {
  const chat = foldTarget("f14");
  if (chat === null) return false;
  addOneChatReceipt(chat, `Brief updated · told ${agentName}: ${humanBriefSummary(summary)}`);
  return true;
}

/** The whole ping: send to the agent first (a rejection propagates and leaves no note), then add the receipt. The receipt never goes through `send`. */
export async function sendBriefPing(send: (agentId: string, text: string) => Promise<unknown>, agent: { id: string; title?: string | null }, path: string, summary: string): Promise<void> {
  await send(agent.id, `Brief updated: ${summary}. Re-read ${path}.`);
  noteBriefPing(agent.title ?? "the brainstorm", summary);
}
