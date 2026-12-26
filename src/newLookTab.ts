// The old project page's tabs have their own pages in the new look: Standup is the Timeline, Idea Inbox is the Inbox station.
// Old links (?team=x&tab=standup) are rewritten before anything reads them, so reload and Back/Forward see one address.
import { readSkin } from "./skin.ts";

const STATION = new Map([["standup", "station:timeline"], ["inbox", "station:inbox"]]);

/** The same address with the tab's new page in it, or null when there is nothing to rewrite. */
export function newLookTabSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  const station = STATION.get(params.get("tab") ?? "");
  if (!station || !params.get("team") || ["agent", "slot", "lane", "view"].some(key => params.get(key))) return null;
  params.delete("tab");
  params.set("agent", station);
  return `?${params}`;
}

/** Rewrites the current history entry in place. The old look and overview tab entries keep their tabs. */
export function applyNewLookTab() {
  const next = readSkin() && !history.state?.vsOverview ? newLookTabSearch(location.search) : null;
  if (next) history.replaceState(history.state, "", `${location.pathname}${next}${location.hash}`);
}
