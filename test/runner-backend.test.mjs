import "./helpers/clean-env.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner } from '../runner/runner.mjs';
import { WORKTREE_CLEANUP_BUSY } from '../runner/lock.mjs';
import { createServer, writeDiscovery } from '../runner/server.mjs';
import { killTree } from '../runner/spawn.mjs';
import { RunnerClient } from '../server/backend/runner-client.mjs';
import { RunnerBackend, SPAWN_TIMING, isAutoArchivedAgent, isAutoArchivedWorker, isTurnProgressEvent, scanLogProgress, toTimeline, readRunnerAgentSync, newFoldState, feedFoldLine, finishFold } from '../server/backend/runner-backend.mjs';
import { getBackend } from '../server/backend/index.mjs';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'vs-rb-'));
const TOKEN = 'test-token';

// Fake provider: each send() emits status + output + turn_done.
function fakeAdapters() {
  const adapter = {
    start({ emit, systemPrompt, model }) {
      adapter.lastStart = { systemPrompt, model };
      return {
        send(text) {
          emit('status', { status: 'running' });
          emit('output', { text: `echo:${text}` });
          emit('turn_done', {});
          emit('status', { status: 'idle' });
        },
        cancel() {},
        kill() {},
      };
    },
  };
  return { claude: adapter, adapter };
}

async function boot({ token = TOKEN, maxBodyBytes } = {}) {
  const { claude, adapter } = fakeAdapters();
  const runner = new Runner({ dir: tmp(), adapters: { claude } });
  const server = createServer(runner, { token, maxBodyBytes });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const home = tmp();
  writeDiscovery(home, { port, token });
  const rc = new RunnerClient({ home });
  const backend = new RunnerBackend({ client: rc, buildPrefix: async (role) => (role ? `PREFIX[${role}]` : '') });
  return {
    runner, server, port, home, rc, backend, adapter,
    close: () => { server.close(); server.closeAllConnections?.(); },
  };
}

const spawnReq = (lane, over = {}) => ({
  config: { provider: 'claude', model: 'claude-haiku-5-5', cwd: process.cwd(), title: 'T', modeId: 'default' },
  initialPrompt: 'hi',
  labels: { team: 'vibesquad', lane, role: 'worker', ord: '2', profile: 'cheap', 'vs.x': 'y', ...over },
  env: {},
});

test('isTurnProgressEvent: classifies turn-progress vs non-progress events', () => {
  assert.equal(isTurnProgressEvent({ type: 'output' }), true);
  assert.equal(isTurnProgressEvent({ type: 'tool' }), true);
  assert.equal(isTurnProgressEvent({ type: 'usage' }), true);
  assert.equal(isTurnProgressEvent({ type: 'turn_done' }), true);
  assert.equal(isTurnProgressEvent({ type: 'status', status: 'running' }), true);
  assert.equal(isTurnProgressEvent({ type: 'status', status: 'idle' }), true);
  assert.equal(isTurnProgressEvent({ type: 'meta' }), false);
  assert.equal(isTurnProgressEvent({ type: 'stderr' }), false);
  assert.equal(isTurnProgressEvent({ type: 'raw' }), false);
  assert.equal(isTurnProgressEvent({ type: 'limit' }), false);
  assert.equal(isTurnProgressEvent({ type: 'status', status: 'starting' }), false);
  assert.equal(isTurnProgressEvent({ type: 'status', status: 'queued' }), false);
  assert.equal(isTurnProgressEvent({ type: 'status', status: 'parked' }), false);
  assert.equal(isTurnProgressEvent({ type: 'input' }), false);
  assert.equal(isTurnProgressEvent({ type: 'created' }), false);
  assert.equal(isTurnProgressEvent({ type: 'error' }), false);
  assert.equal(isTurnProgressEvent(null), false);
});

