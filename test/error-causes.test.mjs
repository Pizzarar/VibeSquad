// Reproduction and regression tests for solid-w22-error-causes:
// idea-1364, idea-3628, idea-2858, idea-1473.
import './setup/hermetic.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { createAcpAdapter, rpcErrorText } from '../runner/adapters/acp.mjs';
import { Runner } from '../runner/runner.mjs';
import { reduceTurn, providerFaultOf } from '../server/backend/runner-backend.mjs';
import { getUsage, clearUsageCache, buildUsageReviewPrompt } from '../server/providers-catalog.mjs';
import { DEFAULT_REDACT_MAX_CHARS, redactStderr, formatStderrTail } from '../runner/provider-errors.mjs';
import { providerLimitKind } from '../runner/provider-limit.mjs';

const tmp = () => {
  const base = process.env.VS_TEST_TMPDIR || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'error-causes-'));
};

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 42424;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.written = [];
  child.stdin.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try { child.written.push(JSON.parse(line)); } catch { /* ignore */ }
    }
  });
  child.kill = () => {};
  return child;
}

function writeAgentLog(home, id, events) {
  const dir = path.join(home, 'runner', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const lines = events.map((e, seq) => JSON.stringify({ seq, ...e })).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines, 'utf8');
}

// --- idea-1364 & idea-3628: claude adapter error_during_execution + stderr tail ---

test('idea-1364 / idea-3628: claude error_during_execution without result includes redacted stderr tail and keeps classification null', async () => {
  const root = tmp();
  const child = fakeChild();
  const events = [];
  const adapter = createClaudeAdapter({
    spawnImpl: () => child,
    command: process.execPath,
    mcp: false,
    promptsDir: path.join(root, 'prompts'),
  });
  const handle = adapter.start({
    id: 'rn-claude-err',
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit: () => {},
  });
  handle.send('do work');
  child.stderr.write('fatal crash Authorization: Bearer secret-tok-12345\n'); // gitleaks:allow fake token
  child.stderr.write('API_KEY=sk-live1234567890abcd rate limit 429\n'); // gitleaks:allow fake token
  await tick();
  child.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    stop_reason: 'tool_error',
  }) + '\n');
  await tick();
  const err = events.find((e) => e.type === 'error');
  assert.ok(err, 'error event emitted');
  assert.notEqual(err.message, 'error_during_execution', 'must not be bare error_during_execution');
  assert.match(err.message, /error_during_execution/);
  assert.match(err.message, /tool_error/);
  assert.match(err.message, /fatal crash/);
  assert.ok(!err.message.includes('secret-tok-12345'), 'bearer secret redacted');
  assert.ok(!err.message.includes('sk-live1234567890abcd'), 'api key secret redacted');
  assert.equal(providerFaultOf({ type: 'error', ...err }), null, 'error_during_execution classification unchanged even when stderr mentions 429/rate limit');
  handle.kill();
});

test('idea-1364 / idea-3628: claude non-zero exit carries redacted bounded stderr without altering providerFaultOf', async () => {
  const root = tmp();
  const child = fakeChild();
  let exitInfo = null;
  const adapter = createClaudeAdapter({
    spawnImpl: () => child,
    command: process.execPath,
    mcp: false,
    promptsDir: path.join(root, 'prompts'),
  });
  adapter.start({
    id: 'rn-claude-exit',
    cwd: root,
    env: {},
    emit: () => {},
    onExit: (info) => { exitInfo = info; },
  });
  child.stderr.write('oops token=sk-secret9876543210 RESOURCE_EXHAUSTED 429\n'); // gitleaks:allow fake token
  await tick();
  child.emit('exit', 1, null);
  await tick();
  assert.ok(exitInfo, 'exit received');
  assert.equal(exitInfo.code, 1);
  assert.equal(exitInfo.error, undefined, 'error left unset so stderr cannot change fault classification');
  assert.match(exitInfo.stderr ?? '', /oops/);
  assert.ok(!String(exitInfo.stderr ?? '').includes('sk-secret9876543210'), 'secret redacted');
  assert.equal(providerFaultOf({ type: 'exit', ...exitInfo }), null, 'classification unchanged');
});

test('idea-1364 / idea-3628: acp non-zero exit without RPC error carries redacted bounded stderr without altering providerFaultOf', async () => {
  const root = tmp();
  const child = fakeChild();
  let exitInfo = null;
  const adapter = createAcpAdapter({
    spawnImpl: () => child,
    provider: 'opencode',
    command: process.execPath,
    args: [],
    mcp: false,
  });
  adapter.start({
    id: 'rn-acp-exit',
    cwd: root,
    env: {},
    emit: () => {},
    onExit: (info) => { exitInfo = info; },
  });
  child.stderr.write('segfault bearer tok_abc123456 insufficient balance 429\n'); // gitleaks:allow fake token
  await tick();
  child.emit('exit', 139, null);
  await tick();
  assert.ok(exitInfo, 'exit received');
  assert.equal(exitInfo.code, 139);
  assert.equal(exitInfo.error, undefined, 'error left unset so stderr cannot change fault classification');
  assert.match(exitInfo.stderr ?? '', /segfault/);
  assert.ok(!String(exitInfo.stderr ?? '').includes('tok_abc123456'), 'secret redacted');
  assert.equal(providerFaultOf({ type: 'exit', ...exitInfo }), null, 'classification unchanged');
});

// --- idea-1364 / idea-3628: reduceTurn and providers-catalog fold ---

test('idea-1364 / idea-3628: reduceTurn surfaces stoppedBy and redacted stderr tail on exit', () => {
  const t = { status: 'running', errored: false, awaiting: true };
  const ev = reduceTurn(t, {
    type: 'exit',
    seq: 5,
    code: 143,
    stoppedBy: 'archive',
    stderr: 'bye OPENAI_API_KEY=sk-nope1234567890', // gitleaks:allow fake token
  });
  assert.equal(ev?.kind, 'turn_ended');
  assert.equal(ev?.outcome?.kind, 'failed');
  assert.match(ev.outcome.error.message, /code 143/);
  assert.match(ev.outcome.error.message, /archive/);
  assert.match(ev.outcome.error.message, /bye/);
  assert.ok(!ev.outcome.error.message.includes('sk-nope1234567890'), 'secret redacted');
});

