import { failedCompactRetry } from "./helpers/compact-retry.mjs";
import './helpers/clean-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner } from '../runner/runner.mjs';
import { createServer } from '../runner/server.mjs';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { createLeadHandoffCoordinator, getHandoffPacketPath } from '../server/lead-handoff.mjs';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'vs-u8-3186-'));
const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function barrier() {
  let release;
  let reached;
  const arrived = new Promise((r) => { reached = r; });
  const gate = new Promise((r) => { release = r; });
  return {
    arrived,
    release,
    wait: async () => { reached(); await gate; },
  };
}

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
  adapters: {
    claude: createClaudeAdapter({ spawnImpl, mcp: false }),
    opencode: createClaudeAdapter({ spawnImpl, mcp: false }),
  },
  maxLive: 16,
  parkGraceMs: 60_000,
  turnCaps: { claude: 10, opencode: 10 },
  ...extra,
});

function cleanup(t, dir, r, srv) {
  t.after(async () => {
    if (srv) await new Promise((res) => srv.close(res));
    if (r) r.shutdown();
    await tick(20);
    rmSync(dir, { recursive: true, force: true });
  });
}

// ── Race 1: bg-wake / wake starts a turn on a retired or mid-swap lead ──
test('idea-3186 Race 1 (M1): bg-wake does not start a turn on a mid-swap or retired lead; abandoned swap does not lose deferred bg-wake', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s, { parkGraceMs: 60_000 });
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

  // Start a vs.swap-if-idle swap (lead2 is booting -> lead1 is mid-swap before retirement)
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

  // Direct bg-wake send during the swap window is refused with 409 + inSwap
  assert.throws(
    () => r.send(lead1, 'background work exited', { origin: 'bg-wake' }),
    (err) => err.status === 409 && err.inSwap === true && /retired|swapping/i.test(err.message),
  );
  assert.deepEqual(s.textsOf(lead1), ['boot1'], 'mid-swap lead1 must not start a bg-wake turn');

  // M1: _wakeAfterBackground defers while mid-swap; if the swap is abandoned (lead2 finishes booting without retiring lead1),
  // the deferred bg-wake is delivered instead of lost.
  const entry1 = r.live.get(lead1);
  assert.ok(entry1, 'lead1 is still live');
  entry1.heldWork = [{ pid: 1234, cmd: 'sleep 1' }];
  r._wakeAfterBackground(lead1, entry1);
  assert.ok(entry1.heldWork, 'heldWork stays armed while swap is in flight');
  assert.deepEqual(s.textsOf(lead1), ['boot1']);
  // Swap abandoned: lead2 finishes booting without retiring lead1; deferred timer (<=250ms) retries and delivers wake
  s.childOf(lead2).finish();
  await tick(350);
  assert.ok(s.textsOf(lead1).some((txt) => /Background work/i.test(txt)), 'abandoned swap must still deliver deferred bg-wake');
  s.childOf(lead1).finish();
  await tick();

  // After retirement, bg-wake is permanently refused
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });
  assert.throws(
    () => r.send(lead1, 'background work exited after retire', { origin: 'bg-wake' }),
    (err) => err.status === 409 && !err.inSwap && /retired|swapping/i.test(err.message),
  );
});

