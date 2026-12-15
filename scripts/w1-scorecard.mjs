#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  countClarificationClusters, countDeskReasks, decisionCards, parseTrustArgs, readComms, readGlobalBootLogs, readLogs, scrubSample,
} from './audit-trust.mjs';
import { isDecisionApproval, isSystemNotice, REPORT_EVIDENCE } from './audit-owner-stamps.mjs';
import { createCommsLabeler, labelComms, summarizeLabels } from './comms-labeler.mjs';
import { isHubLane, loadTeamsRegistry, resolveLaneQuery } from '../server/identity.mjs';
import { readLaneCodes, readUsageLedger } from '../server/providers-catalog.mjs';
import { readJsonFileWithBom } from '../server/user-settings.mjs';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const UNIT = 'plan (proxy)';
const PLAN_FILENAME = /\bPLAN_[\w-]+\.md\b/gi;
const PLAN_PATH = /\bdocs[\\/]PLAN_[\w./\\-]+\.md\b/gi;
const PRESENTATION = new Set(['clarify', 'reformat', 'missing-options', 'repeat-answered']);
const MANUAL_STEP = /^(?:(?:i (?:just |manually )?|i (?:had to|went ahead and|will|['’]ll) )(?:(?:manually |just )?(?:git |vs ))?(?:restart(?:ed)?|push(?:ed)?|merg(?:e|ed))|(?:\/restart|(?:git (?:push|merge)|vs (?:restart|push|merge))))\b/i;
const NEW_IDEA = /^(?:new idea\b|idea:\s|what if\b|i have an idea\b)/i;
const byTime = (a, b) => a.ts - b.ts;
const laneKey = ({ squad, lane }) => JSON.stringify([squad, lane]);
const inWindow = (ts, { since, until }) => ts >= since && ts < until;
const date = (ts) => new Date(ts).toISOString();
const isRootLane = (squad, lane) => lane === 'hub' || lane === squad;
const HISTORICAL_CODES = {
  bug: 'bug-chaser', per: 'perfection', rel: 'release-desk', pto: 'playtest-overlay',
  vj: 'versioned-judgments', sp: 'structured-proposals', des: 'desk', bor: 'boring-mode',
  conf: 'conference', usa: 'usage', stu: 'studio-scheduler', mao: 'model-agnostic-ops',
};

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function normalizePlan(value) {
  const normalized = path.posix.normalize(value.replaceAll('\\', '/'));
  const docs = /(?:^|\/)(docs\/PLAN_[\w./-]+\.md)$/i.exec(normalized);
  if (docs) return docs[1];
  return /^(?!\.\.\/)[\w.-]+(?:\/[\w.-]+)*\.md$/i.test(normalized) ? normalized : null;
}

function planPaths(entry) {
  const text = [entry.text, ...(entry.refs ?? [])].filter(Boolean).join(' ');
  const paths = [
    entry.plan,
    ...[...text.matchAll(PLAN_FIELD)].map((match) => match[1] ?? match[2]),
    ...(text.match(PLAN_PATH) ?? []),
  ];
  return new Set(paths.filter((value) => typeof value === 'string').map(normalizePlan).filter(Boolean));
}

function references(entry) {
  return [entry.text, ...(entry.refs ?? [])].filter(Boolean).join(' ');
}

const normalizeBranch = (branch) => branch.replace(/^refs\/heads\//, '');

function branchNames(entry) {
  return [entry.branch, ...[...references(entry).matchAll(/\bbranch=([\w./-]+)/gi)].map((match) => match[1])]
    .filter(Boolean).map(normalizeBranch);
}

const LEAD_TRANSFER = /^lead rn-[0-9a-f]+ -> rn-[0-9a-f]+/i;
const PLAN_FIELD = /\bplan=(?:["`']([^"`']+)["`']|([^\s,;)`]+))/gi;
const LIFECYCLE_TYPES = new Set(['done', 'blocker', 'needs-you', 'decision']);
const isFailed = (entry) => entry.pass === false || /\bFAIL\b/i.test(entry.text ?? '');
const isPass = (entry) => entry.type === 'done' && !isFailed(entry) &&
  (entry.pass === true || /\bPASS\b/i.test(entry.text ?? ''));
const isComplete = (entry, record) => {
  if (isPass(entry)) return true;
  if (isFailed(entry) || !['decision', 'done'].includes(entry.type)) return false;
  const text = (entry.text ?? '').replace(/^\(auto\)\s*/i, '');
  // Leads log both verdict-first ("Bug15 PASS PLAN_…") and subject-first verdicts.
  const verdictSubject = /^(?:\S+\s+)?PASS\s+([\w./-]+)/i.exec(text)?.[1] ??
    /^([\w./-]+)\s+(?:PASS|merged|completed?)\b/i.exec(text)?.[1];
  return Boolean(verdictSubject && matchingPlan({ text: verdictSubject }, [record])) ||
    /^(?:PASS|Merged)\b/i.test(text) ||
    (entry.type === 'done' && /\b(?:merged|completed?)\b/i.test(text)) ||
    /\b(?:plan|phase \d+|P\d+)(?: [\w-]+)? (?:complete|completed|PASS)\b/i.test(text);
};
const shas = (entry) => (references(entry).match(/\b[0-9a-f]{7,40}\b/gi) ?? []).map((sha) => sha.toLowerCase());

function matchingPlan(entry, plans, { allowSlug = true } = {}) {
  const paths = new Set([...planPaths(entry)].map((plan) => plan.toLowerCase()));
  if (paths.size) return plans.find(({ plan }) => paths.has(plan.toLowerCase()));
  const words = new Set((references(entry).match(/[\w./-]+/g) ?? [])
    .map((word) => normalizeBranch(word.replace(/\.+$/, ''))));
  for (const branch of branchNames(entry)) words.add(branch);
  const slugs = new Set([...words].map((word) => word.toLowerCase().replaceAll('-', '_')));
  return plans.find(({ plan, branches }) => (allowSlug && slugs.has(path.basename(plan).replace(/\.md$/i, '').toLowerCase().replaceAll('-', '_'))) ||
    [...(branches ?? [])].some((branch) => words.has(branch)));
}

function handoffPlan(entry) {
  if (entry.type !== 'handoff' || !entry.lane || LEAD_TRANSFER.test(entry.text ?? '')) return null;
  if (entry.plan) return normalizePlan(entry.plan);
  const field = [...references(entry).matchAll(PLAN_FIELD)][0];
  if (field) return normalizePlan(field[1] ?? field[2]);
  if (/^buddy -> lead\b/i.test(entry.text ?? '')) return planPaths(entry).values().next().value;
  return null;
}

function hubPush(entry, resolveLane, isRoot) {
  if (entry.type !== 'decision' || !isRoot(entry.squad, entry.lane)) return null;
  const text = (entry.text ?? '').replace(/^\(auto\)\s*/i, '');
  const match = /^(?:Pushed|Merged and pushed)\b(?:\s+@([\w-]+))?/i.exec(text) ??
    (/ to origin\/(?:master|main)\b/i.test(text) ? /^Merged\s+@([\w-]+)/i.exec(text) : null);
  if (!match) return null;
  return { lane: match[1] ? resolveLane(entry.squad, match[1]) : null };
}

function planLifecycle(logs, { since, until }, resolveLane, isRoot) {
  const cohort = new Map();
  const lanes = new Map();
  for (const entry of logs) {
    if (entry.ts < since) continue;
    const lane = laneKey(entry);
    const plan = handoffPlan(entry);
    if (plan) {
      const key = JSON.stringify([lane, plan.toLowerCase()]);
      if (!cohort.has(key)) {
        cohort.set(key, { plan, squad: entry.squad, lane: entry.lane, handoffAt: entry.ts,
          doneAt: null, pushedAt: null, lastState: 'handoff', branches: new Set(), hashes: [], handoffs: [] });
      }
      const record = cohort.get(key);
      record.handoffs.push(entry.ts);
      for (const branch of branchNames(entry)) record.branches.add(branch);
      const recent = lanes.get(lane) ?? new Set();
      recent.delete(record);
      recent.add(record);
      lanes.set(lane, recent);
      continue;
    }
    if (!LIFECYCLE_TYPES.has(entry.type)) continue;
    const push = hubPush(entry, resolveLane, isRoot);
    if (push) {
      const candidates = push.lane ? [...(lanes.get(laneKey({ ...entry, lane: push.lane })) ?? [])].reverse() :
        [...cohort.values()].filter((record) => record.squad === entry.squad).reverse();
      const paths = planPaths(entry);
      const hashes = shas(entry);
      const record = matchingPlan(entry, candidates, { allowSlug: false }) || (!paths.size && candidates.find((candidate) =>
        candidate.hashes.some((hash) => hashes.some((sha) => hash.startsWith(sha) || sha.startsWith(hash)))));
      if (record) record.pushedAt ??= entry.ts;
      continue;
    }
    const record = matchingPlan(entry, [...(lanes.get(lane) ?? [])].reverse());
    if (!record) continue;
    record.lastState = entry.type === 'done' ? 'done without PASS' : entry.type;
    if (isComplete(entry, record)) {
      if (isPass(entry)) record.doneAt ??= entry.ts;
      for (const branch of branchNames(entry)) record.branches.add(branch);
      record.hashes.push(...shas(entry));
    }
  }

  return [...cohort.values()].map(({ branches, hashes, lastState, ...plan }) => {
    const { handoffAt, doneAt, pushedAt } = plan;
    const status = pushedAt !== null ? 'pushed' : doneAt !== null ? 'done' : 'unfinished';
    return { ...plan, status, lastState: status === 'pushed' ? 'pushed' : status === 'done' ? 'done PASS' : lastState,
      ageMs: (pushedAt ?? doneAt ?? until) - handoffAt };
  });
}

function replyLaneHints(reply, squad, identities) {
  if (!reply) return [];
  const hints = [];
  function addRecipient(id) {
    const identity = identities.get(id);
    if (identity?.squad === squad) hints.push(identity.lane);
  }
  const shellDispatch = /\bvs\s+(?:send|spawn(?:_worker)?)[^\n;]*/gi;
  const destinations = /(?:--lane(?:=|\s+)|\bto\s+)[`"']?(@?[\w-]+)/gi;
  function scanDestinations(text) {
    for (const [, lane] of text.matchAll(destinations)) hints.push(lane);
  }
  // Text dispatches need routing language. A general mention in a reply is not a handoff.
  for (const match of reply.text.matchAll(/\b(?:send(?:ing|s)?|sent|spawn(?:ed|ing|s)?|rout(?:e|ed|ing)|dispatch(?:ed|ing)?)\b[^\n.!?]*|--lane(?:=|\s+)[`"']?@?[\w-]+|\bto\s+[`"']?@[\w-]+/gi)) {
    scanDestinations(match[0]);
    for (const [handle] of match[0].matchAll(/@[\w-]+/g)) hints.push(handle);
    for (const [id] of match[0].matchAll(/\brn-[\da-f]+\b/g)) addRecipient(id);
  }
  for (const call of reply.calls) {
    const name = call.name ?? '';
    const args = call.input ?? call.arguments ?? {};
    if (/(?:^|\s|__|\.)(?:send|spawn_worker)$/i.test(name)) {
      const lane = args.lane ?? args.laneId ?? args.labels?.lane;
      if (typeof lane === 'string') hints.push(lane);
      addRecipient(args.id ?? args.to ?? args.agentId ?? args.targetId);
    }
    const command = call.command ?? args.cmd ?? args.command ?? name;
    if (typeof command !== 'string') continue;
    for (const [dispatch] of command.matchAll(shellDispatch)) {
      scanDestinations(dispatch);
      const recipient = /^vs\s+send\s+[`"']?([\w-]+)/i.exec(dispatch)?.[1];
      if (recipient) addRecipient(recipient);
    }
  }
  return hints;
}

function attributeInputs(ownerInputs, plans, { until, resolveLane, isRoot, identities }) {
  const squads = groupBy(plans, ({ squad }) => squad);
  const assigned = new Map();
  for (const input of ownerInputs) {
    const { squad, lane, ts, text = '', nextReply } = input;
    const candidates = (squads.get(squad) ?? []).filter((plan) =>
      plan.handoffAt <= ts && ts < (plan.pushedAt ?? plan.doneAt ?? until));
    const recent = (plan) => plan.handoffs.findLast((at) => at <= ts);
    candidates.sort((a, b) => recent(b) - recent(a) || b.handoffAt - a.handoffAt);

    const paths = new Set([...planPaths(input)].map((plan) => plan.toLowerCase()));
    const filenames = new Set((text.match(PLAN_FILENAME) ?? []).map((filename) => filename.toLowerCase()));
    const namesPlan = paths.size || filenames.size;
    const direct = candidates.filter((plan) => plan.lane === lane);
    const eligible = namesPlan ? candidates.filter(({ plan }) => paths.size
      ? paths.has(plan.toLowerCase()) : filenames.has(path.basename(plan).toLowerCase())) : candidates;
    const inLane = (hints) => {
      const lanes = new Set(hints.map((hint) => resolveLane(squad, hint.replace(/^@/, ''))));
      const matching = eligible.filter((plan) => lanes.has(plan.lane));
      return new Set(matching.map((plan) => plan.lane)).size === 1 ? matching[0] : undefined;
    };
    const named = (text.match(/@?[\w-]+/g) ?? [])
      .filter((word) => word.startsWith('@') || eligible.some((plan) => plan.lane === word.toLowerCase()));
    const plan = (namesPlan && eligible.length === 1 ? eligible[0] : undefined) ??
      (!isRoot(squad, lane) ? (namesPlan ? inLane([lane]) : matchingPlan(input, direct) ?? direct[0]) : undefined) ??
      inLane(named) ?? inLane(replyLaneHints(nextReply, squad, identities)) ?? null;
    if (!assigned.has(plan)) assigned.set(plan, []);
    assigned.get(plan).push(input);
  }
  return assigned;
}

function stallResolutions(entries, merges = []) {
  const resolved = groupBy([
    ...entries.filter((entry) => entry.type === 'decision' || isPass(entry)),
    ...merges.map((merge) => ({ ...merge, ts: merge.mergedAtMs })),
  ].sort(byTime), ({ lane }) => lane);
  const stalls = [];
  for (const entry of entries) {
    if (entry.type !== 'blocker' && entry.type !== 'needs-you' && !(entry.type === 'done' && isFailed(entry))) continue;
    const next = resolved.get(entry.lane)?.find(({ ts }) => ts > entry.ts);
    if (next) stalls.push({ lane: entry.lane, stalledAt: entry.ts, unblockedAt: next.ts });
  }
  return stalls;
}

function readBootEvents(logs) {
  const seen = new Set();
  return logs.flatMap(({ type, text, ts, lane }) => {
    if (type !== 'metric' || typeof text !== 'string' || !text.startsWith('boot-size ')) return [];
    const key = JSON.stringify([lane, ts, text.slice(0, 60)]);
    if (seen.has(key)) return [];
    seen.add(key);
    const kv = Object.fromEntries([...text.matchAll(/(\w+)=(\S+)/g)].map(([, key, value]) => [key, value]));
    return [{ ts, kv }];
  });
}

function perPlan(counts) {
  const total = counts.reduce((sum, count) => sum + count, 0);
  const ordered = counts.slice().sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return {
    total,
    mean: ordered.length ? total / ordered.length : null,
    median: ordered.length ? (ordered[middle] + ordered[Math.floor((ordered.length - 1) / 2)]) / 2 : null,
  };
}

function countBoots(events, window) {
  const over8k = events.filter(({ ts, kv }) => {
    const chars = Number(kv.total ?? kv.chars);
    const tokens = Number(kv.estTok ?? Math.ceil(chars / 4));
    return inWindow(ts, window) && kv.role === 'worker' && Number.isFinite(chars) && tokens > 8000;
  }).length;
  return { over8k, perDay: over8k / ((window.until - window.since) / DAY), target: 0 };
}

/** Pure scorecard over normalized trust events, epoch-ms timestamps, and boot metric events. */
export function computeW1Scorecard({
  window, logs = [], inputs = [], evidence = [], cards = [], merges = [], bootEvents = readBootEvents(logs),
  resolveLane = (_squad, lane) => lane.toLowerCase(), isRoot = isRootLane, identities = new Map(),
  classifyAvoidableNeedsYou = () => false,
}) {
  const canonical = (row) => ({ ...row, lane: resolveLane(row.squad, row.lane ?? '') });
  const orderedLogs = logs.filter((entry) => entry.ts < window.until).map(canonical).sort(byTime);
  const plans = planLifecycle(orderedLogs, window, resolveLane, isRoot);
  const ownerInputs = inputs.filter((input) => inWindow(input.ts, window)).map(canonical).sort(byTime);
  const attributed = attributeInputs(ownerInputs, plans, { until: window.until, resolveLane, isRoot, identities });
  const reports = groupBy([...evidence, ...orderedLogs.filter((entry) =>
    !isSystemNotice(entry.text ?? '') && (['commit', 'report', 'output', 'done'].includes(entry.type) ||
      (entry.type === 'decision' && REPORT_EVIDENCE.test(entry.text ?? ''))))].map(canonical).sort(byTime), laneKey);
  const mergeGroups = groupBy(merges.filter((row) => row.mergedAtMs < window.until)
    .map(canonical).sort((a, b) => a.mergedAtMs - b.mergedAtMs), (row) => row.squad);
  const stalls = groupBy([...groupBy(orderedLogs, (row) => row.squad)].flatMap(([squad, rows]) =>
    stallResolutions(rows, mergeGroups.get(squad)).map((stall) => ({ ...stall, squad }))), laneKey);

  function classifyInputs(rows, { start, end, lane, plan }) {
    const laneReports = reports.get(lane) ?? [];
    let reportIndex = 0;
    let lastReport = start;
    const rescues = [];
    let steeringCount = 0;
    for (const input of rows) {
      while (laneReports[reportIndex]?.ts <= input.ts) {
        lastReport = Math.max(lastReport, laneReports[reportIndex++].ts);
      }
      const { ts, bucket, sub, text = '', agentId } = input;
      const stalled = (stalls.get(lane) ?? []).some(({ stalledAt, unblockedAt }) =>
        stalledAt <= ts && unblockedAt > ts && unblockedAt <= end && unblockedAt - ts <= 30 * MINUTE);
      const approved = sub === 'approval' || isDecisionApproval(text);
      const steering = approved || ['revise', 'perspective'].includes(bucket) || sub === 'directive' ||
        sub === 'new-idea' || (bucket === 'other' && sub == null && NEW_IDEA.test(text.trim()));
      let kind;
      if (!approved && MANUAL_STEP.test(text.trim())) kind = 'manual-agent-step';
      else if (classifyAvoidableNeedsYou(input, plan)) kind = 'avoidable-needs-you';
      else if (steering) steeringCount++;
      else if (bucket === 'presentation' && PRESENTATION.has(sub)) kind = sub;
      else if (bucket === 'misunderstood') kind = 'misunderstood';
      else if (sub === 'status' && ts - lastReport >= 120 * MINUTE) kind = 'status-nag';
      else if (stalled) kind = 'stall-unblock';
      if (kind) rescues.push({ kind, ts, agentId, snippet: scrubSample(text) });
    }
    return { rescues, steeringCount };
  }

  for (const plan of plans) {
    Object.assign(plan, classifyInputs(attributed.get(plan) ?? [], {
      start: plan.handoffAt, end: plan.pushedAt ?? plan.doneAt ?? window.until, lane: laneKey(plan), plan,
    }));
  }
  const unmatched = attributed.get(null) ?? [];
  const squadLevel = { rescues: 0, steering: 0, rescueItems: [] };
  for (const [lane, rows] of groupBy(unmatched, laneKey)) {
    const result = classifyInputs(rows, { start: window.since, end: window.until, lane, plan: null });
    squadLevel.rescues += result.rescues.length;
    squadLevel.steering += result.steeringCount;
    squadLevel.rescueItems.push(...result.rescues);
  }
  squadLevel.rescueItems.sort(byTime);

  const startingCohort = plans.length;
  const donePassCount = plans.filter((plan) => plan.doneAt !== null).length;
  const pushedCount = plans.filter((plan) => plan.pushedAt !== null).length;
  const reversals = ownerInputs.filter((input) => input.bucket === 'reversal').length;
  const deskReasks = countDeskReasks(cards.map(canonical), window);
  const rescuesPerAcceptedPlan = perPlan(plans.map((plan) => plan.rescues.length));
  const totalRescues = rescuesPerAcceptedPlan.total + squadLevel.rescues;
  return {
    unit: UNIT,
    window: { since: date(window.since), untilExclusive: date(window.until) },
    startingCohort,
    donePassCount,
    donePassShare: startingCohort ? donePassCount / startingCohort : null,
    pushedCount,
    pushedShare: startingCohort ? pushedCount / startingCohort : null,
    unfinished: plans.filter(({ status }) => status === 'unfinished')
      .map(({ plan, lane, ageMs, lastState }) => ({ plan, lane, ageMs, lastState })),
    attribution: {
      attributed: ownerInputs.length - unmatched.length, total: ownerInputs.length, unattributed: unmatched.length,
      unattributedShare: ownerInputs.length ? unmatched.length / ownerInputs.length : null,
    },
    squadLevel,
    rescuesPerAcceptedPlan,
    rescuesIncludingSquadLevel: { mean: startingCohort ? totalRescues / startingCohort : null, total: totalRescues },
    steeringPerAcceptedPlan: perPlan(plans.map((plan) => plan.steeringCount)),
    reopenedJudgments: { total: reversals + deskReasks, reversals, deskReasks },
    repeatedClarifications: countClarificationClusters(ownerInputs),
    briefGuard: countBoots(bootEvents, window),
    plans: plans.map(({ handoffs, ...plan }) => plan),
  };
}

export function formatW1Scorecard(report) {
  const number = (value) => value === null ? 'n/a' : Number(value.toFixed(2)).toString();
  const percent = (value) => value === null ? 'n/a' : number(value * 100) + '%';
  const rate = ({ mean, median, total }) => `mean ${number(mean)}, median ${number(median)}, total ${total}`;
  const { reopenedJudgments: reopened, briefGuard, agreement, attribution, squadLevel, rescuesIncludingSquadLevel } = report;
  const haiku = agreement?.total ?? 0;
  return [
    `unit: ${report.unit}`,
    `Attributed ${attribution.attributed}/${attribution.total} inputs (${percent(attribution.unattributedShare)} unattributed -> squad-level)`,
    `Haiku-labeled ${haiku}/${attribution.total} (${percent(attribution.total ? haiku / attribution.total : null)})`,
    `Rescues per accepted plan: ${rate(report.rescuesPerAcceptedPlan)} | Steering per accepted plan: ${rate(report.steeringPerAcceptedPlan)}`,
    `Including squad-level rescues: mean ${number(rescuesIncludingSquadLevel.mean)}, total ${rescuesIncludingSquadLevel.total} (squad-level: ${squadLevel.rescues})`,
    `Starting cohort: ${report.startingCohort} | Done PASS: ${report.donePassCount} (${percent(report.donePassShare)}) | Pushed: ${report.pushedCount} (${percent(report.pushedShare)})`,
    `Unfinished: ${report.unfinished.length}`,
    ...report.unfinished.map(({ plan, lane, ageMs, lastState }) => `  ${plan} [${lane}] ${number(ageMs / DAY)}d, ${lastState}`),
    `Reopened judgments: ${reopened.total} (${reopened.reversals} reversals, ${reopened.deskReasks} Desk re-asks)`,
    `Repeated clarification clusters: ${report.repeatedClarifications}`,
    `8k brief guard: ${number(briefGuard.perDay)} worker boots > 8k/day (target: ${briefGuard.target})`,
  ].join('\n');
}

export async function auditW1Scorecard({
  home = process.env.VIBESQUAD_HOME || path.join(os.homedir(), '.vibesquad'),
  since, until = Date.now() + 1, now = Date.now(), noLlm = false, backfill = false, reviewRun,
} = {}) {
  const logs = readLogs(home);
  const bootEvents = readBootEvents([...logs, ...readGlobalBootLogs(home)]);
  const window = { since: since ?? -Infinity, until };
  const { inputs, evidence, identities } = readComms(path.join(home, 'runner', 'agents'), window, { includeOutputs: true });
  window.since = since ?? Math.min(inputs[0]?.ts ?? now, logs[0]?.ts ?? now, bootEvents.reduce((min, event) => Math.min(min, event.ts), now), until - 1);
  // Use cached labels throughout. Limit new requests so a cold cache still yields a report.
  const deadlineMs = backfill ? Infinity : Date.now() + 10_000;
  const labeler = createCommsLabeler({
    home, noLlm, backfill, reviewRun, useCacheWithoutModel: true,
    timeoutMs: backfill ? undefined : 3000, canRequest: () => Date.now() < deadlineMs,
  });
  const labels = await labelComms(inputs, labeler);
  const laneCodes = readLaneCodes(home);
  const localTeams = readJsonFileWithBom(path.join(home, 'teams.json'), { rewriteBom: false, recordWarning: false }).data;
  const teams = loadTeamsRegistry(Array.isArray(localTeams?.teams) ? localTeams : undefined);
  const registry = new Map(teams.map((team) => [team.id, team]));
  const resolvedLanes = new Map();
  const hubLanes = new Map(teams.map((team) => [team.id, team.lanes?.find((lane) => isHubLane(team, lane))?.id]));
  const resolveLane = (squad, lane) => {
    const key = lane.toLowerCase();
    const cacheKey = JSON.stringify([squad, key]);
    if (!resolvedLanes.has(cacheKey)) {
      const team = registry.get(squad);
      const match = team && resolveLaneQuery(key, [team], squad);
      const resolved = match?.ambiguous ? key :
        match?.lane?.id ?? laneCodes.byTeam.get(squad)?.get(key) ?? HISTORICAL_CODES[key] ?? key;
      resolvedLanes.set(cacheKey, resolved.toLowerCase());
    }
    return resolvedLanes.get(cacheKey);
  };
  const isRoot = (squad, lane) => isRootLane(squad, lane) || hubLanes.get(squad)?.toLowerCase() === lane;
  const merges = readUsageLedger(home).filter((row) => row.kind === 'unit' && row.sha && !row.excluded)
    .map((row) => ({ ...row, mergedAtMs: typeof row.ts === 'number' ? row.ts : Date.parse(row.ts) }));
  const scorecard = computeW1Scorecard({
    window, logs, bootEvents, identities, inputs: inputs.map((input, i) => ({ ...input, bucket: labels[i].bucket, sub: labels[i].sub })),
    evidence, cards: decisionCards(logs, until), merges, resolveLane, isRoot,
  });
  return { ...scorecard, ownerInputs: inputs.length, ...summarizeLabels(labels, Math.ceil((until - window.since) / DAY)) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { options, json, evalFixture } = parseTrustArgs(process.argv.slice(2));
    if (evalFixture) throw new Error('Unknown argument');
    const report = await auditW1Scorecard(options);
    console.log(json ? JSON.stringify(report, null, 2) : formatW1Scorecard(report));
  } catch (err) {
    console.error('W1 scorecard failed: ' + scrubSample(err.message));
    process.exitCode = 1;
  }
}
