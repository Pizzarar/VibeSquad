// B5: a closed Buddy whose runner status is lost/parked (saved session) resumes in place; the rest are replaced.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner } from '../runner/runner.mjs';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { RunnerHttpError } from '../server/backend/runner-client.mjs';
import { RunnerBackend } from '../server/backend/runner-backend.mjs';
import { performBrainstormRestart, resetBrainstormRestartState } from '../server/brainstorm.mjs';
import { until } from './helpers/load-budget.mjs';

// The brainstorm cases use a mock daemon (Paseo-style); pin lanes to Paseo so the real runner is never started.
process.env.VS_DEFAULT_BACKEND = 'paseo';
delete process.env.VS_BACKEND;

const dirs = [];
const runners = [];
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-resume-')); dirs.push(d); return d; };
after(() => { for (const r of runners) r.shutdown(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function fakeSpawn() {
  const calls = [];
  const impl = (file, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0, null); };
    child.push = (o) => child.stdout.write(JSON.stringify(o) + '\n');
    child.stdin.on('data', () => setImmediate(() => child.push({ type: 'result', subtype: 'success' })));
    const sid = `sess-${calls.length + 1}`;
    setImmediate(() => child.push({ type: 'system', subtype: 'init', session_id: sid, model: 'm' }));
    calls.push({ args, child });
    return child;
  };
  impl.calls = calls;
  return impl;
}
const mkRunner = (dir, spawnImpl) => {
  const r = new Runner({ dir, adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) }, parkGraceMs: 60_000, bgProbe: null });
  runners.push(r);
  return r;
};

