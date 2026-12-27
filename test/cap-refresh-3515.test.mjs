import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner } from '../runner/runner.mjs';
import { createServer } from '../runner/server.mjs';
import { liveQuotaUsage } from '../server/limits-read.mjs';
import { isProviderOverQuota, quotaWindowCaps, readCappedProviders, setProviderCapped } from '../server/provider-failover.mjs';
import { commandCap } from '../cli/vs.mjs';

const T = Date.UTC(2026, 11, 23, 2, 0, 0);
const RESET_FUTURE = new Date(T + 3 * 24 * 3600_000).toISOString();

function makeTempHome(t, name = 'cap-refresh') {
  const base = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), '.cache', 'vs-test-tmp');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(path.join(base, `${name}-`));
  const home = path.join(root, '.vibesquad');
  mkdirSync(path.join(home, 'runner', 'agents'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return home;
}

function writeLimits(home, rows) {
  const file = path.join(home, 'runner', 'limits.jsonl');
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function agyTable({ gemini5hLeft = 100, geminiWeeklyLeft = 100, claude5hLeft = 100, claudeWeeklyLeft = 100, resetsAt = RESET_FUTURE } = {}) {
  return [
    `Gemini Models\tFive Hour Limit Remaining\t${gemini5hLeft}%\t${resetsAt}`,
    `Gemini Models\tWeekly Limit Remaining\t${geminiWeeklyLeft}%\t${resetsAt}`,
    `Claude and GPT models\tFive Hour Limit Remaining\t${claude5hLeft}%\t${resetsAt}`,
    `Claude and GPT models\tWeekly Limit Remaining\t${claudeWeeklyLeft}%\t${resetsAt}`,
  ].join('\n') + '\n';
}

test('capped pool + timer poll returns low reading -> cap clears and timer stops', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: T });
  const home = makeTempHome(t, 'clear');
  writeLimits(home, [
    { at: new Date(T - 60_000).toISOString(), provider: 'antigravity-cli', window: 'weekly', usedPct: 99, resetsAt: RESET_FUTURE },
  ]);
  assert.equal(quotaWindowCaps(liveQuotaUsage({ home, now: T })).length, 1);

  let polls = 0;
  const runner = new Runner({
    dir: path.join(home, 'runner', 'agents'),
    limitsFile: path.join(home, 'runner', 'limits.jsonl'),
    pollAgy: true,
    capPollIntervalMs: 10 * 60_000,
    now: () => Date.now(),
    agyUsage: async () => {
      polls += 1;
      return agyTable({ geminiWeeklyLeft: 100 }); // 0% used
    },
  });
  t.after(() => runner.shutdown());

  // Before interval: no poll yet
  assert.equal(polls, 0);

  // Advance 10 min: timer fires, polls once, writes 0% used -> cap clears
  t.mock.timers.tick(10 * 60_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(polls, 1);
  assert.equal(quotaWindowCaps(liveQuotaUsage({ home, now: Date.now() })).length, 0);
  assert.equal(isProviderOverQuota('antigravity-cli', liveQuotaUsage({ home, now: Date.now() })).overQuota, false);

  // Advance another 20 min: timer stopped when uncapped, so no further polls
  t.mock.timers.tick(20 * 60_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(polls, 1);
});

test('poll returns high reading -> cap stays and timer keeps polling (one in flight per pool)', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: T });
  const home = makeTempHome(t, 'stays');
  writeLimits(home, [
    { at: new Date(T - 60_000).toISOString(), provider: 'antigravity-cli/claude-gpt', window: '5h', usedPct: 95, resetsAt: RESET_FUTURE },
  ]);
  assert.equal(quotaWindowCaps(liveQuotaUsage({ home, now: T }))[0]?.family, 'agy-claude');

  let polls = 0;
  let releaseInFlight;
  let blockSecond = false;
  const runner = new Runner({
    dir: path.join(home, 'runner', 'agents'),
    limitsFile: path.join(home, 'runner', 'limits.jsonl'),
    pollAgy: true,
    capPollIntervalMs: 10 * 60_000,
    now: () => Date.now(),
    agyUsage: async () => {
      polls += 1;
      if (blockSecond && polls === 2) {
        await new Promise((r) => { releaseInFlight = r; });
      }
      return agyTable({ claude5hLeft: 5 }); // 95% used -> still >= 85% cap line
    },
  });
  t.after(() => { releaseInFlight?.(); runner.shutdown(); });

  t.mock.timers.tick(10 * 60_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(polls, 1);
  assert.equal(quotaWindowCaps(liveQuotaUsage({ home, now: Date.now() }))[0]?.family, 'agy-claude');

  // Tick 2 starts an in-flight poll; tick 3 while tick 2 is still in flight must NOT start a second concurrent poll
  blockSecond = true;
  t.mock.timers.tick(10 * 60_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(polls, 2);

  t.mock.timers.tick(10 * 60_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(polls, 2);

  releaseInFlight();
  await new Promise((r) => setImmediate(r));
});

test('no poll while uncapped, and manual cap alone neither triggers polling nor gets cleared', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: T });
  const home = makeTempHome(t, 'uncapped-manual');
  const cappedPath = path.join(home, 'capped-providers.json');
  setProviderCapped('antigravity-cli', true, { reason: 'cli cap', cappedProvidersPath: cappedPath, normalizeKey: false });
  writeLimits(home, [
    { at: new Date(T - 60_000).toISOString(), provider: 'antigravity-cli', window: '5h', usedPct: 10, resetsAt: RESET_FUTURE },
  ]);

  let polls = 0;
  const runner = new Runner({
    dir: path.join(home, 'runner', 'agents'),
    limitsFile: path.join(home, 'runner', 'limits.jsonl'),
    pollAgy: true,
    capPollIntervalMs: 10 * 60_000,
    now: () => Date.now(),
    agyUsage: async () => {
      polls += 1;
      return agyTable({ gemini5hLeft: 100 });
    },
  });
  t.after(() => runner.shutdown());

  t.mock.timers.tick(30 * 60_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(polls, 0);
  assert.ok(readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true })['antigravity-cli']);
});

