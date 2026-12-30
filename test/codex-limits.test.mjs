import './helpers/clean-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as limits from '../runner/limits.mjs';
import { Runner } from '../runner/runner.mjs';

const fixture = readFileSync(new URL('./fixtures/limits/codex-rollout.jsonl', import.meta.url), 'utf8');
const sampleAt = Date.parse(JSON.parse(fixture).timestamp);
const minute = 60_000;
const weekly = { window: 'weekly', usedPct: 8, resetsAt: '2026-12-19T17:42:24.000Z' };

function setup(t, homeName = 'override') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vs-codex-limits-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { CODEX_HOME: path.join(root, homeName) };
  const day = path.join(env.CODEX_HOME, 'sessions', '2026', '12', '13');
  function rollout(name, content, mtime = sampleAt) {
    mkdirSync(day, { recursive: true });
    const file = path.join(day, `rollout-${name}.jsonl`);
    writeFileSync(file, content);
    utimesSync(file, mtime / 1000, mtime / 1000);
  }
  return { root, env, rollout };
}

function event({ timestamp, ...rateLimits } = {}) {
  const row = JSON.parse(fixture);
  row.timestamp = timestamp ?? row.timestamp;
  Object.assign(row.payload.rate_limits, rateLimits);
  return JSON.stringify(row) + '\n';
}

test('reads the real rollout shape using the default Codex home and skips a torn tail', async (t) => {
  const { root, rollout } = setup(t, '.codex');
  rollout('session', fixture + '{"unfinished":');
  const result = await limits.readCodexRolloutUsage({
    env: {}, realHome: root, now: sampleAt,
  });
  assert.deepEqual(result, { plan_type: 'prolite', windows: [weekly] });
});

test('falls back from a newer rollout without Codex samples and skips other limit IDs', async (t) => {
  const { env, rollout } = setup(t);
  rollout('older-name', fixture + event({ limit_id: 'other', plan_type: 'wrong' }));
  rollout('newer-name', event({ limit_id: 'other' }), sampleAt + minute);
  assert.deepEqual(await limits.readCodexRolloutUsage({ env, now: sampleAt + minute }), {
    plan_type: 'prolite', windows: [weekly],
  });
});

test('maps both slots by duration and keeps the most recent Codex event in a rollout', async (t) => {
  const { env, rollout } = setup(t);
  rollout('two-slots', fixture + event({
    primary: { used_percent: 17.5, window_minutes: 90, resets_at: 1797702144 },
    secondary: { used_percent: 29, window_minutes: 300, resets_at: 1797702144 },
  }));
  const { windows } = await limits.readCodexRolloutUsage({ env, now: sampleAt });
  assert.deepEqual(windows, [
    { ...weekly, window: '90m', usedPct: 17.5 },
    { ...weekly, window: '5h', usedPct: 29 },
  ]);
});

test('ages out each slot using the event timestamp even when the file was touched recently', async (t) => {
  const { env, rollout } = setup(t);
  const now = sampleAt + 301 * minute;
  rollout('per-window', event({ secondary: { used_percent: 29, window_minutes: 300, resets_at: 1797702144 } }), now);
  assert.deepEqual(await limits.readCodexRolloutUsage({ env, now }), {
    plan_type: 'prolite', windows: [weekly],
  });
  assert.equal(await limits.readCodexRolloutUsage({ env, now: sampleAt + 10081 * minute }), null);
});

test('missing session directory yields no sample', async (t) => {
  const { env } = setup(t);
  assert.equal(await limits.readCodexRolloutUsage({ env, now: sampleAt }), null);
});

test('idea-4041: Codex keeps an unset reset and discards a malformed window', async (t) => {
  const { env, rollout } = setup(t);
  rollout('session', event({
    primary: { used_percent: 1, window_minutes: 10080 },
    secondary: { used_percent: 1, window_minutes: 300, resets_at: 'not-a-date' },
  }));
  const { windows } = await limits.readCodexRolloutUsage({ env, now: sampleAt });
  assert.deepEqual(windows, [{ window: 'weekly', usedPct: 1, resetsAt: null }]);
});

test('poller writes only quota rows and plan state, coalesces reads, and throttles across restart', async (t) => {
  const { root, env, rollout } = setup(t);
  rollout('session', fixture);
  const file = path.join(root, 'limits.jsonl');
  let now = sampleAt;
  const setupPoll = () => limits.createCodexUsagePoller({ limitStore: new limits.LimitStore(file), env, now: () => now });
  const poll = setupPoll();
  await Promise.all([poll(), poll()]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    at: new Date(now).toISOString(), provider: 'codex', ...weekly, source: 'provider', agentId: null,
  });
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'codex-usage.json'), 'utf8')), {
    plan_type: 'prolite', checkedAt: new Date(now).toISOString(),
  });
  poll.shutdown();
  const restarted = setupPoll();
  rollout('updated', event({ primary: { used_percent: 9, window_minutes: 10080, resets_at: 1797702144 } }), sampleAt + minute);
  now += 29 * minute;
  await restarted();
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);
  now += minute;
  await restarted();
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).usedPct), [8, 9]);
  restarted.shutdown();
});

test('a Codex turn end publishes a new rollout even shortly after the periodic check', async (t) => {
  const { root, env, rollout } = setup(t);
  let emit;
  const adapter = { start(opts) { emit = opts.emit; return { send() {}, cancel() {}, kill() {} }; } };
  const runner = new Runner({
    dir: path.join(root, 'agents'),
    adapters: { codex: adapter },
    codexUsage: { env, now: () => sampleAt },
  });
  t.after(() => runner.shutdown());
  await runner._pollCodex();
  runner.create({ provider: 'codex', cwd: root });
  rollout('new-turn', fixture);
  emit('turn_done', {});
  await runner._pollCodex();
  assert.equal(JSON.parse(readFileSync(path.join(root, 'limits.jsonl'), 'utf8')).window, 'weekly');
});
