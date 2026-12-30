import "./helpers/clean-env.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { findCompletedTurnAssistant, RunnerBackend, toTimeline } from '../server/backend/runner-backend.mjs';

// Synthetic log: turns of user input, thoughts, split replies (thought between), tool calls (some results far later), errors.
function makeLog(turns) {
  const ev = []; const add = (type, d = {}) => ev.push({ seq: ev.length, ts: 1700000000000 + ev.length, type, ...d });
  for (let t = 0; t < turns; t++) {
    add('input', { text: `q${t}` });
    add('thought', { text: `th${t}a` }); add('thought', { text: `th${t}b` });
    add('output', { text: `a${t}-1 ` });
    add('thought', { text: `mid${t}` });
    add('output', { text: `a${t}-2 ` });
    add('output', { text: `a${t}-3` });
    if (t % 3 === 0) { add('tool', { phase: 'call', id: `c${t}`, name: 'x' }); add('tool', { phase: 'call', id: `d${t}`, name: 'y' }); add('output', { text: 'between' }); add('tool', { phase: 'result', id: `c${t}`, status: 'completed' }); add('tool', { phase: 'result', id: `d${t}`, status: 'completed' }); }
    if (t % 7 === 0) add('error', { message: `e${t}` });
    add('turn_done');
  }
  return ev;
}
function backendFor(events) {
  const b = Object.create(RunnerBackend.prototype);
  b.calls = [];
  b.rawRead = 0; // raw events the fake runner sent back, summed over requests
  b.rc = { request: async (_m, p) => {
    b.calls.push(p);
    const q = new URLSearchParams(p.split('?')[1] ?? '');
    const tail = Number(q.get('tail') ?? 0);
    const after = tail > 0 ? Math.max(0, events.length - tail) : Number(q.get('after') ?? 0);
    const until = q.has('until') ? Number(q.get('until')) : Infinity;
    const types = q.get('types');
    const out = events.slice(after).filter((e) => e.seq < until && (!types || e.type === types));
    b.rawRead += out.length;
    return { events: out, from: after, total: events.length };
  } };
  return b;
}
const full = (events, limit, cursor) => {
  let entries = toTimeline(events);
  if (cursor) entries = entries.filter((e) => e.seqStart < cursor.seq);
  const lastSeq = entries.reduce((m, e) => Math.max(m, e.seqEnd ?? -1), -1);
  const hasOlder = entries.length > limit;
  entries = entries.slice(-limit);
  return { entries, hasOlder, lastSeq, startCursor: entries[0] ? { epoch: 'runner', seq: entries[0].seqStart } : null };
};

test('tail of a large log equals the last N rows of the full timeline, from a small raw window', async () => {
  const events = makeLog(400);
  for (const limit of [1, 5, 20, 60]) {
    const b = backendFor(events);
    const got = await b.fetchAgentTimeline('a', { direction: 'tail', limit });
    assert.deepEqual(got, full(events, limit), `limit ${limit}`);
  }
  const b = backendFor(events);
  await b.fetchAgentTimeline('a', { direction: 'tail', limit: 20 });
  assert.equal(b.calls.length, 1);
  assert.match(b.calls[0], /\?tail=400$/);
});

test('idea-4398: queued and parked invalidate turn_done before a later idle without growing the tail', async () => {
  for (const status of ['queued', 'parked']) {
    const events = makeLog(400);
    const add = (type, fields) => events.push({ seq: events.length, ts: 1700000000000 + events.length, type, ...fields });
    // The initial tail has ownership boundaries but no reducer reset. The reply has no closing idle of its own.
    add('status', { status: 'running' });
    add('input', { text: 'review' });
    add('output', { text: 'review reply' });
    add('turn_done');
    add('status', { status, ...(status === 'parked' ? { queued: true } : {}) });
    const limit = 5;
    const b = backendFor(events);
    const incomplete = await b.fetchAgentTimeline('a', { limit });
    assert.deepEqual(incomplete, full(events, limit), status);
    assert.equal(incomplete.entries.at(-1).completedIdleSeq, undefined, status);
    assert.equal(b.rawRead, 400, status);

    const idleSeq = events.length;
    add('status', { status: 'idle' });
    const afterIdle = backendFor(events);
    const page = await afterIdle.fetchAgentTimeline('a', { limit });
    assert.deepEqual(page, full(events, limit), status);
    assert.equal(findCompletedTurnAssistant(page, idleSeq), null, status);
    assert.equal(afterIdle.rawRead, 400, `${status}: ${afterIdle.calls.join(', ')}`);
  }
});