test('idea-1364 / idea-3628 / idea-1473 / idea-2858: providers-catalog preserves error_during_execution cause, stop cause, profile, and actual provider/model', () => {
  const home = tmp();
  clearUsageCache();
  const d = Date.UTC(2026, 11, 20, 12);
  // 1) error_during_execution followed by bare exit code 1
  writeAgentLog(home, 'rn-cause1', [
    { ts: d, type: 'created', provider: 'claude', model: 'claude-sonnet-5-5', meta: { lane: 'solid', role: 'worker', profile: 'Implement - Sonnet' } },
    { ts: d + 1000, type: 'error', message: 'error_during_execution (stderr: boom detail)', subtype: 'error_during_execution' },
    { ts: d + 2000, type: 'exit', code: 1 },
  ]);
  // 2) SIGTERM (143) with no profile on created, stopped by archive
  writeAgentLog(home, 'rn-sig143', [
    { ts: d + 3000, type: 'created', provider: 'opencode', model: 'deepseek/deepseek-v4.1-flash', meta: { lane: 'solid', role: 'worker' } },
    { ts: d + 4000, type: 'archive' },
    { ts: d + 5000, type: 'exit', code: 143, stoppedBy: 'archive', profile: 'Pre-check - Flash' },
  ]);
  // 3) failover mismatch context: profile says Pre-check - Flash, actual provider is opencode
  writeAgentLog(home, 'rn-fo1', [
    { ts: d + 6000, type: 'created', provider: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', meta: { lane: 'solid', role: 'worker', profile: 'Pre-check - Flash' } },
    { ts: d + 7000, type: 'exit', code: 143, error: 'opencode exited (code 143) after: terminated' },
  ]);

  const u = getUsage({ home, git: () => '' });
  const byId = Object.fromEntries(u.recentErrors.map((e) => [e.agentId, e]));

  assert.match(byId['rn-cause1'].message, /exit code 1.*error_during_execution.*boom detail/, 'exit code 1 preserves earlier error_during_execution cause');
  assert.equal(byId['rn-sig143'].profile, 'Pre-check - Flash', 'exit.profile fills missing profile');
  assert.equal(byId['rn-sig143'].stoppedBy, 'archive', 'stop cause recorded');
  assert.match(byId['rn-sig143'].message, /exit code 143.*archive/);
  assert.equal(byId['rn-fo1'].provider, 'opencode');
  assert.equal(byId['rn-fo1'].model, 'opencode-go/deepseek-v4.1-flash');

  const prompt = buildUsageReviewPrompt(u, { home });
  assert.match(prompt, /Pre-check - Flash \[opencode\/opencode-go\/deepseek-v4\.1-flash\] \(rn-fo1\): opencode exited \(code 143\)/, 'usage prompt names actual provider/model that ran');
  assert.doesNotMatch(prompt, /- unknown \(rn-/, 'no bare unknown label when role/provider is known');
});

// --- idea-1473: runner records profile and stopCause on exit 143 ---

test('idea-1473: runner records profile and stoppedBy on archive/cancel/review-timeout/kill exits', async () => {
  const dir = tmp();
  const children = new Map();
  const adapter = {
    name: 'fake',
    canPark: false,
    start({ id, emit, onExit }) {
      const state = { emit, onExit };
      children.set(id, state);
      emit('status', { status: 'running' });
      return {
        pid: 99999,
        send() { return true; },
        cancel() { onExit({ code: 143, signal: 'SIGTERM' }); },
        kill() { onExit({ code: 143, signal: 'SIGTERM' }); },
      };
    },
  };
  const runner = new Runner({ dir, adapters: { fake: adapter }, archiveKillMs: 20 });
  const idArchive = runner.create({ provider: 'fake', model: 'm1', cwd: dir, prompt: 'work', meta: { role: 'worker', profile: 'Pre-check - Flash' } });
  await tick();
  runner.archive(idArchive);
  await tick(50);
  const exArchive = runner.timeline(idArchive).find((e) => e.type === 'exit');
  assert.ok(exArchive, 'archive exit logged');
  assert.equal(exArchive.profile, 'Pre-check - Flash');
  assert.equal(exArchive.stoppedBy, 'archive');

  const idKill = runner.create({ provider: 'fake', model: 'm1', cwd: dir, prompt: 'work', meta: { role: 'worker', profile: 'Implement - Gemini' } });
  await tick();
  runner.kill(idKill);
  await tick();
  const exKill = runner.timeline(idKill).find((e) => e.type === 'exit');
  assert.ok(exKill, 'kill exit logged');
  assert.equal(exKill.profile, 'Implement - Gemini');
  assert.equal(exKill.stoppedBy, 'kill');

  const idCancel = runner.create({ provider: 'fake', model: 'm1', cwd: dir, prompt: 'work', meta: { role: 'worker', profile: 'Review - Sonnet' } });
  await tick();
  runner.cancel(idCancel);
  await tick();
  const exCancel = runner.timeline(idCancel).find((e) => e.type === 'exit');
  assert.ok(exCancel, 'cancel exit logged');
  assert.equal(exCancel.profile, 'Review - Sonnet');
  assert.equal(exCancel.stoppedBy, 'cancel');

  // An earlier cancel/interrupt cleared by a fresh running turn must not blame a later external SIGTERM.
  const idExternal = runner.create({ provider: 'fake', model: 'm1', cwd: dir, prompt: 'work', meta: { role: 'worker', profile: 'Implement - Gemini' } });
  await tick();
  const liveEntry = children.get(idExternal);
  liveEntry.emit('status', { status: 'idle' });
  liveEntry.emit('status', { status: 'running' });
  // Simulate a cancel that does not kill the process, followed by a new turn, then external SIGTERM.
  const origCancel = runner.live.get(idExternal).handle.cancel;
  runner.live.get(idExternal).handle.cancel = () => {};
  runner.cancel(idExternal);
  liveEntry.emit('status', { status: 'running' });
  runner.live.get(idExternal).handle.cancel = origCancel;
  liveEntry.onExit({ code: 143, signal: 'SIGTERM' });
  await tick();
  const exExternal = runner.timeline(idExternal).find((e) => e.type === 'exit');
  assert.ok(exExternal, 'external exit logged');
  assert.equal(exExternal.profile, 'Implement - Gemini');
  assert.equal(exExternal.stoppedBy, undefined, 'old cancel cleared when a fresh turn started');
});

test('idea-1364 / idea-3628: claude m.errors redacted, non-error_* message preserved, and stderr tail bounded to 600 chars', async () => {
  const root = tmp();
  const child = fakeChild();
  const events = [];
  const adapter = createClaudeAdapter({
    spawnImpl: () => child,
    command: process.execPath,
    mcp: false,
    promptsDir: path.join(root, 'prompts'),
  });
  const handle = adapter.start({
    id: 'rn-claude-edge',
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit: () => {},
  });
  handle.send('one');
  child.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['tool crash token=sk-secretabcdef1234', 'x'.repeat(800)], // gitleaks:allow fake token
  }) + '\n');
  await tick();
  const e1 = events.filter((e) => e.type === 'error')[0];
  assert.ok(e1, 'error event for m.errors');
  assert.match(e1.message, /error_during_execution:/);
  assert.ok(!e1.message.includes('sk-secretabcdef1234'), 'secret redacted before clipping');
  assert.ok(e1.message.length <= 630, `message bounded (got ${e1.message.length})`);
  assert.equal(providerFaultOf({ type: 'error', ...e1 }), null, 'error_during_execution stays non-provider fault');

  // Non-error_* empty result keeps message text unchanged while attaching redacted stderr.
  handle.send('two');
  child.stderr.write('Bearer my-secret-jwt-9999 ' + 'y'.repeat(900) + ' tail-marker\n'); // gitleaks:allow fake token
  await tick();
  child.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
  }) + '\n');
  await tick();
  const e2 = events.filter((e) => e.type === 'error')[1];
  assert.ok(e2, 'error event for non-error_*');
  assert.equal(e2.message, 'success', 'non-error_* message preserved for classification');
  assert.ok(e2.stderr.length <= 600, `stderr bounded to 600 (got ${e2.stderr.length})`);
  assert.match(e2.stderr, /tail-marker$/);
  assert.ok(!e2.stderr.includes('my-secret-jwt-9999'), 'bearer secret redacted');
  handle.kill();
});

