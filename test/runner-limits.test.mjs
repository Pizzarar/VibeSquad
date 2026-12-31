import "./helpers/clean-env.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, existsSync, mkdirSync, rmSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { parseClaudeRateLimit, parseAgyUsage, parseOpencodeGoUsage, LimitStore, createAgyUsagePoller, runAgyUsage, runAgyUsageIsolated, makeAgyIsolatedHome, winCurrentUserSid, isWinUserSid, parseWhoamiUserSid, winOwnerOnlySddlOk, winPrivateParent } from '../runner/limits.mjs';
import { execFileSync } from 'node:child_process';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { Runner } from '../runner/runner.mjs';
import { liveQuotaUsage } from '../server/limits-read.mjs';
import { isProviderOverQuota } from '../server/provider-failover.mjs';
import { until } from './helpers/load-budget.mjs';
import './helpers/keep-alive.mjs';

const fx = (n) => readFileSync(new URL(`./fixtures/limits/${n}`, import.meta.url), 'utf8');
const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-limits-')); tmpDirs.push(d); return d; };
const lines = (f) => readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('claude rate_limit_event fixture: seven_day -> weekly, fraction -> pct, epoch s -> ISO', () => {
  const m = JSON.parse(fx('claude-rate-limit-event.jsonl'));
  assert.deepEqual(parseClaudeRateLimit(m), [{ window: 'weekly', usedPct: 16, resetsAt: '2026-11-12T07:00:00.000Z' }]);
});

test('claude: five_hour maps to 5h, unrelated windows ignored, junk yields nothing', () => {
  const m = { rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1794466800 }, seven_day_opus: { utilization: 0.9, resetsAt: 1 } } } };
  assert.deepEqual(parseClaudeRateLimit(m).map((w) => [w.window, w.usedPct]), [['5h', 50]]);
  assert.deepEqual(parseClaudeRateLimit({}), []);
  assert.deepEqual(parseClaudeRateLimit({ rate_limit_info: {} }), []);
});

test('agy /usage fixture: remaining -> used, Gemini pool vs Claude/GPT pool', () => {
  const r = parseAgyUsage(fx('agy-usage.txt'));
  assert.equal(r.length, 4);
  const g5 = r.find((x) => x.provider === 'antigravity-cli' && x.window === '5h');
  assert.equal(g5.usedPct, 4);
  assert.equal(g5.resetsAt, '2026-11-07T04:42:42.000Z');
  assert.equal(r.find((x) => x.provider === 'antigravity-cli' && x.window === 'weekly').usedPct, 1);
  assert.equal(r.find((x) => x.provider === 'antigravity-cli/claude-gpt' && x.window === 'weekly').usedPct, 19);
  assert.deepEqual(parseAgyUsage('not a table\n`/usage` is the result of Git Bash'), []);
});

test('LimitStore appends the contract line and skips an identical repeat', () => {
  const f = path.join(tmp(), 'limits.jsonl');
  const s = new LimitStore(f);
  const rec = { provider: 'claude', window: 'weekly', usedPct: 16, resetsAt: '2026-11-12T07:00:00.000Z', agentId: 'rn-x' };
  assert.ok(s.record(rec, Date.parse('2026-11-06T00:00:00Z')));
  assert.equal(s.record(rec), null);
  s.record({ ...rec, usedPct: 17 });
  const got = lines(f);
  assert.equal(got.length, 2);
  assert.deepEqual(got[0], { at: '2026-11-06T00:00:00.000Z', provider: 'claude', window: 'weekly', usedPct: 16, resetsAt: '2026-11-12T07:00:00.000Z', source: 'provider', agentId: 'rn-x' });
});

function fakeClaude(streamLines) {
  return () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => { for (const l of streamLines) child.stdout.write(l + '\n'); });
    return child;
  };
}

test('claude adapter emits a normalized limit event from the real stream line', async () => {
  const events = [];
  createClaudeAdapter({ spawnImpl: fakeClaude([fx('claude-rate-limit-event.jsonl').trim()]), mcp: false })
    .start({ cwd: '.', emit: (t, d) => events.push([t, d]), onExit() {} });
  await until(() => events.some(([t]) => t === 'limit')); // fixed 30ms raced the setImmediate+stream under load
  assert.deepEqual(events.filter(([t]) => t === 'limit'), [['limit', { provider: 'claude', window: 'weekly', usedPct: 16, resetsAt: '2026-11-12T07:00:00.000Z', source: 'provider' }]]);
});

test('Runner persists claude limit events to limits.jsonl beside the agents dir, with agentId', async () => {
  const home = tmp();
  const adapters = { claude: createClaudeAdapter({ spawnImpl: fakeClaude([fx('claude-rate-limit-event.jsonl').trim()]), mcp: false }) };
  const runner = new Runner({ dir: path.join(home, 'agents'), adapters });
  const id = runner.create({ provider: 'claude', cwd: home });
  await until(() => existsSync(path.join(home, 'limits.jsonl')));
  const [rec] = lines(path.join(home, 'limits.jsonl'));
  assert.equal(rec.agentId, id);
  assert.equal(rec.provider, 'claude');
  assert.equal(rec.window, 'weekly');
  assert.equal(rec.usedPct, 16);
  assert.equal(rec.source, 'provider');
  assert.ok(rec.at);
  runner.shutdown();
});