// ── Race 2 (H3): metered resume() refuses only a lead caught mid-swap, not every retired lead ──
test('idea-3186 Race 2 (H3): metered resume() refuses when lead enters mid-swap during budget await, but allows retired lead not mid-swap', async (t) => {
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

  // Park lead1 so resume() will try to revive it
  r.park(lead1);
  assert.equal(r.live.has(lead1), false);

  // Inject deterministic barrier in _withBudget (simulating async metered checkPoolBudget)
  const b = barrier();
  const origWithBudget = r._withBudget.bind(r);
  r._withBudget = (_id, _model, apply) => b.wait().then(apply);

  const resumePromise = r.resume(lead1);
  await b.arrived;

  // While resume() is suspended at the budget await, a One Chat swap starts for lead1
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

  b.release();
  const resumed = await resumePromise;
  assert.equal(resumed, false, 'resume() must return false when lead is caught mid-swap');
  assert.equal(r.live.has(lead1), false, 'mid-swap lead1 must not be resumed');
  assert.equal(r.queue.some((j) => j.id === lead1), false, 'mid-swap lead1 must not be queued');

  // Once lead1 is retired (no longer mid-swap), resume() is allowed again (H3)
  r._withBudget = origWithBudget;
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });
  const resumedRetired = await r.resume(lead1);
  assert.equal(resumedRetired, true, 'retired lead not mid-swap must still be resumable');
  s.childOf(lead2).finish();
});

// ── Race 3: failed spawnSuccessor in auto-250 / hard-300 leaves stamps/sets stuck ──
test('idea-3186 Race 3: auto-250 and hard-300 roll back in-memory set and label stamp when spawnSuccessor fails', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkt = getHandoffPacketPath('sq', 'feat', dir);
  mkdirSync(path.dirname(pkt), { recursive: true });
  writeFileSync(pkt, '# Handoff packet\n', 'utf8');
  const profilesPath = path.join(dir, 'profiles.json');
  writeFileSync(profilesPath, JSON.stringify({
    profiles: [{ name: 'Lead - Claude', provider: 'claude', model: 'claude-sonnet-4-6', role: 'lead' }],
  }), 'utf8');

  for (const [stage, tokens, labelKey] of [
    ['auto-250', 260_000, 'handoff-auto-250'],
    ['hard-300', 310_000, 'handoff-hard-300'],
  ]) {
    const agents = new Map();
    const lead = {
      id: `rn-lead-${stage}`,
      title: 'FEAT ord1',
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      cwd: dir,
      status: 'idle',
      usage: { inputTokens: tokens, outputTokens: 0 },
      labels: { ...failedCompactRetry, team: 'sq', lane: 'feat', role: 'lead', ord: '1', profile: 'Lead - Claude' },
    };
    agents.set(lead.id, lead);
    let createAttempt = 0;
    const clearBarrier = barrier();
    let blockedClear = false;
    const coord = createLeadHandoffCoordinator({
      rootDir: dir,
      baseHome: dir,
      profilesPath,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels, title) => {
        const a = agents.get(id);
        if (!a) return;
        // M2: pause during the rollback label clear to prove the in-memory claim is still held until the clear finishes.
        if (labels && labels[labelKey] === '' && !blockedClear) {
          blockedClear = true;
          await clearBarrier.wait();
        }
        if (labels) a.labels = { ...a.labels, ...labels };
        if (title) a.title = title;
      },
      createAgent: async (req) => {
        createAttempt += 1;
        if (createAttempt === 1) throw new Error('transient spawn failure');
        const created = { id: `rn-succ-${stage}`, title: req.title, provider: req.provider, model: req.model, cwd: req.cwd, status: 'idle', labels: { ...req.labels } };
        agents.set(created.id, created);
        return created;
      },
      sendMessage: async () => {},
      reownWatches: async () => ({ reowned: [] }),
    });

    const firstPromise = coord.evaluateLead(lead);
    await clearBarrier.arrived;
    // Concurrent tick while rollback label clear is awaited MUST still see the in-memory claim (M2)
    const concurrent = await coord.evaluateLead({ ...lead, labels: { ...lead.labels, [labelKey]: '' } });
    assert.equal(concurrent.triggered, false, `${stage}: in-memory claim must stay held until label clear completes`);
    clearBarrier.release();
    await assert.rejects(() => firstPromise, /transient spawn failure/);
    assert.equal(lead.labels[labelKey] || '', '', `${stage}: stamp ${labelKey} must be cleared after failed spawn`);

    // Retry must succeed instead of being permanently stuck at triggered: false
    const second = await coord.evaluateLead(lead);
    assert.equal(second.triggered, true, `${stage}: retry after failed spawn must trigger handoff`);
    assert.equal(second.successorId, `rn-succ-${stage}`);
  }
});

