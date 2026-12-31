import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnNoShell } from '../runner/spawn.mjs';
import { LogStore } from '../runner/log.mjs';
import { Runner } from '../runner/runner.mjs';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { createAcpAdapter } from '../runner/adapters/acp.mjs';

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-runner-')); tmpDirs.push(d); return d; };
const tick = () => new Promise((r) => setTimeout(r, 15));

// Fake child process: captures stdin lines, lets the test push stdout lines.
function fakeSpawn(onStdin) {
  const calls = [];
  const impl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit('exit', null, 'SIGTERM');
    child.written = [];
    child.stdin.on('data', (d) => {
      for (const l of String(d).split('\n').filter(Boolean)) {
        const m = JSON.parse(l);
        child.written.push(m);
        onStdin?.(m, child);
      }
    });
    child.push = (o) => child.stdout.write(JSON.stringify(o) + '\n');
    calls.push({ file, args, opts, child });
    return impl.last = child;
  };
  impl.calls = calls;
  return impl;
}
const resolved = { file: '/bin/fake', args: [] };

test('idea-3860: a failed compaction-state lookup does not strand a resumed runner entry', (t) => {
  let started;
  const handle = { kill() {} };
  const runner = new Runner({ dir: tmp(), adapters: { claude: { start(opts) { started = opts; return handle; } } } });
  t.after(() => runner.shutdown());
  const id = 'resume-fold-error';
  runner._fold = () => { throw new Error('unreadable log'); };
  const entry = runner._start(id, { provider: 'claude', cwd: '.', meta: {}, resume: 'S' });
  assert.equal(started.resume, 'S');
  assert.equal(started.afterCompact, undefined);
  assert.equal(entry.handle, handle);
});

test('spawnNoShell never uses a shell and keeps multi-line args intact', () => {
  const spawnImpl = fakeSpawn();
  const arg = 'line one\nline two "quoted"';
  spawnNoShell('x', ['-p', arg], { cwd: '/w', resolved }, spawnImpl);
  const c = spawnImpl.calls[0];
  assert.equal(c.opts.shell, false);
  assert.equal(c.file, '/bin/fake');
  assert.deepEqual(c.args, ['-p', arg]);
  assert.equal(c.opts.windowsHide, true);
  // even if a caller tries to force a shell, it is overridden
  spawnNoShell('x', [], { shell: true, resolved }, spawnImpl);
  assert.equal(spawnImpl.calls[1].opts.shell, false);
});

test('log append is ordered, seq-numbered and tailable', () => {
  const store = new LogStore(tmp());
  store.append('a1', 'created', { provider: 'claude' });
  store.append('a1', 'input', { text: 'hi' });
  store.append('a1', 'output', { text: 'ok' });
  const all = store.read('a1');
  assert.deepEqual(all.map((e) => e.seq), [0, 1, 2]);
  assert.deepEqual(store.read('a1', 2).map((e) => e.type), ['output']);
  assert.equal(store.read('a1', 1, 1).length, 1);
  // a fresh store (runner restart) continues the sequence from disk
  const again = new LogStore(store.dir);
  assert.equal(again.append('a1', 'status', { status: 'idle' }).seq, 3);
});

test('lazy index: startup and status() never read other agents logs', () => {
  const dir = tmp();
  for (let i = 0; i < 50; i++) writeFileSync(path.join(dir, `old${i}.jsonl`), 'NOT JSON AT ALL\n');
  const runner = new Runner({ dir, adapters: {} });
  assert.equal(runner.store.idx.size, 0, 'nothing indexed at startup');
  assert.equal(runner.list().length, 50, 'listing is by file name only');
  const s = new LogStore(dir);
  s.append('fresh', 'created', { provider: 'claude', meta: {} });
  assert.equal(runner.status('fresh').id, 'fresh');
  assert.equal(runner.store.idx.size, 1, 'status() reads and indexes only the one file');
});

