import { GEMINI_CHEAP_MODEL } from "../server/model-ids.mjs";
import "./helpers/clean-env.mjs";
import { writeGrokLogin } from './helpers/grok-login.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, existsSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner, defaultAdapters } from '../runner/runner.mjs';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { RunnerBackend, providerFaultOf, toAgent, reduceTurn, newFoldState, feedFoldLine } from '../server/backend/runner-backend.mjs';
import { ACP_PROVIDERS, codexAcpLaunch, createAcpAdapter, modelUnavailableMessage, pickModel, redactStderr, rpcErrorText, parseAcpUsage } from '../runner/adapters/acp.mjs';
import { priceFor, estimateCostUsd, validateModelPrices, pickTier, MODEL_PRICES } from '../runner/adapters/pricing.mjs';
import { checkPoolBudget } from '../server/provider-budget.mjs';
import { codexHookGroup, codexHookHash, codexHookKey } from '../runner/codex-hook.mjs';
import { resolveExecutable } from '../runner/spawn.mjs';

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-adapters-')); tmpDirs.push(d); return d; };
const tick = () => new Promise((r) => setTimeout(r, 15));

function fakeSpawn(onStdin) {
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
        if (m.method === '_codex/hooks/list') {
          // Model the bridge's trust check from the spawned config, including for agents without a role.
          const { hooks } = JSON.parse(opts.env.CODEX_CONFIG);
          const listing = hooks.PreToolUse.map((group, index) => {
            const key = codexHookKey(index);
            const trusted = hooks.state[key]?.trusted_hash === codexHookHash(group);
            return { key, command: group.hooks[0].command, trustStatus: trusted ? 'trusted' : 'untrusted' };
          });
          child.push({ jsonrpc: '2.0', id: m.id, result: { hooks: listing } });
        } else {
          onStdin?.(m, child);
        }
      }
    });
    child.push = (o) => child.stdout.write(JSON.stringify(o) + '\n');
    impl.calls.push({ file, args, opts });
    return impl.last = child;
  };
  impl.calls = [];
  return impl;
}

// The fake spawn skips PATH resolution, so these tests need no CLI installed.
const fakeAdapter = (spawnImpl, provider) => {
  const a = createAcpAdapter({ spawnImpl, provider, mcp: false, resolved: { file: '/bin/fake', args: [] } });
  if (provider === 'grok') {
    const home = tmp();
    writeGrokLogin(home);
    return { start: o => a.start({ ...o, env: { ...o.env, HOME: home, USERPROFILE: home } }) };
  }
  return { start: (o) => a.start(o) };
};

test('every profile provider has a registered adapter (aliases included)', () => {
  const a = defaultAdapters();
  for (const p of ['claude', 'opencode', 'antigravity-cli', 'codex', 'agy', 'grok']) assert.ok(a[p]?.start, p);
  assert.equal(a.agy, a['antigravity-cli']);
  assert.deepEqual(Object.keys(ACP_PROVIDERS).sort(), ['antigravity-cli', 'codex', 'grok', 'opencode']);
});

test('ACP spawn defaults native auto-compaction and respects provider settings', async (t) => {
  const compactKey = 'model_auto_compact_token_limit';
  const agyKey = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';
  for (const [label, provider, overrides, files, expected, resume] of [
    ['Antigravity default', 'agy', {}, {}, '220000'],
    ['Antigravity environment override', 'antigravity-cli', { [agyKey]: '75%' }, {}, '75%'],
    ['Codex merges the default into bridge config', 'codex', { CODEX_CONFIG: '{"model":"configured"}' }, {}, { model: 'configured', [compactKey]: 220_000 }],
    ['Codex bridge override', 'codex', { CODEX_CONFIG: JSON.stringify({ [compactKey]: 180_000 }) }, {}, { [compactKey]: 180_000 }],
    ['Codex home config override', 'codex', {}, { 'home/config.toml': `"${compactKey}" = 180000\n` }, {}],
    ['Codex ancestor project override', 'codex', {}, { 'project/.codex/config.toml': `${compactKey} = 180000\n` }, {}],
    ['OpenCode retains its environment', 'opencode', {}, {}, undefined],
    ['Codex resume default', 'codex', {}, {}, { [compactKey]: 220_000 }, 'saved-session'],
    ['Antigravity resume default', 'antigravity-cli', {}, {}, '220000', 'saved-session'],
  ]) {
    await t.test(label, async () => {
      const root = tmp();
      const cwd = path.join(root, 'project', 'nested');
      mkdirSync(cwd, { recursive: true });
      // Restrict config reads to fixtures, including during system and ancestor lookups.
      const configs = new Map(Object.entries(files).map(([relative, content]) => [path.join(root, relative), content]));
      const readCodexConfig = (file) => {
        if (configs.has(file)) return configs.get(file);
        throw Object.assign(new Error(`No fixture for ${file}`), { code: 'ENOENT' });
      };
      const spawnImpl = fakeSpawn((m, child) => {
        if (m.method === 'initialize') {
          child.stdin.once('end', () => child.emit('exit', 0, null));
          child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
        }
        if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S' } });
        if (m.method === 'session/resume') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      });
      const env = { CODEX_HOME: path.join(root, 'home'), ...overrides };
      const adapter = createAcpAdapter({ spawnImpl, provider, mcp: false, resolved: { file: '/bin/fake', args: [] }, readCodexConfig });
      const handle = adapter.start({ cwd, env, resume, emit() {}, onExit() {} });
      try {
        await handle.ready;
        if (resume) {
          const sessionCalls = spawnImpl.last.written.filter((m) => m.method.startsWith('session/'));
          assert.deepEqual(sessionCalls.map((m) => m.method), ['session/resume']);
          assert.equal(sessionCalls[0].params.sessionId, resume);
        }
        const launched = spawnImpl.calls[0].opts.env;
        assert.deepEqual(provider === 'codex' ? JSON.parse(launched.CODEX_CONFIG ?? '{}') : launched[agyKey], expected);
        assert.deepEqual(env, { CODEX_HOME: path.join(root, 'home'), ...overrides });
      } finally {
        handle.kill();
      }
    });
  }
});

test('pickModel: exact id, variant suffix (prefers medium), provider/model, unknown', () => {
  const av = ['gemini-4-argon-low', 'gemini-4-argon-medium', 'gemini-4-argon-high', 'deepseek/deepseek-flash'].map((modelId) => ({ modelId }));
  assert.equal(pickModel('gemini-4-argon-high', av), 'gemini-4-argon-high');
  assert.equal(pickModel('gemini-4-argon', av), 'gemini-4-argon-medium');
  assert.equal(pickModel('deepseek/deepseek-flash', av), 'deepseek/deepseek-flash');
  assert.equal(pickModel('nope', av), null);
  assert.equal(pickModel('x', undefined), null);
});

for (const [provider, def] of Object.entries(ACP_PROVIDERS)) {
  const readOnly = provider === 'grok';
  const target = readOnly ? 'grok-4.7' : 'm-high';
  test(`${provider} adapter (${def.command} ${def.args.join(' ')}): model select, permission policy, cancel`, async () => {
    const spawnImpl = fakeSpawn((m, child) => {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
      if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S',
        modes: readOnly ? { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'ask' }] } : undefined,
        models: { currentModelId: 'm-medium', availableModels: [{ modelId: 'm-medium' }, { modelId: target }] } } });
      if (m.method === 'session/set_model') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/prompt') {
        child.push({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { options: [{ optionId: 'rej', kind: 'reject_once' }, { optionId: 'yes', kind: 'allow_once' }] } });
        child.push({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      }
    });
    const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
    const id = runner.create({ provider, model: target, cwd: '.', prompt: 'hi',
      meta: readOnly ? { role: 'worker', profile: 'Review' } : {} });
    await tick(); await tick(); await tick();
    const child = spawnImpl.last;
    const probe = provider === 'codex' && process.platform !== 'win32' ? ['_codex/hooks/list'] : [];
    assert.deepEqual(child.written.map((m) => m.method ?? 'response'), ['initialize', ...probe, 'session/new', 'session/set_model', 'session/prompt', 'response']);
    assert.equal(child.written.at(-3).params.modelId, target);
    // Grok Review runs default mode (idea-2839) but fails closed (1219C-G review M1): a request with no toolCall is denied,
    // as reject_once so the turn goes on (idea-2913), not cancelled.
    assert.deepEqual(child.written.at(-1).result, readOnly
      ? { outcome: { outcome: 'selected', optionId: 'rej' }, _meta: { 'vibesquad/denyReason': child.written.at(-1).result?._meta?.['vibesquad/denyReason'] } }
      : { outcome: { outcome: 'selected', optionId: 'yes' } });
    const session = runner.timeline(id).find((e) => e.type === 'session');
    assert.equal(session.model, target);
    assert.deepEqual(session.efforts, []);
    const { toAgent } = await import('../server/backend/runner-backend.mjs');
    assert.deepEqual(toAgent(runner.status(id)).thinkingOptions, []);
    runner.cancel(id);
    await tick();
    assert.equal(child.written.at(-1).method, 'session/cancel');
  });
}

test('ACP does not send a queued prompt when the requested model cannot be set', async t => {
  const provider = Object.keys(ACP_PROVIDERS).find(provider => ACP_PROVIDERS[provider].allowsUnlistedModel);
  const model = 'requested';
  const current = 'default';
  const modelOption = value => ({ id: 'model', currentValue: value, options: [current, model].map(value => ({ value })) });

  for (const [label, session, error, result, message] of [
    ['set_model rejects', { models: { currentModelId: current, availableModels: [current, model].map(modelId => ({ modelId })) } },
      { code: -32602, message: 'rejected' }, undefined, /set model requested failed:.*rejected/],
    ['set_config_option reports the default', { configOptions: [modelOption(current)] },
      undefined, { configOptions: [modelOption(current)] }, /agent reported model default/],
    ['no model selector', {}, undefined, undefined, /does not offer "requested"/],
  ]) {
    await t.test(label, async () => {
      const spawnImpl = fakeSpawn((m, child) => {
        const reply = result => child.push({ jsonrpc: '2.0', id: m.id, result });
        if (m.method === 'initialize') reply({});
        if (m.method === 'session/new') reply({ sessionId: 'S', ...session });
        if (m.method === 'session/set_model') child.push({ jsonrpc: '2.0', id: m.id, error });
        if (m.method === 'session/set_config_option') reply(result);
      });
      const adapter = createAcpAdapter({ spawnImpl, provider, mcp: false, resolved: { file: '/bin/fake', args: [] } });
      const events = [];
      let exited;
      const exit = new Promise(resolve => { exited = resolve; });
      const handle = adapter.start({
        model, cwd: '.', meta: {}, emit: (type, data) => events.push({ type, ...data }), onExit: exited,
      });
      handle.send('first prompt');
      await assert.rejects(handle.ready, message);
      assert.equal((await exit).modelUnavailable, true);
      assert.ok(!spawnImpl.last.written.some(m => m.method === 'session/prompt'));
      assert.ok(!events.some(e => e.type === 'session'));
    });
  }
});

test('Antigravity prefers Helium Medium, then advertised Hydrogen Low and Neon Low', async () => {
  const hydrogen = 'gemini-4-hydrogen-low';
  const neon = 'gemini-4-neon-low';
  for (const [expected, offered] of [
    [GEMINI_CHEAP_MODEL, [GEMINI_CHEAP_MODEL, hydrogen, neon]],
    ['gemini-helium', ['gemini-helium', hydrogen, neon]],
    [hydrogen, [hydrogen, neon]],
    [neon, [neon]],
  ]) {
    const models = ['gemini-4-neon-medium', ...offered];
    const spawnImpl = fakeSpawn((m, child) => {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
      if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: {
        sessionId: 'S',
        models: { currentModelId: models[0], availableModels: models.map((modelId) => ({ modelId })) },
      } });
      if (m.method === 'session/set_model') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    });
    const provider = 'antigravity-cli';
    const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
    const id = runner.create({ provider, model: GEMINI_CHEAP_MODEL, cwd: '.', prompt: 'hi' });
    await tick();
    assert.equal(spawnImpl.last.written.find((m) => m.method === 'session/set_model')?.params.modelId, expected);
    assert.equal(runner.timeline(id).find((e) => e.type === 'session')?.model, expected);
  }
});

// idea-3109 r17 H1 (Review r3 rn-193aed36c613): the ACP adapter's own catalog fallback obeys the Lead guard. A Lead on Helium
// (approved by the runner guard) whose catalog lost Helium never sets Hydrogen; it lands on Neon and the runner records it.
test('idea-3109 r17 H1: a Lead whose Helium left the ACP catalog never session/set_model Hydrogen; an owner pin still does', async () => {
  for (const [labels, expected] of [
    [{ role: 'lead' }, 'gemini-4-neon-high'],
    [{ role: 'worker' }, 'gemini-4-hydrogen-low'],
    [{ role: 'lead', 'vs.lead-pin': 'gemini-4-hydrogen-low' }, 'gemini-4-hydrogen-low'],
  ]) {
    const models = ['gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-hydrogen-low'];
    const spawnImpl = fakeSpawn((m, child) => {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
      if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: {
        sessionId: 'S',
        models: { currentModelId: 'gemini-4-hydrogen-low', availableModels: models.map((modelId) => ({ modelId })) },
      } });
      if (m.method === 'session/set_model') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    });
    const provider = 'antigravity-cli';
    const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
    const id = runner.create({ provider, model: 'gemini-helium-medium', cwd: '.', prompt: 'hi', meta: { role: labels.role, labels } });
    await tick();
    const written = spawnImpl.last.written;
    const set = written.find((m) => m.method === 'session/set_model')?.params.modelId ?? 'gemini-4-hydrogen-low';
    assert.equal(set, expected, JSON.stringify(labels));
    assert.ok(written.some((m) => m.method === 'session/prompt'), 'the prompt still goes out');
    assert.equal(runner.timeline(id).find((e) => e.type === 'session')?.model, expected);
    if (labels.role === 'lead' && !labels['vs.lead-pin']) {
      const patch = runner.timeline(id).filter((e) => e.type === 'meta' && e.source === 'lead-guard').at(-1);
      assert.equal(patch?.patch?.model, expected, 'the runner records the model ACP actually set');
    }
  }
});

test('acp adapter: explicit permissionMode deny denies permission requests', async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S' } });
    if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { options: [{ optionId: 'yes', kind: 'allow_once' }] } });
  });
  const runner = new Runner({ dir: tmp(), adapters: { opencode: fakeAdapter(spawnImpl, 'opencode') } });
  runner.create({ provider: 'opencode', cwd: '.', prompt: 'x', meta: { permissionMode: 'deny' } });
  await tick(); await tick(); await tick();
  assert.deepEqual(spawnImpl.last.written.at(-1).result, { outcome: { outcome: 'cancelled' } });
});

test('antigravity-cli spawn with profile modeId "default" gets approvals and set_mode, via RunnerBackend', async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S', modes: { currentModeId: 'auto', availableModes: [{ id: 'default' }, { id: 'auto' }] } } });
    if (m.method === 'session/set_mode') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { options: [{ optionId: 'yes', kind: 'allow_once' }] } });
  });
  const runner = new Runner({ dir: tmp(), adapters: { 'antigravity-cli': fakeAdapter(spawnImpl, 'antigravity-cli') } });
  const calls = [];
  const rc = { requireRunning: async () => {}, request: async (method, route, body) => { if (method === 'POST') { calls.push(body); return { id: runner.create(body) }; } return runner.status(route.split('/')[2]); } };
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => '' });
  await backend.createAgent({ config: { provider: 'antigravity-cli', modeId: 'default', cwd: '.' }, prompt: 'x', labels: { role: 'worker' } });
  await tick(); await tick(); await tick();
  assert.equal(calls[0].meta.permissionMode, undefined);
  assert.equal(calls[0].meta.acpMode, 'default');
  const w = spawnImpl.last.written;
  assert.ok(w.some((m) => m.method === 'session/set_mode' && m.params.modeId === 'default'));
  assert.deepEqual(w.at(-1).result, { outcome: { outcome: 'selected', optionId: 'yes' } });
});

test('acp session that fails to start ends as exited and later sends throw', async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, error: { message: 'auth required' } });
  });
  const runner = new Runner({ dir: tmp(), adapters: { opencode: fakeAdapter(spawnImpl, 'opencode') } });
  const id = runner.create({ provider: 'opencode', cwd: '.', prompt: 'x' });
  await tick(); await tick(); await tick();
  assert.ok(runner.timeline(id).some((e) => e.type === 'error' && /auth required/.test(e.message)));
  assert.equal(runner.status(id).status, 'exited');
  assert.throws(() => runner.send(id, 'again'), /not running|failed to start/);
});

test('acp cancel drops prompts queued behind the cancelled one', async () => {
  let prompts = 0;
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S' } });
    if (m.method === 'session/prompt') { prompts++; child.pending = m.id; }
    if (m.method === 'session/cancel') child.push({ jsonrpc: '2.0', id: child.pending, result: { stopReason: 'cancelled' } });
  });
  const runner = new Runner({ dir: tmp(), adapters: { opencode: fakeAdapter(spawnImpl, 'opencode') } });
  const id = runner.create({ provider: 'opencode', cwd: '.', prompt: 'one' });
  await tick(); await tick();
  runner.send(id, 'two'); runner.send(id, 'three');
  runner.cancel(id);
  await tick(); await tick(); await tick();
  assert.equal(prompts, 1);
  assert.equal(runner.status(id).status, 'idle');
});

test('an advertised model is set via session/set_config_option', async () => {
  const model = 'requested';
  const provider = Object.keys(ACP_PROVIDERS).find(provider => ACP_PROVIDERS[provider].allowsUnlistedModel);
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S', configOptions: [{ id: 'model', category: 'model', currentValue: 'default', options: [{ value: model }] }] } });
    if (m.method === 'session/set_config_option') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
  });
  const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
  const id = runner.create({ provider, model, cwd: '.' });
  await tick(); await tick(); await tick();
  const set = spawnImpl.last.written.find((m) => m.method === 'session/set_config_option');
  assert.deepEqual(set.params, { sessionId: 'S', configId: 'model', value: model });
  assert.equal(runner.timeline(id).find((e) => e.type === 'session').model, model);
});