test('idea-1473 / idea-2858: buildUsageReviewPrompt falls back from unknown profile to role + actual provider/model', () => {
  const prompt = buildUsageReviewPrompt({
    totals: { turns: 1, costUsd: 0 },
    recentErrors: [
      { agentId: 'rn-unk', profile: 'unknown', provider: 'antigravity-cli', model: 'gemini-4-hydrogen-low', role: 'worker', message: 'exit code 143', stoppedBy: 'runner-shutdown' },
    ],
  }, { home: tmp() });
  assert.match(prompt, /- worker \[antigravity-cli\/gemini-4-hydrogen-low\] \(rn-unk\): exit code 143 \(stopped by runner-shutdown\)/);
  assert.doesNotMatch(prompt, /- unknown \(rn-unk\)/);
});

// --- Review follow-up tests (5023a223c findings 1, 2, 3) ---

test('runner stopCause: cancel then idle then natural crash has no stoppedBy; review-timeout then fresh turn then crash has none', async () => {
  const dir = tmp();
  const children = new Map();
  const adapter = {
    name: 'fake',
    canPark: false,
    start({ id, emit, onExit }) {
      children.set(id, { emit, onExit });
      emit('status', { status: 'running' });
      return {
        pid: 88881,
        send() { return true; },
        cancel() {}, // simulate interrupt that lets process stay alive
        kill() { onExit({ code: 143, signal: 'SIGTERM' }); },
      };
    },
  };
  const runner = new Runner({ dir, adapters: { fake: adapter }, archiveKillMs: 20 });

  // 1) cancel -> idle -> natural crash (no fresh turn in between)
  const idCancelIdle = runner.create({ provider: 'fake', model: 'm1', cwd: dir, prompt: 'work', meta: { role: 'worker' } });
  await tick();
  runner.cancel(idCancelIdle);
  children.get(idCancelIdle).emit('status', { status: 'idle' });
  children.get(idCancelIdle).onExit({ code: 143, signal: 'SIGTERM' });
  await tick();
  const exCancelIdle = runner.timeline(idCancelIdle).find((e) => e.type === 'exit');
  assert.ok(exCancelIdle, 'exit logged after cancel+idle');
  assert.equal(exCancelIdle.stoppedBy, undefined, 'cancel cleared on idle before natural crash');

  // 2) review-timeout -> idle -> fresh turn -> natural crash
  const idTimeout = runner.create({ provider: 'fake', model: 'm1', cwd: dir, prompt: 'work', meta: { role: 'worker' } });
  await tick();
  runner.cancel(idTimeout, 'review-timeout');
  children.get(idTimeout).emit('status', { status: 'idle' });
  children.get(idTimeout).emit('status', { status: 'running' });
  children.get(idTimeout).onExit({ code: 143, signal: 'SIGTERM' });
  await tick();
  const exTimeout = runner.timeline(idTimeout).find((e) => e.type === 'exit');
  assert.ok(exTimeout, 'exit logged after review-timeout+fresh turn');
  assert.equal(exTimeout.stoppedBy, undefined, 'review-timeout cleared when fresh turn starts');

  // 3) kill() overwrites stale review-timeout instead of keeping it
  const idKillAfter = runner.create({ provider: 'fake', model: 'm1', cwd: dir, prompt: 'work', meta: { role: 'worker' } });
  await tick();
  runner.cancel(idKillAfter, 'review-timeout');
  runner.kill(idKillAfter);
  await tick();
  const exKillAfter = runner.timeline(idKillAfter).find((e) => e.type === 'exit');
  assert.ok(exKillAfter, 'exit logged after kill');
  assert.equal(exKillAfter.stoppedBy, 'kill', 'kill() overwrites prior turn-interrupt stopCause');
});

test('runner stopCause: archive, kill, runner-shutdown, attested-mismatch, review-timeout keep their cause when idle precedes exit', async () => {
  const dir = tmp();
  const children = new Map();
  let nextModel = 'expected-model';
  const adapter = {
    name: 'fake',
    canPark: false,
    start({ id, emit, onExit }) {
      const state = { emit, onExit, killEmitsIdle: true };
      children.set(id, state);
      emit('status', { status: 'running' });
      return {
        pid: 88882,
        send() { return true; },
        cancel() {
          emit('status', { status: 'idle' });
          if (state.exitOnCancel) onExit({ code: 143, signal: 'SIGTERM' });
        },
        kill() {
          if (state.killEmitsIdle) emit('status', { status: 'idle' });
          onExit({ code: 143, signal: 'SIGTERM' });
        },
      };
    },
  };
  const runner = new Runner({ dir, adapters: { fake: adapter }, archiveKillMs: 20 });

  // archive (mid-turn) with idle emitted during cancel
  const idArchive = runner.create({ provider: 'fake', model: nextModel, cwd: dir, prompt: 'work', meta: { role: 'worker' } });
  await tick();
  runner.archive(idArchive);
  await tick(50);
  const exArchive = runner.timeline(idArchive).find((e) => e.type === 'exit');
  assert.equal(exArchive?.stoppedBy, 'archive', 'archive kept across idle');

  // kill with idle emitted before exit
  const idKill = runner.create({ provider: 'fake', model: nextModel, cwd: dir, prompt: 'work', meta: { role: 'worker' } });
  await tick();
  runner.kill(idKill);
  await tick();
  const exKill = runner.timeline(idKill).find((e) => e.type === 'exit');
  assert.equal(exKill?.stoppedBy, 'kill', 'kill kept across idle');

  // review-timeout where cancel emits idle then exits
  const idRev = runner.create({ provider: 'fake', model: nextModel, cwd: dir, prompt: 'work', meta: { role: 'worker' } });
  await tick();
  children.get(idRev).exitOnCancel = true;
  runner.cancel(idRev, 'review-timeout');
  await tick();
  const exRev = runner.timeline(idRev).find((e) => e.type === 'exit');
  assert.equal(exRev?.stoppedBy, 'review-timeout', 'review-timeout kept when cancel emits idle before exit');

  // attested-mismatch with idle emitted before exit
  const idMismatch = runner.create({
    provider: 'fake',
    model: 'claude-sonnet-4-6',
    cwd: dir,
    prompt: 'work',
    meta: { role: 'worker', labels: { 'vs.attested-model': 'claude-sonnet-4-6', 'vs.tier': 'A' } },
  });
  await tick();
  children.get(idMismatch).emit('session', { sessionId: 's-bad', model: 'wrong-model' });
  await tick();
  const exMismatch = runner.timeline(idMismatch).find((e) => e.type === 'exit');
  assert.equal(exMismatch?.stoppedBy, 'attested-mismatch', 'attested-mismatch kept across idle');

  // runner-shutdown with idle emitted before exit
  const idShut = runner.create({ provider: 'fake', model: nextModel, cwd: dir, prompt: 'work', meta: { role: 'worker' } });
  await tick();
  runner.shutdown({ keepResumable: false });
  await tick();
  const shutExits = runner.timeline(idShut).filter((e) => e.type === 'exit');
  assert.ok(shutExits.some((e) => e.reason === 'runner-shutdown' || e.stoppedBy === 'runner-shutdown'), 'runner-shutdown recorded');
});

