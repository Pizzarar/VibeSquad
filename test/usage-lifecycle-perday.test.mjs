// usa-131 (idea-2881): 14-day per-day lifecycle table (+ >=2x shift flags) on the usage JSON and the review prompt. Synthetic temp homes only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildUsageReviewPrompt, clearUsageCache, getUsage, getUsageExport } from '../server/providers-catalog.mjs';
import { buildLifecyclePerDay, lifecycleMetricOf, lifecyclePromptLines, LIFECYCLE_METRICS } from '../server/usage-lifecycle.mjs';

const base = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), '.cache', 'vs-test-tmp', 'usa-131');
fs.mkdirSync(base, { recursive: true });
const tmpDirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(base, 'lc-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); });

const NOW = Date.UTC(2026, 11, 19, 12); // 2026-12-19 12:00Z; days = 12-06 .. 12-19
const DAY = 86_400_000;
const at = (daysAgo, h = 1) => Date.UTC(2026, 11, 19 - daysAgo, h);
const rec = (t, type, text, extra = {}) => ({ t, type, text, ...extra });

test('pure: classification of each record kind', () => {
  assert.equal(lifecycleMetricOf(rec(1, 'handoff', 'lead rn-a -> rn-b (ord1 -> ord2): handoff')), 'leadHandoffs');
  assert.equal(lifecycleMetricOf(rec(1, 'handoff', 'x', { role: 'lead' })), 'leadHandoffs');
  assert.equal(lifecycleMetricOf(rec(1, 'handoff', 'buddy -> lead plan handoff (send) plan=docs/P.md')), null); // a plan handoff, not a lead restart
  assert.equal(lifecycleMetricOf(rec(1, 'metric', 'compact-step run agent=a outcome=ok before=1 after=2')), 'compactOk');
  assert.equal(lifecycleMetricOf(rec(1, 'metric', 'compact-step run agent=a outcome=failed')), 'compactFailed');
  assert.equal(lifecycleMetricOf(rec(1, 'metric', 'compact-step run agent=a outcome=timeout')), 'compactTimeout');
  assert.equal(lifecycleMetricOf(rec(1, 'metric', 'compact-step run agent=a outcome=still-over')), null); // not one of the three tracked outcomes
  assert.equal(lifecycleMetricOf(rec(1, 'metric', 'brainstorm-restart (start-brainstorm): 0 tok')), 'buddyRestarts');
  assert.equal(lifecycleMetricOf(rec(1, 'done', 'PASS 0/0/0 abc')), 'reviewRounds');
  assert.equal(lifecycleMetricOf(rec(1, 'done', 'FAIL 1/0/2 abc')), 'reviewRounds');
  assert.equal(lifecycleMetricOf(rec(1, 'done', 'PASS: B7 rework is done')), null); // a worker final, not a verdict line
  assert.equal(lifecycleMetricOf(rec(1, 'done', 'attested', { verdict: { verdict: 'PASS' } })), 'reviewRounds');
  assert.equal(lifecycleMetricOf(rec(1, 'done', 'NO-VERDICT: x')), null);
  assert.equal(lifecycleMetricOf(rec(1, 'metric', 'hook-timing 3')), null);
});

test('pure: 6/day -> 27/day lead handoffs flags a 4.5x up shift; 14 UTC days, window labels', () => {
  const recs = [];
  for (let d = 7; d <= 13; d++) for (let i = 0; i < 6; i++) recs.push(rec(at(d, i), 'handoff', 'lead a -> b'));
  for (let d = 0; d <= 6; d++) for (let i = 0; i < 10; i++) recs.push(rec(at(d, i), 'handoff', 'lead a -> b')); // 10/day -> capped by 24h but fine
  recs.push(rec(at(20), 'handoff', 'lead a -> b')); // outside the 14 days: ignored
  const lc = buildLifecyclePerDay(recs, { nowMs: NOW });
  assert.equal(lc.days.length, 14);
  assert.equal(lc.days[0], '2026-12-06');
  assert.equal(lc.days[13], '2026-12-19');
  assert.equal(lc.window.prior7, '2026-12-06..2026-12-12');
  assert.equal(lc.window.last7, '2026-12-13..2026-12-19');
  const h = lc.shifts.find((s) => s.metric === 'leadHandoffs');
  assert.deepEqual([h.prior, h.last, h.priorPerDay, h.lastPerDay], [42, 70, 6, 10]);
  assert.equal(h.ratio, 1.67);
  assert.equal(h.flag, null); // 1.67x < 2x
  const spike = buildLifecyclePerDay([...Array(6).fill(0).map((_, i) => rec(at(10, i), 'handoff', 'lead a -> b')), ...Array(27).fill(0).map((_, i) => rec(at(2, i % 24), 'handoff', 'lead a -> b'))], { nowMs: NOW });
  const s = spike.shifts.find((x) => x.metric === 'leadHandoffs');
  assert.equal(s.flag, 'up');
  assert.equal(s.ratio, 4.5);
  const text = lifecyclePromptLines(spike).join('\n');
  assert.match(text, /leadHandoffs: 3\.9\/day vs 0\.9\/day, ratio 4\.5 <- SHIFT up/);
  assert.match(text, /Lifecycle shifts flagged: leadHandoffs 0\.9->3\.9\/day\./);
});

test('pure boundaries: prior 0 (no ratio, no Infinity), tiny counts unflagged, down shift, 0 vs null sources', () => {
  const up0 = buildLifecyclePerDay([...Array(4)].map((_, i) => rec(at(1, i), 'metric', 'brainstorm-restart (x)')), { nowMs: NOW });
  const b = up0.shifts.find((s) => s.metric === 'buddyRestarts');
  assert.equal(b.ratio, null);
  assert.equal(b.flag, 'up-from-zero');
  const small = buildLifecyclePerDay([rec(at(10), 'done', 'PASS 0/0/0 x'), rec(at(1), 'done', 'PASS 0/0/0 x'), rec(at(1), 'done', 'PASS 0/0/0 y')], { nowMs: NOW });
  assert.equal(small.shifts.find((s) => s.metric === 'reviewRounds').flag, null); // 2x but only 3 events in the larger window... ratio 2 -> counts 1 vs 2: max 2 < 3
  const down = buildLifecyclePerDay([...Array(8)].map((_, i) => rec(at(9, i), 'metric', 'compact-step run agent=a outcome=ok')), { nowMs: NOW });
  const ok = down.shifts.find((s) => s.metric === 'compactOk');
  assert.equal(ok.flag, 'down-to-zero');
  assert.equal(down.rows[0].compactFailed, 0); // source present: a real 0
  const none = buildLifecyclePerDay([], { nowMs: NOW, sources: { leadHandoffs: false } });
  assert.equal(none.rows[3].leadHandoffs, null); // no source -> null, not 0
  assert.equal(none.rows[3].compactOk, 0);
  assert.equal(none.shifts.find((s) => s.metric === 'leadHandoffs').flag, null);
  assert.match(lifecyclePromptLines(none).join('\n'), /leadHandoffs: - \/day|leadHandoffs: -\/day/);
  assert.deepEqual(lifecyclePromptLines(null), ['Lifecycle counts missing: no per-day lifecycle table in the input.']);
});

// ---- end to end: temp home with team + flat logs, via getUsage, the JSON export and the review prompt
const line = (o) => JSON.stringify(o) + '\n';
const home = () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, 'runner', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(h, 'teams', 'usage'), { recursive: true });
  fs.mkdirSync(path.join(h, 'logs'), { recursive: true });
  const iso = (ms) => new Date(ms).toISOString();
  const entries = [];
  for (let i = 0; i < 2; i++) entries.push({ ts: iso(at(10, i)), agent: `a${i}`, lane: 'usage', type: 'handoff', text: 'lead a -> b' }); // prior window
  for (let i = 0; i < 6; i++) entries.push({ ts: iso(at(1, i)), agent: `h${i}`, lane: 'usage', type: 'handoff', text: 'lead a -> b' }); // last window: 3x
  entries.push({ ts: iso(at(1, 7)), agent: 'bud', lane: 'usage', type: 'handoff', text: 'buddy -> lead plan handoff (send) plan=docs/P.md' });
  entries.push({ ts: iso(at(0, 3)), agent: 'c', lane: 'usage', type: 'metric', text: 'compact-step run agent=c outcome=ok before=9 after=3' });
  entries.push({ ts: iso(at(0, 4)), agent: 'c', lane: 'usage', type: 'metric', text: 'compact-step run agent=c outcome=timeout before=9 after=?' });
  entries.push({ ts: iso(at(2, 2)), agent: 'bs', lane: 'usage', type: 'metric', text: 'brainstorm-restart (x): 0 tok' });
  entries.push({ ts: iso(at(2, 3)), agent: 'r', lane: 'usage', type: 'done', text: 'PASS 0/0/0 abc12345', refs: ['r'] });
  entries.push({ ts: iso(at(2, 4)), agent: 'r2', lane: 'usage', type: 'done', text: 'FAIL 1/0/0 def45678', refs: ['r2'] });
  fs.writeFileSync(path.join(h, 'teams', 'usage', 'log.jsonl'), entries.map(line).join(''));
  fs.writeFileSync(path.join(h, 'logs', 'usage--usage.jsonl'), entries.filter((e) => e.type === 'handoff').map(line).join('')); // the same handoffs mirrored: must not double count
  return h;
};