test('scanLogProgress: grows past 64KB to find the prompt (stops at the first input/created)', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'rn-big.jsonl');
    // A prompt at the very start, then >64KB of output: the prompt is found by growing the window.
    const lines = [JSON.stringify({ seq: 1, ts: 1000, type: 'input', text: 'go' })];
    const pad = 'x'.repeat(1024);
    for (let i = 0; i < 200; i++) lines.push(JSON.stringify({ seq: i + 2, ts: 2000 + i, type: 'output', text: pad }));
    writeFileSync(file, lines.join('\n') + '\n');
    assert.ok(statSync(file).size > 64 * 1024, 'log is larger than 64KB');
    const res = scanLogProgress(file);
    assert.equal(res.lastPromptAt, 1000, 'prompt is found by growing the window');
    assert.equal(res.lastProgressAt, 2000 + 199, 'most recent progress is read');
    // A prompt as the LAST event: stop there — no progress after it.
    const file2 = path.join(dir, 'rn-stop.jsonl');
    writeFileSync(file2, JSON.stringify({ seq: 1, ts: 3000, type: 'input', text: 'go' }) + '\n');
    const res2 = scanLogProgress(file2);
    assert.equal(res2.lastPromptAt, 3000);
    assert.equal(res2.lastProgressAt, null, 'no progress after the prompt');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanLogProgress: grows past a 100KB prompt line and past 100KB of raw noise to find the input', () => {
  const dir = tmp();
  try {
    const now = Date.now();
    // 100KB prompt line: the prompt's JSON key is beyond a 64KB tail.
    const huge = path.join(dir, 'rn-huge.jsonl');
    writeFileSync(huge, [
      JSON.stringify({ seq: 1, ts: now - 5000 - 1000, type: 'created' }),
      JSON.stringify({ seq: 2, ts: now - 5000, type: 'input', text: 'x'.repeat(100 * 1024) }),
      JSON.stringify({ seq: 3, ts: now - 5000 + 100, type: 'status', status: 'queued' }),
    ].join('\n') + '\n');
    assert.ok(statSync(huge).size > 64 * 1024);
    assert.equal(scanLogProgress(huge).lastPromptAt, now - 5000, 'huge prompt is found by growing the window');

    // 100KB of raw (non-progress) after the input: the input is before the tail.
    const raw = path.join(dir, 'rn-raw.jsonl');
    const lines = [
      JSON.stringify({ seq: 1, ts: now - 5000 - 1000, type: 'created' }),
      JSON.stringify({ seq: 2, ts: now - 5000, type: 'input', text: 'go' }),
    ];
    for (let i = 0; i < 200; i++) lines.push(JSON.stringify({ seq: 3 + i, ts: now - 5000 + 100 + i, type: 'raw', line: 'y'.repeat(500) }));
    writeFileSync(raw, lines.join('\n') + '\n');
    assert.ok(statSync(raw).size > 64 * 1024);
    const r = scanLogProgress(raw);
    assert.equal(r.lastPromptAt, now - 5000, 'input is found past the raw noise');
    assert.equal(r.lastProgressAt, null, 'raw is not progress');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('progressFor: skips the scan for running/idle, scans (cached) only for starting/queued', () => {
  const dir = tmp();
  try {
    mkdirSync(path.join(dir, 'agents'), { recursive: true });
    const file = path.join(dir, 'agents', 'rn-big.jsonl');
    const lines = [JSON.stringify({ seq: 1, ts: 1000, type: 'input', text: 'go' })];
    const pad = 'x'.repeat(1024);
    for (let i = 0; i < 200; i++) lines.push(JSON.stringify({ seq: i + 2, ts: 2000 + i, type: 'output', text: pad }));
    writeFileSync(file, lines.join('\n') + '\n');
    const backend = new RunnerBackend({ client: { home: dir }, hooks: false });
    // running: the status guard returns without scanning (no fields).
    const running = backend.progressFor({ id: 'rn-big', status: 'running', createdAt: 1000, updatedAt: 2199 });
    assert.equal(running.lastPromptAt, undefined, 'running status triggers no scan');
    assert.equal(running.lastProgressAt, undefined);
    // queued: scans (grows to find the prompt) and reads the most recent progress; cached by lastSeq.
    const queued = backend.progressFor({ id: 'rn-big', status: 'queued', createdAt: 1000, updatedAt: 2199, lastSeq: 201 });
    assert.equal(queued.lastPromptAt, 1000);
    assert.equal(queued.lastProgressAt, 2199);
    const queuedAgain = backend.progressFor({ id: 'rn-big', status: 'queued', createdAt: 1000, updatedAt: 2199, lastSeq: 201 });
    assert.equal(queuedAgain.lastPromptAt, 1000, 'cached by lastSeq');
    assert.equal(queuedAgain.lastProgressAt, 2199);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RunnerBackend: create maps first-class fields, labels, status and timeline into the Paseo shapes', async () => {
  const b = await boot();
  try {
    const agent = await b.backend.createAgent(spawnReq('own'));
    assert.match(agent.id, /^rn-/);
    assert.equal(agent.title, 'T');
    assert.equal(agent.labels.lane, 'own');
    assert.equal(agent.labels.role, 'worker');
    assert.equal(agent.labels.ord, '2');
    assert.equal(agent.labels['vs.x'], 'y');
    assert.equal(agent.labels.backend, 'runner');
    assert.equal(agent.modeId, 'default');
    // first-class on the record, not labels
    const rec = b.runner.status(agent.id);
    assert.deepEqual(
      { lane: rec.meta.lane, role: rec.meta.role, team: rec.meta.team, profile: rec.meta.profile },
      { lane: 'own', role: 'worker', team: 'vibesquad', profile: 'cheap' },
    );
    assert.equal(rec.meta.labels['vs.x'], 'y');
    assert.equal(b.adapter.lastStart.systemPrompt, 'PREFIX[worker]');

    const one = await b.backend.fetchAgent(agent.id);
    assert.equal(one.agent.id, agent.id);
    assert.equal((await b.backend.fetchAgents()).entries[0].agent.id, agent.id);
    assert.equal((await b.backend.listAgents())[0].id, agent.id);
    const tl = await b.backend.fetchAgentTimeline(agent.id, { direction: 'tail', limit: 60 });
    assert.deepEqual(tl.entries.map((e) => [e.item.type, e.item.text]), [['user_message', 'hi'], ['assistant_message', 'echo:hi']]);
    await b.backend.sendAgentPrompt(agent.id, 'again');
    assert.equal((await b.backend.getAgentTimeline(agent.id)).at(-1).item.text, 'echo:again');
    assert.equal((await b.backend.waitForFinish(agent.id, 1000)).status, 'idle');

    await b.backend.updateAgent(agent.id, { name: 'New', labels: { lane: 'other', note: 'n' } });
    const upd = (await b.backend.fetchAgent(agent.id)).agent;
    assert.equal(upd.title, 'New');
    assert.equal(upd.labels.lane, 'other');
    assert.equal(upd.labels.note, 'n');
    await b.backend.archiveAgent(agent.id);
    assert.equal((await b.backend.fetchAgents()).entries.length, 0);
    assert.equal((await b.backend.fetchAgents({ filter: { includeArchived: true } })).entries.length, 1);
  } finally { b.close(); }
});

test('RunnerBackend.waitForFinish returns error promptly on status "error" (with or without timeout)', async () => {
  const b = new RunnerBackend({ client: { async request() { return {}; }, async startOwned() {}, async requireRunning() {} } });
  let cur = { id: 'rn-err', status: 'error', lastMessage: 'provider boom' };
  b.fetchAgent = async () => ({ agent: cur });

  const t0 = Date.now();
  const r1 = await b.waitForFinish('rn-err', 5000);
  assert.ok(Date.now() - t0 < 1000, 'should return promptly instead of timing out');
  assert.equal(r1.status, 'error');
  assert.equal(r1.error, 'provider boom');
  assert.equal(r1.agent.id, 'rn-err');

  cur = { id: 'rn-err2', status: 'error', error: 'explicit error', lastMessage: 'ignored' };
  const r2 = await b.waitForFinish('rn-err2');
  assert.equal(r2.status, 'error');
  assert.equal(r2.error, 'explicit error');

  cur = { id: 'rn-err3', status: 'error' };
  const r3 = await b.waitForFinish('rn-err3');
  assert.equal(r3.status, 'error');
  assert.equal(r3.error, 'agent error');
});

test('RunnerBackend.waitForFinish ignores an old error while a new prompt is pending (succeeds and fails)', async () => {
  const mk = () => new RunnerBackend({ client: { async request() { return {}; }, async startOwned() {}, async requireRunning() {} } });

  // 1) Cross-process send-then-wait (empty live.turn, timeline shows trailing user_message): new turn succeeds
  {
    const b = mk();
    let polls = 0;
    b.fetchAgent = async () => {
      polls++;
      if (polls === 1) return { agent: { id: 'rn-ok', status: 'error', lastMessage: 'old boom' } };
      if (polls === 2) return { agent: { id: 'rn-ok', status: 'running' } };
      return { agent: { id: 'rn-ok', status: 'idle', lastMessage: 'fixed' } };
    };
    b.fetchAgentTimeline = async () => ({
      entries: [
        { seqStart: 4, seqEnd: 4, item: { type: 'error', message: 'old boom' } },
        { seqStart: 5, seqEnd: 5, item: { type: 'user_message', text: 'try again' } },
      ],
    });
    const res = await b.waitForFinish('rn-ok', 5000);
    assert.equal(res.status, 'idle');
    assert.equal(res.agent.lastMessage, 'fixed');
    assert.ok(polls >= 3, 'must wait past the stale error for the new turn');
  }

  // 2) Cross-process send-then-wait: new turn fails with a new error
  {
    const b = mk();
    let polls = 0;
    let entries = [
      { seqStart: 4, seqEnd: 4, item: { type: 'error', message: 'old boom' } },
      { seqStart: 5, seqEnd: 5, item: { type: 'user_message', text: 'try again' } },
    ];
    b.fetchAgent = async () => {
      polls++;
      if (polls === 2) {
        entries = [...entries, { seqStart: 6, seqEnd: 6, item: { type: 'error', message: 'new boom' } }];
      }
      return { agent: { id: 'rn-fail', status: 'error', lastMessage: polls >= 2 ? 'new boom' : 'old boom' } };
    };
    b.fetchAgentTimeline = async () => ({ entries });
    const res = await b.waitForFinish('rn-fail', 5000);
    assert.equal(res.status, 'error');
    assert.equal(res.error, 'new boom');
    assert.ok(polls >= 2, 'must not return the old error on the first poll');
  }

  // 3) Same-process live.turn awaiting new prompt (before timeline has user_message): succeeds
  {
    const b = mk();
    let polls = 0;
    b.live.turn.set('rn-live-ok', { status: 'idle', errored: true, error: 'old live boom', awaiting: true, errSinceInput: false });
    b.fetchAgent = async () => {
      polls++;
      if (polls === 1) return { agent: { id: 'rn-live-ok', status: 'error', lastMessage: 'old live boom' } };
      b.live.turn.set('rn-live-ok', { status: 'idle', errored: false, awaiting: false, errSinceInput: false });
      return { agent: { id: 'rn-live-ok', status: 'idle', lastMessage: 'all good' } };
    };
    b.fetchAgentTimeline = async () => ({
      entries: [{ seqStart: 4, seqEnd: 4, item: { type: 'error', message: 'old live boom' } }],
    });
    const res = await b.waitForFinish('rn-live-ok', 5000);
    assert.equal(res.status, 'idle');
    assert.ok(polls >= 2);
  }

  // 4) Same-process live.turn awaiting new prompt: new turn fails
  {
    const b = mk();
    let polls = 0;
    let entries = [{ seqStart: 4, seqEnd: 4, item: { type: 'error', message: 'old live boom' } }];
    b.live.turn.set('rn-live-fail', { status: 'idle', errored: true, error: 'old live boom', awaiting: true, errSinceInput: false });
    b.fetchAgent = async () => {
      polls++;
      if (polls === 2) {
        b.live.turn.set('rn-live-fail', { status: 'idle', errored: true, error: 'new live boom', awaiting: false, errSinceInput: true });
        entries = [...entries, { seqStart: 5, seqEnd: 5, item: { type: 'error', message: 'new live boom' } }];
      }
      return { agent: { id: 'rn-live-fail', status: 'error', lastMessage: polls >= 2 ? 'new live boom' : 'old live boom' } };
    };
    b.fetchAgentTimeline = async () => ({ entries });
    const res = await b.waitForFinish('rn-live-fail', 5000);
    assert.equal(res.status, 'error');
    assert.equal(res.error, 'new live boom');
    assert.ok(polls >= 2);
  }

  // 5) Agent already in error with NO pending prompt still returns promptly
  {
    const b = mk();
    b.live.turn.set('rn-stale-only', { status: 'idle', errored: true, error: 'current boom', awaiting: false, errSinceInput: true });
    b.fetchAgent = async () => ({ agent: { id: 'rn-stale-only', status: 'error', lastMessage: 'current boom' } });
    b.fetchAgentTimeline = async () => ({
      entries: [{ seqStart: 4, seqEnd: 4, item: { type: 'error', message: 'current boom' } }],
    });
    const t0 = Date.now();
    const res = await b.waitForFinish('rn-stale-only', 5000);
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(res.status, 'error');
    assert.equal(res.error, 'current boom');
  }
});

test('RunnerBackend.createAgent records per-await timing (slow hook + post) under SPAWN_TIMING', async () => {
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const client = {
    async requireRunning() {},
    async request(method, route) {
      if (method === 'POST' && route === '/agents') { await delay(40); return { id: 'rn-slow' }; }
      if (method === 'GET' && route === '/agents/rn-slow') return { id: 'rn-slow', provider: 'claude', cwd: '.', status: 'idle', meta: { title: 'T' } };
      throw new Error(`unexpected ${method} ${route}`);
    },
  };
  const backend = new RunnerBackend({
    client,
    buildPrefix: async () => '',
    whosHere: async () => {},
    lanes: () => new Set(),
    hooks: { before: async () => { await delay(20); return undefined; } },
  });
  const agent = await backend.createAgent({ config: { provider: 'claude', cwd: '.' }, labels: {}, env: {} });
  const parts = agent[SPAWN_TIMING];
  assert.ok(parts, 'timing attached to the created agent');
  assert.deepEqual(Object.keys(parts), ['req', 'hh', 'hk', 'pfx', 'post', 'get', 'whos']);
  assert.ok(parts.hk >= 15, `hk=${parts.hk}ms should reflect the slow before() hook`);
  assert.ok(parts.post >= 30, `post=${parts.post}ms should reflect the slow POST /agents`);
});

test('RunnerBackend.createAgent attaches partial timing to a rejecting POST', async () => {
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const client = {
    async requireRunning() {},
    async request(method, route) {
      if (method === 'POST' && route === '/agents') { await delay(40); throw new Error('runner down'); }
      throw new Error(`unexpected ${method} ${route}`);
    },
  };
  const backend = new RunnerBackend({
    client,
    buildPrefix: async () => '',
    whosHere: async () => {},
    lanes: () => new Set(),
    hooks: { before: async () => { await delay(20); return undefined; } },
  });
  let caught = null;
  try {
    await backend.createAgent({ config: { provider: 'claude', cwd: '.' }, labels: {}, env: {} });
  } catch (err) { caught = err; }
  assert.ok(caught, 'createAgent should reject');
  const parts = caught[SPAWN_TIMING];
  assert.ok(parts, 'partial timing attached to the thrown error');
  assert.deepEqual(Object.keys(parts), ['req', 'hh', 'hk', 'pfx', 'post']);
  assert.ok(parts.post >= 30, `post=${parts.post}ms should reflect the rejecting POST`);
});

test('toTimeline merges streamed chunks and closes tool calls', () => {
  const ev = (seq, type, o) => ({ seq, ts: 1000 + seq, type, ...o });
  const e = toTimeline([
    ev(0, 'output', { text: 'a' }), ev(1, 'output', { text: 'b' }),
    ev(2, 'tool', { phase: 'call', id: 't', name: 'Bash' }), ev(3, 'tool', { phase: 'result', id: 't', isError: false }),
  ]);
  assert.equal(e[0].item.text, 'ab');
  assert.equal(e[1].item.status, 'completed');
});

test('runner HTTP: every request needs the bearer token', async () => {
  const b = await boot();
  try {
    const url = `http://127.0.0.1:${b.port}/health`;
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${b.port}/agents`, { headers: { authorization: 'Bearer ' } })).status, 401);
  } finally { b.close(); }
});

test('runner HTTP: body size cap answers 413', async () => {
  const b = await boot({ maxBodyBytes: 200 });
  try {
    const res = await fetch(`http://127.0.0.1:${b.port}/agents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', cwd: '.', prompt: 'x'.repeat(500) }),
    });
    assert.equal(res.status, 413);
    assert.equal(b.runner.list().length, 0);
  } finally { b.close(); }
});

