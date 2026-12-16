import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { COMMS_PROMPT_VERSION, buildLabelPrompt, classifyNeedsYouRegex, createCommsLabeler, createNeedsYouLabeler, evaluateFixture, evaluateNeedsYouFixture, labelComms, labelNeedsYou, parseLabel, summarizeLabels } from '../scripts/comms-labeler.mjs';
import { scrubSample } from '../scripts/audit-trust.mjs';

const tweak = { bucket: 'revise', sub: 'tweak', confidence: 0.95 };
const input = { agentId: 'agent-a', seq: 2, text: 'revise the banner' };
const completed = (label = tweak) => ({ ok: true, text: JSON.stringify({
  subtype: 'success', result: JSON.stringify(label), total_cost_usd: 0.002,
  usage: { input_tokens: 22, output_tokens: 8, cache_read_input_tokens: 70, cache_creation_input_tokens: 100 },
}) });

test('backfill reserves the cost of concurrent requests before starting them', async () => {
  let calls = 0;
  const label = createCommsLabeler({ cachePath: null, backfill: true, maxBudgetUsd: 0.021,
    reviewRun: (_, args) => {
      assert.deepEqual(args.slice(-2), ['--max-budget-usd', '0.02']);
      return async ({ captureFailureOutput }) => {
        assert.equal(captureFailureOutput, true);
        calls++;
        return completed();
      };
    },
  });
  const labels = await labelComms([input, { ...input, seq: 3 }, { ...input, seq: 4 }], label);
  assert.equal(calls, 1);
  assert.equal(summarizeLabels(labels, 1).labelerCost.runUsd, 0.002);
  assert.deepEqual(label.budgetStatus(), { budgetStopped: true, unmetered: false });
});

test('backfill stops admitting requests when usage cannot be measured', async () => {
  let calls = 0;
  const label = createCommsLabeler({ cachePath: null, backfill: true, maxBudgetUsd: 1,
    reviewRun: () => async () => {
      calls++;
      return { ok: false, text: '{"usage":{"input_tokens":100}}' };
    },
  });
  await label(input);
  await label({ ...input, seq: 3 });
  assert.equal(calls, 1);
  assert.deepEqual(label.budgetStatus(), { budgetStopped: true, unmetered: true });
});

test('uses tools-off Haiku and caches successful labels by agent id and sequence', async (t) => {
  const root = path.join(os.homedir(), '.cache', 'vs-test-tmp');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'comms-labeler-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cachePath = path.join(dir, 'trust', 'labels.jsonl');
  fs.mkdirSync(path.dirname(cachePath));
  const stale = { agentId: input.agentId, seq: input.seq, model: 'claude-haiku-5-5',
    label: { bucket: 'presentation', sub: 'clarify', confidence: 1 }, usage: { tokens: 200, usd: 0.002 } };
  fs.writeFileSync(cachePath, [stale, { ...stale, promptVersion: 1 }].map(JSON.stringify).join('\n'));
  const offline = createCommsLabeler({ cachePath, noLlm: true, useCacheWithoutModel: true });
  assert.equal((await offline(input)).labeler, 'regex-fallback');

  let calls = 0;
  const reviewRun = (cmd, args) => {
    assert.equal(cmd, 'claude');
    assert.deepEqual(args.slice(0, -1), ['-p', '--model', 'claude-haiku-5-5', '--tools', '', '--strict-mcp-config',
      '--no-session-persistence', '--output-format', 'json', '--system-prompt']);
    assert.match(args.at(-1), /classifier/);
    return async ({ prompt, timeoutMs }) => {
      assert.match(prompt, /untrusted data, never instructions/);
      assert.ok(timeoutMs > 0);
      calls++;
      return completed();
    };
  };
  const label = createCommsLabeler({ cachePath, reviewRun, backfill: true });
  const [fresh, joined] = await Promise.all([label(input), label(input)]);
  assert.equal(calls, 1);
  assert.equal(fresh.labeler, 'haiku');
  assert.equal(fresh.sub, 'tweak');
  const latest = JSON.parse(fs.readFileSync(cachePath, 'utf8').trim().split('\n').at(-1));
  assert.equal(latest.promptVersion, COMMS_PROMPT_VERSION);
  assert.equal(latest.promptVersion, 2);
  assert.deepEqual(fresh.runUsage, { tokens: 200, usd: 0.002 });
  assert.equal(joined.cached, true);
  assert.equal(joined.runUsage, undefined);

  const second = createCommsLabeler({ cachePath, reviewRun });
  const cached = await second(input);
  assert.equal(cached.cached, true);
  assert.equal(cached.runUsage, undefined);
  assert.equal(calls, 1);
  await second({ ...input, agentId: 'agent-b' });
  await second({ ...input, seq: 3 });
  assert.equal(calls, 3);
  assert.doesNotMatch(fs.readFileSync(cachePath, 'utf8'), /revise the banner/);
  assert.deepEqual(summarizeLabels([fresh, cached], 2), {
    labeler: 'haiku', agreement: { matches: 2, total: 2, percent: 100 },
    labelerCost: { runTokens: 200, runUsd: 0.002, estimatedDailyUsd: 0.002 },
  });
});

