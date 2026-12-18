import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ACP_PROVIDERS, createAcpAdapter } from '../runner/adapters/acp.mjs';
import { inspectFirstRunStatus } from '../server/first-run.mjs';
import { budgetPool } from '../server/provider-budget.mjs';
import { ROLE_TABLE } from '../server/role-route.mjs';
import { agentEnv } from '../runner/runner.mjs';
import { matchProviderProcess } from '../runner/health-diag.mjs';
import { workerRecords } from '../runner/source-guard.mjs';
import { writeGrokLogin } from './helpers/grok-login.mjs';
import {
  GROK_SUB_POOL, GROK_SUB_PREFIX, PROVIDERS, ROUTE_POOLS, ROLE_PROVIDER_CHAINS,
  familyOfProviderModel, poolOfRun, quotaMatcherFamilies,
} from '../server/provider-registry.mjs';

const base = {
  HOME: join(tmpdir(), 'fake-home'), PATH: process.env.PATH, SHELL: '/bin/bash',
  GROK_API_KEY: 'metered', GROK_TOKEN: 'other', VS_GROK_SUB_TOKEN: 'usage', GroK_Token: 'mixed',
};
const review = { role: 'worker', profile: 'Review' };

test('Grok Build is an isolated plan account with no automatic role', () => {
  const p = PROVIDERS.grok;
  assert.equal(p.cli, 'grok');
  assert.equal(p.adapter, 'acp');
  assert.deepEqual(ACP_PROVIDERS.grok, { command: 'grok', args: ['agent', 'stdio'] });
  assert.ok(!ACP_PROVIDERS.grok.allowsUnlistedModel);
  assert.ok(p.models.length > 0 && p.models.every(row => row.status === 'trial' && !row.bestRoles.length));
  assert.deepEqual(Object.keys(p.roleModes).sort(), ['pre-check', 'review']);
  assert.equal(GROK_SUB_POOL, 'grok-sub');
  assert.equal(GROK_SUB_PREFIX, 'grok-sub/');
  const pool = ROUTE_POOLS[GROK_SUB_POOL];
  assert.equal(pool.runner, p.id);
  assert.equal(pool.lineageStrict, true);
  assert.ok(!Object.hasOwn(pool, 'budgetRequired'));
  assert.equal(p.subAccounts[0].billing, 'plan');
  assert.deepEqual(quotaMatcherFamilies(GROK_SUB_POOL), [GROK_SUB_POOL]);
  assert.equal(poolOfRun('grok', 'grok-sub/grok-4.7'), GROK_SUB_POOL);
  assert.equal(poolOfRun('opencode', 'grok-sub/grok-4.7'), '');
  assert.equal(poolOfRun('grok', 'xai/grok-4.7'), '');
  assert.equal(budgetPool('', 'grok-sub/grok-4.7'), undefined);
  assert.equal(budgetPool('', 'xai/grok-4.7'), 'opencode-xai');
  assert.equal(familyOfProviderModel('grok', 'grok-sub/grok-4.7'), 'grok');
  assert.equal(familyOfProviderModel('grok', 'grok-sub/claude-opus-5-5'), '');
  for (const [role, chain] of Object.entries(ROLE_PROVIDER_CHAINS)) {
    assert.equal(chain.includes(GROK_SUB_POOL), role === 'review');
    assert.ok(!chain.includes(p.id));
    assert.equal(Object.hasOwn(ROLE_TABLE[role].modes, GROK_SUB_POOL), Object.hasOwn(p.roleModes, role));
  }
  assert.ok(Object.values(ROLE_TABLE).every(role => !Object.hasOwn(role.modes, p.id)));
  assert.equal(matchProviderProcess({ name: 'grok', cmd: 'grok login' }), null);
  assert.equal(matchProviderProcess({ name: 'grok', cmd: 'grok agent stdio' }), 'grok');
  assert.equal(matchProviderProcess({ name: 'node', cmd: 'node "/opt/bin/grok.js" agent stdio' }), 'grok');
  assert.equal(matchProviderProcess({ name: 'node', cmd: 'node /opt/bin/grok.js login' }), null);
});

test('subscription login is a protected home file and the child receives no Grok env credentials', () => {
  assert.deepEqual(PROVIDERS.grok.credentialStore.grokUsage, {
    integrationId: GROK_SUB_POOL, authFile: '~/.grok/auth.json',
  });
  assert.ok(workerRecords(base).files.includes(join(base.HOME, '.grok', 'auth.json')));
  const env = agentEnv('rn-test', review, base, { provider: 'grok' });
  assert.equal(env.HOME, base.HOME);
  assert.equal(env.VS_ROLE, 'worker');
  assert.deepEqual(Object.keys(env).filter(k => /grok/i.test(k)), []);
  assert.equal(agentEnv('rn-test', review, base, { provider: 'opencode' }).GROK_API_KEY, 'metered');
  assert.equal(base.GROK_TOKEN, 'other');
});

