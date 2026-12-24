import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useDesktopSkin } from "./useSkin";

// Names a proposal in chat by its title, never by its raw id (new look on desktop only).
// One entry per proposal, shared by every place on screen that names it, so each title is fetched once.
type Entry = { title: string; state: "new" | "loading" | "done"; shown: number };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const NO_TITLE = "this proposal";

const announce = () => listeners.forEach(listener => listener());
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

async function load(entry: Entry, teamId: string, proposalId: string) {
  entry.state = "loading";
  try {
    const response = await fetch(`/__vibesquad/proposals/find?${new URLSearchParams({ teamId, proposalId })}`);
    const title = response.ok ? (await response.json() as { proposal?: { title?: unknown } } | null)?.proposal?.title : "";
    if (typeof title === "string") entry.title = title.trim();
    // 404 = the record is gone, which is an answer. Any other failure is asked again the next time the proposal is shown.
    entry.state = response.ok || response.status === 404 ? "done" : "new";
  } catch { entry.state = "new"; }
  announce();
}

/** The title, or "this proposal". Proposals on screen that would read the same are numbered to tell them apart. */
function nameOf(key: string): string {
  const name = entries.get(key)?.title || NO_TITLE;
  const same = [...entries].filter(([, entry]) => entry.shown > 0 && (entry.title || NO_TITLE) === name);
  const at = same.findIndex(([other]) => other === key);
  return same.length > 1 && at >= 0 ? `${name} (${at + 1})` : name;
}

export function ProposalName({ teamId, id }: { teamId: string; id: string }) {
  const on = useDesktopSkin();
  const key = `${teamId}|${id}`;
  const name = useSyncExternalStore(subscribe, useCallback(() => on ? nameOf(key) : id, [on, key, id]), () => id);
  useEffect(() => {
    if (!on) return;
    const entry = entries.get(key) ?? { title: "", state: "new", shown: 0 };
    entries.set(key, entry);
    entry.shown++;
    if (entry.state === "new") void load(entry, teamId, id);
    announce();
    return () => { entry.shown--; announce(); };
  }, [on, key, teamId, id]);
  return <>{name}</>;
}
