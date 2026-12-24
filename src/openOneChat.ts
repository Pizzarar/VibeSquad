/** Narrow screens show the page or the chat: asks for the chat, sent when it is wanted but is behind the page. */
export const ONE_CHAT_SHOW_EVENT = "vs:one-chat-show";
export const showOneChat = (): void => { window.dispatchEvent(new Event(ONE_CHAT_SHOW_EVENT)); };

/** Opens a folded or minimized One Chat, brings it in front of the page on a narrow screen, and returns its recipient's id, or null when it has none. */
export async function openOneChat(): Promise<string | null> {
  const panel = () => document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
  if (!panel()) document.querySelector<HTMLButtonElement>('.shell-v2-right-toggle[aria-expanded="false"]')?.click();
  for (let i = 0; i < 20 && !panel(); i++) await new Promise((r) => setTimeout(r, 25));
  panel()?.querySelector<HTMLButtonElement>(':scope > header button[aria-expanded="false"]')?.click();
  if (panel()?.checkVisibility?.({ visibilityProperty: true }) === false) showOneChat();
  return panel()?.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId ?? null;
}