test('runner create: rejects flag-like model/permissionMode and a missing cwd', async () => {
  const b = await boot();
  try {
    const base = { provider: 'claude', cwd: process.cwd() };
    assert.throws(() => b.runner.create({ ...base, model: '--dangerously-skip-permissions' }), /invalid model/);
    assert.throws(() => b.runner.create({ ...base, meta: { permissionMode: '-x' } }), /invalid permissionMode/);
    assert.throws(() => b.runner.create({ ...base, cwd: path.join(os.tmpdir(), 'vs-no-such-dir-xyz') }), /cwd does not exist/);
    const file = path.join(tmp(), 'f.txt');
    writeFileSync(file, 'x');
    assert.throws(() => b.runner.create({ ...base, cwd: file }), /not a directory/);
    assert.throws(() => b.runner.create({ provider: 'claude' }), /cwd is required/);
    await assert.rejects(b.backend.createAgent({ ...spawnReq('own'), config: { provider: 'claude', model: '-bad', cwd: process.cwd() } }), /invalid model/);
    assert.equal(b.runner.list().length, 0, 'rejected creates leave no log');
  } finally { b.close(); }
});

test('discovery token file is 0600 on posix', () => {
  const home = tmp();
  writeDiscovery(home, { port: 1, token: 't' });
  if (process.platform !== 'win32') assert.equal(statSync(path.join(home, 'token')).mode & 0o777, 0o600);
  assert.equal(new RunnerClient({ home }).conn, null);
});

test('killTree on win32 runs taskkill /T /F without a shell; elsewhere never signals pid 1 (refused)', () => {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { on() {}, unref() {} }; };
  assert.ok(killTree({ pid: 42, exitCode: null, kill() { throw new Error('should not'); } }, { platform: 'win32', spawnImpl }));
  assert.deepEqual(calls[0].args, ['/pid', '42', '/T', '/F']);
  assert.equal(calls[0].cmd, 'taskkill');
  assert.equal(calls[0].opts.shell, false);
  let killed = 0;
  // forge-host A2 review M1: POSIX refuses pid <= 1 and must not fall through to child.kill() (the POSIX tree kill is in
  // test/proc-groups.test.mjs).
  assert.equal(killTree({ pid: 1, exitCode: null, kill() { killed++; } }, { platform: 'linux', spawnImpl }), false);
  assert.equal(killed, 0);
  assert.equal(killTree({ pid: 1, exitCode: 0 }, { platform: 'win32', spawnImpl }), false);
});

test('runner shutdown marks live agents exited', async () => {
  const b = await boot();
  try {
    const a = await b.backend.createAgent(spawnReq('own'));
    b.runner.shutdown();
    assert.equal(b.runner.status(a.id).status, 'exited');
    assert.equal(b.runner.status(a.id).exit.reason, 'runner-shutdown');
  } finally { b.close(); }
});