// ── Race 4: successor create commits after coordinator aborts/dies during budget await ──
test('idea-3186 Race 4: POST /agents does not commit runner.create if client disconnects during budget await', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s);
  const b = barrier();
  const srv = createServer(r, {
    token: 'admin-tok',
    checkBudget: async () => { await b.wait(); },
  });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const { port } = srv.address();
  cleanup(t, dir, r, srv);

  const ac = new AbortController();
  const reqPromise = fetch(`http://127.0.0.1:${port}/agents`, {
    method: 'POST',
    signal: ac.signal,
    headers: { authorization: 'Bearer admin-tok', 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'opencode',
      model: 'xai/grok-4',
      cwd: process.cwd(),
      prompt: 'successor',
      meta: { team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2' } },
    }),
  }).catch((e) => e);

  await b.arrived;
  // Coordinator dies / aborts the HTTP request while budget check is in flight
  ac.abort();
  await reqPromise;
  // Wait for server socket close event to propagate
  await tick(40);
  b.release();
  await tick(40);

  assert.equal(r.list().length, 0, 'aborted POST /agents must not create an orphan successor');
});

// ── Race 5: eviction-as-rollback leaves inherited parents/watches on dead successor ──
test('idea-3186 Race 5: evicting a dead pending successor rolls back inherited workers and watches to oldLead', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkt = getHandoffPacketPath('sq', 'feat', dir);
  mkdirSync(path.dirname(pkt), { recursive: true });
  writeFileSync(pkt, '# Handoff packet\n', 'utf8');
  const profilesPath = path.join(dir, 'profiles.json');
  writeFileSync(profilesPath, JSON.stringify({
    profiles: [{ name: 'Lead - Claude', provider: 'claude', model: 'claude-sonnet-4-6', role: 'lead' }],
  }), 'utf8');

  const agents = new Map();
  const lead = {
    id: 'rn-lead-1',
    title: 'FEAT ord1',
    provider: 'claude',
    model: 'claude-sonnet-4-6',
    cwd: dir,
    status: 'idle',
    labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1', profile: 'Lead - Claude' },
  };
  const worker = {
    id: 'rn-worker-1',
    title: 'Worker 1',
    provider: 'claude',
    model: 'claude-sonnet-4-6',
    cwd: dir,
    status: 'running',
    parentAgentId: lead.id,
    labels: { team: 'sq', lane: 'feat', role: 'worker', 'vs.parent': lead.id },
  };
  const movedWorker = {
    id: 'rn-worker-moved',
    title: 'Worker Moved',
    provider: 'claude',
    model: 'claude-sonnet-4-6',
    cwd: dir,
    status: 'running',
    parentAgentId: lead.id,
    labels: { team: 'sq', lane: 'feat', role: 'worker', 'vs.parent': lead.id },
  };
  agents.set(lead.id, lead);
  agents.set(worker.id, worker);
  agents.set(movedWorker.id, movedWorker);

  const watchOwners = new Map([['w-1', lead.id]]);
  const reownCalls = [];
  let seq = 0;
  const coord = createLeadHandoffCoordinator({
    rootDir: dir,
    baseHome: dir,
    profilesPath,
    listAgents: async () => [...agents.values()],
    getAgent: async (id) => agents.get(id) ?? null,
    setLabels: async (id, labels, title) => {
      const a = agents.get(id);
      if (!a) return;
      if (labels) {
        a.labels = { ...a.labels, ...labels };
        if (labels['vs.parent']) a.parentAgentId = labels['vs.parent'];
      }
      if (title) a.title = title;
    },
    createAgent: async (req) => {
      seq += 1;
      const created = { id: `rn-succ-${seq}`, title: req.title, provider: req.provider, model: req.model, cwd: req.cwd, status: 'idle', labels: { ...req.labels } };
      agents.set(created.id, created);
      return created;
    },
    sendMessage: async () => {},
    reownWatches: async ({ from, to }) => {
      reownCalls.push({ from, to });
      const reowned = [];
      for (const [wid, owner] of watchOwners.entries()) {
        if (owner === from) { watchOwners.set(wid, to); reowned.push(wid); }
      }
      return { reowned };
    },
  });

  // First handoff spawns succ-1 (pending confirmation), moves workers + watch to succ-1
  const first = await coord.triggerSelfHandoff(lead, { retireImmediately: false });
  assert.equal(first.successorId, 'rn-succ-1');
  assert.equal(worker.labels['vs.parent'], 'rn-succ-1');
  assert.equal(movedWorker.labels['vs.parent'], 'rn-succ-1');
  assert.equal(watchOwners.get('w-1'), 'rn-succ-1');

  // L1: movedWorker has since moved to a newer lead before succ-1 is evicted
  movedWorker.labels['vs.parent'] = 'rn-other-lead';
  movedWorker.parentAgentId = 'rn-other-lead';

  // succ-1 dies (archived) before confirmTakeover
  agents.get('rn-succ-1').archivedAt = new Date().toISOString();

  // Retry handoff evicts succ-1 and spawns succ-2: worker and watch must end up on succ-2, while movedWorker stays on rn-other-lead
  const second = await coord.triggerSelfHandoff(lead, { retireImmediately: false });
  assert.equal(second.successorId, 'rn-succ-2');
  assert.equal(worker.labels['vs.parent'], 'rn-succ-2', 'worker must be rolled back and transferred to succ-2');
  assert.equal(movedWorker.labels['vs.parent'], 'rn-other-lead', 'L1: worker moved to another lead must not be pulled back');
  assert.equal(watchOwners.get('w-1'), 'rn-succ-2', 'watch must be rolled back and transferred to succ-2');
});

