import './setup/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BALANCE_ERROR_RE, PAYMENT_REQUIRED, isBillingDetail, isBillingError, providerLimitKind } from '../runner/provider-limit.mjs';
import { providerFaultOf, capProviderOnUpstreamExit } from '../server/backend/runner-backend.mjs';
import { quotaBoundaryState } from '../server/provider-failover.mjs';

const channels = message => [{ type: 'error', message }, { type: 'exit', upstream: true, error: message }];

test('W4: transient limits dominate the ACP upstream flag and never write a cap', () => {
  for (const message of ['429', 'HTTP 429', 'Too Many Requests', 'rate-limited', 'rate limit exceeded', 'Codex rate limit exceeded', '429 retry after 30s']) {
    for (const event of channels(message)) {
      assert.equal(providerFaultOf(event)?.classification, 'transient-rate-limit', message);
      const writes = [];
      assert.equal(capProviderOnUpstreamExit('codex', event, { cap: (...args) => writes.push(args) }), null);
      assert.deepEqual(writes, []);
    }
  }
});

test('W4: exhaustion proof takes precedence over throttling on error and exit', () => {
  for (const [family, message] of [
    ['antigravity-cli', '429 RESOURCE_EXHAUSTED'],
    ['antigravity-cli', 'TerminalQuotaError'],
    ['agy-claude', 'Third-party quota reached. Resets in 1h'],
    ['codex', 'ChatGPT usage limit reached. Upgrade to Pro'],
    ['claude', "You've hit your limit · resets 5pm"],
    ['opencode', '402'],
    ['opencode', '429 insufficient_quota'],
    ['opencode-go', 'HTTP 429 plan limit exceeded'],
    ['opencode-go', 'rate-limited, resets in 2h'],
  ]) {
    for (const event of channels(message)) {
      assert.equal(providerFaultOf(event, { family })?.classification, 'confirmed-quota-exhausted', message);
      const writes = [];
      capProviderOnUpstreamExit(family, event, { cap: pool => { writes.push(pool); }, log() {}, pool: () => [] });
      assert.deepEqual(writes, [family], message);
    }
  }
  for (const text of ['HTTP 429', 'Too Many Requests', 'RESOURCE_EXHAUSTED', '402']) {
    assert.equal(providerFaultOf({ type: 'output', text }), null);
    assert.equal(providerFaultOf({ type: 'error', subtype: 'error_max_turns', message: text }), null);
  }
});

test('W4: quota boundary separates the charged pool from writer lineage and fails closed for unknown lineage', () => {
  const q = quotaBoundaryState({ provider: 'antigravity-cli', model: 'claude-sonnet-5-5-medium' });
  assert.equal(q.pool, 'agy-claude');
  assert.equal(q.family, 'claude');
  assert.equal(q.resetAt, null);
  assert.equal(quotaBoundaryState({ provider: 'opencode', model: 'opencode-go/unknown' }).taskBoundaryFallbackEligible, false);
});

test('idea-4638: PAYMENT_REQUIRED ignores duration phrases like "after 402 ms" and BALANCE_ERROR_RE matches "insufficient credits"', () => {
  for (const msg of ['timeout after 402 ms', 'retrying after 402 seconds', 'after: 402 ms', 'exit code 402']) {
    assert.equal(PAYMENT_REQUIRED.test(msg), false, msg);
    assert.equal(providerLimitKind(msg), null, msg);
    assert.equal(isBillingError(msg), false, msg);
  }
  for (const msg of ['HTTP 402', 'HTTP/1.1 402', 'status: 402', 'opencode exited (code 1) after: 402']) {
    assert.equal(PAYMENT_REQUIRED.test(msg), true, msg);
    assert.equal(providerLimitKind(msg), 'confirmed-quota-exhausted', msg);
    assert.equal(isBillingError(msg), true, msg);
  }
  assert.equal(BALANCE_ERROR_RE.test('Insufficient credits. Please add credits.'), true);
  assert.equal(BALANCE_ERROR_RE.test('insufficient credit score'), false);
  // Real HTTP 402 always counts as billing even with a task-side error_* subtype.
  assert.equal(isBillingError('API failure', { status: 402, subtype: 'error_during_execution' }), true);
  assert.equal(isBillingError('API failure', { status: '402', subtype: 'error_max_turns' }), true);
  assert.equal(isBillingError('Insufficient credits', { status: 500, subtype: 'error_max_turns' }), false);
  assert.equal(isBillingError('Insufficient credits', { subtype: 'error_max_turns' }), false);
});

