#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyComms, detectPriorOptions, isOwnerInput, isSystemNotice,
  loadRuns, normalize, REPORT_EVIDENCE,
} from './audit-owner-stamps.mjs';
import { DECISION_REF_PREFIX, logItemId } from '../server/decisions.mjs';
import { isNeedsYouType } from '../server/needs-you-fields.mjs';
import { readInboxCards } from '../server/inbox.mjs';
import { buildPlanScores, readUsageLedger, usageTestHooks } from '../server/providers-catalog.mjs';
import { createCommsLabeler, createPreferenceClarifyJudge, excerptPreviousAgentText, evaluateFixture, labelComms, summarizeLabels } from './comms-labeler.mjs';

const MINUTE = 60_000;
// The runner started marking authenticated owner inputs at this point.
const OWNER_MARKER_START = Date.parse('2026-11-07T17:56:00Z');
const DAY = 1440 * MINUTE;
const PREFS_START = Date.parse('2026-12-01');
const BUCKETS = ['presentation', 'perspective', 'misunderstood', 'reversal', 'revise', 'other'];
const SUBS = ['missing-options', 'clarify', 'reformat', 'repeat-answered', 'status', 'approval', 'bug-report', 'directive', 'new-idea'];
const DIMENSIONS = ['lane', 'role', 'model', 'provider'];
const STAGES = ['cardToHandoff', 'handoffToDone', 'doneToPushed', 'total'];
const UNKNOWN = '(unknown)';
const PLAN = /\bdocs\/PLAN_[^\s;,)#\x60]+\.md\b/gi;
const CARD = /\bidea-\d+\b/gi;
const SHA = /\b[0-9a-f]{7,40}\b/gi;
const tsOf = (value) => typeof value === 'number' ? value : typeof value === 'string'
  ? (/^\d{11,}$/.test(value) ? Number(value) : Date.parse(value)) : NaN;
const byTime = (a, b) => a.ts - b.ts;
const laneKey = (e) => JSON.stringify([e.squad?.toLowerCase(), e.lane?.toLowerCase()]);
const round = (n) => Math.round(n * 100) / 100;
const dayOf = (ts) => Math.floor(ts / DAY);
const inWindow = (ts, { since, until }) => Number.isFinite(ts) && ts >= since && ts < until;

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

function readFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return '';
  }
}

function parseJSON(text) {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; }
}

function* jsonLines(file, accept = () => true) {
  for (const line of readFile(file).split('\n')) {
    if (!accept(line)) continue;
    const entry = parseJSON(line);
    if (entry && typeof entry === 'object') yield entry;
  }
}

export function readLogs(home) {
  const dir = path.join(home, 'teams');
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const squad of fs.readdirSync(dir)) {
    for (const entry of jsonLines(path.join(dir, squad, 'log.jsonl'))) {
      const ts = tsOf(entry.ts);
      if (Number.isFinite(ts)) {
        entries.push({ ...entry, ts, rawTs: entry.ts, squad, lane: entry.lane || '', text: entry.text || '' });
      }
    }
  }
  return entries.sort(byTime);
}

export function readGlobalBootLogs(home) {
  const dir = path.join(home, 'logs');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((file) => {
    if (!file.isFile() || !file.name.endsWith('.jsonl')) return [];
    return [...jsonLines(path.join(dir, file.name), (line) => line.includes('boot-size '))]
      .filter((entry) => entry.type === 'metric' && typeof entry.text === 'string' && entry.text.startsWith('boot-size '))
      .map((entry) => ({ ...entry, lane: entry.lane || '', ts: tsOf(entry.ts) }))
      .filter((entry) => Number.isFinite(entry.ts));
  });
}

const reportText = (text) => typeof text === 'string' && !isSystemNotice(text) && REPORT_EVIDENCE.test(text);
const actualOwnerInput = (e) => typeof e.text === 'string' && e.text.trim()
  && (e.owner === true || (e.owner === undefined && !e.senderId && tsOf(e.ts) < OWNER_MARKER_START && isOwnerInput(e.text)))
  && !isSystemNotice(e.text);

// Redact before taking the excerpt so a name or path cannot be split at 60 chars.
const OWNER_NAMES = [['au', 'b'], ['ros', 'ser'], ['fu', 'gma']].map((parts) => parts.join(''));
const OWNER_NAME = new RegExp(`\\b(?:${OWNER_NAMES.join('|')})(?:[ ._-]?(?:${OWNER_NAMES.join('|')}))?\\b`, 'gi');

