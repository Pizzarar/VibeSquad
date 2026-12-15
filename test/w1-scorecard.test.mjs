import assert from 'node:assert/strict';
import test from 'node:test';
import { computeW1Scorecard, formatW1Scorecard } from '../scripts/w1-scorecard.mjs';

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
      handoff(0, { plan: undefined, text: 'Approved docs/PLAN_SAMPLE.md', branch: 'sample-v1' }),
      handoff(1, { plan: undefined, text: 'plan=./docs\\drafts\\..\\PLAN_SAMPLE.md' }),
      handoff(2, { lane: 'other' }),
      handoff(3, { plan: 'roadmap/second.md' }),
      handoff(2880, { plan: 'docs/PLAN_LATE.md' }),
      row(4, { type: 'done', plan, text: 'FAIL; previous PASS was superseded' }),
      row(5, { type: 'decision', lane: 'hub', text: 'Pushed @other sample-v1' }),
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