test('a runner restart makes an idle agent lost; resume() brings it back in place (parked, idea-122), the next send with --resume', async () => {
  const dir = tmp();
  const s1 = fakeSpawn();
  const r1 = mkRunner(dir, s1);
  const id = r1.create({ provider: 'claude', cwd: os.tmpdir(), prompt: 'hello' });
  await until(() => r1.status(id).status === 'idle' && r1.status(id).resumable);
  assert.equal(r1.status(id).status, 'idle');
  // restart: a fresh Runner on the same log dir has no live child
  const s2 = fakeSpawn();
  const r2 = mkRunner(dir, s2);
  assert.equal(r2.status(id).status, 'lost');
  assert.equal(r2.resume(id), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(s2.calls.length, 0, 'a prompt-less claude resume starts no process');
  assert.equal(r2.status(id).status, 'parked', 'back in place: parked until its next send');
  r2.send(id, 'next');
  await until(() => r2.status(id).status === 'idle');
  assert.equal(s2.calls.length, 1);
  assert.ok(s2.calls[0].args.includes('--resume') && s2.calls[0].args.includes('sess-1'), s2.calls[0].args.join(' '));
  assert.deepEqual(r2.list(), [id], 'same id, no new agent');
  assert.ok(r2.timeline(id).some((e) => e.type === 'input' && e.text === 'hello'), 'history kept');
});

test('send to a lost (restarted) agent resumes it in place instead of "not running"', async () => {
  const dir = tmp();
  const s1 = fakeSpawn();
  const r1 = mkRunner(dir, s1);
  const id = r1.create({ provider: 'claude', cwd: os.tmpdir(), prompt: 'hello' });
  await until(() => r1.status(id).status === 'idle' && r1.status(id).resumable);
  assert.equal(r1.status(id).status, 'idle');
  // restart: a fresh Runner on the same log dir has no live child -> lost
  const s2 = fakeSpawn();
  const r2 = mkRunner(dir, s2);
  assert.equal(r2.status(id).status, 'lost');
  // send must resume in place (same id + session), not throw "agent <id> is not running"
  assert.doesNotThrow(() => r2.send(id, 'follow up'));
  await until(() => r2.status(id).status === 'idle');
  assert.equal(s2.calls.length, 1, 'spawned once');
  assert.ok(s2.calls[0].args.includes('--resume') && s2.calls[0].args.includes('sess-1'), s2.calls[0].args.join(' '));
  assert.deepEqual(r2.list(), [id], 'same id, no new agent');
  assert.ok(r2.timeline(id).some((e) => e.type === 'input' && e.text === 'follow up'), 'new prompt logged');
});

test('resume() refuses an exited agent, a session-less one, and an unknown id', async () => {
  const dir = tmp();
  const r1 = mkRunner(dir, fakeSpawn());
  const exited = r1.create({ provider: 'claude', cwd: os.tmpdir() });
  await until(() => r1.status(exited).resumable);
  r1.shutdown(); // logs exit
  const noSession = 'rn-nosession';
  r1.store.append(noSession, 'created', { provider: 'claude', model: null, cwd: os.tmpdir(), meta: {} });
  r1.store.append(noSession, 'status', { status: 'running' });
  const s2 = fakeSpawn();
  const r2 = mkRunner(dir, s2);
  assert.equal(r2.resume(exited), false);
  assert.equal(r2.resume(noSession), false);
  assert.equal(r2.resume('rn-missing'), false);
  assert.equal(s2.calls.length, 0, 'nothing spawned');
});

test('resume() keeps the role prompt of a lost agent (--append-system-prompt-file)', async () => {
  const dir = tmp();
  const r1 = mkRunner(dir, fakeSpawn());
  const id = r1.create({ provider: 'claude', cwd: os.tmpdir(), systemPrompt: 'You are the ADE Buddy.', prompt: 'hi' });
  await until(() => r1.status(id).status === 'idle' && r1.status(id).resumable);
  const s2 = fakeSpawn();
  const r2 = mkRunner(dir, s2);
  assert.equal(r2.resume(id), true);
  r2.send(id, 'next'); // the parked agent's process starts on its next send
  await until(() => s2.calls.length === 1 && r2.status(id).status === 'idle');
  const args = s2.calls[0].args;
  const i = args.indexOf('--append-system-prompt-file');
  assert.ok(i >= 0, args.join(' '));
  assert.ok(existsSync(args[i + 1]), 'prompt file exists');
  assert.equal(readFileSync(args[i + 1], 'utf8'), 'You are the ADE Buddy.');
  assert.ok(!args.includes('--append-system-prompt'), 'no inline prompt arg');
});

test('an archived agent is never resumed (resume() false, nothing spawned)', async () => {
  const dir = tmp();
  const r1 = mkRunner(dir, fakeSpawn());
  const id = r1.create({ provider: 'claude', cwd: os.tmpdir(), prompt: 'hi' });
  await until(() => r1.status(id).status === 'idle' && r1.status(id).resumable);
  r1.archive(id);
  const s2 = fakeSpawn();
  const r2 = mkRunner(dir, s2);
  assert.equal(r2.resume(id), false);
  assert.equal(s2.calls.length, 0);
});

// RunnerBackend.refreshAgent against a stub client.
const rec = (status, archivedAt = null) => ({ id: 'rn-1', provider: 'claude', cwd: '/x', meta: {}, status, createdAt: 't', updatedAt: 't', archivedAt });
function stubBackend({ resumable, failWith, archived = false }) {
  const calls = [];
  const state = { status: 'lost' };
  const client = {
    request: async (method, route) => {
      calls.push(`${method} ${route}`);
      if (route.endsWith('/resume')) {
        if (failWith) throw failWith;
        if (!resumable) throw new RunnerHttpError(409, 'agent cannot be resumed');
        state.status = 'idle';
        return { ok: true };
      }
      return rec(state.status, archived ? Date.now() : null);
    },
  };
  return { backend: new RunnerBackend({ client }), calls };
}

test('RunnerBackend.refreshAgent: a lost (closed) agent resumes in place', async () => {
  const { backend, calls } = stubBackend({ resumable: true });
  const a = await backend.refreshAgent('rn-1');
  assert.equal(a.id, 'rn-1');
  assert.equal(a.status, 'idle');
  assert.ok(calls.includes('POST /agents/rn-1/resume'));
});

test('RunnerBackend.refreshAgent: a non-resumable agent stays closed (caller replaces it)', async () => {
  const { backend } = stubBackend({ resumable: false });
  assert.equal((await backend.refreshAgent('rn-1')).status, 'closed');
});

test('RunnerBackend.refreshAgent: an archived agent is not resumed', async () => {
  const { backend, calls } = stubBackend({ resumable: true, archived: true });
  await backend.refreshAgent('rn-1');
  assert.ok(!calls.some((c) => c.endsWith('/resume')), calls.join(', '));
});

test('RunnerBackend.refreshAgent: a transient failure (503 cap, runner down) is rethrown, not treated as not-resumable', async () => {
  const { backend } = stubBackend({ failWith: new RunnerHttpError(503, 'AGENT_CAP') });
  await assert.rejects(() => backend.refreshAgent('rn-1'), (e) => e.status === 503);
  const { backend: b2 } = stubBackend({ failWith: new Error('ipc broke') });
  await assert.rejects(() => b2.refreshAgent('rn-1'), /ipc broke/);
});

// Brainstorm level: reopen vs replace. The daemon mock stands in for either backend's refreshAgent.
const bs = (status) => ({ id: 'rn-1', title: 'BRAINSTORM · ADE', status, updatedAt: '2026-11-02T04:00:00Z', labels: { team: 'sq', lane: 'ade', role: 'brainstorm' } });
function daemon({ resumable, refreshError }) {
  const agents = new Map([['rn-1', bs('closed')]]);
  const d = {
    agents,
    created: 0,
    isConnected: () => true,
    fetchAgents: async () => ({ entries: [...agents.values()].filter((a) => !a.archivedAt).map((agent) => ({ agent })), pageInfo: { hasMore: false, nextCursor: null } }),
    fetchAgent: async (id) => ({ agent: agents.get(id) ?? null }),
    updateAgent: async (id, { labels }) => { const a = agents.get(id); if (a && labels) a.labels = { ...a.labels, ...labels }; },
    archiveAgent: async (id) => { agents.get(id).archivedAt = 'x'; return { archivedAt: 'x' }; },
    cancelAgent: async () => {},
    detachAgent: async () => {},
    refreshAgent: async (id) => { if (refreshError) throw refreshError; if (resumable) agents.get(id).status = 'idle'; return agents.get(id); },
    createAgent: async (req) => { d.created++; const id = `rn-new-${d.created}`; agents.set(id, { id, status: 'idle', labels: { ...(req.labels ?? {}) } }); return { id, labels: { ...(req.labels ?? {}) } }; },
  };
  return d;
}
async function withHome(fn) {
  const dir = tmp();
  const prev = process.env.VIBESQUAD_HOME;
  const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_HOME = path.join(dir, '.vibesquad');
  mkdirSync(process.env.VIBESQUAD_HOME, { recursive: true });
  // Pin the registry: a repo-root teams.json with backend:"runner" lanes (main checkout) would make getBackend() a RoutingBackend that sends rn- ids to the real runner.
  process.env.VIBESQUAD_TEAMS_FILE = path.join(dir, 'teams.json');
  writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [] }));
  const restore = (k, v) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
  try { return await fn(dir); } finally { restore('VIBESQUAD_HOME', prev); restore('VIBESQUAD_TEAMS_FILE', prevTeams); }
}