test('idea-4398: tail grows to find a reducer reset when idle can confirm the reply', async () => {
  const events = makeLog(400);
  const add = (type, fields) => events.push({ seq: events.length, ts: 1700000000000 + events.length, type, ...fields });
  add('input', { text: 'review' });
  add('status', { status: 'running' });
  add('output', { text: 'review reply' });
  add('turn_done');
  const idleSeq = events.length;
  add('status', { status: 'idle' });
  const limit = 5;
  const b = backendFor(events);
  const page = await b.fetchAgentTimeline('a', { limit });
  assert.deepEqual(page, full(events, limit));
  assert.equal(findCompletedTurnAssistant(page, idleSeq)?.item.text, 'review reply');
  assert.ok(b.rawRead > 400);
});

test('windowed reads recover ownership when the first window starts inside a long backstage turn', async () => {
  const events = [{ seq: 0, ts: 1, type: 'input', text: 'report', senderId: 'rn-lane' }];
  for (let seq = 1; seq < 550; seq++) events.push({ seq, ts: 1, type: 'error', message: `message ${seq}` });
  const backend = backendFor(events);
  for (const cursor of [null, { seq: 510 }]) {
    const page = await backend.fetchAgentTimeline('a', cursor ? { limit: 10, direction: 'before', cursor } : { limit: 10 });
    assert.deepEqual(page, full(events, 10, cursor));
    assert.ok(page.entries.every((row) => row.turnOwner === 'rn-lane'));
  }
});

test('every tail size matches the full read across window edges (merge at the edge grows the window)', async () => {
  const events = makeLog(40);
  for (let limit = 1; limit <= 120; limit++) {
    const got = await backendFor(events).fetchAgentTimeline('a', { limit });
    assert.deepEqual(got, full(events, limit), `limit ${limit}`);
  }
});

test('paging older from the cursor to the start reproduces the full timeline', async () => {
  const events = makeLog(120);
  const all = toTimeline(events);
  for (const limit of [7, 25]) {
    let rows = []; let cursor = null; let guard = 0;
    for (;;) {
      const b = backendFor(events);
      const r = await b.fetchAgentTimeline('a', cursor ? { direction: 'before', cursor, limit } : { direction: 'tail', limit });
      assert.deepEqual(r, full(events, limit, cursor), 'page equals the full-read page');
      rows = [...r.entries, ...rows]; cursor = r.startCursor;
      if (!r.hasOlder || ++guard > 1000) break;
    }
    assert.deepEqual(rows, all);
  }
});

test('no limit reads the whole log, as before', async () => {
  const events = makeLog(30);
  const b = backendFor(events);
  assert.deepEqual(await b.fetchAgentTimeline('a'), full(events, Infinity));
  assert.equal(b.calls[0].includes('?'), false);
});

test('before-page lastSeq matches the full read when a call before the window resolves at/after the cursor', async () => {
  const events = [];
  const add = (type, d = {}) => events.push({ seq: events.length, ts: 1700000000000 + events.length, type, ...d });
  add('input', { text: 'start' });
  add('tool', { phase: 'call', id: 'long', name: 'slow' }); // opens far before any window
  for (let t = 0; t < 300; t++) { add('input', { text: `q${t}` }); add('output', { text: `a${t}` }); add('turn_done'); }
  add('tool', { phase: 'result', id: 'long', status: 'completed' }); // resolves after the cursor
  for (let t = 0; t < 30; t++) { add('input', { text: `r${t}` }); add('output', { text: `b${t}` }); add('turn_done'); }
  const cursor = { epoch: 'runner', seq: 700 };
  for (const limit of [3, 10, 40]) {
    const got = await backendFor(events).fetchAgentTimeline('a', { direction: 'before', cursor, limit });
    assert.deepEqual(got, full(events, limit, cursor), `limit ${limit}`);
  }
  // cursor right behind the long call too: window start falls between call and result
  const got = await backendFor(events).fetchAgentTimeline('a', { direction: 'before', cursor: { epoch: 'runner', seq: 500 }, limit: 5 });
  assert.deepEqual(got, full(events, 5, { seq: 500 }));
});

test('a before page of a big log does not request the whole log (bounded window + tool events only)', async () => {
  const events = makeLog(3000); // ~30k raw events
  const cursor = { epoch: 'runner', seq: events.length - 200 };
  const b = backendFor(events);
  const got = await b.fetchAgentTimeline('a', { direction: 'before', cursor, limit: 20 });
  assert.deepEqual(got, full(events, 20, cursor));
  assert.ok(b.calls.every((c) => /until=|types=tool|tail=/.test(c)), `no unbounded read: ${b.calls}`);
  assert.ok(b.rawRead < events.length / 5, `read ${b.rawRead} of ${events.length}`);
  // a far-back page with an open tool call below the window still matches
  const mid = { epoch: 'runner', seq: 12000 };
  const b2 = backendFor(events);
  assert.deepEqual(await b2.fetchAgentTimeline('a', { direction: 'before', cursor: mid, limit: 20 }), full(events, 20, mid));
  assert.ok(b2.rawRead < events.length / 2);
});