test('Runner writes no limits file when nothing reports a limit (and never polls agy by default)', () => {
  const home = tmp();
  const runner = new Runner({ dir: path.join(home, 'agents'), adapters: {} });
  assert.equal(runner._usagePolls.size, 0);
  assert.equal(existsSync(path.join(home, 'limits.jsonl')), false);
});

test('agy poller: parses, records, throttles, survives failure', async () => {
  const f = path.join(tmp(), 'limits.jsonl');
  const store = new LimitStore(f);
  let t = 1_000_000, calls = 0, fail = false;
  const poll = createAgyUsagePoller({ store, run: async () => { calls++; if (fail) throw new Error('boom'); return fx('agy-usage.txt'); }, minIntervalMs: 60_000, now: () => t });
  assert.equal((await poll('rn-a')).length, 4);
  assert.equal((await poll('rn-b')).length, 0); // throttled
  assert.equal(calls, 1);
  t += 61_000; fail = true;
  assert.deepEqual(await poll('rn-c'), []); // failure swallowed
  assert.equal(lines(f).length, 4);
  assert.equal(lines(f)[0].agentId, 'rn-a');
});

test('Runner polls agy after an antigravity-cli turn_done (alias included) and records Gemini windows', async () => {
  const home = tmp();
  const adapter = { start({ emit }) { setImmediate(() => emit('turn_done', {})); return { send() {}, cancel() {}, kill() {} }; } };
  const runner = new Runner({ dir: path.join(home, 'agents'), adapters: { agy: adapter }, pollAgy: true, agyUsage: async () => fx('agy-usage.txt') });
  const id = runner.create({ provider: 'agy', cwd: home });
  await new Promise((r) => setTimeout(r, 50));
  const recs = lines(path.join(home, 'limits.jsonl'));
  assert.equal(recs.filter((r) => r.provider === 'antigravity-cli').length, 2);
  assert.ok(recs.every((r) => r.agentId === id && r.source === 'provider'));
  runner.shutdown();
});

function fakeAgy({ onSpawn } = {}) {
  const calls = [];
  const spawnImpl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.exitCode = null; child.killed = 0;
    child.kill = () => { child.killed++; };
    calls.push({ file, args, opts, child });
    onSpawn?.(child);
    return child;
  };
  return { spawnImpl, calls };
}

test('runAgyUsage: spawns `agy -p /usage` without a shell and resolves stdout', async () => {
  const { spawnImpl, calls } = fakeAgy({ onSpawn: (c) => setImmediate(() => { c.stdout.write(fx('agy-usage.txt')); c.emit('exit', 0); }) });
  const out = await runAgyUsage({ spawnImpl });
  assert.deepEqual(calls[0].args, ['-p', '/usage']);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(parseAgyUsage(out).length, 4);
});

test('runAgyUsage: timeout kills the child tree and rejects; spawn error rejects', async () => {
  const hung = fakeAgy();
  // runAgyUsage unrefs its timeout timer; hold the loop open so a lone pending timer cannot end the test process (Linux has no other handle).
  const keepAlive = setInterval(() => {}, 1000);
  try { await assert.rejects(runAgyUsage({ spawnImpl: hung.spawnImpl, timeoutMs: 20 }), /timed out/); } finally { clearInterval(keepAlive); }
  assert.equal(hung.calls[0].child.killed, 1);
  const bad = fakeAgy({ onSpawn: (c) => setImmediate(() => c.emit('error', new Error('ENOENT'))) });
  await assert.rejects(runAgyUsage({ spawnImpl: bad.spawnImpl }), /ENOENT/);
});

test('runAgyUsage: refuses to spawn the real agy under a test runner without spawnImpl', async () => {
  await assert.rejects(runAgyUsage(), /refusing to spawn the real agy/);
});

test('LimitStore refuses to write inside the real ~/.vibesquad under a test runner', () => {
  const f = path.join(os.homedir(), '.vibesquad', 'runner', 'limits.jsonl');
  const before = existsSync(f) ? readFileSync(f, 'utf8') : null;
  assert.equal(new LimitStore(f).record({ provider: 'claude', window: 'weekly', usedPct: 1, resetsAt: null }), null);
  assert.equal(existsSync(f) ? readFileSync(f, 'utf8') : null, before);
});

test('poller: concurrent poll() runs agy once; shutdown() kills the in-flight child and records nothing', async () => {
  const store = new LimitStore(path.join(tmp(), 'limits.jsonl'));
  const fake = fakeAgy();
  let calls = 0;
  const poll = createAgyUsagePoller({ store, minIntervalMs: 0, run: (o) => { calls++; return runAgyUsage({ ...o, spawnImpl: fake.spawnImpl }); } });
  const [a, b, c] = [poll('rn-a'), poll('rn-b'), poll('rn-c')];
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  poll.shutdown();
  assert.equal(fake.calls[0].child.killed, 1);
  fake.calls[0].child.stdout.write(fx('agy-usage.txt')); fake.calls[0].child.emit('exit', 0);
  assert.deepEqual(await Promise.all([a, b, c]), [[], [], []]);
  assert.equal(existsSync(store.file), false);
});

