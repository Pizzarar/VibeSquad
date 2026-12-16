import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { logItemId } from '../server/decisions.mjs';
import { COMMS_PROMPT_VERSION, createPreferenceClarifyJudge } from '../scripts/comms-labeler.mjs';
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

test('the daily pass labels eligible cache misses within its deadline and reuses the labels', async (t) => {
  const { home, run } = fixture(t);
  run('daily-run', 'daily', [
    input(0, 'yes', { seq: 1 }),
    input(1, 'Compare the alternative approaches', { seq: 2 }),
  ]);
  let requests = 0;
  const options = {
    home, since: T, now: when(2), deadline: Date.now() + 10_000,
    reviewRun: () => async ({ timeoutMs }) => {
      assert.ok(timeoutMs > 0 && timeoutMs <= 10_000);
      requests++;
      return { ok: true, text: JSON.stringify({
        subtype: 'success', result: JSON.stringify({ bucket: 'perspective', sub: 'compare', confidence: 1 }),
        total_cost_usd: 0.001, usage: { input_tokens: 100, output_tokens: 20 },
      }) };
    },
  };
  const expired = await auditTrust({ ...options, deadline: 0 });
  assert.equal(expired.agreement.total, 0);
  assert.equal(requests, 0);
  const fresh = await auditTrust(options);
  assert.equal(fresh.agreement.total, 1);
  assert.equal(fresh.comms.overall.ownerInputs, 2);
  assert.equal(fresh.labelerCost.runUsd, 0.001);
  const cached = await auditTrust({ ...options, deadline: 0, cachedOnly: true });
  assert.equal(cached.agreement.total, 1);
  assert.equal(cached.labelerCost.runUsd, 0);
  assert.equal(requests, 1);
});

