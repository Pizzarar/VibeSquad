/** idea-3240 F7: the docked One Chat is on screen, so the riff box can fold into it. No document (SSR/tests) = old input. */
export const oneChatOnScreen = (): boolean => typeof document !== "undefined" && !!document.querySelector("#shell-v2-overlord-chat .composer textarea");
export const riffChipLabel = (title: string | null | undefined, version: number): string => `Riffing: ${title?.trim() || `Mock v${version}`}`;

