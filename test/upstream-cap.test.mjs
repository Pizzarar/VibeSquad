import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capProviderOnUpstreamExit, UPSTREAM_CAP_TTL_MS, toTimeline } from '../server/backend/runner-backend.mjs';
import { lastAssistantText } from '../server/mcp/tools.mjs';
import { UPSTREAM_FAILURE_RE } from '../runner/adapters/acp.mjs';
import { PERMANENT_TLS_ERROR, TRANSIENT_ERROR } from '../server/hooks/agent-duties.ts';
import { isTransientErrorText } from '../src/transientBlip.ts';
import { readCappedProviders, setProviderCapped, isProviderOverQuota } from '../server/provider-failover.mjs';

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-cap-')); tmpDirs.push(d); return d; };

test('upstream exit caps the provider briefly (idea-442)', () => {
  const calls = []; const logs = [];
  const r = capProviderOnUpstreamExit('opencode', { type: 'exit', code: 1, error: 'opencode exited (code 1) after: Internal error: Internal service failure', upstream: true }, { cap: (...a) => calls.push(a), log: (m) => logs.push(m) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'opencode');
  assert.equal(calls[0][2].ttlMs, UPSTREAM_CAP_TTL_MS);
  assert.match(logs[0], /opencode capped for 10 min: upstream failure/);
  assert.equal(r.provider, 'opencode');
});

test('non-upstream exits and other events cap nothing', () => {
  const cap = () => assert.fail('must not cap');
  assert.equal(capProviderOnUpstreamExit('opencode', { type: 'exit', code: 1, upstream: false }, { cap }), null);
  assert.equal(capProviderOnUpstreamExit('opencode', { type: 'error', upstream: true }, { cap }), null);
  assert.equal(capProviderOnUpstreamExit('', { type: 'exit', upstream: true }, { cap }), null);
});

test('setProviderCapped ttlMs writes resetsAt so the cap expires on its own', () => {
  const file = path.join(tmp(), 'capped.json');
  const now = Date.now();
  setProviderCapped('opencode', true, { cappedProvidersPath: file, reason: 'x', ttlMs: 600000, now });
  assert.equal(readCappedProviders({ cappedProvidersPath: file, useDiskCaps: true, now }).opencode?.resetsAt, now + 600000);
  assert.equal(isProviderOverQuota('opencode', [], 95, { cappedProvidersPath: file, useDiskCaps: true }).overQuota, true);
  setProviderCapped('claude', true, { cappedProvidersPath: file, now: now + 700000 }); // prunes the expired opencode cap
  assert.equal(readCappedProviders({ cappedProvidersPath: file, useDiskCaps: true, now: now + 700000 }).opencode, undefined);
});

test('a replayed (catch-up) exit older than the TTL caps nothing; a recent one gets only the remaining TTL', () => {
  const now = Date.now(); const calls = [];
  const cap = (...a) => calls.push(a);
  const old = { type: 'exit', upstream: true, error: 'x', ts: now - UPSTREAM_CAP_TTL_MS - 1 };
  assert.equal(capProviderOnUpstreamExit('opencode', old, { cap, log() {}, now }), null);
  capProviderOnUpstreamExit('opencode', { ...old, ts: now - 4 * 60000 }, { cap, log() {}, now });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].ttlMs, UPSTREAM_CAP_TTL_MS - 4 * 60000);
});

test('status regex: HTTP codes next to punctuation match, other numbers do not', () => {
  for (const m of ['HTTP 503', 'status: 502', '(429)', 'Internal error: Internal service failure']) assert.match(m, UPSTREAM_FAILURE_RE, m);
  for (const m of ['bad tool schema', 'line 15003 of file', 'code 5000']) assert.doesNotMatch(m, UPSTREAM_FAILURE_RE, m);
});

