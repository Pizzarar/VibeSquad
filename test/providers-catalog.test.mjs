import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { COMMS_PROMPT_VERSION } from '../scripts/comms-labeler.mjs';
import './setup/hermetic.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTONOMY_UNITS_PER_TOUCH_NOTE,
  buildCatalog, buildLedgerSnapshot, buildUsageReviewPrompt, clearProbeCache, clearUsageCache, DEFAULT_USAGE_REVIEW_PROMPT, formatMergedCount, getModels, getProviders, getUsage, getUsageAsync, getUsageExport, handleProvidersApi, intervalMs,
  loadRunnerSettings, loadUsageReviewPrompt, parseLoggedStakes, LOOP_TURN_THRESHOLD, matchedCohorts, normalizeRunnerSettings, oneShotReviewRun, parseReviewBullets, probeProviders, probeStats, PROVIDER_IDS,
  readBootSizes, foldBootSizes, readMergedUnits, readRouteChangedAt, readRouteChangedAtForRepo, readUsageLedger, readUsageLogSignals, readUsageReviews, resetUsageReviewPromptWarnForTest, resolveUsageReviewPromptPath,
  ROUTE_BACKOFF_MS, ROUTING_FILES, runUsageReview, saveRunnerSettings, syncUsageLedger, USAGE_REVIEW_PROMPT_REL_PATH, usageStats, usageToMarkdown, warmRouteChangedAt, withPoolAgents,
} from '../server/providers-catalog.mjs';
import { saveUserSettings, loadUserSettings, saveRemoteAccess } from '../server/user-settings.mjs';
import { appendVsLogEntry } from '../server/brainstorm.mjs';
import { addInboxCards, readInboxCards, triageInboxCards } from '../server/inbox.mjs';
import './helpers/keep-alive.mjs';

const tmpDirs = [];
// resolveNpx (runner/adapters/acp.mjs) looks for npm's npx-cli.js beside process.execPath and is not injectable, so on a host where npm
// sits beside node (every Windows install) the codex probe finds a real npx. Point execPath at a dir with no npm for the probe: test-only.
const withoutNpxBesideNode = async (fn) => {
  const real = process.execPath;
  process.execPath = path.join(os.tmpdir(), 'vs-no-npm', 'node');
  try { return await fn(); } finally { process.execPath = real; }
};
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-catalog-')); tmpDirs.push(d); return d; };
// Every test calls tmp() (often several times); these throwaway fixture dirs had no teardown and leaked. Sweep them once at exit.
after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {} } });
// Declares a temp dir as "the real ~/.vibesquad" (VS_TEST_REAL_HOME) so forbidden-home guards are exercised without touching the developer's actual home.
function withFakeRealHome(fn) {
  const fakeReal = tmp();
  const prev = process.env.VS_TEST_REAL_HOME;
  process.env.VS_TEST_REAL_HOME = fakeReal;
  try { return fn(fakeReal); } finally { prev === undefined ? delete process.env.VS_TEST_REAL_HOME : (process.env.VS_TEST_REAL_HOME = prev); }
}
const okExec = (file, args, o, cb) => cb(null, `${path.basename(file)} 1.2.3\n`);
const resolveImpl = (cmd) => {
  if (cmd === 'opencode') throw new Error('nope');
  return { file: `/bin/${cmd}`, args: [] };
};
const noGit = () => '';
const probeOpts = { execImpl: okExec, resolveImpl, git: noGit };

test('catalog shape matches the daemon payloads the dropdowns consume', async () => {
  const home = tmp();
  clearProbeCache();
  const { providers } = await getProviders({ home, ...probeOpts });
  const ids = providers.map((p) => p.provider).sort();
  assert.deepEqual(ids, ['antigravity-cli', 'claude', 'codex', 'grok', 'opencode']);
  const claude = providers.find((p) => p.provider === 'claude');
  assert.equal(claude.available, true);
  assert.equal(claude.version, 'claude 1.2.3');
  assert.equal(providers.find((p) => p.provider === 'opencode').available, false);
  assert.match(providers.find((p) => p.provider === 'opencode').error, /not found/);
  const { models } = await getModels('claude', { home, ...probeOpts });
  assert.ok(models.every((m) => typeof m.id === 'string' && typeof m.label === 'string'));
  assert.ok(models.some((m) => m.id === 'claude-opus-5-5'));
  assert.ok(buildCatalog({ home }).claude.modes.some((m) => m.id === 'auto'));
  const agy = await getModels('agy', { home, ...probeOpts });
  assert.ok(agy.models.some((m) => m.id === 'gemini-4-neon'), 'profile models are folded in, alias resolves');
});

test('probe results are cached until refresh or TTL', async () => {
  clearProbeCache();
  const before = probeStats().runs;
  await probeProviders({ now: 1000, ...probeOpts });
  await probeProviders({ now: 2000, ...probeOpts });
  assert.equal(probeStats().runs - before, PROVIDER_IDS.length, 'second call hits the cache');
  await probeProviders({ now: 3000, refresh: true, ...probeOpts });
  assert.equal(probeStats().runs - before, 2 * PROVIDER_IDS.length);
  await probeProviders({ now: 3000 + 11 * 60_000, ...probeOpts });
  assert.equal(probeStats().runs - before, 3 * PROVIDER_IDS.length, 'expired entries reprobe');
});

test('settings merge-save keeps other keys and normalises', () => {
  const home = tmp();
  const file = path.join(home, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ userName: 'Zed', custom: { keep: 1 }, runner: { other: true, providers: { claude: { models: ['a'] } } } }));
  const saved = saveRunnerSettings({ providers: { claude: { enabled: false, models: ['a'] }, agy: { models: ['m1', 'm1', ' m2 '], defaultModel: 'm2' } } }, home);
  assert.deepEqual(saved.providers.claude, { enabled: false, models: ['a'] });
  assert.deepEqual(saved.providers['antigravity-cli'], { models: ['m1', 'm2'], defaultModel: 'm2' });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.userName, 'Zed');
  assert.deepEqual(raw.custom, { keep: 1 });
  assert.equal(raw.runner.other, true);
  assert.deepEqual(loadRunnerSettings(home), saved);
  assert.equal(saveRunnerSettings({ providers: { claude: null } }, home).providers.claude, undefined);
  saveUserSettings({ userName: 'Y' }, home);
  assert.ok(loadUserSettings(home).runner);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).runner.providers['antigravity-cli'].defaultModel, 'm2');
});

test('settings drive the catalog (extra models, disabled provider)', () => {
  const home = tmp();
  saveRunnerSettings({ providers: { codex: { models: ['gpt-x'], enabled: false } } }, home);
  const c = buildCatalog({ home, probes: [{ provider: 'codex', available: true }] });
  assert.ok(c.codex.models.some((m) => m.id === 'gpt-x'));
  assert.equal(c.codex.available, false);
});

const ev = (o) => JSON.stringify(o) + '\n';
test('usage rollup by provider/model/lane/day, incremental and lazy', () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d1 = Date.UTC(2026, 10, 1, 12), d2 = Date.UTC(2026, 10, 2, 12);
  const a = path.join(dir, 'rn-a.jsonl');
  fs.writeFileSync(a,
    ev({ seq: 0, ts: d1, type: 'created', provider: 'claude', model: 'm-1', meta: { lane: 'x' } }) +
    ev({ seq: 1, ts: d1, type: 'turn_done', costUsd: 1 }) +
    ev({ seq: 2, ts: d2, type: 'turn_done', costUsd: 1.5 }));
  fs.writeFileSync(path.join(dir, 'rn-b.jsonl'),
    ev({ seq: 0, ts: d1, type: 'created', provider: 'codex', model: 'g', meta: { lane: 'y' } }) +
    ev({ seq: 1, ts: d1, type: 'turn_done' }) + 'not json\n');
  clearUsageCache();
  let u = getUsage({ home, git: noGit });
  assert.equal(u.files, 2);
  assert.equal(u.totals.turns, 3);
  assert.ok(Math.abs(u.totals.costUsd - 1.5) < 1e-9, 'cumulative cost counted as deltas');
  assert.equal(u.byProvider.find((r) => r.provider === 'claude').turns, 2);
  assert.equal(u.byDay.length, 2);
  assert.equal(u.byLane.find((r) => r.lane === 'x').costUsd, 1.5);
  assert.equal(getUsage({ home, since: '2026-11-02', git: noGit }).totals.turns, 1);
  const read = usageStats().readBytes;
  getUsage({ home, git: noGit });
  assert.equal(usageStats().readBytes, read, 'unchanged files are not re-read');
  const size = fs.statSync(a).size;
  fs.appendFileSync(a, ev({ seq: 3, ts: d2, type: 'turn_done', costUsd: 2 }) + '{"seq":4,"ts":');
  u = getUsage({ home, git: noGit });
  assert.equal(u.totals.turns, 4);
  assert.ok(Math.abs(u.totals.costUsd - 2) < 1e-9);
  assert.ok(usageStats().readBytes - read <= fs.statSync(a).size - size, 'only the tail was read');
  fs.appendFileSync(a, `${d2},"type":"turn_done","costUsd":2.25}\n`);
  assert.equal(getUsage({ home, git: noGit }).totals.turns, 5);
  fs.rmSync(a);
  assert.equal(getUsage({ home, git: noGit }).files, 1);
  assert.equal(getUsage({ home: tmp(), git: noGit }).totals.turns, 0);
});

test('HTTP handler routes', async () => {
  const home = tmp();
  const call = async (method, url, body) => {
    let out;
    await handleProvidersApi({ method, url }, {}, {
      home, ...probeOpts,
      readBody: async () => body,
      sendJson: (_r, code, data) => { out = { code, data }; },
    });
    return out;
  };
  assert.equal((await call('GET', '/__vibesquad/providers')).code, 200);
  assert.ok((await call('GET', '/__vibesquad/providers/modes?provider=claude')).data.modes.length > 0);
  assert.equal((await call('GET', '/__vibesquad/providers/usage')).data.totals.turns, 0);
  const saved = await call('POST', '/__vibesquad/providers/settings', { runner: { providers: { opencode: { models: ['z'] } } } });
  assert.deepEqual(saved.data.runner.providers.opencode.models, ['z']);
  assert.equal((await call('GET', '/__vibesquad/providers/nope')).code, 404);
  assert.equal((await call('DELETE', '/__vibesquad/providers')).code, 405);
});

test('settings save: atomic, no temp leftovers, refuses to clobber unparseable settings.json', () => {
  const home = tmp();
  const file = path.join(home, 'settings.json');
  saveRunnerSettings({ providers: { claude: { models: ['a'] } } }, home);
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.endsWith('.tmp')), []);
  const bad = '{"userName": "Zed", "custom": {';
  fs.writeFileSync(file, bad);
  assert.throws(() => saveRunnerSettings({ providers: { claude: { models: ['b'] } } }, home), /refusing to save/);
  assert.throws(() => saveUserSettings({ userName: 'Q' }, home), /refusing to save/);
  assert.throws(() => saveRemoteAccess(true, home), /refusing to save/);
  assert.equal(fs.readFileSync(file, 'utf8'), bad, 'unparseable file left untouched');
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.endsWith('.tmp')), []);
});

test('settings save: clearing a field clears it (replace per provider)', () => {
  const home = tmp();
  saveRunnerSettings({ providers: { claude: { enabled: false, models: ['a', 'b'], modes: ['m'], defaultModel: 'a', defaultMode: 'm' } } }, home);
  let s = saveRunnerSettings({ providers: { claude: { enabled: false, models: [], modes: [], defaultModel: '  ', defaultMode: '' } } }, home);
  assert.deepEqual(s.providers.claude, { enabled: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).runner.providers.claude, { enabled: false });
  saveRunnerSettings({ providers: { codex: { models: ['x'] }, claude: { models: ['q'] } } }, home);
  s = saveRunnerSettings({ providers: { claude: { models: [] } } }, home);
  assert.equal(s.providers.claude, undefined, 'fully emptied provider is removed');
  assert.deepEqual(s.providers.codex, { models: ['x'] }, 'providers absent from the patch are untouched');
});

test('usage rollup: invalid ts skips the event but offsets advance; lane from meta patch; tokens from usage events', () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d1 = Date.UTC(2026, 10, 1, 12);
  const a = path.join(dir, 'rn-a.jsonl');
  const body =
    ev({ seq: 0, ts: d1, type: 'created', provider: 'claude', model: 'm-1', meta: {} }) +
    ev({ seq: 1, ts: d1, type: 'meta', patch: { lane: 'lane-a' } }) +
    ev({ seq: 2, ts: 'garbage', type: 'turn_done', costUsd: 1 }) +
    ev({ seq: 3, ts: 1e20, type: 'usage', inputTokens: 5, outputTokens: 1 }) +
    ev({ seq: 4, ts: d1, type: 'usage', inputTokens: 100, outputTokens: 20 }) +
    ev({ seq: 5, ts: d1, type: 'usage', contextTokens: 999, contextMax: 1000 }) +
    ev({ seq: 6, ts: d1, type: 'turn_done', costUsd: 3 });
  fs.writeFileSync(a, body);
  clearUsageCache();
  let u = getUsage({ home, git: noGit });
  assert.equal(u.totals.turns, 1, 'bad-ts turn skipped, good one counted');
  assert.equal(u.byLane.find((r) => r.lane === 'lane-a').turns, 1);
  assert.equal(u.totals.inputTokens, 100);
  assert.equal(u.totals.outputTokens, 20);
  assert.ok(Math.abs(u.totals.costUsd - 2) < 1e-9, 'cost delta from the skipped turn is not double counted');
  const read = usageStats().readBytes;
  getUsage({ home, git: noGit });
  assert.equal(usageStats().readBytes, read, 'offset advanced past the bad line; nothing re-read');
  fs.appendFileSync(a, ev({ seq: 7, ts: d1, type: 'meta', patch: { labels: { lane: 'lane-b' } } }) + ev({ seq: 8, ts: d1, type: 'turn_done', costUsd: 4 }));
  u = getUsage({ home, git: noGit });
  assert.equal(u.totals.turns, 2);
  assert.equal(u.byLane.find((r) => r.lane === 'lane-b').turns, 1);
});

test('isGatedRead gates providers ?refresh=1 for non-owners', async () => {
  const { isGatedRead } = await import('../server/vibesquad-api.mjs');
  assert.equal(isGatedRead('/__vibesquad/providers', '/__vibesquad/providers?refresh=1'), true);
  assert.equal(isGatedRead('/__vibesquad/providers/models', '/__vibesquad/providers/models?provider=claude&refresh=1'), true);
  assert.equal(isGatedRead('/__vibesquad/providers', '/__vibesquad/providers'), false);
});

test('writeSettingsAtomic: unique tmp per call, retries EPERM/EACCES/EBUSY, cleans tmp on final failure', async () => {
  const { writeSettingsAtomic } = await import('../server/user-settings.mjs');
  const home = tmp();
  const file = path.join(home, 'settings.json');
  const seen = [];
  const spy = (a, b) => { seen.push(a); fs.renameSync(a, b); };
  writeSettingsAtomic(file, { n: 1 }, { renameImpl: spy });
  writeSettingsAtomic(file, { n: 2 }, { renameImpl: spy });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1], 'tmp names differ even within the same millisecond');
  // transient EPERM then success
  let calls = 0;
  const naps = [];
  const flaky = (a, b) => { if (++calls < 3) throw Object.assign(new Error('busy'), { code: calls === 1 ? 'EPERM' : 'EBUSY' }); fs.renameSync(a, b); };
  writeSettingsAtomic(file, { n: 3 }, { renameImpl: flaky, sleepImpl: (ms) => naps.push(ms) });
  assert.equal(calls, 3);
  assert.equal(naps.length, 2);
  assert.ok(naps[1] > naps[0], 'backoff grows');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 3);
  // persistent failure: gives up, no tmp left, original intact
  const always = () => { throw Object.assign(new Error('locked'), { code: 'EACCES' }); };
  assert.throws(() => writeSettingsAtomic(file, { n: 4 }, { renameImpl: always, sleepImpl: () => {}, retries: 2 }), /locked/);
  assert.deepEqual(fs.readdirSync(home), ['settings.json']);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 3);
  // non-retryable code throws immediately
  let n2 = 0;
  assert.throws(() => writeSettingsAtomic(file, {}, { renameImpl: () => { n2++; throw Object.assign(new Error('x'), { code: 'ENOENT' }); }, sleepImpl: () => {} }));
  assert.equal(n2, 1);
});

test('settings: non-object JSON counts as unreadable; saves merge into the raw object', () => {
  const home = tmp();
  const file = path.join(home, 'settings.json');
  for (const body of ['[]', 'null', '123', '"s"']) {
    fs.writeFileSync(file, body);
    assert.ok(loadUserSettings(home).parseError, `${body} reports parseError`);
    assert.throws(() => saveUserSettings({ userName: 'Q' }, home), (e) => e.code === 'SETTINGS_UNREADABLE');
    assert.throws(() => saveRemoteAccess(true, home), /refusing to save/);
    assert.equal(fs.readFileSync(file, 'utf8'), body, 'file untouched');
  }
  fs.writeFileSync(file, JSON.stringify({ custom: { keep: 1 }, runner: { providers: { claude: { models: ['a'] } } }, remote: { enabled: true, extra: 1 }, pushEvents: { finished: false } }));
  const saved = saveUserSettings({ userName: 'Zed', lanEnabled: true }, home);
  assert.equal(saved.userName, 'Zed');
  assert.equal(saved.custom, undefined, 'unknown keys are not exposed in the returned view');
  let raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(raw.custom, { keep: 1 });
  assert.deepEqual(raw.runner.providers.claude.models, ['a']);
  assert.deepEqual(raw.remote, { enabled: true, extra: 1 });
  assert.deepEqual(raw.pushEvents, { finished: false });
  saveRemoteAccess(false, home);
  raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(raw.custom, { keep: 1 });
  assert.equal(raw.userName, 'Zed');
  assert.deepEqual(raw.remote, { enabled: false });
});

// ---------------------------------------------------------------- usage dashboard API (usa-2)
const fixtureAgents = (home) => {
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d = Date.UTC(2026, 10, 3, 12);
  const mk = (id, meta, evs) => fs.writeFileSync(path.join(dir, `${id}.jsonl`),
    ev({ seq: 0, ts: d, type: 'created', provider: 'claude', model: 'm', meta }) + evs.map((e, i) => ev({ seq: i + 1, ts: d, ...e })).join(''));
  const turn = (cost) => [{ type: 'usage', inputTokens: 900, outputTokens: 100 }, { type: 'turn_done', costUsd: cost }];
  mk('rn-bs1', { lane: 'usage', role: 'brainstorm' }, turn(1));
  mk('rn-ld1', { lane: 'usage', role: 'lead' }, turn(1));
  mk('rn-ld2', { lane: 'usage', role: 'lead', labels: { 'vs.handoff-from': 'rn-ld1' } }, turn(2));
  mk('rn-w1', { lane: 'usage', role: 'worker' }, [...turn(1), ...turn(2), { type: 'output', text: 'PASS: done' }]);
  const loopy = [];
  for (let i = 0; i < LOOP_TURN_THRESHOLD + 1; i++) loopy.push({ type: 'turn_done' });
  mk('rn-w2', { lane: 'other', role: 'worker', title: 'spinner' }, loopy);
  // role arriving later via meta patch
  mk('rn-w3', { lane: 'other' }, [{ type: 'meta', patch: { role: 'worker' } }, ...turn(1)]);
};
const gitCalls = [];
const L = (sha, parents, ct, subject) => [sha, parents, ct, subject].join('\x1f');
const fakeGit = (args) => {
  gitCalls.push(args);
  if (args[0] === 'rev-parse') return 'm2\n';
  if (args[0] === 'log') {
    return [
      L('m2', 'm1 b2', '1793000100', "Merge branch 'unit-x'"),
      L('b2', 'm1', '1793000090', 'feat: y (@oth) review r1 - a'),
      L('m1', 'a1 b1', '1793000000', "Merge branch 'unit-usage-api' (@usa)"),
      L('b1', 'b1b', '1793000050', 'fix(x): review r1 - first'),
      L('b1b', 'a1', '1793000040', 'fix(x): review r2 - more'),
      L('a1', 'root', '1793000010', 'mainline work'),
      L('root', '', '1793000000', 'init'),
    ].join('\n');
  }
  return '';
};

test('usage: per lane/role stats, coordination split, restarts, loop flag', () => {
  const home = tmp();
  fixtureAgents(home);
  clearUsageCache();
  const u = getUsage({ home, git: fakeGit, laneCodes: { usa: 'usage', oth: 'other' } });
  const lane = (id) => u.lanes.find((l) => l.lane === id);
  assert.equal(lane('usage').agents, 4);
  assert.equal(lane('usage').restarts, 1, 'second lead = one restart');
  assert.equal(lane('usage').handoffs, 1);
  assert.equal(lane('usage').turns, 5);
  assert.equal(lane('usage').byRole.worker.turns, 2);
  assert.equal(lane('usage').byRole.worker.avgTokensPerTurn, 1000);
  assert.equal(lane('usage').coordinationTokens, 3000);
  assert.equal(lane('usage').executionTokens, 2000);
  assert.equal(lane('usage').coordinationShare, 0.6);
  assert.deepEqual(u.byRole.map((r) => r.role), ['brainstorm', 'lead', 'worker']);
  assert.equal(u.byRole.find((r) => r.role === 'worker').turns, 2 + 41 + 1, 'late meta role counts for later events');
  assert.equal(u.coordination.coordinationTokens, 3000);
  assert.equal(u.loops.threshold, LOOP_TURN_THRESHOLD);
  assert.deepEqual(u.loops.flagged.map((l) => [l.agentId, l.turns, l.title]), [['rn-w2', 41, 'spinner']]);
  assert.ok(u.totals.turns > 0 && Array.isArray(u.rows), 'old fields intact');
});

test('usage: merged units, review rounds, cost per merged unit', () => {
  const home = tmp();
  fixtureAgents(home);
  clearUsageCache();
  const u = getUsage({ home, git: fakeGit, laneCodes: { usa: 'usage', oth: 'other' } });
  assert.equal(u.merged.units.length, 2, 'only merge commits become units');
  const m1 = u.merged.units.find((m) => m.sha === 'm1');
  assert.deepEqual([m1.unit, m1.lane, m1.reviewRounds], ['unit-usage-api', 'usage', 2]);
  const m2 = u.merged.units.find((m) => m.sha === 'm2');
  assert.deepEqual([m2.lane, m2.reviewRounds], ['other', 1], 'lane from a branch commit tag when the merge has none');
  const pl = u.merged.perLane.find((l) => l.lane === 'usage');
  assert.equal(pl.mergedUnits, 1);
  assert.ok(Math.abs(pl.costPerMergedUnit - 6) < 1e-9);
  assert.equal(getUsage({ home, git: () => { throw new Error('no git'); } }).merged.units.length, 0);
  const calls = gitCalls.length;
  getUsage({ home, git: fakeGit, laneCodes: { usa: 'usage' } });
  assert.equal(gitCalls.length, calls + 1, 'same HEAD: only rev-parse, merged units come from the cache');
  assert.ok(
    gitCalls.every((c) => c[0] === 'rev-parse' || c[0] === 'log')
      && gitCalls.filter((c) => c[0] === 'log' && !c.includes('--format=%cI')).length === 2
      && gitCalls.filter((c) => c[0] === 'log' && c.includes('--format=%cI')).length === ROUTING_FILES.length,
    'two bounded merged-unit git logs (commits + numstat) + HEAD-cached routing-file logs, no per-merge spawns',
  );
});

test('usage: limits from limits.jsonl with burn rate and ETA', () => {
  const home = tmp();
  assert.deepEqual(getUsage({ home, git: () => '' }).limits, [], 'missing file -> empty');
  const dir = path.join(home, 'runner');
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.UTC(2026, 10, 6, 10);
  const reset = new Date(t0 + 5 * 3600_000).toISOString();
  const line = (o) => JSON.stringify({ provider: 'antigravity-cli', window: '5h', source: 'provider', agentId: 'rn-1', resetsAt: reset, ...o }) + '\n';
  fs.writeFileSync(path.join(dir, 'limits.jsonl'),
    line({ at: t0 - 4 * 3600_000, usedPct: 90, resetsAt: new Date(t0 - 3600_000).toISOString() }) + // previous window
    line({ at: new Date(t0).toISOString(), usedPct: 20 }) +
    'garbage\n' +
    line({ at: new Date(t0 + 3600_000).toISOString(), usedPct: 30 }) +
    JSON.stringify({ at: t0 + 3600_000, provider: 'claude', window: 'weekly', usedPct: 50, resetsAt: reset, source: 'estimate' }) + '\n' +
    JSON.stringify({ at: t0 + 7200_000, provider: 'claude', window: 'weekly', usedPct: 51, resetsAt: reset, source: 'estimate' }) + '\n');
  const lim = getUsage({ home, git: () => '', now: () => t0 + 3 * 3600_000 }).limits;
  const g = lim.find((l) => l.provider === 'antigravity-cli');
  assert.equal(g.usedPct, 30);
  assert.equal(g.burnPctPerHour, 10);
  assert.equal(g.etaToCap, null, '7h to cap lands after the reset at +5h');
  const c = lim.find((l) => l.provider === 'claude');
  assert.equal(c.source, 'estimate');
  assert.equal(c.burnPctPerHour, 1);
  assert.equal(c.etaToCap, null);
  // faster burn -> ETA before reset
  fs.appendFileSync(path.join(dir, 'limits.jsonl'), line({ at: t0 + 2 * 3600_000, usedPct: 70 }));
  const g2 = getUsage({ home, git: () => '', now: () => t0 + 3 * 3600_000 }).limits.find((l) => l.provider === 'antigravity-cli');
  assert.equal(g2.burnPctPerHour, 25);
  assert.equal(g2.etaToCap, new Date(t0 + 2 * 3600_000 + 1.2 * 3600_000).toISOString());
});

test('usage: PASS only counts at the start of a line of the agent message, not in an echoed prompt', () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d = Date.UTC(2026, 10, 3, 12);
  const mk = (id, evs) => fs.writeFileSync(path.join(dir, `${id}.jsonl`),
    ev({ seq: 0, ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'l', role: 'worker' } }) + evs.map((e, i) => ev({ seq: i + 1, ts: d, ...e })).join(''));
  const turns = Array.from({ length: LOOP_TURN_THRESHOLD + 1 }, () => ({ type: 'turn_done' }));
  mk('rn-echo', [{ type: 'input', text: 'report PASS when done' }, { type: 'output', text: 'echo: report PASS when done, ok' }, ...turns]);
  mk('rn-pass', [{ type: 'output', text: 'work...\nVerdict: PASS\n' }, ...turns]);
  mk('rn-split', [{ type: 'output', text: 'done\nPA' }, { type: 'output', text: 'SS - all green' }, ...turns]);
  clearUsageCache();
  const u = getUsage({ home, git: noGit });
  assert.deepEqual(u.loops.flagged.map((l) => l.agentId), ['rn-echo']);
});

test('usage: rows[].agents counts distinct agents even when the role changes mid-day', () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d = Date.UTC(2026, 10, 3, 12);
  fs.writeFileSync(path.join(dir, 'rn-r.jsonl'),
    ev({ seq: 0, ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'l', role: 'worker' } }) +
    ev({ seq: 1, ts: d, type: 'turn_done' }) +
    ev({ seq: 2, ts: d, type: 'meta', patch: { role: 'lead' } }) +
    ev({ seq: 3, ts: d, type: 'turn_done' }));
  clearUsageCache();
  const u = getUsage({ home, git: noGit });
  assert.equal(u.rows.length, 1);
  assert.equal(u.rows[0].agents, 1);
  assert.equal(u.rows[0].turns, 2);
});

test('usage: limits treat a usedPct drop as a window reset, tolerate null resetsAt, never go negative', () => {
  const home = tmp();
  const dir = path.join(home, 'runner');
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.UTC(2026, 10, 6, 10);
  const l = (min, used, extra = {}) => JSON.stringify({ at: t0 + min * 60_000, provider: 'p', window: 'weekly', usedPct: used, resetsAt: null, source: 'estimate', ...extra }) + '\n';
  fs.writeFileSync(path.join(dir, 'limits.jsonl'), l(0, 80) + l(30, 95) + l(60, 2) + l(90, 4));
  let p = getUsage({ home, git: noGit }).limits[0];
  assert.equal(p.resetsAt, null);
  assert.equal(p.burnPctPerHour, 4, 'only samples after the drop: 2% -> 4% over 30 min');
  assert.equal(p.etaToCap, new Date(t0 + 90 * 60_000 + 24 * 3600_000).toISOString());
  fs.writeFileSync(path.join(dir, 'limits.jsonl'), l(0, 50) + l(30, 40, { source: 'estimate' }));
  p = getUsage({ home, git: noGit }).limits[0];
  assert.equal(p.burnPctPerHour, 0);
  assert.equal(p.etaToCap, null);
});

// ---------------------------------------------------------------- usage dashboard API v2 (usa-5)
const sec = (ms) => String(Math.round(ms / 1000));
const v2Dir = (home) => { const d = path.join(home, 'runner', 'agents'); fs.mkdirSync(d, { recursive: true }); return d; };
const writeAgent = (home, id, evs) => fs.writeFileSync(path.join(v2Dir(home), `${id}.jsonl`), evs.map((e, i) => ev({ seq: i, ...e })).join(''));
// usa-29: byProfile rows are keyed Model x Stakes x JobKind (legacy profile names are gone), so the old fixtures resolve a
// legacy profile name to the (provider, jobKind) it implies.
const legacyKind = (name) => (/review/i.test(name) ? 'reviewer' : /^Lead/i.test(name) ? 'lead' : /^Buddy/i.test(name) ? 'brainstorm' : 'implementer');
const legacyProvider = (name) => (/gemini/i.test(name) ? 'antigravity-cli' : /dsp/i.test(name) ? 'opencode' : 'claude');
const byProfileOf = (u, profile) => u.byProfile.find((p) => p.jobKind === legacyKind(profile) && p.provider === legacyProvider(profile)) ?? u.byProfile.find((p) => p.jobKind === legacyKind(profile));

test('usage v2: byProfile compares Implement - Sonnet vs a Gemini implementer via cwd-basename attribution', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-sonnet', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-sonnet', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'usage', inputTokens: 500, outputTokens: 100 },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 0.5 },
  ]);
  writeAgent(home, 'rn-gemini', [
    { ts: T0 + 5000, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: '/worktrees/unit-gemini', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Gemini' } },
    { ts: T0 + 6000, type: 'usage', inputTokens: 900, outputTokens: 200 },
    { ts: T0 + 6000, type: 'turn_done', costUsd: 1.5 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm2\n';
    if (args[0] === 'log') return [
      L('m2', 'm1 b2', sec(T0 + 100000), "Merge branch 'unit-gemini' (@usa)"),
      L('b2', 'm1', sec(T0 + 90000), 'feat: gemini (@usa) review r1'),
      L('m1', 'a1 b1', sec(T0 + 50000), "Merge branch 'unit-sonnet' (@usa)"),
      L('b1', 'a1', sec(T0 + 40000), 'feat: sonnet (@usa) review r2'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const sonnet = byProfileOf(u, 'Implement - Sonnet');
  const gemini = byProfileOf(u, 'Implement - Gemini');
  assert.ok(sonnet && gemini, 'both profiles present');
  assert.equal(sonnet.provider, 'claude');
  assert.equal(sonnet.role, 'worker');
  assert.equal(sonnet.runs, 1);
  assert.equal(sonnet.turns, 1);
  assert.equal(sonnet.mergedUnits, 1);
  assert.equal(sonnet.reviewRounds, 2, 'reviewRounds from side commits');
  assert.equal(gemini.provider, 'antigravity-cli');
  assert.equal(gemini.mergedUnits, 1);
  assert.ok(Math.abs(sonnet.costPerMergedUnit - 0.5) < 1e-9);
  assert.ok(Math.abs(gemini.costPerMergedUnit - 1.5) < 1e-9);
  const su = u.merged.units.find((x) => x.unit === 'unit-sonnet');
  assert.equal(su.implementerAgentId, 'rn-sonnet');
  assert.equal(su.implementerProfile, 'Implement - Sonnet');
  assert.equal(su.unitCycleMs, 50000, 'worker createdAt -> mergedAt');
  // usa-12: implementer success = first-try review PASS (reviewRounds <= 1); passRate stays for back-compat
  assert.equal(sonnet.successRate, 0, 'sonnet needed 2 review rounds');
  assert.equal(sonnet.successBasis, 'implementer-first-try-pass');
  assert.equal(gemini.successRate, 1, 'gemini passed on round 1');
  assert.equal(gemini.successBasis, 'implementer-first-try-pass');
  assert.equal(typeof sonnet.passRate, 'number');
  const workerRole = u.byRole.find((r) => r.role === 'worker');
  assert.equal(workerRole.successRate, 0.5);
  assert.equal(workerRole.successBasis, 'implementer-first-try-pass');
});

test('usage v2: idea-300 byProfile reviewer attribution + costPerRun/tokensPerRun on every row', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-sonnet', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-sonnet', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'usage', inputTokens: 500, outputTokens: 100 },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 0.5 },
  ]);
  writeAgent(home, 'rn-rev', [
    { ts: T0 + 2000, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: '/worktrees/unit-sonnet', meta: { lane: 'usage', role: 'worker', profile: 'Review - Gemini' } },
    { ts: T0 + 2500, type: 'usage', inputTokens: 300, outputTokens: 50 },
    { ts: T0 + 2500, type: 'turn_done', costUsd: 0.3 },
    { ts: T0 + 2600, type: 'output', text: 'PASS 0/0/0\n' },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm1\n';
    if (args[0] === 'log') return [
      L('m1', 'a1 b1', sec(T0 + 50000), "Merge branch 'unit-sonnet' (@usa)"),
      L('b1', 'a1', sec(T0 + 40000), 'feat: sonnet (@usa) review r2'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const sonnet = byProfileOf(u, 'Implement - Sonnet');
  const rev = byProfileOf(u, 'Review - Gemini');
  assert.ok(sonnet && rev, 'implementer and reviewer rows present');
  // costPerRun + tokensPerRun on every row
  assert.equal(sonnet.runs, 1);
  assert.ok(Math.abs(sonnet.costPerRun - 0.5) < 1e-9);
  assert.equal(sonnet.tokensPerRun, 600);
  assert.ok(Math.abs(rev.costPerRun - 0.3) < 1e-9);
  assert.equal(rev.tokensPerRun, 350);
  // reviewer rows carry reviewed-unit attribution (idea-300)
  assert.equal(rev.jobKind, 'reviewer');
  assert.equal(rev.reviewedUnits, 1);
  assert.equal(rev.mergedUnits, 1, "the reviewer's mergedUnits = reviewed (merged) units");
  assert.equal(rev.avgReviewRounds, 2, 'review rounds from the merge commit subject');
  assert.equal(rev.reviewRounds, 2, 'M2: reviewer row reviewRounds matches the reviewed units (not 0)');
  assert.ok(Math.abs(rev.costPerMergedUnit - 0.3) < 1e-9, 'reviewer cost per reviewed unit');
  assert.equal(rev.fixAfterMergeRate, 0);
  assert.equal(rev.fixAfterMergeCount, 0, 'M2: reviewer row fixAfterMergeCount consistent with the 0 rate');
  // implementer rows keep implementer attribution; reviewedUnits stays 0
  assert.equal(sonnet.reviewedUnits, 0);
  assert.equal(sonnet.mergedUnits, 1);
  // the merged unit records the attributed reviewer
  assert.equal(u.merged.units[0].reviewerAgentId, 'rn-rev');
});

test('usage v2: idea-300 M2 — reviewer row reviewRounds/fixAfterMergeCount stay consistent with the averages (fix-after-merge included)', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 9, 12);
  writeAgent(home, 'rn-impl', [
    { ts: T0 - 1000, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-a', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 - 500, type: 'turn_done', costUsd: 0.5 },
  ]);
  writeAgent(home, 'rn-rev-a', [
    { ts: T0 + 1000, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: '/worktrees/unit-a', meta: { lane: 'usage', role: 'worker', profile: 'Review - Gemini' } },
    { ts: T0 + 1500, type: 'turn_done', costUsd: 0.3 },
  ]);
  writeAgent(home, 'rn-rev-fix', [
    { ts: T0 + 2000, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: '/worktrees/fix-x', meta: { lane: 'usage', role: 'worker', profile: 'Review - Gemini' } },
    { ts: T0 + 2500, type: 'turn_done', costUsd: 0.2 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm2\n';
    if (args[0] === 'log') return [
      L('m2', 'm1 b2', sec(T0 + 60000), "Merge branch 'fix-x' (@usa)"),
      L('b2', 'm1', sec(T0 + 59000), 'fix: x (@usa)'),
      L('m1', 'a1 b1', sec(T0 + 50000), "Merge branch 'unit-a' (@usa)"),
      L('b1', 'a1', sec(T0 + 49000), 'feat: a (@usa) review r2'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const rev = byProfileOf(u, 'Review - Gemini');
  assert.ok(rev, 'reviewer row present');
  assert.equal(rev.jobKind, 'reviewer');
  assert.equal(rev.reviewedUnits, 2, 'unit-a and fix-x both attributed to the reviewer');
  assert.equal(rev.mergedUnits, 2);
  assert.equal(rev.reviewRounds, 2, 'M2: reviewRounds = reviewedReviewRounds (2 from unit-a + 0 from fix-x), not 0');
  assert.equal(rev.avgReviewRounds, 1);
  assert.equal(rev.fixAfterMergeCount, 1, 'M2: fixAfterMergeCount = reviewedFixAfterMergeCount (1), not 0');
  assert.equal(rev.fixAfterMergeRate, 0.5);
});

test('usa-12: lead, Buddy and reviewer without adjudicated FAILs report no signal', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  const mk = (id, role, profile, lines) => writeAgent(home, id, [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/w/' + id, meta: { lane: 'usage', role, profile } },
    { ts: T0 + 1000, type: 'usage', inputTokens: 10, outputTokens: 5 },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 0.1 },
    ...lines,
  ]);
  mk('rn-lead', 'lead', 'Lead - Claude', []);
  mk('rn-buddy', 'brainstorm', 'Buddy', []);
  mk('rn-impl', 'worker', 'Implement - Sonnet', []);
  mk('rn-rev', 'worker', 'Review - Gemini', [{ ts: T0 + 2000, type: 'output', text: 'PASS 0/0/0\n' }]);
  const u = getUsage({ home, git: noGit });
  for (const profile of ['Lead - Claude', 'Buddy']) {
    const p = byProfileOf(u, profile);
    assert.equal(p.successRate, null, profile);
    assert.equal(p.successBasis, 'no-signal', profile);
  }
  assert.deepEqual([byProfileOf(u, 'Implement - Sonnet').successRate, byProfileOf(u, 'Implement - Sonnet').successBasis], [null, 'no-signal']);
  const reviewer = byProfileOf(u, 'Review - Gemini');
  assert.deepEqual([reviewer.successRate, reviewer.successBasis, reviewer.passShare], [null, 'no-signal', 1]);
  assert.equal(u.byRole.find((r) => r.role === 'lead').successBasis, 'no-signal');
});

test('idea-4306/4328: reviewer FAIL precision uses the first changed tip and an independent exact-tip PASS', async () => {
  const home = tmp();
  const T0 = Date.UTC(2026, 11, 20, 12);
  const sha = (n) => (256 + n).toString(16).padEnd(40, '0');
  const results = new Map([
    [sha(20), [sha(10), 'server/cited.mjs']],
    [sha(21), [sha(11), 'server/other.mjs']],
    [sha(22), [sha(11), 'server/cited.mjs']],
    [sha(23), [sha(13), 'server/cited.mjs']],
    [sha(24), [sha(24), 'server/cited.mjs']],
    [sha(25), [sha(17), 'server/other.mjs']],
    [sha(26), [sha(18), null]],
  ]);
  const git = (args) => {
    if (args[0] === 'merge-base') return results.get(args[2])?.[0] ?? '';
    if (args[0] === 'diff') {
      const file = results.get(args.at(-2))?.[1];
      return file == null ? null : file + '\0';
    }
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      const prefix = args[2].split('^')[0];
      return Array.from({ length: 30 }, (_, n) => sha(n)).find((h) => h.startsWith(prefix)) ?? '';
    }
    return '';
  };
  const record = (branch, tip, verdict, order, { provider = 'codex', cite = true, reviewedTip = sha(tip), id = branch + order, boundaries = false } = {}) => {
    const ts = T0 + order * 1000;
    const verdictLine = `${verdict} ${verdict === 'PASS' ? '0/0/0' : '1/0/0'} ${reviewedTip}`;
    const finding = 'H1 [finding](server/cited.mjs:10)';
    writeAgent(home, id, [
      { ts, type: 'created', provider, model: provider === 'codex' ? 'gpt-6.2-sol' : 'claude-opus-5-5', meta: {
        lane: 'usage', role: 'worker', profile: 'Review', stakes: 'tierA-security', labels: { 'vs.review-branch': branch },
      } },
      ...(boundaries ? [
        { ts: ts + 30, type: 'output', text: 'I’ll check the diff.' },
        { ts: ts + 40, type: 'tool', phase: 'call' },
        { ts: ts + 50, type: 'tool', phase: 'update' },
        // Adjacent output deltas still form one line.
        { ts: ts + 90, type: 'output', text: verdictLine.slice(0, -4) },
        { ts: ts + 100, type: 'output', text: verdictLine.slice(-4) },
        { ts: ts + 120, type: 'thought' },
      ] : [{ ts: ts + 100, type: 'output', text: verdictLine + '\n' }]),
      ...(verdict === 'FAIL' && cite ? [
        { ts: ts + 150, type: 'output', text: finding + (boundaries ? '' : '\n') },
        ...(boundaries ? [
          { ts: ts + 160, type: 'tool', phase: 'call' },
          { ts: ts + 170, type: 'output', text: 'The following line is separate.' },
        ] : []),
      ] : []),
      { ts: ts + 200, type: 'turn_done' },
    ]);
  };
  record('confirmed', 10, 'FAIL', 1, { boundaries: true });
  record('confirmed', 20, 'PASS', 3, { provider: 'claude' });
  record('confirmed', 10, 'PASS', 4, { provider: 'claude' });
  record('uncited-change', 11, 'FAIL', 1);
  record('uncited-change', 21, 'PASS', 2, { provider: 'claude' });
  record('uncited-change', 22, 'PASS', 3, { provider: 'claude' });
  record('uncited-change', 11, 'PASS', 4, { provider: 'claude' });
  record('false', 12, 'FAIL', 1);
  record('false', 12, 'PASS', 2, { provider: 'claude', reviewedTip: sha(12).slice(0, 9), boundaries: true });
  record('false', 22, 'PASS', 3, { provider: 'claude' });
  record('no-citation', 13, 'FAIL', 1, { cite: false });
  record('no-citation', 23, 'PASS', 3, { provider: 'claude' });
  record('rewrite', 14, 'FAIL', 1);
  record('rewrite', 24, 'PASS', 3, { provider: 'claude' });
  record('no-independent-pass', 15, 'FAIL', 1);
  record('no-independent-pass', 15, 'PASS', 2);
  record('other-branch', 15, 'PASS', 3, { provider: 'claude' });
  record('early-or-tied-pass', 16, 'PASS', 1, { provider: 'claude' });
  record('early-or-tied-pass', 16, 'PASS', 2, { provider: 'claude', id: 'tie' });
  record('early-or-tied-pass', 16, 'FAIL', 2);
  record('no-immediate-pass', 17, 'FAIL', 1);
  record('no-immediate-pass', 25, 'FAIL', 2, { provider: 'claude' });
  record('no-immediate-pass', 25, 'PASS', 3, { provider: 'claude' });
  record('missing-diff', 18, 'FAIL', 1);
  record('missing-diff', 26, 'PASS', 2, { provider: 'claude' });
  const prompts = [];
  const run = async ({ prompt }) => { prompts.push(prompt); return { ok: true, text: 'review', ms: 1 }; };
  const day = '2026-12-20';
  const u = getUsage({ home, git, since: day, until: day, usageReview: { runOpus: run, runGemini: run, now: () => T0 + 60_000 } });
  const p = u.byProfile.find((row) => row.model === 'gpt-6.2-sol');
  assert.deepEqual([p.failsConfirmed, p.failsFalse, p.failsUnknown], [1, 2, 6]);
  assert.deepEqual([p.successRate, p.successBasis, p.passShare], [0.333, 'reviewer-fail-precision', 0.1]);
  assert.equal(u.byRole.find((r) => r.role === 'worker').successRate, 0.333);
  const prompt = buildUsageReviewPrompt(u, { home });
  const precisionLine = /FAIL precision 0\.333 \(n = 3, 1 confirmed, 2 false\)\. Unknown FAILs = 6/;
  assert.match(prompt, precisionLine);
  assert.match(prompt, /Never rank reviewers on FAIL precision alone/);
  assert.match(prompt, /Writers may edit cited files even when a finding was unwarranted/);
  assert.match(usageToMarkdown(u), precisionLine);
  await new Promise((resolve) => setImmediate(resolve));
  const [saved] = readUsageReviews(home);
  assert.equal(saved.trigger, 'scheduled');
  assert.deepEqual(saved.reviewerInputs.scope, { squad: null, since: day, until: day });
  const row = saved.reviewerInputs.rows.find((r) => r.model === p.model);
  assert.deepEqual([row.confirmed, row.false, row.unknown, row.n, row.precision], [1, 2, 6, 3, 0.333]);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], prompts[1]);
  assert.match(prompts[0], precisionLine);
});

test('idea-4337: exact Review stamps recover missing ancestry only with independent path evidence', () => {
  const before = 'a'.repeat(40);
  const after = 'b'.repeat(40);
  const other = 'c'.repeat(40);
  const repo = tmp();
  const foreignRepo = tmp();
  for (const dir of [repo, foreignRepo]) execFileSync('git', ['init', '-q', dir]);
  const baseTime = Date.UTC(2026, 11, 20);
  const stamp = (base, tip) => ({
    'vs.review-base': base, 'vs.review-tip': tip, 'vs.review-branch': 'unit-usage', 'vs.review-writers': 'claude',
  });
  const cases = [
    { name: 'confirmed', paths: 'cited.js\0', expected: [1, 0, 0] },
    { name: 'protected stamp with request stripped at dispatch', labels: { reviewRange: undefined }, attestedBase: before, expected: [1, 0, 0] },
    { name: 'false with full disjoint diff', paths: 'other.js\0', expected: [0, 1, 0] },
    { name: 'risk matches alone', paths: null, expected: [0, 0, 1] },
    { name: 'positive literal path probe', paths: null, partial: 'cited.js\0', expected: [1, 0, 0] },
    { name: 'partial disjoint path probe', paths: null, partial: 'another.js\0', expected: [0, 0, 1] },
    { name: 'unterminated path data', paths: 'cited.js', expected: [0, 0, 1] },
    { name: 'wrong resolved base', labels: stamp(other, after), expected: [0, 0, 1] },
    { name: 'wrong requested tip', labels: { reviewRange: `${before}..${other}` }, expected: [0, 0, 1] },
    { name: 'unresolved short requested tip', labels: { reviewRange: `${before}..${after.slice(0, 9)}` }, expected: [0, 0, 1] },
    { name: 'conflicting range aliases', labels: { reviewBase: other }, expected: [0, 0, 1] },
    { name: 'range without a resolved stamp', labels: { 'vs.review-base': undefined }, expected: [0, 0, 1] },
    { name: 'conflicting attestation', attestedBase: other, expected: [0, 0, 1] },
    { name: 'conflicting attested branch', attestedBase: before, attestedBranch: 'another-branch', expected: [0, 0, 1] },
    { name: 'range changed after dispatch', patch: { reviewRange: `${other}..${after}` }, expected: [0, 0, 1] },
    { name: 'conflicting branch', labels: { branch: 'another-branch' }, expected: [0, 0, 1] },
    { name: 'different repo', cwd: foreignRepo, expected: [0, 0, 1] },
    { name: 'unverified repo', cwd: tmp(), expected: [0, 0, 1] },
    { name: 'observed nonancestor', ancestor: other, expected: [0, 0, 1] },
    { name: 'Git found no common ancestor', ancestor: false, expected: [0, 0, 1] },
    { name: 'no later-tip substitution', intermediate: true, expected: [0, 0, 1] },
  ];
  for (const scenario of cases) {
    const { name, paths = 'cited.js\0', partial = null, labels, cwd = repo, ancestor = null, patch,
      attestedBase, attestedBranch = 'unit-usage', intermediate, expected } = scenario;
    const home = tmp();
    const record = (id, ts, workingDir, reviewLabels, text, patchLabels) => writeAgent(home, id, [
      { type: 'created', ts, provider: 'codex', model: 'gpt-6.2-sol', cwd: workingDir, meta: {
        team: 'vibesquad', role: 'worker', profile: 'Review', stakes: 'tierA-security', labels: reviewLabels,
      } },
      ...(patchLabels ? [{ type: 'meta', ts: ts + 1, patch: { labels: patchLabels } }] : []),
      { type: 'output', ts: ts + 5, text },
      { type: 'turn_done', ts: ts + 10 },
    ]);
    record('rn-first', baseTime, repo, stamp(other, before), `FAIL 1/0/0 ${before.slice(0, 9)}\nH1 [finding](cited.js:1)\n`);
    if (intermediate) record('rn-intermediate', baseTime + 50, repo, stamp(before, other), `PASS 0/0/0 ${other}\n`);
    record('rn-next', baseTime + 100, cwd, {
      ...stamp(before, after), reviewRange: `${before}..${after}`, 'vs.risk': '[{"path":"cited.js","capability":"security"}]', ...labels,
    }, `PASS 0/0/0 ${after}\n`, patch);
    if (attestedBase) {
      const dir = path.join(home, 'teams', 'vibesquad');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({
        type: 'done', ts: new Date(baseTime + 200).toISOString(),
        verdict: { reviewer: 'rn-next', line: `PASS 0/0/0 ${after}`, branch: attestedBranch, assigned_tip: after, review_base: attestedBase },
      }) + '\n');
    }
    const git = (args) => {
      if (args[0] === 'merge-base' && ancestor === false) throw Object.assign(new Error('no common ancestor'), { status: 1 });
      if (args[0] === 'merge-base') return ancestor;
      if (args[0] === 'diff' && args[5] === before && args[6] === after) {
        return args.at(-1) === '--' ? paths : partial;
      }
      if (args[0] === 'diff') return null;
      return '';
    };
    const row = getUsage({ home, git }).byProfile[0];
    assert.deepEqual([row.failsConfirmed, row.failsFalse, row.failsUnknown], expected, name);
  }
});

test('idea-4328: async export verifies uncited changes on a real Git descendant and deduplicates attested FAILs', async () => {
  const { gitSpawnStats } = await import('../server/git-spawn.mjs');
  const home = tmp();
  const repo = tmp();
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'cited.js'), 'before\n');
  git('add', 'cited.js');
  git('commit', '-qm', 'before');
  const before = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'other.js'), 'after\n');
  git('add', 'other.js');
  const after = git('commit-tree', git('write-tree'), '-p', before, '-m', 'after');
  const nextObject = path.join(repo, '.git', 'objects', after.slice(0, 2), after.slice(2));
  const record = (id, ts, tip, line) => writeAgent(home, id, [
    { ts, type: 'created', provider: 'codex', model: 'gpt-6.2-sol', cwd: repo, meta: {
      team: 'vibesquad', role: 'worker', profile: 'Review', stakes: 'tierA-security', labels: { 'vs.review-branch': 'unit-usage', 'vs.review-tip': tip },
    } },
    { ts: ts + 5, type: 'output', text: line },
    { ts: ts + 10, type: 'turn_done' },
  ]);
  const first = Date.UTC(2026, 11, 20);
  const second = Date.UTC(2026, 11, 21);
  record('rn-first', first, before, `FAIL 1/0/0 ${before.slice(0, 9)}\nH1 [finding](${repo}/cited.js:1)`);
  record('rn-second', second, after, `PASS 0/0/0 ${after}`);
  const team = path.join(home, 'teams', 'vibesquad');
  fs.mkdirSync(team, { recursive: true });
  fs.writeFileSync(path.join(team, 'log.jsonl'), JSON.stringify({
    ts: new Date(second + 100).toISOString(), type: 'done',
    verdict: { line: `FAIL 1/0/0 ${before}`, reviewer: 'rn-first', branch: 'unit-usage', assigned_tip: before },
  }) + '\n');
  const old = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_ROOT = repo;
  try {
    const read = async (until) => (await getUsageAsync({ home, since: '2026-12-20', until, forExport: true, cacheMs: 0 })).byProfile[0];
    const terminal = await read('2026-12-20');
    assert.deepEqual([terminal.successRate, terminal.failsConfirmed, terminal.failsFalse, terminal.failsUnknown], [null, 0, 0, 1]);
    assert.match(buildUsageReviewPrompt({ byProfile: [terminal] }, { home }),
      /FAIL precision no signal \(n = 0, 0 confirmed, 0 false\)\. Unknown FAILs = 1/);
    // A reviewed commit may arrive in the repository after its runner record.
    fs.renameSync(nextObject, nextObject + '.pending');
    try {
      const unavailable = await read('2026-12-21');
      assert.deepEqual([unavailable.failsConfirmed, unavailable.failsFalse, unavailable.failsUnknown], [0, 0, 1]);
    } finally {
      fs.renameSync(nextObject + '.pending', nextObject);
    }
    const resolved = await read('2026-12-21');
    assert.deepEqual([resolved.successRate, resolved.failsConfirmed, resolved.failsFalse, resolved.failsUnknown], [0, 0, 1, 0]);
    const dispatches = gitSpawnStats.dispatches;
    const warm = await read('2026-12-21');
    assert.deepEqual(warm, resolved);
    assert.equal(gitSpawnStats.dispatches - dispatches, 0, 'warm rollup reuses exact-tip Git evidence');
  } finally {
    if (old === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = old;
  }
});

test('E2a: Usage JSON exports attested verdicts and only unambiguous inferred links', async () => {
  const repo = tmp();
  const foreign = tmp();
  const mirror = tmp();
  const day = '2026-12-20';
  const clock = Date.parse(day);
  const iso = (seconds) => new Date(clock + seconds * 1000).toISOString();
  const git = (...args) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', env: {
      ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com',
      GIT_AUTHOR_DATE: iso(60), GIT_COMMITTER_DATE: iso(60),
    },
  }).trim();
  git('init', '-qb', 'main');
  execFileSync('git', ['init', '-q', foreign]);
  const tree = git('write-tree');
  const base = git('commit-tree', tree, '-m', 'base');
  const tip = git('commit-tree', tree, '-p', base, '-m', 'failed tip');
  const next = git('commit-tree', tree, '-p', tip, '-m', 'next tip');
  const landing = git('commit-tree', tree, '-p', base, '-p', tip, '-m', "Merge branch 'unit-land' (@usa)");
  git('update-ref', 'refs/heads/main', landing);
  git('clone', '--quiet', repo, mirror);
  const oldRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_ROOT = repo;
  const run = async ({ extra, decisions, squad, duplicateLanding, usageLogDir = 'usage', beforeNext, nextHash = next, nextAt = 30, until = day, since = day } = {}) => {
    const home = tmp();
    fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [
      { id: 'usage', paths: duplicateLanding ? [repo, mirror] : [repo], lanes: [{ id: 'usage-lane', code: 'usa' }] },
      { id: 'foreign', paths: [foreign], lanes: [] },
    ] }));
    const logs = new Map();
    function add(team, row) {
      if (!logs.has(team)) logs.set(team, []);
      logs.get(team).push(row);
    }
    const record = (id, seconds, branch, hash, options = {}) => {
      const { cwd = repo, team = 'usage', kind = 'PASS', assigned = hash, reviewedBase, missingRun = false } = options;
      if (!missingRun) writeAgent(home, id, [
        { type: 'created', ts: clock, provider: 'codex', model: 'gpt-6.2-sol', cwd, meta: {
          team, lane: 'usage-lane', role: 'worker', profile: 'Review',
        } },
      ]);
      const row = { type: 'done', ts: iso(seconds), text: 'private finding fixture', verdict: {
        reviewer: id, branch, assigned_tip: assigned, review_base: reviewedBase,
        line: `${kind} ${kind === 'FAIL' ? '1/0/0' : '0/0/0'} ${hash}`, findings: ['private finding fixture'],
      } };
      add(team, row);
      return row;
    };
    const decision = (refs = [tip, landing], seconds = 70, team = 'usage') => add(team, {
      type: 'decision', ts: iso(seconds), refs,
      text: `verdict override (push) by fixture: tip ${refs[0].slice(0, 8)} merge ${refs[1].slice(0, 8)} private decision fixture [idea-883 vs.verdictOverride]`,
    });
    record('fail', 10, 'unit-chain', tip, { kind: 'FAIL' });
    beforeNext?.(record);
    const pass = record('next', nextAt, 'unit-chain', nextHash, { assigned: next, reviewedBase: tip });
    add('usage', { ...pass, ts: iso(nextAt + 1) });
    record('land-fail', 10, 'unit-land', tip, { kind: 'FAIL' });
    record('short', 10, 'unit-short', tip.slice(0, 8), { kind: 'FAIL' });
    record('foreign', 20, 'unit-chain', next, { cwd: foreign, team: 'foreign', reviewedBase: tip });
    record('other-branch', 20, 'unit-other', next, { reviewedBase: tip });
    extra?.(record);
    if (decisions) decisions(decision, add);
    else { decision(); decision(undefined, 71); }
    for (const [team, rows] of logs) {
      const dir = path.join(home, 'teams', team === 'usage' ? usageLogDir : team);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'log.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    }
    const opts = { home, now: () => clock + 86400_000 * 3, since, until, squad };
    const report = await getUsageExport(opts);
    if (squad === 'usage') assert.ok(report.merged.units.some((unit) => unit.sha === landing), JSON.stringify(report.gitSource));
    assert.equal('reviewVerdictEvidence' in await getUsageExport({ ...opts, markdown: true }), false);
    return report.reviewVerdictEvidence.rows;
  };
  const byReviewer = (rows, id) => rows.find((row) => row.reviewer === id);
  try {
    const rows = await run({ squad: 'usage' });
    assert.equal(rows.length, 5);
    assert.equal(rows.filter((row) => row.reviewer === 'next').length, 1);
    assert.deepEqual(byReviewer(rows, 'fail').successor, { provenance: 'inferred', reviewer: 'next', tip: next, at: iso(30) });
    assert.deepEqual(byReviewer(rows, 'land-fail').override, { provenance: 'logged-override-link-inferred', landing, refs: [tip, landing] });
    assert.equal(byReviewer(rows, 'fail').override, null);
    assert.equal(byReviewer(rows, 'short').tip, null);
    assert.equal(byReviewer(rows, 'short').successor, null);
    assert.doesNotMatch(JSON.stringify(rows), /private (finding|decision) fixture/);
    const aliased = await run({ squad: 'usage', usageLogDir: 'USAGE' });
    assert.deepEqual(byReviewer(aliased, 'land-fail').override, byReviewer(rows, 'land-fail').override);
    const shortNext = next.slice(0, 8);
    const partialNext = (record) => record('next', 29, 'unit-chain', shortNext, { reviewedBase: tip });
    for (const encounter of [{ beforeNext: partialNext }, { extra: partialNext }]) {
      const duplicates = await run({ ...encounter, nextHash: shortNext });
      assert.equal(duplicates.filter((row) => row.reviewer === 'next').length, 1);
      assert.equal(byReviewer(duplicates, 'next').tip, next);
      assert.deepEqual(byReviewer(duplicates, 'fail').successor, {
        provenance: 'inferred', reviewer: 'next', tip: next, at: iso(29),
      });
    }
    const otherExactTip = shortNext + (next[8] === 'a' ? 'b' : 'a').repeat(32);
    const ambiguous = await run({
      beforeNext: partialNext, nextHash: shortNext,
      extra: (record) => record('next', 32, 'unit-chain', shortNext, { assigned: otherExactTip, reviewedBase: tip }),
    });
    assert.equal(byReviewer(ambiguous, 'fail').successor, null);
    assert.deepEqual(ambiguous.filter((row) => row.reviewer === 'next').map((row) => row.tip), [otherExactTip, next, null]);
    assert.deepEqual(await run({ since: '2026-12-21', until: '2026-12-21' }), []);
    const clipped = await run({ nextAt: 86430 });
    assert.equal(byReviewer(clipped, 'next'), undefined);
    assert.equal(byReviewer(clipped, 'fail').successor, null);
    assert.equal(byReviewer(await run({ duplicateLanding: true }), 'land-fail').override, null);
    for (const extra of [
      (record) => record('tie', 30, 'unit-chain', next, { reviewedBase: tip }),
      (record) => record('incomplete', 20, 'unit-chain', next.slice(0, 8), { reviewedBase: tip }),
      (record) => record('unknown-repo', 20, 'unit-chain', next, { reviewedBase: tip, missingRun: true }),
      (record) => record('other-squad', 20, 'unit-chain', next, { reviewedBase: tip, team: 'foreign' }),
      (record) => record('next', 31, 'unit-chain', next, { kind: 'FAIL', reviewedBase: tip }),
    ]) assert.equal(byReviewer(await run({ extra }), 'fail').successor, null);
    for (const decisions of [
      () => {},
      (decision) => decision([tip.slice(0, 8), landing]),
      (decision) => decision([tip, next]),
      (decision) => { decision(); decision([tip, next]); },
      (decision) => decision(undefined, 70, 'foreign'),
      (_decision, add) => add('usage', { type: 'decision', ts: iso(70), refs: [tip, landing], text: 'unrelated decision' }),
    ]) assert.equal(byReviewer(await run({ decisions }), 'land-fail').override, null);
  } finally {
    if (oldRoot === undefined) delete process.env.VIBESQUAD_ROOT;
    else process.env.VIBESQUAD_ROOT = oldRoot;
  }
});

test('E2b: Usage JSON joins completed Review finding evidence within the direct edge and export scope', async (t) => {
  const repo = fs.realpathSync(tmp());
  const foreign = fs.realpathSync(tmp());
  const sameLabel = path.join(tmp(), path.basename(repo));
  fs.mkdirSync(sameLabel);
  for (const cwd of [repo, foreign, sameLabel]) execFileSync('git', ['init', '-qb', 'main'], { cwd });
  const day = '2026-12-20';
  const clock = Date.parse(day);
  const iso = (seconds) => new Date(clock + seconds * 1000).toISOString();
  const branch = 'unit-finding-evidence';
  const tip = 'a'.repeat(40);
  const next = 'b'.repeat(40);
  const reviewer = 'rn-prior';
  const successor = 'rn-next';
  const lane = 'usage-lane';
  const oldRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_ROOT = repo;
  t.after(() => { if (oldRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = oldRoot; });

  const done = (id, hash, turnId, at, fields = {}) => ({
    type: 'done', ts: iso(at), agent: id, lane, text: 'private review text', reviewCompletionTurnId: turnId,
    verdict: { reviewer: id, branch, assigned_tip: hash, ...(id === successor && { review_base: tip }),
      line: `${id === reviewer ? 'FAIL 2/0/0' : 'PASS 0/0/0'} ${hash}`, findings: ['private verdict finding'] },
    ...fields,
  });
  const metric = (id, hash, turnId, fields = {}) => ({
    type: 'metric', ts: iso(id === reviewer ? 9 : 29), text: 'review-finding-evidence:v1', agent: id, lane,
    findingEvidence: { v: 1, reviewer: id, turnId, repoId: process.platform === 'win32' ? repo.toLowerCase() : repo,
      branch, tip: hash, findings: [], dispositions: [], ...fields },
  });
  const resolveFinding = (findingId, state, line) => ({
    prior: { reviewer, turnId: '7', findingId }, state, evidence: { kind: 'reviewed-tip-file-line', path: 'server/catalog.mjs', line },
  });
  const resolutions = [resolveFinding('F1', 'fixed', 1), resolveFinding('F2', 'false', 1_000_000)];
  const priorDone = done(reviewer, tip, '7', 10);
  const nextDone = done(successor, next, '8', 30);
  const priorMetric = metric(reviewer, tip, '7', { findings: ['F1', 'F2'] });
  const nextMetric = metric(successor, next, '8', { dispositions: resolutions });
  const fixture = async ({ prior = [priorMetric, priorDone], later = [nextMetric, nextDone], intervening = [], since = day, until = day,
    priorTeam = 'usage', priorRepo = repo, priorLog = priorTeam, usageLog = 'usage', extraRepo = false, squad = 'usage',
  } = {}) => {
    const home = tmp();
    fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [
      { id: 'usage', paths: extraRepo ? [repo, sameLabel] : [repo], lanes: [{ id: lane, code: 'usa' }] },
      { id: 'foreign', paths: [foreign], lanes: [] },
    ] }));
    const agent = (id, team, cwd) => writeAgent(home, id, [
      { type: 'created', ts: clock, provider: 'codex', model: 'gpt-6.2-sol', cwd, meta: { team, lane, role: 'worker', profile: 'Review' } },
    ]);
    agent(reviewer, priorTeam, priorRepo);
    agent(successor, 'usage', repo);
    for (const entry of intervening) if (entry.agent !== 'rn-unmapped') agent(entry.agent, 'usage', repo);
    const logs = new Map([[priorLog, prior]]);
    logs.set(usageLog, [...(logs.get(usageLog) ?? []), ...intervening, ...later]);
    for (const [team, entries] of logs) {
      const dir = path.join(home, 'teams', team);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'log.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    }
    const report = await getUsageExport({ home, since, until, squad, now: () => clock + 3 * 86400_000 });
    const rows = report.reviewVerdictEvidence.rows;
    return { rows, limit: report.reviewVerdictEvidence.limit,
      first: rows.find((row) => row.reviewer === reviewer), last: rows.find((row) => row.reviewer === successor) };
  };

  await t.test('exact stamped association, unchanged legacy rows, and duplicate replay in both encounter orders', async () => {
    const unstamped = { ...priorDone, reviewCompletionTurnId: undefined, verdict: {
      ...priorDone.verdict, assigned_tip: undefined, line: `FAIL 2/0/0 ${tip.slice(0, 8)}`,
    } };
    for (const pair of [[unstamped, priorDone], [priorDone, unstamped]]) {
      const { first, last, rows } = await fixture({ usageLog: 'USAGE', priorLog: 'USAGE', prior: [priorMetric, ...pair],
        later: [nextMetric, nextDone, metric(successor, next, '8', { dispositions: [...resolutions].reverse() })] });
      assert.equal(rows.length, 2);
      assert.deepEqual(first.findingEvidence, { v: 1, reviewer, turnId: '7', repo: path.basename(repo), branch, tip, findings: ['F1', 'F2'], dispositions: [] });
      assert.deepEqual(last.findingEvidence, { v: 1, reviewer: successor, turnId: '8', repo: path.basename(repo), branch, tip: next, findings: [], dispositions: resolutions });
      assert.equal(first.successor.reviewer, successor);
      assert.doesNotMatch(JSON.stringify(rows), /repoId|private review text|private verdict finding/);
    }
    const legacy = await fixture({ prior: [unstamped], later: [{ ...nextDone, reviewCompletionTurnId: undefined }] });
    assert.equal(legacy.rows.length, 2);
    assert.ok(legacy.rows.every((row) => !Object.hasOwn(row, 'findingEvidence')));
    const full = 'e'.repeat(64);
    const sha256 = await fixture({ prior: [done(reviewer, full, '7', 10), metric(reviewer, full, '7', { findings: ['F1'] })] });
    assert.equal(sha256.first.findingEvidence.tip, full);
  });

  await t.test('idea-4400: a verdict-only base preserves exact-tip evidence but supplies no changed-tip link', async () => {
    const { review_base: _stampedBase, ...verdict } = nextDone.verdict;
    const rangedDone = (reviewedTip) => ({ ...nextDone, verdict: {
      ...verdict, line: `VERDICT: PASS 0/0/0 ${tip}..${reviewedTip}`,
    } });

    const matching = await fixture({ later: [nextMetric, rangedDone(next)] });
    assert.equal(matching.last.tip, next);
    assert.equal(matching.last.findingEvidence.tip, next);
    assert.equal(matching.first.successor, null);
    assert.deepEqual(matching.last.findingEvidence.dispositions, []);

    const mismatched = await fixture({ later: [nextMetric, rangedDone('c'.repeat(40))] });
    assert.equal(mismatched.last.tip, null);
    assert.equal(mismatched.last.findingEvidence, undefined);
    assert.equal(mismatched.first.successor, null);
  });

  await t.test('missing, competing, spoofed, and invalid records preserve verdicts without attaching evidence', async () => {
    for (const prior of [
      [priorDone],
      [priorMetric],
      [priorMetric, { ...priorDone, reviewCompletionTurnId: undefined }],
      [priorMetric, { ...priorDone, reviewCompletionTurnId: '07' }],
      [priorMetric, { ...priorDone, agent: 'rn-other' }],
      [priorMetric, { ...priorDone, verdict: undefined, text: priorDone.verdict.line }],
      [priorDone, { ...priorMetric, type: 'done' }],
      [priorDone, { ...priorMetric, text: JSON.stringify(priorMetric.findingEvidence), findingEvidence: undefined }],
      [priorDone, { ...priorMetric, agent: 'rn-other' }],
      [priorDone, { ...priorMetric, team: 'foreign' }],
      [priorDone, metric(reviewer, tip, '7', { branch: 'another-branch' })],
      [priorDone, metric(reviewer, next, '7')],
      [priorDone, metric(reviewer, tip, '7', { repoId: foreign })],
      [priorDone, metric(reviewer, tip, '7', { findings: ['F1', 'F1'] })],
      [priorDone, metric(reviewer, tip, '7', { findings: Array.from({ length: 33 }, (_, i) => `F${i}`) })],
      [priorDone, metric(reviewer, tip, '7', { repoId: 'x'.repeat(16 * 1024) })],
      [priorDone, metric(reviewer, tip, '7', { extra: true })],
      [priorDone, priorMetric, metric(reviewer, tip, '7', { findings: ['F3'] })],
      [priorDone, priorMetric, { ...priorDone, ts: iso(11), reviewCompletionTurnId: '9' }, metric(reviewer, tip, '9')],
    ]) {
      const { first, last } = await fixture({ prior });
      assert.equal(first?.findingEvidence, undefined);
      assert.deepEqual(last.findingEvidence.dispositions, []);
    }
    const separateTurn = await fixture({ prior: [priorDone, priorMetric, metric(reviewer, tip, '9', { findings: ['F3'] })] });
    assert.deepEqual(separateTurn.first.findingEvidence.findings, ['F1', 'F2']);
    assert.equal((await fixture({ extraRepo: true })).first.findingEvidence, undefined);
  });

  await t.test('only a visible, direct, unambiguous predecessor can supply the referenced finding', async () => {
    const earlierDone = { ...priorDone, ts: iso(-10) };
    for (const options of [
      { prior: [earlierDone, priorMetric] },
      { priorTeam: 'foreign', squad: '' },
      { priorRepo: foreign, prior: [priorDone, metric(reviewer, tip, '7', { repoId: foreign, findings: ['F1', 'F2'] })] },
      { priorLog: 'foreign' },
      { intervening: [done('rn-tie', next, '1', 30)] },
      { intervening: [done('rn-between', 'c'.repeat(40), '1', 20)] },
      { intervening: [done('rn-unmapped', 'c'.repeat(40), '1', 20)] },
      { intervening: [done('rn-partial', 'ccccccc', '1', 20)] },
      { prior: [priorDone, priorMetric, done(reviewer, 'c'.repeat(40), '9', 11)] },
    ]) assert.deepEqual((await fixture(options)).last.findingEvidence.dispositions, []);
    const disagreeing = metric(successor, next, '8', { dispositions: [
      ...resolutions, resolveFinding('F1', 'false', 1), resolutions[1], resolveFinding('unknown', 'fixed', 20),
      { ...resolutions[0], prior: { ...resolutions[0].prior, turnId: '9' } },
    ] });
    assert.deepEqual((await fixture({ later: [nextDone, disagreeing] })).last.findingEvidence.dispositions, [resolutions[1]]);
    const { limit } = await fixture();
    const unrelated = Array.from({ length: limit - 1 }, (_, i) => done(`rn-other-${i}`, tip, undefined, 20, {
      verdict: { reviewer: `rn-other-${i}`, branch: 'unit-unrelated', line: `PASS 0/0/0 ${tip}` },
    }));
    const capped = await fixture({ later: [nextMetric, nextDone, ...unrelated] });
    assert.equal(capped.rows.length, limit);
    assert.equal(capped.first, undefined);
    assert.deepEqual(capped.last.findingEvidence.dispositions, []);
    for (const invalid of [
      { ...resolutions[0], state: 'waived' },
      ...['../outside', '/absolute', 'a//b', 'a/./b', 'a\\b', 'a:b', 'a\u0085b'].map((file) => ({
        ...resolutions[0], evidence: { ...resolutions[0].evidence, path: file },
      })),
      { ...resolutions[0], evidence: { ...resolutions[0].evidence, line: 0 } },
    ]) assert.equal((await fixture({ later: [nextDone, metric(successor, next, '8', { dispositions: [invalid] })] })).last.findingEvidence, undefined);
  });
});

test('usage v2: byProfile falls back to the single worker in the lane when cwd does not match', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 4, 12);
  writeAgent(home, 'rn-w', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/worktrees/somewhere-else', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 2 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm1\n';
    if (args[0] === 'log') return [
      L('m1', 'a1 b1', sec(T0 + 500000), "Merge branch 'unit-fallback' (@usa)"),
      L('b1', 'a1', sec(T0 + 400000), 'feat: x (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const sonnet = byProfileOf(u, 'Implement - Sonnet');
  assert.equal(sonnet.mergedUnits, 1, 'attributed via lane fallback (single worker)');
  assert.equal(u.merged.units[0].implementerAgentId, 'rn-w');
});

test('usage v2: working vs idle time from status running->idle intervals', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 5, 12);
  writeAgent(home, 'rn-w', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'status', status: 'running' },
    { ts: T0 + 3000, type: 'status', status: 'idle' },
    { ts: T0 + 5000, type: 'status', status: 'running' },
    { ts: T0 + 8000, type: 'status', status: 'idle' },
    { ts: T0 + 8000, type: 'exit', code: 0 },
  ]);
  const u = getUsage({ home, git: noGit });
  const lane = u.lanes.find((l) => l.lane === 'usage');
  assert.equal(lane.workingMs, 5000);
  assert.equal(lane.idleMs, 3000);
  assert.equal(lane.workPct, 0.625);
  const p = byProfileOf(u, 'Implement - Sonnet');
  assert.equal(p.workingMs, 5000);
  assert.equal(p.idleMs, 3000);
});

test('usage v2: unit cycle time (worker createdAt and first-branch-commit fallback) and plan cycle time', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 6, 12);
  writeAgent(home, 'rn-w', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/worktrees/unit-a', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm2\n';
    if (args[0] === 'log') return [
      L('m2', 'm1 b2', sec(T0 + 120000), "Merge branch 'unit-b' (@oth)"),
      L('b2', 'm1', sec(T0 + 90000), 'feat: b (@oth)'),
      L('m1', 'a1 b1', sec(T0 + 60000), "Merge branch 'unit-a' (@usa)"),
      L('b1', 'a1', sec(T0 + 30000), 'feat: a (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const logsDir = path.join(home, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'vibesquad--usage.jsonl'),
    ev({ ts: new Date(T0).toISOString(), agent: 'lead', lane: 'usage', type: 'handoff', text: 'handoff 1' }) +
    ev({ ts: new Date(T0 + 180000).toISOString(), agent: 'lead', lane: 'usage', type: 'handoff', text: 'handoff 2' }));
  const u = getUsage({ home, git, laneCodes: { usa: 'usage', oth: 'other' } });
  const unitA = u.merged.units.find((x) => x.unit === 'unit-a');
  const unitB = u.merged.units.find((x) => x.unit === 'unit-b');
  assert.equal(unitA.unitCycleMs, 60000, 'worker createdAt -> mergedAt');
  assert.equal(unitB.unitCycleMs, 30000, 'unattributed: first branch commit ct -> mergedAt');
  const lane = u.lanes.find((l) => l.lane === 'usage');
  assert.equal(lane.avgUnitCycleMs, 60000);
  assert.equal(lane.planCycleMs, 60000);
  assert.deepEqual(lane.planCycles, [60000]);
});

test('usage v2: fix-after-merge flags only units with a prior merge on the lane within 24h', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 7, 12);
  writeAgent(home, 'rn-w', [
    { ts: T0 - 3600_000, type: 'created', provider: 'claude', model: 'm', cwd: '/worktrees/elsewhere', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 - 3500_000, type: 'turn_done', costUsd: 1 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm3\n';
    if (args[0] === 'log') return [
      L('m3', 'm2 b3', sec(T0 + 3 * 3600_000), "Merge branch 'fix-x' (@usa)"),
      L('b3', 'm2', sec(T0 + 2 * 3600_000), 'fix: y (@usa)'),
      L('m2', 'm1 b2', sec(T0 + 3600_000), "Merge branch 'unit-y' (@usa)"),
      L('b2', 'm1', sec(T0 + 3600_000), 'feat: y (@usa)'),
      L('m1', 'a1 b1', sec(T0), "Merge branch 'unit-x' (@usa)"),
      L('b1', 'a1', sec(T0), 'feat: x (@usa)'),
      L('a1', 'root', sec(T0 - 3600_000), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const byUnit = Object.fromEntries(u.merged.units.map((x) => [x.unit, x]));
  assert.equal(byUnit['fix-x'].fixAfterMerge, true, 'fix within 24h of a prior merge');
  assert.equal(byUnit['unit-y'].fixAfterMerge, false);
  assert.equal(byUnit['unit-x'].fixAfterMerge, false, 'first merge: no prior merge');
  const pl = u.merged.perLane.find((l) => l.lane === 'usage');
  assert.equal(pl.fixAfterMergeCount, 1);
  assert.equal(pl.fixAfterMergeRate, 0.333);
  const lane = u.lanes.find((l) => l.lane === 'usage');
  assert.equal(lane.fixAfterMergeCount, 1);
  assert.equal(lane.fixAfterMergeRate, 0.333);
});

test('usage v2: spawn storms detect spawn bursts and zero-turn exits, skip non-storms', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 8, 12);
  for (const [id, ts] of [['rn-b1', T0], ['rn-b2', T0 + 30000], ['rn-b3', T0 + 60000]]) {
    writeAgent(home, id, [{ ts, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } }, { ts: ts + 5000, type: 'status', status: 'parked' }]);
  }
  const exits = [[T0 + 30 * 60_000, T0], [T0 + 30 * 60_000 + 30000, T0 + 5 * 60_000], [T0 + 30 * 60_000 + 60000, T0 + 10 * 60_000]];
  exits.forEach(([exitTs, createdTs], i) => {
    writeAgent(home, `rn-z${i + 1}`, [
      { ts: createdTs, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead', profile: 'Lead' } },
      { ts: exitTs, type: 'exit', code: 1 },
    ]);
  });
  writeAgent(home, 'rn-n1', [{ ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'other', role: 'worker', profile: 'Implement - Sonnet' } }]);
  writeAgent(home, 'rn-n2', [{ ts: T0 + 30000, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'other', role: 'worker', profile: 'Implement - Sonnet' } }]);

  const u = getUsage({ home, git: noGit });
  const storms = u.spawnStorms;
  const burst = storms.find((s) => s.lane === 'usage' && s.role === 'worker');
  assert.ok(burst, 'zero-turn spawn burst detected as fail storm');
  assert.equal(burst.count, 3);
  assert.equal(burst.zeroTurnExits, 0);
  assert.equal(burst.kind, 'fail');
  const zero = storms.find((s) => s.lane === 'usage' && s.role === 'lead');
  assert.ok(zero, 'zero-turn exit storm detected');
  assert.equal(zero.count, 3);
  assert.equal(zero.zeroTurnExits, 3);
  assert.equal(zero.kind, 'fail');
  assert.ok(!storms.some((s) => s.lane === 'other'), 'non-storm lane has no entry');
  assert.equal(u.spawnFanOut.length, 0, 'fail storms are not duplicated into spawnFanOut');
});

test('usa-70: spawn storms split fail storms vs healthy parallel fan-out', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 8, 14);
  const workEvs = (ts, lane, extra = {}) => [
    { ts, type: 'created', provider: 'claude', model: 'm', meta: { lane, role: 'worker', profile: 'Implement - Sonnet', ...extra } },
    { ts: ts + 10_000, type: 'turn_done', costUsd: 0.01, inputTokens: 100, outputTokens: 50 },
    { ts: ts + 12_000, type: 'exit', code: 0 },
  ];
  const zeroEvs = (ts, lane, extra = {}) => [
    { ts, type: 'created', provider: 'claude', model: 'm', meta: { lane, role: 'worker', profile: 'Implement - Sonnet', ...extra } },
    { ts: ts + 5_000, type: 'exit', code: 0 },
  ];

  // 1. Fan-out of 4 working spawns in 2m -> NOT a storm, IS fan-out.
  [0, 20_000, 40_000, 60_000].forEach((off, i) => writeAgent(home, `rn-fan${i}`, workEvs(T0 + off, 'fanout-lane')));

  // 2. 3 zero-turn spawns in 2m -> IS a fail storm, NOT fan-out.
  [0, 30_000, 60_000].forEach((off, i) => writeAgent(home, `rn-fail${i}`, zeroEvs(T0 + off, 'fail-lane')));

  // 3. Mixed 2 fail + 2 working in 2m -> NOT a storm, IS fan-out.
  writeAgent(home, 'rn-mix-a1', zeroEvs(T0, 'mixed-ok-lane'));
  writeAgent(home, 'rn-mix-a2', workEvs(T0 + 20_000, 'mixed-ok-lane'));
  writeAgent(home, 'rn-mix-a3', zeroEvs(T0 + 40_000, 'mixed-ok-lane'));
  writeAgent(home, 'rn-mix-a4', workEvs(T0 + 60_000, 'mixed-ok-lane'));

  // 4. Mixed 3 fail + 1 working in 2m -> IS a fail storm, NOT fan-out.
  writeAgent(home, 'rn-mix-b1', zeroEvs(T0, 'mixed-fail-lane'));
  writeAgent(home, 'rn-mix-b2', workEvs(T0 + 20_000, 'mixed-fail-lane'));
  writeAgent(home, 'rn-mix-b3', zeroEvs(T0 + 40_000, 'mixed-fail-lane'));
  writeAgent(home, 'rn-mix-b4', zeroEvs(T0 + 60_000, 'mixed-fail-lane'));

  // 5. 3 working quota/failover respawns in 2m -> NOT a storm (the original failed run is the failure).
  [0, 25_000, 50_000].forEach((off, i) => writeAgent(home, `rn-resp${i}`, workEvs(T0 + off, 'respawn-lane', { labels: { respawnOf: `rn-dead-${i}` } })));

  // 6. 3 created-only, still-running 0-turn agents in 2m -> pending, NOT a storm.
  [0, 20_000, 40_000].forEach((off, i) => writeAgent(home, `rn-pend${i}`, [{ ts: T0 + off, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'pending-lane', role: 'worker', profile: 'Implement - Sonnet' } }]));

  // 7. 3 queued-then-archived 0-turn agents that never started -> cancelled, NOT a storm.
  const archDir = path.join(home, 'runner', 'agents-archive');
  fs.mkdirSync(archDir, { recursive: true });
  [0, 20_000, 40_000].forEach((off, i) => {
    const evs = [
      { ts: T0 + off, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'queued-archived-lane', role: 'worker', profile: 'Implement - Sonnet' } },
      { ts: T0 + off + 1000, type: 'status', status: 'queued' },
    ];
    fs.writeFileSync(path.join(archDir, `rn-qarch${i}.jsonl`), evs.map((e, seq) => ev({ seq, ...e })).join(''));
  });

  const u = getUsage({ home, git: noGit });
  assert.ok(!u.spawnStorms.some((s) => s.lane === 'fanout-lane'), '4 working spawns in 2m is not a storm');
  const fan = u.spawnFanOut.find((s) => s.lane === 'fanout-lane');
  assert.ok(fan, '4 working spawns in 2m recorded in spawnFanOut');
  assert.equal(fan.count, 4);
  assert.equal(fan.kind, 'fan-out');

  const fail = u.spawnStorms.find((s) => s.lane === 'fail-lane');
  assert.ok(fail, '3 zero-turn spawns is a fail storm');
  assert.equal(fail.count, 3);
  assert.equal(fail.kind, 'fail');
  assert.ok(!u.spawnFanOut.some((s) => s.lane === 'fail-lane'));

  assert.ok(!u.spawnStorms.some((s) => s.lane === 'mixed-ok-lane'), 'mixed 2 fail + 2 working is not a storm');
  const mixOk = u.spawnFanOut.find((s) => s.lane === 'mixed-ok-lane');
  assert.ok(mixOk, 'mixed 2 fail + 2 working recorded as fan-out');
  assert.equal(mixOk.count, 4);

  const mixFail = u.spawnStorms.find((s) => s.lane === 'mixed-fail-lane');
  assert.ok(mixFail, 'mixed 3 fail + 1 working is a fail storm');
  assert.equal(mixFail.count, 3);
  assert.ok(!u.spawnFanOut.some((s) => s.lane === 'mixed-fail-lane'));

  assert.ok(!u.spawnStorms.some((s) => s.lane === 'respawn-lane'), '3 working respawns is not a storm');
  assert.ok(u.spawnFanOut.some((s) => s.lane === 'respawn-lane'), '3 working respawns is fan-out');
  assert.equal(u.spawnStorms.filter((s) => s.lane === 'pending-lane').length, 0, '3 created-only running agents is not a storm');
  assert.equal(u.spawnStorms.filter((s) => s.lane === 'queued-archived-lane').length, 0, '3 queued-then-archived 0-turn agents is not a storm');
});

// ---------------------------------------------------------------- usage review API (usa-7)
test('usage review: intervalMs + settings normalize/persist (invalid -> default "1d")', () => {
  assert.equal(intervalMs('off'), null);
  assert.equal(intervalMs('6h'), 6 * 3600_000);
  assert.equal(intervalMs('12h'), 12 * 3600_000);
  assert.equal(intervalMs('1d'), 24 * 3600_000);
  assert.equal(intervalMs('3d'), 3 * 24 * 3600_000);
  assert.equal(intervalMs('5d'), 5 * 24 * 3600_000);
  assert.equal(intervalMs('2w'), 14 * 24 * 3600_000);
  assert.equal(intervalMs('bogus'), null);
  assert.equal(normalizeRunnerSettings({}).usageReview.interval, '1d');
  assert.equal(normalizeRunnerSettings({ usageReview: { interval: 'bogus' } }).usageReview.interval, '1d');
  assert.equal(normalizeRunnerSettings({ usageReview: { interval: '2w' } }).usageReview.interval, '2w');

  const home = tmp();
  saveRunnerSettings({ usageReview: { interval: '6h' } }, home);
  assert.equal(loadRunnerSettings(home).usageReview.interval, '6h');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).runner.usageReview.interval, '6h');
  const saved = saveRunnerSettings({ usageReview: { interval: 'nope' } }, home);
  assert.equal(saved.usageReview.interval, '1d');
  assert.equal(loadRunnerSettings(home).usageReview.interval, '1d');
});

test('usage review: readUsageReviews reads newest last, tolerates missing file and bad lines', () => {
  const home = tmp();
  assert.deepEqual(readUsageReviews(home), [], 'missing file -> []');
  const file = path.join(home, 'runner', 'usage-reviews.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ at: 'a', trigger: 'manual' }) + '\nnot json\n' + JSON.stringify({ at: 'b', trigger: 'scheduled' }) + '\n');
  const out = readUsageReviews(home);
  assert.equal(out.length, 2);
  assert.equal(out[0].at, 'a');
  assert.equal(out[1].at, 'b', 'newest last');
});

test('usage review: runUsageReview runs both providers in parallel, survives one failing, appends one line', async () => {
  const home = tmp();
  const calls = [];
  const runOpus = async ({ prompt }) => { calls.push(['opus', prompt]); return { ok: true, text: 'routing tip', ms: 5 }; };
  const runGemini = async ({ prompt }) => { calls.push(['gemini', prompt]); throw new Error('gemini boom'); };
  const rec = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 7, costUsd: 2.5 } }, runOpus, runGemini });
  assert.equal(rec.trigger, 'manual');
  assert.equal(rec.turnsAtRun, 7);
  assert.equal(rec.interval, '1d', 'default interval from settings');
  assert.deepEqual(rec.opus, { ok: true, text: 'routing tip', ms: 5 });
  assert.equal(rec.gemini.ok, false);
  assert.match(rec.gemini.error, /gemini boom/);
  assert.equal(calls.length, 2, 'both providers invoked in parallel');
  const lines = fs.readFileSync(path.join(home, 'runner', 'usage-reviews.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), rec);
});

test('idea-4392: manual Usage Review saves only the reviewer scores shown to both models', async () => {
  const home = tmp();
  const legacyRecord = { at: '2026-12-19T12:00:00.000Z', trigger: 'manual' };
  const dir = path.join(home, 'runner');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'usage-reviews.jsonl'), JSON.stringify(legacyRecord) + '\n');
  const reviewer = { provider: 'codex', model: 'gpt-6.2-sol', role: 'worker', jobKind: 'reviewer', costUsd: 1, secret: 'fixture-secret' };
  const scored = { ...reviewer, profile: 'Sol normal', stakes: 'normal', successBasis: 'reviewer-fail-precision', successRate: 0, failsConfirmed: 0, failsFalse: 2, failsUnknown: 1 };
  const zero = { ...reviewer, profile: 'Sol invariant', stakes: 'tierA-invariant', successBasis: 'no-signal', successRate: null, failsConfirmed: 0, failsFalse: 0, failsUnknown: 0 };
  const legacy = { provider: 'claude', profile: 'Legacy review', role: 'worker', costUsd: 1, successBasis: 'reviewer-pass-lines', successRate: 0.9 };
  const other = { ...reviewer, jobKind: 'implementer', profile: 'Implement', successBasis: 'no-signal' };
  const omitted = { ...scored, profile: 'Omitted review' };
  const byProfile = [scored, zero, legacy, ...Array(27).fill(other), omitted];
  const prompts = [];
  const runOpus = async ({ prompt }) => {
    prompts.push(prompt);
    // The caller's rollup can change after dispatch. The persisted audit must still match this prompt.
    scored.failsFalse = 20;
    byProfile.reverse();
    return { ok: true, text: 'review', ms: 1 };
  };
  const runGemini = async ({ prompt }) => { prompts.push(prompt); return { ok: true, text: 'review', ms: 1 }; };
  await runUsageReview({ home, usage: { squad: 'example', byProfile }, runOpus, runGemini });
  const [old, saved] = readUsageReviews(home);
  assert.deepEqual(old, legacyRecord);
  assert.equal(saved.trigger, 'manual');
  assert.deepEqual(saved.reviewerInputs, {
    scoringVersion: 'reviewer-fail-precision-v1',
    scope: { squad: 'example', since: null, until: null },
    rows: [
      { provider: 'codex', model: 'gpt-6.2-sol', profile: 'Sol normal', stakes: 'normal', role: 'worker', basis: 'reviewer-fail-precision', precision: 0, confirmed: 0, false: 2, unknown: 1, n: 2 },
      { provider: 'codex', model: 'gpt-6.2-sol', profile: 'Sol invariant', stakes: 'tierA-invariant', role: 'worker', basis: 'no-signal', precision: null, confirmed: 0, false: 0, unknown: 0, n: 0 },
      { provider: 'claude', model: null, profile: 'Legacy review', stakes: null, role: 'worker', basis: 'reviewer-pass-lines', precision: null, confirmed: null, false: null, unknown: null, n: null },
    ],
  });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], prompts[1]);
  assert.match(prompts[0], /Sol normal .*FAIL precision 0 \(n = 2, 0 confirmed, 2 false\)\. Unknown FAILs = 1/);
  assert.match(prompts[0], /Sol invariant .*FAIL precision no signal \(n = 0, 0 confirmed, 0 false\)\. Unknown FAILs = 0/);
  assert.match(prompts[0], /Legacy review .*FAIL precision no signal \(counts unavailable\)/);
  assert.doesNotMatch(prompts[0], /Omitted review/);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-secret|Never rank reviewers/);
});

test('usage review: a second call while one runs returns the in-flight promise (no second spawn)', async () => {
  const home = tmp();
  let resolveOpus;
  let opusCalls = 0;
  const runOpus = () => { opusCalls++; return new Promise((r) => { resolveOpus = r; }); };
  const runGemini = async () => ({ ok: true, text: 'g', ms: 1 });
  const p1 = runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 1 } }, runOpus, runGemini });
  const p2 = runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 2 } }, runOpus, runGemini });
  assert.equal(p2, p1, 'same in-flight promise returned');
  assert.equal(opusCalls, 1, 'opus spawned once');
  resolveOpus({ ok: true, text: 'o', ms: 1 });
  const rec = await p1;
  assert.equal(rec.turnsAtRun, 1);
  assert.equal(fs.readFileSync(path.join(home, 'runner', 'usage-reviews.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('usage review: scheduled check fires when due + new turns, skips off / not-due / no-new-turns', async () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d = Date.UTC(2026, 10, 9, 12);
  const agentFile = path.join(dir, 'rn-a.jsonl');
  let seq = 0;
  const turn = (ts) => fs.appendFileSync(agentFile, ev({ seq: ++seq, ts, type: 'turn_done', costUsd: 1 }));
  fs.writeFileSync(agentFile, ev({ seq: ++seq, ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'x', role: 'worker' } }));
  turn(d);
  clearUsageCache();
  let now = d;
  let opusCalls = 0;
  const runOpus = async () => { opusCalls++; return { ok: true, text: 'o', ms: 1 }; };
  const runGemini = async () => ({ ok: true, text: 'g', ms: 1 });
  const opts = { runOpus, runGemini, now: () => now };
  const settle = async () => { await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); };

  // 1) no last review + turns > 0 -> fires
  getUsage({ home, git: noGit, usageReview: opts });
  await settle();
  assert.equal(opusCalls, 1);
  let recs = readUsageReviews(home);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].trigger, 'scheduled');
  assert.equal(recs[0].turnsAtRun, 1);

  // 2) not due (+1h) -> skips
  now = d + 3600_000;
  getUsage({ home, git: noGit, usageReview: opts });
  await settle();
  assert.equal(opusCalls, 1, 'not due: no new spawn');

  // 3) due (+2d) but no new turns -> skips
  now = d + 2 * 24 * 3600_000;
  getUsage({ home, git: noGit, usageReview: opts });
  await settle();
  assert.equal(opusCalls, 1, 'no new turns since last review: skip');
  assert.equal(readUsageReviews(home).length, 1);

  // 4) due + new turns -> fires again
  turn(d + 2 * 24 * 3600_000);
  getUsage({ home, git: noGit, usageReview: opts });
  await settle();
  assert.equal(opusCalls, 2);
  recs = readUsageReviews(home);
  assert.equal(recs.length, 2);
  assert.equal(recs[1].turnsAtRun, 2);
});

test('usage review: damaged inbox.json still records the review, reports inboxError, and does not loop on next poll', async () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d = Date.UTC(2026, 10, 9, 12);
  fs.writeFileSync(path.join(dir, 'rn-a.jsonl'),
    ev({ seq: 0, ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'x', role: 'worker' } }) +
    ev({ seq: 1, ts: d, type: 'turn_done', costUsd: 1 }));
  fs.writeFileSync(path.join(home, 'inbox.json'), '{damaged', 'utf8');
  clearUsageCache();

  let opusCalls = 0;
  let geminiCalls = 0;
  const runOpus = async () => { opusCalls++; return { ok: true, text: 'Grade: ok.\n- Fix cache invalidation in router', ms: 1 }; };
  const runGemini = async () => { geminiCalls++; return { ok: true, text: 'Grade: ok.\n- Add retry cap on worker spawn', ms: 1 }; };
  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const opts = { runOpus, runGemini, now: () => d };
    const settle = async () => {
      for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    };

    getUsage({ home, git: noGit, usageReview: opts });
    await settle();
    assert.equal(opusCalls, 1);
    assert.equal(geminiCalls, 1);

    const recs = readUsageReviews(home);
    assert.equal(recs.length, 1, 'review record must be written even when inbox.json is damaged');
    assert.deepEqual(recs[0].sentCardIds, []);
    assert.match(String(recs[0].inboxError ?? ''), /inbox\.json cannot be read or parsed/);
    assert.ok(logged.some((m) => /usage-review:.*inbox\.json cannot be read or parsed/.test(m)), 'failed inbox read must be logged visibly');
    assert.equal(fs.readFileSync(path.join(home, 'inbox.json'), 'utf8'), '{damaged', 'damaged inbox.json stays intact');

    // Next poll shortly after must NOT re-run the paid providers.
    getUsage({ home, git: noGit, usageReview: { runOpus, runGemini, now: () => d + 60_000 } });
    await settle();
    assert.equal(opusCalls, 1, 'damaged inbox must not trigger a paid retry loop');
    assert.equal(geminiCalls, 1);
    assert.equal(readUsageReviews(home).length, 1);
  } finally {
    console.error = origError;
  }
});

test('usage review: scheduled check skips when interval is off', async () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d = Date.UTC(2026, 10, 9, 12);
  fs.writeFileSync(path.join(dir, 'rn-a.jsonl'),
    ev({ seq: 0, ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'x', role: 'worker' } }) +
    ev({ seq: 1, ts: d, type: 'turn_done', costUsd: 1 }));
  clearUsageCache();
  saveRunnerSettings({ usageReview: { interval: 'off' } }, home);
  let opusCalls = 0;
  const runOpus = async () => { opusCalls++; return { ok: true, text: 'o', ms: 1 }; };
  const runGemini = async () => ({ ok: true, text: 'g', ms: 1 });
  const u = getUsage({ home, git: noGit, usageReview: { runOpus, runGemini, now: () => d } });
  assert.equal(u.usageReview.interval, 'off');
  assert.equal(u.usageReview.inFlight, false);
  await new Promise((r) => setImmediate(r));
  assert.equal(opusCalls, 0);
  assert.deepEqual(readUsageReviews(home), []);
});

test('usage review: scheduled check does not fire while a review is in flight', async () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d = Date.UTC(2026, 10, 9, 12);
  fs.writeFileSync(path.join(dir, 'rn-a.jsonl'),
    ev({ seq: 0, ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'x', role: 'worker' } }) +
    ev({ seq: 1, ts: d, type: 'turn_done', costUsd: 1 }));
  clearUsageCache();
  let resolveOpus;
  let opusCalls = 0;
  const runOpus = () => { opusCalls++; return new Promise((r) => { resolveOpus = r; }); };
  const runGemini = async () => ({ ok: true, text: 'g', ms: 1 });
  const opts = { runOpus, runGemini, now: () => d };
  getUsage({ home, git: noGit, usageReview: opts });
  assert.equal(opusCalls, 1);
  const second = getUsage({ home, git: noGit, usageReview: opts });
  assert.equal(second.usageReview.inFlight, true);
  assert.equal(opusCalls, 1, 'in flight: no second spawn');
  resolveOpus({ ok: true, text: 'o', ms: 1 });
  await new Promise((r) => setImmediate(r));
  assert.equal(readUsageReviews(home).length, 1);
});

test('usage review: GET /usage-review returns the review state shape', async () => {
  const home = tmp();
  const call = async (method, url, body, opts = {}) => {
    let out;
    await handleProvidersApi({ method, url }, {}, { home, ...probeOpts, ...opts, readBody: async () => body, sendJson: (_r, code, data) => { out = { code, data }; } });
    return out;
  };
  const res = await call('GET', '/__vibesquad/providers/usage-review');
  assert.equal(res.code, 200);
  const ur = res.data.usageReview;
  assert.equal(ur.interval, '1d');
  assert.equal(ur.inFlight, false);
  assert.equal(ur.last, null);
  assert.equal(ur.nextAt, null);
  assert.deepEqual(ur.history, []);
  assert.equal(typeof ur.waitingForTurns, 'boolean');
});

test('usage review: POST /usage-review validates interval, persists it, and runNow triggers a manual review', async () => {
  const home = tmp();
  const call = async (method, url, body, opts = {}) => {
    let out;
    await handleProvidersApi({ method, url }, {}, { home, ...probeOpts, ...opts, readBody: async () => body, sendJson: (_r, code, data) => { out = { code, data }; } });
    return out;
  };
  const bad = await call('POST', '/__vibesquad/providers/usage-review', { interval: 'bogus' });
  assert.equal(bad.code, 400);
  assert.match(bad.data.error, /bad interval/);

  const ok = await call('POST', '/__vibesquad/providers/usage-review', { interval: '6h' });
  assert.equal(ok.code, 200);
  assert.equal(ok.data.usageReview.interval, '6h');
  assert.equal(loadRunnerSettings(home).usageReview.interval, '6h');

  const calls = [];
  const runOpus = async ({ prompt }) => { calls.push(['opus', prompt]); return { ok: true, text: 'route', ms: 1 }; };
  const runGemini = async ({ prompt }) => { calls.push(['gemini', prompt]); return { ok: true, text: 'tool', ms: 2 }; };
  const run = await call('POST', '/__vibesquad/providers/usage-review', { runNow: true }, { usageReview: { runOpus, runGemini, now: () => Date.UTC(2026, 10, 9, 12) } });
  assert.equal(run.code, 200);
  assert.equal(run.data.usageReview.inFlight, true, 'manual run started');
  await new Promise((r) => setImmediate(r));
  const recs = readUsageReviews(home);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].trigger, 'manual');
  assert.deepEqual(recs[0].opus, { ok: true, text: 'route', ms: 1 });
  assert.deepEqual(recs[0].gemini, { ok: true, text: 'tool', ms: 2 });
});

test('usage review: non-owner POST to /usage-review is rejected like other owner writes', async () => {
  const prevHome = process.env.VIBESQUAD_HOME;
  const home = tmp();
  process.env.VIBESQUAD_HOME = home;
  const { createVibesquadMiddleware } = await import('../server/vibesquad-api.mjs');
  const { createServer, request } = await import('node:http');
  const rootDir = path.resolve(import.meta.dirname, '..');
  const srv = createServer(createVibesquadMiddleware(rootDir));
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const port = srv.address().port;
  const post = () => new Promise((ok, fail) => {
    const req = request({ host: '127.0.0.1', port, path: '/__vibesquad/providers/usage-review', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => ok({ status: res.statusCode, body: JSON.parse(data || '{}') }));
    });
    req.on('error', fail);
    req.end(JSON.stringify({ interval: '2w' }));
  });
  try {
    const res = await post();
    assert.equal(res.status, 403);
    assert.equal(res.body.readOnly, true);
    assert.match(res.body.error, /read-only/);
    assert.equal(loadRunnerSettings(home).usageReview.interval, '1d', 'rejected before the handler: interval not persisted');
  } finally {
    await new Promise((ok) => srv.close(ok));
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
  }
});

// A spawnImpl that returns a child whose stdout/stderr/exit are driven by `emit(child)` on the next tick.
const reviewSpawn = (emit) => (file, args, opts) => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 4242;
  child.exitCode = null;
  process.nextTick(() => emit(child));
  return child;
};

test('usage review: oneShotReviewRun resolves ok:false with stderr tail on a nonzero exit', async () => {
  const res = await oneShotReviewRun('claude', ['-p'])({
    prompt: 'hi',
    spawnImpl: reviewSpawn((c) => { c.stderr.emit('data', 'boom: quota exceeded'); c.emit('exit', 1); }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'boom: quota exceeded');
});

test('usage review: oneShotReviewRun resolves text on exit 0', async () => {
  const res = await oneShotReviewRun('agy', ['-p'])({
    prompt: 'hi',
    spawnImpl: reviewSpawn((c) => { c.stdout.emit('data', 'route via gemini'); c.emit('exit', 0); }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.text, 'route via gemini');
});

test('usage review: oneShotReviewRun can collect usage printed by a failed command', async () => {
  const text = '{"total_cost_usd":0.001}';
  const res = await oneShotReviewRun('claude', ['-p'])({
    prompt: 'hi',
    captureFailureOutput: true,
    spawnImpl: reviewSpawn((child) => {
      child.emit('exit', 1);
      child.stdout.emit('data', text);
      child.emit('close', 1);
    }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'exit 1');
  assert.equal(res.text, text);
});

test('usage review: oneShotReviewRun nonzero exit with no stderr -> "exit <code>"', async () => {
  const res = await oneShotReviewRun('agy', ['-p'])({ prompt: 'hi', spawnImpl: reviewSpawn((c) => c.emit('exit', 2)) });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'exit 2');
});

// spawnImpl whose child has a stdin sink; records argv/opts/cwd contents.
const stdinSpawn = (rec, emit) => (file, args, opts) => {
  const child = reviewSpawn(emit)(file, args, opts);
  rec.args = args; rec.opts = opts; rec.stdin = '';
  child.stdin = new EventEmitter();
  child.stdin.end = (d) => { rec.stdin += d ?? ''; };
  if (opts?.cwd) { try { rec.fileInCwd = fs.readFileSync(path.join(opts.cwd, 'prompt.md'), 'utf8'); rec.cwd = opts.cwd; } catch { /* none */ } }
  return child;
};

test('usage review: oneShotReviewRun sends a >32k prompt on stdin, never argv', async () => {
  const rec = {};
  const prompt = 'x'.repeat(40_000);
  const res = await oneShotReviewRun('claude', ['-p'])({ prompt, spawnImpl: stdinSpawn(rec, (c) => { c.stdout.emit('data', 'ok'); c.emit('exit', 0); }) });
  assert.equal(res.ok, true);
  assert.equal(rec.stdin, prompt);
  assert.deepEqual(rec.args, ['-p']);
  assert.ok(!rec.args.some((a) => a.includes(prompt)));
});

test('usage review: oneShotReviewRun promptFile mode keeps the prompt out of argv, in prompt.md, and cleans up', async () => {
  const rec = {};
  const prompt = 'y'.repeat(40_000);
  const res = await oneShotReviewRun('agy', ['-p'], { promptFile: true })({ prompt, spawnImpl: stdinSpawn(rec, (c) => { c.stdout.emit('data', 'ok'); c.emit('exit', 0); }) });
  assert.equal(res.ok, true);
  assert.equal(rec.fileInCwd, prompt);
  assert.ok(rec.args.every((a) => a.length < 500));
  assert.equal(rec.args[0], '-p');
  assert.equal(fs.existsSync(rec.cwd), false, 'temp dir removed');
});

test('usage review: promptFile temp dir is removed when spawnImpl throws', async () => {
  const rec = {};
  const res = await oneShotReviewRun('agy', ['-p'], { promptFile: true })({ prompt: 'p', spawnImpl: (f, a, o) => { rec.cwd = o.cwd; rec.had = fs.existsSync(path.join(o.cwd, 'prompt.md')); throw new Error('spawn boom'); } });
  assert.equal(res.ok, false);
  assert.ok(rec.had);
  assert.equal(fs.existsSync(rec.cwd), false);
});

test('usage review: promptFile timeout cleans up, retrying on close if the dir was held', async () => {
  const rec = {};
  const res = await oneShotReviewRun('agy', ['-p'], { promptFile: true })({ prompt: 'p', timeoutMs: 20, spawnImpl: (f, a, o) => {
    const c = reviewSpawn(() => {})(f, a, o); rec.child = c; rec.cwd = o.cwd; return c;
  } });
  assert.equal(res.timedOut, true);
  {
    rec.child.emit('close', 1);
  }
  assert.equal(fs.existsSync(rec.cwd), false);
});

test('usage review: oneShotReviewRun stdin EPIPE resolves ok:false without crashing', async () => {
  const rec = {};
  const res = await oneShotReviewRun('claude', ['-p'])({ prompt: 'hi', spawnImpl: stdinSpawn(rec, (c) => c.stdin.emit('error', new Error('write EPIPE'))) });
  assert.equal(res.ok, false);
  assert.match(res.error, /EPIPE/);
});

// ---- idea-580: cap the spawn-storm list and keep the review prompt off argv ----

test('idea-580: buildUsageReviewPrompt caps the spawn-storm list at 20 with an "(+N more)" tail', () => {
  const storms = Array.from({ length: 25 }, (_, i) => ({ lane: `lane${i}`, role: 'worker', count: i + 1 }));
  const prompt = buildUsageReviewPrompt({ totals: { turns: 1 }, spawnStorms: storms }, { home: tmp(), promptPath: path.join(tmp(), 'missing.md'), warn: () => {} });
  assert.match(prompt, /Spawn storms: lane0\/worker x1; lane1\/worker x2; lane2\/worker x3/);
  assert.doesNotMatch(prompt, /lane20\/worker x21/);
  assert.doesNotMatch(prompt, /lane24\/worker x25/);
  assert.match(prompt, /\(\+5 more\)\./);
});

test('idea-580: 20 or fewer spawn storms list in full with no "(+N more)" tail', () => {
  const storms = Array.from({ length: 20 }, (_, i) => ({ lane: `lane${i}`, role: 'worker', count: i + 1 }));
  const prompt = buildUsageReviewPrompt({ totals: { turns: 1 }, spawnStorms: storms }, { home: tmp(), promptPath: path.join(tmp(), 'missing.md'), warn: () => {} });
  assert.match(prompt, /lane19\/worker x20/);
  assert.doesNotMatch(prompt, /more\)/);
});

test('usa-70: buildUsageReviewPrompt labels fan-out as normal parallel dispatch and omits it from Spawn storms', () => {
  const fanOut = [{ lane: 'usage', role: 'worker', count: 4, kind: 'fan-out' }, { lane: 'bug', role: 'worker', count: 3, kind: 'fan-out' }];
  const prompt = buildUsageReviewPrompt({ totals: { turns: 10 }, spawnStorms: [], spawnFanOut: fanOut }, { home: tmp(), promptPath: path.join(tmp(), 'missing.md'), warn: () => {} });
  assert.doesNotMatch(prompt, /Spawn storms:/);
  assert.match(prompt, /Parallel dispatch fan-out \(normal, not storms.*2 bursts \(7 spawns\)\./);
});

test('idea-580: the review prompt (storm list included) spawns over stdin, never argv', async () => {
  const rec = {};
  const storms = Array.from({ length: 100 }, (_, i) => ({ lane: `lane${i}`, role: 'worker', count: i + 1 }));
  const prompt = buildUsageReviewPrompt({ totals: { turns: 1 }, spawnStorms: storms }, { home: tmp(), promptPath: path.join(tmp(), 'missing.md'), warn: () => {} });
  assert.doesNotMatch(prompt, /lane99\/worker x100/, 'unbounded storm list is capped, not inlined');
  // Pad past the 32k argv cap to prove the transport carries it regardless of size.
  const overLimit = prompt + '\n' + 'z'.repeat(33_000);
  const res = await oneShotReviewRun('claude', ['-p'])({ prompt: overLimit, spawnImpl: stdinSpawn(rec, (c) => { c.stdout.emit('data', 'ok'); c.emit('exit', 0); }) });
  assert.equal(res.ok, true);
  assert.equal(rec.stdin, overLimit);
  assert.ok(!rec.args.some((a) => a.includes(overLimit)), 'prompt never rides argv');
});

test('usage review: POST runNow only accepts exactly true', async () => {
  const home = tmp();
  const call = async (method, url, body, opts = {}) => {
    let out;
    await handleProvidersApi({ method, url }, {}, { home, ...probeOpts, ...opts, readBody: async () => body, sendJson: (_r, code, data) => { out = { code, data }; } });
    return out;
  };
  let calls = 0;
  const runOpus = async () => { calls++; return { ok: true, text: 'o', ms: 1 }; };
  const runGemini = async () => ({ ok: true, text: 'g', ms: 1 });
  const res = await call('POST', '/__vibesquad/providers/usage-review', { runNow: 'yes' }, { usageReview: { runOpus, runGemini, now: () => Date.UTC(2026, 10, 9, 12) } });
  assert.equal(res.code, 200);
  assert.equal(res.data.usageReview.inFlight, false);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 0, 'runNow:"yes" is not true: no review started');
  assert.deepEqual(readUsageReviews(home), []);
});

test('usage review: manual Run-now is recorded as "manual" even when a scheduled run is also due', async () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d = Date.UTC(2026, 10, 10, 12);
  fs.writeFileSync(path.join(dir, 'rn-a.jsonl'),
    ev({ seq: 0, ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'x', role: 'worker' } }) +
    ev({ seq: 1, ts: d, type: 'turn_done', costUsd: 1 }));
  clearUsageCache();
  const call = async (method, url, body, opts = {}) => {
    let out;
    await handleProvidersApi({ method, url }, {}, { home, ...probeOpts, ...opts, readBody: async () => body, sendJson: (_r, code, data) => { out = { code, data }; } });
    return out;
  };
  const runOpus = async () => ({ ok: true, text: 'o', ms: 1 });
  const runGemini = async () => ({ ok: true, text: 'g', ms: 1 });
  const res = await call('POST', '/__vibesquad/providers/usage-review', { runNow: true }, { usageReview: { runOpus, runGemini, now: () => d } });
  assert.equal(res.code, 200);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const recs = readUsageReviews(home);
  assert.equal(recs.length, 1, 'exactly one review, not a scheduled one plus a manual one');
  assert.equal(recs[0].trigger, 'manual');
});

// ---- usa-9: review-context enrichment (log signals, error rollups, prompt context) ----

/** Write a vs-log entry (shape: { ts, agent, lane, type, text }) into <home>/logs/<file>.jsonl or <home>/teams/<t>/log.jsonl. */
const writeLog = (home, file, e) => {
  const p = path.join(home, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify(e) + '\n');
};
const L_ENTRY = (ts, agent, lane, type, text) => ({ ts: new Date(ts).toISOString(), agent, lane, type, text, refs: [] });

test('usage review context: readUsageLogSignals harvests @usa/usage notes, friction, and mcp-alias counts with sinceMs filtering', () => {
  const home = tmp();
  const t0 = Date.UTC(2026, 10, 7, 12);
  // notes
  writeLog(home, 'logs/vibesquad--usage.jsonl', L_ENTRY(t0, 'rn-lead', 'usage', 'decision', '@usa: shift implementation to Gemini'));
  writeLog(home, 'logs/vibesquad--usage.jsonl', L_ENTRY(t0 + 1000, 'rn-buddy', 'usage', 'metric', 'spawn-timing new-buddy total=10ms'));
  writeLog(home, 'logs/vibesquad--other.jsonl', L_ENTRY(t0 + 2000, 'rn-x', 'other', 'handoff', '@usa plan ready for review'));
  // plugin metric noise (usage lane) must NOT become a note
  writeLog(home, 'logs/vibesquad--usage.jsonl', L_ENTRY(t0 + 3000, 'plugin', 'usage', 'metric', 'hook-timing hook=before.agent.create total=21'));
  writeLog(home, 'logs/vibesquad--usage.jsonl', L_ENTRY(t0 + 4000, 'plugin', 'usage', 'metric', 'prompt-injection role=worker chars=5'));
  // friction
  writeLog(home, 'logs/vibesquad--other.jsonl', L_ENTRY(t0 + 5000, 'rn-w', 'other', 'blocker', 'gemini turn cap hit'));
  writeLog(home, 'logs/vibesquad--other.jsonl', L_ENTRY(t0 + 6000, 'rn-w2', 'other', 'done', 'FAIL: merge conflict on unit-x'));
  writeLog(home, 'logs/vibesquad--other.jsonl', L_ENTRY(t0 + 7000, 'rn-w3', 'other', 'metric', 'restart-feedback: good (from X -> Y)'));
  writeLog(home, 'logs/vibesquad--other.jsonl', L_ENTRY(t0 + 8000, 'rn-ld', 'other', 'decision', 'gemini queue jam -> re-dispatch'));
  // mcp-alias counts (compact, not note lines)
  writeLog(home, 'logs/vibesquad--art.jsonl', L_ENTRY(t0 + 9000, 'rn-a', 'art-direction', 'metric', 'mcp-alias: tool=create_agent caller=rn-a lane=art-direction'));
  writeLog(home, 'logs/vibesquad--art.jsonl', L_ENTRY(t0 + 10000, 'rn-b', 'art-direction', 'metric', 'mcp-alias: tool=create_agent caller=rn-b lane=art-direction'));
  writeLog(home, 'logs/vibesquad--uib.jsonl', L_ENTRY(t0 + 11000, 'rn-c', 'ui-bois', 'metric', 'mcp-alias: tool=send_agent_prompt caller=rn-c lane=ui-bois'));
  // duplicate of the first note landing in the teams log too -> deduped
  writeLog(home, 'teams/vibesquad/log.jsonl', L_ENTRY(t0, 'rn-lead', 'usage', 'decision', '@usa: shift implementation to Gemini'));

  const s = readUsageLogSignals(home, { sinceMs: null });
  assert.equal(s.notes.length, 3, 'notes = @usa or usage-lane, plugin noise excluded, deduped');
  assert.deepEqual(s.notes.map((n) => n.type).sort(), ['decision', 'handoff', 'metric']);
  assert.ok(s.notes.some((n) => n.type === 'decision' && n.text.startsWith('@usa: shift implementation')), 'decision @usa note harvested');
  assert.ok(s.notes.some((n) => n.type === 'handoff' && n.text.includes('@usa plan ready')), 'handoff @usa note harvested');
  assert.ok(s.notes.some((n) => n.type === 'metric' && n.text.startsWith('spawn-timing')), 'usage-lane metric note harvested');
  assert.ok(!s.notes.some((n) => n.text.includes('hook-timing') || n.text.includes('prompt-injection')), 'plugin metric noise excluded');
  assert.deepEqual(s.friction.map((f) => f.type).sort(), ['blocker', 'decision', 'done', 'metric'], 'blocker + FAIL done + restart-feedback(metric) + cap decision');
  assert.ok(s.friction.some((f) => f.type === 'metric' && f.text.startsWith('restart-feedback:')), 'restart-feedback classified as friction');
  assert.deepEqual(s.mcpAlias, [
    { tool: 'create_agent', lane: 'art-direction', count: 2 },
    { tool: 'send_agent_prompt', lane: 'ui-bois', count: 1 },
  ], 'mcp-alias compact counts grouped by tool+lane');

  // sinceMs filtering: only entries strictly after t0+8500 survive
  const s2 = readUsageLogSignals(home, { sinceMs: t0 + 8500 });
  assert.deepEqual(s2.notes, [], 'no note after the cut');
  assert.deepEqual(s2.friction, [], 'no friction after the cut');
  assert.deepEqual(s2.mcpAlias, [
    { tool: 'create_agent', lane: 'art-direction', count: 2 },
    { tool: 'send_agent_prompt', lane: 'ui-bois', count: 1 },
  ], 'mcp-alias hits after the cut survive');

  assert.deepEqual(readUsageLogSignals(path.join(home, 'does-not-exist')), { notes: [], friction: [], mcpAlias: [], spawnHygiene: [], templateDrift: [] }, 'missing dirs -> empty');
});

test('usage review context: error events and error exits roll up to byProfile.errorCount and recentErrors', () => {
  const home = tmp();
  clearUsageCache();
  const d = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-e1', [
    { ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: d + 1000, type: 'error', message: 'boom A' },
    { ts: d + 2000, type: 'exit', code: null, error: 'boom B' },
    { ts: d + 3000, type: 'exit', code: 0 }, // clean exit: not an error
  ]);
  writeAgent(home, 'rn-e2', [
    { ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: d + 1000, type: 'exit', code: 1, error: 'nonzero exit' },
  ]);
  const u = getUsage({ home, git: () => '' });
  const sonnet = byProfileOf(u, 'Implement - Sonnet');
  assert.equal(sonnet.errorCount, 3, 'rn-e1: error + error-exit (clean exit not counted); rn-e2: error-exit');
  assert.equal(u.recentErrors.length, 2);
  const byId = Object.fromEntries(u.recentErrors.map((e) => [e.agentId, e]));
  assert.equal(byId['rn-e1'].message, 'boom B', 'lastError is the most recent error message');
  assert.equal(byId['rn-e1'].errors, 2);
  assert.equal(byId['rn-e2'].message, 'nonzero exit');
  assert.equal(byId['rn-e2'].profile, 'Implement - Sonnet');
  assert.ok(u.recentErrors[0].agentId === 'rn-e2' || u.recentErrors[0].agentId === 'rn-e1', 'ordered by last error time');
});

test('usage review context: prompt includes @usa notes, friction, mcp-alias counts, profile catalog, and turn caps', async () => {
  const home = tmp();
  const t0 = Date.UTC(2026, 10, 7, 12);
  writeLog(home, 'logs/vibesquad--usage.jsonl', L_ENTRY(t0, 'rn-lead', 'usage', 'decision', '@usa: shift implementation to Gemini'));
  writeLog(home, 'logs/vibesquad--other.jsonl', L_ENTRY(t0 + 1000, 'rn-w', 'other', 'blocker', 'gemini turn cap hit'));
  writeLog(home, 'logs/vibesquad--art.jsonl', L_ENTRY(t0 + 2000, 'rn-a', 'art-direction', 'metric', 'mcp-alias: tool=create_agent caller=rn-a lane=art-direction'));
  const prev = process.env.VS_RUNNER_TURN_CAP_CLAUDE;
  process.env.VS_RUNNER_TURN_CAP_CLAUDE = '7';
  try {
    const prompts = [];
    const runOpus = async ({ prompt }) => { prompts.push(prompt); return { ok: true, text: 'o', ms: 1 }; };
    const runGemini = async () => ({ ok: true, text: 'g', ms: 1 });
    await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 3, costUsd: 1.25 }, recentErrors: [{ agentId: 'rn-e', profile: 'Implement - Sonnet', message: 'boom' }] }, runOpus, runGemini });
    const prompt = prompts[0];
    assert.match(prompt, /@usa: shift implementation to Gemini/, 'harvested @usa note in the prompt');
    assert.match(prompt, /Recent friction signals:/, 'friction section present');
    assert.match(prompt, /gemini turn cap hit/, 'blocker text in the prompt');
    assert.match(prompt, /mcp-alias tool hits: create_agent@art-direction x1/, 'mcp-alias counts in the prompt');
    assert.match(prompt, /Recent agent errors:/, 'recent errors section present');
    assert.match(prompt, /Implement - Sonnet \(rn-e\): boom/, 'error message in the prompt');
    assert.match(prompt, /Active profiles: .*Lead - Claude \(lead\/claude\/claude-opus-5-5\)/, 'profile catalog in the prompt');
    assert.match(prompt, /Runner turn caps: .*claude=7/, 'turn caps (env-overridden) in the prompt');
  } finally {
    if (prev === undefined) delete process.env.VS_RUNNER_TURN_CAP_CLAUDE;
    else process.env.VS_RUNNER_TURN_CAP_CLAUDE = prev;
  }
});

// ---------------------------------------------------------------- usa-10: benchmark ledger, A/B workflow, savings, cohorts, floor

test('usa-10 root cause: Windows-style worktree cwd (backslash + case) attributes merged units', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  // backslash worktree path + a case mismatch on the directory name vs the branch name
  writeAgent(home, 'rn-w1', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: 'C:\\Users\\dev\\AppData\\Local\\VibeSquad\\worktrees\\VibeSquad\\Unit-Foo', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-w2', [
    { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'g', cwd: 'C:/Users/dev/AppData/Local/VibeSquad/worktrees/VibeSquad/unit-bar', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Gemini' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 2 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm2\n';
    if (args[0] === 'log') return [
      L('m2', 'm1 b2', sec(T0 + 100000), "Merge branch 'unit-bar' (@usa)"),
      L('b2', 'm1', sec(T0 + 90000), 'feat (@usa)'),
      L('m1', 'a1 b1', sec(T0 + 50000), "Merge branch 'unit-foo' (@usa)"),
      L('b1', 'a1', sec(T0 + 40000), 'feat (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const byUnit = Object.fromEntries(u.merged.units.map((x) => [x.unit, x]));
  assert.equal(byUnit['unit-foo'].implementerAgentId, 'rn-w1', 'backslash cwd basename, case-insensitive match');
  assert.equal(byUnit['unit-bar'].implementerAgentId, 'rn-w2', 'forward-slash cwd basename');
  assert.equal(byProfileOf(u, 'Implement - Sonnet').mergedUnits, 1);
  assert.equal(byProfileOf(u, 'Implement - Gemini').mergedUnits, 1);
});

test('usa-10: readMergedUnits parses --first-parent --numstat into locAdded/locDeleted/filesChanged', () => {
  const M1 = 'a'.repeat(40), A1 = 'b'.repeat(40), B1 = 'c'.repeat(40), ROOT = 'd'.repeat(40);
  const git = (args) => {
    if (args[0] === 'rev-parse') return `${M1}\n`;
    if (args.includes('--numstat')) {
      return [M1, '10\t2\tsrc/a.ts', '3\t0\tsrc/b.ts', '', A1, '1\t1\tx', ''].join('\n');
    }
    return [
      L(M1, `${A1} ${B1}`, '1793000000', "Merge branch 'unit-x' (@usa)"),
      L(B1, A1, '1793000050', 'feat (@usa) review r2'),
      L(A1, ROOT, '1793000010', 'mainline'),
      L(ROOT, '', '1793000000', 'init'),
    ].join('\n');
  };
  const units = readMergedUnits(git);
  const u = units.find((x) => x.sha === M1);
  assert.equal(u.locAdded, 13);
  assert.equal(u.locDeleted, 2);
  assert.equal(u.filesChanged, 2);
});

test('idea-3645: numstat timeout keeps last-good LOC per sha, marks new units unknown, and is not cached', () => {
  const M1 = 'a'.repeat(40), M2 = 'e'.repeat(40), A1 = 'b'.repeat(40), B1 = 'c'.repeat(40), B2 = 'f'.repeat(40), ROOT = 'd'.repeat(40);
  let head = M1;
  let numstatFails = false;
  let numstatCalls = 0;
  const git = (args) => {
    if (args[0] === 'rev-parse') return `${head}\n`;
    if (args.includes('--numstat')) {
      numstatCalls += 1;
      if (numstatFails) throw new Error('ETIMEDOUT');
      if (head === M1) return [M1, '10\t2\tsrc/a.ts', ''].join('\n');
      return [M2, '7\t3\tsrc/b.ts', '', M1, '10\t2\tsrc/a.ts', ''].join('\n');
    }
    const base = [
      L(M1, `${A1} ${B1}`, '1793000000', "Merge branch 'unit-x' (@usa)"),
      L(B1, A1, '1793000050', 'feat x (@usa)'),
      L(A1, ROOT, '1793000010', 'mainline'),
      L(ROOT, '', '1793000000', 'init'),
    ];
    if (head === M1) return base.join('\n');
    return [L(M2, `${M1} ${B2}`, '1793000100', "Merge branch 'unit-y' (@usa)"), L(B2, M1, '1793000090', 'feat y (@usa)'), ...base].join('\n');
  };

  // First call caches M1 with complete LOC.
  const first = readMergedUnits(git);
  assert.equal(first.find((x) => x.sha === M1).locAdded, 10);
  assert.equal(first.find((x) => x.sha === M1).locIncomplete, undefined);

  // HEAD advances to M2 and numstat times out: M1 keeps last-good LOC, M2 is unknown (locIncomplete: true).
  head = M2;
  numstatFails = true;
  const failed = readMergedUnits(git);
  const m1AfterFail = failed.find((x) => x.sha === M1);
  const m2AfterFail = failed.find((x) => x.sha === M2);
  assert.equal(m1AfterFail.locAdded, 10, 'M1 keeps its last-good LOC');
  assert.equal(m1AfterFail.locDeleted, 2);
  assert.equal(m1AfterFail.locIncomplete, undefined);
  assert.equal(m2AfterFail.locIncomplete, true, 'M2 stays unknown rather than cached 0');

  // Next call at the SAME HEAD retries numstat (failure was not cached) and fills in M2.
  numstatFails = false;
  const callsBeforeRetry = numstatCalls;
  const recovered = readMergedUnits(git);
  assert.equal(numstatCalls, callsBeforeRetry + 1, 'numstat failure must not be cached');
  const m2Recovered = recovered.find((x) => x.sha === M2);
  assert.equal(m2Recovered.locAdded, 7);
  assert.equal(m2Recovered.locDeleted, 3);
  assert.equal(m2Recovered.locIncomplete, undefined);

  // Once complete, repeated calls hit cache.
  const callsAfterCache = numstatCalls;
  readMergedUnits(git);
  assert.equal(numstatCalls, callsAfterCache, 'complete result is cached');
});

test('usa-94: ledger day rows carry byPool (Go vs DeepSeek API vs claude) and byProvider is unchanged; old rows without byPool read', () => {
  const row = (provider, model, o = {}) => ({ day: '2026-11-09', lane: 'usage', provider, model, turns: 2, costUsd: 1, inputTokens: 100, outputTokens: 10, agents: 1, ...o });
  const rows = [
    row('opencode', 'deepseek/deepseek-v4-pro', { agents: 1 }),
    row('opencode', 'opencode-go/deepseek-v4-pro', { costUsd: 0, inputTokens: 300, outputTokens: 30 }),
    row('opencode', 'opencode-go/glm-5', { costUsd: 0, inputTokens: 50, outputTokens: 5 }),
    row('claude', 'claude-opus-5-5', { costUsd: 4 }),
  ];
  const ids = new Map([
    ['opencode|deepseek/deepseek-v4-pro|usage|2026-11-09', new Set(['rn-1'])],
    ['opencode|opencode-go/deepseek-v4-pro|usage|2026-11-09', new Set(['rn-2'])],
    ['opencode|opencode-go/glm-5|usage|2026-11-09', new Set(['rn-3'])],
    ['claude|claude-opus-5-5|usage|2026-11-09', new Set(['rn-4'])],
  ]);
  const snap = buildLedgerSnapshot([], rows, ids);
  const day = snap.find((r) => r.kind === 'day');
  assert.deepEqual(Object.keys(day.byProvider).sort(), ['claude', 'opencode']);
  assert.equal(day.byProvider.opencode.totalTokens, 110 + 330 + 55, 'all opencode runs still fold into byProvider.opencode');
  assert.equal(day.byPool.opencode.totalTokens, 110, 'direct DeepSeek API key = opencode');
  assert.equal(day.byPool.opencode.runs, 1);
  assert.equal(day.byPool['opencode-go'].totalTokens, 330 + 55, 'Go pool split out');
  assert.equal(day.byPool['opencode-go'].runs, 2);
  assert.equal(day.byPool['opencode-go'].costUsd, 0);
  assert.equal(day.byPool.claude.costUsd, 4);
  for (const k of ['turns', 'costUsd', 'totalTokens']) assert.equal(Object.values(day.byPool).reduce((a, x) => a + x[k], 0), Object.values(day.byProvider).reduce((a, x) => a + x[k], 0), `byPool ${k} sums to byProvider`);
  // an old day row (no byPool) syncs, reads, and folds without error
  const home = tmp();
  fs.mkdirSync(path.join(home, 'runner'), { recursive: true });
  fs.writeFileSync(path.join(home, 'runner', 'usage-ledger.jsonl'), JSON.stringify({ kind: 'day', day: '2026-10-01', costUsd: 1, inputTokens: 10, outputTokens: 1, turns: 3, byProvider: { claude: { turns: 3, costUsd: 1, totalTokens: 11 } } }) + '\n');
  const old = readUsageLedger(home);
  assert.equal(old.length, 1);
  assert.equal(old[0].byPool, undefined);
  assert.equal(syncUsageLedger(home, snap, () => Date.UTC(2026, 10, 10, 12)), 1, 'new day appended; old row untouched');
  const after = readUsageLedger(home);
  assert.equal(after[0].byPool, undefined, 'past row not rewritten');
  assert.ok(after[1].byPool['opencode-go']);
});

test('usa-94 r1: byPool.runs = distinct agent ids per pool/day; agy-claude pool split from Gemini', () => {
  const row = (provider, model, lane, o = {}) => ({ day: '2026-11-09', lane, provider, model, turns: 1, costUsd: 1, inputTokens: 10, outputTokens: 1, agents: 1, ...o });
  const k = (r) => `${r.provider}|${r.model}|${r.lane}|${r.day}`;
  const a = row('claude', 'claude-opus-5-5', 'usage', { agents: 4 });
  const solo = row('claude', 'claude-sonnet-5-5', 'usage');
  const solo2 = row('claude', 'claude-sonnet-5-5', 'bug'); // same agent id as solo: one agent in two lanes
  const agy1 = row('antigravity-cli', 'claude-opus-5-5', 'usage');
  const agy2 = row('antigravity-cli', 'gemini-3-pro', 'usage');
  const ids = new Map([
    [k(a), new Set(['a1', 'a2', 'a3', 'a4'])],
    [k(solo), new Set(['a1'])], // a1 also appears in the opus bucket: shared agent counted once
    [k(solo2), new Set(['a1'])],
    [k(agy1), new Set(['g1'])],
    [k(agy2), new Set(['g2'])],
  ]);
  const day = buildLedgerSnapshot([], [a, solo, solo2, agy1, agy2], ids).find((r) => r.kind === 'day');
  assert.equal(day.byPool.claude.runs, 4, '4 agents (a1 spans three buckets) = 4 runs');
  assert.equal(day.byPool['agy-claude'].runs, 1);
  assert.equal(day.byPool['antigravity-cli'].runs, 1, 'Gemini-on-agy stays in its runner pool');
  const only = buildLedgerSnapshot([], [solo, solo2], new Map([[k(solo), new Set(['x'])], [k(solo2), new Set(['x'])]])).find((r) => r.kind === 'day');
  assert.equal(only.byPool.claude.runs, 1, 'one agent in two lanes = 1 run');
  for (const key of ['turns', 'costUsd', 'totalTokens']) assert.equal(Object.values(day.byPool).reduce((s, x) => s + x[key], 0), Object.values(day.byProvider).reduce((s, x) => s + x[key], 0));
});

test('usa-10: usage-ledger write/read/fold, idempotent sync, no double count, forbidden-home guard', () => {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const d = Date.UTC(2026, 10, 9, 12);
  const now = () => Date.UTC(2026, 10, 10, 12); // today UTC = 2026-11-10, so 2026-11-09 is a completed day
  fs.writeFileSync(path.join(dir, 'rn-a.jsonl'),
    ev({ seq: 0, ts: d, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'x', role: 'worker' } }) +
    ev({ seq: 1, ts: d, type: 'turn_done', costUsd: 1 }));
  clearUsageCache();

  getUsage({ home, git: noGit, now });
  let ledger = readUsageLedger(home);
  assert.ok(ledger.some((r) => r.kind === 'day' && r.day === '2026-11-09'), 'completed day record synced');
  assert.equal(ledger.filter((r) => r.kind === 'day' && r.day === '2026-11-09').length, 1, 'one day record');

  const before = fs.readFileSync(path.join(home, 'runner', 'usage-ledger.jsonl'), 'utf8');
  getUsage({ home, git: noGit, now });
  assert.equal(fs.readFileSync(path.join(home, 'runner', 'usage-ledger.jsonl'), 'utf8'), before, 'idempotent sync');
  assert.equal(getUsage({ home, git: noGit, now }).totals.turns, 1, 'raw day not double counted');

  // A ledger day absent from raw agent logs is folded back into totals + byDay.
  fs.appendFileSync(path.join(home, 'runner', 'usage-ledger.jsonl'),
    JSON.stringify({ kind: 'day', day: '2026-11-01', costUsd: 2, totalTokens: 200, inputTokens: 100, outputTokens: 100, turns: 2, unitsMerged: 0, locChanged: 0, byProvider: {} }) + '\n');
  const u = getUsage({ home, git: noGit, now });
  assert.equal(u.totals.turns, 3, 'folded day turns added (1 raw + 2 ledger)');
  assert.ok(u.byDay.some((r) => r.day === '2026-11-01'), 'folded day appears in byDay');

  withFakeRealHome((fakeReal) => {
    assert.equal(syncUsageLedger(fakeReal, [{ kind: 'day', day: '2099-01-01', turns: 1 }]), 0, 'forbidden real home: no write');
    assert.deepEqual(fs.readdirSync(fakeReal), [], 'forbidden real home: nothing created');
  });
});

test('usa-10: syncUsageLedger only writes completed days (day < today UTC)', () => {
  const home = tmp();
  const now = () => Date.UTC(2026, 10, 10, 12); // today UTC = 2026-11-10
  const written = syncUsageLedger(home, [
    { kind: 'day', day: '2026-11-09', turns: 1, costUsd: 1, totalTokens: 0, inputTokens: 0, outputTokens: 0, unitsMerged: 0, locChanged: 0, byProvider: {} },
    { kind: 'day', day: '2026-11-10', turns: 2, costUsd: 2, totalTokens: 0, inputTokens: 0, outputTokens: 0, unitsMerged: 0, locChanged: 0, byProvider: {} },
    { kind: 'day', day: '2026-11-11', turns: 3, costUsd: 3, totalTokens: 0, inputTokens: 0, outputTokens: 0, unitsMerged: 0, locChanged: 0, byProvider: {} },
  ], now);
  assert.equal(written, 1, 'only the completed (past) day is written');
  assert.deepEqual(readUsageLedger(home).map((r) => r.day), ['2026-11-09']);
});

test('usa-10: workflowMode from [wf:] tag wins, else derived from provider/profile', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-dsp', [
    { ts: T0, type: 'created', provider: 'opencode', model: 'deepseek/deepseek-v4-pro', cwd: '/worktrees/unit-a', meta: { lane: 'usage', role: 'worker', profile: 'Work Order - DSP' } },
    { ts: T0 + 1000, type: 'turn_done' },
  ]);
  writeAgent(home, 'rn-sonnet', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-b', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-gemini', [
    { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: '/worktrees/unit-c', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Gemini' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm4\n';
    if (args[0] === 'log') return [
      L('m4', 'm3 b4', sec(T0 + 400000), "Merge branch 'unit-c' (@usa) [wf:gemini]"),
      L('b4', 'm3', sec(T0 + 300000), 'feat (@usa)'),
      L('m3', 'm2 b3', sec(T0 + 300000), "Merge branch 'unit-b' (@usa) [wf:sonnet]"),
      L('b3', 'm2', sec(T0 + 200000), 'feat (@usa) review r1'),
      L('m2', 'm1 b2', sec(T0 + 200000), "Merge branch 'unit-a' (@usa)"),
      L('b2', 'm1', sec(T0 + 100000), 'feat (@usa) review r2'),
      L('m1', 'a1 b1', sec(T0 + 100000), "Merge branch 'unit-d' (@usa)"),
      L('b1', 'a1', sec(T0 + 50000), 'feat (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const mode = Object.fromEntries(u.byWorkflow.map((w) => [w.workflowMode, w]));
  assert.equal(mode['deepseek/deepseek-v4-pro · normal -> gemini-review']?.units, 1, 'DSP implementer derived dsp+gemini-review');
  assert.equal(mode['sonnet']?.units, 1, '[wf:sonnet] tag kept as the mode');
  assert.equal(mode['gemini']?.units, 1, '[wf:gemini] tag kept as the mode');
  assert.equal(mode['unattributed']?.units, 1, 'unit without implementer or tag');
  assert.equal(mode['deepseek/deepseek-v4-pro · normal -> gemini-review'].costPerUnit, 0, 'DSP cost unknown (no turn_done cost)');
  assert.equal(mode['deepseek/deepseek-v4-pro · normal -> gemini-review'].costCoverage, 0, 'non-Claude cost marked unknown');
  assert.equal(mode['sonnet'].costCoverage, 1, 'Claude cost known');
});

test('usa-10: savings baseline formulas (all-Opus routing, context isolation, parallel speedup)', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-w', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/worktrees/unit-a', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0, type: 'status', status: 'running' },
    { ts: T0 + 1000, type: 'usage', inputTokens: 10000, outputTokens: 1000 },
    { ts: T0 + 2000, type: 'status', status: 'idle' },
    { ts: T0 + 2000, type: 'turn_done', costUsd: 0.02 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm1\n';
    if (args[0] === 'log') return [
      L('m1', 'a1 b1', sec(T0 + 50000), "Merge branch 'unit-a' (@usa)"),
      L('b1', 'a1', sec(T0 + 40000), 'feat (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const s = u.savings;
  // usa-31: no Opus rows -> fallback $0.85/MT blended input; unsplit 10000 in * 0.85 + 1000 out * $25 = 0.0085 + 0.025 = 0.0335
  assert.equal(s.effectiveOpusInPerMt, 0.85);
  assert.ok(Math.abs(s.soloOpusBaselineUsd - 0.0335) < 1e-9, `baseline ${s.soloOpusBaselineUsd}`);
  assert.ok(Math.abs(s.actualCostUsd - 0.02) < 1e-9);
  assert.ok(Math.abs(s.routingSavingsUsd - 0.0135) < 1e-9);
  assert.equal(s.contextSavingsTokens, 0, 'monolithic 5000 (1*brief) vs 10000 actual input: no savings');
  assert.equal(s.monolithicBaselineTokens, 5000);
  assert.equal(s.parallelSpeedup, 1, 'working 2000ms over span 2000ms');
});

// ---- usa-31: honest savings + cache-token split
const savingsUsage = (agents, fn = () => {}) => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  for (const a of agents) {
    writeAgent(home, a.id, [
      { ts: T0, type: 'created', provider: 'claude', model: a.model, cwd: '/w/unit-' + a.id, meta: { lane: 'usage', role: 'worker', profile: 'p' } },
      { ts: T0 + 1000, type: 'usage', ...a.usage },
      { ts: T0 + 2000, type: 'turn_done', costUsd: a.cost },
    ]);
  }
  fn(home);
  return getUsage({ home, git: () => '', laneCodes: { usa: 'usage' } });
};

test('usa-31: a row already on Opus saves $0 (baseline = actual cost)', () => {
  const u = savingsUsage([{ id: 'o', model: 'claude-opus-5-5', usage: { inputTokens: 100000, outputTokens: 1000 }, cost: 0.3 }]);
  assert.equal(u.savings.routingSavingsUsd, 0);
  assert.ok(Math.abs(u.savings.soloOpusBaselineUsd - 0.3) < 1e-9);
});

test('usa-31: empirical Opus blended rate from Opus rows; clamped to [0.5, 5]; fallback 0.85 without Opus rows', () => {
  // (0.30 - 1000*25/1e6) = 0.275 over 100k input = $2.75/MT
  const mid = savingsUsage([{ id: 'o', model: 'claude-opus-5-5', usage: { inputTokens: 100000, outputTokens: 1000 }, cost: 0.3 }]);
  assert.equal(mid.savings.effectiveOpusInPerMt, 2.75);
  const hi = savingsUsage([{ id: 'o', model: 'claude-fable-5-2', usage: { inputTokens: 1000, outputTokens: 10 }, cost: 10 }]);
  assert.equal(hi.savings.effectiveOpusInPerMt, 5, 'clamped to the fresh-input rate');
  const lo = savingsUsage([{ id: 'o', model: 'claude-opus-5-5', usage: { inputTokens: 1000000, outputTokens: 10 }, cost: 0.01 }]);
  assert.equal(lo.savings.effectiveOpusInPerMt, 0.5, 'clamped to the cache-read rate');
  const none = savingsUsage([{ id: 's', model: 'claude-sonnet-5-5', usage: { inputTokens: 1000, outputTokens: 10 }, cost: 0.001 }]);
  assert.equal(none.savings.effectiveOpusInPerMt, 0.85);
});

test('usa-31: split tokens priced at tier rates, unsplit at the empirical rate, baseline never below actual cost', () => {
  const split = savingsUsage([{ id: 's', model: 'claude-sonnet-5-5', usage: { inputTokens: 1000000, outputTokens: 100000, freshInputTokens: 100000, cacheReadTokens: 800000, cacheWriteTokens: 100000 }, cost: 1 }]);
  // 0.1M*5 + 0.8M*0.5 + 0.1M*6.25 + 0.1M*25 = 0.5 + 0.4 + 0.625 + 2.5 = 4.025
  assert.ok(Math.abs(split.savings.soloOpusBaselineUsd - 4.025) < 1e-9, `baseline ${split.savings.soloOpusBaselineUsd}`);
  assert.ok(Math.abs(split.savings.routingSavingsUsd - 3.025) < 1e-9);
  assert.equal(split.savings.cacheReadTokens, 800000);
  assert.equal(split.savings.cacheWriteTokens, 100000);
  // partial split: 600k unsplit remainder priced at empirical (fallback 0.85)
  const part = savingsUsage([{ id: 's', model: 'claude-sonnet-5-5', usage: { inputTokens: 1000000, outputTokens: 0, freshInputTokens: 400000 }, cost: 0.1 }]);
  assert.ok(Math.abs(part.savings.soloOpusBaselineUsd - (2 + 0.6 * 0.85)) < 1e-9);
  // cheap non-Opus run whose Opus price would be below its actual cost: clamped, saves $0
  const clamp = savingsUsage([{ id: 's', model: 'claude-sonnet-5-5', usage: { inputTokens: 1000, outputTokens: 0 }, cost: 5 }]);
  assert.equal(clamp.savings.routingSavingsUsd, 0);
  assert.equal(clamp.savings.soloOpusBaselineUsd, 5);
});

test('usa-31: old logs/ledger days without the split still load as 0 and fold into totals', () => {
  const u = savingsUsage([{ id: 's', model: 'claude-sonnet-5-5', usage: { inputTokens: 500, outputTokens: 5 }, cost: 0.001 }], (home) => {
    fs.writeFileSync(path.join(home, 'runner', 'usage-ledger.jsonl'), JSON.stringify({ kind: 'day', day: '2026-10-01', costUsd: 1, inputTokens: 1000000, outputTokens: 1000, turns: 3 }) + '\n');
  });
  assert.equal(u.totals.cacheReadTokens, 0);
  assert.equal(u.totals.freshInputTokens, 0);
  assert.ok(u.totals.inputTokens >= 1000500, 'folded day tokens counted');
  assert.equal(u.savings.cacheReadTokens, 0);
});

test('usa-31: usage events carry the cache split into rows/totals and the ledger day record', () => {
  const u = savingsUsage([{ id: 's', model: 'claude-sonnet-5-5', usage: { inputTokens: 1000, outputTokens: 5, freshInputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 100 }, cost: 0.001 }]);
  assert.equal(u.totals.freshInputTokens, 100);
  assert.equal(u.totals.cacheReadTokens, 800);
  assert.equal(u.totals.cacheWriteTokens, 100);
  assert.equal(u.rows[0].cacheReadTokens, 800);
});

test('usa-107: ACP and Claude cache splits reach usage export, Opus savings, and the ledger', async () => {
  const home = tmp();
  clearUsageCache();
  const ts = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-acp', [
    { ts, type: 'created', provider: 'codex', model: 'gpt-5.4', meta: { lane: 'usage', role: 'worker' } },
    { ts, type: 'usage', inputTokens: 1000000, outputTokens: 20000, cachedReadTokens: 700000, cachedWriteTokens: 100000 },
    { ts, type: 'turn_done', costUsd: 0.5 },
  ]);
  writeAgent(home, 'rn-claude', [
    { ts, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', meta: { lane: 'usage', role: 'worker' } },
    { ts, type: 'usage', inputTokens: 500000, outputTokens: 10000, freshInputTokens: 50000, cacheReadTokens: 400000, cacheWriteTokens: 50000 },
    { ts, type: 'turn_done', costUsd: 0.5 },
  ]);

  const exportUsage = async () => {
    let usage;
    await handleProvidersApi({ method: 'GET', url: '/__vibesquad/providers/usage-export?format=json' }, {}, {
      home, ...probeOpts, sendJson: (_res, code, data) => { assert.equal(code, 200); usage = data; },
    });
    return usage;
  };
  const split = (row) => [row.freshInputTokens, row.cacheReadTokens, row.cacheWriteTokens];
  const expectedSplit = [250000, 1100000, 150000];
  const assertSavings = (usage) => {
    assert.equal(usage.savings.cacheReadTokens, 1100000);
    assert.equal(usage.savings.cacheWriteTokens, 150000);
    // 0.25M fresh at $5, 1.1M reads at $0.50, 0.15M writes at $6.25, 0.03M output at $25.
    assert.ok(Math.abs(usage.savings.soloOpusBaselineUsd - 3.4875) < 1e-9);
    assert.ok(Math.abs(usage.savings.routingSavingsUsd - 2.4875) < 1e-9);
  };
  const raw = await exportUsage();
  assert.deepEqual(split(raw.rows.find((r) => r.provider === 'codex')), [200000, 700000, 100000]);
  assert.deepEqual(split(raw.rows.find((r) => r.provider === 'claude')), [50000, 400000, 50000]);
  assert.deepEqual(split(raw.totals), expectedSplit);
  assertSavings(raw);

  assert.deepEqual(readUsageLedger(home), [], 'benchmark exports leave the ledger untouched');
  getUsage({ home, git: noGit }); // dashboard rollup persists the day before the raw logs are pruned
  assert.deepEqual(split(readUsageLedger(home).find((r) => r.kind === 'day' && r.day === '2026-11-03')), expectedSplit);
  fs.unlinkSync(path.join(v2Dir(home), 'rn-acp.jsonl'));
  fs.unlinkSync(path.join(v2Dir(home), 'rn-claude.jsonl'));
  clearUsageCache();
  const folded = await exportUsage();
  assert.deepEqual(folded.rows, []);
  assert.deepEqual(split(folded.totals), expectedSplit);
  assertSavings(folded);
});

test('usa-10: cohorts compare Last 10 vs Prior 10 (delta = recent - prior)', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  const chainGit = (units) => (args) => {
    if (args[0] === 'rev-parse') return `m${units.length}\n`;
    if (args[0] === 'log') {
      const lines = [];
      let prev = 'root';
      for (let i = 0; i < units.length; i++) {
        const u = units[i];
        const mi = `m${i + 1}`, bi = `b${i + 1}`;
        lines.push(L(mi, `${prev} ${bi}`, String(u.ctSec), `Merge branch '${u.unit}' (@usa)`));
        lines.push(L(bi, prev, String(u.ctSec - 1), `feat (@usa) review r${u.reviewRounds}`));
        prev = mi;
      }
      lines.push(L('root', '', '0', 'init'));
      return lines.reverse().join('\n');
    }
    return '';
  };
  const units = [];
  for (let i = 0; i < 12; i++) units.push({ unit: `unit-${i}`, reviewRounds: i < 2 ? 2 : 1, ctSec: sec(T0 + i * 1000) }); // usa-60: r0 (no review evidence) is unknown, not clean; clean = one round
  const u = getUsage({ home, git: chainGit(units), laneCodes: { usa: 'usage' } });
  const c = u.cohorts;
  assert.equal(c.recent.units, 10);
  assert.equal(c.prior.units, 2);
  assert.equal(c.recent.firstTryPassRate, 1, 'recent all clean');
  assert.equal(c.recent.avgReviewRounds, 1);
  assert.equal(c.prior.firstTryPassRate, 0, 'prior all rework');
  assert.equal(c.prior.avgReviewRounds, 2);
  assert.equal(c.delta.firstTryPassRate, 1);
  assert.equal(c.delta.avgReviewRounds, -1);
});

test('usa-10: floor splits spend into clean vs rework/loops/fix/restart buckets', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-clean', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/worktrees/unit-clean', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-rework', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/worktrees/unit-rework', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 2 },
  ]);
  const loopEvents = [{ ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/worktrees/nowhere', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } }];
  for (let i = 0; i < LOOP_TURN_THRESHOLD + 1; i++) loopEvents.push({ ts: T0 + 1000, type: 'turn_done', costUsd: 3 });
  writeAgent(home, 'rn-loop', loopEvents);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm2\n';
    if (args[0] === 'log') return [
      L('m2', 'm1 b2', sec(T0 + 200000), "Merge branch 'unit-rework' (@usa)"),
      L('b2', 'm1', sec(T0 + 190000), 'feat (@usa) review r2'),
      L('m1', 'a1 b1', sec(T0 + 100000), "Merge branch 'unit-clean' (@usa)"),
      L('b1', 'a1', sec(T0 + 90000), 'feat (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const f = u.floor;
  assert.equal(f.reworkCostUsd, 1, 'unit-rework (r2) cost 2: only the extra round (half) is rework');
  assert.equal(f.loopAndAbandonedCostUsd, 3, 'loop worker cost 3');
  assert.equal(f.fixAfterMergeCostUsd, 0);
  assert.equal(f.restartOverheadCostUsd, 0);
  assert.equal(f.cleanCostUsd, 2, 'total 6 - 1 - 3');
  assert.equal(f.cleanShare, 0.33);
  assert.equal(f.wasteShare, 0.67);
});

test('usa-79: floor books only overhead — successor catch-up (not lifetime), extra review rounds (not whole unit), loop turns past threshold on merged work', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  const worker = (id, unit, turns, cost, profile = 'Implement - Sonnet') => writeAgent(home, id, [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/worktrees/' + unit, meta: { lane: 'usage', role: 'worker', profile } },
    ...Array.from({ length: turns }, (_, i) => ({ ts: T0 + 1000, type: 'turn_done', costUsd: cost * (i + 1) })), // costUsd is cumulative
  ]);
  worker('rn-rw', 'unit-rw', 1, 4); // merged at review r2: 2 of 4 is the extra round
  worker('rn-rwrev', 'unit-rw', 1, 2, 'Review - Gemini'); // its reviewer: re-review half = 1
  worker('rn-loopm', 'unit-loopm', LOOP_TURN_THRESHOLD + 1, 1); // merged loop implementer: only 1 turn past threshold of 41 -> $1
  worker('rn-loopa', 'unit-nowhere', LOOP_TURN_THRESHOLD + 1, 1); // never merged: whole 41
  // lead: first lead is clean, successor (vs.handoff-from) runs 12 turns at $1: only the 10 catch-up turns are overhead
  writeAgent(home, 'rn-lead', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead' } },
    { ts: T0 + 1, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-succ', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead', labels: { 'vs.handoff-from': 'rn-lead' } } },
    { ts: T0 + 1, type: 'input', text: 'continue' },
    ...Array.from({ length: 12 }, (_, i) => ({ ts: T0 + 2 + i, type: 'turn_done', costUsd: i + 1 })),
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm2\n';
    if (args[0] === 'log') return [
      L('m2', 'm1 b2', sec(T0 + 200000), "Merge branch 'unit-loopm' (@usa)"),
      L('b2', 'm1', sec(T0 + 190000), 'feat (@usa)'),
      L('m1', 'a1 b1', sec(T0 + 100000), "Merge branch 'unit-rw' (@usa)"),
      L('b1', 'a1', sec(T0 + 90000), 'feat (@usa) review r2'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const f = u.floor;
  const rw = u.merged.units.find((x) => x.unit === 'unit-rw');
  assert.equal(rw.reviewRounds, 2);
  assert.equal(f.reworkCostUsd, 3, '4 x 1/2 implementer + 2 x 1/2 reviewer, not the whole unit');
  assert.equal(f.loopAndAbandonedCostUsd, 41 + 1, 'abandoned whole (41) + merged loop only 1 turn past threshold');
  assert.equal(f.restartOverheadCostUsd, 10, 'successor catch-up cap (10 turns), not its 12-turn lifetime');
  assert.equal(f.fixAfterMergeCostUsd, 0);
  const total = u.totals.costUsd;
  assert.equal(Math.round((f.cleanCostUsd + f.reworkCostUsd + f.loopAndAbandonedCostUsd + f.fixAfterMergeCostUsd + f.restartOverheadCostUsd) * 1e6) / 1e6, Math.round(total * 1e6) / 1e6, 'clean + buckets === total');
});

test('usa-10: review records store kpis and the prompt grades prior recommendations against KPI deltas', async () => {
  const home = tmp();
  // Point the prompt at a temp file seeded with the built-in text so this test is independent of the
  // @perfection-owned live USAGE_REVIEW_PROMPT.md (edited on purpose, prompt v2).
  const promptFile = path.join(home, 'review-prompt.md');
  fs.writeFileSync(promptFile, DEFAULT_USAGE_REVIEW_PROMPT, 'utf8');
  const prompts = [];
  const runOpus = async ({ prompt }) => { prompts.push(prompt); return { ok: true, text: 'route via gemini', ms: 1 }; };
  const runGemini = async () => ({ ok: true, text: 'reduce review rounds', ms: 1 });
  const usage1 = {
    totals: { turns: 1, costUsd: 1 },
    merged: { units: [{ reviewRounds: 2, fixAfterMerge: false, costUsd: 1, inputTokens: 0, outputTokens: 0 }] },
    floor: { cleanShare: 0.5 },
  };
  await runUsageReview({ home, trigger: 'manual', usage: usage1, runOpus, runGemini, promptPath: promptFile });
  const rec1 = readUsageReviews(home)[0];
  assert.ok(rec1.kpis, 'kpis stored on the review record');
  assert.equal(rec1.kpis.unitsMerged, 1);
  assert.equal(rec1.kpis.avgReviewRounds, 2);

  const usage2 = {
    totals: { turns: 2, costUsd: 2 },
    merged: { units: [{ reviewRounds: 0, fixAfterMerge: false, costUsd: 1, inputTokens: 0, outputTokens: 0 }] },
    floor: { cleanShare: 1 },
  };
  await runUsageReview({ home, trigger: 'manual', usage: usage2, runOpus, runGemini, promptPath: promptFile });
  const prompt2 = prompts[1];
  assert.match(prompt2, /Previous review Opus said: route via gemini/, 'prior opus bullet included');
  assert.match(prompt2, /KPI delta since last review/, 'kpi delta section present');
  assert.match(prompt2, /firstTryPassRate 0->1/, 'firstTryPassRate delta 0->1');
  assert.match(prompt2, /avgReviewRounds 2->0/, 'avgReviewRounds delta 2->0');
  assert.match(prompt2, /grade in one line whether the previous review's recommendations improved the KPIs/, 'grading instruction present');
});

test('usa-10: GET /usage-export returns json or markdown, 400 on bad format', async () => {
  const home = tmp();
  const call = async (method, url, opts = {}) => {
    let out;
    await handleProvidersApi({ method, url }, {}, { home, ...probeOpts, ...opts, readBody: async () => ({}), sendJson: (_r, code, data) => { out = { code, data }; } });
    return out;
  };
  const json = await call('GET', '/__vibesquad/providers/usage-export?format=json');
  assert.equal(json.code, 200);
  assert.equal(json.data.ok, true);
  assert.ok(Array.isArray(json.data.byWorkflow));
  assert.ok(json.data.savings && json.data.cohorts && json.data.floor, 'benchmark sections present');
  const md = await call('GET', '/__vibesquad/providers/usage-export?format=md');
  assert.equal(md.code, 200);
  assert.match(md.data.markdown, /# VibeSquad usage benchmark/);
  const bad = await call('GET', '/__vibesquad/providers/usage-export?format=xml');
  assert.equal(bad.code, 400);
  assert.match(bad.data.error, /bad format/);
  const post = await call('POST', '/__vibesquad/providers/usage-export');
  assert.equal(post.code, 405);
});

test('usage export keeps the W1 baseline, exclusive cutoff and cached windows separate from totals', async () => {
  const home = tmp();
  const start = Date.parse('2026-12-01');
  const end = Date.parse('2026-12-02');
  let now = end - 1;
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bounds.jsonl'), [
    { ts: start - 3, type: 'created', provider: 'codex', meta: { role: 'brainstorm' } },
    { ts: start - 2, type: 'turn_done', costUsd: 3 },
    ...[start - 1, start, end - 1, end].map((ts, i) => ({ ts, seq: i + 1, type: 'input', text: 'Please check', owner: true })),
  ].map(JSON.stringify).join('\n') + '\n');
  const opts = { home, git: noGit, now: () => now };
  const check = (u, since, until, count) => {
    const window = { since: new Date(since).toISOString(), untilExclusive: new Date(until).toISOString() };
    assert.deepEqual(u.w1.window, window);
    assert.deepEqual(u.trust.window, window);
    assert.equal(u.w1.ownerInputs, count);
    assert.equal(u.trust.comms.overall.ownerInputs, count);
    const lines = usageToMarkdown(u).split('\n').filter((line) => line.startsWith('- window:'));
    assert.equal(lines.length, 2);
    for (const line of lines) assert.ok(line.includes(window.since) && line.includes(window.untilExclusive));
  };
  const first = await getUsageExport(opts);
  check(first, start, end, 2);
  const checkScope = (u, scope, week) => {
    const md = usageToMarkdown(u);
    assert.ok(md.includes(`## Totals — ${scope}\n`));
    assert.ok(md.includes(`## Savings vs solo workflow — ${scope}\n`));
    assert.ok(md.includes(`- week: ${week} (UTC, inclusive)\n`));
    const { paidWeek, ...rest } = JSON.parse(JSON.stringify(u));
    const [weekStartDay, weekEndDay] = week.split(' through ');
    assert.deepEqual(paidWeek, { weekStartDay, weekEndDay });
    assert.doesNotMatch(JSON.stringify(rest), /"weekStartDay"|"weekEndDay"|"weekEnd"|"meteredSpend"/);
    return md;
  };
  const firstMd = checkScope(first, 'all Squads · all history', '2026-11-25 through 2026-12-01');
  assert.doesNotMatch(firstMd, /Dates apply|Trust audit \(all Squads\)|Workflow #1 scorecard \(all Squads\)/);
  assert.equal(first.totals.costUsd, 3);
  assert.equal(fs.existsSync(path.join(home, 'runner', 'usage-ledger.jsonl')), false);
  now += 10;
  check(await getUsageExport(opts), start, end, 2);
  check(await getUsageExport({ ...opts, since: '2026-11-30' }), start - 86400_000, now + 1, 4);
  const through = await getUsageExport({ ...opts, until: '2026-12-01' });
  check(through, start, end, 2);
  const throughMd = checkScope(through, 'all Squads · through 2026-12-01 (UTC, inclusive)', '2026-11-25 through 2026-12-01');
  assert.match(throughMd, /Totals count usage by activity date[^\n]*\n\nFor until dates before the scorecard baseline/);
  const from = await getUsageExport({ ...opts, since: '2026-12-02' });
  check(from, end, now + 1, 1);
  checkScope(from, 'all Squads · since 2026-12-02 (UTC, inclusive)', '2026-11-26 through 2026-12-02');
  const scoped = await getUsageExport({ ...opts, squad: 'other', since: '2026-11-30', until: '2026-11-30' });
  check(scoped, start - 86400_000, start, 1); // owner input outside the selected Squad
  assert.equal(scoped.totals.costUsd, 0);
  const md = checkScope(scoped, 'Squad other · 2026-11-30 (UTC)', '2026-11-24 through 2026-11-30');
  assert.match(md, /## Trust audit \(all Squads\)/);
  assert.match(md, /## Workflow #1 scorecard \(all Squads\)/);
  assert.match(md, /Parallel speedup uses all history/);
  assert.match(md, /Totals count usage by activity date/);
  assert.doesNotMatch(md, /2026-12-01.*explicit since/, 'idea-2646: omit historical hint in markdown when since is provided');
  assert.match(scoped.note, /Totals and Savings cover Squad other · 2026-11-30 \(UTC\)/);
  assert.match(scoped.note, /2026-12-01.*explicit since/);
  assert.match(scoped.note, /paidWeek and actualCostByPool cover all Squads even with a Squad filter/);
  now += 600_000;
  check(await getUsageExport(opts), start, now + 1, 3);
});

// One Squad has merges and spend at both UTC boundaries and just outside each.
// The other has in-window spend and a merge with no numstat.
function datedSavingsFixture({ failNumstat = false, zeroLoc = false, firstDate, archived = {} } = {}) {
  const home = tmp();
  const start = Date.UTC(2026, 11, 10);
  const end = Date.UTC(2026, 11, 12);
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [
    { id: 'dated-savings', lanes: [{ id: 'usage', code: 'usa' }] },
    { id: 'efi', lanes: [{ id: 'game', code: 'gam' }] },
  ] }));
  writeAgent(home, 'rn-work', [
    { ts: start - 2000, type: 'created', provider: 'claude', meta: { lane: 'usage', role: 'worker' } },
    { ts: start - 2000, type: 'status', status: 'running' },
    // Claude reports cumulative spend. The turn deltas are 2, 6, 9 and 3.
    { ts: start - 1, type: 'turn_done', costUsd: 2 },
    { ts: start, type: 'turn_done', costUsd: 8 },
    { ts: end - 1, type: 'turn_done', costUsd: 17 },
    { ts: end, type: 'turn_done', costUsd: 20 },
    { ts: end + 2000, type: 'status', status: 'idle' },
  ]);
  writeAgent(home, 'rn-other', [
    { ts: start, type: 'created', provider: 'claude', meta: { lane: 'game' } },
    { ts: start, type: 'turn_done', costUsd: 100 },
  ]);
  const now = () => end + 5 * 86400_000;
  syncUsageLedger(home, [{
    kind: 'unit', sha: 'archived', squad: 'dated-savings', ts: '2026-12-12T00:59:59+01:00',
    locAdded: 40, locDeleted: 10, ...archived,
  }], now);
  const [after, last, other, first, before] = [...'abcde'].map(c => c.repeat(40));
  const git = (args) => {
    if (args[0] === 'rev-parse') return after;
    if (args.includes('--numstat')) {
      if (failNumstat) throw new Error('numstat unavailable');
      return [after, '50\t0\ta', last, '15\t10\tb', first, zeroLoc ? '' : '20\t5\tc', before, '50\t0\td'].join('\n');
    }
    return [
      L(after, `${last} side5`, sec(end), "Merge branch 'after' (@usa)"),
      L(last, `${other} side4`, sec(end - 1000), "Merge branch 'last' (@usa)"),
      L(other, `${first} side3`, sec(start + 1000), "Merge branch 'other' (@gam)"),
      L(first, `${before} side2`, firstDate ?? sec(start), "Merge branch 'first' (@usa)"),
      L(before, 'base side1', sec(start - 1000), "Merge branch 'before' (@usa)"),
    ].join('\n');
  };
  return { home, git, now, squad: 'dated-savings', since: '2026-12-10', until: '2026-12-11' };
}

test('usa-112: Savings uses inclusive UTC dates and Squad for spend, raw merges and archived LOC', async () => {
  const opts = datedSavingsFixture();
  const report = await getUsageExport(opts);
  const { savings, merged, totals, note } = JSON.parse(JSON.stringify(report));
  assert.equal(totals.costUsd, 15);
  assert.equal(merged.units.length, 5, 'historical merge list stays intact');
  assert.equal(savings.totalLocChanged, 100);
  assert.equal(savings.costPerMergedUnit, 5);
  assert.equal(savings.costPer100Loc, 15);
  assert.equal(savings.ratioNote, undefined);
  assert.match(note, /Squad dated-savings · 2026-12-10 through 2026-12-11 \(UTC, inclusive\)/);
  assert.match(usageToMarkdown(report), /\$\/unit: \$5 \| \$\/100 LOC: \$15\n/);
  const historical = getUsage({ ...opts, since: undefined, until: undefined }).savings;
  assert.equal(historical.costPerMergedUnit, 4);
  assert.equal(historical.costPer100Loc, 10);
  assert.ok(historical.parallelSpeedup > 0);
  assert.equal(savings.parallelSpeedup, historical.parallelSpeedup);
  assert.equal(savings.wallClockActiveSpanMs, historical.wallClockActiveSpanMs);
  assert.equal(getUsage({ ...opts, since: undefined }).savings.costPerMergedUnit, 17 / 4);
  assert.equal(getUsage({ ...opts, until: undefined }).savings.costPerMergedUnit, 18 / 4);
});

test('usa-112: unknown raw or archived merge dates suppress both ratios even with known merges', async () => {
  for (const params of [{ firstDate: '' }, { archived: { ts: null } }, { archived: { ts: 'invalid' } }]) {
    const report = await getUsageExport(datedSavingsFixture(params));
    assert.equal(report.savings.costPerMergedUnit, null);
    assert.equal(report.savings.costPer100Loc, null);
    assert.match(report.savings.ratioNote, /merge dates are unknown/);
    const md = usageToMarkdown(report);
    assert.ok(md.includes(report.savings.ratioNote));
    assert.ok(md.includes('$/unit: - | $/100 LOC: -'));
  }
});

test('usa-112: failed numstat and legacy missing LOC suppress only the dated LOC ratio', async () => {
  for (const params of [{ failNumstat: true }, { archived: { locDeleted: undefined } }]) {
    const opts = datedSavingsFixture(params);
    const report = await getUsageExport(opts);
    assert.ok(report.savings.totalLocChanged > 0, 'partial sum exists');
    assert.equal(report.savings.costPerMergedUnit, 5);
    assert.equal(report.savings.costPer100Loc, null);
    assert.match(report.savings.ratioNote, /LOC data is incomplete/);
    const md = usageToMarkdown(report);
    assert.ok(md.includes(report.savings.ratioNote));
    assert.ok(md.includes('$/unit: $5 | $/100 LOC: -'));
    const historical = getUsage({ ...opts, since: undefined, until: undefined }).savings;
    assert.equal(historical.costPerMergedUnit, 4);
    assert.equal(historical.costPer100Loc, 20 / historical.totalLocChanged * 100);
  }
});

test('usa-112: missing numstat remains unknown after a ledger round trip', () => {
  const opts = datedSavingsFixture({ failNumstat: true });
  getUsage({ ...opts, squad: undefined });
  const saved = readUsageLedger(opts.home).find(row => row.unit === 'first');
  assert.equal(saved.locIncomplete, true);
  const folded = getUsage(datedSavingsFixture({ archived: {
    locAdded: saved.locAdded, locDeleted: saved.locDeleted, locIncomplete: saved.locIncomplete,
  } }));
  assert.equal(folded.savings.costPerMergedUnit, 5);
  assert.equal(folded.savings.costPer100Loc, null);
});

test('usa-112: zero LOC, out-of-window missing LOC and empty windows have distinct results', async () => {
  const opts = datedSavingsFixture({ zeroLoc: true, archived: { locAdded: undefined } });
  const zero = await getUsageExport({ ...opts, until: opts.since });
  assert.equal(zero.savings.costPerMergedUnit, 6);
  assert.equal(zero.savings.costPer100Loc, null);
  assert.match(zero.savings.ratioNote, /zero lines/);
  const empty = await getUsageExport({ ...opts, since: '2026-12-14', until: '2026-12-14' });
  assert.equal(empty.savings.costPerMergedUnit, null);
  assert.equal(empty.savings.costPer100Loc, null);
  assert.match(usageToMarkdown(empty), /no units merged in the window/);
});

test('idea-2649: usageToMarkdown formats Savings dollar values consistently with Totals while JSON keeps precision', () => {
  const payload = {
    totals: { turns: 10, costUsd: 12.3456789, inputTokens: 1000, outputTokens: 200 },
    savings: {
      actualCostUsd: 12.3456789,
      routingSavingsUsd: 4.5678912,
      soloOpusBaselineUsd: 16.9135701,
      routingSavingsPct: 0.27007,
      contextSavingsTokens: 5000,
      monolithicBaselineTokens: 6000,
      parallelSpeedup: 1.5,
      costPerMergedUnit: 3.3333333,
      costPer100Loc: 7.7777777,
    },
  };
  assert.equal(payload.savings.routingSavingsUsd, 4.5678912);
  assert.equal(payload.savings.costPerMergedUnit, 3.3333333);
  assert.equal(payload.savings.costPer100Loc, 7.7777777);
  const md = usageToMarkdown(payload);
  assert.match(md, /- API-equivalent cost: \$12\.35\n/);
  assert.match(md, /- routed usage \(API-equivalent\): \$12\.35\n/);
  assert.match(md, /- routing saved: \$4\.57 vs all-Opus \$16\.91 \(27%\)\n/);
  assert.match(md, /- \$\/unit: \$3\.33 \| \$\/100 LOC: \$7\.78\n/);
});

test('usage export returns 400 for bad windows and 503 for worker timeout', async (t) => {
  const home = tmp();
  const request = async (query) => {
    let response;
    await handleProvidersApi({ method: 'GET', url: '/__vibesquad/providers/usage-export?' + query }, {}, {
      home, ...probeOpts, sendJson: (_res, status, body) => { response = { status, body }; },
    });
    return response;
  };
  for (const query of ['since=2026-02-30', 'since=2026-12-12&until=2026-12-11']) {
    assert.equal((await request(query)).status, 400);
  }
  const early = await request('until=2026-11-30');
  assert.equal(early.status, 400);
  assert.match(early.body.error, /2026-12-01.*explicit since/);
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => original(fn, ms === 120_000 ? 0 : ms, ...args));
  const timeout = await request('');
  assert.equal(timeout.status, 503);
  assert.match(timeout.body.error, /timed out/);
  t.mock.restoreAll();
  assert.equal((await request('')).status, 200, 'failed scorecard is evicted');
});

test('usage export matches both JSON CLIs and refreshes the scorecards at ten minutes', async () => {
  const home = tmp();
  const ts = Date.parse('2026-12-11T12:00:00Z');
  let now = ts;
  const runDir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(home, 'trust'));
  const runFile = path.join(runDir, 'agent-a.jsonl');
  fs.writeFileSync(runFile, [
    { ts, type: 'created', provider: 'codex', model: 'gpt-6.2-sol', meta: { lane: 'usage', team: 'squad', role: 'brainstorm' } },
    { ts: ts + 1, seq: 1, type: 'input', text: 'Can we adjust it?', owner: true },
  ].map(JSON.stringify).join('\n') + '\n');
  fs.writeFileSync(path.join(home, 'trust', 'labels.jsonl'), JSON.stringify({
    agentId: 'agent-a', seq: 1, model: 'claude-haiku-5-5', promptVersion: COMMS_PROMPT_VERSION,
    label: { bucket: 'revise', sub: 'tweak', confidence: 1 }, usage: { usd: 0.001, tokens: 10 },
  }));
  const opts = { home, since: '2026-12-10', until: '2026-12-11', now: () => now, git: noGit };
  const first = await getUsageExport(opts);
  assert.equal(first.w1.ownerInputs, 1);
  assert.equal(first.w1.labeler, 'haiku');
  assert.equal(first.trust.comms.overall.ownerInputs, 1);
  for (const [key, script] of [['trust', 'audit-trust'], ['w1', 'w1-scorecard']]) {
    for (const flags of [[], ['--cached-only']]) {
      const cli = execFileSync(process.execPath, [
        `scripts/${script}.mjs`, '--json', ...flags, '--since', opts.since, '--until', opts.until,
      ], { encoding: 'utf8', env: { ...process.env, VIBESQUAD_HOME: home, PATH: '' }, timeout: 10_000 });
      assert.deepEqual(first[key], JSON.parse(cli));
    }
  }
  fs.appendFileSync(runFile, JSON.stringify({ ts: ts + 2, seq: 2, type: 'input', text: 'What do you mean?', owner: true }) + '\n');
  now += 599_999;
  const cached = await getUsageExport(opts);
  assert.deepEqual(cached.w1, first.w1);
  assert.deepEqual(cached.trust, first.trust);
  assert.equal((await getUsageExport({ ...opts, home: tmp() })).w1.ownerInputs, 0);
  assert.equal((await getUsageExport({ ...opts, until: '2026-12-10' })).w1.ownerInputs, 0);
  now += 1;
  const [refreshed, concurrent] = await Promise.all([getUsageExport(opts), getUsageExport(opts)]);
  assert.equal(refreshed.w1.ownerInputs, 2);
  assert.equal(refreshed.trust.comms.overall.ownerInputs, 2);
  assert.strictEqual(refreshed.w1, concurrent.w1);
  assert.strictEqual(refreshed.trust, concurrent.trust);
});

test('usage export keeps paidWeek, metered spend and subscription eligibility together across UTC midnight', async () => {
  const home = tmp();
  const midnight = Date.parse('2026-12-12T00:00:00Z');
  let now = midnight - 2;
  // Injecting git bypasses the rollup cache. Use a short, deterministic TTL.
  const opts = { home, now: () => now, cacheMs: 5000 };
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'metered.jsonl'), [
    { ts: midnight - 7 * 86400_000, type: 'created', provider: 'opencode', model: 'deepseek/deepseek-v4-pro' },
    { ts: midnight - 7 * 86400_000 + 1, type: 'turn_done', costUsd: 3 },
    { ts: midnight - 100, type: 'turn_done', costUsd: 5 },
  ].map(JSON.stringify).join('\n') + '\n');
  saveUserSettings({ usage: { subscriptions: [
    { pool: 'opencode', usdPerMonth: 52, since: '2026-12-12' },
    { pool: 'codex', usdPerMonth: 52, since: '2026-12-11T23:59:59.999Z' },
  ] } }, home);

  const check = (usage, weekStartDay, weekEndDay, spend, paid, plan) => {
    const json = JSON.parse(JSON.stringify(usage));
    assert.deepEqual(json.paidWeek, { weekStartDay, weekEndDay });
    assert.ok(usageToMarkdown(usage).includes(`- week: ${weekStartDay} through ${weekEndDay} (UTC, inclusive)\n`));
    const byPool = Object.fromEntries(json.actualCostByPool.map(row => [row.pool, row]));
    assert.equal(byPool.opencode.meteredSpendUsd, spend);
    assert.equal(byPool.opencode.paidUsd, paid);
    assert.equal(byPool.codex.paidUsd, plan);
  };
  check(await getUsageExport(opts), '2026-12-05', '2026-12-11', 5, null, null);
  now = midnight;
  check(await getUsageExport(opts), '2026-12-05', '2026-12-11', 5, null, null);
  now += opts.cacheMs;
  check(await getUsageExport(opts), '2026-12-06', '2026-12-12', 2, 14, 12);
  check(await getUsageExport({ ...opts, until: '2026-12-11' }), '2026-12-05', '2026-12-11', 5, null, 12);
});

test('usage export prices configured pools and only adds metered API spend', async () => {
  const home = tmp();
  const ts = Date.parse('2026-12-11T12:00:00Z');
  const runDir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(runDir, { recursive: true });
  for (const [model, costUsd] of [['deepseek/deepseek-v4-pro', 2], ['opencode-go/kimi-k3.1-pro', 30]]) {
    fs.writeFileSync(path.join(runDir, model.replace('/', '-') + '.jsonl'), [
      { ts: ts - 8 * 86400_000, type: 'created', provider: 'opencode', model },
      { ts: ts - 7 * 86400_000, type: 'turn_done', costUsd: 100 },
      { ts: ts + 1, type: 'turn_done', costUsd: 100 + costUsd },
    ].map(JSON.stringify).join('\n') + '\n');
  }
  const opts = { home, now: () => ts + 10, git: noGit };
  const unset = await getUsageExport(opts);
  assert.ok(unset.actualCostByPool.every((row) => row.paidUsd === null));
  assert.match(usageToMarkdown(unset), /actual \$: unset \(owner enters plan prices\)/);
  saveUserSettings({ usage: { subscriptions: [
    { pool: 'opencode', usdPerMonth: 0, since: '2026-12-01' },
    { pool: 'opencode-go', usdPerMonth: 52, since: '2026-12-01' },
    { pool: 'codex', usdPerMonth: 52, since: '2026-12-12' },
    { pool: '__proto__', usdPerMonth: 52, since: '2026-12-01' },
    { pool: 'claude', usdPerMonth: -5, since: '2026-12-01' },
  ] } }, home);
  assert.equal(loadUserSettings(home).usage.subscriptions.length, 3);
  const priced = await getUsageExport(opts);
  const byPool = Object.fromEntries(priced.actualCostByPool.map((row) => [row.pool, row]));
  assert.deepEqual(byPool.opencode, { pool: 'opencode', meteredSpendUsd: 2, paidUsd: 2, note: null });
  assert.equal(byPool['opencode-go'].paidUsd, 12);
  assert.equal(byPool['opencode-go'].meteredSpendUsd, 0);
  assert.equal(byPool.codex.paidUsd, null);
  assert.equal(priced.savings.actualCostUsd, 232); // all dates, including the plan account
  assert.ok(priced.actualCostByPool.every((row) => !('actualCostUsd' in row)));
  assert.match(priced.note, /savings.actualCostUsd is API-equivalent/);
  const md = usageToMarkdown(priced);
  assert.match(md, /Actual paid by pool/);
  assert.match(md, /opencode-go — \$12 \(metered API: \$0\)/);
  assert.match(md, /Savings vs solo workflow — all Squads · all history\n- routed usage \(API-equivalent\): \$232/);
  const scoped = await getUsageExport({ ...opts, squad: 'other', since: '2026-12-05', until: '2026-12-06' });
  assert.equal(scoped.savings.actualCostUsd, 0);
  const scopedMd = usageToMarkdown(scoped);
  assert.match(scopedMd, /## Savings vs solo workflow — Squad other · 2026-12-05 through 2026-12-06 \(UTC, inclusive\)/);
  assert.match(scopedMd, /## Actual paid by pool \(all Squads\).*\n- week: 2026-11-30 through 2026-12-06 \(UTC, inclusive\)/);
  assert.match(scopedMd, /opencode — \$100 \(metered API: \$100\)/);
});

// ---------------------------------------------------------------- usa-15 / usa-19: auto-route review bullets to perfection inbox

test('usa-15: parseReviewBullets strips markers/headings, skips the self-grade line, caps and truncates to maxLen', () => {
  const text = [
    'Grade: prior review improved firstTryPassRate 0->1.',
    '- Profile/Provider routing: shift implementation to Gemini for low-risk units.',
    '2. Reduce review rounds by having Buddy pre-check the plan.',
    'Loops/Tool friction:',
    '* Cache tool results to cut re-fetching.',
    'Previous review: no prior review.',
    'a'.repeat(300),
  ].join('\n');
  const bullets = parseReviewBullets(text, { max: 5, maxLen: 100 });
  assert.equal(bullets.length, 4);
  assert.equal(bullets[0], 'Profile/Provider routing: shift implementation to Gemini for low-risk units.');
  assert.equal(bullets[1], 'Reduce review rounds by having Buddy pre-check the plan.');
  assert.equal(bullets[2], 'Cache tool results to cut re-fetching.');
  assert.equal(bullets[3], `${'a'.repeat(99)}…`, 'explicit maxLen still truncates');
});

test('usa-15: parseReviewBullets skips the first line of a multi-line reply and treats a lone grade line as empty', () => {
  assert.deepEqual(parseReviewBullets('No prior review yet.'), [], 'lone grade line -> no bullets');
  assert.deepEqual(parseReviewBullets('- Use Gemini more for implementation.'), ['Use Gemini more for implementation.'], 'single bullet line kept');
  assert.deepEqual(
    parseReviewBullets('The prior suggestions moved firstTryPassRate up.\n- Route to Gemini.'),
    ['Route to Gemini.'],
    'first line dropped even when it does not match the grade regex',
  );
  assert.deepEqual(parseReviewBullets(undefined), []);
  assert.deepEqual(parseReviewBullets(''), []);
});

test('usa-15 / usa-19: runUsageReview routes deduped bullets to the perfection inbox and records sentCardIds', async () => {
  const home = tmp();
  const root = path.resolve(import.meta.dirname, '..');
  addInboxCards(
    { ideas: ['Route implementation to Gemini'], laneId: 'perfection', teamId: 'vibesquad', source: 'seed', baseHome: home },
    root,
  );

  const runOpus = async () => ({
    ok: true,
    text: [
      'Grade: prior review improved KPIs.',
      '- Route implementation to Gemini', // deduped against the open perfection seed card
      '- Cache tool results to cut re-fetching', // new opus bullet
      '- Cache tool results to cut re-fetching', // deduped against the previous opus bullet
    ].join('\n'),
    ms: 1,
  });
  const runGemini = async () => ({
    ok: true,
    text: [
      'No prior review.',
      '- Cache tool results to cut re-fetching', // deduped against the opus bullet
      '- Reduce review rounds by pre-checking the plan', // new gemini bullet
    ].join('\n'),
    ms: 1,
  });

  const rec = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 2 } }, runOpus, runGemini });
  assert.equal(rec.sentCardIds.length, 2, 'two non-duplicate bullets routed');

  const cards = readInboxCards(home).filter((c) => c.laneId === 'perfection');
  assert.equal(cards.length, 3, 'seed + 2 routed');
  assert.equal(cards.filter((c) => c.text.split('\n')[0] === 'Route implementation to Gemini').length, 1, 'seed not duplicated');
  assert.ok(cards.some((c) => c.text === 'Cache tool results to cut re-fetching' && c.source === 'usage-review:opus'));
  assert.ok(cards.some((c) => c.text === 'Reduce review rounds by pre-checking the plan' && c.source === 'usage-review:gemini'));
  assert.equal(readInboxCards(home).filter((c) => c.laneId === 'bug-chaser').length, 0, 'nothing routed to bug-chaser');

  const recs = readUsageReviews(home);
  assert.equal(recs.length, 1);
  assert.deepEqual(recs[0].sentCardIds, rec.sentCardIds);
});

test('usa-15 / usa-19: a model that fails to return ok contributes no inbox cards', async () => {
  const home = tmp();
  const runOpus = async () => ({ ok: false, error: 'quota exceeded', ms: 1 });
  const runGemini = async () => ({ ok: true, text: 'No prior review.\n- Reduce review rounds.', ms: 1 });
  const rec = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 1 } }, runOpus, runGemini });
  assert.equal(rec.sentCardIds.length, 1, 'only the gemini bullet routed');
  const cards = readInboxCards(home).filter((c) => c.laneId === 'perfection');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].source, 'usage-review:gemini');
});

test('usa-15: forbidden real home -> no inbox write, empty sentCardIds', async () => {
  const runOpus = async () => ({ ok: true, text: 'No prior review.\n- Route to Gemini.', ms: 1 });
  const runGemini = async () => ({ ok: true, text: 'No prior review.\n- Reduce rounds.', ms: 1 });
  const fakeReal = tmp();
  const prev = process.env.VS_TEST_REAL_HOME;
  process.env.VS_TEST_REAL_HOME = fakeReal;
  try {
    const rec = await runUsageReview({ home: fakeReal, trigger: 'manual', usage: { totals: { turns: 1 } }, runOpus, runGemini });
    assert.deepEqual(rec.sentCardIds, [], 'forbidden real home: nothing enqueued');
    assert.equal(rec.opus.ok, true);
    assert.deepEqual(fs.readdirSync(fakeReal), [], 'forbidden real home: no file or dir created (no review record, no inbox)');
  } finally {
    prev === undefined ? delete process.env.VS_TEST_REAL_HOME : (process.env.VS_TEST_REAL_HOME = prev);
  }
});

test('usa-15: triageInboxCards update accepts accepted/rejected and rejects bogus statuses', () => {
  const home = tmp();
  const root = path.resolve(import.meta.dirname, '..');
  const seeded = addInboxCards(
    { ideas: ['Route implementation to Gemini'], laneId: 'perfection', teamId: 'vibesquad', source: 'seed', baseHome: home },
    root,
  );
  const cardId = seeded.added[0].id;

  assert.equal(triageInboxCards({ action: 'update', cardId, patch: { status: 'accepted' }, baseHome: home }, root).card.status, 'accepted');
  assert.equal(triageInboxCards({ action: 'update', cardId, patch: { status: 'rejected' }, baseHome: home }, root).card.status, 'rejected');
  assert.equal(triageInboxCards({ action: 'update', cardId, patch: { status: 'parked' }, baseHome: home }, root).card.status, 'parked');
  assert.equal(triageInboxCards({ action: 'update', cardId, patch: { status: 'handed-off' }, baseHome: home }, root).card.status, 'handed-off');
  assert.equal(triageInboxCards({ action: 'update', cardId, patch: { status: 'archived' }, baseHome: home }, root).card.status, 'archived');

  assert.throws(() => triageInboxCards({ action: 'update', cardId, patch: { status: 'bogus' }, baseHome: home }, root), /Unknown inbox status "bogus"/);
  assert.throws(() => triageInboxCards({ action: 'update', cardId, patch: { status: 'accept' }, baseHome: home }, root), /Unknown inbox status "accept"/);
});

// ---------------------------------------------------------------- usa-19: prompt loader, path resolution, open-card dedupe, multi-Squad pooling

test('usa-19: loader returns the live repo prompt verbatim (independent of its content) and buildUsageReviewPrompt appends it', () => {
  const home = tmp();
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const repoPromptFile = path.join(repoRoot, USAGE_REVIEW_PROMPT_REL_PATH);
  // @perfection owns USAGE_REVIEW_PROMPT.md and edits it on purpose (prompt v2), so never assert it equals the
  // built-in DEFAULT_USAGE_REVIEW_PROMPT. Instead assert the loader returns the repo file's own trimmed content.
  const repoPrompt = fs.readFileSync(repoPromptFile, 'utf8').trim();
  assert.ok(repoPrompt.length > 0, 'repo prompt file is non-empty');
  assert.equal(loadUsageReviewPrompt({ runtimeRoot: repoRoot, envRoot: '' }), repoPrompt, 'loader returns the repo file content verbatim');

  const sampleUsage = {
    totals: { turns: 12, costUsd: 1.5, inputTokens: 4000, outputTokens: 800 },
    limits: [{ provider: 'claude', window: 'weekly', usedPct: 42, resetsAt: '2026-11-12T00:00:00.000Z' }],
    byProfile: [{ provider: 'claude', profile: 'Implement - Sonnet', role: 'worker', runs: 3, turns: 12, costUsd: 1.5, passRate: 1, costPerMergedUnit: 0.5, avgReviewRounds: 0.3, fixAfterMergeRate: 0 }],
    merged: { perLane: [{ lane: 'usage', mergedUnits: 3, reviewRounds: 1, costPerMergedUnit: 0.5, fixAfterMergeRate: 0 }] },
    lanes: [{ lane: 'usage', handoffs: 1, workPct: 0.75 }],
    byWorkflow: [{ workflowMode: 'sonnet+gemini-review', units: 3, firstTryPassRate: 1, costPerUnit: 0.5, costPer100Loc: 0.25, fixAfterMergeRate: 0 }],
    cohorts: { recent: { units: 3, firstTryPassRate: 1, costPerUnit: 0.5, fixAfterMergeRate: 0 }, prior: { units: 2, firstTryPassRate: 0.5, costPerUnit: 0.8, fixAfterMergeRate: 0 }, delta: { firstTryPassRate: 0.5, costPerUnit: -0.3, fixAfterMergeRate: 0 } },
    floor: { cleanShare: 0.9, cleanCostPerUnit: 0.45, reworkCostUsd: 0.15, loopAndAbandonedCostUsd: 0, fixAfterMergeCostUsd: 0, restartOverheadCostUsd: 0 },
  };
  const fromRepoFile = buildUsageReviewPrompt(sampleUsage, { home, runtimeRoot: repoRoot, envRoot: '' });
  assert.ok(fromRepoFile.endsWith(`\n${repoPrompt}`), 'repo instruction text appended at the end');

  // Byte-identity check stays, but against a temp root seeded with DEFAULT_USAGE_REVIEW_PROMPT (VIBESQUAD_ROOT
  // pointed at the temp dir), not the live repo file.
  const seededRoot = tmp();
  const seededPromptFile = path.join(seededRoot, USAGE_REVIEW_PROMPT_REL_PATH);
  fs.mkdirSync(path.dirname(seededPromptFile), { recursive: true });
  fs.writeFileSync(seededPromptFile, DEFAULT_USAGE_REVIEW_PROMPT, 'utf8');
  assert.equal(loadUsageReviewPrompt({ runtimeRoot: seededRoot, envRoot: seededRoot }), DEFAULT_USAGE_REVIEW_PROMPT, 'seeded temp root returns the built-in text verbatim');
  const fromSeeded = buildUsageReviewPrompt(sampleUsage, { home, runtimeRoot: seededRoot, envRoot: seededRoot });
  const fromFallback = buildUsageReviewPrompt(sampleUsage, { home, promptPath: path.join(home, 'missing.md'), warn: () => {} });
  assert.equal(fromSeeded, fromFallback, 'seeded prompt assembles a byte-identical prompt');
  assert.ok(fromSeeded.endsWith(`\n${DEFAULT_USAGE_REVIEW_PROMPT}`), 'built-in instruction text appended at the end');
});

test('usa-19: resolveUsageReviewPromptPath resolves live repo via build-stamp.json or VIBESQUAD_ROOT so edits take effect without sync-runtime', () => {
  const liveRepo = tmp();
  const runtimeDir = tmp();
  const overrideRepo = tmp();

  // Simulated runtime copy: no docs/ in runtimeDir, only build-stamp.json pointing at liveRepo/.git
  fs.writeFileSync(
    path.join(runtimeDir, 'build-stamp.json'),
    JSON.stringify({ commit: 'abc1234', repo: path.join(liveRepo, '.git'), builtAt: '2026-11-09T00:00:00.000Z' }),
    'utf8',
  );
  const livePromptFile = path.join(liveRepo, USAGE_REVIEW_PROMPT_REL_PATH);
  fs.mkdirSync(path.dirname(livePromptFile), { recursive: true });
  fs.writeFileSync(livePromptFile, 'Custom instruction v1 from Workflows.', 'utf8');

  assert.equal(
    resolveUsageReviewPromptPath({ runtimeRoot: runtimeDir, envRoot: '' }),
    path.join(path.resolve(liveRepo), USAGE_REVIEW_PROMPT_REL_PATH),
    'runtime build-stamp.json resolves to the live repo checkout',
  );
  assert.equal(
    loadUsageReviewPrompt({ runtimeRoot: runtimeDir, envRoot: '' }),
    'Custom instruction v1 from Workflows.',
  );

  // Edit the live repo file without touching runtimeDir -> next load sees v2 immediately
  fs.writeFileSync(livePromptFile, 'Custom instruction v2 after live repo edit.\n', 'utf8');
  assert.equal(
    loadUsageReviewPrompt({ runtimeRoot: runtimeDir, envRoot: '' }),
    'Custom instruction v2 after live repo edit.',
    'edit to live repo takes effect immediately without sync-runtime',
  );

  // VIBESQUAD_ROOT (envRoot) overrides both runtimeDir and build-stamp.json
  assert.equal(
    resolveUsageReviewPromptPath({ runtimeRoot: runtimeDir, envRoot: overrideRepo }),
    path.join(path.resolve(overrideRepo), USAGE_REVIEW_PROMPT_REL_PATH),
    'envRoot override wins over build-stamp.json',
  );

  // Dev checkout (no build-stamp.json, no envRoot) resolves directly against runtimeRoot
  const devRepo = tmp();
  assert.equal(
    resolveUsageReviewPromptPath({ runtimeRoot: devRepo, envRoot: '' }),
    path.join(path.resolve(devRepo), USAGE_REVIEW_PROMPT_REL_PATH),
  );
});

test('usa-19: missing or blank USAGE_REVIEW_PROMPT.md falls back to built-in text and warns only once per process', () => {
  const dir = tmp();
  const missingFile = path.join(dir, 'does-not-exist.md');
  const emptyFile = path.join(dir, 'empty.md');
  fs.writeFileSync(emptyFile, '   \n\t  ', 'utf8');

  resetUsageReviewPromptWarnForTest();
  const warnings = [];
  const warn = (msg) => warnings.push(msg);

  assert.equal(loadUsageReviewPrompt({ promptPath: missingFile, warn }), DEFAULT_USAGE_REVIEW_PROMPT);
  assert.equal(loadUsageReviewPrompt({ promptPath: missingFile, warn }), DEFAULT_USAGE_REVIEW_PROMPT);
  assert.equal(loadUsageReviewPrompt({ promptPath: emptyFile, warn }), DEFAULT_USAGE_REVIEW_PROMPT);
  assert.equal(warnings.length, 1, 'fallback warning logged at most once per process');
  assert.match(warnings[0], /usage-review:.*using built-in fallback/);

  // After reset, an empty file also warns once and falls back
  resetUsageReviewPromptWarnForTest();
  const warnings2 = [];
  assert.equal(loadUsageReviewPrompt({ promptPath: emptyFile, warn: (m) => warnings2.push(m) }), DEFAULT_USAGE_REVIEW_PROMPT);
  assert.equal(loadUsageReviewPrompt({ promptPath: emptyFile, warn: (m) => warnings2.push(m) }), DEFAULT_USAGE_REVIEW_PROMPT);
  assert.equal(warnings2.length, 1);
  assert.match(warnings2[0], /empty/);
});

test('usa-19: routeReviewToInbox dedupes only against open (parked/accepted) perfection cards, not closed perfection or bug-chaser cards', async () => {
  const home = tmp();
  const root = path.resolve(import.meta.dirname, '..');

  // 1) Open perfection cards (parked + accepted) should dedupe
  addInboxCards({ ideas: ['Parked perfection recommendation'], laneId: 'perfection', teamId: 'vibesquad', source: 'seed', baseHome: home }, root);
  const acc = addInboxCards({ ideas: ['Accepted perfection recommendation'], laneId: 'perfection', teamId: 'vibesquad', source: 'seed', baseHome: home }, root);
  triageInboxCards({ action: 'update', cardId: acc.added[0].id, patch: { status: 'accepted' }, baseHome: home }, root);

  // 2) Closed perfection cards (rejected, archived, handed-off) must NOT block re-routing
  const rej = addInboxCards({ ideas: ['Rejected workflow tweak'], laneId: 'perfection', teamId: 'vibesquad', source: 'seed', baseHome: home }, root);
  triageInboxCards({ action: 'update', cardId: rej.added[0].id, patch: { status: 'rejected' }, baseHome: home }, root);
  const arch = addInboxCards({ ideas: ['Archived routing rule'], laneId: 'perfection', teamId: 'vibesquad', source: 'seed', baseHome: home }, root);
  triageInboxCards({ action: 'update', cardId: arch.added[0].id, patch: { status: 'archived' }, baseHome: home }, root);
  const hand = addInboxCards({ ideas: ['Handed off cap adjustment'], laneId: 'perfection', teamId: 'vibesquad', source: 'seed', baseHome: home }, root);
  triageInboxCards({ action: 'update', cardId: hand.added[0].id, patch: { status: 'handed-off' }, baseHome: home }, root);

  // 3) Open bug-chaser card must NOT dedupe perfection bullets
  addInboxCards({ ideas: ['Shift implementation to Gemini'], laneId: 'bug-chaser', teamId: 'vibesquad', source: 'seed', baseHome: home }, root);

  const runOpus = async () => ({
    ok: true,
    text: [
      'Grade: KPIs steady.',
      '- Parked perfection recommendation', // deduped (parked)
      '- Accepted perfection recommendation', // deduped (accepted)
      '- Rejected workflow tweak', // allowed (was rejected)
      '- Archived routing rule', // allowed (was archived)
    ].join('\n'),
    ms: 1,
  });
  const runGemini = async () => ({
    ok: true,
    text: [
      'Grade: KPIs steady.',
      '- Handed off cap adjustment', // allowed (was handed-off)
      '- Shift implementation to Gemini', // allowed (only open in bug-chaser, not perfection)
    ].join('\n'),
    ms: 1,
  });

  const rec = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 5 } }, runOpus, runGemini });
  assert.equal(rec.sentCardIds.length, 4, 'only the 4 bullets not open in perfection are added');
  const addedCards = readInboxCards(home).filter((c) => rec.sentCardIds.includes(c.id));
  assert.equal(addedCards.length, 4);
  assert.ok(addedCards.every((c) => c.laneId === 'perfection' && c.status === 'parked'));
  assert.deepEqual(
    addedCards.map((c) => [c.text, c.source]),
    [
      ['Rejected workflow tweak', 'usage-review:opus'],
      ['Archived routing rule', 'usage-review:opus'],
      ['Handed off cap adjustment', 'usage-review:gemini'],
      ['Shift implementation to Gemini', 'usage-review:gemini'],
    ],
  );
});

// ---------------------------------------------------------------- usa-33: usage-review card pipeline (idea-317/318/319/320)

test('usa-33 (idea-317): distinct bugs sharing two words both route; a true near-duplicate is still deduped', async () => {
  const home = tmp();
  const runOpus = async () => ({
    ok: true,
    text: [
      'Grade: KPIs steady.',
      '- Cache tool results to cut re-fetching',
      '- Cache tool failures crash the runner', // shares only "cache tool" -> must NOT dedupe
      '- Cache tool results to reduce re-fetching', // near-duplicate of the first -> must dedupe
    ].join('\n'),
    ms: 1,
  });
  const runGemini = async () => ({ ok: false, error: 'quota', ms: 1 });
  const rec = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 2 } }, runOpus, runGemini });
  assert.equal(rec.sentCardIds.length, 2, 'two distinct bugs + one near-duplicate -> 2 cards');
  const texts = readInboxCards(home).filter((c) => c.laneId === 'perfection').map((c) => c.text);
  assert.ok(texts.includes('Cache tool results to cut re-fetching'));
  assert.ok(texts.includes('Cache tool failures crash the runner'));
  assert.ok(!texts.includes('Cache tool results to reduce re-fetching'), 'near-duplicate is deduped');
});

test('usa-33 (idea-318): a >400-char bullet keeps its full text in the card body (title stays short)', async () => {
  const home = tmp();
  const long = Array.from({ length: 70 }, (_, i) => `metric${i}`).join(' ');
  assert.ok(long.length >= 400, 'bullet is over 400 chars');
  const runOpus = async () => ({ ok: true, text: `Grade: KPIs steady.\n- ${long}`, ms: 1 });
  const runGemini = async () => ({ ok: false, error: 'quota', ms: 1 });
  const rec = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 2 } }, runOpus, runGemini });
  assert.equal(rec.sentCardIds.length, 1);
  const [card] = readInboxCards(home).filter((c) => c.laneId === 'perfection');
  assert.equal(card.text, long, 'full bullet body kept, no maxLen clip');
  assert.ok(card.title.length < long.length, 'title is a short truncation');
});

test('usa-33 (idea-319 fix1): an explicit timedOut flag retries once with half the budget; a "timed out" error text without the flag is not retried', async () => {
  const home = tmp();
  let geminiCalls = 0;
  const budgets = [];
  const runOpus = async () => ({ ok: true, text: 'Grade: ok.', ms: 1 });
  const runGemini = async ({ timeoutMs }) => {
    geminiCalls++;
    budgets.push(timeoutMs);
    return geminiCalls === 1
      ? { ok: false, timedOut: true, error: 'timed out after 180000ms', ms: 180001 }
      : { ok: true, text: 'No prior review.\n- Reduce review rounds.', ms: 2 };
  };
  const rec = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 2 } }, runOpus, runGemini });
  assert.equal(geminiCalls, 2, 'timedOut retried exactly once');
  assert.deepEqual(budgets, [180000, 90000], 'retry gets half the budget (total <= 1.5x)');
  assert.equal(rec.gemini.ok, true, 'second attempt recovered');
  assert.equal(rec.sentCardIds.length, 1, 'recovered gemini bullet routed');

  // A non-timeout failure whose error merely contains "timed out" (no timedOut flag) is not retried.
  const home2 = tmp();
  let opusCalls = 0;
  const runOpus2 = async () => { opusCalls++; return { ok: false, error: 'provider said: timed out waiting for quota', ms: 1 }; };
  const runGemini2 = async () => ({ ok: true, text: 'No prior review.\n- Cache results.', ms: 1 });
  await runUsageReview({ home: home2, trigger: 'manual', usage: { totals: { turns: 2 } }, runOpus: runOpus2, runGemini: runGemini2 });
  assert.equal(opusCalls, 1, 'non-timeout error containing "timed out" is not retried');
});

test('usa-33 (idea-320): [engine-bug] bullets route to bug-chaser, every other target to perfection', async () => {
  const home = tmp();
  const runOpus = async () => ({
    ok: true,
    text: [
      'Grade: KPIs steady.',
      '- [engine-bug] spawn hangs when the runner restarts -> runner/spawn.mjs -> no hang -> watch: spawn latency',
      '- [routing] shift implementation to Gemini -> profiles.mjs -> lower cost -> cost per unit',
      '- [profile] set worker default to Sonnet -> profiles.mjs -> faster reviews -> review rounds',
      '- Cache tool results to cut re-fetching', // no target tag -> perfection
    ].join('\n'),
    ms: 1,
  });
  const runGemini = async () => ({ ok: false, error: 'quota', ms: 1 });
  const rec = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 2 } }, runOpus, runGemini });
  assert.equal(rec.sentCardIds.length, 4, 'all four bullets route');
  const bug = readInboxCards(home).filter((c) => c.laneId === 'bug-chaser');
  const perf = readInboxCards(home).filter((c) => c.laneId === 'perfection');
  assert.equal(bug.length, 1, 'engine-bug -> bug-chaser');
  assert.match(bug[0].text, /^\[engine-bug\]/);
  assert.equal(perf.length, 3, 'everything else -> perfection');
  assert.ok(perf.every((c) => !/^\[engine-bug\]/.test(c.text)));
});

test('usa-33 fix1: a recurring [engine-bug] bullet is deduped against open bug-chaser cards across runs (one card total)', async () => {
  const home = tmp();
  const bullet = '- [engine-bug] spawn hangs on restart -> runner/spawn.mjs -> no hang -> watch: spawn latency';
  const runOpus = async () => ({ ok: true, text: `Grade: KPIs steady.\n${bullet}`, ms: 1 });
  const runGemini = async () => ({ ok: false, error: 'quota', ms: 1 });
  const r1 = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 1 } }, runOpus, runGemini });
  assert.equal(r1.sentCardIds.length, 1, 'first run files the engine-bug card');
  const r2 = await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 2 } }, runOpus, runGemini });
  assert.equal(r2.sentCardIds.length, 0, 'second run sees the same open bug-chaser card -> no new card');
  assert.equal(readInboxCards(home).filter((c) => c.laneId === 'bug-chaser').length, 1, 'exactly one bug-chaser card');
});

test('usa-33 fix1: parseReviewBullets caps a runaway bullet at the default 2000 chars', () => {
  const long = 'x'.repeat(5000);
  const bullets = parseReviewBullets(`Grade: ok.\n- ${long}`);
  assert.equal(bullets.length, 1);
  assert.equal(bullets[0].length, 2000, 'clipped to maxLen 2000');
  assert.ok(bullets[0].endsWith('…'));
  assert.ok(bullets[0].startsWith('x'.repeat(1999)));
});

test('usa-19: getUsage and readUsageLogSignals pool agent runs, logs, handoffs, and lane codes across multiple Squads', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 8, 12);

  // Two Squads in teams.json: vibesquad + a second Squad ("other-squad")
  fs.writeFileSync(
    path.join(home, 'teams.json'),
    JSON.stringify({
      teams: [
        { id: 'vibesquad', name: 'VibeSquad', lanes: [{ id: 'usage', code: 'usa' }] },
        { id: 'other-squad', name: 'Other Squad', lanes: [{ id: 'combat-loop', code: 'cbt' }] },
      ],
    }),
    'utf8',
  );

  writeAgent(home, 'rn-vs', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1.25 },
  ]);
  writeAgent(home, 'rn-other', [
    { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'g', meta: { lane: 'combat-loop', role: 'worker', profile: 'Implement - Gemini' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 0.75 },
  ]);

  // Log signals and handoffs from both Squads
  writeLog(home, 'teams/vibesquad/log.jsonl', L_ENTRY(T0 + 2000, 'rn-lead', 'usage', 'decision', '@usa: pool all squads'));
  writeLog(home, 'teams/other-squad/log.jsonl', L_ENTRY(T0 + 3000, 'rn-other-w', 'combat-loop', 'blocker', 'other-squad turn cap hit'));
  writeLog(home, 'logs/other-squad--combat-loop.jsonl', L_ENTRY(T0 + 4000, 'rn-other-b', 'combat-loop', 'handoff', 'combat plan ready'));

  const u = getUsage({ home, git: noGit });
  assert.equal(u.totals.turns, 2, 'turns pooled across both Squads');
  assert.equal(u.totals.costUsd, 2, 'cost pooled across both Squads');
  assert.deepEqual(u.byLane.map((l) => l.lane).sort(), ['combat-loop', 'usage']);

  const prompt = buildUsageReviewPrompt(u, { home });
  assert.match(prompt, /@usa: pool all squads/, 'vibesquad team log note included');
  assert.match(prompt, /other-squad turn cap hit/, 'other-squad team log friction included');
});

// ---------------------------------------------------------------- usa-20: merged units pooled across Squad repos
test('usage: merged units pool across every Squad repo, tagged repo/squad, attributed within their own Squad', async () => {
  const { execFileSync } = await import('node:child_process');
  const base = tmp();
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, stdio: 'pipe', encoding: 'utf8' });
  const mkRepo = (name, unit, code) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    g(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'f.txt'), 'a\n');
    g(dir, 'add', '.');
    g(dir, 'commit', '-q', '-m', 'init');
    if (unit) {
      g(dir, 'checkout', '-q', '-b', unit);
      fs.writeFileSync(path.join(dir, 'g.txt'), `${name}\n`);
      g(dir, 'add', '.');
      g(dir, 'commit', '-q', '-m', `feat: ${name} (@${code}) review r1`);
      g(dir, 'checkout', '-q', 'main');
      g(dir, 'merge', '-q', '--no-ff', '-m', `Merge branch '${unit}' (@${code})`, unit);
    }
    return dir;
  };
  mkRepo('main', null);
  mkRepo('alpha', 'unit-shared', 'usa');
  mkRepo('beta', 'unit-shared', 'usa');
  mkRepo('plain-dir-not-git', null);
  fs.rmSync(path.join(base, 'plain-dir-not-git', '.git'), { recursive: true, force: true });
  const home = tmp();
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [
    { id: 'sq-a', paths: ['alpha'], lanes: [{ id: 'usage', code: 'usa' }] },
    { id: 'sq-b', paths: [path.join(base, 'beta')], lanes: [{ id: 'usage', code: 'usa' }] },
    { id: 'sq-c', paths: ['plain-dir-not-git', 'does-not-exist'], lanes: [] },
  ] }));
  const T0 = Date.now() - 3600_000;
  for (const [id, team] of [['rn-a', 'sq-a'], ['rn-b', 'sq-b']]) {
    writeAgent(home, id, [
      { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/wt/unit-shared', meta: { lane: 'usage', role: 'worker', profile: `Impl ${team}`, labels: { team } } },
      { ts: T0 + 1000, type: 'turn_done', costUsd: team === 'sq-a' ? 1 : 3 },
    ]);
  }
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_ROOT = path.join(base, 'main');
  try {
    clearUsageCache();
    let t = Date.now();
    const u = getUsage({ home, now: () => t });
    const units = u.merged.units.filter((x) => x.unit === 'unit-shared');
    assert.equal(units.length, 2, 'same unit name in two repos stays two units');
    const a = units.find((x) => x.repo === 'alpha');
    const b = units.find((x) => x.repo === 'beta');
    assert.equal(a.squad, 'sq-a');
    assert.equal(b.squad, 'sq-b');
    assert.notEqual(a.sha, b.sha);
    assert.equal(a.lane, 'usage');
    assert.equal(a.implementerAgentId, 'rn-a', 'attributed to its own Squad worker, not the other Squad\'s same-named unit');
    assert.equal(b.implementerAgentId, 'rn-b');
    assert.equal(a.costUsd, 1);
    assert.equal(b.costUsd, 3);
    assert.equal(a.reviewRounds, 1);
    assert.equal(u.byProfile.find((p) => p.jobKind === 'implementer' && p.model === 'm').mergedUnits, 2);
    assert.ok(!u.merged.units.some((x) => x.repo === 'plain-dir-not-git'), 'non-git paths skipped silently');
    // ledger: new records carry squad/repo; an old record without them still loads and folds.
    const ledger = readUsageLedger(home);
    assert.equal(ledger.find((r) => r.sha === a.sha).squad, 'sq-a');
    assert.equal(ledger.find((r) => r.sha === b.sha).repo, 'beta');
    fs.appendFileSync(path.join(home, 'runner', 'usage-ledger.jsonl'), JSON.stringify({ kind: 'unit', unit: 'old-unit', sha: 'deadbeef', ts: new Date(T0).toISOString(), lane: 'usage', reviewRounds: 1 }) + '\n');
    clearUsageCache();
    const u2 = getUsage({ home, now: () => t });
    const old = u2.merged.units.find((x) => x.sha === 'deadbeef');
    assert.ok(old && old.fromLedger && old.squad === null, 'legacy ledger record without squad/repo still folds');
    // cost bound: a new merge in alpha is not seen inside the HEAD-check TTL, but is after it.
    g(path.join(base, 'alpha'), 'checkout', '-q', '-b', 'unit-late');
    fs.writeFileSync(path.join(base, 'alpha', 'h.txt'), 'h\n');
    g(path.join(base, 'alpha'), 'add', '.');
    g(path.join(base, 'alpha'), 'commit', '-q', '-m', 'feat: late (@usa)');
    g(path.join(base, 'alpha'), 'checkout', '-q', 'main');
    g(path.join(base, 'alpha'), 'merge', '-q', '--no-ff', '-m', "Merge branch 'unit-late' (@usa)", 'unit-late');
    // (clearUsageCache() also drops the HEAD-check cache now, so the TTL window is exercised without it)
    assert.equal(getUsage({ home, now: () => t + 1000 }).merged.units.filter((x) => x.repo === 'alpha').length, 1, 'within TTL: no git re-run');
    t += 60_000;
    assert.equal(getUsage({ home, now: () => t }).merged.units.filter((x) => x.repo === 'alpha').length, 2, 'after TTL: new HEAD picked up');
    // Remove the synthetic ledger record so subsequent tests using the same fake shas (m1..m3) don't fold 'deadbeef'.
    fs.rmSync(path.join(home, 'runner', 'usage-ledger.jsonl'), { force: true });
  } finally {
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
  }
});

// ---------------------------------------------------------------- usa-21: EXP2 review-round parse, verdict parse, sanctuary worktree attribution

test('usa-21 (idea-38): review-round parser extracts max R<n> or fixN count from merge and branch subjects', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 8, 12);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm7\n';
    if (args[0] === 'log') {
      return [
        // 1) "Review-Gemini R1 FAIL -> R2 PASS" (ea23807 / 920254b pattern) -> 2
        L('m7', 'm6 b7', sec(T0 + 70000), "Merge branch 'unit-argv-mcp-config': claude adapter passes --mcp-config [wf:sonnet] (@bug; Review-Gemini R1 FAIL -> R2 PASS)"),
        L('b7', 'm6', sec(T0 + 65000), 'Claude adapter: pass --mcp-config via per-agent temp file'),
        // 2) "R1 FAIL -> R2 FAIL -> R3 PASS" (8c87f2b pattern) -> 3
        L('m6', 'm5 b6', sec(T0 + 60000), "Merge branch 'unit-wiki-link-check': guide-to-wiki test audits [wf:gemini] (@wik; Implement-Sonnet-as-reviewer R1 FAIL -> R2 FAIL -> R3 PASS)"),
        L('b6', 'm5', sec(T0 + 55000), 'test(wiki): check link targets'),
        // 3) "R1-R3 FAIL -> R4 PASS" (b5e230e pattern) -> 4
        L('m5', 'm4 b5', sec(T0 + 50000), "Merge branch 'unit-digest-waste-dedupe': one digest per worker turn [wf:gemini] (@per; Implement-Sonnet-as-reviewer R1-R3 FAIL -> R4 PASS)"),
        L('b5', 'm4', sec(T0 + 45000), 'fix(hooks): scope null-turnId digest dedupe'),
        // 4) "R3 PASS 0/0/0" and "after R1 FAIL" -> 3
        L('m4', 'm3 b4', sec(T0 + 40000), "Merge branch 'unit-after-r1': clean up after R1 FAIL, R3 PASS 0/0/0 [wf:sonnet] (@usa)"),
        L('b4', 'm3', sec(T0 + 35000), 'feat: initial'),
        // 5) "Review-Gemini R1 contrast FAIL -> ... fix1" -> max R<n> is 1, fix1 is 1 -> 1; with fix1+fix2 and no R<n> -> 2
        L('m3', 'm2 b3', sec(T0 + 30000), "Merge branch 'unit-fix-counts': Sonnet read-only review PASS 0/0/1L -> fix1 -> fix2 [wf:gemini] (@usa)"),
        L('b3', 'm2', sec(T0 + 25000), 'feat: loader'),
        // 6) Rule names like R11 / R12 / R13 in subject must NOT count as review rounds; plain "Review-Gemini PASS 0/0/0" -> 0
        L('m2', 'm1 b2', sec(T0 + 20000), "Merge branch 'unit-r11-act-on-lean': R11 tightened; new R13 act on your lean [wf:sonnet] (@per; Review-Gemini PASS 0/0/0)"),
        L('b2', 'm1', sec(T0 + 15000), 'docs: R11 and R12 updates'),
        // 7) Legacy side-commit "review r2" format still works -> 2
        L('m1', 'a1 b1', sec(T0 + 10000), "Merge branch 'unit-legacy-r2' (@usa)"),
        L('b1', 'a1', sec(T0 + 5000), 'fix(x): review r2 - address findings'),
        L('a1', 'root', sec(T0), 'mainline'),
        L('root', '', '0', 'init'),
      ].join('\n');
    }
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage', bug: 'bug-chaser', wik: 'wiki', per: 'perfection' } });
  const roundsByUnit = Object.fromEntries(u.merged.units.map((x) => [x.unit, x.reviewRounds]));
  assert.equal(roundsByUnit['unit-argv-mcp-config'], 2, 'R1 FAIL -> R2 PASS = 2 rounds');
  assert.equal(roundsByUnit['unit-wiki-link-check'], 3, 'R1 FAIL -> R2 FAIL -> R3 PASS = 3 rounds');
  assert.equal(roundsByUnit['unit-digest-waste-dedupe'], 4, 'R1-R3 FAIL -> R4 PASS = 4 rounds');
  assert.equal(roundsByUnit['unit-after-r1'], 3, 'after R1 FAIL + R3 PASS 0/0/0 = 3 rounds');
  assert.equal(roundsByUnit['unit-fix-counts'], 2, 'fix1 -> fix2 without R<n> = 2 rounds');
  assert.equal(roundsByUnit['unit-r11-act-on-lean'], 0, 'R11/R13 rule names ignored, plain PASS = 0');
  assert.equal(roundsByUnit['unit-legacy-r2'], 2, 'legacy side-commit review r2 preserved');

  const sonnetWf = u.byWorkflow.find((w) => w.workflowMode === 'sonnet');
  const geminiWf = u.byWorkflow.find((w) => w.workflowMode === 'gemini');
  assert.ok(sonnetWf.avgReviewRounds > 0 && sonnetWf.firstTryPassRate < 1, 'sonnet arm reflects R2/R3 rework');
  assert.ok(geminiWf.avgReviewRounds > 0 && geminiWf.firstTryPassRate < 1, 'gemini arm reflects R3/R4/fix2 rework');
});

test('usa-21 (idea-51): verdict parser accepts **PASS**, VERDICT: PASS, R2 PASS in first/last line, FAIL wins, ignores prose passes/passed', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 8, 12);
  const turns = Array.from({ length: LOOP_TURN_THRESHOLD + 1 }, () => ({ ts: T0 + 1000, type: 'turn_done' }));
  const mkReviewer = (id, text) => writeAgent(home, id, [
    { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', meta: { lane: 'usage', role: 'worker', profile: 'Review - Gemini' } },
    { ts: T0 + 100, type: 'output', text },
    ...turns,
  ]);

  // Should count as PASS:
  mkReviewer('rn-bold-pass', '**PASS** — all checks green (`abc1234`, 42/42 tests).\n- Details here.');
  mkReviewer('rn-verdict-pass', 'Reviewed diff and tests.\n- Guard intact.\nVERDICT: PASS (0H/0M/1L)');
  mkReviewer('rn-r2-pass', 'Reported R2 PASS (`dd0baf1`, 35/35 tests passing) to lead.\nDone.');
  mkReviewer('rn-backtick-pass', 'Summary line.\nCompleted at R5 `PASS` (0 findings).');

  // Should NOT count as PASS (FAIL wins or prose only):
  mkReviewer('rn-verdict-fail', 'Verdict: FAIL\n- 1H issue found.');
  mkReviewer('rn-fail-wins-same-line', 'All tests **PASS** but FAIL here\nDetails.');
  mkReviewer('rn-fail-wins-first-last', '**PASS** on unit tests\nOverall Verdict: FAIL (1H)');
  writeAgent(home, 'rn-fail-wins-streamed', [
    { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', meta: { lane: 'usage', role: 'worker', profile: 'Review - Gemini' } },
    { ts: T0 + 100, type: 'output', text: '**PASS** on unit tests\n' },
    { ts: T0 + 200, type: 'output', text: 'Middle line.\nOverall Verdict: FAIL (1H)\n' },
    ...turns,
  ]);
  mkReviewer('rn-prose-only', 'The test suite passes and all checks passed without errors.\nEverything passed.');

  const u = getUsage({ home, git: noGit });
  const revProfile = byProfileOf(u, 'Review - Gemini');
  assert.equal(revProfile.runs, 9);
  assert.equal(revProfile.passCount, 4, 'exactly the 4 PASS variants count');
  assert.equal(revProfile.passRate, 0.444);
  assert.deepEqual(
    u.loops.flagged.map((l) => l.agentId).sort(),
    ['rn-fail-wins-first-last', 'rn-fail-wins-same-line', 'rn-fail-wins-streamed', 'rn-prose-only', 'rn-verdict-fail'],
    'all 5 non-PASS runs (including anchored PASS + unanchored FAIL and multi-chunk first-line PASS + last-line FAIL) are flagged as loops',
  );
});

test('usa-21 (idea-39): sanctuary worktree attribution normalizes paths, disambiguates implementers from reviewers/digests, and keeps lane fallback + sameSquad', async () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 8, 12);

  // Unit 1: Windows sanctuary path with trailing backslash + uppercase drive, alongside Pre-check - Flash digest and Review - Gemini in the SAME worktree
  const wt1 = 'C:\\Users\\alice\\AppData\\Local\\VibeSquad\\worktrees\\VibeSquad\\unit-sanctuary-sonnet\\';
  writeAgent(home, 'rn-sonnet-impl', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: wt1, meta: { team: 'vibesquad', lane: 'usage', role: 'worker', profile: 'agent_profile_mut1e4lx_us7pdrypi8q', title: 'Usa1 · sonnet impl' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1.25 },
  ]);
  writeAgent(home, 'rn-sonnet-digest', [
    { ts: T0 + 2000, type: 'created', provider: 'antigravity-cli', model: 'gemini-3.8-flash', cwd: wt1, meta: { team: 'vibesquad', lane: 'usage', role: 'worker', profile: 'Pre-check - Flash', title: 'Pre-check - Flash digest' } },
    { ts: T0 + 2500, type: 'turn_done', costUsd: 0.01 },
  ]);
  writeAgent(home, 'rn-sonnet-rev', [
    { ts: T0 + 3000, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: wt1, meta: { team: 'vibesquad', lane: 'usage', role: 'worker', profile: 'Review - Gemini', title: 'Usa1 · review sonnet impl' } },
    { ts: T0 + 3500, type: 'turn_done', costUsd: 0.2 },
  ]);

  // Unit 2: Forward-slash sanctuary path with lowercase drive, Gemini trial implementer + Implement-Sonnet-as-reviewer (ROLE: reviewer) in the SAME worktree
  const wt2 = 'c:/Users/alice/AppData/Local/VibeSquad/worktrees/VibeSquad/unit-sanctuary-gemini/';
  writeAgent(home, 'rn-gemini-impl', [
    { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: wt2, meta: { team: 'vibesquad', lane: 'perfection', role: 'worker', profile: 'Implement - Gemini (trial)', title: 'Per1 · gemini impl' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 0.45 },
  ]);
  writeAgent(home, 'rn-sonnet-as-rev', [
    { ts: T0 + 2000, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: wt2, meta: { team: 'vibesquad', lane: 'perfection', role: 'worker', profile: 'Implement - Sonnet', title: 'Per1 · review gemini impl' } },
    { ts: T0 + 2100, type: 'input', text: 'ROLE: reviewer (read-only: do NOT edit files or commit). Review branch unit-sanctuary-gemini.' },
    { ts: T0 + 2500, type: 'turn_done', costUsd: 0.3 },
  ]);

  // Unit 3: DSP implementer in sanctuary worktree (with digest worker in same worktree)
  const wt3 = 'C:/Users/alice/AppData/Local/VibeSquad/worktrees/VibeSquad/unit-sanctuary-dsp';
  writeAgent(home, 'rn-dsp-impl', [
    { ts: T0, type: 'created', provider: 'opencode', model: 'deepseek/deepseek-v4-pro', cwd: wt3, meta: { team: 'vibesquad', lane: 'usage', role: 'worker', profile: 'Work Order - DSP', title: 'Usa2 · dsp impl' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 0.1 },
  ]);
  writeAgent(home, 'rn-dsp-digest', [
    { ts: T0 + 1500, type: 'created', provider: 'antigravity-cli', model: 'gemini-3.8-flash', cwd: wt3, meta: { team: 'vibesquad', lane: 'usage', role: 'worker', profile: 'Pre-check - Flash', title: 'Pre-check - Flash digest' } },
    { ts: T0 + 2000, type: 'turn_done', costUsd: 0.01 },
  ]);

  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm3\n';
    if (args[0] === 'log') {
      return [
        L('m3', 'm2 b3', sec(T0 + 30000), "Merge branch 'unit-sanctuary-dsp' [wf:dsp] (@usa)"),
        L('b3', 'm2', sec(T0 + 25000), 'feat: dsp (@usa)'),
        L('m2', 'm1 b2', sec(T0 + 20000), "Merge branch 'unit-sanctuary-gemini' [wf:gemini] (@per; Implement-Sonnet-as-reviewer R1 FAIL -> R2 PASS)"),
        L('b2', 'm1', sec(T0 + 15000), 'feat: gemini (@per)'),
        L('m1', 'a1 b1', sec(T0 + 10000), "Merge branch 'unit-sanctuary-sonnet' [wf:sonnet] (@usa; Review-Gemini R1 PASS)"),
        L('b1', 'a1', sec(T0 + 5000), 'feat: sonnet (@usa)'),
        L('a1', 'root', sec(T0), 'mainline'),
        L('root', '', '0', 'init'),
      ].join('\n');
    }
    return '';
  };

  const u = getUsage({ home, git, laneCodes: { usa: 'usage', per: 'perfection' } });
  const byUnit = Object.fromEntries(u.merged.units.map((x) => [x.unit, x]));
  assert.equal(byUnit['unit-sanctuary-sonnet'].implementerAgentId, 'rn-sonnet-impl', 'Sonnet implementer wins over digest + Review-Gemini in same worktree; profile id normalized');
  assert.equal(byUnit['unit-sanctuary-sonnet'].implementerProfile, 'Implement - Sonnet');
  assert.equal(byUnit['unit-sanctuary-gemini'].implementerAgentId, 'rn-gemini-impl', 'Gemini implementer wins over Sonnet-as-reviewer in same worktree');
  assert.equal(byUnit['unit-sanctuary-gemini'].reviewRounds, 2);

  assert.equal(byProfileOf(u, 'Implement - Sonnet').mergedUnits, 1);
  assert.equal(byProfileOf(u, 'Implement - Sonnet').costPerMergedUnit, 1.25, 'usa-29: Sonnet-as-reviewer (ROLE: reviewer) is its own reviewer row, so the implementer row is only 1.25 / 1 merged unit');
  assert.equal(u.byProfile.find((p) => p.model === 'claude-sonnet-5-5' && p.jobKind === 'reviewer').costUsd, 0.3);
  assert.equal(byProfileOf(u, 'Implement - Gemini (trial)').mergedUnits, 1);
  assert.equal(byProfileOf(u, 'Implement - Gemini (trial)').costPerMergedUnit, 0.45);
  assert.equal(byProfileOf(u, 'Work Order - DSP').mergedUnits, 1);

  // Also verify sameSquad + lane fallback when unit.squad is set (e.g. pooled multi-repo unit)
  const { execFileSync } = await import('node:child_process');
  const repoDir = tmp();
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const runG = (...args) => execFileSync('git', args, { cwd: repoDir, env: gitEnv, stdio: 'pipe', encoding: 'utf8' });
  runG('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repoDir, 'f.txt'), '1\n');
  runG('add', '.');
  runG('commit', '-q', '-m', 'init');
  runG('checkout', '-q', '-b', 'unit-sanctuary-dsp');
  fs.writeFileSync(path.join(repoDir, 'f.txt'), '2\n');
  runG('add', '.');
  runG('commit', '-q', '-m', 'feat: dsp (@usa)');
  runG('checkout', '-q', 'main');
  runG('merge', '-q', '--no-ff', '-m', "Merge branch 'unit-sanctuary-dsp' [wf:dsp] (@usa)", 'unit-sanctuary-dsp');

  const home2 = tmp();
  fs.writeFileSync(path.join(home2, 'teams.json'), JSON.stringify({
    teams: [{ id: 'vibesquad', paths: [repoDir], lanes: [{ id: 'usage', code: 'usa' }] }],
  }));
  writeAgent(home2, 'rn-dsp-impl', [
    { ts: T0, type: 'created', provider: 'opencode', model: 'deepseek/deepseek-v4-pro', cwd: wt3, meta: { team: 'vibesquad', lane: 'usage', role: 'worker', profile: 'Work Order - DSP', title: 'Usa2 · dsp impl' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 0.1 },
  ]);
  writeAgent(home2, 'rn-other-squad', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: 'C:/Users/alice/AppData/Local/VibeSquad/worktrees/OtherRepo/unit-sanctuary-dsp', meta: { team: 'other-squad', lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', title: 'Other · impl' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 9.99 },
  ]);
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_ROOT = repoDir;
  try {
    clearUsageCache();
    const uPooled = getUsage({ home: home2, now: () => T0 + 60000 });
    const dspUnit = uPooled.merged.units.find((x) => x.unit === 'unit-sanctuary-dsp');
    assert.equal(dspUnit.squad, 'vibesquad');
    assert.equal(dspUnit.implementerAgentId, 'rn-dsp-impl', 'sameSquad guard excludes other-squad worker on the same unit name');
    assert.equal(byProfileOf(uPooled, 'Work Order - DSP').mergedUnits, 1);
    assert.equal(byProfileOf(uPooled, 'Implement - Sonnet').mergedUnits, 0);
  } finally {
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT;
    else process.env.VIBESQUAD_ROOT = prevRoot;
  }
});

test('usa-22: bootSize rollup folds boot-size metrics by role/provider/lane (avg + p90), tolerates legacy lines, shows in getUsage + md export', async () => {
  const home = tmp();
  const t0 = Date.UTC(2026, 10, 9, 12);
  const line = (role, prov, lane, total, sys, plugin, artifact, brief, first) =>
    `boot-size role=${role} provider=${prov} lane=${lane} chars=${total - first} total=${total} sys=${sys} plugin=${plugin} artifact=${artifact} brief=${brief} first=${first} estTok=${Math.ceil(total / 4)}`;
  for (let i = 1; i <= 10; i++) writeLog(home, 'logs/vibesquad--usage.jsonl', L_ENTRY(t0 + i * 1000, 'plugin', 'usage', 'metric', line('worker', 'claude', 'usage', i * 100, 10, 20, 30, 0, 5)));
  writeLog(home, 'logs/vibesquad--other.jsonl', L_ENTRY(t0 + 20000, 'plugin', 'other', 'metric', 'boot-size role=lead chars=4000')); // legacy: total only
  writeLog(home, 'teams/vibesquad/log.jsonl', L_ENTRY(t0 + 1000, 'plugin', 'usage', 'metric', line('worker', 'claude', 'usage', 100, 10, 20, 30, 0, 5))); // dup -> deduped
  writeLog(home, 'logs/vibesquad--usage.jsonl', L_ENTRY(t0 + 30000, 'plugin', 'usage', 'metric', 'prompt-injection role=lead provider=claude chars=999')); // not a boot-size line

  const rows = readBootSizes(home);
  const w = rows.find((r) => r.role === 'worker');
  assert.equal(w.count, 10, 'dup deduped');
  assert.equal(w.provider, 'claude');
  assert.equal(w.lane, 'usage');
  assert.equal(w.avgChars, 550);
  assert.equal(w.p90Chars, 900);
  assert.equal(w.p90EstTok, 225);
  assert.deepEqual(w.avgParts, { sys: 10, plugin: 20, artifact: 30, brief: 0, first: 5, firstPacket: 0, firstArtifact: 0, firstBrief: 0, firstPlan: 0 });
  const l = rows.find((r) => r.role === 'lead');
  assert.deepEqual([l.provider, l.lane, l.count, l.avgChars, l.avgEstTok], ['unknown', 'other', 1, 4000, 1000], 'legacy line counts as total-only');
  assert.equal(rows.length, 2);
  assert.deepEqual(foldBootSizes([{ lane: '', text: 'boot-size role=x chars=notanumber' }]), [], 'garbage skipped');
  assert.deepEqual(readBootSizes(home, { since: '2026-11-10' }), [], 'day filter');

  clearUsageCache();
  const usage = getUsage({ home, git: noGit });
  assert.equal(usage.bootSize.length, 2, 'exposed in getUsage');
  let md;
  await handleProvidersApi({ method: 'GET', url: '/__vibesquad/providers/usage-export?format=md' }, {}, { home, ...probeOpts, readBody: async () => ({}), sendJson: (_r, _c, data) => { md = data.markdown; } });
  assert.match(md, /## Boot size/);
  assert.match(md, /\| worker \| claude \| usage \| 10 \| 550 \| 900 \|/);
});

test('usa-14: withPoolAgents attributes antigravity-cli claude-*/gpt-* agents to the 3rd-party pool row only', () => {
  const rows = [
    { provider: 'antigravity-cli', window: '5h', usedPct: 4 },
    { provider: 'antigravity-cli/claude-gpt', window: 'weekly', usedPct: 19 },
  ];
  const none = withPoolAgents(rows, [{ agentId: 'a', provider: 'antigravity-cli', model: 'gemini-4-argon' }, { agentId: 'b', provider: 'claude', model: 'claude-sonnet-5-5' }]);
  assert.equal(none[0].poolAgents, undefined, 'Gemini pool row untouched');
  assert.deepEqual(none[1].poolAgents, { count: 0, agentIds: [], text: '0 VibeSquad agents (used outside VibeSquad)' });
  const some = withPoolAgents(rows, [{ agentId: 'a', provider: 'antigravity-cli', model: 'claude-sonnet-5-5' }, { agentId: 'c', provider: 'antigravity-cli', model: 'gpt-5' }, { agentId: 'd', provider: 'antigravity-cli', model: 'gemini-4' }]);
  assert.deepEqual(some[1].poolAgents, { count: 2, agentIds: ['a', 'c'], text: '2 VibeSquad agents' });
});

test('usa-12 fix1: review prompt emits successRate + basis per profile row, "-" for no-signal, not passRate', () => {
  const usage = {
    totals: { turns: 1 },
    byProfile: [
      { provider: 'claude', profile: 'Implement - Sonnet', role: 'worker', runs: 3, turns: 12, costUsd: 1.5, passRate: 0, successRate: 0.667, successBasis: 'implementer-first-try-pass', costPerMergedUnit: 0.5, avgReviewRounds: 1.3, fixAfterMergeRate: 0 },
      { provider: 'claude', profile: 'Lead - Claude', role: 'lead', runs: 1, turns: 5, costUsd: 1, passRate: 0, successRate: null, successBasis: 'no-signal', costPerMergedUnit: null, avgReviewRounds: 0, fixAfterMergeRate: 0 },
    ],
  };
  const prompt = buildUsageReviewPrompt(usage, { home: tmp(), promptPath: path.join(tmp(), 'missing.md'), warn: () => {} });
  assert.match(prompt, /successRate \(basis\)/);
  assert.match(prompt, /Implement - Sonnet \| worker \| 3 \| 12 \| 1\.5 \| 0\.667 \(implementer-first-try-pass\) \|/);
  assert.match(prompt, /Lead - Claude \| lead \| 1 \| 5 \| 1 \| - \(no-signal\) \|/);
  assert.doesNotMatch(prompt, /\| passRate \|/);
});

// ---------------------------------------------------------------- usa-24: per-Squad filter + autonomy scorecard
function setupAutonomyHome() {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 10, 12);
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [
    { id: 'efi', name: 'Squad EFI [QA]\n## <review>', lanes: [{ id: 'game', code: 'gam' }] },
    { id: 'vibesquad', lanes: [{ id: 'usage', code: 'usa' }] },
  ] }));
  // efi agent resolves its Squad from the team label, vibesquad agent via the lane -> teams.json fallback
  writeAgent(home, 'rn-e', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/wt/unit-e1', meta: { lane: 'game', role: 'worker', profile: 'Implement - Sonnet', labels: { team: 'efi' } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 2 },
  ]);
  writeAgent(home, 'rn-v', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/wt/unit-v1', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
    { ts: T0 + 2000, type: 'turn_done', costUsd: 1 },
  ]);
  const at = (s) => T0 + s * 1000;
  // efi: handoff@10, merge e1@100, xsquad decision@120, needs-you@150 (stalls), blocker@210, decision@260 (unblocks), merge e2@300, you@310
  writeLog(home, 'teams/efi/log.jsonl', L_ENTRY(at(10), 'rn-l', 'game', 'handoff', 'plan A'));
  writeLog(home, 'teams/efi/log.jsonl', L_ENTRY(at(120), 'rn-l', 'game', 'decision', 'xsquad input: need art from VibeSquad'));
  writeLog(home, 'teams/efi/log.jsonl', L_ENTRY(at(150), 'rn-l', 'game', 'needs-you', 'pick a boss'));
  writeLog(home, 'teams/efi/log.jsonl', L_ENTRY(at(210), 'rn-w', 'game', 'blocker', 'turn cap'));
  writeLog(home, 'teams/efi/log.jsonl', L_ENTRY(at(260), 'rn-l', 'game', 'decision', 'bump the cap'));
  writeLog(home, 'teams/efi/log.jsonl', L_ENTRY(at(310), 'rn-l', 'game', 'you', 'thanks'));
  // same needs-you also lands in logs/ (deduped); vibesquad has one quiet decision
  writeLog(home, 'logs/efi--game.jsonl', L_ENTRY(at(150), 'rn-l', 'game', 'needs-you', 'pick a boss'));
  writeLog(home, 'teams/vibesquad/log.jsonl', L_ENTRY(at(50), 'rn-l', 'usage', 'decision', 'ship it'));
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm3\n';
    if (args[0] === 'log') return [
      L('m3', 'm2 b3', sec(at(300)), "Merge branch 'unit-e2' (@gam)"),
      L('b3', 'm2', sec(at(290)), 'feat: e2 (@gam) review r1'),
      L('m2', 'm1 b2', sec(at(200)), "Merge branch 'unit-v1' (@usa)"),
      L('b2', 'm1', sec(at(190)), 'feat: v1 (@usa) review r1'),
      L('m1', 'a1 b1', sec(at(100)), "Merge branch 'unit-e1' (@gam)"),
      L('b1', 'a1', sec(at(90)), 'feat: e1 (@gam) review r1'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  return { home, git, laneCodes: { gam: 'game', usa: 'usage' } };
}

test('usa-24: getUsage({squad}) filters to one Squad, lists all squads, and computes autonomy KPIs', () => {
  const { home, git, laneCodes } = setupAutonomyHome();
  const all = getUsage({ home, git, laneCodes });
  assert.equal(all.squad, null);
  assert.deepEqual(all.squads, ['efi', 'vibesquad']);
  assert.equal(all.totals.turns, 3);
  assert.equal(all.merged.units.length, 3);

  const u = getUsage({ home, git, laneCodes, squad: 'efi' });
  assert.equal(u.squad, 'efi');
  assert.deepEqual(u.squads, ['efi', 'vibesquad'], 'squads stay complete when filtered');
  assert.equal(u.totals.turns, 1, 'only efi turns');
  assert.equal(u.totals.costUsd, 2);
  assert.deepEqual(u.merged.units.map((x) => x.unit).sort(), ['unit-e1', 'unit-e2']);
  assert.deepEqual(u.byLane.map((l) => l.lane), ['game']);

  const a = u.autonomy;
  assert.deepEqual(a.ownerTouches, { total: 3, needsYou: 1, you: 1, xsquadInput: 1, perMergedUnit: 1.5, unitsPerOwnerTouch: 0.67, perHandoff: 3 });
  assert.deepEqual(a.unassistedStreak, { current: 0, longest: 1 }, 'e1 unassisted, e2 had touches since e1');
  // needs-you@150 -> decision@260 = 110s; blocker@210 -> decision@260 = 50s
  assert.deepEqual(a.stalls, { total: 1, blockers: 1, failRuns: 0, medianUnblockMs: 50000, p90UnblockMs: 110000 });
  assert.deepEqual(a.planAutonomy, { handoffs: 1, mergedUnits: 2, unitsPerHandoff: 2, avgPlanCycleMs: 290000 });

  const v = getUsage({ home, git, laneCodes, squad: 'vibesquad' }).autonomy;
  assert.equal(v.ownerTouches.total, 0);
  assert.equal(v.ownerTouches.unitsPerOwnerTouch, null);
  assert.deepEqual(v.unassistedStreak, { current: 1, longest: 1 });
  assert.equal(v.stalls.medianUnblockMs, null);
});

test('usa-24: autonomy.bySquad compares every Squad side by side, also when filtered', () => {
  const { home, git, laneCodes } = setupAutonomyHome();
  for (const squad of [undefined, 'efi']) {
    const rows = getUsage({ home, git, laneCodes, squad }).autonomy.bySquad;
    assert.deepEqual(rows.map((r) => r.squad), ['efi', 'vibesquad']);
    const { squad: _s, ...efi } = rows[0];
    assert.deepEqual(efi, {
      mergedUnits: 2, turns: 1, costUsd: 2, firstTryPassRate: 1, avgReviewRounds: 1, costPerUnit: 1, mergedInCoverage: 2,
      ownerTouches: 3, unitsPerOwnerTouch: 0.67, longestUnassistedStreak: 1, stalls: 1, medianUnblockMs: 50000,
    });
    assert.equal(rows[1].mergedUnits, 1);
    assert.equal(rows[1].turns, 2);
    assert.equal(rows[1].ownerTouches, 0);
  }
});

test('usa-24: filtered view never archives partial data to the ledger', () => {
  const { home, git, laneCodes } = setupAutonomyHome();
  getUsage({ home, git, laneCodes, squad: 'efi' });
  assert.deepEqual(readUsageLedger(home), [], 'squad-filtered call must not sync the ledger');
  getUsage({ home, git, laneCodes });
  assert.ok(readUsageLedger(home).some((r) => r.kind === 'unit'));
});

test('idea-3711: autonomy.bySquad maps backfilled lane merges and canonicalizes squad casing', () => {
  const { home, laneCodes } = setupAutonomyHome();
  const atMs = (s) => T0 + s * 1000;
  // Add a VibeSquad log directory with different casing ("VibeSquad" vs teams.json "vibesquad").
  const teamsLogDir = path.join(home, 'teams', 'VibeSquad');
  fs.mkdirSync(teamsLogDir, { recursive: true });
  fs.writeFileSync(path.join(teamsLogDir, 'log.jsonl'), JSON.stringify({ t: atMs(120), lane: 'usage', type: 'decision', text: 'xsquad input: check' }) + '\n');

  // Replace git so the vibesquad merge has NO (@usa) tag in its subject — only a `unit-usa-*` prefix
  // (backfilled by backfillLane into merged.perLane, previously missed by autonomyMerged).
  const noTagGit = (args) => {
    if (args[0] === 'rev-parse') return 'm3\n';
    if (args[0] === 'log') return [
      L('m3', 'm2 b3', sec(atMs(300)), "Merge branch 'unit-usa-3'"),
      L('b3', 'm2', sec(atMs(290)), 'feat: u3'),
      L('m2', 'm1 b2', sec(atMs(200)), "Merge branch 'unit-e2' (@gam)"),
      L('b2', 'm1', sec(atMs(190)), 'feat: e2 (@gam)'),
      L('m1', 'a1 b1', sec(atMs(100)), "Merge branch 'unit-e1' (@gam)"),
      L('b1', 'a1', sec(atMs(90)), 'feat: e1 (@gam) review r1'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };

  const u = getUsage({ home, git: noTagGit, laneCodes });
  assert.equal(u.merged.perLane.find((l) => l.lane === 'usage')?.mergedUnits, 1, 'perLane counts backfilled merge');
  assert.deepEqual(u.autonomy.bySquad.map((r) => r.squad), ['efi', 'vibesquad'], 'no split VibeSquad/vibesquad rows');
  const vsRow = u.autonomy.bySquad.find((r) => r.squad === 'vibesquad');
  assert.equal(vsRow.mergedUnits, 1, 'autonomy.bySquad credits backfilled usage merge to vibesquad');
});

test('w18-followups M3: Squad filter uses backfilled lane (prefix, ledger, and attributed run)', () => {
  const { home, laneCodes } = setupAutonomyHome();
  const atMs = (s) => T0 + s * 1000;

  // 1. Prefix-backfilled merge (`unit-usa-3`, no (@usa) tag)
  const prefixGit = (args) => {
    if (args[0] === 'rev-parse') return 'm3\n';
    if (args[0] === 'log') return [
      L('m3', 'm2 b3', sec(atMs(300)), "Merge branch 'unit-usa-3'"),
      L('b3', 'm2', sec(atMs(290)), 'feat: u3'),
      L('m2', 'm1 b2', sec(atMs(200)), "Merge branch 'unit-e2' (@gam)"),
      L('b2', 'm1', sec(atMs(190)), 'feat: e2 (@gam)'),
      L('m1', 'a1 b1', sec(atMs(100)), "Merge branch 'unit-e1' (@gam)"),
      L('b1', 'a1', sec(atMs(90)), 'feat: e1 (@gam) review r1'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const vsPrefix = getUsage({ home, git: prefixGit, laneCodes, squad: 'vibesquad' });
  assert.deepEqual(vsPrefix.merged.units.map((x) => x.unit), ['unit-usa-3'], 'vibesquad filter includes prefix-backfilled merge');
  assert.equal(vsPrefix.merged.units[0].lane, 'usage');
  assert.equal(vsPrefix.merged.units[0].laneSource, 'unit-prefix');
  const efiPrefix = getUsage({ home, git: prefixGit, laneCodes, squad: 'efi' });
  assert.deepEqual(efiPrefix.merged.units.map((x) => x.unit).sort(), ['unit-e1', 'unit-e2'], 'efi filter excludes vibesquad prefix-backfilled merge');

  // 2. Ledger-backfilled merge (no tag, no prefix, only ledger row for sha)
  const ledgerPath = path.join(home, 'runner', 'usage-ledger.jsonl');
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify({
    kind: 'unit', sha: 'm4', unit: 'unit-plain-4', lane: 'usage', laneSource: 'run', squad: 'vibesquad',
    mergedAt: new Date(atMs(320)).toISOString(),
  }) + '\n');
  const ledgerGit = (args) => {
    if (args[0] === 'rev-parse') return 'm4\n';
    if (args[0] === 'log') return [
      L('m4', 'm2 b4', sec(atMs(320)), "Merge branch 'unit-plain-4'"),
      L('b4', 'm2', sec(atMs(310)), 'feat: u4'),
      L('m2', 'm1 b2', sec(atMs(200)), "Merge branch 'unit-e2' (@gam)"),
      L('b2', 'm1', sec(atMs(190)), 'feat: e2 (@gam)'),
      L('m1', 'a1 b1', sec(atMs(100)), "Merge branch 'unit-e1' (@gam)"),
      L('b1', 'a1', sec(atMs(90)), 'feat: e1 (@gam) review r1'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const vsLedger = getUsage({ home, git: ledgerGit, laneCodes, squad: 'vibesquad' });
  assert.deepEqual(vsLedger.merged.units.map((x) => x.unit), ['unit-plain-4'], 'vibesquad filter includes ledger-backfilled merge');
  const efiLedger = getUsage({ home, git: ledgerGit, laneCodes, squad: 'efi' });
  assert.deepEqual(efiLedger.merged.units.map((x) => x.unit).sort(), ['unit-e1', 'unit-e2'], 'efi filter excludes ledger-backfilled merge');

  // 3. Run-backfilled merge (no tag, no prefix, no ledger row, only attributed implementer run)
  fs.rmSync(ledgerPath, { force: true });
  writeAgent(home, 'rn-m5-impl', [
    { ts: atMs(250), type: 'created', provider: 'claude', model: 'claude-sonnet-4-5', cwd: '/wt/unit-mystery-5', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { team: 'vibesquad' } } },
    { ts: atMs(315), type: 'turn_done', costUsd: 0.5, inputTokens: 10, outputTokens: 5 },
  ]);
  const runGit = (args) => {
    if (args[0] === 'rev-parse') return 'm5\n';
    if (args[0] === 'log') return [
      L('m5', 'm2 b5', sec(atMs(330)), "Merge branch 'unit-mystery-5'"),
      L('b5', 'm2', sec(atMs(310)), 'feat: u5'),
      L('m2', 'm1 b2', sec(atMs(200)), "Merge branch 'unit-e2' (@gam)"),
      L('b2', 'm1', sec(atMs(190)), 'feat: e2 (@gam)'),
      L('m1', 'a1 b1', sec(atMs(100)), "Merge branch 'unit-e1' (@gam)"),
      L('b1', 'a1', sec(atMs(90)), 'feat: e1 (@gam) review r1'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const vsRun = getUsage({ home, git: runGit, laneCodes, squad: 'vibesquad' });
  assert.deepEqual(vsRun.merged.units.map((x) => x.unit), ['unit-mystery-5'], 'vibesquad filter includes run-backfilled merge');
  assert.equal(vsRun.merged.units[0].laneSource, 'run');
  const efiRun = getUsage({ home, git: runGit, laneCodes, squad: 'efi' });
  assert.deepEqual(efiRun.merged.units.map((x) => x.unit).sort(), ['unit-e1', 'unit-e2'], 'efi filter excludes run-backfilled merge');
});

test('usa-24: review prompt carries the Autonomy by squad block', () => {
  const { home, git, laneCodes } = setupAutonomyHome();
  const prompt = buildUsageReviewPrompt(getUsage({ home, git, laneCodes }), { home });
  assert.match(prompt, /Autonomy by squad/);
  assert.match(prompt, /Note: units\/touch = in-coverage merges ÷ owner touches/);
  assert.match(prompt, /- efi \| 2 \| 3 \| 0\.67 \| 1 \| 1 \| 50000 \|/);
  assert.match(prompt, /- vibesquad \| 1 \| 0 \|/);
  assert.doesNotMatch(prompt, /\(in-cov\b/);
});

test('usa-24: /usage and /usage-export honour ?squad=, markdown has the Autonomy scorecard', async () => {
  const { home, git } = setupAutonomyHome(); // lane codes come from the home teams.json over HTTP
  const call = async (url) => {
    let out;
    await handleProvidersApi({ method: 'GET', url }, {}, {
      home, ...probeOpts, git,
      readBody: async () => ({}),
      sendJson: (_r, code, data) => { out = { code, data }; },
    });
    return out;
  };
  const j = await call('/__vibesquad/providers/usage-export?format=json&squad=efi');
  assert.equal(j.code, 200);
  assert.equal(j.data.squad, 'efi');
  assert.equal(j.data.autonomy.ownerTouches.total, 3);
  assert.ok(j.data.note.includes('Totals and Savings cover Squad EFI [QA] ## <review> · all history.'));
  const live = await call('/__vibesquad/providers/usage?squad=vibesquad');
  assert.equal(live.data.squad, 'vibesquad');
  assert.equal(live.data.totals.turns, 2);
  const md = await call('/__vibesquad/providers/usage-export?format=md&squad=efi');
  const escapedLabel = String.raw`Squad EFI \[QA\] \#\# \<review\>`;
  for (const heading of ['Totals', 'Savings vs solo workflow']) {
    assert.ok(md.data.markdown.includes(`## ${heading} — ${escapedLabel} · all history\n`));
  }
  assert.match(md.data.markdown, /## Autonomy scorecard \(efi\)/);
  assert.match(md.data.markdown, /Note: units\/touch = in-coverage merges ÷ owner touches/);
  assert.match(md.data.markdown, /owner touches: 3 \(needs-you 1, you 1, xsquad input 1\)/);
  assert.match(md.data.markdown, /unassisted merge streak: current 0, longest 1/);
  assert.match(md.data.markdown, /\| efi \| 2 \| 1 \|/);
  assert.doesNotMatch(md.data.markdown, /\(in-cov\b/);
  for (const [squad, label] of [['vibesquad', 'Squad vibesquad'], ['unknown', 'Squad unknown'], [null, 'all Squads']]) {
    const filter = squad ? `&squad=${squad}` : '';
    const json = await call(`/__vibesquad/providers/usage-export?format=json${filter}`);
    assert.equal(json.code, 200);
    assert.equal(json.data.squad, squad);
    assert.ok(json.data.note.includes(`Totals and Savings cover ${label} · all history.`));
    const markdown = await call(`/__vibesquad/providers/usage-export?format=md${filter}`);
    assert.ok(markdown.data.markdown.includes(`## Totals — ${label} · all history\n`));
    if (!squad) assert.match(markdown.data.markdown, /## Autonomy scorecard\n/);
  }
});

// ---- usa-26: ready-time gauge + compaction cost (idea-153, idea-132) ----

test('usage ready-time: median/p90 first response + first text, excl/incl queue, per provider; restarts and outliers skipped', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 10, 12);
  const mk = (id, provider, evs, meta = { lane: 'usage', role: 'worker' }) =>
    writeAgent(home, id, [{ ts: T0, type: 'created', provider, model: 'm', meta }, ...evs.map((e) => ({ ...e, ts: T0 + e.at }))]);
  // claude: no queue, first output at 10s / 20s
  mk('c1', 'claude', [{ at: 10_000, type: 'output', text: 'hi' }]);
  mk('c2', 'claude', [{ at: 20_000, type: 'output', text: 'hi' }]);
  // gemini: thought at 4s, text at 30s; queued 0..20s -> excl queue 4s-... (first response 4s... queue 20s clamps to 0)
  mk('g1', 'gemini', [{ at: 100, type: 'status', status: 'queued' }, { at: 20_100, type: 'status', status: 'running' }, { at: 24_000, type: 'thought', text: 'x' }, { at: 30_000, type: 'output', text: 'y' }]);
  // restarted (label) and resumed (event) runs are excluded
  mk('r1', 'claude', [{ at: 1000, type: 'output', text: 'hi' }], { lane: 'usage', role: 'worker', labels: { 'vs.restarted-from': 'rn-old' } });
  mk('r2', 'claude', [{ at: 500, type: 'resume' }, { at: 1000, type: 'output', text: 'hi' }]);
  // outlier > 30 min and a run that never answered
  mk('o1', 'claude', [{ at: 31 * 60_000, type: 'output', text: 'late' }]);
  mk('n1', 'claude', [{ at: 1000, type: 'status', status: 'running' }]);
  const rt = getUsage({ home, git: noGit }).readyTime;
  assert.deepEqual(rt.baseline, { paseoSpawnMedianMs: 165000, runnerSpawnMedianMs: 450 });
  assert.equal(rt.overall.count, 3);
  assert.equal(rt.overall.queuedCount, 1);
  assert.equal(rt.overall.queuedShare, 0.333);
  const c = rt.byProvider.find((g) => g.provider === 'claude');
  assert.equal(c.count, 2);
  assert.equal(c.medianFirstResponseMs, 10_000);
  assert.equal(c.p90FirstResponseMs, 20_000);
  assert.equal(c.medianQueuedMs, null);
  const g = rt.byProvider.find((x) => x.provider === 'gemini');
  assert.equal(g.count, 1);
  assert.equal(g.medianFirstResponseMs, 24_000); // thought beats text
  assert.equal(g.medianFirstResponseExclQueueMs, 4_000); // minus the 20s queue
  assert.equal(g.medianReadyMs, 30_000);
  assert.equal(g.medianReadyExclQueueMs, 10_000);
  assert.equal(g.medianQueuedMs, 20_000);
  assert.equal(rt.byProvider[0].provider, 'claude'); // sorted by count desc
});

test('usage ready-time: empty home yields null stats and zeroed compaction', () => {
  const home = tmp();
  clearUsageCache();
  const u = getUsage({ home, git: noGit });
  assert.equal(u.readyTime.overall.count, 0);
  assert.equal(u.readyTime.overall.medianFirstResponseMs, null);
  assert.deepEqual(u.readyTime.byProvider, []);
  assert.equal(u.compaction.runs, 0);
  assert.equal(u.compaction.avgCostUsd, null);
});

test('usage compaction: /compact turn cost + tokens, tokens saved, and handoff overhead', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 10, 12);
  writeAgent(home, 'rn-l', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead' } },
    { ts: T0 + 1, type: 'input', text: 'work' },
    { ts: T0 + 2, type: 'usage', inputTokens: 5000, outputTokens: 500 },
    { ts: T0 + 3, type: 'turn_done', costUsd: 1.0 },
    { ts: T0 + 4, type: 'input', text: '/compact keep the brief' },
    { ts: T0 + 6, type: 'compacted', before: 150000, after: 40000 }, // real /compact: no usage before compacted
    { ts: T0 + 6.5, type: 'usage', contextTokens: 40000, inputTokens: 40000, outputTokens: 0 }, // adapter post_tokens
    { ts: T0 + 7, type: 'turn_done', costUsd: 1.25 },
    { ts: T0 + 8, type: 'input', text: 'more work' },
    { ts: T0 + 9, type: 'usage', inputTokens: 300, outputTokens: 50 },
    { ts: T0 + 10, type: 'turn_done', costUsd: 1.5 },
  ]);
  writeAgent(home, 'rn-h', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead', labels: { 'vs.handoff-from': 'rn-l' } } },
    { ts: T0 + 1, type: 'input', text: 'continue' },
    { ts: T0 + 2, type: 'turn_done', costUsd: 0.6 },
  ]);
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.runs, 1);
  assert.equal(cp.totalCostUsd, 0.25); // only the turn answering /compact
  assert.equal(cp.avgCostUsd, 0.25);
  assert.equal(cp.totalTokens, 40000);
  assert.equal(cp.avgTokens, 40000);
  assert.equal(cp.tokensSaved, 110000);
  assert.equal(cp.handoffRuns, 1);
  assert.equal(cp.avgHandoffCostUsd, 0.6);
  assert.ok(cp.restartOverheadCostUsd >= 0.6);
});

test('usage compaction: /compact arriving mid-turn is not charged the prior turn (real shape: input, usage, turn_done, usage, compacted, turn_done)', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 10, 12);
  writeAgent(home, 'rn-m', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead' } },
    { ts: T0 + 1, type: 'input', text: 'work' },
    { ts: T0 + 2, type: 'input', text: '/compact keep the brief' }, // steered into the live turn
    { ts: T0 + 3, type: 'usage', inputTokens: 120000, outputTokens: 20000 }, // old turn's call
    { ts: T0 + 4, type: 'turn_done', costUsd: 2.0 }, // old turn ends first: must not be consumed
    { ts: T0 + 6, type: 'compacted', before: 150000, after: 12000 },
    { ts: T0 + 7, type: 'usage', contextTokens: 12000, inputTokens: 12000, outputTokens: 0 }, // the turn's only usage: adapter post_tokens
    { ts: T0 + 8, type: 'turn_done', costUsd: 2.1 },
  ]);
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.runs, 1);
  assert.equal(cp.totalTokens, 12000);
  assert.equal(cp.totalCostUsd, 0.1);
  assert.equal(cp.tokensSaved, 138000);
});

// ---- usa-38: compaction vs handoff decision metric (idea-381) ----

test('usa-38: compact-step vs-log outcomes fold into compaction (okRate, medians, meanOkCostUsd, failedCostUsd)', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 11, 12);
  const step = (at, agent, text) => writeLog(home, 'logs/usage--compaction.jsonl', L_ENTRY(T0 + at, agent, 'usage', 'metric', text));
  step(1, 'rn-a', 'compact-step agent agent=rn-a outcome=ok before=150000 after=15000 cap=150000 ms=56000 costUsd=0.20 tokens=12000');
  step(2, 'rn-b', 'compact-step agent agent=rn-b outcome=ok before=100000 after=20000 cap=150000 ms=60000 costUsd=0.20 tokens=10000');
  step(3, 'rn-c', 'compact-step agent agent=rn-c outcome=ok before=120000 after=24000 cap=150000 ms=50000'); // no costUsd field
  step(4, 'rn-d', 'compact-step agent agent=rn-d outcome=failed before=158000 after=? cap=150000 ms=2500 costUsd=0.10 tokens=2000 -> falling through to handoff');
  step(5, 'rn-e', 'compact-step agent agent=rn-e outcome=timeout before=152000 after=? cap=150000 ms=125000 -> falling through to handoff');
  step(6, 'rn-f', 'compact-step agent agent=rn-f outcome=still-over before=160000 after=155000 cap=150000 ms=60000 costUsd=0.20 tokens=5000 -> falling through to handoff');
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.attempts, 6);
  assert.equal(cp.okCount, 3);
  assert.equal(cp.failedCount, 1);
  assert.equal(cp.timeoutCount, 1);
  assert.equal(cp.stillOverCount, 1);
  assert.equal(cp.okRate, 0.5);
  assert.equal(cp.medianBeforeTokens, 120000);
  assert.equal(cp.medianAfterTokens, 20000);
  assert.equal(cp.medianDropPct, 0.8);
  assert.equal(cp.meanOkCostUsd, 0.2); // mean over the 2 ok events that logged costUsd (0.20+0.20)/2
  assert.equal(cp.failedCostUsd, 0.3); // failed 0.10 + still-over 0.20
  // existing fields intact when there are no agent logs
  assert.equal(cp.runs, 0);
  assert.equal(cp.avgCostUsd, null);
  assert.equal(cp.handoffRuns, 0);
});

test('idea-2743: compact-life-cap lines count per kind in lifeCapCount and never touch attempts/okRate', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 11, 12);
  const line = (at, agent, text) => writeLog(home, 'logs/usage--compaction.jsonl', L_ENTRY(T0 + at, agent, 'usage', 'metric', text));
  const none = getUsage({ home, git: noGit }).compaction;
  assert.deepEqual(none.lifeCapCount, {}); // baseline: no lines -> empty
  clearUsageCache();
  line(1, 'rn-a', 'compact-step lead agent=rn-a outcome=ok before=150000 after=15000 cap=150000 ms=56000');
  line(2, 'rn-b', 'compact-life-cap lead agent=rn-b count=5 cap=150000 before=160000 reason=life-cap -> falling through to handoff');
  line(3, 'rn-c', 'compact-life-cap lead agent=rn-c count=5 cap=150000 before=170000 reason=life-cap -> falling through to handoff');
  line(4, 'rn-d', 'compact-life-cap buddy agent=rn-d count=5 cap=150000 before=180000 reason=life-cap -> falling through to handoff');
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.deepEqual(cp.lifeCapCount, { lead: 2, buddy: 1 });
  assert.equal(cp.attempts, 1);
  assert.equal(cp.okRate, 1);
});

test('usa-38: successor first-turn + predecessor wrap-up costs fold into handoff overhead', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 11, 12);
  writeAgent(home, 'rn-pred', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead' } },
    { ts: T0 + 1, type: 'input', text: 'work' },
    { ts: T0 + 2, type: 'turn_done', costUsd: 1.0 },
    { ts: T0 + 3, type: 'input', serverPing: true, text: 'Wrap up: stop dispatching new blocks, let in-flight workers finish' },
    { ts: T0 + 4, type: 'turn_done', costUsd: 1.3 },
    { ts: T0 + 5, type: 'input', serverPing: true, text: 'Wrap up: stop dispatching new blocks, run vs handoff' },
    { ts: T0 + 6, type: 'turn_done', costUsd: 1.8 },
  ]);
  writeAgent(home, 'rn-succ1', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead', labels: { 'vs.handoff-from': 'rn-pred' } } },
    { ts: T0 + 1, type: 'input', text: 'takeover' },
    { ts: T0 + 2, type: 'turn_done', costUsd: 0.4 },
    { ts: T0 + 3, type: 'input', text: 'more work' },
    { ts: T0 + 4, type: 'turn_done', costUsd: 0.9 },
  ]);
  writeAgent(home, 'rn-succ2', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead', labels: { 'vs.handoff-from': 'rn-pred2' } } },
    { ts: T0 + 1, type: 'input', text: 'takeover' },
    { ts: T0 + 2, type: 'turn_done', costUsd: 0.6 },
  ]);
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.handoffRuns, 2);
  assert.equal(cp.meanSuccessorFirstTurnCostUsd, 0.5); // (0.4 + 0.6) / 2
  assert.equal(cp.predecessorWrapUpTurns, 2);
  assert.equal(cp.predecessorWrapUpCostUsd, 0.8); // 0.3 + 0.5
  assert.equal(cp.meanPredecessorWrapUpCostUsd, 0.4); // 0.8 / 2 turns
  assert.equal(cp.meanHandoffOverheadCostUsd, 0.9); // 0.5 + 0.4
});

test('usa-38: no compactions or handoffs yields null EXP3 fields', () => {
  const home = tmp();
  clearUsageCache();
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.attempts, 0);
  assert.equal(cp.okRate, null);
  assert.equal(cp.medianBeforeTokens, null);
  assert.equal(cp.medianAfterTokens, null);
  assert.equal(cp.medianDropPct, null);
  assert.equal(cp.meanOkCostUsd, null);
  assert.equal(cp.failedCostUsd, 0);
  assert.equal(cp.meanSuccessorFirstTurnCostUsd, null);
  assert.equal(cp.predecessorWrapUpTurns, 0);
  assert.equal(cp.predecessorWrapUpCostUsd, 0);
  assert.equal(cp.meanPredecessorWrapUpCostUsd, null);
  assert.equal(cp.meanHandoffOverheadCostUsd, null);
});

test('usa-38: markdown export prints compaction outcomes and handoff overhead', async () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 11, 12);
  writeLog(home, 'logs/usage--compaction.jsonl', L_ENTRY(T0 + 1, 'rn-a', 'usage', 'metric', 'compact-step agent agent=rn-a outcome=ok before=150000 after=15000 cap=150000 ms=56000 costUsd=0.20 tokens=12000'));
  writeLog(home, 'logs/usage--compaction.jsonl', L_ENTRY(T0 + 2, 'rn-b', 'usage', 'metric', 'compact-step agent agent=rn-b outcome=failed before=158000 after=? cap=150000 ms=2500 costUsd=0.10 tokens=2000 -> falling through to handoff'));
  writeAgent(home, 'rn-succ', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead', labels: { 'vs.handoff-from': 'rn-pred' } } },
    { ts: T0 + 1, type: 'input', text: 'takeover' },
    { ts: T0 + 2, type: 'turn_done', costUsd: 0.4 },
  ]);
  const call = async (url) => {
    let out;
    await handleProvidersApi({ method: 'GET', url }, {}, {
      home, ...probeOpts, git: noGit,
      readBody: async () => ({}),
      sendJson: (_r, code, data) => { out = { code, data }; },
    });
    return out;
  };
  const md = await call('/__vibesquad/providers/usage-export?format=md');
  assert.equal(md.code, 200);
  assert.match(md.data.markdown, /## Compaction vs handoff/);
  assert.match(md.data.markdown, /outcomes: 2 attempts \(50% ok\) \| ok 1 \/ failed 1 \/ timeout 0 \/ still-over 0/);
  assert.match(md.data.markdown, /token drop \(ok\): median 150000 -> 15000 \(90%\)/);
  assert.match(md.data.markdown, /successor 1st turn: \$0\.4 \| predecessor wrap-up: \$- \| handoff overhead \$0\.4/);
});

test('K2a: compact-step lines carrying reason=/attempts= after tokens= still parse the old fields', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 24, 12);
  const step = (at, agent, text) => writeLog(home, 'logs/usage--compaction.jsonl', L_ENTRY(T0 + at, agent, 'usage', 'metric', text));
  step(1, 'rn-a', 'compact-step lead agent=rn-a outcome=ok before=150000 after=15000 cap=150000 ms=56000 costUsd=0.20 tokens=12000 attempts=2');
  step(2, 'rn-b', 'compact-step lead agent=rn-b outcome=ok before=100000 after=20000 cap=150000 ms=60000 costUsd=0.30 tokens=10000 attempts=1');
  step(3, 'rn-c', 'compact-step lead agent=rn-c outcome=failed before=158000 after=? cap=150000 ms=2500 costUsd=0.10 tokens=2000 reason=no-boundary attempts=3 -> falling through to handoff');
  step(4, 'rn-d', 'compact-step buddy agent=rn-d outcome=timeout before=152000 after=? cap=150000 ms=600000 reason=queue attempts=1 -> falling through to handoff');
  step(5, 'rn-e', 'compact-step lead agent=rn-e outcome=failed before=152000 after=? cap=150000 ms=12 reason=label-write attempts=0 -> falling through to handoff');
  step(6, 'rn-f', 'compact-step lead agent=rn-f outcome=ok before=120000 after=24000 cap=150000 ms=50000 tokens=9000 attempts=1'); // no costUsd field
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.attempts, 6); // events, not sends: attempts= is not read as a count
  assert.equal(cp.okCount, 3);
  assert.equal(cp.failedCount, 2);
  assert.equal(cp.timeoutCount, 1);
  assert.equal(cp.okRate, 0.5);
  assert.equal(cp.medianBeforeTokens, 120000);
  assert.equal(cp.medianAfterTokens, 20000);
  assert.equal(cp.meanOkCostUsd, 0.25);
  assert.equal(cp.failedCostUsd, 0.1);
});

test('K2a cleanup: pre-cleanup lines (retries= / c2Ignored=) and post-cleanup lines (no such fields) parse alike', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 11, 6, 12);
  const step = (at, agent, text) => writeLog(home, 'logs/usage--compaction.jsonl', L_ENTRY(T0 + at, agent, 'usage', 'metric', text));
  // usa-77 / usa-78 format (before the K2a cleanup)
  step(1, 'rn-a', 'compact-step lead agent=rn-a outcome=ok before=150000 after=15000 cap=150000 ms=56000 costUsd=0.20 tokens=12000 attempts=3 retries=C1,C3/4 c2Ignored=2');
  step(2, 'rn-b', 'compact-step lead agent=rn-b outcome=failed before=158000 after=? cap=150000 ms=2500 costUsd=0.10 tokens=2000 reason=no-boundary attempts=3 retries=C3/4,gone -> falling through to handoff');
  step(3, 'rn-c', 'compact-step buddy agent=rn-c outcome=timeout before=152000 after=? cap=150000 ms=600000 reason=queue attempts=1 c2Ignored=1 -> falling through to handoff');
  // post-cleanup format: one send, C2/C3/C4 landings fail closed with their own reason
  step(4, 'rn-d', 'compact-step lead agent=rn-d outcome=ok before=100000 after=20000 cap=150000 ms=60000 costUsd=0.30 tokens=10000 attempts=1');
  step(5, 'rn-e', 'compact-step lead agent=rn-e outcome=failed before=152000 after=? cap=150000 ms=40 reason=ended-before-start attempts=1 -> falling through to handoff');
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.attempts, 5);
  assert.deepEqual([cp.okCount, cp.failedCount, cp.timeoutCount, cp.stillOverCount], [2, 2, 1, 0]);
  assert.equal(cp.okRate, 0.4);
  assert.equal(cp.medianBeforeTokens, 100000); // nearest-rank pctile over [100000, 150000]
  assert.equal(cp.medianAfterTokens, 15000);
  assert.equal(cp.meanOkCostUsd, 0.25);
  assert.equal(cp.failedCostUsd, 0.1);
});

test('usa-38: compact-step lines landing in both logs/*.jsonl and teams/<t>/log.jsonl are deduped', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 11, 12);
  const text = 'compact-step agent agent=rn-a outcome=ok before=150000 after=15000 cap=150000 ms=56000 costUsd=0.20 tokens=12000';
  writeLog(home, 'logs/vibesquad--usage.jsonl', L_ENTRY(T0, 'rn-a', 'usage', 'metric', text));
  writeLog(home, 'teams/vibesquad/log.jsonl', L_ENTRY(T0, 'rn-a', 'usage', 'metric', text));
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.attempts, 1);
  assert.equal(cp.okCount, 1);
});

test('usa-38: a successor whose first turn_done has no costUsd does not dilute meanSuccessorFirstTurnCostUsd', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 11, 12);
  writeAgent(home, 'rn-nocost', [
    { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'm', meta: { lane: 'usage', role: 'lead', labels: { 'vs.handoff-from': 'rn-pred' } } },
    { ts: T0 + 1, type: 'input', text: 'takeover' },
    { ts: T0 + 2, type: 'turn_done' }, // no costUsd -> firstTurnCostUsd stays null
  ]);
  writeAgent(home, 'rn-cost', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead', labels: { 'vs.handoff-from': 'rn-pred2' } } },
    { ts: T0 + 1, type: 'input', text: 'takeover' },
    { ts: T0 + 2, type: 'turn_done', costUsd: 0.5 },
  ]);
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.meanSuccessorFirstTurnCostUsd, 0.5); // only rn-cost counts; the no-cost successor is excluded, not $0
});

test('usa-38: WRITE_HANDOFF_PROMPT ("Write handoff now: ...") also counts as a predecessor wrap-up turn', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 11, 12);
  writeAgent(home, 'rn-pred', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead' } },
    { ts: T0 + 1, type: 'input', text: 'work' },
    { ts: T0 + 2, type: 'turn_done', costUsd: 1.0 },
    { ts: T0 + 3, type: 'input', serverPing: true, text: 'Write handoff now: run vs handoff --judgment-file f and finish your turn' },
    { ts: T0 + 4, type: 'turn_done', costUsd: 1.2 },
  ]);
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.predecessorWrapUpTurns, 1);
  assert.equal(cp.predecessorWrapUpCostUsd, 0.2);
  assert.equal(cp.meanPredecessorWrapUpCostUsd, 0.2);
});

test('usa-38: agent-log compactions without compact-step metric lines leave attempts=0 and okRate=null', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 11, 12);
  writeAgent(home, 'rn-c', [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', meta: { lane: 'usage', role: 'lead' } },
    { ts: T0 + 1, type: 'input', text: '/compact keep the brief' },
    { ts: T0 + 2, type: 'compacted', before: 150000, after: 12000 },
    { ts: T0 + 3, type: 'usage', inputTokens: 12000, outputTokens: 0 },
    { ts: T0 + 4, type: 'turn_done', costUsd: 1.1 },
  ]);
  const cp = getUsage({ home, git: noGit }).compaction;
  assert.equal(cp.runs, 1); // the agent-log compaction is still counted
  assert.equal(cp.attempts, 0); // but no compact-step metric lines -> 0, not run-fallback
  assert.equal(cp.okCount, 0);
  assert.equal(cp.okRate, null); // never 1: derived only from real counts
});

test('usa-38: squad filter honors a compact-step entry team field when the lane is unmapped', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 11, 12);
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [{ id: 'vibesquad', lanes: [{ id: 'usage', code: 'usa' }] }] }));
  // lane is not in teams.json, but the entry's team field names the squad
  writeLog(home, 'logs/other--compaction.jsonl', { ts: new Date(T0).toISOString(), agent: 'rn-a', lane: 'unmapped', type: 'metric', team: 'vibesquad', text: 'compact-step agent agent=rn-a outcome=ok before=150000 after=15000 cap=150000 ms=56000 costUsd=0.20 tokens=12000', refs: [] });
  const cp = getUsage({ home, git: noGit, squad: 'vibesquad' }).compaction;
  assert.equal(cp.attempts, 1);
  assert.equal(cp.okCount, 1);
});

test('usage ready-time: a queued status after the first response (follow-up turn behind the cap) does not redefine the spawn queue wait', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 10, 12);
  writeAgent(home, 'late-q', [
    { ts: T0, type: 'created', provider: 'gemini', model: 'm', meta: { lane: 'usage', role: 'worker' } },
    { ts: T0 + 1000, type: 'status', status: 'running' },
    { ts: T0 + 5000, type: 'output', text: 'hi' },
    { ts: T0 + 6000, type: 'status', status: 'idle' },
    { ts: T0 + 60_000, type: 'status', status: 'queued' }, // later follow-up queued
    { ts: T0 + 90_000, type: 'status', status: 'running' },
  ]);
  const g = getUsage({ home, git: noGit }).readyTime.byProvider[0];
  assert.equal(g.count, 1);
  assert.equal(g.queuedCount, 0);
  assert.equal(g.medianQueuedMs, null);
  assert.equal(g.medianFirstResponseExclQueueMs, 5000);
});

// usa-28: live-data fixes. EFI shape: 1,100+ pooled merges that all predate the squad's first log entry (git history older
// than the logs), touches that only start afterwards, and a Squad with touches but zero merges ("site").
test('usa-28: merges older than the squad log coverage are not unassisted-streak units; no-merge squads get null units/touch', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 10, 12);
  const at = (s) => T0 + s * 1000;
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [
    { id: 'efi', lanes: [{ id: 'game', code: 'gam' }] },
    { id: 'site', lanes: [{ id: 'web', code: 'web' }] },
  ] }));
  // logs begin at +1000s; the 5 efi merges are at +10..+50s (before any log), +1050s is one real in-coverage merge, before the touches
  writeLog(home, 'teams/efi/log.jsonl', L_ENTRY(at(1000), 'rn-l', 'game', 'handoff', 'plan A'));
  writeLog(home, 'teams/efi/log.jsonl', L_ENTRY(at(1100), 'rn-l', 'game', 'needs-you', 'pick a boss'));
  writeLog(home, 'teams/efi/log.jsonl', L_ENTRY(at(1200), 'rn-l', 'game', 'you', 'ok'));
  writeLog(home, 'teams/site/log.jsonl', L_ENTRY(at(1000), 'rn-l', 'web', 'needs-you', 'a'));
  writeLog(home, 'teams/site/log.jsonl', L_ENTRY(at(1010), 'rn-l', 'web', 'needs-you', 'b'));
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm6\n';
    if (args[0] === 'log') return [
      L('m6', 'm5 b6', sec(at(1050)), "Merge branch 'unit-e6' (@gam)"),
      L('b6', 'm5', sec(at(1040)), 'feat: e6 (@gam)'),
      ...[5, 4, 3, 2, 1].flatMap((i) => [
        L(`m${i}`, `${i > 1 ? `m${i - 1}` : 'a1'} b${i}`, sec(at(i * 10)), `Merge branch 'unit-e${i}' (@gam)`),
        L(`b${i}`, i > 1 ? `m${i - 1}` : 'a1', sec(at(i * 10 - 5)), `feat: e${i} (@gam)`),
      ]),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const laneCodes = { gam: 'game', web: 'web' };
  const u = getUsage({ home, git, laneCodes, squad: 'efi' });
  assert.equal(u.merged.units.length, 6);
  const a = u.autonomy;
  assert.deepEqual(a.unassistedStreak, { current: 1, longest: 1 }, 'only the in-coverage merge counts, not all 6');
  assert.equal(a.ownerTouches.total, 2);
  assert.equal(a.ownerTouches.unitsPerOwnerTouch, 0.5);
  // handoff@1000 -> merge@1050 on the same lane still produces a plan cycle
  assert.equal(a.planAutonomy.avgPlanCycleMs, 50000);
  const rows = Object.fromEntries(u.autonomy.bySquad.map((r) => [r.squad, r]));
  assert.equal(rows.efi.mergedUnits, 6, 'bySquad still reports every merge');
  assert.equal(rows.site.ownerTouches, 2);
  assert.equal(rows.site.mergedUnits, 0);
  assert.equal(rows.site.unitsPerOwnerTouch, null, 'no units -> null, consistent with perMergedUnit');
  const s = getUsage({ home, git, laneCodes, squad: 'site' }).autonomy;
  assert.equal(s.ownerTouches.perMergedUnit, null);
  assert.equal(s.ownerTouches.unitsPerOwnerTouch, null);
  assert.deepEqual(s.unassistedStreak, { current: 0, longest: 0 });

  // usa-73: in-cov appears when mergedInCoverage differs from mergedUnits, absent when equal
  const prompt = buildUsageReviewPrompt(u, { home });
  assert.match(prompt, /Note: units\/touch = in-coverage merges ÷ owner touches/);
  assert.match(prompt, /- efi \| 6 \(in-cov 1\) \| 2 \| 0\.5 \|/);
  assert.match(prompt, /- site \| 0 \| 2 \| - \|/);
  assert.doesNotMatch(prompt, /site \| 0 \(in-cov/);

  const md = usageToMarkdown(u);
  assert.match(md, /Note: units\/touch = in-coverage merges ÷ owner touches/);
  assert.match(md, /\| efi \| 6 \(in-cov 1\) \|/);
  assert.match(md, /\| site \| 0 \|/);
  assert.doesNotMatch(md, /site \| 0 \(in-cov/);
});

test('usa-73: buildUsageReviewPrompt and markdown export show in-cov when counts differ and omit when equal', () => {
  assert.equal(formatMergedCount({ mergedUnits: 810, mergedInCoverage: 261 }), '810 (in-cov 261)');
  assert.equal(formatMergedCount({ mergedUnits: 1, mergedInCoverage: 0 }), '1 (in-cov 0)');
  assert.equal(formatMergedCount({ mergedUnits: 5, mergedInCoverage: 5 }), '5');
  assert.equal(formatMergedCount({ mergedUnits: 0, mergedInCoverage: 0 }), '0');
  assert.equal(formatMergedCount({ mergedUnits: 3 }), '3');

  const usageMock = {
    autonomy: {
      ownerTouches: { total: 10, needsYou: 4, you: 3, xsquadInput: 3 },
      unassistedStreak: { current: 2, longest: 5 },
      stalls: { total: 1, blockers: 1, failRuns: 0, medianUnblockMs: 1000, p90UnblockMs: 2000 },
      planAutonomy: { handoffs: 2, mergedUnits: 4, unitsPerHandoff: 2, avgPlanCycleMs: 10000 },
      bySquad: [
        { squad: 'efi', mergedUnits: 810, mergedInCoverage: 261, turns: 100, costUsd: 50, firstTryPassRate: 0.8, avgReviewRounds: 1.2, costPerUnit: 0.06, ownerTouches: 297, unitsPerOwnerTouch: 0.88, longestUnassistedStreak: 12, stalls: 3, medianUnblockMs: 500 },
        { squad: 'site', mergedUnits: 1, mergedInCoverage: 0, turns: 20, costUsd: 10, firstTryPassRate: null, avgReviewRounds: null, costPerUnit: 10, ownerTouches: 16, unitsPerOwnerTouch: null, longestUnassistedStreak: 0, stalls: 0, medianUnblockMs: null },
        { squad: 'equal-sq', mergedUnits: 4, mergedInCoverage: 4, turns: 15, costUsd: 5, firstTryPassRate: 1, avgReviewRounds: 1, costPerUnit: 1.25, ownerTouches: 2, unitsPerOwnerTouch: 2, longestUnassistedStreak: 4, stalls: 0, medianUnblockMs: null },
      ],
    },
  };

  const prompt = buildUsageReviewPrompt(usageMock);
  assert.match(prompt, /Autonomy by squad/);
  assert.match(prompt, /Note: units\/touch = in-coverage merges ÷ owner touches \(merges before a squad's first log entry are excluded; "-" = no in-coverage merges\)\./);
  assert.match(prompt, /- efi \| 810 \(in-cov 261\) \| 297 \| 0\.88 \| 12 \| 3 \| 500 \| 0\.06/);
  assert.match(prompt, /- site \| 1 \(in-cov 0\) \| 16 \| - \| 0 \| 0 \| - \| 10/);
  assert.match(prompt, /- equal-sq \| 4 \| 2 \| 2 \| 4 \| 0 \| - \| 1\.25/);
  assert.doesNotMatch(prompt, /equal-sq \| 4 \(in-cov/);

  const md = usageToMarkdown(usageMock);
  assert.match(md, /## Autonomy scorecard/);
  assert.match(md, /Note: units\/touch = in-coverage merges ÷ owner touches \(merges before a squad's first log entry are excluded; "-" = no in-coverage merges\)\./);
  assert.match(md, /\| efi \| 810 \(in-cov 261\) \| 100 \| \$50 \| 0\.8 \| 1\.2 \| \$0\.06 \| 297 \| 0\.88 \| 12 \| 3 \| 500 \|/);
  assert.match(md, /\| site \| 1 \(in-cov 0\) \| 20 \| \$10 \| - \| - \| \$10 \| 16 \| - \| 0 \| 0 \| - \|/);
  assert.match(md, /\| equal-sq \| 4 \| 15 \| \$5 \| 1 \| 1 \| \$1\.25 \| 2 \| 2 \| 4 \| 0 \| - \|/);
  assert.doesNotMatch(md, /equal-sq \| 4 \(in-cov/);
});

// ---------------------------------------------------------------- usa-29: v0.4 telemetry (Model x Stakes x JobKind)
test('usa-29: jobKind + stakes fold onto agents; byProfile collapses legacy profiles into Model x Stakes x Kind rows', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  const mk = (id, meta) => writeAgent(home, id, [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/w/' + id, meta: { lane: 'usage', role: 'worker', ...meta } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  // different legacy profiles on the same model/stakes/kind collapse into ONE row
  mk('rn-i1', { profile: 'Implement - Sonnet' });
  mk('rn-i2', { profile: 'Work Order - Sonnet' });
  mk('rn-i3', { profile: 'Implement - Sonnet', stakes: 'tierA-security' });
  mk('rn-i4', { profile: 'Implement - Sonnet', labels: { 'vs.route': 'mechanical' } });
  mk('rn-i5', { profile: 'Implement - Sonnet', labels: { stakes: 'bogus' } }); // unknown stakes -> normal
  mk('rn-rev', { profile: 'Review - Gemini' });
  mk('rn-ro', { profile: 'Implement - Sonnet', title: 'Usa1 · re-review' });
  mk('rn-dig', { profile: 'Pre-check - Flash' });
  mk('rn-dig2', { profile: 'Implement - Sonnet', labels: { digestFor: 'rn-i1' } });
  mk('rn-scout', { profile: 'Scout - Haiku' });
  mk('rn-lead', { role: 'lead', profile: 'Lead - Claude' });
  mk('rn-fbuddy', { role: 'former-brainstorm', profile: 'Buddy' });
  const u = getUsage({ home, git: noGit });
  const row = (model, stakes, kind) => u.byProfile.find((p) => p.model === model && p.stakes === stakes && p.jobKind === kind);
  const impl = row('claude-sonnet-5-5', 'normal', 'implementer');
  assert.equal(impl.runs, 3, 'rn-i1, rn-i2 and rn-i5 collapse (profile name not in the key; bogus stakes -> normal)');
  assert.equal(impl.profile, 'claude-sonnet-5-5 · normal (implementer)');
  assert.equal(row('claude-sonnet-5-5', 'tierA-security', 'implementer').runs, 1);
  assert.equal(row('claude-sonnet-5-5', 'mechanical', 'implementer').runs, 1, 'vs.route label folds stakes');
  assert.equal(row('claude-sonnet-5-5', 'normal', 'reviewer').runs, 2, 'Review profile + re-review title');
  assert.equal(row('claude-sonnet-5-5', 'normal', 'digest').runs, 2, 'Pre-check profile + digestFor label');
  assert.equal(row('claude-sonnet-5-5', 'normal', 'scout').runs, 1);
  assert.equal(row('claude-sonnet-5-5', 'normal', 'lead').runs, 1);
  assert.equal(row('claude-sonnet-5-5', 'normal', 'brainstorm').runs, 1, 'former-brainstorm keeps its kind');
  assert.equal(u.byProfile.length, 8);
  assert.equal(row('claude-sonnet-5-5', 'normal', 'reviewer').successBasis, 'no-signal');
  assert.equal(row('claude-sonnet-5-5', 'normal', 'lead').successBasis, 'no-signal');
  assert.equal(row('claude-sonnet-5-5', 'normal', 'digest').successBasis, 'no-signal');
});

test('UX Reviewer profile classifies as reviewer regardless of title (not scout) and is a non-implementer', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  const mk = (id, meta) => writeAgent(home, id, [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-opus-5-5', cwd: '/w/' + id, meta: { lane: 'usage', role: 'worker', profile: 'UX Reviewer - Opus', ...meta } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  mk('rn-ux1', { title: 'UX Reviewer · phase 1' });
  mk('rn-ux2', { title: 'UX pass · phase 1' });
  const u = getUsage({ home, git: noGit });
  const rows = u.byProfile.filter((p) => p.model === 'claude-opus-5-5');
  assert.deepEqual(rows.map((p) => [p.jobKind, p.runs]), [['reviewer', 2]], 'both titles land in one reviewer row');
});

test('R1 fu: a role spawn labelled "UX Review" classifies as reviewer (title without review words)', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 27, 12);
  writeAgent(home, 'rn-uxr', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-opus-5-5', cwd: '/w/rn-uxr', meta: { lane: 'usage', role: 'worker', profile: 'UX Review', title: 'UX pass · phase 2' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  const u = getUsage({ home, git: noGit });
  assert.deepEqual(u.byProfile.filter((p) => p.model === 'claude-opus-5-5').map((p) => [p.jobKind, p.runs]), [['reviewer', 1]]);
});

test('idea-677: a "review" word in the unit part of the title does not make an implementer a reviewer', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  const mk = (id, title) => writeAgent(home, id, [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/w/' + id, meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', title } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  mk('rn-impl', 'Per T2 review stdin · implement');
  mk('rn-rev1', 'Per T2 review stdin · review');
  mk('rn-rev2', 'Per T2 · re-review');
  const u = getUsage({ home, git: noGit });
  const runs = (kind) => u.byProfile.find((p) => p.jobKind === kind)?.runs;
  assert.equal(runs('implementer'), 1, 'implementer role part stays an implementer');
  assert.equal(runs('reviewer'), 2, 'real reviewer role parts still classify as reviewer');
});

test('usa-29: byProfile folds the effort suffix of a model', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  for (const [id, model] of [['rn-a', 'gemini-4-argon'], ['rn-b', 'gemini-4-argon-medium']]) {
    writeAgent(home, id, [
      { ts: T0, type: 'created', provider: 'antigravity-cli', model, cwd: '/w/' + id, meta: { lane: 'usage', role: 'worker', profile: 'Implement - Gemini' } },
      { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
    ]);
  }
  const u = getUsage({ home, git: noGit });
  assert.equal(u.byProfile.length, 1);
  assert.equal(u.byProfile[0].model, 'gemini-4-argon');
  assert.equal(u.byProfile[0].runs, 2);
});

test('usa-29: floor loopAndAbandonedCostUsd counts only implementer jobs (digests, scouts, reviewers excluded)', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  const mk = (id, meta, cost, turns = 1) => writeAgent(home, id, [
    { ts: T0, type: 'created', provider: 'claude', model: 'm', cwd: '/w/' + id, meta: { lane: 'usage', role: 'worker', ...meta } },
    ...Array.from({ length: turns }, () => ({ ts: T0 + 1000, type: 'turn_done', costUsd: cost })),
  ]);
  mk('rn-abandoned', { profile: 'Implement - Sonnet' }, 5);
  mk('rn-digest', { profile: 'Pre-check - Flash' }, 7);
  mk('rn-scout', { profile: 'Scout - Haiku' }, 11);
  mk('rn-review', { profile: 'Review - Gemini' }, 13);
  mk('rn-digest-loop', { profile: 'Pre-check - Flash' }, 1, LOOP_TURN_THRESHOLD + 1);
  const u = getUsage({ home, git: noGit });
  assert.equal(u.floor.loopAndAbandonedCostUsd, 5, 'only the never-merged implementer is abandoned-worker waste');
});

test('usa-29: byWorkflow derives implModel · stakes -> reviewerFamily pairs; [wf:] tag still wins; no implementer = unattributed', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-impl-a', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-opus-5-5', cwd: '/worktrees/unit-a', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Opus', stakes: 'tierA-invariant' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-rev-a', [
    { ts: T0 + 2000, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-a', meta: { lane: 'usage', role: 'worker', profile: 'Review - Sonnet' } },
    { ts: T0 + 2500, type: 'turn_done', costUsd: 0.1 },
  ]);
  writeAgent(home, 'rn-impl-b', [
    { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon-medium', cwd: '/worktrees/unit-b', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Gemini' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-impl-c', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-c', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm4\n';
    if (args[0] === 'log') return [
      L('m4', 'm3 b4', sec(T0 + 400000), "Merge branch 'unit-d' (@usa)"),
      L('b4', 'm3', sec(T0 + 390000), 'feat (@usa)'),
      L('m3', 'm2 b3', sec(T0 + 300000), "Merge branch 'unit-c' (@usa) [wf:sonnet]"),
      L('b3', 'm2', sec(T0 + 290000), 'feat (@usa)'),
      L('m2', 'm1 b2', sec(T0 + 200000), "Merge branch 'unit-b' (@usa)"),
      L('b2', 'm1', sec(T0 + 190000), 'feat (@usa)'),
      L('m1', 'a1 b1', sec(T0 + 100000), "Merge branch 'unit-a' (@usa)"),
      L('b1', 'a1', sec(T0 + 90000), 'feat (@usa) review r1'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const wf = Object.fromEntries(u.byWorkflow.map((w) => [w.workflowMode, w]));
  const a = wf['claude-opus-5-5 · tierA-invariant -> claude-review'];
  assert.ok(a, 'reviewer family from the Sonnet reviewer run in the same worktree');
  assert.deepEqual([a.implementerModel, a.stakes, a.reviewerFamily, a.units], ['claude-opus-5-5', 'tierA-invariant', 'claude-review', 1]);
  const b = wf['gemini-4-argon · normal -> gemini-review'];
  assert.ok(b, 'effort suffix stripped; default reviewer family gemini-review');
  assert.equal(b.implementerModel, 'gemini-4-argon');
  assert.equal(wf['sonnet'].units, 1, '[wf:sonnet] override kept');
  assert.equal(wf['unattributed'].units, 1);
  assert.equal(wf['unattributed'].implementerModel, null);
  assert.equal(u.merged.units.find((x) => x.unit === 'unit-a').reviewerFamily, 'claude-review');
  // usa-86: no reviewer run found -> "unknown-review" (not an assumed Gemini review); the workflow-mode name keeps its legacy suffix
  assert.equal(u.merged.units.find((x) => x.unit === 'unit-b').reviewerFamily, 'unknown-review');
  assert.equal(b.reviewerFamily, 'gemini-review', 'usa-86 r1: group reviewerFamily follows the mode name (wfReviewerFamily shim), not the unit field');
});

test('usa-34: byWorkflow wf label precedence tag > label > derived; invalid/unknown label falls back', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  // label "opus" beats the derived Sonnet pair; a [wf:dsp] tag beats the "gemini" label; no label derives;
  // "unknown" and an empty-normalising label both fall back to derived.
  writeAgent(home, 'rn-a', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-a', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { wf: 'opus' } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-b', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-b', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { wf: 'gemini' } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-c', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-c', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-d', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-d', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { wf: 'unknown' } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-e', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-e', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { wf: '   ' } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm5\n';
    if (args[0] === 'log') return [
      L('m5', 'm4 b5', sec(T0 + 500000), "Merge branch 'unit-e' (@usa)"),
      L('b5', 'm4', sec(T0 + 490000), 'feat (@usa)'),
      L('m4', 'm3 b4', sec(T0 + 400000), "Merge branch 'unit-d' (@usa)"),
      L('b4', 'm3', sec(T0 + 390000), 'feat (@usa)'),
      L('m3', 'm2 b3', sec(T0 + 300000), "Merge branch 'unit-c' (@usa)"),
      L('b3', 'm2', sec(T0 + 290000), 'feat (@usa)'),
      L('m2', 'm1 b2', sec(T0 + 200000), "Merge branch 'unit-b' (@usa) [wf:dsp]"),
      L('b2', 'm1', sec(T0 + 190000), 'feat (@usa)'),
      L('m1', 'a1 b1', sec(T0 + 100000), "Merge branch 'unit-a' (@usa)"),
      L('b1', 'a1', sec(T0 + 90000), 'feat (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const wf = Object.fromEntries(u.byWorkflow.map((w) => [w.workflowMode, w]));
  assert.equal(wf['dsp'].units, 1, '[wf:dsp] tag beats the gemini label');
  assert.equal(wf['dsp'].wfSource, 'tag');
  assert.equal(wf['opus'].units, 1, 'opus label beats the derived Sonnet pair');
  assert.equal(wf['opus'].wfSource, 'label');
  const derived = wf['claude-sonnet-5-5 · normal -> gemini-review'];
  assert.equal(derived.units, 3, 'no-label, unknown-label and empty-label all derive');
  assert.equal(derived.wfSource, 'derived');
  assert.ok(!wf['gemini'], 'the overridden label never becomes a row');
  assert.ok(!wf['unknown'], 'the unknown label falls back to derived');
  // per-unit source is recorded too
  const srcOf = (name) => u.merged.units.find((x) => x.unit === name).wfSource;
  assert.deepEqual(['unit-a', 'unit-b', 'unit-c', 'unit-d', 'unit-e'].map(srcOf), ['label', 'tag', 'derived', 'derived', 'derived']);
});

test('usa-35: wf label from a meta patch applies; a non-string labels.wf falls back to derived', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  // unit-p: no label at created; a runner meta patch carries labels.wf later -> "haiku"/label.
  writeAgent(home, 'rn-p', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-p', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 500, type: 'meta', patch: { labels: { wf: 'haiku' } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  // unit-q: labels.wf is not a string -> ignored, derived mode (never "[object Object]" as an arm).
  writeAgent(home, 'rn-q', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-q', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { wf: {} } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm2\n';
    if (args[0] === 'log') return [
      L('m2', 'm1 b2', sec(T0 + 200000), "Merge branch 'unit-p' (@usa)"),
      L('b2', 'm1', sec(T0 + 190000), 'feat (@usa)'),
      L('m1', 'a1 b1', sec(T0 + 100000), "Merge branch 'unit-q' (@usa)"),
      L('b1', 'a1', sec(T0 + 90000), 'feat (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const wf = Object.fromEntries(u.byWorkflow.map((w) => [w.workflowMode, w]));
  assert.equal(wf['haiku'].units, 1, 'meta-patch wf label names the workflow row');
  assert.equal(wf['haiku'].wfSource, 'label');
  const derived = wf['claude-sonnet-5-5 · normal -> gemini-review'];
  assert.ok(derived, 'non-string labels.wf is ignored and the pair is derived');
  assert.equal(derived.units, 1);
  assert.equal(derived.wfSource, 'derived');
  assert.ok(!Object.keys(wf).some((m) => /object/i.test(m)), 'a non-string label never becomes an arm');
  const srcOf = (name) => u.merged.units.find((x) => x.unit === name).wfSource;
  assert.deepEqual(['unit-p', 'unit-q'].map(srcOf), ['label', 'derived']);
});

test('usa-35: one workflow row can mix wf sources (tag+label); reviewer/lead wf labels never override the implementer', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  // unit-r: [wf:haiku] tag + haiku label -> source tag. unit-s: haiku label -> source label. One "haiku" row, source "tag+label".
  writeAgent(home, 'rn-r', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-r', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { wf: 'haiku' } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-s', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-s', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { wf: 'haiku' } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  // unit-t: the implementer says sonnet; a reviewer (worker) and a lead in the same worktree carry different wf labels.
  writeAgent(home, 'rn-t', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-t', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { wf: 'sonnet' } } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  writeAgent(home, 'rn-t-rev', [
    { ts: T0 + 2000, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: '/worktrees/unit-t', meta: { lane: 'usage', role: 'worker', profile: 'Review - Gemini', labels: { wf: 'opus' } } },
    { ts: T0 + 2500, type: 'turn_done', costUsd: 0.1 },
  ]);
  writeAgent(home, 'rn-t-lead', [
    { ts: T0 + 3000, type: 'created', provider: 'opencode', model: 'deepseek/deepseek-pro', cwd: '/worktrees/unit-t', meta: { lane: 'usage', role: 'lead', labels: { wf: 'dsp' } } },
    { ts: T0 + 3500, type: 'turn_done', costUsd: 0.1 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm3\n';
    if (args[0] === 'log') return [
      L('m3', 'm2 b3', sec(T0 + 300000), "Merge branch 'unit-r' (@usa) [wf:haiku]"),
      L('b3', 'm2', sec(T0 + 290000), 'feat (@usa)'),
      L('m2', 'm1 b2', sec(T0 + 200000), "Merge branch 'unit-s' (@usa)"),
      L('b2', 'm1', sec(T0 + 190000), 'feat (@usa)'),
      L('m1', 'a1 b1', sec(T0 + 100000), "Merge branch 'unit-t' (@usa)"),
      L('b1', 'a1', sec(T0 + 90000), 'feat (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const wf = Object.fromEntries(u.byWorkflow.map((w) => [w.workflowMode, w]));
  assert.equal(wf['haiku'].units, 2, 'tag unit and label unit share the haiku row');
  assert.equal(wf['haiku'].wfSource, 'tag+label', 'sources are folded per row in precedence order');
  assert.equal(wf['sonnet'].units, 1, "the implementer's own label names the row");
  assert.equal(wf['sonnet'].wfSource, 'label');
  assert.ok(!wf['opus'], 'a reviewer wf label in the worktree never names the unit');
  assert.ok(!wf['dsp'], 'a lead wf label in the worktree never names the unit');
  const srcOf = (name) => u.merged.units.find((x) => x.unit === name).wfSource;
  assert.deepEqual(['unit-r', 'unit-s', 'unit-t'].map(srcOf), ['tag', 'label', 'label']);
  const t = u.merged.units.find((x) => x.unit === 'unit-t');
  assert.equal(t.workflowMode, 'sonnet');
  assert.equal(t.reviewerFamily, 'gemini-review', 'the same-worktree reviewer is still attributed');
});

test('usa-29: autonomy.bySquad rows carry mergedInCoverage (= that squad planAutonomy.mergedUnits)', () => {
  const { home, git, laneCodes } = setupAutonomyHome();
  const u = getUsage({ home, git, laneCodes });
  for (const r of u.autonomy.bySquad) assert.equal(typeof r.mergedInCoverage, 'number', r.squad);
  const efi = u.autonomy.bySquad.find((r) => r.squad === 'efi');
  assert.equal(efi.mergedInCoverage, 2);
  const scoped = getUsage({ home, git, laneCodes, squad: 'efi' });
  assert.equal(scoped.autonomy.planAutonomy.mergedUnits, scoped.autonomy.bySquad.find((r) => r.squad === 'efi').mergedInCoverage);
});

test('usa-29 fix1: real vs.route label format parses stakes; explicit stakes is never overwritten', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  const mk = (id, labels, extra = []) => writeAgent(home, id, [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-opus-5-5', cwd: '/w/' + id, meta: { lane: 'usage', role: 'worker', profile: 'Implement - Opus', labels } },
    ...extra,
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  const route = (s) => `stakes=${s} model=claude-opus-5-5 effort=high reason=auth refactor`;
  mk('rn-r1', { 'vs.route': route('tierA-security') });
  mk('rn-r2', { stakes: 'mechanical', 'vs.route': route('tierA-security') }); // explicit wins
  mk('rn-r3', { 'vs.route': route('tierA-invariant') }, [{ ts: T0 + 500, type: 'meta', patch: { labels: { 'vs.route': route('tierA-security') } } }]); // later route does not overwrite
  mk('rn-r4', { 'vs.route': 'tierA-security' }); // bare value still accepted
  const u = getUsage({ home, git: noGit });
  const stakesOf = (s) => u.byProfile.find((p) => p.stakes === s)?.runs ?? 0;
  assert.equal(stakesOf('tierA-security'), 2, 'rn-r1 + rn-r4');
  assert.equal(stakesOf('mechanical'), 1, 'explicit labels.stakes beats vs.route');
  assert.equal(stakesOf('tierA-invariant'), 1, 'first route kept');
  assert.equal(stakesOf('normal'), 0, 'no real route degrades to normal');
});

test('usa-29 fix1: a label-marked digest in the implementer worktree is not attributed as the implementer', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-digest', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-x', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', labels: { digestFor: 'rn-impl' } } },
    { ts: T0 + 500, type: 'turn_done', costUsd: 0.1 },
  ]);
  writeAgent(home, 'rn-impl', [
    { ts: T0 + 1000, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-x', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: T0 + 2000, type: 'turn_done', costUsd: 2 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm1\n';
    if (args[0] === 'log') return [
      L('m1', 'a1 b1', sec(T0 + 100000), "Merge branch 'unit-x' (@usa)"),
      L('b1', 'a1', sec(T0 + 90000), 'feat (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  assert.equal(u.merged.units.find((x) => x.unit === 'unit-x').implementerAgentId, 'rn-impl');
});

test('usa-29 fix1: ledger persists implementerModel/stakes/reviewerFamily; folded units keep them; old lines still read', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 3, 12);
  const ledgerFile = path.join(home, 'runner', 'usage-ledger.jsonl');
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  const base = { kind: 'unit', lane: 'usage', reviewRounds: 1, costUsd: 2, inputTokens: 1, outputTokens: 1, turns: 1, locAdded: 1, locDeleted: 0, filesChanged: 1 };
  fs.writeFileSync(ledgerFile, [
    { ...base, sha: 'old1', unit: 'unit-old-new', ts: new Date(T0 - 5e6).toISOString(), workflowMode: 'claude-opus-5-5 · tierA-invariant -> claude-review', implementerModel: 'claude-opus-5-5', stakes: 'tierA-invariant', reviewerFamily: 'claude-review' },
    { ...base, sha: 'old2', unit: 'unit-old-legacy', ts: new Date(T0 - 4e6).toISOString(), workflowMode: 'sonnet+gemini-review' }, // pre-fix1 line
  ].map((r) => JSON.stringify(r) + '\n').join(''));
  writeAgent(home, 'rn-live', [
    { ts: T0, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', cwd: '/worktrees/unit-live', meta: { lane: 'usage', role: 'worker', profile: 'Implement - Sonnet', stakes: 'mechanical' } },
    { ts: T0 + 1000, type: 'turn_done', costUsd: 1 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm1\n';
    if (args[0] === 'log') return [
      L('m1', 'a1 b1', sec(T0 + 100000), "Merge branch 'unit-live' (@usa)"),
      L('b1', 'a1', sec(T0 + 90000), 'feat (@usa)'),
      L('a1', 'root', sec(T0), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const wf = Object.fromEntries(u.byWorkflow.map((w) => [w.workflowMode, w]));
  const folded = wf['claude-opus-5-5 · tierA-invariant -> claude-review'];
  assert.deepEqual([folded.implementerModel, folded.stakes, folded.reviewerFamily], ['claude-opus-5-5', 'tierA-invariant', 'claude-review']);
  assert.equal(wf['sonnet+gemini-review'].units, 1, 'old ledger line still folds');
  assert.equal(wf['sonnet+gemini-review'].implementerModel, null);
  // live unit written to the ledger carries the new fields
  const rec = readUsageLedger(home).find((r) => r.kind === 'unit' && r.unit === 'unit-live');
  assert.deepEqual([rec.implementerModel, rec.stakes, rec.reviewerFamily], ['claude-sonnet-5-5', 'mechanical', 'unknown-review']);
});

test('usage review T2: timeoutMs defaults to 180s, normalizes, persists, and plumbs to both reviewers; ms is logged per run', async () => {
  assert.equal(normalizeRunnerSettings({}).usageReview.timeoutMs, 180_000);
  assert.equal(normalizeRunnerSettings({ usageReview: { timeoutMs: 5 } }).usageReview.timeoutMs, 180_000, 'below range -> default');
  assert.equal(normalizeRunnerSettings({ usageReview: { timeoutMs: 240000 } }).usageReview.timeoutMs, 240000);
  const home = tmp();
  saveRunnerSettings({ usageReview: { timeoutMs: 90000 } }, home);
  saveRunnerSettings({ usageReview: { interval: '6h' } }, home);
  const s = loadRunnerSettings(home).usageReview;
  assert.equal(s.timeoutMs, 90000, 'interval-only patch keeps timeoutMs');
  assert.equal(s.interval, '6h');
  const seen = [];
  const lines = [];
  const orig = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  try {
    await runUsageReview({
      home, usage: { totals: { turns: 1 } },
      runOpus: async ({ timeoutMs }) => { seen.push(timeoutMs); return { ok: true, text: 'x', ms: 12 }; },
      runGemini: async ({ timeoutMs }) => { seen.push(timeoutMs); return { ok: false, error: 'quota exceeded', ms: 90001 }; },
    });
  } finally { console.log = orig; }
  assert.deepEqual(seen, [90000, 90000], 'no timedOut flag -> no retry; each reviewer called once');
  assert.ok(lines.some((l) => /usage-review: opus ok ms=12 timeoutMs=90000/.test(l)), lines.join('|'));
  assert.ok(lines.some((l) => /usage-review: gemini failed ms=90001 /.test(l)), lines.join('|'));
});

test('idea-655: environment stops (missing lupa, GPU golden mismatch) are BLOCKED and excluded from successRate; a real FAIL stays FAIL', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 8, 12);
  const mk = (id, text) => writeAgent(home, id, [
    { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', meta: { lane: 'usage', role: 'worker', profile: 'Review - Gemini' } },
    { ts: T0 + 100, type: 'output', text },
    { ts: T0 + 200, type: 'turn_done' },
  ]);
  mk('rn-pass', '**PASS** all green.\nDone.');
  mk('rn-fail', 'Verdict: FAIL (1H: lupa import bug in script)');
  mk('rn-fail-plain', 'Verdict: FAIL\n- 1H issue found.');
  mk('rn-nolupa', 'Verdict: FAIL, no lupa installed here');
  mk('rn-golden', 'Overall: FAIL (GPU golden mismatch, 58/60 diffs)');
  const u = getUsage({ home, git: noGit });
  const p = byProfileOf(u, 'Review - Gemini');
  assert.equal(p.runs, 5);
  assert.equal(p.passCount, 1);
  assert.equal(p.blockedCount, 2, 'only the two environment stops are BLOCKED');
  assert.equal(p.passShare, 0.333, '1 pass / (5 runs - 2 blocked)');
  assert.equal(p.successRate, null, 'no tip evidence for the real FAILs');
});

test('idea-655 review: all-blocked is no-signal; narrow lupa; BLOCKED latches across verdict-less follow-ups', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 10, 8, 12);
  const created = { ts: T0, type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', meta: { lane: 'usage', role: 'worker', profile: 'Review - Gemini' } };
  const mk = (id, text) => writeAgent(home, id, [created, { ts: T0 + 100, type: 'output', text }, { ts: T0 + 200, type: 'turn_done' }]);
  mk('b1', 'FAIL: ModuleNotFoundError: No module named lupa');
  mk('b2', 'Overall: FAIL (GPU golden mismatch, 58/60 diffs)');
  mk('f1', 'Verdict: FAIL (the lupa binding is missing a null check)'); // real review FAIL mentioning lupa + missing
  writeAgent(home, 'b3', [created,
    { ts: T0 + 100, type: 'output', text: 'FAIL: No module named lupa\n' },
    { ts: T0 + 150, type: 'input', text: 'continue' },
    { ts: T0 + 200, type: 'output', text: 'Still waiting on the dependency.\n' },
    { ts: T0 + 300, type: 'turn_done' }]);
  let u = getUsage({ home, git: noGit });
  let p = byProfileOf(u, 'Review - Gemini');
  assert.equal(p.runs, 4);
  assert.equal(p.blockedCount, 3, 'b1, b2, and b3 (latched across the verdict-less follow-up); the lupa/missing review FAIL f1 stays FAIL');
  assert.equal(p.passShare, 0, '0 pass / (4 - 3 blocked)');
  assert.equal(u.byRole.find((r) => r.role === 'worker').successRate, null, 'no adjudicated FAILs');
  // all-blocked: no signal
  const home2 = tmp();
  clearUsageCache();
  fs.writeFileSync(path.join(v2Dir(home2), 'only.jsonl'), [created, { ts: T0 + 100, type: 'output', text: 'FAIL: No module named lupa' }, { ts: T0 + 200, type: 'turn_done' }].map((e, i) => ev({ seq: i, ...e })).join(''));
  u = getUsage({ home: home2, git: noGit });
  p = byProfileOf(u, 'Review - Gemini');
  assert.deepEqual([p.successRate, p.successBasis], [null, 'no-signal']);
  assert.equal(p.passShare, null);
});

// ---------------------------------------------------------------- usa-74: routeChangedAt in usage payload + review prompt

test('usa-74: injected git populates routing.routeChangedAt and adds Routing last changed line to buildUsageReviewPrompt', () => {
  const home = tmp();
  clearUsageCache();
  const dates = {
    'server/stakes-ladder.mjs': '2026-11-25T21:10:27Z',
    'server/role-route.mjs': '2026-11-28T23:00:00Z',
    // 2026-11-28T21:30:00-05:00 = 2026-11-29T02:30:00Z, later than role-route.mjs despite earlier local day string
    'server/exp6-arm.mjs': '2026-11-28T21:30:00-05:00',
    'server/provider-failover.mjs': '2026-11-26T12:00:00Z',
  };
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'head-1\n';
    if (args[0] === 'log' && args.includes('--format=%cI')) {
      const f = args[args.length - 1];
      return dates[f] ? `${dates[f]}\n` : '';
    }
    return '';
  };

  const u = getUsage({ home, git, usageReview: { suppressSchedule: true } });
  assert.deepEqual(u.routing.routeChangedAt, {
    ...dates,
    latest: '2026-11-28T21:30:00-05:00',
  });

  const prompt = buildUsageReviewPrompt(u, { home });
  assert.match(
    prompt,
    /Routing last changed: stakes-ladder\.mjs 2026-11-25, role-route\.mjs 2026-11-28, exp6-arm\.mjs 2026-11-29, provider-failover\.mjs 2026-11-26, latest 2026-11-29 \(window routing findings from latest; do not run git\)\./,
  );
  // Live USAGE_REVIEW_PROMPT.md prefers the Routing last changed line and preserves the 14-day fallback.
  assert.match(prompt, /Prefer the "Routing last changed" line above/);
  assert.match(prompt, /14 days/);
});

test('usa-74: git failure returns null per file without throwing and omits the prompt line; partial failure keeps valid files', () => {
  const home = tmp();
  clearUsageCache();
  const failGit = () => { throw new Error('git permission denied'); };
  const u = getUsage({ home, git: failGit, usageReview: { suppressSchedule: true } });
  assert.deepEqual(u.routing.routeChangedAt, {
    'server/stakes-ladder.mjs': null,
    'server/role-route.mjs': null,
    'server/exp6-arm.mjs': null,
    'server/provider-failover.mjs': null,
    latest: null,
  });
  const prompt = buildUsageReviewPrompt(u, { home, promptPath: path.join(home, 'missing.md'), warn: () => {} });
  assert.doesNotMatch(prompt, /Routing last changed:/);
  assert.doesNotMatch(prompt, /1970-01-01/);

  // Partial failure (log throws on two files, succeeds on two): null on failed files, never 1970-01-01, valid files rendered.
  const partialGit = (args) => {
    if (args[0] === 'rev-parse') return 'head-partial\n';
    if (args[0] === 'log' && args.includes('--format=%cI')) {
      const f = args[args.length - 1];
      if (f === 'server/stakes-ladder.mjs') return '2026-11-24T10:00:00Z\n';
      if (f === 'server/role-route.mjs') return '2026-11-27T10:00:00Z\n';
      throw new Error('log denied');
    }
    return '';
  };
  const partial = readRouteChangedAt(partialGit);
  assert.deepEqual(partial, {
    'server/stakes-ladder.mjs': '2026-11-24T10:00:00Z',
    'server/role-route.mjs': '2026-11-27T10:00:00Z',
    'server/exp6-arm.mjs': null,
    'server/provider-failover.mjs': null,
    latest: '2026-11-27T10:00:00Z',
  });
  const partialPrompt = buildUsageReviewPrompt({ routing: { routeChangedAt: partial } }, { home, promptPath: path.join(home, 'missing.md'), warn: () => {} });
  assert.match(
    partialPrompt,
    /Routing last changed: stakes-ladder\.mjs 2026-11-24, role-route\.mjs 2026-11-27, latest 2026-11-27 \(window routing findings from latest; do not run git\)\./,
  );
  assert.doesNotMatch(partialPrompt, /1970-01-01/);
});

test('usa-74: routeChangedAt cache is keyed on HEAD and does not re-spawn git log until HEAD changes', async () => {
  const home = tmp();
  clearUsageCache();
  let head = 'sha-aaa';
  let ladderDate = '2026-11-20T08:00:00Z';
  let routeLogCalls = 0;
  const git = (args) => {
    if (args[0] === 'rev-parse') return `${head}\n`;
    if (args[0] === 'log' && args.includes('--format=%cI')) {
      routeLogCalls += 1;
      const f = args[args.length - 1];
      return f === 'server/stakes-ladder.mjs' ? `${ladderDate}\n` : '2026-11-19T08:00:00Z\n';
    }
    return '';
  };

  const first = getUsage({ home, git, usageReview: { suppressSchedule: true } });
  assert.equal(routeLogCalls, ROUTING_FILES.length);
  assert.equal(first.routing.routeChangedAt.latest, '2026-11-20T08:00:00Z');

  // Unchanged HEAD: zero additional git log calls.
  const second = getUsage({ home, git, usageReview: { suppressSchedule: true } });
  assert.equal(routeLogCalls, ROUTING_FILES.length, 'HEAD unchanged -> cached routeChangedAt reused without git log');
  assert.deepEqual(second.routing.routeChangedAt, first.routing.routeChangedAt);

  // Moved HEAD: cache invalidates and refreshes.
  head = 'sha-bbb';
  ladderDate = '2026-11-30T15:00:00Z';
  const third = await getUsageAsync({ home, git, usageReview: { suppressSchedule: true } });
  assert.equal(routeLogCalls, ROUTING_FILES.length * 2, 'moved HEAD -> git log refreshed once per file');
  assert.equal(third.routing.routeChangedAt['server/stakes-ladder.mjs'], '2026-11-30T15:00:00Z');
  assert.equal(third.routing.routeChangedAt.latest, '2026-11-30T15:00:00Z');
});

test('usa-74: real gitRepoRoot path warms routeChangedAt off-loop, reuses cache when HEAD unchanged, and updates on new commit', async () => {
  const { execFileSync } = await import('node:child_process');
  const { gitSpawnStats, _resetGitSpawn } = await import('../server/git-spawn.mjs');
  const home = tmp();
  const repoDir = tmp();
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  const runG = (iso, ...args) => execFileSync('git', args, {
    cwd: repoDir,
    env: { ...gitEnv, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
    stdio: 'pipe',
    encoding: 'utf8',
  });
  runG('2026-11-20T12:00:00Z', 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(repoDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'server', 'stakes-ladder.mjs'), 'export default 1;\n');
  fs.writeFileSync(path.join(repoDir, 'server', 'role-route.mjs'), 'export default 1;\n');
  runG('2026-11-20T12:00:00Z', 'add', '.');
  runG('2026-11-20T12:00:00Z', 'commit', '-q', '-m', 'init routing');

  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_ROOT = repoDir;
  let t = Date.UTC(2026, 10, 30, 12);
  const now = () => t;
  try {
    clearUsageCache();
    _resetGitSpawn();
    const first = await getUsageAsync({ home, now, cacheMs: 0, usageReview: { suppressSchedule: true } });
    assert.equal(first.routing.routeChangedAt['server/stakes-ladder.mjs'], '2026-11-20T12:00:00Z');
    assert.equal(first.routing.routeChangedAt['server/role-route.mjs'], '2026-11-20T12:00:00Z');
    assert.equal(first.routing.routeChangedAt['server/exp6-arm.mjs'], null);
    assert.equal(first.routing.routeChangedAt['server/provider-failover.mjs'], null);
    assert.equal(first.routing.routeChangedAt.latest, '2026-11-20T12:00:00Z');

    // Past the 15s HEAD-check TTL with unchanged HEAD: readHeadShaFs matches cached HEAD -> 0 git dispatches.
    t += 60_000;
    _resetGitSpawn();
    const second = await getUsageAsync({ home, now, cacheMs: 0, usageReview: { suppressSchedule: true } });
    assert.equal(gitSpawnStats.dispatches, 0, 'unchanged HEAD past TTL does not re-spawn git');
    assert.deepEqual(second.routing.routeChangedAt, first.routing.routeChangedAt);

    // Sync getUsage agrees with async getUsageAsync.
    const syncRes = getUsage({ home, now, usageReview: { suppressSchedule: true } });
    assert.deepEqual(syncRes.routing.routeChangedAt, first.routing.routeChangedAt);

    // New commit touching role-route.mjs advances HEAD and updates latest.
    fs.writeFileSync(path.join(repoDir, 'server', 'role-route.mjs'), 'export default 2;\n');
    runG('2026-11-29T16:45:00Z', 'add', '.');
    runG('2026-11-29T16:45:00Z', 'commit', '-q', '-m', 'update role-route');
    t += 60_000;
    const third = await getUsageAsync({ home, now, cacheMs: 0, usageReview: { suppressSchedule: true } });
    assert.equal(third.routing.routeChangedAt['server/stakes-ladder.mjs'], '2026-11-20T12:00:00Z');
    assert.equal(third.routing.routeChangedAt['server/role-route.mjs'], '2026-11-29T16:45:00Z');
    assert.equal(third.routing.routeChangedAt.latest, '2026-11-29T16:45:00Z');
  } finally {
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT;
    else process.env.VIBESQUAD_ROOT = prevRoot;
  }
});

// ---------------------------------------------------------------- usa-75: routeChangedAt failure backoff

test('usa-75: git failure triggers backoff so repeated warms inside the window spawn no git calls, retrying after backoff and on cheap HEAD change', async () => {
  const home = tmp();
  clearUsageCache();
  let t = Date.UTC(2026, 10, 30, 12, 0, 0);
  const now = () => t;
  let gitCalls = 0;
  let shouldFail = true;
  let head = 'sha-fail-1';
  const git = (args) => {
    gitCalls += 1;
    if (shouldFail) throw new Error('git permission denied');
    if (args[0] === 'rev-parse') return `${head}\n`;
    if (args[0] === 'log') return '2026-11-28T10:00:00Z\n';
    return '';
  };
  const readHead = () => head;

  // 1. First warm fails due to git error; cached value is empty / null
  await warmRouteChangedAt(now, { git, readHead });
  const callsAfterFirst = gitCalls;
  assert.ok(callsAfterFirst > 0, 'first warm invoked git');
  assert.equal(readRouteChangedAtForRepo(now, { git, readHead }).latest, null);
  assert.equal(readRouteChangedAtForRepo(now, { spawn: false }).latest, null);

  // 2. Repeated warms inside the backoff window (e.g. +1m, +5m, +9m) spawn no new git calls
  t += 60_000;
  await warmRouteChangedAt(now, { git, readHead });
  assert.equal(gitCalls, callsAfterFirst, 'warm at +1m did not call git');

  t += 4 * 60_000;
  await warmRouteChangedAt(now, { git, readHead });
  assert.equal(gitCalls, callsAfterFirst, 'warm at +5m did not call git');

  t += 4 * 60_000; // now at +9m, inside the 10m backoff window
  assert.ok(t - Date.UTC(2026, 10, 30, 12, 0, 0) < ROUTE_BACKOFF_MS);
  await warmRouteChangedAt(now, { git, readHead });
  assert.equal(gitCalls, callsAfterFirst, 'warm at +9m did not call git');

  // 3. Cheap HEAD change detected (head changes to sha-fail-2) clears the backoff immediately
  head = 'sha-fail-2';
  await warmRouteChangedAt(now, { git, readHead });
  assert.ok(gitCalls > callsAfterFirst, 'cheap HEAD change inside backoff cleared backoff and retried git');
  const callsAfterHeadChange = gitCalls;

  // 4. Another failure on the new HEAD starts a fresh backoff
  t += 60_000;
  await warmRouteChangedAt(now, { git, readHead });
  assert.equal(gitCalls, callsAfterHeadChange, 'warm at +1m after new failure did not call git');

  // 5. After the backoff window passes, a retry happens; a later success returns dates
  t += ROUTE_BACKOFF_MS;
  shouldFail = false;
  await warmRouteChangedAt(now, { git, readHead });
  assert.ok(gitCalls > callsAfterHeadChange, 'after backoff window passed, retry occurred');

  const res = readRouteChangedAtForRepo(now, { git, readHead });
  assert.equal(res.latest, '2026-11-28T10:00:00Z');
  assert.equal(res['server/stakes-ladder.mjs'], '2026-11-28T10:00:00Z');

  // Success clears backoff permanently; repeated warm with unchanged HEAD reuses cache without new git calls
  const callsAfterSuccess = gitCalls;
  t += 60_000;
  await warmRouteChangedAt(now, { git, readHead });
  assert.equal(gitCalls, callsAfterSuccess, 'subsequent warm with unchanged HEAD does not re-spawn git log');
  assert.deepEqual(readRouteChangedAtForRepo(now, { git, readHead }), res);
  assert.deepEqual(readRouteChangedAtForRepo(now, { spawn: false }), res);
});

test('usa-75: rev-parse HEAD failure backs off and does not retry rev-parse until window passes', async () => {
  const home = tmp();
  clearUsageCache();
  let t = Date.UTC(2026, 10, 30, 12, 0, 0);
  const now = () => t;
  let revParseCalls = 0;
  let shouldFail = true;
  const git = (args) => {
    if (args[0] === 'rev-parse') {
      revParseCalls += 1;
      if (shouldFail) throw new Error('rev-parse failed');
      return 'sha-resolved\n';
    }
    if (args[0] === 'log') return '2026-11-25T12:00:00Z\n';
    return '';
  };
  const readHead = () => null; // FS readHead cannot determine sha, forcing rev-parse

  // Initial call fails on rev-parse
  await warmRouteChangedAt(now, { git, readHead });
  assert.equal(revParseCalls, 1);
  assert.equal(readRouteChangedAtForRepo(now, { git, readHead }).latest, null);

  // Repeated warm inside backoff: 0 new rev-parse calls
  t += 60_000;
  await warmRouteChangedAt(now, { git, readHead });
  assert.equal(revParseCalls, 1, 'rev-parse was not re-run inside backoff window');

  // After backoff passes, retry happens
  t += ROUTE_BACKOFF_MS;
  shouldFail = false;
  await warmRouteChangedAt(now, { git, readHead });
  assert.equal(revParseCalls, 2, 'rev-parse was retried after backoff window passed');
  assert.equal(readRouteChangedAtForRepo(now, { git, readHead }).latest, '2026-11-25T12:00:00Z');
});

// ---------------------------------------------------------------- usa-76: windowed KPIs since previous review

test('usa-76: buildUsageReviewPrompt computes windowed KPIs strictly after previousReview.at, tags small samples (<5), handles N=0, and labels lifetime delta', () => {
  const home = tmp();
  const promptOpts = { home, promptPath: path.join(home, 'missing.md'), warn: () => {} };
  const prevAt = '2026-11-28T12:00:00.000Z';
  const prevAtMs = Date.parse(prevAt);

  // 200 historical units merged before/at prevAt -> lifetime KPIs barely move when 2 new units land
  const oldUnits = Array.from({ length: 199 }, (_, i) => ({
    mergedAtMs: prevAtMs - (i + 1) * 60_000,
    reviewRounds: 1,
    fixAfterMerge: false,
    costUsd: 1,
  }));
  // Boundary unit at exact prevAtMs must ALSO be excluded (strict >)
  const atBoundaryUnit = { mergedAtMs: prevAtMs, reviewRounds: 1, fixAfterMerge: false, costUsd: 1 };
  const prevKpis = {
    firstTryPassRate: 1,
    avgReviewRounds: 1,
    costPerUnit: 1,
    cleanShare: 0.8,
    fixAfterMergeRate: 0,
    unitsMerged: 200,
  };
  const previousReview = { at: prevAt, kpis: prevKpis, opus: { ok: true, text: 'watch rounds' } };

  // Case 1: N = 0 (only historical + exact-boundary units)
  const zeroPrompt = buildUsageReviewPrompt(
    { totals: { turns: 10, costUsd: 200 }, merged: { units: [...oldUnits, atBoundaryUnit] }, floor: { cleanShare: 0.8 } },
    { ...promptOpts, previousReview },
  );
  assert.match(zeroPrompt, /Since last review \(0 reviewed units merged since 2026-11-28T12:00:00\.000Z\): no reviewed units merged\./);
  assert.doesNotMatch(zeroPrompt, /\(small sample\)/, 'N=0 does not append small sample');
  assert.match(zeroPrompt, /KPI delta since last review \(lifetime, 200 units\):.*firstTryPassRate 1->1 \(Δ0\)/, 'lifetime delta present and labeled');

  // Case 2: 0 < N < 5 (2 units merged after prevAt with distinct KPIs -> small sample tag + real movement shown while lifetime rounds to ~1)
  const windowUnitsSmall = [
    { mergedAtMs: prevAtMs + 1_000, reviewRounds: 3, fixAfterMerge: true, costUsd: 4 },
    { mergedAtMs: prevAtMs + 2_000, reviewRounds: 1, fixAfterMerge: false, costUsd: 2 },
  ];
  const smallPrompt = buildUsageReviewPrompt(
    { totals: { turns: 12, costUsd: 206 }, merged: { units: [...oldUnits, atBoundaryUnit, ...windowUnitsSmall] }, floor: { cleanShare: 0.8 } },
    { ...promptOpts, previousReview },
  );
  assert.match(
    smallPrompt,
    /Since last review \(2 reviewed units merged since 2026-11-28T12:00:00\.000Z\): firstTryPassRate 0\.5 \(lifetime 1\), avgReviewRounds 2 \(lifetime 1\.01\), costPerUnit 3 \(lifetime 1\.02\), fixAfterMergeRate 0\.5 \(lifetime 0\) \(small sample\)\./,
    'windowed KPIs exclude pre-review/boundary units and append (small sample) when N < 5',
  );
  assert.match(smallPrompt, /KPI delta since last review \(lifetime, 202 units\):/, 'lifetime line still present and labeled');

  // Case 3: N >= 5 (5 units merged after prevAt -> no small-sample tag)
  const windowUnitsFive = [
    ...windowUnitsSmall,
    { mergedAtMs: prevAtMs + 3_000, reviewRounds: 1, fixAfterMerge: false, costUsd: 1 },
    { mergedAtMs: prevAtMs + 4_000, reviewRounds: 1, fixAfterMerge: false, costUsd: 1 },
    { mergedAtMs: prevAtMs + 5_000, reviewRounds: 2, fixAfterMerge: false, costUsd: 2 },
  ];
  const fivePrompt = buildUsageReviewPrompt(
    { totals: { turns: 15, costUsd: 210 }, merged: { units: [...oldUnits, atBoundaryUnit, ...windowUnitsFive] }, floor: { cleanShare: 0.8 } },
    { ...promptOpts, previousReview },
  );
  assert.match(
    fivePrompt,
    /Since last review \(5 reviewed units merged since 2026-11-28T12:00:00\.000Z\): firstTryPassRate 0\.6 \(lifetime 0\.99\), avgReviewRounds 1\.6 \(lifetime 1\.01\), costPerUnit 2 \(lifetime 1\.02\), fixAfterMergeRate 0\.2 \(lifetime 0\)\./,
    'N=5 shows windowed KPIs without (small sample)',
  );
  assert.doesNotMatch(fivePrompt, /\(small sample\)/, 'N >= 5 omits (small sample)');
});

test('usa-76: runUsageReview persists kpisSinceLast on review records (null on first review, windowed thereafter)', async () => {
  const home = tmp();
  const promptFile = path.join(home, 'review-prompt.md');
  fs.writeFileSync(promptFile, DEFAULT_USAGE_REVIEW_PROMPT, 'utf8');
  let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
  const now = () => clock;
  const runOpus = async () => ({ ok: true, text: 'Grade: none.', ms: 1 });
  const runGemini = async () => ({ ok: true, text: 'Grade: none.', ms: 1 });

  const u1 = { mergedAtMs: clock - 10_000, reviewRounds: 1, fixAfterMerge: false, costUsd: 1 };
  await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 1, costUsd: 1 }, merged: { units: [u1] }, floor: { cleanShare: 1 } }, runOpus, runGemini, promptPath: promptFile, now });

  clock += 3_600_000;
  const u2 = { mergedAtMs: clock - 1_000, reviewRounds: 3, fixAfterMerge: true, costUsd: 5 };
  await runUsageReview({ home, trigger: 'manual', usage: { totals: { turns: 2, costUsd: 6 }, merged: { units: [u1, u2] }, floor: { cleanShare: 0.5 } }, runOpus, runGemini, promptPath: promptFile, now });

  const records = readUsageReviews(home);
  assert.equal(records.length, 2);
  assert.equal(records[0].kpisSinceLast, null, 'first review has no prior review window');
  assert.deepEqual(records[1].kpisSinceLast, {
    firstTryPassRate: 0,
    avgReviewRounds: 3,
    costPerUnit: 5,
    fixAfterMergeRate: 1,
    unitsMerged: 1,
    unitsUnreviewed: 0,
  });
  assert.equal(records[0].window.since, null);
  assert.equal(records[0].window.until, new Date(Date.UTC(2026, 10, 28, 12, 0, 0)).toISOString());
  assert.deepEqual(records[1].window, { since: records[0].at, until: records[1].at }, 'usa-85: record carries the audited window');
});

test('usa-85: kpisSinceLast counts reviewed units only; unreviewed merges go to unitsUnreviewed and stay out of the rounds avg', async () => {
  const home = tmp();
  const promptFile = path.join(home, 'review-prompt.md');
  fs.writeFileSync(promptFile, DEFAULT_USAGE_REVIEW_PROMPT, 'utf8');
  let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
  const now = () => clock;
  const ok = async () => ({ ok: true, text: 'Grade: none.', ms: 1 });
  const base = { totals: { turns: 1, costUsd: 1 }, floor: { cleanShare: 1 } };
  await runUsageReview({ home, trigger: 'manual', usage: { ...base, merged: { units: [] } }, runOpus: ok, runGemini: ok, promptPath: promptFile, now });
  clock += 3_600_000;
  const t = clock - 1_000;
  const units = [
    { mergedAtMs: t, reviewSource: 'verdict-log', firstReviewVerdict: 'PASS', reviewRounds: 2, costUsd: 4 },
    { mergedAtMs: t, reviewSource: 'none', reviewRounds: 0, costUsd: 1 },
    { mergedAtMs: t, reviewSource: 'none', reviewRounds: 0, costUsd: 1 },
    { mergedAtMs: t, reviewSource: 'none', reviewRounds: 0, costUsd: 1 },
  ];
  await runUsageReview({ home, trigger: 'manual', usage: { ...base, merged: { units } }, runOpus: ok, runGemini: ok, promptPath: promptFile, now });
  const k = readUsageReviews(home)[1].kpisSinceLast;
  assert.equal(k.unitsMerged, 1);
  assert.equal(k.unitsUnreviewed, 3);
  assert.equal(k.avgReviewRounds, 2, 'rounds avg divides by reviewed units, not all 4');
  assert.equal(k.costPerUnit, 4);
});

test('usa-85 r1: since-last prompt lifetime figures use the same reviewed-only basis', () => {
  const prevAtMs = Date.UTC(2026, 10, 28, 12, 0, 0);
  const previousReview = { at: new Date(prevAtMs).toISOString(), kpis: null };
  const unreviewed = Array.from({ length: 6 }, (_, i) => ({ mergedAtMs: prevAtMs - (i + 1) * 1000, reviewSource: 'none', reviewRounds: 0, costUsd: 0 }));
  const reviewed = { mergedAtMs: prevAtMs + 1000, reviewSource: 'verdict-log', firstReviewVerdict: 'PASS', reviewRounds: 2, costUsd: 4 };
  const prompt = buildUsageReviewPrompt(
    { totals: { turns: 1, costUsd: 4 }, merged: { units: [...unreviewed, reviewed] }, floor: { cleanShare: 1 } },
    { previousReview },
  );
  assert.match(prompt, /avgReviewRounds 2 \(lifetime 2\)/, 'lifetime rounds not diluted by unreviewed units');
  assert.match(prompt, /costPerUnit 4 \(lifetime 4\)/);
});

// ---------------------------------------------------------------- idea-1884: dedupe usage-review bullets against any lane

const HAIKU_1588 = '`[engine-bug] Review/Check-Haiku spawns end error_during_execution; Check-Haiku isn\'t an active profile -> profile resolver/spawn -> fewer dead runs -> 10 recent errors, 4 Check-Haiku`';
const HAIKU_1844 = '`[engine-bug] Check - Haiku spawns fail with error_during_execution; drop the stale profile from routing -> profile "Check - Haiku" -> no wasted spawns -> 4 of last 10 agent errors; not in Active profiles`';
const HAIKU_1882 = '`[engine-bug] trace why "Check - Haiku" still spawns when it is not in Active profiles; stop it or remap it -> profile resolver / provider-failover.mjs -> no orphan-profile runs -> 4/10 recent agent errors are Check - Haiku`';
const root1884 = path.resolve(import.meta.dirname, '..');
const reply1884 = (bullets) => async () => (bullets.length
  ? { ok: true, text: ['Grade: KPIs steady.', ...bullets.map((b) => `- ${b}`)].join('\n'), ms: 1 }
  : { ok: false, error: 'quota', ms: 1 });
// `day` = days from now, so a later review is a new sighting of a card seeded today.
const run1884 = (home, { opus = [], gemini = [], day = 0 }) => runUsageReview({
  home, trigger: 'manual', usage: { totals: { turns: 2 } }, runOpus: reply1884(opus), runGemini: reply1884(gemini),
  now: () => Date.now() + day * 86_400_000,
});
const review1884 = (home, ...opus) => run1884(home, { opus });
const seed1884 = (home, text, laneId = 'bug-chaser') =>
  addInboxCards({ ideas: [text], laneId, teamId: 'vibesquad', source: 'seed', baseHome: home }, root1884).added[0].id;

test('idea-1884: the three Check-Haiku wordings file once and count the repeats on that card', async () => {
  const home = tmp();
  const first = await review1884(home, HAIKU_1588);
  assert.equal(first.sentCardIds.length, 1);
  const [id] = first.sentCardIds;
  assert.equal(readInboxCards(home)[0].laneId, 'bug-chaser', 'a backtick-wrapped [engine-bug] tag still routes to the bug lane');
  const prev = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  try {
    assert.deepEqual((await run1884(home, { opus: [HAIKU_1844], day: 1 })).sentCardIds, []);
    assert.deepEqual((await run1884(home, { opus: [HAIKU_1882], day: 2 })).sentCardIds, []);
  } finally {
    prev === undefined ? delete process.env.VIBESQUAD_HOME : (process.env.VIBESQUAD_HOME = prev);
  }
  const cards = readInboxCards(home);
  assert.equal(cards.length, 1);
  assert.match(cards[0].summaryNote, /^re-seen by usage review x2, last \d{4}-\d\d-\d\d \(usage-review:opus\)$/);
  const log = fs.readFileSync(path.join(home, 'logs', 'vibesquad--perfection.jsonl'), 'utf8');
  assert.equal(log.split(`usage-review-dedupe: matched=${id} lane=bug-chaser`).length - 1, 2);
});

test('idea-1884: an unrelated engine bug still files', async () => {
  const home = tmp();
  seed1884(home, HAIKU_1588);
  const rec = await review1884(home, '`[engine-bug] wake auto-drained leads after a restart -> restart-request drain/restart-done handler -> drained leads resume -> 3 idle leads after restart`');
  assert.equal(rec.sentCardIds.length, 1);
});

test('idea-1884: an archived match does not block a refile', async () => {
  const home = tmp();
  const id = seed1884(home, HAIKU_1844);
  triageInboxCards({ action: 'archive', cardId: id, baseHome: home }, root1884);
  assert.equal((await review1884(home, HAIKU_1882)).sentCardIds.length, 1);
});

test('idea-1884: a card bounced to another lane and handed off still dedupes', async () => {
  const home = tmp();
  const id = seed1884(home, HAIKU_1882, 'perfection');
  triageInboxCards({ action: 'bounce', cardId: id, laneId: 'bug-chaser', teamId: 'vibesquad', baseHome: home }, root1884);
  triageInboxCards({ action: 'update', cardId: id, patch: { status: 'handed-off' }, baseHome: home }, root1884);
  const untagged = HAIKU_1844.replace('[engine-bug] ', ''); // routes to perfection, matches the bounced card
  assert.deepEqual((await review1884(home, untagged)).sentCardIds, []);
  assert.match(readInboxCards(home)[0].text, /\+ re-seen by usage review /);
});

const ORPHAN_1889 = '[engine-bug] block/remap orphan "Implement" profile not in Active profiles -> profile resolver -> eliminate error_during_execution -> 6/10 recent errors (10/10 with Check - Haiku)';
const reseen1884 = (card) => card.text.split('\n').filter((l) => l.startsWith('+ re-seen by usage review '));

test('idea-1884: a different finding folded into a card keeps its wording in that card\'s text', async () => {
  const home = tmp();
  seed1884(home, HAIKU_1588);
  assert.deepEqual((await review1884(home, ORPHAN_1889)).sentCardIds, []);
  const [card] = readInboxCards(home);
  assert.match(reseen1884(card)[0], /^\+ re-seen by usage review \d{4}-\d\d-\d\d \(usage-review:opus\): \[engine-bug\] block\/remap orphan "Implement" profile/);
  assert.match(card.summaryNote, /x1,/);
});

test('idea-1884: two differently worded matches in one run both keep their wording, as one sighting', async () => {
  const home = tmp();
  seed1884(home, HAIKU_1588);
  await run1884(home, { opus: [ORPHAN_1889], gemini: [HAIKU_1844] });
  const [card] = readInboxCards(home);
  assert.equal(reseen1884(card).length, 2);
  assert.match(card.summaryNote, /x1,/);
});

test('idea-1884: a same-day rerun neither bumps the count nor appends again; a later day does', async () => {
  const home = tmp();
  seed1884(home, HAIKU_1588);
  await review1884(home, HAIKU_1882);
  await review1884(home, HAIKU_1844);
  let [card] = readInboxCards(home);
  assert.equal(reseen1884(card).length, 1);
  assert.match(card.summaryNote, /x1,/);
  await run1884(home, { opus: [HAIKU_1882], day: 1 });
  [card] = readInboxCards(home);
  assert.equal(reseen1884(card).length, 1, 'M1: a repeat of known wording on a later day appends no line');
  assert.match(card.summaryNote, /x2,/);
  await run1884(home, { opus: [ORPHAN_1889], day: 2 });
  [card] = readInboxCards(home);
  assert.equal(reseen1884(card).length, 2, 'novel wording still appends');
  assert.match(card.summaryNote, /x3,/);
});

test('idea-2152 M1: re-seen lines are capped per card while the count keeps moving', async () => {
  const home = tmp();
  const prior = Array.from({ length: 5 }, (_, i) => `+ re-seen by usage review 2026-01-0${i + 1} (usage-review:opus): unrelated old wording ${i}`).join('\n');
  seed1884(home, `${HAIKU_1588}\n${prior}`);
  await run1884(home, { opus: [ORPHAN_1889], day: 1 });
  const [card] = readInboxCards(home);
  assert.equal(reseen1884(card).length, 5, 'capped: no sixth line');
  assert.match(card.summaryNote, /x1,/);
});

test('idea-2152 L1: an identical long bullet from both models in one run appends nothing', async () => {
  const home = tmp();
  const long = `[engine-bug] ${'profile resolver orphan spawn error routing stale '.repeat(12)}`;
  const rec = await run1884(home, { opus: [long], gemini: [long] });
  assert.equal(rec.sentCardIds.length, 1);
  assert.equal(reseen1884(readInboxCards(home)[0]).length, 0);
});

test('idea-2152 L3: a same-day rerun with only the other source adds no second sighting', async () => {
  const home = tmp();
  seed1884(home, HAIKU_1588);
  await run1884(home, { opus: [ORPHAN_1889], gemini: [ORPHAN_1889] });
  await run1884(home, { gemini: [ORPHAN_1889] });
  const [card] = readInboxCards(home);
  assert.match(card.summaryNote, /x1,/);
  assert.equal(reseen1884(card).length, 1);
});

test('idea-2152 L2: hand-off stamps handedOffAt; a missing timestamp does not block forever', async () => {
  const home = tmp();
  const id = seed1884(home, HAIKU_1882);
  triageInboxCards({ action: 'update', cardId: id, patch: { status: 'handed-off' }, baseHome: home }, root1884);
  assert.ok(readInboxCards(home)[0].handedOffAt);
  const file = path.join(home, 'inbox.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw.cards;
  for (const c of list) { delete c.handedOffAt; delete c.updatedAt; delete c.deliveredAt; }
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8');
  assert.equal((await review1884(home, HAIKU_1844)).sentCardIds.length, 1);
});

test('idea-2152 L4: rejected and alpha-tester cards never match', async () => {
  const home = tmp();
  const id = seed1884(home, HAIKU_1882);
  triageInboxCards({ action: 'update', cardId: id, patch: { status: 'rejected' }, baseHome: home }, root1884);
  assert.equal((await review1884(home, HAIKU_1844)).sentCardIds.length, 1);
  const home2 = tmp();
  seed1884(home2, HAIKU_1882);
  const file = path.join(home2, 'inbox.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const c of (Array.isArray(raw) ? raw : raw.cards)) c.testerDeviceId = 'dev1';
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8');
  assert.equal((await review1884(home2, HAIKU_1844)).sentCardIds.length, 1);
});

test('idea-2152 L4: appended re-seen lines do not shift what a card matches', async () => {
  const home = tmp();
  const words = 'zebra quantum walrus nebula glacier thimble obsidian harpoon velvet cactus';
  seed1884(home, `${HAIKU_1588}\n+ re-seen by usage review 2026-01-01 (usage-review:opus): ${words}`);
  // Matches only the appended line (fails if cardTexts stops filtering re-seen lines): it must file a new card.
  const rec = await run1884(home, { opus: [`[engine-bug] ${words}`], day: 1 });
  assert.equal(rec.sentCardIds.length, 1);
  assert.equal(readInboxCards(home).length, 2);
});

test('idea-1884: Opus and Gemini reporting one finding file one card with no repeat', async () => {
  const home = tmp();
  const rec = await run1884(home, { opus: [HAIKU_1882], gemini: [HAIKU_1882] });
  assert.equal(rec.sentCardIds.length, 1);
  const [card] = readInboxCards(home);
  assert.equal(card.summaryNote, null);
  assert.equal(reseen1884(card).length, 0);
});

test('idea-1884: a backtick-wrapped non-engine tag still routes to perfection', async () => {
  const home = tmp();
  await review1884(home, '`[cap] raise the Sonnet seat cap -> routing -> fewer queued units -> 5 queued today`');
  assert.equal(readInboxCards(home)[0].laneId, 'perfection');
});

test('idea-1884: a handed-off card blocks a refile for 14 days only', async () => {
  const home = tmp();
  const id = seed1884(home, HAIKU_1882);
  triageInboxCards({ action: 'update', cardId: id, patch: { status: 'handed-off' }, baseHome: home }, root1884);
  assert.deepEqual((await run1884(home, { opus: [HAIKU_1844], day: 13 })).sentCardIds, []);
  assert.equal((await run1884(home, { opus: [HAIKU_1844], day: 15 })).sentCardIds.length, 1, 'the day-13 repeat did not restart the window');
});

test('Codex runtime failures show as errors without scoring partial review verdicts', () => {
  const home = tmp();
  const ts = Date.parse('2026-12-20T12:00:00Z');
  const verdict = 'VERDICT: FAIL 1/0/0 abcdef0123456789abcdef0123456789abcdef01';
  for (const [id, terminal] of [
    ['rn-rpc', { type: 'error', message: 'Internal error: Codex turn failed.' }],
    ['rn-exit', { type: 'exit', code: 1 }],
    ['rn-review', { type: 'turn_done', stopReason: 'end_turn' }],
  ]) {
    writeAgent(home, id, [
      { ts, type: 'created', provider: 'codex', model: 'gpt-6.2-sol', meta: { role: 'worker', profile: 'Review' } },
      { ts: ts + 1, type: 'input', text: 'Review the diff' },
      { ts: ts + 2, type: 'status', status: 'running' },
      { ts: ts + 3, type: 'output', text: verdict + '\n' },
      { ts: ts + 4, ...terminal },
    ]);
  }
  const usage = getUsage({ home, since: '2026-12-20', until: '2026-12-20' });
  const row = usage.byProfile.find(p => p.model === 'gpt-6.2-sol');
  assert.deepEqual([row.failsConfirmed, row.failsFalse, row.failsUnknown], [0, 0, 1]);
  assert.deepEqual(Object.fromEntries(usage.recentErrors.map(e => [e.agentId, e.message])), {
    'rn-rpc': 'Internal error: Codex turn failed.',
    'rn-exit': 'exit code 1',
  });
});

// B5 7a: codex is "installed" when the codex-acp command resolves, never because a bare `codex` exists.
test('probe: codex available iff codex-acp resolves (bare codex alone is not enough)', async () => {
  const run = async (present) => {
    clearProbeCache();
    const r = (cmd) => { if (!present.includes(cmd)) throw new Error('nope'); return { file: `/bin/${cmd}`, args: [] }; };
    const out = await withoutNpxBesideNode(() => probeProviders({ refresh: true, execImpl: okExec, resolveImpl: r }));
    return out.find((p) => p.provider === 'codex');
  };
  assert.equal((await run(['codex-acp'])).available, true);
  assert.equal((await run(['codex'])).available, false);
});

// B5 r1 M1: probe and launcher share one resolution (codexAcpLaunch). npx-only probes are offline (--no-install --offline).
test('probe codex: bin on PATH / npx cached / npx not cached / bare codex only', async () => {
  const calls = [];
  const run = async (present, cached) => {
    clearProbeCache(); calls.length = 0;
    const r = (cmd) => { if (!present.includes(cmd)) throw new Error('nope'); return { file: `/bin/${cmd}`, args: [] }; };
    const exec = (file, args, o, cb) => { calls.push([file, ...args]); if (file.endsWith('npx') || args.includes('--no-install')) return cached ? cb(null, '0.9.1\n') : cb(new Error('npx canceled')); return cb(null, '1.0.0\n'); };
    const out = await withoutNpxBesideNode(() => probeProviders({ refresh: true, execImpl: exec, resolveImpl: r }));
    return out.find((p) => p.provider === 'codex');
  };
  const bin = await run(['codex-acp', 'npx'], false);
  assert.equal(bin.available, true);
  assert.ok(calls.some((c) => c[0] === '/bin/codex-acp'));
  assert.ok(!calls.some((c) => c.includes('--no-install')), 'bin path never touches npx');
  const hit = await run(['npx'], true);
  assert.equal(hit.available, true);
  assert.ok(calls.some((c) => c.includes('--no-install') && c.includes('--offline') && !c.includes('-y')), `offline probe: ${JSON.stringify(calls)}`);
  const miss = await run(['npx'], false);
  assert.equal(miss.available, false);
  assert.match(miss.error, /not installed/);
  const bare = await run(['codex'], true);
  assert.equal(bare.available, false);
  assert.match(bare.error, /not installed/);
});

test('usa-85 r2: KPI delta block uses the all-units basis (same as stored prevKpis), numeric cleanShare delta, no NaN', () => {
  const home = tmp();
  const promptOpts = { home, promptPath: path.join(home, 'missing.md'), warn: () => {} };
  const prevAt = '2026-11-28T12:00:00.000Z';
  const prevAtMs = Date.parse(prevAt);
  const prevKpis = { firstTryPassRate: 1, avgReviewRounds: 0, costPerUnit: 1, cleanShare: 0.5, fixAfterMergeRate: 0, unitsMerged: 2 };
  const units = [
    { mergedAtMs: prevAtMs - 2000, reviewRounds: 0, fixAfterMerge: false, costUsd: 1 },
    { mergedAtMs: prevAtMs + 1000, reviewRounds: 0, fixAfterMerge: false, costUsd: 1 },
    { mergedAtMs: prevAtMs + 2000, fixAfterMerge: false, costUsd: 1 }, // unreviewed
  ];
  const prompt = buildUsageReviewPrompt(
    { totals: { turns: 3, costUsd: 3 }, merged: { units }, floor: { cleanShare: 0.75 } },
    { ...promptOpts, previousReview: { at: prevAt, kpis: prevKpis, opus: { ok: true, text: 'x' } } },
  );
  const line = prompt.split('\n').find((l) => l.startsWith('KPI delta since last review'));
  assert.ok(line, 'delta line present');
  assert.doesNotMatch(line, /NaN|undefined/);
  assert.match(line, /cleanShare 0\.5->0\.75 \(Δ0\.25\)/);
  assert.match(line, /lifetime, 3 units\)/, 'all-units basis, unreviewed included');
});

test('usa-100 r1: day rows carry costByFamily (opus line split out); sums to costUsd', () => {
  const row = (provider, model, lane, costUsd) => ({ day: '2026-11-09', lane, provider, model, turns: 1, costUsd, inputTokens: 10, outputTokens: 1, agents: 1 });
  const day = buildLedgerSnapshot([], [row('claude', 'claude-opus-5-5', 'usage', 3), row('claude', 'claude-sonnet-5-5', 'usage', 1), row('antigravity-cli', 'claude-opus-5-5', 'usage', 2), row('antigravity-cli', 'gemini-3-pro', 'bug', 4)], new Map()).find((r) => r.kind === 'day');
  assert.equal(day.costByFamily['claude/opus'], 3);
  assert.equal(day.costByFamily.claude, 1);
  assert.equal(day.costByFamily['agy-claude/opus'], 2);
  assert.equal(day.costByFamily['antigravity-cli'], 4);
  assert.equal(Object.values(day.costByFamily).reduce((s, v) => s + v, 0), day.costUsd);
});

test('idea-2743: readUsageLogSignals counts team-mismatch/lane-autofix/team-label-fallback per team+lane and lists unresolved template drift; baseline 0', () => {
  const home = tmp();
  const t0 = Date.UTC(2026, 11, 14, 12);
  const base = readUsageLogSignals(home, { sinceMs: null });
  assert.deepEqual(base.spawnHygiene, []);
  assert.deepEqual(base.templateDrift, []);
  const m = (at, lane, text) => writeLog(home, 'teams/alpha/log.jsonl', L_ENTRY(t0 + at, 'plugin', lane, 'metric', text));
  m(0, 'bug', 'team-mismatch: caller=beta derived=alpha lane=bug');
  m(1000, 'bug', 'team-mismatch: caller=beta derived=alpha lane=bug');
  m(2000, 'bug', 'lane-autofix: callerLane=(none) derivedLane=bug team=alpha cwd=/x');
  m(3000, 'hub', 'team-label-fallback: team=alpha lane=hub');
  m(-9 * 86400_000, 'bug', 'team-mismatch: caller=old derived=alpha lane=bug');
  const s = readUsageLogSignals(home, { sinceMs: t0 - 86400_000 });
  assert.deepEqual(s.spawnHygiene, [
    { kind: 'team-mismatch', team: 'alpha', lane: 'bug', count: 2 },
    { kind: 'lane-autofix', team: 'alpha', lane: 'bug', count: 1 },
    { kind: 'team-label-fallback', team: 'alpha', lane: 'hub', count: 1 },
  ]);
  assert.deepEqual(s.friction, [], 'hygiene metrics are not friction/notes');
  assert.deepEqual(s.notes, []);
  // template drift: newest per team wins, resolved rules (seen file) drop out, sinceMs does not hide the state
  const d = (at, team, rules) => writeLog(home, `teams/${team}/log.jsonl`, L_ENTRY(t0 + at, 'template-drift', 'hub', 'metric', `template-drift: ${team} differs from the new-Squad template, not auto-fixed: ${rules}`));
  d(-5 * 86400_000, 'bare', 'no-hub-lane,no-paths');
  d(-4 * 86400_000, 'half', 'no-hub-lane,no-paths');
  d(-4 * 86400_000, 'clean', 'no-paths');
  fs.writeFileSync(path.join(home, 'template-drift-seen.json'), JSON.stringify({ bare: 'no-hub-lane,no-paths', half: 'no-paths', clean: '' }));
  const s2 = readUsageLogSignals(home, { sinceMs: t0 });
  assert.deepEqual(s2.templateDrift.map((x) => [x.team, x.rules]), [['bare', ['no-hub-lane', 'no-paths']], ['half', ['no-paths']]]);
  assert.equal(s2.spawnHygiene.length, 3);
  // getUsage().routing carries both
  clearUsageCache();
  const r = getUsage({ home, git: noGit }).routing;
  assert.ok(Array.isArray(r.spawnHygiene) && Array.isArray(r.templateDrift));
});

// ---- idea-2759 (B0): matchedCohorts golden fixture, the 12-16 implement|normal|mid table (Neon 87, Sonnet 82, Carbon 69)
const COHORT_MODELS = [
  { model: 'gemini-4-neon', provider: 'gemini', n: 64, pass: 55, perUnit: 1.47468, web: 86 },
  { model: 'claude-sonnet-5-5', provider: 'claude', n: 277, pass: 171, perUnit: 0.668905, web: 85 },
  { model: 'gemini-4-carbon', provider: 'gemini', n: 40, pass: 35, perUnit: 2.441825, web: 68 },
];
const T0 = Date.parse('2026-12-10T00:00:00Z');
function cohortFixture() {
  const merged = [], agents = new Map();
  let i = 0;
  for (const m of COHORT_MODELS) {
    for (let k = 0; k < m.n; k++, i++) {
      const unit = `cu-${m.model}-${k}`, agentId = `ag-${i}`;
      agents.set(agentId, { agentId, provider: m.provider, model: `${m.model}-high`, cwd: `/w/${unit}`, routeRole: 'implement', routeTier: 'mid', stakes: 'normal', stakesLogged: true, costUsd: m.perUnit });
      merged.push({ sha: `sha${i}`, unit, mergedAtMs: T0 + i * 60_000, costUsd: m.perUnit, firstReviewVerdict: k < m.pass ? 'PASS' : 'FAIL', reviewRounds: k < m.pass ? 1 : 2, implementerAgentId: agentId, implementerProvider: m.provider, implementerModel: m.model, fixAfterMerge: k === 0 });
    }
  }
  return { merged, agents };
}
// The plan's scoring formula (MODEL_RESEARCH_1216), used only to anchor the fixture
function scoreCells(cells) {
  const U = (c) => 0.8 * (c.pass / c.n) + 0.2 / (1 + (c.usd / c.n) / 5);
  const half = (x) => Math.floor(x + 0.5);
  return Object.fromEntries(cells.map((c) => {
    const peers = cells.filter((p) => p.model !== c.model);
    const R = peers.reduce((s, p) => s + U(p), 0) / peers.length;
    const delta = Math.max(-5, Math.min(5, 20 * (U(c) - R) * c.n / (c.n + 50)));
    return [c.model, half(COHORT_MODELS.find((m) => m.model === c.model).web + delta)];
  }));
}

test('matchedCohorts reproduces the 12-16 implement|normal|mid table (Neon 87, Sonnet 82, Carbon 69)', () => {
  const { merged, agents } = cohortFixture();
  const r = matchedCohorts({ merged, agentById: agents });
  assert.equal(r.version, 1);
  assert.equal(r.historyAvailable, true);
  assert.equal(r.excluded.total, 0);
  assert.deepEqual(r.cells.map((c) => c.model), ['claude-sonnet-5-5', 'gemini-4-carbon', 'gemini-4-neon']);
  for (const c of r.cells) {
    assert.equal(c.cell, 'implement|normal|mid');
    assert.equal(c.firstVerdictKnown, c.n);
    assert.equal(c.unitIds.length, c.n);
    assert.ok(c.pass <= c.n && c.usd > 0);
  }
  const by = Object.fromEntries(r.cells.map((c) => [c.model, c]));
  assert.deepEqual([by['gemini-4-neon'].n, by['gemini-4-neon'].pass], [64, 55]);
  assert.deepEqual([by['claude-sonnet-5-5'].n, by['claude-sonnet-5-5'].pass], [277, 171]);
  assert.deepEqual([by['gemini-4-carbon'].n, by['gemini-4-carbon'].pass], [40, 35]);
  assert.equal(by['gemini-4-neon'].usd, 94.37952);
  assert.equal(r.asOf, new Date(T0 + 380 * 60_000).toISOString());
  assert.deepEqual(scoreCells(r.cells), { 'gemini-4-neon': 87, 'claude-sonnet-5-5': 82, 'gemini-4-carbon': 69 });
});

test('matchedCohorts excludes by reason, dedupes replays, and is byte-stable', () => {
  const { merged, agents } = cohortFixture();
  const base = merged.slice(0, 4);
  const mk = (over, aover = {}) => {
    const n = merged.length + 100 + Math.floor(Math.random() * 1e6);
    const unit = `ex-${n}`, agentId = `ax-${n}`;
    agents.set(agentId, { ...agents.get('ag-0'), agentId, cwd: `/w/${unit}`, ...aover });
    return { ...merged[0], sha: `x${n}`, unit, implementerAgentId: agentId, mergedAtMs: T0 + 1e6 + n, ...over };
  };
  const extra = [
    mk({ implementerShared: true }),
    mk({ implementerShares: [{}, {}] }),
    mk({}, { routeRole: '' }),
    mk({ implementerAgentId: null }),
    mk({}, { stakesLogged: false }),
    mk({}, { routeTier: '' }),
    mk({ costUsd: 0 }, { costUsd: 0 }),
    mk({ costUsd: 1.5 }, { costUsd: 0 }), // run summary unpriced
    mk({ firstReviewVerdict: null }),
    mk({ mergedAtMs: Date.parse('2026-12-01T00:00:00Z') }), // outside the window below
  ];
  const run = (list) => matchedCohorts({ merged: list, agentById: agents, since: '2026-12-10', until: '2026-12-31' });
  const r = run([...merged, ...extra]);
  assert.deepEqual(r.excluded.byReason, { 'missing-route-role': 2, shared: 1, 'multi-implementer': 1, unpriced: 2, 'no-verdict': 1, 'unknown-stakes': 2 });
  assert.equal(r.excluded.total, 9);
  assert.equal(r.window.since, '2026-12-10T00:00:00.000Z');
  assert.equal(r.window.untilExclusive, '2027-01-01T00:00:00.000Z');
  assert.equal(r.cells.reduce((s, c) => s + c.n, 0), 381);
  // replayed (duplicate sha) rows never double count; input order is irrelevant; bytes are stable
  const dup = run([...extra, ...merged, ...base, ...merged.slice().reverse()]);
  assert.equal(JSON.stringify(dup), JSON.stringify(r));
  assert.equal(JSON.stringify(run([...merged, ...extra])), JSON.stringify(r));
  // a run matched by two merges is ambiguous: both are excluded (shared), order independent
  const pair = [merged[0], { ...merged[1], implementerAgentId: merged[0].implementerAgentId, unit: merged[0].unit }];
  const twice = matchedCohorts({ merged: pair, agentById: agents });
  assert.equal(twice.cells.length, 0);
  assert.equal(twice.excluded.byReason.shared, 2);
  assert.equal(JSON.stringify(matchedCohorts({ merged: pair.slice().reverse(), agentById: agents })), JSON.stringify(twice));
});

test('matchedCohorts: conflicting copies of one SHA are excluded and input order never matters', () => {
  const { merged, agents } = cohortFixture();
  const a = merged[0], b = { ...merged[0], costUsd: 9, firstReviewVerdict: 'FAIL' }; // same sha, conflicting copy
  const fwd = matchedCohorts({ merged: [a, b, merged[1]], agentById: agents });
  const rev = matchedCohorts({ merged: [merged[1], b, a], agentById: agents });
  assert.equal(JSON.stringify(fwd), JSON.stringify(rev));
  assert.equal(fwd.excluded.byReason['multi-implementer'], 1);
  assert.equal(fwd.cells.reduce((s, c) => s + c.n, 0), 1);
  assert.equal(fwd.asOf, new Date(merged[1].mergedAtMs).toISOString());
});

test('matchedCohorts: same-named model on two providers stays two cells; join mismatch is missing-route-role', () => {
  const agents = new Map(), merged = [];
  [['claude', 'claude-sonnet-5-5'], ['antigravity-cli', 'claude-sonnet-5-5']].forEach(([provider, model], i) => {
    const unit = `tp-${i}`, agentId = `tp-ag-${i}`;
    agents.set(agentId, { agentId, provider, model: `${model}-high`, cwd: `/w/${unit}`, routeRole: 'implement', routeTier: 'mid', stakes: 'normal', stakesLogged: true, costUsd: 1 });
    merged.push({ sha: `tp${i}`, unit, mergedAtMs: T0 + i, costUsd: 1, firstReviewVerdict: 'PASS', implementerAgentId: agentId, implementerProvider: provider, implementerModel: model });
  });
  const r = matchedCohorts({ merged, agentById: agents });
  assert.deepEqual(r.cells.map((c) => [c.provider, c.n]).sort(), [['antigravity-cli', 1], ['claude', 1]]);
  // single-run join mismatch (worktree differs)
  agents.set('tp-ag-0', { ...agents.get('tp-ag-0'), cwd: '/w/other' });
  const m = matchedCohorts({ merged, agentById: agents });
  assert.equal(m.excluded.byReason['missing-route-role'], 1);
  assert.equal(m.cells.length, 1);
});

test('matchedCohorts: pool-qualified model id (grok-sub/grok-4.5) is the cell model', () => {
  const agents = new Map([['g1', { agentId: 'g1', provider: 'grok', model: 'grok-sub/grok-4.5', cwd: '/w/gu', routeRole: 'implement', routeTier: 'mid', stakes: 'normal', stakesLogged: true, costUsd: 1 }]]);
  const merged = [{ sha: 'g', unit: 'gu', mergedAtMs: T0, costUsd: 1, firstReviewVerdict: 'PASS', implementerAgentId: 'g1', implementerProvider: 'grok', implementerModel: 'grok-4.5' }];
  const r = matchedCohorts({ merged, agentById: agents });
  assert.equal(r.cells[0]?.model, 'grok-sub/grok-4.5');
});

test('parseLoggedStakes: a vs.route without a valid stakes= is not logged (unknown-stakes), never a guessed normal', () => {
  assert.equal(parseLoggedStakes(undefined, 'stakes=normal model=x'), 'normal');
  assert.equal(parseLoggedStakes(undefined, 'stakes=tierA-security model=x'), 'tierA-security');
  assert.equal(parseLoggedStakes(undefined, 'role=implement tier=mid why=soft'), undefined);
  assert.equal(parseLoggedStakes(undefined, 'stakes=bogus role=implement'), undefined);
  assert.equal(parseLoggedStakes(undefined, 'tierA-security'), 'tierA-security');
  assert.equal(parseLoggedStakes('bogus', 'stakes=normal'), undefined);
  assert.equal(parseLoggedStakes('mechanical', 'stakes=normal'), 'mechanical');
});

test('matchedCohorts reports historyAvailable=false (no cells) when history is missing', () => {
  const r = matchedCohorts({ merged: [], agentById: new Map(), historyAvailable: false });
  assert.deepEqual(r.cells, []);
  assert.equal(r.historyAvailable, false);
  assert.equal(r.asOf, null);
  assert.equal(r.excluded.total, 0);
});

// ---- idea-2759 r2 fixes
test('matchedCohorts r2 M3: a run claimed by two merges excludes every merge involved, order-independent', () => {
  const agents = new Map([
    ['m3a', { agentId: 'm3a', provider: 'claude', model: 'claude-sonnet-5-5-high', cwd: '/w/ua', routeRole: 'implement', routeTier: 'mid', stakes: 'normal', stakesLogged: true, costUsd: 1 }],
    ['m3b', { agentId: 'm3b', provider: 'claude', model: 'claude-sonnet-5-5-high', cwd: '/w/ua', routeRole: 'implement', routeTier: 'mid', stakes: 'normal', stakesLogged: true, costUsd: 1 }],
  ]);
  const row = (sha, id, unit = 'ua') => ({ sha, unit, mergedAtMs: T0, costUsd: 1, firstReviewVerdict: 'PASS', implementerAgentId: id, implementerProvider: 'claude', implementerModel: 'claude-sonnet-5-5' });
  const A = row('A', 'm3a'), A2 = row('A', 'm3b'), B = row('B', 'm3a');
  const f = matchedCohorts({ merged: [A, A2, B], agentById: agents });
  const r = matchedCohorts({ merged: [B, A2, A], agentById: agents });
  assert.equal(JSON.stringify(f), JSON.stringify(r));
  assert.equal(f.cells.length, 0);
  assert.equal(f.excluded.total, 2);
});

test('matchedCohorts r2 M1: a unit with several same-profile worked runs is excluded as multi-implementer', () => {
  const agents = new Map([['m1', { agentId: 'm1', provider: 'claude', model: 'claude-sonnet-5-5-high', cwd: '/w/um', routeRole: 'implement', routeTier: 'mid', stakes: 'normal', stakesLogged: true, costUsd: 1 }]]);
  const base = { sha: 'M', unit: 'um', mergedAtMs: T0, costUsd: 1, firstReviewVerdict: 'PASS', implementerAgentId: 'm1', implementerProvider: 'claude', implementerModel: 'claude-sonnet-5-5' };
  assert.equal(matchedCohorts({ merged: [base], agentById: agents }).cells.length, 1);
  const r = matchedCohorts({ merged: [{ ...base, implementerMultiRun: true }], agentById: agents });
  assert.equal(r.cells.length, 0);
  assert.equal(r.excluded.byReason['multi-implementer'], 1);
});

test('matchedCohorts r3: real getUsage merge row for an agy claude-sonnet-5-5-medium run joins and lands in a cell with the registry id', () => {
  const home = tmp();
  clearUsageCache();
  const T0r = Date.UTC(2026, 10, 3, 12);
  writeAgent(home, 'rn-agy', [
    { ts: T0r, type: 'created', provider: 'antigravity-cli', model: 'claude-sonnet-5-5-medium', cwd: '/worktrees/unit-agy', meta: { lane: 'usage', role: 'worker', labels: { 'vs.route': 'stakes=normal role=implement tier=mid model=claude-sonnet-5-5-medium' } } },
    { ts: T0r + 1000, type: 'usage', inputTokens: 500, outputTokens: 100 },
    { ts: T0r + 1000, type: 'turn_done', costUsd: 0.5 },
  ]);
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm1\n';
    if (args[0] === 'log') return [
      L('m1', 'a1 b1', sec(T0r + 50000), "Merge branch 'unit-agy' (@usa)"),
      L('b1', 'a1', sec(T0r + 40000), 'feat: agy (@usa) review r1'),
      L('a1', 'root', sec(T0r), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const u = getUsage({ home, git, laneCodes: { usa: 'usage' } });
  const row = u.merged.units.find((x) => x.unit === 'unit-agy');
  assert.equal(row.implementerAgentId, 'rn-agy');
  assert.equal(row.implementerModel, 'claude-sonnet-5-5', 'implementerModel is unchanged for other consumers');
  assert.equal(row.implementerModelId, 'claude-sonnet-5-5-medium', 'registry id kept exactly');
  // The real pipeline: the join passes (no missing-route-role); only the absent verdict excludes it.
  assert.equal(u.measuredCohorts.excluded.byReason['missing-route-role'], 0);
  assert.equal(u.measuredCohorts.excluded.byReason['no-verdict'], 1);
  // Feed the REAL merge row (verdict injected) plus the matching run through matchedCohorts: it lands in a cell with the registry id.
  const agents = new Map([['rn-agy', { agentId: 'rn-agy', provider: 'antigravity-cli', model: 'claude-sonnet-5-5-medium', cwd: '/worktrees/unit-agy', routeRole: 'implement', routeTier: 'mid', stakes: 'normal', stakesLogged: true, costUsd: 0.5 }]]);
  const r = matchedCohorts({ merged: [{ ...row, firstReviewVerdict: 'PASS' }], agentById: agents });
  assert.equal(r.excluded.total, 0);
  assert.equal(r.cells.length, 1);
  assert.equal(r.cells[0].model, 'claude-sonnet-5-5-medium');
  assert.equal(r.cells[0].cell, 'implement|normal|mid');
});

test('matchedCohorts r2 M2: unregistered effort suffix strips (claude)', () => {
  const agents = new Map([['x', { agentId: 'x', provider: 'claude', model: 'claude-sonnet-5-5-high', cwd: '/w/ux', routeRole: 'implement', routeTier: 'mid', stakes: 'normal', stakesLogged: true, costUsd: 1 }]]);
  const r = matchedCohorts({ merged: [{ sha: 'X', unit: 'ux', mergedAtMs: T0, costUsd: 1, firstReviewVerdict: 'PASS', implementerAgentId: 'x', implementerProvider: 'claude', implementerModel: 'claude-sonnet-5-5' }], agentById: agents });
  assert.equal(r.cells[0]?.model, 'claude-sonnet-5-5');
});

test('parseLoggedStakes r2 L1: stakes=normal.invalid is not normal', () => {
  assert.equal(parseLoggedStakes(undefined, 'stakes=normal.invalid model=x'), undefined);
  assert.equal(parseLoggedStakes(undefined, 'stakes=normal'), 'normal');
  assert.equal(parseLoggedStakes(undefined, 'role=implement stakes=normal, model=x'), 'normal');
});

test('matchedCohorts r2 L2: a sub-micro-dollar unit is unpriced, so every exported cell has usd > 0', () => {
  const agents = new Map([['t', { agentId: 't', provider: 'claude', model: 'claude-sonnet-5-5-high', cwd: '/w/ut', routeRole: 'implement', routeTier: 'mid', stakes: 'normal', stakesLogged: true, costUsd: 1e-7 }]]);
  const r = matchedCohorts({ merged: [{ sha: 'T', unit: 'ut', mergedAtMs: T0, costUsd: 1e-7, firstReviewVerdict: 'PASS', implementerAgentId: 't', implementerProvider: 'claude', implementerModel: 'claude-sonnet-5-5' }], agentById: agents });
  assert.equal(r.cells.length, 0);
  assert.equal(r.excluded.byReason.unpriced, 1);
});

// ---- idea-2743 fix round (Tier A review rn-896b4a381683): M1 cached reader / null rows, M2 Squad scope, M3 life-cap readers, L1 kept emissions
test('idea-2743 M1: readUsageLogSignals survives null/array/garbage rows and does not re-read an unchanged log', () => {
  const home = tmp();
  clearUsageCache();
  const t0 = Date.UTC(2026, 11, 14, 12);
  const p = path.join(home, 'teams/alpha/log.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, ['null', '[]', '42', '"s"', '{bad', ''].join('\n'));
  writeLog(home, 'teams/alpha/log.jsonl', L_ENTRY(t0, 'plugin', 'bug', 'metric', 'team-mismatch: caller=beta derived=alpha lane=bug'));
  const s = readUsageLogSignals(home, { sinceMs: null });
  assert.equal(s.spawnHygiene.length, 1);
  assert.equal(s.spawnHygiene[0].count, 1);
  const before = usageStats().readBytes;
  for (let i = 0; i < 5; i++) readUsageLogSignals(home, { sinceMs: null });
  assert.equal(usageStats().readBytes, before, 'unchanged logs come from the logLines cache: no bytes re-read');
  // an append reads only the new tail, not the whole file
  writeLog(home, 'teams/alpha/log.jsonl', L_ENTRY(t0 + 1, 'plugin', 'bug', 'metric', 'team-mismatch: caller=beta derived=alpha lane=bug'));
  const size = fs.statSync(p).size;
  assert.equal(readUsageLogSignals(home, { sinceMs: null }).spawnHygiene[0].count, 2);
  assert.ok(usageStats().readBytes - before < size, 'append re-reads the tail only');
});

test('idea-2743 M2: two Squads sharing a lane id are scoped apart (hygiene, drift, life-cap)', () => {
  const home = tmp();
  clearUsageCache();
  const t0 = Date.now() - 3600_000;
  const m = (team, at, text, lane = 'bug') => writeLog(home, `teams/${team}/log.jsonl`, L_ENTRY(t0 + at, 'plugin', lane, 'metric', text));
  m('alpha', 0, 'lane-autofix: callerLane=(none) derivedLane=bug team=alpha cwd=/a');
  m('beta', 1, 'lane-autofix: callerLane=(none) derivedLane=bug team=beta cwd=/b');
  m('beta', 2, 'lane-autofix: callerLane=(none) derivedLane=bug team=beta cwd=/b');
  m('beta', 3, 'template-drift: beta differs from the new-Squad template, not auto-fixed: no-paths');
  // life-cap goes through the REAL writer: it mirrors one event to teams/beta/log.jsonl AND logs/beta--bug.jsonl
  appendVsLogEntry({ teamId: 'beta', laneId: 'bug', agent: 'rn-b', type: 'metric', text: 'compact-life-cap lead agent=rn-b count=5 cap=150000 before=160000' }, { homeDir: home });
  assert.ok(fs.existsSync(path.join(home, 'logs/beta--bug.jsonl')) && fs.existsSync(path.join(home, 'teams/beta/log.jsonl')));
  const a = readUsageLogSignals(home, { sinceMs: null, squad: 'alpha' });
  assert.deepEqual(a.spawnHygiene, [{ kind: 'lane-autofix', team: 'alpha', lane: 'bug', count: 1 }]);
  assert.deepEqual(a.templateDrift, []);
  const b = readUsageLogSignals(home, { sinceMs: null, squad: 'beta' });
  assert.deepEqual(b.spawnHygiene, [{ kind: 'lane-autofix', team: 'beta', lane: 'bug', count: 2 }]);
  assert.deepEqual(b.templateDrift.map((x) => x.team), ['beta']);
  // life-cap: the file's team owns it even when the lane map says alpha (shared lane id); the mirrored copy counts once
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [{ id: 'alpha', lanes: [{ id: 'bug' }] }, { id: 'beta', lanes: [{ id: 'bug' }] }] }));
  clearUsageCache();
  const ua = getUsage({ home, git: noGit, squad: 'alpha' });
  const ub = getUsage({ home, git: noGit, squad: 'beta' });
  assert.deepEqual(ua.compaction.lifeCapCount, {});
  assert.deepEqual(ub.compaction.lifeCapCount, { lead: 1 });
  assert.deepEqual(ua.routing.spawnHygiene.map((x) => x.team), ['alpha']);
  assert.deepEqual(ub.routing.spawnHygiene.map((x) => x.team), ['beta']);
});

test('idea-2743 r3: same-ms lane-autofix rows of two Squads do not shadow each other in the hygiene dedupe', () => {
  const home = tmp();
  clearUsageCache();
  const t0 = Date.now() - 3600_000;
  const pad = 'lane-autofix: callerLane=(none) derivedLane=bug-shared-prefix-padding-padding-xx';
  writeLog(home, 'teams/platform-shared-alpha/log.jsonl', L_ENTRY(t0, 'plugin', 'bug', 'metric', `${pad} team=platform-shared-alpha`));
  writeLog(home, 'teams/platform-shared-beta/log.jsonl', L_ENTRY(t0, 'plugin', 'bug', 'metric', `${pad} team=platform-shared-beta`));
  for (const sq of ['platform-shared-alpha', 'platform-shared-beta']) {
    const r = readUsageLogSignals(home, { sinceMs: null, squad: sq });
    assert.deepEqual(r.spawnHygiene, [{ kind: 'lane-autofix', team: sq, lane: 'bug', count: 1 }]);
  }
  assert.equal(readUsageLogSignals(home, { sinceMs: null }).spawnHygiene.length, 2);
});

test('idea-2743 r3: an unreadable entry named like a log (a directory) is skipped, not thrown', () => {
  const home = tmp();
  clearUsageCache();
  const t0 = Date.now() - 3600_000;
  fs.mkdirSync(path.join(home, 'logs/x.jsonl'), { recursive: true });
  writeLog(home, 'logs/alpha--bug.jsonl', L_ENTRY(t0, 'plugin', 'bug', 'metric', 'team-mismatch: caller=beta derived=alpha lane=bug'));
  const s = readUsageLogSignals(home, { sinceMs: null });
  assert.equal(s.spawnHygiene.length, 1);
  assert.doesNotThrow(() => getUsage({ home, git: noGit }));
});

test('idea-2743 M3: life-cap crossings are read by the Markdown export and the usage review context', () => {
  const home = tmp();
  clearUsageCache();
  const t0 = Date.now() - 3600_000;
  writeLog(home, 'logs/usage--compaction.jsonl', L_ENTRY(t0, 'rn-b', 'usage', 'metric', 'compact-life-cap lead agent=rn-b count=5 cap=150000 before=160000'));
  const u = getUsage({ home, git: noGit });
  assert.deepEqual(u.compaction.lifeCapCount, { lead: 1 });
  assert.match(usageToMarkdown(u), /life-cap crossings .*: 1 \(lead x1\)/);
  assert.match(buildUsageReviewPrompt(u, { home, sinceMs: null }), /Compaction life-cap crossings \(fell to handoff\): 1 \(lead x1\)/);
});

test('idea-2743 L1: brief-fallback and worker-auto-archive emissions stay (the usage review reads them as lane=usage notes)', () => {
  const home = tmp();
  const t0 = Date.now() - 3600_000;
  writeLog(home, 'logs/usage--x.jsonl', L_ENTRY(t0, 'server', 'usage', 'metric', 'brief-fallback lane=usage path=/x'));
  writeLog(home, 'logs/usage--x.jsonl', L_ENTRY(t0 + 1, 'server', 'usage', 'metric', 'worker-auto-archive id=w-old unit=u'));
  const s = readUsageLogSignals(home, { sinceMs: null });
  assert.equal(s.notes.length, 2);
  const src = fs.readFileSync(new URL('../server/brainstorm.mjs', import.meta.url), 'utf8') + fs.readFileSync(new URL('../server/hooks/agent-duties.ts', import.meta.url), 'utf8');
  assert.match(src, /brief-fallback lane=/);
  assert.match(src, /worker-auto-archive id=/);
  assert.doesNotMatch(src, /log\(`profile-failover:/);
  assert.doesNotMatch(src, /route-shadow: \$\{requestedProfileName\}/);
});

test("idea-2743 r4: Squad ids containing '--' own their own life-cap rows (real writer), legacy unstamped rows resolve by the row's lane", () => {
  const home = tmp();
  clearUsageCache();
  appendVsLogEntry({ teamId: 'alpha--ops', laneId: 'bug', agent: 'rn-b', type: 'metric', text: 'compact-life-cap buddy agent=rn-b count=5 cap=150000 before=160000' }, { homeDir: home });
  assert.ok(fs.existsSync(path.join(home, 'logs/alpha--ops--bug.jsonl')));
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({ teams: [{ id: 'alpha', lanes: [{ id: 'bug' }] }, { id: 'alpha--ops', lanes: [{ id: 'bug' }] }] }));
  clearUsageCache();
  assert.deepEqual(getUsage({ home, git: noGit, squad: 'alpha' }).compaction.lifeCapCount, {});
  assert.deepEqual(getUsage({ home, git: noGit, squad: 'alpha--ops' }).compaction.lifeCapCount, { buddy: 1 });
  // legacy row (no team stamp) in the lane mirror: owner peeled from the filename using the row's own lane
  const legacy = tmp();
  fs.mkdirSync(path.join(legacy, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'logs/alpha--ops--bug.jsonl'), JSON.stringify({ ts: new Date(Date.now() - 1000).toISOString(), agent: 'rn-b', lane: 'bug', type: 'metric', text: 'compact-life-cap buddy agent=rn-b count=5 cap=150000 before=1' }) + '\n');
  fs.writeFileSync(path.join(legacy, 'teams.json'), JSON.stringify({ teams: [{ id: 'alpha', lanes: [{ id: 'bug' }] }, { id: 'alpha--ops', lanes: [{ id: 'bug' }] }] }));
  clearUsageCache();
  assert.deepEqual(getUsage({ home: legacy, git: noGit, squad: 'alpha' }).compaction.lifeCapCount, {});
  assert.deepEqual(getUsage({ home: legacy, git: noGit, squad: 'alpha--ops' }).compaction.lifeCapCount, { buddy: 1 });
});

test('idea-2743 r4: hygiene dedupe collapses only true mirror copies, not distinct same-ms rows of one Squad', () => {
  const home = tmp();
  clearUsageCache();
  const t0 = Date.now() - 3600_000;
  const row = (cwd) => L_ENTRY(t0, 'plugin', 'bug', 'metric', `lane-autofix: callerLane=(none) derivedLane=bug team=alpha cwd=${cwd}`);
  writeLog(home, 'teams/alpha/log.jsonl', row('/repo/one'));
  writeLog(home, 'teams/alpha/log.jsonl', row('/repo/two'));
  writeLog(home, 'logs/alpha--bug.jsonl', row('/repo/one')); // mirrored copy of the first row
  const s = readUsageLogSignals(home, { sinceMs: null, squad: 'alpha' });
  assert.deepEqual(s.spawnHygiene, [{ kind: 'lane-autofix', team: 'alpha', lane: 'bug', count: 2 }]);
});

test('idea-2636: folded ledger units backfill unambiguous Squad from lane/code, canonicalize casing, and refuse ambiguous multi-team lanes', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 11, 20, 12);
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({
    teams: [
      { id: 'alpha', lanes: [{ id: 'engine', code: 'eng' }, { id: 'shared', code: 'sh' }] },
      { id: 'beta', lanes: [{ id: 'ui', code: 'ui' }, { id: 'shared', code: 'sh' }] },
    ],
  }));
  const ledgerFile = path.join(home, 'runner', 'usage-ledger.jsonl');
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  const base = { kind: 'unit', ts: new Date(T0 - 86400_000).toISOString(), locAdded: 10, locDeleted: 2, filesChanged: 1, reviewRounds: 1, costUsd: 1 };
  fs.writeFileSync(ledgerFile, [
    { ...base, sha: 'arch-eng', unit: 'unit-eng-old', lane: 'eng' },                  // no squad, unique code -> alpha
    { ...base, sha: 'arch-case', unit: 'unit-eng-case', lane: 'engine', squad: 'ALPHA' }, // casing mismatch -> alpha
    { ...base, sha: 'arch-sh', unit: 'unit-sh-old', lane: 'shared' },                 // ambiguous across alpha & beta -> dropped from both
    { ...base, sha: 'arch-ui', unit: 'unit-ui-old', lane: 'ui', squad: 'beta' },      // belongs to beta
  ].map((r) => JSON.stringify(r) + '\n').join(''));
  const git = (args) => {
    if (args[0] === 'rev-parse') return 'm1\n';
    if (args[0] === 'log') return [
      L('m1', 'a1 b1', sec(T0), "Merge branch 'unit-eng-live' (@eng)"),
      L('b1', 'a1', sec(T0 - 1000), 'feat (@eng)'),
      L('a1', 'root', sec(T0 - 5000), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  const alpha = getUsage({ home, git, squad: 'alpha', usageReview: { suppressSchedule: true } });
  const alphaShas = alpha.merged.units.map((u) => u.sha).sort();
  assert.deepEqual(alphaShas, ['arch-case', 'arch-eng', 'm1']);
  for (const u of alpha.merged.units) assert.equal(u.squad, 'alpha');

  clearUsageCache();
  const beta = getUsage({ home, git, squad: 'beta', usageReview: { suppressSchedule: true } });
  // Beta has no raw merge in git, yet git returned merges (idea-2637): beta's own archived unit folds, ambiguous arch-sh never appears.
  assert.deepEqual(beta.merged.units.map((u) => u.sha), ['arch-ui']);
  assert.ok(!beta.merged.units.some((u) => u.sha === 'arch-sh'));
});

test('idea-2637: archived non-excluded units fold when git returns merges (even with empty squad window), not on empty/throwing git', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 11, 20, 12);
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({
    teams: [
      { id: 'alpha', lanes: [{ id: 'engine', code: 'eng' }] },
      { id: 'beta', lanes: [{ id: 'ui', code: 'ui' }] },
    ],
  }));
  const ledgerFile = path.join(home, 'runner', 'usage-ledger.jsonl');
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  const base = { kind: 'unit', lane: 'engine', squad: 'alpha', ts: new Date(T0 - 86400_000).toISOString(), locAdded: 10, locDeleted: 2, filesChanged: 1, reviewRounds: 1, costUsd: 1 };
  fs.writeFileSync(ledgerFile, [
    { ...base, sha: 'arch-ok', unit: 'unit-eng-ok' },
    { ...base, sha: 'arch-ex', unit: 'unit-eng-ex', excluded: 'back-merge' },
  ].map((r) => JSON.stringify(r) + '\n').join(''));

  // Healthy empty repo: does not fold ledger units
  const empty = getUsage({ home, git: noGit, usageReview: { suppressSchedule: true } });
  assert.deepEqual(empty.merged.units, []);

  // Throwing git (existing contract providers-catalog.test.mjs:357): does not revive ledger rows
  clearUsageCache();
  const outage = getUsage({ home, git: () => { throw new Error('git unavailable'); }, usageReview: { suppressSchedule: true } });
  assert.deepEqual(outage.merged.units, []);

  // Non-empty git log where current Squad (alpha) has 0 raw merges: non-excluded archived unit folds, excluded stays excluded
  const betaOnlyGit = (args) => {
    if (args[0] === 'rev-parse') return 'b-m1\n';
    if (args[0] === 'log') return [
      L('b-m1', 'a1 b1', sec(T0), "Merge branch 'unit-ui-live' (@ui)"),
      L('b1', 'a1', sec(T0 - 1000), 'feat (@ui)'),
      L('a1', 'root', sec(T0 - 5000), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };
  clearUsageCache();
  const alpha = getUsage({ home, git: betaOnlyGit, squad: 'alpha', usageReview: { suppressSchedule: true } });
  assert.deepEqual(alpha.merged.units.map((u) => u.sha), ['arch-ok']);
  assert.equal(alpha.merged.units[0].fromLedger, true);
});

test('solid-w28 M1: git merge owned by Squad beta with stale ledger row saying alpha does not double-count into alpha', () => {
  const home = tmp();
  clearUsageCache();
  const T0 = Date.UTC(2026, 11, 20, 12);
  fs.writeFileSync(path.join(home, 'teams.json'), JSON.stringify({
    teams: [
      { id: 'alpha', lanes: [{ id: 'engine', code: 'eng' }] },
      { id: 'beta', lanes: [{ id: 'ui', code: 'ui' }] },
    ],
  }));
  const ledgerFile = path.join(home, 'runner', 'usage-ledger.jsonl');
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  const base = { kind: 'unit', lane: 'engine', squad: 'alpha', ts: new Date(T0 - 86400_000).toISOString(), locAdded: 10, locDeleted: 2, filesChanged: 1, reviewRounds: 1, costUsd: 1 };
  const betaOnlyGit = (args) => {
    if (args[0] === 'rev-parse') return 'b-m1\n';
    if (args[0] === 'log') return [
      L('b-m1', 'a1 b1', sec(T0), "Merge branch 'unit-ui-live' (@ui)"),
      L('b1', 'a1', sec(T0 - 1000), 'feat (@ui)'),
      L('a1', 'root', sec(T0 - 5000), 'mainline'),
      L('root', '', '0', 'init'),
    ].join('\n');
    return '';
  };

  // Probe 1: only stale ledger row for b-m1 saying alpha -> beta shows it, alpha shows none
  fs.writeFileSync(ledgerFile, JSON.stringify({ ...base, sha: 'b-m1', unit: 'unit-ui-live' }) + '\n');
  const beta1 = getUsage({ home, git: betaOnlyGit, squad: 'beta', usageReview: { suppressSchedule: true } });
  assert.deepEqual(beta1.merged.units.map((u) => [u.sha, u.squad, Boolean(u.fromLedger)]), [['b-m1', 'beta', false]]);
  clearUsageCache();
  const alpha1 = getUsage({ home, git: betaOnlyGit, squad: 'alpha', usageReview: { suppressSchedule: true } });
  assert.deepEqual(alpha1.merged.units.map((u) => [u.sha, u.squad, Boolean(u.fromLedger)]), []);

  // Probe 2: stale row + real archived alpha row -> beta shows b-m1, alpha folds only arch-ok (idea-2637)
  fs.appendFileSync(ledgerFile, JSON.stringify({ ...base, sha: 'arch-ok', unit: 'unit-eng-ok' }) + '\n');
  clearUsageCache();
  const beta2 = getUsage({ home, git: betaOnlyGit, squad: 'beta', usageReview: { suppressSchedule: true } });
  assert.deepEqual(beta2.merged.units.map((u) => [u.sha, u.squad, Boolean(u.fromLedger)]), [['b-m1', 'beta', false]]);
  clearUsageCache();
  const alpha2 = getUsage({ home, git: betaOnlyGit, squad: 'alpha', usageReview: { suppressSchedule: true } });
  assert.deepEqual(alpha2.merged.units.map((u) => [u.sha, u.squad, Boolean(u.fromLedger)]), [['arch-ok', 'alpha', true]]);
});
