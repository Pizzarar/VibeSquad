import './helpers/clean-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner } from '../runner/runner.mjs';
import { createServer, writeDiscovery } from '../runner/server.mjs';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { RunnerClient } from '../server/backend/runner-client.mjs';
import { RunnerBackend } from '../server/backend/runner-backend.mjs';
import { sendPilotChat } from '../server/lead-handoff.mjs';
import { withReplyLane } from '../server/owner-replies.mjs';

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

const boot = (dir, spawnImpl, extra = {}) => new Runner({
  dir,
  adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) },
  maxLive: 16,
  parkGraceMs: 60_000,
  turnCaps: { claude: 10 },
  ...extra,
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

test('idea-3233 (H1/M1): agent send during swap redirects to booting successor; abandoned swap clears once successor finishes booting', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  cleanup(t, dir, r);

  const worker = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'bootw',
    meta: { team: 'sq', lane: 'feat', role: 'worker', labels: { team: 'sq', lane: 'feat', role: 'worker' } },
  });
  const lead1 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot1',
    meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } },
  });
  await tick();
  s.childOf(worker).finish();
  s.childOf(lead1).finish();
  await tick();

  // Predecessor is idle: swap spawn succeeds and strips vs.swap-if-idle from stored labels.
  // lead2 is still booting (running its initial turn) while finishLeadSuccessor has not yet retired lead1.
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

  // Another agent sending to lead1 during the swap window redirects to lead2
  const ack = r.send(lead1, 'during swap gap', { senderId: worker });
  assert.equal(ack.redirectedTo, lead2);
  s.childOf(lead2).finish();
  await tick();
  s.childOf(lead2).finish();
  await tick();
  assert.deepEqual(s.textsOf(lead1), ['boot1']);
  assert.deepEqual(s.textsOf(lead2), ['boot2', 'during swap gap']);

  // M1: if finishLeadSuccessor never ran (tab closed) and lead2 is now idle while lead1 is still role=lead,
  // the in-flight mark has ended: lead1 is no longer redirected and can resume if parked.
  const ackAfter = r.send(lead1, 'after abandoned swap', { senderId: worker });
  assert.equal(ackAfter.redirectedTo, undefined, 'abandoned swap must not keep redirecting lead1');
  await tick();
  s.childOf(lead1).finish();
  await tick();
  r.park(lead1);
  assert.equal(await r.resume(lead1), true, 'lead1 must be resumable after abandoned swap');
});

test('H1: owner One Chat message during a swap arrives once and is reported as accepted (no 503, no double delivery)', async (t) => {
  const baseHome = tmp();
  const runnerDir = path.join(baseHome, 'runner', 'agents');
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = baseHome;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  writeFileSync(path.join(baseHome, 'teams.json'), JSON.stringify({
    teams: [{ id: 'sq', name: 'Sq', lanes: [{ id: 'feat', controller: 'one-chat' }] }],
  }));

  const s = fakeSpawn();
  const r = boot(runnerDir, s);
  const srv = createServer(r, { token: 'admin-tok' });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  writeDiscovery(baseHome, { port: srv.address().port, token: 'admin-tok' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home: baseHome, env: {} }), buildPrefix: async () => '' });
  cleanup(t, baseHome, r, srv);

  const lead1 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot1',
    meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } },
  });
  await tick();
  s.childOf(lead1).finish();
  await tick();

  // Swap starts (vs.swap-if-idle=1) and lead2 is booting; finishLeadSuccessor has not retired lead1 yet.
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
  await tick();

  const lead1Agent = (await backend.fetchAgent(lead1)).agent;
  const res = await sendPilotChat(
    lead1Agent,
    () => backend.listAgents(),
    'owner message during swap',
    (text, opts) => backend.sendAgentPrompt(lead1, text, { ...opts, owner: true, clientMsgId: 'oc-swap-1' }),
    { rootDir: baseHome, baseHome, clientMsgId: 'oc-swap-1' },
  );
  assert.equal(res.ok, true, 'One Chat owner input during swap must be accepted (never 503)');
  await tick();
  s.childOf(lead1).finish();
  s.childOf(lead2).finish();
  await tick();

  const lead1Hits = s.textsOf(lead1).filter((txt) => txt.includes('owner message during swap'));
  const lead2Hits = s.textsOf(lead2).filter((txt) => txt.includes('owner message during swap'));
  assert.equal(lead1Hits.length + lead2Hits.length, 1, 'message must arrive exactly once');
  assert.equal(lead1Hits.length, 1, 'owner message stays with addressed lead1');
  const savedReply = await withReplyLane({ teamId: 'sq', laneId: 'feat', baseHome }, (l) => l.reply);
  assert.equal(savedReply?.text, 'owner message during swap', 'reply lane recorded the accepted owner input');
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

