import { getOneChatArmed, setOneChatChip, type OneChatChip } from "./oneChatPrefill.ts";

/** idea-3240 F7: the docked One Chat composer is on screen and not minimized, so the riff box can fold into it. No document (SSR/tests) = old input. */
export const oneChatOnScreen = (): boolean => {
  if (typeof document === "undefined") return false;
  const ta = document.querySelector("#shell-v2-overlord-chat .composer textarea");
  return !!ta && !ta.closest("[data-minimized]");
};
export const riffChipLabel = (title: string | null | undefined, version: number): string => `Riffing: ${title?.trim() || `Mock v${version}`}`;

/** Build the riff chip. Its send keeps the old box's guards: blank is ignored, busy refuses visibly (the One Chat shows the throw and keeps the chip). */
export function makeRiffChip(label: string, isBusy: () => boolean, onRiff: (instruction: string) => void): OneChatChip {
  return {
    label,
    payload: {
      send: (t: string) => {
        const x = t.trim();
        if (!x) return;
        if (isBusy()) throw new Error("Still working on the last riff. Try again when it finishes.");
        onRiff(x);
      },
    },
  };
}

/** Arm the chip only if the composer is really there right now (click-time check). Returns the armed chip, or null when it refused. */
export function armRiffChip(chip: OneChatChip, onScreen: () => boolean = oneChatOnScreen): OneChatChip | null {
  if (!onScreen()) return null;
  setOneChatChip(chip);
  return chip;
}

/** Clear the armed chip only if it is still this exact one; a newer chip belongs to someone else. */
export function clearRiffChip(chip: OneChatChip | null): void {
  if (chip && getOneChatArmed().chip === chip) setOneChatChip(null);
}
