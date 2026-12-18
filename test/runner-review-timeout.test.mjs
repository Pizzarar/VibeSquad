import './helpers/clean-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Runner } from '../runner/runner.mjs';
import { teamLogWriter } from '../runner/server.mjs';

const HOUR = 3600000;
const review = { team: 'project', lane: 'bug', role: 'worker', profile: 'Review' };

function setup(t, cap = 10) {
  const home = mkdtempSync(path.join(tmpdir(), 'review-timeout-'));
  const children = new Map();
  const runners = [];
  const adapter = {
    canPark: true,
    start({ id, emit }) {
      const child = { emit, cancels: 0, kills: 0 };
      children.set(id, child);
      return {
        send() { emit('status', { status: 'running' }); },
        cancel() { child.cancels++; },
        kill() { child.kills++; },
      };
    },
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => {
    for (const runner of runners) runner.shutdown();
    rmSync(home, { recursive: true, force: true });
  });
  function boot() {
    const runner = new Runner({ dir: path.join(home, 'agents'), adapters: { claude: adapter },
      teamLog: teamLogWriter(home), turnCaps: { claude: cap }, foldIndexFile: path.join(home, 'index') });
    runners.push(runner);
    return runner;
  }
  const runner = boot();
  return {
    runner, boot, children,
    spawn: (meta = review) => runner.create({ provider: 'claude', cwd: home, meta, prompt: 'inspect' }),
    advance: (ms) => t.mock.timers.tick(ms),
    log: () => readFileSync(path.join(home, 'teams/project/log.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)),
  };
}

test('only after an hour, interrupt the silent turn once without killing or reviving it after restart', (t) => {
  const { runner, children, spawn, advance, log, boot } = setup(t);
  const id = spawn();
  const child = children.get(id);
  child.emit('session', { sessionId: 'sess' });
  advance(HOUR);
  runner._sweepQuiet();
  assert.equal(child.cancels, 0);
  advance(1);
  runner._sweepQuiet();
  advance(HOUR + 1);
  runner._sweepQuiet();
  assert.equal(child.cancels, 1);
  assert.equal(child.kills, 0);
  assert.equal(runner.status(id).archivedAt, null);
  assert.deepEqual(log().map((m) => [m.lane, m.refs, m.text]),
    [['bug', [id], `review-timeout id=${id} ageMs=3600001 reason=running-no-progress`]]);
  runner.shutdown({ keepResumable: true });
  const next = boot();
  assert.deepEqual(next.recoverQueued(), []);
  assert.equal(next._cutTurn(id, review), false);
  assert.equal(next.status(id).resumable, true);
  next.send(id, 'fresh follow-up');
  assert.equal(next.status(id).status, 'running');
  assert.equal(next._cutTurn(id, review), true);
  assert.equal(log().length, 1);
});

test('timeline entries, tool calls, assistant and diagnostic output each protect an old running review', (t) => {
  const { runner, children, spawn, advance } = setup(t);
  const ids = ['tool', 'assistant', 'stderr', 'raw', 'meta'].map((type) => [type, spawn()]);
  advance(HOUR - 1);
  for (const [type, id] of ids) {
    if (type === 'meta') runner.updateMeta(id, { title: 'fresh' });
    else children.get(id).emit(type, { id: 'a', phase: 'call', text: 'fresh' });
  }
  advance(2);
  runner._sweepQuiet();
  for (const [type, id] of ids) assert.equal(children.get(id).cancels, 0, type);
});

test('never interrupts coordinators, conflicting identities, UX Review, or a review-shaped title', (t) => {
  const { runner, children, spawn, advance } = setup(t);
  for (const role of ['owner', 'lead', 'brainstorm', 'buddy', 'former-lead']) spawn({ ...review, role });
  spawn({ ...review, labels: { role: 'lead' } });
  spawn({ ...review, profile: 'Implement', title: 'Review' });
  spawn({ ...review, profile: 'UX Review' });
  spawn({ ...review, labels: { 'vs.route': 'role=implement' } });
  const promoted = spawn();
  runner.updateMeta(promoted, { role: 'lead' });
  advance(HOUR + 1);
  runner._sweepQuiet();
  for (const child of children.values()) assert.equal(child.cancels, 0);
});

test('quota hold and parked session stay intact', (t) => {
  const { runner, children, spawn, advance } = setup(t);
  const held = spawn();
  children.get(held).emit('error', { message: 'Quota exhausted, resets in 3 hours' });
  const parked = spawn();
  children.get(parked).emit('session', { sessionId: 'held' });
  children.get(parked).emit('status', { status: 'idle' });
  runner.park(parked);
  advance(HOUR * 2);
  runner._sweepQuiet();
  assert.equal(children.get(held).cancels, 0);
  assert.equal(runner.status(parked).status, 'parked');
  assert.equal(runner.status(parked).resumable, true);
});

test('queued review expires before quiet-slot admission, once across restart, leaving other jobs alone', (t) => {
  const { runner, children, spawn, advance, log, boot } = setup(t, 1);
  spawn({ ...review, profile: 'Implement' });
  const stale = spawn({ labels: { ...review, profile: 'Review - Gemini' } });
  const worker = spawn({ ...review, profile: 'Implement' });
  assert.equal(runner.status(stale).status, 'queued');
  advance(HOUR + 1);
  runner._sweepQuiet();
  assert.equal(children.has(stale), false);
  assert.equal(runner.status(stale).status, 'exited');
  assert.equal(runner.status(worker).status, 'running');
  runner.shutdown();
  const next = boot();
  assert.deepEqual(next.recoverQueued(), []);
  assert.equal(next.status(stale).status, 'exited');
  assert.deepEqual(log().map((m) => m.text), [`review-timeout id=${stale} ageMs=3600001 reason=queued-no-progress`]);
});

test('recoverQueued expires an old wait but preserves a fresh queued input', (t) => {
  const { runner, children, spawn, advance, log, boot } = setup(t, 1);
  spawn();
  const old = spawn();
  const fresh = spawn();
  advance(HOUR - 1);
  runner.send(fresh, 'new input');
  runner.shutdown();
  advance(2);
  const next = boot();
  assert.deepEqual(next.recoverQueued(), [fresh]);
  assert.equal(children.has(old), false);
  assert.equal(next.status(fresh).status, 'running');
  assert.deepEqual(log().map((m) => m.refs), [[old]]);
});

test('a slot freed between quiet sweeps cannot start an expired review', (t) => {
  const { runner, children, spawn, advance, log } = setup(t, 1);
  const blocker = spawn({ ...review, profile: 'Implement' });
  const id = spawn();
  advance(HOUR + 1);
  children.get(blocker).emit('status', { status: 'idle' });
  assert.equal(children.has(id), false);
  assert.equal(runner.status(id).status, 'exited');
  assert.deepEqual(log().map((m) => m.refs), [[id]]);
});

test('re-announcing the same queue position on boot does not restart the clock', (t) => {
  const { runner, children, spawn, advance, log, boot } = setup(t, 1);
  spawn();
  const id = spawn();
  advance(HOUR / 2);
  runner.shutdown();
  const next = boot();
  const blocker = next.create({ provider: 'claude', cwd: tmpdir(), meta: review, prompt: 'other' });
  assert.deepEqual(next.recoverQueued(), [id]);
  advance(HOUR / 2 + 1);
  next._sweepQuiet();
  assert.equal(children.has(id), false);
  assert.equal(children.get(blocker).cancels, 0);
  assert.equal(next.status(id).status, 'exited');
  assert.deepEqual(log().map((m) => m.refs), [[id]]);
});

test('a timed-out queued follow-up returns to parked with no owed input on reboot', (t) => {
  const { runner, children, spawn, advance, log, boot } = setup(t, 1);
  const id = spawn();
  children.get(id).emit('session', { sessionId: 'review-session' });
  children.get(id).emit('status', { status: 'idle' });
  runner.park(id);
  spawn({ ...review, profile: 'Implement' });
  runner.send(id, 'follow-up');
  runner.send(id, '/compact');
  assert.equal(runner.status(id).status, 'queued');
  advance(HOUR + 1);
  runner._sweepQuiet();
  assert.equal(runner.status(id).status, 'parked');
  assert.equal(runner.status(id).resumable, true);
  runner.shutdown();
  const next = boot();
  assert.deepEqual(next.recoverQueued(), []);
  assert.equal(next._owedOwn(id), null);
  assert.deepEqual(log().map((m) => m.refs), [[id]]);
});