test('providers-catalog fold: stale cancel/review-timeout cleared, real stops kept across idle, unarchive clears archive', () => {
  const home = tmp();
  clearUsageCache();
  const d = Date.UTC(2026, 11, 21, 12);

  // 1) cancel -> idle -> natural crash: no stoppedBy
  writeAgentLog(home, 'rn-cat-cancel', [
    { ts: d, type: 'created', provider: 'claude', model: 'm1', meta: { lane: 'solid', role: 'worker' } },
    { ts: d + 100, type: 'status', status: 'running' },
    { ts: d + 200, type: 'cancel' },
    { ts: d + 300, type: 'status', status: 'idle' },
    { ts: d + 400, type: 'exit', code: 143 },
  ]);

  // 2) review-timeout -> idle -> fresh turn -> natural crash: no stoppedBy
  writeAgentLog(home, 'rn-cat-rt-fresh', [
    { ts: d, type: 'created', provider: 'claude', model: 'm1', meta: { lane: 'solid', role: 'worker' } },
    { ts: d + 100, type: 'status', status: 'running' },
    { ts: d + 200, type: 'error', code: 'REVIEW_TIMEOUT', message: 'timed out' },
    { ts: d + 300, type: 'cancel', reason: 'review-timeout' },
    { ts: d + 400, type: 'status', status: 'idle' },
    { ts: d + 500, type: 'status', status: 'running' },
    { ts: d + 600, type: 'exit', code: 143 },
  ]);

  // 3) review-timeout -> idle -> exit: keeps review-timeout
  writeAgentLog(home, 'rn-cat-rt-exit', [
    { ts: d, type: 'created', provider: 'claude', model: 'm1', meta: { lane: 'solid', role: 'worker' } },
    { ts: d + 100, type: 'status', status: 'running' },
    { ts: d + 200, type: 'error', code: 'REVIEW_TIMEOUT', message: 'timed out' },
    { ts: d + 300, type: 'cancel', reason: 'review-timeout' },
    { ts: d + 400, type: 'status', status: 'idle' },
    { ts: d + 500, type: 'exit', code: 143 },
  ]);

  // 4) archive -> idle -> exit (old log without stoppedBy): keeps archive
  writeAgentLog(home, 'rn-cat-arch', [
    { ts: d, type: 'created', provider: 'claude', model: 'm1', meta: { lane: 'solid', role: 'worker' } },
    { ts: d + 100, type: 'status', status: 'running' },
    { ts: d + 200, type: 'archive' },
    { ts: d + 300, type: 'cancel', reason: 'archive' },
    { ts: d + 400, type: 'status', status: 'idle' },
    { ts: d + 500, type: 'exit', code: 143 },
  ]);

  // 5) archive -> unarchive -> running -> crash: no stoppedBy
  writeAgentLog(home, 'rn-cat-unarch', [
    { ts: d, type: 'created', provider: 'claude', model: 'm1', meta: { lane: 'solid', role: 'worker' } },
    { ts: d + 100, type: 'archive' },
    { ts: d + 200, type: 'unarchive' },
    { ts: d + 300, type: 'status', status: 'running' },
    { ts: d + 400, type: 'exit', code: 143 },
  ]);

  // 6) attested mismatch -> idle -> exit (old log without stoppedBy): keeps attested-mismatch
  writeAgentLog(home, 'rn-cat-mismatch', [
    { ts: d, type: 'created', provider: 'claude', model: 'm1', meta: { lane: 'solid', role: 'worker' } },
    { ts: d + 100, type: 'error', code: 'ATTESTED_MODEL_MISMATCH', message: 'mismatch' },
    { ts: d + 200, type: 'status', status: 'idle' },
    { ts: d + 300, type: 'exit', code: 143 },
  ]);

  // 7) runner-shutdown exit reason
  writeAgentLog(home, 'rn-cat-shut', [
    { ts: d, type: 'created', provider: 'claude', model: 'm1', meta: { lane: 'solid', role: 'worker' } },
    { ts: d + 100, type: 'exit', code: 143, reason: 'runner-shutdown' },
  ]);

  const u = getUsage({ home, git: () => '' });
  const byId = Object.fromEntries(u.recentErrors.map((e) => [e.agentId, e]));

  assert.equal(byId['rn-cat-cancel'].stoppedBy, undefined, 'catalog clears cancel on idle');
  assert.equal(byId['rn-cat-cancel'].message, 'exit code 143');
  assert.equal(byId['rn-cat-rt-fresh'].stoppedBy, undefined, 'catalog clears review-timeout on fresh running');
  assert.equal(byId['rn-cat-rt-fresh'].message, 'exit code 143');
  assert.equal(byId['rn-cat-rt-exit'].stoppedBy, 'review-timeout', 'catalog keeps review-timeout across idle');
  assert.equal(byId['rn-cat-arch'].stoppedBy, 'archive', 'catalog keeps archive across idle');
  assert.equal(byId['rn-cat-unarch'].stoppedBy, undefined, 'catalog clears archive on unarchive');
  assert.equal(byId['rn-cat-mismatch'].stoppedBy, 'attested-mismatch', 'catalog records attested-mismatch across idle');
  assert.equal(byId['rn-cat-shut'].stoppedBy, 'runner-shutdown', 'catalog records runner-shutdown');
});

test('redactStderr: large KEY/TOKEN/kv inputs finish quickly and secrets straddling the cut never leak', () => {
  const t0 = Date.now();
  const keyFlood = redactStderr('KEY'.repeat(100_000));
  const tokFlood = redactStderr('TOKEN'.repeat(100_000));
  const kvFlood = redactStderr('a='.repeat(50_000) + 'TOKEN=sk-secret9876543210'); // gitleaks:allow fake token
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `large redaction must finish quickly (took ${elapsed} ms)`);
  assert.ok(!kvFlood.includes('sk-secret9876543210'), 'secret after large prefix not leaked');
  assert.equal(keyFlood, '[redacted]', 'single unbroken overlong token replaced with [redacted]');
  assert.equal(tokFlood, '[redacted]', 'single unbroken overlong token replaced with [redacted]');

  // Head cut straddling secret at maxChars boundary
  const headSecret = 'hello '.repeat(10) + 'sk-secret9876543210abcdef'; // gitleaks:allow fake token
  const headCut = redactStderr(headSecret, { keep: 'head', maxChars: 66 }); // cuts inside sk-secret...
  assert.ok(!headCut.includes('sk-sec'), `head cut must not leak partial sk- token (got: ${headCut})`);

  // Tail cut straddling sk-, TOKEN=, Bearer (inside token, right after Bearer, and inside Bearer)
  const tailSk = 'sk-secret9876543210abcdef ' + 'ok '.repeat(30); // gitleaks:allow fake token
  const cutSk = redactStderr(tailSk, { keep: 'tail', maxChars: tailSk.length - 3 }); // cuts right after sk-
  assert.ok(!cutSk.includes('secret9876543210'), `tail cut after sk- must not leak (got: ${cutSk})`);

  const tailTok = 'API_KEY=mysecretvalue12345 ' + 'ok '.repeat(30); // gitleaks:allow fake token
  const cutTok = redactStderr(tailTok, { keep: 'tail', maxChars: tailTok.length - 8 }); // cuts right after API_KEY=
  assert.ok(!cutTok.includes('mysecretvalue12345'), `tail cut after API_KEY= must not leak (got: ${cutTok})`);

  const tailBearer = 'Authorization: Bearer mybearertok9999 ' + 'ok '.repeat(30); // gitleaks:allow fake token
  const cutBearerInside = redactStderr(tailBearer, { keep: 'tail', maxChars: tailBearer.length - 17 }); // cuts inside "Bearer"
  assert.ok(!cutBearerInside.includes('mybearertok9999'), `tail cut inside Bearer must not leak (got: ${cutBearerInside})`);
  const cutBearerAfter = redactStderr(tailBearer, { keep: 'tail', maxChars: tailBearer.length - 22 }); // cuts right after "Bearer "
  assert.ok(!cutBearerAfter.includes('mybearertok9999'), `tail cut after Bearer must not leak (got: ${cutBearerAfter})`);

  // Whole kept window is one unbroken token: redacted cleanly without leaking any fragment
  const unbroken = formatStderrTail(['Bearer ' + 'z'.repeat(10_000)], 600); // gitleaks:allow fake token
  assert.equal(unbroken, 'Bearer [redacted]', 'overlong Bearer token redacted before clipping');
  assert.ok(!unbroken.includes('zzzz'), 'no partial unbroken secret leaked');
  assert.equal(formatStderrTail(['z'.repeat(10_000)], 600), '[redacted]', 'unbroken overlong token becomes [redacted]');
  assert.equal(formatStderrTail(['Bearer ' + 'z'.repeat(100_000)], 600), 'Bearer [redacted]', 'overlong Bearer token redacted before clipping without 64 KB cap'); // gitleaks:allow fake token
});