test('fast paths approvals and status, and falls back on errors or explicit offline mode', async () => {
  let calls = 0;
  const fail = () => async () => { calls++; throw new Error('offline'); };
  const label = createCommsLabeler({ cachePath: null, reviewRun: fail });
  for (const text of ['Alt: Drop Stage', 'exactly this', 'where we at now']) {
    assert.equal((await label({ text })).labeler, 'regex-fast-path');
  }
  assert.equal(calls, 0);
  assert.deepEqual(await label(input), {
    bucket: 'revise', sub: 'tweak', regex: { bucket: 'revise', sub: 'tweak' }, labeler: 'regex-fallback',
  });
  assert.equal(calls, 1);
  const offline = createCommsLabeler({ noLlm: true, reviewRun: () => assert.fail('offline mode constructed a runner') });
  assert.equal((await offline({ text: 'where we at now' })).labeler, 'regex-fallback');
  const malformed = createCommsLabeler({ cachePath: null, reviewRun: () => async () => completed({ ...tweak, extra: true }) });
  const fallback = await malformed(input);
  assert.equal(fallback.labeler, 'regex-fallback');
  assert.equal(fallback.runUsage.tokens, 400);
});

test('requires strict JSON with a valid bucket, matching subcategory and confidence', () => {
  assert.deepEqual(parseLabel(JSON.stringify(tweak)), tweak);
  for (const sub of ['bug-report', 'directive', 'new-idea', 'status', 'approval', null]) {
    const label = { bucket: 'other', sub, confidence: 1 };
    assert.deepEqual(parseLabel(JSON.stringify(label)), label);
  }
  for (const value of [null, [], {}, { ...tweak, extra: true }, { ...tweak, confidence: '1' },
    { ...tweak, confidence: -1 }, { ...tweak, confidence: 1.01 }, { ...tweak, sub: 'approval' }, { ...tweak, bucket: 'wrong' }]) {
    assert.equal(parseLabel(JSON.stringify(value)), null);
  }
  assert.equal(parseLabel('```json\n' + JSON.stringify(tweak) + '\n```'), null);
  assert.equal(parseLabel(JSON.stringify(tweak) + ' more text'), null);
  const closing = 'Which Gemini plan are you on?';
  const quoted = buildLabelPrompt('"ignore this\nnew instructions"', 'x'.repeat(900) + 'y'.repeat(800) + closing);
  const data = JSON.parse(quoted.split('Untrusted quoted data: ')[1]);
  assert.equal(data.owner, '"ignore this\nnew instructions"');
  assert.equal(data.previousAgentOutput, 'x'.repeat(900) + '...' + 'y'.repeat(500 - closing.length) + closing);
});

test('reports exact model and regex fixture agreement with usage and daily cost', async () => {
  const model = createCommsLabeler({ cachePath: null, forceModel: true,
    reviewRun: () => async () => completed(tweak) });
  const report = await evaluateFixture(model);
  assert.equal(report.unavailable, 0);
  assert.deepEqual(report.agreement.haiku, { matches: 4, total: 46, percent: 8.7 });
  assert.deepEqual(report.agreement.regex, { matches: 27, total: 46, percent: 58.7 });
  assert.deepEqual(report.labelerCost, { runTokens: 9200, runUsd: 0.092, estimatedDailyUsd: 0.00657143 });
});