// ---- lane routing -------------------------------------------------------------------------------

function fakePaseoClient(tag) {
  const calls = [];
  const rec = (name, ret) => (...args) => { calls.push([name, ...args]); return Promise.resolve(typeof ret === 'function' ? ret(...args) : ret); };
  return {
    calls,
    connect: rec('connect'),
    close: rec('close'),
    createAgent: rec('createAgent', { id: `${tag}-uuid`, labels: {} }),
    fetchAgent: rec('fetchAgent', (id) => ({ agent: { id } })),
    fetchAgents: rec('fetchAgents', { entries: [{ agent: { id: `${tag}-1` } }] }),
    sendAgentPrompt: rec('sendAgentPrompt'),
    cancelAgent: rec('cancelAgent'),
  };
}

function fakeRunnerBackend() {
  const calls = [];
  const rec = (name, ret) => (...args) => { calls.push([name, ...args]); return Promise.resolve(ret); };
  return {
    calls,
    createAgent: rec('createAgent', { id: 'rn-aaa' }),
    fetchAgent: rec('fetchAgent', { agent: { id: 'rn-aaa' } }),
    fetchAgents: rec('fetchAgents', { entries: [{ agent: { id: 'rn-aaa' } }] }),
    sendAgentPrompt: rec('sendAgentPrompt'),
    cancelAgent: rec('cancelAgent'),
  };
}

test('getBackend passes an injected client through and leaves null alone', () => {
  const fake = { listAgents: async () => [] };
  assert.equal(getBackend(fake), fake);
  assert.equal(getBackend(null), null);
  assert.equal(getBackend(undefined), undefined);
});
test('lead-handoff list path (listDaemonAgents) pages through the backend list without repeating entries', async () => {
  const { listDaemonAgents } = await import('../server/detach-children.mjs');
  const pages = [];
  const c = {
    fetchAgents: async (o) => {
      pages.push(o.page?.cursor ?? null);
      return o.page?.cursor
        ? { entries: [{ agent: { id: 'rn-2' } }], pageInfo: { hasMore: false } }
        : { entries: [{ agent: { id: 'rn-1' } }], pageInfo: { hasMore: true, nextCursor: 'c1' } };
    },
  };
  const got = await listDaemonAgents(getBackend(c));
  assert.deepEqual(got.map((a) => a.id), ['rn-1', 'rn-2']);
  assert.deepEqual(pages, [null, 'c1']);
});

test('runtime sync and desktop build ship runner/ (RUNNER_ENTRY)', async () => {
  // idea-404: sync ships the git-tracked runner/ files of the synced commit (plus the dist/ build output), so assert that
  // behaviourally on this repo's HEAD instead of matching the source text of an entry list.
  const { TRACKED_ENTRIES, BUILT_ENTRIES, trackedRuntimeFiles } = await import('../server/sync-runtime.mjs');
  assert.ok(TRACKED_ENTRIES.includes('runner'), 'runner/ is a tracked runtime entry');
  assert.ok(BUILT_ENTRIES.includes('dist'), 'dist/ ships as build output');
  const repo = path.join(import.meta.dirname, '..');
  const runnerFiles = trackedRuntimeFiles(repo, 'HEAD').filter((f) => f.startsWith('runner/'));
  assert.ok(runnerFiles.includes('runner/runner.mjs'), `sync ships runner/runner.mjs (got ${runnerFiles.length} runner/ files)`);
  const desktop = readFileSync(path.join(repo, 'server/build-desktop.mjs'), 'utf8');
  assert.match(desktop, /\["dist", "public", "server", "cli", "runner"(?:, BUILTIN_SKILLS_PATH)?\]/, 'server/build-desktop.mjs should ship runner/');
});

test('startOwned starts the runner detached, hidden, unref-ed, with stdio in runner.log', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vs-detach-'));
  const calls = [];
  const spawnImpl = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() { calls.at(-1).unref = true; } }; };
  const rc = new RunnerClient({ home, spawnImpl, startTimeoutMs: 150 });
  await assert.rejects(rc.startOwned(), /did not start/);
  const { opts, unref } = calls[0];
  assert.equal(opts.detached, true);
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.shell, false);
  assert.equal(opts.stdio[0], 'ignore');
  assert.ok(Number.isInteger(opts.stdio[1]) && opts.stdio[1] === opts.stdio[2]);
  assert.equal(unref, true);
  assert.ok(existsSync(path.join(home, 'runner.log')));
});

const rev = (seq, type, o) => ({ seq, ts: 1000 + seq, type, ...o });
const rsum = (e) => e.map((x) => `${x.item.type}:${x.item.text ?? ''}`);

for (const [label, input, expected] of [
  ['sender mark overrides owner flag', { owner: true, senderId: 'rn-lane', origin: 'relay' }, 'rn-lane'],
  ['sender takes precedence over origin', { owner: false, senderId: 'rn-lane', origin: 'relay' }, 'rn-lane'],
  ['background wake', { origin: 'bg-wake' }, 'bg-wake'],
  ['unstamped input', {}, 'owner'],
]) {
  test(`toTimeline carries ownership through the turn: ${label}`, () => {
    const rows = toTimeline([
      rev(0, 'input', { text: 'question', ...input }),
      rev(1, 'output', { text: 'first ' }),
      rev(2, 'thought', { text: 'thinking' }),
      rev(3, 'output', { text: 'reply' }),
      rev(4, 'tool', { phase: 'call', id: 'call' }),
      rev(5, 'tool', { phase: 'result', id: 'call' }),
      rev(6, 'error', { message: 'error' }),
      rev(7, 'exit', { error: 'exit' }),
      rev(8, 'turn_done'),
      rev(9, 'error', { message: 'outside the turn' }),
    ]);
    assert.deepEqual(rows[0].item, { type: 'user_message', text: 'question', ...input });
    assert.equal(rows[1].item.text, 'first reply');
    assert.equal(rows[3].item.status, 'completed');
    assert.equal(rows[5].turnEnd, true);
    assert.deepEqual(rows.map((row) => row.turnOwner), [...Array(6).fill(expected), undefined]);
  });
}

test('toTimeline: a thought mid-reply does not split it; rows stay in place with unique, increasing seqStart', () => {
  const e = toTimeline([rev(0, 'input', { text: 'q' }), rev(1, 'output', { text: 'Hello ' }), rev(2, 'thought', { text: 'hmm' }), rev(3, 'output', { text: 'world' })]);
  assert.deepEqual(rsum(e), ['user_message:q', 'assistant_message:Hello world', 'reasoning:hmm']);
  assert.deepEqual([e[1].seqStart, e[1].seqEnd, e[2].seqStart], [1, 3, 2]);
  assert.ok(e.every((x, i) => i === 0 || x.seqStart > e[i - 1].seqStart));
});

test('toTimeline: stderr / raw / meta lines mid-reply do not split it', () => {
  const e = toTimeline([rev(0, 'output', { text: 'A' }), rev(1, 'stderr', { line: 'warn' }), rev(2, 'thought', { text: 't' }), rev(3, 'meta', { patch: {} }), rev(4, 'output', { text: 'B' }), rev(5, 'raw', { line: '?' }), rev(6, 'output', { text: 'C' })]);
  assert.deepEqual(rsum(e), ['assistant_message:ABC', 'reasoning:t']);
});

test('toTimeline: user message, tool call, error and turn_done are the separators', () => {
  for (const sep of [rev(2, 'input', { text: 'q' }), rev(2, 'tool', { phase: 'call', id: 'x', name: 'Bash' }), rev(2, 'error', { message: 'boom' }), rev(2, 'turn_done')]) {
    const e = toTimeline([rev(0, 'output', { text: 'A' }), rev(1, 'thought', { text: 't' }), sep, rev(3, 'output', { text: 'B' })]);
    assert.equal(e.filter((x) => x.item.type === 'assistant_message').length, 2, sep.type);
  }
  // back-to-back turns with no user row: turn_done on the reply itself blocks the tail merge
  const t = toTimeline([rev(0, 'output', { text: 'A' }), rev(1, 'turn_done'), rev(2, 'output', { text: 'B' })]);
  assert.deepEqual(rsum(t), ['assistant_message:A', 'assistant_message:B']);
});