test('claude non-error_* subtype with empty result keeps subtype as message for classification and puts detail separately', async () => {
  const root = tmp();
  const child = fakeChild();
  const events = [];
  const adapter = createClaudeAdapter({
    spawnImpl: () => child,
    command: process.execPath,
    mcp: false,
    promptsDir: path.join(root, 'prompts'),
  });
  const handle = adapter.start({
    id: 'rn-claude-classify',
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit: () => {},
  });
  handle.send('go');
  child.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
    errors: ['429 rate limit exceeded token=sk-secret12345678'], // gitleaks:allow fake token
  }) + '\n');
  await tick();
  const err = events.find((e) => e.type === 'error');
  assert.ok(err, 'error event emitted');
  assert.equal(err.message, 'success', 'message stays subtype for providerLimitKind/providerFaultOf');
  assert.equal(providerLimitKind(err.message), null, 'limit classification unchanged');
  assert.equal(providerFaultOf({ type: 'error', ...err }), null, 'fault classification unchanged');
  assert.match(err.detail ?? '', /429 rate limit exceeded/, 'redacted detail carried separately');
  assert.ok(!String(err.detail ?? '').includes('sk-secret12345678'), 'secret in detail redacted');
  handle.kill();
});

test('idea-4647: claude error_* emits CLI errors[] as separate detail without matching assistant prose', async () => {
  const root = tmp();
  const child = fakeChild();
  const events = [];
  const adapter = createClaudeAdapter({
    spawnImpl: () => child,
    command: process.execPath,
    mcp: false,
    promptsDir: path.join(root, 'prompts'),
  });
  const handle = adapter.start({
    id: 'rn-claude-billing-detail',
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit: () => {},
  });

  // Case 1: empty result, CLI errors[] reports billing error.
  handle.send('one');
  child.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['Credit balance is too low'],
  }) + '\n');
  await tick();
  const e1 = events.filter((e) => e.type === 'error')[0];
  assert.equal(e1.message, 'error_during_execution: Credit balance is too low');
  assert.equal(e1.subtype, 'error_during_execution');
  assert.equal(e1.detail, 'Credit balance is too low');
  assert.equal(providerFaultOf({ type: 'error', ...e1 }), null, 'providerFaultOf keeps error_* excluded');

  // Case 2: assistant prose mentions credit balance, CLI errors[] does not.
  handle.send('two');
  child.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    result: 'I checked why the credit balance is too low in the mock.',
    errors: ['Tool Bash failed'],
  }) + '\n');
  await tick();
  const e2 = events.filter((e) => e.type === 'error')[1];
  assert.equal(e2.message, 'I checked why the credit balance is too low in the mock.');
  assert.equal(e2.subtype, 'error_during_execution');
  assert.equal(e2.detail, 'Tool Bash failed');

  // Case 3: assistant prose mentions credit balance, no errors[] at all.
  handle.send('three');
  child.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'error_max_turns',
    is_error: true,
    result: 'Credit balance is too low when testing billing.',
  }) + '\n');
  await tick();
  const e3 = events.filter((e) => e.type === 'error')[2];
  assert.equal(e3.detail, undefined);

  const { isBillingError } = await import('../runner/provider-limit.mjs');
  assert.equal(isBillingError(e1.message, { subtype: e1.subtype, detail: e1.detail }), true);
  assert.equal(isBillingError(e2.message, { subtype: e2.subtype, detail: e2.detail }), false);
  assert.equal(isBillingError(e3.message, { subtype: e3.subtype, detail: e3.detail }), false);

  handle.kill();
});

test('idea-4648: claude adapter classifies billing detail before truncating and handles success+is_error+empty result', async () => {
  const { isBillingError } = await import('../runner/provider-limit.mjs');
  const root = tmp();
  const child = fakeChild();
  const events = [];
  const adapter = createClaudeAdapter({
    spawnImpl: () => child,
    command: process.execPath,
    mcp: false,
    promptsDir: path.join(root, 'prompts'),
  });
  const handle = adapter.start({
    id: 'rn-claude-4648',
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit: () => {},
  });

  const cases = [
    {
      label: 'real credit wall in detail',
      frame: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Your credit balance is too low to access the Anthropic API.'] },
      expected: true,
    },
    {
      label: 'tool text quoting credit balance',
      frame: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Tool Bash failed: output contained "credit balance is too low"'] },
      expected: false,
    },
    {
      label: 'success + is_error + empty result with billing detail',
      frame: { type: 'result', subtype: 'success', is_error: true, result: '', errors: ['API Error: 402 Payment Required'] },
      expected: true,
    },
    {
      label: 'success + is_error + empty result with tool quote detail',
      frame: { type: 'result', subtype: 'success', is_error: true, result: '', errors: ['Hook failed: grep found "credit balance is too low"'] },
      expected: false,
    },
    {
      label: 'long errors[] (>600 chars) with credit wall at end',
      frame: { type: 'result', subtype: 'success', is_error: true, result: '', errors: ['long prefix '.repeat(70), 'Credit balance is too low'] },
      expected: true,
    },
    {
      label: 'long errors[] (>600 chars) with credit wall dropped from tail',
      frame: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Credit balance is too low', 'tail filler '.repeat(70)] },
      expected: true,
    },
    {
      label: 'long API Error JSON (>600 chars) classified before truncation',
      frame: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [`API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."},"request_id":"${'req '.repeat(200)}"}`] },
      expected: true,
    },
    {
      label: 'credit wall beyond errors.slice(-10)',
      frame: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Credit balance is too low', ...Array(11).fill('Tool failed')] },
      expected: true,
    },
    {
      label: 'whitespace-only errors[] falls back to m.error',
      frame: { type: 'result', subtype: 'success', is_error: true, result: '', errors: ['   '], error: 'Credit balance is too low' },
      expected: true,
    },
    {
      label: 'single errors[] entry containing pipe separator is not split',
      frame: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Bash failed: echo ok | Credit balance is too low'] },
      expected: false,
    },
    {
      label: 'separate errors[] entries joined with pipe preserve detailBilling',
      frame: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Bash failed: echo ok', 'Credit balance is too low'] },
      expected: true,
    },
  ];

  for (let i = 0; i < cases.length; i++) {
    handle.send(`turn-${i}`);
    child.stdout.write(JSON.stringify(cases[i].frame) + '\n');
    await tick();
  }

  const errs = events.filter((e) => e.type === 'error');
  assert.equal(errs.length, cases.length);
  for (let i = 0; i < cases.length; i++) {
    const err = errs[i];
    assert.ok((err.detail ?? '').length <= 600, `${cases[i].label}: detail stays bounded`);
    assert.equal(
      isBillingError(err.message, { subtype: err.subtype, detail: err.detail, detailBilling: err.detailBilling }),
      cases[i].expected,
      cases[i].label,
    );
  }
  assert.equal(errs[5].detailBilling, true, 'dropped-from-tail billing entry keeps detailBilling');
  assert.equal(errs[5].detail.includes('Credit balance'), false, 'detail itself was tail-truncated to 600 chars');

  handle.kill();
});

