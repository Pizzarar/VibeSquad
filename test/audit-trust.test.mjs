import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { logItemId } from '../server/decisions.mjs';
import { COMMS_PROMPT_VERSION } from '../scripts/comms-labeler.mjs';
import {
  auditPreferences, auditTrust, countClarificationClusters, countDeskReasks, formatTrustReport, parseTrustArgs,
  summarizeTimings,
} from '../scripts/audit-trust.mjs';

const minute = 60_000;
const day = 1440 * minute;
const T = Date.parse('2026-11-08');
const plan = 'docs/PLAN_TEST.md';
const when = (m) => T + m * minute;

function fixture(t) {
  const root = path.join(os.homedir(), '.cache', 'vs-test-tmp', 'per-trust-t4');
  fs.mkdirSync(root, { recursive: true });
  const home = fs.mkdtempSync(path.join(root, 'audit-trust-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  function write(file, contents) {
    const target = path.join(home, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  const lines = (file, entries) => write(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\ninvalid\n');
  const run = (id, lane, entries) => lines('runner/agents/' + id + '.jsonl', [
    { ts: when(-2), type: 'created', provider: 'provider-a', model: 'model-a', meta: { lane, team: 'squad', role: 'brainstorm' } },
    ...entries,
  ]);
  return { home, lines, run, write };
}

const input = (m, text, fields) => ({ ts: when(m), type: 'input', text, owner: true, ...fields });
const output = (m, text, fields) => ({ ts: when(m), type: 'output', text, ...fields });
const log = (m, type, text, fields) => ({
  ts: new Date(when(m)).toISOString(), agent: 'agent-a', lane: 'lane-a', type, text, ...fields,
});

test('mines current cached owner labels and requires two distinct private excerpts', async (t) => {
  const { home, run, lines } = fixture(t);
  const start = 23 * 1440;
  const entries = [
    input(start - 1, 'what does this mean?', { seq: 1 }),
    input(start, 'what do you mean, Quincy? /private/notes.note', { seq: 2 }),
    input(start + 1, 'which card did you mean? q@example.org', { seq: 3 }),
    input(start + 2, 'What do you mean?', { seq: 4 }),
    input(start + 3, 'what other options are available?', { seq: 5 }),
    input(start + 4, 'make it shorter please', { seq: 6 }),
    input(start + 5, 'show the options please', { seq: 7 }),
    input(start + 6, 'can you give me the options?', { seq: 8 }),
    input(start + 7, 'plain words please', { seq: 9 }),
    input(start + 8, 'make it shorter', { seq: 10, owner: false }),
  ];
  run('prefs-run', 'prefs-lane', entries);
  const label = (seq, sub, bucket = 'presentation', promptVersion = COMMS_PROMPT_VERSION) => ({
    agentId: 'prefs-run', seq, model: 'claude-haiku-5-5', promptVersion,
    label: { bucket, sub, confidence: 1 }, usage: { tokens: 10, usd: 0 },
  });
  lines('trust/labels.jsonl', [
    label(1, 'clarify'), label(2, 'clarify'), label(3, 'clarify'), label(4, 'clarify'),
    label(5, 'more-options', 'perspective'), label(6, 'reformat'), label(7, 'missing-options'),
    label(8, 'missing-options', 'presentation', COMMS_PROMPT_VERSION - 1), label(10, 'reformat'),
  ]);
  const cache = path.join(home, 'trust/labels.jsonl');
  const before = fs.readFileSync(cache, 'utf8');
  assert.deepEqual(await auditPreferences({ home, now: when(start + 10) }), {
    cachedInputs: 6,
    candidates: [{
      signal: 'clarify', title: 'Lead with a direct explanation', evidenceCount: 3,
      snippets: ['what do you mean, [redacted]? [redacted]', 'which card did you mean? [redacted]'],
    }],
  });
  assert.equal(fs.readFileSync(cache, 'utf8'), before);
  assert.deepEqual(parseTrustArgs(['--prefs', '--json'], when(start + 10)), {
    options: { since: when(start), now: when(start + 10) }, prefs: true, json: true,
  });
  assert.throws(() => parseTrustArgs(['--prefs', '--backfill']), /cache-only/);
  assert.throws(() => parseTrustArgs(['--prefs', '--eval-fixture']), /cache-only/);
});
const stat = (n, medianMs, p90Ms = medianMs) => ({ n, medianMs, p90Ms });

test('reads transcript context, classifies all buckets, and groups clarification and attention', async (t) => {
  const { home, run } = fixture(t);
  run('agent-a', 'lane-a', [
    output(-1, 'Here is the current plan.'),
    input(0, 'huh?'),
    input(2, 'what do you mean?'),
    input(3, 'table pls'),
    input(4, 'options?'),
    output(5, 'A. First\n'),
    output(5.5, 'B. Second'),
    input(6, 'options?'),
    input(8, 'can we @private-name private@example.invalid https://example.invalid /local/path 1234567890'),
    input(18, 'actually, stop'),
    { ts: when(19), type: 'session', model: 'model-b' },
    input(20, 'revise the header'),
    output(21, 'Working on it'),
    input(22, 'no i said the footer'),
    output(23, 'PA'),
    output(23, 'SS'),
    input(24, 'Approved: Change it. Go ahead.'),
    input(25, 'New team log event: change'),
    input(26, 'ordinary agent delivery', { owner: false }),
    input(28, 'unmarked agent delivery', { owner: undefined }),
    input(27, '[Decision Desk] generated delivery'),
    input(54, 'shorter'),
    input(55, 'Where is the report?'),
    output(56, 'The report is in the inbox.'),
    input(57, 'Where is the report?'),
  ]);
  run('agent-b', 'lane-b', [output(0, 'Ready'), input(1, 'huh?'), output(22, 'PASS')]);
  const report = await auditTrust({ home, since: T, until: T + 2 * day, includeSamples: true, noLlm: true });
  const { comms, ownerAttention: a } = report;
  assert.equal(comms.overall.ownerInputs, 14);
  assert.equal(comms.overall.subBuckets.approval.count, 1);
  assert.ok(report.unclassifiedSample.includes('can we [redacted]'));
  assert.equal(report.labeler, 'regex-fallback');
  assert.deepEqual(report.agreement, { matches: 0, total: 0, percent: null });
  assert.deepEqual(report.labelerCost, { runTokens: 0, runUsd: 0, estimatedDailyUsd: 0 });
  assert.deepEqual(comms.lane['lane-a'].buckets.presentation, { count: 5, per100: 38.46 });
  assert.equal(comms.role.brainstorm.buckets.perspective.count, 1);
  assert.equal(comms.model['model-b'].buckets.revise.count, 1);
  assert.equal(comms.provider['provider-a'].buckets.misunderstood.count, 1);
  assert.equal(comms.overall.buckets.other.count, 4);
  assert.equal(comms.overall.subBuckets['missing-options'].count, 1);
  assert.equal(comms.overall.subBuckets.clarify.count, 3);
  assert.equal(comms.overall.subBuckets.reformat.count, 1);
  assert.equal(comms.overall.subBuckets['repeat-answered'].count, 1);
  assert.equal(report.repeatedClarifications, 1);
  assert.deepEqual(report.revisionLatency, stat(2, 2 * minute, 3 * minute));
  assert.deepEqual(report.reopenedJudgments, { total: 1, reversals: 1, deskReasks: 0 });
  assert.deepEqual(a.inputsPerDay, { '2026-11-08': 14, '2026-11-09': 0 });
  assert.equal(a.averageInputsPerDay, 7);
  assert.equal(a.activeMinutes, 17);
  assert.equal(a.averageActiveMinutesPerDay, 8.5);
  assert.equal(a.ownerTouchesPerUnit, null);
  assert.equal(report.unclassifiedSample.filter((sample) => sample === 'Where is the report?').length, 1);
  assert.match(formatTrustReport(report), /Repeat.* 1\nRevision latency/);
});

test('awaits the injected labeler and uses its labels in the report', async (t) => {
  const { home, run } = fixture(t);
  run('agent-a', 'lane-a', [output(1, 'Here is '), output(2, 'the draft.'),
    input(3, 'This banner overwhelms me.', { seq: 42 })]);
  const report = await auditTrust({ home, since: T, until: T + day, includeSamples: true,
    labelerFn: async ({ agentId, seq, text, prevAgentText, regex }) => {
      assert.deepEqual({ agentId, seq, text, prevAgentText }, {
        agentId: 'agent-a', seq: 42, text: 'This banner overwhelms me.', prevAgentText: 'Here is the draft.',
      });
      const usage = { tokens: 200, usd: 0.002 };
      return { bucket: 'revise', sub: 'tweak', regex, labeler: 'haiku', usage, runUsage: usage };
    } });
  assert.equal(report.comms.overall.buckets.revise.count, 1);
  assert.deepEqual(report.unclassifiedSample, []);
  assert.equal(report.labeler, 'haiku');
  assert.deepEqual(report.agreement, { matches: 0, total: 1, percent: 0 });
  assert.deepEqual(report.labelerCost, { runTokens: 200, runUsd: 0.002, estimatedDailyUsd: 0.002 });
  assert.match(formatTrustReport(report), /estimated \$0\.002000\/day/);
});

test('joins Decision Desk answers and re-asks, evidence versions, plan stages and usage ledger', async (t) => {
  const { home, lines, run, write } = fixture(t);
  run('agent-a', 'lane-a', [
    input(1, 'revise it'),
    input(3, 'change it to green'),
    input(6, 'i meant the title'),
    output(7, 'No new result', { versionId: 'v1' }),
    input(8, 'revise the title'),
    output(9, 'No new result', { versionId: 'v1' }),
  ]);
  const ask = log(-60, 'needs-you', 'Fallback text', { summary: 'Ship green header today' });
  const reask = log(45, 'needs-you', 'Ship green header tomorrow');
  const dismissed = log(30, 'needs-you', 'Dismiss this item');
  const superseded = log(31, 'needs-you', 'Older draft');
  const deskRef = (entry) => 'decision:' + logItemId('squad', entry);
  lines('teams/squad/log.jsonl', [
    ask, log(0, 'you', 'Decision Desk: option 1', { refs: [deskRef(ask)] }),
    log(2, 'commit', 'Saved revision'),
    log(4, 'decision', 'Update abc1234', { lane: 'other' }),
    log(5, 'decision', 'New result', { versionId: 'v1' }),
    log(10, 'done', 'Saved current revision'),
    log(20, 'handoff', 'buddy -> lead plan=' + plan, { refs: ['idea-7'] }),
    log(21, 'handoff', 'lead rn-abc -> rn-def plan=' + plan),
    log(22, 'done', 'FAIL', { plan }),
    log(25, 'done', 'PASS abc1234', { plan }),
    log(26, 'decision', 'Pushed @other abc1234', { lane: 'hub' }),
    log(27, 'decision', 'Pushed @a fff1112', { lane: 'hub' }),
    log(28, 'decision', 'Pushed @a abc123456', { lane: 'hub' }),
    dismissed, superseded, log(32, 'you', 'Decision Desk: dismissed', { refs: [deskRef(dismissed)] }),
    reask, log(49, 'you', 'Decision Desk: reply', { refs: [deskRef(reask), deskRef(superseded)] }),
    log(60, 'needs-you', 'Dismiss this item'),
    log(61, 'needs-you', 'Older draft'),
    log(62, 'needs-you', 'Ship green header today', { lane: 'other' }),
  ]);
  lines('teams/another/log.jsonl', [log(65, 'needs-you', 'Ship green header today')]);
  write('teams.json', JSON.stringify({ teams: [{ id: 'squad', lanes: [{ id: 'lane-a', code: 'a' }] }] }));
  write('inbox.json', JSON.stringify([{ id: 'idea-7', createdAt: when(15), teamId: 'squad', laneId: 'lane-a' }]));
  lines('runner/usage-ledger.jsonl', [{ kind: 'unit', sha: 'abc123456', lane: 'lane-a', ts: new Date(when(25)).toISOString() }]);

  const report = await auditTrust({ home, since: T, until: T + day, noLlm: true });
  assert.deepEqual(report.revisionLatency, stat(4, 2 * minute, 4 * minute));
  assert.deepEqual(report.reopenedJudgments, { total: 1, reversals: 0, deskReasks: 1 });
  assert.deepEqual(report.ownerAttention.deskLatency, stat(2, 32 * minute, 60 * minute));
  assert.equal(report.ownerAttention.ownerTouchesPerUnit, 10);
  assert.ok(Number.isFinite(report.ownerAttention.medianUnblockMs));
  assert.deepEqual(report.timeToShip, {
    cardToHandoff: stat(1, 5 * minute), handoffToDone: stat(1, 5 * minute),
    doneToPushed: stat(1, 3 * minute), total: stat(1, 13 * minute),
  });
});

test('honors timing boundaries and emits empty timing distributions', async (t) => {
  const { home } = fixture(t);
  const clarify = (ts, agent = 'agent-a') => ({ ts, agent, bucket: 'presentation', sub: 'clarify' });
  assert.equal(countClarificationClusters([
    clarify(when(0)), clarify(when(30)), clarify(when(61)), clarify(when(62), 'agent-b'),
  ]), 1);
  const base = { ts: T - 1, answeredAt: T, ask: 'Ship green header today', squad: 'squad', lane: 'lane-a' };
  assert.equal(countDeskReasks([
    base, { ...base, ts: T + 14 * day, answeredAt: null, ask: 'TODAY, ship green header today.' },
    { ...base, ts: T + 14 * day + 1, answeredAt: null },
  ], { since: T, until: T + 15 * day }), 1);
  assert.deepEqual(summarizeTimings([10, 1, 2, 3, 4, 5, 6, 7, 8, 9]), stat(10, 5.5, 9));
  assert.deepEqual((await auditTrust({ home, since: T, until: T + day, noLlm: true })).timeToShip.total, stat(0, null));
  assert.deepEqual(parseTrustArgs(['--since', '2d', '--until', '2026-11-08', '--json'], T),
    { options: { now: T, since: T - 2 * day, until: T + day }, json: true });
  assert.throws(() => parseTrustArgs(['--since', '2026-11-31'], T), /YYYY-MM-DD/);
});