test('claude adapter: create, input, output, status, cancel, exit; meta fields are first-class', async () => {
  const spawnImpl = fakeSpawn();
  const runner = new Runner({ dir: tmp(), adapters: { claude: createClaudeAdapter({ spawnImpl, command: process.execPath }) } });
  const id = runner.create({
    provider: 'claude', model: 'claude-haiku-5-5', cwd: process.cwd(), prompt: 'reply ok',
    meta: { squad: 's', team: 't', lane: 'own', role: 'worker', ord: 2, profile: 'p', junk: 'dropped' },
  });
  const child = spawnImpl.last;
  assert.deepEqual(spawnImpl.calls[0].args.slice(0, 5), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json']);
  assert.ok(spawnImpl.calls[0].args.includes('claude-haiku-5-5'));
  assert.equal(spawnImpl.calls[0].opts.shell, false);
  assert.deepEqual(child.written[0], { type: 'user', message: { role: 'user', content: 'reply ok' } });

  child.push({ type: 'system', subtype: 'init', session_id: 'sess', model: 'claude-haiku-5-5' });
  child.push({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
  child.push({ type: 'result', subtype: 'success', stop_reason: 'end_turn', total_cost_usd: 0.001 });
  await tick();
  let st = runner.status(id);
  assert.equal(st.status, 'idle');
  assert.deepEqual(st.meta, { squad: 's', team: 't', lane: 'own', role: 'worker', ord: 2, profile: 'p' });
  const types = runner.timeline(id).map((e) => e.type);
  assert.deepEqual(types, ['created', 'input', 'status', 'session', 'output', 'turn_done', 'status']);

  // second turn: send + cancel (interrupt control request)
  runner.send(id, 'again');
  runner.cancel(id);
  await tick();
  assert.equal(child.written[1].message.content, 'again');
  assert.equal(child.written[2].request.subtype, 'interrupt');
  assert.ok(runner.timeline(id).some((e) => e.type === 'cancel'));

  runner.kill(id);
  await tick();
  st = runner.status(id);
  assert.equal(st.status, 'exited');
  assert.throws(() => runner.send(id, 'x'), /not running/);
});

test('idea-4304: Claude execution failure records bounded diagnostics and the trailing user frame', (t) => {
  const spawnImpl = fakeSpawn();
  const runner = new Runner({ dir: tmp(), adapters: { claude: createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false }) } });
  t.after(() => runner.shutdown());
  const id = runner.create({ provider: 'claude', cwd: '.', prompt: 'review' });
  const child = spawnImpl.last;
  child.push({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'call', name: 'Read' }] } });
  child.stderr.write(`earlier stderr: ${'x'.repeat(800)}\n`);
  child.stderr.write('CLI failed VS_AGENT_TOKEN=fixture-secret\n');
  child.push({ type: 'result', subtype: 'error_during_execution', result_type: 'user', is_error: true });
  child.push({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'call', content: 'private tool output', is_error: true },
  ] } });
  child.stderr.write('late stderr\n');
  child.emit('exit', 0, null);

  const events = new LogStore(runner.store.dir).read(id);
  const error = events.find((e) => e.type === 'error');
  const exit = events.find((e) => e.type === 'exit');
  assert.deepEqual(error.claudeExecution, {
    resultType: 'user', stopReason: 'tool_use', lastMessage: 'assistant', lastEvent: 'tool_use',
  });
  assert.deepEqual(exit.claudeExecution, {
    resultType: 'user', stopReason: 'tool_use', lastMessage: 'user/tool_result', lastEvent: 'tool_result_error',
  });
  assert.equal(exit.error, undefined);
  for (const record of [error, exit]) {
    assert.ok(record.stderr.length <= 600);
    assert.match(record.stderr, /CLI failed VS_AGENT_TOKEN=\[redacted\]/);
    assert.doesNotMatch(JSON.stringify(record), /fixture-secret|private tool output/);
  }
  assert.match(exit.stderr, /late stderr$/);
});

test('idea-4304: a later successful turn clears Claude execution failure context', (t) => {
  const spawnImpl = fakeSpawn();
  const runner = new Runner({ dir: tmp(), adapters: { claude: createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false }) } });
  t.after(() => runner.shutdown());
  const id = runner.create({ provider: 'claude', cwd: '.', prompt: 'review' });
  const child = spawnImpl.last;
  child.push({ type: 'result', subtype: 'error_during_execution', permission_denials: [
    { tool_name: 'Read', tool_input: { path: 'private path' } },
  ] });
  runner.send(id, 'retry');
  child.push({ type: 'result', subtype: 'success' });
  child.emit('exit', 0, null);

  const events = new LogStore(runner.store.dir).read(id);
  const error = events.find((e) => e.type === 'error');
  assert.deepEqual(error.claudeExecution, { lastEvent: 'permission_denied' });
  assert.equal(error.stderr, undefined);
  assert.equal(events.find((e) => e.type === 'exit').claudeExecution, undefined);
});

