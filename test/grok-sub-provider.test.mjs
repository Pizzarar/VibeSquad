import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { SHELL_SHIM } from '../runner/shell-gate.mjs';
import {
  GROK_SUB_POOL, GROK_SUB_PREFIX, PROVIDERS, ROUTE_POOLS, ROLE_PROVIDER_CHAINS,
  familyOfProviderModel, poolOfRun, quotaMatcherFamilies,
} from '../server/provider-registry.mjs';

const base = {
  HOME: join(tmpdir(), 'fake-home'), PATH: process.env.PATH,
  GROK_API_KEY: 'metered', GROK_TOKEN: 'other', VS_GROK_SUB_TOKEN: 'usage', GroK_Token: 'mixed',
};
const review = { role: 'worker', profile: 'Review' };

test('Grok Build is an isolated plan account with no model rows or automatic role', () => {
  const p = PROVIDERS.grok;
  assert.equal(p.cli, 'grok');
  assert.equal(p.adapter, 'acp');
  assert.deepEqual(ACP_PROVIDERS.grok, { command: 'grok', args: ['agent', 'stdio'] });
  assert.ok(!ACP_PROVIDERS.grok.allowsUnlistedModel);
  assert.deepEqual(p.models, []);
  assert.deepEqual(Object.keys(p.roleModes).sort(), ['pre-check', 'review']);
  assert.equal(GROK_SUB_POOL, 'grok-sub');
  assert.equal(GROK_SUB_PREFIX, 'grok-sub/');
  const pool = ROUTE_POOLS[GROK_SUB_POOL];
  assert.equal(pool.runner, p.id);
  assert.equal(pool.lineageStrict, true);
  assert.ok(!Object.hasOwn(pool, 'budgetRequired'));
  assert.equal(p.subAccounts[0].billing, 'plan');
  assert.deepEqual(quotaMatcherFamilies(GROK_SUB_POOL), [GROK_SUB_POOL]);
  assert.equal(poolOfRun('grok', 'grok-sub/fixture'), GROK_SUB_POOL);
  assert.equal(poolOfRun('opencode', 'grok-sub/grok-4.7'), '');
  assert.equal(poolOfRun('grok', 'xai/grok-4.7'), '');
  assert.equal(budgetPool('', 'grok-sub/grok-4.7'), undefined);
  assert.equal(budgetPool('', 'xai/grok-4.7'), 'opencode-xai');
  assert.equal(familyOfProviderModel('grok', 'grok-sub/fixture'), 'grok');
  assert.equal(familyOfProviderModel('grok', 'grok-sub/claude-opus-5-5'), '');
  assert.ok(!Object.values(ROLE_PROVIDER_CHAINS).flat().some(id => [p.id, GROK_SUB_POOL].includes(id)));
  assert.ok(Object.values(ROLE_TABLE).every(role => !Object.hasOwn(role.modes, p.id)));
  assert.equal(matchProviderProcess({ name: 'grok', cmd: 'grok login' }), null);
  assert.equal(matchProviderProcess({ name: 'grok', cmd: 'grok agent stdio' }), 'grok');
  assert.equal(matchProviderProcess({ name: 'node', cmd: 'node "/opt/bin/grok.js" agent stdio' }), 'grok');
  assert.equal(matchProviderProcess({ name: 'node', cmd: 'node /opt/bin/grok.js login' }), null);
});

