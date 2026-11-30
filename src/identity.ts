import rawConfig from "../teams.example.json" with { type: "json" };

export const UNASSIGNED_TEAM_ID = "_unassigned";
export const UNASSIGNED_TEAM_NAME = "Unassigned";
export const DIGEST_PROFILE = "Pre-check - Flash";

export interface RegistryLane {
  id: string;
  name: string;
  paths?: string[];
  aliases?: string[];
  dynamic?: boolean;
  code?: string;
  hidden?: boolean;
  state?: string;
  removedAt?: string | number | null;
}

export interface RegistryTeam {
  id: string;
  name: string;
  color?: string;
  lanes?: RegistryLane[];
  paths?: string[];
}

export type AgentKind = "lead" | "old-lead" | "brainstorm" | "worker";

export interface IdentityInput {
  id?: string;
  title?: string | null;
  cwd?: string | null;
  status?: string | null;
  resumable?: boolean;
  archivedAt?: string | null;
  parentAgentId?: string | null;
  labels?: Record<string, unknown> | null;
  config?: {
    cwd?: string | null;
    labels?: Record<string, unknown> | null;
  } | null;
}

export interface ResolvedIdentity {
  laneId: string;
  laneName: string;
  teamId: string;
  teamName: string;
  role: string;
  effectiveRole: "retired" | "digest" | "lead" | "brainstorm" | "worker";
  ord: string;
  ordNum: number;
  topic: string;
  isRetired: boolean;
  isDigest: boolean;
  isOrphan: boolean;
  orphan: string;
  source: "registry" | "cwd-autofix" | "team-fallback" | "parent" | "orphan";
  autofixedFromCwd: boolean;
  usedTeamFallback: boolean;
  teamMismatch: boolean;
  callerTeam: string;
  callerLane: string;
}

const DEFAULT_TEAMS: RegistryTeam[] = Array.isArray((rawConfig as { teams?: RegistryTeam[] })?.teams)
  ? ((rawConfig as { teams: RegistryTeam[] }).teams)
  : [];

function extractLabels(agentOrLabels: IdentityInput | Record<string, unknown> | null | undefined): Record<string, string> {
  if (!agentOrLabels || typeof agentOrLabels !== "object") return {};
  const maybeAgent = agentOrLabels as IdentityInput;
  if (maybeAgent.labels && typeof maybeAgent.labels === "object") {
    return maybeAgent.labels as Record<string, string>;
  }
  if (maybeAgent.config?.labels && typeof maybeAgent.config.labels === "object") {
    return maybeAgent.config.labels as Record<string, string>;
  }
  if (
    "lane" in agentOrLabels ||
    "team" in agentOrLabels ||
    "role" in agentOrLabels ||
    "ord" in agentOrLabels ||
    "lead" in agentOrLabels ||
    "orphan" in agentOrLabels ||
    "digestFor" in agentOrLabels ||
    "profile" in agentOrLabels ||
    "topic" in agentOrLabels
  ) {
    return agentOrLabels as Record<string, string>;
  }
  return {};
}

export function isRetiredRole(roleValue?: string | null): boolean {
  const r = String(roleValue ?? "").trim().toLowerCase();
  if (!r) return false;
  return r.startsWith("former-") || r === "old-lead" || r === "retired" || r === "old";
}

export function isRetiredAgent(agentOrLabels: IdentityInput | Record<string, string> | null | undefined): boolean {
  if (!agentOrLabels || typeof agentOrLabels !== "object") return false;
  const labels = extractLabels(agentOrLabels);
  if (isRetiredRole(labels.role)) return true;
  const maybeAgent = agentOrLabels as IdentityInput;
  if (maybeAgent.archivedAt) return true;
  // A closed agent is retired only when it cannot be resumed in place (mirrors server/identity.mjs isRetiredAgent).
  if (maybeAgent.status === "closed") return maybeAgent.resumable !== true;
  return false;
}

export function isDigestAgent(agentOrLabels: IdentityInput | Record<string, string> | null | undefined): boolean {
  const labels = extractLabels(agentOrLabels);
  if (labels.digestFor) return true;
  const role = String(labels.role ?? "").trim().toLowerCase();
  if (role === "digest") return true;
  const profile = String(labels.profile ?? "").trim();
  if (/^pre-check\s*-\s*flash$/i.test(profile)) return true;
  return false;
}

