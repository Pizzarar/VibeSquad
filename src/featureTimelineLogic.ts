// Feature Timeline data (idea-3140, idea-3420): the owner sees features and their state, not lanes.
// Pure. No UI, no fetch. Contract shared with Desk164 (UI). Do not change without telling it.
//
// One FeatureRow = one thing being built or waiting, grouped from the roster (agents) and the scheduler (work, promises, units):
//   (1) the work item that names the agent (dispatch attempts); (2) labels.unit matching a recorded unit (laneNext/laneBlocked/work id);
//   (3) agents sharing a managed worktree (cwd .../worktrees/<project>/<unit>), reviewers included; (4) otherwise the lane.
// A lead or Buddy never makes a row when its lane already has one.
// done window: counts.done = work rows the scheduler still lists as landed for this project (doneWindow says so); it is not "today".
import { openToolOf, kindOfAttention, errorRoutedToLead } from "./attentionItems.ts";
import type { PaseoAgent } from "./agentTypes";
import { foldQuiet, routesToOwner, type WorkState } from "./quietFold.ts";
import { buildTimelineBoard, type BoardItem } from "./timelineBoardLogic.ts";
import { cockpitTrack, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic.ts";
import type { WaitingRow } from "./proposalsWaiting.ts";
import { countsAsNeedsYou, isHiddenLane, type Member, type TeamView } from "./teams.ts";

export type FeatureRow = {
  key: string; name: string;
  nameSource: "work" | "promise" | "proposal" | "unit" | "job" | "lane";
  state: WorkState;
  next: string | null;
  reason: string | null; reasonCode: string | null;
  ask: { id: string | null; text: string } | null;
  tool: { name: string; since: number } | null;
  agentIds: string[]; laneIds: string[];
  dismissAgent: { id: string; reason: string } | null;
  /** The unit stopped or retired with outcome needs-owner but no open ask backs it (e.g. PROMISE_UNAUTHORIZED): state "errored", ask null, in `quiet`. */
  stopped: boolean;
};
export type ComingRow = { key: string; name: string; source: "promise" | "work" | "proposal" | "laneNext"; state: string; awaitingOwnerOk: boolean; laneId: string };
export type FeatureTimeline = {
  known: boolean;
  shown: FeatureRow[]; quiet: FeatureRow[]; coming: ComingRow[];
  /** Authorized promises (state "awaiting-start") that have not started. Not in `coming`; counts.coming excludes them. A "landed" promise is in neither. */
  approved: ComingRow[];
  counts: { now: number | null; needsYou: number | null; coming: number | null; done: number | null };
  /** Added after the contract (additive): what counts.done covers. */
  doneWindow: string;
};
export type FeatureTimelineInput = {
  status: SchedulerStatus | null;
  projectId: string;
  pending: readonly WaitingRow[];
  views: readonly TeamView[];
  now: number;
};

export const DONE_WINDOW = "every landed work row the scheduler still lists for this project";
const NAME_MAX = 80;
export const NO_REASON = "No reason recorded";

type NameSource = FeatureRow["nameSource"];
const NAME_ORDER: NameSource[] = ["work", "promise", "proposal", "unit", "job", "lane"];
const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const low = (v: string) => v.toLowerCase();
const sameStr = (a?: string | null, b?: string | null) => typeof a === "string" && typeof b === "string" && low(a) === low(b);

/** A worker name ("Desk160"), a raw id (rn-…, work-…, uuid, long hex, proposal:…) or a path/branch: never shown as a feature name. */
function unshowable(text: string): boolean {
  return !text || /^[A-Za-z]+\d+$/.test(text) || /^(?:rn|work|wk|run|agent|promise|proposal|unit|idea)[-_:]/i.test(text)
    || (!/\s/.test(text) && (/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text) || /\b[0-9a-f]{10,}\b/i.test(text))) || (!/\s/.test(text) && /[\\/]/.test(text));
}
/** "close-shared-draft" -> "Close shared draft"; free text passes through. Returns "" when the text is not fit to show. */
export function featureName(raw: unknown): string {
  let text = clean(raw);
  if (text.includes("·")) text = text.slice(text.indexOf("·") + 1).trim();
  if (unshowable(text)) return "";
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(text)) text = text.replace(/[-_]+/g, " ");
  text = text.replace(/\s+/g, " ");
  if (text.length > NAME_MAX) text = `${text.slice(0, NAME_MAX - 1).trimEnd()}…`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const live = (m: Member) => m.kind !== "old-lead" && !m.agent.archivedAt && !m.agent.archived && m.agent.status !== "closed";