// --- Tier A review follow-up tests (H1, M1, L4, L1) ---

function leakedSubstr(output, secret, minLen = 6) {
  for (let i = 0; i + minLen <= secret.length; i++) {
    const sub = secret.slice(i, i + minLen);
    if (output.includes(sub)) return sub;
  }
  return null;
}

function hasCutRedactedMarker(output) {
  // Check for partial '[redacted]' prefix at end or suffix at start.
  const marker = '[redacted]';
  for (let i = 1; i < marker.length; i++) {
    if (output.endsWith(marker.slice(0, i))) return `trailing ${marker.slice(0, i)}`;
    if (output.startsWith(marker.slice(i))) return `leading ${marker.slice(i)}`;
  }
  return null;
}

test('H1: sliding cut across spaced separators, JSON, quotes, headers, Bearer, long whitespace and long tokens never leaks >=6 chars at any caller limit', () => {
  const SEC = 'Qz7wPkXv9mR2nL'; // 14 chars, fake test secret
  const templates = [
    `API_KEY = ${SEC}`,
    `"client_secret" : "${SEC}"`,
    `password : ${SEC}`,
    `PASSWORD='${SEC}'`,
    `api_key: "${SEC}"`,
    `{"access_token": "${SEC}"}`,
    `x-api-key: ${SEC}`,
    `Authorization: Bearer ${SEC}`,
    `Bearer    ${SEC}`,
    `TOKEN=${' '.repeat(80)}${SEC}`,
    `secret\n:\n${SEC}`,
    `TOKEN\u00a0=\u00a0${SEC}`,
    `MY_VERY_LONG_PREFIX_NAME_FOR_SOME_SERVICE_ACCOUNT_CREDENTIAL_SECRET_TOKEN = ${SEC}`,
    `sk-${SEC}`,
    `eyJ${SEC}.payload.sig`,
  ];
  const fill = (n) => Array.from({ length: n }, (_, i) => (i % 7 === 6 ? ' ' : 'w')).join('');

  // Slide cut across every position at real caller limits: 64 (stop_reason head), 200 (catalog), 600 (m.error/m.errors/stderr tail), 4096 (stored stderr)
  const cases = [
    { keep: 'head', maxChars: 64 },
    { keep: 'tail', maxChars: 200 },
    { keep: 'tail', maxChars: 600 },
    { keep: 'head', maxChars: 600 },
    { keep: 'tail', maxChars: DEFAULT_REDACT_MAX_CHARS },
  ];

  for (const { keep, maxChars } of cases) {
    for (const tmpl of templates) {
      for (let off = -6; off <= tmpl.length + 6; off++) {
        let input;
        if (keep === 'tail') {
          const postLen = Math.max(0, maxChars - (tmpl.length - off));
          input = fill(1200) + ' ' + tmpl + ' ' + fill(postLen);
        } else {
          const preLen = Math.max(0, maxChars - off);
          input = fill(preLen) + ' ' + tmpl + ' ' + fill(1200);
        }
        const out = redactStderr(input, { keep, maxChars });
        assert.ok(out.length <= maxChars, `length <= ${maxChars} (got ${out.length})`);
        const leak = leakedSubstr(out, SEC, 6);
        assert.equal(leak, null, `leaked ${JSON.stringify(leak)} in keep=${keep} max=${maxChars} off=${off} tmpl=${JSON.stringify(tmpl)} -> ${JSON.stringify(out.slice(0, 80))}`);
        const cutMarker = hasCutRedactedMarker(out);
        assert.equal(cutMarker, null, `cut [redacted] marker (${cutMarker}) in keep=${keep} max=${maxChars} -> ${JSON.stringify(out.slice(0, 40))} ... ${JSON.stringify(out.slice(-40))}`);
      }
    }
  }

  // Whitespace runs longer than any margin (> 65536) and single tokens longer than the window (> 65536)
  const hugeCases = [
    `TOKEN=${' '.repeat(80_000)}${SEC}`,
    `${'ok '.repeat(30_000)}TOKEN=${' '.repeat(80_000)}${SEC}`,
    `TOKEN${' '.repeat(80_000)}=${' '.repeat(80_000)}${SEC}`,
    `Bearer${' '.repeat(80_000)}${SEC}`,
    `"client_secret"${' '.repeat(80_000)}:${' '.repeat(80_000)}"${SEC}"`,
    `API_KEY=${'x!'.repeat(40_000)}${SEC}`,
    `API_KEY = ${'x!'.repeat(40_000)}${SEC}`,
    `MY_KEY_${'a'.repeat(5000)} = ${SEC} ${'ok '.repeat(25_000)}`,
    `Bearer ${'z!'.repeat(40_000)}${SEC}`,
  ];
  for (const input of hugeCases) {
    for (const keep of ['tail', 'head']) {
      for (const maxChars of [64, 600, DEFAULT_REDACT_MAX_CHARS]) {
        const out = redactStderr(input, { keep, maxChars });
        assert.ok(out.length <= maxChars, `huge length <= ${maxChars}`);
        const leak = leakedSubstr(out, SEC, 6);
        assert.equal(leak, null, `huge leaked ${JSON.stringify(leak)} keep=${keep} max=${maxChars}`);
        assert.equal(hasCutRedactedMarker(out), null, `huge cut marker keep=${keep} max=${maxChars}`);
      }
    }
    const tailOut = formatStderrTail([input], 600);
    assert.ok(tailOut.length <= 600);
    assert.equal(leakedSubstr(tailOut, SEC, 6), null, 'formatStderrTail huge leaked');
    assert.equal(hasCutRedactedMarker(tailOut), null, 'formatStderrTail huge cut marker');
  }
});

