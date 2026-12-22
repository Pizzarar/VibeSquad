import { getDraft, setDraft } from "./drafts";

/** Prefill the right-side One Chat draft for the project Overlord and put the cursor there. Never sends. */
export function prefillOverlordChat(overlordId: string, context: string): void {
  const key = `${overlordId}:draft`;
  const draft = getDraft(key);
  setDraft(key, draft.trim() ? `${draft}\n${context}` : context);
  const started = Date.now();
  const tick = () => {
    // Only the docked One Chat counts, never an agent's own pane. Focus only when its recipient is this Overlord.
    const panel = document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
    const to = panel?.querySelector<HTMLElement>("[data-target-id]");
    const box = panel?.querySelector<HTMLTextAreaElement>(".composer textarea");
    if (box && to?.dataset.targetId === overlordId && box.offsetParent !== null) { box.focus({ preventScroll: true }); return; }
    if (Date.now() - started < 1500) window.setTimeout(tick, 50);
  };
  tick();
}