test('TLS/cert transient errors stay in parity across UPSTREAM_FAILURE_RE, TRANSIENT_ERROR, and transientBlip (idea-1410)', () => {
  const tlsCases = [
    'API Error: SSL certificate has expired',
    'SSL certificate expired',
    'request failed: certificate has expired',
    'fetch failed (CERT_HAS_EXPIRED)',
    'write EPROTO 140234:error:14094410:SSL routines',
    'Post https://api.example.com: net/http: TLS handshake timeout',
  ];
  const nonTransient = [
    'curl: (60) SSL certificate problem: self signed certificate',
    'unable to get local issuer certificate',
    'unable to verify the first certificate',
    'bad tool schema',
    'syntax error in EPROTOCOL parser',
    'invalid api key',
  ];
  for (const m of tlsCases) {
    assert.match(m, UPSTREAM_FAILURE_RE, `UPSTREAM_FAILURE_RE: ${m}`);
    assert.match(m, TRANSIENT_ERROR, `TRANSIENT_ERROR: ${m}`);
    assert.equal(isTransientErrorText(m), true, `isTransientErrorText: ${m}`);
  }
  for (const m of nonTransient) {
    assert.doesNotMatch(m, UPSTREAM_FAILURE_RE, `UPSTREAM_FAILURE_RE non-match: ${m}`);
    assert.doesNotMatch(m, TRANSIENT_ERROR, `TRANSIENT_ERROR non-match: ${m}`);
    assert.equal(isTransientErrorText(m), false, `isTransientErrorText non-match: ${m}`);
  }
  // idea-1428: permanent TLS errors (unknown CA/authority, cert verify failed, wrong version number) are not transient.
  for (const m of [
    'Post https://api.example.com: TLS handshake failed: x509: certificate signed by unknown authority',
    'TLS handshake: unknown CA',
    'TLS handshake: cert verify failed',
    'write EPROTO 140234:error:0A00010B:SSL routines::wrong version number (ERR_SSL_WRONG_VERSION_NUMBER)',
  ]) {
    assert.doesNotMatch(m, UPSTREAM_FAILURE_RE, `UPSTREAM_FAILURE_RE permanent TLS non-match: ${m}`);
    assert.equal(isTransientErrorText(m), false, `isTransientErrorText permanent TLS non-match: ${m}`);
    // idea-4045: the A4 retry classifier agrees.
    assert.doesNotMatch(m, TRANSIENT_ERROR, `TRANSIENT_ERROR permanent TLS non-match: ${m}`);
    assert.match(m, PERMANENT_TLS_ERROR, `PERMANENT_TLS_ERROR: ${m}`);
  }
  for (const m of tlsCases) assert.doesNotMatch(m, PERMANENT_TLS_ERROR, `PERMANENT_TLS_ERROR transient non-match: ${m}`);
  // Solid859 L1: "unknown CA" is word-bounded, so "unknown cause" stays a transient EOF.
  for (const m of ['EOF: unknown cause', 'TLS handshake: unknown cause', 'unexpected EOF (unknown caller)']) {
    assert.doesNotMatch(m, PERMANENT_TLS_ERROR, `PERMANENT_TLS_ERROR unknown-cause non-match: ${m}`);
    assert.match(m, TRANSIENT_ERROR, `TRANSIENT_ERROR unknown-cause match: ${m}`);
  }
  assert.match('x509: unknown CA', PERMANENT_TLS_ERROR);
  assert.doesNotMatch('TLS handshake: x509: unknown CA', TRANSIENT_ERROR);
});

test('exit.error reaches lastMessage (vs status / digest) instead of an empty string', () => {
  const ev = [
    { seq: 1, ts: 1, type: 'input', text: 'go' },
    { seq: 2, ts: 2, type: 'error', message: 'Internal error: Internal service failure' },
    { seq: 3, ts: 3, type: 'exit', code: 1, error: 'opencode exited (code 1) after: Internal error: Internal service failure', upstream: true },
  ];
  const tl = toTimeline(ev);
  assert.match(lastAssistantText(tl), /^\[agent error\] opencode exited \(code 1\)/);
  assert.equal(lastAssistantText(toTimeline([{ seq: 1, ts: 1, type: 'exit', code: 0 }])), '');
  // a real reply always wins over an error, and a newer turn hides an older turn's error
  assert.equal(lastAssistantText(toTimeline([...ev, { seq: 4, ts: 4, type: 'input', text: 'again' }, { seq: 5, ts: 5, type: 'output', text: 'done' }])), 'done');
  assert.equal(lastAssistantText(toTimeline([...ev.slice(0, 3), { seq: 4, ts: 4, type: 'input', text: 'again' }])), '');
});

test('spawn failover reads caps through dropExpiredCaps (expired entries gone, fresh and flag-style kept)', async () => {
  const { dropExpiredCaps } = await import('../server/provider-failover.mjs');
  const { readFileSync } = await import('node:fs');
  const now = Date.now();
  const kept = dropExpiredCaps({ opencode: { reason: 'x', resetsAt: now - 1000 }, codex: { reason: 'y', resetsAt: now + 1000 }, claude: { capped: true } }, now);
  assert.deepEqual(Object.keys(kept).sort(), ['claude', 'codex']);
  // agent-duties' readCappedProviderMap (spawn failover) must use it for both its sources
  const src = readFileSync(new URL('../server/hooks/agent-duties.ts', import.meta.url), 'utf8');
  assert.ok(src.includes("dropExpiredCaps(m)"));
  assert.ok(src.includes("live(normalizeCappedProviders(JSON.parse"));
  assert.ok(src.includes("live(normalizeCappedProviders(deps.cappedProviders))"));
});

test('lastAssistantText: a verdict followed by a later user_message is still the last message (R2 High)', () => {
  const tl = toTimeline([
    { seq: 1, ts: 1, type: 'input', text: 'review' },
    { seq: 2, ts: 2, type: 'output', text: 'PASS 0/0/0 abc1234' },
    { seq: 3, ts: 3, type: 'turn_done' },
    { seq: 4, ts: 4, type: 'input', text: 'follow-up question' },
  ]);
  assert.equal(lastAssistantText(tl), 'PASS 0/0/0 abc1234');
});