test('idea-349: agy poller skips (keeps its interval) while canRun says an agy agent is busy', async () => {
  const store = new LimitStore(path.join(tmp(), 'limits.jsonl'));
  let calls = 0; let busy = true; let t = 1_000_000;
  const poll = createAgyUsagePoller({ store, run: async () => { calls++; return fx('agy-usage.txt'); }, minIntervalMs: 60_000, now: () => t, canRun: () => !busy });
  assert.deepEqual(await poll('a'), []); assert.equal(calls, 0, 'no agy spawn while busy');
  busy = false; t += 1; assert.ok((await poll('a')).length > 0); assert.equal(calls, 1, 'runs once the agents are idle');
});

test('idea-349: real turn_done -> idle -> park lifecycle with pollAgy:true polls only once no agy agent may hold work', async () => {
  const home = tmp();
  const emitters = {};
  const dirs = { A: path.join(home, 'A'), B: path.join(home, 'B') };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  let work = [{ pid: 1 }];
  const adapter = { canPark: true, start({ emit, cwd }) { const h = { pid: 4242, send() {}, cancel() {}, kill() {} }; emitters[path.basename(cwd)] = emit; return h; } };
  let spawns = 0;
  const runner = new Runner({
    dir: path.join(home, 'agents'), adapters: { 'antigravity-cli': adapter }, pollAgy: true, agyUsage: async () => { spawns++; return fx('agy-usage.txt'); },
    bgProbe: async () => work, pidAlive: () => work.length > 0, parkGraceMs: 60_000, parkHoldPollMs: 60_000, parkHoldMaxMs: 60_000,
  });
  const A = runner.create({ provider: 'antigravity-cli', cwd: dirs.A, prompt: 'go' });
  const B = runner.create({ provider: 'antigravity-cli', cwd: dirs.B, prompt: 'go' });
  await new Promise((r) => setTimeout(r, 20));
  for (const c of ['A', 'B']) { emitters[c]('session', { sessionId: 's' + c }); emitters[c]('status', { status: 'running' }); }
  emitters.A('status', { status: 'idle' }); emitters.A('turn_done', {}); // A ends its turn with a live bg shell: probe not back / sees work
  emitters.B('status', { status: 'idle' }); emitters.B('turn_done', {}); // B ends moments later
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(spawns, 0, 'no agy -p /usage while A (and B) may still hold background work');
  assert.ok(runner.live.has(A), 'A is still live (held)');
  runner.park(A); await new Promise((r) => setTimeout(r, 30));
  assert.equal(spawns, 0, 'A parked but B may still hold work: the retry is refused too');
  runner.park(B); await new Promise((r) => setTimeout(r, 30));
  assert.equal(spawns, 1, 'once nothing agy is live, the park retry polls exactly once');
  runner.shutdown();
});

test('idea-349: Runner._agyBusy: unknown post-turn work, held work and running turns are busy; clean/claude are not', () => {
  const r = new Runner({ dir: tmp(), bgProbe: async () => [], parkHoldMaxMs: 1000 });
  const agy = (o) => ({ provider: 'agy', inflight: 0, heldSince: null, turnGen: 1, handle: { pid: 1 }, work: [], ...o });
  r.live.set('c', { provider: 'claude', inflight: 1, heldSince: null });
  assert.equal(r._agyBusy(), false);
  r.live.set('a', agy({ work: null })); assert.equal(r._agyBusy(), true, 'probe not back yet');
  r.live.set('a', agy({ heldSince: 5 })); assert.equal(r._agyBusy(), true);
  r.live.set('a', agy({ inflight: 1 })); assert.equal(r._agyBusy(), true);
  r.live.set('a', agy({})); assert.equal(r._agyBusy(), false, 'probed clean');
  r.live.set('a', agy({ provider: 'antigravity', inflight: 1 }));
  assert.equal(r._agyBusy(), true, 'legacy adapter alias shares the same usage poll');
});

test('usa-45: unchanged value between two polls still advances the sidecar checkedAt; jsonl does not grow', async () => {
  const { readLimits } = await import('../server/providers-catalog.mjs');
  const home = tmp();
  const f = path.join(home, 'runner', 'limits.jsonl');
  const s = new LimitStore(f);
  const rec = { provider: 'antigravity-cli', window: '5h', usedPct: 40, resetsAt: '2026-11-23T20:00:00.000Z' };
  const t0 = Date.parse('2026-11-23T10:00:00.000Z'), t1 = t0 + 3 * 3600_000;
  assert.ok(s.record(rec, t0));
  assert.equal(s.record(rec, t1), null, 'deduped');
  assert.equal(readFileSync(f, 'utf8').trim().split('\n').length, 1, 'jsonl did not grow');
  const [row] = readLimits(home, { now: t1 });
  assert.equal(row.at, new Date(t0).toISOString());
  assert.equal(row.checkedAt, new Date(t1).toISOString());
});