test('e2e: getUsage carries lifecyclePerDay, deduped across the team log and the mirror', () => {
  const h = home();
  clearUsageCache();
  const u = getUsage({ home: h, git: () => '', usageReview: { suppressSchedule: true }, now: () => NOW });
  const lc = u.lifecyclePerDay;
  assert.equal(lc.days.length, 14);
  const get = (m) => lc.rows.reduce((n, r) => n + r[m], 0);
  assert.equal(get('leadHandoffs'), 8); // 2 + 6; the buddy plan handoff and the mirror copies are not counted
  assert.equal(get('compactOk'), 1);
  assert.equal(get('compactTimeout'), 1);
  assert.equal(get('compactFailed'), 0);
  assert.equal(get('buddyRestarts'), 1);
  assert.equal(get('reviewRounds'), 2);
  const h2 = lc.shifts.find((s) => s.metric === 'leadHandoffs');
  assert.equal(h2.ratio, 3);
  assert.equal(h2.flag, 'up');
});

test('e2e: no vs logs at all -> every metric null (not 0)', () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, 'runner', 'agents'), { recursive: true });
  clearUsageCache();
  const u = getUsage({ home: h, git: () => '', usageReview: { suppressSchedule: true }, now: () => NOW });
  for (const m of LIFECYCLE_METRICS) assert.equal(u.lifecyclePerDay.rows[0][m], null, m);
});