function redactSample(text) {
  return text
    .replace(/\b(?:https?|file):\/\/[^\s<>]+/gi, '[redacted]')
    .replace(/(["`])(?:[A-Z]:[\\/]|[~.]?\/)[^\n]+?\1/gi, '[redacted]')
    .replace(/(?<![\w/])(?:[A-Z]:[\\/]|\\\\|[~.]?\/|[\w.-]+[\\/](?=[\w.]))[^\s"'<>`]+/gi, '[redacted]')
    .replace(/\b[\w.-]+\.(?:mjs|cjs|js|tsx?|jsx|jsonl?|md|txt|py|toml|ya?ml|html|css|png|jpe?g|webp|svg|mp[34]|wav|zip|pdf|exe)\b/gi, '[redacted]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\w)@[\w.-]+/gi, '[redacted]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b|(?<!\w)(?:\+?\d[(). -]*){10,15}(?!\w)/g, '[redacted]')
    .replace(OWNER_NAME, '[redacted]')
    .replace(/\b(?:Mr|Ms|Mrs|Dr)\.?\s+[A-Z][\w'-]+(?:\s+[A-Z][\w'-]+)?\b/g, '[redacted]')
    .replace(/\s+/g, ' ').replace(/\[redacted\](?: \[redacted\])+/g, '[redacted]').trim();
}

function trimSample(cleaned, limit = 60) {
  if (cleaned.length <= limit) return cleaned;
  return cleaned.slice(0, limit - 1).replace(/\[[a-z]*$/, '').trimEnd() + '…';
}

export function scrubSample(text) {
  return trimSample(redactSample(text));
}

export function createCommsCollector({ includeOutputs = false, includePreferenceContext = false, compactEvidence = false } = {}) {
  const inputs = [];
  const evidence = [];
  const evidenceGroups = compactEvidence ? new Map() : null;
  const versions = [];
  const roles = new Map();
  const identities = new Map();
  return {
    addRun(run, extra, window) {
      const identity = {
        squad: run.labels.team || run.team || UNKNOWN,
        lane: run.labels.lane || run.lane || UNKNOWN,
        role: run.labels.role || run.role || UNKNOWN,
        agent: run.id,
      };
      roles.set(run.id, identity.role);
      if (includeOutputs) identities.set(run.id, identity);
      const evTimes = compactEvidence ? (() => {
        const k = JSON.stringify([identity.squad, identity.lane]);
        let g = evidenceGroups.get(k);
        if (!g) { g = { squad: identity.squad, lane: identity.lane, times: [] }; evidenceGroups.set(k, g); }
        return g.times;
      })() : null;
      const pushEvidence = (ts) => { if (evTimes) evTimes.push(ts); else evidence.push({ ...identity, ts }); };
      const own = run.inputs.filter(actualOwnerInput);
      const hasOwnInWindow = own.some((e) => inWindow(tsOf(e.ts), window));
      if (!hasOwnInWindow && Number(run.endTs) < window.since - (includeOutputs ? 120 * MINUTE : 0)) return;
      // Fast path: when a run has no owner inputs in the window, we only extract evidence and versionId
      // (skipping sorting and cloning millions of output events, and keeping only the 80-char overlap tail).
      if (!hasOwnInWindow) {
        let tail = '';
        let continuingReply = false;
        let prevTs = -Infinity;
        let needSort = false;
        for (const e of extra) {
          const ts = typeof e.ts === 'number' ? e.ts : tsOf(e.ts);
          if (!Number.isFinite(ts)) continue;
          if (ts < prevTs) { needSort = true; break; }
          prevTs = ts;
        }
        const seq = needSort ? extra.slice().sort((a, b) => byTime({ ts: tsOf(a.ts) }, { ts: tsOf(b.ts) }) || (a.seq ?? 0) - (b.seq ?? 0)) : extra;
        // Track input timestamps so splitEvidence never bridges across a non-owner input.
        const inputTs = !includeOutputs && run.inputs.length
          ? run.inputs.map((e) => (typeof e.ts === 'number' ? e.ts : tsOf(e.ts))).filter(Number.isFinite).sort((a, b) => a - b)
          : null;
        let inIdx = 0;
        for (const e of seq) {
          if (!includeOutputs && (e.type === 'tool_call' || e.type === 'turn_done' || e.type === 'tool')) continue;
          const ts = typeof e.ts === 'number' ? e.ts : tsOf(e.ts);
          if (!Number.isFinite(ts) || ts >= window.until) continue;
          if (inputTs) {
            while (inIdx < inputTs.length && inputTs[inIdx] <= ts) {
              continuingReply = false;
              tail = '';
              inIdx++;
            }
          }
          if (e.type === 'output' && typeof e.text === 'string' && e.text && !isSystemNotice(e.text)) {
            const isEvidence = includeOutputs ? ts >= window.since - 120 * MINUTE
              : inWindow(ts, window) && (reportText(e.text) || (tail && !reportText(tail) && reportText(tail + e.text.slice(0, 80))));
            if (isEvidence) pushEvidence(ts);
            if (!includeOutputs) {
              tail = (continuingReply ? tail + e.text : e.text).slice(-80);
              continuingReply = true;
            }
          }
          if (e.versionId && e.type !== 'input') versions.push({ ...identity, ts, versionId: e.versionId });
        }
        return;
      }
      const events = [];
      for (const e of run.inputs) {
        const ts = typeof e.ts === 'number' ? e.ts : tsOf(e.ts);
        if (Number.isFinite(ts) && ts < window.until) events.push(typeof e.ts === 'number' ? e : { ...e, ts });
      }
      for (const e of extra) {
        if (!includeOutputs && (e.type === 'tool_call' || e.type === 'turn_done' || e.type === 'tool')) continue;
        const ts = typeof e.ts === 'number' ? e.ts : tsOf(e.ts);
        if (Number.isFinite(ts) && ts < window.until) events.push(typeof e.ts === 'number' ? e : { ...e, ts });
      }
      events.sort((a, b) => byTime(a, b) || (a.seq ?? 0) - (b.seq ?? 0));
      let provider = UNKNOWN;
      let model = UNKNOWN;
      let prev = null;
      let continuingReply = false;
      let priorQuestion = '';
      let lastInputTs = -Infinity;
      let nextReply;
      let preferenceReply;
      for (const e of events) {
        if (!includeOutputs && (e.type === 'tool_call' || e.type === 'turn_done' || e.type === 'tool')) continue;
        if (['created', 'session', 'model'].includes(e.type)) {
          provider = e.provider || e.meta?.provider || provider;
          model = e.model || e.meta?.model || model;
        }
        if (e.type === 'turn_done') nextReply = undefined;
        if (nextReply && ((e.type === 'tool' && e.phase === 'call') || e.type === 'tool_call')) {
          nextReply.calls.push(e);
        }
        if (e.type === 'output' && typeof e.text === 'string' && e.text && !isSystemNotice(e.text)) {
          if (nextReply) nextReply.text += e.text;
          const prefix = continuingReply ? prev.text : '';
          const tail = prefix.slice(-80);
          prev = { ts: e.ts, text: prefix + e.text };
          continuingReply = true;
          if (includePreferenceContext) preferenceReply = prev;
          const splitEvidence = tail && !reportText(tail) && reportText(tail + e.text.slice(0, 80));
          const isEvidence = includeOutputs ? e.ts >= window.since - 120 * MINUTE
            : inWindow(e.ts, window) && (reportText(e.text) || splitEvidence);
          if (isEvidence) pushEvidence(e.ts);
        }
        if (e.versionId && e.type !== 'input') versions.push({ ...identity, ts: e.ts, versionId: e.versionId });
        if (e.type !== 'input') continue;
        continuingReply = false;
        nextReply = undefined;
        if (!actualOwnerInput(e)) {
          priorQuestion = '';
          continue;
        }
        const question = /\?\s*$/.test(e.text) ? normalize(e.text) : '';
        if (inWindow(e.ts, window)) {
          const context = {
            ts: e.ts,
            prevAgentText: prev?.text,
            prevAgentTs: prev?.ts ?? e.ts - 31 * MINUTE,
            prevHadOptions: prev ? detectPriorOptions(prev.text) : undefined,
          };
          let result = classifyComms(e.text, context);
          // A verbatim question after an intervening declarative reply is the
          // available proxy for a repeated question that received an answer.
          if (result.bucket === 'other' && result.sub === null && question && question === priorQuestion && prev
            && prev.ts >= lastInputTs && e.ts - prev.ts <= 30 * MINUTE && !/\?\s*$/.test(prev.text)) {
            result = classifyComms(e.text, { ...context, prevAgentAnsweredSame: true });
          }
          if (includeOutputs) nextReply = { text: '', calls: [] };
          inputs.push({ ...identity, ts: e.ts, provider, model, agentId: run.id, seq: e.seq,
            text: e.text, prevAgentText: prev ? excerptPreviousAgentText(prev.text) : undefined, regex: result,
            ...(preferenceReply && { preferenceReply }), ...(nextReply && { nextReply }) });
        }
        preferenceReply = undefined;
        priorQuestion = question;
        lastInputTs = e.ts;
      }
    },
    finish() {
      return {
        inputs: inputs.sort(byTime),
        evidence,
        ...(evidenceGroups && { evidenceGroups: [...evidenceGroups.values()] }),
        versions,
        roles,
        identities,
      };
    },
  };
}

// loadRuns supplies inputs and identities. Read additional events for reply context and evidence.
export function readComms(dir, window, {
  includeOutputs = false, includePreferenceContext = false, runs = fs.existsSync(dir) ? loadRuns(dir) : [],
} = {}) {
  const collector = createCommsCollector({ includeOutputs, includePreferenceContext });
  const eventPattern = includeOutputs
    ? /"type"\s*:\s*"(?:created|output|session|model|tool_call|turn_done)"|"versionId"\s*:/
    : /"type"\s*:\s*"(?:created|output|session|model)"|"versionId"\s*:/;
  for (const run of runs) {
    const own = run.inputs.filter(actualOwnerInput);
    if (!own.some((e) => inWindow(tsOf(e.ts), window)) && Number(run.endTs) < window.since - (includeOutputs ? 120 * MINUTE : 0)) {
      collector.addRun(run, [], window);
      continue;
    }
    const extra = [...jsonLines(path.join(dir, run.id + '.jsonl'),
      (line) => eventPattern.test(line) || (includeOutputs && /"type"\s*:\s*"tool"/.test(line) && /"phase"\s*:\s*"call"/.test(line)))].filter((e) => e.type !== 'input');
    collector.addRun(run, extra, window);
  }
  return collector.finish();
}

export function summarizeTimings(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  return {
    n,
    medianMs: n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null,
    p90Ms: n ? sorted[Math.ceil(n * 0.9) - 1] : null,
  };
}

export function summarizeComms(inputs) {
  const counts = (rows) => {
    const metrics = (keys, field) => {
      const totals = new Map(keys.map((key) => [key, 0]));
      for (const row of rows) if (totals.has(row[field])) totals.set(row[field], totals.get(row[field]) + 1);
      return Object.fromEntries([...totals].map(([key, count]) => [
        key, { count, per100: rows.length ? round(100 * count / rows.length) : null },
      ]));
    };
    return { ownerInputs: rows.length, buckets: metrics(BUCKETS, 'bucket'), subBuckets: metrics(SUBS, 'sub') };
  };
  return {
    overall: counts(inputs),
    ...Object.fromEntries(DIMENSIONS.map((dimension) => [
      dimension, Object.fromEntries([...groupBy(inputs, (e) => e[dimension])]
        .sort(([a], [b]) => a.localeCompare(b)).map(([key, rows]) => [key, counts(rows)])),
    ])),
  };
}

export function countClarificationClusters(inputs) {
  const clarifies = inputs.filter((e) => e.bucket === 'presentation' && e.sub === 'clarify');
  let count = 0;
  for (const rows of groupBy(clarifies, (e) => e.agent).values()) {
    let previous = -Infinity;
    let size = 0;
    for (const { ts } of rows.sort(byTime)) {
      size = ts - previous <= 30 * MINUTE ? size + 1 : 1;
      if (size === 2) count++;
      previous = ts;
    }
  }
  return count;
}

function firstAfter(rows, ts) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid].ts <= ts) lo = mid + 1;
    else hi = mid;
  }
  return rows[lo];
}

export function revisionTimings(inputs, evidence) {
  const byLane = groupBy(evidence.slice().sort(byTime), laneKey);
  const samples = [];
  for (const e of inputs) {
    if (e.lane === UNKNOWN || !['revise', 'misunderstood'].includes(e.bucket)) continue;
    const report = firstAfter(byLane.get(laneKey(e)) ?? [], e.ts);
    if (report) samples.push(report.ts - e.ts);
  }
  return summarizeTimings(samples);
}

export function decisionCards(logs, until) {
  const cards = new Map();
  for (const e of logs) {
    if (!isNeedsYouType(e.type) || !e.lane || e.ts >= until) continue;
    const ask = e.summary?.trim() || e.text.trim();
    if (!ask) continue;
    const id = logItemId(e.squad, { ...e, ts: e.rawTs });
    cards.set(id, { ...e, ask, answeredAt: null });
  }
  for (const e of logs) {
    if (e.type !== 'you' || e.ts >= until || /^Decision Desk: dismissed\b/.test(e.text)) continue;
    // Only the first Desk reference was answered. Remaining references close superseded asks.
    const ref = (e.refs ?? []).find((r) => r.startsWith(DECISION_REF_PREFIX));
    const card = ref && cards.get(ref.slice(DECISION_REF_PREFIX.length));
    if (card && card.squad === e.squad && e.ts >= card.ts && card.answeredAt === null) card.answeredAt = e.ts;
  }
  return [...cards.values()];
}

export function tokenOverlap(a, b) {
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  const union = a.size + b.size - intersection;
  return union ? intersection / union : 0;
}

export function countDeskReasks(cards, window) {
  let count = 0;
  for (const rows of groupBy(cards, laneKey).values()) {
    const tokenized = rows.map((e) => ({ ...e, tokens: new Set(e.ask.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) }));
    const answered = tokenized.filter((e) => e.answeredAt !== null).map((e) => ({ ...e, ts: e.answeredAt })).sort(byTime);
    for (const ask of tokenized) {
      if (!inWindow(ask.ts, window)) continue;
      for (let i = lowerBound(answered, ask.ts - 14 * DAY); i < answered.length && answered[i].ts < ask.ts; i++) {
        if (tokenOverlap(ask.tokens, answered[i].tokens) >= 0.6) {
          count++;
          break;
        }
      }
    }
  }
  return count;
}

function lowerBound(rows, ts) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid].ts < ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const references = (e, pattern) => [e.text, ...(e.refs ?? [])].flatMap((s) => s?.match(pattern) ?? []);
const planPath = (e) => e.plan || references(e, PLAN)[0];