test('rpcErrorText: data detail wins, else stderr tail, else bare message', () => {
  assert.equal(rpcErrorText({ message: 'Internal error', data: 'model_not_found' }), 'Internal error: model_not_found');
  assert.equal(rpcErrorText({ message: 'Internal error', data: { message: '400 bad' } }), 'Internal error: 400 bad');
  assert.equal(rpcErrorText({ message: 'Internal error' }, ['a', 'b']), 'Internal error: stderr: a | b');
  assert.equal(rpcErrorText({ message: 'Internal error' }), 'Internal error');
});

test('AGY spawned with modeId "default" reports modeId default (acpMode fallback)', () => {
  const a = toAgent({ id: 'rn-1', provider: 'antigravity-cli', cwd: '.', meta: { acpMode: 'default' }, status: 'idle' });
  assert.equal(a.modeId, 'default');
  assert.equal(toAgent({ id: 'rn-2', provider: 'claude', cwd: '.', meta: {}, status: 'idle' }).modeId, 'auto');
});

test('a write racing child exit (EPIPE on stdin) does not crash the process, ACP and claude', async () => {
  const fake = { file: '/bin/fake', args: [] };
  for (const make of [(spawnImpl) => createAcpAdapter({ spawnImpl, provider: 'opencode', mcp: false, resolved: fake }), (spawnImpl) => createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false })]) {
    const spawnImpl = fakeSpawn((m, child) => { if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} }); });
    const adapter = make(spawnImpl);
    const runner = new Runner({ dir: tmp(), adapters: { x: adapter } });
    const id = runner.create({ provider: 'x', cwd: '.' });
    spawnImpl.last.stdin.destroy(new Error('EPIPE')); // child gone: the pipe errors on its next write
    try { runner.send(id, 'hi'); } catch { /* sync throw is fine; an unhandled 'error' event is not */ }
    await tick(); await tick();
  }
});

test('unknown ACP provider without an explicit command throws', () => {
  assert.throws(() => createAcpAdapter({ provider: 'nope' }), /no ACP definition/);
});

// Live smoke (spawn, first output, send, cancel) against the real CLIs. Opt in: VS_SMOKE=1 npm test
const has = (cmd) => { try { resolveExecutable(cmd); return true; } catch { return cmd === 'npx' && !!ACP_PROVIDERS.codex.resolve(); } };
const smoke = [
  ['opencode', 'opencode', 'deepseek/deepseek-flash'],
  ['antigravity-cli', 'agy', 'gemini-3.8-flash'],
  ['codex', 'npx', undefined],
];
for (const [provider, bin, model] of smoke) {
  const skip = !process.env.VS_SMOKE ? 'set VS_SMOKE=1 to run live provider smokes' : !has(bin) ? `${bin} not installed` : false;
  test(`live smoke ${provider}`, { skip, timeout: 300000 }, async () => {
    const runner = new Runner({ dir: tmp() });
    const waitFor = async (id, pred, ms = 150000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const e = runner.timeline(id).find(pred);
        if (e) return e;
        if (runner.status(id).status === 'exited') throw new Error(`exited: ${JSON.stringify(runner.status(id).exit)} ${JSON.stringify(runner.timeline(id).slice(-4))}`);
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`timeout; last events ${JSON.stringify(runner.timeline(id).slice(-4))}`);
    };
    const t0 = Date.now();
    const id = runner.create({ provider, model, cwd: os.tmpdir(), prompt: 'reply with the single word ok' });
    try {
      const first = await waitFor(id, (e) => e.type === 'output');
      console.log(`SMOKE ${provider} create->first output ${first.ts - t0} ms`);
      const done = await waitFor(id, (e) => e.type === 'turn_done');
      runner.send(id, 'reply with the single word again');
      await waitFor(id, (e) => e.type === 'turn_done' && e.seq > done.seq + 1);
      runner.send(id, 'write a 2000 word essay about the history of tea');
      await new Promise((r) => setTimeout(r, 1500));
      runner.cancel(id);
      await waitFor(id, (e) => e.type === 'cancel');
    } finally { runner.shutdown(); }
  });
}

// ---- ACP park/resume (R3) ----
function fakeStatefulAcp({ caps, failLoad = false } = {}) {
  const state = { sessions: new Map(), seq: 0, calls: [] };
  const spawnImpl = fakeSpawn((m, child) => {
    if (!m.method) return;
    state.calls.push(m.method);
    const reply = (result) => child.push({ jsonrpc: '2.0', id: m.id, result });
    const text = (t) => child.push({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } } } });
    if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: caps });
    else if (m.method === 'session/new') { const sid = `S${++state.seq}`; state.sessions.set(sid, []); reply({ sessionId: sid }); }
    else if (m.method === 'session/load' || m.method === 'session/resume') {
      if (failLoad || !state.sessions.has(m.params.sessionId)) return child.push({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown session' } });
      if (m.method === 'session/load') for (const p of state.sessions.get(m.params.sessionId)) text(`replay:${p}`);
      reply({});
    } else if (m.method === 'session/prompt') {
      const sid = m.params.sessionId;
      const t = m.params.prompt[0].text;
      const seen = state.sessions.get(sid) ?? [];
      state.lastPrompt = t;
      text(`${sid} remembers [${seen.join('|')}]`);
      seen.push(t);
      reply({ stopReason: 'end_turn' });
    }
  });
  return { spawnImpl, state };
}
// idea-1095: a resumed turn re-arms the park-grace timer (runner.mjs _armPark, 3 s default) and leaves the fake child alive; with no
// shutdown both outlive the test and fire into whatever test is running under suite load. Shut every ACP-park runner down after its test.
const parkRunners = [];
const trackRunner = (r) => { parkRunners.push(r); return r; };
test.afterEach(() => { for (const r of parkRunners.splice(0)) r.shutdown(); });
const acpAdapter = (spawnImpl) => createAcpAdapter({ spawnImpl, provider: 'antigravity-cli', mcp: false, resolved: { file: '/bin/fake', args: [] } });

test('acp park: next send resumes the same session via session/load, remembers the earlier fact, replay not double-logged', async () => {
  const { spawnImpl, state } = fakeStatefulAcp({ caps: { loadSession: true } });
  const runner = trackRunner(new Runner({ dir: tmp(), adapters: { 'antigravity-cli': acpAdapter(spawnImpl) } }));
  const id = runner.create({ provider: 'antigravity-cli', cwd: '.', prompt: 'the code is 42' });
  for (let i = 0; i < 6; i++) await tick();
  runner.park(id);
  assert.equal(runner.timeline(id).filter((e) => e.type === 'parked').length, 1);
  runner.send(id, 'what is the code?');
  for (let i = 0; i < 8; i++) await tick();
  assert.deepEqual(state.calls.filter((c) => c.startsWith('session/')), ['session/new', 'session/prompt', 'session/load', 'session/prompt']);
  assert.equal(state.sessions.size, 1);
  const outs = runner.timeline(id).filter((e) => e.type === 'output').map((e) => e.text);
  assert.deepEqual(outs, ['S1 remembers []', 'S1 remembers [the code is 42]']);
  assert.ok(!runner.timeline(id).some((e) => e.type === 'resume_fallback'));
});

test('acp park prefers session/resume over session/load when advertised', async () => {
  const { spawnImpl, state } = fakeStatefulAcp({ caps: { loadSession: true, sessionCapabilities: { resume: {}, load: {} } } });
  const runner = trackRunner(new Runner({ dir: tmp(), adapters: { 'antigravity-cli': acpAdapter(spawnImpl) } }));
  const id = runner.create({ provider: 'antigravity-cli', cwd: '.', prompt: 'a' });
  for (let i = 0; i < 6; i++) await tick();
  runner.park(id);
  runner.send(id, 'b');
  for (let i = 0; i < 8; i++) await tick();
  assert.ok(state.calls.includes('session/resume') && !state.calls.includes('session/load'));
  assert.equal(runner.timeline(id).filter((e) => e.type === 'output').at(-1).text, 'S1 remembers [a]');
});

for (const method of ['session/resume', 'session/load']) {
  test(`Codex ACP ${method} receives the pin before restoring after a runner restart`, async (t) => {
    const dir = tmp();
    const id = 'rn-codex-resume-pin';
    const model = 'gpt-6.2-sol';
    const effort = 'high';
    const sessionId = 'saved-codex-thread';
    const inheritedConfig = { model: 'gpt-6.3-astra', model_reasoning_effort: 'low', model_auto_compact_token_limit: 190_000, features: { example: true } };
    const originalConfig = process.env.CODEX_CONFIG;
    process.env.CODEX_CONFIG = JSON.stringify(inheritedConfig);
    t.after(() => {
      if (originalConfig === undefined) delete process.env.CODEX_CONFIG;
      else process.env.CODEX_CONFIG = originalConfig;
    });
    const caps = method === 'session/resume' ? { sessionCapabilities: { resume: {} } } : { loadSession: true };
    let restoreConfig;
    const spawnImpl = fakeSpawn((m, child) => {
      const reply = (result) => child.push({ jsonrpc: '2.0', id: m.id, result });
      if (m.method === 'initialize') {
        child.stdin.once('end', () => child.emit('exit', 0, null));
        reply({ protocolVersion: 1, agentCapabilities: caps });
      } else if (m.method === method) {
        restoreConfig = JSON.parse(spawnImpl.calls.at(-1).opts.env.CODEX_CONFIG);
        const currentModelId = `${restoreConfig.model}[${restoreConfig.model_reasoning_effort}]`;
        const availableModels = [`${model}[${effort}]`, 'gpt-6.3-astra[low]'].map((modelId) => ({ modelId }));
        reply(method === 'session/resume' ? { models: { currentModelId, availableModels } } : {});
      } else if (m.method === 'session/set_model') {
        reply({});
      } else if (m.method === 'session/prompt') {
        reply({ stopReason: 'end_turn' });
      }
    });
    const adapters = { codex: createAcpAdapter({ spawnImpl, provider: 'codex', mcp: false, resolved: { file: '/bin/fake', args: [] } }) };
    const original = new Runner({ dir, adapters });
    original.store.append(id, 'created', { provider: 'codex', model, cwd: dir, meta: { thinkingOptionId: effort } });
    original.store.append(id, 'session', { sessionId, model: 'gpt-6.3-astra[low]' });
    if (method === 'session/load') original.store.append(id, 'parked', { sessionId });
    original.shutdown();

    const runner = trackRunner(new Runner({ dir, adapters }));
    runner.send(id, 'continue');
    await runner.live.get(id).handle.ready;
    await tick();
    const expected = { ...inheritedConfig, model, model_reasoning_effort: effort };
    if (process.platform !== 'win32') {
      const group = { ...codexHookGroup(), matcher: '*' };
      expected.features = { ...inheritedConfig.features, hooks: true, unified_exec_tty: false };
      expected.hooks = { PreToolUse: [group], state: { [codexHookKey(0)]: { trusted_hash: codexHookHash(group) } } };
    }
    assert.deepEqual(restoreConfig, expected);
    assert.equal(process.env.CODEX_CONFIG, JSON.stringify(inheritedConfig));
    const calls = spawnImpl.last.written.filter((m) => m.method.startsWith('session/'));
    assert.deepEqual(calls.map((m) => m.method), [method, 'session/prompt']);
    assert.deepEqual(calls.map((m) => m.params.sessionId), [sessionId, sessionId]);
    const exit = once(spawnImpl.last, 'exit');
    runner.shutdown();
    await exit;
  });
}

test('Codex ACP resume fails when the catalog only offers a different model', async (t) => {
  const spawnImpl = fakeSpawn((m, child) => {
    const reply = (result) => child.push({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    else if (m.method === 'session/load') {
      reply({ configOptions: [{ id: 'model', currentValue: 'gpt-6.3-astra', options: [{ value: 'gpt-6.3-astra' }] }] });
    }
  });
  const handle = fakeAdapter(spawnImpl, 'codex').start({
    cwd: '.', env: {}, resume: 'S1', model: 'custom-sol', emit() {}, onExit() {},
  });
  t.after(() => handle.kill());
  await assert.rejects(handle.ready, /custom-sol/);
  assert.deepEqual(spawnImpl.last.written.map((m) => m.method), ['initialize', 'session/load']);
});

for (const { label, activeWriterFailures, expectedAttempts, fallsBack } of [
  { label: 'after a clean process exit', activeWriterFailures: 0, expectedAttempts: 1 },
  { label: 'after a transient active writer', activeWriterFailures: 1, expectedAttempts: 2 },
  { label: 'with a persistent active writer', activeWriterFailures: Infinity, expectedAttempts: 5, fallsBack: true },
]) {
  test(`codex ACP resume ${label}`, async (t) => {
    let sessionCount = 0;
    const attemptedSessions = [];
    const spawnImpl = fakeSpawn((m, child) => {
      const reply = (result) => child.push({ jsonrpc: '2.0', id: m.id, result });
      if (m.method === 'initialize') {
        child.stdin.once('end', () => child.emit('exit', 0, null));
        reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
      } else if (m.method === 'session/new') {
        reply({ sessionId: `S${++sessionCount}` });
      } else if (m.method === 'session/resume') {
        attemptedSessions.push(m.params.sessionId);
        if (attemptedSessions.length > activeWriterFailures) return reply({});
        const details = `thread ${m.params.sessionId} already has an active writer`;
        const error = fallsBack
          ? { code: -32600, message: 'Session in use', data: { reason: 'thread_active_writer', details } }
          : { code: -32600, message: details };
        child.push({ jsonrpc: '2.0', id: m.id, error });
      }
    });
    const adapter = fakeAdapter(spawnImpl, 'codex');
    const events = [];
    const start = (options) => adapter.start({
      cwd: '.', emit: (type, data) => events.push({ type, ...data }), onExit() {}, ...options,
    });
    const first = start();
    t.after(() => first.kill());
    await first.ready;
    const firstExit = once(spawnImpl.last, 'exit');
    first.kill();
    assert.deepEqual(await firstExit, [0, null]);

    let historyReads = 0;
    const next = start({ resume: 'S1', history: () => { historyReads++; return 'recap'; } });
    t.after(() => next.kill());
    await next.ready;
    assert.deepEqual(attemptedSessions, Array(expectedAttempts).fill('S1'));
    assert.equal(sessionCount, fallsBack ? 2 : 1);
    assert.equal(historyReads, fallsBack ? 1 : 0);
    assert.equal(events.at(-1).sessionId, fallsBack ? 'S2' : 'S1');
    const fallbacks = events.filter((event) => event.type === 'resume_fallback');
    assert.equal(fallbacks.length, fallsBack ? 1 : 0);
    if (fallsBack) {
      assert.equal(fallbacks[0].sessionId, 'S1');
      assert.match(fallbacks[0].reason, /session\/resume failed after 5 attempts: .*thread S1 already has an active writer/);
    }
  });
}

for (const [label, opts] of [['no load advertised', { caps: {} }], ['load fails', { caps: { loadSession: true }, failLoad: true }]]) {
  test(`acp park, ${label}: falls back to a primed session/new and logs resume_fallback`, async () => {
    const { spawnImpl, state } = fakeStatefulAcp(opts);
    const runner = trackRunner(new Runner({ dir: tmp(), adapters: { 'antigravity-cli': acpAdapter(spawnImpl) } }));
    const id = runner.create({ provider: 'antigravity-cli', cwd: '.', systemPrompt: 'You are Zed.', prompt: 'the code is 42' });
    for (let i = 0; i < 6; i++) await tick();
    runner.park(id);
    runner.send(id, 'what is the code?');
    for (let i = 0; i < 8; i++) await tick();
    assert.equal(state.sessions.size, 2);
    const fb = runner.timeline(id).find((e) => e.type === 'resume_fallback');
    assert.ok(fb && fb.sessionId === 'S1' && fb.reason);
    assert.match(state.lastPrompt, /You are Zed\./);
    assert.match(state.lastPrompt, /User: the code is 42/);
    assert.match(state.lastPrompt, /Assistant: S1 remembers \[\]/);
    assert.match(state.lastPrompt, /what is the code\?$/);
    assert.equal(state.lastPrompt.match(/what is the code\?/g).length, 1);
    assert.ok(state.lastPrompt.length < 9000);
  });
}

test('claude: a 60k system prompt goes via --append-system-prompt-file, never argv, on start and resume', () => {
  const promptsDir = path.join(tmp(), 'prompts');
  const prompt = ('Role prompt ünïcode ✓ ' + 'x'.repeat(100)).repeat(600).slice(0, 60000);
  assert.equal(prompt.length, 60000);
  for (const resume of [undefined, 'sess-1']) {
    const spawnImpl = fakeSpawn();
    const adapter = createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false, promptsDir });
    adapter.start({ id: 'rn-big', cwd: '.', systemPrompt: prompt, emit() {}, onExit() {}, ...(resume ? { resume } : {}) });
    const { args } = spawnImpl.calls[0];
    const i = args.indexOf('--append-system-prompt-file');
    assert.ok(i >= 0, 'file flag present');
    assert.ok(!args.includes('--append-system-prompt'));
    assert.ok(args.every((a) => !a.includes('Role prompt')), 'no prompt text in argv');
    assert.ok(args.join(' ').length < 8000, `argv ${args.join(' ').length}`);
    if (resume) assert.equal(args[args.indexOf('--resume') + 1], 'sess-1');
    const buf = readFileSync(args[i + 1]);
    assert.notEqual(buf[0], 0xef, 'no BOM');
    assert.equal(buf.toString('utf8'), prompt);
    adapter.cleanup('rn-big');
    assert.ok(!existsSync(args[i + 1]), 'cleanup removes the file');
  }
});

