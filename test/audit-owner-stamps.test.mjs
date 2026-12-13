import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, isOwnerInput, wordCount } from '../scripts/audit-owner-stamps.mjs';

const cases = {
  'rubber stamp': ['send it', 'Send', 'yeah send it', 'yup send it!', 'go for a send', 'do it', 'yes', 'ok'],
  'real pick': ['a', 'B', '2', 'go for b', 'option c', '3'],
  'reply ok': ['reply ok', 'Reply OK.'],
  other: ['what is the status', 'fix the sidebar', 'not yet'],
};
for (const [bucket, phrases] of Object.entries(cases)) {
  test(`classify ${bucket}`, () => {
    for (const p of phrases) assert.equal(classify(p), bucket, p);
  });
}
test('owner input filter and word count', () => {
  assert.equal(isOwnerInput('From x: hi'), false);
  assert.equal(isOwnerInput('You are Foo'), false);
  assert.equal(isOwnerInput('x'.repeat(401)), false);
  assert.equal(isOwnerInput('send it'), true);
  assert.equal(wordCount(' a  b c '), 3);
});

import { isSystemNotice, isDecisionApproval, isAgentReport, relayBucket, handoffBucket, fixerBucket, unitOf, isReviewer } from '../scripts/audit-owner-stamps.mjs';

test('system notices and forwarded reports are not relays', () => {
  for (const t of ['New team log event in vibesquad: x', 'Idea sent over from Perfection: x', 'Report to ★ Art5 (rn-0ac9049c7e0d).']) {
    assert.equal(isSystemNotice(t), true, t);
    assert.equal(isAgentReport(t), false, t);
  }
  assert.equal(isAgentReport('Bug2: PLAN_PIN_BRIEF_HOME PASS. B1+B2 116d2dc, merged'), true);
  assert.equal(isAgentReport('@usa B7 merged 26e9280 (Review-Gemini PASS)'), true);
  assert.equal(isAgentReport('i think the faces are meh, send it'), false);
  assert.equal(isDecisionApproval('Approved: Push 65b41bb6 and fold into the main branch. Go ahead.'), true);
  assert.equal(isAgentReport('Approved: Push 65b41bb6 and fold into the main branch. Go ahead.'), false);
});

const run = (o) => ({ outputs: 0, maxCtx: 0, inputs: [], labels: {}, cwd: '', ts: 1, ...o });

test('relayBucket separates owner-marked from unmarked and drops system notices', () => {
  const runs = [run({ id: 'b', role: 'brainstorm', inputs: [
    { ts: 1, text: 'UI3 lead: M3 PASS d6f3975', owner: true },
    { ts: 2, text: 'UI3 lead: M3 PASS d6f3975' },
    { ts: 3, text: 'Report to ★ Art5 (rn-0ac9049c7e0d).', owner: true },
    { ts: 4, text: 'From x: hi' },
  ] })];
  const r = relayBucket(runs);
  assert.deepEqual([r.strict, r.unmarkedUpperBound, r.systemOrForwardedExcluded], [1, 1, 1]);
});

test('relayBucket excludes decision-card approvals but keeps real pasted reports strict (@per idea-1174)', () => {
  const approval = 'Approved: Push 65b41bb6 and fold into the main branch. Go ahead.';
  const report = 'Bug2: PLAN_PIN_BRIEF_HOME PASS. B1+B2 116d2dc, merged';
  const runs = [run({ id: 'b', role: 'brainstorm', inputs: [
    { ts: 1, text: approval, owner: true },
    { ts: 2, text: report, owner: true },
  ] })];
  const r = relayBucket(runs);
  assert.equal(r.strict, 1);
  assert.equal(r.systemOrForwardedExcluded, 1);
  assert.deepEqual(r.strictExamples, [report.slice(0, 40)]);
  assert.equal(isDecisionApproval(approval), true);
  assert.equal(isAgentReport(approval), false);
  assert.equal(isAgentReport(report), true);
});