test('subscription login is a protected home file and the child receives no Grok env credentials', () => {
  assert.deepEqual(PROVIDERS.grok.credentialStore.grokUsage, {
    integrationId: GROK_SUB_POOL, authFile: '~/.grok/auth.json', envVar: 'VS_GROK_SUB_TOKEN',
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
  const dir = join(home, '.grok');
  mkdirSync(dir);
  const status = async () => {
    const { providers: [provider] } = await inspectFirstRunStatus({
      registry: { grok: PROVIDERS.grok }, env: { HOME: home, USERPROFILE: home, PATH: '' },
      augmentPath: async () => [], probeVersions: false,
    });
    return provider;
  };
  assert.equal((await status()).loggedIn, false);
  // Only the key name reflects the installed CLI. No schema or expiry is inferred.
  const session = { 'cursor::session': 'fake-opaque-session' };
  writeFileSync(join(dir, 'auth.json'), JSON.stringify(session), { mode: 0o000 });
  const provider = await status();
  assert.equal(provider.loggedIn, true);
  assert.ok(!JSON.stringify(provider).includes(session['cursor::session']));
});

// A scripted ACP peer. No CLI resolution, filesystem login, or network access.
function fixture({ mode = 'read-only', reject = false } = {}) {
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
        const modes = mode && { currentModeId: 'build', availableModes: [{ id: 'build' }, { id: mode }] };
        return reply({ id, result: { sessionId: 'fixture', modes } });
      }
      if (m.method === 'session/set_mode' && reject) return reply({ id, error: { code: -1, message: 'mode refused' } });
      if (m.method === 'session/prompt') {
        reply({ id: 99, method: 'session/request_permission', params: { options: [{ optionId: 'yes', kind: 'allow_once' }] } });
        return reply({ id, result: { stopReason: 'end_turn' } });
      }
      reply({ id, result: {} });
    });
    return child;
  };
  const adapter = createAcpAdapter({ provider: 'grok', spawnImpl, resolved: { file: 'grok', args: [] } });
  const start = meta => adapter.start({ cwd: tmpdir(), env: base, meta, emit() {}, onExit() {} });
  return { start, calls, messages };
}

test('Grok refuses unscoped and write-capable roles before spawn', () => {
  const { start, calls } = fixture();
  for (const meta of [{}, { role: 'lead', profile: 'Review' }, { role: 'worker', profile: 'Implement' }]) {
    assert.throws(() => start(meta), /Review or Pre-check/);
  }
  assert.equal(calls.length, 0);
});

for (const meta of [review, { labels: { role: 'worker', profile: 'Pre-check' } }]) {
  test(`Grok ${meta.profile ?? meta.labels.profile} forces read-only before prompt and cancels permission requests`, async t => {
    const { start, calls, messages } = fixture();
    const handle = start({ ...meta, acpMode: 'build', permissionMode: 'auto' });
    t.after(() => handle.kill());
    handle.send('review');
    await handle.ready;
    await new Promise(resolve => setImmediate(resolve));
    const [{ file, args, opts }] = calls;
    assert.deepEqual([file, ...args], ['grok', 'agent', 'stdio']);
    assert.equal(opts.shell, false);
    assert.deepEqual(Object.keys(opts.env).filter(k => /grok/i.test(k)), []);
    if (process.platform !== 'win32') assert.equal(opts.env.SHELL, SHELL_SHIM);
    assert.deepEqual(messages.map(m => m.method ?? 'response'), [
      'initialize', 'session/new', 'session/set_mode', 'session/prompt', 'response',
    ]);
    assert.deepEqual(messages[1].params.mcpServers, []);
    assert.equal(messages[2].params.modeId, 'read-only');
    assert.deepEqual(messages[4].result, { outcome: { outcome: 'cancelled' } });
  });
}

test('Grok never sends queued prompts when read-only mode is absent or rejected', async () => {
  for (const options of [{ mode: null }, { mode: 'build' }, { reject: true }]) {
    const { start, messages } = fixture(options);
    const handle = start(review);
    handle.send('must stay queued');
    await assert.rejects(handle.ready, /required mode read-only|mode refused/);
    assert.ok(!messages.some(m => m.method === 'session/prompt'));
  }
});

test('Grok ends a live session if the peer leaves read-only mode', async () => {
  const { start, calls } = fixture();
  const handle = start(review);
  await handle.ready;
  const [{ child, reply }] = calls;
  let exited = false;
  child.once('exit', () => { exited = true; });
  reply({ method: 'session/update', params: {
    sessionId: 'fixture', update: { sessionUpdate: 'current_mode_update', currentModeId: 'build' },
  } });
  assert.equal(exited, true);
});
