// How tall the new-look chat's Tools panel may get. Kept apart from the component so tests can load it.
export const TOOLS_SHARE_KEY = "vs.chat-tools.share"; // cap as a share of the chat's height; absent = the default
export const TOOLS_DEFAULT_SHARE = 0.4;
const chatMin = 140; // the conversation keeps at least this much
const panelMin = 110;

/** The panel's tallest height in px. `chat` is the whole chat, `room` what the conversation and the panel share. */
export function toolsCap(share: number, chat: number, room: number): number {
  const max = Math.max(room / 2, room - chatMin); // a very short chat splits evenly
  return Math.round(Math.max(Math.min(panelMin, max), Math.min(max, share * chat)));
}

export function parseToolsShare(raw: string | null): number | null {
  const share = raw ? Number(raw) : NaN;
  return share > 0 && share <= 1 ? share : null;
}