test('random logs: tail and before pages equal the full read (bounded windows, tool results far past the cursor)', async () => {
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let it = 0; it < 200; it++) {
    const ev = []; const add = (type, d = {}) => ev.push({ seq: ev.length, ts: 1, type, ...d }); const open = []; let id = 0;
    const n = 300 + Math.floor(rnd() * 900);
    while (ev.length < n) {
      const r = rnd();
      if (r < .1) add('input', { text: 'q' }); else if (r < .25) add('thought', { text: 't' }); else if (r < .5) add('output', { text: 'o' });
      else if (r < .6) { add('tool', { phase: 'call', id: 'c' + id, name: 'x' }); open.push('c' + id++); }
      else if (r < .65 && open.length) add('tool', { phase: 'result', id: open.splice(Math.floor(rnd() * open.length), 1)[0], status: 'completed' });
      else if (r < .7) add('error', { message: 'e' }); else if (r < .9) add('turn_done'); else add('status', { status: 'x' });
    }
    const limit = 1 + Math.floor(rnd() * 12); const cur = rnd() < .3 ? null : { epoch: 'runner', seq: Math.floor(rnd() * ev.length) };
    const got = await backendFor(ev).fetchAgentTimeline('a', cur ? { direction: 'before', cursor: cur, limit } : { limit });
    assert.deepEqual(got, full(ev, limit, cur), `it ${it} limit ${limit} cursor ${cur?.seq}`);
  }
});

test('idea-2837: an agent relay mid-turn after an owner input does not take the turn over (reply stays visible)', () => {
  const ev = []; const add = (type, d = {}) => ev.push({ seq: ev.length, ts: 1700000000000 + ev.length, type, ...d });
  add('input', { text: 'owner q', owner: true });
  add('input', { text: 'relay', senderId: 'hub36', steerOnly: true });
  add('output', { text: 'answer to owner' });
  add('turn_done');
  add('input', { text: 'ping', senderId: 'hub36' });
  add('output', { text: 'ack' });
  add('turn_done');
  const t = toTimeline(ev);
  assert.deepEqual(t.filter((e) => e.item.type !== 'user_message').map((e) => e.turnOwner), ['owner', 'hub36']);
  assert.equal(t.find((e) => e.item.text === 'relay').turnOwner, 'owner');
  assert.equal(t.find((e) => e.item.text === 'ping').turnOwner, 'hub36'); // a pure agent turn still folds
});

const mk = () => { const ev = []; return { ev, add: (type, d = {}) => ev.push({ seq: ev.length, ts: 1700000000000 + ev.length, type, ...d }) }; };
const owners = (ev) => toTimeline(ev).filter((e) => e.item.type !== 'user_message').map((e) => [e.item.text, e.turnOwner]);

test('idea-2837 M2: an owner prompt queued behind an in-progress turn owns its own turn at delivery, not at log time', () => {
  const { ev, add } = mk();
  add('input', { text: '/compact', senderId: 'hub36' });
  add('input', { text: 'owner q', owner: true, ownTurn: true }); // seq 1, queued behind the compact
  add('output', { text: 'compacting' });
  add('turn_done');
  add('inputs-consumed', { upTo: 1 });
  add('input', { text: 'relay', senderId: 'hub36', steerOnly: true });
  add('output', { text: 'reply to owner' });
  add('turn_done');
  assert.deepEqual(owners(ev), [['compacting', 'hub36'], ['reply to owner', 'owner']]);
});

test('idea-2837 L: a runner shutdown that cut an owner turn does not hand "owner" to the next agent-only turn', () => {
  const { ev, add } = mk();
  add('input', { text: 'owner q', owner: true });
  add('output', { text: 'partial' });
  add('exit', { code: null, reason: 'runner-shutdown' });
  add('input', { text: 'ping', senderId: 'hub36' });
  add('output', { text: 'ack' });
  add('turn_done');
  assert.deepEqual(owners(ev), [['partial', 'owner'], ['ack', 'hub36']]);
});

test('idea-2837 r4 M: a mid-turn error followed by usage, stderr and a steer relay keeps the owner for the rest of the reply', () => {
  const { ev, add } = mk();
  add('input', { text: 'owner q', owner: true });
  add('output', { text: 'part one' });
  add('error', { message: 'xai-budget-exhausted' });
  add('usage', {}); add('stderr', { line: 'warn' });
  add('input', { text: 'relay', senderId: 'hub36', steerOnly: true });
  add('output', { text: 'part two' });
  add('turn_done');
  
  assert.ok(toTimeline(ev).filter((e) => e.item.type === 'assistant_message').every((e) => e.turnOwner === 'owner'));
});

