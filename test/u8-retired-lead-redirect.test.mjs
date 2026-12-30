import './helpers/clean-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner } from '../runner/runner.mjs';
import { createServer } from '../runner/server.mjs';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'vs-u8-2491-'));
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function fakeSpawn() {
  const calls = [];
  const byId = new Map();
  const impl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0, null); };
    child.push = (o) => child.stdout.write(JSON.stringify(o) + '\n');
    child.finish = () => child.push({ type: 'result', subtype: 'success' });
    child.texts = [];
    child.stdin.on('data', (b) => {
      for (const l of String(b).split('\n').filter(Boolean)) {
        try {
          const m = JSON.parse(l);
          if (m.type === 'user') {
            child.texts.push(typeof m.message?.content === 'string' ? m.message.content : m.message?.content?.map((c) => c.text).join(''));
          }
        } catch { /* not json */ }
      }
    });
    const agentId = opts?.env?.VS_AGENT_ID;
    setImmediate(() => child.push({ type: 'system', subtype: 'init', session_id: `sess-${calls.length}`, model: 'm' }));
    calls.push({ file, args, agentId, child });
    if (agentId) byId.set(agentId, child);
    return child;
  };
  impl.calls = calls;
  impl.textsOf = (id) => calls.filter((c) => c.agentId === id).flatMap((c) => c.child.texts);
  impl.childOf = (id) => byId.get(id);
  return impl;
}

const boot = (dir, spawnImpl) => new Runner({
  dir,
  adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) },
  maxLive: 16,
  parkGraceMs: 60_000,
  turnCaps: { claude: 10 },
});

function cleanup(t, dir, r, srv) {
  t.after(async () => {
    if (srv) await new Promise((res) => srv.close(res));
    r.shutdown();
    await tick(20);
    rmSync(dir, { recursive: true, force: true });
  });
}

test('idea-2491 (H1): agent sends to retired lead (live or archived) redirect to live successor; owner and server sends stay on addressed lead', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  cleanup(t, dir, r);

  const worker = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'bootw', meta: { team: 'sq', lane: 'feat', role: 'worker', labels: { team: 'sq', lane: 'feat', role: 'worker' } } });
  const lead1 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot1', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } } });
  const lead2 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot2', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2' } } });
  await tick();
  for (const id of [worker, lead1, lead2]) s.childOf(id).finish();
  await tick();

  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });

  // Another agent's send redirects to live successor
  const ackAgent = r.send(lead1, 'worker report', { senderId: worker });
  assert.equal(ackAgent.redirectedTo, lead2);
  await tick();
  s.childOf(lead2).finish();
  await tick();

  // A stale owner tab leaves a notice on the addressed lead until the owner explicitly resends.
  const ackOwner = r.send(lead1, 'owner hello', { owner: true });
  assert.equal(ackOwner.redirectedTo, undefined);
  assert.equal(ackOwner.undelivered, true);
  assert.deepEqual(r.undeliveredOwnerInputs('sq', 'feat').map(({ agentId, text }) => ({ agentId, text })), [
    { agentId: lead1, text: 'owner hello' },
  ]);

  const ackPing = r.send(lead1, 'server ping', { serverPing: true });
  assert.equal(ackPing.redirectedTo, undefined);
  await tick();
  s.childOf(lead1).finish();
  await tick();

  // Archived retired lead also redirects agent sends to live successor instead of throwing "not running"
  r.archive(lead1);
  const ackArchived = r.send(lead1, 'after archive', { senderId: worker });
  assert.equal(ackArchived.redirectedTo, lead2);
  await tick();
  s.childOf(lead2).finish();
  await tick();

  assert.deepEqual(s.textsOf(lead1), ['boot1', 'server ping']);
  assert.deepEqual(s.textsOf(lead2), ['boot2', 'worker report', 'after archive']);
});

test('idea-2491: chain of two handoffs (lead1 -> lead2 -> lead3) redirects agent sends to lead3', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  cleanup(t, dir, r);

  const worker = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'bootw', meta: { team: 'sq', lane: 'feat', role: 'worker', labels: { team: 'sq', lane: 'feat', role: 'worker' } } });
  const lead1 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot1', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } } });
  const lead2 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot2', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2' } } });
  const lead3 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot3', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '3' } } });
  await tick();
  for (const id of [worker, lead1, lead2, lead3]) s.childOf(id).finish();
  await tick();

  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });
  r.updateMeta(lead2, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '2', 'handoff-successor': lead3 } });

  const ack = r.send(lead1, 'across two handoffs', { senderId: worker });
  assert.equal(ack.redirectedTo, lead3);
  await tick();
  assert.deepEqual(s.textsOf(lead1), ['boot1']);
  assert.deepEqual(s.textsOf(lead2), ['boot2']);
  assert.deepEqual(s.textsOf(lead3), ['boot3', 'across two handoffs']);
});

