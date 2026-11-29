// Crunch mode writer + per-lane Crunch model (PLAN_CRUNCH_MODE C3, PLAN_LANE_CRUNCH L2). Pure logic, deps injected so it is unit-testable without React.
// Writes are chained per Squad: one PUT at a time, so a second click (Squad or lane) can never race a first one into a 409 whose stale
// updater would re-apply the older value (and fire an extra C2 wake wave). A failed save rolls the local copy back.
export type CrunchDeps = {
  /** Writes vibeMode=on for the team; resolves {disk:false} when the registry write did not land. */
  save: (teamId: string, on: boolean) => Promise<{ disk: boolean }>;
  /** Drops the optimistic local copy and returns to the registry file. */
  rollback: () => void;
};

export type LaneCrunchDeps = {
  /** Writes (or clears when undefined) lane.crunch on teamId/laneId; resolves {disk:false} when the registry write did not land. */
  save: (teamId: string, laneId: string, value: boolean | undefined, fallbackName?: string) => Promise<{ disk: boolean }>;
  /** Drops the optimistic local copy and returns to the registry file. */
  rollback: () => void;
};

export type TeamWriteQueue = <T>(teamId: string, fn: () => Promise<T>) => Promise<T>;

export function createTeamWriteQueue(): TeamWriteQueue {
  const tails = new Map<string, Promise<unknown>>();
  return function enqueue<T>(teamId: string, fn: () => Promise<T>): Promise<T> {
    const run = (tails.get(teamId) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => undefined);
    tails.set(teamId, tail);
    void tail.then(() => { if (tails.get(teamId) === tail) tails.delete(teamId); });
    return run;
  };
}

export function createCrunchSetter(deps: CrunchDeps, queue: TeamWriteQueue = createTeamWriteQueue()) {
  return function setCrunch(teamId: string, on: boolean): Promise<boolean> {
    return queue(teamId, async () => {
      let ok = false;
      try {
        ok = (await deps.save(teamId, on)).disk;
      } catch {
        ok = false;
      }
      if (!ok) deps.rollback();
      return ok;
    });
  };
}

export function createLaneCrunchSetter(deps: LaneCrunchDeps, queue: TeamWriteQueue = createTeamWriteQueue()) {
  return function setLaneCrunch(teamId: string, laneId: string, value: boolean | undefined, fallbackName?: string): Promise<boolean> {
    return queue(teamId, async () => {
      let ok = false;
      try {
        ok = (await deps.save(teamId, laneId, value, fallbackName)).disk;
      } catch {
        ok = false;
      }
      if (!ok) deps.rollback();
      return ok;
    });
  };
}

export type CrunchLaneLike = {
  id: string;
  name?: string;
  code?: string;
  aliases?: string[];
  hub?: boolean;
  dynamic?: boolean;
  state?: string;
  crunch?: boolean;
};

export type CrunchTeamLike = {
  id?: string;
  name?: string;
  vibeMode?: boolean;
  lanes?: CrunchLaneLike[];
};

export type LaneCrunchState = "inherit" | "on" | "off";

function laneMatchesId(l: CrunchLaneLike | null | undefined, raw: string, lc: string): boolean {
  if (!l) return false;
  if (l.id === raw || String(l.id ?? "").toLowerCase() === lc) return true;
  return Boolean(l.aliases?.some((a) => String(a ?? "").toLowerCase() === lc));
}

function isLiveRegistryLane(l: CrunchLaneLike | null | undefined): boolean {
  return Boolean(l && l.state !== "removed" && !l.dynamic);
}

/** Resolves a live (non-removed, non-dynamic) lane entry in `team.lanes` by exact id, else case-insensitive id / alias. */
export function findCrunchLane<L extends CrunchLaneLike>(team: { lanes?: L[] } | null | undefined, laneId: string | null | undefined): L | undefined {
  const raw = typeof laneId === "string" ? laneId.trim() : "";
  if (!raw || !Array.isArray(team?.lanes)) return undefined;
  const lc = raw.toLowerCase();
  return (
    team.lanes.find((l) => isLiveRegistryLane(l) && l.id === raw) ??
    team.lanes.find((l) => isLiveRegistryLane(l) && laneMatchesId(l, raw, lc))
  );
}

/**
 * True when `laneId` has NO live registry record in `team.lanes` and matches a `state: "removed"` record
 * (by exact id, case-insensitive id, or alias). A live registry record always wins (e.g. a lane whose `aliases`
 * took over a removed record's id).
 */
export function isLaneRemoved(team: { lanes?: CrunchLaneLike[] } | null | undefined, laneId: string | null | undefined): boolean {
  const raw = typeof laneId === "string" ? laneId.trim() : "";
  if (!raw || !Array.isArray(team?.lanes)) return false;
  if (findCrunchLane(team, raw) !== undefined) return false;
  const lc = raw.toLowerCase();
  return team.lanes.some((l) => l?.state === "removed" && laneMatchesId(l, raw, lc));
}