test('handoffBucket excludes fixtures and splits by predecessor tokens', () => {
  const runs = [
    run({ id: 'p1', role: 'lead', team: 't', lane: 'l', maxCtx: 50000 }),
    run({ id: 'p2', role: 'lead', team: 't', lane: 'l', maxCtx: 250000 }),
    run({ id: 's1', role: 'lead', team: 't', lane: 'l', labels: { 'vs.handoff-from': 'p1', 'vs.handoff-trigger': 'self' } }),
    run({ id: 's2', role: 'lead', team: 't', lane: 'l', labels: { 'vs.handoff-from': 'p2', 'vs.handoff-trigger': 'auto-250' } }),
    run({ id: 's3', role: 'lead', team: 't', lane: 'l', labels: { 'vs.handoff-from': 'gone' } }),
    run({ id: 'f', role: 'lead', team: 'hub', lane: 'hub', cwd: '/tmp/handoff-test-abc' }),
  ];
  const r = handoffBucket(runs);
  assert.equal(r.fixtureRuns, 1);
  assert.deepEqual(r.handoffs, { total: 3, under100k: 1, atOrOver100k: 1, predecessorUnknown: 1 });
  assert.equal(r.churn['t/l'].runs, 5);
});

test('fixerBucket finds multi-worker, lane bounce and fix-after-merge; skips reviewers', () => {
  const w = (id, lane, text, profile = 'Implement - Sonnet', ts = 10) => run({ id, role: 'worker', lane, profile, ts, inputs: [{ text }] });
  const runs = [
    w('a', 'x', 'TASK: unit-foo-bar ROLE: implement'),
    w('b', 'y', 'TASK: unit-foo-bar ROLE: implement'),
    w('c', 'x', 'TASK: review unit-foo-bar R1 ROLE: review', 'Review - Gemini'),
    w('d', 'x', 'TASK: unit-foo-bar-fix ROLE: implement', 'Implement - Sonnet', 1000),
  ];
  const r = fixerBucket(runs, [{ ts: 500, branch: 'unit-foo-bar' }]);
  assert.deepEqual(r.multiWorker, [['unit-foo-bar', 2]]);
  assert.deepEqual(r.laneBounce, [['unit-foo-bar', 'x,y']]);
  assert.deepEqual(r.fixAfterMerge, [['unit-foo-bar-fix', 'unit-foo-bar']]);
  assert.equal(unitOf('Branch unit-a-b, commit'), 'unit-a-b');
  assert.equal(isReviewer('Review - Gemini', 'x'), true);
});

import { isImplementer, classifySuccessor, ownUnitFromText } from '../scripts/audit-owner-stamps.mjs';

const wk = (o) => run({ role: 'worker', profile: 'Implement - Sonnet', outputs: 5, lastStatus: 'idle', ...o, inputs: [{ text: o.text || 'TASK: unit-x ROLE: implement' }] });

test('isImplementer excludes digests, art duet, leads, reviewers, verify/triage/pre-check', () => {
  assert.equal(isImplementer(wk({ id: 'a' })), true);
  assert.equal(isImplementer(wk({ id: 'a', labels: { job: 'fix B6 review' } })), true);
  assert.equal(isImplementer(wk({ id: 'b', labels: { digestFor: 'rn-1' } })), false);
  assert.equal(isImplementer(wk({ id: 'b', profile: 'Pre-check - Flash', text: 'You are a digest agent. Inspect' })), false);
  assert.equal(isImplementer(wk({ id: 'c', text: 'You are a digest agent. Inspect the final result' })), false);
  for (const profile of ['Art Painter - Opus', 'Art Director - Gemini', 'Review - Gemini', 'Lead - Claude']) assert.equal(isImplementer(wk({ id: 'd', profile })), false, profile);
  for (const job of ['C2 joint verify', 'triage AGY test fails', 'spawn probe 3', 'review D5']) assert.equal(isImplementer(wk({ id: 'e', labels: { job } })), false, job);
  assert.equal(isImplementer(run({ id: 'f', role: 'lead', inputs: [{ text: 'x' }] })), false);
});

test('ownUnitFromText ignores units named only in prose', () => {
  assert.equal(ownUnitFromText('Branch `unit-a-b` (0e44c2e)'), 'unit-a-b');
  assert.equal(ownUnitFromText('@bugc B5 `unit-resume-x`. You are'), 'unit-resume-x');
  assert.equal(ownUnitFromText('Doc-only task, read merged unit-stream-s2 for context'), null);
});

