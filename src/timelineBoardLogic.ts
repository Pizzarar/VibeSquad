// Timeline board data model (idea-3147): a project's real work sorted into Active / Blocked / Coming per lane.
// Pure. No UI, no fetch. Same inputs as buildTimelineModel (scheduler status, TeamView roster, pending proposals);
// status.promises and status.laneNext are optional and the model works without them.
import { cockpitTrack, LANE_BLOCKED_CAP, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic.ts";
export { LANE_BLOCKED_CAP };
import type { WaitingRow } from "./proposalsWaiting.ts";
import { countsAsNeedsYou, isHiddenLane, type LaneDef, type Member, type TeamView } from "./teams.ts";

export type BoardBucket = "active" | "blocked" | "coming";
/** building / review are workers; lead and buddy are chat agents and must not be shown as "building". */
export type BoardRole = "building" | "review" | "lead" | "buddy";
export type BoardSource = "agent" | "work" | "promise" | "proposal" | "laneNext" | "laneBlocked";
export type BoardWaitsOn = "owner" | "other";
export const NO_REASON_RECORDED = "No reason recorded";
/** Group for work whose lane is empty, so totals do not understate real work. */
export const NO_LANE_ID = "_nolane";

export type BoardItem = {
  key: string;
  bucket: BoardBucket;
  source: BoardSource;
  lane: string;
  title: string;
  role?: BoardRole;
  agentId?: string;
  /** When the agent's current turn started, only when the roster has it. */
  startedAt?: string;
  /** When the server dispatched the open attempt (dispatch attempt ts). Not a turn start; absent when the feed has no ts. */
  dispatchedAt?: string;
  /** Roster agent creation time. Not a "running for" time: never show it as one. */
  createdAt?: string;
  workId?: string;
  /** Raw scheduler state, or the lane unit status. */
  state?: string;
  /** Blocked only: plain-language reason and whether it was actually recorded (false = the placeholder). */
  reason?: string;
  /** Blocked only: the machine reason code (e.g. PROMISE_UNAUTHORIZED) when the scheduler recorded one (idea-3420). */
  reasonCode?: string;
  /** Blocked work only: the unit stopped with a needs-owner record but is not held, so there is nothing to answer (waitsOn stays "other"). */
  stopped?: true;
  /** Blocked lane unit only: a planned hold (no recorded error reason and not needsOwner), shown as waiting rather than errored. */
  hold?: true;
  /** Hold unit only: the feature title recorded in TASKS.json (never raw goal text). */
  feature?: string;
  /** Hold unit only: full goal text, shown only inside opened details. */
  fullGoal?: string;
  /** Blocked only: the original text when `reason` is a plain-language summary of a raw error. */
  rawReason?: string;
  reasonRecorded?: boolean;
  waitsOn?: BoardWaitsOn;
  /** A further work row naming an agent another row already counts: shown, never counted again. */
  sameAgentRow?: boolean;
  /** Active scheduler work only: true when the roster does not confirm anyone running on it (open dispatch attempt alone is not proof). */
  noConfirmedAgent?: boolean;
  /** Coming only: a proposal waiting for the owner's OK. */
  awaitingOwnerOk?: boolean;
  /** Coming promise only: slot label such as "Part landed" (idea-3657). */
  label?: string;
};
export type BoardFinished = { workId: string; title: string; lane: string; finishedAt: string | null };
export type BoardLane = {
  laneId: string;
  name: string;
  /** False for a lane that has work but is not in the roster (or is hidden/removed there). */
  inRoster: boolean;
  /** The lane is hidden or removed in the roster: only its blocked work, owner asks and active scheduler work show. */
  hidden: boolean;
  active: BoardItem[];
  blocked: BoardItem[];
  coming: BoardItem[];
  recentlyFinished: BoardFinished[];
  /** Blocked units the feed counted (laneBlockedTotal) but did not list because its list is capped. */
  blockedMore: number;
  /** Overflow planned holds past the 10-item cap when the server sorted real blocked units ahead of holds. */
  holdsMore?: number;
  /** Total planned holds waiting in this lane (listed holds + holdsMore), matching laneBlockedTotal. */
  waitingCount: number;
  /** All active, real-blocked and coming lists empty (a hold-only lane stays quiet in the idle fold). */
  quiet: boolean;
};
export type BoardTotals = { active: number; blocked: number; coming: number };
/**
 * Running roster agents, counted once each by roster id for the whole project (hidden lanes included).
 * total = building + review + working; visibleLanes / hiddenLanes = agents whose lane is visible / hidden (an agent with no lane counts as visible); they add up to total.
 */
export type BoardAgents = { total: number; building: number; review: number; working: number; visibleLanes: number; hiddenLanes: number };
export type TimelineBoard = { lanes: BoardLane[]; totals: BoardTotals; agents: BoardAgents; agentRoles: Record<string, BoardRole>; /** Real non-hold blockers dropped because their lane is hidden. */ hiddenBlocked?: number };

const same = (a?: string | null, b?: string | null) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const clean = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const needsOwnerItem = (i: BoardItem) => i.waitsOn === "owner" || i.awaitingOwnerOk === true;
const isLive = (m: Member) => m.kind !== "old-lead" && !m.agent.archivedAt && !m.agent.archived && m.agent.status !== "closed";

function roleOf(m: Member): BoardRole {
  if (m.kind === "lead") return "lead";
  if (m.kind === "brainstorm") return "buddy";
  return m.agentType === "review" ? "review" : "building";
}
function jobName(m: Member): string {
  const l = (m.agent.labels ?? {}) as Record<string, string>;
  return clean(l.job) || clean(l.unit) || clean(l.task) || clean(m.agent.title) || m.agent.id;
}
/** Raw provider or transport errors: URLs, JSON bodies, status codes. They are not a reason a person can act on. */
const RAW_ERROR = /https?:\/\/|[{[]\s*"|\b(?:ECONN\w+|ETIMEDOUT|ENOTFOUND)\b|\b(?:status|error|http|code)\W{0,3}[45]\d\d\b|\b[45]\d\d\s+(?:error|bad|internal|too many|service|overloaded)|overloaded_error|rate_limit|invalid_request|api[_ ]error/i;
export const PROVIDER_ERROR_TEXT = "The model provider returned an error";
const reasonOf = (raw: unknown) => {
  const text = clean(raw);
  if (!text) return { reason: NO_REASON_RECORDED, reasonRecorded: false };
  return RAW_ERROR.test(text) ? { reason: PROVIDER_ERROR_TEXT, reasonRecorded: true, rawReason: text } : { reason: text, reasonRecorded: true };
};

/** Bare status words the roster uses when no text was recorded: they say nothing, so the agent's last message is better. */
const GENERIC_REASON = /^(error|attention|finished|permission|failed)$/i;
export const REASON_CLIP = 110;
/** Plain fallback label for a hold unit with no recorded feature title (never raw goal text). */
export const waitingLabel = (laneName: string) => `${clean(laneName) || "Lane"} on hold`;
/** A lane unit with status=blocked and neither a recorded error reason nor needsOwner is a planned hold, not an error. */
export function isBlockedUnitHold(unit: { reason?: string | null; needsOwner?: boolean }): boolean {
  return !clean(unit.reason) && unit.needsOwner !== true;
}
/** Clip a plain reason (e.g. a hold unit's goal text) at a word boundary, keeping the full text in rawReason when clipped. */
export function clipReason(raw: string, max = REASON_CLIP): { reason: string; rawReason?: string } {
  const flat = clean(raw).replace(/\s+/g, " ");
  if (!flat) return { reason: "On hold" };
  if (flat.length <= max) return { reason: flat };
  const cut = flat.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  const clipped = `${(sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
  return { reason: clipped, rawReason: flat };
}
/**
 * Reason for a blocked agent card. A generic or missing reason falls back to the agent's last message (when the roster carries it),
 * clipped for the card; the full text goes in rawReason, which the view shows in the tooltip.
 */
function agentReason(raw: unknown, lastMessage: unknown) {
  const text = clean(raw);
  const msg = clean(lastMessage).replace(/\s+/g, " ");
  if (msg && (!text || GENERIC_REASON.test(text))) {
    return { reason: msg.length > REASON_CLIP ? `${msg.slice(0, REASON_CLIP - 1).trimEnd()}…` : msg, reasonRecorded: true, ...(msg.length > REASON_CLIP ? { rawReason: msg } : {}) };
  }
  return reasonOf(raw);
}

/** The one rule for whether a scheduler work row is held and waiting on the owner to resume it. */
export function workWaitsOnOwner(w: Pick<SchedulerWork, "state">): boolean {
  return w.state === "held";
}

/** The reason a hold or park recorded: the summary of the scheduler checkpoint written at that moment, never another one. */
export function holdReason(w: SchedulerWork, state: "held" | "parked"): string {
  const at = clean(state === "held" ? w.heldAt : w.parkedAt);
  if (!at) return "";
  const cp = (w.checkpoints ?? []).filter(c => c && c.actor === "scheduler" && c.ts === at).at(-1);
  const summary = clean(cp?.summary);
  // With no reason given the scheduler writes the bare event word.
  return summary === "hold" || summary === "park" ? "" : summary;
}

const CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const CODE_PREFIX = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?::\s*(.*))?$/s;
const CODE_EXPLAIN: Record<string, string> = {
  PROMISE_UNAUTHORIZED: "the Promise has no owner authorization yet, so the wave unit could not start",
  PROMISE_STALE: "the authorized Promise changed after it was approved; it needs a fresh OK",
  INTEGRATION_FOREIGN: "the integration branch moved outside this wave",
  STALE_BRANCH: "the unit's branch is out of date with the integration branch",
  RETRY_CAP: "it failed too many times and was parked",
  ORPHANED: "an earlier work record was left behind and was retired",
  DIRTY_CHECKOUT: "the checkout has uncommitted changes",
  NON_FF: "the branch cannot be fast-forwarded",
  RECEIPT_MISMATCH: "the build receipt does not match the branch",
  REVIEW_NOT_INDEPENDENT: "no independent reviewer was available",
  OPEN_FINDINGS: "review left open findings",
  SPAWN_UNCONFIRMED: "the worker start could not be confirmed",
};
/** idea-3420: the scheduler keeps a wave unit's reason code in work.retired.reason / work.retired.reasonCode / work.dispatch.reason, not in blockReason or a scheduler checkpoint. */
function recordedCode(w: SchedulerWork): { code: string; reasonCode?: string; waitsOwner: boolean } | null {
  const r = clean(w.retired?.reason);
  const rc = clean(w.retired?.reasonCode);
  if (r || rc) {
    const extracted = rc && CODE.test(rc) ? rc : CODE_PREFIX.exec(r)?.[1];
    return { code: r || rc, ...(extracted ? { reasonCode: extracted } : {}), waitsOwner: w.retired?.outcome === "needs-owner" };
  }
  const d = clean(w.dispatch?.reason);
  if (!d) return null;
  const extracted = CODE_PREFIX.exec(d)?.[1];
  return { code: d, ...(extracted ? { reasonCode: extracted } : {}), waitsOwner: w.dispatch?.status === "needs-owner" };
}
export function explainCode(code: string): string { return CODE_EXPLAIN[code] ?? "the scheduler recorded this code and no plain explanation is known yet"; }
/** "PROMISE_UNAUTHORIZED · the Promise has no ..." for a bare code, or with " — <free text>" for "CODE: free text"; plain free text passes through. */
export function codeReason(raw: string, explicitCode?: string | null): { reason: string; reasonCode?: string } {
  const trimmed = clean(raw);
  const m = CODE_PREFIX.exec(trimmed);
  const exp = clean(explicitCode);
  const code = m?.[1] ?? (exp && CODE.test(exp) ? exp : "");
  if (!code) return { reason: raw };
  const tail = m ? clean(m[2]) : trimmed && trimmed !== code ? trimmed : "";
  const explained = explainCode(code);
  return { reason: tail ? `${code} · ${explained} — ${tail}` : `${code} · ${explained}`, reasonCode: code };
}

/** The last dispatch attempt that has no outcome yet. */
function openAttempt(work: SchedulerWork) {
  const attempts = Array.isArray(work.dispatch?.attempts) ? work.dispatch!.attempts!.filter(Boolean) : [];
  const last = attempts.at(-1);
  return last && !last.outcome ? last : null;
}
const stamp = (w: SchedulerWork) => clean(openAttempt(w)?.ts) || undefined;

/** The agent a scheduler card names: the last dispatch attempt that has no outcome yet. */
function namedAgent(work: SchedulerWork): string | null {
  const attempts = Array.isArray(work.dispatch?.attempts) ? work.dispatch!.attempts!.filter(Boolean) : [];
  const last = attempts.at(-1);
  return last?.agentId && !last.outcome ? last.agentId : null;
}

/** The one rule for a hidden or removed lane: what keeps it on the board. Used for items and for the feed's blockedMore count. */
export function keepsHiddenLane(i: BoardItem): boolean {
  // A blocked, held or parked scheduler row is real scheduler work. A blocked agent (errored, idle, worktree removed) or a lane-unit row is not.
  return needsOwnerItem(i) || (i.bucket === "blocked" && i.source === "work") || (i.bucket === "active" && (i.source === "work" || i.source === "promise"))
    // Coming in a hidden lane: only an authorized Promise waiting to start or a genuinely queued row. evidence-ready is stopped work.
    || (i.bucket === "coming" && (i.source === "work" || i.source === "promise") && i.state === "queued");
}

export function buildTimelineBoard({ status, projectId, pending, views }: {
  status: SchedulerStatus | null;
  projectId: string;
  pending: readonly WaitingRow[];
  views: readonly TeamView[];
}): TimelineBoard {
  const view = views.find(v => same(v.team.id, projectId));
  const lanes = new Map<string, BoardLane>();
  const lane = (id: string, name?: string, inRoster = false): BoardLane => {
    const key = id.toLowerCase();
    let found = lanes.get(key);
    if (!found) {
      found = { laneId: id, name: name || id, inRoster, hidden: false, active: [], blocked: [], coming: [], recentlyFinished: [], blockedMore: 0, waitingCount: 0, quiet: true };
      lanes.set(key, found);
    }
    return found;
  };
  const rosterMembers: Member[] = [];
  // Lane visibility comes from the registry (team.lanes, then the roster row's own lane), never from which lanes the view lists:
  // a removed lane absent from view.lanes is still hidden.
  const registry = new Map<string, { name: string; hidden: boolean }>();
  const register = (def: LaneDef) => {
    const key = def.id.toLowerCase();
    if (!registry.has(key)) registry.set(key, { name: def.name || def.id, hidden: def.state === "removed" || isHiddenLane(view!.team, def) });
  };
  for (const def of view?.team.lanes ?? []) register(def);
  const laneOfMember = new Map<string, string>();
  for (const row of view?.lanes ?? []) {
    // Members in _other have no lane of their own: they go to the No lane group (lane "").
    if (row.lane.id === "_other") { for (const m of row.members) { laneOfMember.set(m.agent.id, ""); if (isLive(m)) rosterMembers.push(m); } continue; }
    register(row.lane);
    if (!registry.get(row.lane.id.toLowerCase())!.hidden) lane(row.lane.id, registry.get(row.lane.id.toLowerCase())!.name, true);
    for (const m of row.members) { laneOfMember.set(m.agent.id, row.lane.id); if (isLive(m)) rosterMembers.push(m); }
  }
  const visible = (laneId: string) => !registry.get(laneId.toLowerCase())?.hidden;

  // One item per agent that is running or needs the owner. Blocked wins over Active.
  const agentItems = new Map<string, BoardItem>();
  for (const m of rosterMembers) {
    const laneId = laneOfMember.get(m.agent.id) ?? "";
    const needs = countsAsNeedsYou(m, rosterMembers);
    const erroredLead = m.kind === "lead" && m.agent.status === "error";
    const running = m.agent.status === "running";
    if (!needs && !erroredLead && !running) continue;
    const base = { source: "agent" as const, lane: laneId, title: jobName(m), role: roleOf(m), agentId: m.agent.id,
      createdAt: clean(m.agent.createdAt) || undefined, startedAt: clean(m.agent.activeTurn?.startedAt) || undefined };
    if (needs || erroredLead) {
      const tone = m.attention?.tone;
      const reason = agentReason(m.attention?.reason ?? (erroredLead ? m.agent.lastError : ""), m.agent.lastMessage);
      // A permission or needs-you flag waits on the owner. An agent error waits on a restart, not on an answer.
      const waitsOn: BoardWaitsOn = tone === "error" || (!tone && erroredLead) ? "other" : "owner";
      agentItems.set(m.agent.id, { ...base, key: `agent:${m.agent.id}`, bucket: "blocked", ...reason, waitsOn });
    } else {
      agentItems.set(m.agent.id, { ...base, key: `agent:${m.agent.id}`, bucket: "active" });
    }
  }

  const items: BoardItem[] = [];
  const track = cockpitTrack(status, projectId, pending);
  const claimed = new Set<string>();
  const comingRank = { promise: 0, work: 1, proposal: 2, laneNext: 3 } as const;
  const coming: (BoardItem & { rank: number })[] = [];
  const workTitle = (w: SchedulerWork) => clean(w.nextAction) || clean(w.promiseRef) || w.workId;
  for (const slot of track.slots) {
    if (slot.state === "proposed") {
      coming.push({ key: slot.key, bucket: "coming", source: "proposal", lane: slot.row.laneId, title: slot.title,
        state: "proposed", awaitingOwnerOk: true, rank: comingRank.proposal });
      continue;
    }
    const w = slot.work;
    // scheduledSlot folds a parked item in a future wave into "later"; parked still belongs under Blocked, in any wave.
    const slotState = slot.state === "later" && w.state === "parked" ? "parked" : slot.state;
    const base = { lane: w.lane, title: slot.title, workId: w.workId, state: w.state };
    if (slot.state === "closed") continue;
    if (slot.state === "landed") {
      const finishedAt = clean(w.publish?.finishedAt) || clean(w.updatedAt) || null;
      lane(w.lane || NO_LANE_ID, w.lane ? undefined : "No lane", false).recentlyFinished
        .push({ workId: w.workId, title: workTitle(w), lane: w.lane || NO_LANE_ID, finishedAt });
    } else if (slot.state === "active") {
      const agent = namedAgent(w);
      const mine = agent ? agentItems.get(agent) : undefined;
      // The attempt only confirms the row while the agent still runs in that lane: a stale attempt never pulses the old lane.
      if (mine && mine.bucket === "active" && (mine.lane ?? "").toLowerCase() === (w.lane ?? "").toLowerCase()) {
        // The row stays in its scheduler lane with its scheduler identity; the confirmed roster role and times come from the agent.
        // The first row naming the agent stands for it; a further row is shown but never counts the agent again.
        const first = !claimed.has(agent!);
        claimed.add(agent!);
        items.push({ ...base, key: slot.key, bucket: "active", source: "work", role: mine.role, agentId: agent!, startedAt: mine.startedAt,
          createdAt: mine.createdAt, dispatchedAt: stamp(w), ...(first ? {} : { sameAgentRow: true }) });
      } else {
        // An open dispatch attempt never makes an agent count: no agentId here, so no pulse tally picks it up.
        // An agent that is not running (idle with a Needs-you flag stays in Blocked) does not confirm the row either.
        items.push({ ...base, key: slot.key, bucket: "active", source: "work", role: slot.label === "In review" ? "review" : "building", noConfirmedAgent: true, dispatchedAt: stamp(w) });
      }
    } else if (slotState === "blocked" || slotState === "held" || slotState === "parked") {
      // Held waits on the owner to resume. Blocked and parked wait on the scheduler or something else.
      const rec = recordedCode(w);
      const text = (slotState === "blocked" ? clean(w.blockReason) : holdReason(w, slotState) || clean(w.blockReason)) || (rec?.code ?? "");
      const parsed = reasonOf(text);
      const coded = parsed.reasonRecorded && !parsed.rawReason ? codeReason(text, rec && text === rec.code ? rec.reasonCode : undefined) : {};
      items.push({ ...base, key: slot.key, bucket: "blocked", source: "work", ...parsed, ...coded,
        // Only held work waits on the owner. A stopped row whose record says needs-owner (PROMISE_UNAUTHORIZED) has nothing to answer.
        waitsOn: workWaitsOnOwner(w) ? "owner" : "other", ...(slotState !== "held" && rec?.waitsOwner ? { stopped: true } : {}) });
    } else if (w.workId.startsWith("promise:")) {
      coming.push({ ...base, key: slot.key, bucket: "coming", source: "promise", ...(slot.label ? { label: slot.label } : {}), rank: comingRank.promise });
    } else {
      coming.push({ ...base, key: slot.key, bucket: "coming", source: "work", rank: comingRank.work });
    }
  }
  for (const item of agentItems.values()) if (!(item.agentId && claimed.has(item.agentId))) items.push(item);

  // laneNext: skip a unit that a card, promise or proposal already shows.
  const known = new Set<string>();
  for (const slot of track.slots) {
    if (slot.state === "proposed") known.add(slot.row.proposal.id.toLowerCase());
    else { known.add(slot.work.workId.toLowerCase()); if (slot.work.promiseRef) known.add(slot.work.promiseRef.toLowerCase()); }
  }
  // status.laneNext is keyed "<project>/<lane>". Only the current project's keys count; a bare lane key is ignored.
  const prefix = `${projectId.toLowerCase()}/`;
  for (const [nextKey, units] of Object.entries(status?.laneNext ?? {})) {
    if (!nextKey.toLowerCase().startsWith(prefix) || nextKey.length === prefix.length) continue;
    const laneId = nextKey.slice(prefix.length);
    for (const unit of units ?? []) {
      if (!unit?.id || known.has(unit.id.toLowerCase())) continue;
      coming.push({ key: `next:${laneId.toLowerCase()}:${unit.id}`, bucket: "coming", source: "laneNext", lane: laneId,
        title: clean(unit.goal) || unit.id, state: unit.status, rank: comingRank.laneNext });
    }
  }
  // laneBlocked: blocked units the feed lists per lane (capped, real-first). Only this project's keys, case-insensitive, no bare-lane fallback.
  const blockedListed = new Map<string, Set<string>>();
  const blockedHasHold = new Set<string>();
  const laneLabel = (laneId: string) => clean(registry.get(laneId.toLowerCase())?.name) || laneId;
  for (const [blockedKey, units] of Object.entries(status?.laneBlocked ?? {})) {
    if (!blockedKey.toLowerCase().startsWith(prefix) || blockedKey.length === prefix.length) continue;
    const laneId = blockedKey.slice(prefix.length);
    const laneLow = laneId.toLowerCase();
    let seenIds = blockedListed.get(laneLow);
    if (!seenIds) { seenIds = new Set(); blockedListed.set(laneLow, seenIds); }
    for (const unit of units ?? []) {
      if (!unit?.id) continue;
      const idLow = unit.id.toLowerCase();
      seenIds.add(idLow);
      const isHold = isBlockedUnitHold(unit);
      if (isHold) blockedHasHold.add(laneLow);
      if (known.has(idLow)) continue;
      if (isHold) {
        const feat = clean(unit.feature);
        const goal = clean(unit.goal).replace(/\s+/g, " ");
        const title = feat || waitingLabel(laneLabel(laneId));
        items.push({ key: `blocked:${laneLow}:${unit.id}`, bucket: "blocked", source: "laneBlocked", lane: laneId,
          title, ...(feat ? { feature: feat } : {}), ...(goal ? { fullGoal: goal } : {}),
          state: "waiting", hold: true, reason: title, reasonRecorded: true, waitsOn: "other" });
      } else {
        const parsed = reasonOf(unit.reason);
        const coded = parsed.reasonRecorded && !parsed.rawReason ? codeReason(clean(unit.reason)) : {};
        items.push({ key: `blocked:${laneLow}:${unit.id}`, bucket: "blocked", source: "laneBlocked", lane: laneId,
          title: clean(unit.goal) || unit.id, ...parsed, ...coded, waitsOn: unit.needsOwner ? "owner" : "other" });
      }
    }
  }
  coming.sort((a, b) => a.rank - b.rank);
  for (const { rank: _rank, ...item } of coming) items.push(item);

  // Items in a hidden or removed lane: only real owner asks and scheduler work (queued, active, blocked, held, parked) keep it on the board (the lane is tagged hidden).
  // An errored or idle agent, a stale blocked row, finished rows and roster-only running agents are dropped. Items with no lane go to a "No lane" group.
  const keepInHidden = keepsHiddenLane;
  const seen = new Set<string>();
  let hiddenBlocked = 0;
  for (const item of items) {
    if (seen.has(item.key)) continue;
    if (item.lane && !visible(item.lane) && !keepInHidden(item)) {
      if (item.bucket === "blocked" && !item.hold) hiddenBlocked += 1;
      continue;
    }
    seen.add(item.key);
    if (item.lane) lane(item.lane)[item.bucket].push(item);
    else lane(NO_LANE_ID, "No lane")[item.bucket].push({ ...item, lane: NO_LANE_ID });
  }
  for (const [id, entry] of lanes) {
    // Finished rows never show in a hidden lane, even when other work keeps the lane on the board.
    if (!visible(id)) entry.recentlyFinished = [];
    if (!visible(id) && !entry.active.length && !entry.blocked.length && !entry.coming.length) { lanes.delete(id); continue; }
    if (!visible(id)) { entry.hidden = true; entry.name = registry.get(id)?.name ?? entry.name; }
    entry.quiet = !entry.active.length && !entry.blocked.some(i => !i.hold) && !entry.coming.length && !entry.blockedMore;
    entry.recentlyFinished.sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""));
  }
  // The feed's uncapped total per lane: items it counted but did not list. Each listed unit is counted once (never twice).
  for (const [totalKey, total] of Object.entries(status?.laneBlockedTotal ?? {})) {
    if (!totalKey.toLowerCase().startsWith(prefix) || totalKey.length === prefix.length) continue;
    const id = totalKey.slice(prefix.length).toLowerCase();
    const listed = blockedListed.get(id)?.size ?? 0;
    const more = Math.max(0, Math.floor(total) - listed);
    // The feed's overflow count carries no owner ask or scheduler state: it never revives or pads a hidden lane (same rule as keepsHiddenLane).
    if (!more || !visible(id)) continue;
    const target = lanes.get(id) ?? lane(totalKey.slice(prefix.length));
    // Server orders real blocked units before planned holds before capping at 10; when a capped slice contains holds, the unlisted tail is holds.
    if (listed >= LANE_BLOCKED_CAP && blockedHasHold.has(id)) target.holdsMore = (target.holdsMore ?? 0) + more;
    else { target.blockedMore = more; target.quiet = false; }
  }
  for (const entry of lanes.values()) {
    entry.waitingCount = entry.blocked.filter(i => i.hold).length + (entry.holdsMore ?? 0);
  }
  const list = [...lanes.values()];
  // Agents: one set of distinct roster ids. A second row naming an agent, or a lead on five rows, is still one agent with its one role.
  const agentRoles: Record<string, BoardRole> = {};
  for (const item of agentItems.values()) if (item.bucket === "active" && item.agentId && item.role) agentRoles[item.agentId] = item.role;
  const roles = Object.values(agentRoles);
  const total = roles.length;
  const hiddenLanes = Object.keys(agentRoles).filter(id => { const l = agentItems.get(id)?.lane; return !!l && !visible(l); }).length;
  const agents: BoardAgents = { total, building: roles.filter(r => r === "building").length, review: roles.filter(r => r === "review").length,
    working: roles.filter(r => r === "lead" || r === "buddy").length, visibleLanes: total - hiddenLanes, hiddenLanes };
  return { lanes: list, agents, agentRoles, ...(hiddenBlocked > 0 ? { hiddenBlocked } : {}), totals: {
    // Confirmed agents (project total) plus started rows that no running agent confirms.
    active: total + list.reduce((n, l) => n + l.active.filter(i => i.noConfirmedAgent).length, 0),
    blocked: list.reduce((n, l) => n + l.blocked.filter(i => !i.hold).length + l.blockedMore, 0),
    coming: list.reduce((n, l) => n + l.coming.length, 0),
  } };
}
