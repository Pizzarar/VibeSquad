// Cockpit column widths (L1). The 66px project rail is fixed; the chat column is owner-resizable and the center takes the rest.
// Default: chat 26% of the cockpit (never below 260px, never wider than the center). Saved widths live per device.
// The Promise track column was removed 12-22 (ny-bc1d0fce477c16b12c24): its width went to the center and chat. A width saved under the
// old track key (vs.desk.cols.track) is never read, so an old saved layout loads with no gap.
export const COCKPIT_RAIL = 66;
const SPLITTER = 12;
const GAP = 6;
const PAD = 12;
export const CENTER_MIN = 360;
export const CHAT_MIN = 260;
export const CHAT_FRACTION = 0.26;
export const CHAT_KEY = "vs.cockpitChatWidth.v2"; // versioned: a narrow width saved under the old key must not defeat the default

export type ColumnPrefs = { chat: number | null };
export type ColumnLayout = { chat: number; chatMin: number; chatMax: number; chatDefault: number };

const valid = (width: number | null | undefined): width is number => typeof width === "number" && Number.isFinite(width) && width > 0;

/**
 * Resolves the chat width for a grid. Saved widths are untrusted: NaN, zero, negative and non-numbers fall back to the default;
 * huge ones are clamped. Chat is never under CHAT_MIN and never wider than the center column (nor lets the center fall under CENTER_MIN).
 */
export function resolveColumns(gridWidth: number, prefs: ColumnPrefs): ColumnLayout {
  const grid = Number.isFinite(gridWidth) && gridWidth > 0 ? gridWidth : 0;
  const fixed = COCKPIT_RAIL + PAD + SPLITTER + 3 * GAP;
  const room = Math.max(0, grid - fixed - CENTER_MIN); // what the chat may use while the center keeps CENTER_MIN
  const chatDefaultRaw = Math.max(CHAT_MIN, Math.round(grid * CHAT_FRACTION));
  // The widest chat: the center keeps CENTER_MIN and is never narrower than the chat (2 * chat <= grid - fixed).
  const chatMax = Math.max(CHAT_MIN, Math.min(room, Math.floor((grid - fixed) / 2)));
  const chat = Math.min(Math.max(CHAT_MIN, Math.round(valid(prefs.chat) ? prefs.chat : chatDefaultRaw)), chatMax);
  return { chat, chatMin: CHAT_MIN, chatMax, chatDefault: Math.min(chatDefaultRaw, chatMax) };
}

export function readWidth(key: string): number | null {
  try {
    const width = Number(localStorage.getItem(key));
    return Number.isFinite(width) && width > 0 ? width : null;
  } catch {
    return null;
  }
}

export function writeWidth(key: string, width: number | null) {
  try {
    if (width === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(width));
  } catch {
    // Keep the chosen width for this session if storage is unavailable.
  }
}