test('Runner: prompt file lives under <home>/prompts, is rewritten on resume, and archive removes it', async () => {
  const home = tmp();
  const spawnImpl = fakeSpawn();
  const runner = new Runner({ dir: path.join(home, 'agents'), adapters: defaultAdapters({ spawnImpl, command: process.execPath, mcp: false, promptsDir: path.join(home, 'prompts') }) });
  const id = runner.create({ provider: 'claude', cwd: '.', systemPrompt: 'PROMPT-A' });
  const file = spawnImpl.calls[0].args[spawnImpl.calls[0].args.indexOf('--append-system-prompt-file') + 1];
  assert.equal(path.dirname(file), path.join(home, 'prompts'));
  assert.equal(readFileSync(file, 'utf8'), 'PROMPT-A');
  runner.archive(id);
  assert.ok(!existsSync(file), 'archive removed the prompt file');
});

// --- usa-13: per-turn tokens + costUsd from ACP adapters ---
function usageHarness(provider, model, promptReplies) {
  let n = 0;
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S', models: { currentModelId: model, availableModels: [{ modelId: model }] } } });
    if (m.method === 'session/prompt') promptReplies[n++](child, m);
  });
  const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
  const id = runner.create({ provider, model, cwd: '.', prompt: 'hello world' });
  return { runner, id, spawnImpl };
}
const upd = (child, u) => child.push({ jsonrpc: '2.0', method: 'session/update', params: { update: u } });

function meteredRunner(t, onPrompt) {
  const home = tmp();
  const dir = path.join(home, 'runner', 'agents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(home, 'profiles.json'), JSON.stringify({ providers: { budgets: { 'opencode-xai': { usdMonth: 1 } } } }));
  const model = 'xai/grok-4.7[high]';
  const spawnImpl = fakeSpawn((m, child) => {
    const reply = result => child.push({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') reply({ protocolVersion: 1 });
    if (m.method === 'session/new') reply({ sessionId: 'S', models: { currentModelId: model, availableModels: [{ modelId: model }] } });
    if (m.method === 'session/prompt') onPrompt(reply, child, m);
  });
  const runner = new Runner({ dir, adapters: { opencode: fakeAdapter(spawnImpl, 'opencode') }, parkGraceMs: 60000 });
  t.after(() => runner.shutdown());
  return runner;
}

for (const action of ['reject', 'crash', 'cancel', 'kill', 'archive', 'restart', 'cancelled response']) {
  test('metered ACP fails closed on ' + action, { timeout: 15000 }, async t => {
    const dispatched = Promise.withResolvers();
    const runner = meteredRunner(t, (reply, child, m) => {
      upd(child, { sessionUpdate: 'usage_update', cost: { amount: 0.42, currency: 'USD' } });
      dispatched.resolve({ reply, child, m });
    });
    const id = runner.create({ provider: 'opencode', model: 'xai/grok-4.7', cwd: '.', prompt: 'first' });
    const { reply, child, m } = await dispatched.promise;
    switch (action) {
      case 'reject': child.push({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'upstream 500' } }); break;
      case 'crash': child.emit('exit', 1); break;
      case 'restart': runner.shutdown({ keepResumable: true }); break;
      case 'cancelled response': reply({ stopReason: 'cancelled' }); break;
      default: runner[action](id); break;
    }
    await assert.rejects(checkPoolBudget('opencode-xai', runner.budgetHome), { reason: 'xai-spend-unknown' });
    const log = runner.timeline(id);
    assert.equal(log.filter(e => e.type === 'meter_start').length, 1);
    assert.equal(log.filter(e => e.type === 'turn_done').length, 0);
    assert.deepEqual(log.filter(e => e.type === 'meter_interrupted').map(e => e.costUsd), [0.42]);
  });
}

test('metered OpenCode xAI emits an estimated USD charge from token usage', { timeout: 15000 }, async t => {
  const runner = meteredRunner(t, reply => reply({
    stopReason: 'end_turn', usage: { inputTokens: 100000, outputTokens: 100000 },
  }));
  const done = Promise.withResolvers();
  runner.subscribe((_, event) => {
    if (event.type === 'turn_done') done.resolve(event);
    if (event.type === 'error') done.reject(new Error(event.message));
  });
  runner.create({ provider: 'opencode', model: 'xai/grok-4.7', cwd: '.', prompt: 'first' });
  const turn = await done.promise;
  assert.equal(turn.costEstimated, true);
  assert.equal(turn.costUsd, 0.8);
});

for (const missing of [false, true]) {
  test('metered ACP checks queued prompts after each turn: ' + (missing ? 'missing cost' : '80% warning and 100% stop'), { timeout: 15000 }, async t => {
    let prompts = 0;
    const runner = meteredRunner(t, reply => {
      prompts++;
      const usage = prompts === 1 ? { inputTokens: 100000, outputTokens: 100000 }
        : missing ? undefined : { inputTokens: 100000, outputTokens: 0 };
      reply({ stopReason: 'end_turn', usage });
    });
    const events = new EventEmitter();
    runner.subscribe((_, event) => { if (event.type === 'error') events.emit('refusal', event); });
    const refused = once(events, 'refusal');
    const id = runner.create({ provider: 'opencode', model: 'xai/grok-4.7', cwd: '.', prompt: 'first' });
    runner.send(id, 'second');
    runner.send(id, 'third');
    const [error] = await refused;
    assert.equal(error.reason, missing ? 'xai-spend-unknown' : 'xai-budget-exhausted');
    assert.equal(prompts, 2);
    const log = runner.timeline(id);
    assert.equal(log.filter(e => e.type === 'meter_start').length, 2);
    assert.equal(log.filter(e => e.type === 'meter_interrupted').length, 0);
    assert.ok(log.some(e => e.type === 'stderr' && e.line.includes('budget-warning=80%')));
    assert.deepEqual(log.filter(e => e.type === 'turn_done').map(e => e.costUsd), [0.8, missing ? undefined : 1]);
  });
}

test('opencode: PromptResponse.usage -> usage + cumulative turn_done.costUsd (price table, estimated flag)', async () => {
  const { runner, id } = usageHarness('opencode', 'deepseek/deepseek-v4-pro', [
    (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1000000, outputTokens: 100000, cachedReadTokens: 0, totalTokens: 1100000 } } }),
    (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1000000, outputTokens: 100000 } } }),
  ]);
  await tick(); await tick(); await tick();
  runner.send(id, 'again');
  await tick(); await tick(); await tick();
  const tl = runner.timeline(id);
  const usage = tl.filter((e) => e.type === 'usage' && e.inputTokens);
  assert.equal(usage.length, 2);
  assert.deepEqual([usage[0].inputTokens, usage[0].outputTokens, usage[0].estimated], [1000000, 100000, undefined]);
  const done = tl.filter((e) => e.type === 'turn_done');
  assert.equal(done.length, 2);
  assert.ok(Math.abs(done[0].costUsd - 0.77) < 1e-9); // 1M*0.55 + 0.1M*2.2
  assert.ok(Math.abs(done[1].costUsd - 1.54) < 1e-9); // cumulative, like claude's total_cost_usd
  assert.equal(done[0].costEstimated, true);
});

test('Go reference prices are available for comparison and omitted from estimated turn cost', async () => {
  const references = [
    ['deepseek-v4.1-flash', 0.15, 0.60, 0.003],
    ['kimi-k3.1-pro', 2, 10, 0.20],
    ['glm-5.3', 1.40, 4.40, 0.26],
    ['glm-5.3-flash', 0.15, 0.50, 0.03],
    ['minimax-m3', 0.30, 1.20, 0.06],
  ];
  for (const [id, input, output, cachedRead] of references) {
    assert.deepEqual(priceFor(`opencode-go/${id}`), { input, output, cachedRead });
  }

  const { runner, id } = usageHarness('opencode', 'opencode-go/deepseek-v4.1-flash', [
    (child, message) => child.push({
      jsonrpc: '2.0', id: message.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 1000000, outputTokens: 100000 } },
    }),
  ]);
  await tick(); await tick(); await tick();
  const timeline = runner.timeline(id);
  assert.ok(timeline.some((event) => event.type === 'usage' && event.inputTokens === 1000000));
  assert.equal('costUsd' in timeline.find((event) => event.type === 'turn_done'), false);
});

test('antigravity-cli: no usage in response -> estimate from context deltas, marked estimated; reported cost wins', async () => {
  const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-argon-medium', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 5000, size: 1000000 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 9000, size: 1000000, cost: { amount: 0.42, currency: 'USD' } }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
  ]);
  await tick(); await tick(); await tick();
  runner.send(id, 'x'.repeat(400));
  await tick(); await tick(); await tick();
  const tl = runner.timeline(id);
  const usage = tl.filter((e) => e.type === 'usage' && e.estimated);
  assert.equal(usage.length, 2);
  assert.equal(usage[0].inputTokens, 3); // ctxStart 0 + ceil("hello world"/4)
  assert.equal(usage[0].outputTokens, 5000 - 3);
  assert.equal(usage[1].inputTokens, 5000 + 100); // previous context + prompt
  assert.equal(usage[1].outputTokens, 4000 - 100);
  const done = tl.filter((e) => e.type === 'turn_done');
  assert.ok(done[0].costUsd > 0 && done[0].costEstimated);
  assert.equal(done[1].costUsd, 0.42); // provider-reported cumulative cost, not estimated
  assert.equal(done[1].costEstimated, undefined);
});

test('unknown model: tokens emitted, costUsd omitted (never 0); parseAcpUsage + priceFor', async () => {
  const { runner, id } = usageHarness('opencode', 'mystery/model-x', [
    (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } } }),
  ]);
  await tick(); await tick(); await tick();
  const tl = runner.timeline(id);
  assert.equal(tl.find((e) => e.type === 'usage' && e.inputTokens).outputTokens, 5);
  assert.equal('costUsd' in tl.find((e) => e.type === 'turn_done'), false);
  assert.equal(parseAcpUsage({}), undefined);
  assert.deepEqual(parseAcpUsage({ inputTokens: 7, outputTokens: 3, thoughtTokens: 2, totalTokens: 12, cachedReadTokens: 4 }), { inputTokens: 11, outputTokens: 5, cachedReadTokens: 4, cachedWriteTokens: 0 });
  assert.ok(priceFor('gemini-4-argon-high'));
  assert.equal(priceFor('nope'), null);
});

// --- usa-13 fix1: review findings ---
test('fix1: parseAcpUsage input includes cache read+write; thoughts added to output when total absent or outside', () => {
  assert.deepEqual(parseAcpUsage({ inputTokens: 100, outputTokens: 10, cachedReadTokens: 50, cachedWriteTokens: 20, thoughtTokens: 5 }), { inputTokens: 170, outputTokens: 15, cachedReadTokens: 50, cachedWriteTokens: 20 });
  // total says thoughts already inside outputTokens -> not double counted
  assert.equal(parseAcpUsage({ inputTokens: 100, outputTokens: 10, thoughtTokens: 5, totalTokens: 110 }).outputTokens, 10);
  assert.equal(estimateCostUsd('deepseek-v4-pro', { inputTokens: 1000000, cachedReadTokens: 1000000 }), 0.055); // all cache read
  assert.ok(Math.abs(estimateCostUsd('deepseek-v4-pro', { inputTokens: 1000000, cachedWriteTokens: 1000000 }) - 0.55) < 1e-9); // write at input rate
});

test('fix1: agy (no usage_update) still emits contextTokens on its per-turn usage event', async () => {
  const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-argon-medium', [
    (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 800, outputTokens: 100, cachedReadTokens: 200, thoughtTokens: 30 } } }),
  ]);
  await tick(); await tick(); await tick();
  const u = runner.timeline(id).find((e) => e.type === 'usage' && e.inputTokens);
  assert.equal(u.contextTokens, 1000 + 130);
  assert.equal(u.inputTokens, 1000);
  assert.equal(u.cachedReadTokens, 200);
});

test('fix1: opencode keeps its usage_update context event and prefers real PromptResponse.usage over estimate', async () => {
  const { runner, id } = usageHarness('opencode', 'deepseek/deepseek-v4-pro', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 4000, size: 100000, cost: { amount: 0.1, currency: 'USD' } }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } }); },
  ]);
  await tick(); await tick(); await tick();
  const tl = runner.timeline(id);
  assert.ok(tl.some((e) => e.type === 'usage' && e.contextTokens === 4000 && e.contextMax === 100000 && !e.inputTokens));
  const u = tl.find((e) => e.type === 'usage' && e.inputTokens);
  assert.equal(u.estimated, undefined);
  assert.equal(u.contextTokens, 4000);
  assert.equal(tl.find((e) => e.type === 'turn_done').costUsd, 0.1);
});

test('fix1: resumed session skips the context-delta estimate on its first turn (unknown baseline)', async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    if (m.method === 'session/resume') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/prompt') { upd(child, { sessionUpdate: 'usage_update', used: 90000, size: 1000000 }); child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); }
  });
  const events = [];
  fakeAdapter(spawnImpl, 'opencode').start({ cwd: '.', resume: 'S0', emit: (type, d) => events.push({ type, ...d }), onExit() {} }).send('hi');
  await tick(); await tick(); await tick();
  assert.equal(events.filter((e) => e.type === 'turn_done').length, 1);
  assert.equal(events.some((e) => e.type === 'usage' && e.estimated), false);
  assert.equal(events.some((e) => e.type === 'usage' && e.inputTokens), false);
});

// agy sends no usage_update and PromptResponse.usage is the turn's SUM; the exact per-call numbers are in its transcript.
test('agy context meter = last PLANNER_RESPONSE in the session transcript (input + cache_read + output), multi-turn', async () => {
  const home = tmp();
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'S', '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const planner = (step, inp, cache, out) => JSON.stringify({ step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: inp, cache_read_tokens: cache, output_tokens: out, tool_calls: [{ name: 'run_command', args: { CommandLine: 'x'.repeat(100000) } }] });
  const tr = path.join(dir, 'transcript.jsonl');
  process.env.VS_AGY_HOME = home;
  try {
    // turn 1: 3 parallel-ish tool calls in 2 model calls; the summed response usage is 3x the real context
    writeFileSync(tr, [planner(1, 5000, 95000, 100), JSON.stringify({ type: 'TOOL_RESULT' }), planner(3, 2000, 120000, 200), JSON.stringify({ type: 'USER_INPUT' })].join('\n') + '\n');
    const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-argon-medium', [
      (c, m) => { for (const t of ['a', 'b', 'c']) upd(c, { sessionUpdate: 'tool_call', toolCallId: t, title: 'x', kind: 'read' }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 7000, cachedReadTokens: 215000, outputTokens: 300 } } }); },
      (c, m) => { appendFileSync(tr, planner(9, 3000, 150000, 50) + '\n'); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 3000, cachedReadTokens: 150000, outputTokens: 50 } } }); },
    ]);
    await tick(); await tick(); await tick();
    runner.send(id, 'again');
    await tick(); await tick(); await tick();
    const us = runner.timeline(id).filter((e) => e.type === 'usage' && e.inputTokens);
    assert.equal(us.length, 2);
    assert.equal(us[0].contextTokens, 2000 + 120000 + 200, 'turn 1 = last call only, not the 222k sum');
    assert.equal(us[0].inputTokens, 222000, 'spend totals stay the turn sum');
    assert.equal(us[1].contextTokens, 3000 + 150000 + 50, 'turn 2 reads its own last call (no ctxStart reset to a lower number)');
  } finally { delete process.env.VS_AGY_HOME; }
});

test('agy without a transcript falls back to the summed turn usage (documented upper bound)', async () => {
  process.env.VS_AGY_HOME = tmp();
  try {
    const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-argon-medium', [
      (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 800, outputTokens: 100 } } }),
    ]);
    await tick(); await tick(); await tick();
    assert.equal(runner.timeline(id).find((e) => e.type === 'usage' && e.inputTokens).contextTokens, 900);
  } finally { delete process.env.VS_AGY_HOME; }
});

test('acp steered prompt: does not emit idle or turn_ended while adapter queue is non-empty; emits idle once at true end', async () => {
  const pendingPrompts = [];
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S' } });
    if (m.method === 'session/prompt') pendingPrompts.push({ id: m.id, text: m.params.prompt[0].text, child });
  });
  const runner = new Runner({ dir: tmp(), adapters: { 'antigravity-cli': fakeAdapter(spawnImpl, 'antigravity-cli') } });
  const id = runner.create({ provider: 'antigravity-cli', cwd: '.', prompt: 'first prompt' });
  await tick(); await tick();
  assert.equal(pendingPrompts.length, 1);
  assert.equal(runner.status(id).status, 'running');

  // Steer a second prompt while the first session/prompt is still in flight
  runner.send(id, 'steered continuation');
  await tick();

  // Complete the first session/prompt: adapter must immediately pump the second without emitting idle in between
  pendingPrompts[0].child.push({ jsonrpc: '2.0', id: pendingPrompts[0].id, result: { stopReason: 'end_turn' } });
  await tick(); await tick();
  assert.equal(pendingPrompts.length, 2, 'second steered prompt pumped immediately');
  assert.equal(pendingPrompts[1].text, 'steered continuation');
  assert.equal(runner.status(id).status, 'running', 'agent remains running while steered prompt is in flight');
  assert.deepEqual(
    runner.timeline(id).filter((e) => e.type === 'status').map((e) => e.status),
    ['running'],
    'no intermediate idle or duplicate running emitted between steered prompts',
  );

  // Complete the second session/prompt: now queue is empty, so idle is emitted once at the true end
  pendingPrompts[1].child.push({ jsonrpc: '2.0', id: pendingPrompts[1].id, result: { stopReason: 'end_turn' } });
  await tick(); await tick();
  assert.equal(runner.status(id).status, 'idle');
  const statuses = runner.timeline(id).filter((e) => e.type === 'status').map((e) => e.status);
  assert.deepEqual(statuses, ['running', 'idle'], 'idle emitted only once at the true end of the steered turn');

  // Verify reduceTurn produces a single turn_started and a single turn_ended across the entire steered turn
  const t = { status: 'initializing', awaiting: false, errored: false, cancelled: false };
  const transitions = runner.timeline(id).map((e) => reduceTurn(t, e)).filter(Boolean);
  assert.deepEqual(transitions.map((tr) => tr.kind), ['turn_started', 'turn_ended']);
});