export function normalizeRoleLabel(
  agentOrLabels: IdentityInput | Record<string, string> | null | undefined,
  fallbackRole = "worker",
): string {
  const labels = extractLabels(agentOrLabels);
  if (isDigestAgent(labels)) return "digest";
  const raw = String(labels.role ?? "").trim().toLowerCase();
  if (raw === "old-lead" || raw === "retired" || raw === "former-lead" || raw === "old") return "former-lead";
  if (raw === "former-brainstorm") return "former-brainstorm";
  if (raw.startsWith("former-")) return raw;
  if (raw === "lead") return "lead";
  if (raw === "brainstorm" || raw === "buddy") return "brainstorm";
  if (raw === "worker") return "worker";
  const fb = String(fallbackRole || "worker").trim().toLowerCase();
  if (fb === "buddy") return "brainstorm";
  return fb || "worker";
}

export function effectiveAgentRole(
  agentOrLabels: IdentityInput | Record<string, string> | null | undefined,
  fallbackRole = "worker",
): "retired" | "digest" | "lead" | "brainstorm" | "worker" {
  if (isRetiredAgent(agentOrLabels)) return "retired";
  if (isDigestAgent(agentOrLabels)) return "digest";
  const role = normalizeRoleLabel(agentOrLabels, fallbackRole);
  if (role === "lead") return "lead";
  if (role === "brainstorm") return "brainstorm";
  return "worker";
}

export function kindOf(agentOrLabels: IdentityInput | Record<string, string> | null | undefined): AgentKind {
  const labels = extractLabels(agentOrLabels);
  const raw = String(labels.role ?? "").trim().toLowerCase();
  if (isRetiredRole(raw)) return "old-lead";
  if (raw === "lead") return "lead";
  if (raw === "brainstorm" || raw === "buddy") return "brainstorm";
  return "worker";
}

export function isBrainstormAgent(agentOrLabels: IdentityInput | Record<string, string> | null | undefined): boolean {
  return kindOf(agentOrLabels) === "brainstorm";
}

export function ordOf(agentOrLabels: IdentityInput | Record<string, string> | null | undefined): number {
  const labels = extractLabels(agentOrLabels);
  const raw = String(labels.ord ?? "").trim();
  if (!raw) return 1;
  const n = Number.parseInt(raw.replace(/^ord/i, ""), 10);
  return Number.isFinite(n) && n >= 0 ? n : 1;
}

export function ordStringOf(agentOrLabels: IdentityInput | Record<string, string> | null | undefined): string {
  const labels = extractLabels(agentOrLabels);
  const raw = String(labels.ord ?? "").trim();
  if (!raw) return "1";
  const cleaned = raw.replace(/^ord/i, "").trim();
  return /^\d+$/.test(cleaned) ? cleaned : "1";
}

export function topicOf(agentOrLabels: IdentityInput | Record<string, string> | null | undefined): string {
  const labels = extractLabels(agentOrLabels);
  return String(labels.topic ?? labels["vs.inbox-card-id"] ?? "").trim();
}

export function findLaneInRegistry(
  laneQuery: string | null | undefined,
  teams: RegistryTeam[] = DEFAULT_TEAMS,
  preferTeamId = "",
): { team: RegistryTeam; lane: RegistryLane } | null {
  const res = lookupLane(laneQuery, teams, preferTeamId);
  return res && !("ambiguous" in res) ? { team: res.team, lane: res.lane } : null;
}

/** A lane `vs pin remove` retired. Mirrors server/identity.mjs isRemovedLane (idea-1215, idea-1220). */
export function isRemovedLane(lane: RegistryLane | null | undefined): boolean {
  return String(lane?.state ?? "").toLowerCase() === "removed" || Boolean(lane?.removedAt);
}

/**
 * findLaneInRegistry that says why it failed closed: { team, lane, stale? } | { ambiguous: [{ team, lane }] } | null.
 * Mirrors resolveLaneQuery in server/identity.mjs (idea-1215).
 */