test('idea-2491: retired lead with no live successor throws clear 409 error for agent sends; cycle does not loop; errored successor is not live (M1)', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  cleanup(t, dir, r);

  const worker = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'bootw', meta: { team: 'sq', lane: 'feat', role: 'worker', labels: { team: 'sq', lane: 'feat', role: 'worker' } } });
  const lead1 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot1', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } } });
  const lead2 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot2', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2' } } });
  await tick();
  for (const id of [worker, lead1, lead2]) s.childOf(id).finish();
  await tick();

  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });
  r.updateMeta(lead2, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '2', 'handoff-successor': lead1 } });

  assert.throws(
    () => r.send(lead1, 'nobody home', { senderId: worker }),
    (err) => /retired and has no live successor/.test(err.message) && err.status === 409,
  );
  assert.deepEqual(s.textsOf(lead1), ['boot1']);
  assert.deepEqual(s.textsOf(lead2), ['boot2']);

  // M1: a successor in status 'error' must not be counted as live
  const leadErr = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'bootErr', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '3' } } });
  await tick();
  r.live.get(leadErr).status = 'error';
  r.store.append(leadErr, 'status', { status: 'error' });
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': leadErr } });
  assert.equal(r.status(leadErr).status, 'error');
  assert.throws(
    () => r.send(lead1, 'to errored successor', { senderId: worker }),
    (err) => /retired and has no live successor/.test(err.message) && err.status === 409,
  );
});

test('idea-2491: clientMsgId deduplicates across redirect (old lead then new lead) so message lands once', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  cleanup(t, dir, r);

  const worker = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'bootw', meta: { team: 'sq', lane: 'feat', role: 'worker', labels: { team: 'sq', lane: 'feat', role: 'worker' } } });
  const lead1 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot1', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } } });
  const lead2 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot2', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2' } } });
  await tick();
  for (const id of [worker, lead1, lead2]) s.childOf(id).finish();
  await tick();
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });

  const ack1 = r.send(lead1, 'once only', { senderId: worker, clientMsgId: 'msg-dedupe-1' });
  assert.equal(ack1.redirectedTo, lead2);
  // Retry to old lead
  const ack2 = r.send(lead1, 'once only', { senderId: worker, clientMsgId: 'msg-dedupe-1' });
  assert.equal(ack2.redirectedTo, lead2);
  // Retry directly to new lead with same clientMsgId
  const ack3 = r.send(lead2, 'once only', { senderId: worker, clientMsgId: 'msg-dedupe-1' });
  assert.equal(ack3.redirectedTo, undefined);
  await tick();
  assert.deepEqual(s.textsOf(lead2), ['boot2', 'once only']);
});

test('idea-2491: live successor sending to its own retired predecessor is allowed (handoff question); steerOnly does not redirect', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  cleanup(t, dir, r);

  const lead1 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot1', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } } });
  const lead2 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot2', meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2' } } });
  await tick();
  s.childOf(lead1).finish();
  s.childOf(lead2).finish();
  await tick();
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });

  // Live successor asking predecessor a question stays on lead1
  const ackQ = r.send(lead1, 'where is the branch?', { senderId: lead2 });
  assert.equal(ackQ.redirectedTo, undefined);
  await tick();
  assert.deepEqual(s.textsOf(lead1), ['boot1', 'where is the branch?']);
  assert.deepEqual(s.textsOf(lead2), ['boot2']);

  // steerOnly to lead1 does not redirect to lead2
  const ackSteer = r.send(lead1, 'steer note', { steerOnly: true, serverPing: true });
  assert.equal(ackSteer.redirectedTo, undefined);
  assert.equal(ackSteer.delivered, true);
  assert.deepEqual(s.textsOf(lead2), ['boot2']);
});

test('idea-2491: HTTP POST /agents/:id/input redirects retired lead and refuses cross-Squad handoff-successor tamper', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  const srv = createServer(r, 'admin-tok');
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const { port } = srv.address();
  cleanup(t, dir, r, srv);

  const worker = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'bootw', meta: { team: 'sqA', lane: 'feat', role: 'worker', labels: { team: 'sqA', lane: 'feat', role: 'worker' } } });
  const lead1 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot1', meta: { team: 'sqA', lane: 'feat', role: 'lead', labels: { team: 'sqA', lane: 'feat', role: 'lead', ord: '1' } } });
  const leadOtherSquad = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'bootB', meta: { team: 'sqB', lane: 'feat', role: 'lead', labels: { team: 'sqB', lane: 'feat', role: 'lead', ord: '2' } } });
  const lead2 = r.create({ provider: 'claude', cwd: process.cwd(), prompt: 'boot2', meta: { team: 'sqA', lane: 'feat', role: 'lead', labels: { team: 'sqA', lane: 'feat', role: 'lead', ord: '2' } } });
  await tick();
  for (const id of [worker, lead1, leadOtherSquad, lead2]) s.childOf(id).finish();
  await tick();
  // Even if handoff-successor points to another Squad, runner must ignore it and pick same-Squad lead2
  r.updateMeta(lead1, { labels: { team: 'sqA', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': leadOtherSquad } });

  const res = await fetch(`http://127.0.0.1:${port}/agents/${lead1}/input`, {
    method: 'POST',
    headers: { authorization: 'Bearer admin-tok', 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'via http', senderId: worker }),
  });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.redirectedTo, lead2);
  await tick();
  assert.deepEqual(s.textsOf(leadOtherSquad), ['bootB'], 'foreign-Squad lead must never receive redirected input');
  assert.deepEqual(s.textsOf(lead2), ['boot2', 'via http']);
});
