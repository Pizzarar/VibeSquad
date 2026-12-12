// usa-81: getUsage().routing = { roleProvider7d[], failovers[], reviewMatrix } (fixture homes only; no review CLI calls).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { clearUsageCache, getUsage, usageToMarkdown, providerOverviewTestHooks } from '../server/providers-catalog.mjs';
import './helpers/keep-alive.mjs';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const now = () => NOW;
const scratch = join(homedir(), '.cache', 'vs-test-tmp', 'usa-81');

function makeHome() {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'home-'));
  mkdirSync(join(dir, 'runner', 'agents'), { recursive: true });
  return dir;
}
const writeLog = (home, id, events) => writeFileSync(join(home, 'runner', 'agents', `${id}.jsonl`), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
const usage = (home, extra = {}) => getUsage({ home, now, git: () => '', usageReview: { suppressSchedule: true }, ...extra });
const run = (id, home, { provider, team, role = 'worker', route, ts = '2026-12-12T10:00:00Z', cost = 1 }) => writeLog(home, id, [
  { type: 'created', ts, provider, model: 'm', meta: { role, lane: 'usage', team, profile: 'Implement', labels: { 'vs.route': route } } },
  { type: 'turn_done', ts, costUsd: cost },
]);

function seed(home) {
  run('a-claude', home, { provider: 'claude', team: 'alpha', route: 'stakes=normal role=implement why=ladder' });
  run('a-gem', home, { provider: 'antigravity-cli', team: 'beta', route: 'stakes=normal role=implement why=failover', ts: '2026-12-10T10:00:00Z', cost: 3 });
  run('a-rev', home, { provider: 'antigravity-cli', team: 'alpha', route: 'stakes=normal role=review why=ladder', cost: 2 });
  run('a-old', home, { provider: 'claude', team: 'alpha', route: 'stakes=normal role=implement why=ladder', ts: '2026-11-01T10:00:00Z' });
}

test('failover spawn lands in failovers[] with from->to', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    seed(home);
    const f = usage(home).routing.failovers;
    assert.equal(f.length, 1);
    assert.equal(f[0].why, 'failover');
    assert.equal(f[0].from, 'claude');
    assert.equal(f[0].to, 'antigravity-cli');
    assert.equal(f[0].role, 'implement');
    assert.equal(f[0].agentId, 'a-gem');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('roleProvider7d buckets by role and provider, last 7 days only', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    seed(home);
    const g = usage(home).routing.roleProvider7d;
    const at = (role, provider) => g.find((x) => x.role === role && x.provider === provider);
    assert.equal(at('implement', 'claude').runs, 1); // the 11-01 run is outside 7d
    assert.equal(at('implement', 'antigravity-cli').runs, 1);
    assert.equal(at('implement', 'antigravity-cli').costUsd, 3);
    assert.equal(at('review', 'antigravity-cli').runs, 1);
    assert.equal(g.length, 3);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('squad filter narrows roleProvider7d and failovers', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    seed(home);
    const a = usage(home, { squad: 'alpha' }).routing;
    assert.equal(a.failovers.length, 0);
    assert.equal(a.roleProvider7d.length, 2);
    const b = usage(home, { squad: 'beta' }).routing;
    assert.equal(b.failovers.length, 1);
    assert.equal(b.roleProvider7d.length, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('reviewMatrix counts a claude-written unit reviewed by gemini once; no-review skipped; markdown lists routing', () => {
  const merged = [
    { sha: 's1', mergedAt: '2026-12-11T00:00:00Z', implementerProvider: 'claude', implementerModel: 'claude-sonnet-5-5', reviewerFamily: 'gemini-review' },
    { sha: 's1', mergedAt: '2026-12-11T00:00:00Z', implementerProvider: 'claude', implementerModel: 'claude-sonnet-5-5', reviewerFamily: 'gemini-review' },
    { sha: 's2', mergedAt: '2026-12-11T00:00:00Z', implementerProvider: 'claude', implementerModel: 'claude-sonnet-5-5', reviewerFamily: 'no-review' },
    { sha: 's3', mergedAt: '2026-12-11T00:00:00Z', implementerProvider: 'antigravity-cli', implementerModel: 'gemini-3-pro', reviewerFamily: 'claude-review' },
  ];
  const r = providerOverviewTestHooks.buildRoutingHealth({ agents: [], merged, now: NOW });
  assert.deepEqual(r.reviewMatrix, { claude: { gemini: 1 }, gemini: { claude: 1 } });
  const md = usageToMarkdown({ routing: { roleProvider7d: [], failovers: [{ at: '2026-12-10T10:00:00.000Z', lane: 'usage', role: 'implement', why: 'failover', from: 'claude', to: 'antigravity-cli' }], reviewMatrix: r.reviewMatrix } });
  assert.match(md, /## Routing health[\s\S]*claude -> antigravity-cli|claude: gemini 1/);
  assert.match(md, /failover: claude -> antigravity-cli/);
});