test('tailing the timeline by seq returns only new events', async () => {
  const spawnImpl = fakeSpawn();
  const runner = new Runner({ dir: tmp(), adapters: { claude: createClaudeAdapter({ spawnImpl, command: process.execPath }) } });
  const id = runner.create({ provider: 'claude', cwd: '.', prompt: 'hi' });
  const next = runner.status(id).lastSeq + 1;
  spawnImpl.last.push({ type: 'assistant', message: { content: [{ type: 'text', text: 'later' }] } });
  await tick();
  const tail = runner.timeline(id, next);
  assert.equal(tail.length, 1);
  assert.equal(tail[0].text, 'later');
});

test('acp adapter: initialize, session/new, prompt, streamed chunks, cancel', async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S1' } });
    if (m.method === 'session/prompt') {
      child.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
      child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    }
  });
  const runner = new Runner({ dir: tmp(), adapters: { opencode: createAcpAdapter({ spawnImpl, command: process.execPath }) } });
  const id = runner.create({ provider: 'opencode', cwd: '.', prompt: 'reply ok' });
  await tick(); await tick();
  const child = spawnImpl.last;
  assert.equal(spawnImpl.calls[0].opts.shell, false);
  assert.deepEqual(child.written.map((m) => m.method), ['initialize', 'session/new', 'session/prompt']);
  assert.equal(child.written[2].params.prompt[0].text, 'reply ok');
  const ev = runner.timeline(id);
  assert.ok(ev.some((e) => e.type === 'output' && e.text === 'ok'));
  assert.ok(ev.some((e) => e.type === 'turn_done' && e.stopReason === 'end_turn'));
  assert.equal(runner.status(id).status, 'idle');
  runner.cancel(id);
  await tick();
  assert.equal(child.written.at(-1).method, 'session/cancel');
});

test('status of a log with no live child is "lost" (runner restarted)', () => {
  const dir = tmp();
  new LogStore(dir).append('zz', 'created', { provider: 'claude', meta: {} });
  const runner = new Runner({ dir, adapters: {} });
  assert.equal(runner.status('zz').status, 'lost');
  assert.equal(runner.status('nope'), null);
});

test('idea-4003 r6: real Runner passes currentMeta and it follows a label change made after start', async () => {
  let capturedCurrentMeta;
  const fakeAdapter = {
    name: 'antigravity-cli',
    canPark: true,
    start(opts) {
      capturedCurrentMeta = opts.currentMeta;
      return {
        ready: Promise.resolve(),
        send() { return true; },
        cancel() {},
        kill() {},
      };
    },
  };
  const runner = new Runner({ dir: tmp(), adapters: { 'antigravity-cli': fakeAdapter } });
  const id = runner.create({
    provider: 'antigravity-cli',
    cwd: '.',
    prompt: 'hi',
    meta: { role: 'lead', labels: { role: 'lead' } },
  });
  assert.equal(typeof capturedCurrentMeta, 'function', 'runner must pass currentMeta callback to adapter.start');
  assert.equal(capturedCurrentMeta()?.role, 'lead');
  assert.equal(capturedCurrentMeta()?.labels?.role, 'lead');

  runner.updateMeta(id, { labels: { role: 'former-lead' } });
  assert.equal(capturedCurrentMeta()?.labels?.role, 'former-lead', 'currentMeta must reflect labels.role change after start');

  runner.updateMeta(id, { role: 'former-lead' });
  assert.equal(capturedCurrentMeta()?.role, 'former-lead', 'currentMeta must reflect role change after start');

  runner.updateMeta(id, { role: 'lead', labels: { role: 'lead' } });
  assert.equal(capturedCurrentMeta()?.role, 'lead');
  assert.equal(capturedCurrentMeta()?.labels?.role, 'lead');
});

function agyListPermFrame(id, sessionId = 'S1') {
  const input = { Arguments: {}, ServerName: 'vibesquad', ToolName: 'list' };
  return {
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: {
        sessionUpdate: 'tool_call',
        toolCallId: `call_mcp_${id}`,
        name: 'call_mcp_tool',
        args: input,
        status: 'pending',
        kind: 'execute',
        title: 'MCP Tool list',
        rawInput: input,
      },
      options: [
        { optionId: 'aa', kind: 'allow_always' },
        { optionId: 'ao', kind: 'allow_once' },
        { optionId: 'ro', kind: 'reject_once' },
      ],
    },
  };
}

