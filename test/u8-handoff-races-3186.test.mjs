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
test('idea-3186 Race 1: bg-wake does not start a turn on a retired or mid-swap lead', async (t) => {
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

  // Start a vs.swap-if-idle swap (lead1 is now in _swapInFlight before retirement)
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
  s.childOf(lead2).finish();
  await tick();

  // Background work exits during the swap window -> _wakeAfterBackground calls send(..., { origin: 'bg-wake' })
  assert.throws(
    () => r.send(lead1, 'background work exited', { origin: 'bg-wake' }),
    (err) => err.status === 409 && /retired|swapping/i.test(err.message),
  );
  assert.deepEqual(s.textsOf(lead1), ['boot1'], 'mid-swap lead1 must not start a bg-wake turn');

  // Also after retirement
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });
  assert.throws(
    () => r.send(lead1, 'background work exited after retire', { origin: 'bg-wake' }),
    (err) => err.status === 409 && /retired|swapping/i.test(err.message),
  );
  assert.deepEqual(s.textsOf(lead1), ['boot1'], 'retired lead1 must not start a bg-wake turn');
});

// ── Race 2: metered resume() admits after budget await ──
test('idea-3186 Race 2: metered resume() refuses to admit when lead retires during budget await', async (t) => {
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

  // Park lead1 so resume() will try to revive it
  r.park(lead1);
  assert.equal(r.live.has(lead1), false);

  // Inject deterministic barrier in _withBudget (simulating async metered checkPoolBudget)
  const b = barrier();
  r._withBudget = (_id, _model, apply) => b.wait().then(apply);

  const resumePromise = r.resume(lead1);
  await b.arrived;

  // While resume() is suspended at the budget await, lead1 is retired to lead2
  r.updateMeta(lead1, { labels: { team: 'sq', lane: 'feat', role: 'former-lead', ord: '1', 'handoff-successor': lead2 } });

  b.release();
  const resumed = await resumePromise;
  assert.equal(resumed, false, 'resume() must return false when lead retired during budget await');
  assert.equal(r.live.has(lead1), false, 'retired lead1 must not be resumed');
  assert.equal(r.queue.some((j) => j.id === lead1), false, 'retired lead1 must not be queued');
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
      labels: { team: 'sq', lane: 'feat', role: 'lead', ord: '1', profile: 'Lead - Claude' },
    };
    agents.set(lead.id, lead);
    let createAttempt = 0;
    const coord = createLeadHandoffCoordinator({
      rootDir: dir,
      baseHome: dir,
      profilesPath,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels, title) => {
        const a = agents.get(id);
        if (!a) return;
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

    await assert.rejects(() => coord.evaluateLead(lead), /transient spawn failure/);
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
  agents.set(lead.id, lead);
  agents.set(worker.id, worker);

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

  // First handoff spawns succ-1 (pending confirmation), moves worker + watch to succ-1
  const first = await coord.triggerSelfHandoff(lead, { retireImmediately: false });
  assert.equal(first.successorId, 'rn-succ-1');
  assert.equal(worker.labels['vs.parent'], 'rn-succ-1');
  assert.equal(watchOwners.get('w-1'), 'rn-succ-1');

  // succ-1 dies (archived) before confirmTakeover
  agents.get('rn-succ-1').archivedAt = new Date().toISOString();

  // Retry handoff evicts succ-1 and spawns succ-2: worker and watch must end up on succ-2, NOT stranded on dead succ-1
  const second = await coord.triggerSelfHandoff(lead, { retireImmediately: false });
  assert.equal(second.successorId, 'rn-succ-2');
  assert.equal(worker.labels['vs.parent'], 'rn-succ-2', 'worker must be rolled back and transferred to succ-2');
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