export function resolveLaneQuery(
  laneQuery: string | null | undefined,
  teams: RegistryTeam[] = DEFAULT_TEAMS,
  preferTeamId = "",
): (LaneHit & { stale?: true }) | { ambiguous: LaneHit[] } | null {
  const res = lookupLane(laneQuery, teams, preferTeamId);
  if (!res || "ambiguous" in res) return res;
  return isRemovedLane(res.lane) ? { team: res.team, lane: res.lane, stale: true } : { team: res.team, lane: res.lane };
}

type LaneHit = { team: RegistryTeam; lane: RegistryLane };
type LaneLookup = LaneHit | { ambiguous: LaneHit[] } | null;

/** Mirrors lookupLane in server/identity.mjs: a live lane beats a removed one; live ambiguity in one Squad fails closed (null). */
function lookupLane(laneQuery: string | null | undefined, teams: RegistryTeam[], preferTeamId: string): LaneLookup {
  const q = String(laneQuery ?? "").trim().replace(/^@+/, "").trim().toLowerCase();
  if (!q) return null;
  const pref = String(preferTeamId ?? "").trim().toLowerCase();
  const isPref = (t: RegistryTeam): boolean =>
    Boolean(pref) && (String(t.id ?? "").toLowerCase() === pref || String(t.name ?? "").toLowerCase() === pref);
  const orderedTeams = pref ? [...teams.filter(isPref), ...teams.filter((t) => !isPref(t))] : teams;
  const firstLive = (match: (lane: RegistryLane) => boolean): LaneHit | null => {
    const hits: LaneHit[] = [];
    for (const team of orderedTeams) for (const lane of team.lanes ?? []) if (match(lane)) hits.push({ team, lane });
    return hits.find((h) => !isRemovedLane(h.lane)) ?? hits[0] ?? null;
  };
  const byId =
    firstLive(
      (lane) =>
        String(lane.id ?? "").toLowerCase() === q ||
        (Array.isArray(lane.aliases) && lane.aliases.some((a) => String(a).toLowerCase() === q)),
    ) ?? firstLive((lane) => String(lane.name ?? "").toLowerCase() === q);
  return byId ?? resolveLaneCode(q, teams, isPref);
}

/** Mirrors resolveLaneCode in server/identity.mjs (idea-1215): `@code` handles, live first, ambiguity fails closed. */
function resolveLaneCode(q: string, teams: RegistryTeam[], isPref: (t: RegistryTeam) => boolean): LaneLookup {
  const holders: LaneHit[] = [];
  const bumped: LaneHit[] = [];
  for (const team of teams) {
    const codes = laneCodesForTeam(team);
    const holdsQ = (lane: RegistryLane): boolean =>
      String(codes[lane.id] ?? "").toLowerCase() === q || String(lane.code ?? "").toLowerCase() === q;
    const lanes = team.lanes ?? [];
    const liveHolder = lanes.some((l) => !isRemovedLane(l) && holdsQ(l));
    const removedHolder = lanes.some((l) => isRemovedLane(l) && holdsQ(l));
    for (const lane of lanes) {
      if (holdsQ(lane)) {
        holders.push({ team, lane });
        continue;
      }
      if (liveHolder || !removedHolder || isRemovedLane(lane)) continue;
      const cands = laneCodeCandidates(lane).map((c) => c.toLowerCase());
      const at = cands.indexOf(q);
      if (at >= 0 && cands.indexOf(String(codes[lane.id] ?? "").toLowerCase()) > at) bumped.push({ team, lane });
    }
  }
  const live = holders.filter((h) => !isRemovedLane(h.lane));
  const one = (list: LaneHit[]): LaneLookup => (list.length > 1 ? { ambiguous: list } : list[0] ?? null);
  const own = one(live.filter((h) => isPref(h.team))) ?? one(bumped.filter((h) => isPref(h.team)));
  if (own) return own;
  const otherLive = live.filter((h) => !isPref(h.team));
  for (const team of teams) {
    const same = otherLive.filter((h) => h.team === team);
    if (same.length > 1) return { ambiguous: same };
  }
  if (otherLive.length) return otherLive.find((h) => !h.lane.hidden) ?? otherLive[0];
  const otherBumped = one(bumped.filter((h) => !isPref(h.team)));
  if (otherBumped) return otherBumped;
  const stale = holders.filter((h) => isRemovedLane(h.lane));
  return stale.find((h) => isPref(h.team)) ?? stale[0] ?? null;
}