test('classifySuccessor covers the five classes', () => {
  const pred = wk({ id: 'p', ts: 1000, endTs: 2000, labels: { job: 'B1 foo' } });
  const next = (o) => wk({ id: 'n', ts: 3000, endTs: 4000, ...o });
  assert.equal(classifySuccessor(wk({ id: 'p', outputs: 0, lastStatus: 'queued' }), next({})), 'respawn after stall');
  assert.equal(classifySuccessor(wk({ id: 'p', lastStatus: 'running' }), next({})), 'respawn after stall');
  assert.equal(classifySuccessor(pred, next({ labels: { job: 'B1 foo' } })), 'duplicate dispatch');
  assert.equal(classifySuccessor(pred, next({ ts: 2010, labels: { job: 'other' } })), 'duplicate dispatch');
  assert.equal(classifySuccessor(pred, next({ labels: { job: 'B1 fix1' } })), 'review-fix round');
  assert.equal(classifySuccessor(pred, next({ ts: 2000 + 2 * 3600 * 1000, labels: { job: 'B1 rework' } })), 'lead re-dispatch');
  assert.equal(classifySuccessor(pred, next({ ts: 2000 + 600000, labels: { job: 'B2 next block' } })), 'follow-up');
  assert.equal(classifySuccessor(pred, next({ ts: 2000 + 2 * 3600 * 1000, labels: { job: 'B1 rebase' } })), 'follow-up');
});

test('fixerBucket counts only implementers and classes each unit by its worst successor', () => {
  const d = (i) => wk({ id: 'd' + i, labels: { digestFor: 'rn-a' }, text: 'TASK: unit-u ROLE: x' });
  const runs = [
    wk({ id: 'a', ts: 1000, endTs: 2000, labels: { job: 'U one' }, text: 'Branch unit-u' }),
    d(1), d(2),
    wk({ id: 'b', ts: 3000, endTs: 4000, labels: { job: 'U fix1' }, text: 'Branch unit-u' }),
    wk({ id: 'solo', labels: { job: 'S' }, text: 'Branch unit-solo' }),
  ];
  const r = fixerBucket(runs);
  assert.deepEqual(r.multiWorker, [['unit-u', 2]]);
  assert.deepEqual(r.classes['review-fix round'], ['unit-u']);
  assert.equal(r.successorClasses['review-fix round'], 1);
});

// ---- S6 bucket 5: fix offered as a question. Fixtures are trimmed real @ui-bois (and one @site-polish) agent outputs. ----
import { offersFix, fixOfferBucket, RISKY_STEP } from '../scripts/audit-owner-stamps.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dirs = [];
test.after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });

