import type { AutonomyMode } from "../server/studio-autonomy-policy.mjs";
import type { PaseoAgent } from "./agentTypes";
import { useSyncExternalStore } from "react";
import { errorRoutedToLead, kindOfAttention } from "./attentionItems.ts";
import { isLocallyHidden, isMarkedUnread } from "./attentionLocal.ts";
import { ownerNeedsYouOf } from "../server/token-flag-text.mjs";
import { getUserName, needsYouBadge } from "./userName.ts";
import teamsFile from "../teams.example.json" with { type: "json" };
import {
  UNASSIGNED_TEAM_ID,
  UNASSIGNED_TEAM_NAME,
  formatDisplayTitle,
  laneCodesForTeam,
  isBrainstormAgent as identityIsBrainstormAgent,
  kindOf as identityKindOf,
  ordOf as identityOrdOf,
  resolveAgentIdentity,
  resolveLaneQuery,
  topicOf as identityTopicOf,
} from "./identity.ts";
import type { PinFields } from "./pins.ts";
import { DEMO } from "./demoFlag.ts";
import { isRemote } from "./remoteSession.ts";
import { mergeTeams } from "./teamsMerge.ts";

/** A standing background lane: the Squad's Bug Runner or its Perfection audit lane. `bug: true` (B2) still reads as kind "bug". */
export type LaneKind = "bug" | "audit";
// A lane is a pinned Team in the UI. Pin fields (state, doneAt, order, lastProfile) live in src/pins.ts
// and round-trip through saveTeams untouched; lanes without `state` count as pinned.
export type LaneDef = { id: string; name: string; controller?: "classic" | "one-chat"; code?: string; paths?: string[]; aliases?: string[]; hub?: boolean; bug?: boolean; kind?: LaneKind; hidden?: boolean; /** Per-lane Crunch override (PLAN_LANE_CRUNCH): true = on, false = off, absent = inherit Squad vibeMode. */ crunch?: boolean; /** derived from live members, not registered */ dynamic?: boolean; /** Buddy topic of a dynamic lane: a secondary label, never the lane name */ topic?: string } & PinFields;
/** The Squad's hub lane (RiffBot's). Explicit `hub: true` wins; with no flagged lane, the lane whose id is the Squad id. */
export function isHubLane(team: Pick<TeamDef, "id" | "lanes">, lane: Pick<LaneDef, "id" | "hub">): boolean {
  if (lane.hub === true) return true;
  return lane.id != null && !team.lanes.some((l) => l.hub === true) && lane.id === team.id;
}

/** Lane ids that count as a Squad's bug / audit lane when none is flagged (VibeSquad's existing lanes are `bug-chaser` and `perfection`). */
export const BUG_LANE_FALLBACK_IDS = ["bug-runner", "bug-chaser"];
export const AUDIT_LANE_FALLBACK_IDS = ["perfection"];
/** The lane's kind: `kind`, else `bug: true` as "bug" (no migration), else undefined. */
export function laneKindOf(lane: Pick<LaneDef, "kind" | "bug"> | null | undefined): LaneKind | undefined {
  return lane?.kind === "bug" || lane?.kind === "audit" ? lane.kind : lane?.bug === true ? "bug" : undefined;
}
const kindLaneCache = new WeakMap<object, { len: number; bug: unknown; audit: unknown }>();
function findKindLane<L extends Pick<LaneDef, "id" | "kind" | "bug">>(team: { lanes: L[] } | null | undefined, kind: LaneKind, fallback: string[]): L | null {
  const lanes = team?.lanes;
  if (!lanes) return null;
  let cached = kindLaneCache.get(lanes);
  if (!cached || cached.len !== lanes.length) {
    const scan = (k: LaneKind, fb: string[]) =>
      lanes.find((l) => laneKindOf(l) === k) ?? lanes.find((l) => laneKindOf(l) === undefined && fb.includes(l.id)) ?? null;
    cached = {
      len: lanes.length,
      bug: scan("bug", BUG_LANE_FALLBACK_IDS),
      audit: scan("audit", AUDIT_LANE_FALLBACK_IDS),
    };
    kindLaneCache.set(lanes, cached);
  }
  return (kind === "bug" ? cached.bug : cached.audit) as L | null;
}
/** The Squad's standing bug lane (its Buddy is the Bug Runner): kind "bug" (or `bug: true`), else a lane with a fallback id; null when none. Never creates one. */
export const findBugLane = <L extends Pick<LaneDef, "id" | "kind" | "bug">>(team: { lanes: L[] } | null | undefined): L | null => findKindLane(team, "bug", BUG_LANE_FALLBACK_IDS);
/** The Squad's standing audit lane (Perfection): kind "audit", else the lane `perfection`; null when none. */
export const findAuditLane = <L extends Pick<LaneDef, "id" | "kind" | "bug">>(team: { lanes: L[] } | null | undefined): L | null => findKindLane(team, "audit", AUDIT_LANE_FALLBACK_IDS);
/**
 * True for a lane kept out of the pin grid, focus rail and hub lane lists. Explicit `hidden` wins; otherwise the Squad's
 * bug and audit lanes (flagged or by fallback id, so VibeSquad's `bug-chaser` / `perfection` count) are hidden. The hub is never hidden.
 * Hidden lanes still resolve for vs, the inbox, vs who, the bug button and opening a chat from a finding.
 */
export function isHiddenLane(team: Pick<TeamDef, "id" | "lanes">, lane: Pick<LaneDef, "id" | "kind" | "bug" | "hub" | "hidden">): boolean {
  if (typeof lane.hidden === "boolean") return lane.hidden;
  if (isHubLane(team, lane)) return false;
  return findBugLane(team)?.id === lane.id || findAuditLane(team)?.id === lane.id;
}

export type TeamReleaseFreeze = { commit: string; at: string; release?: string; items?: string[] };
export type DirectionPriority = "push" | "maintain" | "park";
export type DirectionAutonomy = AutonomyMode;
export type DirectionHold = { at: string; by: string };
export type TeamDirection = {
  polishStopped?: boolean;
  releaseFreeze?: TeamReleaseFreeze;
  priority?: DirectionPriority;
  autonomy?: DirectionAutonomy;
  hold?: DirectionHold | null;
};

export type TeamDef = {
  /** One Chat W2-2 project default; a lane's own `controller` overrides it. Absent = classic. */
  controller?: "classic" | "one-chat";
  direction?: TeamDirection;
  id: string;
  name: string;
  color: string;
  lanes: LaneDef[];
  paths: string[];
  brainstormWarnTokens?: number;
  brainstormRestartTokens?: number;
  leadFlagTokens?: number;
  leadAutoHandoffTokens?: number;
  leadHardCapTokens?: number;
  /** Per-Squad "Crunch mode" (field kept as vibeMode): Buddies and Leads act on their leans. Off when absent. */
  vibeMode?: boolean;
  studioEnabled?: boolean;
  /** Per-Squad standing lane pointers for header quick-chips (docs/PLAN_PROJECT_CHIPS_WORKFLOWS.md). */
  quickLanes?: { bugs?: string; workflows?: string };
  /** B11a: the project folder this Squad sits in (a `FolderDef.name`); none = unfoldered (always awake). */
  folder?: string;
  /** PLAN_PROJECT_ORDER: the Main project, pinned above the Normal sidebar. At most one team carries it; per install, never in git. */
  main?: boolean;
};
export type TeamConfig = TeamDef;

/** B11a: a project folder. An asleep folder's Squads get no automated wakes (server/teams-file.mjs isTeamAsleep). */
export type FolderDef = { name: string; asleep: boolean };
/** The permanent Sleep folder and default seed mirror server/teams-file.mjs. */
export const SLEEP_FOLDER_NAME = "Sleep";
const SLEEP_FOLDER = Object.freeze({ name: SLEEP_FOLDER_NAME, asleep: true });
export const DEFAULT_FOLDERS: readonly FolderDef[] = Object.freeze([SLEEP_FOLDER]);
export function foldersOf(data: { folders?: unknown } | null | undefined): FolderDef[] {
  if (Array.isArray(data?.folders)) {
    const folders = (data.folders as FolderDef[]).map(f => f?.name === SLEEP_FOLDER_NAME ? { ...SLEEP_FOLDER } : f);
    if (!folders.some(f => f?.name === SLEEP_FOLDER_NAME)) folders.push({ ...SLEEP_FOLDER });
    return folders;
  }
  return DEFAULT_FOLDERS.map((f) => ({ ...f }));
}
/** True when the team sits in an asleep folder; no folder, an unknown folder or an unknown team id = awake. */
export function isTeamAsleep(
  teamOrId: Pick<TeamDef, "id" | "folder"> | string | null | undefined,
  cfg: { teams?: Pick<TeamDef, "id" | "folder">[]; folders?: FolderDef[] } = {},
): boolean {
  const lc = (v: unknown) => String(v ?? "").trim().toLowerCase();
  const team = typeof teamOrId === "string" ? (lc(teamOrId) ? cfg.teams?.find((t) => lc(t?.id) === lc(teamOrId)) : undefined) : teamOrId;
  const name = typeof team?.folder === "string" ? team.folder : "";
  if (!name) return false;
  return Boolean(foldersOf(cfg).find((f) => f?.name === name)?.asleep);
}

const OLD_BRAINSTORM_RESTART_DEFAULT = 150_000;
export const BRAINSTORM_RESTART_DEFAULT = 250_000;

// idea-2880: one source for the lead thresholds (server/lead-thresholds.mjs, shared with the server and the lead notes).
import { LEAD_AUTO_HANDOFF_DEFAULT, LEAD_FLAG_DEFAULT, LEAD_HARD_CAP_DEFAULT } from "../server/lead-thresholds.mjs";
export { LEAD_AUTO_HANDOFF_DEFAULT, LEAD_FLAG_DEFAULT, LEAD_HARD_CAP_DEFAULT };