test('JSON export exposes lifecyclePerDay; review prompt carries the table and the flag', async () => {
  const h = home();
  clearUsageCache();
  const exp = await getUsageExport({ home: h, git: () => '', now: () => NOW });
  assert.equal(exp.lifecyclePerDay.rows.length, 14);
  assert.equal(exp.lifecyclePerDay.shifts.find((s) => s.metric === 'leadHandoffs').flag, 'up');
  const prompt = buildUsageReviewPrompt(exp, { home: h, promptPath: path.join(h, 'missing.md'), warn: () => {} });
  assert.match(prompt, /Lifecycle per day \(UTC; last 7 = 2026-12-13\.\.2026-12-19, prior 7 = 2026-12-06\.\.2026-12-12/);
  assert.match(prompt, /- 2026-12-18 \| 6 \| 0 \| 0 \| 0 \| 0 \| 0/);
  assert.match(prompt, /leadHandoffs: 0\.9\/day vs 0\.3\/day, ratio 3 <- SHIFT up/);
  const bare = buildUsageReviewPrompt({ totals: { turns: 1 } }, { home: h, promptPath: path.join(h, 'missing.md'), warn: () => {} });
  assert.match(bare, /Lifecycle counts missing/); // no table in the payload -> says so instead of inventing one
});

// ---- usa-132 (idea-2917): only real Squads count; fixture teams and vs-test-tmp refs are excluded
const fixtureHome = (registry) => {
  const h = tmp();
  fs.mkdirSync(path.join(h, 'runner', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(h, 'logs'), { recursive: true });
  const iso = (ms) => new Date(ms).toISOString();
  const mk = (n, extra = {}) => Array.from({ length: n }, (_, i) => ({ ts: iso(at(1, i + 1)), agent: `a${i}`, lane: 'l', type: 'handoff', text: 'lead a -> b', refs: ['rn-a'], ...extra }));
  const same = mk(4);
  fs.mkdirSync(path.join(h, 'teams', 'realteam'), { recursive: true });
  fs.mkdirSync(path.join(h, 'teams', 't'), { recursive: true });
  fs.mkdirSync(path.join(h, 'teams', 'zz-walk'), { recursive: true });
  fs.writeFileSync(path.join(h, 'teams', 'realteam', 'log.jsonl'), same.map(line).join(''));
  fs.writeFileSync(path.join(h, 'teams', 't', 'log.jsonl'), same.map((e) => ({ ...e, agent: 'f' + e.agent })).map(line).join('')); // identical entries in a test team
  fs.writeFileSync(path.join(h, 'teams', 'zz-walk', 'log.jsonl'), same.map((e) => ({ ...e, agent: 'z' + e.agent })).map(line).join(''));
  // a row inside the real team whose refs point into vs-test-tmp
  fs.appendFileSync(path.join(h, 'teams', 'realteam', 'log.jsonl'), line({ ts: iso(at(1, 9)), agent: 'tmpref', lane: 'l', type: 'handoff', text: 'lead a -> b', refs: ['/home/x/.cache/vs-test-tmp/foo/packet.md'] }));
  fs.writeFileSync(path.join(h, 'logs', 't--l.jsonl'), same.map((e) => ({ ...e, agent: 'm' + e.agent })).map(line).join(''));
  if (registry !== null) fs.writeFileSync(path.join(h, 'teams.json'), registry); // registry is never an allowlist: any content, same counts
  return h;
};
const registries = { none: null, 'lists other team (realteam deleted/renamed)': JSON.stringify({ teams: [{ id: 'other' }] }), empty: JSON.stringify({ teams: [] }), 'bare array': '[]', malformed: '{nope' };
for (const [name, registry] of Object.entries(registries)) {
  test(`usa-132: fixture teams + vs-test-tmp refs are not counted (registry: ${name})`, () => {
    const h = fixtureHome(registry);
    clearUsageCache();
    const u = getUsage({ home: h, git: () => '', usageReview: { suppressSchedule: true }, now: () => NOW });
    const total = u.lifecyclePerDay.rows.reduce((n, r) => n + r.leadHandoffs, 0);
    assert.equal(total, 4); // only realteam's 4; t / zz-walk / t-- mirror and the vs-test-tmp-ref row are excluded
  });
}

test('usa-132 r3: real teams named pinned/plugins count; team-log rows use file owner, not the row team stamp', () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, 'runner', 'agents'), { recursive: true });
  const iso = (ms) => new Date(ms).toISOString();
  const mk = (agent, extra = {}) => ({ ts: iso(at(1, 1)), agent, lane: 'l', type: 'handoff', text: 'lead a -> b', refs: ['rn-a'], ...extra });
  for (const t of ['pinned', 'plugins', 'site']) fs.mkdirSync(path.join(h, 'teams', t), { recursive: true });
  fs.writeFileSync(path.join(h, 'teams', 'pinned', 'log.jsonl'), line(mk('p1')));
  fs.writeFileSync(path.join(h, 'teams', 'plugins', 'log.jsonl'), line(mk('p2')));
  fs.writeFileSync(path.join(h, 'teams', 'site', 'log.jsonl'), line(mk('s1', { team: 't' })));
  clearUsageCache();
  const u = getUsage({ home: h, git: () => '', usageReview: { suppressSchedule: true }, now: () => NOW });
  assert.equal(u.lifecyclePerDay.rows.reduce((n, r) => n + r.leadHandoffs, 0), 3);
});