test('opencode: prompt "Internal service failure" then exit 1 -> exit event carries the reason and upstream:true (idea-442)', async () => {
  const { runner, id, spawnImpl } = usageHarness('opencode', 'deepseek/deepseek-v4-pro', [
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'Internal error: Internal service failure' } }); setTimeout(() => c.emit('exit', 1, null), 5); },
  ]);
  await tick(); await tick(); await tick();
  const exit = runner.timeline(id).find((e) => e.type === 'exit');
  assert.equal(exit.code, 1);
  assert.match(exit.error, /opencode exited \(code 1\) after: Internal error: Internal service failure/);
  assert.equal(exit.upstream, true);
  assert.ok(spawnImpl.last);
});

test('opencode: a clean exit or an unrelated error carries no upstream flag', async () => {
  const { runner, id } = usageHarness('opencode', 'deepseek/deepseek-v4-pro', [
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, error: { code: -1, message: 'bad tool schema' } }); setTimeout(() => c.emit('exit', 1, null), 5); },
  ]);
  await tick(); await tick(); await tick();
  const exit = runner.timeline(id).find((e) => e.type === 'exit');
  assert.equal(exit.upstream, false);
});

test('opencode: region-blocked prompt error marks a non-upstream exit', async () => {
  const message = 'Internal error: This OpenCode Go model is hosted outside Europe and the United States.';
  const { runner, id } = usageHarness('opencode', 'opencode-go/deepseek-v4-pro', [
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message } }); setTimeout(() => c.emit('exit', 1, null), 5); },
  ]);
  await tick(); await tick(); await tick();
  const exit = runner.timeline(id).find(e => e.type === 'exit');
  assert.equal(exit?.regionBlocked, true);
  assert.equal(exit?.upstream, false);
});

// idea-442 review: only an exit caused by the agent's own last failed turn is an upstream failure.
function exitAfter(promptReplies, then) {
  const { runner, id, spawnImpl } = usageHarness('opencode', 'deepseek/deepseek-v4-pro', promptReplies);
  return { runner, id, spawnImpl, exit: async () => { await then({ runner, id, spawnImpl }); await tick(); await tick(); return runner.timeline(id).find((e) => e.type === 'exit'); } };
}
const upstreamErr = (c, m) => c.push({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'Internal error: Internal service failure' } });
const okReply = (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });

test('opencode: exit code 0 after an error carries no reason and no upstream flag', async () => {
  const t = exitAfter([upstreamErr], ({ spawnImpl }) => spawnImpl.last.emit('exit', 0, null));
  await tick(); await tick();
  const e = await t.exit();
  assert.equal(e.error, undefined);
  assert.equal(e.upstream, undefined);
});

test('opencode: an old error, a later good turn, then a non-zero exit is not upstream (lastError cleared per turn)', async () => {
  const t = exitAfter([upstreamErr, okReply], async ({ runner, id, spawnImpl }) => {
    runner.send(id, 'again'); await tick(); await tick();
    spawnImpl.last.emit('exit', 1, null);
  });
  await tick(); await tick();
  const e = await t.exit();
  assert.equal(e.code, 1);
  assert.equal(e.upstream, undefined);
  assert.equal(e.error, undefined);
});

test('opencode: our own kill() after an upstream error is never upstream', async () => {
  const t = exitAfter([upstreamErr], ({ runner, id, spawnImpl }) => { runner.kill?.(id); spawnImpl.last.emit('exit', 1, null); });
  await tick(); await tick();
  const e = await t.exit();
  assert.ok(e, 'exit logged');
  assert.notEqual(e.upstream, true);
});

test('opencode: cancel() mid-turn then the aborted prompt failing + exit 1 is not upstream', async () => {
  const t = exitAfter([() => {}], async ({ runner, id, spawnImpl }) => {
    await tick();
    runner.cancel(id);
    const req = spawnImpl.last.written.filter((m) => m.method === 'session/prompt').at(-1);
    upstreamErr(spawnImpl.last, req);
    await tick();
    spawnImpl.last.emit('exit', 1, null);
  });
  await tick(); await tick();
  const e = await t.exit();
  assert.notEqual(e.upstream, true);
});

test('opencode: a queued prompt starting right after the failing one does not drop the exit reason (R2 Low)', async () => {
  const { runner, id, spawnImpl } = usageHarness('opencode', 'deepseek/deepseek-v4-pro', [
    (c, m) => { upstreamErr(c, m); },
    () => {}, // the queued second prompt never answers: the child dies
  ]);
  runner.send(id, 'queued behind the first');
  await tick(); await tick(); await tick();
  spawnImpl.last.emit('exit', 1, null);
  await tick(); await tick();
  const e = runner.timeline(id).find((x) => x.type === 'exit');
  assert.equal(e.upstream, true);
  assert.match(e.error, /Internal service failure/);
});

test('opencode: an idle gap clears a stale error, so a later non-zero exit with no JSON-RPC error is not upstream', async () => {
  const { runner, id, spawnImpl } = usageHarness('opencode', 'deepseek/deepseek-v4-pro', [
    upstreamErr, // Turn 1 fails with an upstream error but the child stays up
    () => {},     // Turn 2 never answers: the child crashes with no JSON-RPC error
  ]);
  await tick(); await tick(); await tick(); // Turn 1 completes (error -> idle)
  assert.equal(runner.status(id).status, 'idle');
  runner.send(id, 'again'); // a fresh turn after the idle gap
  await tick(); await tick(); // Turn 2's session/prompt is sent
  spawnImpl.last.emit('exit', 1, null);
  await tick(); await tick();
  const e = runner.timeline(id).find((x) => x.type === 'exit');
  assert.equal(e.code, 1);
  assert.equal(e.error, undefined);   // Turn 1's stale error must not leak into Turn 2's crash
  assert.equal(e.upstream, undefined);
});

// --- K2b (docs/lanes/perfection/K2B.md): ACP /compact boundary ---
const settle = async () => { for (let i = 0; i < 4; i++) await tick(); };
const turnTypes = (tl, from) => tl.slice(from).map((e) => e.type).filter((t) => ['compacted', 'usage', 'turn_done'].includes(t));

test('K2b agy: a bare /compact ending in end_turn -> synthesized compacted before turn_done; meter = the summary, the summarizer usage_update held back', async () => {
  const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 150000, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    // the probe: /compact's usage_update reads ABOVE the pre-compact size (it is the summarizer call's prompt)
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 152000, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 3000, cachedReadTokens: 147000, outputTokens: 4000 } } }); },
    (c, m) => {
      upd(c, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The last number was 152000.' } });
      upd(c, { sessionUpdate: 'usage_update', used: 41000, size: 1048576 });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  ]);
  await settle();
  const n0 = runner.timeline(id).length;
  runner.send(id, '/compact');
  await settle();
  const tl = runner.timeline(id);
  assert.deepEqual(turnTypes(tl, n0), ['compacted', 'usage', 'turn_done']);
  const c = tl.slice(n0).find((e) => e.type === 'compacted');
  assert.deepEqual([c.before, c.after, c.trigger, c.synthesized], [150000, 4000, 'manual', true]);
  const u = tl.slice(n0).find((e) => e.type === 'usage');
  assert.deepEqual([u.contextTokens, u.inputTokens, u.outputTokens, u.estimated, u.compacted], [4000, 150000, 4000, true, true]);
  assert.ok(!tl.slice(n0).some((e) => e.type === 'usage' && e.contextTokens === 152000));
  assert.ok(tl.slice(n0).find((e) => e.type === 'turn_done').costUsd > 0);
  // The next real turn's reading replaces the estimate; its delta baseline is unknown, so no context-delta estimate.
  const n1 = runner.timeline(id).length;
  runner.send(id, 'what was the last number?');
  await settle();
  const after = runner.timeline(id).slice(n1).filter((e) => e.type === 'usage');
  assert.deepEqual(after.map((e) => [e.contextTokens, !!e.estimated]), [[41000, false]]);
});

test('K2b agy: no boundary for "/compact <focus>" or a cancelled /compact; the held usage_update is applied; first-turn /compact stays bare and defers system text', async () => {
  const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
    (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }),
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 9000, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'cancelled' } }),
  ]);
  await settle();
  runner.send(id, '/compact keep the plan');
  await settle();
  runner.send(id, '/compact');
  await settle();
  const tl = runner.timeline(id);
  assert.equal(tl.filter((e) => e.type === 'compacted').length, 0);
  assert.ok(tl.some((e) => e.type === 'usage' && e.contextTokens === 9000 && !e.compacted));

  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S' } });
    if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
  });
  const r2 = new Runner({ dir: tmp(), adapters: { 'antigravity-cli': fakeAdapter(spawnImpl, 'antigravity-cli') } });
  const id2 = r2.create({ provider: 'antigravity-cli', cwd: '.', prompt: '/compact', systemPrompt: 'You are a Buddy.' });
  await settle();
  assert.equal(spawnImpl.last.written.find((m) => m.method === 'session/prompt').params.prompt[0].text, '/compact');
  r2.send(id2, 'hello');
  await settle();
  const sent = spawnImpl.last.written.filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text);
  assert.deepEqual(sent, ['/compact', 'You are a Buddy.\n\nhello']);
});

test('K2b r1 (Review-Sonnet m1): agy /compact without PromptResponse.usage -> after = the summarizing call this turn wrote to the transcript; none -> unmeasured, no usage', async () => {
  const home = tmp();
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'S', '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const tr = path.join(dir, 'transcript.jsonl');
  const planner = (inp, cache, out) => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: inp, cache_read_tokens: cache, output_tokens: out });
  process.env.VS_AGY_HOME = home;
  try {
    writeFileSync(tr, planner(3000, 147000, 500) + '\n'); // the pre-compact turn's last call (150.5k): never read as `after`
    const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
      (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }),
      (c, m) => { appendFileSync(tr, planner(2000, 149000, 3500) + '\n'); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
      (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }), // wrote nothing this turn
    ]);
    await settle();
    let n0 = runner.timeline(id).length;
    runner.send(id, '/compact');
    await settle();
    let tl = runner.timeline(id).slice(n0);
    assert.deepEqual(turnTypes(tl, 0), ['compacted', 'usage', 'turn_done']);
    const c = tl.find((e) => e.type === 'compacted');
    assert.deepEqual([c.after, c.afterSource, c.unmeasured], [3500, 'transcript', undefined]);
    const u = tl.find((e) => e.type === 'usage');
    assert.deepEqual([u.contextTokens, u.estimated, u.compacted, u.inputTokens], [3500, true, true, undefined]);
    assert.equal(runner.status(id).usage.compacted, true, 'the runner fold keeps the estimate flag');

    n0 = runner.timeline(id).length;
    runner.send(id, '/compact');
    await settle();
    tl = runner.timeline(id).slice(n0);
    assert.deepEqual(turnTypes(tl, 0), ['compacted', 'turn_done'], 'no measure: no usage (the meter keeps its value, compact-step: still-over)');
    const c2 = tl.find((e) => e.type === 'compacted');
    assert.deepEqual([c2.after, c2.afterSource, c2.unmeasured], [undefined, undefined, true]);
  } finally { delete process.env.VS_AGY_HOME; }
});

test('K2b r1: a usage event marked compacted (the post-compact estimate) reaches the agent as lastUsage.compactEstimate; a real reading clears it', () => {
  const st = newFoldState();
  feedFoldLine(st, JSON.stringify({ type: 'created', provider: 'antigravity-cli', cwd: '.', ts: 1 }));
  feedFoldLine(st, JSON.stringify({ type: 'usage', contextTokens: 4000, estimated: true, compacted: true, ts: 2 }));
  assert.equal(st.usage.compacted, true);
  assert.equal(toAgent({ id: 'rn-e', provider: 'antigravity-cli', cwd: '.', meta: {}, status: 'idle', usage: st.usage }).lastUsage.compactEstimate, true);
  feedFoldLine(st, JSON.stringify({ type: 'usage', contextTokens: 41000, ts: 3 }));
  const a = toAgent({ id: 'rn-e', provider: 'antigravity-cli', cwd: '.', meta: {}, status: 'idle', usage: st.usage });
  assert.equal(a.lastUsage.compactEstimate, undefined);
  assert.equal(a.lastUsage.contextWindowUsedTokens, 41000);
});

test('K2b opencode: the opencode/compaction completed marker -> one compacted (not synthesized); codex end_turn on /compact -> none', async () => {
  const { runner, id } = usageHarness('opencode', 'deepseek/deepseek-flash', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 17793, size: 100000 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    (c, m) => {
      upd(c, { sessionUpdate: 'session_info_update', _meta: { 'opencode/compaction': { status: 'started' } } });
      upd(c, { sessionUpdate: 'session_info_update', _meta: { 'opencode/compaction': { status: 'completed', reason: 'manual' } } });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  ]);
  await settle();
  runner.send(id, '/compact');
  await settle();
  const cs = runner.timeline(id).filter((e) => e.type === 'compacted');
  assert.equal(cs.length, 1);
  assert.deepEqual([cs[0].before, cs[0].trigger, cs[0].synthesized], [17793, 'manual', undefined]);

  const { runner: r3, id: id3 } = usageHarness('codex', 'gpt-x', [
    (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }),
    (c, m) => c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }),
  ]);
  await settle();
  r3.send(id3, '/compact');
  await settle();
  assert.equal(r3.timeline(id3).filter((e) => e.type === 'compacted').length, 0);
});

// --- idea-3850: stale pre-compaction usage_update on agy's next turn (in-process and across park/resume) ---
test('idea-3860 agy: a dropped post-compact reading recovers from the current planner response without turn totals', async (t) => {
  const home = tmp();
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'S', '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, 'transcript.jsonl');
  const planner = (input, cache, output) => JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: input, cache_read_tokens: cache, output_tokens: output }) + '\n';
  process.env.VS_AGY_HOME = home;
  t.after(() => { delete process.env.VS_AGY_HOME; });
  const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
    (c, m) => c.push({ id: m.id, result: { stopReason: 'end_turn' } }),
    (c, m) => {
      writeFileSync(transcript, planner(200000, 0, 5000));
      c.push({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 200000, outputTokens: 5000 } } });
    },
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 205000, size: 1048576 });
      upd(c, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking context' } });
      appendFileSync(transcript, planner(2000, 48000, 100));
      c.push({ id: m.id, result: { stopReason: 'end_turn' } });
    },
  ]);
  t.after(() => runner.shutdown());
  await settle();
  runner.send(id, '/compact');
  await settle();
  const start = runner.timeline(id).length;
  runner.send(id, 'resume work');
  await settle();
  const usage = runner.timeline(id).slice(start).filter((e) => e.type === 'usage');
  assert.deepEqual(usage.map((e) => [e.contextTokens, e.inputTokens, e.estimated, e.compacted]), [[50100, undefined, undefined, undefined]]);
  assert.equal(runner.status(id).usage.compacted, undefined);
});

for (const toolCall of [false, true]) {
  test(`idea-3860 agy: a lone unverified reading with ${toolCall ? 'a tool call' : 'an empty turn'} stays hidden`, async (t) => {
    const home = tmp();
    const dir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'S', '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'transcript.jsonl'), '{"type":"PLANNER_RESPONSE","input_tokens":200000,"output_tokens":5000}\n');
    process.env.VS_AGY_HOME = home;
    t.after(() => { delete process.env.VS_AGY_HOME; });
    const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
      (c, m) => c.push({ id: m.id, result: { stopReason: 'end_turn' } }),
      (c, m) => c.push({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 200000, outputTokens: 5000 } } }),
      (c, m) => {
        upd(c, { sessionUpdate: 'usage_update', used: 205000, size: 1048576 });
        if (toolCall) upd(c, { sessionUpdate: 'tool_call', toolCallId: 'tc', title: 'read', kind: 'read' });
        c.push({ id: m.id, result: { stopReason: 'end_turn' } });
      },
      (c, m) => {
        upd(c, { sessionUpdate: 'usage_update', used: 205000, size: 1048576 });
        upd(c, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resuming' } });
        upd(c, { sessionUpdate: 'usage_update', used: 48000, size: 1048576 });
        c.push({ id: m.id, result: { stopReason: 'end_turn' } });
      },
    ]);
    t.after(() => runner.shutdown());
    await settle();
    runner.send(id, '/compact');
    await settle();
    const start = runner.timeline(id).length;
    runner.send(id, 'first post-compact turn');
    await settle();
    assert.deepEqual(runner.timeline(id).slice(start).filter((e) => e.type === 'usage'), []);
    assert.equal(runner.status(id).usage.compacted, true);
    runner.send(id, 'next turn');
    await settle();
    assert.deepEqual(runner.timeline(id).slice(start).filter((e) => e.type === 'usage').map((e) => e.contextTokens), [48000]);
  });
}