const FIX_OFFERS = [
  'Gemini passed it and @usa is OK with it. **It needs your OK**, then it merges after the sky fix.\n\nThe deadlock is a VibeSquad bug: a Buddy can\'t replace a live lead. Want me to send it to @bug?',
  'The bug: when needs-you is set or cleared, the time it was set isn\'t recorded. It also skews the oldest-first order in the queue we just shipped.\n\nOne screenshot caught a setup checklist instead of the menu. That\'s only the evidence file; the fix itself isn\'t affected.\n\nShould I send the timestamp fix to the lead?',
  'I lean toward sending it to UI3 as a tiny M3: a one-line fix plus a test.\n\nAfter that, the only thing left in this lane is Squad floor Phase 2, which is waiting on @art. Send M3?',
  'For Phase 2 there are two ways to go:\n- **(a)** Wait for @art to unblock the floor frame.\n- **(b)** Build the floor now with plain CSS desks, then swap the art in later.\n\nI lean (b). The layout and markers don\'t depend on what the art looks like.\n\nGo on spawning a lead for B2?',
  'The time it was set isn\'t recorded, so the queue shows the age from the first flag. I lean toward giving it to the same lead as a tiny M2 once M1 merges. Okay with that?',
  '**The real fix** is getting those changes off master. Until then, every build skips this step, for you and for every lead.\n\nThe Android App lane has a Buddy but no lead running. Want me to ask that Buddy to put the changes on a branch or commit them?',
  'It\'s a small fix: `setNeedsYou` and `clearNeedsYou` in `src/paseo.ts:328-340` should also set and clear the timestamp.\n\nIf you want it done now, say so and I\'ll dispatch it. One Implement - Sonnet worker would do it, then a Review - Gemini pass.',
  'The sidebar width is a one-line CSS change in the hub shell.\n\nWant me to apply it now?',
  'The buyer flow copy is finished and the button sizes are right.\n\nWant me to send it to @ui-bois for review?',
  'I updated the domains list doc so the table matches the live config.\n\nShould I send the doc to the lead?',
];
const NOT_FIX_OFFERS = [
  // owner approval of an already-built thing / real owner decision, not a fix offer
  'P4b passed Gemini and the screenshots are in the lane folder.\n\nDo you OK P4b so it can merge and V1 can start?',
  'Two layouts are possible.\n\nWhich layout?',
  // option list, no stated lean: a real choice
  'There are two ways to go:\n- **(a)** keep UI3 parked until @art delivers\n- **(b)** start Phase 2 now with plain CSS desks\n\nWant me to write the plan for whichever you pick?',
  // question that itself offers alternatives
  'Both are ready.\n\nWant me to spawn the Lead for **A**, or fold them in for **B**?',
  // risky step confirmations
  'If you\'d rather, I can run the build myself. It only rebuilds and copies into the app, but it does replace the app you\'re running, so say the word first.',
  'The stale worktree is still on disk.\n\nWant me to delete it and force-push the cleaned branch?',
  // money asks: a domain is bought/registered/renewed by the owner, not a fix the agent can just do
  'The site copy and the deploy are ready. The only thing left is `example.com`, which is about $12 a year.\n\nThe domain purchase is the last step. Want me to buy the domain and leave the rest to you?',
  'I checked the registrar and the name is free for about $14 a year.\n\nShould I go ahead and buy the domain, then point the deploy at it?',
  'The remaining blocker is not code: the domain registration renews on Friday.\n\nWant me to renew the domain now so the site does not go dark?',
  // statements and short text
  'Done. Merged 7a638bf and pushed.',
  'ok?',
];
test('offersFix catches real fix-offer messages', () => {
  FIX_OFFERS.forEach((t, i) => assert.equal(offersFix(t), true, `fixture ${i}`));
});
test('offersFix skips real choices, owner approvals and risky steps', () => {
  NOT_FIX_OFFERS.forEach((t, i) => assert.equal(offersFix(t), false, `near-miss ${i}`));
});
test('risky-step money exclusion matches purchase/buy/domain with word boundaries', () => {
  for (const t of ['the domain purchase', 'buy the domain', 'buying the domain', 'purchased the name', 'domain registration', 'renew the domain']) {
    assert.equal(RISKY_STEP.test(t), true, t);
  }
  for (const t of ['the buyer flow copy', 'the domains list doc', 'our buyers asked', 'rebuy is not a word']) {
    assert.equal(RISKY_STEP.test(t), false, t);
  }
  // An ordinary non-money ask is still counted as a fix offer.
  assert.equal(offersFix('The sidebar width is a one-line CSS change in the hub shell.\n\nWant me to apply it now?'), true);
});
test('fixOfferBucket counts per lane and role', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-')); dirs.push(dir);
  const ev = (o) => JSON.stringify(o);
  fs.writeFileSync(path.join(dir, 'rn-a.jsonl'), [
    ev({ type: 'created', ts: 1, meta: { lane: 'ui-bois', role: 'brainstorm' } }),
    ev({ type: 'output', ts: 2, text: FIX_OFFERS[0] }),
    ev({ type: 'output', ts: 3, text: NOT_FIX_OFFERS[1] }),
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'rn-b.jsonl'), [
    ev({ type: 'created', ts: 1, meta: { lane: 'art', role: 'worker' } }),
    ev({ type: 'output', ts: 2, text: FIX_OFFERS[2] }),
  ].join('\n'));
  const r = fixOfferBucket(dir);
  assert.equal(r.total, 2);
  assert.equal(r.outputs, 3);
  assert.deepEqual(r.byLane, { 'ui-bois': 1, art: 1 });
  assert.deepEqual(r.byRole, { brainstorm: 1, worker: 1 });
  assert.equal(fixOfferBucket(dir, { since: 3 }).total, 0);
});