export function getBrainstormThresholds(
  team?: { brainstormRestartTokens?: number } | null,
): { restartTokens: number } {
  const raw = team?.brainstormRestartTokens;
  const restartTokens = raw === OLD_BRAINSTORM_RESTART_DEFAULT ? BRAINSTORM_RESTART_DEFAULT : (raw ?? BRAINSTORM_RESTART_DEFAULT);
  return { restartTokens };
}

export function getLeadThresholds(
  team?: { leadFlagTokens?: number; leadAutoHandoffTokens?: number; leadHardCapTokens?: number } | null,
): { flagTokens: number; autoHandoffTokens: number; hardCapTokens: number } {
  const fileAny = registryFile as {
    leadFlagTokens?: number;
    leadHandoffTokens?: number;
    leadAutoHandoffTokens?: number;
    leadHardCapTokens?: number;
  };
  return {
    flagTokens: team?.leadFlagTokens ?? fileAny.leadFlagTokens ?? fileAny.leadHandoffTokens ?? LEAD_FLAG_DEFAULT,
    autoHandoffTokens: team?.leadAutoHandoffTokens ?? fileAny.leadAutoHandoffTokens ?? LEAD_AUTO_HANDOFF_DEFAULT,
    hardCapTokens: team?.leadHardCapTokens ?? fileAny.leadHardCapTokens ?? LEAD_HARD_CAP_DEFAULT,
  };
}

export function leadLadderFor(
  team?: { leadFlagTokens?: number; leadAutoHandoffTokens?: number; leadHardCapTokens?: number } | null,
): { warnAt: number; alertAt: number; capAt: number } {
  const t = getLeadThresholds(team);
  return { warnAt: t.flagTokens, alertAt: t.autoHandoffTokens, capAt: t.hardCapTokens };
}

const TEAMS_KEY = "vibesquad.teams";
// Last registry file seen from the server (~/.vibesquad/teams.json etc.); the bundled example until the first GET lands.
let registryFile: { teams: TeamDef[]; [k: string]: unknown } = teamsFile as { teams: TeamDef[] };
const diskTeams = (): TeamDef[] => JSON.parse(JSON.stringify(registryFile.teams));

// localStorage is only a first-paint cache; refreshTeams() replaces it with the server's registry.
function loadTeams(): TeamDef[] {
  try {
    const raw = localStorage.getItem(TEAMS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      // Only a revisioned { revision, teams } cache counts; a bare array predates revision tracking and may carry stale names.
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.revision === "string" && parsed.revision !== "unknown" && Array.isArray(parsed.teams)) return parsed.teams;
    }
  } catch {}
  return teamsFile.teams as TeamDef[];
}

// Live binding: importers see the new array after saveTeams(). Components re-render via useTeams().
export let TEAMS: TeamDef[] = loadTeams();
// True once TEAMS reflects a revisioned registry (a revisioned cache, or the first GET answering either way).
// Mode-specific views (Storybook Studio vs EFI) wait for it so a cold load never mounts the wrong one.
let teamsSettled = (() => {
  try { const p = JSON.parse(localStorage.getItem("vibesquad.teams") ?? "null");
    return Boolean(p && !Array.isArray(p) && typeof p.revision === "string" && p.revision !== "unknown" && Array.isArray(p.teams)); } catch { return false; }
})();
// Remote (APK) pages settle on the connect-time refresh like local ones; no build skips the gate.
export const teamsSettledNow = (): boolean => teamsSettled || typeof window === "undefined";
let teamsError = false;
/** True only when the initial /api/teams load failed and no registry snapshot has settled yet. */
export const teamsErrorNow = (): boolean => teamsError && !teamsSettled;
let teamsReadFromServer = false;
let exampleTeams = false;
export const isExampleTeams = (): boolean => exampleTeams;
export const hasServerTeamsSnapshot = (): boolean => teamsReadFromServer;
let teamsVersion = 0;
const teamListeners = new Set<() => void>();
const notifyTeams = () => {
  teamsVersion++;
  teamListeners.forEach((l) => l());
};

export const getTeams = (): TeamDef[] => TEAMS;
/** B11b: the project folders from the last registry GET (seeded Sleep when the file has no folders field). */
export const getFolders = (): FolderDef[] => foldersOf(registryFile as { folders?: unknown });
export const getDiskTeams = diskTeams;

const cacheTeams = (next: TeamDef[]) => {
  try {
    // Skip caching until a revision is known so an unrevisioned copy can never seed a later first paint.
    if (teamsRevision === "unknown") localStorage.removeItem(TEAMS_KEY);
    else localStorage.setItem(TEAMS_KEY, JSON.stringify({ revision: teamsRevision, teams: next }));
  } catch {}
};

// Bumped by every local save so an in-flight refresh can't land a copy older than the edit.
let saveSeq = 0;

// Revision of the registry file our TEAMS came from (GET /api/teams). Unknown until the first GET lands,
// so a save before then always gets 409 and merges onto the real file.
let teamsRevision = "unknown";

const applyLocal = (next: TeamDef[]) => {
  TEAMS = next;
  cacheTeams(next);
  notifyTeams();
};

/** The registry as this UI last saw it, plus the file revision it came from (base for a later saveTeams). */
export type TeamsSnapshot = { teams: TeamDef[]; revision: string };
export const snapshotTeams = (): TeamsSnapshot => ({ teams: TEAMS, revision: teamsRevision });

export type TeamsUpdater = (cur: TeamDef[]) => TeamDef[];

/**
 * One Chat W2-6: the server committed revertAllControllers for `teamId` at `revision`. Mirror that write locally (team
 * default -> classic, lane overrides dropped) and adopt the revision, so the next write is guarded against the file
 * we just wrote even if the follow-up refreshTeams fails. The revision is only adopted together with the matching
 * teams, never alone: a fresh revision over stale teams would let a later PUT write the old controllers back.
 */
export function applyControllerRevert(teamId: string, revision: string): void {
  const key = teamId.toLowerCase();
  const revert = (teams: TeamDef[]): TeamDef[] => teams.map((team) => {
    if (team.id.toLowerCase() !== key) return team;
    const lanes = Array.isArray(team.lanes)
      ? team.lanes.map((lane) => {
        if (!lane || lane.controller === undefined) return lane;
        const { controller: _drop, ...rest } = lane;
        return rest as LaneDef;
      })
      : team.lanes;
    return { ...team, controller: "classic", lanes };
  });
  // An in-flight refresh started before the write carries the old file: it must not land over this.
  saveSeq++;
  registryFile = { ...registryFile, teams: revert(registryFile.teams), revision };
  teamsRevision = revision;
  applyLocal(revert(TEAMS));
}

/**
 * Save locally and to the shared teams registry (the same file the CLI and plugin read). Pass an updater to
 * have it re-run on the fresh file if someone else wrote it first. A plain array is merged onto the fresh
 * file (only the teams and lanes this edit touched win); its base is the live TEAMS unless the caller edited
 * an older copy, e.g. a modal open across polls, which must pass that copy as `base`.
 */
export type SaveTeamsResult = { disk: boolean; error?: string; status?: number };

export async function saveTeams(
  next: TeamDef[] | TeamsUpdater,
  opts: { base?: TeamsSnapshot; seedPitch?: { teamId: string; text: string }; optimistic?: boolean } = {},
): Promise<SaveTeamsResult> {
  if (teamsRevision === "unknown") {
    await refreshTeams();
  }
  saveSeq++;
  // Before the first GET lands TEAMS may be a stale cache or the bundled example; only trust the server's copy.
  const base = opts.base?.teams ?? (teamsRevision !== "unknown" ? diskTeams() : TEAMS);
  const edit = typeof next === "function" ? next : (fresh: TeamDef[]) => mergeTeams(base, next, fresh);
  let teams = typeof next === "function" ? next(TEAMS) : next;
  // The revision our edit was made against: an older one makes the server answer 409 so we merge.
  let revision = opts.base?.revision ?? teamsRevision;
  const optimistic = opts.optimistic !== false;
  if (optimistic) applyLocal(teams);
  const headers = { "content-type": "application/json" };
  const endpoints = isRemote()
    ? ([["/api/teams", "PUT"]] as const)
    : ([["/api/teams", "PUT"], ["/__vibesquad/teams", "POST"]] as const);
  let lastError: string | undefined;
  let lastStatus: number | undefined;
  for (const [url, method] of endpoints) {
    try {
      let conflicts = 0;
      for (;;) {
        const pitch = opts.seedPitch;
        const requestTeams = pitch ? teams.map((team) => team.id === pitch.teamId ? { ...team, seedPitch: pitch.text } : team) : teams;
        const r = await fetch(url, { method, headers, body: JSON.stringify({ teams: requestTeams, revision }) });
        if (r.ok) {
          const data = await r.json().catch(() => null);
          if (typeof data?.revision === "string") teamsRevision = data.revision;
          registryFile = { ...registryFile, teams };
          // The server accepted this registry, so TEAMS is authoritative now.
          const notify = !optimistic || !teamsSettled || exampleTeams || teamsError;
          teamsSettled = true;
          teamsError = false;
          exampleTeams = false;
          if (settleRetry) { clearTimeout(settleRetry); settleRetry = null; }
          if (!optimistic) applyLocal(teams);
          else if (notify) notifyTeams();
          return { disk: true };
        }
        const data = await r.json().catch(() => null);
        const serverError = typeof data?.error === "string" && data.error.trim() ? data.error.trim() : undefined;
        lastStatus = r.status;
        lastError = serverError ?? `HTTP ${r.status}`;
        // Only fall back to the legacy endpoint when /api/teams itself is missing; never hide a refusal (409, 403, 500, etc.).
        if (r.status === 404 || r.status === 405) break;
        if (r.status !== 409) return { disk: false, status: r.status, error: lastError };
        // A second conflict in a row: report the conflict instead of retrying forever or hiding it behind the fallback route.
        if (++conflicts > 1) {
          if (optimistic) void refreshTeams();
          return { disk: false, status: 409, error: serverError ?? "Settings changed somewhere else while you were editing." };
        }
        // Someone else wrote the file: re-apply the edit to the registry the server sent back, then retry once.
        if (!Array.isArray(data?.teams)) {
          return { disk: false, status: 409, error: serverError ?? "Settings changed somewhere else while you were editing." };
        }
        const { error: _error, ...file } = data;
        registryFile = file;
        teamsRevision = revision = typeof data.revision === "string" ? data.revision : "unknown";
        teams = edit(data.teams);
        saveSeq++;
        if (optimistic) applyLocal(teams);
      }
    } catch (e) {
      lastError = (e as Error)?.message || "Could not reach VibeSquad.";
      return { disk: false, status: lastStatus, error: lastError };
    }
  }
  return { disk: false, status: lastStatus, error: lastError ?? "Could not reach VibeSquad." };
}