test('idea-2837 r4 M: ACP cancel / error followed by idle still resets, so the next agent-only turn folds', () => {
  for (const cut of ['cancel', 'error']) {
    const { ev, add } = mk();
    add('input', { text: 'owner q', owner: true });
    add('output', { text: 'partial' });
    add(cut, {});
    add('status', { status: 'idle' });
    add('input', { text: 'ping', senderId: 'hub36' });
    add('output', { text: 'ack' });
    add('turn_done');
    assert.deepEqual(owners(ev).filter(([t]) => t), [['partial', 'owner'], ['ack', 'hub36']], cut);
  }
});

test('idea-2837 r4 L: an error then exit row keeps its owner', () => {
  const { ev, add } = mk();
  add('input', { text: 'owner q', owner: true });
  add('error', { message: 'boom' });
  add('exit', { code: 1 });
  const t = toTimeline(ev);
  assert.ok(t.every((e) => e.turnOwner === 'owner'), JSON.stringify(t.map((e) => e.turnOwner)));
});

test('idea-2837 M1: tail and before pages (limit 60) carry turn ownership like the full rebuild', async () => {
  const { ev, add } = mk();
  for (let t = 0; t < 40; t++) {
    add('input', { text: `owner${t}`, owner: true });
    add('input', { text: `relay${t}`, senderId: 'hub36', steerOnly: true });
    add('thought', { text: 'th' }); add('tool', { phase: 'call', id: `c${t}`, name: 'x' }); add('tool', { phase: 'result', id: `c${t}`, status: 'completed' });
    add('output', { text: `reply${t}` });
    add('turn_done');
    add('input', { text: `ping${t}`, senderId: 'hub36' }); add('output', { text: `ack${t}` }); add('turn_done');
  }
  const fullOwner = new Map(toTimeline(ev).map((e) => [e.seqStart, e.turnOwner]));
  let cur = null;
  for (let page = 0; page < 6; page++) {
    const b = backendFor(ev);
    const got = await b.fetchAgentTimeline('a', cur ? { direction: 'before', cursor: cur, limit: 60 } : { direction: 'tail', limit: 60 });
    assert.deepEqual(got, full(ev, 60, cur), `page ${page}`);
    for (const e of got.entries) assert.equal(e.turnOwner, fullOwner.get(e.seqStart), `page ${page} seq ${e.seqStart}`);
    if (!got.hasOlder) break;
    cur = got.startCursor;
  }
});

test('idea-2837 M1: a tail window that starts after the owner input but holds the relay keeps the turn owner-owned', async () => {
  const { ev, add } = mk();
  add('input', { text: 'old', senderId: 'hub36' }); add('output', { text: 'old reply' }); add('turn_done');
  add('input', { text: 'owner q', owner: true });
  const relaySeq = ev.length;
  add('input', { text: 'relay', senderId: 'hub36', steerOnly: true });
  while (ev.length < relaySeq + 398) add('tool', { phase: 'call', id: `u${ev.length}`, name: 'x' }); // the 400-event tail window starts exactly at the relay
  add('output', { text: 'reply' }); add('turn_done');
  const b = backendFor(ev);
  const got = await b.fetchAgentTimeline('a', { direction: 'tail', limit: 60 });
  assert.deepEqual(got, full(ev, 60));
  assert.ok(got.entries.every((e) => e.turnOwner === 'owner'));
});

for (const [name, cut] of [
  ['cancel then idle', (add) => { add('cancel'); add('status', { status: 'idle' }); }],
  ['error then idle', (add) => { add('error', { message: 'prompt failed' }); add('status', { status: 'idle' }); }],
  ['status idle', (add) => add('status', { status: 'idle' })],
  ['status lost', (add) => add('status', { status: 'lost' })],
]) {
  test(`idea-2837 M: an owner turn ended by ${name} (no turn_done) does not hand "owner" to the next agent-only turn`, () => {
    const { ev, add } = mk();
    add('input', { text: 'owner q', owner: true });
    add('output', { text: 'partial' });
    cut(add);
    add('input', { text: 'ping', senderId: 'hub36' });
    add('output', { text: 'ack' });
    add('turn_done');
    assert.deepEqual(owners(ev).filter(([t]) => t === 'partial' || t === 'ack'), [['partial', 'owner'], ['ack', 'hub36']]);
  });
}

