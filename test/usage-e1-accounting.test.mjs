// usa-128 (idea-2893) E1: accepted-unit token accounting fixture. Synthetic temp homes only.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearUsageCache, getUsage } from '../server/providers-catalog.mjs';
import { buildAcceptedUnitAccounting } from '../server/usage-accounting.mjs';
import { bootSizeMetric } from '../server/hooks/agent-duties.ts';

const base = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), '.cache', 'vs-test-tmp', 'usa-128');
fs.mkdirSync(base, { recursive: true });
const tmpDirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(base, 'e1-')); tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); });

const T0 = Date.UTC(2026, 10, 24, 12);
const MIN = 60_000;
const MAIN = '/home/x/projects/EFI';
const MISSING_WT = (n) => path.join(base, 'missing-root', 'worktrees', 'EFI', n); // real path that never exists on disk
const WT = (n) => `/home/x/.vibesquad/worktrees/EFI/${n}`;
const ev = (evs) => evs.map((e, i) => JSON.stringify({ seq: i, ...e }) + '\n').join('');
const L = (sha, parents, ct, subject) => [sha, parents, ct, subject].join('\x1f');
const sec = (ms) => String(Math.round(ms / 1000));
const SHA = (c) => c.repeat(40);
const bash = (ts, command) => ({ ts, type: 'tool', phase: 'call', id: `t${ts}`, name: 'Bash', input: { command } });
// native usage: input = fresh + read + write
const U = (ts, fresh, read, write, out) => ({ ts, type: 'usage', inputTokens: fresh + read + write, cacheReadTokens: read, cacheWriteTokens: write, outputTokens: out });