/** Explicit lane Crunch flag (`true` | `false`), or `undefined` when absent / inheriting. */
export function laneCrunchValue(
  team: CrunchTeamLike | null | undefined,
  laneId: string | null | undefined,
  fallbackLane?: { crunch?: boolean } | null,
): boolean | undefined {
  const found = findCrunchLane(team, laneId);
  const c = found !== undefined ? found.crunch : fallbackLane?.crunch;
  return typeof c === "boolean" ? c : undefined;
}

/** Explicit 3-way state for menus ("inherit" | "on" | "off"). */
export function laneCrunchState(
  team: CrunchTeamLike | null | undefined,
  laneId: string | null | undefined,
  fallbackLane?: { crunch?: boolean } | null,
): LaneCrunchState {
  const v = laneCrunchValue(team, laneId, fallbackLane);
  return v === true ? "on" : v === false ? "off" : "inherit";
}

/**
 * PLAN_LANE_CRUNCH: effective Crunch for `(team, laneId)` = `lane.crunch ?? team.vibeMode === true`.
 * Absent `lane.crunch` inherits the Squad toggle; an explicit `false` stays off even while the Squad is on.
 */
export function effectiveCrunch(
  team: CrunchTeamLike | null | undefined,
  laneId?: string | null,
  fallbackLane?: { crunch?: boolean } | null,
): boolean {
  if (!team) return false;
  return laneCrunchValue(team, laneId, fallbackLane) ?? (team.vibeMode === true);
}

/** True only when the lane's effective Crunch differs from the Squad value (when the sidebar row renders its mark). */
export function laneCrunchDiffers(
  team: CrunchTeamLike | null | undefined,
  laneId: string | null | undefined,
  fallbackLane?: { crunch?: boolean } | null,
): boolean {
  if (!team || !laneId) return false;
  return effectiveCrunch(team, laneId, fallbackLane) !== (team.vibeMode === true);
}

/** Count of non-removed lanes whose EFFECTIVE Crunch differs from the Squad (same predicate as `laneCrunchDiffers`, so it equals the row marks). */
export function crunchOverrideCount(team: CrunchTeamLike | null | undefined): number {
  if (!Array.isArray(team?.lanes)) return 0;
  return team.lanes.filter((l) => l?.state !== "removed" && typeof l?.crunch === "boolean" && l.crunch !== (team.vibeMode === true)).length;
}

export function crunchOverrideSuffix(count: number): string {
  if (count <= 0) return "";
  return count === 1 ? "(1 lane overrides)" : `(${count} lanes override)`;
}

/** Next state in the 2-way cycle (`inherit <-> !squadOn`): never creates a hidden same-as-Squad pin. Any explicit value returns to Inherit. */
export function nextLaneCrunch(
  team: CrunchTeamLike | null | undefined,
  laneId: string | null | undefined,
  fallbackLane?: { crunch?: boolean } | null,
): boolean | undefined {
  const cur = laneCrunchValue(team, laneId, fallbackLane);
  return cur === undefined ? team?.vibeMode !== true : undefined;
}

/** Pure `saveTeams` updater: sets `lane.crunch` to `true`/`false`, or deletes the key when `undefined` (Inherit). Never pushes a duplicate when any record (including removed) matches by id or alias. */
export function patchLaneCrunch<L extends { id: string; name: string; aliases?: string[]; state?: string; crunch?: boolean }, T extends { id: string; lanes: L[] }>(
  teams: T[],
  teamId: string,
  laneId: string,
  value: boolean | undefined,
  fallbackName?: string,
): T[] {
  const raw = laneId.trim();
  const lc = raw.toLowerCase();
  return teams.map((t) => {
    if (t.id !== teamId || !raw) return t;
    const liveMatch = findCrunchLane(t, raw);
    if (liveMatch) {
      const lanes = t.lanes.map((l) => {
        if (l !== liveMatch) return l;
        if (value === undefined) {
          const { crunch: _crunch, ...rest } = l;
          return rest as L;
        }
        return { ...l, crunch: value };
      });
      return { ...t, lanes };
    }
    if (t.lanes.some((l) => laneMatchesId(l, raw, lc))) return t;
    if (value === undefined) return t;
    return { ...t, lanes: [...t.lanes, { id: raw, name: fallbackName || raw, crunch: value } as L] };
  });
}

export type CrunchPaletteItem = { id: string; kind: "action"; label: string; hint: string };

