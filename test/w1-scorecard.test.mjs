import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseTrustArgs } from '../scripts/audit-trust.mjs';
import { COMMS_PROMPT_VERSION } from '../scripts/comms-labeler.mjs';
import { logItemId } from '../server/decisions.mjs';
import { auditW1Scorecard, computeW1Scorecard, formatW1Scorecard } from '../scripts/w1-scorecard.mjs';

const scratchRoot = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), '.cache', 'vs-test-tmp');
const minute = 60_000;
const start = Date.parse('2026-12-01');
const window = { since: start, until: start + 2 * 1440 * minute };
const at = (offset) => start + offset * minute;
const lane = 'test-lane';
const squad = 'test-squad';
const plan = 'docs/PLAN_SAMPLE.md';
const row = (offset, fields) => ({ ts: at(offset), lane, squad, ...fields });

test('single-pass export worker matches standalone auditTrust and auditW1Scorecard', async () => {
  const { Worker } = await import('node:worker_threads');
  const { auditTrust } = await import('../scripts/audit-trust.mjs');
  const home = fs.mkdtempSync(path.join(scratchRoot, 'vs-export-parity-'));
  try {
    const agentDir = path.join(home, 'runner', 'agents');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(home, 'teams', squad), { recursive: true });
    fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [{ id: squad, lanes: [{ id: lane, code: 'tl' }] }] }));
    const ev = (list) => list.map((e, seq) => JSON.stringify({ seq, ...e }) + '\n').join('');
    // Run 1: owner input in window + reply + tool call
    fs.writeFileSync(path.join(agentDir, 'rn-owner.jsonl'), ev([
      { ts: at(0), type: 'created', provider: 'claude', model: 'm', meta: { team: squad, lane, role: 'lead', labels: { team: squad, lane, role: 'lead' } } },
      { ts: at(1), type: 'output', text: 'Here is the status.' },
      { ts: at(2), type: 'input', owner: true, text: 'what do you mean?' },
      { ts: at(3), type: 'output', text: 'PASS 0/0/0 abcdef12' },
      { ts: at(4), type: 'tool', phase: 'call', name: 'Bash', command: 'echo ok' },
      { ts: at(5), type: 'parked', payload: 'ignored' },
      { ts: at(6), type: 'turn_done', costUsd: 0.1 },
    ]));
    // Run 2: no owner input in window, split report evidence across two output chunks separated by non-owner input
    fs.writeFileSync(path.join(agentDir, 'rn-worker.jsonl'), ev([
      { ts: at(10), type: 'created', provider: 'gemini', model: 'm', meta: { team: squad, lane, role: 'worker', labels: { team: squad, lane, role: 'worker' } } },
      { ts: at(11), type: 'output', text: 'Check this PASS' },
      { ts: at(12), type: 'input', senderId: 'rn-owner', text: 'From rn-owner: keep going' },
      { ts: at(13), type: 'output', text: 'abcdef12 done\nIf you want, I can fix it right now?' },
      { ts: at(14), type: 'turn_done', costUsd: 0.05 },
    ]));
    fs.writeFileSync(path.join(home, 'teams', squad, 'log.jsonl'), [
      { ts: new Date(at(0)).toISOString(), type: 'handoff', lane, plan, text: 'buddy -> lead' },
      { ts: new Date(at(20)).toISOString(), type: 'done', lane, plan, pass: true, text: 'PASS abcdef12' },
    ].map((e) => JSON.stringify(e) + '\n').join(''));
    const opts = { home, since: start, until: window.until, now: window.until - 1 };
    const workerRes = await new Promise((resolve, reject) => {
      const w = new Worker(new URL('../server/usage-export-worker.mjs', import.meta.url), { workerData: opts, execArgv: [] });
      w.once('message', resolve);
      w.once('error', reject);
      w.once('exit', (code) => code ? reject(new Error(`worker exit ${code}`)) : undefined);
    });
    const trust = await auditTrust({ ...opts, cachedOnly: true, includeSamples: true });
    const w1 = await auditW1Scorecard({ ...opts, cachedOnly: true });
    assert.deepEqual(workerRes.trust, trust);
    assert.deepEqual(workerRes.w1, w1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
const handoff = (offset = 0, fields) => row(offset, { type: 'handoff', plan, ...fields });
const owner = (offset, bucket, sub, text = 'sample', fields) =>
  row(offset, { agent: 'rn-example', agentId: 'rn-example', bucket, sub, text, ...fields });

test('deduplicates normalized plan paths and matches lifecycle evidence inside the window', () => {
  const report = computeW1Scorecard({
    window,
    logs: [
      handoff(-1, { plan: 'docs/PLAN_OLD.md' }),
      handoff(0, { plan: undefined, text: 'buddy -> lead docs/PLAN_SAMPLE.md', branch: 'sample-v1' }),
      handoff(1, { plan: undefined, text: 'plan=./docs\\drafts\\..\\PLAN_SAMPLE.md' }),
      handoff(2, { lane: 'other', plan: 'docs/PLAN_OTHER.md' }),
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
  assert.deepEqual(report.unfinished, [{ plan: 'docs/PLAN_OTHER.md', lane: 'other', ageMs: window.until - at(2), lastState: 'handoff' }]);
  assert.deepEqual(report.plans.map((p) => [p.status, p.handoffAt, p.doneAt, p.pushedAt]), [
    ['pushed', at(0), at(6), at(7)], ['unfinished', at(2), null, null], ['done', at(3), at(8), null],
  ]);
});

test('counts rescues and steering separately with time bounds and redacted evidence', () => {
  const text = 'Please clarify https://example.test/path and private@example.test ' + 'word '.repeat(20);
  const report = computeW1Scorecard({
    window,
    logs: [
      handoff(20), handoff(20, { lane: 'elsewhere', plan: 'docs/PLAN_OTHER.md' }),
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
    kind: 'clarify', ts: at(20), agentId: 'rn-example', bucket: 'presentation', sub: 'clarify',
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
      row(2, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane branch=sample-v1 bbbbbbb' }),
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
  fs.mkdirSync(scratchRoot, { recursive: true });
  const home = fs.mkdtempSync(path.join(scratchRoot, 'w1-scorecard-'));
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
    agentId: 'rn-f00000000001', seq: 3, model: 'claude-haiku-5-5', promptVersion: COMMS_PROMPT_VERSION, label: clarify, usage: { tokens: 1, usd: 0 },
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

test('W2 calculates every friction row and counts Desk answers to avoidable asks as rescues', () => {
  const ask = row(10, { type: 'needs-you', agent: 'rn-000000000001', text: 'Proceed with the approved plan?' });
  const id = logItemId(squad, { ...ask, ts: new Date(ask.ts).toISOString() });
  const answer = row(64, { type: 'you', refs: ['decision:' + id], text: 'Decision Desk: option 1 “Proceed” re “Proceed with the approved plan?”' });
  const open = row(80, { type: 'needs-you', agent: 'rn-000000000002', text: 'Publish the beta?' });
  const logs = [
    handoff(), ask, open, answer,
    row(25, { type: 'done', text: 'PASS', lane: 'background' }),
    row(30, { type: 'decision', lane: 'hub', text: 'Pushed cleanup' }),
    row(67, { type: 'decision', text: 'Bounced inbox card idea-12' }),
    row(69, { type: 'decision', lane: 'hub', text: 'RiffBot re-routed idea-12' }),
    ...['quota capped', 'waiting on reviewer', 'drain in progress', 'quiet-hours',
      'owner approval', 'worker crash', 'missing context', 'unclassified failure'].map((text, i) =>
      row(90 + i, { type: i === 7 ? 'done' : 'blocker', pass: i === 7 ? false : undefined, text })),
  ];
  const cards = [
    { ...ask, id, ask: ask.text, answeredAt: answer.ts },
    { ...open, id: logItemId(squad, { ...open, ts: new Date(open.ts).toISOString() }), ask: open.text, answeredAt: null },
  ];
  const needsYouLabels = new Map([
    [id, { label: 'avoidable', labeler: 'haiku' }],
    [cards[1].id, { label: 'genuine', labeler: 'regex-fallback' }],
  ]);
  const testWindow = { since: at(0), until: at(100) };
  const report = computeW1Scorecard({
    window: testWindow, logs, cards, needsYouLabels,
    inputs: [owner(1, 'other', null), owner(61, 'other', null), owner(64, 'other', 'approval', answer.text)],
    merges: [{ squad, lane, sha: '12345abc', mergedAtMs: at(28) }],
    frictionSources: {
      agents: [
        { squad, lane, ts: at(62), stoppedAt: at(64), completedTurns: 0, costUsd: 2 },
        { squad, lane, ts: at(65), stoppedAt: at(68), completedTurns: 1, costUsd: 4 },
        { squad, lane: 'research', ts: at(70), explore: true, costUsd: 3 },
      ],
      fixOffers: 4,
      fixers: { successorClasses: { 'duplicate dispatch': 2 }, fixAfterMerge: [['unit-fix', 'unit-base']] },
      archives: [{ op: 'archive', commit: 'abc', at: new Date(at(75)).toISOString() }],
      ship: { cardToHandoff: { n: 1, medianMs: minute }, handoffToDone: { n: 1, medianMs: 2 * minute },
        doneToPushed: { n: 0, medianMs: null }, total: { n: 0, medianMs: null } },
      goCards: 2,
      subscriptions: { claude: 25 },
    },
  });
  const f = report.friction;
  assert.deepEqual(f.timeToFirstMeaningfulDecision, { medianMs: 3 * minute, p90Ms: 3 * minute, n: 1, returns: 1 });
  assert.deepEqual(f.minutesToClearDecide, { medianMinutes: 3, p90Minutes: 3, n: 1 });
  assert.deepEqual(f.authorizedProgressDuringAbsence, { donePass: 1, merges: 1, hubPushes: 1, gaps: 1 });
  assert.deepEqual(f.genuineVsAvoidableNeedsYou, { genuine: 1, avoidable: 1, haiku: 1, regexFallback: 1, unclassified: 0, fixOffers: 4 });
  assert.deepEqual(f.outstandingQuestions, { count: 1, medianAgeMs: 20 * minute, p90AgeMs: 20 * minute });
  assert.deepEqual(f.misroutedThoughts, { inboxBounces: 1, unintendedDispatches: 1, riffBotHubReroutes: 1 });
  assert.deepEqual(Object.entries(f.stallsByCause).filter(([, count]) => count > 0).map(([cause]) => cause), [
    'quota', 'restart/drain', 'quiet-hours', 'owner-wait', 'crash/no-report', 'missing-context', 'review-waits', 'other',
  ]);
  assert.deepEqual(f.lostWorkDuplicateOpsRegressions, { archivedUnmergedCommits: 1, duplicateDispatches: 2, fixAfterMerge: 1 });
  assert.equal(f.deliveryTimeCostPerPlan.stages.handoffToDone.medianMs, 2 * minute);
  assert.deepEqual(f.deliveryTimeCostPerPlan.cost, { medianUsd: 6, meanUsd: 6, n: 1 });
  assert.deepEqual(f.exploreSpendPerUsefulDiscovery, { spendUsd: 3, goCards: 2, agents: 1, usdPerGo: 1.5 });
  assert.deepEqual(f.actualCost.subscriptions, { claude: 25 });
  assert.deepEqual(report.plans[0].rescues.map(({ kind }) => kind), ['avoidable-needs-you']);
  assert.equal(report.plans[0].steeringCount, 0);
  const output = formatW1Scorecard(report);
  assert.match(output, /Time to first meaningful decision: median 3 min, p90 3 min/);
  assert.match(output, /Minutes to clear Decide: too few \(n=1\)/);
  assert.match(output, /Open Desk questions: 1 open, median age 20 min, p90 age 20 min/);
  assert.match(output, /cardToHandoff median 1 min/);
  assert.match(output, /Actual \$: subscriptions {"claude":25}/);
});

test('clearing the Desk omits asker self-closes and displays timings from five measured returns', () => {
  const asker = 'rn-000000000001';
  const inputs = [owner(0, 'other', null)];
  const logs = [];
  const cards = [];
  for (let i = 1; i <= 6; i++) {
    const ts = i * 70;
    const ask = row(ts - 1, { type: 'needs-you', agent: asker, text: `Proceed with item ${i}?` });
    const id = logItemId(squad, { ...ask, ts: new Date(ask.ts).toISOString() });
    cards.push({ ...ask, id, ask: ask.text, answeredAt: null });
    inputs.push(owner(ts, 'other', null));
    logs.push(ask, i === 1
      ? row(ts + 1, { type: 'decision', agent: asker, closes: [id], text: 'Closing my own ask' })
      : row(ts + 2, { type: 'you', agent: 'you', refs: ['decision:' + id], text: 'Go for it' }));
  }
  const report = computeW1Scorecard({ window, logs, inputs, cards });
  assert.deepEqual(report.friction.minutesToClearDecide, { medianMinutes: 2, p90Minutes: 2, n: 5 });
  assert.equal(report.friction.outstandingQuestions.count, 0);
  assert.match(formatW1Scorecard(report), /Minutes to clear Decide: median 2 min, p90 2 min \(n=5\)/);
});

test('splits former Other stalls while preserving original cause precedence and reporting raw excerpts', () => {
  const texts = [
    'FAIL: stopped at soft limit', 'FAIL: stopped at soft limit', 'UNVERIFIED (digest logged nothing): FAIL',
    'FAIL: stopped at step 1', 'FAIL: build failed', 'FAIL: WIP checkpoint',
    'FAIL: stopped at soft limit waiting for reviewer', 'FAIL: unclear outcome',
  ];
  const report = computeW1Scorecard({ window, logs: texts.map((text, i) =>
    row(i, { type: 'done', pass: false, text })) });
  const { stallsByCause, topFormerOtherStallTexts } = report.friction;
  assert.equal(Object.values(stallsByCause).reduce((sum, count) => sum + count, 0), texts.length);
  assert.deepEqual(Object.fromEntries(Object.entries(stallsByCause).filter(([, count]) => count)), {
    'unverified-report': 1, 'soft/context-limit': 3,
    interrupted: 1, 'test/build-failure': 1, 'partial-handoff': 1, other: 1,
  });
  assert.deepEqual(topFormerOtherStallTexts[0], { text: texts[0], count: 2 });
  const output = formatW1Scorecard(report);
  assert.match(output, /2 × FAIL: stopped at soft limit/);
  assert.ok(output.indexOf('Top former Other stall texts:') < output.indexOf('Stalls by cause:'));
});

test('sets the stall cohort from the completion verdict and ignores zero failure counts', () => {
  const cases = [
    { text: 'PASS: targeted tests pass (0 fail)' },
    { text: '**PASS**: old fixtures fail as expected; regression suite green' },
    { text: 'PASS 0/0/1 abc1234 reviewer=Review — 0 fail' },
    { text: 'PASS: artifacts checked', pass: false },
    { text: 'Regression fixtures fail only on the old build', pass: true },
    { text: 'FAIL: **PASS** · shipped; 0 fail' },
    { text: 'Targeted tests 42 pass, 0 fail' },
    { text: 'Checks finished with zero tests failing; fail=0' },
    { text: 'FAIL: 0', stalls: true },
    { text: 'FAIL: 0 critical / 1 major / 3 minor', stalls: true },
    { text: 'FAIL: 0/1/5 abc1234', stalls: true },
    { text: 'PASS: implementation complete, review pending' },
    { text: 'PASS: replacement submitted; awaiting re-review' },
    { text: 'FAIL: 0 test failures; acceptance criteria missing', stalls: true },
    { text: '1 fail and 0 test failures recorded in different suites', stalls: true },
    { text: 'FAIL: tests failed; previous run was PASS', stalls: true },
    { text: 'PASS: **UX verdict: FAIL**', stalls: true },
    { text: 'FAIL: previous verdict PASS was superseded', stalls: true },
  ];
  for (const { stalls, ...fields } of cases) {
    const { friction } = computeW1Scorecard({ window, logs: [row(1, { type: 'done', ...fields })] });
    assert.equal(Object.values(friction.stallsByCause).reduce((total, count) => total + count, 0),
      Number(Boolean(stalls)), fields.text);
  }
});

test('classifies review stalls by the reported outcome and gives specific blockers priority', () => {
  const cases = [
    ['test/build-failure', { type: 'done', text: 'FAIL: tests failed; reviewer=Review' }],
    ['owner-wait', { type: 'blocker', text: 'needs-you: review this before I delete it?' }],
    ['owner-wait', { type: 'blocker', text: 'Waiting for review and owner approval' }],
    ['review-waits', { type: 'blocker', text: 'Waiting on a cross-family reviewer' }],
    ['review-waits', { type: 'done', text: 'FAIL: review pending; cannot land' }],
    ['test/build-failure', { type: 'done', text: 'FAIL: 1 failing test; review pending' }],
    ['review-waits', { type: 'blocker', text: 'Implementation ready; review pending' }],
    ['review-waits', { type: 'done', text: 'FAIL: committed and awaiting re-review' }],
    ['review-waits', { type: 'blocker', text: 'Build green; awaiting re-review' }],
    ['review-waits', { type: 'done', text: 'FAIL: branch ready; review is pending' }],
    ['partial-handoff', { type: 'done', text: 'FAIL: handoff incomplete; review pending' }],
    ['review-failed', { type: 'done', text: 'FAIL: 0/1/5 abc1234' }],
    ['review-failed', { type: 'done', text: 'FAIL 0/1/0 abc1234 reviewer=Review' }],
    ['review-failed', { type: 'done', text: 'FAIL: finding recorded', verdict: {
      reviewer: 'rn-000000000001', line: 'FAIL 0/1/0 abc1234',
    } }],
    ['review-failed', { type: 'done', text: 'PASS: **UX verdict: FAIL**' }],
    ['review-failed', { type: 'done', text: 'FAIL: UX re-review at abc1234; 0 critical, 1 major, 3 minor' }],
    ['review-failed', { type: 'done', text: 'FAIL: sec review of the port: 1 major finding' }],
    ['review-failed', { type: 'done', text: 'FAIL: UX R1 on abc1234. M1 confirm dialog closes early.' }],
    ['review-failed', { type: 'done', text: 'FAIL: FAIL 0/1/0 abc1234. Tests passed.' }],
    ['review-failed', { type: 'done', text: 'PASS: FAIL 0/1/0 abc1234. Tests passed.' }],
    ['review-failed', { type: 'done', text: 'FAIL 1/0/0 abc1234..def5678' }],
    ['review-failed', { type: 'done', text: 'FAIL 0/0/1 plan:' + 'a'.repeat(64) }],
    ['partial-handoff', { type: 'done', text: 'FAIL: handoff not finished; screenshots still to take' }],
    ['partial-handoff', { type: 'done', text: 'FAIL: context checkpoint before finishing' }],
    ['partial-handoff', { type: 'done', text: 'FAIL: partly done; docs and fixtures remain' }],
    ['other', { type: 'done', text: 'FAIL: reviewer=Review', refs: ['review-pending'] }],
    ['other', { type: 'done', text: 'FAIL: review finished' }],
  ];
  for (const [cause, fields] of cases) {
    const { friction } = computeW1Scorecard({ window, logs: [row(1, fields)] });
    assert.deepEqual(Object.entries(friction.stallsByCause).filter(([, count]) => count), [[cause, 1]], fields.text);
  }
});

test('W2 shows reasons for missing observations and prices', () => {
  const report = computeW1Scorecard({ window });
  const output = formatW1Scorecard(report);
  assert.match(output, /n\/a \(no retention log\)/);
  assert.match(output, /n\/a \(no GO cards\).*GO cards 0/);
  assert.match(output, /Actual \$: unset \(owner enters plan prices\)/);
});

test('W2 backfills a real Desk id and reuses its model label for the offline rescue tally', async (t) => {
  const home = fs.mkdtempSync(path.join(scratchRoot, 'w2-backfill-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const write = (name, content) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const iso = (offset) => new Date(at(offset)).toISOString();
  const ask = { type: 'needs-you', lane, ts: iso(4), agent: 'rn-000000000001',
    text: 'Proceed with the internal follow-up?', summary: 'Proceed with the internal follow-up?', do: 'continue' };
  const id = logItemId(squad, ask);
  write('teams/' + squad + '/log.jsonl', [
    { type: 'handoff', ts: iso(0), lane, plan },
    ask,
    { type: 'you', ts: iso(5), lane, refs: ['decision:' + id], text: 'Decision Desk: lean "continue" re "Proceed with the internal follow-up?"' },
  ].map(JSON.stringify).join('\n'));
  write('settings.json', JSON.stringify({ usage: { subscriptions: { claude: 25 } } }));
  let requests = 0;
  const reviewRun = () => async ({ prompt }) => {
    requests++;
    assert.match(prompt, /Proceed with the internal follow-up/);
    return { ok: true, text: JSON.stringify({ subtype: 'success', result: JSON.stringify({ label: 'avoidable' }) }) };
  };
  const options = { home, since: at(0), until: at(10) };
  const warmed = await auditW1Scorecard({ ...options, backfill: true, reviewRun });
  assert.equal(requests, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'trust', 'needs-you-labels.jsonl'), 'utf8').trim()),
    { id, model: 'claude-haiku-5-5', label: 'avoidable' });
  const offline = await auditW1Scorecard({ ...options, noLlm: true });
  assert.deepEqual(offline.friction, warmed.friction);
  assert.deepEqual(offline.friction.actualCost.subscriptions, { claude: 25 });
  assert.equal(offline.friction.genuineVsAvoidableNeedsYou.haiku, 1);
  assert.equal(offline.plans[0].rescues[0].kind, 'avoidable-needs-you');
});

test('a Hub push names multiple plans and overrides different worker SHAs', () => {
  const backstage = 'docs/PLAN_DESK_BACKSTAGE.md';
  const pitch = 'docs/PLAN_DESK_PITCH.md';
  const report = computeW1Scorecard({ window, logs: [
    handoff(0, { plan: backstage }),
    handoff(1, { plan: pitch }),
    row(2, { type: 'done', plan: backstage, text: 'PASS aaaaaaa' }),
    row(3, { type: 'done', plan: pitch, text: 'PASS bbbbbbb' }),
    row(4, { type: 'decision', lane: 'hub',
      text: 'Pushed @desk desk-merge-1213 ccccccc (docs/PLAN_DESK_BACKSTAGE.md + PLAN_DESK_PITCH)' }),
  ] });
  assert.deepEqual(report.plans.map(({ pushedAt }) => pushedAt), [at(4), at(4)]);
  assert.deepEqual(report.namedPushCoverage, { decisions: 1, plans: 2, pushed: 2 });
});

test('matches a Hub push by idea from handoffs or decisions before considering SHAs', () => {
  const second = 'docs/PLAN_SECOND.md';
  const report = computeW1Scorecard({ window, logs: [
    handoff(0, { text: 'buddy -> lead idea-1234' }),
    handoff(1, { plan: second }),
    row(2, { type: 'decision', text: 'Start PLAN_SECOND (idea-5678)' }),
    row(3, { type: 'done', plan, text: 'PASS aaaaaaa' }),
    row(4, { type: 'done', plan: second, text: 'PASS bbbbbbb' }),
    row(5, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane PLAN_DIFFERENT idea-9999' }),
    row(6, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane idea-9999' }),
    row(7, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane idea-1234 bbbbbbb' }),
    row(8, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane idea-5678 ccccccc' }),
  ] });
  assert.deepEqual(report.plans.map(({ pushedAt }) => pushedAt), [at(7), at(8)]);
});

test('an unnamed Hub push requires unambiguous recent activity on its lane', () => {
  const report = computeW1Scorecard({ window, logs: [
    handoff(),
    row(1, { type: 'done', plan, text: 'PASS aaaaaaa' }),
    row(2, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane bbbbbbb' }),
    row(33, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane' }),
    row(40, { type: 'done', plan, text: 'PASS aaaaaaa' }),
    row(41, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane' }),
  ] });
  assert.equal(report.plans[0].pushedAt, at(41));
  const handoffOnly = computeW1Scorecard({ window, logs: [
    handoff(), row(1, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane' }),
  ] });
  assert.equal(handoffOnly.plans[0].pushedAt, at(1));
});

test('merges Darkroom handoffs and lifecycle timestamps from multiple lanes', () => {
  const darkroom = 'docs/PLAN_DARKROOM.md';
  const report = computeW1Scorecard({ window, logs: [
    handoff(0, { plan: darkroom, lane: 'lighttable' }),
    handoff(1, { plan: './docs/plan_darkroom.md', lane: 'art-direction' }),
    row(2, { type: 'done', plan: darkroom, lane: 'art-direction', text: 'PASS aaaaaaa' }),
    row(3, { type: 'decision', lane: 'hub', text: 'Pushed @lighttable PLAN_DARKROOM bbbbbbb' }),
  ] });
  assert.equal(report.startingCohort, 1);
  const [entry] = report.plans;
  assert.deepEqual([entry.plan, entry.lane, entry.handoffAt, entry.doneAt, entry.pushedAt],
    [darkroom, 'lighttable', at(0), at(2), at(3)]);
});

test('new work and solicited choices do not count as stall unblocks', () => {
  const report = computeW1Scorecard({ window, logs: [
    handoff(),
    row(1, { type: 'blocker', text: 'Waiting on reviewer' }),
    row(10, { type: 'decision', text: 'Review returned' }),
  ], inputs: [
    owner(2, 'other', 'directive', 'Full audit of Claude/Gemini-centric places'),
    owner(3, 'other', 'new-idea', 'New idea: build a prototype'),
    owner(4, 'perspective', 'new-angle', 'How do we have so much waste?'),
    owner(5, 'other', 'approval', 'x5 of their x20'),
    owner(6, 'other', null, 'I found the missing review report'),
    owner(7, 'other', null, 'Swapping you back to Neon'),
    owner(8, 'other', null, 'I restarted the service'),
    owner(9, 'other', null, 'I updated your settings'),
  ] });
  assert.equal(report.plans[0].steeringCount, 7);
  assert.deepEqual(report.plans[0].rescues.map(({ kind, ts }) => [kind, ts]), [['stall-unblock', at(6)]]);
});

test('charges an unlabeled agent to one active plan and respects delivery boundaries', () => {
  const second = 'docs/PLAN_SECOND.md';
  const report = computeW1Scorecard({ window, logs: [
    handoff(1), handoff(3, { plan: second }),
    row(4, { type: 'done', plan: second, pass: true }),
    row(5, { type: 'done', plan, pass: true }),
    row(6, { type: 'decision', lane: 'hub', text: 'Pushed @test-lane PLAN_SECOND' }),
  ], frictionSources: { agents: [
    row(0, { costUsd: 100 }),
    row(1, { costUsd: 2 }),
    row(4, { costUsd: 104, turnCosts: [{ ts: at(5), costUsd: 4 }, { ts: at(7), costUsd: 100 }] }),
    row(6, { costUsd: 2 }),
    row(7, { costUsd: 100 }),
  ] } });
  assert.deepEqual(report.friction.deliveryTimeCostPerPlan.cost, { medianUsd: 4, meanUsd: 4, n: 2 });
});

test('reads early interruptions from runner history and excludes short completed dispatches', async (t) => {
  const home = fs.mkdtempSync(path.join(scratchRoot, 'w2-dispatch-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const write = (name, events) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, events.map(JSON.stringify).join('\n'));
  };
  const transcript = (id, spawned, ...events) => write('runner/agents/' + id + '.jsonl', [
    row(spawned, { type: 'created', meta: { team: squad, lane } }), ...events,
  ]);
  transcript('rn-000000000001', 0, row(1, { type: 'input', owner: true, seq: 1, text: 'Check this workflow' }));
  transcript('rn-000000000002', 2, row(3, { type: 'turn_done', stopReason: 'end_turn' }), row(4, { type: 'archive' }));
  transcript('rn-000000000003', 2, row(3, { type: 'turn_done', stopReason: 'cancelled' }));
  transcript('rn-000000000004', 2, row(3, { type: 'error', message: 'Runner failed' }));
  transcript('rn-000000000005', 2, row(3, { type: 'error', message: 'Runner failed' }));
  transcript('rn-000000000006', 2, row(3, { type: 'status', status: 'idle' }));
  transcript('rn-000000000007', 2, row(12, { type: 'cancel' }));
  transcript('rn-000000000008', 11, row(12, { type: 'cancel' }));
  transcript('rn-000000000009', 2, row(3, { type: 'status', status: 'cancelled' }));
  write('teams/' + squad + '/log.jsonl', [
    row(3, { type: 'done', agent: 'rn-000000000005', text: 'FAIL: reported the error' }),
  ]);
  const report = await auditW1Scorecard({ home, since: at(0), until: at(20), noLlm: true });
  assert.equal(report.friction.misroutedThoughts.unintendedDispatches, 3);
});

test('one ordinary owner reply closes older avoidable asks in its lane and counts as one rescue', () => {
  const asks = [
    row(1, { type: 'needs-you', agent: 'rn-000000000001', text: 'Continue the approved work?' }),
    row(2, { type: 'needs-you', agent: 'rn-000000000002', text: 'Continue the already approved follow-up?' }),
    row(2, { type: 'needs-you', lane: 'another-lane', agent: 'rn-000000000003', text: 'Continue there?' }),
  ].map((ask) => ({ ...ask, ask: ask.text, answeredAt: null, id: logItemId(squad, { ...ask, ts: new Date(ask.ts).toISOString() }) }));
  const answer = row(3, { type: 'you', agent: 'you', text: 'Go for it' });
  const run = (cards) => computeW1Scorecard({
    window, logs: [handoff(), ...cards, answer], cards,
    needsYouLabels: new Map(cards.map(({ id }) => [id, { label: 'avoidable' }])),
    inputs: [owner(3, 'other', 'approval', 'Go for it')],
  });
  const single = run(asks.slice(0, 1));
  assert.equal(single.friction.genuineVsAvoidableNeedsYou.avoidable, 1);
  assert.deepEqual(single.plans[0].rescues.map(({ kind }) => kind), ['avoidable-needs-you']);
  assert.equal(single.plans[0].steeringCount, 0);

  const multiple = run(asks);
  assert.deepEqual(multiple.plans[0].rescues.map(({ kind }) => kind), ['avoidable-needs-you']);
  assert.equal(multiple.friction.outstandingQuestions.count, 1);
});

test('live costs use cumulative deltas and include pre-handoff agents in both metrics', async (t) => {
  const home = fs.mkdtempSync(path.join(scratchRoot, 'w2-costs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const iso = (offset) => new Date(at(offset)).toISOString();
  const write = (name, events) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, events.map(JSON.stringify).join('\n'));
  };
  const transcript = (id, agentLane, ...turns) => write('runner/agents/' + id + '.jsonl', [
    { type: 'created', ts: iso(-5), meta: { team: squad, lane: agentLane } },
    ...turns.map(([offset, costUsd]) => ({ type: 'turn_done', ts: iso(offset), costUsd })),
  ]);
  write('teams/' + squad + '/log.jsonl', [
    { type: 'handoff', ts: iso(1), lane, plan },
    { type: 'handoff', ts: iso(2), lane: 'hub', plan },
  ]);
  transcript('rn-000000000001', lane, [3, 3]);
  transcript('rn-000000000002', 'research', [3, 5], [4, 7]);
  transcript('rn-000000000003', 'hub', [3, 100]);
  const options = { home, since: at(0), until: at(10), noLlm: true };
  let report = await auditW1Scorecard(options);
  assert.deepEqual(report.friction.deliveryTimeCostPerPlan.cost, { medianUsd: 3, meanUsd: 3, n: 1 });
  assert.deepEqual(report.friction.deliveryTimeCostPerPlan.topPlansByCost, [{ plan, squad, lane, costUsd: 3 }]);
  assert.equal(report.friction.exploreSpendPerUsefulDiscovery.spendUsd, 7);

  transcript('rn-000000000001', lane, [3, 5], [4, 7]);
  report = await auditW1Scorecard(options);
  assert.deepEqual(report.friction.deliveryTimeCostPerPlan.cost, { medianUsd: 7, meanUsd: 7, n: 1 });

  transcript('rn-000000000001', lane, [5, 7], [-2, 4], [3, 5], [6, 1]);
  report = await auditW1Scorecard(options);
  assert.deepEqual(report.friction.deliveryTimeCostPerPlan.cost, { medianUsd: 4, meanUsd: 4, n: 1 });
});