test('idea-3850 agy: stale pre-compact usage_update before thought is held and dropped; real reading after thought replaces estimate (across park/resume and in-process)', async () => {
  // Production order (rn-1b1b8b8a5d67 seq 2721-2736, rn-0a7e4ff998b1 seq 4173-4189):
  // /compact -> compacted + usage(est,cmp) -> parked -> resumed new process -> usage_update(208193) -> thought -> usage_update(51494) -> tool_call -> end_turn
  let promptIdx = 0;
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-compact', models: { currentModelId: 'gemini-4-neon-low', availableModels: [{ modelId: 'gemini-4-neon-low' }] } } });
    if (m.method === 'session/resume') child.push({ jsonrpc: '2.0', id: m.id, result: { models: { currentModelId: 'gemini-4-neon-low', availableModels: [{ modelId: 'gemini-4-neon-low' }] } } });
    if (m.method === 'session/prompt') {
      const idx = promptIdx++;
      if (idx === 0) {
        upd(child, { sessionUpdate: 'usage_update', used: 200820, size: 1048576 });
        child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      } else if (idx === 1) {
        upd(child, { sessionUpdate: 'usage_update', used: 201725, size: 1048576 });
        child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 201725, outputTokens: 6517 } } });
      } else {
        upd(child, { sessionUpdate: 'usage_update', used: 208193, size: 1048576 });
        upd(child, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking post-compact state' } });
        upd(child, { sessionUpdate: 'usage_update', used: 51494, size: 1048576 });
        upd(child, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'vs status', kind: 'execute' });
        child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      }
    }
  });
  const runner = trackRunner(new Runner({ dir: tmp(), adapters: { 'antigravity-cli': acpAdapter(spawnImpl) }, parkGraceMs: 60_000 }));
  const id = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-neon-low', cwd: '.', prompt: 'hi' });
  await settle();
  runner.send(id, '/compact');
  await settle();
  assert.equal(runner.status(id).usage.contextTokens, 6517);
  assert.equal(runner.status(id).usage.compacted, true);

  // Park and resume in a brand-new ACP child process (matches rn-1b1b8b8a5d67 & rn-0a7e4ff998b1)
  runner.park(id);
  const nBefore = runner.timeline(id).length;
  runner.send(id, 'next turn after park');
  await settle();
  const after = runner.timeline(id).slice(nBefore).filter((e) => e.type === 'usage');
  assert.ok(!after.some((e) => e.contextTokens === 208193), 'stale pre-compact 208193 must never be emitted');
  assert.deepEqual(after.map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]), [[51494, false, false]]);
  assert.equal(runner.status(id).usage.contextTokens, 51494);
  assert.equal(runner.status(id).usage.compacted, undefined);
  assert.equal(toAgent({ id, provider: 'antigravity-cli', cwd: '.', meta: {}, status: 'idle', usage: runner.status(id).usage }).lastUsage.compactEstimate, undefined);

  // In-process (no park): same protection
  const { runner: r2, id: id2 } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 194567, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 195472, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 195472, outputTokens: 4783 } } }); },
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 200224, size: 1048576 });
      upd(c, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
      upd(c, { sessionUpdate: 'usage_update', used: 35003, size: 1048576 });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  ]);
  await settle();
  r2.send(id2, '/compact');
  await settle();
  const n2 = r2.timeline(id2).length;
  r2.send(id2, 'in-process next turn');
  await settle();
  const after2 = r2.timeline(id2).slice(n2).filter((e) => e.type === 'usage');
  assert.ok(!after2.some((e) => e.contextTokens === 200224), 'stale 200224 must never be emitted in-process');
  assert.deepEqual(after2.map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]), [[35003, false, false]]);
});

test('idea-3850 agy: stale pre-compact usage_update followed by cancelled turn never overwrites post-compact estimate; next turn still guarded', async () => {
  const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 255000, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 256000, outputTokens: 6517 } } }); },
    // Turn 2: stale 255k arrives, then turn is cancelled before any model output / real reading
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 255000, size: 1048576 });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'cancelled' } });
    },
    // Turn 3: stale 255k arrives again, then thought + real 42k
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 255000, size: 1048576 });
      upd(c, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'resuming' } });
      upd(c, { sessionUpdate: 'usage_update', used: 42000, size: 1048576 });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  ]);
  await settle();
  runner.send(id, '/compact');
  await settle();
  const n1 = runner.timeline(id).length;
  runner.send(id, 'cancelled turn');
  await settle();
  assert.deepEqual(runner.timeline(id).slice(n1).filter((e) => e.type === 'usage'), [], 'cancelled turn must not emit stale 255k');
  assert.equal(runner.status(id).usage.contextTokens, 6517);
  assert.equal(runner.status(id).usage.compacted, true);

  const n2 = runner.timeline(id).length;
  runner.send(id, 'real turn after cancel');
  await settle();
  const after = runner.timeline(id).slice(n2).filter((e) => e.type === 'usage');
  assert.deepEqual(after.map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]), [[42000, false, false]]);
  assert.equal(runner.status(id).usage.compacted, undefined);
});

test('idea-3850 agy: stale pre-compact usage_update followed by errored turn never overwrites post-compact estimate; next turn recovers', async () => {
  const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 260000, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 261000, outputTokens: 5325 } } }); },
    // Turn 2: stale 260k arrives, then RPC error before model output
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 260000, size: 1048576 });
      c.push({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'transient upstream error' } });
    },
    // Turn 3: real reading arrives after output
    (c, m) => {
      upd(c, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
      upd(c, { sessionUpdate: 'usage_update', used: 44000, size: 1048576 });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  ]);
  await settle();
  runner.send(id, '/compact');
  await settle();
  const n1 = runner.timeline(id).length;
  runner.send(id, 'errored turn');
  await settle();
  assert.deepEqual(runner.timeline(id).slice(n1).filter((e) => e.type === 'usage'), [], 'errored turn must not emit stale 260k');
  assert.equal(runner.status(id).usage.contextTokens, 5325);
  assert.equal(runner.status(id).usage.compacted, true);

  const n2 = runner.timeline(id).length;
  runner.send(id, 'turn after error');
  await settle();
  const after = runner.timeline(id).slice(n2).filter((e) => e.type === 'usage');
  assert.deepEqual(after.map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]), [[44000, false, false]]);
  assert.equal(runner.status(id).usage.compacted, undefined);
});

test('idea-3850 agy: context still large after compacting is reported (including 300k hard cap and direct tool_call)', async (t) => {
  // 1) Compaction freed little (200k -> 185k), then 300k hard cap (310k -> 305k)
  const { runner, id } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 200000, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 201000, outputTokens: 6000 } } }); },
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 200000, size: 1048576 }); // stale
      upd(c, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'still big' } });
      upd(c, { sessionUpdate: 'usage_update', used: 185000, size: 1048576 }); // real still-over
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 310000, outputTokens: 7000 } } }); },
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 310000, size: 1048576 }); // stale
      upd(c, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'over hard cap' } });
      upd(c, { sessionUpdate: 'usage_update', used: 305000, size: 1048576 }); // real 305k >= 300k hard cap
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  ]);
  await settle();
  runner.send(id, '/compact');
  await settle();
  const n1 = runner.timeline(id).length;
  runner.send(id, 'still over 150k');
  await settle();
  assert.deepEqual(
    runner.timeline(id).slice(n1).filter((e) => e.type === 'usage').map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]),
    [[185000, false, false]],
  );
  assert.equal(runner.status(id).usage.compacted, undefined);

  runner.send(id, '/compact');
  await settle();
  const n2 = runner.timeline(id).length;
  runner.send(id, 'still over 300k');
  await settle();
  assert.deepEqual(
    runner.timeline(id).slice(n2).filter((e) => e.type === 'usage').map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]),
    [[305000, false, false]],
  );

  // 2) Direct tool_call without thought/output: a single update needs transcript evidence, while a second update is already accepted.
  const home = tmp();
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'S', '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  process.env.VS_AGY_HOME = home;
  t.after(() => { delete process.env.VS_AGY_HOME; });
  const { runner: r2, id: id2 } = usageHarness('antigravity-cli', 'gemini-4-neon-low', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 190000, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 191000, outputTokens: 5000 } } }); },
    // Single real usage_update directly before tool_call (no thought/output)
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 182000, size: 1048576 });
      upd(c, { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'bash', kind: 'execute' });
      appendFileSync(path.join(dir, 'transcript.jsonl'), '{"type":"PLANNER_RESPONSE","input_tokens":181900,"output_tokens":100}\n');
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 191000, outputTokens: 5000 } } }); },
    // Stale usage_update then real usage_update directly before tool_call (no thought/output)
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 195000, size: 1048576 }); // stale
      upd(c, { sessionUpdate: 'usage_update', used: 178000, size: 1048576 }); // real
      upd(c, { sessionUpdate: 'tool_call', toolCallId: 'tc2', title: 'bash', kind: 'execute' });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  ]);
  await settle();
  r2.send(id2, '/compact');
  await settle();
  const m1 = r2.timeline(id2).length;
  r2.send(id2, 'direct tool no stale');
  await settle();
  assert.deepEqual(
    r2.timeline(id2).slice(m1).filter((e) => e.type === 'usage').map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]),
    [[182000, false, false]],
  );
  r2.send(id2, '/compact');
  await settle();
  const m2 = r2.timeline(id2).length;
  r2.send(id2, 'direct tool stale then real');
  await settle();
  assert.deepEqual(
    r2.timeline(id2).slice(m2).filter((e) => e.type === 'usage').map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]),
    [[178000, false, false]],
  );
});

test('idea-3850 non-agy ACP (opencode): keeps emitting first post-compact usage_update immediately', async () => {
  const { runner, id } = usageHarness('opencode', 'deepseek/deepseek-flash', [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 160000, size: 200000 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    (c, m) => {
      upd(c, { sessionUpdate: 'session_info_update', _meta: { 'opencode/compaction': { status: 'completed', reason: 'manual' } } });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 160000, outputTokens: 4000 } } });
    },
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 45000, size: 200000 });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'cancelled' } });
    },
  ]);
  await settle();
  runner.send(id, '/compact');
  await settle();
  const n1 = runner.timeline(id).length;
  runner.send(id, 'next turn');
  await settle();
  assert.deepEqual(
    runner.timeline(id).slice(n1).filter((e) => e.type === 'usage').map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]),
    [[45000, false, false]],
  );
});

test('idea-3850 + rules-reach: post-compact stale usage is held back AND rules are re-sent, including across a thrown error', async () => {
  const RULES = 'TEAM_RULES_MERGE_TEST';
  const prompts = [];
  const handlers = [
    (c, m) => { upd(c, { sessionUpdate: 'usage_update', used: 200000, size: 1048576 }); c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
    // /compact stays bare and synthesizes compaction with post-compact estimate 5000
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 200000, outputTokens: 5000 } } }); },
    // First post-compact turn: rules re-sent, stale 200k held back, then RPC error discards stale count & restores rules
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 200000, size: 1048576 });
      c.push({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'transient post-compact error' } });
    },
    // Retry turn: rules re-sent again, stale 200k still held back and dropped on thought, real 22k emitted
    (c, m) => {
      upd(c, { sessionUpdate: 'usage_update', used: 200000, size: 1048576 });
      upd(c, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
      upd(c, { sessionUpdate: 'usage_update', used: 22000, size: 1048576 });
      c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
    // Later turn: rules are not repeated
    (c, m) => { c.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }); },
  ];
  let turnIdx = 0;
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S', models: { currentModelId: 'gemini-4-neon-low', availableModels: [{ modelId: 'gemini-4-neon-low' }] } } });
    if (m.method === 'session/prompt') {
      prompts.push(m.params.prompt.map((p) => p.text ?? '').join(''));
      handlers[turnIdx++](child, m);
    }
  });
  const runner = trackRunner(new Runner({ dir: tmp(), adapters: { 'antigravity-cli': fakeAdapter(spawnImpl, 'antigravity-cli') } }));
  const id = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-neon-low', cwd: '.', prompt: 'first', systemPrompt: RULES });
  await settle();
  runner.send(id, '/compact');
  await settle();
  const nErr = runner.timeline(id).length;
  runner.send(id, 'post-compact error');
  await settle();
  const errEvents = runner.timeline(id).slice(nErr);
  assert.deepEqual(errEvents.filter((e) => e.type === 'usage'), [], 'stale 200k must be held back and dropped on error');
  assert.ok(errEvents.some((e) => e.type === 'error' && /transient post-compact error/.test(e.message)));
  assert.equal(runner.status(id).usage.contextTokens, 5000);
  assert.equal(runner.status(id).usage.compacted, true);

  const nRetry = runner.timeline(id).length;
  runner.send(id, 'post-compact retry');
  await settle();
  assert.deepEqual(
    runner.timeline(id).slice(nRetry).filter((e) => e.type === 'usage').map((e) => [e.contextTokens, !!e.estimated, !!e.compacted]),
    [[22000, false, false]],
  );
  assert.equal(runner.status(id).usage.compacted, undefined);

  runner.send(id, 'later turn');
  await settle();
  assert.deepEqual(prompts, [
    `${RULES}\n\nfirst`,
    '/compact',
    `${RULES}\n\npost-compact error`,
    `${RULES}\n\npost-compact retry`,
    'later turn',
  ]);
});

test('idea-3850 agy: resume fallback to a new session clears postCompact so first usage_update is emitted', async () => {
  const RULES = 'TEAM_RULES_FALLBACK';
  const PRIMER = 'HISTORY_PRIMER';
  const events = [];
  const prompts = [];
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-fresh', models: { currentModelId: 'gemini-4-neon-low', availableModels: [{ modelId: 'gemini-4-neon-low' }] } } });
    if (m.method === 'session/prompt') {
      prompts.push(m.params.prompt.map((p) => p.text ?? '').join(''));
      upd(child, { sessionUpdate: 'usage_update', used: 90000, size: 1048576 });
      upd(child, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
      child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    }
  });
  const adapter = acpAdapter(spawnImpl, 'antigravity-cli');
  const handle = adapter.start({
    id: 'rn-fallback-postcompact',
    cwd: '.',
    model: 'gemini-4-neon-low',
    resume: 'S-old',
    afterCompact: true,
    history: async () => PRIMER,
    systemPrompt: RULES,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit() {},
  });
  await handle.ready;
  handle.send('go');
  await settle();
  handle.kill();

  assert.equal(prompts[0], `${RULES}\n\n${PRIMER}\n\ngo`);
  assert.deepEqual(
    events.filter((e) => e.type === 'usage').map((e) => e.contextTokens),
    [90000],
    'new session has no stale pre-compaction count, so its first usage_update must be emitted',
  );
  assert.ok(events.some((e) => e.type === 'resume_fallback'));
});

// --- usa-71: dated pricing tiers + gemini-4-carbon ---
test('usa-71: gemini-4-carbon dated tiers before and after 2026-12-01, variant/prefix resolution, flat entries unchanged', () => {
  const before = Date.parse('2026-11-30T23:59:59.999Z');
  const onBoundary = Date.parse('2026-12-01T00:00:00.000Z');
  const after = Date.parse('2026-12-15T12:00:00.000Z');

  // Intro price through 2026-11-30
  assert.deepEqual(priceFor('gemini-4-carbon', before), { input: 2, output: 10, cachedRead: 0.1 });
  // GA price from 2026-12-01T00:00Z
  assert.deepEqual(priceFor('gemini-4-carbon', onBoundary), { input: 4, output: 20, cachedRead: 0.2 });
  assert.deepEqual(priceFor('gemini-4-carbon', after), { input: 4, output: 20, cachedRead: 0.2 });

  // Variant suffix and provider prefix still resolve for dated entries
  assert.equal(priceFor('gemini-4-carbon-high', before).input, 2);
  assert.equal(priceFor('google/gemini-4-carbon-medium', before).output, 10);
  assert.equal(priceFor('google/gemini-4-carbon-high', onBoundary).input, 4);
  assert.equal(priceFor('antigravity/gemini-4-carbon-low', after).cachedRead, 0.2);

  // estimateCostUsd uses the active tier
  const tokens = { inputTokens: 1_500_000, cachedReadTokens: 500_000, outputTokens: 200_000 }; // 1M fresh, 0.5M cache read, 0.2M output
  assert.ok(Math.abs(estimateCostUsd('gemini-4-carbon-medium', tokens, before) - (2 + 0.05 + 2)) < 1e-9);
  assert.ok(Math.abs(estimateCostUsd('google/gemini-4-carbon-high', tokens, onBoundary) - (4 + 0.1 + 4)) < 1e-9);

  // Flat entries remain unchanged across dates
  assert.deepEqual(priceFor('gemini-4-neon', before), { input: 3, output: 15, cachedRead: 0.15 });
  assert.deepEqual(priceFor('gemini-4-neon', after), { input: 3, output: 15, cachedRead: 0.15 });
  assert.deepEqual(priceFor('deepseek/deepseek-v4-pro', after), { input: 0.55, output: 2.2, cachedRead: 0.055 });
  assert.equal(priceFor('unknown-model', after), null);
});

// --- usa-72: malformed tier from validation + fresh copy without from ---
test('usa-72: validateModelPrices accepts current table and drops malformed from; pickTier returns fresh copy with only present keys', () => {
  assert.doesNotThrow(() => validateModelPrices(MODEL_PRICES));
  assert.doesNotThrow(() => validateModelPrices());

  // Malformed entry -> reported via console.error naming key + bad value, that model unpriced, other models still priced, does not throw
  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    MODEL_PRICES['test-malformed-model'] = [{ from: 'not-a-date', input: 1, output: 2, cachedRead: 0.1 }];
    const badKeys = validateModelPrices(MODEL_PRICES);
    assert.deepEqual(badKeys, ['test-malformed-model']);
    assert.ok(
      errors.some((msg) => msg.includes('test-malformed-model') && msg.includes('not-a-date')),
      'console.error called naming model key and bad value'
    );
    // Malformed model is dropped and unpriced (priceFor returns null)
    assert.equal(priceFor('test-malformed-model'), null);
    // Other models still priced
    assert.ok(priceFor('gemini-4-carbon'));

    // Also verify with custom table passed to validateModelPrices
    const customTable = {
      'good-model': { input: 1, output: 2 },
      'bad-model': [{ from: 'invalid-date', input: 3, output: 4 }],
    };
    const badCustom = validateModelPrices(customTable);
    assert.deepEqual(badCustom, ['bad-model']);
    assert.equal('bad-model' in customTable, false);
    assert.equal('good-model' in customTable, true);
    assert.ok(
      errors.some((msg) => msg.includes('bad-model') && msg.includes('invalid-date')),
      'console.error called for custom table bad entry'
    );
  } finally {
    console.error = origError;
    delete MODEL_PRICES['test-malformed-model'];
  }

  // Return copy is fresh (mutation does not affect table) and has no 'from' field
  const before = Date.parse('2026-11-30T23:59:59.999Z');
  const copy = priceFor('gemini-4-carbon', before);
  assert.equal('from' in copy, false);
  copy.input = 999;
  assert.equal(priceFor('gemini-4-carbon', before).input, 2);

  const onBoundary = Date.parse('2026-12-01T00:00:00.000Z');
  const gaCopy = priceFor('gemini-4-carbon', onBoundary);
  assert.equal('from' in gaCopy, false);

  // Low: returned copy only includes keys that are present (no cachedRead: undefined own key)
  const tierWithoutCachedRead = pickTier({ input: 1, output: 2 });
  assert.equal('cachedRead' in tierWithoutCachedRead, false);
  assert.equal('from' in tierWithoutCachedRead, false);
  assert.deepEqual(tierWithoutCachedRead, { input: 1, output: 2 });

  const tierWithUndefinedCachedRead = pickTier({ input: 1, output: 2, cachedRead: undefined });
  assert.equal('cachedRead' in tierWithUndefinedCachedRead, false);
  assert.deepEqual(tierWithUndefinedCachedRead, { input: 1, output: 2 });

  const tierWithPresentCachedRead = pickTier({ from: '2026-12-01T00:00:00Z', input: 4, output: 20, cachedRead: 0.2 });
  assert.equal('from' in tierWithPresentCachedRead, false);
  assert.equal('cachedRead' in tierWithPresentCachedRead, true);
  assert.deepEqual(tierWithPresentCachedRead, { input: 4, output: 20, cachedRead: 0.2 });
});

