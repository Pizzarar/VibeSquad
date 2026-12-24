// usa-80: getUsage().providers[] — one row per registry/custom provider with status, limits, agents, spend, reviews, failovers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { clearUsageCache, getUsage, getUsageLimits, handleProvidersApi, usageStats, usageToMarkdown, PROVIDER_IDS, registerCustomProvider, clearCustomProviders, providerOverviewTestHooks } from '../server/providers-catalog.mjs';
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
    // The run landed on the current Implement head. Avoid counting an outgoing self-hop.
    assert.equal(row(u, 'antigravity-cli').failovers.in, 1);
    assert.equal(row(u, 'antigravity-cli').failovers.out, 0);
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

test('usage-limits: the same limits, credits and status as the full answer, with no agent log read', async () => {
  clearUsageCache();
  const home = makeHome();
  try {
    seed(home);
    writeFileSync(join(home, 'runner', 'limits.jsonl'), JSON.stringify({ at: '2026-12-12T11:00:00Z', provider: 'claude', window: 'weekly', usedPct: 40, resetsAt: '2026-12-14T00:00:00Z' }) + '\n');
    writeFileSync(join(home, 'capped-providers.json'), JSON.stringify({ capped: { 'antigravity-cli': { reason: 'manual cap', updatedAt: '2026-12-12T09:00:00Z' } } }));
    const before = usageStats().readBytes;
    const quick = getUsageLimits({ home, now });
    assert.equal(usageStats().readBytes, before, 'no log bytes read');
    assert.equal(quick.costsPending, true);
    assert.equal(row(quick, 'claude').limits[0].usedPct, 40);
    assert.equal(row(quick, 'antigravity-cli').status, 'capped');
    const pick = ({ providers, creditThresholdUsd }) => ({ creditThresholdUsd, rows: providers.map(({ id, label, status, statusDetail, limits, credits, subCaps }) => ({ id, label, status, statusDetail, limits, credits, subCaps })) });
    assert.deepEqual(pick(quick), pick(usage(home)));

    const call = async (method) => { let out; await handleProvidersApi({ method, url: '/__vibesquad/providers/usage-limits' }, {}, { home, sendJson: (_r, code, data) => { out = { code, data }; } }); return out; };
    assert.equal((await call('GET')).data.providers.length, quick.providers.length);
    assert.equal((await call('POST')).code, 405);
    const empty = makeHome();
    try { assert.ok(getUsageLimits({ home: empty, now }).providers.every((p) => p.limits.length === 0)); } finally { rmSync(empty, { recursive: true, force: true }); }
  } finally { rmSync(home, { recursive: true, force: true }); }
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

const hookRows = (extra = {}) => {
  const home = makeHome();
  try {
    return providerOverviewTestHooks.buildProviderOverview({ agents: [], rows: [], providerFamilies: new Map(), merged: [], readyTime: null, limits: [], credits: [], home, now: NOW, probed: new Map(), ...extra });
  } finally { rmSync(home, { recursive: true, force: true }); }
};
const hrow = (rows, id) => rows.find((p) => p.id === id);
const lim = (provider, window, usedPct, extra = {}) => ({ provider, window, usedPct, resetsAt: new Date(NOW + 3600_000).toISOString(), checkedAt: new Date(NOW - 600_000).toISOString(), ...extra });

test('agy claude/gpt pool at 100% does not cap the Gemini row, and is labelled in markdown', () => {
  clearUsageCache();
  const rows = hookRows({ limits: [lim('antigravity-cli', '5h', 30), lim('antigravity-cli/claude-gpt', '5h', 100)] });
  const g = hrow(rows, 'antigravity-cli');
  assert.equal(g.status, 'ok');
  assert.equal(g.limits.length, 2);
  assert.equal(g.limits.find((l) => l.pool).pool, 'claude-gpt');
  assert.match(usageToMarkdown({ providers: rows, byProvider: [], totals: {} }), /claude-gpt 5h 100%/);
});

test('deepseek credits join the opencode row', () => {
  const rows = hookRows({ credits: [{ provider: 'deepseek', balance: 4.2, currency: 'USD', checkedAt: null, status: 'ok' }] });
  assert.equal(hrow(rows, 'opencode').credits.length, 1);
});

test('failover out: family=claude blames agy, tier=cheap blames the ranked cheap head, role default otherwise', () => {
  const mk = (id, provider, extra) => ({ agentId: id, provider, role: 'worker', ended: true, lastTs: NOW, createdAt: NOW - 3600_000, routeWhy: 'failover', routeRole: 'implement', ...extra });
  const rows = hookRows({ agents: [
    mk('a1', 'claude', { family: 'claude' }), // agy-claude skipped
    mk('a2', 'opencode', { routeTier: 'cheap' }), // skipped Gemini
    mk('a3', 'antigravity-cli', {}), // same runner as the default, no outgoing self-hop
  ] });
  assert.equal(hrow(rows, 'claude').failovers.in, 1);
  assert.equal(hrow(rows, 'opencode').failovers.in, 1);
  assert.equal(hrow(rows, 'antigravity-cli').failovers.in, 1);
  assert.equal(hrow(rows, 'antigravity-cli').failovers.out, 2);
  assert.equal(hrow(rows, 'codex').failovers.out, 0);
  assert.equal(hrow(rows, 'opencode').failovers.out, 0);
});

test('route tier= is parsed into the agent row', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    writeLog(home, 'a-tier', [
      { type: 'created', ts: '2026-12-12T10:00:00Z', provider: 'claude', model: 'm', meta: { role: 'worker', lane: 'usage', profile: 'Implement', labels: { 'vs.route': 'stakes=mechanical tier=cheap role=implement why=failover' } } },
      { type: 'turn_done', ts: '2026-12-12T10:05:00Z', costUsd: 1 },
    ]);
    const u = usage(home);
    assert.equal(u.routing.failovers[0].from, 'antigravity-cli');
    assert.equal(row(u, 'antigravity-cli').failovers.out, 1);
    assert.equal(row(u, 'claude').failovers.in, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('stale: flat 5h bound for 5h rows, window length for a weekly row with resetsAt ahead', () => {
  const old = new Date(NOW - 20 * 3600_000).toISOString();
  const rows = hookRows({ limits: [
    lim('claude', 'weekly', 40, { checkedAt: old, resetsAt: new Date(NOW + 3 * 86400_000).toISOString() }),
    lim('antigravity-cli', '5h', 40, { checkedAt: old }),
  ] });
  assert.equal(hrow(rows, 'claude').status, 'ok');
  assert.equal(hrow(rows, 'antigravity-cli').status, 'stale');
});

test('not installed, $/unit, first-try, reviews given/received', () => {
  const probed = new Map([['codex', { available: false, error: 'codex not found' }]]);
  const providerFamilies = new Map([['claude', [{ units: 2, implementerCostUsd: 6, costUnits: 2, firstTryPassCount: 1, firstTryKnown: 2 }]]]);
  const merged = [{ mergedAt: '2026-12-11T00:00:00Z', reviewerFamily: 'gemini-review', implementerProvider: 'claude' }, { mergedAt: '2026-12-11T00:00:00Z', reviewerFamily: 'no-review', implementerProvider: 'claude' }];
  const rows = hookRows({ probed, providerFamilies, merged });
  assert.equal(hrow(rows, 'codex').status, 'not installed');
  assert.equal(hrow(rows, 'claude').costPerUnit, 3);
  assert.equal(hrow(rows, 'claude').firstTryPassRate, 0.5);
  assert.equal(hrow(rows, 'claude').reviews.received, 1);
  assert.equal(hrow(rows, 'antigravity-cli').reviews.given, 1);
});

test('usa-83 r1: spendByDay is the last 7 days oldest first, zero days kept, split per provider, squad filter respected', () => {
  clearUsageCache();
  const home = makeHome();
  try {
    seed(home); // claude $2 on 12-12 (alpha), antigravity-cli $3 on 12-10 (beta)
    const u = usage(home);
    const c = row(u, 'claude').spendByDay;
    assert.equal(c.length, 7);
    assert.deepEqual(c.map((d) => d.day), ['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12']);
    assert.deepEqual(c.map((d) => d.costUsd), [0, 0, 0, 0, 0, 0, 2]);
    assert.deepEqual(row(u, 'antigravity-cli').spendByDay.map((d) => d.costUsd), [0, 0, 0, 0, 3, 0, 0]);
    assert.equal(row(u, 'codex').spendByDay.reduce((a, d) => a + d.costUsd, 0), 0);
    const alpha = usage(home, { squad: 'alpha' });
    assert.equal(row(alpha, 'antigravity-cli').spendByDay.reduce((a, d) => a + d.costUsd, 0), 0, 'beta spend filtered out');
    assert.equal(row(alpha, 'claude').spendByDay.at(-1).costUsd, 2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('usa-86: a capped OpenCode row names the capped DeepSeek credit as the cause; plain caps keep their reason', () => {
  const home = makeHome();
  try {
    writeFileSync(join(home, 'capped-providers.json'), JSON.stringify({ capped: { opencode: { reason: 'cli cap', updatedAt: '2026-12-12T09:00:00Z' } } }));
    const hook = (credits) => providerOverviewTestHooks.buildProviderOverview({ agents: [], rows: [], providerFamilies: new Map(), merged: [], readyTime: null, limits: [], credits, home, now: NOW, probed: new Map(), }).find((p) => p.id === 'opencode');
    const withCredit = hook([{ provider: 'deepseek', balance: -0.06, currency: 'USD', checkedAt: null, status: 'ok', capped: true }]);
    assert.equal(withCredit.status, 'capped');
    assert.equal(withCredit.statusDetail, 'cli cap · DeepSeek credit −$0.06');
    assert.equal(hook([{ provider: 'deepseek', balance: 4.2, currency: 'USD', checkedAt: null, status: 'ok' }]).statusDetail, 'cli cap', 'a healthy credit is not blamed');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('usa-87 f1: an opencode-qwen / opencode-llama pool cap is listed as the opencode row\'s subCaps and never sets its status', () => {
  const home = makeHome();
  try {
    writeFileSync(join(home, 'capped-providers.json'), JSON.stringify({ capped: { 'opencode-qwen': { reason: 'plan cap', updatedAt: '2026-12-12T09:00:00Z' }, 'opencode-llama': { reason: 'rate limit', updatedAt: '2026-12-12T09:00:00Z' } } }));
    const oc = providerOverviewTestHooks.buildProviderOverview({ agents: [], rows: [], providerFamilies: new Map(), merged: [], readyTime: null, limits: [], credits: [], home, now: NOW, probed: new Map() }).find((p) => p.id === 'opencode');
    assert.equal(oc.status, 'ok');
    assert.deepEqual(oc.subCaps.map((c) => [c.sub, c.reason]).sort(), [['llama', 'rate limit'], ['qwen', 'plan cap']]);
    const none = providerOverviewTestHooks.buildProviderOverview({ agents: [], rows: [], providerFamilies: new Map(), merged: [], readyTime: null, limits: [], credits: [], home: makeHome(), now: NOW, probed: new Map() }).find((p) => p.id === 'opencode');
    assert.deepEqual(none.subCaps, [], 'no cap, no sub-line data');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('usa-88: a plain `vs cap add qwen` / llama key (stored as typed) lands in the opencode row\'s subCaps, once, without capping the row', () => {
  const home = makeHome();
  try {
    writeFileSync(join(home, 'capped-providers.json'), JSON.stringify({ capped: { qwen: { reason: 'plan cap', updatedAt: '2026-12-12T09:00:00Z' }, llama: 'rate limit', 'opencode-llama': { reason: 'rate limit', updatedAt: '2026-12-12T09:00:00Z' } } }));
    const rows = providerOverviewTestHooks.buildProviderOverview({ agents: [], rows: [], providerFamilies: new Map(), merged: [], readyTime: null, limits: [], credits: [], home, now: NOW, probed: new Map() });
    const oc = rows.find((p) => p.id === 'opencode');
    assert.equal(oc.status, 'ok');
    assert.deepEqual(oc.subCaps.map((c) => [c.sub, c.reason]).sort(), [['llama', 'rate limit'], ['qwen', 'plan cap']], 'qwen and llama once each, even with both spellings of llama');
    assert.ok(rows.filter((p) => p.id !== 'opencode').every((p) => p.subCaps.length === 0));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('usa-95 #4: a stale 100% row (no resetsAt, read >5h ago) reads stale, not capped forever', () => {
  const old = new Date(NOW - 6 * 3600_000).toISOString();
  const rows = hookRows({ limits: [lim('antigravity-cli', '5h', 100, { checkedAt: old, resetsAt: null })] });
  assert.equal(hrow(rows, 'antigravity-cli').status, 'stale');
  // a fresh 100% row still caps; a stale 100% next to a fresh 40% reads ok
  assert.equal(hookRows({ limits: [lim('antigravity-cli', '5h', 100)] }).find((p) => p.id === 'antigravity-cli').status, 'capped');
  const mixed = hookRows({ limits: [lim('claude', '5h', 100, { checkedAt: old, resetsAt: null }), lim('claude', 'weekly', 40, { resetsAt: new Date(NOW + 3 * 86400_000).toISOString() })] });
  assert.equal(hrow(mixed, 'claude').status, 'ok');
});
