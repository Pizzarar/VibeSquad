import "./helpers/clean-env.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';

// E2 step 1 (bug-1206e, docs/lanes/bug-chaser/perf-1206e.md): a burst of roster SSE events is published to the store as ONE
// update per frame, not one per event, with the same final roster and archive ids as applying the events one by one.

let n = 0;
async function setup() {
  let es;
  globalThis.document = { hidden: false, addEventListener() {} };
  globalThis.window = { addEventListener() {} };
  globalThis.EventSource = class { constructor() { es = this; } close() {} };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ enabled: true, lanes: [] }) });
  const frames = [];
  globalThis.requestAnimationFrame = (f) => frames.push(f);
  globalThis.cancelAnimationFrame = () => {};
  const mod = await import(`../src/runnerBridge.ts?batch-${++n}`);
  const applied = [];
  const conn = [];
  mod.startRunnerBridge((agents, archived, snapshot) => applied.push({ agents, archived, snapshot }), (c) => conn.push(['conn', c, applied.length]));
  await new Promise((r) => setImmediate(r));
  const send = (o) => es.onmessage({ data: JSON.stringify(o) });
  const frame = () => frames.splice(0).forEach((f) => f());
  return { mod, applied, conn, send, frame };
}
const ag = (id, extra = {}) => ({ id, status: 'running', labels: {}, ...extra });

test('N roster events in one burst -> one publish with the same final roster as one-by-one', async () => {
  const { mod, applied, send, frame } = await setup();
  const events = [
    { kind: 'roster', agents: [ag('rn-a'), ag('rn-b'), ag('rn-c')] },
    { kind: 'agent', agent: ag('rn-a', { status: 'idle' }) },
    { kind: 'tools', agentId: 'rn-b', openToolSince: 5, openToolName: 'Bash', openToolTimeoutMs: null },
    { kind: 'agent', agent: ag('rn-d') },
    { kind: 'remove', agentId: 'rn-c' },
    { kind: 'timeline', agentId: 'rn-a', seq: 1, type: 'x' },
    { kind: 'agent', agent: ag('rn-a', { status: 'running', title: 't' }) },
  ];
  send(events[0]);
  assert.equal(applied.length, 1, 'a snapshot publishes at once (rosterLoaded / deep links key off it)');
  for (const e of events.slice(1)) send(e);
  assert.equal(applied.length, 1, 'nothing published mid-burst');
  frame();
  assert.equal(applied.length, 2, 'the whole burst is one publish');
  let ref = new Map();
  for (const e of events) ref = mod.reduceRunnerRoster(ref, e) ?? ref;
  assert.deepEqual(applied[1].agents, [...ref.values()]);
  assert.deepEqual(applied[1].archived, ['rn-c']);
  assert.equal(applied[1].snapshot, false);
  frame();
  assert.equal(applied.length, 2, 'no empty publish');
});

test('a hidden window (no rAF) still publishes on the timer fallback', async () => {
  const { applied, send } = await setup();
  send({ kind: 'agent', agent: ag('rn-a') });
  send({ kind: 'agent', agent: ag('rn-b') });
  assert.equal(applied.length, 0);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(applied.length, 1);
  assert.deepEqual(applied[0].agents.map((a) => a.id), ['rn-a', 'rn-b']);
});

test('order kept: connected/disconnected and snapshots flush the pending batch first; remove then re-add still archives', async () => {
  const { applied, conn, send, frame } = await setup();
  send({ kind: 'agent', agent: ag('rn-a') });
  send({ kind: 'disconnected' });
  assert.deepEqual(conn.at(-1), ['conn', false, 1], 'the pending roster lands before the connection change');
  send({ kind: 'agent', agent: ag('rn-b') });
  send({ kind: 'remove', agentId: 'rn-a' });
  send({ kind: 'agent', agent: ag('rn-a', { status: 'idle' }) });
  assert.equal(applied.length, 2, 're-adding a pending remove publishes the remove first');
  assert.deepEqual(applied[1].archived, ['rn-a']);
  assert.deepEqual(applied[1].agents.map((a) => a.id), ['rn-b']);
  send({ kind: 'roster', agents: [ag('rn-z')] });
  assert.equal(applied.length, 4, 'snapshot flushes the batch before it, then publishes itself');
  assert.deepEqual(applied[2].agents.map((a) => a.id).sort(), ['rn-a', 'rn-b']);
  assert.equal(applied[3].snapshot, true);
  assert.deepEqual(applied[3].agents.map((a) => a.id), ['rn-z']);
});

test('unchanged agents keep object identity across publishes (store skips its per-agent compare)', async () => {
  const { applied, send, frame } = await setup();
  send({ kind: 'roster', agents: [ag('rn-a'), ag('rn-b')] });
  send({ kind: 'agent', agent: ag('rn-b', { status: 'idle' }) });
  frame();
  assert.equal(applied[1].agents[0], applied[0].agents[0]);
  assert.notEqual(applied[1].agents[1], applied[0].agents[1]);
});