test('idea-4003 r8 M3: archiving a coordinator with a turn in flight refuses a list frame arriving before exit', async () => {
  let promptMsg;
  const replies = new Map();
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S1' } });
    if (m.method === 'session/prompt') promptMsg = m;
    if (!m.method) replies.set(m.id, m.result);
  });
  const runner = new Runner({
    dir: tmp(),
    archiveKillMs: 60_000,
    adapters: {
      'antigravity-cli': createAcpAdapter({ spawnImpl, provider: 'antigravity-cli', mcp: true, resolved }),
    },
  });
  const id = runner.create({
    provider: 'antigravity-cli',
    cwd: tmp(),
    prompt: 'hi',
    meta: { role: 'lead', profile: 'Lead - Gemini', labels: { role: 'lead' } },
  });
  const child = spawnImpl.last;
  child.kill = () => {}; // keep fake app open until we inspect the late frame
  for (let i = 0; i < 20 && !promptMsg; i++) await tick();
  assert.ok(promptMsg, 'prompt should be in flight');

  // Before archive: valid list frame allowed once.
  child.push(agyListPermFrame(100));
  await tick();
  assert.equal(replies.get(100)?.outcome?.optionId, 'ao', 'before archive: list frame must allow_once');

  // Archive while turn is in flight; fake app has not exited yet.
  runner.archive(id);
  child.push(agyListPermFrame(101));
  await tick();
  assert.equal(replies.get(101)?.outcome?.optionId, 'ro', 'after in-flight archive before exit: list frame must be refused');
  assert.match(replies.get(101)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/);

  child.emit('exit', 0, null);
  await tick();
});

test('idea-4003 r8 M3: archiving an idle coordinator refuses a list frame arriving before its app exits', async () => {
  let promptMsg;
  const replies = new Map();
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S1' } });
    if (m.method === 'session/prompt') {
      promptMsg = m;
      child.push(agyListPermFrame(100));
      child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    }
    if (!m.method) replies.set(m.id, m.result);
  });
  const runner = new Runner({
    dir: tmp(),
    archiveKillMs: 60_000,
    adapters: {
      'antigravity-cli': createAcpAdapter({ spawnImpl, provider: 'antigravity-cli', mcp: true, resolved }),
    },
  });
  const id = runner.create({
    provider: 'antigravity-cli',
    cwd: tmp(),
    prompt: 'hi',
    meta: { role: 'lead', profile: 'Lead - Gemini', labels: { role: 'lead' } },
  });
  const child = spawnImpl.last;
  child.kill = () => {}; // keep fake app open after archive so a late frame can arrive before exit
  for (let i = 0; i < 20 && runner.status(id).status !== 'idle'; i++) await tick();
  assert.ok(promptMsg, 'turn should have run');
  assert.equal(runner.status(id).status, 'idle', 'coordinator should be idle before archive');
  assert.equal(replies.get(100)?.outcome?.optionId, 'ao', 'before idle archive: list frame must allow_once');

  // Archive on the normal idle path; fake app has not exited yet.
  runner.archive(id);
  child.push(agyListPermFrame(101));
  await tick();
  assert.equal(replies.get(101)?.outcome?.optionId, 'ro', 'after idle archive before exit: list frame must be refused');
  assert.match(replies.get(101)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/);

  child.emit('exit', 0, null);
  await tick();
});