export function findTeamInRegistry(
  teamQuery: string | null | undefined,
  teams: RegistryTeam[] = DEFAULT_TEAMS,
): RegistryTeam | null {
  const q = String(teamQuery ?? "").trim().toLowerCase();
  if (!q) return null;
  for (const team of teams) {
    if (String(team.id ?? "").toLowerCase() === q || String(team.name ?? "").toLowerCase() === q) {
      return team;
    }
  }
  return null;
}

function matchDynamicPrefixedLane(
  laneQuery: string,
  rawTeam: string,
  teams: RegistryTeam[],
): { team: RegistryTeam; lane: RegistryLane } | null {
  const q = String(laneQuery ?? "").trim().toLowerCase();
  if (!q) return null;
  for (const team of teams) {
    const tid = String(team.id ?? "").toLowerCase();
    if (!tid) continue;
    if (q.startsWith(`${tid}-`) && q.length > tid.length + 1) {
      if (rawTeam) {
        const matchedCallerTeam = findTeamInRegistry(rawTeam, teams);
        if (matchedCallerTeam && matchedCallerTeam.id !== team.id) {
          continue;
        }
      }
      return {
        team,
        lane: {
          id: String(laneQuery).trim(),
          name: String(laneQuery).trim(),
          dynamic: true,
        },
      };
    }
  }
  return null;
}

/**
 * `pat` occurs in `norm` as whole path segment(s) (both already lowercased, "/"-separated): "vibesquad" matches ".../vibesquad/x"
 * but not ".../.cache/vibesquad-tmp/x". An absolute pattern ("/x" or "c:/x") anchors at the start of `norm`. Mirrored in
 * server/identity.mjs and src/identity.ts; keep them identical (idea-709).
 */
export function pathHasSegments(norm: string, pat: string): boolean {
  const p = pat.replace(/\/+$/, "");
  if (!p) return false;
  const absolute = p.startsWith("/") || /^[a-z]:\//.test(p);
  for (let i = norm.indexOf(p); i !== -1; i = absolute ? -1 : norm.indexOf(p, i + 1)) {
    const before = i === 0 || (!absolute && norm[i - 1] === "/");
    const after = i + p.length === norm.length || norm[i + p.length] === "/";
    if (before && after) return true;
  }
  return false;
}

export function matchPathInRegistry(
  cwd: string | null | undefined,
  teams: RegistryTeam[] = DEFAULT_TEAMS,
): { team: RegistryTeam; lane: RegistryLane } | null {
  const norm = String(cwd ?? "").replace(/\\/g, "/").toLowerCase();
  if (!norm) return null;
  for (const team of teams) {
    for (const lane of team.lanes ?? []) {
      const lanePaths = Array.isArray(lane.paths) ? lane.paths : [];
      for (const pat of lanePaths) {
        const p = String(pat ?? "").replace(/\\/g, "/").toLowerCase();
        if (p && pathHasSegments(norm, p)) {
          return { team, lane };
        }
      }
    }
  }
  for (const team of teams) {
    const teamPaths = Array.isArray(team.paths) ? team.paths : [];
    for (const pat of teamPaths) {
      const p = String(pat ?? "").replace(/\\/g, "/").toLowerCase();
      // A Squad-level path only names a lane when the Squad has exactly one; never guess lanes[0].
      if (p && pathHasSegments(norm, p)) {
        if (team.lanes?.length === 1) return { team, lane: team.lanes[0] };
        break;
      }
    }
  }
  return null;
}

export interface ResolveIdentityOptions {
  teams?: RegistryTeam[];
  cwd?: string;
  lane?: string;
  team?: string;
  fallbackRole?: string;
  recomputeOrphan?: boolean;
  agentsById?: Map<string, IdentityInput> | Record<string, IdentityInput>;
  getParent?: (id: string) => IdentityInput | null | undefined;
  _depth?: number;
}