// B5 (idea-2232/2233): fake codex-acp end to end: spawn -> one turn -> usage recorded (tokens + gpt-5.x cost) -> exit.
test('fake codex-acp: spawn -> turn -> usage recorded -> exit', async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S', configOptions: [{ id: 'model', category: 'model', currentValue: 'gpt-5.4', options: [{ value: 'gpt-5.4' }] }] } });
    if (m.method === 'session/prompt') {
      child.push({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
      child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 400 } } });
    }
  });
  const runner = new Runner({ dir: tmp(), adapters: { codex: fakeAdapter(spawnImpl, 'codex') } });
  const id = runner.create({ provider: 'codex', model: 'gpt-5.4', cwd: '.', prompt: 'hi' });
  await tick(); await tick(); await tick();
  const tl = runner.timeline(id);
  const u = tl.find((e) => e.type === 'usage' && e.inputTokens);
  assert.deepEqual([u.inputTokens, u.outputTokens], [1400, 200]); // inputTokens = whole prompt (fresh + cache read)
  const done = tl.find((e) => e.type === 'turn_done');
  assert.equal(typeof done.costUsd, 'number', 'gpt-5.4 is priced');
  spawnImpl.last.emit('exit', 0, null);
  await tick();
  assert.equal(runner.timeline(id).at(-1).type, 'exit');
});

test('pricing: gpt-5.x ids price (exact, variant suffix, provider prefix); unknown gpt-4 does not', () => {
  for (const m of ['gpt-5', 'gpt-5.4', 'gpt-5.5-high', 'openai/gpt-5.4']) {
    const c = estimateCostUsd(m, { inputTokens: 1_000_000, outputTokens: 1_000_000 });
    assert.equal(typeof c, 'number', m);
    assert.ok(Math.abs(c - 11.25) < 1e-9, m);
  }
  assert.equal(estimateCostUsd('gpt-4o', { inputTokens: 1 }), null);
});

test('pricing: effort suffixes preserve the base model rate', () => {
  const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  for (const [base, variants] of [
    ['gpt-6.2-sol', [
      'gpt-6.2-sol/medium', 'openai/gpt-6.2-sol/low', 'gpt-6.2-sol[medium]',
      'openai/gpt-6.2-sol/ultra', 'openai/gpt-6.2-sol/persistent',
    ]],
    ['gpt-6.3-astra', [
      'gpt-6.3-astra/high', 'gpt-6.3-astra/xhigh', 'gpt-6.3-astra/max',
      'gpt-6.3-astra/ultra', 'gpt-6.3-astra[ultra]',
      'gpt-6.3-astra/persistent', 'gpt-6.3-astra[persistent]',
    ]],
    ['gemini-4-neon', ['gemini-4-neon/medium', 'openrouter/google/gemini-4-neon-thinking', 'gemini-4-neon-high']],
  ]) {
    const expected = estimateCostUsd(base, tokens);
    assert.ok(expected > 0, base);
    for (const id of variants) assert.equal(estimateCostUsd(id, tokens), expected, id);
  }
  assert.equal(estimateCostUsd('openai/unknown-model/medium', tokens), null);
});

for (const modeAccepted of [true, false]) {
  test(`Codex ACP prices a negotiated slash variant and reports the mode after ${modeAccepted ? 'successful' : 'failed'} set_mode`, async (t) => {
    const modelId = 'gpt-6.2-sol/medium';
    const modelOption = (currentValue) => ({ id: 'model', currentValue, options: [{ value: modelId }, { value: 'gpt-6.3-astra' }] });
    const spawnImpl = fakeSpawn((m, child) => {
      const reply = (result) => child.push({ jsonrpc: '2.0', id: m.id, result });
      if (m.method === 'initialize') reply({ protocolVersion: 1 });
      if (m.method === 'session/new') reply({
        sessionId: 'S', configOptions: [modelOption('gpt-6.3-astra')],
        modes: { currentModeId: 'agent', availableModes: [{ id: 'agent' }, { id: 'agent-full-access' }] },
      });
      if (m.method === 'session/set_config_option') reply({ configOptions: [modelOption(m.params.value)] });
      if (m.method === 'session/set_mode') {
        if (modeAccepted) reply({});
        else child.push({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'mode rejected' } });
      }
      if (m.method === 'session/prompt') reply({ stopReason: 'end_turn', usage: { inputTokens: 1_000_000, outputTokens: 100_000 } });
    });
    const events = new EventEmitter();
    const sessionEvent = once(events, 'session');
    const session = fakeAdapter(spawnImpl, 'codex').start({
      cwd: '.', model: 'gpt-6.2-sol', meta: { acpMode: 'agent-full-access' },
      emit: (type, data) => events.emit(type === 'error' ? 'adapter_error' : type, data), onExit() {},
    });
    t.after(() => session.kill());
    await session.ready;
    const [info] = await sessionEvent;
    assert.equal(info.model, modelId);
    assert.equal(info.mode, modeAccepted ? 'agent-full-access' : 'agent');
    assert.deepEqual(spawnImpl.last.written.find((m) => m.method === 'session/set_mode')?.params, { sessionId: 'S', modeId: 'agent-full-access' });

    const turnDone = once(events, 'turn_done');
    session.send('hi');
    const [done] = await turnDone;
    assert.deepEqual(done, { stopReason: 'end_turn', costUsd: 3, costEstimated: true });
  });
}

// B5 r1 M1: launcher uses the codex-acp bin when it resolves, else npx -y <pkg>.
test('codexAcpLaunch: bin on PATH wins, else npx -y package', () => {
  const bin = codexAcpLaunch({ resolveImpl: (c) => { if (c !== 'codex-acp') throw new Error('no'); return { file: '/bin/codex-acp', args: [] }; } });
  assert.equal(bin.via, 'bin'); assert.equal(bin.resolved.file, '/bin/codex-acp');
  const npx = codexAcpLaunch({ resolveImpl: () => { throw new Error('no'); } });
  assert.equal(npx.via, 'npx'); assert.deepEqual(npx.args, ['-y', '@agentclientprotocol/codex-acp']);
});

// codex-acp-live-fix r2: fallback scope, bracket ids, stderr redaction.
async function cfgModelRun(provider, wantModel, options, cur = 'cur') {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S', configOptions: [{ id: 'model', category: 'model', currentValue: cur, options: options.map((value) => ({ value })) }] } });
    if (m.method === 'session/set_config_option') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
  });
  const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
  const id = runner.create({ provider, model: wantModel, cwd: '.' });
  await tick(); await tick(); await tick();
  const set = spawnImpl.last.written.find((m) => m.method === 'session/set_config_option');
  return { set: set?.params?.value, tl: runner.timeline(id) };
}
test('codex without a requested model keeps the session default even when the old UI default is offered', async () => {
  const r = await cfgModelRun('codex', undefined, ['gpt-5.4', 'gpt-6.2-sol'], 'gpt-6.2-sol');
  assert.equal(r.set, undefined);
  assert.equal(r.tl.find((e) => e.type === 'session').model, 'gpt-6.2-sol');
});
test('an explicit model missing from the catalog cannot fall back to its current model', async () => {
  const r = await cfgModelRun(Object.keys(ACP_PROVIDERS).find(provider => ACP_PROVIDERS[provider].allowsUnlistedModel), 'missing', ['cur', 'other']);
  assert.equal(r.set, undefined);
  assert.ok(r.tl.some(e => e.type === 'error' && e.message.includes('does not offer "missing"')));
  assert.ok(!r.tl.some(e => e.type === 'session'));
});
test('codex cannot substitute a trial for an unavailable automatic Sol rung', async () => {
  const r = await cfgModelRun('codex', 'gpt-6.2-sol', ['gpt-6.3-astra'], 'gpt-6.3-astra');
  assert.equal(r.set, undefined);
  assert.ok(r.tl.some(e => e.type === 'stderr' && e.line.includes('gpt-6.2-sol')));
  assert.ok(!r.tl.some(e => e.type === 'session'));
});
test('config-option agent with an empty list trusts the profile; a non-codex provider with a list that misses hits the model-unavailable guard', async () => {
  assert.equal((await cfgModelRun('codex', 'gpt-5.6-sol', [])).set, 'gpt-5.6-sol');
  assert.equal((await cfgModelRun('opencode', 'gpt-5.6-sol', [])).set, 'gpt-5.6-sol');
  const r = await cfgModelRun('opencode', 'gpt-5.6-sol', ['a', 'b']);
  assert.equal(r.set, undefined);
  assert.ok(!r.tl.some((e) => e.type === 'stderr' && /catalog/.test(e.line)));
  assert.ok(r.tl.some((e) => e.type === 'stderr' && /^model unavailable: opencode does not offer "gpt-5\.6-sol" \(advertised 2: a, b\)$/.test(e.line)));
});

// flash-gone guard: a session that advertises models and lacks the profile's never falls back silently; it fails the start as an
// upstream-style exit (upstream:true) so the server's existing provider failover (cap + respawn) routes past it.
async function modelsRun(provider, wantModel, ids, current = ids[0]) {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S', models: { currentModelId: current, availableModels: ids.map((modelId) => ({ modelId })) } } });
    if (m.method === 'session/set_model') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
  });
  const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
  const id = runner.create({ provider, model: wantModel, cwd: '.' });
  await tick(); await tick(); await tick();
  const set = spawnImpl.last.written.find((m) => m.method === 'session/set_model');
  return { set: set?.params?.modelId, tl: runner.timeline(id), killed: false };
}
const AGY_IDS = ['gemini-4-neon-high', 'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'claude-opus-5-5-high'];
test('model guard: agy lists no gemini-3.8-flash -> log names provider/requested/advertised, error + upstream exit, no set_model', async () => {
  const r = await modelsRun('antigravity-cli', 'gemini-3.8-flash', AGY_IDS);
  assert.equal(r.set, undefined);
  const line = r.tl.find((e) => e.type === 'stderr' && /^model unavailable:/.test(e.line))?.line;
  assert.equal(line, modelUnavailableMessage('antigravity-cli', 'gemini-3.8-flash', AGY_IDS));
  assert.match(line, /antigravity-cli does not offer "gemini-3\.8-flash" \(advertised 4: gemini-4-neon-high, gemini-4-carbon-low,/);
  assert.ok(r.tl.some((e) => e.type === 'error' && /^model unavailable:/.test(e.message)));
  assert.ok(!r.tl.some((e) => e.type === 'stderr' && /using its default|using gemini-4-neon-high/.test(e.line)), 'no silent fallback to the default');
  const exit = r.tl.find((e) => e.type === 'exit');
  assert.ok(exit, 'the session start failure ends the process');
  assert.equal(exit.modelUnavailable, true, 'failover-able: the backend respawns this spawn on upstream_exit');
  assert.equal(exit.upstream, undefined, 'but it is not an upstream failure: no provider cap');
  assert.match(exit.error, /after: model unavailable: antigravity-cli does not offer "gemini-3\.8-flash"/);
  assert.equal(providerFaultOf(exit), null, 'no provider fault -> capProviderOnUpstreamExit caps nothing');
});
test('model guard: a hit is unchanged (exact id, bare family -> -medium variant, already current)', async () => {
  const exact = await modelsRun('antigravity-cli', 'gemini-4-carbon-low', AGY_IDS);
  assert.equal(exact.set, 'gemini-4-carbon-low');
  assert.ok(!exact.tl.some((e) => e.type === 'error' || e.type === 'exit' || (e.type === 'stderr' && /model unavailable/.test(e.line))));
  assert.equal(exact.tl.find((e) => e.type === 'session').model, 'gemini-4-carbon-low');
  assert.equal((await modelsRun('antigravity-cli', 'gemini-4-carbon', AGY_IDS)).set, 'gemini-4-carbon-medium');
  const cur = await modelsRun('antigravity-cli', 'gemini-4-neon-high', AGY_IDS);
  assert.equal(cur.set, undefined);
  assert.ok(!cur.tl.some((e) => e.type === 'error'));
});
test('model guard: an empty advertised list with a selector still applies the requested model', async () => {
  const provider = Object.keys(ACP_PROVIDERS)[0];
  const r = await modelsRun(provider, 'requested', [], 'default');
  assert.equal(r.set, 'requested');
  assert.ok(!r.tl.some((e) => e.type === 'error' || e.type === 'exit' || (e.type === 'stderr' && /model unavailable/.test(e.line))));
});
test('redactStderr / rpcErrorText: token-like strings never reach the error text', () => {
  const lines = ['Authorization: Bearer abc.def-123', 'OPENAI_API_KEY=sk-live1234567890abcd', 'tok eyJhbGciOiJIUzI1.eyJzdWIiOiIx.sig_nat', 'blob ' + 'A'.repeat(48), 'plain failure']; // gitleaks:allow fake tokens: redaction test input
  const t = rpcErrorText({ message: 'Internal error' }, lines);
  for (const bad of ['abc.def-123', 'sk-live', 'eyJhbGci', 'AAAAAAAAAAAA']) assert.ok(!t.includes(bad), bad);
  assert.match(t, /plain failure/);
});
test('redactStderr: short quoted JSON tokens go; ordinary "api_key: <word>" error text keeps its word', () => {
  assert.equal(redactStderr('{"access_token":"abc123"}'), '{access_token=[redacted]}');
  assert.equal(redactStderr('body {"api_key": "short", "n": 1}'), 'body {api_key=[redacted], "n": 1}');
  assert.equal(redactStderr("{'refresh_token': 'x1'}"), '{refresh_token=[redacted]}');
  assert.equal(redactStderr('invalid api_key: missing'), 'invalid api_key: missing');
  assert.equal(redactStderr('401 api_key: required for this model'), '401 api_key: required for this model');
  assert.equal(redactStderr('API_KEY=short'), 'API_KEY=[redacted]');
  assert.equal(redactStderr('api_key: sk-live1234567890abcd'), 'api_key=[redacted]'); // gitleaks:allow fake token: redaction test input
  assert.equal(redactStderr('password: hunter2'), 'password=[redacted]');
  // r2: pure-number values of count/limit fields are not secrets; secret-ish names keep theirs
  assert.equal(redactStderr('max_tokens: 4096'), 'max_tokens: 4096');
  assert.equal(redactStderr('input_tokens=120 max_tokens=4096'), 'input_tokens=120 max_tokens=4096');
  assert.equal(redactStderr('password: 123456'), 'password=[redacted]');
  assert.equal(redactStderr('API_KEY=12345678'), 'API_KEY=[redacted]');
  assert.equal(redactStderr('{"secret":"1234"}'), '{secret=[redacted]}');
  assert.equal(redactStderr('token=abc123'), 'token=[redacted]');
});
test('stderr tail reaches the agent error event on an RPC error without data', async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S' } });
    if (m.method === 'session/prompt') { child.stderr.write('ERROR 400 model_not_found token=sk-secret123456789\n'); setTimeout(() => child.push({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'Internal error' } }), 20); } // gitleaks:allow fake token: redaction test input
  });
  const runner = new Runner({ dir: tmp(), adapters: { codex: fakeAdapter(spawnImpl, 'codex') } });
  const id = runner.create({ provider: 'codex', cwd: '.' });
  await tick(); await tick();
  runner.send(id, 'hi');
  await new Promise((r) => setTimeout(r, 150));
  const err = runner.timeline(id).find((e) => e.type === 'error');
  assert.match(err.message, /Internal error: stderr: .*model_not_found/);
  assert.ok(!err.message.includes('sk-secret'));
});

test('Codex RPC turn failure ends before an already queued prompt completes', async () => {
  let firstPrompt;
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S' } });
    if (m.method === 'session/prompt') {
      if (firstPrompt === undefined) firstPrompt = m.id;
      else child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    }
  });
  const runner = new Runner({ dir: tmp(), adapters: { codex: fakeAdapter(spawnImpl, 'codex') } });
  try {
    const id = runner.create({ provider: 'codex', cwd: '.', prompt: 'First prompt' });
    await tick();
    assert.ok(firstPrompt);
    runner.send(id, 'Follow-up');
    await tick();
    spawnImpl.last.push({ jsonrpc: '2.0', id: firstPrompt, error: {
      code: -32603, message: 'Internal error', data: { message: 'Codex turn failed.' },
    } });
    await tick();
    const state = { status: 'initializing', errored: false };
    const outcomes = runner.timeline(id).map(e => reduceTurn(state, e))
      .filter(e => e?.kind === 'turn_ended').map(e => e.outcome);
    assert.deepEqual(outcomes, [
      { kind: 'failed', error: { message: 'Internal error: Codex turn failed.' } },
      { kind: 'completed' },
    ]);
  } finally {
    runner.shutdown();
  }
});