test('u8-followups M1: _swapInFlight clears on successor first turn_done so later turns do not flip routing', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  cleanup(t, dir, r);

  const worker = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'bootw',
    meta: { team: 'sq', lane: 'feat', role: 'worker', labels: { team: 'sq', lane: 'feat', role: 'worker' } },
  });
  const lead1 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot1',
    meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } },
  });
  await tick();
  s.childOf(worker).finish();
  s.childOf(lead1).finish();
  await tick();

  // Start swap: lead2 boots, finishLeadSuccessor never retires lead1 (e.g. tab closed or retire failed).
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
  await tick();

  // Successor finishes its first turn (turn_done / idle). Nobody resolves lead1 while lead2 is idle.
  s.childOf(lead2).finish();
  await tick();

  // Successor starts a second turn (running again). Routing to lead1 must NOT flip back to lead2.
  r.send(lead2, 'second turn on lead2');
  await tick();
  assert.equal(r.status(lead2).status, 'running');
  assert.equal(r._resolveRetiredLeadTarget(lead1).inSwap, false, 'swap must have cleared when lead2 finished its first turn');

  const ack = r.send(lead1, 'for lead1 during lead2 turn 2', { senderId: worker });
  assert.equal(ack.redirectedTo, undefined, 'lead1 send must stay on lead1, not flip to lead2');
  await tick();
  assert.ok(s.textsOf(lead1).includes('for lead1 during lead2 turn 2'));
  assert.ok(!s.textsOf(lead2).includes('for lead1 during lead2 turn 2'));
  s.childOf(lead1).finish();
  s.childOf(lead2).finish();
});

test('u8-followups M1: _swapInFlight expires after swapInFlightMaxMs and bg-wake polling terminates cleanly', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  let fakeNow = 1_000_000;
  const r = boot(dir, s, { now: () => fakeNow, swapInFlightMaxMs: 50, parkGraceMs: 60_000 });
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

  // Start swap: lead2 stays stuck in its first turn (never finishes) and lead1 is never retired.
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
  await tick();
  assert.equal(r.status(lead2).status, 'running');
  assert.equal(r._resolveRetiredLeadTarget(lead1).inSwap, true, 'swap is active before deadline');

  // Arm a background-shell wake on lead1 while swap is in flight -> deferred.
  const entry1 = r.live.get(lead1);
  assert.ok(entry1);
  entry1.heldWork = [{ pid: 9001, cmd: 'npm test' }];
  r._wakeAfterBackground(lead1, entry1);
  assert.ok(entry1.heldWork, 'heldWork stays armed before swap deadline');
  assert.ok(entry1.parkTimer, 'deferral timer armed');
  assert.deepEqual(s.textsOf(lead1), ['boot1']);

  // Advance clock past swapInFlightMaxMs while lead2 is still running.
  fakeNow += 60;
  await tick(120);

  assert.equal(r._resolveRetiredLeadTarget(lead1).inSwap, false, 'swap must expire past swapInFlightMaxMs');
  assert.equal(entry1.heldWork, null, 'deferred bg-wake must fire once swap expires');
  assert.equal(entry1.parkTimer, null, 'bg-wake polling timer must terminate cleanly');
  assert.ok(s.textsOf(lead1).some((txt) => /Background work/i.test(txt)), 'lead1 receives deferred bg-wake after swap expiry');
  s.childOf(lead1).finish();
  s.childOf(lead2).finish();
});