const labelsOf = (a: PaseoAgent) => (a.labels ?? {}) as Record<string, string>;
/** .../.vibesquad/worktrees/<project>/<unit>[/...] -> "<project>/<unit>" (lowercase), else null. */
export function managedWorktree(cwd: unknown): { project: string; unit: string } | null {
  const m = /\/\.vibesquad\/worktrees\/([^/]+)\/([^/]+)/.exec(clean(cwd).replace(/\\/g, "/"));
  return m ? { project: low(m[1]), unit: low(m[2]) } : null;
}
function jobOf(m: Member): string {
  const l = labelsOf(m.agent);
  const fromLabel = featureName(l.job);
  if (fromLabel) return fromLabel;
  const title = clean(m.agent.title);
  return title.includes("·") ? featureName(title) : "";
}

type Cand = { source: NameSource; text: string };
type Acc = {
  key: string; cands: Cand[]; states: { state: WorkState; dismiss?: { id: string; reason: string } }[];
  next: string | null; reason: string | null; reasonCode: string | null; ask: FeatureRow["ask"]; tool: FeatureRow["tool"];
  agentIds: string[]; laneIds: string[]; ids: Set<string>;
};
const STATE_RANK: Record<WorkState, number> = { "needs-owner": 0, running: 1, errored: 2, unknown: 3, idle: 4, done: 5 };