test('mines current cached owner labels and requires two evidence events', async (t) => {
  const { home, run, lines } = fixture(t);
  const start = 23 * 1440;
  const locationAsk = 'c:\\dropoff?';
  const locationReply = 'Saved in `DropOff`: [the file](file:///private/DropOff/file.zip).';
  let judgedLocation = false;
  run('prefs-run', 'prefs-lane', [
    input(start - 1, 'what do you mean?', { seq: 1 }),
    output(start, 'The card goes through q@example.org. ' + 'one more step '.repeat(15)),
    input(start + 1, 'what do you mean?', { seq: 2 }),
    output(start + 2, 'You can use the current card for that.'),
    input(start + 3, "i don't get it", { seq: 3 }),
    output(start + 4, 'You can use the current card for that.'),
    input(start + 5, 'What do you mean?', { seq: 4 }),
    output(start + 6, 'A. Keep it.\nB. Change it.'),
    input(start + 7, 'what other options are available?', { seq: 5 }),
    output(start + 8, 'This is the long answer.'),
    input(start + 9, 'make it shorter please', { seq: 6 }),
    output(start + 10, 'The current card is ready.'),
    input(start + 11, 'show the options please', { seq: 7 }),
    output(start + 12, 'Which do you want?'),
    input(start + 13, 'options?', { seq: 8 }),
    input(start + 14, 'plain words please', { seq: 9 }),
    input(start + 15, 'make it shorter', { seq: 10, owner: false }),
    output(start + 16, 'Saved in \`DropOff\`: [the file](file:///private/DropOff/file.zip).'),
    input(start + 17, 'c:\\dropoff?', { seq: 11 }),
    output(start + 18, 'Saved in C:\\DropOff.'),
    input(start + 19, 'c:\\dropoff?', { seq: 12 }),
    output(start + 20, 'This reply is old.'),
    input(start + 51, 'what do you mean?', { seq: 13 }),
    output(start + 52, 'Which do you want?'),
    input(start + 53, 'options?', { seq: 14 }),
    output(start + 54, 'Which do you want?\nA. Keep it.\nB. Change it.'),
    input(start + 55, 'options?', { seq: 15 }),
  ]);
  const label = (seq, sub, bucket = 'presentation', promptVersion = COMMS_PROMPT_VERSION) => ({
    agentId: 'prefs-run', seq, model: 'claude-haiku-5-5', promptVersion,
    label: { bucket, sub, confidence: 1 }, usage: { tokens: 10, usd: 0 },
  });
  lines('trust/labels.jsonl', [
    label(1, 'clarify'), label(2, 'clarify'), label(3, 'clarify'), label(4, 'clarify'),
    label(5, 'more-options', 'perspective'), label(6, 'reformat'), label(7, 'missing-options'),
    label(8, 'missing-options', 'presentation', COMMS_PROMPT_VERSION - 1), label(9, 'reformat'),
    label(10, 'reformat'), label(11, 'clarify'), label(12, 'clarify'), label(13, 'clarify'),
    label(14, 'missing-options'), label(15, 'missing-options'),
  ]);
  const cache = path.join(home, 'trust/labels.jsonl');
  const before = fs.readFileSync(cache, 'utf8');
  const report = await auditPreferences({ home, now: when(start + 56), clarifyJudge: async (item) => {
    if (item.seq === 11) {
      assert.equal(item.text, locationAsk);
      assert.equal(item.prevAgentText, locationReply);
      judgedLocation = true;
    }
    return 'a';
  } });
  assert.equal(judgedLocation, true);
  assert.equal(report.cachedInputs, 12);
  assert.equal(report.presentationInputs, 11);
  assert.deepEqual(report.evidence.map(({ signal, snippet }) => [signal, snippet]), [
    ['clarify', 'what do you mean?'], ['clarify', "i don't get it"], ['clarify', 'What do you mean?'],
    ['reformat', 'make it shorter please'], ['missing-options', 'show the options please'],
    ['clarify', '[redacted]'], ['clarify', '[redacted]'], ['clarify', 'what do you mean?'],
    ['missing-options', 'options?'],
  ]);
  assert.equal(report.candidates.length, 2);
  const [candidate] = report.candidates;
  assert.equal(candidate.title, 'Lead with a direct explanation');
  assert.equal(candidate.evidenceCount, 6);
  assert.deepEqual(candidate.snippets, ['what do you mean?', "i don't get it"]);
  assert.ok(candidate.rule && candidate.lean && candidate.alternatives.length);
  assert.ok(report.evidence[0].previousOutput.endsWith('…'));
  assert.ok(report.evidence.every(({ previousOutput, reason }) => previousOutput.length <= 150 && reason));
  assert.doesNotMatch(JSON.stringify(report), /q@example\.org|file:\/\/|\bDropOff\b/i);
  assert.equal(fs.readFileSync(cache, 'utf8'), before);
  assert.deepEqual(parseTrustArgs(['--prefs', '--json'], when(start + 10)), {
    options: { since: when(start), now: when(start + 10) }, prefs: true, json: true,
  });
  assert.throws(() => parseTrustArgs(['--prefs', '--backfill']), /cannot evaluate fixtures or backfill/);
  assert.throws(() => parseTrustArgs(['--prefs', '--eval-fixture']), /cannot evaluate fixtures or backfill/);
});

test('counts terse feedback and distinct events with identical redacted excerpts', async (t) => {
  const { home, run, lines } = fixture(t);
  const location = input(7, 'd:\\exports?', { seq: 4 });
  run('prefs-run', 'prefs-lane', [
    output(0, 'The change uses the old path for the current run.'),
    input(1, 'huh?', { seq: 1 }),
    output(2, 'This is the long answer.'),
    input(3, 'tldr', { seq: 2 }),
    output(4, 'Saved in DropOff.'),
    input(5, 'c:\\dropoff?', { seq: 3 }),
    output(6, 'Copied to Exports.'),
    location,
    output(8, 'Copied to Exports.'),
    { ...location, ts: when(9) },
  ]);
  lines('trust/labels.jsonl', ['clarify', 'reformat', 'clarify', 'clarify'].map((sub, i) => ({
    agentId: 'prefs-run', seq: i + 1, model: 'claude-haiku-5-5', promptVersion: COMMS_PROMPT_VERSION,
    label: { bucket: 'presentation', sub, confidence: 1 }, usage: { tokens: 10, usd: 0 },
  })));

  const report = await auditPreferences({ home, since: when(0), now: when(10), clarifyJudge: async () => 'a' });
  assert.equal(report.cachedInputs, 4);
  assert.equal(report.presentationInputs, 4);
  assert.deepEqual(report.evidence.map(({ signal, snippet }) => [signal, snippet]), [
    ['clarify', 'huh?'], ['reformat', 'tldr'], ['clarify', '[redacted]'], ['clarify', '[redacted]'],
  ]);
  assert.equal(report.candidates.length, 1);
  const [candidate] = report.candidates;
  assert.equal(candidate.signal, 'clarify');
  assert.equal(candidate.evidenceCount, 3);
  assert.deepEqual(candidate.snippets, ['huh?', '[redacted]']);
  assert.doesNotMatch(JSON.stringify(report), /dropoff|exports/i);
});