test('idea-4647: error_* subtypes check only explicit CLI detail, never turn prose in message', () => {
  assert.equal(
    isBillingError('error_during_execution: Credit balance is too low', {
      subtype: 'error_during_execution',
      detail: 'Credit balance is too low',
    }),
    true,
  );
  assert.equal(
    isBillingError('error_during_execution: Credit balance is too low', {
      subtype: 'error_during_execution',
    }),
    false,
  );
  assert.equal(
    isBillingError('Assistant prose mentioning credit balance is too low', {
      subtype: 'error_during_execution',
      detail: 'Bash exited with code 1',
    }),
    false,
  );
  assert.equal(
    isBillingError('Assistant prose mentioning credit balance is too low', {
      subtype: 'error_max_turns',
    }),
    false,
  );
  assert.equal(
    isBillingError('Assistant prose unrelated to billing', {
      subtype: 'error_during_execution',
      detail: '402 Payment Required',
    }),
    true,
  );
  assert.equal(
    isBillingError('Assistant prose unrelated to billing', {
      status: 400,
      subtype: 'error_during_execution',
      detail: 'Your credit balance is too low to access the API.',
    }),
    true,
  );
});

test('idea-4648: table-driven billing detail classification (L1/L2/L3)', () => {
  const cases = [
    // L1: real credit walls and CLI API-error shapes -> true
    { label: 'exact credit wall', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Credit balance is too low' }, expected: true },
    { label: 'Anthropic full credit wall', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' }, expected: true },
    { label: 'API Error 402 Payment Required', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 402 Payment Required' }, expected: true },
    { label: 'API Error 400 JSON credit wall', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}' }, expected: true },
    { label: 'API Error plain credit wall', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: Credit balance is too low' }, expected: true },
    { label: 'API Error insufficient credits note', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: insufficient credits. This account never purchased credits.' }, expected: true },
    { label: 'standalone Anthropic error JSON', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '{"type":"error","error":{"type":"invalid_request_error","message":"Credit balance is too low"}}' }, expected: true },
    { label: 'OpenRouter insufficient credits', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Insufficient credits. Add more at https://openrouter.ai/settings/credits' }, expected: true },
    { label: 'HTTP/1.1 402', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'HTTP/1.1 402 Payment Required' }, expected: true },
    { label: 'joined string detail without detailBilling is not split', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Pre-note | Credit balance is too low' }, expected: false },
    { label: 'joined string detail with detailBilling trusts adapter', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Pre-note | Credit balance is too low', detailBilling: true }, expected: true },
    { label: 'tool text with pipe separator in string detail', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Bash failed: echo ok | Credit balance is too low' }, expected: false },
    { label: 'leading status code JSON type:error credit wall (no API Error prefix)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}' }, expected: true },
    { label: 'leading 402 JSON type:error payment required', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '402 {"type":"error","error":{"message":"Payment Required"}}' }, expected: true },
    { label: 'leading status code JSON without type:error rejected', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '400 {"tool":"bash","error":{"message":"Your credit balance is too low"}}' }, expected: false },
    { label: 'leading status code JSON type:error with non-billing prose rejected', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '400 {"type":"error","error":{"message":"Tool output echoed credit balance is too low"}}' }, expected: false },
    { label: 'leading 400 JSON type:error Payment Required rejected', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '400 {"type":"error","error":{"message":"Payment Required"}}' }, expected: false },
    { label: 'Error prefix credit wall', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Error: Your credit balance is too low to access the Anthropic API.' }, expected: true },
    { label: 'Error prefix short credit wall', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Error: Your credit balance is too low' }, expected: true },
    { label: 'Error prefix with leading status JSON', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Error: 400 {"type":"error","error":{"message":"Your credit balance is too low"}}' }, expected: true },
    { label: 'Error prefix with trailing prose rejected', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Error: Credit balance is too low was logged by tool' }, expected: false },
    { label: 'Error prefix with non-error JSON rejected', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Error: {"tool":"bash","error":{"message":"Your credit balance is too low"}}' }, expected: false },
    { label: 'API Error 402 JSON Payment Required', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 402 {"error":{"message":"Payment Required"}}' }, expected: true },
    { label: 'API Error 402 credits JSON envelope (M4)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 402 {"error":{"message":"This request requires more credits..."}}' }, expected: true },
    { label: 'API Error 402 arbitrary JSON counts as billing (M1)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 402 {"foo":"bar"}' }, expected: true },
    { label: 'API Error 402 bare brace counts as billing (M1)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 402 {' }, expected: true },
    { label: 'API Error 402 unrelated error message counts as billing (M4)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 402 {"type":"error","error":{"message":"bad request"}}' }, expected: true },
    { label: '402 type:error JSON with any message counts as billing (M4)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '402 {"type":"error","error":{"message":"anything"}}' }, expected: true },
    { label: '400 JSON with unrelated message rejected (M4)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '400 {"type":"error","error":{"message":"unrelated error"}}' }, expected: false },
    { label: 'API Error 400 JSON with unrelated message rejected (M4)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 400 {"type":"error","error":{"message":"unrelated error"}}' }, expected: false },
    { label: '429 JSON rejected (M4)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '429 {"type":"error","error":{"message":"rate limit exceeded"}}' }, expected: false },
    { label: 'API Error 429 JSON rejected (M4)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 429 {"type":"error","error":{"message":"rate limit exceeded"}}' }, expected: false },
    { label: 'took 402 ms rejected (M4)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'took 402 ms' }, expected: false },
    { label: 'bare payment required discussion rejected (M4)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'payment required' }, expected: false },
    { label: 'bare 402 arbitrary JSON rejected', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '402 {"foo":"bar"}' }, expected: false },
    { label: 'bare 402 brace rejected', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '402 {' }, expected: false },
    { label: 'API Error code with credit wall plus trailing prose rejected', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 500 Credit balance is too low in test fixture' }, expected: false },
    { label: 'API Error 402 with trailing prose counts as billing (M1)', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 402 something unrelated' }, expected: true },
    { label: 'credit wall with en/em dash follow-up', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Your credit balance is too low — please add funds' }, expected: true },
    { label: 'OpenCode Go subscription required', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'OpenCode Go subscription required.' }, expected: true },
    // L1: hook / MCP / tool text quoting billing words -> false
    { label: 'tool text quoting credit balance', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Tool Bash failed: output contained "credit balance is too low"' }, expected: false },
    { label: 'hook text mentioning credit balance', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'PreToolUse hook failed: credit balance is too low' }, expected: false },
    { label: 'MCP tool error quoting credit balance', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'MCP tool error: "Credit balance is too low"' }, expected: false },
    { label: 'quoted credit wall string', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '"Credit balance is too low"' }, expected: false },
    { label: 'grep output quoting credit balance', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'grep: src/billing.ts:42: "Credit balance is too low"' }, expected: false },
    { label: 'API Error 402 duration unit', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 402 ms timeout' }, expected: false },
    { label: 'API Error wrapping tool quote', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 500 Tool echoed "credit balance is too low"' }, expected: false },
    { label: 'API Error JSON wrapping tool quote', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 400 {"type":"error","error":{"message":"Tool output quoted \\"credit balance is too low\\""}}' }, expected: false },
    { label: 'non-error JSON object with message', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: '{"tool":"bash","error":{"message":"Credit balance is too low"}}' }, expected: false },
    { label: 'bare phrase credit balance', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'credit balance' }, expected: false },
    { label: 'Error 402 in mock test prose', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'Error: 402 Payment Required in mock test' }, expected: false },
    { label: 'API Error 429 rate limit', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'API Error: 429 rate limit exceeded' }, expected: false },
    // L2: non-error_* subtype with is_error + empty result checks detail
    { label: 'success + empty result + billing detail', msg: 'success', opts: { subtype: 'success', detail: 'Credit balance is too low' }, expected: true },
    { label: 'success + blank message + billing detail', msg: '', opts: { subtype: 'success', detail: 'API Error: 402 Payment Required' }, expected: true },
    { label: 'success + whitespace message + billing detail', msg: '   ', opts: { subtype: 'success', detail: 'Credit balance is too low' }, expected: true },
    { label: 'turn failed + billing detail', msg: 'turn failed', opts: { detail: 'Credit balance is too low' }, expected: true },
    { label: 'success + empty result + tool quote detail', msg: 'success', opts: { subtype: 'success', detail: 'Tool Bash failed: "credit balance is too low"' }, expected: false },
    { label: 'success + non-empty result ignores billing detail', msg: 'Some non-billing result', opts: { subtype: 'success', detail: 'Credit balance is too low' }, expected: false },
    { label: 'success + isError=false ignores billing detail', msg: 'success', opts: { subtype: 'success', isError: false, detail: 'Credit balance is too low' }, expected: false },
    { label: 'success + non-empty billing message', msg: 'Credit balance is too low', opts: { subtype: 'success' }, expected: true },
    // L3: long detail (>600 chars) and pre-truncation detailBilling flag
    { label: 'long string detail without detailBilling is not split', msg: 'success', opts: { subtype: 'success', detail: `${'x'.repeat(700)} | Credit balance is too low` }, expected: false },
    { label: 'long string detail with detailBilling trusts adapter', msg: 'success', opts: { subtype: 'success', detail: `${'x'.repeat(700)} | Credit balance is too low`, detailBilling: true }, expected: true },
    { label: 'long detail with unseparated prose prefix', msg: 'success', opts: { subtype: 'success', detail: `${'Tool failed: '.repeat(60)}Credit balance is too low` }, expected: false },
    { label: 'long API Error JSON with filler before/after', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: `API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."},"request_id":"${'x'.repeat(700)}"}` }, expected: true },
    { label: 'detailBilling overrides truncated error_* detail', msg: 'error_during_execution: x', opts: { subtype: 'error_during_execution', detail: 'x'.repeat(600), detailBilling: true }, expected: true },
    { label: 'detailBilling overrides truncated success empty detail', msg: 'success', opts: { subtype: 'success', detail: 'x'.repeat(600), detailBilling: true }, expected: true },
  ];
  for (const c of cases) {
    assert.equal(isBillingError(c.msg, c.opts), c.expected, c.label);
  }
  // Array form (used by claude.mjs before slice(-10) / join / 600-char truncation)
  assert.equal(isBillingDetail(['Credit balance is too low', ...Array(12).fill('other error')]), true);
  assert.equal(isBillingDetail(['x'.repeat(700), 'Credit balance is too low']), true);
  assert.equal(isBillingDetail(['Bash failed: echo "ok" | Credit balance is too low']), false);
  // String form (production server path): treated as ONE entry, never split on ' | '
  assert.equal(isBillingDetail('Bash failed: echo ok | Credit balance is too low'), false);
  assert.equal(isBillingDetail('Pre-note | Credit balance is too low'), false);
  assert.equal(isBillingDetail('Credit balance is too low'), true);
  // M4: explicit HTTP 402 with JSON error envelope counts as billing regardless of message text
  assert.equal(isBillingDetail('API Error: 402 {"error":{"message":"This request requires more credits..."}}'), true);
  assert.equal(isBillingDetail('402 {"type":"error","error":{"message":"anything"}}'), true);
  assert.equal(isBillingDetail('400 {"type":"error","error":{"message":"unrelated error"}}'), false);
  assert.equal(isBillingDetail('429 {"type":"error","error":{"message":"rate limit exceeded"}}'), false);
  assert.equal(isBillingDetail('took 402 ms'), false);
  assert.equal(isBillingError('took 402 ms'), false);
  // M1/L1/L2 (Opus review rn-ac692ee78f6e)
  for (const d of [
    'API Error: 402 Payment Required · Please add credits',
    'API Error: 402 Payment Required: add credits',
    'API Error: 402 {"error":{}}',
    'API Error: 402 - {"error":{"message":"x"}}',
    'API Error: 402 {"error":{"message":"x"}}\nmore text',
    '402 {"error":{"message":"x"}}\nmore text',
    '402 {"type":"error","error":{"message":"x"}}\nRequest ID: req_123',
    'Error: API Error: 402 {"error":{"message":"x"}}',
    'Error: API Error: 402 {"type":"error","error":{"message":"x"}}',
    '402 {"error":{"message":"x"}}',
  ]) {
    assert.equal(isBillingDetail(d), true, d);
    assert.equal(isBillingError('error_during_execution: x', { subtype: 'error_during_execution', detail: d }), true, d);
  }
  for (const d of [
    'API Error: 402 ms timeout',
    'API Error: 402 bytes',
    '402 bytes',
    '400 {"type":"error","error":{"message":"unrelated error"}}',
    '429 {"type":"error","error":{"message":"rate limit exceeded"}}',
    'API Error: 400 {"type":"error","error":{"message":"unrelated error"}}',
    'API Error: 429 {"type":"error","error":{"message":"rate limit exceeded"}}',
    'PreToolUse hook failed: API Error: 402 Payment Required',
    'MCP tool error: status 402',
    'Tool Bash failed: got 402 Payment Required',
    'payment required',
    'API Error: 400 {"type":"error","error":{"message":"upstream returned 402"}}',
    '400 {"type":"error","error":{"message":"402 Payment Required"}}',
    '{"type":"error","error":{"message":"402 Payment Required"}}',
    'API Error: {"error":{"message":"HTTP 402 Payment Required"}}',
  ]) {
    assert.equal(isBillingDetail(d), false, d);
    assert.equal(isBillingError('error_during_execution: x', { subtype: 'error_during_execution', detail: d }), false, d);
  }
});
