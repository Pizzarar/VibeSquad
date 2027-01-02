// Feature Timeline data (idea-3140, idea-3420): the owner sees features and their state, not lanes.
// Pure. No UI, no fetch. Contract shared with Desk164 (UI). Do not change without telling it.
//
// One FeatureRow = one thing being built or waiting, grouped from the roster (agents) and the scheduler (work, promises, units):
//   (1) the work item that names the agent (dispatch attempts);
//   (2) vs.promise-ref matching a promise in this project (strip "proposal:", case-insensitive);
//   (3) labels.unit matching a recorded unit (laneNext/laneBlocked/work id);
//   (4) agents sharing labels.feature (one project, any worktree);
//   (5) agents sharing a managed worktree (cwd .../worktrees/<project>/<unit>), reviewers included;
//   (6) otherwise the lane.
// Name order: work title (only when short), promise, proposal, unit goal / unit id, labels.feature, worktree name (lane prefix and -rN dropped), writer's job, short head of a long work title, helper's job, lane.
// A lead or Buddy never makes a row when its lane already has one.
// done window: counts.done = work rows the scheduler still lists as landed for this project (doneWindow says so); it is not "today".
import type { TimelineHistory } from "./featureTimelineTiming.ts";
import { openToolOf, kindOfAttention, errorRoutedToLead } from "./attentionItems.ts";
import type { PaseoAgent } from "./agentTypes";
import { foldQuiet, routesToOwner, type WorkState } from "./quietFold.ts";
import { buildTimelineBoard, LANE_BLOCKED_CAP, workWaitsOnOwner, type BoardItem } from "./timelineBoardLogic.ts";
import { cockpitTrack, isClosedWork, isLandedWork, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic.ts";
import type { WaitingRow } from "./proposalsWaiting.ts";
import { countsAsNeedsYou, isHiddenLane, type Member, type TeamView } from "./teams.ts";
import { legacyProfileRole } from "../server/legacy-profile-roles.mjs";
import { normalizeFeatureText, resolveCanonicalFeature } from "../server/feature-aliases.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { ROLE_KEYS } from "../server/provider-registry.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { REVIEWABLE_ROLES } from "../server/review-rule.mjs";

export type ActionableItem =
  | { kind: "held-work"; id: string; text: string }
  | { kind: "blocked-unit"; id: string; text: string }
  | { kind: "ask-agent"; id: string; text: string };

export type FeatureRow = {
  key: string; name: string;
  /** Full untruncated feature name when `name` was clipped at NAME_MAX (idea-3545). */
  fullName?: string;
  nameSource: "work" | "promise" | "proposal" | "unit" | "job" | "lane";
  state: WorkState;
  next: string | null;
  reason: string | null; reasonCode: string | null;
  ask: { id: string | null; text: string } | null;
  tool: { name: string; since: number } | null;
  agentIds: string[]; laneIds: string[];
  dismissAgent: { id: string; reason: string } | null;
  /** Every errored agent on this row the owner can dismiss, whatever the row's own state (a running row can carry one). Added round 2. */
  errors: AgentError[];
  /** True when the row holds nothing but those agent errors: once all are dismissed, nothing is left to show. */
  onlyErrors: boolean;
  /** The unit stopped or retired with outcome needs-owner but no open ask backs it (e.g. PROMISE_UNAUTHORIZED): state "errored", ask null, in `quiet`. */
  stopped: boolean;
  /** A blocked lane unit with no recorded error reason and not needsOwner: a planned hold shown as waiting in `quiet`. */
  hold?: true;
  /** Hold rows only: how many units share this row (grouped by feature or lane) and their full goals for opened details. */
  holdCount?: number;
  holdGoals?: string[];
  /** Recorded scheduler work ids grouped into this row (additive). */
  workIds?: string[];
  /** Recorded promise ids (lowercase) linked to this row at a compatible revision (additive). */
  promiseIds?: string[];
  /** Revision-qualified promise keys (e.g. "p@1", "p@2") linked to this row (additive). */
  promiseGroups?: string[];
  /** Every actionable item that makes this row "needs-owner" (additive). */
  actionableItems?: ActionableItem[];
  /** Exact held work id to target when unambiguous (sole actionable item is held-work); null when multiple or non-work (additive). */
  actionableWorkId?: string | null;
  /** Set on an idle row whose feature has commits that are not live yet: when that work ran, from history. */
  built?: { startedAt: number | null; lastAt: number };
};
export type AgentError = { id: string; reason: string; name: string };
export type ComingRow = { key: string; name: string; source: "promise" | "work" | "proposal" | "laneNext"; state: string; awaitingOwnerOk: boolean; laneId: string };
/** Plain words for a Coming row's recorded state. Every Coming row is not started yet, so "todo", "queued" and the like add nothing and
 *  show no word; a state not listed here shows nothing rather than a raw value. */
const COMING_STATE_LABEL: Record<string, string> = {
  blocked: "Blocked", held: "On hold", parked: "Parked", "evidence-ready": "Ready for review", review: "In review",
  "in-review": "In review", "in-progress": "Started", started: "Started",
};
export function comingStateLabel(state: string | undefined): string {
  return COMING_STATE_LABEL[(state ?? "").trim().toLowerCase()] ?? "";
}
export type FeatureTimeline = {
  known: boolean;
  shown: FeatureRow[]; quiet: FeatureRow[]; coming: ComingRow[];
  /** Authorized promises (state "awaiting-start") that have not started. Not in `coming`; counts.coming excludes them. A "landed" promise is in neither. */
  approved: ComingRow[];
  counts: { now: number | null; needsYou: number | null; coming: number | null; done: number | null };
  /** Added after the contract (additive): what counts.done covers. */
  doneWindow: string;
  /** Rows left out of shown/quiet because everything they name has a recorded landing later than its last activity. */
  landed?: LandedRow[];
  /** titleKey names of features with work that has not landed, whether or not a part of them has. Never a finished row. */
  partlyLanded?: string[];
  /** Total planned holds waiting across visible lanes (from laneBlockedTotal), matching the Board. */
  waitingTotal?: number;
  /** Unlisted overflow holds per visible lane past the 10-item feed cap. */
  waitingOverflow?: { laneId: string; name: string; count: number }[];
  /** Shared per-lane cap for laneBlocked entries. */
  laneBlockedCap?: number;
};
export type LandedRow = { row: FeatureRow; landedAt: number; shas: string[]; units: string[]; /** A unit landed through a join branch and has no SHA of its own, so `shas` is not the whole row. */ shasPartial?: boolean };
export type FeatureTimelineInput = {
  status: SchedulerStatus | null;
  projectId: string;
  pending: readonly WaitingRow[];
  views: readonly TeamView[];
  now: number;
  /** Recorded landings. Defaults to the feed the scheduler status carries. */
  history?: TimelineHistory | null;
};

/** Unfinished work with no agents left stays on the page this long after its last activity. */
export const OPEN_ROW_MS = 3 * 24 * 60 * 60 * 1000;
export const BUILT_REASON = "Built, not live yet";
export const DONE_WINDOW = "every landed work row the scheduler still lists for this project";
const NAME_MAX = 80;
export const NO_REASON = "No reason recorded";

type NameSource = FeatureRow["nameSource"];
/** Internal rank of a name candidate; feature, worktree and job all report nameSource "job". Lower wins. */
type Rank = "work" | "promise" | "proposal" | "unit" | "feature" | "worktree" | "writer" | "head" | "helper";
const RANKS: Rank[] = ["work", "promise", "proposal", "unit", "feature", "worktree", "writer", "head", "helper"];
const SOURCE_OF: Record<Rank, NameSource> = { work: "work", promise: "promise", proposal: "proposal", unit: "unit", feature: "job", worktree: "job", writer: "job", head: "work", helper: "job" };
const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const low = (v: string) => v.toLowerCase();
const sameStr = (a?: string | null, b?: string | null) => typeof a === "string" && typeof b === "string" && low(a) === low(b);

const titleKeyCache = new Map<string, string>();
/** Feature names that differ only in case, spacing, punctuation or an article are the same feature. */
export const titleKey = (name: string) => {
  const hit = titleKeyCache.get(name);
  if (hit !== undefined) return hit;
  const out = low(name).replace(/\b(?:the|an?)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
  if (titleKeyCache.size >= 4096) titleKeyCache.clear();
  titleKeyCache.set(name, out);
  return out;
};

/** Fast equivalent of /^[0-9a-f]{7,40}$/i without RegExp dispatch overhead. */
export function isHexSha(s: string): boolean {
  const n = s.length;
  if (n < 7 || n > 40) return false;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70))) return false;
  }
  return true;
}

/** Shared identity helpers (used for row grouping, fallback keys, landing times, dependencies, and history). */
export function parseRevision(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}
export function promiseGroupKey(proposalId: string, revision: number | null): string {
  return `${low(clean(proposalId).replace(/^proposal:/i, ""))}@${revision === null ? "?" : revision}`;
}
export function shasMatch(a: string, b: string): boolean {
  const la = low(clean(a));
  const lb = low(clean(b));
  if (!la || !lb) return false;
  if (la === lb) return true;
  return isHexSha(la) && isHexSha(lb) && (la.startsWith(lb) || lb.startsWith(la));
}
export function shaSetHas(set: ReadonlySet<string>, sha: string): boolean {
  if (set.size === 0) return false;
  const ls = low(clean(sha));
  if (!ls) return false;
  if (set.has(ls)) return true;
  if (!isHexSha(ls)) return false;
  for (const s of set) {
    const norm = low(clean(s));
    if (norm && (norm === ls || (isHexSha(norm) && (norm.startsWith(ls) || ls.startsWith(norm))))) return true;
  }
  return false;
}
export function shaSetsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const sha of small) if (shaSetHas(big, sha)) return true;
  return false;
}
export function shaSetsConflict(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size > 0 && b.size > 0 && !shaSetsOverlap(a, b);
}
export function revisionsConflict(a: number | null, b: number | null): boolean {
  return a !== null && b !== null && a !== b;
}
export function promiseRevisionSetsConflict(a: ReadonlySet<number | null>, b: ReadonlySet<number | null>): boolean {
  const aKnown = [...a].filter((x): x is number => x !== null);
  const bKnown = [...b].filter((x): x is number => x !== null);
  if (!aKnown.length || !bKnown.length) return false;
  return !aKnown.some(r => bKnown.includes(r));
}
export function promiseRevisionMapsConflict(
  a: ReadonlyMap<string, ReadonlySet<number | null>>,
  b: ReadonlyMap<string, ReadonlySet<number | null>>,
): boolean {
  for (const [pid, aRevs] of a.entries()) {
    const bRevs = b.get(pid);
    if (bRevs && promiseRevisionSetsConflict(aRevs, bRevs)) return true;
  }
  return false;
}
export type RecordedIdentity = {
  workIds: ReadonlySet<string>;
  runIds: ReadonlySet<string>;
  shas: ReadonlySet<string>;
  rawUnitIds?: ReadonlySet<string>;
  promiseRevs: ReadonlyMap<string, ReadonlySet<number | null>>;
};
/**
 * One shared rule for "are these two records the same thing":
 * work id, run id, landing SHA, promise id WITH revision.
 * Different SHAs or different revisions for the same promise never merge.
 */