test('RunnerBackend.fetchAgentTimeline: before-cursor paging walks the whole log with no duplicates or gaps', async () => {
  const events = [rev(0, 'input', { text: 'q' }), rev(1, 'output', { text: 'A' }), rev(2, 'thought', { text: 't' }), rev(3, 'output', { text: 'B' }), rev(4, 'tool', { phase: 'call', id: 'x', name: 'Bash' }), rev(5, 'output', { text: 'C' }), rev(6, 'stderr', { line: 'x' }), rev(7, 'input', { text: 'q2' })];
  const b = new RunnerBackend({ client: { request: async () => ({ events }) } });
  const all = (await b.fetchAgentTimeline('rn-x')).entries;
  const seen = [];
  let cursor;
  for (let guard = 0; guard < 10; guard++) {
    const page = await b.fetchAgentTimeline('rn-x', { limit: 2, ...(cursor ? { direction: 'before', cursor } : {}) });
    seen.unshift(...rsum(page.entries));
    if (!page.hasOlder) break;
    cursor = page.startCursor;
  }
  assert.deepEqual(seen, rsum(all));
});

test('runner API: the timeline route forwards direction + cursor to fetchAgentTimeline', async () => {
  const { handleRunnerApi } = await import('../server/runner-api.mjs');
  const calls = [];
  const backend = { fetchAgentTimeline: async (id, opts) => { calls.push(opts); return { entries: [], hasOlder: false }; } };
  const run = (url) => handleRunnerApi({ url, method: 'GET' }, {}, { readBody: async () => ({}), sendJson: () => {}, backend });
  await run('/__vibesquad/runner/agents/rn-abc/timeline?limit=60');
  await run('/__vibesquad/runner/agents/rn-abc/timeline?limit=60&direction=before&cursor=42');
  assert.deepEqual(calls[0], { limit: 60 });
  assert.deepEqual(calls[1], { limit: 60, direction: 'before', cursor: { epoch: 'runner', seq: 42 } });
});

test('finishFold exposes the final event sequence when it is usable', () => {
  const state = newFoldState();
  const snapshot = () => finishFold('rn-seq', state, undefined, undefined, null);
  feedFoldLine(state, JSON.stringify({ type: 'created', seq: 0, ts: 1000, provider: 'claude', cwd: '.' }));
  assert.equal(snapshot().lastSeq, 0);
  feedFoldLine(state, JSON.stringify({ type: 'meta', seq: 7, ts: 1001, patch: {} }));
  feedFoldLine(state, '{'); // An incomplete line is not an event.
  assert.equal(snapshot().lastSeq, 7);
  feedFoldLine(state, JSON.stringify({ type: 'status', status: 'idle', ts: 1002 }));
  assert.equal(Object.hasOwn(snapshot(), 'lastSeq'), false, 'an event without a sequence clears the previous cursor');
});

test('Q1: readRunnerAgentSync exposes queued {ahead} for a queued agent (sync path must not drop it)', () => {
  const home = tmp();
  mkdirSync(path.join(home, 'agents'));
  const ev = (o, seq) => JSON.stringify({ seq, ts: 1000 + seq, ...o });
  writeFileSync(path.join(home, 'agents', 'rn-queued.jsonl'), [
    ev({ type: 'created', provider: 'claude', model: 'm', cwd: '.', meta: { title: 'Buddy', labels: { role: 'brainstorm' } } }, 1),
    ev({ type: 'input', text: 'handoff brief' }, 2),
    ev({ type: 'status', status: 'queued', ahead: 3, family: 'claude' }, 3),
  ].join('\n') + '\n');
  const a = readRunnerAgentSync('rn-queued', { home, liveness: null });
  assert.equal(a.status, 'initializing', 'queued maps to initializing');
  assert.deepEqual(a.queued, { ahead: 3 }, 'the queue position is exposed on the sync read');
  // A non-queued agent still has no queued field.
  writeFileSync(path.join(home, 'agents', 'rn-idle.jsonl'), [
    ev({ type: 'created', provider: 'claude', model: 'm', cwd: '.', meta: { title: 'Idle' } }, 1),
    ev({ type: 'status', status: 'idle' }, 2),
  ].join('\n') + '\n');
  assert.equal(readRunnerAgentSync('rn-idle', { home, liveness: null }).queued, undefined);
});

test('H2: handleLogEvent preserves queued when the turn state is lazily initialized on a non-status event', async () => {
  const home = tmp();
  const queuedRec = { id: 'rn-q', provider: 'claude', model: 'm', cwd: '.', meta: { title: 'Q' }, status: 'queued', queued: { ahead: 3 }, createdAt: 1, updatedAt: 2 };
  const client = {
    home,
    request: async (method, route) => {
      if (method === 'GET' && route === '/agents/rn-q') return queuedRec;
      throw new Error(`unexpected ${method} ${route}`);
    },
  };
  const backend = new RunnerBackend({ client, buildPrefix: async () => '' });
  const evs = [];
  backend.listeners.add((ev) => evs.push(ev));
  // A meta event (ROSTER_EVENTS, but not a status) with no prior turn state must not strip the fetch's queued.
  await backend.handleLogEvent({ id: 'rn-q', event: { seq: 5, ts: 5, type: 'meta', patch: { labels: { x: '1' } } } });
  const agentEv = evs.find((e) => e.kind === 'agent');
  assert.ok(agentEv, 'emitted an agent event');
  assert.deepEqual(agentEv.agent.queued, { ahead: 3 }, 'queued survives the lazy turn-state init');
});

test('fetchAgentTimeline lastSeq advances with absorbed post-thought text while the newest row (a thought) does not', async () => {
  const mk = (n) => [rev(1, 'output', { text: 'Hello ' }), rev(2, 'thought', { text: 'hmm' }), ...Array.from({ length: n }, (_, i) => rev(3 + i, 'output', { text: 'x' }))];
  const seqs = [];
  for (const n of [1, 2, 3]) {
    const b = new RunnerBackend({ client: { request: async () => ({ events: mk(n) }) } });
    const r = await b.fetchAgentTimeline('rn-x', { limit: 1 });
    assert.equal(r.entries.at(-1).item.type, 'reasoning');
    assert.equal(r.entries.at(-1).seqEnd, 2); // the old change signal: stuck
    seqs.push(r.lastSeq);
  }
  assert.deepEqual(seqs, [3, 4, 5]);
});

test('runner status says the runner is on; a UI spawn on any lane (or none) hits the runner', async () => {
  const { handleRunnerApi, runnerStatus } = await import('../server/runner-api.mjs');
  assert.deepEqual(await runnerStatus(), { enabled: true });
  const spawned = [];
  const backend = { createAgent: async (req) => { spawned.push(req); return { id: 'rn-ui1' }; } };
  const run = async (body) => {
    const out = {};
    await handleRunnerApi({ url: '/__vibesquad/runner/spawn', method: 'POST', on() {} }, {}, { readBody: async () => body, sendJson: (_r, code, json) => Object.assign(out, { code, json }), backend });
    return out;
  };
  assert.equal((await run({ labels: { lane: 'never-listed' }, config: {} })).code, 201);
  assert.equal((await run({ labels: {}, config: {} })).code, 201, 'a create with no lane is a runner create too');
  assert.equal(spawned.length, 2);
});

