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
export const CHAT_KEY = "vs.cockpitChatWidth"; // pre-existing key: a width saved before L1 still applies
export const TRACK_KEY = "vs.desk.cols.track";

export type ColumnPrefs = { track: number | null; chat: number | null };
export type ColumnLayout = {
  track: number; chat: number;
  trackMin: number; trackMax: number; trackDefault: number;
  chatMin: number; chatMax: number; chatDefault: number;
};

export function resolveColumns(gridWidth: number, hasTrack: boolean, prefs: ColumnPrefs): ColumnLayout {
  const fixed = COCKPIT_RAIL + PAD + (hasTrack ? 2 * SPLITTER + 5 * GAP : SPLITTER + 3 * GAP);
  const room = Math.max(0, gridWidth - fixed - CENTER_MIN); // what the side columns may use while the center keeps CENTER_MIN
  const trackDefault = Math.min(304, Math.max(TRACK_MIN, Math.round(gridWidth * 0.16)));
  const chatDefault = Math.max(CHAT_MIN, Math.round(gridWidth * CHAT_FRACTION));
  let track = hasTrack ? Math.max(TRACK_MIN, Math.round(prefs.track ?? trackDefault)) : 0;
  let chat = Math.max(CHAT_MIN, Math.round(prefs.chat ?? chatDefault));
  // A shrunk window takes the overflow from chat first, then from the track, before the center gives anything up.
  let over = track + chat - room;
  if (over > 0) {
    const cut = Math.min(over, chat - CHAT_MIN);
    chat -= cut;
    over -= cut;
    if (over > 0 && hasTrack) track = Math.max(TRACK_MIN, track - over);
  }
  return {
    track, chat,
    trackMin: TRACK_MIN, trackMax: Math.max(TRACK_MIN, room - chat), trackDefault: Math.min(trackDefault, Math.max(TRACK_MIN, room - chat)),
    chatMin: CHAT_MIN, chatMax: Math.max(CHAT_MIN, room - track), chatDefault: Math.min(chatDefault, Math.max(CHAT_MIN, room - track)),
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