function planCycles(logs, roles, now) {
  const entries = logs.filter((e) => ['handoff', 'done'].includes(e.type) && planPath(e))
    .map((e) => ({ ...e, plan: planPath(e) }));
  const groups = [...groupBy(entries, (e) => JSON.stringify([laneKey(e), e.plan])).values()];
  const plans = [];
  // The usage drilldown caps its rows at 50; keep complete plan groups in each batch.
  for (let i = 0; i < groups.length; i += 50) {
    plans.push(...buildPlanScores(groups.slice(i, i + 50).flat(), { now, roleByAgent: roles }).plans);
  }
  return { plans, entries: groupBy(entries, (e) => JSON.stringify([e.squad, e.lane, e.plan])) };
}

export function shipTimings(logs, cards, roles, window, laneCodes = new Map()) {
  const samples = Object.fromEntries(STAGES.map((stage) => [stage, []]));
  const { plans, entries } = planCycles(logs.filter((e) => e.ts < window.until), roles, window.until);
  const cardById = new Map(cards.map((card) => [card.id, card]));
  const pushes = groupBy(logs.filter((e) => e.type === 'decision' && /^Pushed\b/i.test(e.text)
    && (e.lane === e.squad || e.lane === 'hub')), (e) => e.squad);
  for (const plan of plans) {
    const events = entries.get(JSON.stringify([plan.team, plan.lane, plan.path]));
    const start = events.find((e) => e.type === 'handoff' && e.ts === plan.startedAt);
    const cardIds = new Set(references(start, CARD).map((id) => id.toLowerCase()));
    const eligibleCards = [...cardIds].map((id) => cardById.get(id)).filter((card) =>
      card && card.teamId === plan.team && card.laneId === plan.lane && tsOf(card.createdAt) <= plan.startedAt);
    const created = eligibleCards.length === 1 ? tsOf(eligibleCards[0].createdAt) : null;
    if (created !== null && inWindow(plan.startedAt, window)) samples.cardToHandoff.push(plan.startedAt - created);
    if (plan.doneAt === null) continue;
    if (inWindow(plan.doneAt, window)) samples.handoffToDone.push(plan.cycleMs);
    const done = events.findLast((e) => e.type === 'done' && e.ts === plan.doneAt && (e.pass === true || /\bPASS\b/.test(e.text)));
    const hashes = references(done, SHA).map((sha) => sha.toLowerCase());
    const pushed = (pushes.get(plan.team) ?? []).find((e) => {
      if (e.ts <= plan.doneAt || !inWindow(e.ts, window)) return false;
      const lanes = [...e.text.matchAll(/@([\w-]+)/g)].map(([, code]) =>
        laneCodes.get(JSON.stringify([e.squad, code.toLowerCase()])) ?? code.toLowerCase());
      if (lanes.length && !lanes.includes(plan.lane.toLowerCase())) return false;
      return references(e, PLAN).includes(plan.path) || references(e, SHA).some((value) => {
        const sha = value.toLowerCase();
        return hashes.some((hash) => sha.startsWith(hash) || hash.startsWith(sha));
      });
    });
    if (!pushed) continue;
    samples.doneToPushed.push(pushed.ts - plan.doneAt);
    if (created !== null) samples.total.push(pushed.ts - created);
  }
  return Object.fromEntries(STAGES.map((stage) => [stage, summarizeTimings(samples[stage])]));
}

