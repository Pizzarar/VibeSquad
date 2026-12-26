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

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'vs-u8-3233-'));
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

test('idea-3233: server refuses vs.swap-if-idle successor spawn with 409 when predecessor has a Send/turn in flight', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  const srv = createServer(r, 'admin-tok');
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const { port } = srv.address();
  cleanup(t, dir, r, srv);

  const lead1 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot1',
    meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } },
  });
  await tick();
  // lead1 is still running its turn (in-flight Send / active turn)
  const res = await fetch(`http://127.0.0.1:${port}/agents`, {
    method: 'POST',
    headers: { authorization: 'Bearer admin-tok', 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'claude',
      cwd: process.cwd(),
      prompt: 'successor prompt',
      meta: {
        team: 'sq',
        lane: 'feat',
        role: 'lead',
        labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2', 'vs.handoff-from': lead1, 'vs.swap-if-idle': '1' },
      },
    }),
  });
  assert.equal(res.status, 409, 'swap spawn must be refused with 409 while predecessor is busy');
  const body = await res.json();
  assert.match(body.error, /turn or send is in flight/i);
  assert.equal(r.list().length, 1, 'no duplicate successor created');
});

test('idea-3233: send arriving after vs.swap-if-idle spawn but before predecessor retirement redirects to successor', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  cleanup(t, dir, r);

  const lead1 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot1',
    meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } },
  });
  await tick();
  s.childOf(lead1).finish();
  await tick();

  // Predecessor is idle: swap spawn succeeds and strips vs.swap-if-idle from stored labels
  const lead2 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot2',
    meta: {
      team: 'sq',
      lane: 'feat',
      role: 'lead',
      labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2', 'vs.handoff-from': lead1, 'vs.swap-if-idle': '1' },
    },
  });
  assert.equal(r.status(lead2).meta.labels['vs.swap-if-idle'], undefined, 'vs.swap-if-idle is a create precondition, not persisted');
  await tick();
  s.childOf(lead2).finish();
  await tick();

  // Owner sends to lead1 BEFORE finishLeadSuccessor has retired lead1: must redirect to lead2!
  const ack = r.send(lead1, 'during swap gap', { owner: true });
  assert.equal(ack.redirectedTo, lead2);
  await tick();
  assert.deepEqual(s.textsOf(lead1), ['boot1']);
  assert.deepEqual(s.textsOf(lead2), ['boot2', 'during swap gap']);
});

test('idea-3233: worker joining after predecessor retires (or after swap spawn) is automatically re-pointed to live successor', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  cleanup(t, dir, r);

  const lead1 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot1',
    meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } },
  });
  const lead2 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot2',
    meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2' } },
  });
  await tick();
  s.childOf(lead1).finish();
  s.childOf(lead2).finish();
  await tick();

  // Retire lead1 -> lead2 (finishLeadSuccessor has already done its re-read)
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });

  // Late worker spawns with vs.parent = lead1 after finishLeadSuccessor's re-read
  const lateWorker = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'late work',
    meta: {
      team: 'sq',
      lane: 'feat',
      role: 'worker',
      labels: { team: 'sq', lane: 'feat', role: 'worker', 'vs.parent': lead1 },
    },
  });
  assert.equal(r.status(lateWorker).meta.labels['vs.parent'], lead2, 'late worker must be re-pointed to live successor');
});