test('K0: a compacted log event writes a `compacted agent=… before=… after=…` metric once', async () => {
  const home = tmp();
  const prev = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  const errs = [];
  const orig = console.error;
  console.error = (...a) => errs.push(a.join(' '));
  try {
    const backend = new RunnerBackend({ client: { home, request: async () => { throw new Error('no fetch expected'); } }, buildPrefix: async () => '' });
    await backend.handleLogEvent({ id: 'rn-k', event: { seq: 1, ts: 1, type: 'compacted', before: 150000, after: 30000, trigger: 'manual' } });
  } finally {
    console.error = orig;
    if (prev === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prev;
  }
  assert.ok(errs.some((l) => l.includes('compacted agent=rn-k before=150000 after=30000 trigger=manual')), errs.join('\n'));
  const log = readFileSync(path.join(home, 'teams', '_unassigned', 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.filter((e) => e.type === 'metric' && e.text.startsWith('compacted ')).length, 1);
});

for (const scenario of ['restrict on GET', 'restrict on GET retry', 'revoke after busy POST', 'allowed POST retry']) {
  test(`holder revive rechecks authority: ${scenario}`, async () => {
    const caller = { id: 'rn-sender', token: TOKEN };
    const labels = { role: 'lead', team: 'sq', lane: 'bug', 'vs.auto-archived': '1' };
    const target = { id: 'rn-holder', status: 'closed', archivedAt: Date.now(), meta: { labels } };
    const busy = () => Object.assign(new Error(WORKTREE_CLEANUP_BUSY), { status: 409 });
    let listed = false, restricted = false, revoked = false;
    let reads = 0, posts = 0;
    const client = {
      async verifyAgent() {
        return revoked ? null : { id: caller.id, team: 'sq', role: 'lead', permissionMode: restricted ? 'plan' : 'default' };
      },
      async request(method, url) {
        if (method === 'GET' && url === '/agents/rn-holder') {
          // The holder lock reads the roster before unarchive starts its own GETs.
          if (listed) {
            reads++;
            if (scenario === 'restrict on GET retry' && reads === 1) throw busy();
            if (scenario.startsWith('restrict')) restricted = true;
          }
          return target;
        }
        if (method === 'GET' && /^\/agents(?:\?|$)/.test(url)) {
          listed = true;
          return { agents: [target] };
        }
        if (method === 'POST' && url === '/agents/rn-holder/input') {
          if (target.archivedAt) throw new Error('agent is not running');
          return { ok: true };
        }
        if (method === 'POST' && url === '/agents/rn-holder/unarchive') {
          posts++;
          if (posts === 1 && scenario.includes('POST')) {
            revoked = scenario === 'revoke after busy POST';
            throw busy();
          }
          target.archivedAt = null;
          return { ok: true };
        }
        if (method === 'PATCH' && url === '/agents/rn-holder') return { agent: target };
        throw new Error(`unexpected ${method} ${url}`);
      },
    };
    const backend = new RunnerBackend({ client, buildPrefix: async () => '' });
    const send = () => backend.sendAgentPrompt(target.id, 'hello', { caller });
    if (scenario === 'allowed POST retry') {
      assert.deepEqual(await send(), { ok: true });
      assert.equal(posts, 2);
      assert.equal(target.archivedAt, null);
    } else {
      await assert.rejects(send, { status: 403 });
      assert.equal(posts, revoked ? 1 : 0);
      assert.equal(reads, scenario === 'restrict on GET' ? 1 : 2);
      assert.ok(target.archivedAt);
    }
  });
}

test('2067-22: sendAgentPrompt refuses to wake superseded workers, keeps unmarked archive closed, wakes auto-archived without successor', async () => {
  const agents = new Map([
    ['rn-sup-1', { id: 'rn-sup-1', archivedAt: '2026-12-26T00:00:00Z', status: 'closed', labels: { role: 'worker', 'vs.auto-archived': '1', respawnedAs: 'rn-succ-99' } }],
    ['rn-sup-2', { id: 'rn-sup-2', archivedAt: '2026-12-26T00:00:00Z', status: 'closed', labels: { role: 'worker', respawnedAs: 'rn-succ-100' } }],
    ['rn-succ-99', { id: 'rn-succ-99', status: 'running', labels: { role: 'worker' } }],
    ['rn-sup-race', { id: 'rn-sup-race', archivedAt: '2026-12-26T00:00:00Z', status: 'closed', labels: { role: 'worker', 'vs.auto-archived': '1' } }],
    ['rn-succ-race', { id: 'rn-succ-race', status: 'running', labels: { role: 'worker', respawnOf: ' rn-sup-race ' } }],
    ['rn-window', { id: 'rn-window', archivedAt: '2026-12-26T00:00:00Z', status: 'closed', labels: { role: 'worker' } }],
    ['rn-fallback', { id: 'rn-fallback', archivedAt: '2026-12-26T00:00:00Z', status: 'closed', labels: { role: 'worker', 'vs.auto-archived': '1' } }],
  ]);
  agents.set('rn-succ-100', { id: 'rn-succ-100', status: 'running', labels: { role: 'worker' } });
  for (const a of agents.values()) a.labels.team = 'sq';
  const toRec = (a) => ({
    ...a,
    archivedAt: a.archivedAt ? Date.parse(a.archivedAt) : null,
    provider: 'claude',
    model: 'claude-opus-5-5',
    meta: { team: a.labels.team, lane: a.labels.lane, role: a.labels.role, labels: a.labels },
  });
  const unarchived = [];
  const rosterError = new Error('roster unavailable');
  let rosterFails = false;
  let restrictAfterScan = false;
  let restricted = false;
  let lastUnarchiveOpts = null;
  let verifyCalls = [];
  const rc = {
    async verifyAgent({ id, token }) {
      if (id !== 'rn-sender' || token !== 'test') return null;
      return { id, team: 'sq', role: 'worker', profile: restricted ? 'Review' : 'Implement' };
    },
    async request(method, reqPath, body, opts) {
      if (method === 'GET' && reqPath === '/verify-agent') {
        const c = opts?.caller;
        verifyCalls.push(c);
        if (c?.id === 'rn-lead' && c?.token === 'test') return { id: c.id, team: 'sq', role: 'lead', overlord: true };
        if (c?.id === 'rn-peer' && c?.token === 'test') return { id: c.id, team: 'sq', role: 'worker', profile: 'Implement' };
        throw Object.assign(new Error('forbidden'), { status: 403 });
      }
      if (method === 'GET' && reqPath.startsWith('/agents') && !reqPath.startsWith('/agents/')) {
        if (rosterFails) throw rosterError;
        if (restrictAfterScan) restricted = true;
        return { agents: [...agents.values()].map(toRec) };
      }
      const mGet = reqPath.match(/^\/agents\/([^/?]+)$/);
      if (method === 'GET' && mGet) return toRec(agents.get(decodeURIComponent(mGet[1])));
      const mInput = reqPath.match(/^\/agents\/([^/?]+)\/input$/);
      if (method === 'POST' && mInput) {
        const a = agents.get(decodeURIComponent(mInput[1]));
        if (a.archivedAt) throw new Error('agent is not running');
        return { ok: true, delivered: body?.text };
      }
      const mUnarch = reqPath.match(/^\/agents\/([^/?]+)\/unarchive$/);
      if (method === 'POST' && mUnarch) {
        const id = decodeURIComponent(mUnarch[1]);
        lastUnarchiveOpts = opts;
        unarchived.push(id);
        agents.get(id).archivedAt = null;
        agents.get(id).status = 'idle';
        return { ok: true };
      }
      const mPatch = reqPath.match(/^\/agents\/([^/?]+)$/);
      if (method === 'PATCH' && mPatch) {
        const a = agents.get(decodeURIComponent(mPatch[1]));
        if (body?.labels) a.labels = { ...a.labels, ...body.labels };
        return { agent: a };
      }
      throw new Error(`unexpected ${method} ${reqPath}`);
    },
  };
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => '' });

  assert.equal(isAutoArchivedAgent(agents.get('rn-sup-1')), false, 'superseded worker is not auto-archived');
  assert.equal(isAutoArchivedWorker(agents.get('rn-sup-1')), false, 'superseded worker is not auto-archived worker');

  await assert.rejects(
    () => backend.sendAgentPrompt('rn-sup-1', 'hello', { senderId: 'rn-sender' }),
    (err) => err?.code === 'WORKER_SUPERSEDED' && err?.successorId === 'rn-succ-99' && /rn-succ-99/.test(err.message),
  );
  await assert.rejects(
    () => backend.sendAgentPrompt('rn-sup-2', 'hello', { caller: { id: 'rn-sender', token: 'test' } }),
    (err) => err?.code === 'WORKER_SUPERSEDED' && err?.successorId === 'rn-succ-100' && /rn-succ-100/.test(err.message),
  );
  const origin = { id: 'rn-sender', role: 'lead' };
  const list = backend.listAgents.bind(backend);
  backend.listAgents = async opts => {
    const roster = await list(opts);
    origin.readOnlySpawn = true;
    return roster;
  };
  try {
    for (const target of ['rn-sup-2', 'rn-sup-race', 'rn-fallback']) {
      origin.readOnlySpawn = false;
      await assert.rejects(backend.sendAgentPrompt(target, 'hello', { wakeOrigins: [origin] }),
        err => err.status === 403 && !err.successorId && !err.message.includes('rn-succ'));
      assert.equal(origin.readOnlySpawn, true, 'rechecked origin after the successor scan');
    }
    assert.deepEqual(unarchived, []);
  } finally {
    backend.listAgents = list;
  }
  restrictAfterScan = true;
  await assert.rejects(
    () => backend.sendAgentPrompt('rn-sup-2', 'hello', { caller: { id: 'rn-sender', token: 'test' } }),
    (err) => err.status === 403 && !err.successorId && !err.message.includes('rn-succ-100'),
  );
  assert.ok(restricted, 'rechecked caller after the successor scan');
  await assert.rejects(
    () => backend.sendAgentPrompt('rn-sup-race', 'hello', { skipRedirect: true }),
    (err) => err?.code === 'WORKER_SUPERSEDED' && err?.successorId === 'rn-succ-race' && /rn-succ-race/.test(err.message),
  );
  assert.deepEqual(await backend.sendAgentPrompt('rn-sup-1', 'hello'), {
    ok: true, delivered: 'hello', redirectedTo: 'rn-succ-99',
  });
  assert.deepEqual(await backend.sendAgentPrompt('rn-sup-race', 'hello'), {
    ok: true, delivered: 'hello', redirectedTo: 'rn-succ-race',
  });
  await assert.rejects(() => backend.sendAgentPrompt('rn-window', 'hello'), /not running/);
  assert.deepEqual(unarchived, [], 'none of the superseded or unmarked workers may be unarchived');

  agents.set('rn-chain', { ...agents.get('rn-sup-1'), id: 'rn-chain',
    labels: { team: 'sq', role: 'worker', respawnedAs: 'rn-sup-1' } });
  await assert.rejects(() => backend.sendAgentPrompt('rn-chain', 'one hop only'),
    { code: 'WORKER_SUPERSEDED', successorId: 'rn-succ-99' });

  rosterFails = true;
  await assert.rejects(() => backend.unarchiveAgent('rn-fallback'),
    (err) => err.cause === rosterError && /could not check for a successor/.test(err.message));
  await assert.rejects(
    () => backend.sendAgentPrompt('rn-fallback', 'try while roster is unavailable'),
    (err) => /cannot revive rn-fallback: could not check for a successor/.test(err.message) && err.cause === rosterError,
  );
  assert.deepEqual(unarchived, [], 'a failed successor scan must leave the worker archived');
  rosterFails = false;

  const res = await backend.sendAgentPrompt('rn-fallback', 'still reachable');
  assert.equal(res.ok, true);
  assert.deepEqual(unarchived, ['rn-fallback']);

  for (const [id, successorId] of [['rn-sup-1', 'rn-succ-99'], ['rn-sup-race', 'rn-succ-race']]) {
    await assert.rejects(() => backend.unarchiveAgent(id), { code: 'WORKER_SUPERSEDED', successorId });
    assert.ok(agents.get(id).archivedAt, 'direct unarchive leaves the superseded worker archived');
  }
  // Agent callers must never reach force, whether passed via opts.caller or selfAgentCaller().
  await assert.rejects(
    () => backend.unarchiveAgent('rn-sup-1', { caller: { id: 'rn-lead', token: 'test' }, force: true }),
    { code: 'WORKER_SUPERSEDED', successorId: 'rn-succ-99' },
  );
  await assert.rejects(
    () => backend.unarchiveAgent('rn-sup-1', { caller: { id: 'rn-peer', token: 'test' }, force: true }),
    (err) => err?.status === 403 && !err.successorId && !String(err.message).includes('rn-succ-99'),
  );
  const origSelf = backend.selfAgentCaller.bind(backend);
  backend.selfAgentCaller = () => ({ id: 'rn-lead', token: 'test' });
  try {
    await assert.rejects(
      () => backend.unarchiveAgent('rn-sup-1', { force: true }),
      { code: 'WORKER_SUPERSEDED', successorId: 'rn-succ-99' },
    );
    await assert.rejects(
      () => backend.unarchiveAgent('rn-sup-1', { caller: undefined, force: true }),
      { code: 'WORKER_SUPERSEDED', successorId: 'rn-succ-99' },
    );
    await assert.rejects(
      () => backend.unarchiveAgent('rn-sup-1', { caller: null, force: true }),
      { code: 'WORKER_SUPERSEDED', successorId: 'rn-succ-99' },
    );
  } finally {
    backend.selfAgentCaller = origSelf;
  }
  // Exercise the real selfAgentCaller() reading rc.caller (no stub) with force: true and with { caller: undefined }.
  rc.caller = { id: 'rn-peer', token: 'test' };
  try {
    await assert.rejects(
      () => backend.unarchiveAgent('rn-sup-1', { force: true }),
      (err) => err?.status === 403 && !err.successorId && !String(err.message).includes('rn-succ-99'),
    );
    await assert.rejects(
      () => backend.unarchiveAgent('rn-sup-1', { caller: undefined }),
      (err) => err?.status === 403 && !err.successorId && !String(err.message).includes('rn-succ-99'),
    );
  } finally {
    delete rc.caller;
  }
  rc.caller = { id: 'rn-lead', token: 'test' };
  try {
    await assert.rejects(
      () => backend.unarchiveAgent('rn-sup-1', { force: true }),
      { code: 'WORKER_SUPERSEDED', successorId: 'rn-succ-99' },
    );
    await assert.rejects(
      () => backend.unarchiveAgent('rn-sup-1', { caller: null, force: true }),
      { code: 'WORKER_SUPERSEDED', successorId: 'rn-succ-99' },
    );
    // Non-force { caller: undefined } verifies as rc.caller and forwards that resolved identity to POST /unarchive.
    agents.set('rn-undef-ok', {
      id: 'rn-undef-ok', archivedAt: '2026-12-26T00:00:00Z', status: 'closed',
      labels: { team: 'sq', role: 'worker', 'vs.auto-archived': '1' },
    });
    verifyCalls = [];
    lastUnarchiveOpts = null;
    await backend.unarchiveAgent('rn-undef-ok', { caller: undefined });
    assert.deepEqual(verifyCalls, [{ id: 'rn-lead', token: 'test' }]);
    assert.deepEqual(lastUnarchiveOpts?.caller, { id: 'rn-lead', token: 'test' }, 'POST /unarchive forwards resolved caller');
    assert.equal(agents.get('rn-undef-ok').archivedAt, null);
  } finally {
    delete rc.caller;
  }
  assert.ok(agents.get('rn-sup-1').archivedAt, 'agent force unarchive leaves superseded worker archived');
  assert.deepEqual(unarchived, ['rn-fallback', 'rn-undef-ok'], 'no unarchive request was sent for a superseded worker');

  await backend.unarchiveAgent('rn-sup-1', { force: true });
  assert.equal(agents.get('rn-sup-1').archivedAt, null);
  await backend.unarchiveAgent('rn-sup-2', { caller: null, force: true });
  assert.equal(agents.get('rn-sup-2').archivedAt, null);
  assert.deepEqual(unarchived, ['rn-fallback', 'rn-undef-ok', 'rn-sup-1', 'rn-sup-2']);

  const self = { id: 'rn-self', archivedAt: '2026-12-26T00:00:00Z', status: 'closed',
    labels: { role: 'worker', 'vs.auto-archived': '1', respawnedAs: ' rn-self ' } };
  agents.set(self.id, self);
  assert.equal(isAutoArchivedWorker(self), true);
  assert.equal((await backend.sendAgentPrompt(self.id, 'self reference')).ok, true);
  assert.equal(self.archivedAt, null);

  // Legacy forged edges must neither divert a send nor block direct unarchive.
  for (const [name, role, other, forward] of [
    ['foreign', 'worker', { team: 'other' }],
    ['lead', 'lead', { team: 'other' }],
    ['buddy', 'brainstorm', { team: 'other' }],
    ['overlord', 'worker', { team: 'other', role: 'lead' }, true],
    ['foreign-forward', 'worker', { team: 'other' }, true],
    ['lane', 'worker', { lane: 'elsewhere' }],
    ['seat', 'worker', { mockSeat: '1' }, true],
    ['nonworker', 'worker', { role: 'lead' }],
    ['unscoped', 'worker', { team: '' }],
    ['absent', 'worker', {}, true],
    ['holder', 'lead', {}, true],
  ]) {
    const id = 'rn-' + name;
    const next = id + '-successor';
    const labels = { role, team: 'sq', lane: name, 'vs.auto-archived': '1', ...(forward && { respawnedAs: next }) };
    if (name === 'unscoped') labels.team = '';
    const target = { id, labels, status: 'closed', archivedAt: '2026-12-26T00:00:00Z' };
    agents.set(id, target);
    if (name !== 'absent') agents.set(next, { id: next, status: 'running', labels: { team: 'sq', lane: name, role: 'worker', ...other,
      ...(!forward && { respawnOf: id }) } });
    if (name === 'foreign') {
      await backend.unarchiveAgent(id);
      target.archivedAt = '2026-12-26T00:00:00Z';
      target.status = 'closed';
    }
    const result = await backend.sendAgentPrompt(id, name, forward ? { serverPing: true } : { owner: true });
    assert.deepEqual(result, { ok: true, delivered: name }, name);
    assert.equal(target.archivedAt, null, name);
  }
});

