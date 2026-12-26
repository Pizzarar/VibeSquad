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
import { createAcpAdapter } from '../runner/adapters/acp.mjs';
import { Runner } from '../runner/runner.mjs';
import { reduceTurn, providerFaultOf } from '../server/backend/runner-backend.mjs';
import { getUsage, clearUsageCache, buildUsageReviewPrompt } from '../server/providers-catalog.mjs';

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
