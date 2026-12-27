// usa-129 (idea-2835): per-unit stage times, reviewer family outcome, verdict-format fails. Synthetic temp homes only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearUsageCache, getUsage, getUsageExport, buildLedgerSnapshot, usageToMarkdown } from '../server/providers-catalog.mjs';
import { buildRestartAncestorMap, buildUnitStageFields, indexStageLogEntries, restartDoneList, stageCoverage, STAGE_KEYS } from '../server/usage-stages.mjs';

const base = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), '.cache', 'vs-test-tmp', 'usa-129');
fs.mkdirSync(base, { recursive: true });
const tmpDirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(base, 'st-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); });

const T0 = Date.UTC(2026, 10, 24, 12);
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

// ---- pure helper
test('pure: every source present -> every sourced stage set; tests_done/tryable stay null', () => {
  const logIndex = indexStageLogEntries([
    { type: 'handoff', ts: iso(T0 - 30 * MIN), lane: 'usage', team: 'usage' },
    { type: 'handoff', ts: iso(T0 - 300 * 60 * MIN), lane: 'usage', team: 'usage' }, // outside 48h
    { type: 'done', text: 'NO-VERDICT: x', refs: ['r1'] },
    { type: 'done', text: 'PASS 0/0/0 abc', refs: ['r1'] }, // not a format fail
  ]);
  const f = buildUnitStageFields({
    sha: 'a'.repeat(40), mergedAtMs: T0 + 60 * MIN, squad: 'usage', lane: 'usage',
    implementer: { createdAt: T0, lastTs: T0 + 5 * MIN, ended: true },
    verdicts: [{ verdict: 'FAIL', hash: 'bbbbbbb', tsMs: T0 + 10 * MIN, reviewer: 'r1' }, { verdict: 'PASS', hash: 'bbbbbbb', tsMs: T0 + 20 * MIN, reviewer: 'r1' }],
    tip: 'b'.repeat(40), tipPass: true, reviewerFamilies: new Map([['r1', 'claude']]), reviewerIds: new Set(['r1']),
    logIndex, restarts: restartDoneList({ history: [
      { state: 'done', doneAt: iso(T0 + 30 * MIN), tips: ['eeeeeeee'] }, // proves history covers the merge
      { state: 'done', doneAt: iso(T0 + 90 * MIN), tips: ['aaaaaaaa'] },
    ] }),
  });
  assert.deepEqual(f.stageTimes, { plan_done: iso(T0 - 30 * MIN), impl_done: iso(T0 + 5 * MIN), review_done: iso(T0 + 20 * MIN), tests_done: null, tryable: null, live: iso(T0 + 90 * MIN) });
  assert.deepEqual(f.reviewerFamilyOutcome.map((r) => [r.round, r.family, r.verdict]), [[1, 'claude', 'FAIL'], [2, 'claude', 'PASS']]);
  assert.equal(f.verdictFormatFails, 1);
});

test('pure: no source -> all null (never 0 / fabricated)', () => {
  const f = buildUnitStageFields({ sha: 'c'.repeat(40), mergedAtMs: T0, squad: null, lane: null });
  assert.deepEqual(f.stageTimes, Object.fromEntries(STAGE_KEYS.map((k) => [k, null])));
  assert.equal(f.reviewerFamilyOutcome, null);
  assert.equal(f.verdictFormatFails, null);
});

test('pure: boundaries - live run, post-merge end, restart before merge, unreadable logs, ambiguous lane', () => {
  const logIndex = indexStageLogEntries([
    { type: 'handoff', ts: iso(T0 - MIN), lane: 'l', team: 't1' }, { type: 'handoff', ts: iso(T0 - MIN), lane: 'l', team: 't2' },
  ]);
  const impl = { createdAt: T0, lastTs: T0 + 5 * MIN, ended: false };
  const common = { sha: 'd'.repeat(40), mergedAtMs: T0 + 60 * MIN, lane: 'l', tipPass: false };
  assert.equal(buildUnitStageFields({ ...common, squad: 't1', implementer: impl, logIndex }).stageTimes.impl_done, null); // still running
  assert.equal(buildUnitStageFields({ ...common, squad: 't1', implementer: { ...impl, ended: true, lastTs: T0 + 90 * MIN }, logIndex }).stageTimes.impl_done, null); // ended after merge
  assert.equal(buildUnitStageFields({ ...common, squad: null, implementer: impl, logIndex }).stageTimes.plan_done, null); // lane in 2 squads, squad unknown
  assert.equal(buildUnitStageFields({ ...common, squad: 't1', implementer: impl, logIndex }).stageTimes.plan_done, iso(T0 - MIN));
  assert.equal(buildUnitStageFields({ ...common, squad: 't1', implementer: impl, logIndex: null }).stageTimes.plan_done, null); // logs unreadable
  const early = restartDoneList({ history: [{ state: 'done', doneAt: iso(T0 + 10 * MIN), tips: ['dddddddd'] }, { state: 'aborted', doneAt: iso(T0 + 99 * MIN), tips: ['dddddddd'] }] });
  assert.equal(buildUnitStageFields({ ...common, implementer: impl, restarts: early }).stageTimes.live, null); // restart finished before the merge / aborted one ignored
  const rv = buildUnitStageFields({ ...common, reviewerIds: new Set(['r9']), logIndex: indexStageLogEntries([]) });
  assert.equal(rv.verdictFormatFails, 0); // reviewer known, no NO-VERDICT: a real 0
  assert.equal(buildUnitStageFields({ ...common, reviewerIds: new Set(['r9']), logIndex: null }).verdictFormatFails, null);
});

// ---- end to end through getUsage
const ev = (evs) => evs.map((e, i) => JSON.stringify({ seq: i, ...e }) + '\n').join('');
const L = (sha, parents, ct, subject) => [sha, parents, ct, subject].join('\x1f');
const SHA = (c) => c.repeat(40);
const sec = (ms) => String(Math.round(ms / 1000));
const WT = (n) => `/home/x/.vibesquad/worktrees/EFI/${n}`;
const U = (ts) => ({ ts, type: 'usage', inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2 });
const run = ({ ts, cwd, profile, model, input = 'do the thing', text, exit, tail = [] }) => ev([
  { ts, type: 'created', provider: 'claude', model, cwd, meta: { lane: 'usage', role: 'worker', profile, labels: {} } },
  { ts: ts + 1000, type: 'input', text: input },
  ...(text ? [{ ts: ts + 2000, type: 'output', text: text + '\n' }] : []),
  U(ts + 3000), { ts: ts + 4000, type: 'turn_done', costUsd: 1 },
  ...(exit ? [{ ts: ts + exit, type: 'exit', code: 0 }] : []),
  ...tail,
]);
const gitFor = (merges) => (args) => {
  if (args[0] === 'rev-parse') return `${SHA(merges[0].m)}\n`;
  if (args[0] === 'log') {
    if (args.includes('--numstat')) return '';
    const lines = [];
    merges.forEach((x, i) => {
      const parent = merges[i + 1] ? SHA(merges[i + 1].m) : 'root';
      lines.push(L(SHA(x.m), `${parent} ${SHA(x.b)}`, sec(x.ms), `Merge branch '${x.unit}' (@usa)`), L(SHA(x.b), parent, sec(x.ms - 1000), 'feat (@usa)'));
    });
    lines.push(L('root', '', '0', 'init'));
    return lines.join('\n');
  }
  return '';
};
const merges = [
  { m: 'f', b: 'e', unit: 'unit-q', ms: T0 + 51 * 60 * MIN },
  { m: 'a', b: 'b', unit: 'unit-p', ms: T0 + 60 * MIN },
];
const setup = ({ implTail = [], extraLog = [] } = {}) => {
  const h = tmp();
  const dir = path.join(h, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const logs = {
    'p-impl': run({ ts: T0, cwd: WT('unit-p'), profile: 'Implement - Sonnet', model: 'claude-sonnet-5-5', exit: 5 * MIN, tail: implTail }),
    'p-rev': run({ ts: T0 + 10 * MIN, cwd: WT('unit-p'), profile: 'Review - Gemini', model: 'claude-opus-5-5', input: 'ROLE: reviewer\nreview it', text: `PASS 0/0/0 ${SHA('b').slice(0, 8)}` }),
    'q-impl': run({ ts: T0 + 50 * 60 * MIN, cwd: WT('unit-q'), profile: 'Implement - Sonnet', model: 'claude-sonnet-5-5' }), // still running, no reviewer, handoff older than 48h
  };
  for (const [id, t] of Object.entries(logs)) fs.writeFileSync(path.join(dir, `${id}.jsonl`), t);
  fs.mkdirSync(path.join(h, 'teams', 'usage'), { recursive: true });
  fs.writeFileSync(path.join(h, 'teams', 'usage', 'log.jsonl'), [
    { ts: iso(T0 - 20 * MIN), agent: 'buddy', lane: 'usage', type: 'handoff', text: 'plan handed to lead', refs: [] },
    { ts: iso(T0 + 15 * MIN), agent: 'dg', lane: 'usage', type: 'done', text: 'NO-VERDICT: reviewer forgot the line', refs: ['p-rev'] },
  ...extraLog].map((e) => JSON.stringify(e) + '\n').join(''));
  fs.writeFileSync(path.join(h, 'restart-request.json'), JSON.stringify({ version: 1, history: [
    { state: 'done', doneAt: iso(T0 + 30 * MIN), tips: [SHA('e').slice(0, 8)] }, // earlier completed restart in repo DAG
    { state: 'done', doneAt: iso(T0 + 100 * MIN), tips: [SHA('a').slice(0, 8)] },
  ] }));
  clearUsageCache();
  const u = getUsage({ home: h, git: gitFor(merges), laneCodes: { usa: 'usage' }, usageReview: { suppressSchedule: true }, now: () => T0 + 5 * 86400_000 });
  return { h, u };
};

test('e2e: sourced unit gets stage fields, source-less unit gets all null; ledger row + md carry them', () => {
  const { h, u } = setup();
  const p = u.merged.units.find((x) => x.unit === 'unit-p');
  const q = u.merged.units.find((x) => x.unit === 'unit-q');
  assert.equal(p.stageTimes.plan_done, iso(T0 - 20 * MIN));
  assert.equal(p.stageTimes.impl_done, iso(T0 + 5 * MIN), 'implementer exit time recorded');
  assert.equal(p.stageTimes.review_done, iso(T0 + 10 * MIN + 2000), 'tip PASS time = the reviewer output event');
  assert.equal(p.stageTimes.live, iso(T0 + 100 * MIN));
  assert.equal(p.stageTimes.tests_done, null);
  assert.equal(p.stageTimes.tryable, null);
  assert.deepEqual(p.reviewerFamilyOutcome.map((r) => [r.family, r.verdict]), [['claude', 'PASS']]);
  assert.equal(p.verdictFormatFails, 1);
  assert.deepEqual(q.stageTimes, { plan_done: null, impl_done: null, review_done: null, tests_done: null, tryable: null, live: null });
  assert.equal(q.reviewerFamilyOutcome, null);
  assert.equal(q.verdictFormatFails, null);
  // ledger row (appended on the sync inside getUsage)
  const led = fs.readFileSync(path.join(h, 'runner', 'usage-ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'unit');
  const lp = led.find((r) => r.unit === 'unit-p');
  assert.equal(lp.stageTimes.live, iso(T0 + 100 * MIN));
  assert.equal(lp.verdictFormatFails, 1);
  assert.equal(led.find((r) => r.unit === 'unit-q').verdictFormatFails, null);
  const md = usageToMarkdown(u);
  assert.match(md, /## Unit stage times \(idea-2835\)/);
  assert.match(md, /live = first completed restart containing the merge \(- when restart history does not reach back far enough\)/);
  assert.match(md, /unit-p \| /);
  assert.deepEqual(stageCoverage(u.merged.units).stages.live, 1);
});

test('snapshot: units without the fields serialize nulls', () => {
  const snap = buildLedgerSnapshot([{ sha: 'z'.repeat(40), unit: 'unit-z', mergedAt: iso(T0) }], []);
  const r = snap.find((x) => x.kind === 'unit');
  assert.equal(r.stageTimes, null);
  assert.equal(r.reviewerFamilyOutcome, null);
  assert.equal(r.verdictFormatFails, null);
});

// ---- usa-131 (idea-2908): impl_done ignores the implementer's archive and anything after the tip PASS
test('pure: impl_done is capped at review_done (events after the tip PASS are not the reviewed work)', () => {
  const common = { sha: 'a'.repeat(40), mergedAtMs: T0 + 60 * MIN, implementer: { createdAt: T0, ended: true }, verdicts: [{ verdict: 'PASS', hash: 'bbbbbbb', tsMs: T0 + 20 * MIN, reviewer: 'r1' }], tip: 'b'.repeat(40), tipPass: true };
  const f = buildUnitStageFields({ ...common, implementer: { ...common.implementer, lastTs: T0 + 40 * MIN } }); // run kept going 20min after the PASS
  assert.equal(f.stageTimes.impl_done, iso(T0 + 20 * MIN));
  assert.ok(Date.parse(f.stageTimes.impl_done) <= Date.parse(f.stageTimes.review_done));
  const early = buildUnitStageFields({ ...common, implementer: { ...common.implementer, lastTs: T0 + 5 * MIN } });
  assert.equal(early.stageTimes.impl_done, iso(T0 + 5 * MIN)); // before the PASS: untouched
  const noPass = buildUnitStageFields({ ...common, tipPass: false, implementer: { ...common.implementer, lastTs: T0 + 40 * MIN } });
  assert.equal(noPass.stageTimes.review_done, null);
  assert.equal(noPass.stageTimes.impl_done, iso(T0 + 40 * MIN)); // no PASS to cap by
});

test('e2e: an implementer archive event long after the PASS does not move impl_done', () => {
  const { u } = setup({ implTail: [{ ts: T0 + 40 * MIN, type: 'archive' }, { ts: T0 + 41 * MIN, type: 'unarchive' }, { ts: T0 + 45 * MIN, type: 'archive' }] });
  const p = u.merged.units.find((x) => x.unit === 'unit-p');
  assert.equal(p.stageTimes.impl_done, iso(T0 + 5 * MIN));
  assert.ok(Date.parse(p.stageTimes.impl_done) <= Date.parse(p.stageTimes.review_done));
});

// ---- usa-131 (idea-2901 lows)
test('pure: NO-VERDICT also counts behind an "UNVERIFIED (...):" prefix; other done text does not', () => {
  const idx = indexStageLogEntries([
    { type: 'done', text: 'UNVERIFIED (digest failed): NO-VERDICT: reviewer forgot', refs: ['r1'] },
    { type: 'done', text: 'NO-VERDICT: plain', refs: ['r1'] },
    { type: 'done', text: 'UNVERIFIED (digest failed): PASS 0/0/0 abc', refs: ['r1'] },
    { type: 'done', text: 'see NO-VERDICT: mid-sentence', refs: ['r1'] },
  ]);
  assert.equal(idx.noVerdict.get('r1'), 2);
});

test('e2e: the JSON export carries stageTimes / reviewerFamilyOutcome / verdictFormatFails', async () => {
  const { h } = setup({ extraLog: [{ ts: iso(T0 + 16 * MIN), agent: 'dg', lane: 'usage', type: 'done', text: 'UNVERIFIED (digest failed): NO-VERDICT: again', refs: ['p-rev'] }] });
  clearUsageCache();
  const exp = await getUsageExport({ home: h, since: '2026-11-01', git: gitFor(merges), laneCodes: { usa: 'usage' }, now: () => T0 + 5 * 86400_000 });
  const p = exp.merged.units.find((x) => x.unit === 'unit-p');
  assert.equal(p.stageTimes.plan_done, iso(T0 - 20 * MIN));
  assert.equal(p.stageTimes.live, iso(T0 + 100 * MIN));
  assert.deepEqual(p.reviewerFamilyOutcome.map((r) => [r.family, r.verdict]), [['claude', 'PASS']]);
  assert.equal(p.verdictFormatFails, 2); // plain + UNVERIFIED-prefixed
  assert.equal(exp.merged.units.find((x) => x.unit === 'unit-q').verdictFormatFails, null);
});

// ---- idea-2901 (M): stageTimes.live matches batch-pushed sibling units via in-memory ancestry (no per-row git spawns)
test('idea-2901: buildRestartAncestorMap matches sibling units in a batch push and picks earliest post-merge restart', () => {
  const sha0 = '0'.repeat(40);
  const shaA = '1'.repeat(40);
  const shaB = '2'.repeat(40);
  const shaC = '3'.repeat(40);
  const sideB = '4'.repeat(40);
  const parents = new Map([
    [shaC, [shaB]],
    [shaB, [shaA, sideB]],
    [shaA, [sha0]],
    [sha0, []],
    [sideB, []],
  ]);
  const restarts = restartDoneList({
    history: [
      { state: 'done', doneAt: iso(T0 + 120 * MIN), tips: [shaC.slice(0, 8)] },
      { state: 'done', doneAt: iso(T0 + 90 * MIN), tips: [shaA.slice(0, 8)] },
      { state: 'done', doneAt: iso(T0 + 50 * MIN), tips: [sha0.slice(0, 8)] },
    ],
  });
  const anc = buildRestartAncestorMap(restarts, parents);
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts, restartAncestors: anc }).stageTimes.live, iso(T0 + 90 * MIN), 'earlier restart wins for unit A');
  assert.equal(buildUnitStageFields({ sha: shaB, mergedAtMs: T0 + 70 * MIN, restarts, restartAncestors: anc }).stageTimes.live, iso(T0 + 120 * MIN), 'batch tip C makes sibling B live');
  const sideOnly = restartDoneList({
    history: [
      { state: 'done', doneAt: iso(T0 + 50 * MIN), tips: [sha0.slice(0, 8)] },
      { state: 'done', doneAt: iso(T0 + 80 * MIN), tips: [sideB.slice(0, 8)] },
    ],
  });
  assert.equal(buildUnitStageFields({ sha: shaB, mergedAtMs: T0 + 70 * MIN, branchShas: [shaB, sideB], restarts: sideOnly, restartAncestors: buildRestartAncestorMap(sideOnly, parents) }).stageTimes.live, null, 'side commit tip alone does not contain merge shaB');
  assert.equal(buildUnitStageFields({ sha: shaB, mergedAtMs: T0 + 70 * MIN, branchShas: [shaB, sideB], restarts: sideOnly }).stageTimes.live, null, 'pure fallback also rejects side commit tip alone');
});

test('H1/L5: live requires a completed restart for the same repo at or before mergedAtMs (exact, ancestry, aged-out, cross-repo, failed/deferred)', () => {
  const sha0 = '0'.repeat(40);
  const shaA = '1'.repeat(40);
  const shaB = '2'.repeat(40);
  const otherSha = '9'.repeat(40);
  const parents = new Map([
    [shaB, [shaA]],
    [shaA, [sha0]],
    [sha0, []],
  ]);

  // 1. No restarts
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts: [], restartAncestors: buildRestartAncestorMap([], parents) }).stageTimes.live, null);

  // 2. Exactly one restart (exact match and ancestry match)
  const one = restartDoneList({ history: [{ state: 'done', doneAt: iso(T0 + 90 * MIN), tips: [shaA.slice(0, 8)] }] });
  const oneAnc = buildRestartAncestorMap(one, parents);
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts: one, restartAncestors: oneAnc }).stageTimes.live, null, 'merged before sole restart (exact)');
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts: one }).stageTimes.live, null, 'merged before sole restart (pure exact)');
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 90 * MIN, restarts: one, restartAncestors: oneAnc }).stageTimes.live, iso(T0 + 90 * MIN), 'equal timestamp with sole restart');
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 100 * MIN, restarts: one, restartAncestors: oneAnc }).stageTimes.live, null, 'merged after sole restart');

  // 3. Multiple restarts: before oldest, between two, after newest, equal timestamps
  const multi = restartDoneList({
    history: [
      { state: 'done', doneAt: iso(T0 + 60 * MIN), tips: [sha0.slice(0, 8)] },
      { state: 'done', doneAt: iso(T0 + 120 * MIN), tips: [shaB.slice(0, 8)] },
    ],
  });
  const multiAnc = buildRestartAncestorMap(multi, parents);
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 30 * MIN, restarts: multi, restartAncestors: multiAnc }).stageTimes.live, null, 'merged before oldest restart (ancestry)');
  assert.equal(buildUnitStageFields({ sha: sha0, mergedAtMs: T0 + 30 * MIN, restarts: multi, restartAncestors: multiAnc }).stageTimes.live, null, 'merged before oldest restart (exact)');
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts: multi, restartAncestors: multiAnc }).stageTimes.live, iso(T0 + 120 * MIN), 'equal to oldest restart, covered by later');
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 90 * MIN, restarts: multi, restartAncestors: multiAnc }).stageTimes.live, iso(T0 + 120 * MIN), 'between two restarts');
  assert.equal(buildUnitStageFields({ sha: shaB, mergedAtMs: T0 + 120 * MIN, restarts: multi, restartAncestors: multiAnc }).stageTimes.live, iso(T0 + 120 * MIN), 'equal to newest restart');
  assert.equal(buildUnitStageFields({ sha: shaB, mergedAtMs: T0 + 150 * MIN, restarts: multi, restartAncestors: multiAnc }).stageTimes.live, null, 'merged after newest restart');
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: null, restarts: multi, restartAncestors: multiAnc }).stageTimes.live, null, 'unknown mergedAtMs cannot prove coverage');

  // 4. Restart for a different repo must not count as proof (untagged SHA not in repo DAG)
  const crossDag = restartDoneList({
    history: [
      { state: 'done', doneAt: iso(T0 + 30 * MIN), tips: [otherSha.slice(0, 8)] }, // different repo commit
      { state: 'done', doneAt: iso(T0 + 120 * MIN), tips: [shaB.slice(0, 8)] },
    ],
  });
  const crossDagAnc = buildRestartAncestorMap(crossDag, parents);
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts: crossDag, restartAncestors: crossDagAnc }).stageTimes.live, null, 'untagged restart from other repo DAG cannot prove coverage');

  // 5. Restart tagged with a different repo must not count as proof (even if tip exists in DAG)
  const crossTag = restartDoneList({
    history: [
      { state: 'done', doneAt: iso(T0 + 30 * MIN), repo: 'other-repo', tips: [sha0.slice(0, 8)] },
      { state: 'done', doneAt: iso(T0 + 120 * MIN), repo: 'main-repo', tips: [shaB.slice(0, 8)] },
    ],
  });
  const crossTagAnc = buildRestartAncestorMap(crossTag, parents, { repo: 'main-repo' });
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, repo: 'main-repo', restarts: crossTag, restartAncestors: crossTagAnc }).stageTimes.live, null, 'tagged other-repo restart cannot prove coverage (anc)');
  assert.equal(buildUnitStageFields({ sha: shaB, mergedAtMs: T0 + 60 * MIN, repo: 'main-repo', restarts: crossTag }).stageTimes.live, null, 'tagged other-repo restart cannot prove coverage (pure)');

  // 6. Failed / aborted / deferred restarts must not count as proof or live
  const bad = restartDoneList({
    history: [
      { state: 'aborted', doneAt: iso(T0 + 30 * MIN), result: { ok: false }, tips: [sha0.slice(0, 8)] },
      { state: 'done', doneAt: iso(T0 + 35 * MIN), result: { ok: false }, tips: [sha0.slice(0, 8)] },
      { state: 'done', doneAt: iso(T0 + 40 * MIN), deferred: { reason: 'busy' }, tips: [sha0.slice(0, 8)] },
      { state: 'done', doneAt: iso(T0 + 120 * MIN), result: { ok: true }, tips: [shaB.slice(0, 8)] },
    ],
  });
  const badAnc = buildRestartAncestorMap(bad, parents);
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts: bad, restartAncestors: badAnc }).stageTimes.live, null, 'failed/aborted/deferred restarts do not prove history');
  assert.equal(bad.length, 1, 'only successful non-deferred done restart kept');
});

