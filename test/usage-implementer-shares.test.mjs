// usa-68 (idea-678): multi-implementer shares for one worktree. Harness copied from usa-60: per-unit review outcomes (reviewVerdicts / firstReviewVerdict /
// reviewSource) from the idea-883 sources (attested Squad-log done.verdict, reviewer runner record), fix rounds + fix profiles,
// byProfile fixRounds / fixPassRate, and "no verdict anywhere" = unknown (never first-try PASS). Synthetic temp homes only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearUsageCache, getUsage } from '../server/providers-catalog.mjs';

const tmpDirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-usa68-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); });

const T0 = Date.UTC(2026, 10, 24, 12);
const MIN = 60_000;
const MAIN = '/home/x/projects/EFI';
const WT = (n) => `/home/x/.vibesquad/worktrees/EFI/${n}`;
const ev = (evs) => evs.map((e, i) => JSON.stringify({ seq: i, ...e }) + '\n').join('');
const L = (sha, parents, ct, subject) => [sha, parents, ct, subject].join('\x1f');
const sec = (ms) => String(Math.round(ms / 1000));
const SHA = (c) => c.repeat(40);

/** A worker run (implementer / fixer): created in its unit worktree, one costed turn. */
const worker = ({ ts, cwd, profile = 'Implement - Sonnet', labels = {}, cost = 1, provider = 'claude', model = 'claude-sonnet-5-5' }) => ev([
  { ts, type: 'created', provider, model, cwd, meta: { lane: 'usage', role: 'worker', profile, labels } },
  { ts: ts + 1000, type: 'input', text: 'do the thing' },
  { ts: ts + 5000, type: 'turn_done', costUsd: cost, usage: { inputTokens: 100, outputTokens: 10 } },
]);
/** A reviewer run: its last message carries verdict lines (one per entry). */
const reviewer = ({ ts, lines, cwd = MAIN }) => ev([
  { ts, type: 'created', provider: 'gemini', model: 'gemini-4-flash', cwd, meta: { lane: 'usage', role: 'worker', profile: 'Review - Gemini' } },
  { ts: ts + 1000, type: 'input', text: 'ROLE: reviewer\nreview it' },
  { ts: ts + 2000, type: 'output', text: lines.join('\n') + '\n' },
  { ts: ts + 3000, type: 'turn_done', costUsd: 0.1, usage: { inputTokens: 50, outputTokens: 5 } },
]);
function home(logs, teamLog = []) {
  const h = tmp();
  const dir = path.join(h, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  for (const [id, text] of Object.entries(logs)) fs.writeFileSync(path.join(dir, `${id}.jsonl`), text);
  if (teamLog.length) {
    fs.mkdirSync(path.join(h, 'teams', 'efi'), { recursive: true });
    fs.writeFileSync(path.join(h, 'teams', 'efi', 'log.jsonl'), teamLog.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  return h;
}
/** merges: [{ m: merge sha char, b: branch commit sha char, unit, ms, subject? }], newest first. Branch commit subject carries no `review rN`. */
const gitFor = (merges) => (args) => {
  if (args[0] === 'rev-parse') return `${SHA(merges[0].m)}\n`;
  if (args[0] === 'log') {
    if (args.includes('--numstat')) return '';
    const lines = [];
    merges.forEach((x, i) => {
      const parent = merges[i + 1] ? SHA(merges[i + 1].m) : 'root';
      lines.push(L(SHA(x.m), `${parent} ${SHA(x.b)}`, sec(x.ms), x.subject ?? `Merge branch '${x.unit}' (@usa)`), L(SHA(x.b), parent, sec(x.ms - 1000), x.bsubject ?? 'feat (@usa)'));
    });
    lines.push(L('root', '', '0', 'init'));
    return lines.join('\n');
  }
  return '';
};
const usage = (h, merges) => { clearUsageCache(); return getUsage({ home: h, git: gitFor(merges), laneCodes: { usa: 'usage' }, usageReview: { suppressSchedule: true } }); };
const unitsOf = (u) => Object.fromEntries(u.merged.units.map((m) => [m.unit, m]));


const impls = (u) => u.byProfile.filter((p) => p.jobKind === 'implementer');
const sumUnits = (u) => impls(u).reduce((n, p) => n + p.mergedUnits, 0);
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test('usa-68: two profiles $3/$1 in one worktree -> earliest implementer, shares 0.75/0.25, byProfile units sum to 1, attributed', () => {
  const h = home({
    'rn-a': worker({ ts: T0, cwd: WT('unit-efi-1'), profile: 'Implement - Sonnet', cost: 3 }),
    'rn-b': worker({ ts: T0 + 5 * MIN, cwd: WT('unit-efi-1'), profile: 'Implement - Gemini', cost: 1, provider: 'gemini', model: 'gemini-4-pro' }),
  });
  const u = usage(h, [{ m: 'a', b: 'b', unit: 'unit-efi-1', ms: T0 + 60 * MIN }]);
  const m = unitsOf(u)['unit-efi-1'];
  assert.equal(m.implementerAgentId, 'rn-a');
  assert.equal(m.attributionMiss, null);
  assert.deepEqual(m.implementerShares.map((s) => [s.agentId, s.profile, s.costUsd, s.share]), [['rn-a', 'Implement - Sonnet', 3, 0.75], ['rn-b', 'Implement - Gemini', 1, 0.25]]);
  close(m.costUsd, 4);
  close(sumUnits(u), 1);
  const by = Object.fromEntries(impls(u).map((p) => [p.provider, p]));
  close(by.claude.mergedUnits, 0.75);
  close(by.gemini.mergedUnits, 0.25);
  assert.equal(by.claude.firstTryKnown, 0, 'no review outcome known: not a first-try PASS');
});

test('usa-68: all $0 -> equal split', () => {
  const h = home({
    'rn-a': worker({ ts: T0, cwd: WT('unit-efi-2'), profile: 'Implement - Sonnet', cost: 0 }),
    'rn-b': worker({ ts: T0 + 5 * MIN, cwd: WT('unit-efi-2'), profile: 'Implement - Gemini', cost: 0, provider: 'gemini', model: 'gemini-4-pro' }),
  });
  const u = usage(h, [{ m: 'a', b: 'b', unit: 'unit-efi-2', ms: T0 + 60 * MIN }]);
  const m = unitsOf(u)['unit-efi-2'];
  assert.deepEqual(m.implementerShares.map((s) => s.share), [0.5, 0.5]);
  close(sumUnits(u), 1);
});

test('usa-68: a spawn after the first FAIL is a fix round, not a share', () => {
  const h = home({
    'rn-a': worker({ ts: T0, cwd: WT('unit-efi-3'), profile: 'Implement - Sonnet', cost: 3 }),
    'rn-b': worker({ ts: T0 + 5 * MIN, cwd: WT('unit-efi-3'), profile: 'Implement - Gemini', cost: 1, provider: 'gemini', model: 'gemini-4-pro' }),
    'rn-r1': reviewer({ ts: T0 + 10 * MIN, lines: [`FAIL 1/0/0 ${SHA('b').slice(0, 8)}`] }),
    'rn-fix': worker({ ts: T0 + 15 * MIN, cwd: WT('unit-efi-3'), profile: 'Mechanical - DSF', cost: 4 }),
    'rn-r2': reviewer({ ts: T0 + 30 * MIN, lines: [`PASS 0/0/0 ${SHA('b').slice(0, 8)}`] }),
  });
  const u = usage(h, [{ m: 'a', b: 'b', unit: 'unit-efi-3', ms: T0 + 60 * MIN }]);
  const m = unitsOf(u)['unit-efi-3'];
  assert.deepEqual(m.implementerShares.map((s) => s.agentId), ['rn-a', 'rn-b']);
  assert.deepEqual(m.implementerShares.map((s) => s.share), [0.75, 0.25]);
  assert.equal(m.fixRounds, 1);
  assert.equal(m.fixSpawns[0].agentId, 'rn-fix');
  close(sumUnits(u), 1);
});

test('usa-68: a single implementer is unchanged (no shares)', () => {
  const h = home({ 'rn-a': worker({ ts: T0, cwd: WT('unit-efi-4'), cost: 2 }) });
  const u = usage(h, [{ m: 'a', b: 'b', unit: 'unit-efi-4', ms: T0 + 60 * MIN }]);
  const m = unitsOf(u)['unit-efi-4'];
  assert.equal(m.implementerAgentId, 'rn-a');
  assert.equal(m.implementerShares, undefined);
  close(m.costUsd, 2);
  close(sumUnits(u), 1);
});

// ---- usa-68 fix round: buildFloor, per-model/workflow/provider weighting, ledger round-trip
import { buildQualityByModel } from '../src/usageHelpers.ts';

const twoProfileHome = (unit) => home({
  'rn-a': worker({ ts: T0, cwd: WT(unit), profile: 'Implement - Sonnet', cost: 3 }),
  'rn-b': worker({ ts: T0 + 5 * MIN, cwd: WT(unit), profile: 'Implement - Gemini', cost: 1, provider: 'gemini', model: 'gemini-4-pro' }),
});

test('usa-68: buildFloor does not double count non-earliest share runs (rework unit: clean/rework/abandoned match one $4 implementer)', () => {
  const merge = (unit) => [{ m: 'a', b: 'b', unit, ms: T0 + 60 * MIN, bsubject: 'feat review r2 (@usa)' }];
  const split = usage(twoProfileHome('unit-efi-f1'), merge('unit-efi-f1'));
  const single = usage(home({ 'rn-s': worker({ ts: T0, cwd: WT('unit-efi-f2'), cost: 4 }) }), merge('unit-efi-f2'));
  assert.ok(unitsOf(split)['unit-efi-f1'].reviewRounds >= 2, 'fixture is a rework unit');
  close(split.floor.loopAndAbandonedCostUsd, 0);
  const R = unitsOf(split)['unit-efi-f1'].reviewRounds;
  close(split.floor.reworkCostUsd, (4 * (R - 1)) / R); // usa-79: only the extra-round share of the one $4 implementer
  close(split.floor.reworkCostUsd, single.floor.reworkCostUsd);
  close(split.floor.loopAndAbandonedCostUsd, single.floor.loopAndAbandonedCostUsd);
  close(split.floor.cleanCostUsd, single.floor.cleanCostUsd);
});

test('usa-68: per-model / workflow / provider-family units match byProfile fractional totals; each model bills its own spend', () => {
  const u = usage(twoProfileHome('unit-efi-w1'), [{ m: 'a', b: 'b', unit: 'unit-efi-w1', ms: T0 + 60 * MIN }]);
  const q = Object.fromEntries(buildQualityByModel(u.merged.units).map((r) => [r.model, r]));
  close(q['claude-sonnet-5-5'].units, 0.75);
  close(q['gemini-4-pro'].units, 0.25);
  close(q['claude-sonnet-5-5'].costUsd, 3);
  close(q['gemini-4-pro'].costUsd, 1);
  const byProf = Object.fromEntries(impls(u).map((p) => [p.model, p.mergedUnits]));
  for (const [model, units] of Object.entries(byProf)) close(q[model].units, units);
  close(u.byWorkflow.reduce((n, w) => n + w.units, 0), 1);
  close(u.byWorkflow.reduce((n, w) => n + w.costUsd, 0), 4);
  const modes = u.byWorkflow.filter((w) => w.units > 0);
  assert.equal(modes.length, 2, 'each share lands in its own workflow arm');
  const prov = Object.fromEntries(u.byProvider.map((p) => [p.provider, p.byFamily.reduce((n, f) => n + f.units, 0)]));
  close(prov.claude, 0.75);
  close(prov.gemini, 0.25);
  // L1: no float noise in fractional rollups
  for (const p of impls(u)) for (const f of p.byFamily) assert.equal(f.units, Math.round(f.units * 1e6) / 1e6);
});

test('usa-68: buildQualityByModel bills a cross-model unit per share (Opus $1.69 + Sonnet $50.53), whole units unchanged', () => {
  const rows = buildQualityByModel([
    { implementerModel: 'claude-opus-5-5', costUsd: 52.215, reviewSource: 'x', firstReviewVerdict: 'PASS', reviewRounds: 1,
      implementerShares: [{ model: 'claude-opus-5-5', costUsd: 1.687, share: 1.687 / 52.215 }, { model: 'claude-sonnet-5-5', costUsd: 50.528, share: 50.528 / 52.215 }] },
    { implementerModel: 'claude-opus-5-5', costUsd: 2, reviewRounds: 1 },
  ]);
  const q = Object.fromEntries(rows.map((r) => [r.model, r]));
  close(q['claude-opus-5-5'].costUsd, 3.687);
  close(q['claude-sonnet-5-5'].costUsd, 50.528);
  close(q['claude-opus-5-5'].units + q['claude-sonnet-5-5'].units, 2);
});

test('usa-68: ledger snapshot carries implementerShares and folds back; old rows fold without it', () => {
  const h = twoProfileHome('unit-efi-l1');
  usage(h, [{ m: 'a', b: 'b', unit: 'unit-efi-l1', ms: T0 + 60 * MIN }]);
  const file = path.join(h, 'runner', 'usage-ledger.jsonl');
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const rec = rows.find((r) => r.kind === 'unit' && r.unit === 'unit-efi-l1');
  assert.equal(rec.implementerShares.length, 2);
  assert.equal(rec.implementerShares[1].model, 'gemini-4-pro');
  // old row (no shares) + the shares row, folded because the raw git log no longer lists them
  const oldRow = { kind: 'unit', sha: 'oldsha', unit: 'unit-old', ts: new Date(T0 - 9e6).toISOString(), lane: 'usage', reviewRounds: 1, costUsd: 2, implementerProfile: 'Implement - Sonnet', implementerProvider: 'claude', implementerModel: 'claude-sonnet-5-5' };
  fs.appendFileSync(file, JSON.stringify(oldRow) + '\n');
  const h2 = home({ 'rn-z': worker({ ts: T0, cwd: WT('unit-efi-l2'), cost: 1 }) });
  fs.mkdirSync(path.join(h2, 'runner'), { recursive: true });
  fs.copyFileSync(file, path.join(h2, 'runner', 'usage-ledger.jsonl'));
  const u = usage(h2, [{ m: 'c', b: 'd', unit: 'unit-efi-l2', ms: T0 + 60 * MIN }]);
  const folded = Object.fromEntries(u.merged.units.filter((m) => m.fromLedger).map((m) => [m.unit, m]));
  assert.equal(folded['unit-efi-l1'].implementerShares.length, 2);
  assert.equal(folded['unit-old'].implementerShares, undefined);
  const q = Object.fromEntries(buildQualityByModel(u.merged.units).map((r) => [r.model, r]));
  close(q['gemini-4-pro'].costUsd, 1);
});

// ---- usa-79 fix round r1: Clean-Run Floor overhead booking guards (fix spawns, loop-vs-rework cap, coordinator first turn, predecessor catch-up)
/** n costed turns at $perTurn each (costUsd is cumulative), created in a unit worktree. */
const manyTurns = ({ ts, cwd, profile = 'Implement - Sonnet', turns, perTurn, provider = 'claude', model = 'claude-sonnet-5-5' }) => ev([
  { ts, type: 'created', provider, model, cwd, meta: { lane: 'usage', role: 'worker', profile } },
  { ts: ts + 1000, type: 'input', text: 'do the thing' },
  ...Array.from({ length: turns }, (_, i) => ({ ts: ts + 5000 + i, type: 'turn_done', costUsd: perTurn * (i + 1), usage: { inputTokens: 1, outputTokens: 1 } })),
]);
const coord = ({ ts, role = 'lead', labels = {}, costs }) => ev([
  { ts, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', meta: { lane: 'usage', role, labels } },
  ...costs.map((c, i) => ({ ts: ts + 1000 + i, type: 'turn_done', costUsd: c })), // cumulative
]);
const sumBuckets = (f) => f.cleanCostUsd + f.reworkCostUsd + f.loopAndAbandonedCostUsd + f.fixAfterMergeCostUsd + f.restartOverheadCostUsd;

test('usa-79 r1 M1: rework unit with a post-FAIL fix spawn books rework = fix run cost + reviewer x (R-1)/R; the fix run is not also abandoned', () => {
  const h = home({
    'rn-a': worker({ ts: T0, cwd: WT('unit-fx-1'), cost: 4 }),
    'rn-r1': reviewer({ ts: T0 + 10 * MIN, lines: [`FAIL 1/0/0 ${SHA('b').slice(0, 8)}`] }),
    'rn-fix': worker({ ts: T0 + 15 * MIN, cwd: WT('unit-fx-1'), profile: 'Mechanical - DSF', cost: 1 }),
    'rn-r2': reviewer({ ts: T0 + 30 * MIN, cwd: WT('unit-fx-1'), lines: [`PASS 0/0/0 ${SHA('b').slice(0, 8)}`] }),
  });
  const u = usage(h, [{ m: 'a', b: 'b', unit: 'unit-fx-1', ms: T0 + 60 * MIN, bsubject: 'feat review r2 (@usa)' }]);
  const m = unitsOf(u)['unit-fx-1'];
  assert.equal(m.reviewRounds, 2);
  assert.deepEqual(m.fixSpawns.map((f) => f.agentId), ['rn-fix']);
  assert.ok(m.reviewerAgentId, 'reviewer attributed');
  const revCost = 0.1; // reviewer() fixture turn cost
  close(u.floor.reworkCostUsd, 1 + revCost * 0.5); // measured fix run ($1), NOT the $4 x 1/2 approximation
  close(u.floor.loopAndAbandonedCostUsd, 0); // the fix run is booked as rework only
  close(sumBuckets(u.floor), u.totals.costUsd);
});

test('usa-79 r1 L2: one fix agent listed in two units fixSpawns books once', () => {
  // unit `fx-2` owns the worktree; unit `unit-fx-2` has none, so it aliases to the same worktree's runs (usa-55): the fix run is a candidate of both
  const h = home({
    'rn-a': worker({ ts: T0, cwd: WT('fx-2'), cost: 4 }),
    'rn-r1': reviewer({ ts: T0 + 10 * MIN, lines: [`FAIL 1/0/0 ${SHA('b').slice(0, 8)}`, `FAIL 1/0/0 ${SHA('d').slice(0, 8)}`] }),
    'rn-fix': worker({ ts: T0 + 15 * MIN, cwd: WT('fx-2'), profile: 'Mechanical - DSF', cost: 2 }),
  });
  const u = usage(h, [
    { m: 'a', b: 'b', unit: 'fx-2', ms: T0 + 60 * MIN, bsubject: 'feat review r2 (@usa)' },
    { m: 'c', b: 'd', unit: 'unit-fx-2', ms: T0 + 61 * MIN, bsubject: 'feat review r2 (@usa)' },
  ]);
  const us = unitsOf(u);
  for (const k of ['fx-2', 'unit-fx-2']) assert.deepEqual((us[k].fixSpawns ?? []).map((f) => f.agentId), ['rn-fix'], `${k} lists the shared fix agent`);
  assert.equal(us['fx-2'].reviewRounds, 2);
  assert.equal(us['unit-fx-2'].reviewRounds, 2);
  close(u.floor.reworkCostUsd, 2); // the $2 fix run books once, not 2 x $2 (reviewer cost excluded: not attributed to either unit)
  close(u.floor.loopAndAbandonedCostUsd, 0);
  close(sumBuckets(u.floor), u.totals.costUsd);
});

test('usa-79 r1 M2: merged loop implementer on a rework unit: loop overhead is capped by what rework already booked (no double count)', () => {
  // 80 turns x $1 = $80, R=3: rework impl = 80 x 2/3 = 53.33; loop would be 40 (turns past 40) but capped at 80 - 53.33 = 26.67
  const h = home({ 'rn-l': manyTurns({ ts: T0, cwd: WT('unit-lp-1'), turns: 80, perTurn: 1 }) });
  const u = usage(h, [{ m: 'a', b: 'b', unit: 'unit-lp-1', ms: T0 + 60 * MIN, bsubject: 'feat review r3 (@usa)' }]);
  assert.equal(unitsOf(u)['unit-lp-1'].reviewRounds, 3);
  close(u.floor.reworkCostUsd, 80 * (2 / 3));
  close(u.floor.loopAndAbandonedCostUsd, 80 / 3);
  close(u.floor.reworkCostUsd + u.floor.loopAndAbandonedCostUsd, 80); // never more than the run's own spend
});

test('usa-79 r1 L2: a non-primary loop share run is capped by its own rework slice', () => {
  // rn-a $80 (1 turn, earliest) + rn-b $80 (80 turns, share 0.5); R=3 => unit $160, rework impl = 106.67, rn-b slice = 53.33
  const h = home({
    'rn-a': manyTurns({ ts: T0, cwd: WT('unit-lp-2'), turns: 1, perTurn: 80 }),
    'rn-b': manyTurns({ ts: T0 + 5 * MIN, cwd: WT('unit-lp-2'), turns: 80, perTurn: 1, profile: 'Implement - Gemini', provider: 'gemini', model: 'gemini-4-pro' }),
  });
  const u = usage(h, [{ m: 'a', b: 'b', unit: 'unit-lp-2', ms: T0 + 60 * MIN, bsubject: 'feat review r3 (@usa)' }]);
  const m = unitsOf(u)['unit-lp-2'];
  assert.deepEqual(m.implementerShares.map((s) => s.share), [0.5, 0.5]);
  close(u.floor.reworkCostUsd, 160 * (2 / 3));
  close(u.floor.loopAndAbandonedCostUsd, 80 - (160 * (2 / 3)) / 2); // min(40, 80 - 53.33)
});

test('usa-79 r1 L1: an extra non-handoff coordinator books its first turn as restart overhead; the first one is clean', () => {
  const h = home({
    'rn-l1': coord({ ts: T0, costs: [2] }),
    'rn-l2': coord({ ts: T0 + MIN, costs: [2, 3] }),
  });
  const u = usage(h, []);
  close(u.floor.restartOverheadCostUsd, 2); // one extra lead: its first turn ($2) only
  close(sumBuckets(u.floor), u.totals.costUsd);
});

test('usa-79 r1 L1: a handed-off predecessor lingering turns book as restart overhead (catchupCostUsd)', () => {
  const h = home({ 'rn-p': coord({ ts: T0, labels: { 'handoff-successor': 'rn-s' }, costs: [1, 2, 3] }) });
  const u = usage(h, []);
  close(u.floor.restartOverheadCostUsd, 3); // all 3 turns are post-handoff predecessor turns
  close(sumBuckets(u.floor), u.totals.costUsd);
});

// ---- usa-95 #3 (usa-79 spot-check): a post-merge fix books its whole cost as fix-after-merge waste, whatever its review rounds
test('usa-95 #3: a fixAfterMerge unit with R=2 books its whole implementer cost as fixAfterMerge (not only the extra-round share)', () => {
  const h = home({
    'rn-a': worker({ ts: T0, cwd: WT('unit-fm-0'), cost: 2 }),
    'rn-f': worker({ ts: T0 + 70 * MIN, cwd: WT('fix-fm-1'), cost: 10 }),
  });
  const u = usage(h, [
    { m: 'c', b: 'd', unit: 'fix-fm-1', ms: T0 + 120 * MIN, bsubject: 'fix review r2 (@usa)' },
    { m: 'a', b: 'b', unit: 'unit-fm-0', ms: T0 + 60 * MIN },
  ]);
  const m = unitsOf(u)['fix-fm-1'];
  assert.equal(m.fixAfterMerge, true, 'fixture is a post-merge fix');
  assert.equal(m.reviewRounds, 2);
  close(u.floor.fixAfterMergeCostUsd, 10);
  close(u.floor.reworkCostUsd, 0);
  close(sumBuckets(u.floor), u.totals.costUsd);
});

test('usa-95 #3: a fixAfterMerge unit at R=1 still books its whole cost (unchanged)', () => {
  const h = home({
    'rn-a': worker({ ts: T0, cwd: WT('unit-fm-2'), cost: 2 }),
    'rn-f': worker({ ts: T0 + 70 * MIN, cwd: WT('fix-fm-3'), cost: 10 }),
  });
  const u = usage(h, [
    { m: 'c', b: 'd', unit: 'fix-fm-3', ms: T0 + 120 * MIN, bsubject: 'fix (@usa)' },
    { m: 'a', b: 'b', unit: 'unit-fm-2', ms: T0 + 60 * MIN },
  ]);
  assert.equal(unitsOf(u)['fix-fm-3'].fixAfterMerge, true);
  close(u.floor.fixAfterMergeCostUsd, 10);
  close(u.floor.reworkCostUsd, 0);
});