const withExit = (text) => text + JSON.stringify({ seq: 99, ts: T0 + 5 * MIN, type: 'exit', code: 0 }) + '\n';
const NOW = T0 + 5 * 86400_000;
const run = ({ ts, cwd, profile = 'Implement - Sonnet', provider = 'claude', model = 'claude-sonnet-5-5', lane = 'usage', role = 'worker', labels = {}, input = 'do the thing', usage, tools = [], text }) => ev([
  { ts, type: 'created', provider, model, cwd, meta: { lane, role, profile, labels } },
  { ts: ts + 1000, type: 'input', text: input },
  ...tools.map((c, i) => bash(ts + 1500 + i, c)),
  ...(text ? [{ ts: ts + 2000, type: 'output', text: text + '\n' }] : []),
  ...(usage ? [U(ts + 3000, ...usage)] : []),
  { ts: ts + 4000, type: 'turn_done', costUsd: 1 },
]);
const reviewer = (o) => run({ profile: 'Review - Gemini', provider: 'claude', model: 'claude-opus-5-5', input: 'ROLE: reviewer\nreview it', ...o });
const home = (logs) => {
  const h = tmp();
  const dir = path.join(h, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  for (const [id, text] of Object.entries(logs)) fs.writeFileSync(path.join(dir, `${id}.jsonl`), text);
  return h;
};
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
const usage = (h, merges, now) => { clearUsageCache(); return getUsage({ home: h, git: gitFor(merges), laneCodes: { usa: 'usage' }, usageReview: { suppressSchedule: true }, ...(now ? { now: () => now } : {}) }); };
const pass = (c) => `PASS 0/0/0 ${SHA(c).slice(0, 8)}`;
const fail = (c) => `FAIL 1/0/0 ${SHA(c).slice(0, 8)}`;
const cd = (n) => `cd /home/x/.vibesquad/worktrees/EFI/${n} && git status`;

// unit-a: 2 implementers, FAIL review, separate fix worker, retry, tip-PASS re-review. unit-s/unit-t: shared implementer.
// unit-d: override merge (no verdict on its tip). unit-x: abandoned (never merged).
const logs = {
  'a-impl1': run({ ts: T0, cwd: WT('unit-a'), usage: [100, 400, 50, 10] }),
  'a-impl2': run({ ts: T0 + MIN, cwd: WT('unit-a'), profile: 'Implement - Gemini', provider: 'gemini', model: 'gemini-4-flash', usage: [20, 0, 0, 5] }),
  'a-r1': reviewer({ ts: T0 + 10 * MIN, cwd: WT('unit-a'), usage: [30, 200, 0, 8], text: fail('b') }),
  'a-fix': run({ ts: T0 + 15 * MIN, cwd: WT('unit-a'), usage: [10, 100, 20, 4] }),
  'a-retry': run({ ts: T0 + 16 * MIN, cwd: WT('unit-a'), labels: { respawnOf: 'a-fix' }, usage: [5, 50, 0, 2] }),
  'a-r2': reviewer({ ts: T0 + 30 * MIN, cwd: MAIN, usage: [40, 300, 10, 9], text: pass('b') }),
  // one run implemented unit-s then unit-t (shared): cost sits with its primary unit only
  'shared': run({ ts: T0 + 40 * MIN, cwd: MAIN, input: 'work order: `vs worktree create unit-s`', tools: [...Array(20).fill(cd('unit-s')), ...Array(6).fill(cd('unit-t'))], usage: [60, 0, 0, 6] }),
  's-r': reviewer({ ts: T0 + 50 * MIN, cwd: MAIN, usage: [10, 0, 0, 1], text: `${pass('d')}\n${pass('e')}` }),
  'd-impl': run({ ts: T0 + 70 * MIN, cwd: WT('unit-d'), usage: [7, 0, 0, 3] }), // override merge: no verdict at all
  'x-impl': withExit(run({ ts: T0 + 80 * MIN, cwd: MISSING_WT('unit-x'), usage: [11, 0, 0, 2] })), // exited, worktree gone, never merges = abandoned
  'lead': run({ ts: T0, cwd: MAIN, role: 'lead', profile: 'Lead - Claude', usage: [1000, 0, 0, 100] }),
  'nousage': run({ ts: T0 + 90 * MIN, cwd: WT('unit-d') }), // turn with no native counts = unknown, never estimated
};
const merges = [
  { m: 'f', b: 'e', unit: 'unit-d', ms: T0 + 120 * MIN },
  { m: 'g', b: 'd', unit: 'unit-t', ms: T0 + 110 * MIN },
  { m: 'h', b: 'c', unit: 'unit-s', ms: T0 + 100 * MIN },
  { m: 'a', b: 'b', unit: 'unit-a', ms: T0 + 60 * MIN },
];
// unit-s/unit-t verdicts name d and e; unit-d (override) has no verdict on its tip 'e' -> fix names: s tip = c, t tip = d, d tip = e
logs['s-r'] = reviewer({ ts: T0 + 50 * MIN, cwd: MAIN, usage: [10, 0, 0, 1], text: `${pass('c')}\n${pass('d')}` });

test('usa-128 E1: fixture reconciles; accepted vs override vs abandoned; each usage event once', () => {
  const u = usage(home(logs), merges, NOW);
  const acc = u.acceptedUnitAccounting;
  assert.equal(acc.version, 1);
  const row = (name) => acc.unitRows.find((r) => r.unit === name);
  assert.equal(row('unit-a').status, 'accepted');
  assert.equal(row('unit-s').status, 'accepted');
  assert.equal(row('unit-t').status, 'accepted');
  assert.equal(row('unit-d').status, 'override');
  const a = row('unit-a').roles;
  assert.equal(a.implement.runs, 2);            // two implementers (shares) before the FAIL
  assert.equal(a.fix.runs, 2);                  // separate fix worker + its retry
  assert.equal(a.review.runs, 2);               // FAIL round + tip-PASS re-review (r2 via verdict, not just the latest)
  assert.equal(a.implement.inputTokens, 550 + 20);
  assert.equal(a.fix.inputTokens, 130 + 55);
  assert.equal(a.review.inputTokens, 230 + 350);
  // shared implementer: counted once, with its primary unit, never twice
  const st = row('unit-s').roles.implement.runs + row('unit-t').roles.implement.runs;
  assert.equal(st, 1);
  // L2: the primary unit (first worktree the run touched, unit-s) owns all of its tokens; unit-t holds none
  assert.equal(row('unit-s').roles.implement.runs, 1);
  assert.equal(row('unit-s').roles.implement.inputTokens, 60);
  assert.equal(row('unit-t').roles.implement.runs, 0);
  assert.equal(row('unit-t').roles.implement.inputTokens, 0);
  // M2: one main-checkout reviewer verdicts both tips (unit-s, unit-t): its tokens count once, the other unit is not "missing"
  const rs = row('unit-s'), rt = row('unit-t');
  assert.equal(rs.roles.review.runs + rt.roles.review.runs, 1);
  assert.equal(rs.roles.review.inputTokens + rt.roles.review.inputTokens, 10);
  assert.equal(rs.reviewTokensMissing, false);
  assert.equal(rt.reviewTokensMissing, false);
  assert.equal(rs.reviewShared + rt.reviewShared, 1);
  // abandoned attempt stays in the numerator, outside the denominator
  assert.equal(acc.attempts.buckets.abandoned.roles.implement.runs, 1);
  assert.equal(acc.attempts.buckets.abandoned.roles.implement.inputTokens, 11);
  assert.equal(acc.accepted.units, 3);
  assert.equal(acc.overrides.units, 1);
  const numer = acc.accepted.direct.totalTokens + acc.attempts.buckets.abandoned.direct.totalTokens;
  assert.equal(acc.perAcceptedUnit.directAttemptTokens, Math.round(numer / 3));
  // override tokens reported separately, not in the accepted cohort
  assert.equal(acc.overrides.direct.inputTokens, 7);
  // native split identity where supplied; no-usage run is unknown, not estimated
  assert.equal(acc.reconcile.splitIdentity.ok, true);
  const unknown = acc.overrides.roles.implement.unknownRuns;
  assert.equal(unknown, 1);
  // reconcile: roles + attempts + unattributed == agents == ledger day/pool totals
  assert.equal(acc.reconcile.accountedVsAgents.ok, true);
  assert.equal(acc.reconcile.vsDayTotals.ok, true, JSON.stringify(acc.reconcile.vsDayTotals));
  assert.equal(acc.reconcile.vsPoolTotals.ok, true, JSON.stringify(acc.reconcile.vsPoolTotals));
  assert.equal(acc.reconcile.ok, true);
  // lead tokens stay coordination (unattributed bucket), included in lane-coordinated totals
  assert.equal(acc.unattributed.byKind.lead.inputTokens, 1000);
  assert.ok(acc.laneCoordinated.totalTokens > acc.accepted.direct.totalTokens);
  // legacy fields untouched
  const m = u.merged.units.find((x) => x.unit === 'unit-a');
  assert.equal(typeof m.reviewRounds, 'number');
  assert.equal(m.branchShas, undefined);
  assert.equal(u.totals.inputTokens, acc.totals.inputTokens);
});

test('usa-128 E1: ledger unit rows carry the versioned role breakdown', () => {
  const h = home(logs);
  usage(h, merges, NOW);
  const rows = fs.readFileSync(path.join(h, 'runner', 'usage-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.kind === 'unit');
  const a = rows.find((r) => r.unit === 'unit-a');
  assert.equal(a.acct.v, 1);
  assert.equal(a.acct.status, 'accepted');
  assert.equal(a.acct.roles.review.runs, 2);
});

test('usa-128 E1: pure builder blocks savings claims past the 5% gates; unsupported family is unknown', () => {
  const agents = [
    { agentId: 'i', jobKind: 'implementer', lane: 'l', provider: 'p', model: 'm', turns: 2, inputTokens: 0, outputTokens: 0 }, // no native counts
    { agentId: 'o', jobKind: 'scout', lane: 'l', provider: 'p', model: 'm', turns: 1, inputTokens: 100, outputTokens: 0 },
  ];
  const r = buildAcceptedUnitAccounting({ agents, units: [{ sha: 's', unit: 'u', lane: 'l', tipPass: true }], claims: new Map([['s', [{ agentId: 'i', role: 'implement', basis: 'worktree' }]]]) });
  assert.equal(r.accepted.roles.implement.unknownRuns, 1);
  assert.equal(r.accepted.roles.implement.totalTokens, 0); // not chars/4
  assert.equal(r.coverage.unitsMissingReviewerTokensPct, 100);
  assert.equal(r.coverage.unassignedPct, 100);
  assert.equal(r.coverage.savingsClaimsBlocked, true);
});

test('usa-128 E1: boot-size line carries the spawn key only when given', () => {
  const p = { sys: 1, plugin: 1, artifact: 0, brief: 0, first: 1 };
  assert.ok(!bootSizeMetric('worker', 10, p).includes(' key='));
  assert.ok(bootSizeMetric('worker', 10, { ...p, spawnKey: 'sk-1' }).endsWith(' key=sk-1'));
});

test('usa-128 r2: gated merge without tip PASS = override; non-unit subject = ungated; only abandoned attempts are numerator', () => {
  const ag = (agentId, o = {}) => ({ agentId, jobKind: 'implementer', lane: 'l', provider: 'p', model: 'm', turns: 1, inputTokens: 10, outputTokens: 0, createdAt: 1000, ...o });
  const r = buildAcceptedUnitAccounting({
    agents: [ag('a'), ag('b'), ag('c'), ag('d'), ag('e'), ag('f'), ag('g', { jobKind: 'lead' }), ag('h', { createdAt: 5 * 86400_000, inputTokens: 40 })],
    units: [
      { sha: 'u1', unit: 'unit-1', lane: 'l', tipPass: true, gated: true, mergedAtMs: 2000 },
      { sha: 'u2', unit: 'unit-2', lane: 'l', tipPass: false, gated: true, reason: 'verdict-not-on-tip' },
      { sha: 'u3', unit: 'pr-3', lane: 'l', tipPass: false, gated: false, reason: 'no-verdict' },
    ],
    claims: new Map([['u1', [{ agentId: 'a', role: 'implement', basis: 'worktree' }]], ['u2', [{ agentId: 'b', role: 'implement', basis: 'worktree' }]], ['u3', [{ agentId: 'c', role: 'implement', basis: 'worktree' }]]]),
    attempts: new Map([['d', { role: 'implement', bucket: 'abandoned' }], ['e', { role: 'implement', bucket: 'inFlight' }], ['f', { role: 'implement', bucket: 'plainCommit' }]]),
    windowFromMs: 4 * 86400_000,
  });
  assert.deepEqual([r.accepted.units, r.overrides.units, r.ungated.units], [1, 1, 1]);
  assert.equal(r.overrideReasons['override:verdict-not-on-tip'], 1);
  assert.equal(r.perAcceptedUnit.directAttemptTokens, 20); // accepted 10 + abandoned 10; inFlight/plainCommit stay out
  assert.equal(r.attempts.buckets.inFlight.numerator, false);
  assert.equal(r.coverage.windowed.unassignedTokens, 40); // only the recent unclaimed worker run
  assert.equal(r.coverage.unassignedReasons[0].totalTokens, 40);
  assert.equal(r.coverage.coordinationTokens, 10);
});

test('usa-128 r2: split-inexact tokens are reported, not clamped away', () => {
  const r = buildAcceptedUnitAccounting({ agents: [
    { agentId: 'x', jobKind: 'scout', lane: 'l', turns: 1, inputTokens: 100, outputTokens: 0, freshInputTokens: 60, cacheReadTokens: 30, cacheWriteTokens: 10 },
    { agentId: 'y', jobKind: 'scout', lane: 'l', turns: 1, inputTokens: 50, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 80, cacheWriteTokens: 0, splitInexactInputTokens: 50, splitInexactSplitSum: 80 },
  ] });
  const si = r.reconcile.splitIdentity;
  assert.equal(si.ok, true);
  assert.equal(si.splitInexactInputTokens, 50);
  assert.equal(si.splitInexactPct, 33.33);
});

// usa-128 r3: real on-disk worktree dirs (liveWorktree uses existsSync) and the lane-proximity guard.
const realWt = (h, n) => { const d = path.join(h, 'worktrees', 'EFI', n); fs.mkdirSync(d, { recursive: true }); return d; };

test('usa-128 r3 H1: exited unmerged run in a lingering real worktree is abandoned once stale; recent stays inFlight', () => {
  const h = tmp();
  const wt = realWt(h, 'unit-live');
  const dir = path.join(h, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'old-exited.jsonl'), withExit(run({ ts: T0 + 20 * MIN, cwd: wt, usage: [9, 0, 0, 1] })));
  const m = [{ m: 'a', b: 'b', unit: 'unit-z', ms: T0 }]; // oldest merge precedes the run, so it is not outsideWindow
  const stale = usage(h, m, T0 + 10 * 86400_000).acceptedUnitAccounting.attempts.buckets;
  assert.equal(stale.abandoned.roles.implement.runs, 1);
  assert.ok(!stale.inFlight || !stale.inFlight.roles?.implement?.runs);
  const fresh = usage(h, m, T0 + 21 * MIN + 3600_000).acceptedUnitAccounting.attempts.buckets;
  assert.equal(fresh.inFlight.roles.implement.runs, 1);
  assert.ok(!fresh.abandoned || !fresh.abandoned.roles?.implement?.runs);
});

test('usa-128 r3 M1/M2: main-checkout worker is never credited by lane proximity without squad evidence; ambiguity stays unassigned', () => {
  const h = home({
    // squad-less main-checkout implementer finishing right before the lane's merge: old rule credited it to unit-p
    'p-impl': run({ ts: T0, cwd: MAIN, usage: [50, 0, 0, 5] }),
    // tagged team but two merges in its 12h window (lane-steal risk): unassigned
    'q-impl': run({ ts: T0 + 3 * 3600_000, cwd: MAIN, labels: { team: 'sq' }, usage: [70, 0, 0, 7] }),
  });
  const m = [
    { m: 'e', b: 'f', unit: 'unit-q2', ms: T0 + 5 * 3600_000 },
    { m: 'c', b: 'd', unit: 'unit-q1', ms: T0 + 4 * 3600_000 },
    { m: 'a', b: 'b', unit: 'unit-p', ms: T0 + 60 * MIN },
  ];
  const acc = usage(h, m, T0 + 86400_000).acceptedUnitAccounting;
  for (const r of acc.unitRows) assert.ok(!r.claimBasis['lane-proximity'], `${r.unit} must not carry a proximity claim`);
  for (const n of ['unit-q1', 'unit-q2']) assert.equal(acc.unitRows.find((r) => r.unit === n).roles.implement?.runs ?? 0, 0); // two merges in window: no steal
  assert.equal(acc.reconcile.ok, true);
  assert.ok(acc.coverage.windowed.unassignedTokens >= 77);
});

// usa-128 r4 M1: units carry a squad (home/teams.json -> primary repo), so the lane-proximity claim path really runs.
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const squadHome = (logs) => { const h = home(logs); fs.writeFileSync(path.join(h, 'teams.json'), JSON.stringify({ teams: [{ id: 'sq', lanes: [{ id: 'usage', paths: [REPO_ROOT] }] }] })); return h; };

test('usa-128 r4 M1: same squad + exactly one merge in 12h = lane-proximity claim; two merges = unassigned', () => {
  // a reviewer: implementers also get the (stronger) lane attribution claim, which would pre-empt the proximity path
  const logsQ = { 'q-impl': run({ ts: T0 + 30 * MIN, cwd: MAIN, labels: { team: 'sq' }, usage: [5, 0, 0, 1] }), 'q-rev': reviewer({ ts: T0, cwd: MAIN, labels: { team: 'sq' }, usage: [70, 0, 0, 7] }) };
  const one = usage(squadHome(logsQ), [{ m: 'a', b: 'b', unit: 'unit-p', ms: T0 + 60 * MIN }], T0 + 86400_000).acceptedUnitAccounting;
  const p = one.unitRows.find((r) => r.unit === 'unit-p');
  assert.equal(p.squad, 'sq');
  assert.equal(p.claimBasis['lane-proximity'], 1);
  assert.equal(p.roles.review.inputTokens, 70);
  const two = usage(squadHome(logsQ), [
    { m: 'c', b: 'd', unit: 'unit-p2', ms: T0 + 120 * MIN },
    { m: 'a', b: 'b', unit: 'unit-p', ms: T0 + 60 * MIN },
  ], T0 + 86400_000).acceptedUnitAccounting;
  for (const r of two.unitRows) assert.ok(!r.claimBasis['lane-proximity'], `${r.unit} must not claim when two merges are in the window`);
  assert.ok(two.coverage.windowed.unassignedTokens >= 77);
  // other squad's worker never crosses over
  const other = usage(squadHome({ 'o-rev': reviewer({ ts: T0, cwd: MAIN, labels: { team: 'zz' }, usage: [70, 0, 0, 7] }) }), [{ m: 'a', b: 'b', unit: 'unit-p', ms: T0 + 60 * MIN }], T0 + 86400_000).acceptedUnitAccounting;
  assert.ok(!other.unitRows.find((r) => r.unit === 'unit-p').claimBasis['lane-proximity']);
});

test('idea-2899: ledger acct snapshot persists reviewShared without double counting and folded units expose it', () => {
  const h = home(logs);
  usage(h, merges, NOW);
  const ledgerFile = path.join(h, 'runner', 'usage-ledger.jsonl');
  const rows = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.kind === 'unit');
  const ls = rows.find((r) => r.unit === 'unit-s');
  const lt = rows.find((r) => r.unit === 'unit-t');
  assert.equal(ls.acct.reviewShared + lt.acct.reviewShared, 1, 'reviewShared persisted across shared pair');
  assert.equal(ls.acct.roles.review.runs + lt.acct.roles.review.runs, 1, 'review run still counted once (no double count)');
  assert.equal(ls.acct.roles.review.inputTokens + lt.acct.roles.review.inputTokens, 10, 'review tokens still counted once');

  // Legacy ledger row without reviewShared still loads and folds cleanly.
  const legacySha = '9'.repeat(40);
  fs.appendFileSync(ledgerFile, JSON.stringify({
    kind: 'unit', unit: 'unit-legacy', sha: legacySha, ts: new Date(T0).toISOString(),
    acct: { v: 1, status: 'accepted', roles: { implement: { runs: 1, turns: 1, inputTokens: 10, outputTokens: 2, freshInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, unknownRuns: 0 }, fix: { runs: 0, turns: 0, inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, unknownRuns: 0 }, review: { runs: 0, turns: 0, inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, unknownRuns: 0 }, digest: { runs: 0, turns: 0, inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, unknownRuns: 0 } } },
  }) + '\n');

  // Fold archived units when git only returns a newer merge.
  const folded = usage(h, [{ m: 'f', b: 'e', unit: 'unit-newer', ms: T0 + 2 * 86400_000 }], NOW + 3 * 86400_000);
  const fsRow = folded.merged.units.find((x) => x.unit === 'unit-s');
  const ftRow = folded.merged.units.find((x) => x.unit === 'unit-t');
  assert.equal(fsRow.fromLedger, true);
  assert.equal(fsRow.acct.reviewShared + ftRow.acct.reviewShared, 1, 'folded units expose shared reviewer coverage');
  assert.equal(fsRow.acct.roles.review.runs + ftRow.acct.roles.review.runs, 1, 'folded review run not double counted');
  const leg = folded.merged.units.find((x) => x.unit === 'unit-legacy');
  assert.equal(leg.fromLedger, true);
  assert.equal(leg.acct.reviewShared, undefined, 'legacy row without reviewShared loads intact');
});