export function ownerAttention(inputs, cards, window, autonomy) {
  const inputsPerDay = {};
  for (let day = dayOf(window.since); day <= dayOf(window.until - 1); day++) {
    inputsPerDay[new Date(day * DAY).toISOString().slice(0, 10)] = 0;
  }
  let first;
  let last;
  let minutes = 0;
  for (const { ts } of inputs.slice().sort(byTime)) {
    inputsPerDay[new Date(ts).toISOString().slice(0, 10)]++;
    if (first === undefined || ts - last >= 10 * MINUTE) {
      if (first !== undefined) minutes += Math.max(1, (last - first) / MINUTE);
      first = ts;
    }
    last = ts;
  }
  if (first !== undefined) minutes += Math.max(1, (last - first) / MINUTE);
  const days = Object.keys(inputsPerDay).length;
  return {
    inputsPerDay,
    averageInputsPerDay: days ? round(inputs.length / days) : null,
    activeMinutes: round(minutes),
    averageActiveMinutesPerDay: days ? round(minutes / days) : null,
    deskLatency: summarizeTimings(cards.filter((e) => inWindow(e.answeredAt, window)).map((e) => e.answeredAt - e.ts)),
    ownerTouchesPerUnit: autonomy?.ownerTouches?.perMergedUnit ?? null,
    medianUnblockMs: autonomy?.stalls?.medianUnblockMs ?? null,
  };
}

