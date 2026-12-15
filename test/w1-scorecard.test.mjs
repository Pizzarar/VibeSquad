import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseTrustArgs } from '../scripts/audit-trust.mjs';
import { auditW1Scorecard, computeW1Scorecard, formatW1Scorecard } from '../scripts/w1-scorecard.mjs';

const minute = 60_000;
const start = Date.parse('2026-12-01');
const window = { since: start, until: start + 2 * 1440 * minute };
const at = (offset) => start + offset * minute;
const lane = 'test-lane';
const squad = 'test-squad';
const plan = 'docs/PLAN_SAMPLE.md';
const row = (offset, fields) => ({ ts: at(offset), lane, squad, ...fields });
const handoff = (offset = 0, fields) => row(offset, { type: 'handoff', plan, ...fields });
const owner = (offset, bucket, sub, text = 'sample', fields) =>
  row(offset, { agent: 'rn-example', agentId: 'rn-example', bucket, sub, text, ...fields });

test('deduplicates normalized plan paths per lane and matches lifecycle evidence inside the window', () => {
  const report = computeW1Scorecard({
    window,
    logs: [
      handoff(-1, { plan: 'docs/PLAN_OLD.md' }),
      handoff(0, { plan: undefined, text: 'buddy -> lead docs/PLAN_SAMPLE.md', branch: 'sample-v1' }),
      handoff(1, { plan: undefined, text: 'plan=./docs\\drafts\\..\\PLAN_SAMPLE.md' }),
      handoff(2, { lane: 'other' }),
      handoff(3, { plan: 'roadmap/second.md' }),
      handoff(2880, { plan: 'docs/PLAN_LATE.md' }),
      row(4, { type: 'done', plan, text: 'FAIL; previous PASS was superseded' }),
      row(5, { type: 'decision', lane: 'hub', text: 'Pushed @untracked sample-v1' }),
      row(6, { type: 'done', branch: 'sample-v1', text: 'PASS abcdef12' }),
      row(7, { type: 'decision', lane: 'hub', text: 'Pushed @tk refs/heads/sample-v1' }),
      row(8, { type: 'done', plan: 'roadmap/second.md', pass: true }),
      row(2880, { type: 'done', plan, lane: 'other', pass: true }),
    ],
    resolveLane: (_, value) => value === 'tk' ? lane : value,
  });
  assert.equal(report.unit, 'plan (proxy)');
  assert.equal(report.startingCohort, 3);
  assert.equal(report.donePassCount, 2);
  assert.equal(report.donePassShare, 2 / 3);
  assert.equal(report.pushedCount, 1);
  assert.equal(report.pushedShare, 1 / 3);
  assert.deepEqual(report.unfinished, [{ plan, lane: 'other', ageMs: window.until - at(2), lastState: 'handoff' }]);
  assert.deepEqual(report.plans.map((p) => [p.status, p.handoffAt, p.doneAt, p.pushedAt]), [
    ['pushed', at(0), at(6), at(7)], ['unfinished', at(2), null, null], ['done', at(3), at(8), null],
  ]);
});