test('lastAssistantText: error fallback stops at the turn boundary, is clipped by cap, and a newer turn failure is returned', () => {
  const old = [
    { seq: 1, ts: 1, type: 'input', text: 'a' }, { seq: 2, ts: 2, type: 'error', message: 'old failure' },
    { seq: 3, ts: 3, type: 'input', text: 'b' }, { seq: 4, ts: 4, type: 'output', text: 'fine' }, { seq: 5, ts: 5, type: 'turn_done' },
    { seq: 6, ts: 6, type: 'input', text: 'c' },
  ];
  assert.equal(lastAssistantText(toTimeline(old)), 'fine'); // the old error is not this turn's
  assert.equal(lastAssistantText(toTimeline(old.slice(0, 2).concat({ seq: 3, ts: 3, type: 'input', text: 'b' }))), ''); // no reply, older error hidden
  const long = toTimeline([{ seq: 1, ts: 1, type: 'input', text: 'a' }, { seq: 2, ts: 2, type: 'error', message: 'x'.repeat(5000) }]);
  assert.ok(lastAssistantText(long, 600).length <= 600);
  // failed newer turn after an older reply: the failure, not the stale reply
  const newer = toTimeline([...old.slice(2, 5), { seq: 6, ts: 6, type: 'input', text: 'c' }, { seq: 7, ts: 7, type: 'exit', code: 1, error: 'boom' }]);
  assert.equal(lastAssistantText(newer), '[agent error] boom');
});

test('read-only expiry: an expired cap is gone on read, no second write; other providers stay uncapped', async () => {
  const file = path.join(tmp(), 'capped.json');
  const now = Date.now();
  setProviderCapped('opencode', true, { cappedProvidersPath: file, reason: 'x', ttlMs: 600000, now });
  const fresh = readCappedProviders({ cappedProvidersPath: file, useDiskCaps: true, now: now + 1000 });
  assert.ok(fresh.opencode);
  assert.equal(fresh.codex, undefined);
  const { dropExpiredCaps } = await import('../server/provider-failover.mjs');
  assert.equal(dropExpiredCaps(fresh, now + 700000).opencode, undefined);
});

test('failover: a capped OpenCode Go routes Work Order - DSP to Implement - Sonnet; a quota entry for the same family cannot shadow the cap when capped entries come first', async () => {
  const { resolveProfileWithFailover } = await import('../server/provider-failover.mjs');
  const profiles = [
    { name: 'Work Order - DSP', role: 'worker', provider: 'opencode', model: 'opencode-go/minimax-m3' },
    { name: 'Implement - Sonnet', role: 'worker', provider: 'claude', model: 'claude-sonnet-5-5' },
    { name: 'Lead - Gemini', role: 'lead', provider: 'antigravity-cli', model: 'gemini-4-neon' },
  ];
  const capped = { id: 'opencode-go', status: 'exhausted', usedPct: 100 };
  const quotaOk = { id: 'opencode-go', status: 'ok', usedPct: 3 };
  const r = resolveProfileWithFailover('Work Order - DSP', profiles, [capped, quotaOk]); // currentUsageList order: caps first
  assert.equal(r.failedOver, true);
  assert.equal(r.profile.name, 'Implement - Sonnet');
  assert.equal(resolveProfileWithFailover('Work Order - DSP', profiles, [quotaOk]).failedOver, false); // uncapped: stays
  assert.equal(resolveProfileWithFailover('Implement - Sonnet', profiles, [capped]).failedOver, false); // other providers unaffected
});

test('idea-4073: permanent TLS errors are excluded from UPSTREAM_FAILURE_RE, unknown cause is not', () => {
  for (const m of ['TLS handshake: unknown CA', 'TLS handshake: unknown\tCA', 'googleapis EOF TLS handshake: certificate verify failed', 'EOF: TLS handshake: cert verify failed', 'ECONNRESET TLS handshake wrong version number', 'no such host x509: certificate signed by unknown authority']) {
    assert.doesNotMatch(m, UPSTREAM_FAILURE_RE, m);
  }
  for (const m of ['TLS handshake: unknown cause', 'TLS handshake timeout']) assert.match(m, UPSTREAM_FAILURE_RE, m);
});

test('idea-4073 M1/M2: cert trust errors never count as upstream, even behind HTTP 5xx', () => {
  for (const m of ["HTTP 502: upstream TLS handshake: cert verify failed","TLS handshake: unable to verify the first certificate","HTTP 502: TLS handshake: unable to verify the first certificate","HTTP 502: DEPTH_ZERO_SELF_SIGNED_CERT","TLS handshake: self-signed certificate in certificate chain","HTTP 503: ERR_TLS_CERT_ALTNAME_INVALID","HTTP 502: TLS handshake: certificate verification failed","HTTP 502: TLS handshake: certificate is not trusted","x509: certificate signed by unknown authority"]) assert.doesNotMatch(m, UPSTREAM_FAILURE_RE, m);
  for (const m of ['HTTP 502', 'HTTP 502: upstream connect error', 'TLS handshake timeout', 'HTTP 503 certificate has expired', 'x509: certificate has expired']) assert.match(m, UPSTREAM_FAILURE_RE, m);
});