test('usa-45: readLimits falls back to the latest `at` when there is no sidecar', async () => {
  const { readLimits } = await import('../server/providers-catalog.mjs');
  const home = tmp();
  const f = path.join(home, 'runner', 'limits.jsonl');
  const s = new LimitStore(f);
  const t0 = Date.parse('2026-11-23T10:00:00.000Z');
  s.record({ provider: 'claude', window: 'weekly', usedPct: 10, resetsAt: '2026-11-27T00:00:00.000Z' }, t0);
  rmSync(path.join(home, 'runner', 'limits-checked.json'));
  assert.equal(readLimits(home, { now: t0 })[0].checkedAt, new Date(t0).toISOString());
});

test('usa-45: readLimits survives a bogus numeric sidecar value and never reports checkedAt older than at', async () => {
  const { readLimits } = await import('../server/providers-catalog.mjs');
  const { writeFileSync } = await import('node:fs');
  const home = tmp();
  const f = path.join(home, 'runner', 'limits.jsonl');
  const s = new LimitStore(f);
  const t0 = Date.parse('2026-11-23T10:00:00.000Z');
  s.record({ provider: 'claude', window: 'weekly', usedPct: 10, resetsAt: '2026-11-27T00:00:00.000Z' }, t0);
  const sc = path.join(home, 'runner', 'limits-checked.json');
  writeFileSync(sc, JSON.stringify({ 'claude|weekly': 1e20 }));
  assert.equal(readLimits(home, { now: t0 })[0].checkedAt, new Date(t0).toISOString(), 'out-of-range number falls back to at');
  writeFileSync(sc, JSON.stringify({ 'claude|weekly': new Date(t0 - 3600_000).toISOString() }));
  assert.equal(readLimits(home, { now: t0 })[0].checkedAt, new Date(t0).toISOString(), 'older sidecar clamped to at');
  writeFileSync(sc, '[]');
  s.record({ provider: 'claude', window: 'weekly', usedPct: 10, resetsAt: '2026-11-27T00:00:00.000Z' }, t0 + 1000);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(sc, 'utf8'))), ['claude|weekly'], 'array sidecar replaced by an object');
});

for (const [description, sample, expected] of [
  ['omitted reset clears the cap', '99%', false],
  ['blank reset clears the cap', '99%\t ', false],
  ['dash reset clears the cap', '99%\t-', false],
  ['N/A reset clears the cap', '99%\tN/A', false],
  ['malformed agy reset preserves the cap', '99%\tnot-a-date', true],
  ['malformed stored reset preserves the cap', { resetsAt: 'not-a-date' }, true],
  ['corrupted stored percentage preserves the cap', { usedPct: false }, true],
  ['late-arriving older reading preserves the cap', { at: '2026-12-01T11:58:00Z' }, true],
]) {
  test(`idea-4041: ${description}`, () => {
    const home = tmp();
    const file = path.join(home, 'runner', 'limits.jsonl');
    const store = new LimitStore(file);
    const now = Date.parse('2026-12-01T12:00:00Z');
    const future = '2026-12-04T12:00:00Z';
    const parse = (usage) => parseAgyUsage(`Gemini Models\tWeekly Limit Remaining\t${usage}`);
    const capped = () => isProviderOverQuota('antigravity-cli', liveQuotaUsage({ home, now }), 95, { now, ignoreDiskCaps: true }).overQuota;
    store.record(parse(`1%\t${future}`)[0], now - 60_000);
    assert.equal(capped(), true);
    if (typeof sample === 'string') {
      for (const row of parse(sample)) store.record(row, now);
    } else {
      writeFileSync(file, JSON.stringify({
        at: new Date(now).toISOString(), provider: 'antigravity-cli', window: 'weekly',
        usedPct: 1, resetsAt: null, source: 'provider', ...sample,
      }) + '\n', { flag: 'a' });
    }
    assert.equal(capped(), expected);
    if (expected) assert.equal(liveQuotaUsage({ home, now: Date.parse(future) }).length, 0);
  });
}

test('idea-1330 / idea-4041: missing resets stay null and invalid resets are discarded', () => {
  const claude = (resetsAt) => parseClaudeRateLimit({ rate_limit_info: { rateLimitType: 'seven_day', utilization: 0.01, resetsAt } });
  const go = (resetsAt) => parseOpencodeGoUsage({ usage: { weekly: { percent: 1, resetsAt } } });
  for (const missing of [null, undefined, '', ' ']) {
    assert.equal(claude(missing)[0].resetsAt, null);
    assert.equal(go(missing)[0].resetsAt, null);
  }
  for (const invalid of [0, -10, NaN, Infinity, 'not-a-date']) {
    assert.deepEqual(claude(invalid), []);
    assert.equal(go(invalid), null);
  }
  assert.deepEqual(parseAgyUsage('Gemini Models\tFive Hour Limit Remaining\t80%\t1970-01-01T00:00:00Z'), []);

  const f = path.join(tmp(), 'limits.jsonl');
  const s = new LimitStore(f);
  const t0 = Date.parse('2026-12-01T10:00:00.000Z');
  const capped = { provider: 'claude', window: '5h', usedPct: 99, resetsAt: '2026-12-01T12:00:00Z' };
  s.record(capped, t0);
  for (const invalid of [0, '1970-01-01T00:00:00Z', 'not-a-date']) {
    assert.equal(s.record({ ...capped, usedPct: 1, resetsAt: invalid }, t0 + 1000), null);
  }
  assert.deepEqual(lines(f).map(r => r.usedPct), [99]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(path.dirname(f), 'limits-checked.json'), 'utf8')),
    { 'claude|5h': new Date(t0).toISOString() });
});

