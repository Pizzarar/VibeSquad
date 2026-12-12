// usa-80: getUsage().providers[] — one row per registry/custom provider with status, limits, agents, spend, reviews, failovers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { clearUsageCache, getUsage, usageToMarkdown, PROVIDER_IDS, registerCustomProvider, clearCustomProviders } from '../server/providers-catalog.mjs';
import './helpers/keep-alive.mjs';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const now = () => NOW;
const scratch = join(homedir(), '.cache', 'vs-test-tmp', 'usa-80');

function makeHome() {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'home-'));
  mkdirSync(join(dir, 'runner', 'agents'), { recursive: true });
  return dir;
}
const writeLog = (home, id, events) => writeFileSync(join(home, 'runner', 'agents', `${id}.jsonl`), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
const usage = (home, extra = {}) => getUsage({ home, now, git: () => '', usageReview: { suppressSchedule: true }, ...extra });
const row = (u, id) => u.providers.find((p) => p.id === id);

function seed(home) {
  writeLog(home, 'a-claude', [
    { type: 'created', ts: '2026-12-12T10:00:00Z', provider: 'claude', model: 'claude-sonnet-5-5', meta: { role: 'worker', lane: 'usage', team: 'alpha', profile: 'Implement', labels: { 'vs.route': 'stakes=normal model=claude-sonnet-5-5 role=implement why=ladder' } } },
    { type: 'turn_done', ts: '2026-12-12T10:05:00Z', costUsd: 2 },
  ]);
  writeLog(home, 'a-gem', [
    { type: 'created', ts: '2026-12-10T10:00:00Z', provider: 'antigravity-cli', model: 'gemini-3-pro', meta: { role: 'worker', lane: 'usage', team: 'beta', profile: 'Implement', labels: { 'vs.route': 'stakes=normal model=gemini-3-pro role=implement why=failover' } } },
    { type: 'turn_done', ts: '2026-12-10T10:05:00Z', costUsd: 3 },
  ]);
}

test('every registry provider gets a row; codex with no limit rows has limits []', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    seed(home);
    writeFileSync(join(home, 'runner', 'limits.jsonl'), JSON.stringify({ at: '2026-12-12T11:00:00Z', provider: 'claude', window: 'weekly', usedPct: 40, resetsAt: '2026-12-17T07:00:00Z' }) + '\n');
    const u = usage(home);
    for (const id of PROVIDER_IDS) assert.ok(row(u, id), `row for ${id}`);
    assert.deepEqual(row(u, 'codex').limits, []);
    assert.equal(row(u, 'claude').limits.length, 1);
    assert.equal(row(u, 'claude').limits[0].usedPct, 40);
    assert.equal(row(u, 'claude').status, 'ok');
    assert.equal(row(u, 'claude').spendTodayUsd, 2);
    assert.equal(row(u, 'claude').spend7dUsd, 2);
    assert.equal(row(u, 'antigravity-cli').spendTodayUsd, 0);
    assert.equal(row(u, 'antigravity-cli').spend7dUsd, 3);
    assert.equal(row(u, 'claude').label, 'Claude');
    // failover: landed on agy, the implement chain's first provider (claude) was skipped
    assert.equal(row(u, 'antigravity-cli').failovers.in, 1);
    assert.equal(row(u, 'claude').failovers.out, 1);
    assert.match(usageToMarkdown(u), /## Providers[\s\S]*Claude \(claude\)/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a custom provider from customProviders() gets a row', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    registerCustomProvider({ id: 'fake-acp', label: 'Fake ACP' });
    writeLog(home, 'a-fake', [
      { type: 'created', ts: '2026-12-12T10:00:00Z', provider: 'fake-acp', model: 'm', meta: { role: 'worker', lane: 'usage', profile: 'Implement' } },
      { type: 'turn_done', ts: '2026-12-12T10:05:00Z', costUsd: 1.25 },
    ]);
    const r = row(usage(home), 'fake-acp');
    assert.ok(r);
    assert.equal(r.label, 'Fake ACP');
    assert.equal(r.custom, true);
    assert.equal(r.spendTodayUsd, 1.25);
  } finally { clearCustomProviders(); rmSync(home, { recursive: true, force: true }); }
});

test('disabled provider is off; capped provider is capped', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    writeFileSync(join(home, 'profiles.json'), JSON.stringify({ providers: { disabled: ['opencode'] } }));
    writeFileSync(join(home, 'capped-providers.json'), JSON.stringify({ capped: { 'antigravity-cli': { reason: 'manual cap', updatedAt: '2026-12-12T09:00:00Z' } } }));
    const u = usage(home);
    assert.equal(row(u, 'opencode').status, 'off');
    assert.equal(row(u, 'antigravity-cli').status, 'capped');
    assert.equal(row(u, 'codex').status, 'ok');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('squad filter narrows live agents and spend', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    seed(home);
    const all = usage(home);
    const alpha = usage(home, { squad: 'alpha' });
    assert.equal(row(all, 'antigravity-cli').spend7dUsd, 3);
    assert.equal(row(alpha, 'antigravity-cli').spend7dUsd, 0);
    assert.equal(row(alpha, 'claude').spend7dUsd, 2);
    assert.equal(row(alpha, 'antigravity-cli').failovers.in, 0);
    assert.equal(row(all, 'claude').agents.live, 1);
    assert.equal(row(all, 'claude').agents.byRole.worker, 1);
    assert.equal(row(alpha, 'antigravity-cli').agents.live, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