const COMMAND_WORDS = ["turn", "crunch", "on", "off", "mode", "auto", "pilot", "auto-pilot"];
const words = (n: string) => n.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * C3: "Turn Crunch on/off · <Squad>". The current Squad is always offered, first. Another Squad appears only when, after dropping
 * command words (any prefix of turn/crunch/on/off/mode/auto-pilot), a remaining token of 2+ chars is a prefix of a word in its name
 * or equals its id or initials ("efi" finds Escape From Idle). A bare "crunch" + Enter therefore never reaches another Squad.
 */
export function crunchPaletteItems(squads: { id: string; name: string; on: boolean }[], currentId: string | null, q: string): CrunchPaletteItem[] {
  const tokens = q.trim().toLowerCase().split(/\s+/).filter((t) => t && !COMMAND_WORDS.some((w) => w.startsWith(t)));
  const initials = (n: string) => words(n).map((w) => w[0]).join("");
  const hit = (s: { id: string; name: string }) =>
    tokens.some((t) => t.length >= 2 && (words(s.name).some((w) => w.startsWith(t)) || t === s.id.toLowerCase() || t === initials(s.name)));
  const cur = squads.filter((s) => s.id === currentId);
  const others = squads.filter((s) => s.id !== currentId && hit(s));
  return [...cur, ...others].map<CrunchPaletteItem>((s) => ({
    id: `action:crunch:${s.id}`,
    kind: "action",
    label: `Turn Crunch ${s.on ? "off" : "on"} · ${s.name}`,
    hint: `crunch mode on off auto-pilot ${s.id} ${initials(s.name)}`,
  }));
}

/**
 * PLAN_LANE_CRUNCH L2: "Crunch lane: <lane>" palette actions for the current Squad's non-hub, non-removed lanes.
 */
export function crunchLanePaletteItems(
  team: { id: string; name: string; vibeMode?: boolean; lanes?: { id: string; name: string; code?: string; aliases?: string[]; hub?: boolean; hidden?: boolean; dynamic?: boolean; state?: string; crunch?: boolean }[] } | null | undefined,
  query?: string,
): CrunchPaletteItem[] {
  if (!team) return [];
  // Polish m3: a bare "crunch" must not list every lane; rows appear once the query names a lane (name/alias/@code) or says "lane".
  // query === undefined keeps the unfiltered list (empty-palette browse, callers that filter themselves).
  const qn = query === undefined ? null : query.toLowerCase().replace(/@/g, "").trim();
  const squadOn = team.vibeMode === true;
  const allLanes = team.lanes ?? [];
  const hasExplicitHub = allLanes.some((l) => l.hub === true);
  const isHub = (l: { id: string; hub?: boolean }) => l.hub === true || (!hasExplicitHub && l.id === team.id);
  const removedKeys = new Set<string>();
  for (const l of allLanes) {
    if (l.state !== "removed") continue;
    removedKeys.add(String(l.id ?? "").toLowerCase());
    for (const a of l.aliases ?? []) removedKeys.add(String(a ?? "").toLowerCase());
  }
  const matchesRemoved = (l: { id: string; aliases?: string[] }) =>
    removedKeys.has(String(l.id ?? "").toLowerCase()) || Boolean(l.aliases?.some((a) => removedKeys.has(String(a ?? "").toLowerCase())));
  const seen = new Set<string>();
  const fmt = (v: boolean | undefined) => (v === true ? "On" : v === false ? "Off" : `Inherit (Squad ${squadOn ? "on" : "off"})`);
  return allLanes
    .filter((l) => {
      if (l.state === "removed" || l.hidden === true || l.id === "_other" || isHub(l)) return false;
      const live = isLiveRegistryLane(l) ? l : findCrunchLane(team, l.id);
      if (l.dynamic && live) return false;
      if (!live && matchesRemoved(l)) return false;
      const key = String(l.id ?? "").toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .filter((l) => {
      if (qn === null || qn === "") return true;
      if (/\blane/.test(qn)) return true;
      const toks = qn.split(/\s+/).filter((t) => t && !["crunch", "mode", "on", "off", "inherit", "auto", "pilot"].includes(t));
      if (!toks.length) return false;
      const names = [l.id, l.name, l.code, ...(l.aliases ?? [])].map((x) => String(x ?? "").toLowerCase().replace(/@/g, ""));
      return toks.some((t) => names.some((n) => n.includes(t)));
    })
    .map<CrunchPaletteItem>((l) => {
      const cur = typeof l.crunch === "boolean" ? l.crunch : undefined;
      const next = nextLaneCrunch(team, l.id, l);
      const code = (l.code || l.id).replace(/^@/, "");
      return {
        id: `action:crunch-lane:${team.id}:${l.id}`,
        kind: "action",
        label: `Crunch lane: ${l.name} · ${fmt(cur)} → ${fmt(next)}`,
        hint: `crunch lane mode on off inherit auto-pilot ${l.id} ${code ? `@${code} ${code}` : ""}`.trim(),
      };
    });
}
