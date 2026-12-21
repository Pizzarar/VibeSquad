export const BLOCK_C_ICON_KEYS = [
  "attach",
  "secret",
  "guest",
  "park",
  "stop",
  "interrupt",
  "copy",
  "compact",
  "file",
  "plan",
  "backstage",
  "search-chats",
] as const;

export type BlockCIconKey = (typeof BLOCK_C_ICON_KEYS)[number];
export type IconTheme = "dark" | "light";

/** Resolve the 1x or 2x asset path for a Block C utility icon in the given theme. */
export function blockCIconSrc(key: BlockCIconKey, theme: IconTheme, scale: 1 | 2 = 1): string {
  const suffix = scale === 2 ? "@2x" : "";
  return `/ui/station-icons-c/${key}-16-${theme}${suffix}.png`;
}