// ── Race 6: dedupe settle runs before profile check in triggerSelfHandoff ──
test('idea-3186 Race 6: triggerSelfHandoff validates explicit profile before settleDeduped', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkt = getHandoffPacketPath('sq', 'feat', dir);
  mkdirSync(path.dirname(pkt), { recursive: true });
  writeFileSync(pkt, '# Handoff packet\n', 'utf8');
  const profilesPath = path.join(dir, 'profiles.json');
  writeFileSync(profilesPath, JSON.stringify({
    profiles: [{ name: 'Lead - Claude', provider: 'claude', model: 'claude-sonnet-4-6', role: 'lead' }],
  }), 'utf8');

  const agents = new Map();
  const lead = {
    id: 'rn-lead-1',
    title: 'FEAT ord1',
    provider: 'claude',
    model: 'claude-sonnet-4-6',
    cwd: dir,
    status: 'idle',
    labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1', profile: 'Lead - Claude' },
  };
  agents.set(lead.id, lead);

  const coord = createLeadHandoffCoordinator({
    rootDir: dir,
    baseHome: dir,
    profilesPath,
    listAgents: async () => [...agents.values()],
    getAgent: async (id) => agents.get(id) ?? null,
    setLabels: async (id, labels, title) => {
      const a = agents.get(id);
      if (!a) return;
      if (labels) {
        a.labels = { ...a.labels, ...labels };
        if (labels['vs.parent']) a.parentAgentId = labels['vs.parent'];
      }
      if (title) a.title = title;
    },
    createAgent: async (req) => {
      const created = { id: 'rn-succ-1', title: req.title, provider: req.provider, model: req.model, cwd: req.cwd, status: 'idle', labels: { ...req.labels } };
      agents.set(created.id, created);
      return created;
    },
    sendMessage: async () => {},
    reownWatches: async () => ({ reowned: [] }),
  });

  // First handoff creates pending succ-1 (lead is still role=lead)
  const first = await coord.triggerSelfHandoff(lead, { retireImmediately: false });
  assert.equal(first.pendingConfirmation, true);
  assert.equal(lead.labels.role, 'lead');

  // Bad explicit profile with retireImmediately: true MUST throw BEFORE settleDeduped retires lead!
  await assert.rejects(
    () => coord.triggerSelfHandoff(lead, { profile: 'Lead - DoesNotExist', retireImmediately: true }),
    /unknown|profile/i,
  );
  assert.equal(lead.labels.role, 'lead', 'bad profile request must not retire old lead via settleDeduped');
});

