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
    run('a-fallback', home, { provider: 'codex', team: 'alpha', route: 'stakes=normal tier=mid role=implement why=failover' });
    const f = usage(home).routing.failovers;
    assert.equal(f.length, 1);
    assert.equal(f[0].why, 'failover');
    assert.equal(f[0].from, 'antigravity-cli');
    assert.equal(f[0].to, 'codex');
    assert.equal(f[0].role, 'implement');
    assert.equal(f[0].agentId, 'a-fallback');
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

// usa-84 r1 M1: totals cover the whole 7d window, and rare soft/all-capped rows survive a flood of plain failovers.
test('failoverTotals counts the full 7d window; all-capped rows are kept past the newest-200 plain failovers; list and totals are 7d only', () => {
  const agents = [];
  for (let i = 0; i < 260; i++) agents.push({ agentId: `f${i}`, createdAt: NOW - 3600_000 - i * 1000, routeWhy: 'failover', provider: 'claude', family: undefined, routeRole: 'implement', lane: 'usage' });
  for (let i = 0; i < 3; i++) agents.push({ agentId: `c${i}`, createdAt: NOW - 5 * 86400_000 - i * 1000, routeWhy: 'all-capped', provider: 'claude', routeRole: 'review', lane: 'usage' });
  agents.push({ agentId: 'soft', createdAt: NOW - 4 * 86400_000, routeWhy: 'soft', provider: 'claude', routeRole: 'review', lane: 'usage' });
  agents.push({ agentId: 'old', createdAt: NOW - 20 * 86400_000, routeWhy: 'all-capped', provider: 'claude', routeRole: 'review', lane: 'usage' });
  const r = providerOverviewTestHooks.buildRoutingHealth({ agents, merged: [], now: NOW });
  assert.equal(r.failoverTotals.total7d, 264, 'not the list length');
  assert.deepEqual(r.failoverTotals.byWhy, { failover: 260, soft: 1, 'all-capped': 3 });
  assert.equal(r.failoverTotals.byMove.reduce((s, m) => s + m.n, 0), 264);
  assert.equal(r.failoverTotals.byMove[0].n, 260);
  assert.equal(r.failovers.filter((f) => f.why === 'failover').length, 200, 'plain failovers bounded');
  assert.equal(r.failovers.filter((f) => f.why === 'all-capped').length, 3, 'all-capped kept though older than the newest 200 failovers');
  assert.equal(r.failovers.filter((f) => f.why === 'soft').length, 1);
  assert.ok(!r.failovers.some((f) => f.agentId === 'old'), '7d only');
  assert.ok(r.failovers.every((f, i, a) => i === 0 || Date.parse(a[i - 1].at) >= Date.parse(f.at)), 'newest first');
});

// usa-84 r1 m2: the 7d matrix ignores older merges (and since/until); the plain matrix stays range-windowed.
test('reviewMatrix7d only counts units merged in the last 7 days', () => {
  const u = (sha, mergedAt, reviewerFamily = 'gemini-review') => ({ sha, mergedAt, implementerProvider: 'claude', implementerModel: 'claude-sonnet-5-5', reviewerFamily });
  const merged = [u('a', '2026-12-11T00:00:00Z'), u('b', '2026-11-01T00:00:00Z'), u('c', '2026-12-10T00:00:00Z', 'claude-review')];
  const r = providerOverviewTestHooks.buildRoutingHealth({ agents: [], merged, now: NOW });
  assert.deepEqual(r.reviewMatrix, { claude: { gemini: 2, claude: 1 } });
  assert.deepEqual(r.reviewMatrix7d, { claude: { gemini: 1, claude: 1 } });
  const ranged = providerOverviewTestHooks.buildRoutingHealth({ agents: [], merged, now: NOW, since: '2026-11-01', until: '2026-11-02' });
  assert.deepEqual(ranged.reviewMatrix, { claude: { gemini: 1 } });
  assert.deepEqual(ranged.reviewMatrix7d, { claude: { gemini: 1, claude: 1 } }, 'not range-windowed');
});

// usa-84 r2 M1: soft and all-capped have their own buckets, so >200 newer soft rows cannot push out older all-capped rows.
test('240 newer soft rows do not push out older all-capped rows', () => {
  const agents = [];
  for (let i = 0; i < 240; i++) agents.push({ agentId: `s${i}`, createdAt: NOW - 3600_000 - i * 1000, routeWhy: 'soft', provider: 'claude', routeRole: 'review', lane: 'usage' });
  for (let i = 0; i < 18; i++) agents.push({ agentId: `c${i}`, createdAt: NOW - 6 * 86400_000 - i * 1000, routeWhy: 'all-capped', provider: 'claude', routeRole: 'review', lane: 'usage' });
  const r = providerOverviewTestHooks.buildRoutingHealth({ agents, merged: [], now: NOW });
  assert.equal(r.failovers.filter((f) => f.why === 'all-capped').length, 18, 'every all-capped row kept');
  assert.equal(r.failovers.filter((f) => f.why === 'soft').length, 200, 'soft bounded to its own 200');
  assert.deepEqual(r.failoverTotals.byWhy, { failover: 0, soft: 240, 'all-capped': 18 });
});

test('usa-95 #5: a failover that lands on the chain head itself has from=null (no Gemini -> Gemini self-hop)', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    run('a-self', home, { provider: 'antigravity-cli', team: 'alpha', route: 'stakes=normal role=implement why=failover' });
    const f = usage(home).routing.failovers;
    assert.equal(f.length, 1);
    assert.equal(f[0].to, 'antigravity-cli');
    assert.equal(f[0].from, null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('idea-2743: shadow= on vs.route counts as a route-shadow mismatch (7d), baseline is 0', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    run('a-plain', home, { provider: 'claude', team: 'alpha', route: 'stakes=normal role=implement why=ladder' });
    assert.deepEqual(usage(home).routing.shadowMismatch, { count7d: 0, recent: [] });
    clearUsageCache();
    run('a-shadow', home, { provider: 'codex', team: 'alpha', route: 'stakes=normal model=m effort=- reason=legacy-name tier=mid role=implement shadow=provider:codex!=claude why=ladder', ts: '2026-12-12T11:00:00Z' });
    run('a-shadow-old', home, { provider: 'codex', team: 'alpha', route: 'stakes=normal reason=legacy-name shadow=model:a!=b why=ladder', ts: '2026-11-01T10:00:00Z' });
    const sm = usage(home).routing.shadowMismatch;
    assert.equal(sm.count7d, 1); // the 11-01 spawn is outside 7d
    assert.equal(sm.recent.length, 1);
    assert.equal(sm.recent[0].agentId, 'a-shadow');
    assert.equal(sm.recent[0].profile, 'Implement');
    assert.equal(sm.recent[0].shadow, 'provider:codex!=claude');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
