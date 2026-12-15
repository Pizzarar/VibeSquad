import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { logItemId } from '../server/decisions.mjs';
import {
  auditTrust, countClarificationClusters, countDeskReasks, formatTrustReport, parseTrustArgs,
  summarizeTimings,
} from '../scripts/audit-trust.mjs';

const minute = 60_000;
const day = 1440 * minute;
const T = Date.parse('2026-11-08');
const plan = 'docs/PLAN_TEST.md';
const when = (m) => T + m * minute;

function fixture(t) {
  const root = path.join(os.homedir(), '.cache', 'vs-test-tmp');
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
const stat = (n, medianMs, p90Ms = medianMs) => ({ n, medianMs, p90Ms });

test('reads transcript context, classifies all buckets, and groups clarification and attention', (t) => {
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
  const report = auditTrust({ home, since: T, until: T + 2 * day, includeSamples: true });
  const { comms, ownerAttention: a } = report;
  assert.equal(comms.overall.ownerInputs, 14);
  assert.equal(comms.overall.subBuckets.approval.count, 1);
  assert.ok(report.unclassifiedSample.includes('can we [redacted]'));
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
  assert.equal(JSON.stringify(report).includes('Where is the report'), false);
  assert.match(formatTrustReport(report), /Repeat.* 1\nRevision latency/);
});

test('joins Decision Desk answers and re-asks, evidence versions, plan stages and usage ledger', (t) => {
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

  const report = auditTrust({ home, since: T, until: T + day });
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

test('honors timing boundaries and emits empty timing distributions', (t) => {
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
  assert.deepEqual(auditTrust({ home, since: T, until: T + day }).timeToShip.total, stat(0, null));
  assert.deepEqual(parseTrustArgs(['--since', '2d', '--until', '2026-11-08', '--json'], T),
    { options: { now: T, since: T - 2 * day, until: T + day }, json: true });
  assert.throws(() => parseTrustArgs(['--since', '2026-11-31'], T), /YYYY-MM-DD/);
});
