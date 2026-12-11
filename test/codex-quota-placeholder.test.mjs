import test from 'node:test';
import assert from 'node:assert/strict';
import { providerFaultOf, codexQuotaOf, CODEX_QUOTA_FAMILIES, PROVIDER_QUOTA_DEFAULT_TTL_MS } from '../server/backend/runner-backend.mjs';

// PLACEHOLDER regex (idea-2233): replace with the real captured ChatGPT cap message (follow-up task, lane model-agnostic-ops).
test('codex plan-limit placeholder: generic TTL, codex family only; Claude wording stays Claude', () => {
  const f = providerFaultOf({ type: 'error', message: "You've hit your usage limit. Upgrade to Pro or try again later (ChatGPT plan)." });
  assert.equal(f.kind, 'quota');
  assert.equal(f.ttlMs, PROVIDER_QUOTA_DEFAULT_TTL_MS);
  assert.deepEqual(f.families, [...CODEX_QUOTA_FAMILIES]);
  const c = providerFaultOf({ type: 'error', message: "You've hit your limit · resets in 2h" });
  assert.deepEqual(c.families, ['claude']);
  assert.equal(codexQuotaOf('all good'), null);
});
