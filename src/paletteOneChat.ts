import { prefillOverlordChat } from "./prefillOverlordChat";

/** F13 (docs/PLAN_DESK_ONECHAT_FOLD.md): a palette ask becomes a One Chat draft. Default ON; "off", "0" or "false" restores the direct send. */
export const PALETTE_FOLD_KEY = "vs.onechat.fold.f13";

export function paletteFoldOn(): boolean {
  try {
    return !["off", "0", "false"].includes(localStorage.getItem(PALETTE_FOLD_KEY) ?? "");
  } catch {
    return true;
  }
}

/** The One Chat lives in the cockpit's right stack. Classic, Psycho and phone layouts have none, so a draft there would be invisible. */
export const oneChatOnScreen = (): boolean => !!document.querySelector(".shell-v2-right-stack");

const shownTargetId = () => document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId;

/** Put `text` in `targetId`'s One Chat draft and bring that chat on screen. Never sends. `openProject` runs only when the chat shown belongs to someone else. */
export function draftInOneChat(targetId: string, text: string, openProject: () => void): void {
  prefillOverlordChat(targetId, text); // stores the draft now, then waits for the composer before focusing it
  // After the palette's own key event, so React has closed it and a click below renders right away.
  window.setTimeout(() => {
    if (!shownTargetId()) {
      // Beside a lane chat under 1600px the stack is folded to its toggle.
      document.querySelector<HTMLButtonElement>('.shell-v2-right-stack > .shell-v2-right-toggle[aria-expanded="false"]')?.click();
    }
    window.setTimeout(() => { if (shownTargetId() !== targetId) openProject(); }, 0);
  }, 0);
}

/** A draft goes to the project's Overlord, so lane, agent and project asks say what they are about. Card and plan asks already carry `[idea-N] `. */
export function draftContextPrefix(kind: string, label: string): string {
  const tag = kind === "lane" ? "lane" : kind === "agent" ? "agent" : kind === "team" ? "project" : "";
  return tag && label.trim() ? `[${tag}: ${label.trim()}] ` : "";
}