test('idea-1439 / idea-1330: readLimits keeps future/unset resets, honors includeExpired, and skips epoch-zero resets', async () => {
  const { readLimits } = await import('../server/limits-read.mjs');
  const home = tmp();
  const dir = path.join(home, 'runner');
  mkdirSync(dir, { recursive: true });
  const now = Date.parse('2026-12-01T12:00:00.000Z');
  const at = new Date(now - 3600_000).toISOString();
  writeFileSync(path.join(dir, 'limits.jsonl'), [
    // Stale 100% cap from days ago (expired)
    JSON.stringify({ at: '2026-11-28T10:00:00.000Z', provider: 'claude', window: '5h', usedPct: 100, resetsAt: '2026-11-28T15:00:00.000Z', source: 'provider' }),
    // Exact boundary resetsAt === now (expired)
    JSON.stringify({ at, provider: 'codex', window: '5h', usedPct: 80, resetsAt: new Date(now).toISOString(), source: 'provider' }),
    // Future window (kept)
    JSON.stringify({ at, provider: 'claude', window: 'weekly', usedPct: 42, resetsAt: new Date(now + 24 * 3600_000).toISOString(), source: 'provider' }),
    // Unknown resetsAt: null (kept)
    JSON.stringify({ at, provider: 'antigravity-cli', window: '5h', usedPct: 15, resetsAt: null, source: 'provider' }),
    // Invalid epoch-0 resetsAt in limits.jsonl
    JSON.stringify({ at, provider: 'antigravity-cli', window: 'weekly', usedPct: 30, resetsAt: '1970-01-01T00:00:00.000Z', source: 'provider' }),
  ].join('\n') + '\n');

  const active = readLimits(home, { now });
  assert.deepEqual(
    active.map((r) => [r.provider, r.window, r.resetsAt]),
    [
      ['antigravity-cli', '5h', null],
      ['claude', 'weekly', new Date(now + 24 * 3600_000).toISOString()],
    ],
  );

  const all = readLimits(home, { now, includeExpired: true });
  assert.equal(all.length, 4);
  assert.equal(all.find((r) => r.provider === 'claude' && r.window === '5h')?.usedPct, 100);
  assert.equal(all.find((r) => r.provider === 'codex' && r.window === '5h')?.usedPct, 80);
});

test('idea-701: makeAgyIsolatedHome copies only the sign-in files into a scratch HOME; none when signed out', () => {
  const real = tmp(); const base = tmp();
  assert.equal(makeAgyIsolatedHome({ realHome: real, tmpBase: base }), null);
  const st = path.join(real, '.gemini', 'antigravity-cli');
  mkdirSync(path.join(st, 'conversations'), { recursive: true });
  writeFileSync(path.join(st, 'antigravity-oauth-token'), 'tok'); writeFileSync(path.join(st, 'settings.json'), '{}'); writeFileSync(path.join(st, 'jetski_state.pbtxt'), 'live');
  const iso = makeAgyIsolatedHome({ realHome: real, tmpBase: base });
  const dst = path.join(iso.home, '.gemini', 'antigravity-cli');
  assert.equal(readFileSync(path.join(dst, 'antigravity-oauth-token'), 'utf8'), 'tok');
  assert.equal(existsSync(path.join(dst, 'jetski_state.pbtxt')), false, 'live session state is not shared');
  assert.equal(iso.env.HOME, iso.home); assert.ok(iso.env.XDG_CONFIG_HOME.startsWith(iso.home));
  iso.cleanup(); assert.equal(existsSync(iso.home), false);
});

test('idea-701: runAgyUsageIsolated spawns agy with the scratch HOME, removes it afterwards, and refuses the real agy under a test runner', async () => {
  const real = tmp(); const base = tmp();
  const st = path.join(real, '.gemini', 'antigravity-cli'); mkdirSync(st, { recursive: true }); writeFileSync(path.join(st, 'antigravity-oauth-token'), 't');
  const fake = fakeAgy({ onSpawn: (c) => setImmediate(() => { c.stdout.write(fx('agy-usage.txt')); c.emit('exit', 0); }) });
  const out = await runAgyUsageIsolated({ spawnImpl: fake.spawnImpl, makeHome: () => makeAgyIsolatedHome({ realHome: real, tmpBase: base }) });
  assert.match(out, /Weekly Limit/);
  const env = fake.calls[0].opts.env;
  assert.notEqual(env.HOME, os.homedir()); assert.ok(env.HOME.startsWith(base));
  assert.equal(existsSync(env.HOME), false, 'scratch home removed');
  await assert.rejects(runAgyUsageIsolated(), /refusing to spawn the real agy/);
  assert.deepEqual(await createAgyUsagePoller({ store: new LimitStore(path.join(tmp(), 'l.jsonl')) })('x'), [], 'default poller swallows the refusal');
});

