export const STATION_ICON_KEYS = [
  "home",
  "decide",
  "try",
  "conference",
  "search",
  "projects",
  "timeline",
] as const;

export const BLOCK_B_ICON_KEYS = [
  "broken-link",
  "needs-you",
  "promise-track",
  "play",
  "pause",
  "stop",
  "step",
  "new-project",
] as const;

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

export const BLOCK_D_ICON_KEYS = [
  "more",
  "split",
  "thumb-up",
  "warn",
  "subagent",
] as const;

export type StationIconKey = (typeof STATION_ICON_KEYS)[number];
export type BlockBIconKey = (typeof BLOCK_B_ICON_KEYS)[number];
export type BlockCIconKey = (typeof BLOCK_C_ICON_KEYS)[number];
export type BlockDIconKey = (typeof BLOCK_D_ICON_KEYS)[number];
export type UtilityIconKey = StationIconKey | Exclude<BlockBIconKey, BlockCIconKey> | BlockCIconKey | BlockDIconKey;
export type IconTheme = "dark" | "light";

function normalizeBaseUrl(base: string | undefined): string {
  if (!base) return "/";
  return base.endsWith("/") ? base : `${base}/`;
}

function iconSrc(directory: string, key: string, theme: IconTheme, scale: 1 | 2, baseUrl: string | undefined, stationNaming = false): string {
  const base = normalizeBaseUrl(baseUrl ?? (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL);
  const suffix = scale === 2 ? "@2x" : "";
  const filename = stationNaming ? `${key}-${theme}-16${suffix}.png` : `${key}-16-${theme}${suffix}.png`;
  return `${base}ui/${directory}/${filename}`;
}

/** Resolve a 16px base station icon in the given theme. */
export function stationIconSrc(key: StationIconKey, theme: IconTheme, scale: 1 | 2 = 1, baseUrl?: string): string {
  return iconSrc("station-icons", key, theme, scale, baseUrl, true);
}

/** Resolve a 16px Block B utility icon in the given theme. */
export function blockBIconSrc(key: BlockBIconKey, theme: IconTheme, scale: 1 | 2 = 1, baseUrl?: string): string {
  return iconSrc("station-icons-b", key, theme, scale, baseUrl);
}

/** Resolve the 1x or 2x asset path for a Block C utility icon in the given theme. */
export function blockCIconSrc(key: BlockCIconKey, theme: IconTheme, scale: 1 | 2 = 1, baseUrl?: string): string {
  return iconSrc("station-icons-c", key, theme, scale, baseUrl);
}

/** Resolve a 16px Block D utility icon in the given theme. */
export function blockDIconSrc(key: BlockDIconKey, theme: IconTheme, scale: 1 | 2 = 1, baseUrl?: string): string {
  return iconSrc("station-icons-d", key, theme, scale, baseUrl);
}

/** Resolve any UtilityIcon key. The existing Block C stop icon keeps priority over Block B's stop key. */
export function utilityIconSrc(key: UtilityIconKey, theme: IconTheme, scale: 1 | 2 = 1, baseUrl?: string): string {
  if ((BLOCK_C_ICON_KEYS as readonly string[]).includes(key)) return blockCIconSrc(key as BlockCIconKey, theme, scale, baseUrl);
  if ((BLOCK_D_ICON_KEYS as readonly string[]).includes(key)) return blockDIconSrc(key as BlockDIconKey, theme, scale, baseUrl);
  if ((STATION_ICON_KEYS as readonly string[]).includes(key)) return stationIconSrc(key as StationIconKey, theme, scale, baseUrl);
  if ((BLOCK_B_ICON_KEYS as readonly string[]).includes(key)) return blockBIconSrc(key as BlockBIconKey, theme, scale, baseUrl);
  throw new Error(`Unknown utility icon: ${String(key)}`);
}
