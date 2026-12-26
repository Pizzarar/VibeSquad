#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  countClarificationClusters, countDeskReasks, decisionCards, parseTrustArgs, readComms, readGlobalBootLogs, readLogs, scrubSample, shipTimings, summarizeTimings,
} from './audit-trust.mjs';
import { fixerBucket, fixOfferBucket, isDecisionApproval, isSystemNotice, loadRuns, REPORT_EVIDENCE } from './audit-owner-stamps.mjs';
import { createCommsLabeler, createNeedsYouLabeler, labelComms, summarizeLabels } from './comms-labeler.mjs';
import { isHubLane, loadTeamsRegistry, resolveLaneQuery } from '../server/identity.mjs';
import { readLaneCodes, readUsageLedger } from '../server/providers-catalog.mjs';
import { DECISION_REF_PREFIX, DECISIONS_LOOKBACK_MS, isOwnerYouEntry, labelItemId, logItemId, openDecisions } from '../server/decisions.mjs';
import { readInboxCards } from '../server/inbox.mjs';
import { entryVerdict, parseVerdictLine } from '../server/verdict.mjs';
import { isNeedsYouType } from '../server/needs-you-fields.mjs';
import { ARCHIVE_LEDGER_FILE } from '../server/team-worktrees.mjs';
import { resolveManagedWorktreeRoot } from '../server/scratch-paths.mjs';
import { LEGACY_NEEDS_LABEL, LEGACY_NEEDS_REASON, readJsonFileWithBom } from '../server/user-settings.mjs';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const UNIT = 'plan (proxy)';
const PLAN_FILENAME = /\bPLAN_[\w-]+\.md\b/gi;
const PLAN_PATH = /\bdocs[\\/]PLAN_[\w./\\-]+\.md\b/gi;
const PRESENTATION = new Set(['clarify', 'reformat', 'missing-options', 'repeat-answered']);
const MANUAL_STEP = /^(?:(?:i (?:just |manually )?|i (?:had to|went ahead and|will|['’]ll) )(?:(?:manually |just )?(?:git |vs ))?(?:restart(?:ed)?|push(?:ed)?|merg(?:e|ed))|(?:\/restart|(?:git (?:push|merge)|vs (?:restart|push|merge))))\b/i;
const OWNER_SELF_NOTICE = /^(?:(?:i(?:[’']m| am) )?(?:swapping|switching)|i (?:just )?(?:set|restarted|updated))\b/i;
const NEW_IDEA = /^(?:new idea\b|idea:\s|what if\b|i have an idea\b)/i;
const tsOf = (value) => typeof value === 'number' ? value : Date.parse(value);
const noValue = (reason) => ({ value: null, reason });
const byTime = (a, b) => a.ts - b.ts;
const laneKey = ({ squad, lane }) => JSON.stringify([squad, lane]);
const inWindow = (ts, { since, until }) => ts >= since && ts < until;
const date = (ts) => new Date(ts).toISOString();
const needsYouValue = (labels) => labels['needs-you'] || labels[LEGACY_NEEDS_LABEL];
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
const ZERO_FAILURE_COUNT = /\b(?:(?:0+|zero)\s+(?:tests?\s+)?(?:fail(?:ed|ures?|ing tests?)?)|(?:fail(?:ed|ures?)?)\s*[:=]\s*0+(?!\s+(?:tests?\s+)?fail(?:ed|ures?)?\b))\b/gi;
const COMPLETION_PREFIX = /^\s*(?:\(auto\)\s*)?[*_`]*(PASS|FAIL)\b[*_`]*\s*:?\s*/i;
const LABELED_VERDICT = /^\s*[*_`]*(?:(?:UX|code|review)\s+)?verdict\s*[:=]?\s*[*_`]*(PASS|FAIL)\b/i;
const NESTED_VERDICT = /^\s*(?:\*\*(PASS|FAIL)\*\*|(PASS|FAIL):)/i;

function recordedReviewVerdict(entry, text) {
  if (entry.type !== 'done') return null;
  return entryVerdict(entry)?.verdict ?? parseVerdictLine(text)?.verdict ??
    parseVerdictLine(text.replace(COMPLETION_PREFIX, '$1 '))?.verdict ??
    parseVerdictLine(text.replace(COMPLETION_PREFIX, ''))?.verdict ?? null;
}

function effectiveVerdict(entry, text) {
  const reviewVerdict = recordedReviewVerdict(entry, text);
  if (reviewVerdict) return reviewVerdict;
  const prefix = COMPLETION_PREFIX.exec(text);
  const body = text.slice(prefix?.[0].length ?? 0);
  // Historical digests can prepend their own status to the worker's verdict.
  const labeled = LABELED_VERDICT.exec(body);
  const nested = prefix && NESTED_VERDICT.exec(body);
  return (labeled?.[1] ?? nested?.[1] ?? nested?.[2] ?? prefix?.[1])?.toUpperCase();
}

function completionVerdict(entry) {
  const text = entry.text ?? '';
  const verdict = effectiveVerdict(entry, text);
  if (verdict) return verdict;
  const summary = text.replace(ZERO_FAILURE_COUNT, ' ');
  if (entry.pass === true) return 'PASS';
  if (entry.pass === false || /\bFAIL\b/i.test(summary)) return 'FAIL';
  return /\bPASS\b/i.test(text) ? 'PASS' : null;
}

const isFailed = (entry) => completionVerdict(entry) === 'FAIL';
const isPass = (entry) => entry.type === 'done' && completionVerdict(entry) === 'PASS';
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

const ideaIds = (text) => (text.toLowerCase().match(/\bidea-\d+\b/g) ?? []);
const planStem = (plan) => path.posix.basename(plan).replace(/\.md$/i, '').toLowerCase();
const PLAN_MENTION = /[\w./\\-]*\bPLAN_[\w-]+(?:\.md\b)?/gi;
const shaMatches = (a, b) => a.startsWith(b) || b.startsWith(a);

function namedPlans(entry, candidates) {
  const names = [...(entry.text ?? '').matchAll(PLAN_MENTION)].map(([name]) => name);
  if (entry.plan) names.push(entry.plan);
  const paths = new Set();
  const stems = new Set();
  for (const name of names) {
    if (/[\\/]/.test(name)) {
      const full = normalizePlan(/\.md$/i.test(name) ? name : name + '.md');
      if (full) paths.add(full.toLowerCase());
    } else {
      stems.add(planStem(name));
    }
  }
  return { explicit: names.length > 0, matches: candidates.filter(({ plan }) =>
    paths.has(plan.toLowerCase()) || stems.has(planStem(plan))) };
}

function pushMatches(entry, candidates, lane, named) {
  if (named.explicit) return named.matches;
  const ideas = ideaIds(references(entry));
  if (ideas.length) return candidates.filter((plan) => ideas.some((id) => plan.ideas.has(id)));

  const inLane = lane ? candidates.filter((plan) => plan.lanes.includes(lane)) : candidates;
  const hashes = shas(entry);
  const fromHash = (plan) => hashes.some((sha) => plan.hashes.some((hash) => shaMatches(sha, hash)));
  const shaMatch = inLane.find(fromHash);
  if (shaMatch) return [shaMatch];

  const compatible = inLane.filter((plan) => !hashes.length || !plan.hashes.length);
  const branchMatch = matchingPlan(entry, compatible, { allowSlug: false });
  if (branchMatch) return [branchMatch];

  // Use time only when one plan on the named lane was handed off or completed recently.
  const recent = lane && !hashes.length ? compatible.filter((plan) => plan.pushedAt === null &&
    entry.ts - Math.max(plan.completedAt ?? plan.handoffAt, plan.handoffs.at(-1)) <= 30 * MINUTE) : [];
  return recent.length === 1 ? recent : [];
}

function planLifecycle(logs, { since, until }, resolveLane, isRoot) {
  const cohort = new Map();
  const lanes = new Map();
  const pushes = [];
  for (const entry of logs) {
    if (entry.ts < since) continue;
    const lane = laneKey(entry);
    const plan = handoffPlan(entry);
    if (plan) {
      const key = JSON.stringify([entry.squad, plan.toLowerCase()]);
      if (!cohort.has(key)) {
        cohort.set(key, { plan, squad: entry.squad, lane: entry.lane, lanes: [], handoffAt: entry.ts,
          doneAt: null, pushedAt: null, completedAt: null, lastState: 'handoff',
          branches: new Set(), hashes: [], ideas: new Set(), handoffs: [] });
      }
      const record = cohort.get(key);
      record.handoffs.push(entry.ts);
      if (!record.lanes.includes(entry.lane)) record.lanes.push(entry.lane);
      for (const id of ideaIds(references(entry))) record.ideas.add(id);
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
      const candidates = [...cohort.values()].filter((record) => record.squad === entry.squad).reverse();
      const named = namedPlans(entry, candidates);
      pushes.push(entry);
      for (const record of pushMatches(entry, candidates, push.lane, named)) record.pushedAt ??= entry.ts;
      continue;
    }
    const candidates = [...(lanes.get(lane) ?? [])].reverse();
    const named = namedPlans(entry, candidates);
    const matched = named.explicit ? named.matches : [matchingPlan(entry, candidates)].filter(Boolean);
    for (const record of matched) {
      if (matched.length === 1) {
        for (const id of ideaIds(references(entry))) record.ideas.add(id);
      }
      record.lastState = entry.type === 'done' ? 'done without PASS' : entry.type;
      if (isComplete(entry, record)) {
        record.completedAt = entry.ts;
        if (isPass(entry)) record.doneAt ??= entry.ts;
        for (const branch of branchNames(entry)) record.branches.add(branch);
        record.hashes.push(...shas(entry));
      }
    }
  }

  const bySquad = groupBy(cohort.values(), ({ squad }) => squad);
  const namedPushes = pushes.map((entry) => namedPlans(entry, bySquad.get(entry.squad) ?? []).matches)
    .filter((matches) => matches.length);
  const namedPushPlans = new Set(namedPushes.flat());
  const plans = [...cohort.values()].map(({ branches, hashes, ideas, completedAt, lastState, ...plan }) => {
    const { handoffAt, doneAt, pushedAt } = plan;
    const status = pushedAt !== null ? 'pushed' : doneAt !== null ? 'done' : 'unfinished';
    return { ...plan, status, lastState: status === 'pushed' ? 'pushed' : status === 'done' ? 'done PASS' : lastState,
      ageMs: (pushedAt ?? doneAt ?? until) - handoffAt };
  });
  return { plans, namedPushCoverage: { decisions: namedPushes.length, plans: namedPushPlans.size,
    pushed: [...namedPushPlans].filter(({ pushedAt }) => pushedAt !== null).length } };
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
    const direct = candidates.filter((plan) => plan.lanes.includes(lane));
    const eligible = namesPlan ? candidates.filter(({ plan }) => paths.size
      ? paths.has(plan.toLowerCase()) : filenames.has(path.basename(plan).toLowerCase())) : candidates;
    const inLane = (hints) => {
      const lanes = new Set(hints.map((hint) => resolveLane(squad, hint.replace(/^@/, ''))));
      const matching = eligible.filter((plan) => plan.lanes.some((lane) => lanes.has(lane)));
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

function deskTimestamp(entry) {
  return typeof entry.rawTs === 'string' ? entry.rawTs : date(entry.ts);
}

function deskRefs(entry) {
  return (entry.refs ?? []).filter((ref) => ref.startsWith(DECISION_REF_PREFIX))
    .map((ref) => ref.slice(DECISION_REF_PREFIX.length));
}

function readDeskHistory(logs, cards, until, teams, agents, ownerNames) {
  const agentIds = new Set(agents.map(({ id }) => id));
  const isOwner = (entry) => isOwnerYouEntry(entry, { ownerNames, agentIds });
  const grouped = groupBy(logs.filter((entry) => entry.ts < until &&
    (isNeedsYouType(entry.type) || isOwner(entry) || entry.closes?.length)).sort(byTime)
    .map((entry) => ({ ...entry, _deskEntry: { ...entry, ts: deskTimestamp(entry) } })), (entry) => entry.squad);
  function lowerBound(entries, time) {
    let start = 0;
    let end = entries.length;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (entries[mid].ts < time) start = mid + 1;
      else end = mid;
    }
    return start;
  }
  const squadEntries = [...grouped].map(([id, entries]) => ({
    id,
    entries,
    deskEntries: entries.map((entry) => entry._deskEntry),
  }));
  // Keep every agent that has/had a needs-you label or is referenced by a grouped log entry (for owner/close checks in openDecisions).
  const referencedAgentIds = new Set();
  for (const { entries } of squadEntries) {
    for (const e of entries) {
      if (e.agent) referencedAgentIds.add(e.agent);
      if (e.senderId) referencedAgentIds.add(e.senderId);
      if (e.askerId) referencedAgentIds.add(e.askerId);
    }
  }
  const deskRelevantAgents = agents.filter((agent) =>
    agent.snapshots?.length || Boolean(needsYouValue(agent.labels ?? {})) || referencedAgentIds.has(agent.id));
  const snapCache = new Map();
  const snapshots = (now) => {
    const cached = snapCache.get(now);
    if (cached) return cached;
    const res = openDecisions({
      squads: squadEntries.map(({ id, entries, deskEntries }) => ({
        id,
        entries: deskEntries.slice(lowerBound(entries, now - DECISIONS_LOOKBACK_MS), lowerBound(entries, now)),
      })),
      agents: deskRelevantAgents.flatMap(({ snapshots: states, ...current }) => {
        if (now === until) return [current];
        let lo = 0, hi = (states?.length ?? 0) - 1, found = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          if (states[mid].ts < now) { found = mid; lo = mid + 1; }
          else hi = mid - 1;
        }
        return found >= 0 ? [{ ...current, ...states[found] }] : [{ ...current, labels: { ...current.labels, 'needs-you': '', [LEGACY_NEEDS_LABEL]: '' } }];
      }), teams, now, ownerNames,
    });
    snapCache.set(now, res);
    return res;
  };
  const logged = cards.map((card) => ({
    ...card, id: card.id ?? logItemId(card.squad, { ...card, ts: deskTimestamp(card) }),
  }));
  const labelHistory = agents.flatMap((agent) => (agent.snapshots ?? []).flatMap((state) => {
    const value = needsYouValue(state.labels);
    if (!value || value === 'cleared' || state.archived || state.status === 'closed') return [];
    const ask = String(state.labels['needs-you-reason'] || state.labels[LEGACY_NEEDS_REASON] || value).replace(/\s+/g, ' ').trim();
    const squad = state.labels.team;
    const lane = state.labels.lane;
    if (!ask || !squad || !lane) return [];
    const at = String(state.labels['needs-you-at'] ?? '').trim();
    const id = labelItemId(agent.id, at, ask);
    return [{ id, squad, lane, ts: Number.isFinite(tsOf(at)) ? tsOf(at) : state.updatedAt, ask, askerId: agent.id, source: 'label' }];
  }));
  const loggedAsks = new Set(logged.map((log) => JSON.stringify([log.squad, log.agent,
    String(log.text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()])));
  const historical = new Map(logged.map((card) => [card.id, card]));
  for (const card of labelHistory) {
    if (!historical.has(card.id) && !loggedAsks.has(JSON.stringify([card.squad, card.askerId, card.ask.toLowerCase()]))) {
      historical.set(card.id, card);
    }
  }
  const history = [...historical.values()];
  const cardById = new Map(history.map((card) => [card.id, card]));
  const interactions = logs.filter((entry) => entry.ts < until && isOwner(entry) &&
    (!isSystemNotice(entry.text ?? '') || deskRefs(entry).length));
  const lastOrdinaryReply = new Map();
  const historyByLane = groupBy(history, (card) => laneKey({ ...card, lane: String(card.lane ?? '').toLowerCase() }));
  const answered = new Set();
  const decisions = interactions.slice().sort(byTime).flatMap((entry) => {
    const [id] = deskRefs(entry);
    if (id) {
      // Further refs close superseded asks. Only the first ref was answered.
      if (answered.has(id) || /^Decision Desk: dismissed\b/i.test(entry.text)) return [];
      const card = cardById.get(id);
      if (card && (card.squad !== entry.squad || card.ts > entry.ts)) return [];
      answered.add(id);
      return [{ ...entry, decisionIds: [id], lane: card?.lane ?? entry.lane }];
    }
    const lane = String(entry.lane ?? '').toLowerCase();
    const key = laneKey({ ...entry, lane });
    const earliest = Math.max(lastOrdinaryReply.get(key) ?? -Infinity, entry.ts - DECISIONS_LOOKBACK_MS);
    lastOrdinaryReply.set(key, entry.ts);
    // The Desk closes every older open ask in this Squad/lane, including agent labels.
    if (!(historyByLane.get(key) ?? []).some((card) => card.ts >= earliest && card.ts < entry.ts && !answered.has(card.id))) return [];
    const decisionIds = snapshots(entry.ts).filter((card) =>
      card.squad === entry.squad && card.lane.toLowerCase() === lane && !answered.has(card.id)).map((card) => card.id);
    for (const decisionId of decisionIds) answered.add(decisionId);
    return decisionIds.length ? [{ ...entry, decisionIds }] : [];
  });
  const open = snapshots(until);
  const labelChanges = agents.flatMap((agent) => (agent.snapshots ?? []).map(({ ts }) => ts));
  return { history, interactions, decisions, open, snapshots, labelChanges };
}

function ownerSessions(inputs, decisions, interactions, window) {
  const times = [...new Set([...inputs, ...interactions].map(({ ts }) => ts))].sort((a, b) => a - b);
  const picks = [...decisions.map(({ ts }) => ts), ...inputs.filter(({ sub, text }) =>
    sub === 'approval' || isDecisionApproval(text) || /^Alt:\s/i.test(text ?? '')).map(({ ts }) => ts)].sort((a, b) => a - b);
  const gaps = [];
  const returns = [];
  for (let i = 1; i < times.length; i++) {
    const ts = times[i];
    if (ts - times[i - 1] < 60 * MINUTE) continue;
    gaps.push({ start: times[i - 1], end: ts });
    if (inWindow(ts, window)) returns.push({ ts });
  }
  // A long ongoing gap is observable even while the owner has yet to return.
  if (times.length && window.until - times.at(-1) >= 60 * MINUTE) gaps.push({ start: times.at(-1), end: window.until });
  return {
    times, gaps,
    returns: returns.map(({ ts }, i) => {
      const end = returns[i + 1]?.ts ?? window.until;
      return { ts, end, firstPick: picks.find((pick) => pick >= ts && pick < end),
        answers: decisions.filter((answer) => answer.ts >= ts && answer.ts < end).sort(byTime) };
    }),
  };
}

const STALL_CAUSES = [
  ['quota', /\b(?:quota|capped|rate limit|capacity returns|no eligible pool|429)\b/i],
  ['restart/drain', /\b(?:restart|drain|maintenance)\w*\b/i],
  ['quiet-hours', /\bquiet[- ]hours\b/i],
  ['owner-wait', /\b(?:owner(?:[ -](?:wait|GO|approval|call|decision))?|needs.you|desk (?:answer|pick))\b/i],
  ['crash/no-report', /\b(?:crash\w*|no[- ]report|no (?:done|verdict)|timeout|died|exited)\b/i],
  ['missing-context', /\b(?:missing context|context loss|lost context|bad brief|missing (?:brief|handoff))\b/i],
];

// Completion categories used to split the residual stall cohort.
const FORMER_OTHER_CAUSES = [
  ['unverified-report', /^UNVERIFIED \(digest logged nothing\)/i],
  ['soft/context-limit', /\b(?:soft limit|context limit|context window|token limit|token budget)\b/i],
  ['interrupted', /\b(?:stopped|interrupted|cancelled|canceled|aborted|standing down|stood down)\b/i],
  ['partial-handoff', /\b(?:WIP|unfinished|incomplete|not (?:finished|done|completed)|part(?:ly|ially) (?:done|complete)|partial (?:handoff|implementation)|checkpoint before finishing)\b/i],
];

const TEST_BUILD_FAILURE = /\b(?:tests? failed|failed tests?|[1-9]\d* failing tests?|test failures?|build fail(?:ed|ure)|failed to build|compile error|CI (?:failed|red))\b/i;
const REVIEW_WAIT = /\b(?:waiting (?:on|for)|awaiting|blocked (?:on|by)) (?:an? |the )?(?:cross[- ]family |UX )?(?:(?:re[- ]?)?review(?:er)?|(?:review )?verdict)\b|\b(?:re[- ]?)?review(?: verdict)? (?:is )?pending\b/i;
const REVIEW_REPORT = /^\s*[*_`]*FAIL\b[^.;\n]{0,80}\b(?:UX (?:(?:re[- ]?)?review|verdict|R\d+)|(?:security|sec|code) review|review findings)\b/i;
const REVIEW_FINDINGS = /\b(?:[1-9]\d* (?:critical|high|major|medium|minor|low|findings?)|[CHM]\d+\b|fails?)\b|\b(?:blockers?|findings?):/i;

function classifyStall(entry, text) {
  const reviewVerdict = recordedReviewVerdict(entry, text);
  if (reviewVerdict === 'FAIL') return 'review-failed';
  const originalCause = STALL_CAUSES.find(([, pattern]) => pattern.test(references(entry)))?.[0];
  if (originalCause) return originalCause;
  if (TEST_BUILD_FAILURE.test(text)) return 'test/build-failure';
  if (entry.type === 'done') {
    const reportBody = text.replace(COMPLETION_PREFIX, '');
    if (LABELED_VERDICT.exec(reportBody)?.[1]?.toUpperCase() === 'FAIL' ||
        (REVIEW_REPORT.test(text) && REVIEW_FINDINGS.test(reportBody))) return 'review-failed';
  }
  const completionCause = FORMER_OTHER_CAUSES.find(([, pattern]) => pattern.test(text))?.[0];
  if (completionCause) return completionCause;
  return REVIEW_WAIT.test(text) ? 'review-waits' : 'other';
}

function summarizeStalls(rows) {
  const stallsByCause = Object.fromEntries([
    ...STALL_CAUSES.map(([key]) => key), 'review-waits', 'review-failed',
    ...FORMER_OTHER_CAUSES.map(([key]) => key), 'test/build-failure', 'other',
  ].map((key) => [key, 0]));
  const formerOtherTexts = new Map();
  for (const entry of rows) {
    // Count logged blockers and failed completions.
    if (entry.type !== 'blocker' && !(entry.type === 'done' && isFailed(entry))) continue;
    const text = entry.text?.trim() || '(empty)';
    const cause = classifyStall(entry, text);
    stallsByCause[cause]++;
    if (STALL_CAUSES.some(([key]) => key === cause) || cause === 'review-waits' || cause === 'review-failed') continue;
    formerOtherTexts.set(text, (formerOtherTexts.get(text) ?? 0) + 1);
  }
  const topFormerOtherStallTexts = [...formerOtherTexts].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([text, count]) => ({ text: scrubSample(text), count }));
  return { stallsByCause, topFormerOtherStallTexts };
}

function frictionMetrics({ window, logs, timeline, desk, plans, merges, isRoot, resolveLane, needsYouLabels, sources }) {
  const rows = logs.filter(({ ts }) => inWindow(ts, window));
  const { times, gaps, returns } = timeline;
  const duringAbsence = (ts) => inWindow(ts, window) && gaps.some(({ start, end }) => ts > start && ts < end);
  const first = returns.flatMap(({ ts, firstPick }) => firstPick === undefined ? [] : [firstPick - ts]);
  const agentClosures = groupBy(rows.filter((entry) => entry.type === 'decision' && entry.closes?.length), ({ ts }) => ts);
  const closures = [...new Set([
    ...agentClosures.keys(),
    ...desk.interactions.map(({ ts }) => ts),
    ...desk.history.map(({ ts }) => ts + DECISIONS_LOOKBACK_MS),
    ...desk.labelChanges,
  ])].sort((a, b) => a - b);
  const clear = returns.flatMap(({ ts, end, answers }) => {
    if (!desk.snapshots(ts).length) return [];
    const candidates = closures.filter((time) => time >= ts && time < end);
    const cleared = candidates.find((time) => {
      if (desk.snapshots(time + 1).length) return false;
      // An already empty Desk or a final self-close does not measure clearance.
      const closing = agentClosures.get(time) ?? [];
      return desk.snapshots(time).some((card) => !closing.some((entry) =>
        entry.squad === card.squad && entry.agent === card.askerId && entry.closes.includes(card.id)));
    });
    const stop = cleared ?? answers.at(-1)?.ts;
    return stop === undefined ? [] : [(stop - ts) / MINUTE];
  });
  const clearTiming = summarizeTimings(clear);
  const { medianMs, p90Ms, n } = summarizeTimings(desk.open.map(({ ts }) => Math.max(0, window.until - ts)));
  const blockers = { genuine: 0, avoidable: 0, haiku: 0, regexFallback: 0, unclassified: 0,
    fixOffers: sources.fixOffers ?? noValue('no agent output source') };
  for (const card of new Map([...desk.history.filter(({ ts }) => inWindow(ts, window)), ...desk.open]
    .map((card) => [card.id, card])).values()) {
    const label = needsYouLabels.get(card.id);
    if (!label) { blockers.unclassified++; continue; }
    blockers[label.label]++;
    blockers[label.labeler === 'haiku' ? 'haiku' : 'regexFallback']++;
  }

  const planCost = new Map();
  const explore = sources.agents?.filter((agent) => agent.explore) ?? [];
  let exploreSpend = 0;
  let hasExploreCost = false;
  for (const agent of sources.agents ?? []) {
    const turns = agent.turnCosts ?? (Number.isFinite(agent.costUsd) ? [{ ts: agent.ts, costUsd: agent.costUsd }] : []);
    const lane = resolveLane(agent.squad, agent.lane ?? '');
    const lanePlans = plans.filter((plan) => plan.squad === agent.squad && plan.lanes.includes(lane) &&
      (!isRoot(agent.squad, lane) || plan.lanes.every((planLane) => isRoot(plan.squad, planLane))));
    for (const { ts, costUsd } of turns) {
      if (!inWindow(ts, window) || !Number.isFinite(costUsd)) continue;
      if (agent.explore) {
        hasExploreCost = true;
        exploreSpend += costUsd;
      }
      const active = lanePlans.filter((plan) => plan.handoffAt <= ts && ts <= (plan.pushedAt ?? plan.doneAt ?? window.until));
      const recent = (plan) => plan.handoffs.findLast((at) => at <= ts);
      active.sort((a, b) => recent(b) - recent(a) || b.handoffAt - a.handoffAt);
      const plan = (agent.plan && matchingPlan({ plan: agent.plan }, active)) || active[0];
      if (plan) planCost.set(plan, (planCost.get(plan) ?? 0) + costUsd);
    }
  }
  const doneAgents = new Set(logs.filter(({ type }) => type === 'done')
    .flatMap(({ agent, refs = [] }) => [agent, ...refs]).filter((id) => typeof id === 'string'));
  const costs = perPlan([...planCost.values()]);
  const goCards = sources.goCards ?? 0;
  const fixedUnits = new Set([
    ...merges.filter((merge) => merge.fixedAfterMerge && inWindow(merge.mergedAtMs, window))
      .map((merge) => merge.unit ?? merge.sha ?? merge),
    ...(sources.fixers?.fixAfterMerge.map(([unit]) => unit) ?? []),
  ]);
  const archiveCount = sources.archives == null ? noValue('no retention log') :
    new Set(sources.archives.filter((entry) => entry.op === 'archive' && entry.commit && inWindow(tsOf(entry.at), window))
      .map(({ commit }) => commit)).size;
  return {
    timeToFirstMeaningfulDecision: { ...summarizeTimings(first), returns: returns.length },
    minutesToClearDecide: { medianMinutes: clearTiming.medianMs, p90Minutes: clearTiming.p90Ms, n: clearTiming.n },
    authorizedProgressDuringAbsence: {
      donePass: rows.filter((entry) => isPass(entry) && duringAbsence(entry.ts)).length,
      merges: new Set(merges.filter(({ mergedAtMs }) => duringAbsence(mergedAtMs)).map((merge) => merge.sha ?? merge)).size,
      hubPushes: rows.filter((entry) => hubPush(entry, resolveLane, isRoot) && duringAbsence(entry.ts)).length,
      gaps: gaps.filter(({ end }) => end > window.since).length,
    },
    genuineVsAvoidableNeedsYou: blockers,
    outstandingQuestions: { count: n, medianAgeMs: medianMs, p90AgeMs: p90Ms },
    misroutedThoughts: {
      inboxBounces: rows.filter((entry) => entry.action === 'bounce' ||
        (['decision', 'handoff', 'metric'].includes(entry.type) &&
         (/\b(?:bounced? (?:inbox |combined )?(?:card |idea-|#)|inbox bounce[d:]?\s)/i.test(entry.text) ||
          /\bidea-\d+\b.*\bbounced to\b/i.test(entry.text)))).length,
      unintendedDispatches: sources.agents?.filter((agent) => inWindow(agent.ts, window) &&
        agent.completedTurns === 0 && !doneAgents.has(agent.id) &&
        agent.stoppedAt >= agent.ts && agent.stoppedAt - agent.ts < 10 * MINUTE &&
        times.some((ts) => ts <= agent.ts && agent.ts - ts < 10 * MINUTE)).length ?? noValue('no agent lifecycle source'),
      riffBotHubReroutes: rows.filter((entry) => (isRoot(entry.squad, entry.lane) || /riffbot/i.test(entry.agent ?? '')) &&
        /\b(?:re[- ]?rout(?:e|ed|ing)|routed owner)\b/i.test(entry.text)).length,
    },
    ...summarizeStalls(rows),
    lostWorkDuplicateOpsRegressions: {
      archivedUnmergedCommits: archiveCount,
      duplicateDispatches: sources.fixers?.successorClasses['duplicate dispatch'] ?? noValue('no agent lifecycle source'),
      fixAfterMerge: fixedUnits.size,
    },
    deliveryTimeCostPerPlan: {
      stages: sources.ship ?? Object.fromEntries(['cardToHandoff', 'handoffToDone', 'doneToPushed', 'total']
        .map((stage) => [stage, summarizeTimings([])])),
      cost: { medianUsd: costs.median, meanUsd: costs.mean, n: planCost.size },
      topPlansByCost: [...planCost].sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([{ plan, squad, lane }, costUsd]) => ({ plan, squad, lane, costUsd })),
    },
    exploreSpendPerUsefulDiscovery: {
      spendUsd: hasExploreCost ? exploreSpend : null, goCards, agents: explore.length,
      usdPerGo: goCards && hasExploreCost ? exploreSpend / goCards : null,
    },
    actualCost: { subscriptions: sources.subscriptions ?? null },
  };
}

/** Pure scorecard over normalized trust events, epoch-ms timestamps, and boot metric events. */
export function computeW1Scorecard({
  window, logs = [], inputs = [], evidence = [], evidenceGroups = null, cards = [], merges = [], bootEvents = readBootEvents(logs),
  resolveLane = (_squad, lane) => lane.toLowerCase(), isRoot = isRootLane, identities = new Map(),
  classifyAvoidableNeedsYou = () => false, needsYouLabels = new Map(), frictionSources = {},
  teams = [], deskAgents = [], ownerNames = ['you'], ownerTimelineInputs = inputs,
  desk = readDeskHistory(logs, cards, window.until, teams, deskAgents, ownerNames),
}) {
  const canonical = (row) => ({ ...row, lane: resolveLane(row.squad, row.lane ?? '') });
  const orderedLogs = logs.filter((entry) => entry.ts < window.until).map(canonical).sort(byTime);
  const { plans, namedPushCoverage } = planLifecycle(orderedLogs, window, resolveLane, isRoot);
  const ownerInputs = inputs.filter((input) => inWindow(input.ts, window)).map(canonical).sort(byTime);
  const timeline = ownerSessions(ownerTimelineInputs, desk.decisions, desk.interactions, window);
  const avoidableAnswers = desk.decisions.filter((entry) => inWindow(entry.ts, window)).flatMap((entry) => {
    const decisionId = entry.decisionIds.find((id) => needsYouLabels.get(id)?.label === 'avoidable');
    return decisionId ? [{ ...entry, decisionId }] : [];
  });
  // Desk answers are recorded in the team log even when delivery produces no owner transcript input.
  // Collapse a transcript copy of the same delivered answer so it contributes one rescue.
  for (const entry of avoidableAnswers) {
    const delivered = ownerInputs.find((input) => !input.decisionId && input.squad === entry.squad &&
      input.lane === resolveLane(entry.squad, entry.lane) && Math.abs(input.ts - entry.ts) <= MINUTE &&
      input.text?.trim() === entry.text?.trim());
    if (delivered) delivered.decisionId = entry.decisionId;
    else ownerInputs.push(canonical(entry));
  }
  ownerInputs.sort(byTime);
  const attributed = attributeInputs(ownerInputs, plans, { until: window.until, resolveLane, isRoot, identities });
  // Collect report timestamps as plain numbers per canonical (squad, lane) so large output logs never allocate/sort millions of objects.
  const reports = new Map();
  const addReportTs = (key, ts) => {
    let arr = reports.get(key);
    if (!arr) { arr = []; reports.set(key, arr); }
    arr.push(ts);
  };
  if (evidenceGroups) {
    for (const g of evidenceGroups) {
      const key = JSON.stringify([g.squad, resolveLane(g.squad, g.lane ?? '')]);
      let arr = reports.get(key);
      if (!arr) { arr = []; reports.set(key, arr); }
      for (let i = 0; i < g.times.length; i++) arr.push(g.times[i]);
    }
  }
  for (const e of evidence) addReportTs(laneKey(canonical(e)), e.ts);
  for (const entry of orderedLogs) {
    if (!isSystemNotice(entry.text ?? '') && (['commit', 'report', 'output', 'done'].includes(entry.type) ||
      (entry.type === 'decision' && REPORT_EVIDENCE.test(entry.text ?? '')))) {
      addReportTs(laneKey(entry), entry.ts);
    }
  }
  for (const arr of reports.values()) arr.sort((a, b) => a - b);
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
      while (laneReports[reportIndex] <= input.ts) {
        lastReport = Math.max(lastReport, laneReports[reportIndex++]);
      }
      const { ts, bucket, sub, text = '', agentId } = input;
      const stalled = (stalls.get(lane) ?? []).some(({ stalledAt, unblockedAt }) =>
        stalledAt <= ts && unblockedAt > ts && unblockedAt <= end && unblockedAt - ts <= 30 * MINUTE);
      const approved = sub === 'approval' || isDecisionApproval(text);
      const newWork = bucket === 'perspective' || (bucket === 'other' && ['directive', 'new-idea'].includes(sub));
      const steering = approved || bucket === 'revise' || newWork || (bucket === 'other' && sub == null && NEW_IDEA.test(text.trim()));
      let kind;
      if (needsYouLabels.get(input.decisionId)?.label === 'avoidable' || classifyAvoidableNeedsYou(input, plan)) kind = 'avoidable-needs-you';
      else if (OWNER_SELF_NOTICE.test(text.trim())) steeringCount++;
      else if (!approved && MANUAL_STEP.test(text.trim())) kind = 'manual-agent-step';
      else if (steering) steeringCount++;
      else if (bucket === 'presentation' && PRESENTATION.has(sub)) kind = sub;
      else if (bucket === 'misunderstood') kind = 'misunderstood';
      else if (bucket === 'other' && sub === 'bug-report') kind = 'bug-report';
      else if (sub === 'status' && ts - lastReport >= 120 * MINUTE) kind = 'status-nag';
      else if (stalled && !newWork) kind = 'stall-unblock';
      if (kind) rescues.push({ kind, ts, agentId, bucket, sub, snippet: scrubSample(text) });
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
    namedPushCoverage,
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
    friction: frictionMetrics({ window, logs: orderedLogs, timeline, desk, plans, merges, isRoot, resolveLane,
      needsYouLabels, sources: frictionSources }),
    plans: plans.map(({ handoffs, ...plan }) => plan),
  };
}

export function formatW1Duration(ms) {
  if (!Number.isFinite(ms)) return 'n/a';
  const [scale, unit] = ms >= DAY ? [DAY, 'd'] : ms >= 60 * MINUTE ? [60 * MINUTE, 'h'] : [MINUTE, 'min'];
  return `${Number((ms / scale).toPrecision(3))} ${unit}`;
}

export function formatW1Decide(clear, { includeP90 = false } = {}) {
  if (clear.n < 5) return `too few (n=${clear.n})`;
  const median = formatW1Duration(clear.medianMinutes * MINUTE);
  const p90 = includeP90 ? `, p90 ${formatW1Duration(clear.p90Minutes * MINUTE)}` : '';
  return `median ${median}${p90} (n=${clear.n})`;
}

export function formatW1Desk({ count, medianAgeMs, p90AgeMs }, { includeP90 = false } = {}) {
  if (!count) return '0 open';
  const p90 = includeP90 ? `, p90 age ${formatW1Duration(p90AgeMs)}` : '';
  return `${count} open, median age ${formatW1Duration(medianAgeMs)}${p90}`;
}

export function formatW1StallTexts(samples) {
  return samples.length ? ['Top former Other stall texts:', ...samples.map(({ count, text }) => `  ${count} × ${text}`)] : [];
}

function formatFriction(friction) {
  const format = (n) => Number(n.toFixed(4));
  const value = (entry) => typeof entry === 'number' ? format(entry) : `n/a (${entry.reason})`;
  const latency = (median, p90, n, missing) => n
    ? `median ${formatW1Duration(median)}, p90 ${formatW1Duration(p90)} (n=${n})`
    : `n/a (${missing}, n=0)`;
  const { timeToFirstMeaningfulDecision: first, minutesToClearDecide: clear,
    authorizedProgressDuringAbsence: progress, genuineVsAvoidableNeedsYou: blockers,
    outstandingQuestions: outstanding, misroutedThoughts: routes, stallsByCause: stalls, topFormerOtherStallTexts,
    lostWorkDuplicateOpsRegressions: lost, deliveryTimeCostPerPlan: delivery,
    exploreSpendPerUsefulDiscovery: explore, actualCost } = friction;
  const stages = Object.entries(delivery.stages).map(([stage, { medianMs, n }]) =>
    `${stage} ${n ? `median ${formatW1Duration(medianMs)} (n=${n})` : 'n/a (no stage samples, n=0)'}`).join(', ');
  const cost = delivery.cost.n
    ? `median ${format(delivery.cost.medianUsd)} USD, mean ${format(delivery.cost.meanUsd)} USD (n=${delivery.cost.n})`
    : 'n/a (no agent costs attributed to cohort plans, n=0)';
  const spend = explore.spendUsd === null ? 'n/a (no recorded Explore costs)' : `${format(explore.spendUsd)} USD`;
  const discovery = explore.usdPerGo === null ? `n/a (${explore.goCards ? 'no recorded Explore costs' : 'no GO cards'})`
    : `${format(explore.usdPerGo)} USD/GO`;
  return [
    'Friction',
    `Time to first meaningful decision: ${latency(first.medianMs, first.p90Ms, first.n, 'no return with a decision')} | returns ${first.returns}`,
    `Minutes to clear Decide: ${formatW1Decide(clear, { includeP90: true })}`,
    `Authorized progress during absence: done PASS ${progress.donePass}, merges ${progress.merges}, Hub pushes ${progress.hubPushes} (gaps ${progress.gaps})`,
    `Genuine blockers vs avoidable permission requests: genuine ${blockers.genuine}, avoidable ${blockers.avoidable} (Haiku ${blockers.haiku}, regex fallback ${blockers.regexFallback}, unclassified ${blockers.unclassified}); STAMPS bucket-5 fix offers ${value(blockers.fixOffers)}`,
    `Open Desk questions: ${formatW1Desk(outstanding, { includeP90: true })}`,
    `Misrouted thoughts / unintended dispatches: inbox bounces ${routes.inboxBounces}, unintended dispatches ${value(routes.unintendedDispatches)}, RiffBot/Hub re-routes ${routes.riffBotHubReroutes}`,
    ...formatW1StallTexts(topFormerOtherStallTexts),
    `Stalls by cause: ${Object.entries(stalls).map(([key, count]) => `${key} ${count}`).join(', ')}`,
    `Lost work / duplicate ops / regressions: archived-unmerged commits ${value(lost.archivedUnmergedCommits)}, duplicate dispatches ${value(lost.duplicateDispatches)}, fix-after-merge ${value(lost.fixAfterMerge)}`,
    `Delivery time / cost per plan: ${stages} | agent cost ${cost}`,
    ...delivery.topPlansByCost.map(({ plan, squad, lane, costUsd }) =>
      `  ${format(costUsd)} USD | ${squad}/${lane} | ${plan}`),
    `Explore spend per useful discovery: ${discovery} (spend ${spend}, GO cards ${explore.goCards}, agents ${explore.agents})`,
    `Actual $: ${actualCost.subscriptions === null ? 'unset (owner enters plan prices)' : `subscriptions ${JSON.stringify(actualCost.subscriptions)}`}`,
  ];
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
    `Hub pushes naming a cohort plan: ${report.namedPushCoverage.decisions} decisions | named plans marked pushed: ${report.namedPushCoverage.pushed}/${report.namedPushCoverage.plans}`,
    ...report.unfinished.map(({ plan, lane, ageMs, lastState }) => `  ${plan} [${lane}] ${formatW1Duration(ageMs)}, ${lastState}`),
    `Reopened judgments: ${reopened.total} (${reopened.reversals} reversals, ${reopened.deskReasks} Desk re-asks)`,
    `Repeated clarification clusters: ${report.repeatedClarifications}`,
    `8k brief guard: ${number(briefGuard.perDay)} worker boots > 8k/day (target: ${briefGuard.target})`,
    ...formatFriction(report.friction),
  ].join('\n');
}

function readJsonLines(file, filter = () => true) {
  let content;
  try { content = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return content.split('\n').filter(filter).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

export const FRICTION_EVENT_TYPES = new Set(['created', 'meta', 'archive', 'unarchive', 'cancel', 'exit', 'error', 'status', 'session', 'turn_done']);

export function foldFrictionAgent(id, events, archivedInit, window) {
  let lastOwnerBeforeWindow = -Infinity;
  const created = events.find((event) => event.type === 'created');
  if (!created || tsOf(created.ts) >= window.until) return { lastOwnerBeforeWindow };
  const ts = tsOf(created.ts);
  let meta = created.meta ?? {};
  let archived = archivedInit;
  let exited = false;
  let status;
  let hasSession = false;
  let wasOnDesk = false;
  let changedAt = ts;
  const snapshots = [];
  const agentSnapshot = (at) => {
    const labels = { ...meta.labels };
    for (const key of ['team', 'lane', 'role']) if (meta[key]) labels[key] = meta[key];
    return { ts: at, labels, archived, updatedAt: changedAt,
      resumable: status === 'lost' && hasSession && !exited, status: exited ? 'closed' : status };
  };
  let stoppedAt;
  let completedTurns = 0;
  let prevCost = 0;
  const turnCosts = [];
  for (const event of events.sort((a, b) => tsOf(a.ts) - tsOf(b.ts))) {
    const at = tsOf(event.ts);
    if (at >= window.until) continue;
    if (event.type === 'input' && event.owner === true && at < window.since &&
        typeof event.text === 'string' && event.text.trim() && !isSystemNotice(event.text)) {
      lastOwnerBeforeWindow = Math.max(lastOwnerBeforeWindow, at);
    }
    if (event.type === 'meta') {
      meta = { ...meta, ...event.patch, labels: { ...meta.labels, ...event.patch?.labels } };
      if (event.patch?.labels && ('needs-you' in event.patch.labels || LEGACY_NEEDS_LABEL in event.patch.labels)) changedAt = at;
    }
    if (event.type === 'session' && event.sessionId) hasSession = true;
    if (event.type === 'status') status = event.status ?? event.state;
    if (event.type === 'archive' || event.type === 'unarchive') archived = event.type === 'archive';
    if (event.type === 'exit') exited = true;
    if (['archive', 'cancel', 'error'].includes(event.type) || event.aborted || event.stoppedReason ||
        (event.type === 'status' && /^(?:cancelled|canceled|aborted|archived|error|failed)$/.test(status)) ||
        (event.type === 'exit' && event.code)) stoppedAt ??= at;
    if (event.type === 'turn_done') {
      if (/^(?:cancelled|canceled|aborted|error.*)$/.test(event.stopReason)) stoppedAt ??= at;
      else completedTurns++;
      const cost = event.costUsd;
      if (Number.isFinite(cost) && cost >= 0) {
        const delta = cost >= prevCost ? cost - prevCost : cost;
        prevCost = cost;
        if (inWindow(at, window)) turnCosts.push({ ts: at, costUsd: delta });
      }
    }
    const onDesk = Boolean(needsYouValue(meta.labels ?? {}));
    if ((onDesk || wasOnDesk) && ['created', 'meta', 'archive', 'unarchive', 'exit', 'status', 'session'].includes(event.type)) {
      snapshots.push(agentSnapshot(at));
    }
    wasOnDesk = onDesk;
  }
  const labels = meta.labels ?? {};
  const lane = created.meta?.labels?.lane ?? created.meta?.lane ?? labels.lane ?? meta.lane;
  const squad = created.meta?.labels?.team ?? created.meta?.team ?? labels.team ?? meta.team;
  const plan = labels.plan ?? labels['vs.plan'] ?? created.meta?.plan ?? meta.plan ?? labels.job?.match(PLAN_PATH)?.[0];
  const explore = /\b(?:conference(?:-room)?|research)\b/i.test([lane, labels.role, labels.job, meta.role, meta.profile].join(' '));
  // Keep the spawn-time plan association if a live agent's labels have since moved.
  const agent = { id, ts, squad, lane, plan: created.meta?.labels?.plan ?? created.meta?.labels?.['vs.plan'] ?? plan,
    explore, turnCosts, stoppedAt, completedTurns };
  const current = agentSnapshot(window.until);
  const deskAgent = (snapshots.length || ['lead', 'brainstorm', 'former-lead', 'former-brainstorm'].includes(current.labels.role))
    ? { id, ...current, cwd: meta.cwd ?? created.cwd, snapshots }
    : null;
  return { agent, deskAgent, lastOwnerBeforeWindow };
}

export function readFrictionAgents(home, window, { archivedOnly = false, skipFiles = null } = {}) {
  const agents = [];
  const deskAgents = [];
  let lastOwnerBeforeWindow = -Infinity;
  const dir = path.join(home, 'runner', 'agents');
  const archivedDir = path.join(home, 'runner', 'agents-archive');
  const seen = skipFiles ? new Set(skipFiles) : new Set();
  const folders = archivedOnly ? [archivedDir] : [dir, archivedDir];
  for (const folder of folders) {
    if (!fs.existsSync(folder)) continue;
    for (const file of fs.readdirSync(folder)) {
      if (!file.endsWith('.jsonl') || seen.has(file)) continue;
      seen.add(file);
      const location = path.join(folder, file);
      if (folder === archivedDir && (fs.statSync(location, { throwIfNoEntry: false })?.mtimeMs ?? 0) < window.since) continue;
      const events = readJsonLines(location, (line) =>
        /"type"\s*:\s*"(?:created|meta|archive|unarchive|cancel|exit|error|status|session|turn_done)"/.test(line) ||
        (/"type"\s*:\s*"input"/.test(line) && /"owner"\s*:\s*true/.test(line))) ?? [];
      const res = foldFrictionAgent(file.slice(0, -6), events, folder === archivedDir, window);
      if (res.lastOwnerBeforeWindow > lastOwnerBeforeWindow) lastOwnerBeforeWindow = res.lastOwnerBeforeWindow;
      if (res.agent) agents.push(res.agent);
      if (res.deskAgent) deskAgents.push(res.deskAgent);
    }
  }
  return { agents: fs.existsSync(dir) || fs.existsSync(archivedDir) ? agents : undefined, deskAgents, lastOwnerBeforeWindow };
}

function countExploreGo(logs, inbox, rooms, window) {
  const exploreCards = new Set(inbox.filter((card) =>
    /\b(?:conference(?:-room)?|research)\b/i.test([card.laneId, card.source, card.tags].join(' '))).map(({ id }) => id));
  const go = new Set();
  for (const entry of logs) {
    if (!inWindow(entry.ts, window) || !['you', 'decision', 'handoff'].includes(entry.type)) continue;
    const text = references(entry);
    if (!/\bowner[- ]GO\b/i.test(text)) continue;
    const room = rooms.find(({ id }) => id && text.includes(id.slice(0, 8)));
    const ids = text.match(/\bidea-\d+\b/gi) ?? [];
    if (room) go.add(room.id);
    else for (const id of ids) {
      if (exploreCards.has(id) || /\b(?:conference room|research card|slate)\b/i.test(text)) go.add(id);
    }
  }
  return go.size;
}

export async function auditW1Scorecard({
  home = process.env.VIBESQUAD_HOME || path.join(os.homedir(), '.vibesquad'),
  since, until = Date.now() + 1, now = Date.now(), noLlm = false, cachedOnly = false, backfill = false, reviewRun, runs,
  logs, comms, friction, fixOffers,
} = {}) {
  logs ??= readLogs(home);
  const bootEvents = readBootEvents([...logs, ...readGlobalBootLogs(home)]);
  const window = { since: since ?? -Infinity, until };
  const agentDir = path.join(home, 'runner', 'agents');
  const hasAgentDir = fs.existsSync(agentDir);
  runs ??= hasAgentDir ? loadRuns(agentDir) : [];
  const { inputs: observedInputs, evidence, evidenceGroups, identities, roles } = comms ?? readComms(agentDir,
    { ...window, since: since === undefined ? -Infinity : since - 60 * MINUTE }, { includeOutputs: true, runs });
  const inputs = observedInputs.filter(({ ts }) => inWindow(ts, window));
  window.since = since ?? Math.min(inputs[0]?.ts ?? now, logs[0]?.ts ?? now, bootEvents.reduce((min, event) => Math.min(min, event.ts), now), until - 1);
  // Use cached labels throughout. Limit new requests so a cold cache still yields a report.
  let deadlineMs;
  const labeler = createCommsLabeler({
    home, noLlm: noLlm || cachedOnly, backfill, reviewRun, useCacheWithoutModel: true,
    timeoutMs: backfill ? undefined : 3000, canRequest: () => Date.now() < deadlineMs,
  });

  const laneCodes = readLaneCodes(home);
  const localTeams = readJsonFileWithBom(path.join(home, 'teams.json'), { rewriteBom: false, recordWarning: false }).data;
  const teams = loadTeamsRegistry(Array.isArray(localTeams?.teams) ? localTeams : undefined, { rewriteBom: false });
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
  const settings = readJsonFileWithBom(path.join(home, 'settings.json'), { rewriteBom: false, recordWarning: false }).data;
  const ownerNames = ['you', settings?.userName].filter(Boolean);
  const inbox = readInboxCards(home, { rewriteBom: false });
  const { agents, deskAgents, lastOwnerBeforeWindow } = friction ?? readFrictionAgents(home, window);
  const cards = decisionCards(logs, until);
  const desk = readDeskHistory(logs, cards, until, teams, deskAgents, ownerNames);
  const answeredIds = new Set(desk.decisions.filter(({ ts }) => inWindow(ts, window)).flatMap(({ decisionIds }) => decisionIds));
  const needsYouItems = [...new Map([
    ...desk.history.filter((card) => inWindow(card.ts, window) || answeredIds.has(card.id)),
    ...desk.open,
  ].map((item) => [item.id, item])).values()];
  const needsYouLabeler = createNeedsYouLabeler({ home, noLlm: noLlm || cachedOnly, backfill, reviewRun,
    timeoutMs: backfill ? undefined : 3000, canRequest: () => Date.now() < deadlineMs });
  deadlineMs = backfill ? Infinity : Date.now() + 10_000;
  // Start with Desk asks and share the same four model slots with the W1 inputs.
  const work = [...needsYouItems.map((item) => ({ item, classify: needsYouLabeler })),
    ...inputs.map((item) => ({ item, classify: labeler }))];
  const results = await labelComms(work, ({ item, classify }) => classify(item));
  const needsLabels = results.slice(0, needsYouItems.length);
  const labels = results.slice(needsYouItems.length);
  const needsYouLabels = new Map(needsYouItems.map(({ id }, index) => [id, needsLabels[index]]));
  const roots = resolveManagedWorktreeRoot(process.env, os.homedir());
  const archiveFile = path.join(process.env.VIBESQUAD_WORKTREES_DIR || home === path.join(os.homedir(), '.vibesquad')
    ? roots : path.join(home, 'worktrees'), ARCHIVE_LEDGER_FILE);
  const mergeBranches = merges.flatMap((merge) => (merge.branch ?? merge.unit) ? [{ branch: merge.branch ?? merge.unit, ts: merge.mergedAtMs }] : []);
  const rooms = readJsonFileWithBom(path.join(home, 'conference-rooms.json'), { rewriteBom: false, recordWarning: false }).data?.rooms ?? [];
  const frictionSources = {
    agents,
    archives: readJsonLines(archiveFile),
    fixers: hasAgentDir ? fixerBucket(runs.filter((run) => inWindow(tsOf(run.ts), window)), mergeBranches) : undefined,
    fixOffers: fixOffers ?? (hasAgentDir ? fixOfferBucket(agentDir, { ...window, until: until - 1 }).total : undefined),
    goCards: countExploreGo(logs, inbox, rooms, window),
    ship: shipTimings(logs, inbox, roles, window, new Map([...laneCodes.byTeam].flatMap(([squad, lanes]) =>
      [...lanes].map(([code, lane]) => [JSON.stringify([squad, code]), lane])))),
    subscriptions: settings?.usage?.subscriptions,
  };
  const scorecard = computeW1Scorecard({
    window, logs, bootEvents, identities, inputs: inputs.map((input, i) => ({ ...input, bucket: labels[i].bucket, sub: labels[i].sub })),
    evidence, evidenceGroups, cards, merges, resolveLane, isRoot, needsYouLabels, frictionSources, teams, deskAgents, ownerNames, desk,
    ownerTimelineInputs: [
      ...(Number.isFinite(lastOwnerBeforeWindow) ? [{ ts: lastOwnerBeforeWindow }] : []),
      ...inputs.map((input, i) => ({ ...input, sub: labels[i].sub }))],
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