// ── u8-followups M2: retired lead bg-shell completion relays to live successor (or degrades safely) ──
test('u8-followups M2: retired lead bg-shell completion is relayed to the live successor and predecessor parks', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s, { parkGraceMs: 60_000 });
  cleanup(t, dir, r);

  const lead1 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot1',
    meta: { title: '(old) Feat1', team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1' } },
  });
  const lead2 = r.create({
    provider: 'claude',
    cwd: process.cwd(),
    prompt: 'boot2',
    meta: { title: 'Feat2', team: 'sq', lane: 'feat', role: 'lead', labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '2' } },
  });
  await tick();
  s.childOf(lead1).finish();
  s.childOf(lead2).finish();
  await tick();

  // Retire lead1 -> lead2 while lead1 is still live holding a background shell.
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });
  const entry1 = r.live.get(lead1);
  assert.ok(entry1, 'lead1 is still live before bg-wake');
  entry1.heldWork = [{ pid: 5555, name: 'bash', cmd: 'node --test test/foo.test.mjs' }];

  r._wakeAfterBackground(lead1, entry1);
  await tick();

  // lead1 must NOT receive a bg-wake turn and must park cleanly.
  assert.deepEqual(s.textsOf(lead1), ['boot1'], 'retired lead1 must not start a bg-wake turn');
  assert.equal(r.status(lead1).status, 'parked', 'retired lead1 should park after relaying');
  assert.equal(entry1.heldWork, null);
  const predBgWake = r.timeline(lead1).find((e) => e.type === 'bg-wake');
  assert.ok(predBgWake, 'lead1 logs bg-wake event');
  assert.equal(predBgWake.relayedTo, lead2, 'lead1 bg-wake records relayedTo successor');

  // lead2 (live successor) receives a clear notice naming lead1 and the finished command.
  const succTexts = s.textsOf(lead2);
  assert.equal(succTexts.length, 2, 'live successor must receive relayed bg-wake notice');
  assert.match(succTexts[1], new RegExp(lead1), 'relay notice names retired predecessor');
  assert.match(succTexts[1], /node --test test\/foo\.test\.mjs/, 'relay notice names finished background command');
  const succLastInput = r.timeline(lead2).filter((e) => e.type === 'input').at(-1);
  assert.equal(succLastInput?.origin, 'bg-wake');
  s.childOf(lead2).finish();
});

test('u8-followups M2: retired lead bg-shell completion with no live successor degrades safely without throwing or looping', async (t) => {
  const dir = tmp();
  const s = fakeSpawn();
  const r = boot(dir, s, { parkGraceMs: 60_000 });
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

  // Retire lead1 with NO live successor in the lane.
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1' } });
  const entry1 = r.live.get(lead1);
  assert.ok(entry1);
  entry1.heldWork = [{ pid: 6666, name: 'bash', cmd: 'make build' }];

  assert.doesNotThrow(() => r._wakeAfterBackground(lead1, entry1));
  await tick();

  assert.equal(entry1.heldWork, null);
  assert.equal(entry1.parkTimer, null, 'no retry timer left running');
  assert.deepEqual(s.textsOf(lead1), ['boot1'], 'retired lead1 must not start a bg-wake turn');
  assert.equal(r.status(lead1).status, 'parked', 'retired lead1 parks cleanly');
  const errEv = r.timeline(lead1).find((e) => e.type === 'error' && /no live successor/i.test(e.message ?? ''));
  assert.ok(errEv, 'logs safe notice when no live successor exists');
});
