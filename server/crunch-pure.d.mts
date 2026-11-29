export type CrunchLaneLike = {
  id?: string;
  aliases?: string[];
  crunch?: boolean;
  state?: string;
  removedAt?: unknown;
  [k: string]: unknown;
};

export type CrunchTeamLike = {
  id?: string;
  vibeMode?: boolean;
  lanes?: CrunchLaneLike[];
  [k: string]: unknown;
};

export function findCrunchLane<L extends CrunchLaneLike = CrunchLaneLike>(
  team: { lanes?: L[] } | null | undefined,
  laneId: string | null | undefined,
): L | undefined;
export function laneCrunchFlag(team: CrunchTeamLike | null | undefined, laneId?: string | null): boolean | undefined;
export function effectiveCrunch(team: CrunchTeamLike | null | undefined, laneId?: string | null): boolean;