test('vs cap refresh [<pool>] triggers poll at once, prints old vs new reading, and keeps manual caps', async (t) => {
  const home = makeTempHome(t, 'cli-refresh');
  const now = Date.now();
  const reset = new Date(now + 3 * 24 * 3600_000).toISOString();
  const cappedPath = path.join(home, 'capped-providers.json');
  setProviderCapped('antigravity-cli', true, { reason: 'cli cap', cappedProvidersPath: cappedPath, normalizeKey: false });
  writeLimits(home, [
    { at: new Date(now - 60_000).toISOString(), provider: 'antigravity-cli', window: 'weekly', usedPct: 99, resetsAt: reset },
  ]);

  let out = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    out += String(chunk);
    return typeof chunk === 'string' ? true : origWrite(chunk, ...rest);
  };
  t.after(() => { process.stdout.write = origWrite; });

  const code = await commandCap(
    { _: ['refresh', 'agy'] },
    {
      home,
      runAgy: async () => agyTable({ gemini5hLeft: 95, geminiWeeklyLeft: 100, resetsAt: reset }),
    },
  );
  assert.equal(code, 0);
  assert.match(out, /^antigravity-cli: weekly 99% -> 5h 5%, weekly 0% \[uncapped; manual cap still active\]$/m);
  // Manual cap must remain untouched
  assert.ok(readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true })['antigravity-cli']);
  // Quota cap must be cleared in limits.jsonl
  assert.equal(quotaWindowCaps(liveQuotaUsage({ home })).length, 0);
});