// ---- bucket 5, lean-asks: fixtures are trimmed real Bug Chaser Buddy (rn-0f72f9afc220) endings. ----
import { leanAsk } from '../scripts/audit-owner-stamps.mjs';
const LEAN_ASKS = [
  'Separately, the inbox sweep is finished and verified live after the restart (full test run: 2556 passed, 0 failed). Ideas 20 and 28 still need your call; my leans are above.',
  'The 23 idle hub leads point to too many agents, not agents that are too big.\n\n**Lean:** one research worker first, read-only. It measures where the tokens go. Then I write the plan.\n\nRun the spike?',
  'The API only answers the app window, which is the 403 Hub2 expected, and `vs inbox` has no archive command.\n\nPlease archive these cards in the Inbox: 28, 17-19 and 23-27. I have noted this in the brief.',
];
const NOT_LEAN_ASKS = [
  'The sweep is finished and verified. Ideas 20 and 28 still need your call; no lean from me either way, both look fine.', // no lean
  '**Lean:** drop the old build and ship the new one. This changes the scope of the release, so need your call before I touch it.', // scope/release
  'My lean is to delete the stale branches. Run the cleanup? It removes them for good, so say so first.', // delete
  'Got it, I will drop it. If "Queued, 0 ahead" ever sits there for more than a few seconds, send it back and I will look.', // not an ask
  'Your calls: 1. idea-20: I lean towards sending it. 2. idea-28: I lean towards archiving it. What is next?', // no confirm ask
  'Want me to fix the sidebar width now? My lean is yes, it is a one line change in the css file for the hub.', // plain fix-offer: counted by offersFix, not twice
];
test('leanAsk counts owner-confirm asks with a stated lean and 403 blocked asks', () => {
  LEAN_ASKS.forEach((t, i) => assert.equal(leanAsk(t), true, `hit ${i}`));
});
test('leanAsk skips no-lean, scope/public/money/delete asks and plain fix-offers', () => {
  NOT_LEAN_ASKS.forEach((t, i) => assert.equal(leanAsk(t), false, `near-miss ${i}`));
});
test('fixOfferBucket counts lean-asks into the total with a kind tag', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-')); dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'rn-l.jsonl'), [
    JSON.stringify({ type: 'created', ts: 1, meta: { lane: 'bug-chaser', role: 'brainstorm' } }),
    JSON.stringify({ type: 'output', ts: 2, text: LEAN_ASKS[1] }),
    JSON.stringify({ type: 'output', ts: 3, text: NOT_LEAN_ASKS[3] }),
  ].join('\n'));
  const r = fixOfferBucket(dir);
  assert.equal(r.total, 1);
  assert.equal(r.leanAsks, 1);
  assert.equal(r.examples[0].kind, 'lean-ask');
});

