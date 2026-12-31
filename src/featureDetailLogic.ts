// Pure data model for the Feature detail page (docs/PLAN_FINAL_MOCK_1222.md, Block B3, mock 03-feature).
// Strictly reuses featureTimelineLogic + featureTimelineTiming + featureGroups + SchedulerStatus — no new server fields.
// Sections without real data (e.g. cost split) are omitted. The full plan text is loaded by featurePageActions.ts.
import { buildFeatureTimeline, ownerText, type ComingRow, type FeatureRow } from "./featureTimelineLogic.ts";
import { COMING_STATE_META, comingStateOf, groupFeatures, isCheckingWorkState, type FeatureGroup, type PieceState } from "./featureGroups.ts";
import { normalizeFeatureText, resolveCanonicalFeature } from "../server/feature-aliases.mjs";
import {
  buildFeatureTimelineTiming,
  formatEtDateTimeShort,
  formatEtTime,
  formatProviderName,
  plainOwnerReason,
  startOfTodayEtMs,
  type FeatureAgentBadge,
  type FeatureFinishedRow,
  type FeatureRowTiming,
} from "./featureTimelineTiming.ts";
import { formatTokens, formatUsd, type SchedulerPromise, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic.ts";
import {
  matchSuiteProgressForSelection,
  projectTimingForSuiteMatch,
  type MatchedSuiteProgress,
  type SuiteProgressItem,
} from "./suiteProgressStore.ts";
import type { Member, TeamView } from "./teams.ts";

export const FEATURE_STAGES = [
  { id: "idea", label: "Idea" },
  { id: "plan", label: "Plan" },
  { id: "building", label: "Building" },
  { id: "checking", label: "Checking" },
  { id: "try-it", label: "Try it" },
  { id: "live", label: "Live" },
] as const;

export type FeatureStageId = (typeof FEATURE_STAGES)[number]["id"];
export type FeatureStageTone = "ok" | "warn" | "bad" | "planned" | "done";

export type FeatureTimelineEvent = {
  ts: number;
  timeLabel: string;
  text: string;
};

export type FeatureWorkerItem = {
  id: string;
  role: FeatureAgentBadge["role"];
  frozen: boolean;
  label: string;
  activity: string;
};

/** Another feature named on this page, for a link to it. */
export type FeatureLinkRef = { key: string; name: string };

/** What stands in the way right now. Null while nothing does. */
export type FeatureHoldUp = {
  kind: "you" | "parked" | "stopped" | "waits";
  /** One plain sentence that adds to the line under the title. */
  text: string;
  waitsFor: FeatureLinkRef[];
  /** Which question to open on the Decide page (kind "you" only). */
  decide: { askId: string | null; key: string; workId: string | null; kind?: "held-work" | "blocked-work" | "proposal"; ambiguous: boolean } | null;
};

/** Something this feature has already turned out. `change` is the short id of the recorded change. */
export type FeatureOutput = { text: string; timeLabel: string | null };

export type PlanPieceState = "live" | "done" | "checking" | "building" | "needs-you" | "stuck" | "no-code" | "idle" | "todo";
export type PlanPieceBucket = "done" | "working" | "waiting" | "todo";

export type PlanPicturePiece = {
  index: number;
  key: string;
  title: string;
  state: PlanPieceState;
  bucket: PlanPieceBucket;
  stateLabel: string;
  symbol: string;
  /** Indices of other pieces in this feature that this piece genuinely waits on (recorded data only). */
  dependsOn: number[];
  layer: number;
};

export type PlanPictureEdge = { from: number; to: number };

export type PlanPictureLegendItem = {
  state: PlanPieceState;
  bucket: PlanPieceBucket;
  symbol: string;
  label: string;
  count: number;
};

export type FeaturePlanPicture = {
  pieces: PlanPicturePiece[];
  edges: PlanPictureEdge[];
  layers: number[][];
  hasLinks: boolean;
  counts: { done: number; working: number; waiting: number; todo: number };
  legend: PlanPictureLegendItem[];
};

export type FeatureDetailModel = {
  found: boolean;
  key: string;
  title: string;
  subtitle: string;
  waveNumber: number | null;
  stageIndex: number;
  stageId: FeatureStageId;
  stageTone: FeatureStageTone;
  canTryEarly: boolean;
  tryLabel: string;
  planText: string | null;
  planPicture: FeaturePlanPicture;
  workers: FeatureWorkerItem[];
  events: FeatureTimelineEvent[];
  spend: { usd: number | null; tokens: number | null; usdLabel: string | null; tokensLabel: string | null } | null;
  touches: { lanes: string[]; waitsFor: string[]; holdsUp: string[] } | null;
  waitsFor: FeatureLinkRef[];
  holdsUp: FeatureLinkRef[];
  holdUp: FeatureHoldUp | null;
  outputs: FeatureOutput[];
  /** `touches` as plain sentences. */
  touchesText: string | null;
  /** Scheduler work behind this feature: what Park would hold. */
  workIds: string[];
  /** The one proposal behind this feature, for its full plan text. Null when none or more than one is recorded. */
  proposalId: string | null;
  proposalRevision: number | null;
  askContext: string;
  /** Exact matched suite progress item for the selected work item / current attempt, if unique and verified. */
  suiteProgress?: MatchedSuiteProgress | null;
};

const same = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

function parseMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function isReadyToTryRow(row: FeatureRow): boolean {
  const combined = `${row.next ?? ""} ${row.reason ?? ""} ${row.ask?.text ?? ""}`.toLowerCase();
  if (/\b(ready (for you )?to try|try it|verify|smoke test)\b/.test(combined) && row.state === "needs-owner") return true;
  return false;
}

function formatEventTime(ts: number, todayStartMs: number): string {
  return ts >= todayStartMs ? `${formatEtTime(ts)} ET` : `${formatEtDateTimeShort(ts, todayStartMs)} ET`;
}

/** Hold controls elsewhere in the app record their own button name; say what happened instead. */
function plainCheckpoint(summary: string, actor: string | undefined): string {
  const wave = /^wave unit ([a-z-]+)(?:\s+([A-Z][A-Z0-9_]+))?$/.exec(summary);
  if (wave) return plainOutcome(wave[1], wave[2]);
  if (actor !== "scheduler") return ownerText(summary);
  if (/^(hold|hold (card|lane|all) \(Shell v2\))$/i.test(summary)) return "Put on hold";
  if (/^park$/i.test(summary)) return "Parked";
  return summary;
}

/** The scheduler closes a work item with one outcome word and sometimes a code. */
function plainOutcome(outcome: string, code?: string | null, detail?: string | null): string {
  if (/^(landed|done|merged)$/i.test(outcome)) return "Finished";
  if (code) return `Stopped: ${plainOwnerReason(detail ? `${code} · ${detail}` : code, code, { askOpen: false })}`;
  if (/^needs-owner$/i.test(outcome)) return "Stopped, needs you";
  return outcome ? `Stopped (${outcome.replace(/[-_]+/g, " ")})` : "Stopped";
}

function sentenceList(names: readonly string[]): string {
  return names.length < 2 ? names[0] ?? "" : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function touchesSentences(t: { lanes: string[]; waitsFor: string[]; holdsUp: string[] }): string {
  return [
    t.lanes.length ? `Part of ${sentenceList(t.lanes)}.` : "",
    t.waitsFor.length ? `Waits for ${sentenceList(t.waitsFor)}.` : "",
    t.holdsUp.length ? `${sentenceList(t.holdsUp)} ${t.holdsUp.length > 1 ? "wait" : "waits"} for this one.` : "",
  ].filter(Boolean).join(" ");
}

/** Lists cut long names at 80 characters. The page has room for the whole recorded name. */
function fullName(name: string, recorded: readonly (string | null | undefined)[]): string {
  if (!name.endsWith("…")) return name;
  const start = name.slice(0, -1).trimEnd();
  const whole = recorded.map(raw => (raw ?? "").trim().replace(/\s+/g, " "))
    .find(raw => raw.length <= 240 && raw.toLowerCase().startsWith(start.toLowerCase()));
  return whole ? whole.charAt(0).toUpperCase() + whole.slice(1) : name;
}

const proposalIdOf = (raw: string | null | undefined) => (raw ?? "").trim().replace(/^proposal:/i, "").toLowerCase();

/** Every proposal a feature key or its work names. Keys: promise:<id>[@rev], work:promise:<id>, proposal:<team>:<lane>:<id>. */
function proposalIdsFor(featureKey: string, linkedWork: readonly SchedulerWork[], status: SchedulerStatus | null, projectId: string): string[] {
  const key = featureKey.replace(/^work:(?=promise:)/, "");
  if (key.startsWith("promise:")) return [proposalIdOf(key.slice("promise:".length).split("@")[0])];
  if (key.startsWith("proposal:")) return [proposalIdOf(key.split(":").slice(3).join(":"))].filter(Boolean);
  const ids = new Set(linkedWork.map(w => proposalIdOf(w.promiseRef)).filter(Boolean));
  const work = new Set(linkedWork.map(w => w.workId));
  for (const p of status?.promises ?? []) {
    if (same(p.project, projectId) && p.workIds?.some(id => work.has(id))) ids.add(proposalIdOf(p.proposalId));
  }
  return [...ids];
}

/** The page shows the newest few and opens the rest on request. */
const MAX_EVENTS = 200;

function buildEventsForWork(
  workRows: readonly SchedulerWork[],
  timing: FeatureRowTiming | undefined,
  endedAt: number | null,
  now: number,
  builtAt: number | null = null,
): FeatureTimelineEvent[] {
  const todayStart = startOfTodayEtMs(now);
  const raw: { ts: number; text: string }[] = [];
  const seen = new Set<string>();
  const push = (ts: number | null, text: string | null | undefined) => {
    const clean = (text ?? "").trim();
    if (ts === null || !Number.isFinite(ts) || ts <= 0 || !clean) return;
    const dedupeKey = `${Math.floor(ts / 1000)}|${clean.toLowerCase()}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    raw.push({ ts, text: clean });
  };

  for (const w of workRows) {
    if (Array.isArray(w.checkpoints)) {
      for (const cp of w.checkpoints) {
        const ts = parseMs(cp.ts);
        const summary = plainCheckpoint((cp.summary ?? "").trim(), cp.actor);
        if (!summary) continue;
        push(ts, summary);
      }
    }
    const createdMs = parseMs(w.createdAt);
    if (createdMs !== null) push(createdMs, "Queued");
    if (Array.isArray(w.dispatch?.attempts)) {
      for (const att of w.dispatch.attempts) {
        const ts = parseMs(att.ts);
        const provider = formatProviderName(att.family ?? att.profile);
        const outcome = (att.outcome ?? "").trim().toLowerCase();
        if (ts === null) continue;
        if (outcome === "dispatched" || outcome === "started" || outcome === "running") {
          push(ts, provider ? `${provider} started` : "Work started");
        } else if (outcome === "done" || outcome === "completed" || outcome === "ok" || outcome === "passed") {
          push(ts, provider ? `${provider} finished` : "Step finished");
        } else if (outcome === "failed" || outcome === "error" || outcome === "errored") {
          push(ts, provider ? `${provider} hit an error` : "Hit an error");
        }
      }
    }
    // The scheduler writes a checkpoint at the same instant as a hold or park: show that one line, not two.
    const noted = (at: string) => (w.checkpoints ?? []).some(cp => cp.actor === "scheduler" && cp.ts === at && !!cp.summary?.trim());
    if (w.resumedAt) push(parseMs(w.resumedAt), "Resumed");
    if (w.heldAt && !noted(w.heldAt)) push(parseMs(w.heldAt), "Put on hold");
    if (w.parkedAt && !noted(w.parkedAt)) push(parseMs(w.parkedAt), "Parked");
    if (w.publish?.startedAt) push(parseMs(w.publish.startedAt), "Publish started");
    if (w.publish?.finishedAt) push(parseMs(w.publish.finishedAt), "Published");
    if (w.retired?.ts) {
      const outcome = (w.retired.outcome ?? "").trim().toLowerCase();
      const rawReason = (w.retired.reason ?? "").trim();
      const rawCode = (w.retired.reasonCode ?? "").trim();
      const m = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?::\s*(.*))?$/s.exec(rawReason);
      const code = m?.[1] ?? (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(rawCode) ? rawCode : null);
      const detail = m ? (m[2]?.trim() || null) : (code && rawReason && rawReason !== code ? rawReason : null);
      push(parseMs(w.retired.ts), plainOutcome(outcome, code, detail));
    }
  }

  if (raw.length === 0) {
    if (timing?.startedAt != null) push(timing.startedAt, "Work started");
    if (endedAt != null) push(endedAt, "Finished");
    else if (builtAt != null) push(builtAt, "Finished building");
  }

  raw.sort((a, b) => b.ts - a.ts);
  return raw.slice(0, MAX_EVENTS).map(ev => ({
    ts: ev.ts,
    timeLabel: formatEventTime(ev.ts, todayStart),
    text: ev.text,
  }));
}

function buildWorkerItems(
  row: FeatureRow | null,
  timing: FeatureRowTiming | undefined,
  agentById: ReadonlyMap<string, Member["agent"]>,
): FeatureWorkerItem[] {
  const badges = timing?.agentBadges ?? [];
  const source = badges.length > 0
    ? badges
    : (row?.agentIds ?? []).map(id => ({ id, role: "worker" as const, frozen: row?.state === "errored" }));
  return source.map(badge => {
    const agent = agentById.get(badge.id);
    const providerLabel = agent?.provider ? formatProviderName(agent.provider) : "";
    const label = providerLabel || agent?.title?.trim() || (badge.role === "reviewer" ? "Reviewer" : badge.role === "lead" ? "Lead" : badge.role === "buddy" ? "Buddy" : "Worker");
    const status = (agent?.status ?? "").toLowerCase();
    let activity = "Working on it";
    if (badge.frozen || status === "error" || status === "errored") activity = "Stopped or not responding";
    else if (badge.role === "reviewer" || timing?.isChecking) activity = "Reviewing the build";
    else if (agent?.pendingPermissions?.length) activity = "Waiting for your OK";
    else if (status === "running" || status === "busy" || status === "working" || status === "starting") activity = "Building";
    else if (status === "idle") activity = "Waiting for its next step";
    return {
      id: badge.id,
      role: badge.role,
      frozen: badge.frozen,
      label,
      activity,
    };
  });
}

function computeSpend(workRows: readonly SchedulerWork[]): FeatureDetailModel["spend"] {
  let usd = 0;
  let hasUsd = false;
  let tokens = 0;
  let hasTokens = false;
  for (const w of workRows) {
    const s = w.spend;
    if (!s) continue;
    if (typeof s.usd === "number" && Number.isFinite(s.usd) && s.usd >= 0) {
      usd += s.usd;
      hasUsd = true;
    }
    if (typeof s.tokens === "number" && Number.isFinite(s.tokens) && s.tokens >= 0) {
      tokens += s.tokens;
      hasTokens = true;
    }
  }
  if (!hasUsd && !hasTokens) return null;
  return {
    usd: hasUsd ? usd : null,
    tokens: hasTokens ? tokens : null,
    usdLabel: hasUsd ? formatUsd(usd) : null,
    tokensLabel: hasTokens && tokens > 0 ? formatTokens(tokens) : null,
  };
}

const shortSha = (sha: string | null | undefined) => (/^[0-9a-f]{7,40}$/i.test((sha ?? "").trim()) ? (sha ?? "").trim().slice(0, 7).toLowerCase() : null);

/** What this feature has turned out so far, newest first, from recorded changes only. */
function buildOutputs(input: {
  featureKey: string;
  linkedWork: readonly SchedulerWork[];
  promises: readonly SchedulerPromise[];
  status: SchedulerStatus | null;
  finishedRow: FeatureFinishedRow | null;
  now: number;
}): FeatureOutput[] {
  const { featureKey, linkedWork, promises, status, finishedRow, now } = input;
  const today = startOfTodayEtMs(now);
  const merged = new Map<string, { ts: number | null; text: string }>();
  // One change is often recorded twice (the work row and the merge history): it is one result, with the first time known.
  const add = (sha: string | null | undefined, ts: number | null, text: string) => {
    const change = shortSha(sha);
    if (!change) return;
    const had = merged.get(change);
    if (!had) merged.set(change, { ts, text });
    else if (had.ts === null) had.ts = ts;
  };
  for (const w of linkedWork) if (w.publish?.state === "published") add(w.publish.sha, parseMs(w.publish.finishedAt), "Went live");
  for (const p of promises) if (p.landedSha) add(p.landedSha, parseMs(p.landedAt), p.landing === "part-landed" ? "Part of it was added to the project" : "Added to the project");
  const workIds = new Set(linkedWork.map(w => w.workId.toLowerCase()));
  const promiseIds = new Set(promises.map(p => proposalIdOf(p.proposalId)));
  const key = featureKey.toLowerCase();
  for (const u of status?.history?.units ?? []) {
    if (!u.landedSha || !u.landedAt) continue;
    const mine = key === `unit:${u.unit?.toLowerCase()}` || key === `sha:${u.landedSha.toLowerCase()}` || (!!u.runId && key === `run:${u.runId.toLowerCase()}`)
      || (!!u.workId && workIds.has(u.workId.toLowerCase())) || (!!u.promiseId && promiseIds.has(proposalIdOf(u.promiseId)))
      || merged.has(shortSha(u.landedSha) ?? "");
    if (mine) add(u.landedSha, u.landedAt, "Added to the project");
  }
  const out: (FeatureOutput & { ts: number })[] = [...merged.values()].map(({ ts, text }) =>
    ({ text, ts: ts ?? 0, timeLabel: ts === null ? null : formatEventTime(ts, today) }));
  // Written but not merged yet.
  const written = new Map<string, string>();
  for (const w of linkedWork) for (const p of w.writerProvenance ?? []) {
    const change = shortSha(p.sha);
    if (change && !merged.has(change)) written.set(change, formatProviderName(p.family));
  }
  if (written.size && !finishedRow) {
    const names = [...new Set([...written.values()].filter(Boolean))];
    const count = `${written.size} ${written.size === 1 ? "change" : "changes"}`;
    out.push({ ts: 0, timeLabel: null,
      text: `${names.length ? `${sentenceList(names)} wrote ${count}` : `${count} written`}${merged.size ? "" : ", not in the project yet"}` });
  }
  return out.sort((a, b) => b.ts - a.ts).map(({ text, timeLabel }) => ({ text, timeLabel }));
}

function buildHoldUp(input: {
  activeRow: FeatureRow | null;
  comingRow: ComingRow | null;
  stageId: FeatureStageId;
  stageTone: FeatureStageTone;
  linkedWork: readonly SchedulerWork[];
  waitsFor: FeatureLinkRef[];
  lastSignAt: number | null;
  now: number;
}): FeatureHoldUp | null {
  const { activeRow, comingRow, stageId, stageTone, linkedWork, waitsFor, lastSignAt, now } = input;
  const make = (kind: FeatureHoldUp["kind"], text: string, decide: FeatureHoldUp["decide"] = null): FeatureHoldUp => ({ kind, text, waitsFor, decide });
  if (stageId === "live") return null;
  if (comingRow?.awaitingOwnerOk) {
    return make("you", "It starts once you say yes.", { askId: comingRow.key, key: comingRow.key, workId: null, kind: "proposal", ambiguous: false });
  }
  const heldAt = linkedWork.map(w => parseMs(w.heldAt) ?? parseMs(w.parkedAt)).filter((x): x is number => x !== null);
  const since = heldAt.length ? ` since ${formatEventTime(Math.max(...heldAt), startOfTodayEtMs(now))}` : "";
  if (linkedWork.length && linkedWork.every(w => w.state === "held" || (w.state === "parked" && !w.retired))) return make("parked", `On hold${since}.`);
  if (stageTone === "bad") {
    return make("stopped", lastSignAt === null ? "Nobody is moving it forward." : `Nobody is moving it forward. Last sign of work: ${formatEventTime(lastSignAt, startOfTodayEtMs(now))}.`);
  }
  if (activeRow?.state === "needs-owner" && stageId !== "try-it") {
    const items = activeRow.actionableItems ?? [];
    const one = items.length === 1 ? items[0] : null;
    const workId = one && one.kind !== "ask-agent" ? one.id : activeRow.actionableWorkId ?? null;
    return make("you", items.length > 1 ? `${items.length} questions wait for your answer.` : "It moves again once you answer.", {
      askId: one?.kind === "held-work" ? `held:${one.id}` : one?.kind === "blocked-unit" ? `blocked:${one.id}` : one?.id ?? activeRow.ask?.id ?? null,
      key: activeRow.key, workId, ambiguous: items.length > 1,
      ...(one?.kind === "blocked-unit" ? { kind: "blocked-work" as const } : one?.kind === "held-work" || (!one && workId) ? { kind: "held-work" as const } : {}),
    });
  }
  return waitsFor.length ? make("waits", "Another feature has to finish first.") : null;
}

const EMPTY_PLAN_PICTURE: FeaturePlanPicture = {
  pieces: [],
  edges: [],
  layers: [],
  hasLinks: false,
  counts: { done: 0, working: 0, waiting: 0, todo: 0 },
  legend: [],
};

const PLAN_PIECE_STATE_ORDER: readonly PlanPieceState[] = [
  "live",
  "done",
  "checking",
  "building",
  "needs-you",
  "stuck",
  "no-code",
  "idle",
  "todo",
];

const PIECE_STATE_META: Record<PieceState, { state: PlanPieceState; bucket: PlanPieceBucket; stateLabel: string; symbol: string }> = {
  live: { state: "live", bucket: "done", stateLabel: "Live", symbol: "●" },
  built: { state: "done", bucket: "done", stateLabel: "Done", symbol: "✓" },
  checking: { state: "checking", bucket: "working", stateLabel: "Checking", symbol: "◐" },
  building: { state: "building", bucket: "working", stateLabel: "Building", symbol: "▸" },
  waiting: { state: "needs-you", bucket: "waiting", stateLabel: "Needs you", symbol: "?" },
  frozen: { state: "stuck", bucket: "waiting", stateLabel: "Stuck", symbol: "!" },
  doneNoCode: { state: "no-code", bucket: "waiting", stateLabel: "No code", symbol: "!" },
  idle: { state: "idle", bucket: "todo", stateLabel: "Idle", symbol: "‖" },
  notStarted: { state: "todo", bucket: "todo", stateLabel: "To come", symbol: "○" },
  neverStarted: { state: "todo", bucket: "todo", stateLabel: "To come", symbol: "○" },
};

const lowId = (raw: string | null | undefined) => (raw ?? "").trim().toLowerCase();
const cleanDepRef = (raw: string): string => {
  const s = lowId(raw);
  if (s.startsWith("work:")) return s.slice(5);
  if (s.startsWith("unit:")) return s.slice(5);
  if (s.startsWith("next:")) return s.split(":").slice(2).join(":");
  return s;
};

function compareOrderTuple(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Find the one FeatureGroup corresponding to this Feature page key (never merges unrelated features). */
function findMatchingGroup(
  groups: readonly FeatureGroup[],
  resolvedKey: string,
  proposalId: string | null,
): FeatureGroup | null {
  const byRow = groups.filter(g => g.pieces.some(p => p.rowKey === resolvedKey));
  if (byRow.length === 1) return byRow[0];
  if (byRow.length > 1) {
    if (proposalId) {
      const exactPromise = byRow.find(g => g.key === `promise:${proposalId}`);
      if (exactPromise) return exactPromise;
    }
    return [...byRow].sort((a, b) => b.pieces.length - a.pieces.length)[0];
  }
  if (proposalId) {
    const byPromise = groups.find(g => g.key === `promise:${proposalId}`);
    if (byPromise) return byPromise;
  }
  const byPiece = groups.find(g => g.pieces.some(p => p.key === resolvedKey || p.key.startsWith(`${resolvedKey}#`)));
  if (byPiece) return byPiece;
  return groups.find(g => g.key === resolvedKey) ?? null;
}

/**
 * Builds the Feature page's plan picture strictly from real grouped pieces and recorded dependency links.
 * Never invents steps, links, or states.
 */
function buildPlanPicture(input: {
  resolvedKey: string;
  proposalId: string | null;
  projectId: string;
  status: SchedulerStatus | null;
  timingData: ReturnType<typeof buildFeatureTimelineTiming>;
  view: TeamView | null | undefined;
}): FeaturePlanPicture {
  const { resolvedKey, proposalId, projectId, status, timingData, view } = input;
  if (!status && !view) return EMPTY_PLAN_PICTURE;
  const views = view ? [view] : [];
  const grouped = groupFeatures(timingData, {
    status,
    projectId,
    views,
    history: status?.history ?? null,
  });
  const group = findMatchingGroup([...grouped.groups, ...grouped.live], resolvedKey, proposalId);
  if (!group || group.pieces.length === 0) return EMPTY_PLAN_PICTURE;

  const projectPrefix = `${lowId(projectId)}/`;
  const laneUnitsByKey = new Map<string, { lane: string; id: string; goal: string; branch: string; dependsOn: string[]; sourceRank: number; idx: number }>();
  const laneUnitsById = new Map<string, { lane: string; id: string; goal: string; branch: string; dependsOn: string[]; sourceRank: number; idx: number }[]>();
  const recordLaneUnits = (map: SchedulerStatus["laneNext"], sourceRank: number) => {
    for (const [k, list] of Object.entries(map ?? {})) {
      if (projectId && !lowId(k).startsWith(projectPrefix)) continue;
      const lane = lowId(k).slice(projectId ? projectPrefix.length : 0);
      (list ?? []).forEach((u, idx) => {
        const id = lowId(u?.id);
        if (!id) return;
        const entry = {
          lane,
          id,
          goal: (u.goal ?? "").trim(),
          branch: lowId(u.branch),
          dependsOn: Array.isArray(u.dependsOn) ? u.dependsOn.filter((d): d is string => typeof d === "string" && !!d.trim()) : [],
          sourceRank,
          idx,
        };
        laneUnitsByKey.set(`next:${lane}:${id}`, entry);
        const bucket = laneUnitsById.get(id) ?? [];
        bucket.push(entry);
        laneUnitsById.set(id, bucket);
      });
    }
  };
  recordLaneUnits(status?.laneNext, 2);
  recordLaneUnits(status?.laneFeatureUnits, 3);

  const projectWork = (status?.work ?? []).filter(w => !projectId || same(w.project, projectId));
  const workById = new Map<string, { work: SchedulerWork; idx: number }>();
  projectWork.forEach((w, idx) => {
    workById.set(lowId(w.workId), { work: w, idx });
  });

  const promiseWorkOrder = new Map<string, number>();
  if (proposalId) {
    for (const p of status?.promises ?? []) {
      if (same(p.project, projectId) && proposalIdOf(p.proposalId) === proposalId) {
        (p.workIds ?? []).forEach((wid, idx) => {
          const k = lowId(wid);
          if (k && !promiseWorkOrder.has(k)) promiseWorkOrder.set(k, idx);
        });
      }
    }
  }

  const historyById = new Map<string, number>();
  for (const u of status?.history?.units ?? []) {
    const ts = u.writerStartAt ?? u.landedAt ?? null;
    if (ts === null || !Number.isFinite(ts) || ts <= 0) continue;
    for (const raw of [u.unit, u.workId]) {
      const k = lowId(raw);
      if (k && (!historyById.has(k) || ts < historyById.get(k)!)) historyById.set(k, ts);
    }
  }

  const recordedTitles = [
    ...[...laneUnitsByKey.values()].map(u => u.goal),
    ...projectWork.map(w => w.nextAction),
  ];

  // Gather metadata per piece for ordering, full titles, and genuine recorded links.
  const entries = group.pieces.map(piece => {
    const keyLow = lowId(piece.key);
    const hashAt = piece.key.indexOf("#");
    const unitSuffix = hashAt >= 0 ? lowId(piece.key.slice(hashAt + 1)) : "";
    const nextUnit = laneUnitsByKey.get(keyLow)
      ?? (unitSuffix && (laneUnitsById.get(unitSuffix)?.length === 1) ? laneUnitsById.get(unitSuffix)![0] : undefined);
    const workCandidateIds = [
      unitSuffix,
      keyLow.startsWith("work:") ? keyLow.slice(5).split("#")[0] : "",
      keyLow.startsWith("unit:") ? keyLow.slice(5).split("#")[0] : "",
    ].filter(Boolean);
    const workEntry = workCandidateIds.map(id => workById.get(id)).find((x): x is { work: SchedulerWork; idx: number } => !!x);

    const aliasSet = new Set<string>([keyLow]);
    if (unitSuffix) aliasSet.add(unitSuffix);
    if (nextUnit) {
      aliasSet.add(nextUnit.id);
      if (nextUnit.branch) aliasSet.add(nextUnit.branch);
    }
    if (workEntry) aliasSet.add(lowId(workEntry.work.workId));
    if (keyLow.startsWith("work:")) aliasSet.add(keyLow.slice(5));
    if (keyLow.startsWith("unit:")) aliasSet.add(keyLow.slice(5));
    if (keyLow.startsWith("next:")) {
      const rest = keyLow.split(":").slice(2).join(":");
      if (rest) aliasSet.add(rest);
    }

    const rawDeps = new Set<string>();
    for (const d of nextUnit?.dependsOn ?? []) rawDeps.add(d);
    for (const d of workEntry?.work.dependencies ?? []) rawDeps.add(d);

    const promiseIdx = workEntry ? promiseWorkOrder.get(lowId(workEntry.work.workId)) : unitSuffix ? promiseWorkOrder.get(unitSuffix) : undefined;
    const workCreatedMs = workEntry ? parseMs(workEntry.work.createdAt) : null;
    const histTs = (nextUnit ? historyById.get(nextUnit.id) : undefined)
      ?? (unitSuffix ? historyById.get(unitSuffix) : undefined)
      ?? (workEntry ? historyById.get(lowId(workEntry.work.workId)) : undefined);

    const orderTuple: number[] = promiseIdx !== undefined
      ? [0, promiseIdx]
      : workCreatedMs !== null && workEntry
        ? [1, workCreatedMs, workEntry.idx]
        : nextUnit
          ? [nextUnit.sourceRank, nextUnit.idx]
          : histTs !== undefined
            ? [4, histTs]
            : workEntry
              ? [5, workEntry.idx]
              : [6, 0];

    const title = fullName(
      piece.title,
      [nextUnit?.goal, workEntry?.work.nextAction ? ownerText(workEntry.work.nextAction) : null, ...recordedTitles],
    ).trim() || piece.title;

    const meta = PIECE_STATE_META[piece.state];
    return {
      key: piece.key,
      title,
      meta,
      aliasSet,
      rawDeps: [...rawDeps],
      orderTuple,
    };
  });

  // Sort initially by recorded order, with key as deterministic tie-breaker.
  entries.sort((a, b) => compareOrderTuple(a.orderTuple, b.orderTuple) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  // Build unique alias -> piece index map (ambiguous aliases match nothing so we never draw a wrong link).
  const aliasCounts = new Map<string, number>();
  const aliasOwner = new Map<string, number>();
  entries.forEach((entry, idx) => {
    for (const alias of entry.aliasSet) {
      if (!alias) continue;
      aliasCounts.set(alias, (aliasCounts.get(alias) ?? 0) + 1);
      aliasOwner.set(alias, idx);
    }
  });
  const resolveAlias = (raw: string): number | null => {
    const candidates = [lowId(raw), cleanDepRef(raw)].filter(Boolean);
    for (const c of candidates) {
      if (aliasCounts.get(c) === 1) return aliasOwner.get(c) ?? null;
    }
    return null;
  };

  // Resolve real in-feature edges only (drop missing external refs, self-links, duplicates).
  const rawEdges: { from: number; to: number }[] = [];
  const edgeSeen = new Set<string>();
  entries.forEach((entry, toIdx) => {
    for (const dep of entry.rawDeps) {
      const fromIdx = resolveAlias(dep);
      if (fromIdx === null || fromIdx === toIdx) continue;
      const edgeKey = `${fromIdx}->${toIdx}`;
      if (edgeSeen.has(edgeKey)) continue;
      edgeSeen.add(edgeKey);
      rawEdges.push({ from: fromIdx, to: toIdx });
    }
  });

  // Cycle-safe topological ordering (Kahn's algorithm with recorded-order tie-breaker).
  const n = entries.length;
  const outAdj: number[][] = Array.from({ length: n }, () => []);
  const inDeg = new Array<number>(n).fill(0);
  const edgeKeyOk = new Set<string>();
  for (const e of rawEdges) {
    outAdj[e.from].push(e.to);
    inDeg[e.to] += 1;
    edgeKeyOk.add(`${e.from}->${e.to}`);
  }
  const placed = new Set<number>();
  const topoOrder: number[] = [];
  while (topoOrder.length < n) {
    let pick = -1;
    for (let i = 0; i < n; i++) {
      if (!placed.has(i) && inDeg[i] === 0) { pick = i; break; }
    }
    if (pick === -1) {
      // Break a cycle strictly by recorded order without dropping any piece.
      for (let i = 0; i < n; i++) {
        if (!placed.has(i)) { pick = i; break; }
      }
      // Drop back-edges entering `pick` from still-unplaced nodes.
      for (const e of rawEdges) {
        if (e.to === pick && !placed.has(e.from)) {
          edgeKeyOk.delete(`${e.from}->${e.to}`);
          inDeg[e.to] -= 1;
        }
      }
    }
    placed.add(pick);
    topoOrder.push(pick);
    for (const nxt of outAdj[pick]) {
      if (edgeKeyOk.has(`${pick}->${nxt}`)) inDeg[nxt] -= 1;
    }
  }

  // Re-index pieces into final topological display order.
  const newIndexOfOld = new Array<number>(n);
  topoOrder.forEach((oldIdx, newIdx) => { newIndexOfOld[oldIdx] = newIdx; });

  const edges: PlanPictureEdge[] = [];
  const depsByNew: number[][] = Array.from({ length: n }, () => []);
  for (const e of rawEdges) {
    if (!edgeKeyOk.has(`${e.from}->${e.to}`)) continue;
    const from = newIndexOfOld[e.from];
    const to = newIndexOfOld[e.to];
    if (from === to) continue;
    edges.push({ from, to });
    depsByNew[to].push(from);
  }
  for (const list of depsByNew) list.sort((a, b) => a - b);
  edges.sort((a, b) => a.from - b.from || a.to - b.to);

  // Longest-path layering when real links exist; single wrapping layer when no links exist.
  const hasLinks = edges.length > 0;
  const layerOf = new Array<number>(n).fill(0);
  if (hasLinks) {
    for (const e of edges) {
      if (layerOf[e.to] < layerOf[e.from] + 1) layerOf[e.to] = layerOf[e.from] + 1;
    }
  }
  const layerCount = hasLinks ? Math.max(0, ...layerOf) + 1 : 1;
  const layers: number[][] = Array.from({ length: layerCount }, () => []);

  const counts = { done: 0, working: 0, waiting: 0, todo: 0 };
  const legendByState = new Map<PlanPieceState, PlanPictureLegendItem>();
  const pieces: PlanPicturePiece[] = topoOrder.map((oldIdx, index) => {
    const entry = entries[oldIdx];
    const layer = layerOf[index];
    layers[layer].push(index);
    counts[entry.meta.bucket] += 1;
    const existing = legendByState.get(entry.meta.state);
    if (existing) {
      existing.count += 1;
    } else {
      legendByState.set(entry.meta.state, {
        state: entry.meta.state,
        bucket: entry.meta.bucket,
        symbol: entry.meta.symbol,
        label: entry.meta.stateLabel,
        count: 1,
      });
    }
    return {
      index,
      key: entry.key,
      title: entry.title,
      state: entry.meta.state,
      bucket: entry.meta.bucket,
      stateLabel: entry.meta.stateLabel,
      symbol: entry.meta.symbol,
      dependsOn: depsByNew[index],
      layer,
    };
  });

  const legend = PLAN_PIECE_STATE_ORDER
    .map(state => legendByState.get(state))
    .filter((item): item is PlanPictureLegendItem => !!item);

  return { pieces, edges, layers, hasLinks, counts, legend };
}

/**
 * The one place a feature's stage is decided, so every page that shows it agrees (Feature page, Decide).
 * Rows come from buildFeatureTimeline / buildFeatureTimelineTiming; `linkedWork` is the scheduler work named by activeRow.workIds.
 */
export function featureStageFor({ activeRow, comingRow, finishedRow, timing, linkedWork, live }: {
  activeRow: FeatureRow | null;
  comingRow: ComingRow | null;
  finishedRow: FeatureFinishedRow | null;
  timing: FeatureRowTiming | undefined;
  linkedWork: readonly SchedulerWork[];
  live: boolean;
}): { stageIndex: number; stageId: FeatureStageId; stageTone: FeatureStageTone; subtitle: string } {
  let stageIndex = 1;
  let stageTone: FeatureStageTone = "ok";
  let subtitle = "";

  if (finishedRow) {
    stageIndex = 5;
    stageTone = "done";
    subtitle = finishedRow.endedAt !== null
      ? `${finishedRow.liveWord} ${formatEtTime(finishedRow.endedAt)} ET.`
      : finishedRow.liveWord === "Live since" ? "Live." : "Finished.";
  } else if (comingRow) {
    const meta = COMING_STATE_META[comingStateOf(comingRow)];
    stageIndex = comingRow.source === "proposal" && meta.stageId === "plan"
      ? 0
      : Math.max(0, FEATURE_STAGES.findIndex(s => s.id === meta.stageId));
    stageTone = meta.stageTone;
    subtitle = meta.featureSubtitle;
  } else if (activeRow) {
    const ready = isReadyToTryRow(activeRow);
    const hasStarted = (timing?.startedAt != null) || linkedWork.some(w => ["running", "active", "in-progress"].includes(w.state) || isCheckingWorkState(w.state));
    const checking = !!timing?.isChecking || linkedWork.some(w => isCheckingWorkState(w.state));
    const prefix = live ? "" : "Last known: ";

    const isBlockedOrFrozen = activeRow.state === "errored"
      || (timing?.frozenMs != null && timing.frozenMs > 0)
      || (timing?.agentBadges ?? []).some(b => b.frozen)
      || linkedWork.some(w => w.state === "blocked");
    if (ready) {
      stageIndex = 4;
      stageTone = "warn";
      subtitle = `${prefix}Ready for you to try.`;
    } else if (isBlockedOrFrozen) {
      // An agent that stopped was building, even without a recorded start: the Timeline calls the same row "Building, frozen".
      const wasBuilding = hasStarted || (!timing?.neverStarted && timing?.frozenMs != null && (timing.agentBadges?.length ?? 0) > 0);
      stageIndex = checking ? 3 : wasBuilding ? 2 : 1;
      stageTone = "bad";
      const why = timing?.plainReason
        || plainOwnerReason(activeRow.reason, activeRow.reasonCode)
        || linkedWork.map(w => plainOwnerReason(w.blockReason)).find(Boolean);
      subtitle = why ? `${prefix}${why}` : `${prefix}Stopped or stalled.`;
    } else if (activeRow.state === "needs-owner") {
      stageIndex = checking ? 3 : hasStarted ? 2 : 1;
      stageTone = "warn";
      const parked = linkedWork.length > 0 && linkedWork.every(w => w.state === "held");
      const why = parked ? "Parked. Nothing runs on it until you resume."
        : timing?.plainReason || (activeRow.ask?.text ? plainOwnerReason(activeRow.ask.text) : plainOwnerReason(activeRow.reason, activeRow.reasonCode, { askOpen: true }));
      subtitle = why ? `${prefix}${why}` : `${prefix}Waiting on your answer.`;
    } else if (activeRow.built) {
      // The building step is finished, so it is drawn done; nothing after it has started.
      stageIndex = 2;
      stageTone = "done";
      subtitle = `${prefix}Built, not live yet. Nothing needed from you.`;
    } else if (checking) {
      stageIndex = 3;
      stageTone = "ok";
      subtitle = `${prefix}Being checked. Nothing needed from you.`;
    } else if (activeRow.state === "running" || hasStarted) {
      stageIndex = 2;
      stageTone = "ok";
      subtitle = `${prefix}Being built. Nothing needed from you.`;
    } else {
      stageIndex = 1;
      stageTone = "planned";
      subtitle = `${prefix}Planned. Not started yet.`;
    }
  }

  return { stageIndex, stageId: FEATURE_STAGES[stageIndex].id, stageTone, subtitle };
}

function canonicalFeatureKey(projectId: string, rawKey: string): string {
  if (!rawKey.startsWith("feat:")) return rawKey;
  const canon = resolveCanonicalFeature(projectId, rawKey.slice(5));
  return canon ? `feat:${normalizeFeatureText(canon)}` : rawKey;
}

export function buildFeatureDetailModel(input: {
  featureKey: string;
  projectId: string;
  status: SchedulerStatus | null;
  pending: Parameters<typeof buildFeatureTimeline>[0]["pending"];
  view: TeamView | null | undefined;
  now: number;
  live: boolean;
  suiteProgressItems?: readonly SuiteProgressItem[];
  suiteProgressLive?: boolean;
}): FeatureDetailModel {
  const { featureKey, projectId, status, pending, view, now, live, suiteProgressItems = [], suiteProgressLive = false } = input;
  const views = view ? [view] : [];
  const timeline = buildFeatureTimeline({ status, projectId, pending, views, now });
  const timingData = buildFeatureTimelineTiming({
    status,
    projectId,
    pending,
    views,
    now,
    history: status?.history ?? null,
  });

  const rowByKey = new Map<string, FeatureRow>();
  for (const r of [...timeline.shown, ...timeline.quiet]) rowByKey.set(r.key, r);
  const comingByKey = new Map<string, ComingRow>();
  for (const c of [...timeline.coming, ...timeline.approved]) comingByKey.set(c.key, c);
  const hasKey = (k: string): boolean =>
    rowByKey.has(k) || comingByKey.has(k) || timingData.finishedRows.some(f => f.key === k);
  const canonKey = canonicalFeatureKey(projectId, featureKey);
  const resolvedKey = !hasKey(featureKey) && canonKey !== featureKey && hasKey(canonKey) ? canonKey : featureKey;
  const finishedRow = timingData.finishedRows.find(f => f.key === resolvedKey) ?? null;

  const nameForKey = (k: string): string => {
    const r = rowByKey.get(k);
    if (r) return r.name;
    const c = comingByKey.get(k);
    if (c) return c.name;
    const f = timingData.finishedRows.find(item => item.key === k);
    return f?.name ?? "";
  };
  const linkTo = (k: string): FeatureLinkRef => ({ key: k, name: nameForKey(k) });

  const laneName = (laneId: string): string => {
    const lane = view?.team.lanes.find(l => same(l.id, laneId));
    const name = (lane?.name ?? "").trim();
    // A bare handle ("hub-ui", "@ui") says nothing to the owner.
    return /^@|^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(name) ? "" : name;
  };

  const agentById = new Map<string, Member["agent"]>();
  for (const m of view?.members ?? []) agentById.set(m.agent.id, m.agent);
  for (const lane of view?.lanes ?? []) {
    for (const m of lane.members) agentById.set(m.agent.id, m.agent);
  }

  const activeRow = rowByKey.get(resolvedKey) ?? null;
  const comingRow = !activeRow ? comingByKey.get(resolvedKey) ?? null : null;
  const timing = timingData.rows[resolvedKey];

  if (!activeRow && !comingRow && !finishedRow) {
    return {
      found: false,
      key: resolvedKey,
      title: "Feature",
      subtitle: "",
      waveNumber: null,
      stageIndex: 0,
      stageId: "idea",
      stageTone: "planned",
      canTryEarly: false,
      tryLabel: "Try it early",
      planText: null,
      planPicture: EMPTY_PLAN_PICTURE,
      workers: [],
      events: [],
      spend: null,
      touches: null,
      waitsFor: [],
      holdsUp: [],
      holdUp: null,
      outputs: [],
      touchesText: null,
      workIds: [],
      proposalId: null,
      proposalRevision: null,
      // The name is unknown here, so the id is the only way for the Overlord to tell which one is meant.
      askContext: `About a feature that would not open (its id is ${featureKey.replace(/^.*:/, "")}): `,
    };
  }

  const projectWork = (status?.work ?? []).filter(w => !projectId || same(w.project, projectId));
  const workIds = new Set<string>(activeRow?.workIds ?? []);
  if (resolvedKey.startsWith("work:")) workIds.add(resolvedKey.slice("work:".length));
  const linkedWork = projectWork.filter(w => workIds.has(w.workId));

  const projectWave = projectId ? status?.projects[projectId.toLowerCase()]?.waveNumber : undefined;
  const workWave = linkedWork.map(w => w.waveNumber).find((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0);
  const waveNumber = workWave ?? (typeof projectWave === "number" && Number.isSafeInteger(projectWave) && projectWave > 0 ? projectWave : null);


  const listName = activeRow?.name ?? comingRow?.name ?? finishedRow?.name ?? "Feature";
  const title = fullName(listName, [...linkedWork.map(w => w.nextAction), ...(status?.promises ?? []).filter(p => same(p.project, projectId)).map(p => p.title)]);

  const suiteMatch = activeRow && suiteProgressItems.length > 0
    ? matchSuiteProgressForSelection({
        items: suiteProgressItems,
        projectId,
        rowKey: activeRow.key,
        rowWorkIds: [...workIds],
        rowAgentIds: activeRow.agentIds,
        work: projectWork,
        agents: [...agentById.values()],
      })
    : null;
  const projected = projectTimingForSuiteMatch({
    timing,
    row: activeRow,
    matched: suiteMatch,
    agentsById: agentById,
    now,
    feedLive: suiteProgressLive,
  });
  const effectiveTiming = projected.timing;

  const { stageIndex, stageId, stageTone, subtitle } = featureStageFor({ activeRow, comingRow, finishedRow, timing: effectiveTiming, linkedWork, live });
  const canTryEarly = stageIndex >= 2;
  const tryLabel = stageIndex >= 4 ? "Try it" : "Try it early";

  const normCmp = (s: string) => s.trim().toLowerCase().replace(/[.!?]+$/, "").replace(/\s+/g, " ");
  const candidates = [
    ...linkedWork.map(w => ownerText(w.nextAction)),
    activeRow?.next?.trim() ?? "",
  ].filter(Boolean);
  const planCandidate = candidates.find(c => normCmp(c) !== normCmp(title)) ?? "";
  const planText = planCandidate || null;

  const proposalIds = proposalIdsFor(resolvedKey, linkedWork, status, projectId);
  const proposalId = proposalIds.length === 1 ? proposalIds[0] : null;
  const proposalPromises = (status?.promises ?? []).filter(p => same(p.project, projectId) && proposalIdOf(p.proposalId) === proposalId);

  const effectiveTimingData = projected.clearedQuietFrozen && effectiveTiming
    ? { ...timingData, rows: { ...timingData.rows, [resolvedKey]: effectiveTiming } }
    : timingData;
  const planPicture = buildPlanPicture({
    resolvedKey,
    proposalId,
    projectId,
    status,
    timingData: effectiveTimingData,
    view,
  });

  const workers = buildWorkerItems(activeRow, effectiveTiming, agentById);
  const events = buildEventsForWork(linkedWork, timing, finishedRow?.endedAt ?? null, now, activeRow?.built?.lastAt ?? null);
  const spend = computeSpend(linkedWork);

  const laneIds = activeRow
    ? activeRow.laneIds
    : comingRow?.laneId
      ? [comingRow.laneId]
      : [...new Set(linkedWork.map(w => w.lane).filter(Boolean))];
  // "Part of VibeSquad" on VibeSquad's own page says nothing, and "lane" is our word, not the owner's.
  const projectName = view?.team.name ?? projectId;
  const lanes = [...new Set(laneIds.map(id => laneName(id).replace(/\s+lane$/i, "")).filter(n => n && !same(n, projectName)))];
  // A finished feature holds nothing up any more.
  const unfinished = (k: string) => rowByKey.has(k) || comingByKey.has(k);
  const waitsForRefs = (timing?.dependsOn ?? []).filter(unfinished).map(linkTo).filter(x => x.name);
  const holdsUpRefs = finishedRow && !activeRow ? [] : (timing?.holdsUp ?? []).filter(unfinished).map(linkTo).filter(x => x.name);
  const waitsFor = waitsForRefs.map(x => x.name);
  const holdsUp = holdsUpRefs.map(x => x.name);
  const touches = (lanes.length > 0 || waitsFor.length > 0 || holdsUp.length > 0)
    ? { lanes, waitsFor, holdsUp }
    : null;

  return {
    found: true,
    key: resolvedKey,
    title,
    subtitle,
    waveNumber,
    stageIndex,
    stageId,
    stageTone,
    canTryEarly,
    tryLabel,
    planText,
    planPicture,
    workers,
    events,
    spend,
    touches,
    waitsFor: waitsForRefs,
    holdsUp: holdsUpRefs,
    holdUp: buildHoldUp({ activeRow, comingRow, stageId, stageTone, linkedWork, waitsFor: waitsForRefs, lastSignAt: effectiveTiming?.lastSignAt ?? null, now }),
    outputs: buildOutputs({ featureKey: resolvedKey, linkedWork, promises: proposalId ? proposalPromises : [], status, finishedRow, now }),
    touchesText: touches ? touchesSentences(touches) : null,
    workIds: linkedWork.map(w => w.workId),
    proposalId,
    proposalRevision: Math.max(0, ...proposalPromises.map(p => p.revision ?? 0)) || null,
    askContext: `About "${title}": `,
    suiteProgress: suiteMatch,
  };
}