test('runner HTTP POST /usage/refresh triggers _usagePolls and clears quota cap via live runner', async (t) => {
  const home = makeTempHome(t, 'http-refresh');
  const now = Date.now();
  const reset = new Date(now + 3 * 24 * 3600_000).toISOString();
  writeLimits(home, [
    { at: new Date(now - 60_000).toISOString(), provider: 'antigravity-cli', window: 'weekly', usedPct: 99, resetsAt: reset },
  ]);

  const runner = new Runner({
    dir: path.join(home, 'runner', 'agents'),
    limitsFile: path.join(home, 'runner', 'limits.jsonl'),
    pollAgy: true,
    agyUsage: async () => agyTable({ gemini5hLeft: 100, geminiWeeklyLeft: 100, resetsAt: reset }),
  });
  const server = createServer(runner, { token: 'test-token' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); runner.shutdown(); });

  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/usage/refresh`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ pool: 'antigravity-cli' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.providers, ['antigravity-cli']);
  assert.equal(quotaWindowCaps(liveQuotaUsage({ home })).length, 0);
});

// idea-3544 M1: the refresh route is admin-only and a rejected call never touches the cap (fail closed).
test('runner HTTP POST /usage/refresh rejects missing/wrong bearer (401), agent headers (403) and an unknown pool (400) without clearing the cap', async (t) => {
  const home = makeTempHome(t, 'http-refresh-auth');
  const now = Date.now();
  const reset = new Date(now + 3 * 24 * 3600_000).toISOString();
  writeLimits(home, [
    { at: new Date(now - 60_000).toISOString(), provider: 'antigravity-cli', window: 'weekly', usedPct: 99, resetsAt: reset },
  ]);
  let polls = 0;
  const runner = new Runner({
    dir: path.join(home, 'runner', 'agents'),
    limitsFile: path.join(home, 'runner', 'limits.jsonl'),
    pollAgy: true,
    agyUsage: async () => { polls++; return agyTable({ gemini5hLeft: 100, geminiWeeklyLeft: 100, resetsAt: reset }); },
  });
  // A VERIFIED non-admin agent: the caller passes auth as an agent, so the request reaches the route's own admin-only guard.
  runner.verifyAgent = (id, token) => (id === 'rn-worker' && token === 'good-agent-token'
    ? { id, role: 'worker', lane: 'x', team: 'y', profile: null, digest: false, digestFor: null, status: 'idle', overlord: false, schedule: null }
    : null);
  const server = createServer(runner, { token: 'test-token' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); runner.shutdown(); });
  const { port } = server.address();
  const post = (headers, body = { pool: 'antigravity-cli' }) => fetch(`http://127.0.0.1:${port}/usage/refresh`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const before = polls;
  assert.equal((await post({})).status, 401, 'no bearer');
  assert.equal((await post({ authorization: 'Bearer wrong' })).status, 401, 'wrong bearer');
  assert.equal((await post({ authorization: 'Bearer test-token', 'x-vs-agent-id': 'rn-nope', 'x-vs-agent-token': 'bad' })).status, 403, 'unverified agent headers');
  const verified = await post({ 'x-vs-agent-id': 'rn-worker', 'x-vs-agent-token': 'good-agent-token' });
  assert.equal(verified.status, 403, 'a verified non-admin agent reaches the route guard');
  assert.match((await verified.json()).error, /usage refresh is admin only/, 'rejected by the route guard, not by token verification');
  assert.equal(polls, before, 'no rejected call polled the provider');
  assert.equal(quotaWindowCaps(liveQuotaUsage({ home })).length, 1, 'the cap is still binding');
  const unknown = await post({ authorization: 'Bearer test-token' }, { pool: 'no-such-pool' });
  assert.equal(unknown.status, 400);
  assert.match((await unknown.json()).error, /no usage poller/);
  assert.equal(quotaWindowCaps(liveQuotaUsage({ home })).length, 1, 'an unknown pool leaves the cap alone');
});

// idea-3544 M2: a valid percent with an unreadable reset time keeps a high reading binding; it is not treated as a lifted cap.
test('a high reading whose resetsAt is null keeps the quota cap (no premature clear)', (t) => {
  const home = makeTempHome(t, 'null-reset');
  const now = Date.now();
  writeLimits(home, [
    { at: new Date(now - 120_000).toISOString(), provider: 'antigravity-cli', window: 'weekly', usedPct: 99, resetsAt: new Date(now + 3 * 24 * 3600_000).toISOString() },
    { at: new Date(now - 1000).toISOString(), provider: 'antigravity-cli', window: 'weekly', usedPct: 99, resetsAt: null },
  ]);
  const caps = quotaWindowCaps(liveQuotaUsage({ home, now }));
  assert.equal(caps.length, 1);
  assert.equal(caps[0].usedPct, 99);
  assert.equal(caps[0].resetsAt, null);
});