export async function saveKeepBuilding(teamId: string, enabled: boolean): Promise<void> {
  const res = await fetch(`/__vibesquad/teams/${encodeURIComponent(teamId)}/keep-building`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || "Could not save the overnight setting.");
  saveSeq++;
  await refreshTeams();
}

export async function saveTeamDirection(teamId: string, direction: TeamDirection): Promise<void> {
  const res = await fetch(`/__vibesquad/teams/${encodeURIComponent(teamId)}/direction`, {
    method: "PUT",
    headers: { "content-type": "application/json", "if-match": teamsRevision },
    body: JSON.stringify(direction),
  });
  if (res.ok || res.status === 409) {
    saveSeq++;
    await refreshTeams();
  }
  if (res.status === 409) throw new Error("Project settings changed. Check the latest settings and try again.");
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || "Could not save direction.");
}

const effectiveControllerOf = (team: TeamDef | undefined, lane: LaneDef | undefined): "classic" | "one-chat" =>
  lane?.controller ?? team?.controller ?? "classic";

function adoptServerRegistry(data: {
  teams: TeamDef[];
  revision: string;
  folders?: unknown;
  leadFlagTokens?: unknown;
  leadAutoHandoffTokens?: unknown;
  leadHardCapTokens?: unknown;
  leadTurnHandoff?: unknown;
}): void {
  saveSeq++;
  const nextFile: { teams: TeamDef[]; [k: string]: unknown } = {
    ...registryFile,
    teams: data.teams,
    revision: data.revision,
  };
  if (Array.isArray(data.folders)) nextFile.folders = data.folders;
  if (typeof data.leadFlagTokens === "number") nextFile.leadFlagTokens = data.leadFlagTokens;
  if (typeof data.leadAutoHandoffTokens === "number") nextFile.leadAutoHandoffTokens = data.leadAutoHandoffTokens;
  if (typeof data.leadHardCapTokens === "number") nextFile.leadHardCapTokens = data.leadHardCapTokens;
  if (typeof data.leadTurnHandoff === "number") nextFile.leadTurnHandoff = data.leadTurnHandoff;
  registryFile = nextFile;
  teamsRevision = data.revision;
  teamsSettled = true;
  teamsError = false;
  teamsReadFromServer = true;
  if (settleRetry) { clearTimeout(settleRetry); settleRetry = null; }
  applyLocal(data.teams);
}