test('idea-2901 e2e: batch push restart naming only the latest merge sets live on sibling units without extra git calls', () => {
  const h = tmp();
  const dir = path.join(h, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(h, 'restart-request.json'), JSON.stringify({
    version: 1,
    history: [
      { state: 'done', doneAt: iso(T0 + 40 * MIN), tips: [SHA('e').slice(0, 8)] }, // proves history covers unit-q (50m) and unit-p (60m)
      { state: 'done', doneAt: iso(T0 + 120 * MIN), tips: [SHA('a').slice(0, 8)] }, // names unit-p only; unit-q is its ancestor
    ],
  }));
  const batchMerges = [
    { m: 'a', b: 'b', unit: 'unit-p', ms: T0 + 60 * MIN },
    { m: 'f', b: 'e', unit: 'unit-q', ms: T0 + 50 * MIN },
  ];
  let gitCalls = 0;
  const countingGit = (args) => { gitCalls += 1; return gitFor(batchMerges)(args); };
  clearUsageCache();
  const u = getUsage({ home: h, git: countingGit, laneCodes: { usa: 'usage' }, usageReview: { suppressSchedule: true }, now: () => T0 + 5 * 86400_000 });
  const p = u.merged.units.find((x) => x.unit === 'unit-p');
  const q = u.merged.units.find((x) => x.unit === 'unit-q');
  assert.equal(p.stageTimes.live, iso(T0 + 120 * MIN));
  assert.equal(q.stageTimes.live, iso(T0 + 120 * MIN), 'sibling ancestor unit-q marked live by batch restart on unit-p');
  assert.ok(gitCalls <= 10, `expected no per-row git spawns, got ${gitCalls}`);
});