test('idea-2837 M: tail pages agree with the full rebuild when owner turns end by cancel / error then idle instead of turn_done', async () => {
  const { ev, add } = mk();
  const cuts = [() => { add('cancel'); add('status', { status: 'idle' }); }, () => { add('error', { message: 'x' }); add('status', { status: 'idle' }); }, () => add('status', { status: 'idle' })];
  for (let t = 0; t < 60; t++) {
    add('input', { text: `owner${t}`, owner: true });
    add('input', { text: `relay${t}`, senderId: 'hub36', steerOnly: true });
    add('output', { text: `reply${t}` });
    cuts[t % 3]();
    add('input', { text: `ping${t}`, senderId: 'hub36' }); add('output', { text: `ack${t}` }); add('turn_done');
  }
  const fullOwner = new Map(toTimeline(ev).map((e) => [e.seqStart, e.turnOwner]));
  let cur = null;
  for (let page = 0; page < 10; page++) {
    const b = backendFor(ev);
    const got = await b.fetchAgentTimeline('a', cur ? { direction: 'before', cursor: cur, limit: 60 } : { direction: 'tail', limit: 60 });
    assert.deepEqual(got, full(ev, 60, cur), `page ${page}`);
    for (const e of got.entries) assert.equal(e.turnOwner, fullOwner.get(e.seqStart), `page ${page} seq ${e.seqStart}`);
    if (!got.hasOlder) break;
    cur = got.startCursor;
  }
});

test('idea-2837 L: a long log whose recent turns end by error/idle (no turn_done) still pages without reading the whole log', async () => {
  const { ev, add } = mk();
  for (let t = 0; t < 400; t++) { add('input', { text: `q${t}`, senderId: 'hub36' }); add('output', { text: `a${t}` }); add('tool', { phase: 'call', id: `c${t}`, name: 'x' }); add('status', { status: 'idle' }); }
  const b = backendFor(ev);
  const got = await b.fetchAgentTimeline('a', { direction: 'tail', limit: 60 });
  assert.deepEqual(got, full(ev, 60));
  assert.ok(b.rawRead < ev.length, `read ${b.rawRead} of ${ev.length}`);
});

test('idea-2837 L: paged recovery treats inputs-consumed without upTo as consume-all, like the full rebuild', async () => {
  const { ev, add } = mk();
  add('input', { text: 'old', senderId: 'hub36' }); add('output', { text: 'old reply' }); add('turn_done');
  add('input', { text: 'busy', senderId: 'hub36' });
  add('input', { text: 'owner q', owner: true, ownTurn: true }); // queued before the window
  add('turn_done');
  const n = ev.length;
  while (ev.length < n + 450) { add('input', { text: `p${ev.length}`, senderId: 'hub36' }); add('output', { text: 'x' }); add('turn_done'); }
  add('inputs-consumed', {}); // fail/drop marker with no upTo: consumes the owner input
  add('input', { text: 'relay', senderId: 'hub36', steerOnly: true });
  add('output', { text: 'reply' }); add('turn_done');
  const b = backendFor(ev);
  const got = await b.fetchAgentTimeline('a', { direction: 'tail', limit: 60 });
  assert.deepEqual(got, full(ev, 60));
  const fullOwner = new Map(toTimeline(ev).map((e) => [e.seqStart, e.turnOwner]));
  for (const e of got.entries) assert.equal(e.turnOwner, fullOwner.get(e.seqStart));
});

test('idea-2842 M: tail window starting after turn-opening input with ownTurn input before boundary regrows to recover turnOwner', async () => {
  const { ev, add } = mk();
  add('input', { text: 'old', senderId: 'hub36' }); add('output', { text: 'old reply' }); add('turn_done');
  add('input', { text: 'busy', owner: true }); // turn-opening input sits just before the 400-event tail window
  const ownSeq = ev.length;
  add('input', { text: 'queued agent', senderId: 'rn-worker', ownTurn: true }); // seq lands at from (start of window)
  while (ev.length < ownSeq + 393) add('tool', { phase: 'call', id: `q${ev.length}`, name: 'x' });
  add('output', { text: 'finishing busy' });
  add('turn_done');
  add('inputs-consumed', { upTo: ownSeq });
  add('tool', { phase: 'call', id: 'qa1', name: 'x' });
  add('tool', { phase: 'call', id: 'qa2', name: 'y' });
  add('output', { text: 'reply to queued agent' });
  add('turn_done');

  const fullReply = toTimeline(ev).find((e) => e.item.text === 'reply to queued agent');
  assert.equal(fullReply.turnOwner, 'rn-worker');

  const b = backendFor(ev);
  const got = await b.fetchAgentTimeline('a', { direction: 'tail', limit: 2 });
  const tailReply = got.entries.find((e) => e.item.text === 'reply to queued agent');
  assert.equal(tailReply?.turnOwner, 'rn-worker', 'tail read must match full rebuild for ownTurn delivered after boundary');
  assert.deepEqual(got, full(ev, 2));
});

