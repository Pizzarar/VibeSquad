import { isViewAsleep } from "./boringFolders";
import type { SchedulerStatus } from "./shellV2Logic";
import type { FolderDef, TeamView } from "./teams";

export type RailProject = {
  id: string;
  name: string;
  color: string;
  folder?: string;
  needsYou: number;
  state: "asleep" | "on hold" | "building" | "idle";
};

export function projectRailItems(
  views: TeamView[],
  folders: FolderDef[],
  needsProjectIds: Iterable<string>,
  scheduler: SchedulerStatus | null,
): RailProject[] {
  const counts = new Map<string, number>();
  for (const id of needsProjectIds) {
    const key = id.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return views.map(view => {
    const { id, name, color, direction, folder } = view.team;
    const key = id.toLowerCase();
    const held = scheduler?.projects[key]?.held ?? Boolean(direction?.hold);
    const state = isViewAsleep(view, folders) ? "asleep" : held ? "on hold" : view.running ? "building" : "idle";
    return { id, name: name || id, color, folder, needsYou: counts.get(key) ?? 0, state };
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