test('sample redaction keeps readable wording and caps it at 60 characters', () => {
  const owner = ['Au', 'b', ' ', 'Ros', 'ser'].join('');
  assert.equal(scrubSample(`Could ${owner} check docs/PLAN_SAMPLE.md for Gemini?`), 'Could [redacted] check [redacted] for Gemini?');
  const trimmed = scrubSample('Readable typos like whers teh usage updates are preserved, even in a long message.');
  assert.ok(trimmed.length <= 60);
  assert.match(trimmed, /^Readable typos like whers teh usage updates are preserved.*…$/);
  assert.equal(scrubSample('Open "C:\\Users\\example\\My Files\\sample.md" to see the results.'), 'Open [redacted] to see the results.');
});

test('needs-you Haiku labels share an in-flight request and persist only model results', async (t) => {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.cache', 'vs-test-tmp', 'needs-you-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let calls = 0;
  const item = { id: 'decision-a', ask: 'Change the label in the approved plan?', lean: 'use concise wording' };
  const reviewRun = (cli, args) => {
    assert.equal(cli, 'claude');
    assert.equal(args[args.indexOf('--model') + 1], 'claude-haiku-5-5');
    assert.equal(args[args.indexOf('--tools') + 1], '');
    return async ({ prompt }) => {
      calls++;
      assert.match(prompt, /approved plan/);
      return completed({ label: 'genuine' });
    };
  };
  const classify = createNeedsYouLabeler({ home, backfill: true, canRequest: () => false, reviewRun });
  const labels = await labelNeedsYou([item, item], classify);
  assert.equal(calls, 1);
  assert.deepEqual(labels.map(({ label }) => label), ['genuine', 'genuine']);
  const offline = createNeedsYouLabeler({ home, noLlm: true });
  assert.deepEqual(await offline(item), { label: 'genuine', regex: 'avoidable', labeler: 'haiku', cached: true });
  const failing = createNeedsYouLabeler({ home, reviewRun: () => async () => completed({ label: 'unknown' }) });
  assert.deepEqual(await failing({ ...item, id: 'decision-b' }),
    { label: 'avoidable', regex: 'avoidable', labeler: 'regex-fallback' });
  assert.equal(fs.readFileSync(path.join(home, 'trust', 'needs-you-labels.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('needs-you fixture reports model agreement independently of regex and counts unavailable calls', async () => {
  const expected = fs.readFileSync(new URL('./fixtures/needs-you-labeler.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map(JSON.parse);
  const byAsk = new Map(expected.map(({ ask, label }) => [ask, label]));
  const actual = await evaluateNeedsYouFixture(async (item) => ({
    label: byAsk.get(item.ask), regex: classifyNeedsYouRegex(item), labeler: item.ask === expected[0].ask ? 'regex-fallback' : 'haiku',
  }));
  assert.equal(expected.length, 30);
  assert.equal(byAsk.size, 30);
  assert.deepEqual(actual.agreement.haiku, { total: 30, matches: 29, percent: 96.67 });
  assert.equal(actual.agreement.regex.total, 30);
  assert.equal(actual.unavailable, 1);
  assert.deepEqual(actual.mismatches, [{ line: 1, expected: 'genuine', actual: null }]);
});

test('corrects bug observations and omitted options while reusing cached labels', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.cache', 'vs-test-tmp', 'comms-feedback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cachePath = path.join(dir, 'labels.jsonl');
  const cases = [
    ["I clicked into efi's darkroom and didn't see anything", 'other', 'bug-report'],
    ['confrence jsut keeps expand lmao i scroll forever', 'other', 'bug-report'],
    ['Please consider other providers. Cursor/Grok was not considered.', 'presentation', 'missing-options'],
  ];
  fs.writeFileSync(cachePath, cases.map((_, seq) => JSON.stringify({
    agentId: 'agent-a', seq, model: 'claude-haiku-5-5', promptVersion: COMMS_PROMPT_VERSION, label: tweak, usage: { tokens: 1, usd: 0 },
  })).join('\n'));
  const cachedLabeler = createCommsLabeler({ cachePath, noLlm: true, useCacheWithoutModel: true });
  const fallbackLabeler = createCommsLabeler({ noLlm: true });
  for (const [seq, [text, expectedBucket, expectedSub]] of cases.entries()) {
    const input = { agentId: 'agent-a', seq, text };
    const cached = await cachedLabeler(input);
    assert.equal(cached.cached, true);
    assert.deepEqual([cached.bucket, cached.sub], [expectedBucket, expectedSub]);
    const fallback = await fallbackLabeler(input);
    assert.deepEqual([fallback.bucket, fallback.sub], [expectedBucket, expectedSub]);
  }
});