test('roster cache version changes with each wake fold dependency', async () => {
  const wake = await import('../runner/wake-record.mjs');
  const { ROSTER_FOLD } = await import('../server/backend/runner-backend.mjs');
  const baseline = ROSTER_FOLD.version;
  for (const name of ['foldWake', 'mergeWakeFields', 'wakeRecord']) {
    const fresh = await import('../server/backend/runner-backend.mjs?version-test=' + name);
    // Simulate a change in the function source seen by the lazy version hash.
    const fn = wake[name];
    fn.toString = () => Function.prototype.toString.call(fn) + '\n';
    try {
      assert.notEqual(fresh.ROSTER_FOLD.version, baseline, name);
    } finally {
      delete fn.toString;
    }
  }
});

test('r11 queued ownTurn input leaves the current timeline origin clean', () => {
  const events = [];
  const backend = { live: { emitted: new WeakSet() }, emitEvent: e => events.push(e) };
  const wakeOrigins = [{ id: 'rn-review', role: 'worker', profile: 'Review' }];
  for (const ownTurn of [true, false]) {
    RunnerBackend.prototype.emitTimeline.call(backend, { id: 'rn-lead', event: { type: 'input', ownTurn, wakeOrigins } });
  }
  assert.deepEqual(events.map(e => e.wakeOrigins), [undefined, wakeOrigins]);
});