function readAutonomy(home, logs, window) {
  // getUsage can append to the ledger and schedule reviews. Use its pure autonomy
  // calculator with the already-persisted usage merge records instead.
  const merges = readUsageLedger(home).filter((e) => e.kind === 'unit' && e.sha && !e.excluded)
    .map((e) => ({ ...e, mergedAtMs: tsOf(e.ts) })).filter((e) => inWindow(e.mergedAtMs, window));
  return usageTestHooks.computeAutonomy(logs.filter((e) => inWindow(e.ts, window)), merges);
}

function uniqueVersions(events) {
  const seen = new Set();
  return events.sort(byTime).filter((e) => {
    const key = JSON.stringify([laneKey(e), e.versionId]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function auditTrust({ home = process.env.VIBESQUAD_HOME || path.join(os.homedir(), '.vibesquad'),
  since, until, now = Date.now(), includeSamples = false, autonomy, noLlm = false, cachedOnly = false, backfill = false,
  deadline, maxBudgetUsd, reviewRun, runs, logs, comms,
  labelerFn = createCommsLabeler({ home, noLlm: noLlm || cachedOnly, useCacheWithoutModel: cachedOnly,
    backfill, deadline, maxBudgetUsd, reviewRun }) } = {}) {
  const window = { since: since ?? -Infinity, until: until ?? now + 1 };
  logs ??= readLogs(home);
  const { inputs: rawInputs, evidence, versions, roles } = comms ?? readComms(path.join(home, 'runner', 'agents'), window, { runs });
  const labels = await labelComms(rawInputs, labelerFn);
  const inputs = rawInputs.map(({ text, prevAgentText, regex, ...input }, i) => {
    const { bucket, sub } = labels[i];
    const sample = includeSamples && bucket === 'other' && sub === null ? scrubSample(text) : undefined;
    return { ...input, bucket, sub, sample };
  });
  if (since === undefined) window.since = Math.min(inputs[0]?.ts ?? now, logs[0]?.ts ?? now, window.until - 1);
  const cards = decisionCards(logs, window.until);
  const teamEvidence = logs.filter((e) => e.ts < window.until && e.lane &&
    (e.type === 'commit' || e.type === 'done' || (['decision', 'report', 'output'].includes(e.type) && reportText(e.text))));
  versions.push(...logs.filter((e) => e.ts < window.until && e.lane && e.versionId));
  const reversals = inputs.filter((e) => e.bucket === 'reversal').length;
  const deskReasks = countDeskReasks(cards, window);
  const teams = parseJSON(readFile(path.join(home, 'teams.json')))?.teams ?? [];
  const laneCodes = new Map(teams.flatMap((team) => (team.lanes ?? []).filter((lane) => lane.code)
    .map((lane) => [JSON.stringify([team.id, lane.code.toLowerCase()]), lane.id.toLowerCase()])));
  return {
    schemaVersion: 1,
    window: { since: new Date(window.since).toISOString(), untilExclusive: new Date(window.until).toISOString() },
    ...summarizeLabels(labels, dayOf(window.until - 1) - dayOf(window.since) + 1),
    ...(maxBudgetUsd !== undefined && { budget: labelerFn.budgetStatus() }),
    comms: summarizeComms(inputs),
    ...(includeSamples && {
      unclassifiedSample: [...new Set(inputs.map((input) => input.sample)
        .filter((sample) => sample && sample !== '[redacted]'))].slice(0, 15),
    }),
    repeatedClarifications: countClarificationClusters(inputs),
    revisionLatency: revisionTimings(inputs, [...evidence, ...teamEvidence, ...uniqueVersions(versions)]),
    reopenedJudgments: { total: reversals + deskReasks, reversals, deskReasks },
    timeToShip: shipTimings(logs, readInboxCards(home, { rewriteBom: false }), roles, window, laneCodes),
    ownerAttention: ownerAttention(inputs, cards, window, autonomy ?? readAutonomy(home, logs, window)),
  };
}

const PREFERENCE_RULES = {
  clarify: {
    title: 'Lead with a direct explanation',
    rule: 'State what the answer covers and include the details the reader needs to act.',
    lean: 'Give the direct answer and its scope in the opening.',
    alternatives: ['Add a short scope note after the answer.', 'Spell out destinations or prerequisites beside the relevant step.'],
  },
  'missing-options': {
    title: 'Show the available options',
    rule: 'Include viable choices before asking the reader to decide.',
    lean: 'Show the recommendation and each viable alternative together.',
    alternatives: ['Show the recommendation and offer alternatives on request.'],
  },
  reformat: {
    title: 'Make long replies easy to scan',
    rule: 'Lead with a short summary and put supporting details below it.',
    lean: 'Default to a short summary followed by details.',
    alternatives: ['Use bullets for findings.', 'Collapse long sections behind short previews.'],
  },
};

async function assessPreference({ agentId, seq, text, preferenceReply }, label, clarifyJudge) {
  if (!preferenceReply) return { reason: 'No preceding reply since the previous owner input.' };
  if (label.bucket === 'perspective') return { reason: 'The cached Haiku label identifies a request for a different perspective.' };
  if (label.bucket !== 'presentation') return { reason: 'The cached Haiku label is outside the presentation bucket.' };

  const ask = text.trim().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
  switch (label.sub) {
    case 'clarify': {
      if (/\b(?:(?:just\s*)?clicked|tapped|opened|tried|using (?:it )?wrong|didn'?t see anything)\b/i.test(ask)) {
        return { reason: 'The follow-up describes a troubleshooting step or product behavior.' };
      }
      if (/\b(?:what(?:'s| is) (?:going on|happening)|why (?:is|are) .{1,80} happening|what(?:'s| is) the (?:current )?status)\b/i.test(ask)) {
        return { reason: 'The follow-up asks about system or project state.' };
      }
      const judgment = await clarifyJudge({
        agentId, seq, text, prevAgentText: excerptPreviousAgentText(preferenceReply.text),
      });
      if (judgment === 'a') {
        return { signal: 'clarify', reason: 'Haiku judged this a request to explain or reshape the preceding reply.' };
      }
      if (judgment === 'b') {
        return { reason: 'Haiku judged this a coverage check or another request outside reply clarification.' };
      }
      return { reason: 'Haiku clarification judgment unavailable.' };
    }
    case 'reformat':
      return { signal: 'reformat', reason: 'Haiku labelled the follow-up as feedback on the format or length of the preceding reply.' };
    case 'missing-options':
      if (/\b(?:consider|explore|look at) (?:some )?(?:other|different)\b/i.test(ask)) {
        return { reason: 'The follow-up asks the agent to explore a different direction.' };
      }
      if (/^(?:can|could|would)\b.*\bor (?:do|would|will) (?:i|we) (?:need|have) to\b/i.test(ask)) {
        return { reason: 'The reader asks whether a new course of action is possible.' };
      }
      if (detectPriorOptions(preferenceReply.text)) {
        return { reason: 'The preceding reply already offered choices.' };
      }
      return { signal: 'missing-options', reason: 'Haiku labelled the follow-up as asking for choices omitted from the preceding reply.' };
    default:
      return { reason: 'The label does not identify a supported presentation preference.' };
  }
}

// Keep common feedback words. Names, identifiers, and unfamiliar terms stay masked
// even when the shared scrubber cannot recognize them as sensitive.
const SAMPLE_WORDS = new Set(`a about account across actually adjust all already alternatives am and answer answers any anything
  are as at available balance be because been before better both bug but can can't cap capped card cards change
  choice choose clarify clear cleanup clicked collapse conference confused consider considered could current cut-off did disk didn't different do does don't done dropped each easy
  enough even every expand expanding explanation explain fine first fix folder for forever format from get getting give
  go going had has have held here's how huh i i'm if in initial input is it it's just keep keeps last lean leans let limit
  line lines list live long longer made make many may mean message missing more most much need next no normal not now
  of ok okay on one only option options or other our out output overview part please point prompt push pushed question
  ready reply report restart right same say scroll scrolling seat see sent should short shorter show simple so something still
  summary sure table tell text than that the their them then there these they thing things this those through time tldr
  to too turn two up update updates urgent usage use using very want was way we were what when where which why will work working
  with without words would wrong wwrong yes you your another anotehr inital teh wont`.split(/\s+/));

function preferenceSample(text, limit) {
  const masked = redactSample(text).replace(/\[redacted\]|[\p{L}\p{N}\p{M}_]+(?:['’-][\p{L}\p{N}\p{M}_]+)*/gu,
    (word) => SAMPLE_WORDS.has(word.toLowerCase().replace(/’/g, "'")) ? word : '[redacted]');
  return trimSample(masked.replace(/(?:\s*\[redacted\])+/g, ' [redacted]').trim(), limit);
}

export async function auditPreferences({ home = process.env.VIBESQUAD_HOME || path.join(os.homedir(), '.vibesquad'),
  since = PREFS_START, until, now = Date.now(), noLlm = false,
  clarifyJudge = createPreferenceClarifyJudge({ home, noLlm }) } = {}) {
  const window = { since, until: until ?? now + 1 };
  const { inputs } = readComms(path.join(home, 'runner', 'agents'), window, { includePreferenceContext: true });
  const labels = await labelComms(inputs, createCommsLabeler({
    home, noLlm: true, useCacheWithoutModel: true, includeCachedLabel: true,
  }));
  const groups = new Map();
  const evidence = [];
  const reviewed = [];
  const seen = new Set();
  let cachedInputs = 0;
  let presentationInputs = 0;
  for (const [i, input] of inputs.entries()) {
    const { labeler, cached, bucket, cachedLabel } = labels[i];
    const key = JSON.stringify([input.agentId, input.seq]);
    if (labeler !== 'haiku' || !cached || seen.has(key)) continue;
    seen.add(key);
    cachedInputs++;
    const presentation = bucket === 'presentation' || cachedLabel.bucket === 'presentation';
    if (!presentation) continue;
    presentationInputs++;
    const { signal, reason } = await assessPreference(input, cachedLabel, clarifyJudge);
    const snippet = preferenceSample(input.text);
    const previousOutput = input.preferenceReply ? preferenceSample(input.preferenceReply.text, 150) : null;
    const item = { snippet, previousOutput, reason };
    reviewed.push({ ...item, label: `${cachedLabel.bucket}/${cachedLabel.sub ?? 'none'}`, kept: Boolean(signal) });
    if (!signal) continue;
    evidence.push({ signal, ...item });
    if (!groups.has(signal)) groups.set(signal, []);
    groups.get(signal).push(snippet);
  }
  return {
    cachedInputs, presentationInputs, evidence, reviewed,
    candidates: [...groups.entries()]
      .filter(([, group]) => group.length >= 2)
      .sort(([a, first], [b, second]) => second.length - first.length || a.localeCompare(b))
      .slice(0, 5)
      .map(([signal, snippets]) => ({
        signal, ...PREFERENCE_RULES[signal], evidenceCount: snippets.length, snippets: snippets.slice(0, 2),
      })),
  };
}

function formatPreferences({ cachedInputs, presentationInputs, evidence, reviewed, candidates }) {
  return [
    `Preference candidates | ${cachedInputs} cached Haiku-labelled owner inputs`,
    `Contextual evidence: ${evidence.length} kept | ${reviewed.length} reviewed (${presentationInputs} presentation-labelled)`,
    ...reviewed.flatMap(({ snippet, previousOutput, reason, label, kept }) => [
      `  - ${kept ? 'Kept' : 'Rejected'} [${label}]: ${snippet}`,
      `    Previous reply: ${previousOutput ?? '(none)'}`,
      `    Reason: ${reason}`,
    ]),
    ...candidates.flatMap(({ title, rule, lean, alternatives, evidenceCount, snippets }) => [
      `${title} (${evidenceCount} evidence)`,
      `  Rule: ${rule}`,
      `  Lean: ${lean}`,
      ...alternatives.map((alt) => `  Alternative: ${alt}`),
      ...snippets.map((snippet) => `  - ${snippet}`),
    ]),
    ...(!candidates.length ? ['No candidates with two distinct evidence events.'] : []),
  ].join('\n');
}

export function formatTrustReport(report) {
  const timing = ({ medianMs, p90Ms, n }) => n ? 'median ' + medianMs + ' ms, p90 ' + p90Ms + ' ms (n=' + n + ')' : 'no samples (n=0)';
  const fmt = (value) => value ?? 'n/a';
  const comms = (label, row) => label + ' (' + row.ownerInputs + ' inputs) | ' +
    [...Object.entries(row.buckets), ...Object.entries(row.subBuckets)].map(([key, { count, per100 }]) =>
      key + ' ' + count + ' (' + fmt(per100) + '/100)').join(' | ');
  const a = report.ownerAttention;
  const j = report.reopenedJudgments;
  return [
    'Trust telemetry ' + report.window.since + ' to ' + report.window.untilExclusive + ' (exclusive)',
    `Labeler ${report.labeler} | run $${report.labelerCost.runUsd.toFixed(6)} | estimated $${report.labelerCost.estimatedDailyUsd.toFixed(6)}/day`,
    ...(report.budget?.unmetered ? ['Backfill stopped after a request returned without usage. Reported spend is a lower bound.']
      : report.budget?.budgetStopped ? ['Backfill stopped at the configured budget.'] : []),
    comms('All', report.comms.overall),
    ...DIMENSIONS.flatMap((dimension) => Object.entries(report.comms[dimension])
      .map(([key, row]) => comms(dimension + ' ' + key, row))),
    'Repeated clarification clusters ' + report.repeatedClarifications,
    'Revision latency | ' + timing(report.revisionLatency),
    'Reopened judgments ' + j.total + ' (' + j.reversals + ' reversals, ' + j.deskReasks + ' Desk re-asks)',
    ...STAGES.map((stage) => stage + ' | ' + timing(report.timeToShip[stage])),
    'Owner inputs/day mean ' + fmt(a.averageInputsPerDay),
    'Daily owner inputs | ' + Object.entries(a.inputsPerDay).map(([day, count]) => day + ' ' + count).join(' | '),
    'Owner active minutes ' + a.activeMinutes + ' (mean ' + fmt(a.averageActiveMinutesPerDay) + '/day)',
    'Desk latency | ' + timing(a.deskLatency),
    'Owner touches per merged unit ' + fmt(a.ownerTouchesPerUnit),
    'Median stall unblock ms ' + fmt(a.medianUnblockMs),
  ].join('\n');
}

function parseDay(value) {
  const ts = /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') ? Date.parse(value) : NaN;
  if (!Number.isFinite(ts) || new Date(ts).toISOString().slice(0, 10) !== value) throw new Error('Expected YYYY-MM-DD');
  return ts;
}

export function parseTrustArgs(args, now = Date.now()) {
  const options = { now };
  let json = false;
  let evalFixture = false;
  let prefs = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--json') json = true;
    else if (flag === '--no-llm') options.noLlm = true;
    else if (flag === '--cached-only') options.cachedOnly = true;
    else if (flag === '--backfill') options.backfill = true;
    else if (flag === '--max-budget-usd') {
      options.maxBudgetUsd = Number(args[++i]);
      if (!Number.isFinite(options.maxBudgetUsd) || options.maxBudgetUsd <= 0) throw new Error('Expected a positive dollar budget');
    }
    else if (flag === '--eval-fixture') evalFixture = true;
    else if (flag === '--prefs') prefs = true;
    else if (flag === '--since') {
      const value = args[++i];
      const relative = /^([1-9]\d*)d$/.exec(value ?? '');
      options.since = relative ? now - Number(relative[1]) * DAY : parseDay(value);
      if (!Number.isFinite(new Date(options.since).getTime())) throw new Error('Invalid --since window');
    } else if (flag === '--until') options.until = parseDay(args[++i]) + DAY;
    else throw new Error('Unknown argument');
  }
  if (prefs && (evalFixture || options.backfill)) throw new Error('--prefs cannot evaluate fixtures or backfill');
  if (options.maxBudgetUsd !== undefined && !options.backfill) throw new Error('--max-budget-usd requires --backfill');
  if (prefs) options.since ??= PREFS_START;
  if (options.since >= (options.until ?? now + 1)) throw new Error('--since must precede the end of the window');
  if ((options.noLlm || options.cachedOnly) && evalFixture) throw new Error('--eval-fixture requires the model');
  return { options, json, ...(evalFixture && { evalFixture }), ...(prefs && { prefs }) };
}

const isEntryPoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint && process.send) {
  process.once('message', async ({ since, deadline }) => {
    process.send(await auditTrust({ since, deadline }), () => process.disconnect());
  });
} else if (isEntryPoint) {
  try {
    const { options, json, evalFixture, prefs } = parseTrustArgs(process.argv.slice(2));
    if (prefs) {
      const report = await auditPreferences(options);
      console.log(json ? JSON.stringify(report, null, 2) : formatPreferences(report));
    } else if (evalFixture) {
      const report = await evaluateFixture();
      console.log(JSON.stringify(report, null, 2));
      if (report.agreement.haiku.percent < 80 || report.unavailable) process.exitCode = 1;
    } else {
      const report = await auditTrust({ ...options, includeSamples: json });
      console.log(json ? JSON.stringify(report, null, 2) : formatTrustReport(report));
    }
  } catch (err) {
    console.error('Trust audit failed: ' + err.message);
    process.exitCode = 1;
  }
}