test('unified Grok login discovery checks presence without decoding the CLI session', async t => {
  const home = mkdtempSync(join(tmpdir(), 'vs-grok-login-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const status = async () => {
    const { providers: [provider] } = await inspectFirstRunStatus({
      registry: { grok: PROVIDERS.grok }, env: { HOME: home, USERPROFILE: home, PATH: '' },
      augmentPath: async () => [], probeVersions: false,
    });
    return provider;
  };
  assert.equal((await status()).loggedIn, false);
  writeGrokLogin(home);
  const provider = await status();
  assert.equal(provider.loggedIn, true);
  assert.doesNotMatch(JSON.stringify(provider), /fake\.jwt|fake-refresh/);
});

// Scripted ACP peer using a private fake home, without CLI resolution or network access.
function fixture(t, { mode = 'ask', confirmation = 'update', current = 'grok-4.7' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'vs-grok-peer-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = writeGrokLogin(home);
  const events = [];
  const messages = [];
  const calls = [];
  const spawnImpl = (file, args, opts) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill: () => child.emit('exit', null, 'SIGTERM'),
    });
    const reply = frame => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    calls.push({ file, args, opts, reply, child });
    child.stdin.on('data', chunk => {
      const m = JSON.parse(String(chunk));
      messages.push(m);
      if (!m.method) return;
      const { id } = m;
      if (m.method === 'session/new') {
        const modes = mode && { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: mode }] };
        const models = { currentModelId: current, availableModels:
          ['grok-4.7', 'grok-4.6', 'grok-4.5', 'auto', 'claude-opus-5-5', 'gpt-6', 'composer-2.5'].map(modelId => ({ modelId })) };
        return reply({ id, result: { sessionId: 'fixture', modes, models } });
      }
      if (m.method === 'session/set_mode') {
        if (confirmation === 'reject') return reply({ id, error: { code: -1, message: 'mode refused' } });
        if (confirmation === 'state') return reply({ id, result: { modes: { currentModeId: 'ask' } } });
        const update = () => reply({ method: 'session/update', params: {
          sessionId: confirmation === 'foreign' ? 'another' : 'fixture',
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'ask' },
        } });
        if (['update', 'foreign', 'conflict'].includes(confirmation)) update();
        if (confirmation === 'conflict') return reply({ id, result: { modes: { currentModeId: 'default' } } });
        if (confirmation === 'late') setImmediate(update);
        return reply({ id, result: {} });
      }
      if (m.method === 'session/prompt') {
        for (const [i, toolCall] of [
          { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'echo test > out.txt' } },
          { kind: 'edit', title: 'ApplyPatchInput' }, { kind: 'write', title: 'write_file' },
          { kind: 'unknown', title: 'future_tool' }, {},
        ].entries()) {
          reply({ id: 99 + i, method: 'session/request_permission', params: {
            toolCall, options: [{ optionId: 'yes', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }],
          } });
        }
        return reply({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30 } } });
      }
      reply({ id, result: {} });
    });
    return child;
  };
  const adapter = createAcpAdapter({ provider: 'grok', spawnImpl, resolved: { file: 'grok', args: [] } });
  const start = (meta, model) => adapter.start({
    cwd: home, env: { ...base, HOME: home, USERPROFILE: home }, meta, model,
    emit(type, data) { events.push({ type, ...data }); }, onExit() {},
  });
  return { start, calls, messages, events, file, home };
}

test('Grok Build records token usage without an estimated USD charge', async t => {
  const { start, events } = fixture(t);
  const handle = start(review, 'grok-sub/grok-4.7');
  t.after(() => handle.kill());
  await handle.ready;
  handle.send('review');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(events.some(e => e.type === 'usage' && e.inputTokens === 120 && e.outputTokens === 30));
  const done = events.find(e => e.type === 'turn_done');
  assert.ok(done);
  assert.equal('costUsd' in done, false);
  assert.equal('costEstimated' in done, false);
});

test('Grok refuses unscoped and write-capable roles before spawn', t => {
  const { start, calls } = fixture(t);
  for (const meta of [{}, { role: 'lead', profile: 'Review' }, { role: 'worker', profile: 'Implement' }]) {
    assert.throws(() => start(meta), /Review or Pre-check/);
  }
  assert.equal(calls.length, 0);
});

for (const meta of [review, { labels: { role: 'worker', profile: 'Pre-check' } }]) {
  test(`Grok ${meta.profile ?? meta.labels.profile} forces ask before prompt and cancels permission requests`, async t => {
    const { start, calls, messages } = fixture(t);
    const handle = start({ ...meta, acpMode: 'default', permissionMode: 'auto' });
    t.after(() => handle.kill());
    handle.send('review');
    await handle.ready;
    await new Promise(resolve => setImmediate(resolve));
    const [{ file, args, opts }] = calls;
    assert.deepEqual([file, ...args], ['grok', 'agent', 'stdio']);
    assert.equal(opts.shell, false);
    assert.deepEqual(Object.keys(opts.env).filter(k => /grok/i.test(k)), []);
    assert.equal(opts.env.SHELL, base.SHELL);
    assert.deepEqual(messages.map(m => m.method ?? 'response'), [
      'initialize', 'session/new', 'session/set_mode', 'session/prompt', ...Array(5).fill('response'),
    ]);
    assert.deepEqual(messages[1].params.mcpServers, []);
    assert.equal(messages[2].params.modeId, 'ask');
    for (const m of messages.slice(4)) assert.deepEqual(m.result, { outcome: { outcome: 'cancelled' } });
  });
}

