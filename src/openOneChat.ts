/** Opens a folded or minimized One Chat and returns its recipient's id, or null when it has none. */
export async function openOneChat(): Promise<string | null> {
  const panel = () => document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
  if (!panel()) document.querySelector<HTMLButtonElement>('.shell-v2-right-toggle[aria-expanded="false"]')?.click();
  for (let i = 0; i < 20 && !panel(); i++) await new Promise((r) => setTimeout(r, 25));
  panel()?.querySelector<HTMLButtonElement>(':scope > header button[aria-expanded="false"]')?.click();
  return panel()?.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId ?? null;
}