test('rejects troubleshooting, verification, state questions, perspective and next-step questions', async (t) => {
  const { home, run, lines } = fixture(t);
  const cases = [
    ['Double-click the app and click Run now on the scanner.', 'am i using wrong or is something wwrong', 'clarify'],
    ['I pushed the usage-panel work. The restart is still pending.', 'did this have teh card updates in usage?', 'clarify'],
    ["I've set up an experiment for the new provider. Go ahead with that, or wait until you've subscribed?",
      'what i want from you is to consider other providers. a competing provider was not considered.', 'missing-options'],
    ['Make the paper account $25,000 or more, then put those keys into Setup.',
      'can you adjust the account balance or do i have to make anotehr', 'missing-options'],
    ['The restart finished cleanly.', 'their leans will be fine im sure i justclicked into the room and didnt see anything', 'clarify'],
    ['The retry window starts after the next restart.', "I'm very confused what is going on, we still don't have usage on the card.", 'clarify'],
    ['The change postpones the next restart.', "What's happening with the stalled workers?", 'clarify'],
    ['The release is staged.', 'Does the build include the new export?', 'clarify'],
    ['You can upload a replacement.', 'Could you rename this or will we need to upload it again?', 'missing-options'],
  ];
  run('prefs-run', 'prefs-lane', cases.flatMap(([reply, ask], i) => [
    output(2 * i, reply), input(2 * i + 1, ask, { seq: i + 1 }),
  ]));
  lines('trust/labels.jsonl', cases.map(([, , sub], i) => ({
    agentId: 'prefs-run', seq: i + 1, model: 'claude-haiku-5-5', promptVersion: COMMS_PROMPT_VERSION,
    label: { bucket: 'presentation', sub, confidence: 1 }, usage: { tokens: 10, usd: 0 },
  })));
  const report = await auditPreferences({ home, since: when(0), now: when(2 * cases.length), clarifyJudge: async () => 'b' });
  assert.equal(report.presentationInputs, cases.length);
  assert.deepEqual(report.evidence, []);
  assert.deepEqual(report.candidates, []);
  assert.ok(report.reviewed.every(({ kept, reason, previousOutput }) => !kept && reason && previousOutput.length <= 150));
  const reasons = report.reviewed.map(({ reason }) => reason);
  assert.equal(reasons[0], reasons[4]);
  assert.equal(reasons[1], reasons[7]);
  assert.equal(reasons[3], reasons[8]);
  assert.equal(reasons[5], reasons[6]);
});

test('counts only clarification judgments and reports an unavailable judge', async (t) => {
  const { home, run, lines } = fixture(t);
  const id = 'scope-run';
  const cases = [
    ['Auditors have a separate report.', 'Does that apply to archived records?', 'b'],
    ['The worker will retry after backoff.', 'Can you also explain the backoff?', 'a'],
    ['The add-on is covered under the new policy.', 'What does "covered" mean?', null],
  ];
  run(id, 'scope', cases.flatMap(([reply, ask], i) => [
    output(2 * i, reply), input(2 * i + 1, ask, { seq: i + 1 }),
  ]));
  lines('trust/labels.jsonl', cases.map((_, i) => ({
    agentId: id, seq: i + 1, model: 'claude-haiku-5-5', promptVersion: COMMS_PROMPT_VERSION,
    label: { bucket: 'presentation', sub: 'clarify', confidence: 1 }, usage: { tokens: 10, usd: 0 },
  })));

  const clarifyJudge = async ({ seq, text, prevAgentText }) => {
    const [reply, ask, judgment] = cases[seq - 1];
    assert.equal(text, ask);
    assert.equal(prevAgentText, reply);
    return judgment;
  };
  const report = await auditPreferences({ home, since: when(0), now: when(6), clarifyJudge });
  assert.deepEqual(report.reviewed.map(({ kept }) => kept), [false, true, false]);
  assert.match(report.reviewed[0].reason, /coverage check/);
  assert.match(report.reviewed[2].reason, /Haiku clarification judgment unavailable/);
  assert.equal(report.evidence.length, 1);
  assert.deepEqual(report.candidates, []);
});