function resolveParentMapLookup(parentId: string, options?: ResolveIdentityOptions): IdentityInput | null {
  if (!parentId) return null;
  if (typeof options?.getParent === "function") {
    return options.getParent(parentId) ?? null;
  }
  const byId = options?.agentsById;
  if (!byId) return null;
  if (byId instanceof Map) return byId.get(parentId) ?? null;
  if (typeof byId === "object") return byId[parentId] ?? null;
  return null;
}

export function resolveAgentIdentity(
  agentOrInput: IdentityInput | Record<string, string> | null | undefined,
  options: ResolveIdentityOptions = {},
): ResolvedIdentity {
  const teams = options.teams ?? DEFAULT_TEAMS;
  const labels = extractLabels(agentOrInput);
  const maybeAgent = (agentOrInput ?? {}) as IdentityInput;
  const cwd = String(options.cwd ?? maybeAgent.cwd ?? maybeAgent.config?.cwd ?? "").trim();
  const fallbackRole = options.fallbackRole ?? "worker";

  const role = normalizeRoleLabel(labels, fallbackRole);
  const effectiveRole = effectiveAgentRole(agentOrInput, fallbackRole);
  const retired = isRetiredAgent(agentOrInput);
  const digest = isDigestAgent(labels);
  const ord = ordStringOf(labels);
  const ordNum = ordOf(labels);
  const topic = topicOf(labels);

  const rawLane = String(options.lane ?? labels.lane ?? labels.lead ?? "").trim();
  const rawTeam = String(options.team ?? labels.team ?? "").trim();
  const explicitOrphan =
    (labels.orphan === "1" || labels.orphan === "true") && !options.recomputeOrphan;

  // Step 1: Registry lookup on `labels.lane` (or legacy `labels.lead`)
  if (rawLane && !explicitOrphan) {
    const regMatch = findLaneInRegistry(rawLane, teams, (rawTeam ? findTeamInRegistry(rawTeam, teams)?.id : "") || rawTeam) ?? matchDynamicPrefixedLane(rawLane, rawTeam, teams);
    if (regMatch) {
      const { team, lane } = regMatch;
      const callerTeamObj = rawTeam ? findTeamInRegistry(rawTeam, teams) : null;
      const teamMismatch = Boolean(rawTeam && (!callerTeamObj || callerTeamObj.id !== team.id));
      return {
        laneId: lane.id,
        laneName: lane.name || lane.id,
        teamId: team.id,
        teamName: team.name || team.id,
        role,
        effectiveRole,
        ord,
        ordNum,
        topic,
        isRetired: retired,
        isDigest: digest,
        isOrphan: false,
        orphan: "",
        source: "registry",
        autofixedFromCwd: false,
        usedTeamFallback: false,
        teamMismatch,
        callerTeam: rawTeam,
        callerLane: rawLane,
      };
    }
  }

  if (explicitOrphan) {
    return {
      laneId: "",
      laneName: UNASSIGNED_TEAM_NAME,
      teamId: UNASSIGNED_TEAM_ID,
      teamName: UNASSIGNED_TEAM_NAME,
      role,
      effectiveRole,
      ord,
      ordNum,
      topic,
      isRetired: retired,
      isDigest: digest,
      isOrphan: true,
      orphan: "1",
      source: "orphan",
      autofixedFromCwd: false,
      usedTeamFallback: false,
      teamMismatch: false,
      callerTeam: rawTeam,
      callerLane: rawLane,
    };
  }

  // Step 2: Match `cwd` against registered lane/team paths
  if (cwd) {
    const pathMatch = matchPathInRegistry(cwd, teams);
    if (pathMatch) {
      const { team, lane } = pathMatch;
      const callerTeamObj = rawTeam ? findTeamInRegistry(rawTeam, teams) : null;
      const teamMismatch = Boolean(rawTeam && (!callerTeamObj || callerTeamObj.id !== team.id));
      return {
        laneId: lane.id,
        laneName: lane.name || lane.id,
        teamId: team.id,
        teamName: team.name || team.id,
        role,
        effectiveRole,
        ord,
        ordNum,
        topic,
        isRetired: retired,
        isDigest: digest,
        isOrphan: false,
        orphan: "",
        source: "cwd-autofix",
        autofixedFromCwd: true,
        usedTeamFallback: false,
        teamMismatch,
        callerTeam: rawTeam,
        callerLane: rawLane,
      };
    }
  }

  // Step 3: `labels.team` + an unregistered lane label keeps that lane. A team with no lane is an orphan
  // (falls through to the parent chain), never the Squad's first lane.
  if (rawTeam && rawLane && !cwd) {
    const matchedTeam = findTeamInRegistry(rawTeam, teams);
    if (matchedTeam) {
      return {
        laneId: rawLane,
        laneName: rawLane,
        teamId: matchedTeam.id,
        teamName: matchedTeam.name || matchedTeam.id,
        role,
        effectiveRole,
        ord,
        ordNum,
        topic,
        isRetired: retired,
        isDigest: digest,
        isOrphan: false,
        orphan: "",
        source: "team-fallback",
        autofixedFromCwd: false,
        usedTeamFallback: true,
        teamMismatch: false,
        callerTeam: rawTeam,
        callerLane: rawLane,
      };
    }
  }

  // Step 4: Parent chain (`vs.parent`, the runner's one parent key, as server/identity.mjs; depth <= 8)
  const depth = Number(options._depth ?? 0);
  const parentId = String(labels["vs.parent"] ?? maybeAgent.parentAgentId ?? "").trim();
  if (parentId && depth < 8) {
    const parentAgent = resolveParentMapLookup(parentId, options);
    if (parentAgent) {
      const parentResolved = resolveAgentIdentity(parentAgent, {
        ...options,
        cwd: undefined,
        lane: undefined,
        team: undefined,
        _depth: depth + 1,
      });
      if (!parentResolved.isOrphan && parentResolved.laneId && parentResolved.teamId !== UNASSIGNED_TEAM_ID) {
        return {
          laneId: parentResolved.laneId,
          laneName: parentResolved.laneName,
          teamId: parentResolved.teamId,
          teamName: parentResolved.teamName,
          role,
          effectiveRole,
          ord,
          ordNum,
          topic,
          isRetired: retired,
          isDigest: digest,
          isOrphan: false,
          orphan: "",
          source: "parent",
          autofixedFromCwd: false,
          usedTeamFallback: false,
          teamMismatch: false,
          callerTeam: rawTeam,
          callerLane: rawLane,
        };
      }
    }
  }

  // Step 5: Unmatched -> Orphan
  return {
    laneId: "",
    laneName: UNASSIGNED_TEAM_NAME,
    teamId: UNASSIGNED_TEAM_ID,
    teamName: UNASSIGNED_TEAM_NAME,
    role,
    effectiveRole,
    ord,
    ordNum,
    topic,
    isRetired: retired,
    isDigest: digest,
    isOrphan: true,
    orphan: "1",
    source: "orphan",
    autofixedFromCwd: false,
    usedTeamFallback: false,
    teamMismatch: false,
    callerTeam: rawTeam,
    callerLane: rawLane,
  };
}