test('counts rescues and steering separately with time bounds and redacted evidence', () => {
  const text = 'Please clarify https://example.test/path and private@example.test ' + 'word '.repeat(20);
  const report = computeW1Scorecard({
    window,
    logs: [
      handoff(20), handoff(20, { lane: 'elsewhere' }),
      row(200, { type: 'blocker' }),
      row(245, { type: 'decision', text: 'Recovered' }),
      row(310, { type: 'done', plan, pass: true }),
      row(320, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane docs/PLAN_SAMPLE.md' }),
    ],
    evidence: [row(35, {})],
    inputs: [
      owner(19, 'presentation', 'clarify'),
      owner(20, 'presentation', 'clarify', text),
      owner(21, 'presentation', 'reformat'),
      owner(22, 'presentation', 'missing-options'),
      owner(23, 'presentation', 'repeat-answered'),
      owner(24, 'misunderstood', 'correction'),
      owner(25, 'revise', 'tweak'),
      owner(26, 'perspective', 'new-angle'),
      owner(27, 'other', 'directive'),
      owner(28, 'other', null, 'New idea: propose a sample'),
      owner(29, 'other', 'approval', 'Go ahead and push'),
      owner(30, 'other', null, 'I pushed the branch myself'),
      owner(31, 'other', null, 'I had to restart the service'),
      owner(32, 'other', null, 'git merge sample-v1'),
      owner(33, 'other', null, 'Routine context'),
      owner(154, 'other', 'status'),
      owner(155, 'other', 'status'),
      owner(214, 'other', null),
      owner(215, 'other', null),
      owner(216, 'other', 'approval'),
      owner(245, 'other', null),
      owner(312, 'presentation', 'clarify'),
      owner(320, 'presentation', 'clarify'),
      owner(50, 'presentation', 'clarify', 'different Squad', { squad: 'elsewhere' }),
      owner(50, 'presentation', 'clarify', 'different lane', { lane: 'outside' }),
    ],
  });
  const [first, second] = report.plans;
  assert.deepEqual(first.rescues.map(({ kind }) => kind), [
    'clarify', 'reformat', 'missing-options', 'repeat-answered', 'misunderstood',
    'manual-agent-step', 'manual-agent-step', 'manual-agent-step', 'status-nag', 'stall-unblock', 'clarify',
  ]);
  assert.deepEqual(first.rescues[0], {
    kind: 'clarify', ts: at(20), agentId: 'rn-example',
    snippet: first.rescues[0].snippet,
  });
  assert.match(first.rescues[0].snippet, /\[redacted\]/);
  assert.doesNotMatch(first.rescues[0].snippet, /example\.test/);
  assert.ok(first.rescues[0].snippet.length <= 60);
  assert.equal(first.steeringCount, 6);
  assert.deepEqual(second.rescues, []);
  assert.deepEqual(report.rescuesPerAcceptedPlan, { mean: 5.5, median: 5.5, total: 11 });
  assert.deepEqual(report.steeringPerAcceptedPlan, { mean: 3, median: 3, total: 6 });
});

test('surfaces T2 corrections and counts individual worker boots strictly above 8k', () => {
  const ask = 'Pick the launch mode for the preview';
  const boot = (offset, role, chars, estTok) => row(offset, { kv: { role, chars, estTok } });
  const report = computeW1Scorecard({
    window,
    inputs: [owner(5, 'reversal', 'undo'), owner(6, 'presentation', 'clarify'), owner(36, 'presentation', 'clarify')],
    cards: [row(-1, { ask, answeredAt: at(1) }), row(2, { ask, answeredAt: null })],
    bootEvents: [
      boot(-1, 'worker', 40000), boot(0, 'worker', 32000), boot(1, 'worker', 32001),
      boot(2, 'worker', 28000, 8001), boot(3, 'lead', 48000), boot(2880, 'worker', 40000),
    ],
  });
  assert.deepEqual(report.reopenedJudgments, { total: 2, reversals: 1, deskReasks: 1 });
  assert.equal(report.repeatedClarifications, 1);
  assert.deepEqual(report.briefGuard, { over8k: 2, perDay: 1, target: 0 });
  assert.equal(report.donePassShare, null);
  assert.deepEqual(report.rescuesPerAcceptedPlan, { mean: null, median: null, total: 0 });
  const output = formatW1Scorecard(report);
  assert.match(output, /^unit: plan \(proxy\)/);
  assert.match(output, /Reopened judgments: 2 \(1 reversals, 1 Desk re-asks\)/);
  assert.match(output, /Repeated clarification clusters: 1/);
  assert.match(output, /8k brief guard: 1 worker boots > 8k\/day \(target: 0\)/);
});

test('allows W2 to identify an avoidable approval without counting the same input as steering', () => {
  const report = computeW1Scorecard({
    window, logs: [handoff()], inputs: [owner(1, 'other', 'approval')],
    classifyAvoidableNeedsYou: () => true,
  });
  assert.equal(report.plans[0].rescues[0].kind, 'avoidable-needs-you');
  assert.equal(report.plans[0].steeringCount, 0);
});

test('attributes each overlapping owner input once and honors explicit plan mentions', () => {
  const second = 'docs/PLAN_SECOND.md';
  const report = computeW1Scorecard({
    window,
    logs: [handoff(0), handoff(1, { plan: second }), handoff(4)],
    inputs: [
      owner(2, 'misunderstood', 'correction', 'confrence jsut keeps expand lmao i scroll forever'),
      owner(3, 'presentation', 'clarify', 'Clarify docs/PLAN_SAMPLE.md'),
      owner(5, 'presentation', 'clarify', 'Where is the second option?'),
    ],
  });
  assert.deepEqual(report.plans.map(({ rescues }) => rescues.map(({ ts }) => ts)), [[at(3), at(5)], [at(2)]]);
  assert.equal(report.rescuesPerAcceptedPlan.total, 3);
});

test('ignores lead transfers and requires positive evidence for Hub pushes', () => {
  const second = 'docs/PLAN_SECOND.md';
  const report = computeW1Scorecard({
    window,
    logs: [
      handoff(0, { branch: 'sample-v1' }),
      handoff(1, { plan: 'docs/PLAN_V03_STABILIZE.md', text: 'lead rn-abcdef -> rn-fedcba (ord1 -> ord2)' }),
      row(2, { type: 'decision', lane: 'hub', text: 'Pushed @tk unit-a aabbccd to origin/master' }),
      handoff(3, { plan: second }),
      row(4, { type: 'done', text: 'PASS: unrelated worker task' }),
      row(5, { type: 'decision', text: 'Merged sample-v1 as aabbccd' }),
      row(6, { type: 'decision', text: 'Lead4 PASS PLAN_SECOND (suite green).' }),
      row(7, { type: 'decision', lane: 'hub', text: 'Pushed @tk unit-b bbccddee to origin/master' }),
      row(8, { type: 'decision', lane: 'hub', text: 'Pushed @tk aabbccd to origin/master' }),
    ],
    resolveLane: (_, value) => value === 'tk' ? lane : value,
  });
  assert.deepEqual(report.plans.map((p) => [p.plan, p.doneAt, p.pushedAt]), [
    [plan, null, at(8)], [second, null, null],
  ]);
});

test('counts deduplicated boot-size log records directly', () => {
  const metric = (offset, text) => row(offset, { type: 'metric', text: 'boot-size ' + text });
  const worker = metric(0, 'role=worker chars=32001');
  const report = computeW1Scorecard({
    window,
    logs: [worker, { ...worker, squad: 'mirror' }, metric(1, 'role=worker chars=30000 total=36000 estTok=8001'),
      metric(2, 'role=lead chars=45000'), metric(2880, 'role=worker chars=40000')],
  });
  assert.deepEqual(report.briefGuard, { over8k: 2, perDay: 1, target: 0 });
});

test('a Hub push with a conflicting SHA and branch leaves a passed plan unpushed', () => {
  const report = computeW1Scorecard({
    window,
    logs: [
      handoff(0, { branch: 'sample-v1' }),
      row(1, { type: 'done', plan, text: 'PASS aaaaaaa' }),
      row(2, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane branch=sample-v2 bbbbbbb' }),
    ],
  });
  assert.equal(report.donePassCount, 1);
  assert.equal(report.pushedCount, 0);
  assert.equal(report.plans[0].pushedAt, null);
});

test('a lone Merged decision does not count as done PASS', () => {
  const report = computeW1Scorecard({
    window,
    logs: [handoff(), row(1, { type: 'decision', text: 'Merged docs/PLAN_SAMPLE.md' })],
  });
  assert.equal(report.donePassCount, 0);
  assert.equal(report.plans[0].doneAt, null);
});

test('audits Hub routing, squad-level rescues, boot logs, and resumable Haiku backfill from disk', async (t) => {
  const root = path.join(os.homedir(), '.cache', 'vs-test-tmp');
  fs.mkdirSync(root, { recursive: true });
  const home = fs.mkdtempSync(path.join(root, 'w1-scorecard-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  function write(file, value) {
    const target = path.join(home, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, value);
  }
  function lines(file, entries) {
    write(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  }
  const hub = 'dispatch-root';
  const bug = 'bug-chaser';
  const workflow = 'perfection';
  const bugPlan = 'docs/PLAN_BUG_SAMPLE.md';
  write('teams.json', JSON.stringify({ teams: [{ id: squad, lanes: [
    { id: hub, hub: true }, { id: bug, name: 'Bug Chaser', code: 'Bug' },
    { id: workflow, name: 'Workflows', code: 'Perf', aliases: ['workflows-alt'] },
  ] }] }));
  const boot = row(1, { type: 'metric', text: 'boot-size role=worker chars=35000' });
  lines('teams/' + squad + '/log.jsonl', [
    handoff(0, { lane: bug, plan: bugPlan, branch: 'bug-v1' }),
    handoff(0, { lane: workflow }),
    boot,
    row(25, { type: 'done', lane: bug, plan: bugPlan, text: 'PASS aaaaaaa' }),
    row(26, { type: 'decision', lane: workflow, text: 'Merged docs/PLAN_SAMPLE.md' }),
    row(27, { type: 'decision', lane: hub, text: 'Pushed @bug branch=bug-v2 bbbbbbb' }),
  ]);
  lines('logs/legacy.jsonl', [
    boot, row(2, { type: 'metric', text: 'boot-size role=worker chars=36000' }),
    row(3, { type: 'metric', text: 'boot-size role=lead chars=40000' }),
  ]);

  const comm = (offset, text) => row(offset, { type: 'input', owner: true, seq: offset, text });
  const turnDone = (offset) => row(offset, { type: 'turn_done' });
  function transcript(id, lane, entries) {
    lines('runner/agents/' + id + '.jsonl', [
      row(-1, { type: 'created', meta: { team: squad, lane, role: 'lead' } }), ...entries,
    ]);
  }
  transcript('rn-b00000000001', bug, []);
  transcript('rn-f00000000001', hub, [
    comm(3, 'Clarify @bug please'),
    comm(4, 'Clarify perfection please'),
    comm(5, 'Clarify docs/PLAN_SAMPLE.md please'),
    comm(6, 'Clarify this change please'),
    row(7, { type: 'tool', phase: 'call', name: 'mcp__vibesquad__spawn_worker', input: { lane: 'workflows-alt' } }),
    turnDone(8),
    comm(9, 'Clarify the next change please'),
    row(10, { type: 'tool', phase: 'call', name: 'shell', command: 'vs send rn-b00000000001 "handle this"' }),
    turnDone(11),
    comm(12, 'Clarify the preview please'),
    row(13, { type: 'output', text: 'Sent this to @bug for follow-up.' }),
    turnDone(14),
    comm(15, 'Clarify the general wording please'),
    turnDone(16),
    row(17, { type: 'output', text: 'Sent unrelated work to @bug.' }),
    comm(18, 'I had to restart the service'),
    comm(19, 'send it'),
  ]);
  transcript('rn-c00000000001', 'unplanned-lane', [
    comm(20, 'Clarify @per please'),
  ]);

  const cachePath = path.join(home, 'trust', 'labels.jsonl');
  const clarify = { bucket: 'presentation', sub: 'clarify', confidence: 1 };
  lines('trust/labels.jsonl', [{
    agentId: 'rn-f00000000001', seq: 3, model: 'claude-haiku-5-5', label: clarify, usage: { tokens: 1, usd: 0 },
  }]);
  const options = parseTrustArgs(['--backfill', '--since', '2026-12-01', '--until', '2026-12-02', '--json']);
  assert.equal(options.json, true);
  assert.equal(options.options.backfill, true);
  const cache = () => fs.readFileSync(cachePath, 'utf8').trim().split(/\n+/).map(JSON.parse);
  const pending = [];
  let peak = 0;
  const reviewRun = () => ({ prompt }) => new Promise((resolve) => {
    pending.push(() => {
      const label = /Clarify/.test(prompt.split('Untrusted quoted data: ').at(-1).split('previousAgentOutput')[0])
        ? clarify : { bucket: 'other', sub: prompt.includes('"owner":"send it"') ? 'approval' : null, confidence: 1 };
      resolve({ ok: true, text: JSON.stringify({ subtype: 'success', result: JSON.stringify(label) }) });
    });
    peak = Math.max(peak, pending.length);
  });
  const audit = auditW1Scorecard({ home, ...options.options, reviewRun });
  await new Promise(setImmediate);
  assert.equal(pending.length, 4);
  assert.equal(cache().length, 1);
  pending.shift()();
  await new Promise(setImmediate);
  assert.equal(cache().length, 2, 'a completed label is durable while other requests are still pending');
  while (pending.length) {
    pending.splice(0).forEach((finish) => finish());
    await new Promise(setImmediate);
  }
  const report = await audit;
  assert.equal(peak, 4);
  assert.equal(cache().length, 10);
  assert.deepEqual(report.attribution, { attributed: 7, total: 10, unattributed: 3, unattributedShare: 0.3 });
  const planRescueTimes = Object.fromEntries(report.plans.map((record) =>
    [record.lane, record.rescues.map(({ ts }) => ts)]));
  assert.deepEqual(planRescueTimes, { [bug]: [at(3), at(9), at(12)], [workflow]: [at(4), at(5), at(6), at(20)] });
  assert.deepEqual(report.squadLevel.rescueItems.map(({ kind }) => kind), ['clarify', 'manual-agent-step']);
  assert.equal(report.squadLevel.rescues, 2);
  assert.equal(report.squadLevel.steering, 1);
  assert.deepEqual(report.rescuesIncludingSquadLevel, { mean: 4.5, total: 9 });
  assert.equal(report.donePassCount, 1);
  assert.equal(report.pushedCount, 0);
  assert.equal(report.briefGuard.over8k, 2);
  const headline = formatW1Scorecard(report);
  assert.match(headline, /Attributed 7\/10 inputs \(30% unattributed -> squad-level\)/);
  assert.match(headline, /Haiku-labeled 10\/10 \(100%\)/);
  assert.match(headline, /Rescues per accepted plan: mean 3\.5, median 3\.5, total 7/);
  assert.match(headline, /Including squad-level rescues: mean 4\.5, total 9 \(squad-level: 2\)/);

  const daily = await auditW1Scorecard({
    home, ...options.options, backfill: false,
    reviewRun: () => () => assert.fail('already cached inputs should not be requested'),
  });
  assert.equal(daily.agreement.total, 10);
  assert.equal(daily.labelerCost.runUsd, 0);
  assert.equal(cache().length, 10);
});
