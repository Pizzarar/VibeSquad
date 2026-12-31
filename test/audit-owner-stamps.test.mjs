import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, classifyComms, detectPriorOptions, isOwnerInput, wordCount } from '../scripts/audit-owner-stamps.mjs';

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
  for (const text of [
    'restart-done: the restart finished',
    'Report to Overlord (rn-0123456789ab).',
    'Restart request rr-test (tip deadbee)',
    '[Decision Desk] The owner answered a needs-you.',
  ]) assert.equal(isOwnerInput(text), false, text);
  assert.equal(isOwnerInput('send it'), true);
  assert.equal(wordCount(' a  b c '), 3);
});

test('comms distinguishes missing, additional, and unknown prior options', () => {
  const missing = { bucket: 'presentation', sub: 'missing-options' };
  const more = { bucket: 'perspective', sub: 'more-options' };
  assert.deepEqual(classifyComms('options?', { prevHadOptions: false }), missing);
  assert.deepEqual(classifyComms('options?', { prevHadOptions: true }), more);
  assert.deepEqual(classifyComms('options?'), { bucket: 'other', sub: null });
  assert.deepEqual(classifyComms('what are the options?', { prevAgentText: 'The draft is ready.' }), missing);
  assert.deepEqual(classifyComms('options?', { prevAgentText: 'A) Keep it\nB) Redo it' }), more);
  assert.deepEqual(classifyComms('options?', { prevAgentText: 'Option A / option B', prevHadOptions: false }), missing);
  assert.deepEqual(classifyComms('options?', { prevAgentText: 'The draft is ready.', prevHadOptions: true }), more);
  assert.deepEqual(classifyComms('any other options?', { prevHadOptions: true }), more);
});

test('comms detects option formats without treating an ordinary bullet list as choices', () => {
  for (const text of [
    '1. Keep it\n2. Redo it', '- **A)** Keep it\n- **B)** Redo it',
    'Option A / option B', '**Options:**\n\n* Keep it\n* Redo it', '`--alt "Keep it"`',
  ]) assert.equal(detectPriorOptions(text), true, text);
  for (const text of [undefined, 'No action is needed.', 'We chose option A.', 'Option A was kept. Option A shipped.', '- Tests passed\n- Build passed']) {
    assert.equal(detectPriorOptions(text), false, text);
  }
});

test('comms normalizes shorthand and limits presentation to recent or repeated questions', () => {
  const prevAgentTs = '2026-01-01T12:00:00Z';
  const within = new Date('2026-01-01T12:30:00Z');
  const outside = within.getTime() + 1;
  const clarify = { bucket: 'presentation', sub: 'clarify' };
  const reformat = { bucket: 'presentation', sub: 'reformat' };
  const other = { bucket: 'other', sub: null };
  assert.deepEqual(classifyComms('wut do u mean??'), clarify);
  assert.deepEqual(classifyComms('wat does that mean', { prevAgentTs, ts: within }), clarify);
  assert.deepEqual(classifyComms('i dont get it', { prevAgentTs }), clarify);
  assert.deepEqual(classifyComms('tabel plz'), reformat);
  assert.deepEqual(classifyComms('tl;dr'), reformat);
  assert.deepEqual(classifyComms('options?', { prevHadOptions: false, prevAgentTs, ts: outside }), other);
  assert.deepEqual(classifyComms('shorter', { prevAgentTs, ts: outside }), other);
  assert.deepEqual(classifyComms('what does this mean?', { prevAgentTs, ts: String(outside) }), other);
  assert.deepEqual(classifyComms('what does this mean?', { prevAgentTs, ts: outside, prevAgentAnsweredSame: true }),
    { bucket: 'presentation', sub: 'repeat-answered' });
});