export function sameRecordedIdentity(a: RecordedIdentity, b: RecordedIdentity): boolean {
  if (a.shas.size > 0 && b.shas.size > 0) {
    if (!shaSetsOverlap(a.shas, b.shas)) return false;
    return !promiseRevisionMapsConflict(a.promiseRevs, b.promiseRevs);
  }
  if (promiseRevisionMapsConflict(a.promiseRevs, b.promiseRevs)) return false;
  for (const id of a.workIds) if (b.workIds.has(id)) return true;
  for (const id of a.runIds) if (b.runIds.has(id)) return true;
  if (a.rawUnitIds && b.rawUnitIds) {
    for (const id of a.rawUnitIds) if (b.workIds.has(id)) return true;
    for (const id of b.rawUnitIds) if (a.workIds.has(id)) return true;
    for (const id of a.rawUnitIds) if (b.rawUnitIds.has(id)) return true;
  } else {
    if (a.rawUnitIds) for (const id of a.rawUnitIds) if (b.workIds.has(id)) return true;
    if (b.rawUnitIds) for (const id of b.rawUnitIds) if (a.workIds.has(id)) return true;
  }
  for (const [pid, aRevs] of a.promiseRevs.entries()) {
    const bRevs = b.promiseRevs.get(pid);
    if (!bRevs) continue;
    for (const r of aRevs) if (bRevs.has(r)) return true;
  }
  return false;
}

/** Row line for a finished feature. No recorded time: just "Live" (or "Finished"), never a dangling "Live since". */
export function finishedSubLabel(word: "Live since" | "Finished", when: string | null): string {
  if (when) return `${word} ${when}`;
  return word === "Live since" ? "Live" : word;
}

