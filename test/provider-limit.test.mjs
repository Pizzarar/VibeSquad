import './setup/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BALANCE_ERROR_RE, PAYMENT_REQUIRED, isBillingError, providerLimitKind } from '../runner/provider-limit.mjs';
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