test('Spin Up on a resumable closed Buddy reopens it: same id, no new agent', () => withHome(async (dir) => {
  resetBrainstormRestartState();
  const d = daemon({ resumable: true });
  const r = await performBrainstormRestart({ reason: 'start-brainstorm', teamId: 'sq', laneId: 'ade', agentClient: d }, dir);
  assert.equal(r.reused, true);
  assert.equal(r.reopened, true);
  assert.equal(r.newAgentId, 'rn-1');
  assert.equal(d.created, 0);
  assert.equal(d.agents.get('rn-1').status, 'idle');
}));

test('Spin Up on a non-resumable closed Buddy replaces it (new agent, old retired)', () => withHome(async (dir) => {
  resetBrainstormRestartState();
  const d = daemon({ resumable: false });
  const r = await performBrainstormRestart({ reason: 'start-brainstorm', teamId: 'sq', laneId: 'ade', agentClient: d }, dir);
  assert.notEqual(r.reused, true);
  assert.equal(d.created, 1);
  assert.notEqual(r.newAgentId, 'rn-1');
}));

test('Spin Up on a closed Buddy whose reopen throws (cap / runner down) errors and does NOT replace it', () => withHome(async (dir) => {
  resetBrainstormRestartState();
  const d = daemon({ refreshError: new RunnerHttpError(503, 'AGENT_CAP') });
  const r = await performBrainstormRestart({ reason: 'start-brainstorm', teamId: 'sq', laneId: 'ade', agentClient: d }, dir);
  assert.equal(r.ok, false);
  assert.equal(r.existingAgentId, 'rn-1');
  assert.match(r.error, /AGENT_CAP/);
  assert.equal(d.created, 0, 'no replacement spawned');
  assert.equal(d.agents.get('rn-1').archivedAt, undefined, 'old Buddy not retired');
}));

test('Spin Up on a closed Buddy whose reopen answers 409 (not resumable) replaces it', () => withHome(async (dir) => {
  resetBrainstormRestartState();
  const d = daemon({ refreshError: new RunnerHttpError(409, 'agent cannot be resumed') });
  const r = await performBrainstormRestart({ reason: 'start-brainstorm', teamId: 'sq', laneId: 'ade', agentClient: d }, dir);
  assert.notEqual(r.reused, true);
  assert.equal(d.created, 1);
  assert.notEqual(r.newAgentId, 'rn-1');
}));

// idea-3525 (Bug176 M1): the worktree sweep still holding the run lock after the backend's retry is retryable, never
// "not resumable": the Buddy is not replaced, either as the 503 refreshAgent throws or as a 409 busy passed through.
for (const [label, mkErr] of [
  ['the backend\'s exhausted retry (503 WORKTREE_CLEANUP_BUSY)', async () => {
    const client = { async request(method, p) { if (p.endsWith('/resume')) throw new RunnerHttpError(409, 'worktree cleanup is in progress; retry shortly'); return {}; } };
    const b = new RunnerBackend({ client, buildPrefix: async () => '' });
    b.busyRetryMs = 50;
    b.fetchAgent = async () => ({ agent: { ...bs('closed'), archivedAt: null } });
    return b.refreshAgent('rn-1').then(() => null, (e) => e);
  }],
  ['a 409 WORKTREE_CLEANUP_BUSY passed through', async () => new RunnerHttpError(409, 'worktree cleanup is in progress; retry shortly')],
]) {
  test(`Spin Up on a closed Buddy whose reopen meets the worktree sweep (${label}) errors and does NOT replace it`, () => withHome(async (dir) => {
    resetBrainstormRestartState();
    const refreshError = await mkErr();
    assert.ok(refreshError, 'fixture: refreshAgent threw');
    const d = daemon({ refreshError });
    const r = await performBrainstormRestart({ reason: 'start-brainstorm', teamId: 'sq', laneId: 'ade', agentClient: d }, dir);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'reopen-failed');
    assert.match(r.error, /worktree cleanup is in progress/);
    assert.equal(d.created, 0, 'no replacement spawned');
    assert.equal(d.agents.get('rn-1').archivedAt, undefined, 'old Buddy not retired');
  }));
}