test('comms keeps explicit corrections, reversals, and perspective ahead of revision', () => {
  assert.deepEqual(classifyComms('thats not what i meant. tweak the other draft'), { bucket: 'misunderstood', sub: 'correction' });
  assert.deepEqual(classifyComms('actually, redo that'), { bucket: 'reversal', sub: 'change-plan' });
  assert.deepEqual(classifyComms('undo that'), { bucket: 'reversal', sub: 'undo' });
  assert.deepEqual(classifyComms('what about a smaller layout?'), { bucket: 'perspective', sub: 'new-angle' });
  assert.deepEqual(classifyComms('compare with the original'), { bucket: 'perspective', sub: 'compare' });
  assert.deepEqual(classifyComms('instead of blue use green'), { bucket: 'revise', sub: 'tweak' });
  assert.deepEqual(classifyComms('change the heading to Overview'), { bucket: 'revise', sub: 'tweak' });
});

test('comms ignores incidental clarification language and fresh requests', () => {
  const dump = 'Add a sidebar with search and a filter for recent files. '
    + 'Put saved views next to the filter. The shorthand huh should be a searchable example. '
    + 'Use the shorter label on compact screens and remember the selected filter when the app restarts. '
    + 'Add a keyboard shortcut to focus search so users can get to their saved views from any panel.';
  assert.ok(dump.length > 300);
  for (const text of [dump, `Huh is an example label. ${dump}`, 'Add a search tab', 'Make it so users can save filters']) {
    assert.deepEqual(classifyComms(text), { bucket: 'other', sub: null }, text);
  }
});

// Trimmed transcript inputs. Brackets replace source-specific details.
const commsFixtures = {
  presentation: [
    ['huh', 'clarify'],
    ['whats this?', 'clarify'],
    ['too long', 'reformat'],
    ['am i using wrong or is something wrong', 'clarify'],
    ['give me a [detail] to copy', 'reformat'],
  ],
  perspective: [
    ['what about the [detail]', 'new-angle'],
    ['compare it to our [detail]', 'compare'],
    ['what else can we do', 'new-angle'],
    ['try and think beyond just the ticket screen', 'new-angle'],
  ],
  misunderstood: [
    ['Not the [detail] fix. Do this instead', 'correction'],
    ['I asked for [detail], but the [detail]', 'correction'],
    ['I want to do exactly what I asked', 'correction'],
    ['as it is currently i dont think my conference tab can actually do [detail]', 'correction'],
  ],
  reversal: [
    ['stop [detail] on these [detail]', 'change-plan'],
    ['Hold [detail] for [detail] to move', 'change-plan'],
    ['[detail] stage for now and keep [detail]', 'change-plan'],
  ],
  revise: [
    ['can you adjust the [detail]', 'tweak'],
    ['Make it a [detail] than one that has [detail]', 'tweak'],
    ['make it [detail] more like [detail] there', 'tweak'],
    ["its not quite right. it's currently an overwhelming mess", 'tweak'],
    ['this feels wrong', 'tweak'],
    ["this isn't quite right", 'tweak'],
  ],
  other: [
    ['yes send all', 'approval'],
    ['Send it', 'approval'],
    ['do it', 'approval'],
    ['go for b', 'approval'],
    ['ok continue', 'approval'],
    ['Alt: Drop Stage for now and keep the other work', 'approval'],
    ["exactly this basically isn't being played yet", 'approval'],
    ['stop work in all lanes except these', 'directive'],
    ['explain it our current system and ask for ideas', null],
    ['the gemini cap was wrong anyway', null],
    ['send it?', null],
    ['whers teh usage update at', 'status'],
    ['where we at now', 'status'],
    ['ok where we at', 'status'],
    ['is the new one good to go', 'status'],
  ],
};

for (const [bucket, fixtures] of Object.entries(commsFixtures)) {
  test(`comms classifies trimmed transcript inputs as ${bucket}`, () => {
    for (const [text, sub] of fixtures) assert.deepEqual(classifyComms(text), { bucket, sub }, text);
  });
}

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

