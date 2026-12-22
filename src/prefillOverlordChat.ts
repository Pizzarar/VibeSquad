import { getDraft, setDraft } from "./drafts";

/** Prefill the right-side One Chat draft for an Overlord agent and put the cursor there. Never sends. */
export function prefillOverlordChat(overlordId: string, context: string): void {
  const key = `${overlordId}:draft`;
  const draft = getDraft(key);
  setDraft(key, draft.trim() ? `${draft}\n${context}` : context);
  const started = Date.now();
  const tick = () => {
    // The docked right-hand chat (where the Overlord draft lives), or the agent's own pane when it is open.
    const box = document.querySelector<HTMLTextAreaElement>(`.pane-slot[data-agent="${CSS.escape(overlordId)}"] .composer textarea`)
      ?? document.querySelector<HTMLTextAreaElement>(".shell-v2-right-chat-panel .composer textarea");
    if (box && box.offsetParent !== null) { box.focus({ preventScroll: true }); return; }
    if (Date.now() - started < 1500) window.setTimeout(tick, 50);
  };
  tick();
}