test('idea-2842 M: same tail-window bug for queued owner input (reply must not lose turnOwner)', async () => {
  const { ev, add } = mk();
  add('input', { text: 'old', owner: true }); add('output', { text: 'old reply' }); add('turn_done');
  add('input', { text: 'busy', senderId: 'hub36' }); // sits just before the 400-event tail window
  const ownSeq = ev.length;
  add('input', { text: 'queued owner', owner: true, ownTurn: true }); // lands at from
  while (ev.length < ownSeq + 393) add('tool', { phase: 'call', id: `p${ev.length}`, name: 'x' });
  add('output', { text: 'finishing busy' });
  add('turn_done');
  add('inputs-consumed', { upTo: ownSeq });
  add('tool', { phase: 'call', id: 'after1', name: 'x' });
  add('tool', { phase: 'call', id: 'after2', name: 'y' });
  add('output', { text: 'reply to queued owner' });
  add('turn_done');

  const b = backendFor(ev);
  const got = await b.fetchAgentTimeline('a', { direction: 'tail', limit: 2 });
  const tailReply = got.entries.find((e) => e.item.text === 'reply to queued owner');
  assert.equal(tailReply?.turnOwner, 'owner');
  assert.deepEqual(got, full(ev, 2));
});

test('idea-2842 L: tail window starting at parked+queued regrows to recover owed ownership', async () => {
  const { ev, add } = mk();
  add('input', { text: 'old', owner: true }); add('output', { text: 'old reply' }); add('turn_done');
  add('input', { text: 'queued agent', senderId: 'rn-worker' });
  add('status', { status: 'queued' });
  const parkSeq = ev.length;
  add('status', { status: 'parked', queued: true });
  while (ev.length < parkSeq + 395) add('tool', { phase: 'call', id: `pk${ev.length}`, name: 'x' });
  add('status', { status: 'running' });
  add('output', { text: 'owed reply' });
  add('turn_done');

  const b = backendFor(ev);
  const got = await b.fetchAgentTimeline('a', { direction: 'tail', limit: 2 });
  const tailReply = got.entries.find((e) => e.item.text === 'owed reply');
  assert.equal(tailReply?.turnOwner, 'rn-worker');
  assert.deepEqual(got, full(ev, 2));
});

test('idea-2842 L: status parked clears turnOwner when idle-parked, but preserves owed ownership when queued', () => {
  // Normal (non-queued) parked is a boundary.
  {
    const { ev, add } = mk();
    add('input', { text: 'owner q', owner: true });
    add('output', { text: 'partial' });
    add('status', { status: 'parked' });
    add('input', { text: 'ping', senderId: 'hub36' });
    add('output', { text: 'ack' });
    add('turn_done');
    assert.deepEqual(owners(ev).filter(([t]) => t === 'partial' || t === 'ack'), [['partial', 'owner'], ['ack', 'hub36']]);
  }
  // Tagged parked+queued keeps owed ownership (both agent and owner).
  for (const [label, inputFields, expected] of [
    ['agent', { senderId: 'rn-worker' }, 'rn-worker'],
    ['owner', { owner: true }, 'owner'],
  ]) {
    const { ev, add } = mk();
    add('input', { text: 'queued q', ...inputFields });
    add('status', { status: 'queued' });
    add('status', { status: 'parked', queued: true });
    add('status', { status: 'running' });
    add('output', { text: 'owed reply' });
    add('turn_done');
    const reply = toTimeline(ev).find((e) => e.item.text === 'owed reply');
    assert.equal(reply.turnOwner, expected, `tagged parked+queued (${label})`);
  }
  // Untagged parked while queued without error (older runner) also keeps owed ownership (matches reduceTurn).
  {
    const { ev, add } = mk();
    add('input', { text: 'queued agent', senderId: 'rn-worker' });
    add('status', { status: 'queued' });
    add('status', { status: 'parked' });
    add('status', { status: 'running' });
    add('output', { text: 'owed reply' });
    add('turn_done');
    const reply = toTimeline(ev).find((e) => e.item.text === 'owed reply');
    assert.equal(reply.turnOwner, 'rn-worker', 'untagged parked while queued');
  }
  // _failJob's park (error then parked) IS a real end: next agent-only turn is not stuck on owner.
  {
    const { ev, add } = mk();
    add('input', { text: 'owner q', owner: true });
    add('status', { status: 'queued' });
    add('error', { message: 'failed to start' });
    add('status', { status: 'parked' });
    add('input', { text: 'ping', senderId: 'hub36' });
    add('output', { text: 'ack' });
    add('turn_done');
    assert.equal(toTimeline(ev).find((e) => e.item.text === 'ack').turnOwner, 'hub36');
  }
});