// astra-a0: codex receives the spawn's effort via codex-acp's reasoning_effort (thought_level) configOption, set after the model.
const effortSpawn = (efforts, current = 'medium') => fakeSpawn((m, child) => {
  if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: { agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  if (m.method === 'session/new' || m.method === 'session/resume') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S', configOptions: [{ id: 'model', category: 'model', currentValue: 'gpt-6.2-sol', options: [{ value: 'gpt-6.2-sol' }, { value: 'gpt-6.3-astra' }] }] } });
  if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  if (m.method === 'session/set_config_option') {
    const configOptions = [{ id: 'model', category: 'model', currentValue: 'gpt-6.3-astra', options: [{ value: 'gpt-6.2-sol' }, { value: 'gpt-6.3-astra' }] },
      { id: 'reasoning_effort', category: 'thought_level', currentValue: m.params.configId === 'reasoning_effort' ? m.params.value : current, options: efforts.map((value) => ({ value })) }];
    child.push({ jsonrpc: '2.0', id: m.id, result: { configOptions } });
  }
});
const effortRun = async (efforts, thinkingOptionId, current) => {
  const spawnImpl = effortSpawn(efforts, current);
  const runner = new Runner({ dir: tmp(), adapters: { codex: fakeAdapter(spawnImpl, 'codex') } });
  const id = runner.create({ provider: 'codex', model: 'gpt-6.3-astra', meta: { thinkingOptionId }, cwd: '.' });
  await tick(); await tick(); await tick(); await tick();
  return { sets: spawnImpl.last.written.filter((m) => m.method === 'session/set_config_option').map((m) => m.params), tl: runner.timeline(id), record: runner.status(id) };
};

test('codex effort: gpt-6.3-astra + medium sets model then reasoning_effort=medium when the session is not at medium', async () => {
  const { sets, record, tl } = await effortRun(['low', 'medium', 'high', 'max'], 'medium', 'high');
  const { toAgent } = await import('../server/backend/runner-backend.mjs');
  assert.deepEqual(tl.find((e) => e.type === 'session').efforts, ['low', 'medium', 'high', 'max']);
  assert.deepEqual(toAgent(record).thinkingOptions, ['low', 'medium', 'high', 'max'].map((id) => ({ id, label: id })));
  assert.deepEqual(sets, [{ sessionId: 'S', configId: 'model', value: 'gpt-6.3-astra' }, { sessionId: 'S', configId: 'reasoning_effort', value: 'medium' }]);
});

test('Codex applies a picker effort live and retains it across a process restart', async (t) => {
  const spawnImpl = effortSpawn(['low', 'medium', 'high']);
  const adapter = createAcpAdapter({ spawnImpl, provider: 'codex', mcp: false, resolved: { file: '/bin/fake', args: [] } });
  const runner = new Runner({ dir: tmp(), adapters: { codex: adapter }, parkGraceMs: 60_000 });
  const id = runner.create({ provider: 'codex', model: 'gpt-6.3-astra', cwd: '.', prompt: 'first' });
  t.after(() => runner.kill(id));
  for (let i = 0; i < 10 && runner.status(id).status !== 'idle'; i++) await tick();
  assert.equal(runner.status(id).status, 'idle');

  const firstChild = spawnImpl.last;
  assert.deepEqual(runner.setConfig(id, { thinkingOptionId: 'high', source: 'ui-picker' }), { appliesFrom: 'next-turn', busy: false });
  for (let i = 0; i < 10 && runner.status(id).meta.thinkingOptionId !== 'high'; i++) await tick();
  assert.equal(runner.status(id).meta.thinkingOptionId, 'high');
  assert.deepEqual(firstChild.written.at(-1).params, { sessionId: 'S', configId: 'reasoning_effort', value: 'high' });

  runner.park(id);
  runner.send(id, 'next');
  for (let i = 0; i < 10 && runner.status(id).status !== 'idle'; i++) await tick();
  assert.equal(runner.status(id).status, 'idle');
  assert.notEqual(spawnImpl.last, firstChild);
  const calls = spawnImpl.last.written;
  assert.equal(calls.at(-1).method, 'session/prompt');
  assert.deepEqual(calls.at(-2).params, { sessionId: 'S', configId: 'reasoning_effort', value: 'high' });
  assert.equal(runner.status(id).meta.thinkingOptionId, 'high');
});

test('codex effort: already at the asked level -> no extra call; max reachable; unsupported level named, not swapped; no effort -> untouched', async () => {
  assert.equal((await effortRun(['low', 'medium'], 'medium', 'medium')).sets.length, 1);
  assert.equal((await effortRun(['low', 'medium', 'max'], 'max', 'medium')).sets[1].value, 'max');
  const bad = await effortRun(['low', 'medium'], 'max', 'medium');
  assert.equal(bad.sets.length, 1);
  assert.ok(bad.tl.some((e) => e.type === 'stderr' && /effort "max" not offered/.test(e.line)));
  assert.equal((await effortRun(['low', 'medium'], undefined, 'high')).sets.length, 1);
});

// astra-a0 H1: the real codex-acp 2.14.1 newSession shape: `models` with one bracketed id per effort AND configOptions (model, reasoning_effort).
// Models present => the set_model path; the effort rides in the bracketed id.
const realCodexRun = async ({ model = 'gpt-6.3-astra', thinkingOptionId, levels = ['low', 'medium', 'high', 'max'], provider = 'codex' }) => {
  const ids = levels.map((l) => `${model}[${l}]`);
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S',
      models: { currentModelId: 'gpt-6.2-sol[medium]', availableModels: [{ modelId: 'gpt-6.2-sol[medium]' }, ...ids.map((modelId) => ({ modelId }))] },
      configOptions: [{ id: 'model', category: 'model', currentValue: 'gpt-6.2-sol', options: [{ value: 'gpt-6.2-sol' }, { value: model }] },
        { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: levels.map((value) => ({ value })) }] } });
    if (m.method === 'session/set_model' || m.method === 'session/set_config_option') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
  });
  const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
  const id = runner.create({ provider, model, meta: { thinkingOptionId }, cwd: '.' });
  await tick(); await tick(); await tick(); await tick();
  const w = spawnImpl.last.written;
  return { models: w.filter((m) => m.method === 'session/set_model').map((m) => m.params.modelId), cfg: w.filter((m) => m.method === 'session/set_config_option'), tl: runner.timeline(id) };
};

test('codex real shape (models + configOptions): effort max -> set_model gpt-6.3-astra[max]; medium -> [medium]; no effort -> [medium]', async () => {
  assert.deepEqual((await realCodexRun({ thinkingOptionId: 'max' })).models, ['gpt-6.3-astra[max]']);
  assert.deepEqual((await realCodexRun({ thinkingOptionId: 'medium' })).models, ['gpt-6.3-astra[medium]']);
  const none = await realCodexRun({});
  assert.deepEqual(none.models, ['gpt-6.3-astra[medium]']);
  assert.equal(none.cfg.length, 0);
});

test('codex real shape: a level the model does not list is named on stderr and falls back to medium', async () => {
  const r = await realCodexRun({ thinkingOptionId: 'max', levels: ['low', 'medium', 'high'] });
  assert.deepEqual(r.models, ['gpt-6.3-astra[medium]']);
  assert.ok(r.tl.some((e) => e.type === 'stderr' && /effort "max" not offered for gpt-6.3-astra \(low, medium, high\); using gpt-6.3-astra\[medium\]/.test(e.line)));
});

test('pickModel: an advertised dash variant follows the effort (medium-all H1, idea-2995); a missing one is null, not another effort; slash ids ignore it', () => {
  const gem = [{ modelId: 'gemini-4-neon-low' }, { modelId: 'gemini-4-neon-medium' }, { modelId: 'gemini-4-neon-high' }];
  // medium-all r2 H1: never launch another effort's variant.
  assert.equal(pickModel('gemini-4-neon', gem, 'max'), null);
  assert.equal(pickModel('gemini-4-neon', gem, 'low'), 'gemini-4-neon-low');
  assert.equal(pickModel('gemini-4-neon', gem, 'high'), 'gemini-4-neon-high');
  assert.equal(pickModel('gemini-4-neon', gem), 'gemini-4-neon-medium');
  assert.equal(pickModel('deepseek/flash', [{ modelId: 'deepseek/flash' }], 'high'), 'deepseek/flash');
  assert.equal(pickModel('m', [{ modelId: 'm[low]' }, { modelId: 'm[medium]' }, { modelId: 'm[max]' }], 'max'), 'm[max]');
});

// medium-all r2 H1: a fake ACP agent advertising one effort variant. The routed effort must launch its own variant or
// fail with a model-unavailable message naming the catalog, never set_model another effort.
const oneVariantRun = async (model, thinkingOptionId, advertised) => {
  const provider = 'antigravity-cli';
  const spawnImpl = fakeSpawn((m, child) => {
    const reply = result => child.push({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') reply({ protocolVersion: 1 });
    if (m.method === 'session/new') reply({ sessionId: 'S', models: { currentModelId: 'gemini-helium-medium', availableModels: advertised.map(modelId => ({ modelId })) } });
    if (m.method === 'session/set_model') reply({});
    if (m.method === 'session/prompt') reply({ stopReason: 'end_turn' });
  });
  const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
  const id = runner.create({ provider, model, meta: { thinkingOptionId }, cwd: '.' });
  await tick(); await tick(); await tick(); await tick();
  return { sets: spawnImpl.last.written.filter(m => m.method === 'session/set_model').map(m => m.params.modelId), tl: runner.timeline(id) };
};

test('ACP one variant: a Tier A writer routed medium never launches claude-opus-5-5-high when only High is advertised', async () => {
  const r = await oneVariantRun('claude-opus-5-5-high', 'medium', ['claude-opus-5-5-high']);
  assert.deepEqual(r.sets, []);
  assert.ok(r.tl.some(e => e.type === 'stderr' && /model unavailable: .*"claude-opus-5-5-high" at effort "medium"/.test(e.line)), JSON.stringify(r.tl.filter(e => e.type === 'stderr')));
  // The advertised sibling for the routed effort still launches.
  assert.deepEqual((await oneVariantRun('claude-opus-5-5-high', 'medium', ['claude-opus-5-5-high', 'claude-opus-5-5-medium'])).sets, ['claude-opus-5-5-medium']);
});

test('ACP one variant: a Tier A Review routed high never launches gemini-4-neon-medium when only Medium is advertised', async () => {
  const r = await oneVariantRun('gemini-4-neon', 'high', ['gemini-4-neon-medium']);
  assert.deepEqual(r.sets, []);
  assert.ok(r.tl.some(e => e.type === 'stderr' && /"gemini-4-neon" at effort "high"/.test(e.line)));
  assert.deepEqual((await oneVariantRun('gemini-4-neon', 'high', ['gemini-4-neon-medium', 'gemini-4-neon-high'])).sets, ['gemini-4-neon-high']);
});

test('Antigravity resumes a stored retired Flash model on Hydrogen Low', async () => {
  const provider = 'antigravity-cli';
  const spawnImpl = fakeSpawn((m, child) => {
    const reply = result => child.push({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    if (m.method === 'session/load') reply({
      models: { currentModelId: 'gemini-4-neon-medium', availableModels: [{ modelId: GEMINI_CHEAP_MODEL }] },
    });
    if (m.method === 'session/set_model') reply({});
    if (m.method === 'session/prompt') reply({ stopReason: 'end_turn' });
  });
  const runner = new Runner({ dir: tmp(), adapters: { [provider]: fakeAdapter(spawnImpl, provider) } });
  const id = 'rn-retired-flash';
  runner.store.append(id, 'created', { provider, model: 'gemini-3.8-flash-medium', cwd: '.', meta: {} });
  runner.store.append(id, 'parked', { sessionId: 'stored-session' });
  runner.send(id, 'continue');
  await tick();
  const calls = spawnImpl.last.written;
  assert.equal(calls.find(m => m.method === 'session/load')?.params.sessionId, 'stored-session');
  assert.equal(calls.find(m => m.method === 'session/set_model')?.params.modelId, GEMINI_CHEAP_MODEL);
  assert.equal(runner.timeline(id).find(e => e.type === 'session')?.model, GEMINI_CHEAP_MODEL);
  assert.ok(calls.some(m => m.method === 'session/prompt'));
});

test('ACP model unavailable on a clean CLI exit remains a spawn failure without a provider fault', async () => {
  const provider = 'antigravity-cli';
  const message = modelUnavailableMessage(provider, 'not-offered', ['gemini-4-neon-medium']);
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method !== 'initialize') return;
    queueMicrotask(() => {
      child.stderr.write(`${message}\n`);
      child.emit('exit', 0, null);
    });
  });
  const adapter = fakeAdapter(spawnImpl, provider);
  const exit = new Promise(resolve => {
    adapter.start({ cwd: '.', model: 'not-offered', emit() {}, onExit: resolve });
  });
  const info = await exit;
  assert.equal(info.code, 0);
  assert.equal(info.modelUnavailable, true);
  assert.match(info.error, /model unavailable/);
  assert.equal(providerFaultOf({ type: 'exit', error: info.error, upstream: true }), null);
});

for (const source of ['reported', 'estimated']) {
  test('metered ACP cancels mid-turn once at remaining allowance using ' + source + ' cost', { timeout: 10000 }, async t => {
    let prompts = 0;
    const ready = Promise.withResolvers();
    const runner = meteredRunner(t, (reply, child) => {
      if (++prompts === 1) {
        upd(child, { sessionUpdate: 'usage_update', cost: { amount: 0.75 } });
        reply({ stopReason: 'end_turn' });
      } else ready.resolve({ child, reply });
    });
    const id = runner.create({ provider: 'opencode', model: 'xai/grok-4.7', cwd: '.', prompt: 'first' });
    runner.send(id, 'second');
    runner.send(id, 'queued');
    const { child, reply } = await ready.promise;
    const cancels = () => child.written.filter(m => m.method === 'session/cancel').length;
    const update = amount => upd(child, { sessionUpdate: 'usage_update',
      ...(source === 'reported' ? { cost: { amount, currency: 'USD' } } : { used: 70000 }) });
    update(0.9);
    assert.equal(cancels(), 0);
    update(1.01);
    update(1.02);
    assert.equal(cancels(), 1);
    reply({ stopReason: 'cancelled' });
    await assert.rejects(checkPoolBudget('opencode-xai', runner.budgetHome), { reason: 'xai-spend-unknown' });
    assert.equal(prompts, 2);
    const events = runner.timeline(id);
    assert.equal(events.filter(e => e.type === 'meter_interrupted').length, 1);
    assert.equal(events.filter(e => e.type === 'turn_done').length, 1);
    assert.ok(events.some(e => e.type === 'error' && e.reason === 'xai-budget-exhausted'));
  });
}

// idea-3024 H1: attested Tier A Codex Review fails closed on unverified reasoning_effort, and starts cleanly when confirmed.
const codexTierARun = async ({ model = 'gpt-6.2-sol', thinkingOptionId = 'high', attestedEffort = 'high', handler }) => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'session/set_mode') {
      assert.equal(m.params.modeId, 'read-only');
      child.push({ jsonrpc: '2.0', id: m.id, result: { currentModeId: 'read-only' } });
    } else {
      handler(m, child);
    }
  });
  const runner = new Runner({ dir: tmp(), adapters: { codex: fakeAdapter(spawnImpl, 'codex') } });
  const id = runner.create({
    provider: 'codex',
    model,
    prompt: 'review this diff',
    cwd: '.',
    meta: {
      role: 'worker',
      profile: 'Review',
      thinkingOptionId,
      labels: {
        'vs.attested-model': model,
        ...(attestedEffort ? { 'vs.attested-effort': attestedEffort } : {}),
        'vs.attested-tier-a': 'pass',
      },
    },
  });
  await tick(); await tick(); await tick(); await tick(); await tick();
  const w = spawnImpl.last.written;
  return {
    written: w,
    prompts: w.filter((m) => m.method === 'session/prompt'),
    sets: w.filter((m) => m.method === 'session/set_config_option').map((m) => m.params),
    tl: runner.timeline(id),
    runner,
  };
};

test('idea-3024 H1: normal codex Tier A Review (gpt-6.2-sol) starts when reasoning_effort is offered and confirmed', async () => {
  const modelOpt = { id: 'model', category: 'model', currentValue: 'gpt-6.2-sol', options: [{ value: 'gpt-6.2-sol' }, { value: 'gpt-6.3-astra' }] };
  const r = await codexTierARun({
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            sessionId: 'S-sol',
            configOptions: [
              modelOpt,
              { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: ['low', 'medium', 'high'].map((value) => ({ value })) },
            ],
          },
        });
      }
      if (m.method === 'session/set_config_option') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            configOptions: [
              modelOpt,
              { id: 'reasoning_effort', category: 'thought_level', currentValue: m.params.value, options: ['low', 'medium', 'high'].map((value) => ({ value })) },
            ],
          },
        });
      }
      if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  });
  assert.deepEqual(r.sets, [{ sessionId: 'S-sol', configId: 'reasoning_effort', value: 'high' }]);
  assert.equal(r.prompts.length, 1, 'prompt delivered after effort confirmed');
  const sess = r.tl.find((e) => e.type === 'session');
  assert.equal(sess?.model, 'gpt-6.2-sol');
  assert.equal(sess?.effort, 'high');
  assert.ok(!r.tl.some((e) => e.type === 'error'));
  r.runner.shutdown();
});