test('filters synthetic owner playtest replies even when marked as owner input', () => {
  const text = '[Owner playtest · card:idea-1440] pto-reply-28763';
  assert.equal(isSystemNotice(text), true);
  assert.equal(isSystemNotice(text.toUpperCase()), true);
  assert.equal(isSystemNotice('[Owner playtesting] real text'), false);
  const report = relayBucket([run({ id: 'b', role: 'brainstorm', inputs: [{ ts: 1, text, owner: true }] })]);
  assert.equal(report.systemOrForwardedExcluded, 1);
  assert.equal(report.strict, 0);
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
  const r = fixerBucket(runs, [{ ts: 600, branch: null }, { ts: 500, branch: 'unit-foo-bar' }]);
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

import { execFileSync } from 'node:child_process';
import { gitMerges, parseMergeBranch } from '../scripts/audit-owner-stamps.mjs';

const BATCH_43_SUBJECTS = [
  // e663ddfbd, 3140f3c56, 1d71c4ed6, fc5b978da, in first-parent order from oldest to newest.
  'Merge idea-3855 structured plan attribution and legacy re-arm into Batch 43',
  'Merge idea-3860 agy context recovery into Batch 43',
  'Merge idea-3884 usage review cooldown on write failure into Batch 43',
  'Merge idea-3946 Conference Context focus and short viewport scrolling into Batch 43',
];

test('idea-3717: gitMerges reads origin/master ahead of stale local master and matches current merge subjects', () => {
  assert.equal(parseMergeBranch("Merge branch 'unit-a' (@vibesquad)"), 'unit-a');
  assert.equal(parseMergeBranch("Merge remote-tracking branch 'origin/unit-b'"), 'unit-b');
  assert.equal(parseMergeBranch('Merge unit-and-phone-seven-fixes: phone Timeline tab (@vibesquad)'), 'unit-and-phone-seven-fixes');
  assert.equal(parseMergeBranch('Merge bug-solid-4-task-set: vs task accepts @lane (@vibesquad @bug)'), 'bug-solid-4-task-set');
  assert.equal(parseMergeBranch('Merge pull request #42 from org/feat-xyz'), 'feat-xyz');
  assert.equal(parseMergeBranch("Merge remote-tracking branch 'origin/master'"), null);
  assert.equal(parseMergeBranch("Merge branch 'master' into unit-a"), null);
  assert.equal(parseMergeBranch('Merge origin/master into unit-a'), null);

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-3717-'));
  dirs.push(repo);
  const g = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).trim();
  const commit = (file, msg) => {
    fs.writeFileSync(path.join(repo, file), msg + '\n');
    g('add', file);
    g('commit', '-q', '-m', msg);
  };
  g('init', '-q', '-b', 'master');
  commit('a.txt', 'init');
  const stale = g('rev-parse', 'HEAD');

  // Feature branch 1 with a side back-merge that must NOT count as a mainline unit merge.
  g('checkout', '-q', '-b', 'unit-side-a');
  commit('b.txt', 'side a');
  g('checkout', '-q', 'master');
  commit('m.txt', 'mainline advance');
  g('checkout', '-q', 'unit-side-a');
  g('merge', '--no-ff', '-q', 'master', '-m', "Merge branch 'master' into unit-side-a");
  g('checkout', '-q', 'master');
  g('merge', '--no-ff', '-q', 'unit-side-a', '-m', 'Merge unit-side-a: test merge (@vibesquad)');

  // Feature branch 2 with the branch, hash, and summary used in batch merges.
  g('checkout', '-q', '-b', 'bug-slug-fix');
  commit('c.txt', 'slug fix');
  g('checkout', '-q', 'master');
  g('merge', '--no-ff', '-q', 'bug-slug-fix', '-m', 'Merge bug-slug-fix 35ab5d4a0: fix bug (@vibesquad batch35)');

  g('checkout', '-q', '-b', 'unit-quoted');
  commit('d.txt', 'quoted branch');
  g('checkout', '-q', 'master');
  g('merge', '--no-ff', '-q', 'unit-quoted', '-m', "Merge branch 'unit-quoted'");

  for (const [i, subject] of BATCH_43_SUBJECTS.entries()) {
    const branch = `fixture-batch43-${i}`;
    g('checkout', '-q', '-b', branch);
    commit(`batch43-${i}.txt`, subject);
    g('checkout', '-q', 'master');
    g('merge', '--no-ff', '-q', branch, '-m', subject);
  }
  g('checkout', '-q', '-b', 'main');
  commit('sync.txt', 'mainline sync');
  g('checkout', '-q', 'master');
  g('merge', '--no-ff', '-q', 'main', '-m', "Merge branch 'main' into master");

  const branches = () => gitMerges(repo).map((m) => m.branch);
  const expected = [null, null, null, null, 'unit-quoted', 'bug-slug-fix', 'unit-side-a'];

  assert.deepEqual(branches(), expected, 'local master alone');
  g('update-ref', 'refs/remotes/origin/master', stale);
  assert.deepEqual(branches(), expected, 'local master ahead of origin/master');

  // Move origin/master to tip and leave local master behind at stale.
  g('update-ref', 'refs/remotes/origin/master', 'HEAD');
  g('reset', '-q', '--hard', stale);

  assert.deepEqual(branches(), expected, 'origin/master ahead of local master');
  g('checkout', '-q', '--detach', 'origin/master');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  g('update-ref', '-d', 'refs/remotes/origin/master');
  assert.deepEqual(branches(), expected, 'origin/main fallback');
  g('update-ref', '-d', 'refs/remotes/origin/main');
  g('branch', '-d', 'master', 'main');
  assert.deepEqual(branches(), expected, 'HEAD fallback');

  const audit = (...args) => execFileSync(process.execPath, [
    'scripts/audit-owner-stamps.mjs', '--waste', '--repo', repo, '--dir', repo, ...args,
  ], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(audit('--json')).waste.fixers.mergeAttribution, { attributed: 3, unattributed: 4 });
  assert.match(audit(), /First-parent merges: 3 attributed, 4 unattributed \(mainline back-merges excluded\)/);
});

test('idea-4200: parseMergeBranch leaves Batch 43 descriptions and branch-like prose unattributed', () => {
  for (const subject of BATCH_43_SUBJECTS) assert.equal(parseMergeBranch(subject), null, subject);
  for (const subject of [
    'Merge branch-like-prose into Batch 43',
    'Merge worktree-cleanup: fold the old notes into the guide',
    'Merge branch foo-bar after review',
    'Merge worktree foo-bar after review',
    'Merge @desk worktree foo-bar (desk-notes): collect review notes',
    'Merge @desk reviewed branch foo-bar (desk-notes): collect review notes',
    'Merge reviewed branch foo-bar into Batch 43',
    'Merge idea-4200 into Batch 43',
  ]) assert.equal(parseMergeBranch(subject), null, subject);
  assert.equal(parseMergeBranch("Merge branch 'branch-like-prose' into master"), 'branch-like-prose');
  assert.equal(parseMergeBranch("Merge branch 'worktree-cleanup'"), 'worktree-cleanup');
});

test('idea-3717: parseMergeBranch recognizes batch subjects and skips ambiguous prose', () => {
  for (const [subject, branch] of [
    ['Merge per-exp23 (cf704146a): docs-only EXP23 lead handoff audit', 'per-exp23'],
    ['Merge solid-w50-decide-copy-and-empty-vite-lows 35ab5d4a0: Decide summary names awake projects (@vibesquad batch35)', 'solid-w50-decide-copy-and-empty-vite-lows'],
    ['Merge solid-w22-routing-pins identity-v2 delta (768cca4e4) into batch 11 (@bug bug-1226-batch11)', 'solid-w22-routing-pins'],
    ['Merge sb-walk-fix-lows case-clash rename delta (@bug bug-1226-batch9)', 'sb-walk-fix-lows'],
    ['Merge feature/owner-stamps', 'feature/owner-stamps'],
    ["Merge remote-tracking branch 'upstream/unit-a' into master", 'unit-a'],
    ['Merge reviewed F9 screenshot isolation fd973434c into hub-usa-4306-suite', null],
    ['Merge unit-foo after reviewing the patch', null],
    ['Merge unit-foo (please review)', null],
    ['Merge commit \'not-a-hash\' into master', null],
    ['Merge origin/main (deadbee): sync mainline', null],
  ]) assert.equal(parseMergeBranch(subject), branch, subject);
});

test('w18-followups L1: parseMergeBranch recognizes <name> + <sha> into master, @lane-first, leading tags, and Merge commit', () => {
  // <name> + <sha> into master (and <name> <sha> into master / target)
  assert.equal(parseMergeBranch('Merge desk-shellv2-rail-chat + 5b168b31 into master (@desk fix)'), 'desk-shellv2-rail-chat');
  assert.equal(parseMergeBranch('Merge desk-shellv2-rail-chat 5b168b31 into master (@desk fix)'), 'desk-shellv2-rail-chat');
  assert.equal(parseMergeBranch('Merge mod-3109-merge 8d0681cf into hub49-landing (@model-agnostic-ops)'), 'mod-3109-merge');
  assert.equal(parseMergeBranch('Merge conf-mark-interrupted into hub49-landing (@conference)'), 'conf-mark-interrupted');

  // @lane-first formats
  assert.equal(parseMergeBranch('Merge @desk R4 (desk-r4-merge): Captured vs Authorized lane stage view'), 'desk-r4-merge');
  assert.equal(parseMergeBranch('Merge @desk WF1 W3d (desk-w3d-return-held): return-held M1 fix'), 'desk-w3d-return-held');
  assert.equal(parseMergeBranch('Merge @studio-scheduler studio-scheduler-wf1-accept: --keep-dir'), 'studio-scheduler-wf1-accept');

  // Leading tag formats ([...] and (@...))
  assert.equal(parseMergeBranch("[solid] Merge branch 'unit-x'"), 'unit-x');
  assert.equal(parseMergeBranch('[batch-3] Merge unit-foo: bar'), 'unit-foo');
  assert.equal(parseMergeBranch('(@usa usa-108) Merge usa-108-drift-deepseek-fast (idea-2599)'), 'usa-108-drift-deepseek-fast');
  assert.equal(parseMergeBranch("[solid] Merge branch 'master' into unit-x"), null);

  // Merge commit ...
  assert.equal(parseMergeBranch("Merge commit 'd7bc9004' into hub48-landing"), 'd7bc9004');
  assert.equal(parseMergeBranch("Merge commit '62687c630df00500f80a2f9a8ed9f866635c67c7' into hub-merge-rel-p2"), '62687c630df00500f80a2f9a8ed9f866635c67c7');
  assert.equal(parseMergeBranch('Merge commit d7bc9004 into master'), 'd7bc9004');

  // Back-merges still excluded
  assert.equal(parseMergeBranch('Merge origin/master ff9152520 into hub58-land-d: batch 2 base'), null);
  assert.equal(parseMergeBranch('Merge master into unit-a'), null);
});

import { loadRuns } from '../scripts/audit-owner-stamps.mjs';

test('solid-w28 L2: loadRuns reads only the entry top-level numeric ts on skipped lines', (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), 'vs-l2-ts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lines = [
    JSON.stringify({ seq: 0, ts: 100, type: 'created', meta: { team: 't', lane: 'l', role: 'worker' } }),
    // Real runner ordering: seq, ts, type; nested ts must be ignored
    JSON.stringify({ seq: 1, ts: 200, type: 'parked', payload: { ts: 999999 } }),
    // Non-standard key order with nested ts before top-level ts
    JSON.stringify({ type: 'parked', payload: { ts: 888888 }, ts: 300 }),
    // Nested ts only (no top-level ts)
    JSON.stringify({ type: 'parked', payload: { ts: 777777 } }),
    // Escaped "ts" in string value
    JSON.stringify({ seq: 4, type: 'parked', text: 'saw "ts": 666666 in output' }),
    // Truncated/invalid JSON line
    '{"seq":5,"ts":555555',
    // Scientific notation top-level ts
    '{"type":"parked","payload":{"ts":444444},"ts":3.5e2}',
  ];
  fs.writeFileSync(path.join(dir, 'rn-l2.jsonl'), lines.join('\n') + '\n');
  const [run] = loadRuns(dir);
  assert.equal(run.ts, 100);
  assert.equal(run.endTs, 350);
});