/** Flip the project default or pin a lane to the opposite of its current effective controller. */
export async function saveController(teamId: string, laneId: string | undefined, controller: "classic" | "one-chat"): Promise<void> {
  if (snapshotTeams().revision === "unknown") await refreshTeams();
  let { teams, revision } = snapshotTeams();
  if (revision === "unknown") throw new Error("Project settings are unavailable. Try again.");
  const findTarget = (list: TeamDef[]) => {
    const team = list.find(t => t.id === teamId);
    const lane = laneId === undefined ? undefined : team?.lanes?.find(l => l.id === laneId);
    return { team, lane };
  };
  let { team, lane } = findTarget(teams);
  if (!team || (laneId !== undefined && !lane)) throw new Error("Project or lane settings are unavailable.");
  const starting = effectiveControllerOf(team, lane);
  if (starting === controller) return;

  for (let attempt = 0; attempt < 2; attempt++) {
    const body = lane ? { op: "setLaneController", teamId, laneId, controller, revision }
      : { op: "setProjectController", teamId, controller, revision };
    const res = await fetch("/api/teams", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (res.ok) {
      if (Array.isArray(data?.teams) && typeof data?.revision === "string") {
        adoptServerRegistry(data);
      } else {
        saveSeq++;
        await refreshTeams();
      }
      const refreshed = findTarget(getTeams());
      const actual = lane ? refreshed.lane?.controller : (refreshed.team?.controller ?? "classic");
      if (actual !== controller) throw new Error("Controller saved. Waiting for the latest project settings.");
      return;
    }
    if (res.status === 409) {
      if (Array.isArray(data?.teams) && typeof data?.revision === "string") {
        adoptServerRegistry(data);
      } else {
        saveSeq++;
        await refreshTeams();
      }
      // Retry once on a stale-revision conflict when a competing write touched unrelated fields.
      if (attempt === 0 && !data?.code && Array.isArray(data?.teams) && typeof data?.revision === "string" && data.revision !== revision) {
        const fresh = findTarget(data.teams);
        if (fresh.team && (laneId === undefined || fresh.lane)) {
          const freshCurrent = effectiveControllerOf(fresh.team, fresh.lane);
          if (freshCurrent === controller) return;
          if (freshCurrent === starting) {
            team = fresh.team;
            lane = fresh.lane;
            revision = data.revision;
            continue;
          }
        }
      }
      if (typeof data?.code === "string" && typeof data?.error === "string" && data.error.trim()) {
        throw new Error(data.error.trim());
      }
      throw new Error("Project settings changed. Check the latest settings and try again.");
    }
    throw new Error((typeof data?.error === "string" && data.error.trim()) || "Could not change the controller.");
  }
}

/** Pull the registry from the server; the file wins over the localStorage cache. Returns true if TEAMS changed. */
export async function refreshTeams(): Promise<boolean> {
  const seq = saveSeq;
  const clearRetry = () => { if (settleRetry) { clearTimeout(settleRetry); settleRetry = null; } };
  const settle = () => {
    clearRetry();
    if (!teamsSettled || teamsError) { teamsSettled = true; teamsError = false; notifyTeams(); }
  };
  // Only a successful registry read settles; a failed first read keeps the loading gate, flags error, and retries.
  // Once settled, a later refresh failure keeps the loaded content and never sets teamsError.
  const unsettled = (isFailure: boolean) => {
    if (!teamsSettled) {
      const changed = isFailure && !teamsError;
      if (isFailure) teamsError = true;
      scheduleSettleRetry();
      if (changed) notifyTeams();
    }
    return false;
  };
  try {
    const r = await fetch("/api/teams", { cache: "no-store" });
    // ?demo may be served with no registry route at all (a static dist answers 404): the bundled teams are its registry.
    // A 5xx / network error still keeps the gate and retries, in ?demo too.
    if (DEMO && r.status === 404) { settle(); return false; }
    if (!r.ok) return unsettled(true);
    const data = await r.json();
    if (!Array.isArray(data?.teams)) return unsettled(true);
    // A local save started meanwhile: its own PUT settles on success; retry the read if it doesn't.
    if (seq !== saveSeq) return unsettled(false);
    const foldersChanged = JSON.stringify(foldersOf(registryFile as { folders?: unknown })) !== JSON.stringify(foldersOf(data));
    registryFile = data;
    const exampleChanged = exampleTeams !== (data.example === true);
    exampleTeams = data.example === true;
    const firstServerRead = !teamsReadFromServer;
    teamsReadFromServer = true;
    if (typeof data.revision === "string") teamsRevision = data.revision;
    if (JSON.stringify(data.teams) === JSON.stringify(TEAMS)) {
      cacheTeams(TEAMS);
      if (!teamsSettled || teamsError) settle();
      // A cache hit can still confirm the registry or change its metadata.
      else if (firstServerRead || foldersChanged || exampleChanged) notifyTeams();
      return foldersChanged || exampleChanged;
    }
    TEAMS = data.teams;
    cacheTeams(TEAMS);
    clearRetry();
    teamsSettled = true;
    teamsError = false;
    notifyTeams();
    return true;
  } catch {
    return unsettled(true);
  }
}

// Retry the first registry read until it lands; mode-specific views stay on "Loading" meanwhile.
const SETTLE_RETRY_MS = 3_000;
let settleRetry: ReturnType<typeof setTimeout> | null = null;
function scheduleSettleRetry(): void {
  if (settleRetry || typeof window === "undefined") return;
  settleRetry = setTimeout(() => {
    settleRetry = null;
    if (!teamsSettled) void refreshTeams();
  }, SETTLE_RETRY_MS);
  // Node (tests with a faked window) must not be kept alive by a retry loop; browsers have no unref.
  (settleRetry as unknown as { unref?: () => void }).unref?.();
}

/** Drop the localStorage cache and go back to the last registry file the server sent. */
export function resetTeamsToDisk(): void {
  try {
    localStorage.removeItem(TEAMS_KEY);
  } catch {}
  TEAMS = diskTeams();
  notifyTeams();
  void refreshTeams();
}

// Agents edit the registry too (`vs pin new`), so re-read it on focus and every 10s while visible.
if (typeof window !== "undefined" && typeof document !== "undefined" && !isRemote()) {
  void refreshTeams();
  window.addEventListener("focus", () => void refreshTeams());
  setInterval(() => {
    if (document.visibilityState === "visible") void refreshTeams();
  }, 10_000);
}

export function subscribeTeams(l: () => void): () => void {
  teamListeners.add(l);
  return () => teamListeners.delete(l);
}
export const getTeamsVersion = (): number => teamsVersion;

/** Subscribes a component to team edits; the returned number changes on every save. */
export function useTeams(): number {
  return useSyncExternalStore(subscribeTeams, getTeamsVersion);
}
export const UNASSIGNED: TeamDef = {
  id: UNASSIGNED_TEAM_ID,
  name: UNASSIGNED_TEAM_NAME,
  color: "#777",
  lanes: [],
  paths: [],
};

export type Kind = "lead" | "old-lead" | "brainstorm" | "worker";
export type AgentType =
  | "lead"
  | "retired-lead"
  | "brainstorm"
  | "implement"
  | "mechanical"
  | "review"
  | "audit"
  | "spec"
  | "art"
  | "unknown";

export type Attention = { reason: string; tone: "permission" | "error" | "needs-you" | "finished" } | null;

export type Member = {
  agent: PaseoAgent;
  team: TeamDef;
  laneId: string | null;
  kind: Kind;
  agentType: AgentType;
  attention: Attention;
};

export type TeamView = {
  team: TeamDef;
  members: Member[];
  // One entry per declared lane, plus "_other" for team members with no lane.
  // lead/brainstorm = the newest live one; any further live ones are duplicates to retire.
  lanes: {
    lane: LaneDef;
    lead: Member | null;
    duplicateLeads: Member[];
    brainstorm: Member | null;
    duplicateBrainstorms: Member[];
    topicBrainstorms: Member[];
    members: Member[];
  }[];
  needsYou: number;
  running: number;
  unsorted: Member[];
};

const labelsOf = (a: PaseoAgent): Record<string, string> => (a.labels ?? {}) as Record<string, string>;

export function kindOf(a: PaseoAgent): Kind {
  const rawRole = (a as any).role as string | undefined;
  const l = labelsOf(a);
  return identityKindOf({ labels: rawRole && !l.role ? { ...l, role: rawRole } : l });
}

export function isBrainstormAgent(a: PaseoAgent): boolean {
  const rawRole = (a as any).role as string | undefined;
  const l = labelsOf(a);
  return identityIsBrainstormAgent({ labels: rawRole && !l.role ? { ...l, role: rawRole } : l });
}

export function isTopicBrainstorm(m: Member | PaseoAgent): boolean {
  const a = "agent" in m ? m.agent : m;
  if (!isBrainstormAgent(a)) return false;
  return Boolean(topicOfBrainstorm(a));
}

export function topicOfBrainstorm(m: Member | PaseoAgent): string {
  const a = "agent" in m ? m.agent : m;
  return identityTopicOf({ labels: labelsOf(a) });
}

export function brainstormUsedTokens(agent: PaseoAgent): number {
  const a = agent as any;
  const mock = Number(a.labels?.["vs.mock-tokens"]);
  if (Number.isFinite(mock) && mock > 0) return mock;
  if (typeof a.contextUsage?.usedTokens === "number" && a.contextUsage.usedTokens > 0) return a.contextUsage.usedTokens;
  if (typeof a.lastUsage?.contextWindowUsedTokens === "number" && a.lastUsage.contextWindowUsedTokens > 0) {
    return a.lastUsage.contextWindowUsedTokens;
  }
  const usage = a.usage ?? a.lastUsage;
  const input = Number(usage?.inputTokens ?? 0);
  return Math.max(input, 0);
}

export function classifyAgent(a: PaseoAgent): AgentType {
  const k = kindOf(a);
  if (k === "lead") return "lead";
  if (k === "old-lead") return "retired-lead";
  if (k === "brainstorm") return "brainstorm";

  const l = labelsOf(a);
  const hay = `${l.role ?? ""} ${l.profile ?? ""} ${l.job ?? ""} ${l.task ?? ""} ${a.title ?? ""}`.toLowerCase();

  if (/\b(art|sprite|pixel|visual|theme|duet|painter|director|neon)\b/.test(hay)) return "art";
  if (/\b(audit|scout|inventory|discover|probe|recon)\b/.test(hay)) return "audit";
  if (/\b(spec|plan|planner|architect|design)\b/.test(hay)) return "spec";
  if (/\b(review|check|critique|vet|verify|qa|gate)\b/.test(hay)) return "review";
  if (/\b(mech|mechanical|sweep|lint|format|rename|cleanup|migration)\b/.test(hay)) return "mechanical";
  if (/\b(impl|implement|build|fix|code|patch|feature|step|filer|anchor)\b/.test(hay)) return "implement";
  return "unknown";
}

export const AGENT_TYPE_LABEL: Record<AgentType, string> = {
  lead: "LEAD",
  "retired-lead": "RETIRED LEAD",
  brainstorm: "BRAINSTORM",
  implement: "IMPLEMENT",
  mechanical: "MECHANICAL",
  review: "REVIEW",
  audit: "AUDIT",
  spec: "SPEC / PLAN",
  art: "ART",
  unknown: "WORKER",
};

// Longer names for the cast sheet and roster panel.
export const AGENT_TYPE_NAME: Record<AgentType, string> = {
  lead: "Lead (The Boss)",
  "retired-lead": "Retired Lead",
  brainstorm: "Brainstorm (Buddy)",
  implement: "Implement",
  mechanical: "Mechanical",
  review: "Review",
  audit: "Audit / Scout",
  spec: "Spec / Planner",
  art: "Art",
  unknown: "Worker",
};

export function attentionOf(a: PaseoAgent): Attention {
  const l = labelsOf(a);
  if (a.pendingPermissions && a.pendingPermissions.length > 0)
    return { tone: "permission", reason: `${a.pendingPermissions.length} permission request(s)` };
  // idea-2821: ownerNeedsYouOf is the one needs-you reader (Desk, idle-kick, push, drawer): an older build's lead token flag is
  // a lead nudge, never an owner card, so the Needs-you list and the Desk agree.
  const ny = ownerNeedsYouOf(l);
  if (ny && !ny.snoozed) return { tone: "needs-you", reason: ny.reason };
  if (isMarkedUnread(a.id) && !isLocallyHidden(a.id, "unread")) return { tone: "needs-you", reason: "marked unread" };
  if (a.status === "error" && !isLocallyHidden(a.id, a.lastError ?? "error")) return { tone: "error", reason: a.lastError ?? "error" };
  if (a.requiresAttention && !isLocallyHidden(a.id, a.attentionReason ?? "attention"))
    return { tone: a.attentionReason === "error" ? "error" : "finished", reason: a.attentionReason ?? "attention" };
  return null;
}

// Path segment match: "efi-" matches .../worktrees/0zaxy8af/efi-uilab-pmc7d, case-insensitive.
function teamByPath(cwd: string): TeamDef | null {
  const segs = (cwd ?? "").toLowerCase().split(/[\\/]+/);
  for (const t of TEAMS) {
    for (const p of t.paths) {
      const needle = p.toLowerCase();
      if (segs.some((s) => (needle.endsWith("-") ? s.startsWith(needle) : s === needle))) return t;
    }
  }
  return null;
}

function laneById(id: string | undefined): { team: TeamDef; lane: LaneDef } | null {
  if (!id) return null;
  const needle = id.trim().toLowerCase();
  if (!needle) return null;
  for (const t of TEAMS)
    for (const lane of t.lanes)
      if (lane.id.toLowerCase() === needle || lane.aliases?.some((a) => a.toLowerCase() === needle))
        return { team: t, lane };
  return null;
}

function canonicalLaneKey(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const found = laneById(trimmed);
  return (found ? found.lane.id : trimmed).toLowerCase();
}

/** Resolve team and lane for an agent from its labels or working directory via Identity v2. */
export function teamForAgent(a: PaseoAgent): { team: TeamDef; laneId: string } {
  const resolved = resolveAgentIdentity(a as any, { teams: TEAMS, cwd: a.cwd ?? "" });
  if (!resolved.isOrphan) {
    const team = TEAMS.find((t) => t.id === resolved.teamId) ?? UNASSIGNED;
    if (team !== UNASSIGNED) {
      return { team, laneId: resolved.laneId };
    }
  }
  return { team: UNASSIGNED, laneId: "" };
}

/**
 * Resolve every agent to its Squad (`team`) and Feature Lane (`laneId`) via `src/identity.ts`.
 * Orphans and unmatched agents land in `UNASSIGNED` (`_unassigned`).
 */
export function resolve(agents: Map<string, PaseoAgent>): Member[] {
  return [...agents.values()].map((agent) => {
    const resolved = cachedIdentity(agent, agents);
    const team = resolved.isOrphan
      ? UNASSIGNED
      : (TEAMS.find((t) => t.id === resolved.teamId) ?? UNASSIGNED);
    const keptLane = resolved.autofixedFromCwd && resolved.callerLane
      ? resolved.callerLane.trim().toLowerCase()
      : resolved.laneId;
    const laneId = team === UNASSIGNED ? null : (keptLane || null);
    const attention = attentionOf(agent);
    const prev = memberCache.get(agent);
    if (prev && prev.team === team && prev.laneId === laneId && sameAttention(prev.attention, attention)) return prev;
    const m: Member = { agent, team, laneId, kind: kindOf(agent), agentType: classifyAgent(agent), attention };
    memberCache.set(agent, m);
    return m;
  });
}

/**
 * One-click helper for the Unassigned tray: assigns an orphan/unassigned agent to a registered lane,
 * deriving `team` from the lane registry and clearing `orphan`.
 */
export async function assignAgentToLane(
  agent: PaseoAgent,
  laneId: string,
  updateFn?: (id: string, patch: { name?: string; labels?: Record<string, string> }) => Promise<void>,
): Promise<{ laneId: string; teamId: string; labels: Record<string, string> }> {
  const direct = laneById(laneId);
  const looked = direct ? null : resolveLaneQuery(laneId, TEAMS);
  if (looked && "ambiguous" in looked) {
    const code = `@${String(laneId).trim().replace(/^@+/, "")}`;
    const names = looked.ambiguous.map((h) => h.lane.id).join(", ");
    throw new Error(`Lane code ${code} is ambiguous: matches ${looked.ambiguous.length} live lanes (${names}); pick one`);
  }
  const found = direct ?? (looked ? { team: looked.team, lane: looked.lane } : null);
  if (!found) {
    throw new Error(`Unknown lane "${laneId}"`);
  }
  const existing = labelsOf(agent);
  // Send only the keys that change. The daemon merges label patches, so resending the whole (possibly
  // stale) snapshot would write back values changed since this render, e.g. a needs-you already cleared.
  // The agent object is not mutated: the daemon's upsert updates the store.
  const nextLabels: Record<string, string> = {
    lane: found.lane.id,
    team: found.team.id,
    orphan: "",
    ...(existing.role ? {} : { role: "worker" }),
    ...("lead" in existing ? { lead: found.lane.id } : {}),
  };
  if (typeof updateFn === "function") {
    await updateFn(agent.id, { labels: nextLabels });
  }
  return { laneId: found.lane.id, teamId: found.team.id, labels: { ...existing, ...nextLabels } };
}

const memberCache = new WeakMap<PaseoAgent, Member>();

/**
 * E2 (bug-1206e): resolveAgentIdentity per agent object, reused while its inputs are unchanged. An agent's identity depends on
 * the agent object itself (labels, cwd, status), the registry (TEAMS, replaced on every edit, never mutated) and, for the
 * parent-chain fallback, the parent objects it looked up; each of those lookups is recorded and must still return the same
 * object. Before this, every roster event re-resolved all ~1175 agents (25-30 ms per event, see docs/lanes/bug-chaser/perf-1206e.md).
 */
type IdentityEntry = { teams: TeamDef[]; resolved: ReturnType<typeof resolveAgentIdentity>; parents: Array<[string, PaseoAgent | undefined]> };
const identityCache = new WeakMap<PaseoAgent, IdentityEntry>();
export const identityStats = { hits: 0, misses: 0 };
function cachedIdentity(agent: PaseoAgent, agents: Map<string, PaseoAgent>): IdentityEntry["resolved"] {
  const hit = identityCache.get(agent);
  if (hit && hit.teams === TEAMS && hit.parents.every(([id, p]) => agents.get(id) === p)) {
    identityStats.hits++;
    return hit.resolved;
  }
  identityStats.misses++;
  const parents: IdentityEntry["parents"] = [];
  const resolved = resolveAgentIdentity(agent as any, {
    teams: TEAMS,
    cwd: agent.cwd ?? "",
    getParent: (id: string) => {
      const p = agents.get(id);
      parents.push([id, p]);
      return p as any;
    },
  });
  identityCache.set(agent, { teams: TEAMS, resolved, parents });
  return resolved;
}
const sameAttention = (a: Attention, b: Attention) => a === b || (!!a && !!b && a.tone === b.tone && a.reason === b.reason);

const newest = (a: Member, b: Member) => (b.agent.updatedAt ?? "").localeCompare(a.agent.updatedAt ?? "");

export function isFormerBrainstormMember(m: Member): boolean {
  return !m.agent.archivedAt && labelsOf(m.agent).role === "former-brainstorm" && !topicOfBrainstorm(m.agent);
}

export const formerNewest = (a: Member, b: Member): number => {
  const ta = Date.parse((a.agent as any).createdAt ?? a.agent.updatedAt ?? "");
  const tb = Date.parse((b.agent as any).createdAt ?? b.agent.updatedAt ?? "");
  if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
  return newest(a, b);
};

/**
 * The lane's main (or topic) Buddy. Live only by default; `includeClosed` also takes a closed, unarchived
 * one (every session is closed after a daemon restart) so opening a pin reopens it instead of spawning a
 * new Buddy (docs/PLAN_BUGS_BATCH1.md block 0c). A live one always wins.
 */
export function findCrossTeamBrainstorm(members: Member[], laneId: string, topic = "", opts: { includeClosed?: boolean } = {}): Member | null {
  const targetLane = canonicalLaneKey(laneId);
  if (!targetLane) return null;
  const wantTopic = topic.trim().toLowerCase();
  const hits = members.filter((m) => {
    if (m.kind !== "brainstorm" || m.agent.archivedAt || (m.agent.status === "closed" && !opts.includeClosed)) return false;
    const l = labelsOf(m.agent);
    const explicitLane = String(l.lane || "").trim();
    if (explicitLane && canonicalLaneKey(explicitLane) !== targetLane) return false;
    const mLane = canonicalLaneKey(m.laneId || l.lane || l.lead);
    if (mLane !== targetLane) return false;
    const mTopic = topicOfBrainstorm(m).trim().toLowerCase();
    return mTopic === wantTopic;
  });
  const closed = (m: Member) => (m.agent.status === "closed" ? 1 : 0);
  if (hits.length > 0) return hits.sort((a, b) => closed(a) - closed(b) || newest(a, b))[0] ?? null;
  if (!wantTopic && opts.includeClosed) {
    const former = members
      .filter((m) => {
        if (!isFormerBrainstormMember(m)) return false;
        const fl = labelsOf(m.agent);
        const fExplicit = String(fl.lane || "").trim();
        if (fExplicit && canonicalLaneKey(fExplicit) !== targetLane) return false;
        return canonicalLaneKey(m.laneId || fl.lane || fl.lead) === targetLane;
      })
      .sort(formerNewest);
    return former[0] ?? null;
  }
  return null;
}

// Pick the lane's lead/brainstorm: live (not closed) first, else the newest closed non-archived one,
// so a session unloaded by a daemon restart still shows in its lane card.
function pickLead(cands: Member[]): Member | null {
  const open = cands.filter((m) => !m.agent.archivedAt);
  const live = open.filter((m) => m.agent.status !== "closed");
  return (live.length ? live : open).sort(newest)[0] ?? null;
}

// Live = not closed and not archived, newest first.
const liveSorted = (cands: Member[]): Member[] =>
  cands.filter((m) => m.agent.status !== "closed" && !m.agent.archivedAt).sort(newest);

function titleCaseWords(raw: string): string {
  return raw
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

/**
 * Derives a clean lowercase kebab-case feature lane slug and display name for a Squad.
 * Avoids duplicating `squadId` if `topic` already starts with it.
 */
export function slugifyFeatureLane(squadId: string, topic: string): { id: string; name: string } {
  const squadSlug =
    squadId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "squad";
  const rawTopic = topic.trim();
  const topicSlug = rawTopic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!topicSlug) {
    return { id: squadSlug, name: squadId.trim() || "Main" };
  }
  const hasPrefix = topicSlug === squadSlug || topicSlug.startsWith(`${squadSlug}-`);
  const id = hasPrefix ? topicSlug : `${squadSlug}-${topicSlug}`;
  const strippedSlug =
    topicSlug.startsWith(`${squadSlug}-`) && topicSlug.length > squadSlug.length + 1
      ? topicSlug.slice(squadSlug.length + 1)
      : topicSlug;
  const hasUpperAndSpaces = /[A-Z]/.test(rawTopic) && !/^[-_a-z0-9]+$/i.test(rawTopic);
  let name: string;
  if (hasUpperAndSpaces) {
    const prefixRe = new RegExp(`^${squadId.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s·:-]+`, "i");
    const cleaned = rawTopic.replace(prefixRe, "").trim();
    name = (cleaned || rawTopic).replace(/\s+/g, " ");
  } else {
    name = titleCaseWords(strippedSlug);
  }
  return { id, name };
}

function deriveDynamicLaneName(team: TeamDef, laneId: string, laneMembers: Member[]): string {
  const buddies = laneMembers.filter((m) => m.kind === "brainstorm");
  for (const b of buddies) {
    const topic = topicOfBrainstorm(b);
    if (topic) {
      return /[A-Z]/.test(topic) ? topic : titleCaseWords(topic);
    }
  }
  return slugifyFeatureLane(team.id, laneId).name;
}

const OVERLAP_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "into",
  "that",
  "this",
  "have",
  "has",
  "had",
  "not",
  "are",
  "was",
  "were",
  "will",
  "would",
  "could",
  "should",
  "can",
  "may",
  "new",
  "add",
  "fix",
  "update",
  "make",
  "use",
  "using",
  "work",
  "feature",
  "lane",
  "buddy",
  "buddies",
  "squad",
  "squads",
  "brainstorm",
  "lead",
  "worker",
  "team",
  "project",
  "app",
  "ord",
  "old",
  "plan",
  "spec",
  "test",
  "tests",
  "doc",
  "docs",
  "spin",
  "another",
  "get",
  "talk",
  "here",
  "runs",
]);