test('H1 e2e: claude adapter m.error and stored stderr redact spaced/JSON/whitespace secrets straddling 600 and 4096 cuts', async () => {
  const root = tmp();
  const child = fakeChild();
  const events = [];
  const adapter = createClaudeAdapter({
    spawnImpl: () => child,
    command: process.execPath,
    mcp: false,
    promptsDir: path.join(root, 'prompts'),
  });
  const handle = adapter.start({
    id: 'rn-claude-h1-e2e',
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit: () => {},
  });
  const SEC = 'Hunter2SecretPw9'; // fake test secret
  // Place the 600-char tail cut right inside the key name before ` = ` / ` : ` / long spaces
  const mErrorPayloads = [
    `prefix API_KEY = ${SEC} ${'ok '.repeat(193)}`,
    `prefix {"client_secret" : "${SEC}"} ${'ok '.repeat(192)}`,
    `prefix password : ${SEC} ${'ok '.repeat(193)}`,
    `prefix TOKEN=${' '.repeat(80)}${SEC} ${'ok '.repeat(170)}`,
  ];
  for (const payload of mErrorPayloads) {
    handle.send('go');
    child.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error: payload,
    }) + '\n');
    await tick();
  }
  const errEvents = events.filter((e) => e.type === 'error');
  assert.equal(errEvents.length, mErrorPayloads.length);
  for (const ev of errEvents) {
    assert.equal(leakedSubstr(ev.message, SEC, 6), null, `m.error leaked secret: ${ev.message.slice(0, 120)}`);
    assert.equal(hasCutRedactedMarker(ev.message), null, `m.error cut marker: ${ev.message.slice(0, 120)}`);
  }

  // Stored Claude stderr straddling DEFAULT_REDACT_MAX_CHARS (4096) with spaced separator
  const pad4096 = 'ok '.repeat(1364); // ~4092 chars
  child.stderr.write(`lead API_KEY = ${SEC} ${pad4096}\n`);
  await tick();
  handle.send('go-stderr');
  child.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
  }) + '\n');
  await tick();
  const lastErr = events.filter((e) => e.type === 'error').at(-1);
  assert.equal(leakedSubstr(lastErr.message, SEC, 6), null, `stored stderr leaked secret: ${lastErr.message.slice(0, 120)}`);
  handle.kill();
});

test('H1 perf: 1e6-char inputs stay fast across all callers', () => {
  const big = 'TOKEN= '.repeat(142_857) + 'tail_end'; // ~1e6 chars
  const bigSpaces = 'TOKEN=' + ' '.repeat(1_000_000) + 'secretvalue12345'; // gitleaks:allow fake token
  const bigWord = 'a'.repeat(1_000_000);
  const bigEyj = 'eyJ-'.repeat(250_000);

  for (const [label, s] of [['tokeqsp', big], ['spaces', bigSpaces], ['word', bigWord], ['eyj', bigEyj]]) {
    const t0 = Date.now();
    redactStderr(s, { keep: 'head', maxChars: 64 });
    redactStderr(s, { keep: 'tail', maxChars: 600 });
    redactStderr(s, { keep: 'tail', maxChars: DEFAULT_REDACT_MAX_CHARS });
    formatStderrTail([s], 600);
    rpcErrorText({ message: 'Internal error' }, [s]);
    reduceTurn({ status: 'running', errored: false, awaiting: true }, { type: 'exit', seq: 2, code: 1, stderr: s });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `1e6-char ${label} across callers took ${elapsed}ms (limit 1000ms)`);
  }

  // Catalog fold with 1e6 stderr
  const home = tmp();
  clearUsageCache();
  const d = Date.UTC(2026, 11, 22, 12);
  writeAgentLog(home, 'rn-perf-cat', [
    { ts: d, type: 'created', provider: 'claude', model: 'm1', meta: { lane: 'solid', role: 'worker' } },
    { ts: d + 100, type: 'exit', code: 1, stderr: bigSpaces },
  ]);
  const t1 = Date.now();
  const u = getUsage({ home, git: () => '' });
  const catElapsed = Date.now() - t1;
  assert.ok(catElapsed < 1000, `catalog 1e6 stderr took ${catElapsed}ms`);
  const rec = u.recentErrors.find((e) => e.agentId === 'rn-perf-cat');
  assert.ok(rec, 'catalog recorded rn-perf-cat');
  assert.equal(leakedSubstr(rec.message, 'secretvalue12345', 6), null, 'catalog 1e6 whitespace secret redacted');
});

