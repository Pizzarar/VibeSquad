import { isViewAsleep } from "./boringFolders";
import { isProjectDecideIncomplete } from "./decideCounts";
import { navigateFromPhoneLayersToUrl } from "./phoneBack";
import type { SchedulerStatus } from "./shellV2Logic";
import type { FolderDef, TeamView } from "./teams";

export type RailProject = {
  id: string;
  name: string;
  color: string;
  folder?: string;
  needsYou: number | null;
  needsIncomplete?: boolean;
  /** Runner-confirmed running agents (roster status "running") in this project. */
  running: number;
  state: "asleep" | "on hold" | "building" | "idle";
};

export function projectRailItems(
  views: TeamView[],
  folders: FolderDef[],
  counts: ReadonlyMap<string, number>,
  scheduler: SchedulerStatus | null,
  decideTotal: number | null = 0,
  decideIncomplete = false,
  incompleteProjects?: ReadonlySet<string>,
): RailProject[] {
  const countsKnown = decideTotal !== null;
  return views.map(view => {
    const { id, name, color, direction, folder } = view.team;
    const key = id.toLowerCase();
    const held = scheduler?.projects[key]?.held ?? Boolean(direction?.hold);
    const state = isViewAsleep(view, folders) ? "asleep" : held ? "on hold" : view.running ? "building" : "idle";
    const needsIncomplete = isProjectDecideIncomplete(decideIncomplete, incompleteProjects, key);
    return { id, name: name || id, color, folder, needsYou: countsKnown ? counts.get(key) ?? 0 : null, needsIncomplete, running: view.running, state };
  });
}

export function nextRailIndex(key: string, index: number, length: number): number | null {
  switch (key) {
    case "ArrowUp":
    case "ArrowLeft":
      return (index + length - 1) % length;
    case "ArrowDown":
    case "ArrowRight":
      return (index + 1) % length;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return null;
  }
}

/** Jump to the Decision Desk at a specific ask (replaced by Desk5's decideLink.openDecideAt later). */
export function jumpToAsk(askId?: string, onDecide?: () => void) {
  if (typeof window === "undefined") return;
  const hash = askId ? `#boring-decision-card-${askId}` : "";
  if (onDecide) {
    if (hash) window.history.replaceState(window.history.state ?? null, "", `${window.location.pathname}${window.location.search}${hash}`);
    onDecide();
    return;
  }
  const params = new URLSearchParams(window.location.search);
  for (const key of ["team", "agent", "slot", "lane", "role", "tab", "room", "decisionProject"]) params.delete(key);
  params.set("view", "decisions");
  const search = params.toString();
  navigateFromPhoneLayersToUrl(`${window.location.pathname}${search ? `?${search}` : ""}${hash}`);
}