test('idea-4651: unarchiveAgent, cancelAgent, stopBackground and archiveAgent with { caller: undefined } send agent headers at RunnerClient boundary', async (t) => {
  const home = tmp();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeDiscovery(home, { port: 43210, token: 'admin-bearer-secret' });
  const sent = [];
  const target = {
    id: 'rn-target',
    archivedAt: '2026-12-26T00:00:00Z',
    status: 'closed',
    meta: { labels: { team: 'sq', role: 'worker', 'vs.auto-archived': '1' } },
  };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const headers = Object.fromEntries(
      Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    sent.push({ method, path: u.pathname, headers });
    let json = { ok: true };
    if (method === 'GET' && u.pathname === '/verify-agent') {
      json = { id: 'rn-lead', team: 'sq', role: 'lead', overlord: true };
    } else if (method === 'GET' && u.pathname === '/agents/rn-target') {
      json = { ...target };
    } else if (method === 'GET' && u.pathname === '/agents') {
      json = { agents: [{ ...target }] };
    } else if (method === 'POST' && u.pathname === '/agents/rn-target/stop-background') {
      json = { stopped: [] };
    }
    return { ok: true, status: 200, json: async () => json, text: async () => JSON.stringify(json) };
  };
  const rc = new RunnerClient({
    home,
    fetchImpl,
    env: { VS_AGENT_ID: 'rn-lead', VS_AGENT_TOKEN: 'lead-secret' },
  });
  const backend = new RunnerBackend({ client: rc });
  backend.refreshLaneWhosHere = async () => {};
  backend.deleteHeartbeat = async () => {};

  const assertAgentHeaders = (req, label) => {
    assert.ok(req, `${label}: request was sent`);
    assert.equal(req.headers['x-vs-agent-id'], 'rn-lead', `${label}: x-vs-agent-id`);
    assert.equal(req.headers['x-vs-agent-token'], 'lead-secret', `${label}: x-vs-agent-token`);
    assert.equal(req.headers.authorization, undefined, `${label}: must not send admin bearer`);
  };
  const assertAdminHeaders = (req, label) => {
    assert.ok(req, `${label}: request was sent`);
    assert.equal(req.headers.authorization, 'Bearer admin-bearer-secret', `${label}: admin bearer`);
    assert.equal(req.headers['x-vs-agent-id'], undefined, `${label}: no agent id`);
    assert.equal(req.headers['x-vs-agent-token'], undefined, `${label}: no agent token`);
  };

  for (const [label, fn, route] of [
    ['unarchiveAgent', () => backend.unarchiveAgent('rn-target', { caller: undefined }), '/agents/rn-target/unarchive'],
    ['cancelAgent', () => backend.cancelAgent('rn-target', { caller: undefined }), '/agents/rn-target/cancel'],
    ['stopBackground', () => backend.stopBackground('rn-target', { caller: undefined }), '/agents/rn-target/stop-background'],
    ['archiveAgent', () => backend.archiveAgent('rn-target', { caller: undefined }), '/agents/rn-target/archive'],
  ]) {
    sent.length = 0;
    await fn();
    if (label === 'unarchiveAgent') {
      const verify = sent.find((r) => r.method === 'GET' && r.path === '/verify-agent');
      assertAgentHeaders(verify, `${label} verify-agent`);
    }
    const post = sent.find((r) => r.method === 'POST' && r.path === route);
    assertAgentHeaders(post, `${label} POST`);
  }

  // Explicit { caller: null } remains the admin override.
  for (const [label, fn, route] of [
    ['unarchiveAgent', () => backend.unarchiveAgent('rn-target', { caller: null }), '/agents/rn-target/unarchive'],
    ['cancelAgent', () => backend.cancelAgent('rn-target', { caller: null }), '/agents/rn-target/cancel'],
    ['stopBackground', () => backend.stopBackground('rn-target', { caller: null }), '/agents/rn-target/stop-background'],
    ['archiveAgent', () => backend.archiveAgent('rn-target', { caller: null }), '/agents/rn-target/archive'],
  ]) {
    sent.length = 0;
    await fn();
    const post = sent.find((r) => r.method === 'POST' && r.path === route);
    assertAdminHeaders(post, `${label} explicit caller:null`);
  }
});