test('isolates clarification judgments from the T1b cache and reuses valid judgments offline', async (t) => {
  const { home, write } = fixture(t);
  const original = '{"t1b":"existing record"}\n';
  write('trust/labels.jsonl', original);
  let requests = 0;
  const reviewRun = () => async ({ timeoutMs }) => {
    requests++;
    assert.equal(timeoutMs, 45_000);
    return { ok: true, text: JSON.stringify({ subtype: 'success', result: '{"label":"a"}' }) };
  };
  const item = { agentId: 'run', seq: 1, text: 'What does that mean?', prevAgentText: 'The card is staged.' };
  assert.equal(await createPreferenceClarifyJudge({ home, reviewRun })(item), 'a');
  const offline = createPreferenceClarifyJudge({ home, noLlm: true });
  assert.equal(await offline(item), 'a');
  assert.equal(await offline({ ...item, prevAgentText: 'The build is ready.' }), null);
  const cachePath = path.join(home, 'trust/preference-clarify-labels.jsonl');
  const entry = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  write('trust/preference-clarify-labels.jsonl', JSON.stringify({ ...entry, promptVersion: 1 }));
  assert.equal(await createPreferenceClarifyJudge({ home, noLlm: true })(item), null);
  assert.equal(requests, 1);
  assert.equal(fs.readFileSync(path.join(home, 'trust/labels.jsonl'), 'utf8'), original);
});

test('reviews delayed reply feedback once and excludes product reports', async (t) => {
  const { home, run, lines } = fixture(t);
  const id = 'conference-run';
  run(id, 'conference', [
    output(0, 'Each answer currently shows in full.'),
    input(1000, 'Internal status update', { owner: false }),
    input(1667, 'Could you put your answer in a compact list?', { seq: 1 }),
    input(1668, 'tldr', { seq: 2 }),
    output(1669, 'I added the summary above the answers.'),
    input(1670, 'table pls', { seq: 3 }),
    output(1671, 'I am comparing the current two approaches.'),
    input(1672, 'what i want from you is to consider other approaches. a different idea was not considered.', { seq: 4 }),
    output(1673, 'I need a decision on the disk cleanup.'),
    input(1674, 'confrence jsut keeps expand lmao i scroll forever', { seq: 5 }),
    output(1675, 'The next build is scheduled.'),
    input(1676, 'the menu freezes on open', { seq: 6 }),
  ]);
  lines('trust/labels.jsonl', [
    ['presentation', 'reformat'], ['presentation', 'reformat'], ['presentation', 'reformat'], ['perspective', 'new-angle'],
    ['revise', 'tweak'], ['other', 'bug-report'],
  ].map(([bucket, sub], i) => ({
    agentId: id, seq: i + 1, model: 'claude-haiku-5-5', promptVersion: COMMS_PROMPT_VERSION,
    label: { bucket, sub, confidence: 1 }, usage: { tokens: 10, usd: 0 },
  })));

  const report = await auditPreferences({ home, since: when(1000), now: when(1677), clarifyJudge: async () => {
    assert.fail('Only presentation/clarify inputs should reach the judge');
  } });
  assert.deepEqual(report.reviewed.map(({ kept, label }) => [kept, label]), [
    [true, 'presentation/reformat'], [false, 'presentation/reformat'], [true, 'presentation/reformat'], [false, 'perspective/new-angle'],
  ]);
  assert.equal(report.cachedInputs, 6);
  assert.match(report.reviewed[0].previousOutput, /answer/);
  assert.equal(report.reviewed[1].previousOutput, null);
  assert.equal(report.candidates[0].signal, 'reformat');
  assert.equal(report.candidates[0].evidenceCount, 2);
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
  assert.equal(parseTrustArgs(['--backfill', '--max-budget-usd', '1'], T).options.maxBudgetUsd, 1);
  assert.throws(() => parseTrustArgs(['--max-budget-usd', '1'], T), /requires --backfill/);
  assert.throws(() => parseTrustArgs(['--backfill', '--max-budget-usd', 'NaN'], T), /positive dollar budget/);
});