const sumHandoffs = (h, opts = {}) => {
  clearUsageCache();
  const u = getUsage({ home: h, git: () => '', usageReview: { suppressSchedule: true }, now: () => NOW, ...opts });
  return u.lifecyclePerDay.rows.reduce((n, r) => n + r.leadHandoffs, 0);
};

test('usa-132 r4: registered quickstart counts; unregistered t excluded; pinned/plugins count', () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, 'runner', 'agents'), { recursive: true });
  const iso = (ms) => new Date(ms).toISOString();
  const mk = (agent) => ({ ts: iso(at(1, 1)), agent, lane: 'l', type: 'handoff', text: 'lead a -> b', refs: ['rn-a'] });
  for (const t of ['quickstart', 't', 'pinned', 'plugins']) {
    fs.mkdirSync(path.join(h, 'teams', t), { recursive: true });
    fs.writeFileSync(path.join(h, 'teams', t, 'log.jsonl'), line(mk('a-' + t)));
  }
  fs.writeFileSync(path.join(h, 'teams.json'), JSON.stringify({ teams: [{ id: 'quickstart' }] }));
  assert.equal(sumHandoffs(h), 3); // quickstart (registered) + pinned + plugins; t excluded
});

test('usa-132 r4: team-log row stamped team:t is owned by its directory (pooled=1, site=1, t=0)', () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, 'runner', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(h, 'teams', 'site'), { recursive: true });
  fs.writeFileSync(path.join(h, 'teams', 'site', 'log.jsonl'), line({ ts: new Date(at(1, 1)).toISOString(), agent: 's1', lane: 'l', type: 'handoff', text: 'lead a -> b', refs: ['rn-a'], team: 't' }));
  assert.equal(sumHandoffs(h), 1);
  assert.equal(sumHandoffs(h, { squad: 'site' }), 1);
  assert.equal(sumHandoffs(h, { squad: 't' }), 0);
});