test('Grok never sends queued prompts when ask mode is absent or rejected', async t => {
  for (const options of [{ mode: null }, { mode: 'plan' }, { confirmation: 'reject' }]) {
    const { start, messages } = fixture(t, options);
    const handle = start(review);
    handle.send('must stay queued');
    await assert.rejects(handle.ready, /required mode ask|mode refused/);
    assert.ok(!messages.some(m => m.method === 'session/prompt'));
  }
});

test('Grok refuses a successful set_mode without confirmation from this session', async t => {
  await Promise.all(['silent', 'foreign', 'conflict'].map(async confirmation => {
    const { start, messages, events } = fixture(t, { confirmation });
    const handle = start(review);
    handle.send('must stay queued');
    await assert.rejects(handle.ready, /did not confirm required mode ask/);
    assert.ok(messages.some(m => m.method === 'session/set_mode'));
    assert.ok(!messages.some(m => m.method === 'session/prompt'));
    assert.ok(!events.some(e => e.type === 'session'));
  }));
});

test('Grok accepts ask confirmed by session state or an update after the acknowledgement', async t => {
  for (const confirmation of ['state', 'late']) {
    const { start, events } = fixture(t, { confirmation });
    const handle = start(review);
    t.after(() => handle.kill());
    await handle.ready;
    assert.equal(events.find(e => e.type === 'session')?.mode, 'ask');
  }
});

test('Grok ends a live session if the peer leaves ask mode', async t => {
  const { start, calls } = fixture(t);
  const handle = start(review);
  await handle.ready;
  const [{ child, reply }] = calls;
  let exited = false;
  child.once('exit', () => { exited = true; });
  reply({ method: 'session/update', params: {
    sessionId: 'fixture', update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
  } });
  assert.equal(exited, true);
});

test('expired, absent or unknown expiry makes Grok unavailable without exposing auth contents', t => {
  const { start, file, home, calls } = fixture(t);
  rmSync(file);
  const unavailable = () => assert.throws(() => start(review), { message: 'Grok subscription login unavailable or expired' });
  unavailable();
  for (const expires of ['2000-01-01T00:00:00Z', null, 'bad-date']) {
    writeGrokLogin(home, expires);
    unavailable();
  }
  for (const body of ['{"future::session":{}}', '{"cursor::session":{"key":"fake.jwt.fixture"']) {
    writeFileSync(file, body);
    unavailable();
  }
  assert.equal(calls.length, 0);
});

test('Grok rechecks expiry before sending another turn', async t => {
  const { start, home, file, messages, events } = fixture(t);
  const auth = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ 'future::session': {}, ...auth }));
  const handle = start(review);
  t.after(() => handle.kill());
  await handle.ready;
  writeGrokLogin(home, '2000-01-01T00:00:00Z');
  handle.send('must stay local');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.find(e => e.type === 'error')?.message, 'Grok subscription login unavailable or expired');
  assert.ok(!messages.some(m => m.method === 'session/prompt'));
  assert.doesNotMatch(JSON.stringify(events), /fake\.jwt|fake-refresh/);
});

test('Grok exposes only advertised Grok ids and maps a qualified pin to the CLI id', async t => {
  const { start, calls, messages, events } = fixture(t);
  for (const model of ['auto', 'composer-2.5', 'gpt-6', 'grok-sub/claude-opus-5-5', 'grok-sub/auto', 'xai/grok-4.7']) {
    assert.equal(familyOfProviderModel('grok', model), '');
    assert.equal(familyOfProviderModel(GROK_SUB_POOL, model), '');
    assert.throws(() => start(review, model), /requires a Grok model id/);
  }
  assert.equal(calls.length, 0);
  const handle = start(review, 'grok-sub/grok-4.6');
  t.after(() => handle.kill());
  await handle.ready;
  assert.equal(messages.find(m => m.method === 'session/set_model').params.modelId, 'grok-4.6');
  const session = events.find(e => e.type === 'session');
  assert.deepEqual(session.models, ['grok-4.7', 'grok-4.6', 'grok-4.5']);
  assert.deepEqual(session.modes, ['ask']);
});

test('Auto defaults and unadvertised Grok models cannot receive prompts', async t => {
  for (const model of [undefined, 'grok-9.9']) {
    const { start, messages } = fixture(t, { current: 'auto' });
    const handle = start(review, model);
    handle.send('must stay local');
    await assert.rejects(handle.ready, /advertised Grok model/);
    assert.ok(!messages.some(m => m.method === 'session/prompt'));
  }
});