test('review Bug3: makeAgyIsolatedHome never copies the developer real home sign-in under a test runner', () => {
  const base = tmp();
  assert.equal(makeAgyIsolatedHome({ tmpBase: base }), null, 'default realHome is the real home: refused');
  assert.equal(makeAgyIsolatedHome({ realHome: os.userInfo().homedir, tmpBase: base }), null);
  assert.deepEqual(readdirSync(base), [], 'nothing was created');
});

test('review Bug3: scratch home is private (0700/0600) and a failed token copy leaves no scratch dir behind', { skip: process.platform === 'win32' }, () => {
  const real = tmp(); const base = tmp();
  const st = path.join(real, '.gemini', 'antigravity-cli'); mkdirSync(st, { recursive: true });
  writeFileSync(path.join(st, 'antigravity-oauth-token'), 't');
  const iso = makeAgyIsolatedHome({ realHome: real, tmpBase: base });
  assert.equal(statSync(path.join(iso.home, '.gemini', 'antigravity-cli')).mode & 0o077, 0);
  assert.equal(statSync(path.join(iso.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')).mode & 0o077, 0);
  iso.cleanup();
  // The token path is a directory: existsSync passes, copyFileSync throws -> the required copy fails -> no home, no leak.
  const real2 = tmp(); const base2 = tmp();
  mkdirSync(path.join(real2, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), { recursive: true });
  assert.equal(makeAgyIsolatedHome({ realHome: real2, tmpBase: base2 }), null);
  assert.deepEqual(readdirSync(base2), []);
});

// idea-1217 / idea-1387: mode bits are ignored on win32, where a dir inherits its parent's DACL (%TEMP% on the Windows box 11-30 carried
// CodexSandboxUsers:(M)). Read each level's security descriptor as SDDL (Get-Acl) and require: the per-user parent is owned by
// the current user with inheritance cut (P) and one ACE for that user; the root, home, state dir and token below it carry
// allow ACEs for the current user's SID alone (inherited from the parent from birth: no mkdtemp->icacls window).
const winSddl = (p) => execFileSync(path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-Command', '[Console]::Out.Write((Get-Acl -LiteralPath $env:VS_T_P).Sddl)'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, VS_T_P: p } });
test('idea-1387: win32 scratch root is made inside an owner-only parent; root, home, state dir and token grant the current user SID alone', { skip: process.platform !== 'win32' }, () => {
  const real = tmp(); const base = tmp();
  const st = path.join(real, '.gemini', 'antigravity-cli'); mkdirSync(st, { recursive: true });
  writeFileSync(path.join(st, 'antigravity-oauth-token'), 't');
  const iso = makeAgyIsolatedHome({ realHome: real, tmpBase: base });
  assert.ok(iso, 'scratch home created');
  const sid = winCurrentUserSid();
  const root = path.dirname(iso.home);
  const parent = path.dirname(root);
  assert.equal(parent, path.join(base, `vs-agy-private-${sid}`));
  const dst = path.join(iso.home, '.gemini', 'antigravity-cli');
  try {
    const top = winSddl(parent);
    assert.ok(winOwnerOnlySddlOk(top, sid), `parent is owned by ${sid}, protected, one full-control ACE: ${top}`);
    for (const p of [root, iso.home, dst, path.join(dst, 'antigravity-oauth-token')]) {
      const sddl = winSddl(p);
      const dacl = sddl.slice(sddl.indexOf('D:'));
      const aces = [...dacl.matchAll(/\(([^)]*)\)/g)].map((m) => m[1].split(';'));
      assert.ok(aces.length > 0, `${p}: DACL has ACEs: ${sddl}`);
      for (const ace of aces) {
        assert.equal(ace[0], 'A', `${p}: allow ACEs only: ${sddl}`);
        assert.equal(ace[5], sid, `${p}: only the current user (${sid}) is granted: ${sddl}`);
      }
    }
    // Reused, re-verified: a second home lands in the same parent.
    const iso2 = makeAgyIsolatedHome({ realHome: real, tmpBase: base });
    assert.equal(path.dirname(path.dirname(iso2.home)), parent);
    iso2.cleanup();
  } finally { iso.cleanup(); }
  assert.equal(existsSync(root), false, 'cleanup removes the scratch root');
  assert.equal(existsSync(parent), true, 'the parent stays for the next poll');
});

test('idea-1387: win32 real PowerShell path: a parent squatted with an inherited DACL (made by plain mkdir) or a drifted DACL fails closed: no home, no token copy', { skip: process.platform !== 'win32' }, () => {
  const real = tmp();
  const st = path.join(real, '.gemini', 'antigravity-cli'); mkdirSync(st, { recursive: true });
  writeFileSync(path.join(st, 'antigravity-oauth-token'), 't');
  const sid = winCurrentUserSid();
  const base = tmp();
  const squat = path.join(base, `vs-agy-private-${sid}`);
  mkdirSync(squat); // inherits tmp's DACL, like a dir another Temp writer made first
  assert.throws(() => winPrivateParent(base), /not owner-only/);
  assert.equal(makeAgyIsolatedHome({ realHome: real, tmpBase: base }), null);
  assert.deepEqual(readdirSync(squat), [], 'no scratch root in a parent that failed the check');
  // A good parent whose DACL later gains a second ACE (Everyone read): refused on the next poll.
  const base2 = tmp();
  const good = winPrivateParent(base2);
  execFileSync(path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'), [good, '/grant', '*S-1-1-0:(OI)(CI)R', '/Q'], { windowsHide: true, stdio: 'ignore' });
  assert.equal(makeAgyIsolatedHome({ realHome: real, tmpBase: base2 }), null);
  assert.deepEqual(readdirSync(good), []);
});

test('idea-1387: win32 parent failure (no verified owner-only parent) leaves no home and no token copy; the root is made inside the parent it returns', () => {
  const real = tmp();
  const st = path.join(real, '.gemini', 'antigravity-cli'); mkdirSync(st, { recursive: true });
  writeFileSync(path.join(st, 'antigravity-oauth-token'), 't');
  const base = tmp();
  assert.equal(makeAgyIsolatedHome({ realHome: real, tmpBase: base, platform: 'win32', privateParent: () => { throw new Error('not owner-only'); } }), null);
  assert.deepEqual(readdirSync(base), [], 'parent failure: nothing created');
  const base2 = tmp();
  const parent = path.join(base2, 'vs-agy-private-S-1-5-21-1-2-3-1001'); mkdirSync(parent);
  const seen = [];
  const iso = makeAgyIsolatedHome({ realHome: real, tmpBase: base2, platform: 'win32', privateParent: (b) => { seen.push(b); return parent; } });
  assert.deepEqual(seen, [base2], 'asked once per home, with the tmpBase');
  assert.equal(path.dirname(path.dirname(iso.home)), parent, 'root is a child of the verified parent');
  assert.equal(readFileSync(path.join(iso.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'), 't');
  iso.cleanup();
  assert.deepEqual(readdirSync(parent), [], 'cleanup removes the root, keeps the parent');
  // POSIX is unchanged: the parent hook is never asked, the root is a direct mkdtemp under tmpBase.
  const base3 = tmp();
  const posix = makeAgyIsolatedHome({ realHome: real, tmpBase: base3, platform: 'linux', privateParent: () => { throw new Error('must not be called'); } });
  assert.equal(path.dirname(path.dirname(posix.home)), base3);
  posix.cleanup();
});

test('idea-1387: user SIDs: local/domain S-1-5-... and Entra ID S-1-12-1-... pass; anything else fails closed', () => {
  for (const sid of ['S-1-5-21-1111111111-2222222222-3333333333-1001', 'S-1-12-1-1234567890-1234567890-1234567890-1234567890', 'S-1-5-18', 'S-1-12-1-1-2-3-4']) assert.equal(isWinUserSid(sid), true, sid);
  for (const sid of ['', 'S-1-5', 'S-1-5-', 'S-1-5--21', 'S-1-5-21-', 'S-1-12-1', 'S-1-12-2-1-2-3-4', 'S-1-12-1-1-2-3-4x', 'S-1-1-0', 'S-1-16-12288', 's-1-5-21-1', 'S-1-5-21-1 ', ' S-1-5-21-1',
    'S-1-5-21-1:(OI)(CI)F', 'S-1-5-21-12345678901', `S-1-5${'-1'.repeat(16)}`, 'S-1-5-21-1\nS-1-5-18', 'S-1-5-21-1"', null, 42]) assert.equal(isWinUserSid(sid), false, JSON.stringify(sid));
  assert.equal(parseWhoamiUserSid('"host\\user","S-1-5-21-1111111111-2222222222-3333333333-1001"\r\n'), 'S-1-5-21-1111111111-2222222222-3333333333-1001');
  assert.equal(parseWhoamiUserSid('"AzureAD\\user","S-1-12-1-1111111111-2222222222-3333333333-444444444"\r\n'), 'S-1-12-1-1111111111-2222222222-3333333333-444444444');
  for (const out of ['', 'ERROR: x', '"a","S-1-1-0"', '"a","S-1-5-21-1"\r\n"b","S-1-5-21-2"', '"a","S-1-5-21-1-"', '"a","S-1-12-1-x"', 'S-1-5-21-1', '"S-1-5-21-1"', '"a","S-1-5-21-1",""']) {
    assert.throws(() => parseWhoamiUserSid(out), /no SID/, JSON.stringify(out));
  }
  const run = (_f, args) => { assert.deepEqual(args, ['/user', '/fo', 'csv', '/nh']); return '"AzureAD\\u","S-1-12-1-1-2-3-4"\r\n'; };
  assert.equal(winCurrentUserSid({ run }), 'S-1-12-1-1-2-3-4');
});

test('idea-1387: winOwnerOnlySddlOk accepts only owner = user, protected DACL, one inheritable full-control ACE for that user', () => {
  const sid = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  const ok = `O:${sid}G:S-1-5-21-1111111111-2222222222-3333333333-513D:P(A;OICI;FA;;;${sid})`; // the Windows box, 11-30 (Get-Acl after the create)
  assert.equal(winOwnerOnlySddlOk(ok, sid), true);
  assert.equal(winOwnerOnlySddlOk(`O:${sid}G:DUD:PAI(A;OICI;FA;;;${sid})`, sid), true);
  const entra = 'S-1-12-1-1-2-3-4';
  assert.equal(winOwnerOnlySddlOk(`O:${entra}G:${entra}D:P(A;OICI;FA;;;${entra})`, entra), true);
  const bad = [
    `O:BAG:DUD:P(A;OICI;FA;;;${sid})`, // owned by Administrators (or anyone else): they can rewrite the DACL
    `O:S-1-5-21-9-9-9-1002G:DUD:P(A;OICI;FA;;;${sid})`, // squatter owns it
    `O:${sid}G:DUD:(A;OICI;FA;;;${sid})`, // not protected: inherits Temp's ACEs
    `O:${sid}G:DUD:AI(A;OICIID;FA;;;${sid})`,
    `O:${sid}G:DUD:P(A;OICI;FA;;;${sid})(A;OICI;0x1301bf;;;S-1-5-21-1-2-3-1005)`, // CodexSandboxUsers-style extra ACE
    `O:${sid}G:DUD:P(A;OICI;FA;;;${sid})(A;OICI;FR;;;WD)`,
    `O:${sid}G:DUD:P(A;OICI;FR;;;${sid})`, // not full control
    `O:${sid}G:DUD:P(A;CI;FA;;;${sid})`, // files would not inherit
    `O:${sid}G:DUD:P(D;OICI;FA;;;${sid})`,
    `O:${sid}G:DUD:P(A;OICI;FA;;;S-1-5-21-9-9-9-1002)`,
    `O:${sid}G:DUD:P`, // empty DACL
    `O:${sid}G:DUD:P(A;OICI;FA;;;${sid})S:AI`, // trailing SACL / junk
    `O:${sid}G:DUD:P(A;OICI;FA;;;${sid})\n(A;OICI;FA;;;WD)`,
    '', null,
  ];
  for (const b of bad) assert.equal(winOwnerOnlySddlOk(b, sid), false, String(b));
  assert.equal(winOwnerOnlySddlOk(ok, 'S-1-1-0'), false, 'only a user SID is ever accepted');
});

test('idea-1387: winPrivateParent passes dir and SID by env (never in the script), runs Windows PowerShell by absolute path, and throws on a bad SID, a non-owner-only SDDL or a failed run', () => {
  const base = tmp();
  const sid = 'S-1-5-21-1-2-3-1001';
  const dir = path.join(base, `vs-agy-private-${sid}`);
  const calls = [];
  const good = (file, args, opts) => { calls.push({ file, args, opts }); mkdirSync(dir, { recursive: true }); return `O:${sid}G:DUD:P(A;OICI;FA;;;${sid})`; };
  assert.equal(winPrivateParent(base, { sid, run: good }), dir);
  const c = calls[0];
  assert.match(c.file, /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
  assert.equal(c.args[c.args.length - 2], '-EncodedCommand');
  const script = Buffer.from(c.args.at(-1), 'base64').toString('utf16le');
  assert.ok(!script.includes(sid) && !script.includes(base), 'no input is spliced into the script');
  assert.match(script, /CreateDirectory\(\$p, \$sec\)/, 'created with its DACL in one call');
  assert.equal(c.opts.env.VS_AGY_PRIVATE_DIR, dir);
  assert.equal(c.opts.env.VS_AGY_PRIVATE_SID, sid);
  assert.throws(() => winPrivateParent(base, { sid: 'S-1-5-21-1:(OI)(CI)F', run: () => { throw new Error('must not run'); } }), /no valid user SID/);
  assert.throws(() => winPrivateParent(base, { sid, run: () => `O:BAG:DUD:P(A;OICI;FA;;;${sid})` }), /not owner-only/);
  assert.throws(() => winPrivateParent(base, { sid, run: () => { throw new Error('powershell failed'); } }), /powershell failed/);
  // A verified SDDL on a path that is not a plain directory (a link swapped in) still fails.
  const base2 = tmp();
  writeFileSync(path.join(base2, `vs-agy-private-${sid}`), '');
  assert.throws(() => winPrivateParent(base2, { sid, run: () => `O:${sid}G:DUD:P(A;OICI;FA;;;${sid})` }), /not a plain directory/);
  if (process.platform !== 'win32') {
    const base3 = tmp();
    symlinkSync(tmp(), path.join(base3, `vs-agy-private-${sid}`));
    assert.throws(() => winPrivateParent(base3, { sid, run: () => `O:${sid}G:DUD:P(A;OICI;FA;;;${sid})` }), /not a plain directory/);
  }
});
