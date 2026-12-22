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
export function focusOneChat(targetId?: string, flash = false, minLen = 0): void {
  const started = Date.now();
  let focused: HTMLTextAreaElement | null = null;
  const tick = () => {
    // Only the docked One Chat counts, never an agent's own pane.
    const panel = document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
    const to = panel?.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId;
    const box = panel?.querySelector<HTMLTextAreaElement>(".composer textarea");
    const ready = !!box && !!to && (!targetId || to === targetId) && box.offsetParent !== null;
    if (ready && box) {
      // We already took focus on this very box (a remounted box is a new node and still gets focus); if the user moved it since (Esc to a station tab), a late tick must not steal it back.
      if (focused === box && document.activeElement !== box) return;
      const waiting = box.value.length < minLen && Date.now() - started < 1500;
      if (waiting) {
        // Take focus once so early keystrokes land; the caret waits for the commit. Stop waiting if focus moved elsewhere.
        if (focused !== box) { box.focus({ preventScroll: true }); focused = box; }
        window.setTimeout(tick, 20);
        return;
      }
      focusAtEnd(box);
      if (flash && box.dataset) { box.dataset.parkFlash = "1"; window.setTimeout(() => { delete box.dataset.parkFlash; }, 900); }
      return;
    }
    if (Date.now() - started < 1500) window.setTimeout(tick, 50);
  };
  tick();
}

/** Prefill the right-side One Chat draft for the project Overlord and put the cursor there. Never sends. */
export function prefillOverlordChat(overlordId: string, context: string): void {
  const key = `${overlordId}:draft`;
  const draft = getDraft(key);
  const next = draft.trim() ? `${draft}\n${context}` : context;
  setDraft(key, next);
  focusOneChat(overlordId, false, next.length);
}

/** Empty "Park in Inbox": start an idea in the docked One Chat (`/idea ` in its draft, cursor there). False = no One Chat composer on screen. */
export function draftIdeaInOneChat(): boolean {
  const target = foldTarget("f11");
  if (!target) return false;
  const key = `${target}:draft`;
  const draft = getDraft(key);
  const next = draft.trim() ? draft : IDEA_STUB;
  setDraft(key, next);
  // Wait until React has committed the new value into the box, else the caret is set on a stale (empty) value and lands at 0.
  focusOneChat(target, !!draft.trim(), next.length); // an existing draft is kept: flash the box so the focus is not silent
  return true;
}
