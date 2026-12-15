#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  countClarificationClusters, countDeskReasks, decisionCards, parseTrustArgs, readComms, readLogs, scrubSample,
} from './audit-trust.mjs';
import { isDecisionApproval, isSystemNotice, REPORT_EVIDENCE } from './audit-owner-stamps.mjs';
import { createCommsLabeler, labelComms, summarizeLabels } from './comms-labeler.mjs';
import { readBootSizeEvents, readLaneCodes, readUsageLedger, stallResolutions } from '../server/providers-catalog.mjs';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const UNIT = 'plan (proxy)';
const PLAN_PATH = /\bdocs[\\/]PLAN_[\w./\\-]+\.md\b/gi;
const PRESENTATION = new Set(['clarify', 'reformat', 'missing-options', 'repeat-answered']);
const MANUAL_STEP = /^(?:(?:i (?:just |manually )?|i (?:had to|went ahead and|will|['’]ll) )(?:(?:manually |just )?(?:git |vs ))?(?:restart(?:ed)?|push(?:ed)?|merg(?:e|ed))|(?:\/restart|(?:git (?:push|merge)|vs (?:restart|push|merge))))\b/i;
const NEW_IDEA = /^(?:new idea\b|idea:\s|what if\b|i have an idea\b)/i;
const byTime = (a, b) => a.ts - b.ts;
const laneKey = ({ squad, lane }) => JSON.stringify([squad, lane]);
const inWindow = (ts, { since, until }) => ts >= since && ts < until;
const date = (ts) => new Date(ts).toISOString();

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
    ...[...text.matchAll(/\bplan=(?:["`']([^"`']+)["`']|([^\s,;)`]+))/gi)].map((match) => match[1] ?? match[2]),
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

function matchesPlan(entry, plan, branches) {
  const paths = planPaths(entry);
  if (paths.size) return paths.has(plan);
  const words = new Set((references(entry).match(/[\w./-]+/g) ?? []).map(normalizeBranch));
  return branchNames(entry).some((branch) => branches.has(branch)) || [...branches].some((branch) => words.has(branch));
}

const LIFECYCLE_TYPES = new Set(['handoff', 'done', 'blocker', 'needs-you', 'decision']);
const isPass = (entry) => entry.type === 'done' && entry.pass !== false &&
  (entry.pass === true || (/\bPASS\b/i.test(entry.text ?? '') && !/\bFAIL\b/i.test(entry.text ?? '')));
const isPush = (entry) => entry.type === 'decision' && /^Pushed\b/i.test(entry.text ?? '') &&
  ['hub', entry.squad].includes(entry.lane);
const shas = (entry) => (references(entry).match(/\b[0-9a-f]{7,40}\b/gi) ?? []).map((sha) => sha.toLowerCase());

function planLifecycle(logs, { since, until }, resolveLane) {
  const laneLogs = groupBy(logs, laneKey);
  const pushes = groupBy(logs.filter(isPush), (entry) => entry.squad);
  const cohort = new Map();
  for (const entry of logs) {
    if (entry.type !== 'handoff' || !entry.lane || entry.ts < since) continue;
    // The structured plan field identifies the handoff even when the note cites others.
    const plan = (entry.plan && normalizePlan(entry.plan)) || planPaths(entry).values().next().value;
    if (!plan) continue;
    const key = JSON.stringify([laneKey(entry), plan]);
    if (!cohort.has(key)) cohort.set(key, { plan, start: entry, branches: new Set() });
    for (const branch of branchNames(entry)) cohort.get(key).branches.add(branch);
  }
  return [...cohort.values()].map(({ plan, start, branches }) => {
    const { squad, lane, ts: handoffAt } = start;
    const events = (laneLogs.get(laneKey(start)) ?? []).filter((entry) =>
      entry.ts >= handoffAt && LIFECYCLE_TYPES.has(entry.type) && matchesPlan(entry, plan, branches));
    const done = events.find(isPass);
    for (const branch of done ? branchNames(done) : []) branches.add(branch);
    const hashes = done ? shas(done) : [];
    const push = pushes.get(squad)?.find((entry) => {
      if (entry.ts < handoffAt) return false;
      const lanes = [...entry.text.matchAll(/@([\w-]+)/g)].map(([, code]) => resolveLane(squad, code));
      if (lanes.length && !lanes.includes(lane)) return false;
      if (matchesPlan(entry, plan, branches)) return true;
      return !planPaths(entry).size && shas(entry).some((sha) =>
        hashes.some((hash) => hash.startsWith(sha) || sha.startsWith(hash)));
    });
    const doneAt = done?.ts ?? null;
    const pushedAt = push?.ts ?? null;
    const status = push ? 'pushed' : done ? 'done' : 'unfinished';
    const latest = events.at(-1);
    const lastState = push ? 'pushed' : done ? 'done PASS' :
      latest?.type === 'done' ? 'done without PASS' : latest?.type ?? 'handoff';
    return { plan, squad, lane, handoffAt, doneAt, pushedAt, status, lastState,
      ageMs: (pushedAt ?? doneAt ?? until) - handoffAt };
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
  window, logs = [], inputs = [], evidence = [], cards = [], merges = [], bootEvents = [],
  resolveLane = (_squad, lane) => lane.toLowerCase(), classifyAvoidableNeedsYou = () => false,
}) {
  const canonical = (row) => ({ ...row, lane: resolveLane(row.squad, row.lane ?? '') });
  const orderedLogs = logs.filter((entry) => entry.ts < window.until).map(canonical).sort(byTime);
  const plans = planLifecycle(orderedLogs, window, resolveLane);
  const ownerInputs = inputs.filter((input) => inWindow(input.ts, window)).map(canonical).sort(byTime);
  const byLane = groupBy(ownerInputs, laneKey);
  const reports = groupBy([...evidence, ...orderedLogs.filter((entry) =>
    !isSystemNotice(entry.text ?? '') && (['commit', 'report', 'output', 'done'].includes(entry.type) ||
      (entry.type === 'decision' && REPORT_EVIDENCE.test(entry.text ?? ''))))].map(canonical).sort(byTime), laneKey);
  const mergeGroups = groupBy(merges.filter((row) => row.mergedAtMs < window.until)
    .map(canonical).sort((a, b) => a.mergedAtMs - b.mergedAtMs), (row) => row.squad);
  const stalls = groupBy([...groupBy(orderedLogs, (row) => row.squad)].flatMap(([squad, rows]) =>
    stallResolutions(rows, mergeGroups.get(squad)).map((stall) => ({ ...stall, squad }))), laneKey);

  for (const plan of plans) {
    const end = plan.pushedAt ?? plan.doneAt ?? window.until;
    const lane = laneKey(plan);
    const laneReports = reports.get(lane) ?? [];
    let reportIndex = 0;
    let lastReport = plan.handoffAt;
    plan.rescues = [];
    plan.steeringCount = 0;
    for (const input of byLane.get(lane) ?? []) {
      if (input.ts < plan.handoffAt) continue;
      if (input.ts >= end) break;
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
      else if (steering) plan.steeringCount++;
      else if (bucket === 'presentation' && PRESENTATION.has(sub)) kind = sub;
      else if (bucket === 'misunderstood') kind = 'misunderstood';
      else if (sub === 'status' && ts - lastReport >= 120 * MINUTE) kind = 'status-nag';
      else if (stalled) kind = 'stall-unblock';
      if (kind) plan.rescues.push({ kind, ts, agentId, snippet: scrubSample(text) });
    }
  }

  const startingCohort = plans.length;
  const donePassCount = plans.filter((plan) => plan.doneAt !== null).length;
  const pushedCount = plans.filter((plan) => plan.pushedAt !== null).length;
  const reversals = ownerInputs.filter((input) => input.bucket === 'reversal').length;
  const deskReasks = countDeskReasks(cards.map(canonical), window);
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
    rescuesPerAcceptedPlan: perPlan(plans.map((plan) => plan.rescues.length)),
    steeringPerAcceptedPlan: perPlan(plans.map((plan) => plan.steeringCount)),
    reopenedJudgments: { total: reversals + deskReasks, reversals, deskReasks },
    repeatedClarifications: countClarificationClusters(ownerInputs),
    briefGuard: countBoots(bootEvents, window),
    plans,
  };
}

export function formatW1Scorecard(report) {
  const number = (value) => value === null ? 'n/a' : Number(value.toFixed(2)).toString();
  const percent = (value) => value === null ? 'n/a' : number(value * 100) + '%';
  const rate = ({ mean, median, total }) => `mean ${number(mean)}, median ${number(median)}, total ${total}`;
  const { reopenedJudgments: reopened, briefGuard, labeler, agreement } = report;
  return [
    `unit: ${report.unit}`,
    `Rescues per accepted plan: ${rate(report.rescuesPerAcceptedPlan)} | Steering per accepted plan: ${rate(report.steeringPerAcceptedPlan)}`,
    `Starting cohort: ${report.startingCohort} | Done PASS: ${report.donePassCount} (${percent(report.donePassShare)}) | Pushed: ${report.pushedCount} (${percent(report.pushedShare)})`,
    `Unfinished: ${report.unfinished.length}`,
    ...report.unfinished.map(({ plan, lane, ageMs, lastState }) => `  ${plan} [${lane}] ${number(ageMs / DAY)}d, ${lastState}`),
    `Reopened judgments: ${reopened.total} (${reopened.reversals} reversals, ${reopened.deskReasks} Desk re-asks)`,
    `Repeated clarification clusters: ${report.repeatedClarifications}`,
    `8k brief guard: ${number(briefGuard.perDay)} worker boots > 8k/day (target: ${briefGuard.target})`,
    ...(labeler ? [`Labels: ${agreement.total} Haiku of ${report.ownerInputs} owner inputs`] : []),
  ].join('\n');
}

export async function auditW1Scorecard({
  home = process.env.VIBESQUAD_HOME || path.join(os.homedir(), '.vibesquad'),
  since, until = Date.now() + 1, now = Date.now(), noLlm = false,
} = {}) {
  const logs = readLogs(home);
  const window = { since: since ?? -Infinity, until };
  const { inputs, evidence } = readComms(path.join(home, 'runner', 'agents'), window, { includeOutputs: true });
  window.since = since ?? Math.min(inputs[0]?.ts ?? now, logs[0]?.ts ?? now, until - 1);
  // Use cached labels throughout. Limit new requests so a cold cache still yields a report.
  const labelDeadline = Date.now() + 10_000;
  const labeler = createCommsLabeler({
    home, noLlm, useCacheWithoutModel: true, timeoutMs: 3000, canRequest: () => Date.now() < labelDeadline,
  });
  const labels = await labelComms(inputs, labeler);
  const laneCodes = readLaneCodes(home);
  const resolveLane = (squad, lane) => laneCodes.byTeam.get(squad)?.get(lane.toLowerCase()) ?? lane.toLowerCase();
  const merges = readUsageLedger(home).filter((row) => row.kind === 'unit' && row.sha && !row.excluded)
    .map((row) => ({ ...row, mergedAtMs: typeof row.ts === 'number' ? row.ts : Date.parse(row.ts) }));
  const scorecard = computeW1Scorecard({
    window, logs, inputs: inputs.map((input, i) => ({ ...input, bucket: labels[i].bucket, sub: labels[i].sub })),
    evidence, cards: decisionCards(logs, until), merges, resolveLane,
    bootEvents: readBootSizeEvents(home, { since: date(window.since).slice(0, 10), until: date(until - 1).slice(0, 10) }),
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