export function buildFeatureTimeline({ status, projectId, pending, views, now }: FeatureTimelineInput): FeatureTimeline {
  const view = views.find(v => sameStr(v.team.id, projectId));
  const known = status !== null && !!view;
  const board = buildTimelineBoard({ status, projectId, pending, views });
  const hiddenLanes = new Set(board.lanes.filter(l => l.hidden).map(l => low(l.laneId)));
  const laneName = new Map<string, string>();
  const registry = new Map<string, boolean>();
  for (const def of view?.team.lanes ?? []) {
    laneName.set(low(def.id), def.name || def.id);
    registry.set(low(def.id), def.state === "removed" || isHiddenLane(view!.team, def));
  }

  // Roster: live members by lane. Members of a hidden or removed lane never appear.
  const roster: (Member & { lane: string })[] = [];
  for (const row of view?.lanes ?? []) {
    const lane = row.lane.id === "_other" ? "" : row.lane.id;
    if (lane) {
      laneName.set(low(lane), row.lane.name || lane);
      if (registry.get(low(lane)) ?? (row.lane.state === "removed" || isHiddenLane(view!.team, row.lane))) continue;
    }
    for (const m of row.members) if (live(m)) roster.push(Object.assign(m, { lane }));
  }
  const rosterById = new Map(roster.map(m => [m.agent.id, m]));

  const work = (status?.work ?? []).filter(w => sameStr(w.project, projectId));
  const workById = new Map(work.map(w => [w.workId, w]));
  const promiseTitle = (w: SchedulerWork): string => {
    const ref = clean(w.promiseRef).replace(/^proposal:/i, "");
    const p = (status?.promises ?? []).find(e => sameStr(e.project, projectId) && ref && sameStr(e.proposalId, ref));
    return featureName(p?.title);
  };
  const proposalTitle = (w: SchedulerWork): string => {
    const ref = clean(w.promiseRef).replace(/^proposal:/i, "");
    const row = pending.find(r => sameStr(r.teamId, projectId) && ref && sameStr(r.proposal.id, ref));
    return featureName(row?.proposal.title);
  };
  // Recorded units: id -> goal, from laneNext / laneBlocked (this project's keys only).
  const units = new Map<string, { lane: string; goal: string }>();
  const prefix = `${low(projectId)}/`;
  for (const src of [status?.laneBlocked, status?.laneNext]) {
    for (const [k, list] of Object.entries(src ?? {})) {
      if (!low(k).startsWith(prefix) || k.length === prefix.length) continue;
      for (const u of list ?? []) if (u?.id && !units.has(low(u.id))) units.set(low(u.id), { lane: k.slice(prefix.length), goal: clean(u.goal) });
    }
  }

  const accs = new Map<string, Acc>();
  const acc = (key: string, lane: string): Acc => {
    let a = accs.get(key);
    if (!a) { a = { key, cands: [], states: [], next: null, reason: null, reasonCode: null, ask: null, tool: null, agentIds: [], laneIds: [], ids: new Set() }; accs.set(key, a); }
    if (lane && !a.laneIds.some(l => sameStr(l, lane))) a.laneIds.push(lane);
    return a;
  };
  const addAgent = (a: Acc, id: string) => { if (!a.agentIds.includes(id)) a.agentIds.push(id); };

  // 1. Scheduler work that is running or blocked (finished work is only counted).
  const boardItems: BoardItem[] = board.lanes.filter(l => !l.hidden).flatMap(l => [...l.active, ...l.blocked]);
  for (const item of boardItems) {
    if (item.source === "agent") continue;
    if (item.source === "work" && item.workId) {
      const w = workById.get(item.workId);
      if (!w) continue;
      const a = acc(`work:${w.workId}`, item.lane === "_nolane" ? "" : item.lane);
      a.ids.add(low(w.workId));
      const own = featureName(w.nextAction);
      if (own) a.cands.push({ source: "work", text: own });
      const pt = promiseTitle(w); if (pt) a.cands.push({ source: "promise", text: pt });
      const pp = proposalTitle(w); if (pp) a.cands.push({ source: "proposal", text: pp });
      const u = units.get(low(w.workId)); if (u && featureName(u.goal)) a.cands.push({ source: "unit", text: featureName(u.goal) });
      const full = clean(w.nextAction).replace(/\s+/g, " ");
      if (full && full !== a.cands.find(c => c.source === "work")?.text) a.next = full.length > 240 ? `${full.slice(0, 239).trimEnd()}…` : full;
      if (item.bucket === "active") {
        a.states.push({ state: item.noConfirmedAgent ? "idle" : "running" });
        if (item.noConfirmedAgent) { a.reason = "No running agent confirmed"; }
      } else {
        a.states.push({ state: item.waitsOn === "owner" ? "needs-owner" : "errored" });
        a.reason = item.reason ?? NO_REASON; a.reasonCode = item.reasonCode ?? null;
        if (item.waitsOn === "owner") a.ask = { id: null, text: item.reason ?? NO_REASON };
      }
      // Agents the work names (any dispatch attempt) that are still in the roster.
      for (const att of w.dispatch?.attempts ?? []) if (att?.agentId && rosterById.has(att.agentId)) addAgent(a, att.agentId);
    } else if (item.source === "laneBlocked") {
      const id = item.key.split(":").slice(2).join(":");
      const a = acc(`unit:${low(id)}`, item.lane);
      a.ids.add(low(id));
      const goal = featureName(item.title); if (goal) a.cands.push({ source: "unit", text: goal });
      a.states.push({ state: item.waitsOn === "owner" ? "needs-owner" : "errored" });
      a.reason = item.reason ?? NO_REASON; a.reasonCode = item.reasonCode ?? null;
      if (item.waitsOn === "owner") a.ask = { id: null, text: item.reason ?? NO_REASON };
    }
  }
  const workKeyOfAgent = new Map<string, string>();
  for (const a of accs.values()) for (const id of a.agentIds) workKeyOfAgent.set(id, a.key);

  // 2. Agents. Workers first; a lead or Buddy only joins an existing lane row, or makes one when it is itself live news.
  const stateOf = (m: Member & { lane: string }): { state: WorkState; dismiss?: { id: string; reason: string }; ask?: string } => {
    const kind = kindOfAttention(m);
    const needs = countsAsNeedsYou(m, roster);
    const erroredLead = m.kind === "lead" && m.agent.status === "error";
    if (needs || erroredLead) {
      const tone = m.attention?.tone;
      if (tone === "error" || (!tone && erroredLead)) {
        return { state: "errored", dismiss: { id: m.agent.id, reason: m.agent.lastError ?? "error" } };
      }
      return { state: "needs-owner", ask: clean(m.attention?.reason) || "Needs you" };
    }
    // A worker error the live lead already has: errored, not the owner's, no dismiss.
    if (kind === "error" && !routesToOwner({ hasLiveLead: errorRoutedToLead(m, roster), escalated: false })) return { state: "errored" };
    return { state: m.agent.status === "running" ? "running" : "idle" };
  };
  const targetOf = (m: Member & { lane: string }): string => {
    const named = workKeyOfAgent.get(m.agent.id);
    if (named) return named;
    const labelUnit = low(clean(labelsOf(m.agent).unit));
    const wt = managedWorktree(m.agent.cwd);
    for (const unit of [labelUnit, wt && sameStr(wt.project, projectId) ? wt.unit : ""]) {
      if (!unit) continue;
      if (accs.has(`work:${[...workById.keys()].find(id => low(id) === unit) ?? ""}`)) return `work:${[...workById.keys()].find(id => low(id) === unit)}`;
      if (units.has(unit) || [...accs.values()].some(a => a.ids.has(unit))) return [...accs.values()].find(a => a.ids.has(unit))?.key ?? `unit:${unit}`;
    }
    if (wt) return `wt:${wt.project}/${wt.unit}`;
    return `lane:${low(m.lane)}`;
  };
  const absorb = (a: Acc, m: Member & { lane: string }, st: ReturnType<typeof stateOf>) => {
    addAgent(a, m.agent.id);
    if (m.lane) acc(a.key, m.lane);
    a.states.push({ state: st.state, dismiss: st.dismiss });
    if (st.ask) a.ask = a.ask ?? { id: m.agent.id, text: st.ask };
    const unit = clean(labelsOf(m.agent).unit);
    const u = unit ? units.get(low(unit)) : undefined;
    if (u) { a.ids.add(low(unit)); if (featureName(u.goal)) a.cands.push({ source: "unit", text: featureName(u.goal) }); }
    const job = jobOf(m);
    if (job && m.kind === "worker" && m.agentType !== "review") a.cands.push({ source: "job", text: job });
    else if (job) a.cands.push({ source: "job", text: job });
    if (st.state === "running") {
      const t = openToolOf(m.agent, now);
      if (t && m.agent.openToolSince != null && (!a.tool || m.agent.openToolSince < a.tool.since)) a.tool = { name: t.name || "tool", since: m.agent.openToolSince };
    }
  };
  const workers = roster.filter(m => m.kind === "worker");
  const chat = roster.filter(m => m.kind !== "worker");
  for (const m of workers) {
    const st = stateOf(m);
    if (st.state === "idle") continue; // an idle worker is not news; its feature, if any, comes from work
    const key = targetOf(m);
    const a = accs.get(key) ?? acc(key, m.lane);
    // A freshly created unit/wt/lane row gets its lane; a joined row keeps the first lane plus this one.
    if (m.lane) acc(a.key, m.lane);
    absorb(a, m, st);
  }
  for (const m of chat) {
    const st = stateOf(m);
    if (st.state === "idle") continue;
    const inLane = [...accs.values()].filter(a => a.laneIds.some(l => sameStr(l, m.lane)));
    if (inLane.length) {
      const best = [...inLane].sort((x, y) => Math.min(...x.states.map(s => STATE_RANK[s.state])) - Math.min(...y.states.map(s => STATE_RANK[s.state])))[0];
      absorb(best, m, st);
    } else {
      absorb(acc(`lane:${low(m.lane)}`, m.lane), m, st);
    }
  }

  // 3. Finish rows.
  const rows: (FeatureRow & { _lane: string })[] = [];
  for (const a of accs.values()) {
    const best = [...a.states].sort((x, y) => STATE_RANK[x.state] - STATE_RANK[y.state])[0];
    if (!best) continue;
    const state = best.state;
    const pick = NAME_ORDER.flatMap(s => a.cands.filter(c => c.source === s))[0];
    const lane = a.laneIds[0] ?? "";
    const name = pick?.text ?? featureName(laneName.get(low(lane)) ?? lane) ?? "";
    // Only the owner-routed error is the owner's to dismiss; a mixed row dismisses only when it is itself errored.
    const dismiss = state === "errored" ? a.states.find(s => s.state === "errored" && s.dismiss)?.dismiss ?? null : null;
    rows.push({
      key: a.key, name: name || (laneName.get(low(lane)) ?? "Unnamed work"), nameSource: pick?.source ?? "lane", state,
      next: a.next, reason: state === "needs-owner" || state === "errored" || state === "idle" ? a.reason : null,
      reasonCode: state === "needs-owner" || state === "errored" ? a.reasonCode : null,
      ask: state === "needs-owner" ? a.ask : null, tool: state === "running" ? a.tool : null,
      agentIds: a.agentIds, laneIds: a.laneIds, dismissAgent: dismiss, stopped: false, _lane: lane,
      hasOneTapAction: dismiss !== null, id: a.key,
    } as FeatureRow & { _lane: string });
  }
  const folded = foldQuiet(rows as unknown as (FeatureRow & { id: string; state: WorkState; hasOneTapAction: boolean; _lane: string })[]);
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
  const rowNames = new Set(rows.map(r => `${low(r._lane)}|${norm(r.name)}`));
  const featureIds = new Set([...accs.values()].flatMap(a => [...a.ids]));
  const comingItems = board.lanes.filter(l => !l.hidden).flatMap(l => l.coming)
    .filter(i => i.source !== "work" || ["queued", "evidence-ready"].includes(workById.get(i.workId ?? "")?.state ?? ""))
    .sort((a, b) => rank[a.source as keyof typeof rank] - rank[b.source as keyof typeof rank] || (order.get(a.key) ?? 1e9) - (order.get(b.key) ?? 1e9));
  const comingOut: ComingRow[] = [];
  const seen = new Set<string>();
  for (const i of comingItems) {
    const w = i.workId ? workById.get(i.workId) : undefined;
    const laneId = i.lane === "_nolane" ? "" : i.lane;
    let text = "";
    if (i.source === "work" && w) text = featureName(w.nextAction) || promiseTitle(w) || proposalTitle(w) || featureName(units.get(low(w.workId))?.goal) || "";
    else text = featureName(i.title);
    if (!text) text = featureName(laneName.get(low(laneId))) ? `Queued work in ${laneName.get(low(laneId))}` : "Queued work";
    const unitId = i.source === "laneNext" ? i.key.split(":").slice(2).join(":") : "";
    if ((unitId && featureIds.has(low(unitId))) || (i.workId && featureIds.has(low(i.workId)))) continue;
    const dupKey = `${low(laneId)}|${norm(text)}`;
    if (seen.has(dupKey) || rowNames.has(dupKey)) continue;
    seen.add(dupKey);
    comingOut.push({ key: i.key, name: text, source: i.source as ComingRow["source"], state: i.state ?? "", awaitingOwnerOk: i.awaitingOwnerOk === true, laneId });
  }

  // The scheduler has never recorded a row as done, and the client holds no other finished-work record (laneNext lists open units only,
  // promises are awaiting-start or in-progress). Zero landed rows is therefore "unknown", not "nothing shipped".
  const landed = board.lanes.filter(l => !l.hidden).reduce((n, l) => n + l.recentlyFinished.length, 0);
  const done = landed > 0 ? landed : null;
  const counts = known
    ? { now: shown.filter(r => r.state === "running").length, needsYou: shown.filter(r => r.state === "needs-owner").length, coming: comingOut.length, done }
    : { now: null, needsYou: null, coming: null, done: null };
  return { known, shown, quiet, coming: known ? comingOut : [], approved: [], counts, doneWindow: DONE_WINDOW };
}
