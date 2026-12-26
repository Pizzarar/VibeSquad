import type { TeamDef } from "./teams";

export function slugProjectId(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function uniqueProjectId(name: string, existing: readonly Pick<TeamDef, "id">[]): string {
  const base = slugProjectId(name) || "project";
  const taken = new Set(existing.map((t) => t.id.toLowerCase()));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export function createProjectDef(
  name: string,
  folder: string,
  existing: readonly Pick<TeamDef, "id">[],
): TeamDef {
  const trimmedName = name.trim();
  const trimmedFolder = folder.trim();
  return {
    id: uniqueProjectId(trimmedName, existing),
    name: trimmedName,
    color: "#00f0ff",
    lanes: [],
    paths: trimmedFolder ? [trimmedFolder] : [],
  };
}

/**
 * Prepare project rows for saving without mutating existing IDs, dropping hidden fields,
 * or injecting default token values into projects the user did not change.
 */
export function prepareTeamsForSave(teams: TeamDef[], baseTeams: TeamDef[]): TeamDef[] {
  const baseById = new Map(baseTeams.map((t) => [t.id, t]));
  return teams
    .filter((t) => t.id.trim())
    .map((t) => {
      const baseTeam = baseById.get(t.id);
      if (baseTeam && JSON.stringify(t) === JSON.stringify(baseTeam)) {
        return baseTeam;
      }
      return t;
    });
}

/** Resolve which project row (and whether its Advanced section) should open for a Settings deep link. */
export function revealProjectSettingTarget(
  id: string,
  teams: readonly Pick<TeamDef, "id">[],
  crunchTargetId: string | null,
): { index: number; openAdvanced: boolean } | null {
  if (!teams.length) return null;
  if (id === "path-matchers") {
    return { index: 0, openAdvanced: false };
  }
  if (id === "token-thresholds") {
    return { index: 0, openAdvanced: true };
  }
  if (id === "crunch-mode" || id === "storybook-studio") {
    const idx = crunchTargetId ? teams.findIndex((t) => t.id === crunchTargetId) : -1;
    return { index: idx >= 0 ? idx : 0, openAdvanced: false };
  }
  return null;
}

export function shiftIndexSetOnRemove(prev: ReadonlySet<number>, removedIndex: number): Set<number> {
  const next = new Set<number>();
  for (const idx of prev) {
    if (idx < removedIndex) next.add(idx);
    else if (idx > removedIndex) next.add(idx - 1);
  }
  return next;
}

export function shiftIndexSetOnInsert(prev: ReadonlySet<number>, insertedIndex: number): Set<number> {
  const next = new Set<number>();
  for (const idx of prev) {
    next.add(idx >= insertedIndex ? idx + 1 : idx);
  }
  return next;
}
