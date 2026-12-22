import { getDraft, setDraft } from "./drafts";

/** Put the cursor in the docked One Chat once it is showing. With `targetId`, only while the chat is addressed to that agent. */
export function focusOneChat(targetId?: string): void {
  const started = Date.now();
  const tick = () => {
    // Only the docked One Chat counts, never an agent's own pane.
    const panel = document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
    const to = panel?.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId;
    const box = panel?.querySelector<HTMLTextAreaElement>(".composer textarea");
    if (box && to && (!targetId || to === targetId) && box.offsetParent !== null) { box.focus({ preventScroll: true }); return; }
    if (Date.now() - started < 1500) window.setTimeout(tick, 50);
  };
  tick();
}

/** Opens a folded or minimized One Chat and returns its recipient's id, or null when it has none. */
export async function openOneChat(): Promise<string | null> {
  const panel = () => document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
  if (!panel()) document.querySelector<HTMLButtonElement>('.shell-v2-right-toggle[aria-expanded="false"]')?.click();
  for (let i = 0; i < 20 && !panel(); i++) await new Promise((r) => setTimeout(r, 25));
  panel()?.querySelector<HTMLButtonElement>(':scope > header button[aria-expanded="false"]')?.click();
  return panel()?.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId ?? null;
}

/** Prefill the right-side One Chat draft for the project Overlord and put the cursor there. Never sends. */
export function prefillOverlordChat(overlordId: string, context: string): void {
  const key = `${overlordId}:draft`;
  const draft = getDraft(key);
  setDraft(key, draft.trim() ? `${draft}\n${context}` : context);
  focusOneChat(overlordId);
}