// ---- w34-usage-left residuals: clock skew and restart tips outside the commit walk
test('w34: a restart containing the merge that is stamped a little before it is clamped, not skipped for the next restart', () => {
  const sha0 = '0'.repeat(40), shaA = '1'.repeat(40), shaB = '2'.repeat(40);
  const parents = new Map([[shaB, [shaA]], [shaA, [sha0]], [sha0, []]]);
  const restarts = restartDoneList({ history: [
    { state: 'done', doneAt: iso(T0 + 10 * MIN), tips: [sha0.slice(0, 8)] },
    { state: 'done', doneAt: iso(T0 + 58 * MIN), tips: [shaA.slice(0, 8)] }, // skewed 2 min before the merge stamp
    { state: 'done', doneAt: iso(T0 + 300 * MIN), tips: [shaB.slice(0, 8)] },
  ] });
  const anc = buildRestartAncestorMap(restarts, parents);
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts, restartAncestors: anc }).stageTimes.live, iso(T0 + 60 * MIN), 'clamped to the merge time');
  const far = restartDoneList({ history: [
    { state: 'done', doneAt: iso(T0 + 10 * MIN), tips: [sha0.slice(0, 8)] },
    { state: 'done', doneAt: iso(T0 + 40 * MIN), tips: [shaA.slice(0, 8)] }, // 20 min early is not skew
    { state: 'done', doneAt: iso(T0 + 300 * MIN), tips: [shaB.slice(0, 8)] },
  ] });
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts: far, restartAncestors: buildRestartAncestorMap(far, parents) }).stageTimes.live, iso(T0 + 300 * MIN), 'a real earlier restart stays skipped');
});

test('w34: an earlier restart whose tip is outside the commit walk makes the later restart a guess, so live stays null', () => {
  const sha0 = '0'.repeat(40), shaA = '1'.repeat(40), shaB = '2'.repeat(40), gone = 'f'.repeat(40);
  const parents = new Map([[shaB, [shaA]], [shaA, [sha0]], [sha0, []]]);
  const restarts = restartDoneList({ history: [
    { state: 'done', doneAt: iso(T0 + 10 * MIN), tips: [sha0.slice(0, 8)] },
    { state: 'done', doneAt: iso(T0 + 90 * MIN), tips: [gone.slice(0, 8)] }, // not in the walk
    { state: 'done', doneAt: iso(T0 + 300 * MIN), tips: [shaB.slice(0, 8)] },
  ] });
  const anc = buildRestartAncestorMap(restarts, parents);
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 60 * MIN, restarts, restartAncestors: anc }).stageTimes.live, null);
  // an unresolved restart that finished BEFORE the merge cannot have contained it: no effect
  assert.equal(buildUnitStageFields({ sha: shaA, mergedAtMs: T0 + 100 * MIN, restarts, restartAncestors: anc }).stageTimes.live, iso(T0 + 300 * MIN));
});
