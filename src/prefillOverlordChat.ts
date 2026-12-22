import { getDraft, setDraft } from "./drafts";
import { foldTarget } from "./oneChatFoldReady";

/** What an empty Park starts the draft with. */
export const IDEA_STUB = "/idea ";

/** Focus a textarea with the caret after its text (a programmatic draft leaves it at 0, so typing would land before it). */
export function focusAtEnd(box: HTMLTextAreaElement, len = box.value.length): void {
  box.focus({ preventScroll: true });
  box.setSelectionRange(len, len);
}

/** Put the cursor in the docked One Chat once it is showing. With `targetId`, only while the chat is addressed to that agent. */
export function focusOneChat(targetId?: string, flash = false): void {
  const started = Date.now();
  const tick = () => {
    // Only the docked One Chat counts, never an agent's own pane.
    const panel = document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
    const to = panel?.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId;
    const box = panel?.querySelector<HTMLTextAreaElement>(".composer textarea");
    if (box && to && (!targetId || to === targetId) && box.offsetParent !== null) { focusAtEnd(box); if (flash && box.dataset) { box.dataset.parkFlash = "1"; window.setTimeout(() => { delete box.dataset.parkFlash; }, 900); } return; }
    if (Date.now() - started < 1500) window.setTimeout(tick, 50);
  };
  tick();
}

/** Prefill the right-side One Chat draft for the project Overlord and put the cursor there. Never sends. */
export function prefillOverlordChat(overlordId: string, context: string): void {
  const key = `${overlordId}:draft`;
  const draft = getDraft(key);
  setDraft(key, draft.trim() ? `${draft}\n${context}` : context);
  focusOneChat(overlordId);
}

/** Empty "Park in Inbox": start an idea in the docked One Chat (`/idea ` in its draft, cursor there). False = no One Chat composer on screen. */
export function draftIdeaInOneChat(): boolean {
  const target = foldTarget("f11");
  if (!target) return false;
  const key = `${target}:draft`;
  const draft = getDraft(key);
  setDraft(key, draft.trim() ? draft : IDEA_STUB);
  focusOneChat(target, !!draft.trim()); // an existing draft is kept: flash the box so the focus is not silent
  return true;
}