/** A worker name ("Desk160"), a raw id (rn-…, work-…, uuid, long hex, proposal:…) or a path/branch: never shown as a feature name. */
function unshowable(text: string): boolean {
  return !text || /^[A-Za-z]+\d+$/.test(text) || /^(?:rn|work|wrk|wk|run|agent|promise|proposal|unit|idea)[-_:]/i.test(text)
    || (!/\s/.test(text) && (/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text) || /\b[0-9a-f]{10,}\b/i.test(text))) || (!/\s/.test(text) && /[\\/]/.test(text));
}
const RECORD_ID = String.raw`(?:(?:prop|idea|work|rn|pv)[-_][0-9a-z]*\d[0-9a-z]*(?:\s+rev\s?\d+)?|(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{8,40})`;
const ID_IN_PARENS = new RegExp(String.raw`\s*\([^()]*\b${RECORD_ID}\b[^()]*\)`, "gi");
const BARE_ID = new RegExp(String.raw`\s*\b${RECORD_ID}\b`, "gi");
const ownerTextCache = new Map<string, string>();
/** Text for the owner: record ids ("prop-09954ade rev3", "idea-1302", a commit) and a trailing source path dropped. The text itself when nothing else is left. */
export function ownerText(raw: unknown): string {
  const text = clean(raw);
  const hit = ownerTextCache.get(text);
  if (hit !== undefined) return hit;
  const out = text.replace(/:\s+(?:src|server|test|docs|cli)\/\S+$/i, "").replace(ID_IN_PARENS, "").replace(BARE_ID, "").replace(/\s+/g, " ").trim();
  const result = /[a-z]{3}/i.test(out) ? out : text;
  if (ownerTextCache.size >= 4096) ownerTextCache.clear();
  ownerTextCache.set(text, result);
  return result;
}
/** Clean a raw feature name without length clipping. Returns "" when the text is not fit to show. */
function cleanFeatureText(raw: unknown): string {
  let text = clean(raw);
  if (text.includes("·")) text = text.slice(text.indexOf("·") + 1).trim();
  if (unshowable(text)) return "";
  if (/\s/.test(text)) text = ownerText(text);
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(text)) text = text.replace(/[-_]+/g, " ");
  return text.replace(/\s+/g, " ");
}
/** Full untruncated feature name for open detail views and hover titles (idea-3545). */
export function featureFullName(raw: unknown): string {
  const text = cleanFeatureText(raw);
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
}
/** "close-shared-draft" -> "Close shared draft"; free text passes through. Returns "" when the text is not fit to show. */
export function featureName(raw: unknown): string {
  let text = cleanFeatureText(raw);
  if (text.length > NAME_MAX) text = `${text.slice(0, NAME_MAX - 1).trimEnd()}…`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** A work title is a name only when short and one sentence; otherwise it is the `next` line. */
const NEXT_MAX = 110;
function shortTitle(text: string): boolean {
  const t = clean(text).replace(/[.!?]+$/, "");
  return !!t && t.length <= NAME_MAX && !/[.!?]\s+\S/.test(t) && !/\n/.test(t);
}
/** First phrase of a long title ("Feature-based Timeline (features ...): src/x" -> "Feature-based Timeline"), when it is a usable name. */
function headOf(text: string): string {
  const t = clean(text).replace(/\s+/g, " ");
  const cut = t.search(/\s*(?:\(|:|\.\s|\s[-–—]\s|\sper\s)/);
  const head = cut > 0 ? t.slice(0, cut).trim() : "";
  return head.length >= 4 && head.length <= NAME_MAX && head.length < t.length ? featureName(head) : "";
}
/** A unit id worth showing as a name: at least two words of real letters ("bug-3453-watch-stale-done"), not "w-1" or an opaque id. */
const readableId = (id: string) => id.split(/[-_ ]+/).filter(w => /^[A-Za-z]{3,}$/.test(w)).length >= 2;
/** Clip at a word boundary near NEXT_MAX; null when empty, a bare slug or id, or only the name again. */
function nextLine(raw: string | null, name: string): string | null {
  let t = ownerText(raw).replace(/\s+/g, " ");
  if (!t) return null;
  if (!/\s/.test(t) && (unshowable(t) || /^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*$/.test(t))) return null;
  const n = norm(t), nm = norm(name);
  if (n === nm || (nm.startsWith(n) && n.length > 0)) return null;
  if (t.length > NEXT_MAX) {
    const cut = t.slice(0, NEXT_MAX - 1);
    const sp = cut.lastIndexOf(" ");
    t = `${(sp > NEXT_MAX * 0.5 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
  }
  return t;
}
/** Leading names a lane's worktrees use: its code, id, the id's first segment and its aliases, all from the lane's own data. */
function lanePrefixes(def: { id?: string; code?: string; aliases?: string[] } | undefined, laneId: string): string[] {
  const out = new Set<string>();
  for (const v of [def?.code, def?.id, laneId, ...(def?.aliases ?? [])]) {
    const t = low(clean(v)); if (!t) continue;
    out.add(t.replace(/[^a-z0-9]+/g, "-"));
    const first = t.split(/[^a-z0-9]+/)[0]; if (first && first !== t) out.add(first);
  }
  return [...out].sort((a, b) => b.length - a.length);
}
/** "desk-decide-inline-r2" -> "decide-inline" (lane prefix and round suffix dropped); the unit itself when nothing is left. */
export function worktreeSlug(unit: string, prefixes: readonly string[]): string {
  let t = low(unit).replace(/-r\d+$/, "");
  for (const p of prefixes) if (p && t.startsWith(`${p}-`) && t.length > p.length + 1) { t = t.slice(p.length + 1); break; }
  return t;
}

const live = (m: Member) => m.kind !== "old-lead" && !m.agent.archivedAt && !m.agent.archived && m.agent.status !== "closed";
const labelsOf = (a: PaseoAgent) => (a.labels ?? {}) as Record<string, string>;
/** .../.vibesquad/worktrees/<project>/<unit>[/...] -> "<project>/<unit>" (lowercase), else null. */
export function managedWorktree(cwd: unknown): { project: string; unit: string } | null {
  const m = /\/\.vibesquad\/worktrees\/([^/]+)\/([^/]+)/.exec(clean(cwd).replace(/\\/g, "/"));
  return m ? { project: low(m[1]), unit: low(m[2]) } : null;
}
/** Recorded job title: labels.job, else the agent's own title ("Desk160 · Fix login" -> "Fix login"). `banned` texts are never a title. */
function jobOf(m: Member, banned: (text: string) => boolean): string {
  const title = clean(m.agent.title);
  const dot = title.indexOf("·");
  const parts = dot < 0 ? [title] : [title.slice(dot + 1), title.slice(0, dot)];
  for (const raw of [labelsOf(m.agent).job, ...parts.filter(shortTitle)]) {
    const text = featureName(raw);
    if (text && !banned(text)) return text;
  }
  return "";
}

type Cand = { rank: Rank; text: string; full?: string };
function pushCand(a: Acc, rank: Rank, raw: unknown, dedupe = false): void {
  const text = featureName(raw);
  if (!text) return;
  if (dedupe && a.cands.some(c => c.rank === rank && c.text === text)) return;
  const full = featureFullName(raw);
  a.cands.push(full && full !== text ? { rank, text, full } : { rank, text });
}
type Acc = {
  key: string; cands: Cand[]; states: { state: WorkState; dismiss?: AgentError; stopped?: boolean; hold?: boolean }[];
  next: string | null; reason: string | null; reasonCode: string | null; ask: FeatureRow["ask"]; tool: FeatureRow["tool"];
  agentIds: string[]; laneIds: string[]; ids: Set<string>; rawNext: string | null;
  workIds: string[]; promiseIds: string[]; promiseGroups: string[];
  actionableItems: ActionableItem[];
};
const STATE_RANK: Record<WorkState, number> = { "needs-owner": 0, running: 1, errored: 2, unknown: 3, idle: 4, done: 5 };

/**
 * Role key of a spawn profile name, from the shipped tables only: a role key or name ("UX Review" -> ux-review, "Pre-check"), a
 * role head ("Implement - Gemini"), or an old profile name or alias (server/legacy-profile-roles.mjs: "Check - Haiku" -> pre-check,
 * "Reviewer" -> review). null when no shipped role claims it (a custom profile) or there is no profile.
 */
export function profileRoleKey(profile: string): string | null {
  const raw = clean(profile);
  if (!raw) return null;
  const legacy = legacyProfileRole(raw)?.role;
  if (legacy) return legacy;
  const keys = ROLE_KEYS as readonly string[];
  for (const cand of [raw, raw.split(/\s+-\s+/)[0]]) {
    const k = cand.toLowerCase().replace(/[\s_]+/g, "-");
    if (keys.includes(k)) return k;
  }
  return null;
}

/**
 * Whether a worker writes the feature (its labels.feature may name the row; a reviewer joins its row). The recorded spawn profile decides
 * through the shipped role table: Implement, Work Order, Art Painter and Planner write (server/review-rule.mjs REVIEWABLE_ROLES); Review,
 * UX Review, Pre-check and Art Director do not. The title/job word guess (classifyAgent, which reads the profile name too) only decides
 * for a custom profile or none, and a review or audit guess never writes. A job like "gate answer store" made the guess read "review",
 * so an Implement writer's labels.feature lost to its worktree name (Desk189 item 6).
 */
export function workerWrites(profile: string, agentType: Member["agentType"]): boolean {
  const role = profileRoleKey(profile);
  if (role) return (REVIEWABLE_ROLES as Set<string>).has(role);
  return agentType !== "review" && agentType !== "audit";
}

export function buildFeatureTimeline({ status, projectId, pending, views, now, history = status?.history ?? null }: FeatureTimelineInput): FeatureTimeline {
  const view = views.find(v => sameStr(v.team.id, projectId));
  const known = status !== null && !!view;
  const board = buildTimelineBoard({ status, projectId, pending, views });
  const hiddenLanes = new Set(board.lanes.filter(l => l.hidden).map(l => low(l.laneId)));
  const laneName = new Map<string, string>();
  const laneDefs = new Map<string, { id: string; code?: string; aliases?: string[] }>();
  const registry = new Map<string, boolean>();
  for (const def of view?.team.lanes ?? []) {
    laneName.set(low(def.id), def.name || def.id);
    laneDefs.set(low(def.id), def);
    registry.set(low(def.id), def.state === "removed" || isHiddenLane(view!.team, def));
  }

  // The project's name, a lane's code or an agent id says nothing about the work: never a row title.
  const notTitles = new Set<string>([projectId, view?.team.name, ...[...laneDefs.values()].map(d => d.code)].map(v => norm(clean(v))).filter(Boolean));
  const agentIds = new Set((view?.lanes ?? []).flatMap(l => l.members.map(m => norm(m.agent.id))));
  const banned = (text: string) => { const n = norm(text); return !n || notTitles.has(n) || agentIds.has(n); };
  /** The name someone gave the lane, or "" when it only repeats its id, its code or the project. */
  const laneTitle = (lane: string): string => {
    const name = clean(laneName.get(low(lane)));
    return !name || sameStr(name, lane) || banned(name) ? "" : featureName(name);
  };

  // Roster: live members by lane. Members of a hidden or removed lane never appear.
  // Closed/archived workers in visible lanes are kept aside only to keep a non-landed promise row idle/quiet (never running/done/"not started").
  const roster: (Member & { lane: string })[] = [];
  const closedWorkers: (Member & { lane: string })[] = [];
  for (const row of view?.lanes ?? []) {
    const lane = row.lane.id === "_other" ? "" : row.lane.id;
    if (lane) {
      laneName.set(low(lane), row.lane.name || lane);
      if (!laneDefs.has(low(lane))) laneDefs.set(low(lane), row.lane);
      if (registry.get(low(lane)) ?? (row.lane.state === "removed" || isHiddenLane(view!.team, row.lane))) continue;
    }
    for (const m of row.members) {
      if (live(m)) roster.push(Object.assign(m, { lane }));
      else if (m.kind === "worker") closedWorkers.push(Object.assign(m, { lane }));
    }
  }
  const rosterById = new Map(roster.map(m => [m.agent.id, m]));

  const work = (status?.work ?? []).filter(w => sameStr(w.project, projectId));
  const workById = new Map(work.map(w => [w.workId, w]));
  type PromiseEntry = NonNullable<SchedulerStatus["promises"]>[number];
  const parseRev = parseRevision;
  const promiseById = new Map<string, PromiseEntry>();
  const promiseByIdRev = new Map<string, PromiseEntry>();
  const promiseRevisions = new Map<string, Set<number>>();
  const projectPromises: PromiseEntry[] = [];
  for (const p of status?.promises ?? []) {
    if (sameStr(p.project, projectId) && clean(p.proposalId)) {
      projectPromises.push(p);
      const id = low(clean(p.proposalId));
      const rev = parseRev(p.revision);
      if (rev !== null) {
        if (!promiseByIdRev.has(`${id}@${rev}`)) promiseByIdRev.set(`${id}@${rev}`, p);
        const set = promiseRevisions.get(id) ?? new Set<number>();
        set.add(rev);
        promiseRevisions.set(id, set);
      }
      const prev = promiseById.get(id);
      if (!prev) promiseById.set(id, p);
      else {
        const prevRev = parseRev(prev.revision);
        if (rev !== null && (prevRev === null || rev > prevRev)) promiseById.set(id, p);
      }
    }
  }
  const hasMultipleRevs = (proposalId: string): boolean => (promiseRevisions.get(low(clean(proposalId)))?.size ?? 0) > 1;
  const isCurrentPromiseRev = (proposalId: string, rev: number | null): boolean => {
    const pid = low(clean(proposalId));
    const cur = promiseById.get(pid);
    const curRev = parseRev(cur?.revision);
    if (hasMultipleRevs(pid)) return rev !== null && curRev !== null && rev === curRev;
    return rev === null || curRev === null || rev === curRev;
  };
  const promiseFallbackKey = (proposalId: string, rev: number | null): string => {
    const pid = low(clean(proposalId));
    if (rev !== null && (hasMultipleRevs(pid) || !isCurrentPromiseRev(pid, rev))) {
      return `promise:${pid}@${rev}`;
    }
    return `promise:${pid}`;
  };
  const agentPromiseRev = (m: Member): number | null => {
    const l = labelsOf(m.agent);
    return parseRev(l["vs.promise-rev"] ?? l["vs.promise-revision"] ?? l["vs.auth-revision"]);
  };
  const promiseOfAgent = (m: Member): PromiseEntry | undefined => {
    const ref = low(clean(labelsOf(m.agent)["vs.promise-ref"]).replace(/^proposal:/i, ""));
    if (!ref) return undefined;
    const rev = agentPromiseRev(m);
    if (rev !== null) return promiseByIdRev.get(`${ref}@${rev}`);
    if (hasMultipleRevs(ref)) return undefined;
    return promiseById.get(ref);
  };
  const rawProposalTitleById = (proposalId: string): string => {
    const row = pending.find(r => sameStr(r.teamId, projectId) && sameStr(r.proposal.id, proposalId));
    return clean(row?.proposal.title);
  };
  const rawPromiseTitle = (w: SchedulerWork): string => {
    const ref = clean(w.promiseRef).replace(/^proposal:/i, "");
    const p = ref ? promiseById.get(low(ref)) : undefined;
    return clean(p?.title);
  };
  const rawProposalTitle = (w: SchedulerWork): string => {
    const ref = clean(w.promiseRef).replace(/^proposal:/i, "");
    return ref ? rawProposalTitleById(ref) : "";
  };
  const promiseTitle = (w: SchedulerWork): string => featureName(rawPromiseTitle(w));
  const proposalTitle = (w: SchedulerWork): string => featureName(rawProposalTitle(w));
  // Recorded units: id -> goal, from laneNext / laneBlocked (this project's keys only).
  const units = new Map<string, { lane: string; goal: string }>();
  const prefix = `${low(projectId)}/`;
  for (const src of [status?.laneBlocked, status?.laneNext]) {
    for (const [k, list] of Object.entries(src ?? {})) {
      if (!low(k).startsWith(prefix) || k.length === prefix.length) continue;
      for (const u of list ?? []) if (u?.id && !units.has(low(u.id))) units.set(low(u.id), { lane: k.slice(prefix.length), goal: clean(u.goal) });
    }
  }

  // Recorded work <-> promise links from p.workIds (server-scoped to revision) and revision-compatible w.promiseRef.
  type WorkMeta = SchedulerWork & {
    authRevision?: number | string | null;
    staleAuthRevision?: number | string | null;
    supersession?: { type?: string; revision?: number | string | null; ts?: string } | null;
    supersedes?: string | null;
    supersededBy?: string | null;
  };
  const promiseGroupKey = (pid: string, rev: number | null) => `${pid}@${rev === null ? "?" : rev}`;
  const promiseEntriesOfWork = new Map<string, { pid: string; rev: number | null; p: PromiseEntry }[]>();
  for (const p of projectPromises) {
    const pid = low(clean(p.proposalId));
    const pRev = parseRev(p.revision);
    for (const wid of p.workIds ?? []) {
      const k = low(clean(wid));
      if (!k) continue;
      const list = promiseEntriesOfWork.get(k) ?? [];
      if (!list.some(e => e.pid === pid && e.rev === pRev)) list.push({ pid, rev: pRev, p });
      promiseEntriesOfWork.set(k, list);
    }
  }
  const workPromiseGroups = (w: SchedulerWork): { pid: string; rev: number | null; groupKey: string; matchesCurrent: boolean; entry?: PromiseEntry }[] => {
    const wRev = parseRev((w as WorkMeta).authRevision);
    const out = new Map<string, { pid: string; rev: number | null; groupKey: string; matchesCurrent: boolean; entry?: PromiseEntry }>();
    const add = (pid: string, rev: number | null, matchesCurrent: boolean, entry?: PromiseEntry) => {
      const gk = promiseGroupKey(pid, rev);
      const prev = out.get(gk);
      if (!prev) out.set(gk, { pid, rev, groupKey: gk, matchesCurrent, entry });
      else if (matchesCurrent && !prev.matchesCurrent) out.set(gk, { pid, rev, groupKey: gk, matchesCurrent: true, entry: entry ?? prev.entry });
    };
    for (const link of promiseEntriesOfWork.get(low(w.workId)) ?? []) {
      if (wRev === null || link.rev === null || wRev === link.rev) {
        const current = promiseById.get(link.pid);
        const curRev = parseRev(current?.revision);
        const effRev = wRev ?? link.rev;
        const matchesCurrent = current === link.p || effRev === null || curRev === null || effRev === curRev;
        add(link.pid, effRev, matchesCurrent, link.p);
      }
    }
    const ref = low(clean(w.promiseRef).replace(/^proposal:/i, ""));
    if (ref && promiseById.has(ref)) {
      const revEntry = wRev !== null ? promiseByIdRev.get(`${ref}@${wRev}`) : undefined;
      const cur = promiseById.get(ref)!;
      const curRev = parseRev(cur.revision);
      if (revEntry) {
        const effRev = parseRev(revEntry.revision) ?? wRev;
        add(ref, effRev, revEntry === cur || effRev === null || curRev === null || effRev === curRev, revEntry);
      } else if (wRev === null || curRev === null || wRev === curRev) {
        add(ref, wRev ?? curRev, true, cur);
      } else {
        // Explicit revision on work differs from current promise revision: keep grouped strictly by (pid, wRev), separate from current promise.
        add(ref, wRev, false, undefined);
      }
    }
    return [...out.values()];
  };
  const workPromiseIds = (w: SchedulerWork): string[] => {
    const out = new Set<string>();
    for (const g of workPromiseGroups(w)) if (g.matchesCurrent) out.add(g.pid);
    return [...out];
  };

  const accs = new Map<string, Acc>();
  const acc = (key: string, lane: string): Acc => {
    let a = accs.get(key);
    if (!a) { a = { key, cands: [], states: [], next: null, reason: null, reasonCode: null, ask: null, tool: null, agentIds: [], laneIds: [], ids: new Set(), rawNext: null, workIds: [], promiseIds: [], promiseGroups: [], actionableItems: [] }; accs.set(key, a); }
    if (lane && !a.laneIds.some(l => sameStr(l, lane))) a.laneIds.push(lane);
    return a;
  };
  const addAgent = (a: Acc, id: string) => { if (!a.agentIds.includes(id)) a.agentIds.push(id); };
  const addWorkId = (a: Acc, id: string) => { if (id && !a.workIds.includes(id)) a.workIds.push(id); };
  const addPromiseId = (a: Acc, pid: string) => { if (pid && !a.promiseIds.includes(pid)) a.promiseIds.push(pid); };
  const addPromiseGroup = (a: Acc, gk: string) => { if (gk && !a.promiseGroups.includes(gk)) a.promiseGroups.push(gk); };
  const addActionable = (a: Acc, item: ActionableItem) => {
    if (!a.actionableItems.some(x => x.kind === item.kind && x.id === item.id)) a.actionableItems.push(item);
  };
  const workKeyByPromiseGroup = new Map<string, string>();
  const workKeysByPromise = new Map<string, string[]>();
  const recordWorkPromise = (pid: string, key: string, groupKey?: string) => {
    const list = workKeysByPromise.get(pid) ?? [];
    if (!list.includes(key)) list.push(key);
    workKeysByPromise.set(pid, list);
    if (groupKey && !workKeyByPromiseGroup.has(groupKey)) workKeyByPromiseGroup.set(groupKey, key);
  };

  // 1. Scheduler work that is running or blocked (finished work is only counted).
  // Non-stopped work rows sharing the same recorded (promiseId, revision) group into one row.
  const boardItems: BoardItem[] = board.lanes.filter(l => !l.hidden).flatMap(l => [...l.active, ...l.blocked]);
  for (const item of boardItems) {
    if (item.source === "agent") continue;
    if (item.source === "work" && item.workId) {
      const w = workById.get(item.workId);
      if (!w) continue;
      const lane = item.lane === "_nolane" ? "" : item.lane;
      const canGroup = item.bucket === "active" || item.stopped !== true;
      const groups = canGroup ? workPromiseGroups(w) : [];
      const existingGroupKey = groups.map(g => workKeyByPromiseGroup.get(g.groupKey)).find((k): k is string => !!k && accs.has(k));
      const a = acc(existingGroupKey ?? `work:${w.workId}`, lane);
      a.ids.add(low(w.workId));
      addWorkId(a, w.workId);
      if (canGroup) {
        for (const g of groups) {
          addPromiseGroup(a, g.groupKey);
          a.ids.add(`promise:${g.groupKey}`);
          if (g.matchesCurrent && !hasMultipleRevs(g.pid)) {
            a.ids.add(`promise:${g.pid}`);
            addPromiseId(a, g.pid);
            recordWorkPromise(g.pid, a.key, g.groupKey);
          } else if (g.matchesCurrent) {
            a.ids.add(`promise:${g.pid}`);
            addPromiseId(a, g.pid);
            workKeyByPromiseGroup.set(g.groupKey, a.key);
          } else {
            workKeyByPromiseGroup.set(g.groupKey, a.key);
          }
          if (g.entry) {
            pushCand(a, "promise", g.entry.title, true);
          }
        }
      }
      const own = shortTitle(w.nextAction ?? "") ? featureName(clean(w.nextAction).replace(/[.!?]+$/, "")) : "";
      if (own) a.cands.push({ rank: "work", text: own });
      pushCand(a, "promise", rawPromiseTitle(w), true);
      pushCand(a, "proposal", rawProposalTitle(w));
      const u = units.get(low(w.workId));
      if (featureName(u?.goal)) pushCand(a, "unit", u?.goal);
      else if (readableId(w.workId)) pushCand(a, "unit", w.workId);
      const head = own ? "" : headOf(w.nextAction ?? ""); if (head) a.cands.push({ rank: "head", text: head });
      if (!own && !a.rawNext) a.rawNext = clean(w.nextAction) || null;
      if (item.bucket === "active") {
        a.states.push({ state: item.noConfirmedAgent ? "idle" : "running" });
        if (item.noConfirmedAgent && !a.reason) { a.reason = "No running agent confirmed"; }
      } else {
        // Open ask the owner can answer = the scheduler row is "held" (the owner resumes it). A stopped or parked row whose retired /
        // dispatch record only says needs-owner (e.g. PROMISE_UNAUTHORIZED) has no ask behind it: stopped, quiet, reason kept.
        const realAsk = item.waitsOn === "owner" && workWaitsOnOwner(w);
        a.states.push(realAsk ? { state: "needs-owner" } : { state: "errored", stopped: item.stopped === true });
        a.reason = a.reason ?? (item.reason ?? NO_REASON); a.reasonCode = a.reasonCode ?? (item.reasonCode ?? null);
        if (realAsk) {
          addActionable(a, { kind: "held-work", id: w.workId, text: item.reason ?? NO_REASON });
          if (!a.ask) a.ask = { id: null, text: item.reason ?? NO_REASON };
        }
      }
      // Agents the work names (any dispatch attempt) that are still in the roster.
      for (const att of w.dispatch?.attempts ?? []) if (att?.agentId && rosterById.has(att.agentId)) addAgent(a, att.agentId);
    } else if (item.source === "laneBlocked") {
      const id = item.key.split(":").slice(2).join(":");
      const a = acc(`unit:${low(id)}`, item.lane);
      a.ids.add(low(id));
      if (item.hold) {
        const plainLane = clean(laneName.get(low(item.lane))) || item.lane;
        const holdLabel = clean(item.feature) || `${plainLane} on hold`;
        pushCand(a, "unit", holdLabel);
        a.states.push({ state: "idle", hold: true });
        a.reason = a.reason ?? (clean(item.fullGoal) || holdLabel); a.reasonCode = null;
      } else {
        pushCand(a, "unit", item.title);
        a.states.push({ state: item.waitsOn === "owner" ? "needs-owner" : "errored" });
        a.reason = item.reason ?? NO_REASON; a.reasonCode = item.reasonCode ?? null;
        if (item.waitsOn === "owner") {
          addActionable(a, { kind: "blocked-unit", id, text: item.reason ?? NO_REASON });
          a.ask = { id: null, text: item.reason ?? NO_REASON };
        }
      }
    }
  }
  const workKeyOfAgent = new Map<string, string>();
  for (const a of accs.values()) for (const id of a.agentIds) workKeyOfAgent.set(id, a.key);

  // 2. Agents. Workers first; a lead or Buddy only joins an existing lane row, or makes one when it is itself live news.
  const ms = (v: unknown): number => (typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : NaN);
  const labelOnly = new Map((Array.isArray(history?.labelOnly) ? history.labelOnly : []).map(l => [l.agentId, l]));
  const signsOf = (m: Member): number[] => {
    const a = m.agent as PaseoAgent & { lastActivityAt?: string | null };
    if (a.status === "running" || a.status === "initializing") return [Infinity];
    // A label written on a parked agent moves these two times without any work. Past seenAt the scan knows nothing, so the time counts.
    const l = labelOnly.get(a.id);
    const worked = (t: number) => (l && t <= l.seenAt ? Math.min(t, l.workAt) : t);
    const at = [...[a.lastActivityAt, a.updatedAt].map(ms).map(worked), ...[a.lastUserMessageAt, a.openToolSince].map(ms)].filter(Number.isFinite);
    return at.length ? at : [Infinity];
  };
  /** An agent that crashed more than OPEN_ROW_MS ago and never moved again. On its own it is leftover, not a frozen feature: Decide still lists it.
   *  Its row stays only for recorded open work (`recordedFor`) or a landing (`hasLanding`). */
  const longDead = (m: Member) => now - Math.max(...signsOf(m)) > OPEN_ROW_MS;
  const stateOf = (m: Member & { lane: string }): { state: WorkState; dismiss?: AgentError; ask?: string } => {
    const kind = kindOfAttention(m);
    const needs = countsAsNeedsYou(m, roster);
    const erroredLead = m.kind === "lead" && m.agent.status === "error";
    if (needs || erroredLead) {
      const tone = m.attention?.tone;
      if (tone === "error" || (!tone && erroredLead)) {
        return { state: "errored", dismiss: { id: m.agent.id, reason: m.agent.lastError ?? "error", name: jobOf(m, banned) } };
      }
      return { state: "needs-owner", ask: clean(m.attention?.reason) || "Needs you" };
    }
    // A worker error the live lead already has: errored, not the owner's, no dismiss.
    if (kind === "error" && !routesToOwner({ hasLiveLead: errorRoutedToLead(m, roster), escalated: false })) return { state: "errored" };
    return { state: m.agent.status === "running" ? "running" : "idle" };
  };
  const featureKeyOf = (raw: unknown): string => {
    const canon = resolveCanonicalFeature(projectId, raw);
    return canon ? normalizeFeatureText(canon) : low(clean(raw).replace(/\s+/g, " "));
  };
  const featureOf = (m: Member) => featureKeyOf(labelsOf(m.agent).feature);
  const isWriter = (m: Member) => m.kind === "worker" && workerWrites(clean(labelsOf(m.agent).profile), m.agentType);
  const wtOf = (m: Member) => { const wt = managedWorktree(m.agent.cwd); return wt && sameStr(wt.project, projectId) ? wt : null; };
  /** True when a worker's labels.feature is empty, the promise is untitled, or the feature matches the promise title (or its leading phrase). */
  const featMatchesPromise = (feat: string, p: PromiseEntry): boolean => {
    if (!feat) return true;
    const pt = norm(clean(p.title));
    if (!pt) return true;
    const fn = norm(feat);
    if (!fn || fn === pt || pt.startsWith(`${fn} `)) return true;
    const pCanon = resolveCanonicalFeature(projectId, p.title);
    return !!pCanon && normalizeFeatureText(pCanon) === fn;
  };
  const promiseKeyOf = (proposalId: string, revision?: number | string | null): string => {
    const id = low(clean(proposalId));
    const rev = parseRev(revision);
    if (rev !== null) {
      const exactGroup = workKeyByPromiseGroup.get(promiseGroupKey(id, rev));
      if (exactGroup && accs.has(exactGroup)) return exactGroup;
      if (hasMultipleRevs(id) || !isCurrentPromiseRev(id, rev)) {
        return promiseFallbackKey(id, rev);
      }
    }
    const p = rev !== null ? promiseByIdRev.get(`${id}@${rev}`) : promiseById.get(id);
    const pRev = parseRev(p?.revision);
    const revGroup = workKeyByPromiseGroup.get(promiseGroupKey(id, pRev));
    if (revGroup && accs.has(revGroup)) return revGroup;
    if (hasMultipleRevs(id)) return promiseFallbackKey(id, rev ?? pRev);
    const direct = accs.get(`work:promise:${id}`);
    if (direct) {
      const dw = workById.get(`promise:${id}`) as WorkMeta | undefined;
      const dwRev = parseRev(dw?.authRevision);
      if (!revisionsConflict(rev ?? pRev, dwRev)) return direct.key;
    }
    const workMatches = (workKeysByPromise.get(id) ?? []).filter(k => {
      const accRow = accs.get(k);
      if (!accRow) return false;
      const targetRev = rev ?? pRev;
      if (targetRev === null) return true;
      return !accRow.workIds.some(wid => {
        const w = workById.get(wid) as WorkMeta | undefined;
        return revisionsConflict(targetRev, parseRev(w?.authRevision));
      });
    });
    if (workMatches.length) return workMatches[0];
    const byId = [...accs.values()].filter(a => a.ids.has(`promise:${id}`) && (rev === null || !a.promiseGroups.some(gk => gk.startsWith(`${id}@`) && gk !== promiseGroupKey(id, rev) && !gk.endsWith("@?"))));
    return byId.length === 1 ? byId[0].key : promiseFallbackKey(id, rev ?? pRev);
  };
  const seedPromise = (a: Acc, p: PromiseEntry) => {
    const pid = low(clean(p.proposalId));
    const pRev = parseRev(p.revision);
    const gk = promiseGroupKey(pid, pRev);
    addPromiseGroup(a, gk);
    const revKey = `promise:${gk}`;
    if (isCurrentPromiseRev(pid, pRev)) addPromiseId(a, pid);
    if (a.ids.has(revKey)) return;
    a.ids.add(revKey);
    if (isCurrentPromiseRev(pid, pRev)) a.ids.add(`promise:${pid}`);
    pushCand(a, "promise", p.title, true);
    pushCand(a, "proposal", rawProposalTitleById(p.proposalId), true);
  };
  /** The row an agent names by itself: a work item that lists it, vs.promise-ref matching a project promise (unless an explicit differing labels.feature claims its own row), a recorded unit, or labels.feature. */
  const ownTarget = (m: Member & { lane: string }): string | null => {
    const named = workKeyOfAgent.get(m.agent.id);
    if (named) return named;
    const feat = featureOf(m);
    const p = promiseOfAgent(m);
    if (p) {
      if (isWriter(m) && !featMatchesPromise(feat, p)) return `feat:${feat}`;
      if (!isWriter(m) && !featMatchesPromise(feat, p)) return null;
      return promiseKeyOf(p.proposalId, p.revision);
    }
    const wt = wtOf(m);
    for (const unit of [low(clean(labelsOf(m.agent).unit)), wt ? wt.unit : ""]) {
      if (!unit) continue;
      const workId = [...workById.keys()].find(id => low(id) === unit);
      if (workId && accs.has(`work:${workId}`)) return `work:${workId}`;
      if (units.has(unit) || [...accs.values()].some(a => a.ids.has(unit))) return [...accs.values()].find(a => a.ids.has(unit))?.key ?? `unit:${unit}`;
    }
    return feat ? `feat:${feat}` : null;
  };
  // A managed worktree's writers' rows and explicit feature rows. A reviewer or helper joins its writer's row when the feature or worktree
  // writers all name one row; writers on different rows leave it on its own worktree/promise row rather than guess.
  // Explicit vs.promise-ref on a reviewer beats title matching against a different promise.
  const writerRowsOfWt = new Map<string, Set<string>>();
  const unnamedWritersOfWt = new Map<string, number>();
  const writerRowsByFeature = new Map<string, Set<string>>();
  const writerRowsByPromiseAndFeature = new Map<string, Set<string>>();
  const addPromiseFeatureRow = (pid: string, feat: string, key: string) => {
    const pk = `${pid}\0${feat}`;
    const set = writerRowsByPromiseAndFeature.get(pk) ?? new Set<string>();
    set.add(key);
    writerRowsByPromiseAndFeature.set(pk, set);
  };
  for (const m of roster) {
    if (!isWriter(m)) continue;
    const key = ownTarget(m);
    const feat = featureOf(m);
    if (key && feat) {
      const fset = writerRowsByFeature.get(feat) ?? new Set<string>();
      fset.add(key);
      writerRowsByFeature.set(feat, fset);
      const mp = promiseOfAgent(m);
      if (mp) addPromiseFeatureRow(low(clean(mp.proposalId)), feat, key);
      if (key.startsWith("work:")) {
        const accRow = accs.get(key);
        for (const wid of accRow?.workIds ?? [key.slice(5)]) {
          const w = workById.get(wid);
          if (w) for (const pid of workPromiseIds(w)) addPromiseFeatureRow(pid, feat, key);
        }
      }
    }
    const wt = wtOf(m);
    if (!wt) continue;
    if (key) { const set = writerRowsOfWt.get(wt.unit) ?? new Set<string>(); set.add(key); writerRowsOfWt.set(wt.unit, set); }
    else unnamedWritersOfWt.set(wt.unit, (unnamedWritersOfWt.get(wt.unit) ?? 0) + 1);
  }
  const targetOf = (m: Member & { lane: string }): string => {
    const named = workKeyOfAgent.get(m.agent.id);
    if (named) return named;
    const feat = featureOf(m);
    if (!isWriter(m)) {
      const p = promiseOfAgent(m);
      if (p) {
        if (feat && !featMatchesPromise(feat, p)) {
          const samePromFeat = writerRowsByPromiseAndFeature.get(`${low(clean(p.proposalId))}\0${feat}`);
          if (samePromFeat?.size === 1) return [...samePromFeat][0];
        }
        return promiseKeyOf(p.proposalId, p.revision);
      }
      if (feat) {
        const byFeat = writerRowsByFeature.get(feat);
        if (byFeat?.size === 1) return [...byFeat][0];
      }
    }
    const own = ownTarget(m);
    if (own) return own;
    const wt = wtOf(m);
    if (wt) { const rows = writerRowsOfWt.get(wt.unit); return rows?.size === 1 && !unnamedWritersOfWt.get(wt.unit) ? [...rows][0] : `wt:${wt.project}/${wt.unit}`; }
    const p = promiseOfAgent(m);
    if (p) return promiseKeyOf(p.proposalId, p.revision);
    const other = managedWorktree(m.agent.cwd);
    if (other) return `wt:${other.project}/${other.unit}`;
    return `lane:${low(m.lane)}`;
  };
  const absorb = (a: Acc, m: Member & { lane: string }, st: ReturnType<typeof stateOf>) => {
    addAgent(a, m.agent.id);
    if (m.lane) acc(a.key, m.lane);
    if (a.key.startsWith("unit:")) a.ids.add(a.key.slice(5)); // Its queued copy in the lane's plan is the same thing.
    a.states.push({ state: st.state, dismiss: st.dismiss });
    if (st.ask) {
      addActionable(a, { kind: "ask-agent", id: m.agent.id, text: st.ask });
      a.ask = a.ask ?? { id: m.agent.id, text: st.ask };
    }
    const unit = clean(labelsOf(m.agent).unit);
    const u = unit ? units.get(low(unit)) : undefined;
    if (u) { a.ids.add(low(unit)); pushCand(a, "unit", u.goal); }
    // A reviewer or helper never names a row while the worktree or a writer can: its own feature/job ranks last.
    const writer = isWriter(m);
    const rawFeat = labelsOf(m.agent).feature;
    const canonFeat = resolveCanonicalFeature(projectId, rawFeat);
    if (canonFeat) a.cands.push({ rank: writer ? "feature" : "helper", text: canonFeat });
    else pushCand(a, writer ? "feature" : "helper", rawFeat);
    const wt = managedWorktree(m.agent.cwd);
    if (wt && sameStr(wt.project, projectId)) {
      pushCand(a, "worktree", worktreeSlug(wt.unit, lanePrefixes(laneDefs.get(low(m.lane)), m.lane)));
    }
    const job = jobOf(m, banned);
    if (job) a.cands.push({ rank: writer ? "writer" : "helper", text: job });
    if (st.state === "running") {
      const t = openToolOf(m.agent, now);
      if (t && m.agent.openToolSince != null && (!a.tool || m.agent.openToolSince < a.tool.since)) a.tool = { name: t.name || "tool", since: m.agent.openToolSince };
    }
  };
  const workers = roster.filter(m => m.kind === "worker");
  const chat = roster.filter(m => m.kind !== "worker");
  const idlePromiseWorkers: { m: Member & { lane: string }; p: PromiseEntry }[] = [];
  const coveredPromiseIds = new Set<string>();
  const runningPromiseIds = new Set<string>();
  const promiseKeyOfAgent = (p: PromiseEntry) => promiseKeyOf(p.proposalId, p.revision);
  /** The agent belongs to something recorded: a promise, a unit in a lane's plan, or a work item that is neither finished nor retired. */
  const recordedFor = (m: Member & { lane: string }): boolean => {
    if (workKeyOfAgent.has(m.agent.id) || promiseOfAgent(m) || /^(?:work|unit|promise):/.test(targetOf(m))) return true;
    const l = labelsOf(m.agent);
    const names = [l.unit, l["vs.work-id"], wtOf(m)?.unit].map(v => low(clean(v))).filter(Boolean);
    return names.some(n => units.has(n)) || work.some(w => !isLandedWork(w) && !w.retired
      && (names.includes(low(w.workId)) || (w.dispatch?.attempts ?? []).some(x => x?.agentId === m.agent.id)));
  };
  const leftovers: (Member & { lane: string })[] = [];
  for (const m of workers) {
    const st = stateOf(m);
    if (st.state === "errored" && longDead(m) && !recordedFor(m)) { leftovers.push(m); continue; }
    if (st.state === "idle") {
      // An idle worker is not news, unless it carries vs.promise-ref for a non-landed promise (and no work item names it).
      if (!workKeyOfAgent.get(m.agent.id)) {
        const p = promiseOfAgent(m);
        if (p && p.state !== "landed") idlePromiseWorkers.push({ m, p });
      }
      continue;
    }
    const key = targetOf(m);
    const a = accs.get(key) ?? acc(key, m.lane);
    // A freshly created unit/wt/lane row gets its lane; a joined row keeps the first lane plus this one.
    if (m.lane) acc(a.key, m.lane);
    const p = !workKeyOfAgent.get(m.agent.id) ? promiseOfAgent(m) : undefined;
    if (p) {
      const pid = low(clean(p.proposalId));
      const pRev = parseRev(p.revision);
      coveredPromiseIds.add(`promise:${promiseGroupKey(pid, pRev)}`);
      if (isCurrentPromiseRev(pid, pRev)) coveredPromiseIds.add(`promise:${pid}`);
      if (st.state === "running") runningPromiseIds.add(pid);
      if (a.key === promiseKeyOfAgent(p)) seedPromise(a, p);
    }
    absorb(a, m, st);
  }
  for (const m of chat) {
    const st = stateOf(m);
    if (st.state === "idle") continue;
    const inLane = [...accs.values()].filter(a => a.laneIds.some(l => sameStr(l, m.lane)));
    if (inLane.length) {
      const best = [...inLane].sort((x, y) => Math.min(...x.states.map(s => STATE_RANK[s.state])) - Math.min(...y.states.map(s => STATE_RANK[s.state])))[0];
      absorb(best, m, st);
    } else if (st.state !== "running") {
      // A lead or Buddy alone is not a feature; only its question or its error is news.
      absorb(acc(`lane:${low(m.lane)}`, m.lane), m, st);
    }
  }
  // Leftover crashed agents come after the chat loop, so a running lead never revives one. They join the row they name; a row made only of
  // them is kept just long enough to see whether its work landed (step 3).
  const leftoverKeys = new Set<string>();
  for (const m of leftovers) {
    const key = targetOf(m);
    if (key.startsWith("lane:")) continue; // Names no work at all.
    if (!accs.get(key)?.states.length) leftoverKeys.add(key);
    absorb(accs.get(key) ?? acc(key, m.lane), m, stateOf(m));
  }
  // Idle live workers linked to a non-landed promise join its row (or create an honest idle/quiet one, never falling back to "not started").
  // Done after the chat loop so an unrelated running lead/buddy in the same lane does not turn an idle promise row into "running".
  const IDLE_PROMISE_REASON = "No running agent confirmed";
  const idleCreatedKeys = new Set<string>();
  for (const { m, p } of idlePromiseWorkers) {
    const key = promiseKeyOf(p.proposalId, p.revision);
    const existed = accs.has(key);
    const a = accs.get(key) ?? acc(key, m.lane);
    if (!existed) { idleCreatedKeys.add(a.key); a.reason = IDLE_PROMISE_REASON; }
    if (m.lane) acc(a.key, m.lane);
    seedPromise(a, p);
    absorb(a, m, { state: "idle" });
  }
  // Closed/archived workers linked to a non-landed promise with no work row and no live worker still keep the row honestly idle/quiet.
  for (const m of closedWorkers) {
    if (workKeyOfAgent.get(m.agent.id)) continue;
    const p = promiseOfAgent(m);
    if (!p || p.state === "landed") continue;
    const key = promiseKeyOf(p.proposalId, p.revision);
    if (accs.has(key) && !idleCreatedKeys.has(key)) continue;
    const a = accs.get(key) ?? acc(key, m.lane);
    if (!idleCreatedKeys.has(a.key)) { idleCreatedKeys.add(a.key); a.reason = IDLE_PROMISE_REASON; }
    if (m.lane) acc(a.key, m.lane);
    seedPromise(a, p);
    absorb(a, m, { state: "idle" });
  }

  // 3. Finish rows.
  const rows: (FeatureRow & { _lane: string })[] = [];
  for (const a of accs.values()) {
    const best = [...a.states].sort((x, y) => STATE_RANK[x.state] - STATE_RANK[y.state])[0];
    if (!best) continue;
    const state = best.state;
    const pick = RANKS.flatMap(r => a.cands.filter(c => c.rank === r && !banned(c.text)))[0];
    const lane = a.laneIds[0] ?? "";
    // Only the owner-routed error is the owner's to dismiss; a mixed row dismisses only when it is itself errored.
    // Every owner-dismissable agent error stays on the row, even when another agent keeps it running (Desk174 M1/M2).
    const errors = a.states.flatMap(s => s.dismiss ? [s.dismiss] : []).filter((e, i, all) => all.findIndex(x => x.id === e.id) === i);
    const onlyErrors = errors.length > 0 && a.states.every(s => !!s.dismiss);
    const first = errors[0];
    const dismiss = state === "errored" && first ? { id: first.id, reason: first.reason } : null;
    const chatOnly = a.agentIds.length > 0 && a.agentIds.every(id => { const m = rosterById.get(id); return !!m && m.kind !== "worker"; });
    const finalName = pick?.text || laneTitle(lane)
      || (chatOnly && state === "needs-owner" ? "Question for you" : chatOnly && state === "errored" ? "Coordinator stopped on an error" : "Unnamed work");
    const actionableItems = state === "needs-owner" ? [...a.actionableItems] : [];
    const actionableWorkId = state === "needs-owner" && actionableItems.length === 1 && actionableItems[0].kind === "held-work"
      ? actionableItems[0].id
      : null;
    const resolvedAsk: FeatureRow["ask"] = state !== "needs-owner"
      ? null
      : actionableItems.length > 1
        ? { id: null, text: a.ask?.text ?? actionableItems[0].text }
        : actionableItems.length === 1
          ? { id: actionableItems[0].kind === "ask-agent" ? actionableItems[0].id : null, text: actionableItems[0].text }
          : a.ask;
    rows.push({
      key: a.key, name: finalName,
      ...(pick?.full && pick.full !== finalName ? { fullName: pick.full } : {}),
      nameSource: pick ? SOURCE_OF[pick.rank] : "lane", state,
      next: nextLine(a.rawNext, finalName), reason: state === "needs-owner" || state === "errored" || state === "idle" ? a.reason : null,
      reasonCode: state === "needs-owner" || state === "errored" ? a.reasonCode : null,
      ask: resolvedAsk, tool: state === "running" ? a.tool : null,
      agentIds: a.agentIds, laneIds: a.laneIds, dismissAgent: dismiss, errors, onlyErrors, stopped: state === "errored" && a.states.filter(x => x.state === "errored").every(x => x.stopped === true),
      ...(state === "idle" && a.states.some(x => x.state === "idle" && x.hold === true) ? { hold: true as const } : {}),
      ...(a.workIds.length ? { workIds: [...a.workIds] } : {}),
      ...(a.promiseIds.length ? { promiseIds: [...a.promiseIds] } : {}),
      ...(a.promiseGroups.length ? { promiseGroups: [...a.promiseGroups] } : {}),
      ...(actionableItems.length ? { actionableItems } : {}),
      ...(state === "needs-owner" ? { actionableWorkId } : {}),
      _lane: lane,
      hasOneTapAction: errors.length > 0, id: a.key,
    } as FeatureRow & { _lane: string });
  }
  // An old recorded promise-authorization refusal (PROMISE_UNAUTHORIZED / PROMISE_STALE) is suppressed ONLY when a recorded
  // successor supersedes that exact work id or promise revision — never by matching titles or unverified revisions.
  const PROMISE_REFUSAL_CODES = new Set(["PROMISE_UNAUTHORIZED", "PROMISE_STALE"]);
  const runningWorkList: WorkMeta[] = [];
  const runningWorkIdSet = new Set<string>();
  const runningByPromise = new Map<string, { work: WorkMeta[]; hasRunningPromiseRow: boolean }>();
  const promiseEntryFor = (pid: string) => {
    let entry = runningByPromise.get(pid);
    if (!entry) { entry = { work: [], hasRunningPromiseRow: false }; runningByPromise.set(pid, entry); }
    return entry;
  };
  for (const r of rows) {
    if (r.state !== "running") continue;
    const wids = r.workIds ?? (r.key.startsWith("work:") ? [r.key.slice(5)] : []);
    for (const wid of wids) {
      runningWorkIdSet.add(low(wid));
      const w2 = workById.get(wid) as WorkMeta | undefined;
      if (!w2) continue;
      runningWorkList.push(w2);
      for (const pid of workPromiseIds(w2)) promiseEntryFor(pid).work.push(w2);
    }
    if (r.key.startsWith("promise:")) {
      const pid = low(r.key.slice(8));
      runningPromiseIds.add(pid);
      promiseEntryFor(pid).hasRunningPromiseRow = true;
    }
    for (const pid of r.promiseIds ?? []) {
      runningPromiseIds.add(pid);
      const entry = promiseEntryFor(pid);
      if (r.key.startsWith("promise:")) entry.hasRunningPromiseRow = true;
    }
  }
  const openRows = rows.filter(r => {
    if (!r.stopped || r.state !== "errored" || !r.reasonCode || !PROMISE_REFUSAL_CODES.has(r.reasonCode)) return true;
    if (!r.key.startsWith("work:")) return true;
    const wRec = workById.get(r.key.slice(5)) as WorkMeta | undefined;
    if (!wRec) return true;
    // Direct work-id supersession.
    const supBy = low(clean(wRec.supersededBy));
    if (supBy && runningWorkIdSet.has(supBy)) return false;
    if (runningWorkList.some(w2 => sameStr(w2.supersedes, wRec.workId))) return false;
    // Promise-ref + revision / authorization supersession (never title matching).
    const wRef = low(clean(wRec.promiseRef).replace(/^proposal:/i, ""));
    if (!wRef) return true;
    const succ = runningByPromise.get(wRef);
    if (!succ) return true;
    const p = promiseById.get(wRef);
    const pRev = parseRev(p?.revision);
    const oldRev = parseRev(wRec.authRevision) ?? parseRev(wRec.staleAuthRevision) ?? parseRev(wRec.supersession?.revision);
    if (oldRev !== null) {
      if (succ.work.some(w2 => { const nr = parseRev(w2.authRevision); return nr !== null && nr > oldRev; })) return false;
      if (succ.hasRunningPromiseRow && pRev !== null && pRev > oldRev) return false;
      return true;
    }
    // No revision recorded on the refusal: require explicit supersession (checked above)
    // or evidence that the running successor's authorization came after the refusal.
    const retTs = Date.parse(clean(wRec.retired?.ts));
    const authTs = Date.parse(clean(p?.authorizedAt));
    if (Number.isFinite(retTs) && Number.isFinite(authTs) && authTs > retTs) {
      const pWorkIds = new Set((p?.workIds ?? []).map(id => low(clean(id))).filter(Boolean));
      const authMatchesRunningWork = succ.work.some(w2 => {
        if (pWorkIds.has(low(w2.workId))) return true;
        const nr = parseRev(w2.authRevision);
        return (nr !== null && pRev !== null && nr === pRev) || (nr === null && pRev === null);
      });
      if (succ.hasRunningPromiseRow || authMatchesRunningWork) return false;
    }
    return true;
  });

  // Pre-index historyUnits and roster once so landing checks are O(1) lookups instead of repeated full scans.
  const historyUnits = (Array.isArray(history?.units) ? history.units : []).filter(Boolean);
  const everyone = [...new Map([...(view?.lanes ?? []).flatMap(l => l.members), ...(view?.members ?? [])].map(m => [m.agent.id, m])).values()];
  type Landing = { at: number; sha: string };
  type HistMeta = {
    raw: (typeof historyUnits)[number];
    unit: string;
    workId: string;
    promiseId: string;
    rev: number | null;
    sha: string;
    feat: string;
    featNameKey: string;
    agentId: string;
    runId: string;
    attemptId: string;
  };
  const pushMap = <K, V>(map: Map<K, V[]>, key: K, val: V) => {
    let arr = map.get(key);
    if (!arr) map.set(key, (arr = []));
    arr.push(val);
  };
  const histByUnit = new Map<string, HistMeta[]>();
  const histByWorkId = new Map<string, HistMeta[]>();
  const histByRunOrAgent = new Map<string, HistMeta[]>();
  const histByPromiseId = new Map<string, HistMeta[]>();
  const histByShaExact = new Map<string, HistMeta[]>();
  const histBySha7 = new Map<string, HistMeta[]>();
  const histByFeat = new Map<string, HistMeta[]>();
  const histByFeatTitle = new Map<string, HistMeta[]>();
  const histByFeatNameKey = new Map<string, HistMeta[]>();
  const histMeta: HistMeta[] = historyUnits.map(raw => {
    const unit = low(clean(raw.unit));
    const workId = low(clean(raw.workId));
    const promiseId = low(clean(raw.promiseId));
    const rev = parseRev(raw.revision);
    const sha = low(clean(raw.landedSha));
    const feat = featureKeyOf(raw.feature);
    const featNameKey = titleKey(featureName(raw.feature));
    const agentId = low(clean(raw.agentId));
    const runId = low(clean(raw.runId));
    const attemptId = low(clean(raw.attemptId));
    const m: HistMeta = { raw, unit, workId, promiseId, rev, sha, feat, featNameKey, agentId, runId, attemptId };
    pushMap(histByUnit, unit, m);
    if (workId) pushMap(histByWorkId, workId, m);
    pushMap(histByPromiseId, promiseId, m);
    if (sha) {
      pushMap(histByShaExact, sha, m);
      if (isHexSha(sha)) pushMap(histBySha7, sha.slice(0, 7), m);
    }
    if (feat) {
      pushMap(histByFeat, feat, m);
      const tk = titleKey(clean(raw.feature));
      if (tk) pushMap(histByFeatTitle, tk, m);
      const ftk = titleKey(feat);
      if (ftk && ftk !== tk) pushMap(histByFeatTitle, ftk, m);
    }
    if (featNameKey) pushMap(histByFeatNameKey, featNameKey, m);
    if (agentId) pushMap(histByRunOrAgent, agentId, m);
    if (runId) pushMap(histByRunOrAgent, runId, m);
    if (attemptId) pushMap(histByRunOrAgent, attemptId, m);
    return m;
  });
  const unitOf = (u: (typeof historyUnits)[number]) => low(clean(u.unit));
  const featureOfUnit = (u: (typeof historyUnits)[number]) => featureKeyOf(u.feature);
  const everyoneByUnit = new Map<string, typeof everyone>();
  const everyoneNoWtByAgent = new Map<string, typeof everyone>();
  for (const m of everyone) {
    const wt = wtOf(m);
    if (wt?.unit) pushMap(everyoneByUnit, wt.unit, m);
    else pushMap(everyoneNoWtByAgent, low(m.agent.id), m);
  }
  /** The unit's newest landing, or null when there is none or anything happened in the unit after it. With `workIds`, records and agents
   *  of other work in a reused worktree are left out: their merge and their activity say nothing about this work. */
  const landingOfUnit = (unit: string, workIds?: ReadonlySet<string>, sameInstantOk = false): Landing | null => {
    if (units.has(unit)) return null; // Still listed as open or blocked in its lane's plan.
    const mine = (k: string) => !workIds?.size || !k || workIds.has(k);
    const recs = (histByUnit.get(unit) ?? []).filter(u => mine(u.workId));
    let hit: (typeof historyUnits)[number] | null = null;
    for (const u of recs) {
      if (Number.isFinite(u.raw.landedAt) && u.raw.landedAt! <= now && (!hit || u.raw.landedAt! > hit.landedAt!)) hit = u.raw;
    }
    if (!hit || recs.some(u => typeof u.raw.builtAt === "number" && u.raw.builtAt > hit!.landedAt!)) return null;
    const hitAt = hit.landedAt!;
    for (const u of recs) {
      if (typeof u.raw.writerStartAt === "number" && !(u.raw.writerStartAt < hitAt || (sameInstantOk && u.raw.writerStartAt === hitAt))) return null;
      if (typeof u.raw.lastEventAt === "number" && !(u.raw.lastEventAt < hitAt || (sameInstantOk && u.raw.lastEventAt === hitAt))) return null;
    }
    for (const m of everyoneByUnit.get(unit) ?? []) {
      if (!mine(low(clean(labelsOf(m.agent)["vs.work-id"])))) continue;
      for (const t of signsOf(m)) {
        if (!(t < hitAt || (sameInstantOk && t === hitAt))) return null;
      }
    }
    return { at: hitAt, sha: low(clean(hit.landedSha)) };
  };
  /** A review or check copy with nothing to land, whose agent has stopped: it holds no feature open. */
  const holdsNothing = (unit: string): boolean => {
    const recs = histByUnit.get(unit) ?? [];
    if (units.has(unit) || !recs.length || !recs.every(u => u.raw.nothingToLand === true)) return false;
    for (const m of everyoneByUnit.get(unit) ?? []) {
      if (m.kind === "worker" && (m.agent.status === "running" || m.agent.status === "initializing")) return false;
    }
    return true;
  };
  /** One landing per unit of the work item (named by work id, or by the attempt that ran it), or null when any is missing. */
  const landingsOfWork = (w: SchedulerWork): Landing[] | null => {
    const id = low(w.workId);
    const runs = new Set<string>();
    for (const r of [w, ...(w.dispatch?.attempts ?? [])] as { agentId?: unknown; runId?: unknown; attemptId?: unknown; id?: unknown }[]) {
      for (const v of [r?.agentId, r?.runId, r?.attemptId, r?.id]) if (clean(v)) runs.add(low(clean(v)));
    }
    const cands = new Set<HistMeta>();
    for (const m of histByWorkId.get(id) ?? []) cands.add(m);
    for (const m of histByUnit.get(id) ?? []) if (!m.workId) cands.add(m);
    for (const r of runs) for (const m of histByRunOrAgent.get(r) ?? []) if (!m.workId) cands.add(m);
    const names = new Set<string>();
    for (const m of cands) {
      if (!holdsNothing(m.unit)) names.add(m.unit);
    }
    const idSet = new Set([id]);
    const landings = [...names].map(unit => landingOfUnit(unit, idSet));
    if (!landings.length || !landings.every((l): l is Landing => l !== null)) return null;
    // The record and any attempt outside a worktree belong to no single unit: they only have to be older than the last landing.
    const newest = Math.max(...landings.map(l => l.at));
    const signs = [w.updatedAt, w.retired?.ts, w.heldAt, w.parkedAt, w.resumedAt, w.publish?.startedAt, w.publish?.finishedAt,
      ...(w.checkpoints ?? []).map(c => c?.ts), ...(w.dispatch?.attempts ?? []).map(a => a?.ts)].map(ms).filter(Number.isFinite);
    const loose: number[] = [];
    for (const r of runs) for (const m of everyoneNoWtByAgent.get(r) ?? []) loose.push(...signsOf(m));
    return [...signs, ...loose].every(t => t < newest) ? landings : null;
  };
  const landingOfRow = (r: FeatureRow): LandedRow | null => {
    if (!historyUnits.length || (r.state !== "errored" && r.state !== "idle")) return null;
    // A promise says itself when it has landed; one merge does not finish it. Once it has, its own units count like any other.
    const refs = [...(r.promiseGroups ?? []), ...(r.promiseIds ?? []).filter(id => !r.promiseGroups?.some(g => g.startsWith(`${id}@`)))];
    if (!refs.length && r.key.startsWith("promise:")) return null;
    const rowPromises: PromiseEntry[] = [];
    for (const ref of refs) {
      const p = /@\d+$/.test(ref) ? promiseByIdRev.get(ref) : promiseById.get(ref.replace(/@\?$/, ""));
      if (!p || p.state !== "landed") return null;
      rowPromises.push(p);
    }
    const feat = r.key.startsWith("feat:") ? r.key.slice(5) : "";
    const onRow = new Set(r.agentIds);
    const named = everyone.filter(m => onRow.has(m.agent.id) || (!!feat && m.kind === "worker" && featureOf(m) === feat));
    const rowUnits = new Set<string>();
    const wtKey = /^wt:([^/]+)\/(.+)$/.exec(r.key);
    if (wtKey && sameStr(wtKey[1], projectId)) rowUnits.add(low(wtKey[2]));
    if (r.key.startsWith("unit:")) rowUnits.add(low(r.key.slice(5)));
    const promiseWorkIds = new Set(rowPromises.flatMap(p => p.workIds ?? []).map(id => low(clean(id))));
    const rowWorks = work.filter(w => r.workIds?.includes(w.workId) || (promiseWorkIds.has(low(w.workId)) && !isLandedWork(w) && !isClosedWork(w)));
    const attemptIds = new Set(rowWorks.flatMap(w => (w.dispatch?.attempts ?? []).map(a => clean(a?.agentId))));
    const loose: number[] = [];
    for (const m of named) {
      const wt = wtOf(m);
      if (wt) rowUnits.add(wt.unit);
      else if (rowPromises.length) loose.push(...signsOf(m));
      else if (!attemptIds.has(m.agent.id)) return null; // Work outside a recorded unit: cannot tell.
    }
    if (feat) {
      for (const u of histByFeat.get(feat) ?? []) rowUnits.add(u.unit);
      const featTk = titleKey(feat);
      if (featTk) for (const u of histByFeatTitle.get(featTk) ?? []) rowUnits.add(u.unit);
    }
    // The merge time comes from history: a promise's own landedAt is stamped late, so a promise history knows nothing about stays open.
    for (const p of rowPromises) {
      const id = low(clean(p.proposalId)), rev = parseRev(p.revision), sha = low(clean(p.landedSha));
      const ownUnits = new Set<string>();
      if (sha) {
        for (const u of histByShaExact.get(sha) ?? []) ownUnits.add(u.unit);
        if (isHexSha(sha)) {
          for (const u of histBySha7.get(sha.slice(0, 7)) ?? []) {
            if (u.sha && shasMatch(sha, u.sha)) ownUnits.add(u.unit);
          }
        }
      }
      const multi = hasMultipleRevs(id);
      for (const u of histByPromiseId.get(id) ?? []) {
        if (multi ? u.rev === rev : u.rev === null || rev === null || u.rev === rev) ownUnits.add(u.unit);
      }
      if (!ownUnits.size) return null;
      for (const u of ownUnits) rowUnits.add(u);
    }
    if (!rowUnits.size && !rowWorks.length) return null;
    const rowWorkIds = new Set(rowWorks.map(w => low(w.workId)));
    const landings: Landing[] = [];
    for (const found of [...[...rowUnits].filter(unit => !holdsNothing(unit)).map(unit => [landingOfUnit(unit, rowWorkIds)]), ...rowWorks.map(landingsOfWork)]) {
      for (const l of found ?? [null]) { if (!l) return null; landings.push(l); }
    }
    if (!landings.length) return null;
    const landedAt = Math.max(...landings.map(l => l.at));
    if (!loose.every(t => t < landedAt)) return null;
    return {
      row: r, landedAt, shas: landings.map(l => l.sha).filter(Boolean), ...(landings.some(l => !l.sha) ? { shasPartial: true } : {}),
      units: [...rowUnits, ...rowWorkIds],
    };
  };
  const landedRows = openRows.map(landingOfRow).filter((l): l is LandedRow => l !== null);
  const landedKeys = new Set(landedRows.map(l => l.row.key));
  /** Any landing recorded for a worktree on the row, or for the feature the row or its worktrees belong to. */
  const hasLanding = (r: FeatureRow): boolean => {
    const own = new Set(r.agentIds.map(id => { const m = rosterById.get(id); return m ? wtOf(m)?.unit ?? "" : ""; }).filter(Boolean));
    for (const unit of own) {
      for (const u of histByUnit.get(unit) ?? []) {
        if (typeof u.raw.landedAt === "number" && u.raw.landedAt <= now) return true;
      }
    }
    const feats = new Set<string>();
    if (r.key.startsWith("feat:")) {
      const tk = titleKey(r.key.slice(5));
      if (tk) feats.add(tk);
    }
    for (const unit of own) {
      for (const u of histByUnit.get(unit) ?? []) {
        const tk = titleKey(featureOfUnit(u.raw));
        if (tk) feats.add(tk);
      }
    }
    for (const f of feats) {
      for (const u of histByFeatTitle.get(f) ?? []) {
        if (typeof u.raw.landedAt === "number" && u.raw.landedAt <= now) return true;
      }
    }
    return false;
  };
  // A row made only of agents that crashed long ago leaves the page, unless its work landed, in whole (a finished row) or in part.
  const activeRows = openRows.filter(r => !leftoverKeys.has(r.key) || landedKeys.has(r.key) || hasLanding(r));

  const folded = foldQuiet(activeRows.filter(r => !landedKeys.has(r.key)) as unknown as (FeatureRow & { id: string; state: WorkState; hasOneTapAction: boolean; _lane: string })[]);
  const strip = ({ _lane, id: _id, hasOneTapAction: _h, ...row }: any): FeatureRow => row;
  // Shown: needs-owner, running, errored with a dismiss. foldQuiet also shows "unknown"; this feed never produces it.
  // foldQuiet ranks errored-with-action above running; the owner's order is needs-owner, running, errored (stable inside each).
  const order3 = (r: { state: WorkState }) => (r.state === "needs-owner" ? 0 : r.state === "running" ? 1 : 2);
  const shown = folded.shown.map((r, i) => ({ r, i })).sort((a, b) => order3(a.r) - order3(b.r) || a.i - b.i).map(x => strip(x.r));
  const quiet = folded.quiet.map(strip);

  // 4. Coming: promise, work, proposal, laneNext, recorded order inside each; duplicates of the same thing removed.
  const track = cockpitTrack(status, projectId, pending);
  const recorded = [...track.slots.map(s => s.key), ...Object.entries(status?.laneNext ?? {}).flatMap(([k, list]) => (list ?? []).map(u => `next:${low(k.slice(prefix.length))}:${u?.id}`))];
  const order = new Map(recorded.map((k, i) => [k, i]));
  const rank = { promise: 0, work: 1, proposal: 2, laneNext: 3 } as const;
  const rowNames = new Set(activeRows.map(r => `${low(r._lane)}|${norm(r.name)}`));
  const featureIds = new Set([...[...accs.values()].filter(a => a.states.length > 0).flatMap(a => [...a.ids]), ...coveredPromiseIds]);
  const comingItems = board.lanes.filter(l => !l.hidden).flatMap(l => l.coming)
    .filter(i => i.source !== "work" || ["queued", "evidence-ready"].includes(workById.get(i.workId ?? "")?.state ?? ""))
    .sort((a, b) => rank[a.source as keyof typeof rank] - rank[b.source as keyof typeof rank] || (order.get(a.key) ?? 1e9) - (order.get(b.key) ?? 1e9));
  const comingOut: ComingRow[] = [];
  const approvedOut: ComingRow[] = [];
  const promiseOf = (workId: string | undefined) => {
    const id = clean(workId).replace(/^promise:/, "");
    return workId?.startsWith("promise:") ? promiseById.get(low(id)) : undefined;
  };
  const seenIds = new Set<string>();
  const seenNoId = new Set<string>();
  const laneNextLaneCounts = new Map<string, Set<string>>();
  for (const item of comingItems) {
    if (item.source !== "laneNext") continue;
    const uid = low(clean(item.key.split(":").slice(2).join(":")));
    const l = low(clean(item.lane === "_nolane" ? "" : item.lane));
    if (!uid || !l) continue;
    let set = laneNextLaneCounts.get(uid);
    if (!set) { set = new Set(); laneNextLaneCounts.set(uid, set); }
    set.add(l);
  }
  // Dead non-landed TASKS.json statuses never belong in Coming or feature map tiles.
  // ("done" stays in comingOut for groupFeatures/mapTiles and is excluded from Next/Coming in floorLogic.ts.)
  const TERMINAL_DEAD_COMING_STATES = new Set([
    "superseded",
    "cancelled",
    "canceled",
    "dropped",
    "obsolete",
    "archived",
    "completed",
  ]);
  for (const i of comingItems) {
    // Work already under way is not coming: a laneNext unit with status "running" only names a running row (via labels.unit).
    // Terminal-dead TASKS.json / coming statuses never belong in Coming.
    const comingState = low(clean(i.state));
    if (i.source === "laneNext" && comingState === "running") continue;
    if (comingState && TERMINAL_DEAD_COMING_STATES.has(comingState)) continue;
    const entry = i.source === "promise" ? promiseOf(i.workId) : undefined;
    // Promise record state: "landed" is done. Any promise whose row is already on the page (via its promise:<id> row,
    // a linked worker's vs.promise-ref, or one of its workIds) is dropped from coming/approved, whatever its recorded state.
    if (entry && entry.state === "landed") continue;
    if (entry && [`promise:${promiseGroupKey(entry.proposalId, parseRev(entry.revision))}`, ...(hasMultipleRevs(entry.proposalId) ? [] : [`promise:${low(clean(entry.proposalId))}`]), ...(entry.workIds ?? [])].some(id => featureIds.has(low(clean(id))))) continue;
    const inProgress = entry?.state === "in-progress";
    const w = i.workId ? workById.get(i.workId) : undefined;
    const laneId = i.lane === "_nolane" ? "" : i.lane;
    let text = "";
    if (i.source === "work" && w) text = featureName(w.nextAction) || promiseTitle(w) || proposalTitle(w) || featureName(units.get(low(w.workId))?.goal) || "";
    else text = featureName(i.title);
    if (!text) text = laneTitle(laneId) ? `Queued work in ${laneName.get(low(laneId))}` : "Queued work";
    const unitId = i.source === "laneNext" ? i.key.split(":").slice(2).join(":") : "";
    const crossLaneUnit = Boolean(unitId && (laneNextLaneCounts.get(low(clean(unitId)))?.size ?? 0) > 1);
    if ((!crossLaneUnit && unitId && featureIds.has(low(unitId))) || (i.workId && featureIds.has(low(i.workId)))) continue;
    // Deduplicate strictly by recorded identity so distinct promises/work/proposals/units sharing a title never vanish.
    const recIds: string[] = [];
    if (i.source === "promise" && entry) {
      const pid = low(clean(entry.proposalId));
      const pRev = parseRev(entry.revision);
      if (pid) {
        recIds.push(`promise:${promiseGroupKey(pid, pRev)}`);
        if (!hasMultipleRevs(pid) || isCurrentPromiseRev(pid, pRev)) recIds.push(`promise:${pid}`, `proposal:${pid}`);
      }
      for (const wid of entry.workIds ?? []) {
        const k = low(clean(wid));
        if (k) recIds.push(`work:${k}`);
      }
    } else if (i.source === "work" && w) {
      const wid = low(clean(w.workId));
      if (wid) recIds.push(`work:${wid}`);
      for (const g of workPromiseGroups(w)) {
        recIds.push(`promise:${g.groupKey}`);
        if (g.matchesCurrent && !hasMultipleRevs(g.pid)) recIds.push(`promise:${g.pid}`, `proposal:${g.pid}`);
      }
    } else if (i.source === "proposal") {
      const parts = i.key.split(":");
      const propId = low(clean(parts.length >= 4 ? parts.slice(3).join(":") : parts.slice(2).join(":")));
      if (propId) recIds.push(`proposal:${propId}`, `promise:${propId}`);
    } else if (i.source === "laneNext" && unitId) {
      const uid = low(clean(unitId));
      const l = low(clean(laneId));
      if (uid) {
        if (crossLaneUnit && l) recIds.push(`unit:${l}:${uid}`);
        else recIds.push(`unit:${uid}`, `work:${uid}`);
      }
    }
    if (recIds.some(id => featureIds.has(id) || seenIds.has(id))) continue;
    if (!recIds.length) {
      const dupKey = `${low(laneId)}|${norm(text)}`;
      if (rowNames.has(dupKey) || seenNoId.has(dupKey)) continue;
      seenNoId.add(dupKey);
    } else {
      for (const id of recIds) seenIds.add(id);
    }
    (entry?.state === "awaiting-start" || inProgress ? approvedOut : comingOut)
      .push({ key: i.key, name: text, source: i.source as ComingRow["source"], state: i.state ?? "", awaitingOwnerOk: i.awaitingOwnerOk === true, laneId });
  }

  // A feature with work that has not landed (committed and not in master, or a part landed and another not) keeps an idle row after its
  // agents are archived, until OPEN_ROW_MS after its last activity, unless the page already shows it.
  const partlyLanded = new Set<string>();
  if (known && historyUnits.length) {
    const since = now - OPEN_ROW_MS;
    const isBuilt = (u: (typeof historyUnits)[number]) => typeof u.builtAt === "number" && u.builtAt <= now;
    const activityOf = (u: (typeof historyUnits)[number]) => Math.max(0, ...[u.writerStartAt, u.lastEventAt, u.landedAt, u.builtAt].filter((t): t is number => typeof t === "number" && t <= now));
    // Landings the scheduler or a promise records itself are finished rows of their own.
    const doneWorkIds = new Set(work.filter(isLandedWork).map(w => low(w.workId)));
    const donePromises = projectPromises.filter(p => p.state === "landed");
    const donePromiseIds = new Set(donePromises.map(p => low(clean(p.proposalId))));
    const doneShas = new Set([...donePromises.map(p => p.landedSha), ...work.filter(w => doneWorkIds.has(low(w.workId))).map(w => w.publish?.sha)].map(v => low(clean(v))).filter(Boolean));
    const seedsByUnit = new Map<string, HistMeta[]>();
    const seeds = histMeta.filter(m => m.featNameKey && ((typeof m.raw.landedAt === "number" && m.raw.landedAt <= now) || isBuilt(m.raw)) && activityOf(m.raw) >= since
      && !doneWorkIds.has(m.workId) && !donePromiseIds.has(m.promiseId) && !(m.sha && shaSetHas(doneShas, m.sha)))
      .sort((a, b) => activityOf(b.raw) - activityOf(a.raw));
    for (const s of seeds) pushMap(seedsByUnit, s.unit, s);
    const activeOpen = activeRows.filter(r => !landedKeys.has(r.key));
    const shownNames = new Set([projectId, clean(view?.team.name), ...activeOpen.map(r => r.name), ...activeOpen.filter(r => r.key.startsWith("feat:")).map(r => r.key.slice(5))].map(titleKey));
    const donePromiseNames = new Set(donePromises.map(p => titleKey(featureName(p.title))));
    const rowUnitsShown = new Set(activeOpen.flatMap(r => [
      r.key.replace(/^(?:unit:|wt:[^/]+\/)/, ""), ...(r.workIds ?? []).map(low), ...r.agentIds.map(id => { const m = rosterById.get(id); return m ? wtOf(m)?.unit ?? "" : ""; }),
    ]));
    for (const c of [...comingOut, ...approvedOut]) if (c.source === "laneNext") rowUnitsShown.add(low(c.key.split(":").slice(2).join(":")));
    for (const seed of seeds) {
      const key = seed.featNameKey;
      if (partlyLanded.has(key)) continue;
      const names = new Set([...(seedsByUnit.get(seed.unit) ?? []).map(u => u.featNameKey), key]);
      const covered = new Set<string>();
      for (const u of histByUnit.get(seed.unit) ?? []) covered.add(u.unit);
      for (const n of names) for (const u of histByFeatNameKey.get(n) ?? []) covered.add(u.unit);
      const open = [...covered].filter(unit => !holdsNothing(unit) && !landingOfUnit(unit, undefined, true)); // No agent row is being closed here, so a tie is not activity after the landing.
      if (!open.length) continue;
      names.forEach(n => partlyLanded.add(n));
      const rowKey = `feat:${featureOfUnit(seed.raw)}`;
      const builtUnits: (typeof historyUnits)[number][] = [];
      for (const unit of open) for (const u of histByUnit.get(unit) ?? []) if (isBuilt(u.raw)) builtUnits.push(u.raw);
      const starts = builtUnits.map(u => u.writerStartAt).filter((t): t is number => typeof t === "number" && t <= now);
      const built = builtUnits.length ? { startedAt: starts.length ? Math.min(...starts) : null, lastAt: Math.max(...builtUnits.map(activityOf)) } : null;
      const onPage = quiet.find(r => r.state === "idle" && (r.key === rowKey || names.has(titleKey(r.name))));
      if (built && onPage) Object.assign(onPage, { built, reason: BUILT_REASON });
      if ([...names].some(n => shownNames.has(n) || (!built && donePromiseNames.has(n))) || landedKeys.has(rowKey) || open.every(unit => rowUnitsShown.has(unit))) continue;
      const seedName = featureName(seed.raw.feature);
      const seedFull = featureFullName(seed.raw.feature);
      quiet.push({
        key: rowKey, name: seedName,
        ...(seedFull && seedFull !== seedName ? { fullName: seedFull } : {}),
        nameSource: "job", state: "idle", next: null, reason: built ? BUILT_REASON : IDLE_PROMISE_REASON, reasonCode: null, ask: null, tool: null,
        agentIds: [], laneIds: [], dismissAgent: null, errors: [], onlyErrors: false, stopped: false, ...(built ? { built } : {}),
      });
    }
  }

  // The scheduler has never recorded a row as done, and the client holds no other finished-work record (laneNext lists open units only,
  // promises are awaiting-start or in-progress). Zero landed rows is therefore "unknown", not "nothing shipped".
  // Deduplicate landed work rows and landed promises by recorded work id and merge SHA.
  const landedIds = new Set<string>();
  const landedShas = new Set<string>();
  let landed = 0;
  for (const l of board.lanes.filter(l => !l.hidden)) {
    for (const f of l.recentlyFinished) {
      const id = low(clean(f.workId));
      const w = workById.get(f.workId);
      const sha = low(clean(w?.publish?.sha));
      if ((id && landedIds.has(id)) || (sha && landedShas.has(sha))) continue;
      if (id) landedIds.add(id);
      if (sha) landedShas.add(sha);
      landed++;
    }
  }
  for (const x of work) {
    if (!isLandedWork(x)) continue;
    const id = low(clean(x.workId));
    if (id) landedIds.add(id);
    const sha = low(clean(x.publish?.sha));
    if (sha) landedShas.add(sha);
  }
  let landedPromises = 0;
  const seenLandedPromiseKeys = new Set<string>();
  for (const e of projectPromises) {
    if (e.state !== "landed") continue;
    const pid = low(clean(e.proposalId));
    const pRev = parseRev(e.revision);
    const pKey = hasMultipleRevs(pid) && pRev !== null ? `promise:${pid}@${pRev}` : `promise:${pid}`;
    if (pid && seenLandedPromiseKeys.has(pKey)) continue;
    const sha = low(clean(e.landedSha));
    const dupWork = (e.workIds ?? []).some(id => landedIds.has(low(clean(id))));
    const dupSha = !!sha && landedShas.has(sha);
    if (dupWork || dupSha) continue;
    if (pid) seenLandedPromiseKeys.add(pKey);
    if (sha) landedShas.add(sha);
    landedPromises++;
  }
  const visibleBoardLanes = board.lanes.filter(l => !l.hidden);
  const waitingTotal = visibleBoardLanes.reduce((sum, l) => sum + (l.waitingCount ?? 0), 0);
  const waitingOverflow = visibleBoardLanes
    .filter(l => (l.holdsMore ?? 0) > 0)
    .map(l => ({ laneId: l.laneId, name: l.name, count: l.holdsMore! }));
  const done = landed + landedPromises > 0 ? landed + landedPromises : null;
  const counts = known
    ? { now: shown.filter(r => r.state === "running").length, needsYou: shown.filter(r => r.state === "needs-owner").length, coming: comingOut.length, done }
    : { now: null, needsYou: null, coming: null, done: null };
  return {
    known, shown, quiet, coming: known ? comingOut : [], approved: known ? approvedOut : [], counts, doneWindow: DONE_WINDOW,
    ...(waitingTotal > 0 ? { waitingTotal } : {}),
    ...(waitingOverflow.length ? { waitingOverflow, laneBlockedCap: LANE_BLOCKED_CAP } : {}),
    ...(known && landedRows.length ? { landed: landedRows } : {}),
    ...(partlyLanded.size ? { partlyLanded: [...partlyLanded] } : {}),
  };
}