test('idea-2842 L: cancel followed by more same-turn output (no idle yet) keeps turnOwner', () => {
  for (const [label, inputFields, expected] of [
    ['owner', { owner: true }, 'owner'],
    ['agent', { senderId: 'rn-worker' }, 'rn-worker'],
  ]) {
    const { ev, add } = mk();
    add('input', { text: 'q', ...inputFields });
    add('output', { text: 'before cancel' });
    add('cancel', {});
    add('output', { text: 'after cancel' });
    const rows = toTimeline(ev).filter((e) => e.item.type === 'assistant_message');
    assert.ok(rows.length > 0);
    assert.ok(rows.every((e) => e.turnOwner === expected), `${label}: ${JSON.stringify(rows)}`);
  }
  // Also with a mid-turn steer relay after cancel on an owner turn.
  {
    const { ev, add } = mk();
    add('input', { text: 'owner q', owner: true });
    add('output', { text: 'before' });
    add('cancel', {});
    add('input', { text: 'relay', senderId: 'hub36', steerOnly: true });
    add('output', { text: 'after' });
    const rows = toTimeline(ev).filter((e) => e.item.type === 'assistant_message');
    assert.ok(rows.every((e) => e.turnOwner === 'owner'));
  }
});

test('idea-3196: same-turn duplicate open tool call ids pair results FIFO without clobbering; cross-turn reuse targets new call', () => {
  // Same turn, two simultaneously open calls with the same bare id:
  // non-terminal update peeks oldest; terminal results close oldest then newest in order.
  {
    const { ev, add } = mk();
    add('input', { text: 'q', owner: true });
    add('tool', { phase: 'call', id: 'dup', name: 'first' });
    add('tool', { phase: 'call', id: 'dup', name: 'second' });
    add('tool', { phase: 'update', id: 'dup', status: 'in_progress' });
    add('tool', { phase: 'result', id: 'dup', isError: true });
    add('tool', { phase: 'result', id: 'dup', status: 'completed' });
    add('turn_done');
    const calls = toTimeline(ev).filter((e) => e.item.type === 'tool_call');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].item.name, 'first');
    assert.equal(calls[0].item.status, 'failed');
    assert.equal(calls[1].item.name, 'second');
    assert.equal(calls[1].item.status, 'completed');
  }
  // Real OpenCode pattern (rn-1305eddea4c4): status lost cuts turn 0 leaving shell_4 open,
  // then turn 2 reuses shell_4. Turn 2 updates MUST land on turn 2's call, not the dead turn 0 call.
  {
    const { ev, add } = mk();
    add('input', { text: 'q1', owner: true });
    add('tool', { phase: 'call', id: 'shell_4', name: 'old-shell' });
    add('status', { status: 'lost', resume: true });
    add('input', { text: 'Continue.', resume: true });
    add('tool', { phase: 'call', id: 'shell_4', name: 'new-shell' });
    add('tool', { phase: 'update', id: 'shell_4', status: 'completed' });
    add('turn_done');
    const calls = toTimeline(ev).filter((e) => e.item.type === 'tool_call');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].item.name, 'old-shell');
    assert.equal(calls[0].item.status, 'running');
    assert.equal(calls[1].item.name, 'new-shell');
    assert.equal(calls[1].item.status, 'completed');
  }
  // Late duplicate terminal result after all open calls closed still attaches to the last closed call.
  {
    const { ev, add } = mk();
    add('input', { text: 'q', owner: true });
    add('tool', { phase: 'call', id: 'dup', name: 'first' });
    add('tool', { phase: 'call', id: 'dup', name: 'second' });
    add('tool', { phase: 'result', id: 'dup', status: 'completed' });
    add('tool', { phase: 'result', id: 'dup', status: 'completed' });
    const lateSeq = ev.length;
    add('tool', { phase: 'update', id: 'dup', status: 'completed' });
    const calls = toTimeline(ev).filter((e) => e.item.type === 'tool_call');
    assert.equal(calls[1].seqEnd, lateSeq);
  }
});