test('idea-4003 r9 M1: normal park after a turn refuses a list frame before exit; after resume the same frame is allowed once', async () => {
  const replies = new Map();
  let spawnCount = 0;
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') {
      child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    }
    if (m.method === 'session/new' || m.method === 'session/load') {
      child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S1' } });
    }
    if (m.method === 'session/prompt') {
      const reqId = spawnCount === 1 ? 100 : 102;
      child.push(agyListPermFrame(reqId));
      child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    }
    if (!m.method) replies.set(m.id, m.result);
  });
  const trackedSpawn = (file, args, opts) => {
    spawnCount++;
    return spawnImpl(file, args, opts);
  };
  trackedSpawn.calls = spawnImpl.calls;

  const runner = new Runner({
    dir: tmp(),
    adapters: {
      'antigravity-cli': createAcpAdapter({ spawnImpl: trackedSpawn, provider: 'antigravity-cli', mcp: true, resolved }),
    },
  });
  const id = runner.create({
    provider: 'antigravity-cli',
    cwd: tmp(),
    prompt: 'turn 1',
    meta: { role: 'lead', profile: 'Lead - Gemini', labels: { role: 'lead' } },
  });
  const child1 = spawnImpl.calls[0].child;
  child1.kill = () => {}; // keep old fake app open after normal park so a late frame can arrive before exit
  for (let i = 0; i < 30 && runner.status(id).status !== 'idle'; i++) await tick();
  assert.equal(runner.status(id).status, 'idle', 'coordinator should be idle before park');
  assert.equal(replies.get(100)?.outcome?.optionId, 'ao', 'before park: list frame must allow_once');

  // Normal park after a turn; old app has not exited yet.
  runner.park(id);
  child1.push(agyListPermFrame(101));
  await tick();
  assert.equal(replies.get(101)?.outcome?.optionId, 'ro', 'after park before exit: list frame must be refused');
  assert.match(replies.get(101)?._meta?.['vibesquad/denyReason'] ?? '', /no readable command/);

  // Resume the parked coordinator; new app's list frame must be allowed once.
  runner.send(id, 'turn 2');
  for (let i = 0; i < 40 && (spawnImpl.calls.length < 2 || runner.status(id).status !== 'idle'); i++) await tick();
  assert.equal(spawnImpl.calls.length, 2, 'resume should spawn a new process');
  assert.equal(replies.get(102)?.outcome?.optionId, 'ao', 'after resume: list frame must allow_once');

  // Old parked app still must be refused even after the resumed entry is live.
  child1.push(agyListPermFrame(103));
  await tick();
  assert.equal(replies.get(103)?.outcome?.optionId, 'ro', 'late frame on parked old entry after resume must be refused');

  child1.emit('exit', 0, null);
  spawnImpl.calls[1].child.emit('exit', 0, null);
  await tick();
});

test('idea-4003 r9 L1: stopKilling without archivedAt makes currentMeta return undefined', async () => {
  let capturedCurrentMeta;
  const fakeAdapter = {
    name: 'antigravity-cli',
    canPark: true,
    start(opts) {
      capturedCurrentMeta = opts.currentMeta;
      return {
        ready: Promise.resolve(),
        send() { return true; },
        cancel() {},
        kill() {},
      };
    },
  };
  const runner = new Runner({ dir: tmp(), adapters: { 'antigravity-cli': fakeAdapter } });
  const id = runner.create({
    provider: 'antigravity-cli',
    cwd: '.',
    prompt: 'hi',
    meta: { role: 'lead', labels: { role: 'lead' } },
  });
  assert.equal(capturedCurrentMeta()?.role, 'lead');

  runner.kill(id, 'cancel');
  assert.equal(runner.live.get(id)?.stopKilling, true, 'kill must set stopKilling');
  assert.equal(runner.live.get(id)?.parked, false, 'kill must not set parked');
  assert.ok(!runner._fold(id)?.archivedAt, 'kill must not set archivedAt');
  assert.equal(capturedCurrentMeta(), undefined, 'currentMeta must return undefined when stopKilling is true');
});

test('idea-4003 r9 L1: archivedAt without stopKilling makes currentMeta return undefined', async () => {
  let capturedCurrentMeta;
  const fakeAdapter = {
    name: 'antigravity-cli',
    canPark: true,
    start(opts) {
      capturedCurrentMeta = opts.currentMeta;
      return {
        ready: Promise.resolve(),
        send() { return true; },
        cancel() {},
        kill() {},
      };
    },
  };
  const runner = new Runner({ dir: tmp(), adapters: { 'antigravity-cli': fakeAdapter } });
  const id = runner.create({
    provider: 'antigravity-cli',
    cwd: '.',
    prompt: 'hi',
    meta: { role: 'lead', labels: { role: 'lead' } },
  });
  assert.equal(capturedCurrentMeta()?.role, 'lead');

  runner.store.append(id, 'archive', {});
  assert.equal(runner.live.get(id)?.stopKilling, false, 'direct archive event leaves stopKilling false');
  assert.equal(runner.live.get(id)?.parked, false, 'direct archive event leaves parked false');
  assert.ok(runner._fold(id)?.archivedAt, 'fold must carry archivedAt');
  assert.equal(capturedCurrentMeta(), undefined, 'currentMeta must return undefined when fold.archivedAt is set');
});