test('usa-132 r4: vs-test-tmp excluded only as a whole path segment', () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, 'runner', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(h, 'teams', 'real'), { recursive: true });
  const mk = (agent, ref) => line({ ts: new Date(at(1, 1)).toISOString(), agent, lane: 'l', type: 'handoff', text: 'lead a -> b', refs: [ref] });
  fs.writeFileSync(path.join(h, 'teams', 'real', 'log.jsonl'),
    mk('doc', 'docs/PLAN_vs-test-tmp-migration.md') + mk('fx', '/home/x/.cache/vs-test-tmp/x') + mk('win', 'C:\\u\\vs-test-tmp\\x'));
  assert.equal(sumHandoffs(h), 1); // only the doc-name ref survives
});

test('usa-132 r5: mirror file owner is the filename, not the row team stamp (fixture t: pooled=0, site=0)', () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, 'runner', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(h, 'teams', 't'), { recursive: true });
  fs.mkdirSync(path.join(h, 'logs'), { recursive: true });
  const row = line({ ts: new Date(at(1, 1)).toISOString(), agent: 'same', lane: 'l', type: 'handoff', text: 'lead a -> b', refs: ['rn-a'], team: 'site' });
  fs.writeFileSync(path.join(h, 'teams', 't', 'log.jsonl'), row);
  fs.writeFileSync(path.join(h, 'logs', 't--l.jsonl'), row);
  assert.equal(sumHandoffs(h), 0);
  assert.equal(sumHandoffs(h, { squad: 'site' }), 0);
  assert.equal(sumHandoffs(h, { squad: 't' }), 0);
});

test('usa-132 r5: site handoff stamped t in a site mirror counts only under site when t is registered', () => {
  const h = tmp();
  fs.mkdirSync(path.join(h, 'runner', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(h, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(h, 'teams.json'), JSON.stringify({ teams: [{ id: 't' }, { id: 'site' }] }));
  fs.writeFileSync(path.join(h, 'logs', 'site--l.jsonl'), line({ ts: new Date(at(1, 1)).toISOString(), agent: 's1', lane: 'l', type: 'handoff', text: 'lead a -> b', refs: ['rn-a'], team: 't' }));
  assert.equal(sumHandoffs(h), 1);
  assert.equal(sumHandoffs(h, { squad: 'site' }), 1);
  assert.equal(sumHandoffs(h, { squad: 't' }), 0);
});