test('Solid327 L1: turn_done while status queued is not a clean window boundary', async () => {
  // Case A: status: queued is inside the initial 400-event tail window before turn_done, with an earlier error before the window.
  {
    const { ev, add } = mk();
    add('input', { text: 'old', owner: true });
    add('output', { text: 'old reply' });
    add('turn_done');
    add('input', { text: 'owner q', owner: true });
    add('error', { message: 'boom' }); // sits before the 400-event tail window; makes untagged parked NOT owed
    const startSeq = ev.length;
    add('status', { status: 'queued' });
    add('turn_done');
    add('input', { text: 'agent q', senderId: 'rn-agent-x' });
    add('status', { status: 'parked' }); // untagged parked
    while (ev.length < startSeq + 397) add('tool', { phase: 'call', id: `q${ev.length}`, name: 'x' });
    add('output', { text: 'reply after park' });
    add('turn_done');

    const b = backendFor(ev);
    const got = await b.fetchAgentTimeline('a', { direction: 'tail', limit: 2 });
    assert.deepEqual(got, full(ev, 2));
    assert.ok(b.calls.length > 1, 'must regrow past turn_done while queued');
  }
  // Case B: status: queued sits just before the 400-event tail window; window starts at turn_done followed by untagged parked.
  {
    const { ev, add } = mk();
    add('input', { text: 'old', owner: true });
    add('output', { text: 'old reply' });
    add('turn_done');
    add('input', { text: 'owner q', owner: true });
    add('status', { status: 'queued' }); // sits just before the 400-event tail window
    const startSeq = ev.length;
    add('turn_done');
    add('input', { text: 'agent q', senderId: 'rn-agent-x' });
    add('status', { status: 'parked' }); // untagged parked (owed in full fold because isQueued survived turn_done)
    while (ev.length < startSeq + 397) add('tool', { phase: 'call', id: `r${ev.length}`, name: 'x' });
    add('output', { text: 'owed reply' });
    add('turn_done');

    const b = backendFor(ev);
    const got = await b.fetchAgentTimeline('a', { direction: 'tail', limit: 2 });
    const reply = got.entries.find((e) => e.item.text === 'owed reply');
    assert.equal(reply?.turnOwner, 'rn-agent-x');
    assert.deepEqual(got, full(ev, 2));
    assert.ok(b.calls.length > 1, 'must regrow when pre-window queued could make untagged park owed');
  }
});

test('Solid327 L2: owed park clears tool pairing state so a new process call receives its own result', () => {
  // Single open call before owed park, then same id after owed park: result lands on the new call.
  {
    const { ev, add } = mk();
    add('input', { text: 'q', owner: true });
    add('tool', { phase: 'call', id: 'dup', name: 'dead-proc-call' });
    add('status', { status: 'parked', queued: true });
    add('tool', { phase: 'call', id: 'dup', name: 'new-proc-call' });
    add('tool', { phase: 'result', id: 'dup', status: 'completed' });
    add('turn_done');
    const calls = toTimeline(ev).filter((e) => e.item.type === 'tool_call');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].item.name, 'dead-proc-call');
    assert.equal(calls[0].item.status, 'running');
    assert.equal(calls[1].item.name, 'new-proc-call');
    assert.equal(calls[1].item.status, 'completed');
  }
  // Pre-existing collision queue before owed park is also cleared.
  {
    const { ev, add } = mk();
    add('input', { text: 'q', owner: true });
    add('tool', { phase: 'call', id: 'dup', name: 'dead-1' });
    add('tool', { phase: 'call', id: 'dup', name: 'dead-2' });
    add('status', { status: 'parked', queued: true });
    add('tool', { phase: 'call', id: 'dup', name: 'alive' });
    add('tool', { phase: 'result', id: 'dup', status: 'completed' });
    add('turn_done');
    const calls = toTimeline(ev).filter((e) => e.item.type === 'tool_call');
    assert.equal(calls.length, 3);
    assert.equal(calls[0].item.status, 'running');
    assert.equal(calls[1].item.status, 'running');
    assert.equal(calls[2].item.name, 'alive');
    assert.equal(calls[2].item.status, 'completed');
  }
});

test('Solid327 L3: repeated terminal update on a finished tool call does not overwrite its status or error', () => {
  // Completed call followed by a stray failed update stays completed without an error.
  {
    const { ev, add } = mk();
    add('input', { text: 'q', owner: true });
    add('tool', { phase: 'call', id: 'c1', name: 'run' });
    add('tool', { phase: 'result', id: 'c1', status: 'completed' });
    const dupSeq = ev.length;
    add('tool', { phase: 'update', id: 'c1', status: 'failed' });
    add('turn_done');
    const calls = toTimeline(ev).filter((e) => e.item.type === 'tool_call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].item.status, 'completed');
    assert.equal(calls[0].item.error, undefined);
    assert.equal(calls[0].seqEnd, dupSeq);
  }
  // Failed call followed by a stray completed update stays failed with its error intact.
  {
    const { ev, add } = mk();
    add('input', { text: 'q', owner: true });
    add('tool', { phase: 'call', id: 'c2', name: 'run' });
    add('tool', { phase: 'update', id: 'c2', status: 'failed' });
    const dupSeq = ev.length;
    add('tool', { phase: 'update', id: 'c2', status: 'completed' });
    add('turn_done');
    const calls = toTimeline(ev).filter((e) => e.item.type === 'tool_call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].item.status, 'failed');
    assert.equal(calls[0].item.error, 'tool failed');
    assert.equal(calls[0].seqEnd, dupSeq);
  }
});
