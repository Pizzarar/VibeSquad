import './setup/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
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