test('idea-3024 H1: codex Tier A Review already at requested effort or using bracketed model id starts cleanly', async () => {
  const modelOpt = { id: 'model', category: 'model', currentValue: 'gpt-6.2-sol', options: [{ value: 'gpt-6.2-sol' }] };
  const already = await codexTierARun({
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            sessionId: 'S-already',
            configOptions: [
              modelOpt,
              { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: ['low', 'medium', 'high'].map((value) => ({ value })) },
            ],
          },
        });
      }
      if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  });
  assert.equal(already.sets.length, 0);
  assert.equal(already.prompts.length, 1);
  assert.equal(already.tl.find((e) => e.type === 'session')?.effort, 'high');
  assert.ok(!already.tl.some((e) => e.type === 'error'));
  already.runner.shutdown();

  // Real codex-acp 2.14.1 shape: models with bracketed ids + configOptions.
  const bracketed = await codexTierARun({
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            sessionId: 'S-brk',
            models: {
              currentModelId: 'gpt-6.2-sol[medium]',
              availableModels: ['low', 'medium', 'high'].map((l) => ({ modelId: `gpt-6.2-sol[${l}]` })),
            },
            configOptions: [
              modelOpt,
              { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: ['low', 'medium', 'high'].map((value) => ({ value })) },
            ],
          },
        });
      }
      if (m.method === 'session/set_model') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    },
  });
  assert.equal(bracketed.prompts.length, 1);
  assert.equal(bracketed.tl.find((e) => e.type === 'session')?.model, 'gpt-6.2-sol[high]');
  assert.ok(!bracketed.tl.some((e) => e.type === 'error'));
  bracketed.runner.shutdown();
});

test('idea-3024 H1: attested codex Tier A Review fails closed before any prompt when reasoning_effort is absent, unoffered, rejected, or unconfirmed', async () => {
  const modelOpt = { id: 'model', category: 'model', currentValue: 'gpt-6.2-sol', options: [{ value: 'gpt-6.2-sol' }] };

  // 1. reasoning_effort option absent
  const absent = await codexTierARun({
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-1', configOptions: [modelOpt] } });
    },
  });
  assert.equal(absent.prompts.length, 0, 'absent option: no prompt sent');
  assert.ok(absent.tl.some((e) => e.type === 'error' && /no reasoning_effort option/i.test(e.message)));
  absent.runner.shutdown();

  // 2. requested level not offered
  const unoffered = await codexTierARun({
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            sessionId: 'S-2',
            configOptions: [modelOpt, { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low' }, { value: 'medium' }] }],
          },
        });
      }
    },
  });
  assert.equal(unoffered.prompts.length, 0, 'unoffered level: no prompt sent');
  assert.ok(unoffered.tl.some((e) => e.type === 'error' && /effort "high" not offered/i.test(e.message)));
  unoffered.runner.shutdown();

  // 3. set_config_option RPC error
  const rejected = await codexTierARun({
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            sessionId: 'S-3',
            configOptions: [modelOpt, { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: ['low', 'medium', 'high'].map((value) => ({ value })) }],
          },
        });
      }
      if (m.method === 'session/set_config_option') child.push({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'effort rejected' } });
    },
  });
  assert.equal(rejected.prompts.length, 0, 'rejected set_config_option: no prompt sent');
  assert.ok(rejected.tl.some((e) => e.type === 'error' && /effort rejected/i.test(e.message)));
  rejected.runner.shutdown();

  // 4. set_config_option succeeds but leaves currentValue unconfirmed at medium
  const unconfirmed = await codexTierARun({
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            sessionId: 'S-4',
            configOptions: [modelOpt, { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: ['low', 'medium', 'high'].map((value) => ({ value })) }],
          },
        });
      }
      if (m.method === 'session/set_config_option') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            configOptions: [modelOpt, { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: ['low', 'medium', 'high'].map((value) => ({ value })) }],
          },
        });
      }
    },
  });
  assert.equal(unconfirmed.prompts.length, 0, 'unconfirmed effort: no prompt sent');
  assert.ok(unconfirmed.tl.some((e) => e.type === 'error' && /did not confirm required reasoning effort "high"/i.test(e.message)));
  unconfirmed.runner.shutdown();
});

// idea-3116 / idea-3117: opencode-go Review (kimi-k3.1-pro, minimax-m3) starts cleanly on routed effort "default"
// when opencode advertises its model-specific effort list including "default", while missing/empty/unoffered
// reasoning_effort options fail closed under strict attested effort (both normal Review and Tier A Review).
const opencodeReviewRun = async ({ model, thinkingOptionId = 'default', attestedEffort = 'default', tierA = false, handler }) => {
  const spawnImpl = fakeSpawn(handler);
  const runner = new Runner({ dir: tmp(), adapters: { opencode: fakeAdapter(spawnImpl, 'opencode') } });
  const id = runner.create({
    provider: 'opencode',
    model,
    prompt: 'review this branch',
    cwd: '.',
    meta: {
      role: 'worker',
      profile: 'Review',
      thinkingOptionId,
      labels: {
        'vs.attested-model': model,
        ...(attestedEffort ? { 'vs.attested-effort': attestedEffort } : {}),
        'vs.attested-tier-a': tierA ? 'pass' : 'na',
      },
    },
  });
  await tick(); await tick(); await tick(); await tick(); await tick();
  const w = spawnImpl.last.written;
  return {
    id,
    written: w,
    prompts: w.filter((m) => m.method === 'session/prompt'),
    sets: w.filter((m) => m.method === 'session/set_config_option').map((m) => m.params),
    tl: runner.timeline(id),
    runner,
  };
};

test('idea-3116/3117: opencode-go kimi-k3.1-pro and minimax-m3 Review start cleanly with routed effort "default"', async () => {
  const cases = [
    { model: 'opencode-go/kimi-k3.1-pro', levels: ['low', 'high', 'max', 'default'] },
    { model: 'opencode-go/minimax-m3', levels: ['none', 'thinking', 'default'] },
  ];
  for (const { model, levels } of cases) {
    // 1. Live opencode shape: models + reasoning_effort configOption offering model-specific levels including default.
    const offered = await opencodeReviewRun({
      model,
      handler(m, child) {
        if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
        if (m.method === 'session/new') {
          child.push({
            jsonrpc: '2.0', id: m.id,
            result: {
              sessionId: `S-${model}`,
              models: { currentModelId: 'opencode-go/deepseek-v4.1-flash', availableModels: [{ modelId: 'opencode-go/deepseek-v4.1-flash' }, { modelId: model }] },
              configOptions: [
                { id: 'reasoning_effort', category: 'thought_level', currentValue: 'default', options: levels.map((value) => ({ value })) },
              ],
            },
          });
        }
        if (m.method === 'session/set_model') {
          child.push({
            jsonrpc: '2.0', id: m.id,
            result: {
              configOptions: [
                { id: 'reasoning_effort', category: 'thought_level', currentValue: 'default', options: levels.map((value) => ({ value })) },
              ],
            },
          });
        }
        if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      },
    });
    assert.equal(offered.prompts.length, 1, `${model}: prompt delivered`);
    assert.equal(offered.tl.find((e) => e.type === 'session')?.model, model);
    assert.equal(offered.tl.find((e) => e.type === 'session')?.effort, 'default');
    assert.ok(!offered.tl.some((e) => e.type === 'error'), `${model}: no error event`);
    assert.ok(!offered.tl.some((e) => e.type === 'exit'), `${model}: no exit 143`);
    // Post-spawn tampering with attested effort is still refused (403).
    assert.throws(
      () => offered.runner.setConfig(offered.id, { thinkingOptionId: levels[0], source: 'test' }),
      (err) => err?.status === 403 && /attested/i.test(String(err?.message ?? '')),
    );
    offered.runner.shutdown();

    // 2. Adapter advertises NO reasoning_effort option at all -> strict attested "default" fails closed.
    const noOpt = await opencodeReviewRun({
      model,
      handler(m, child) {
        if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
        if (m.method === 'session/new') {
          child.push({
            jsonrpc: '2.0', id: m.id,
            result: {
              sessionId: `S-noopt-${model}`,
              models: { currentModelId: model, availableModels: [{ modelId: model }] },
            },
          });
        }
        if (m.method === 'session/prompt') child.push({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      },
    });
    assert.equal(noOpt.prompts.length, 0, `${model} (no effort option): fails closed under strictEffort`);
    assert.ok(noOpt.tl.some((e) => e.type === 'error' && /no reasoning_effort option/i.test(e.message)), `${model} (no effort option): error logged`);
    noOpt.runner.shutdown();
  }
});

test('idea-3116/3117: Tier A and non-default attested Review efforts still fail closed when effort is absent or unoffered', async () => {
  // 1. Tier A Review with attested effort "default" and no reasoning_effort option -> fails closed.
  const tierADefaultAbsent = await opencodeReviewRun({
    model: 'opencode-go/kimi-k3.1-pro',
    thinkingOptionId: 'default',
    attestedEffort: 'default',
    tierA: true,
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-ta', models: { currentModelId: 'opencode-go/kimi-k3.1-pro', availableModels: [{ modelId: 'opencode-go/kimi-k3.1-pro' }] } } });
      }
    },
  });
  assert.equal(tierADefaultAbsent.prompts.length, 0, 'Tier A never bypasses missing reasoning_effort');
  assert.ok(tierADefaultAbsent.tl.some((e) => e.type === 'error' && /no reasoning_effort option/i.test(e.message)));
  tierADefaultAbsent.runner.shutdown();

  // 2. Non-Tier-A Review with explicit non-default effort ("medium") not in offered levels -> fails closed.
  const unofferedMedium = await opencodeReviewRun({
    model: 'opencode-go/kimi-k3.1-pro',
    thinkingOptionId: 'medium',
    attestedEffort: 'medium',
    tierA: false,
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            sessionId: 'S-med',
            models: { currentModelId: 'opencode-go/kimi-k3.1-pro', availableModels: [{ modelId: 'opencode-go/kimi-k3.1-pro' }] },
            configOptions: [
              { id: 'reasoning_effort', category: 'thought_level', currentValue: 'default', options: ['low', 'high', 'max', 'default'].map((value) => ({ value })) },
            ],
          },
        });
      }
    },
  });
  assert.equal(unofferedMedium.prompts.length, 0, 'unoffered explicit medium still fails closed');
  assert.ok(unofferedMedium.tl.some((e) => e.type === 'error' && /effort "medium" not offered/i.test(e.message)));
  unofferedMedium.runner.shutdown();

  // 3. Non-Tier-A Review with non-default effort ("high") when no reasoning_effort option exists -> fails closed.
  const highAbsent = await opencodeReviewRun({
    model: 'opencode-go/kimi-k3.1-pro',
    thinkingOptionId: 'high',
    attestedEffort: 'high',
    tierA: false,
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-hi', models: { currentModelId: 'opencode-go/kimi-k3.1-pro', availableModels: [{ modelId: 'opencode-go/kimi-k3.1-pro' }] } } });
      }
    },
  });
  assert.equal(highAbsent.prompts.length, 0, 'non-default effort with absent option fails closed');
  assert.ok(highAbsent.tl.some((e) => e.type === 'error' && /no reasoning_effort option/i.test(e.message)));
  highAbsent.runner.shutdown();

  // 4. Adapter offers reasoning_effort WITHOUT "default" -> attested "default" still fails closed.
  const defaultUnoffered = await opencodeReviewRun({
    model: 'opencode-go/kimi-k3.1-pro',
    thinkingOptionId: 'default',
    attestedEffort: 'default',
    tierA: false,
    handler(m, child) {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') {
        child.push({
          jsonrpc: '2.0', id: m.id,
          result: {
            sessionId: 'S-nodef',
            models: { currentModelId: 'opencode-go/kimi-k3.1-pro', availableModels: [{ modelId: 'opencode-go/kimi-k3.1-pro' }] },
            configOptions: [
              { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: ['low', 'high', 'max'].map((value) => ({ value })) },
            ],
          },
        });
      }
    },
  });
  assert.equal(defaultUnoffered.prompts.length, 0, 'offered list missing default fails closed');
  assert.ok(defaultUnoffered.tl.some((e) => e.type === 'error' && /effort "default" not offered/i.test(e.message)));
  defaultUnoffered.runner.shutdown();

  // 5. Adapter advertises an empty effort list (options: []) -> fails closed for both normal attested Review and Tier A Review.
  for (const tierA of [false, true]) {
    const emptyOpts = await opencodeReviewRun({
      model: 'opencode-go/kimi-k3.1-pro',
      thinkingOptionId: 'default',
      attestedEffort: 'default',
      tierA,
      handler(m, child) {
        if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
        if (m.method === 'session/new') {
          child.push({
            jsonrpc: '2.0', id: m.id,
            result: {
              sessionId: `S-empty-${tierA ? 'ta' : 'std'}`,
              models: { currentModelId: 'opencode-go/kimi-k3.1-pro', availableModels: [{ modelId: 'opencode-go/kimi-k3.1-pro' }] },
              configOptions: [
                { id: 'reasoning_effort', category: 'thought_level', currentValue: 'default', options: [] },
              ],
            },
          });
        }
      },
    });
    assert.equal(emptyOpts.prompts.length, 0, `empty effort options (tierA=${tierA}) fails closed`);
    assert.ok(emptyOpts.tl.some((e) => e.type === 'error' && /effort "default" not offered/i.test(e.message)));
    emptyOpts.runner.shutdown();
  }
});

test('ACP owner receipts follow session/prompt acceptance and rejection', async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S' } });
  });
  const runner = new Runner({ dir: tmp(), adapters: { opencode: fakeAdapter(spawnImpl, 'opencode') } });
  try {
    const id = runner.create({ provider: 'opencode', cwd: '.', meta: { labels: { role: 'lead', team: 'sample', lane: 'sample' } } });
    runner.send(id, 'accepted', { owner: true });
    await tick();
    const child = spawnImpl.last;
    let prompt = child.written.findLast(row => row.method === 'session/prompt');
    assert.ok(prompt);
    assert.equal(runner._fold(id).ownerInputs.size, 1, 'writing an RPC only leaves an outstanding receipt');
    child.push({ jsonrpc: '2.0', id: prompt.id, result: { stopReason: 'end_turn' } });
    await tick();
    assert.equal(runner._fold(id).ownerInputs.size, 0);

    runner.send(id, 'capped', { owner: true });
    await tick();
    prompt = child.written.findLast(row => row.method === 'session/prompt');
    child.push({ jsonrpc: '2.0', id: prompt.id, error: { code: -32603, message: 'quota exhausted' } });
    await tick();
    assert.deepEqual(runner.undeliveredOwnerInputs().map(row => row.text), ['capped']);

    runner.send(id, 'started before disconnect', { owner: true });
    await tick();
    child.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S',
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'started before disconnect' } } } });
    child.kill();
    assert.deepEqual(runner.undeliveredOwnerInputs().map(row => row.text), ['capped']);
  } finally {
    runner.shutdown();
  }
});

for (const chunk of ['agent_message_chunk', 'agent_thought_chunk']) {
  test(`ACP confirms an owner receipt on ${chunk} before disconnect`, async () => {
    const spawnImpl = fakeSpawn((m, child) => {
      if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
      if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S' } });
    });
    const runner = new Runner({ dir: tmp(), adapters: { opencode: fakeAdapter(spawnImpl, 'opencode') } });
    try {
      const id = runner.create({ provider: 'opencode', cwd: '.', meta: { labels: { role: 'lead', team: 'sample', lane: 'sample' } } });
      runner.send(id, 'started before disconnect', { owner: true });
      await tick();
      const child = spawnImpl.last;
      assert.ok(child.written.some(row => row.method === 'session/prompt'));
      const update = { sessionUpdate: chunk, content: { type: 'text', text: 'started' } };
      child.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'other', update } });
      assert.equal(runner._fold(id).ownerInputs.size, 1);
      child.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update } });
      child.kill();
      assert.deepEqual(runner.undeliveredOwnerInputs(), []);
    } finally {
      runner.shutdown();
    }
  });
}

test('ACP preserves rules and queued steers if an owner receipt settles before dispatch', { timeout: 5000 }, async (t) => {
  const home = tmp();
  writeFileSync(path.join(home, 'profiles.json'), JSON.stringify({ providers: { budgets: { 'opencode-xai': { usdMonth: 1 } } } }));
  const model = 'xai/grok-4.7[high]';
  const dispatched = new EventEmitter();
  const events = [];
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === 'initialize') child.push({ jsonrpc: '2.0', id: m.id, result: {} });
    if (m.method === 'session/new') child.push({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S', models: { currentModelId: model, availableModels: [{ modelId: model }] } } });
    if (m.method === 'session/prompt') dispatched.emit('prompt', m);
  });
  let pending = true;
  let first = true;
  const handle = fakeAdapter(spawnImpl, 'opencode').start({
    id: 'rn-acp-settled', cwd: '.', model, budgetHome: home, systemPrompt: 'Initial rules', env: {},
    emit(type, fields) {
      events.push({ type, ...fields });
      if (first && type === 'status' && fields.status === 'running') {
        pending = false;
        first = false;
      }
    },
    onExit() {},
  });
  t.after(() => handle.kill());
  const ownerReceipt = { pending: () => pending, settle() {} };
  const firstPrompt = once(dispatched, 'prompt');
  handle.send('settled before meter', { ownerReceipt });
  handle.send('first dispatched');
  const [sentFirst] = await firstPrompt;
  assert.equal(sentFirst.params.prompt[0].text, 'Initial rules\n\nfirst dispatched');
  assert.equal(events.filter(e => e.type === 'meter_start').length, 1);

  const secondPrompt = once(dispatched, 'prompt');
  handle.send('keep this steer', { steerOnly: true, inputSeq: 17 });
  handle.send('settled behind steer', { ownerReceipt });
  handle.send('next dispatched');
  spawnImpl.last.push({ jsonrpc: '2.0', id: sentFirst.id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } } });
  const [sentSecond] = await secondPrompt;
  assert.equal(sentSecond.params.prompt[0].text, 'keep this steer\n\nnext dispatched');
  assert.equal(events.filter(e => e.type === 'meter_start').length, 2);
  assert.equal(events.filter(e => e.type === 'meter_interrupted').length, 0);
});