test('M1 / L4: catalog clears stop causes after exit and on resume; repeated/out-of-order exits preserve cause; old cancel does not blame later crash', () => {
  const home = tmp();
  clearUsageCache();
  const d = Date.UTC(2026, 11, 23, 12);
  const c = { ts: d, type: 'created', provider: 'claude', model: 'm1', meta: { lane: 'solid', role: 'worker' } };

  // 1) runner-shutdown -> resume -> natural crash
  writeAgentLog(home, 'rn-m1-shut', [
    c,
    { ts: d + 1, type: 'status', status: 'running' },
    { ts: d + 2, type: 'exit', code: null, reason: 'runner-shutdown' },
    { ts: d + 10, type: 'status', status: 'running' },
    { ts: d + 11, type: 'status', status: 'idle' },
    { ts: d + 12, type: 'status', status: 'running' },
    { ts: d + 20, type: 'exit', code: 1 },
  ]);

  // 2) kill -> resume -> natural crash
  writeAgentLog(home, 'rn-m1-kill', [
    c,
    { ts: d + 1, type: 'status', status: 'running' },
    { ts: d + 2, type: 'exit', code: 143, stoppedBy: 'kill' },
    { ts: d + 10, type: 'status', status: 'running' },
    { ts: d + 20, type: 'exit', code: 1 },
  ]);

  // 3) attested-mismatch -> resume -> natural crash
  writeAgentLog(home, 'rn-m1-att', [
    c,
    { ts: d + 1, type: 'error', code: 'ATTESTED_MODEL_MISMATCH', message: 'mm' },
    { ts: d + 2, type: 'exit', code: 143, stoppedBy: 'attested-mismatch' },
    { ts: d + 10, type: 'status', status: 'running' },
    { ts: d + 20, type: 'exit', code: 1 },
  ]);

  // 4) archive -> exit -> unarchive -> resume -> natural crash
  writeAgentLog(home, 'rn-m1-arch', [
    c,
    { ts: d + 1, type: 'archive' },
    { ts: d + 2, type: 'exit', code: 143, stoppedBy: 'archive' },
    { ts: d + 3, type: 'unarchive' },
    { ts: d + 10, type: 'status', status: 'running' },
    { ts: d + 20, type: 'exit', code: 1 },
  ]);

  // 5) stop -> resume -> natural crash
  writeAgentLog(home, 'rn-m1-stop', [
    c,
    { ts: d + 1, type: 'status', status: 'running' },
    { ts: d + 2, type: 'exit', code: 143, stoppedBy: 'stop' },
    { ts: d + 10, type: 'status', status: 'running' },
    { ts: d + 20, type: 'exit', code: 1 },
  ]);

  // 6) Repeated exit (shutdown marker followed by child SIGTERM without stoppedBy, no resume in between)
  writeAgentLog(home, 'rn-m1-repeat', [
    c,
    { ts: d + 1, type: 'status', status: 'running' },
    { ts: d + 2, type: 'exit', code: null, reason: 'runner-shutdown' },
    { ts: d + 3, type: 'exit', code: 143 },
  ]);

  // 7) Repeated kill exit (second exit lacks stoppedBy) must not lose 'kill'
  writeAgentLog(home, 'rn-m1-repeat-kill', [
    c,
    { ts: d + 1, type: 'status', status: 'running' },
    { ts: d + 2, type: 'exit', code: 143, stoppedBy: 'kill' },
    { ts: d + 3, type: 'exit', code: 143 },
  ]);

  // 8) Out-of-order exit: child exit 143 first, then shutdown exit with reason
  writeAgentLog(home, 'rn-m1-ooo', [
    c,
    { ts: d + 1, type: 'status', status: 'running' },
    { ts: d + 2, type: 'exit', code: 143 },
    { ts: d + 3, type: 'exit', code: null, reason: 'runner-shutdown' },
  ]);

  // 9) L4: pre-branch log with old cancel -> later turns -> natural crash without stoppedBy
  writeAgentLog(home, 'rn-l4-old-cancel', [
    c,
    { ts: d + 1, type: 'status', status: 'running' },
    { ts: d + 2, type: 'cancel' },
    { ts: d + 3, type: 'status', status: 'idle' },
    { ts: d + 4, type: 'input', text: 'next turn' },
    { ts: d + 5, type: 'status', status: 'running' },
    { ts: d + 6, type: 'status', status: 'idle' },
    { ts: d + 7, type: 'input', text: 'third turn' },
    { ts: d + 8, type: 'status', status: 'running' },
    { ts: d + 9, type: 'exit', code: 1 },
  ]);

  const u = getUsage({ home, git: () => '' });
  const byId = Object.fromEntries(u.recentErrors.map((e) => [e.agentId, e]));

  for (const id of ['rn-m1-shut', 'rn-m1-kill', 'rn-m1-att', 'rn-m1-arch', 'rn-m1-stop', 'rn-l4-old-cancel']) {
    assert.equal(byId[id]?.message, 'exit code 1', `${id} must report plain exit code 1 (got ${JSON.stringify(byId[id]?.message)})`);
    assert.equal(byId[id]?.stoppedBy, undefined, `${id} must not carry stale stoppedBy (got ${JSON.stringify(byId[id]?.stoppedBy)})`);
  }
  assert.equal(byId['rn-m1-repeat']?.stoppedBy, 'runner-shutdown', 'repeated exit keeps runner-shutdown');
  assert.match(byId['rn-m1-repeat']?.message ?? '', /stopped by runner-shutdown/);
  assert.equal(byId['rn-m1-repeat-kill']?.stoppedBy, 'kill', 'repeated kill exit keeps kill');
  assert.match(byId['rn-m1-repeat-kill']?.message ?? '', /stopped by kill/);
  assert.equal(byId['rn-m1-ooo']?.stoppedBy, 'runner-shutdown', 'out-of-order exit keeps runner-shutdown');
});

test('L1: unarchive after archive kill already fired keeps stoppedBy=archive when async exit arrives', async () => {
  const dir = tmp();
  const children = new Map();
  const adapter = {
    name: 'fake',
    canPark: false,
    start({ id, emit, onExit }) {
      const state = { emit, onExit, killCalled: false };
      children.set(id, state);
      emit('status', { status: 'idle' });
      return {
        pid: 88890,
        send() { return true; },
        cancel() {},
        kill() { state.killCalled = true; }, // async exit: onExit fires later
      };
    },
  };
  const runner = new Runner({ dir, adapters: { fake: adapter }, archiveKillMs: 20 });
  const id = runner.create({ provider: 'fake', model: 'm1', cwd: dir, prompt: 'work', meta: { role: 'worker' } });
  await tick();
  children.get(id).emit('status', { status: 'idle' });
  runner.archive(id);
  assert.equal(children.get(id).killCalled, true, 'archive kill fired');
  runner.unarchive(id);
  children.get(id).onExit({ code: 143, signal: 'SIGTERM' });
  await tick();
  const ex = runner.timeline(id).find((e) => e.type === 'exit');
  assert.ok(ex, 'exit logged');
  assert.equal(ex.stoppedBy, 'archive', 'exit caused by already-fired archive kill keeps stoppedBy=archive');
});

test('w26-redaction-lows item 6: long chain of repeated key words past 64 KB does not leak trailing secret and stays linear', () => {
  const SEC = 'Zq7SECRETVALUE';
  for (const [label, unit, count] of [
    ['A_TOKEN: chain', 'A_TOKEN: ', 9001],
    ['Bearer chain', 'Bearer ', 12001],
    ['A_KEY= chain', 'A_KEY= ', 12001],
  ]) {
    const input = 'x '.repeat(30_000) + unit.repeat(count) + SEC;
    const outTail = redactStderr(input, { keep: 'tail', maxChars: 600 });
    const outFmt = formatStderrTail([input], 600);
    assert.ok(!outTail.includes(SEC), `${label} leaked in redactStderr: ${outTail.slice(-80)}`);
    assert.ok(!outFmt.includes(SEC), `${label} leaked in formatStderrTail: ${outFmt.slice(-80)}`);
  }

  // Linear growth check on repeated key-word chain at two sizes (200 KB vs 800 KB).
  const small = 'A_TOKEN: '.repeat(22_000) + SEC;
  const large = 'A_TOKEN: '.repeat(88_000) + SEC;
  const t0 = performance.now();
  const o1 = redactStderr(small, { keep: 'tail', maxChars: 600 });
  const msSmall = performance.now() - t0;
  const t1 = performance.now();
  const o2 = redactStderr(large, { keep: 'tail', maxChars: 600 });
  const msLarge = performance.now() - t1;
  assert.ok(!o1.includes(SEC) && !o2.includes(SEC));
  assert.ok(msLarge < 500, `800 KB chain took ${msLarge.toFixed(1)}ms (200 KB took ${msSmall.toFixed(1)}ms)`);
});

test('w26-redaction-lows item 7: runner.kill() does not stamp stopCause when entry has no process handle', async () => {
  const dir = tmp();
  const adapter = {
    name: 'fake',
    canPark: false,
    start({ emit }) {
      emit('status', { status: 'running' });
      return { pid: 88891, send() { return true; }, cancel() {}, kill() {} };
    },
  };
  const runner = new Runner({ dir, adapters: { fake: adapter } });
  const id = runner.create({ provider: 'fake', model: 'm1', cwd: dir, prompt: 'work', meta: { role: 'worker' } });
  await tick();
  const entry = runner.live.get(id);
  assert.ok(entry, 'live entry exists');
  entry.handle = null;
  entry.stopCause = null;
  entry.stopKilling = false;
  entry.killSent = false;

  runner.kill(id, 'kill');
  assert.equal(entry.stopCause, null, 'kill() without handle must not stamp stopCause');
  assert.equal(entry.stopKilling, false, 'kill() without handle must not set stopKilling');
  assert.equal(entry.killSent, false, 'kill() without handle must not set killSent');
});