// ---- Lane codes (docs/PLAN_LANE_CODES.md) ----
// Reserved codes for lanes whose generic code would be unhelpful (the hub lane).
const RESERVED_LANE_CODES: Record<string, string> = { vibesquad: "Hub" };

const codeCase = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();

/** A stored `code` if it is 2-5 alphanumerics (all-caps kept, e.g. ADE; else Capitalised), else "". */
export function cleanLaneCode(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!/^[A-Za-z0-9]{2,5}$/.test(s)) return "";
  return s === s.toUpperCase() ? s : codeCase(s);
}

/**
 * Candidate codes for a lane, best first. Rule: an all-caps acronym (2-5 letters) among the first three words of the
 * name wins ("Basic ADE (...)" -> Ade, "UI Lab" -> Ui); otherwise the first word's first 3 letters ("Bug Chaser" -> Bug,
 * "Token Checker" -> Tok). Collisions fall back to 4-5 letters of the first word, then first word + next initials.
 */
export function laneCodeCandidates(lane: { id?: string; name?: string }): string[] {
  const id = String(lane?.id ?? "");
  const name = String(lane?.name ?? "").trim() || id;
  const reserved = RESERVED_LANE_CODES[id.toLowerCase()] ?? RESERVED_LANE_CODES[name.toLowerCase()];
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const out: string[] = [];
  const add = (c: string) => {
    const k = cleanLaneCode(c);
    if (k && !out.includes(k)) out.push(k);
  };
  if (reserved) add(reserved);
  const acronym = words.slice(0, 3).find((w) => /^[A-Z]{2,5}$/.test(w));
  if (acronym) add(acronym);
  const first = (words[0] ?? id).replace(/[^A-Za-z0-9]/g, "");
  for (const n of [3, 4, 5]) add(first.slice(0, n));
  for (let i = 1; i < words.length && i < 4; i++) add(first.slice(0, 3) + words[i].charAt(0));
  add(first.slice(0, 2) + (words[1] ?? "x").charAt(0));
  for (const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") add(first.slice(0, 3) + ch);
  return out;
}

/**
 * Codes for every lane of one Squad, keyed by lane id. Stored codes win; the rest are generated in registry order,
 * the first free candidate each, so the result is stable for a given registry and unique within the Squad.
 */
export function laneCodesForTeam(team: { lanes?: { id: string; name?: string; code?: string }[] } | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const used = new Set<string>();
  const lanes = team?.lanes ?? [];
  for (const lane of lanes) {
    const c = cleanLaneCode(lane.code);
    if (c && !used.has(c.toLowerCase())) {
      out[lane.id] = c;
      used.add(c.toLowerCase());
    }
  }
  for (const lane of lanes) {
    if (out[lane.id]) continue;
    const c = laneCodeCandidates(lane).find((k) => !used.has(k.toLowerCase())) ?? codeCase(String(lane.id).slice(0, 5));
    out[lane.id] = c;
    used.add(c.toLowerCase());
  }
  return out;
}

/**
 * Freeze: the Squad's lanes with a `code` on every one (stored codes kept, missing ones generated). Persist this whenever
 * a lane is written so a later stored code can never displace an existing lane's generated code.
 */
export function freezeLaneCodes<L extends { id: string; name?: string; code?: string }>(lanes: L[]): L[] {
  const codes = laneCodesForTeam({ lanes });
  return lanes.map((l) => (cleanLaneCode(l.code) === codes[l.id] ? l : { ...l, code: codes[l.id] }));
}

/** The code for one lane (stored or generated, deduped within its Squad). Unknown lane: the undeduped generic code. */
export function laneCodeFor(laneQuery: string, teams: any[]): string {
  const found = findLaneInRegistry(laneQuery, teams);
  if (found) return laneCodesForTeam(found.team)[found.lane.id] ?? "";
  return laneCodeCandidates({ id: String(laneQuery ?? ""), name: String(laneQuery ?? "") })[0] ?? "";
}

/**
 * Generate a display-only title from resolved labels (`docs/NAMING.md`).
 * Never used to infer identity; only formats titles for display/lint.
 */
export function formatDisplayTitle({
  role = "worker",
  laneName = "",
  laneId = "",
  code = "",
  ord = "",
  topic = "",
  job = "",
  title = "",
  hub = false,
  star = true,
  readable = false,
}: {
  role?: string;
  laneName?: string;
  laneId?: string;
  code?: string;
  ord?: string | number;
  topic?: string;
  job?: string;
  title?: string;
  /** The agent is on the Squad's hub lane (isHubLane): a topic-less brainstorm reads "RiffBot", a lead reads "Overlord". */
  hub?: boolean;
  /** false: a non-hub lead's name omits the leading star marker. */
  star?: boolean;
  /** true: a non-hub lead reads "<Lane name> · Lead N" (Needs you, tabs) instead of the code form. */
  readable?: boolean;
} = {}): string {
  const laneUpper = String(laneName || laneId || "AGENT").trim().toUpperCase();
  const c = cleanLaneCode(code) || laneCodeCandidates({ id: laneId, name: laneName || laneId })[0] || laneUpper;
  const r = String(role || "worker").trim().toLowerCase();
  const ordRaw = String(ord || "").replace(/^ord/i, "").trim();
  const ordClean = ordRaw || "1";
  const cleanTopic = String(topic || "").trim();
  const cleanJob = String(job || "").trim();

  if (r === "lead") {
    if (hub) return cleanJob ? `Overlord · ${cleanJob}` : "Overlord";
    if (readable) {
      // R4-2: a given laneName is already the one lane display name (laneDisplayName): keep its casing. Only a raw id is humanized.
      const given = String(laneName || "").trim();
      const lane = given || String(laneId || "").trim().replace(/[-_]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
      return `${lane ? `${lane} · ` : ""}Lead ${ordClean}`;
    }
    const mark = star ? "★ " : "";
    return cleanJob ? `${mark}${c}${ordClean} · ${cleanJob}` : `${mark}${c}${ordClean}`;
  }
  if (r === "former-lead" || r === "old-lead" || r === "retired") {
    if (hub) return cleanJob ? `(old) Overlord · ${cleanJob}` : "(old) Overlord";
    return cleanJob ? `(old) ${c}${ordClean} · ${cleanJob}` : `(old) ${c}${ordClean}`;
  }
  if (r === "brainstorm" || r === "buddy") {
    const topicMatchesLane =
      !cleanTopic ||
      cleanTopic.toLowerCase() === String(laneName || "").trim().toLowerCase() ||
      cleanTopic.toLowerCase() === String(laneId || "").trim().toLowerCase();
    if (hub && topicMatchesLane) return "RiffBot";
    const displayLane = String(laneName || laneId || c).trim();
    return topicMatchesLane ? displayLane : `${displayLane} · ${cleanTopic}`;
  }
  if (r === "former-brainstorm" || r === "digest") {
    return String(title || "").trim() || `${laneUpper} · ${r}`;
  }
  return `${c}${ordRaw} · ${cleanJob || "worker"}`;
}

// ---- Display-only agent name + face seed (idea-71) -----------------------------

/** Mirrors src/ui.tsx cleanTitle, kept local so identity.ts stays React-free for `node --test`. */
function cleanAgentTitle(t?: string | null): string {
  let s = (t ?? "untitled").replace(/\s*\(talk here[^)]*\)/gi, "").trim();
  const lower = s.toLowerCase();
  if (lower.startsWith("★ lead · ")) s = s.slice("★ lead · ".length).trim();
  else if (lower.startsWith("brainstorm · ")) s = s.slice("brainstorm · ".length).trim();
  return s;
}

/** Context for the display/face helpers. `isHubLaneId` is injected (src/teams.ts isHubLaneId) so identity.ts stays pure. */
export interface AgentDisplayContext {
  /** True when the agent is already known to sit on its Squad's hub lane (callers with positional knowledge pass this). */
  hub?: boolean;
  /** The existing hub-lane predicate (`src/teams.ts` isHubLaneId); used when `hub` is not set. */
  isHubLaneId?: (laneKey: string | undefined) => boolean;
}

/** True when `agent` is a lead or former-lead on its Squad's hub lane. */
function isHubLeadOrFormer(agent: IdentityInput, ctx: AgentDisplayContext): boolean {
  const labels = extractLabels(agent);
  const role = normalizeRoleLabel(labels);
  if (role !== "lead" && role !== "former-lead") return false;
  if (ctx.hub === true) return true;
  const laneKey = String(labels.lane ?? labels.lead ?? "").trim();
  return Boolean(laneKey && ctx.isHubLaneId?.(laneKey));
}

/**
 * Display-only name for one agent. A lead or former-lead on its Squad's hub lane reads "Overlord" /
 * "Overlord · job" / "(old) Overlord" (formatDisplayTitle, idea-71); every other agent keeps the
 * current `cleanTitle(agent.title)` behaviour.
 */
export function agentDisplayName(agent: IdentityInput, ctx: AgentDisplayContext = {}): string {
  if (isHubLeadOrFormer(agent, ctx)) {
    const labels = extractLabels(agent);
    const role = normalizeRoleLabel(labels);
    const job = String(labels.job ?? "").trim();
    return formatDisplayTitle({ role, hub: true, job });
  }
  return cleanAgentTitle(agent.title);
}

/**
 * Stable sprite seed: a hub lead/former-lead hashes as "overlord" (matching SkyZones faces.json key), so its
 * face never changes across lead handoffs; every other agent keeps its id.
 */
export function agentFaceSeed(agent: IdentityInput, ctx: AgentDisplayContext = {}): string {
  if (isHubLeadOrFormer(agent, ctx)) return "overlord";
  return String(agent.id ?? agent.title ?? "");
}