// ---- bucket 5 dedupe (per-b5-dedupe): repeats collapse per (lane, agent, question, UTC day); low-day flag ----
import { lowDays, partialEdgeDays, normalizeAsk } from '../scripts/audit-owner-stamps.mjs';
const D1 = Date.UTC(2026, 11, 11, 10), D2 = Date.UTC(2026, 11, 12, 10);
const ASK = (n) => `Status: ${n} units merged, build ${n}abcdef12 is live and the inbox is empty.\n\nStill open: should I queue an investigation into why the counts jump around (${n}, 249, 6)?`;
const writeAgent = (dir, name, lane, outs) => fs.writeFileSync(path.join(dir, `${name}.jsonl`), [
  JSON.stringify({ type: 'created', ts: 1, meta: { lane, role: 'lead' } }),
  ...outs.map(([ts, text]) => JSON.stringify({ type: 'output', ts, text })),
].join('\n'));
test('fixOfferBucket collapses a repeated ask once per agent per UTC day, keeps raw visible', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-')); dirs.push(dir);
  writeAgent(dir, 'rn-loop', 'usage', [[D1, ASK(23)], [D1 + 1000, ASK(49)], [D2, ASK(6)]]);
  writeAgent(dir, 'rn-other', 'usage', [[D1, ASK(7)]]);
  const r = fixOfferBucket(dir);
  assert.equal(r.raw, 4);
  assert.equal(r.total, 3); // rn-loop day1 =1, rn-loop day2 =1 (next day counts again), rn-other day1 =1 (separate agent)
  assert.equal(r.collapsed, 1);
  assert.deepEqual(r.topRepeater, { agent: 'rn-loop', repeats: 1, raw: 3 });
  assert.equal(r.outputs, 4);
  assert.equal(r.byLane.usage, 3);
});
test('fixOfferBucket keeps different questions from one agent separate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dq-')); dirs.push(dir);
  writeAgent(dir, 'rn-x', 'ui', [[D1, FIX_OFFERS[7]], [D1 + 1, FIX_OFFERS[9]]]);
  const r = fixOfferBucket(dir);
  assert.equal(r.total, 2);
  assert.equal(r.collapsed, 0);
});
test('lowDays flags a logging-gap day under 25% of median, not a flat window', () => {
  assert.deepEqual(lowDays({ '12-06': 7000, '12-07': 143, '12-08': 4, '12-09': 7100, '12-10': 7343, '12-11': 7245, '12-12': 9 }), ['12-07', '12-08']);
  assert.deepEqual(lowDays({ '12-09': 7000, '12-10': 7343, '12-11': 7245 }), []);
  assert.deepEqual(lowDays({ '12-10': 7343, '12-11': 5 }), []); // too few days to judge
});
test('fixOfferBucket reports per-day output counts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-')); dirs.push(dir);
  writeAgent(dir, 'rn-p', 'usage', [[D1, 'ok'], [D1 + 5, 'ok'], [D2, 'ok']]);
  assert.deepEqual(fixOfferBucket(dir).perDay, { '2026-12-11': 2, '2026-12-12': 1 });
});
test('lowDays ignores partial first/last days: never flagged, not in the median', () => {
  const pd = { '12-05': 385, '12-06': 31703, '12-07': 143, '12-08': 4, '12-09': 19, '12-10': 7343, '12-11': 7245, '12-12': 924 };
  assert.deepEqual(lowDays(pd), ['12-07', '12-08', '12-09']); // 12-05=385 is an edge day: not flagged
  assert.deepEqual(lowDays({ '12-05': 1, '12-06': 7000, '12-07': 7100, '12-08': 7200, '12-09': 2 }), []); // low edges never flagged
});
test('fixOfferBucket keeps two different plans that both end "Send it?" separate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-')); dirs.push(dir);
  writeAgent(dir, 'rn-s', 'art', [
    [D1, 'Plan for the timestamp fix is ready in docs/PLAN_A.md, two files touched.\n\nSend it?'],
    [D1 + 1, 'Plan for the auth relay rewrite is in docs/PLAN_B.md, five files touched.\n\nSend it?'],
  ]);
  const r = fixOfferBucket(dir);
  assert.equal(r.total, 2);
  assert.equal(r.collapsed, 0);
});
test('fixOfferBucket collapses the same "Send it?" plan re-asked with only counts/ids changed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-')); dirs.push(dir);
  const plan = (n, id) => `Plan for the timestamp fix is ready in docs/PLAN_A.md, ${n} files touched, build ${id}.\n\nSend it?`;
  writeAgent(dir, 'rn-t', 'art', [[D1, plan(2, 'abcdef1234')], [D1 + 1, plan(3, '1234abcdef')]]);
  const r = fixOfferBucket(dir);
  assert.equal(r.total, 1);
  assert.equal(r.collapsed, 1);
});
test('topRepeater ranks by repeats, not raw hits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-')); dirs.push(dir);
  writeAgent(dir, 'rn-a', 'usage', [[D1, FIX_OFFERS[7]], [D1 + 1, FIX_OFFERS[9]], [D1 + 2, FIX_OFFERS[3]], [D1 + 3, FIX_OFFERS[6]]]);
  writeAgent(dir, 'rn-b', 'usage', [[D1, ASK(1)], [D1 + 1, ASK(2)]]);
  const r = fixOfferBucket(dir);
  assert.deepEqual(r.topRepeater, { agent: 'rn-b', repeats: 1, raw: 2 });
});

test('normalizeAsk keeps different offers after a prefix lead-in apart (L1, idea-2312)', () => {
  const k = (s) => normalizeAsk(s);
  assert.notEqual(k('Status: 3 units merged.\n\nIf you want, I can fix the timestamp bug in auth.mjs.'), k('Status: 4 units merged.\n\nIf you want, I can refactor the relay queue in server.mjs.'));
  assert.notEqual(k('Done with the review.\n\nSay the word and I\'ll merge PR 123.'), k('Done with the review.\n\nSay the word and I\'ll close issue 456.'));
  assert.equal(k('Status: 3 units merged.\n\nIf you want, I can fix the timestamp bug in auth.mjs.'), k('Status: 9 units merged.\n\nIf you want, I can fix the timestamp bug in auth.mjs.'));
});

test('undated outputs do not hijack partialEdgeDays or lowDays (L2, idea-2312)', () => {
  const pd = { '2026-12-06': 7000, '2026-12-07': 7100, '2026-12-08': 7200, '2026-12-09': 7300, '2026-12-10': 50, unknown: 1 };
  assert.deepEqual(partialEdgeDays(pd), ['2026-12-06', '2026-12-10']);
  assert.deepEqual(lowDays(pd), []);
});
