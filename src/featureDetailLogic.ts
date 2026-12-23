// Pure data model for the Feature detail page (docs/PLAN_FINAL_MOCK_1222.md, Block B3, mock 03-feature).
// Strictly reuses featureTimelineLogic + featureTimelineTiming + SchedulerStatus — no new server fields.
// Sections without real data (e.g. diagram, cost split) are omitted. The full plan text is loaded by featurePageActions.ts.
import { buildFeatureTimeline, type ComingRow, type FeatureRow } from "./featureTimelineLogic.ts";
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
import { formatTokens, formatUsd, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic.ts";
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
  workers: FeatureWorkerItem[];
  events: FeatureTimelineEvent[];
  spend: { usd: number | null; tokens: number | null; usdLabel: string | null; tokensLabel: string | null } | null;
  touches: { lanes: string[]; waitsFor: string[]; holdsUp: string[] } | null;
  /** `touches` as plain sentences. */
  touchesText: string | null;
  /** Scheduler work behind this feature: what Park would hold. */
  workIds: string[];
  /** The one proposal behind this feature, for its full plan text. Null when none or more than one is recorded. */
  proposalId: string | null;
  proposalRevision: number | null;
  askContext: string;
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
  if (actor !== "scheduler") return summary;
  if (/^(hold|hold (card|lane|all) \(Shell v2\))$/i.test(summary)) return "Put on hold";
  if (/^park$/i.test(summary)) return "Parked";
  return summary;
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

function buildEventsForWork(
  workRows: readonly SchedulerWork[],
  timing: FeatureRowTiming | undefined,
  endedAt: number | null,
  now: number,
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
      push(parseMs(w.retired.ts), outcome === "landed" || outcome === "done" ? "Finished" : outcome ? `Stopped (${outcome})` : "Stopped");
    }
  }

  if (raw.length === 0) {
    if (timing?.startedAt != null) push(timing.startedAt, "Work started");
    if (endedAt != null) push(endedAt, "Finished");
  }

  raw.sort((a, b) => b.ts - a.ts);
  return raw.slice(0, 12).map(ev => ({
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
    else if (status === "idle") activity = "Idle";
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
    stageIndex = comingRow.source === "proposal" ? 0 : 1;
    stageTone = comingRow.awaitingOwnerOk ? "warn" : "planned";
    subtitle = comingRow.awaitingOwnerOk
      ? "Planned. Needs your OK to start."
      : "Planned. Not started yet.";
  } else if (activeRow) {
    const ready = isReadyToTryRow(activeRow);
    const hasStarted = (timing?.startedAt != null) || linkedWork.some(w => ["running", "active", "in-progress", "review", "in-review", "evidence-ready"].includes(w.state));
    const checking = !!timing?.isChecking || linkedWork.some(w => ["review", "in-review", "evidence-ready"].includes(w.state));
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
      stageIndex = checking ? 3 : hasStarted ? 2 : 1;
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

export function buildFeatureDetailModel(input: {
  featureKey: string;
  projectId: string;
  status: SchedulerStatus | null;
  pending: Parameters<typeof buildFeatureTimeline>[0]["pending"];
  view: TeamView | null | undefined;
  now: number;
  live: boolean;
}): FeatureDetailModel {
  const { featureKey, projectId, status, pending, view, now, live } = input;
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
  const finishedRow = timingData.finishedRows.find(f => f.key === featureKey) ?? null;

  const nameForKey = (k: string): string => {
    const r = rowByKey.get(k);
    if (r) return r.name;
    const c = comingByKey.get(k);
    if (c) return c.name;
    const f = timingData.finishedRows.find(item => item.key === k);
    if (f) return f.name;
    return k;
  };

  const laneName = (laneId: string): string => {
    const lane = view?.team.lanes.find(l => same(l.id, laneId));
    return lane?.name || laneId;
  };

  const agentById = new Map<string, Member["agent"]>();
  for (const m of view?.members ?? []) agentById.set(m.agent.id, m.agent);
  for (const lane of view?.lanes ?? []) {
    for (const m of lane.members) agentById.set(m.agent.id, m.agent);
  }

  const activeRow = rowByKey.get(featureKey) ?? null;
  const comingRow = !activeRow ? comingByKey.get(featureKey) ?? null : null;
  const timing = timingData.rows[featureKey];

  if (!activeRow && !comingRow && !finishedRow) {
    return {
      found: false,
      key: featureKey,
      title: "Feature",
      subtitle: "",
      waveNumber: null,
      stageIndex: 0,
      stageId: "idea",
      stageTone: "planned",
      canTryEarly: false,
      tryLabel: "Try it early",
      planText: null,
      workers: [],
      events: [],
      spend: null,
      touches: null,
      touchesText: null,
      workIds: [],
      proposalId: null,
      proposalRevision: null,
      askContext: `About feature ${featureKey}: `,
    };
  }

  const projectWork = (status?.work ?? []).filter(w => !projectId || same(w.project, projectId));
  const workIds = new Set<string>(activeRow?.workIds ?? []);
  if (featureKey.startsWith("work:")) workIds.add(featureKey.slice("work:".length));
  const linkedWork = projectWork.filter(w => workIds.has(w.workId));

  const projectWave = projectId ? status?.projects[projectId.toLowerCase()]?.waveNumber : undefined;
  const workWave = linkedWork.map(w => w.waveNumber).find((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0);
  const waveNumber = workWave ?? (typeof projectWave === "number" && Number.isSafeInteger(projectWave) && projectWave > 0 ? projectWave : null);

  const title = activeRow?.name ?? comingRow?.name ?? finishedRow?.name ?? "Feature";

  const { stageIndex, stageId, stageTone, subtitle } = featureStageFor({ activeRow, comingRow, finishedRow, timing, linkedWork, live });
  const canTryEarly = stageIndex >= 2;
  const tryLabel = stageIndex >= 4 ? "Try it" : "Try it early";

  const normCmp = (s: string) => s.trim().toLowerCase().replace(/[.!?]+$/, "").replace(/\s+/g, " ");
  const candidates = [
    ...linkedWork.map(w => w.nextAction?.trim() ?? ""),
    activeRow?.next?.trim() ?? "",
  ].filter(Boolean);
  const planCandidate = candidates.find(c => normCmp(c) !== normCmp(title)) ?? "";
  const planText = planCandidate || null;

  const proposalIds = proposalIdsFor(featureKey, linkedWork, status, projectId);
  const proposalId = proposalIds.length === 1 ? proposalIds[0] : null;
  const proposalPromises = (status?.promises ?? []).filter(p => same(p.project, projectId) && proposalIdOf(p.proposalId) === proposalId);

  const workers = buildWorkerItems(activeRow, timing, agentById);
  const events = buildEventsForWork(linkedWork, timing, finishedRow?.endedAt ?? null, now);
  const spend = computeSpend(linkedWork);

  const laneIds = activeRow
    ? activeRow.laneIds
    : comingRow?.laneId
      ? [comingRow.laneId]
      : [...new Set(linkedWork.map(w => w.lane).filter(Boolean))];
  const lanes = [...new Set(laneIds.map(laneName).filter(Boolean))];
  const waitsFor = (timing?.dependsOn ?? []).map(nameForKey).filter(Boolean);
  const holdsUp = (timing?.holdsUp ?? []).map(nameForKey).filter(Boolean);
  const touches = (lanes.length > 0 || waitsFor.length > 0 || holdsUp.length > 0)
    ? { lanes, waitsFor, holdsUp }
    : null;

  return {
    found: true,
    key: featureKey,
    title,
    subtitle,
    waveNumber,
    stageIndex,
    stageId,
    stageTone,
    canTryEarly,
    tryLabel,
    planText,
    workers,
    events,
    spend,
    touches,
    touchesText: touches ? touchesSentences(touches) : null,
    workIds: linkedWork.map(w => w.workId),
    proposalId,
    proposalRevision: Math.max(0, ...proposalPromises.map(p => p.revision ?? 0)) || null,
    askContext: `About "${title}": `,
  };
}
