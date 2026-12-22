// Cockpit column widths (L1). The 66px project rail is fixed; the track and chat columns are owner-resizable and the center takes the rest.
// Defaults: chat 22% of the cockpit (never below 260px), track 16% clamped 218..304px. Saved widths live per device.
export const COCKPIT_RAIL = 66;
const SPLITTER = 12;
const GAP = 6;
const PAD = 12;
export const CENTER_MIN = 360;
export const TRACK_MIN = 218;
export const CHAT_MIN = 260;
export const CHAT_FRACTION = 0.22;
export const CHAT_KEY = "vs.cockpitChatWidth.v2"; // versioned: a narrow width saved under the old key must not defeat the 22% default
export const TRACK_KEY = "vs.desk.cols.track";

export type ColumnPrefs = { track: number | null; chat: number | null };
export type ColumnLayout = {
  track: number; chat: number;
  trackMin: number; trackMax: number; trackDefault: number;
  chatMin: number; chatMax: number; chatDefault: number;
};

const valid = (width: number | null | undefined): width is number => typeof width === "number" && Number.isFinite(width) && width > 0;

/**
 * Resolves the column widths for a grid. Saved widths are untrusted: NaN, zero, negative and non-numbers fall back to the default;
 * huge ones are clamped. Chat is never under CHAT_MIN and never wider than the center column (nor lets the center fall under CENTER_MIN).
 */
export function resolveColumns(gridWidth: number, hasTrack: boolean, prefs: ColumnPrefs): ColumnLayout {
  const grid = Number.isFinite(gridWidth) && gridWidth > 0 ? gridWidth : 0;
  const fixed = COCKPIT_RAIL + PAD + (hasTrack ? 2 * SPLITTER + 5 * GAP : SPLITTER + 3 * GAP);
  const room = Math.max(0, grid - fixed - CENTER_MIN); // what the side columns may use while the center keeps CENTER_MIN
  const trackDefault = Math.min(304, Math.max(TRACK_MIN, Math.round(grid * 0.16)));
  const chatDefaultRaw = Math.max(CHAT_MIN, Math.round(grid * CHAT_FRACTION));
  // The widest chat for a given track: the center keeps CENTER_MIN and is never narrower than the chat (2 * chat <= grid - fixed - track).
  const chatCeiling = (track: number) => Math.max(CHAT_MIN, Math.min(room - track, Math.floor((grid - fixed - track) / 2)));
  let track = hasTrack ? Math.min(Math.max(TRACK_MIN, Math.round(valid(prefs.track) ? prefs.track : trackDefault)), Math.max(TRACK_MIN, room - CHAT_MIN)) : 0;
  let chat = Math.min(Math.max(CHAT_MIN, Math.round(valid(prefs.chat) ? prefs.chat : chatDefaultRaw)), chatCeiling(track));
  // A shrunk window takes the overflow from chat first (above), then from the track, before the center gives anything up.
  const over = track + chat - room;
  if (over > 0 && hasTrack) track = Math.max(TRACK_MIN, track - over);
  const chatMax = chatCeiling(track);
  chat = Math.min(chat, chatMax);
  const trackMax = Math.max(TRACK_MIN, room - chat);
  return {
    track, chat,
    trackMin: TRACK_MIN, trackMax, trackDefault: Math.min(trackDefault, trackMax),
    chatMin: CHAT_MIN, chatMax, chatDefault: Math.min(chatDefaultRaw, chatMax),
  };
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