function normalizeKeywordToken(word: string): string {
  const w = word.toLowerCase().trim();
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith("es") && /(?:s|sh|ch|x|z)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function extractOverlapTokens(
  text: string,
  ignoreTokens: Set<string>,
): { keywords: Set<string>; files: Set<string> } {
  const files = new Set<string>();
  const fileMatches = text.match(/[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]{1,6}\b/g) ?? [];
  for (const rawFile of fileMatches) {
    const clean = rawFile.replace(/\\/g, "/").toLowerCase().replace(/^\.?\//, "");
    if (clean.length >= 3) {
      files.add(clean);
      const base = clean.split("/").pop() ?? "";
      if (base.length >= 3) files.add(base);
    }
  }
  const keywords = new Set<string>();
  const words = text.toLowerCase().split(/[^a-z0-9]+/);
  for (const raw of words) {
    if (raw.length < 3) continue;
    if (OVERLAP_STOP_WORDS.has(raw) || ignoreTokens.has(raw)) continue;
    const norm = normalizeKeywordToken(raw);
    if (norm.length < 3 || OVERLAP_STOP_WORDS.has(norm) || ignoreTokens.has(norm)) continue;
    keywords.add(norm);
  }
  return { keywords, files };
}

export type BuddyOverlapLogEntry = {
  lane?: string;
  type?: string;
  text?: string;
  refs?: string[];
};

export type BuddyOverlapResult = {
  laneId: string;
  laneName: string;
  buddy?: Member;
  reason: string;
};

/**
 * Checks whether `topic` overlaps an existing Feature Lane / Buddy in `view`
 * (by normalized keywords >=3 chars excluding stop words, or file/path tokens,
 * across lane id/name, live Buddy/Lead titles & topics, and recent `vs log` entries).
 */
export function checkBuddyOverlap(
  topic: string,
  view: TeamView,
  logEntries?: BuddyOverlapLogEntry[],
  allMembers?: Member[],
): BuddyOverlapResult | null {
  const rawTopic = topic.trim();
  if (!rawTopic) return null;

  const squadIgnore = new Set<string>();
  for (const part of `${view.team.id} ${view.team.name}`.toLowerCase().split(/[^a-z0-9]+/)) {
    if (part) {
      squadIgnore.add(part);
      squadIgnore.add(normalizeKeywordToken(part));
    }
  }

  const query = extractOverlapTokens(rawTopic, squadIgnore);
  const derivedLane = slugifyFeatureLane(view.team.id, rawTopic);
  const derivedSlug = derivedLane.id.toLowerCase();

  let best: (BuddyOverlapResult & { score: number }) | null = null;

  const crossPool = allMembers ?? view.members;
  const crossExact =
    findCrossTeamBrainstorm(crossPool, derivedSlug) ??
    findCrossTeamBrainstorm(crossPool, rawTopic) ??
    findCrossTeamBrainstorm(crossPool, derivedSlug, rawTopic);
  if (crossExact) {
    const crossLaneInfo = laneById(crossExact.laneId || labelsOf(crossExact.agent).lane || derivedSlug);
    const hitLaneId = crossLaneInfo?.lane.id || crossExact.laneId || labelsOf(crossExact.agent).lane || derivedLane.id;
    const hitLaneName = crossLaneInfo?.lane.name || derivedLane.name;
    best = {
      laneId: hitLaneId,
      laneName: hitLaneName,
      buddy: crossExact,
      reason: `Overlaps existing feature lane "${hitLaneName}" (${hitLaneId}) · Buddy "${crossExact.agent.title || hitLaneName}" on matching feature lane "${hitLaneName}". Consider using that Buddy instead.`,
      score: 15,
    };
  }

  if (query.keywords.size === 0 && query.files.size === 0 && !best) return null;

  for (const laneEntry of view.lanes) {
    const { lane, brainstorm, topicBrainstorms, lead } = laneEntry;
    if (lane.id === "_other") continue;

    const crossLaneBs = allMembers ? findCrossTeamBrainstorm(allMembers, lane.id) : null;
    const liveMainBs =
      brainstorm && brainstorm.agent.status !== "closed" && !brainstorm.agent.archivedAt
        ? brainstorm
        : crossLaneBs ?? undefined;
    const liveTopicBs = topicBrainstorms.filter((b) => b.agent.status !== "closed" && !b.agent.archivedAt);
    const liveLead = lead && lead.agent.status !== "closed" && !lead.agent.archivedAt ? lead : undefined;

    const isDefaultMainLane =
      lane.id.toLowerCase() === view.team.id.toLowerCase() &&
      lane.name.toLowerCase() === view.team.name.toLowerCase();

    const laneCorpusParts: string[] = [];
    if (!isDefaultMainLane) {
      laneCorpusParts.push(lane.id, lane.name, ...(lane.aliases ?? []));
    }
    if (liveMainBs) {
      laneCorpusParts.push(liveMainBs.agent.title ?? "", topicOfBrainstorm(liveMainBs));
    }
    for (const tb of liveTopicBs) {
      laneCorpusParts.push(tb.agent.title ?? "", topicOfBrainstorm(tb));
    }
    if (liveLead) {
      laneCorpusParts.push(liveLead.agent.title ?? "", labelsOf(liveLead.agent).topic ?? "");
    }

    const matchingLogs = (logEntries ?? []).filter((e) => {
      const el = (e.lane ?? "").trim().toLowerCase();
      if (!el) return view.lanes.filter((x) => x.lane.id !== "_other").length === 1;
      return (
        el === lane.id.toLowerCase() ||
        el === lane.name.toLowerCase() ||
        Boolean(lane.aliases?.some((a) => a.toLowerCase() === el))
      );
    });
    const logCorpusParts: string[] = [];
    for (const entry of matchingLogs) {
      if (entry.text) logCorpusParts.push(entry.text);
      if (Array.isArray(entry.refs)) logCorpusParts.push(...entry.refs);
    }

    const laneTokens = extractOverlapTokens(laneCorpusParts.join(" "), squadIgnore);
    const logTokens = extractOverlapTokens(logCorpusParts.join(" "), squadIgnore);

    const matchedFiles = new Set<string>();
    for (const f of query.files) {
      if (laneTokens.files.has(f) || logTokens.files.has(f)) matchedFiles.add(f);
    }

    const matchedLaneKeywords = new Set<string>();
    const matchedLogKeywords = new Set<string>();
    for (const kw of query.keywords) {
      if (laneTokens.keywords.has(kw)) matchedLaneKeywords.add(kw);
      else if (logTokens.keywords.has(kw)) matchedLogKeywords.add(kw);
    }

    const exactSlugMatch =
      !isDefaultMainLane &&
      (lane.id.toLowerCase() === derivedSlug || lane.name.toLowerCase() === rawTopic.toLowerCase());

    const score =
      (exactSlugMatch ? 10 : 0) +
      matchedFiles.size * 5 +
      matchedLaneKeywords.size * 3 +
      matchedLogKeywords.size * 2;

    if (score <= 0) continue;

    // Pick the most relevant Buddy in this lane if one exists.
    let pickedBuddy: Member | undefined =
      liveMainBs ?? liveTopicBs[0] ?? brainstorm ?? topicBrainstorms[0] ?? crossLaneBs ?? undefined;
    if (liveTopicBs.length > 0) {
      let bestBsScore = -1;
      for (const cand of [...(liveMainBs ? [liveMainBs] : []), ...liveTopicBs]) {
        const candTokens = extractOverlapTokens(
          `${cand.agent.title ?? ""} ${topicOfBrainstorm(cand)}`,
          squadIgnore,
        );
        let s = 0;
        for (const f of query.files) if (candTokens.files.has(f)) s += 5;
        for (const kw of query.keywords) if (candTokens.keywords.has(kw)) s += 3;
        if (s > bestBsScore) {
          bestBsScore = s;
          pickedBuddy = cand;
        }
      }
    }

    const matchedList = [...matchedFiles, ...matchedLaneKeywords, ...matchedLogKeywords];
    const detail =
      matchedList.length > 0
        ? `shared scope (${matchedList.slice(0, 4).join(", ")})`
        : `matching feature lane "${lane.name}"`;
    const buddyDesc = pickedBuddy ? ` · Buddy "${pickedBuddy.agent.title || lane.name}"` : "";
    const reason = `Overlaps existing feature lane "${lane.name}" (${lane.id})${buddyDesc} on ${detail}. Consider using that Buddy instead.`;

    if (!best || score > best.score) {
      best = {
        laneId: lane.id,
        laneName: lane.name,
        ...(pickedBuddy ? { buddy: pickedBuddy } : {}),
        reason,
        score,
      };
    }
  }

  if (allMembers) {
    for (const m of allMembers) {
      if (m.kind !== "brainstorm" || m.agent.archivedAt || m.agent.status === "closed") continue;
      const l = labelsOf(m.agent);
      const rawLane = (m.laneId || l.lane || l.lead || "").trim();
      if (!rawLane) continue;
      const laneInfo = laneById(rawLane);
      const candLaneId = laneInfo?.lane.id || rawLane;
      const candLaneName = laneInfo?.lane.name || slugifyFeatureLane(m.team.id, candLaneId).name;
      const candTokens = extractOverlapTokens(
        `${candLaneId} ${candLaneName} ${m.agent.title ?? ""} ${topicOfBrainstorm(m)}`,
        squadIgnore,
      );
      const matchedFiles = new Set<string>();
      for (const f of query.files) if (candTokens.files.has(f)) matchedFiles.add(f);
      const matchedKws = new Set<string>();
      for (const kw of query.keywords) if (candTokens.keywords.has(kw)) matchedKws.add(kw);
      const exactMatch =
        candLaneId.toLowerCase() === derivedSlug ||
        candLaneId.toLowerCase() === rawTopic.toLowerCase() ||
        candLaneName.toLowerCase() === rawTopic.toLowerCase();
      const score = (exactMatch ? 12 : 0) + matchedFiles.size * 5 + matchedKws.size * 3;
      if (score <= 0) continue;
      const matchedList = [...matchedFiles, ...matchedKws];
      const detail =
        matchedList.length > 0
          ? `shared scope (${matchedList.slice(0, 4).join(", ")})`
          : `matching feature lane "${candLaneName}"`;
      const reason = `Overlaps existing feature lane "${candLaneName}" (${candLaneId}) · Buddy "${m.agent.title || candLaneName}" on ${detail}. Consider using that Buddy instead.`;
      if (!best || score > best.score || (score === best.score && !best.buddy)) {
        best = {
          laneId: candLaneId,
          laneName: candLaneName,
          buddy: m,
          reason,
          score,
        };
      }
    }
  }

  if (!best) return null;
  const { score: _score, ...result } = best;
  return result;
}

/** A squad's lanes minus removed ones (Remove team): what lane pickers and counts offer. */
export const shownLanesOf = (team: Pick<TeamDef, "lanes">): LaneDef[] => (team.lanes ?? []).filter((l) => l.state !== "removed");

/** Counts toward a needs-you badge: open attention on a live (not archived, not closed) agent that is not a retired lead. */
export const countsAsNeedsYou = (m: Member, peers?: readonly Member[] | number): boolean => {
  const kind = kindOfAttention(m);
  // idea-3140 Q1: a worker error relayed to a live lead is the lead's, not the owner's. `peers` is the lane's members; as a bare
  // `.filter(countsAsNeedsYou)` callback it is the index, so only an array counts (otherwise the worker is its own peer set: no lead, counted).
  if (kind === "error" && errorRoutedToLead(m, Array.isArray(peers) ? peers : [m])) return false;
  return kind !== null && kind !== "finished" && m.kind !== "old-lead";
};

export function buildTeamViews(members: Member[]): TeamView[] {
  const all = [...TEAMS, UNASSIGNED];
  const membersByTeam = new Map<string, Member[]>();
  const membersByLaneLower = new Map<string, Member[]>();
  const push = (map: Map<string, Member[]>, key: string, m: Member) => {
    let arr = map.get(key);
    if (!arr) map.set(key, (arr = []));
    arr.push(m);
  };
  for (const m of members) {
    push(membersByTeam, m.team.id, m);
    const l = labelsOf(m.agent);
    const lid = (m.laneId ?? l.lane ?? l.lead ?? "_other").toLowerCase();
    push(membersByLaneLower, lid, m);
  }
  return all
    .map((team) => {
      const mine = membersByTeam.get(team.id) ?? [];
      // Removed lanes (Remove team) are hidden. An agent still labelled with one shows up as a dynamic lane so it can be found.
      const shownLanes = shownLanesOf(team);
      const declaredMatches = (laneId: string) =>
        shownLanes.some(
          (l) =>
            l.id.toLowerCase() === laneId.toLowerCase() ||
            Boolean(l.aliases?.some((a) => a.toLowerCase() === laneId.toLowerCase())),
        );
      const dynamicLanes: LaneDef[] = [];
      const seenDynamic = new Set<string>();
      for (const m of mine) {
        const lid = m.laneId?.trim();
        if (!lid || lid === "_other") continue;
        const key = lid.toLowerCase();
        if (declaredMatches(lid) || seenDynamic.has(key)) continue;
        seenDynamic.add(key);
        const laneMembers = mine.filter((x) => (x.laneId ?? "").toLowerCase() === key);
        dynamicLanes.push({
          id: lid,
          name: deriveDynamicLaneName(team, lid, laneMembers),
          dynamic: true,
          topic: laneMembers.filter((m) => m.kind === "brainstorm").map(topicOfBrainstorm).find(Boolean) || undefined,
        });
      }
      const laneDefs: LaneDef[] = [
        ...shownLanes,
        ...dynamicLanes,
        { id: "_other", name: shownLanes.length || dynamicLanes.length ? "Other" : "Agents" },
      ];
      const lanes = laneDefs
        .map((lane) => {
          const laneIdLower = lane.id.toLowerCase();
          const aliasLowers = lane.aliases?.map((a) => a.toLowerCase());
          const matchesLane = (m: Member) => {
            const l = labelsOf(m.agent);
            const lid = m.laneId ?? l.lane ?? l.lead ?? "_other";
            if (lid === lane.id) return true;
            const lidLow = lid.toLowerCase();
            return lidLow === laneIdLower || Boolean(aliasLowers?.includes(lidLow));
          };
          const inLane = mine.filter(matchesLane);
          let crossTeamInLane: Member[];
          if (lane.id === "_other") {
            crossTeamInLane = [];
          } else {
            const inLaneSet = new Set(inLane);
            const seen = new Set<Member>();
            crossTeamInLane = [];
            const keys = aliasLowers?.length ? [laneIdLower, ...aliasLowers] : [laneIdLower];
            for (const k of keys) {
              for (const m of membersByLaneLower.get(k) ?? []) {
                if (m.team.id !== team.id && !inLaneSet.has(m) && !seen.has(m)) {
                  seen.add(m);
                  crossTeamInLane.push(m);
                }
              }
            }
          }
          const allInLane = [...inLane, ...crossTeamInLane];
          const leads = liveSorted(allInLane.filter((m) => m.kind === "lead"));
          const nonTopicBrainstormCands = allInLane.filter((m) => m.kind === "brainstorm" && !isTopicBrainstorm(m));
          const nonInboxBrainstormCands = allInLane.filter(
            (m) => m.kind === "brainstorm" && !labelsOf(m.agent)["vs.inbox-card-id"]?.trim(),
          );
          const mainBrainstormCands =
            nonTopicBrainstormCands.length > 0 ? nonTopicBrainstormCands : nonInboxBrainstormCands;
          const brainstorms = liveSorted(mainBrainstormCands);
          const topicBrainstorms = inLane
            .filter((m) => m.kind === "brainstorm" && isTopicBrainstorm(m) && !m.agent.archivedAt)
            .sort(newest);
          const lead = leads[0] ?? pickLead(allInLane.filter((m) => m.kind === "lead"));
          const formerBs = allInLane.filter(isFormerBrainstormMember).sort(formerNewest);
          const brainstorm = brainstorms[0] ?? pickLead(mainBrainstormCands) ?? formerBs[0] ?? null;
          return {
            lane,
            lead,
            duplicateLeads: leads.slice(1),
            brainstorm,
            duplicateBrainstorms: brainstorms.slice(1),
            topicBrainstorms,
            members: inLane,
          };
        })
        .filter((l) => l.lane.id !== "_other" || l.members.length > 0);
      return {
        team,
        members: mine,
        lanes,
        needsYou: mine.filter((m) => countsAsNeedsYou(m, mine)).length,
        running: mine.filter((m) => m.agent.status === "running").length,
        unsorted: mine.filter((m) => isUnsortedMember(m.agent)),
      };
    })
    .filter((v) => v.team !== UNASSIGNED || v.members.length > 0);
}

export const sortMembers = (ms: Member[]) => [...ms].sort(newest);

// ── B8: LAN banner dismiss helpers ───────────────────────────────────────────
export function lanIpSetKey(ips: string[]): string {
  return [...ips].map((s) => s.trim()).filter(Boolean).sort().join(",");
}

export function isLanBannerDismissed(ips: string[], dismissedKey: string | null | undefined): boolean {
  return ips.length > 0 && Boolean(dismissedKey) && lanIpSetKey(ips) === dismissedKey;
}

// ── B10: Unsorted agent detection ─────────────────────────────────────────────
export function isUnsortedMember(agent: Pick<PaseoAgent, "labels" | "archivedAt" | "status" | "cwd">): boolean {
  if (agent.archivedAt || agent.status === "closed") return false;
  if (!agent.cwd) return false;
  const labels = (agent.labels ?? {}) as Record<string, string>;
  return !labels.lane?.trim() && !labels.lead?.trim() && !labels.team?.trim();
}

// Token budget: leads hand off around leadFlagTokens (see Lead profile notes).
export const LEAD_BUDGET: number =
  (teamsFile as { leadFlagTokens?: number }).leadFlagTokens ?? teamsFile.leadHandoffTokens ?? LEAD_FLAG_DEFAULT;
export const WORKER_BUDGET: number = teamsFile.workerBudgetTokens;
export const budgetFor = (m: Member | PaseoAgent): number => {
  const k = "agent" in m ? m.kind : kindOf(m);
  if (k === "lead") {
    const team = "agent" in m ? m.team : teamForAgent(m).team;
    return getLeadThresholds(team).flagTokens;
  }
  if (k === "brainstorm") {
    const team = "agent" in m ? m.team : teamForAgent(m).team;
    return getBrainstormThresholds(team).restartTokens;
  }
  return WORKER_BUDGET;
};

export function matchesSearch(m: Member, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const a = m.agent;
  const hay = [
    a.title,
    a.id,
    a.model,
    a.provider,
    a.cwd,
    m.team.name,
    m.laneId,
    ...Object.entries(labelsOf(a)).map(([k, v]) => `${k}=${v}`),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  return terms.every((t) => hay.includes(t));
}

const PARENT = "vs.parent"; // the runner's one parent key (server/identity.mjs)
// Paseo's parent label: Paseo cascade-archived an agent's children with it. The runner has no cascade and stamps vs.parent on
// every agent spawn, so a "chained" lead is only a Paseo-label one (App.tsx ChainedRow clears the same label).
const PASEO_PARENT = "paseo.parent-agent-id";

// Live leads that still carry a Paseo parent link: a handoff chain that never got cut.
export function chainedLeads(members: Member[]): Member[] {
  return members.filter((m) => m.kind === "lead" && !m.agent.archivedAt && labelsOf(m.agent)[PASEO_PARENT]);
}

export type HandoffPair = { team: TeamDef; laneId: string | null; oldLead: Member; lead: Member | null; liveWorkers: number };

export function handoffPairs(members: Member[]): HandoffPair[] {
  const out: HandoffPair[] = [];
  for (const oldLead of members.filter((m) => m.kind === "old-lead")) {
    const lead = pickLead(
      members.filter((m) => m.kind === "lead" && m.team.id === oldLead.team.id && m.laneId === oldLead.laneId),
    );
    const liveWorkers = members.filter(
      (m) => m.kind === "worker" && !m.agent.archivedAt && labelsOf(m.agent)[PARENT] === oldLead.agent.id,
    ).length;
    out.push({ team: oldLead.team, laneId: oldLead.laneId, oldLead, lead, liveWorkers });
  }
  return out;
}

const TITLE_MAX = 60; // create_agent rejects longer titles
const clip = (s: string) => (s.length > TITLE_MAX ? s.slice(0, TITLE_MAX - 1) + "\u2026" : s);

/** Naming Standard v2 titles (lane code format). Shared by buildName (TeamActions) so both produce the same string. */
export function titleFor(
  role: "lead" | "brainstorm" | "worker",
  lane: string,
  i: { ord?: string; topic?: string; job?: string; code?: string; laneId?: string; hub?: boolean },
): string {
  return clip(
    formatDisplayTitle({
      role,
      laneName: lane,
      laneId: i.laneId,
      code: i.code || laneCodeOf(i.laneId || lane),
      ord: role === "lead" ? i.ord || "?" : i.ord,
      topic: i.topic,
      job: role === "worker" ? i.job || "job" : i.job,
      hub: role !== "worker" && (i.hub ?? isHubLaneId(i.laneId || lane)),
    }),
  );
}

/** `(old) <Code><ord>[ · objective]` for a retired lead. */
export function retiredLeadTitle(lane: string, laneId: string, ord: string | number, job?: string): string {
  return clip(formatDisplayTitle({ role: "former-lead", laneName: lane, laneId, code: laneCodeOf(laneId || lane), ord, job, hub: isHubLaneId(laneId || lane) }));
}

/** True when the lane (id, alias or name) is its Squad's hub lane. */
export function isHubLaneId(laneKey: string | undefined): boolean {
  const found = laneById(laneKey);
  if (found) return isHubLane(found.team, found.lane);
  const needle = (laneKey ?? "").trim().toLowerCase();
  if (!needle) return false;
  const team = TEAMS.find((t) => t.id.toLowerCase() === needle);
  return team ? isHubLane(team, { id: team.id }) : false;
}

/** The lane's code: stored `code` or the generated one, deduped within its Squad. */
export function laneCodeOf(laneKey: string | undefined): string {
  const found = laneById(laneKey);
  return found ? (laneCodesForTeam(found.team)[found.lane.id] ?? "") : "";
}

// v2 (lane code) title generated from labels per docs/NAMING.md. Null when required labels are missing or the agent is retired.
// Block 4's one-time rename uses this directly (not expectedTitleFor, which tolerates v1 titles).
export function expectedV2TitleFor(agent: PaseoAgent): string | null {
  const l = labelsOf(agent);
  if (agent.archivedAt || agent.status === "closed" || kindOf(agent) === "old-lead") return null;
  const rawTitle = agent.title ?? "";
  const laneKey = l.lane ?? l.lead;
  const lane = laneKey ? (laneById(laneKey)?.lane.name ?? laneKey) : null;
  const code = laneCodeOf(laneKey);
  const role = l.role ?? (kindOf(agent) === "lead" ? "lead" : kindOf(agent) === "brainstorm" ? "brainstorm" : undefined);
  if (lane && role) {
    switch (role) {
      case "lead": {
        const ord = l.ord;
        return ord ? titleFor("lead", lane, { ord, job: l.job, code, laneId: laneKey }) : null;
      }
      case "brainstorm":
        return titleFor("brainstorm", lane, { topic: l.topic, code, laneId: laneKey });
      case "worker":
        return l.job ? titleFor("worker", lane, { job: l.job, ord: l.ord, code, laneId: laneKey }) : null;
    }
  }
  // DESIGN T1-4: Flag any live title still carrying legacy "(talk here...)" so Fix title cleans it.
  if (/\(talk here/i.test(rawTitle)) {
    return rawTitle.replace(/\s*\(talk here[^)]*\)/gi, "").trim();
  }
  return null;
}

/** The pre-lane-code (v1) title for an agent's labels, or null. Live agents still wearing it are tolerated, not flagged. */
export function legacyTitleFor(agent: PaseoAgent): string | null {
  const l = labelsOf(agent);
  const laneKey = l.lane ?? l.lead;
  if (!laneKey) return null;
  const LANE = (laneById(laneKey)?.lane.name ?? laneKey).toUpperCase();
  const role = l.role ?? (kindOf(agent) === "lead" ? "lead" : kindOf(agent) === "brainstorm" ? "brainstorm" : undefined);
  if (role === "lead") return l.ord ? clip(`★ ${LANE} ord${l.ord}`) : null;
  if (role === "former-lead") return l.ord ? clip(`(old) ${LANE} ord${l.ord}`) : null;
  if (role === "brainstorm") return clip(`BRAINSTORM · ${LANE}${l.topic?.trim() ? ` · ${l.topic.trim()}` : ""}`);
  if (role === "worker") return l.job ? clip(`${LANE} · ${l.job.trim() || "job"}`) : null;
  return null;
}

/** What the title lint expects: the v2 title, except null (no lint) while the live title is still the exact v1 one. */
export function expectedTitleFor(_agent: PaseoAgent): string | null {
  return null;
}

export function lintTitle(_agent: PaseoAgent): string | null {
  return null;
}

export const usedTokens = (m: Member | PaseoAgent): number => {
  const a = "agent" in m ? m.agent : m;
  if (isBrainstormAgent(a) || labelsOf(a)["vs.mock-tokens"]) return brainstormUsedTokens(a);
  return a.lastUsage?.contextWindowUsedTokens ?? brainstormUsedTokens(a);
};

// A worker is over budget once its context passes workerBudgetTokens.
export const isOverBudget = (m: Member): boolean => m.kind === "worker" && usedTokens(m) > WORKER_BUDGET;

export const fmtTok = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** Successor ordinal for a lead strictly from `labels.ord` (defaults to 1). */
export function ordOf(a: PaseoAgent): number {
  return identityOrdOf({ labels: labelsOf(a) });
}

/** Lead is due a successor at the automatic threshold or with an explicit handoff readiness or stage marker. */
export const successorDue = (m: Member): boolean => {
  if (m.kind !== "lead" || m.agent.archivedAt) return false;
  if (usedTokens(m) >= getLeadThresholds(m.team).autoHandoffTokens) return true;
  const l = labelsOf(m.agent);
  return Boolean(l["handoff-ready"])
    || l["handoff-write-prompted"] === "1"
    || l["handoff-auto-250"] === "1"
    || l["handoff-hard-300"] === "1"
    || l["handoff-capped"] === "1";
};

/** Lane ordinal across every team (0-based), used as the lead's look bucket. */
export function laneOrdinal(laneId: string | null | undefined): number | undefined {
  if (!laneId) return undefined;
  let i = 0;
  for (const t of TEAMS)
    for (const lane of t.lanes) {
      if (lane.id === laneId || lane.aliases?.includes(laneId)) return i;
      i++;
    }
  return undefined;
}

/** Lead look bucket for Avatar: the lane ordinal for live leads, undefined for everyone else. */
export function leadVariant(m: Member | PaseoAgent): number | undefined {
  if ("agent" in m) return m.kind === "lead" ? laneOrdinal(m.laneId) : undefined;
  if (kindOf(m) !== "lead") return undefined;
  const l = labelsOf(m);
  const byLabel = laneOrdinal(l.lane ?? l.lead);
  if (byLabel !== undefined) return byLabel;
  const t = teamByPath(m.cwd); // same fallback resolve() uses for single-lane teams
  return t && t.lanes.length === 1 ? laneOrdinal(t.lanes[0].id) : undefined;
}

// ---- nested agent tree ------------------------------------------------------------

export const MAX_TREE_DEPTH = 6;

export type AgentTree = {
  childrenOf: (parentId: string, showClosed?: boolean) => Member[];
  /** Running agents anywhere below parentId (depth-limited). */
  runningDescendants: (parentId: string) => number;
  totalDescendants: (parentId: string, showClosed?: boolean) => number;
};

const isClosed = (m: Member) => m.agent.status === "closed" || !!m.agent.archivedAt;

/** Builds the parent -> children map once; reuse it across the sidebar and the team page. */
export function buildTree(members: Member[]): AgentTree {
  const byParent = new Map<string, Member[]>();
  for (const m of members) {
    const p = labelsOf(m.agent)[PARENT];
    if (!p || p === m.agent.id) continue;
    const list = byParent.get(p);
    if (list) list.push(m);
    else byParent.set(p, [m]);
  }
  for (const list of byParent.values()) list.sort(newest);
  const childrenOf = (id: string, showClosed = false) => (byParent.get(id) ?? []).filter((m) => showClosed || !isClosed(m));
  const count = (id: string, pick: (m: Member) => boolean, showClosed: boolean) => {
    const seen = new Set<string>([id]);
    const walk = (pid: string, depth: number): number => {
      if (depth >= MAX_TREE_DEPTH) return 0;
      let n = 0;
      for (const c of childrenOf(pid, showClosed)) {
        if (seen.has(c.agent.id)) continue; // parent-pointer cycle
        seen.add(c.agent.id);
        n += (pick(c) ? 1 : 0) + walk(c.agent.id, depth + 1);
      }
      return n;
    };
    return walk(id, 0);
  };
  return {
    childrenOf,
    runningDescendants: (id) => count(id, (m) => m.agent.status === "running", false),
    totalDescendants: (id, showClosed = false) => count(id, () => true, showClosed),
  };
}

/** Who raised an alert, for alert pills: LEAD / WORKER / BRAINSTORM / OLD LEAD. */
export const OWNER_LABEL: Record<Kind, string> = { lead: "LEAD", "old-lead": "OLD LEAD", brainstorm: "BRAINSTORM", worker: "WORKER" };

/** Alert type pill text. "finished" is a completion check, never a raised hand. */
export const alertLabel = (tone: NonNullable<Attention>["tone"], userName: string = getUserName()): string =>
  ({
    permission: "⚑ PERM",
    "needs-you": `★ ${needsYouBadge(userName)}`,
    error: "✖ ERR",
    finished: "✓ DONE",
  })[tone];
