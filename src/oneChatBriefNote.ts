// One Chat fold F14 (idea-3240, flag vs.onechat.fold.f14, default ON, needs f0): the "Brief updated" ping BriefEditor sends to the
// brainstorm agent is unchanged; this only shows it as one muted system line in the One Chat timeline, so the owner sees it went out.
// It is a receipt, not a chat message: it never counts as an owner message and is not sent anywhere.
import { foldTarget } from "./oneChatFoldReady";
import { addOneChatReceipt } from "./oneChatReceipts";

/** Call after the ping was sent. Returns true if a note was added (One Chat on screen and F14 + F0 on). */
export function noteBriefPing(agentName: string, summary: string): boolean {
  const chat = foldTarget("f14");
  if (chat === null) return false;
  addOneChatReceipt(chat, `Brief updated · told ${agentName}: ${summary}`);
  return true;
}
