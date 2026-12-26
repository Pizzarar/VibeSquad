import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ACP_PROVIDERS, createAcpAdapter } from '../runner/adapters/acp.mjs';
// Namespace read: READ_ONLY_DENY_NOTE is new in idea-2913, so on an older adapter only its tests fail, not the file.
import * as acp from '../runner/adapters/acp.mjs';
import { inspectFirstRunStatus } from '../server/first-run.mjs';
import { budgetPool } from '../server/provider-budget.mjs';
import { ROLE_TABLE, resolveRoute } from '../server/role-route.mjs';
import { roleSpawnProfile } from '../server/spawn-route.mjs';
import { agentEnv } from '../runner/runner.mjs';
import { matchProviderProcess } from '../runner/health-diag.mjs';
import { readOnlyProtectedPaths, reviewToolRefusal, workerRecords } from '../runner/source-guard.mjs';
import { applyGitShim, applyReadOnlyGitShim, GIT_SHIM_DIR, isGitShimDir, READ_ONLY_SHIM_ROOT, readOnlyGitPlan, readOnlyGitShimDir, readOnlyGitShimText, readOnlyGitWrite } from '../runner/git-guard.mjs';
import { writeGrokLogin } from './helpers/grok-login.mjs';
import {
  GROK_SUB_POOL, GROK_SUB_PREFIX, PROVIDERS, ROUTE_POOLS, ROLE_PROVIDER_CHAINS,
  familyOfProviderModel, poolOfRun, quotaMatcherFamilies,
} from '../server/provider-registry.mjs';

// The PATH runner.mjs agentEnv hands a worker's adapter: applyGitShim strips every inherited git-shim and source-shim dir
// (a lead shell's runtime source-shim/git would otherwise be the main shim's "real git", and the read-only plan's config
// listing through it fails closed) and puts this checkout's git shim first. Hermetic whatever shell runs the suite.
const base = {
  HOME: join(tmpdir(), 'fake-home'), PATH: applyGitShim({ PATH: process.env.PATH }, { worker: true }).PATH, SHELL: '/bin/bash',
  GROK_API_KEY: 'metered', GROK_TOKEN: 'other', VS_GROK_SUB_TOKEN: 'usage', GroK_Token: 'mixed',
};
const review = { role: 'worker', profile: 'Review' };
// The strict readOnlyModes path (confirmed ask, every permission denied) for a role that maps to ask.
const ASK = { review: 'ask', 'pre-check': 'ask' };
const FIXTURE_TOOLS = [
  { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'echo test > out.txt' } },
  { kind: 'edit', title: 'ApplyPatchInput' }, { kind: 'write', title: 'write_file' },
  { kind: 'unknown', title: 'future_tool' }, {},
];

test('Grok Build is an isolated plan account with automatic Review', () => {
  const p = PROVIDERS.grok;
  assert.equal(p.cli, 'grok');
  assert.equal(p.adapter, 'acp');
  assert.deepEqual(ACP_PROVIDERS.grok, { command: 'grok', args: ['agent', 'stdio'] });
  assert.ok(!ACP_PROVIDERS.grok.allowsUnlistedModel);
  assert.deepEqual(p.models.filter(row => row.status === 'active').map(row => row.routeId), ['grok-4.7']);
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
// runLog (idea-2913): the peer acts like Grok and runs an execute request's command (sh -c in its cwd, with the env the
// adapter spawned it with) only when the answer selects an allow_* option, appending the command to runLog first.
function fixture(t, { mode = 'ask', confirmation = 'update', current = 'grok-4.7', available = ['grok-4.7', 'grok-4.6', 'grok-4.5', 'auto', 'claude-opus-5-5', 'gpt-6', 'composer-2.5'], roleModes = ASK, tools = FIXTURE_TOOLS, startupTools = [], env: extraEnv = {}, platform = 'linux', runLog } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'vs-grok-peer-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = writeGrokLogin(home);
  const events = [];
  const messages = [];
  const calls = [];
  const askedTools = new Map();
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
      if (!m.method) {
        const asked = runLog && askedTools.get(m.id);
        const picked = asked && m.result?.outcome?.outcome === 'selected' && asked.options.find(o => o.optionId === m.result.outcome.optionId);
        const command = asked?.toolCall?.kind === 'execute' && asked.toolCall.rawInput?.command;
        if (picked && String(picked.kind).startsWith('allow') && typeof command === 'string') {
          appendFileSync(runLog, `${command}\n`);
          spawnSync('sh', ['-c', command], { cwd: home, env: opts.env, encoding: 'utf8' });
        }
        return;
      }
      const { id } = m;
      if (m.method === 'session/new') {
        const modes = mode && { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: mode }] };
        const models = { currentModelId: current, availableModels: available.map(modelId => ({ modelId })) };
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
      if (m.method === 'session/set_model') {
        for (const [i, toolCall] of startupTools.entries()) {
          reply({ id: 50 + i, method: 'session/request_permission', params: { sessionId: 'fixture', toolCall, options: GROK_OPTIONS } });
        }
      }
      if (m.method === 'session/prompt') {
        for (const [i, toolCall] of tools.entries()) {
          // A tool entry may carry its own request shape: { __request: { sessionId?, options? }, toolCall }.
          const own = toolCall?.__request;
          const params = {
            sessionId: own && Object.hasOwn(own, 'sessionId') ? own.sessionId : 'fixture',
            toolCall: own ? own.toolCall : toolCall,
            options: own?.options ?? [{ optionId: 'yes', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }],
          };
          askedTools.set(99 + i, params);
          reply({ id: 99 + i, method: 'session/request_permission', params });
        }
        return reply({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30 } } });
      }
      reply({ id, result: {} });
    });
    return child;
  };
  const adapter = createAcpAdapter({ provider: 'grok', spawnImpl, resolved: { file: 'grok', args: [] }, roleModes, platform });
  const start = (meta, model) => adapter.start({
    cwd: home, env: { ...base, HOME: home, USERPROFILE: home, ...extraEnv }, meta, model,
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
  for (const meta of [{}, { role: 'lead', profile: 'Review' }, { role: 'brainstorm', profile: 'Brainstorm' }, { role: 'worker', profile: 'Implement' }]) {
    assert.throws(() => start(meta), /Review or Pre-check/);
  }
  assert.equal(calls.length, 0);
});

test('idea-2976: explicit-pin Grok Lead strips creds without mutating env, passes MCP, skips read-only git, and enforces R17', async t => {
  assert.equal(PROVIDERS.grok.allowExplicitLead, true);
  const repo = mkdtempSync(join(tmpdir(), 'vs-grok-lead-r17-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, '.git'));
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'docs'), { recursive: true });

  const tools = [
    { __request: { toolCall: { kind: 'edit', title: 'write_file', locations: [{ path: 'src/blocked.js' }] }, options: GROK_OPTIONS } },
    { __request: { toolCall: { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'echo x > src/blocked.js' } }, options: GROK_OPTIONS } },
    { __request: { toolCall: { kind: 'edit', title: 'write_file', locations: [{ path: 'docs/plan.md' }] }, options: GROK_OPTIONS } },
    { __request: { toolCall: { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'vs who lead' } }, options: GROK_OPTIONS } },
  ];
  const { home, calls, messages, events } = fixture(t, { roleModes: null, tools });
  const callerEnv = { ...base, HOME: home, USERPROFILE: home };
  // Re-run via a fresh adapter targeting `repo` as the main checkout cwd.
  const leadCalls = [];
  const leadMessages = [];
  const leadEvents = [];
  const spawnImpl = (file, args, opts) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill: () => child.emit('exit', null, 'SIGTERM'),
    });
    const reply = frame => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    leadCalls.push({ file, args, opts, reply, child });
    child.stdin.on('data', chunk => {
      const m = JSON.parse(String(chunk));
      leadMessages.push(m);
      if (!m.method) return;
      const { id } = m;
      if (m.method === 'session/new') {
        return reply({ id, result: {
          sessionId: 'lead-fixture',
          modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'ask' }] },
          models: { currentModelId: 'grok-4.7', availableModels: [{ modelId: 'grok-4.7' }] },
        } });
      }
      if (m.method === 'session/prompt') {
        for (const [i, tool] of tools.entries()) {
          reply({ id: 200 + i, method: 'session/request_permission', params: { sessionId: 'lead-fixture', toolCall: tool.__request.toolCall, options: tool.__request.options } });
        }
        return reply({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } } });
      }
      reply({ id, result: {} });
    });
    return child;
  };
  const adapter = createAcpAdapter({ provider: 'grok', spawnImpl, resolved: { file: 'grok', args: [] }, mcp: true });
  const handle = adapter.start({
    cwd: repo, env: callerEnv, meta: { role: 'lead', profile: 'Lead' }, model: 'grok-4.7',
    emit(type, data) { leadEvents.push({ type, ...data }); }, onExit() {},
  });
  t.after(() => handle.kill());
  handle.send('lead turn');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));

  // Caller env is never mutated; child env has Grok keys stripped and no read-only git shim.
  assert.equal(callerEnv.GROK_API_KEY, 'metered');
  assert.equal(callerEnv.GROK_TOKEN, 'other');
  assert.equal(callerEnv.VS_GROK_SUB_TOKEN, 'usage');
  const childEnv = leadCalls[0].opts.env;
  assert.deepEqual(Object.keys(childEnv).filter(k => /grok/i.test(k)), []);
  assert.equal(childEnv.VS_GIT_READ_ONLY, undefined);
  assert.equal(childEnv.VS_ROLE, 'lead');
  assert.ok(!childEnv.PATH.includes(READ_ONLY_SHIM_ROOT));

  // VS MCP is attached, default mode is used without set_mode, and READ_ONLY_DENY_NOTE is not injected.
  const sessionNew = leadMessages.find(m => m.method === 'session/new');
  assert.equal(sessionNew.params.mcpServers.length, 1);
  assert.ok(!leadMessages.some(m => m.method === 'session/set_mode'));
  const promptText = leadMessages.find(m => m.method === 'session/prompt').params.prompt.map(b => b.text ?? '').join('');
  assert.doesNotMatch(promptText, /VibeSquad read-only worker/);

  // R17 sourceToolRefusal blocks main src/ edit & shell write, while allowing docs/ edit and vs commands.
  const answers = leadMessages.filter(m => !m.method && m.result?.outcome).map(m => m.result.outcome);
  assert.deepEqual(answers, [
    { outcome: 'selected', optionId: 'ro' },
    { outcome: 'selected', optionId: 'ro' },
    { outcome: 'selected', optionId: 'ao' },
    { outcome: 'selected', optionId: 'ao' },
  ]);
  const r17Warnings = leadEvents.filter(e => e.type === 'warning' && /source-guard R17/.test(e.message));
  assert.equal(r17Warnings.length, 2);

  // A readOnlyWorker without allowExplicitLead still rejects role: 'lead'.
  const strict = createAcpAdapter({ provider: 'grok', allowExplicitLead: false, spawnImpl, resolved: { file: 'grok', args: [] } });
  assert.throws(() => strict.start({ cwd: repo, env: callerEnv, meta: { role: 'lead', profile: 'Lead' }, model: 'grok-4.7', emit() {}, onExit() {} }), /Review or Pre-check/);
  assert.equal(calls.length, 0);
  assert.equal(messages.length, 0);
  assert.equal(events.length, 0);
});

test('idea-2976 M1: Grok Lead permissions are session-bound and granted once only', async t => {
  const toolCall = { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'vs who lead' } };
  const tools = [
    { __request: { sessionId: undefined, toolCall, options: GROK_OPTIONS } },
    { __request: { sessionId: 'another', toolCall, options: GROK_OPTIONS } },
    { __request: { toolCall, options: [GROK_OPTIONS[0], GROK_OPTIONS[2]] } },
    { __request: { toolCall, options: GROK_OPTIONS } },
  ];
  const { start, calls, messages, events } = fixture(t, { roleModes: null, tools });
  const handle = start({ role: 'lead', profile: 'Lead' }, 'grok-4.7');
  t.after(() => handle.kill());
  handle.send('lead turn');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  const replies = messages.filter(m => !m.method && m.result?.outcome);
  assert.deepEqual(replies.map(m => m.result.outcome), [
    { outcome: 'selected', optionId: 'ro' },
    { outcome: 'selected', optionId: 'ro' },
    { outcome: 'selected', optionId: 'ro' },
    { outcome: 'selected', optionId: 'ao' },
  ]);
  assert.equal(events.filter(e => e.type === 'warning' && /Grok Lead refused.*another session/.test(e.message)).length, 2);
  assert.match(replies[2].result._meta?.['vibesquad/denyReason'] ?? '', /only allow_once/);
  assert.ok(!replies.some(m => m.result.outcome.optionId === 'aa'));

  // A direct adapter start cannot promote a trial model to Lead either.
  for (const model of ['grok-4.6', 'grok-4.5']) {
    assert.throws(() => start({ role: 'lead', profile: 'Lead' }, model), /Review or Pre-check/);
  }
  assert.equal(calls.length, 1);
});

test('idea-2976 r2 M1: an omitted Grok Lead model selects the active subscription model, never a trial or unknown default', async t => {
  const selected = fixture(t, { roleModes: null, current: 'grok-4.6' });
  const handle = selected.start({ role: 'lead', profile: 'Lead' });
  t.after(() => handle.kill());
  handle.send('lead turn');
  await handle.ready;
  assert.equal(selected.messages.find(m => m.method === 'session/set_model')?.params.modelId, 'grok-4.7');
  assert.equal(selected.messages.find(m => m.method === 'session/prompt') !== undefined, true);

  const unknown = fixture(t, { roleModes: null, current: 'grok-9.9', available: ['grok-9.9'] });
  const rejected = unknown.start({ role: 'lead', profile: 'Lead' });
  t.after(() => rejected.kill());
  rejected.send('must not run');
  await assert.rejects(rejected.ready, /Grok.*model/);
  assert.equal(unknown.messages.some(m => m.method === 'session/prompt'), false);
});

test('idea-2976 r2 M2: Grok Lead fails closed on incomplete write permissions but allows reads and valid worktree writes', async t => {
  const request = toolCall => ({ __request: { toolCall, options: GROK_OPTIONS } });
  const tools = [
    request({ kind: 'execute', title: 'run_terminal_command', rawInput: {} }),
    request({ kind: 'execute', title: 'run_terminal_command', rawInput: { command: '   ' } }),
    request({ kind: 'edit', title: 'write_file', rawInput: {} }),
    request({ kind: 'write', title: 'write_file', rawInput: { path: '   ' } }),
    request({ kind: 'delete', title: 'delete_file', rawInput: { path: null } }),
    request({ kind: 'move', title: 'move_file', locations: [] }),
    request({ kind: 'future_write', title: 'mystery', rawInput: {} }),
    request({ title: 'mystery' }),
    request({ kind: 'read', title: 'read_file', rawInput: { path: 'README.md' } }),
    request({ kind: 'search', title: 'grep', rawInput: { query: 'needle' } }),
    request({ kind: 'think', title: 'think' }),
    request({ kind: 'edit', title: 'write_file', locations: [{ path: 'src/ok.js' }] }),
    request({ kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'git status --short' } }),
  ];
  const { start, home, messages, events } = fixture(t, { roleModes: null, tools });
  writeFileSync(join(home, '.git'), 'gitdir: ../main/.git/worktrees/unit\n'); // repoKind: linked worktree
  const handle = start({ role: 'lead', profile: 'Lead' }, 'grok-4.7');
  t.after(() => handle.kill());
  handle.send('lead turn');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  const replies = messages.filter(m => !m.method && m.result?.outcome);
  assert.deepEqual(replies.map(m => m.result.outcome.optionId), [...Array(8).fill('ro'), ...Array(5).fill('ao')]);
  assert.equal(events.filter(e => e.type === 'warning' && /no readable command/.test(e.message)).length, 2);
  assert.equal(events.filter(e => e.type === 'warning' && /no usable destination/.test(e.message)).length, 4);
  assert.equal(events.filter(e => e.type === 'warning' && /unknown or missing tool kind/.test(e.message)).length, 2);
});

test('idea-2976 r5 H1: Grok Lead move permissions require and check both endpoints', async t => {
  const request = toolCall => ({ __request: { toolCall, options: GROK_OPTIONS } });
  const tools = [
    request({ kind: 'move', title: 'move_file', locations: [{ path: 'docs/a.md' }] }),
    request({ kind: 'move', title: 'move_file', rawInput: { path: 'docs/a.md' }, locations: [{ path: 'docs/a.md' }] }),
    request({ kind: 'move', title: 'move_file', rawInput: { path: 'docs/a.md', destination: 'src/blocked.ts' } }),
    request({ kind: 'move', title: 'move_file', rawInput: { source: 'src/blocked.ts', destination: 'docs/a.md' } }),
    request({ kind: 'move', title: 'move_file', rawInput: { source: 'docs/a.md', destination: 'docs/b.md' } }),
  ];
  const { start, home, messages, events } = fixture(t, { roleModes: null, tools });
  mkdirSync(join(home, '.git'));
  mkdirSync(join(home, 'src'));
  mkdirSync(join(home, 'docs'));
  const handle = start({ role: 'lead', profile: 'Lead' }, 'grok-4.7');
  t.after(() => handle.kill());
  handle.send('lead turn');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  const replies = messages.filter(m => !m.method && m.result?.outcome);
  assert.deepEqual(replies.map(m => m.result.outcome.optionId), ['ro', 'ro', 'ro', 'ro', 'ao']);
  assert.equal(events.filter(e => e.type === 'warning' && /no usable destination/.test(e.message)).length, 2);
  assert.equal(events.filter(e => e.type === 'warning' && /source-guard R17/.test(e.message)).length, 2);
});

test('idea-2976 r3 H1: Grok Lead enforces R17 by ACP kind and denies unknown kinds', async t => {
  const request = toolCall => ({ __request: { toolCall, options: GROK_OPTIONS } });
  const tools = [
    request({ kind: 'execute', name: 'custom_runner', title: 'custom_runner', rawInput: { command: 'echo x > src/foo.ts' } }),
    request({ kind: 'edit', name: 'custom_patcher', title: 'custom_patcher', rawInput: { path: 'src/foo.ts' } }),
    request({ kind: 'mystery', title: 'custom_patcher', rawInput: { path: 'docs/foo.md' } }),
    request({ title: 'custom_patcher', rawInput: { path: 'docs/foo.md' } }),
    request({ kind: 'edit', title: 'write_file', rawInput: { path: 'docs/foo.md' } }),
  ];
  const { start, home, messages, events } = fixture(t, { roleModes: null, tools });
  mkdirSync(join(home, '.git'));
  mkdirSync(join(home, 'src'));
  mkdirSync(join(home, 'docs'));
  const handle = start({ role: 'lead', profile: 'Lead' }, 'grok-4.7');
  t.after(() => handle.kill());
  handle.send('lead turn');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  const replies = messages.filter(m => !m.method && m.result?.outcome);
  assert.deepEqual(replies.map(m => m.result.outcome.optionId), ['ro', 'ro', 'ro', 'ro', 'ao']);
  assert.equal(events.filter(e => e.type === 'warning' && /source-guard R17/.test(e.message)).length, 2);
  assert.equal(events.filter(e => e.type === 'warning' && /unknown or missing tool kind/.test(e.message)).length, 2);
});

test('idea-2976 r3 M1: Grok Lead denies permissions until model selection makes the session ready', async t => {
  const startupTools = [{ kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'vs who lead' } }];
  const { start, messages, events } = fixture(t, { roleModes: null, current: 'grok-4.6', startupTools });
  const handle = start({ role: 'lead', profile: 'Lead' }, 'grok-4.7');
  t.after(() => handle.kill());
  await handle.ready;
  await new Promise(resolve => setImmediate(resolve));
  const replies = messages.filter(m => !m.method && m.result?.outcome);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0].result.outcome, { outcome: 'selected', optionId: 'ro' });
  assert.ok(events.some(e => e.type === 'warning' && /before the session was ready/.test(e.message)));
});

test('idea-2976: explicit Grok Lead resolves cleanly while default Lead never selects grok', () => {
  // Default Lead never selects grok or grok-sub, even when every other lead provider is capped.
  const def = resolveRoute({ role: 'lead' });
  assert.notEqual(def.provider, GROK_SUB_POOL);
  assert.notEqual(def.provider, 'grok');
  assert.ok(!def.walk.includes(GROK_SUB_POOL));
  assert.ok(!def.walk.includes('grok'));
  const allCapped = resolveRoute({ role: 'lead', caps: ['antigravity-cli', 'claude', 'codex'] });
  assert.notEqual(allCapped.provider, GROK_SUB_POOL);
  assert.notEqual(allCapped.provider, 'grok');

  // Active-model explicit pins resolve cleanly for both "Lead" and "lead", and for "grok" and "grok-sub".
  for (const role of ['Lead', 'lead']) {
    for (const explicit of [
      { provider: 'grok' },
      { provider: 'grok', model: 'grok-4.7' },
      { provider: 'grok-sub', model: 'grok-4.7' },
      { provider: 'grok-sub', model: 'grok-sub/grok-4.7' },
    ]) {
      const r = resolveRoute({ role, explicit });
      assert.equal(r.provider, GROK_SUB_POOL, `${role} ${JSON.stringify(explicit)}`);
      assert.equal(r.reason, 'explicit');
      assert.equal(r.role, 'lead');
      assert.ok(r.model?.includes('grok-4.7'));
    }
  }
  for (const model of ['grok-4.6', 'grok-4.5']) {
    const r = resolveRoute({ role: 'lead', explicit: { provider: 'grok', model } });
    assert.equal(r.reason, 'inactive-or-role-tier', model);
    assert.equal(r.provider, undefined, model);
  }
  const spawned = roleSpawnProfile('lead', { override: { provider: 'grok', model: 'grok-4.7' } });
  assert.equal(spawned.profile?.provider, 'grok');
  assert.equal(spawned.profile?.model, 'grok-4.7');
  assert.equal(spawned.profile?.role, 'lead');
  assert.equal(spawned.refusal, undefined);

  // brainstorm and non-Review/Pre-check workers are still rejected for grok.
  for (const role of ['brainstorm', 'implement', 'planner']) {
    const r = resolveRoute({ role, explicit: { provider: 'grok', model: 'grok-4.7' } });
    assert.equal(r.reason, 'inactive-or-role-tier', role);
    assert.equal(r.provider, undefined, role);
  }
});

for (const meta of [review, { labels: { role: 'worker', profile: 'Pre-check' } }]) {
  test(`Grok ${meta.profile ?? meta.labels.profile} in a readOnlyModes role forces ask before prompt and cancels permission requests`, async t => {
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

// idea-2839 (1219C-G): Review/Pre-check run Grok's default mode (shell on) under the owner's 12-18 posture.
const git = (cwd, args, env = process.env) => spawnSync('git', args, { cwd, env, encoding: 'utf8' });
const GIT_ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };

test('Grok Review and Pre-check resolve to default mode with no ask lock', async t => {
  assert.deepEqual(PROVIDERS.grok.roleModes, { review: 'default', 'pre-check': 'default' });
  assert.deepEqual(PROVIDERS.grok.readOnlyModes, ['ask']);
  assert.equal(ROLE_TABLE.review.modes[GROK_SUB_POOL].modeId, 'default');
  for (const meta of [review, { labels: { role: 'worker', profile: 'Pre-check' } }]) {
    const { start, messages, events, calls } = fixture(t, { roleModes: null, tools: [] });
    const handle = start({ ...meta, acpMode: 'ask' });
    t.after(() => handle.kill());
    handle.send('review');
    await handle.ready;
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(!messages.some(m => m.method === 'session/set_mode'), 'already in default: no set_mode');
    assert.ok(messages.some(m => m.method === 'session/prompt'));
    assert.deepEqual(events.find(e => e.type === 'session')?.modes, ['default']);
    assert.deepEqual(messages[1].params.mcpServers, []);
    assert.equal(calls[0].opts.env.VS_GIT_READ_ONLY, '1');
    assert.equal(calls[0].opts.env.VS_ROLE, 'worker');
    // 1219C-G grok r3 H1: the generated read-only shim is first on PATH, whatever the env flag says later.
    const first = calls[0].opts.env.PATH.split(':')[0];
    assert.equal(dirname(dirname(first)), READ_ONLY_SHIM_ROOT);
    assert.ok(isGitShimDir(first));
  }
});

test('Grok Review in default mode allows reads and tests, denies edits, checkout writes and git writes', async t => {
  const tools = [
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'npm test -- test/x.test.mjs' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'git status && git log --oneline -3 && git diff HEAD~1' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'npx tsc --noEmit 2>/dev/null' } },
    { kind: 'read', title: 'read_file', rawInput: { path: 'README.md' } },
    // idea-2832 slice 2: validated GET fetch and titled read commands (omitted kind) pass; explicit null/empty/unknown kind fails closed.
    { kind: 'fetch', title: 'web', rawInput: { url: 'https://example.com', method: 'GET' } },
    { title: 'run_terminal_command', rawInput: { command: 'git status' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'git commit -am fix' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'cd sub && git -C .. add -A' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'git push origin HEAD' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'echo test > out.txt' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: 'rm -rf server' } },
    { kind: 'edit', title: 'ApplyPatchInput' },
    { kind: 'write', title: 'write_file', rawInput: { path: 'x.js' } },
    // 1219C-G review M1 / idea-2832 slice 2: only read/search/execute/validated-fetch kinds are granted; missing, null, empty, or unknown kinds are denied.
    undefined, {}, { kind: 'unknown', title: 'future_tool' }, { kind: 'fetch', title: 'web' }, { kind: 'other', title: 'x' },
    { kind: null, title: 'run_terminal_command', rawInput: { command: 'git status' } },
    // L2: every command shape the tool-call log reads is judged; an execute with no readable command is denied.
    { kind: 'execute', title: 'run_terminal_command', rawInput: { CommandLine: 'git commit -am x' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { cmd: 'echo x > out.txt' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: 'git reset --hard' },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: ['git', 'checkout', '-b', 'x'] } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: {} },
    { kind: 'execute', title: 'run_terminal_command' },
    { kind: 'execute', name: 'read_file', title: 'run_terminal_command', rawInput: { command: 'git fetch origin' } },
    { kind: 'read', title: 'write_file', rawInput: { path: 'x.js' } },
  ];
  // Reads also allowed in the other command shapes (listed after the denials so the split stays a prefix check).
  tools.unshift(
    { kind: 'search', title: 'grep', rawInput: { pattern: 'x' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { CommandLine: 'git log -3' } },
    { kind: 'execute', title: 'run_terminal_command', rawInput: 'git diff HEAD' },
    { kind: 'execute', title: 'run_terminal_command', rawInput: { command: ['git', 'show', 'HEAD:a b'] } },
  );
  const allowed = 10;
  const { start, messages, events, home } = fixture(t, { roleModes: null, tools });
  assert.equal(git(home, ['init', '-q']).status, 0);
  const handle = start(review);
  t.after(() => handle.kill());
  handle.send('review');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  const answers = messages.filter(m => !m.method && m.result?.outcome).map(m => m.result.outcome);
  assert.equal(answers.length, tools.length);
  assert.deepEqual(answers.slice(0, allowed), Array(allowed).fill({ outcome: 'selected', optionId: 'once' }));
  assert.deepEqual(answers.slice(allowed), Array(tools.length - allowed).fill({ outcome: 'cancelled' }));
  const warnings = events.filter(e => e.type === 'warning').map(e => e.message);
  assert.ok(warnings.some(w => /refused `git commit`/.test(w)), warnings.join('\n'));
  assert.ok(warnings.some(w => /cannot edit files/.test(w)));
  assert.ok(warnings.some(w => /cannot write inside a checkout/.test(w)));
  assert.ok(warnings.some(w => /refused a `missing` tool request/.test(w)), warnings.join('\n'));
  assert.ok(warnings.some(w => /refused a `unknown` tool request/.test(w)));
  assert.ok(warnings.some(w => /no readable command/.test(w)));
  for (const label of ['git reset', 'git checkout', 'git fetch']) assert.ok(warnings.some(w => w.includes(`refused \`${label}`)), label);
});

test('1219C-G sol M1: Grok Review grants only allow_once, and only for its own session', async t => {
  const read = { kind: 'read', title: 'read_file', rawInput: { path: 'README.md' } };
  const tools = [
    read, // control: allow_once offered, own session
    { __request: { toolCall: read, options: [{ optionId: 'always', kind: 'allow_always' }] } },
    { __request: { toolCall: read, options: [] } },
    { __request: { toolCall: read, sessionId: 'another' } },
    { __request: { toolCall: read, sessionId: undefined } },
    { __request: { toolCall: read, sessionId: null } },
    // idea-2913: with no allow_once on offer the request is refused, and a reject_once option makes that a reject, not a cancel.
    { __request: { toolCall: read, options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }] } },
  ];
  const { start, messages, events } = fixture(t, { roleModes: null, tools });
  const handle = start(review);
  t.after(() => handle.kill());
  handle.send('review');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  const answers = messages.filter(m => !m.method && m.result?.outcome).map(m => m.result.outcome);
  assert.equal(answers.length, tools.length);
  assert.deepEqual(answers[0], { outcome: 'selected', optionId: 'once' });
  for (const a of answers.slice(1, -1)) assert.deepEqual(a, { outcome: 'cancelled' });
  assert.deepEqual(answers.at(-1), { outcome: 'selected', optionId: 'no' });
  assert.match(messages.filter(m => !m.method && m.result?.outcome).at(-1).result._meta?.['vibesquad/denyReason'] ?? '', /only allow_once/);
  assert.equal(events.filter(e => e.type === 'permission' && e.phase === 'resolved').at(-1)?.outcome, 'rejected');
  assert.equal(events.filter(e => e.type === 'warning' && /another session/.test(e.message)).length, 3);
});

// idea-2913: the option set Grok sends with every request. A refused call has to answer reject_once: ACP "cancelled"
// cancels the prompt turn, so one off-allowlist command (`vs who lead`, `unset ...; git log`) ended the Review NO-VERDICT.
const GROK_OPTIONS = [
  { optionId: 'aa', kind: 'allow_always', name: 'Always allow' }, { optionId: 'ao', kind: 'allow_once', name: 'Allow' },
  { optionId: 'ro', kind: 'reject_once', name: 'Reject' }, { optionId: 'ra', kind: 'reject_always', name: 'Always reject' },
];
const grokAsk = (command, options = GROK_OPTIONS) => ({ __request: {
  toolCall: { kind: 'execute', title: 'run_terminal_command', rawInput: { command } }, options } });

test('idea-2913: a refused Grok Review command answers reject_once, the turn goes on, and the command never runs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vs-grok-2913-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const vsMarker = join(dir, 'vs-ran');
  const fsmonitorHits = join(dir, 'fsmonitor-hits');
  writeFileSync(join(bin, 'vs'), `#!/bin/sh\ntouch '${vsMarker}'\n`, { mode: 0o755 });
  const helper = join(bin, 'fsmonitor');
  writeFileSync(helper, `#!/bin/sh\necho "$*" >> '${fsmonitorHits}'\nexit 1\n`, { mode: 0o755 });
  // Grok's agent shell hands every command an ambient env-config set; this one would run a helper on `git status`.
  const ambient = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: helper };
  const runLog = join(dir, 'ran');
  const refused = ['vs who lead', 'unset GIT_CONFIG_COUNT; git log', `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=${helper} git status`];
  const allowed = ['git log --oneline -1', 'git status --short'];
  const tools = [...refused.map(c => grokAsk(c)), ...allowed.map(c => grokAsk(c)),
    { __request: { toolCall: { kind: 'read', title: 'read_file', rawInput: { path: 'README.md' } }, options: GROK_OPTIONS } }];
  const { start, messages, events, home } = fixture(t, { roleModes: null, tools, runLog, env: { PATH: `${bin}:${base.PATH}`, ...ambient } });
  for (const args of [['init', '-q'], ['commit', '-q', '--allow-empty', '-m', 'base']]) {
    const r = git(home, args, { ...process.env, ...GIT_ID });
    assert.equal(r.status, 0, r.stderr);
  }
  // Control: outside the read-only shim the ambient set does run the helper, so the absent hits below mean something.
  assert.equal(git(home, ['status', '--short'], { ...process.env, ...ambient }).status, 0);
  assert.ok(existsSync(fsmonitorHits), 'control: ambient core.fsmonitor runs without the read-only shim');
  rmSync(fsmonitorHits);
  const handle = start(review);
  t.after(() => handle.kill());
  handle.send('review');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 300));
  const replies = messages.filter(m => !m.method && m.result?.outcome);
  assert.equal(replies.length, tools.length, 'every request in the turn is answered');
  for (const r of replies.slice(0, refused.length)) {
    assert.deepEqual(r.result.outcome, { outcome: 'selected', optionId: 'ro' });
    assert.match(r.result._meta?.['vibesquad/denyReason'] ?? '', /vs review read-only|read-only/i);
  }
  for (const r of replies.slice(refused.length)) assert.deepEqual(r.result, { outcome: { outcome: 'selected', optionId: 'ao' } });
  assert.ok(!replies.some(r => ['ra', 'aa'].includes(r.result.outcome.optionId)), 'never reject_always or allow_always');
  assert.equal(events.find(e => e.type === 'turn_done')?.stopReason, 'end_turn');
  const resolved = events.filter(e => e.type === 'permission' && e.phase === 'resolved').map(e => e.outcome);
  assert.deepEqual(resolved, [...Array(refused.length).fill('rejected'), ...Array(tools.length - refused.length).fill('selected')]);
  // The peer ran only the allowed commands; the refused ones never ran.
  assert.deepEqual(readFileSync(runLog, 'utf8').trim().split('\n'), allowed);
  assert.equal(existsSync(vsMarker), false, '`vs who lead` never ran');
  assert.equal(existsSync(fsmonitorHits), false, 'no env-config helper ran');
  // The first prompt tells the model that a rejection is the runner's allowlist, not a person.
  const note = acp.READ_ONLY_DENY_NOTE;
  assert.equal(typeof note, 'string');
  const prompt = messages.find(m => m.method === 'session/prompt').params.prompt.map(b => b.text ?? '').join('');
  assert.ok(prompt.includes(note), 'first prompt carries READ_ONLY_DENY_NOTE');
  assert.match(note, /not a person/);
});

test('idea-2913: a deny never picks reject_always and is still cancelled with no reject_once on offer', async t => {
  const command = 'vs who lead';
  const tools = [
    grokAsk(command, [{ optionId: 'ra', kind: 'reject_always' }, { optionId: 'ro', kind: 'reject_once' }, { optionId: 'ao', kind: 'allow_once' }]),
    grokAsk(command, [{ optionId: 'ra', kind: 'reject_always' }, { optionId: 'ao', kind: 'allow_once' }]),
    grokAsk(command, [{ optionId: 'ao', kind: 'allow_once' }, { optionId: 'aa', kind: 'allow_always' }]),
    grokAsk(command, []),
    grokAsk('git status', GROK_OPTIONS),
  ];
  const { start, messages, events } = fixture(t, { roleModes: null, tools });
  const handle = start(review);
  t.after(() => handle.kill());
  handle.send('review');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  const answers = messages.filter(m => !m.method && m.result?.outcome).map(m => m.result.outcome);
  assert.deepEqual(answers, [
    { outcome: 'selected', optionId: 'ro' }, { outcome: 'cancelled' }, { outcome: 'cancelled' }, { outcome: 'cancelled' },
    { outcome: 'selected', optionId: 'ao' },
  ]);
  assert.equal(events.find(e => e.type === 'turn_done')?.stopReason, 'end_turn');
});

// idea-2916 L2 (Grok rn-84ef4d0aef4e): a deny answers reject_once only by an id that names that option alone: a non-empty
// string no other option carries. An id shared with allow_once (the provider would read it as the allow), a missing, null,
// empty or non-string id is answered cancelled. Only `kind` counts: an option named "Reject" whose kind is allow is never picked.
test('idea-2916 L2: a deny picks reject_once only by a unique non-empty string optionId, else cancelled', async t => {
  const command = 'vs who lead';
  const tools = [
    grokAsk(command, [{ optionId: 'x', kind: 'allow_once' }, { optionId: 'x', kind: 'reject_once' }]),
    grokAsk(command, [{ optionId: 'x', kind: 'reject_once' }, { optionId: 'x', kind: 'allow_always' }]),
    grokAsk(command, [{ kind: 'reject_once' }, { optionId: 'ao', kind: 'allow_once' }]),
    grokAsk(command, [{ optionId: null, kind: 'reject_once' }, { optionId: 'ao', kind: 'allow_once' }]),
    grokAsk(command, [{ optionId: '', kind: 'reject_once' }, { optionId: 'ao', kind: 'allow_once' }]),
    grokAsk(command, [{ optionId: 7, kind: 'reject_once' }, { optionId: 'ao', kind: 'allow_once' }]),
    grokAsk(command, [{ optionId: 'rej', kind: 'allow_once', name: 'Reject' }, { optionId: 'ra', kind: 'reject_always', name: 'Reject' }]),
    // A colliding first reject_once does not hide a clean one after it.
    grokAsk(command, [{ optionId: 'x', kind: 'allow_once' }, { optionId: 'x', kind: 'reject_once' }, { optionId: 'ro', kind: 'reject_once' }]),
    grokAsk('git status', GROK_OPTIONS),
  ];
  const { start, messages, events } = fixture(t, { roleModes: null, tools });
  const handle = start(review);
  t.after(() => handle.kill());
  handle.send('review');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  const answers = messages.filter(m => !m.method && m.result?.outcome).map(m => m.result.outcome);
  const cancelled = { outcome: 'cancelled' };
  assert.deepEqual(answers, [
    cancelled, cancelled, cancelled, cancelled, cancelled, cancelled, cancelled,
    { outcome: 'selected', optionId: 'ro' }, { outcome: 'selected', optionId: 'ao' },
  ]);
  assert.equal(events.find(e => e.type === 'turn_done')?.stopReason, 'end_turn');
});

test('idea-2913: strict ask mode gets no READ_ONLY_DENY_NOTE', async t => {
  const { start, messages } = fixture(t, { tools: [grokAsk('vs who lead')] });
  const handle = start(review);
  t.after(() => handle.kill());
  handle.send('review');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(messages.find(m => m.method === 'session/set_mode')?.params.modeId, 'ask');
  const prompt = messages.find(m => m.method === 'session/prompt').params.prompt.map(b => b.text ?? '').join('');
  assert.ok(prompt.includes('review'));
  assert.doesNotMatch(prompt, /VibeSquad read-only worker/);
  // Strict mode denies every request; with reject_once on offer that is a reject too.
  assert.deepEqual(messages.filter(m => !m.method && m.result?.outcome).map(m => m.result.outcome), [{ outcome: 'selected', optionId: 'ro' }]);
});

test('Grok Review on win32 stays in the strict ask path (no git shim there)', async t => {
  const { start, messages, events } = fixture(t, { roleModes: null, platform: 'win32' });
  const handle = start(review);
  t.after(() => handle.kill());
  handle.send('review');
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(messages.find(m => m.method === 'session/set_mode')?.params.modeId, 'ask');
  const answers = messages.filter(m => !m.method && m.result?.outcome).map(m => m.result.outcome);
  assert.equal(answers.length, FIXTURE_TOOLS.length);
  assert.ok(answers.every(a => a.outcome === 'cancelled'));
  assert.ok(events.some(e => e.type === 'warning' && /cannot grant ACP tool permissions/.test(e.message)));
  // Control: the same fixture on linux runs default mode and sends no set_mode.
  const linux = fixture(t, { roleModes: null, tools: [] });
  const other = linux.start(review);
  t.after(() => other.kill());
  other.send('review');
  await other.ready;
  assert.ok(!linux.messages.some(m => m.method === 'session/set_mode'));
});

test('a git commit from Grok Review is refused by the worker git shim, even in a linked worktree', async t => {
  const { start, calls, home } = fixture(t, { roleModes: null, tools: [] });
  const main = join(home, 'repo');
  const wt = join(home, 'wt');
  for (const args of [['init', '-q', main], ['-C', main, 'commit', '-q', '--allow-empty', '-m', 'base'], ['-C', main, 'worktree', 'add', '-q', wt]]) {
    const r = git(home, args, { ...process.env, ...GIT_ID });
    assert.equal(r.status, 0, r.stderr);
  }
  // The adapter puts the generated read-only git shim first on PATH (1219C-G grok r3): the env it hands the agent is the gate.
  const handle = start(review);
  t.after(() => handle.kill());
  await handle.ready;
  const env = { ...calls[0].opts.env, ...GIT_ID };
  assert.equal(env.VS_GIT_READ_ONLY, '1');
  // The worker's shell cannot switch it off: clearing or changing the flag, env -i, or its own VS_GIT_GUARD_NODE.
  for (const prefix of ['env -u VS_GIT_READ_ONLY', 'VS_GIT_READ_ONLY=0', 'env -i PATH="$PATH"', 'VS_GIT_GUARD_NODE=/bin/true', 'unset VS_GIT_READ_ONLY;']) {
    const r = spawnSync('sh', ['-c', `${prefix} git commit --allow-empty -m bypass`], { cwd: wt, env, encoding: 'utf8' });
    assert.equal(r.status, 128, `${prefix}: ${r.stderr}`);
    assert.match(r.stderr, /vs review read-only: refused `git commit`/, prefix);
  }
  const commit = git(wt, ['commit', '--allow-empty', '-m', 'review edit'], env);
  assert.equal(commit.status, 128);
  assert.match(commit.stderr, /vs review read-only: refused `git commit`/);
  for (const args of [['add', '-A'], ['branch', 'x'], ['tag', 'v1'], ['stash'], ['push', 'origin', 'HEAD'], ['reset'],
    ['reset', 'HEAD'], ['checkout', '-b', 'feat'], ['switch', '-c', 'feat2'], ['update-ref', 'refs/tags/x', 'HEAD'],
    ['fetch', 'origin'], ['-c', 'core.pager=touch /x', 'log']]) {
    const r = git(wt, args, env);
    assert.equal(r.status, 128, args.join(' '));
    assert.match(r.stderr, /vs review read-only/, args.join(' '));
  }
  for (const args of [['status', '--short'], ['log', '--oneline'], ['branch', '--show-current'], ['diff', 'HEAD'], ['config', 'user.name'],
    ['rev-parse', 'HEAD'], ['-C', '.', 'ls-files'], ['-c', 'color.ui=never', 'show', '--stat']]) {
    const r = git(wt, args, env);
    assert.ok([0, 1].includes(r.status), `${args.join(' ')}: exit ${r.status} ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /vs review read-only/, args.join(' '));
  }
  assert.equal(git(wt, ['log', '--oneline'], env).stdout.trim().split('\n').length, 1);
  assert.equal(git(wt, ['for-each-ref', '--format=%(refname)', 'refs/tags'], env).stdout, '', 'no tag was written');
  assert.equal(git(wt, ['rev-parse', '--abbrev-ref', 'HEAD'], env).stdout.trim(), 'wt', 'HEAD did not move');
  // Control: the same worker without the read-only shim may commit in its linked worktree (R17 only guards main).
  const writer = applyGitShim({ ...env }, { worker: true });
  delete writer.VS_GIT_READ_ONLY;
  assert.ok(!writer.PATH.includes(READ_ONLY_SHIM_ROOT), 'applyGitShim strips the read-only shim like any shim copy');
  assert.equal(git(wt, ['commit', '-q', '--allow-empty', '-m', 'writer'], writer).status, 0);
});

test('1219C-G sol H3: the read-only git shim turns off textconv, diff.external, GIT_EXTERNAL_DIFF and signature checks', t => {
  const home = mkdtempSync(join(tmpdir(), 'vs-grok-textconv-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const main = join(home, 'repo');
  const wt = join(home, 'wt');
  const hits = join(home, 'hits');
  const helper = join(home, 'helper.sh');
  writeFileSync(helper, `#!/bin/sh\necho "$0 $#" >> '${hits}'\ncat "$1" 2>/dev/null\nexit 0\n`, { mode: 0o755 });
  const setup = { ...process.env, ...GIT_ID };
  for (const args of [['init', '-q', main], ['-C', main, 'config', 'diff.conv.textconv', helper],
    ['-C', main, 'config', 'diff.external', helper], ['-C', main, 'config', 'log.showSignature', 'true'],
    ['-C', main, 'config', 'gpg.program', helper]]) assert.equal(git(home, args, setup).status, 0, args.join(' '));
  writeFileSync(join(main, '.gitattributes'), '*.x diff=conv\n');
  writeFileSync(join(main, 'f.x'), 'a\n');
  for (const args of [['add', '.'], ['commit', '-q', '-m', 'one']]) assert.equal(git(main, args, setup).status, 0);
  writeFileSync(join(main, 'f.x'), 'b\n');
  assert.equal(git(main, ['commit', '-q', '-am', 'two'], setup).status, 0);
  assert.equal(git(main, ['worktree', 'add', '-q', wt], setup).status, 0);
  writeFileSync(join(wt, 'f.x'), 'c\n');
  const reads = [['diff'], ['diff', 'HEAD~1'], ['log', '-p', '-1'], ['show', 'HEAD'], ['show', 'HEAD:f.x'], ['blame', 'f.x'],
    ['annotate', 'f.x'], ['-C', '.', '-c', 'color.ui=never', 'log', '-p', '-2', '--', 'f.x'], ['diff', '--text', 'HEAD']];
  const workerEnv = applyGitShim({ ...process.env, ...GIT_ID, VS_ROLE: 'worker', GIT_EXTERNAL_DIFF: helper }, { worker: true });
  const env = applyReadOnlyGitShim({ ...workerEnv });
  const hitCount = () => { try { return readFileSync(hits, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
  for (const args of reads) {
    const before = hitCount();
    const r = git(wt, args, env);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.equal(hitCount(), before, `no helper ran for git ${args.join(' ')}`);
  }
  assert.match(git(wt, ['show', 'HEAD:f.x'], env).stdout, /^b$/m, 'raw blob, no textconv');
  // Help still works: git only turns --help right after the subcommand into `git help`.
  assert.equal(git(wt, ['diff', '-h'], env).status, 129);
  // Control: without the read-only shim the same reads run the helpers.
  const writer = workerEnv;
  for (const args of [['diff'], ['log', '-p', '-1'], ['blame', 'f.x']]) {
    const before = hitCount();
    git(wt, args, writer);
    assert.ok(hitCount() > before, `control: a helper runs for git ${args.join(' ')}`);
  }
});

test('readOnlyGitWrite is a fail-closed allowlist: writes, fetch and plumbing refused, reads pass', () => {
  const lookup = () => null;
  const label = (argv, opts = {}) => readOnlyGitWrite(argv, { cwd: tmpdir(), env: {}, lookup, ...opts });
  for (const argv of [['commit', '-m', 'x'], ['add', '.'], ['push'], ['reset', '--hard'], ['stash'], ['branch', 'new'],
    ['branch', '-D', 'old'], ['tag', 'v1'], ['tag', '-d', 'v1'], ['config', 'user.name', 'x'], ['config', '--unset', 'x'],
    ['worktree', 'add', 'x'], ['remote', 'add', 'o', 'u'], ['notes', 'add'], ['symbolic-ref', 'HEAD', 'refs/heads/x'],
    ['hash-object', '-w', 'f'], ['-C', 'x', 'merge', 'y'], ['rebase', 'main'], ['cherry-pick', 'a'],
    // 1219C-G review H1/L1: the R17 leftovers and plumbing.
    ['reset'], ['reset', 'HEAD'], ['reset', '--', 'a'], ['checkout', '-b', 'feat'], ['checkout', 'master'], ['checkout', '--', 'a'],
    ['switch', 'master'], ['switch', '-c', 'x'], ['update-ref', 'refs/tags/x', 'abc'], ['update-ref', 'refs/notes/x', 'abc'],
    ['fetch'], ['fetch', 'origin'], ['pull'], ['commit-tree', 'abc', '-m', 'x'], ['hash-object', '-tw', 'f'],
    ['update-index', '--add', 'f'], ['read-tree', 'HEAD'], ['write-tree'], ['notes', 'list'], ['replace', 'a', 'b'], ['gc'],
    ['prune'], ['restore', 'a'], ['clean', '-n'], ['am'], ['apply', 'p'], ['init'], ['clone', 'u'], ['fsck', '--lost-found'],
    ['format-patch', '-1'], ['archive', '-o', 'x.zip', 'HEAD'], ['ls-remote', '--upload-pack=touch x', 'o'], ['submodule', 'update'],
    ['worktree', 'remove', 'x'], ['stash', 'drop'], ['stash', 'pop'], ['reflog', 'expire', '--all'], ['reflog', 'delete', 'x'],
    ['remote', '-v', 'add', 'o', 'u'], ['remote', 'set-url', 'o', 'u'], ['config', 'edit'], ['config', '-e'], ['config', 'set', 'a.b', 'c'],
    ['config', '--add', 'a.b', 'c'], ['config', 'unset', 'a.b'], ['symbolic-ref', '-d', 'HEAD'], ['bisect', 'start'],
    ['log', '--output=x'], ['diff', '--output', 'x'], ['grep', '-O', 'x'], ['grep', '--open-files-in-pager=vi', 'x'],
    ['-c', 'core.pager=touch x', 'log'], ['-c', 'diff.external=sh', 'diff'], ['-c', 'core.fsmonitor=x', 'status'],
    ['-c', 'alias.st=status', 'st'], ['--config-env=core.pager=X', 'log'], ['--exec-path=/x', 'status'],
    ['some-external-tool'], ['lfs', 'push'],
    // 1219C-G grok r2: --help opens a config-chosen viewer (help.format=web, man.<tool>.cmd).
    ['commit', '--help'], ['--help', 'status'], ['help', 'log'],
    // idea-2897 L1: helper-running options on allowlisted reads, `=value` forms and abbreviations git expands.
    ['diff', '--ext-diff'], ['diff', '--ext'], ['diff', '--ext-diff=1', 'HEAD'], ['log', '-p', '--ext-diff'],
    ['show', '--textconv', 'HEAD:a'], ['show', '--textc', 'HEAD:a'], ['log', '-p', '--textconv=1'],
    ['cat-file', '--filters', 'HEAD:a'], ['cat-file', '--filt', 'HEAD:a'], ['cat-file', '--filters=1', 'HEAD:a'],
    ['grep', '--textconv', 'x'], ['blame', '--textconv', 'f'], ['diff-tree', '-p', '--ext-diff', 'HEAD'],
    ['range-diff', '--ext-diff', 'a...b'], ['log', '--outp=x'], ['-c', 'diff.external=sh', 'log', '-p'],
    ['-c', 'diff.x.textconv=sh', 'show'], ['-c', 'filter.x.smudge=sh', 'cat-file', '--filters', 'HEAD:a']]) {
    assert.ok(label(argv), argv.join(' '));
  }
  for (const argv of [['status'], ['log', '-3'], ['diff', 'a..b'], ['show', 'HEAD'], ['branch'], ['branch', '-a'],
    ['branch', '--contains', 'abc'], ['branch', '--show-current'], ['branch', '-vv'], ['tag', '-l', 'v*'], ['tag'],
    ['config', 'user.name'], ['config', '--get', 'x.y'], ['config', '--list'], ['config', '-l'], ['config', 'get', 'a.b'],
    ['worktree', 'list'], ['remote'], ['remote', '-v'], ['remote', 'get-url', 'origin'], ['stash', 'list'], ['stash', 'show'],
    ['reflog'], ['reflog', 'show', 'HEAD'], ['merge-base', 'a', 'b'], ['rev-parse', 'HEAD'],
    ['reset', '-h'], ['symbolic-ref', 'HEAD'], ['symbolic-ref', '--short', 'HEAD'], ['hash-object', 'f'], ['ls-files'],
    ['ls-tree', 'HEAD'], ['cat-file', '-p', 'HEAD'], ['blame', 'f'], ['grep', '-n', 'x'], ['describe', '--tags'],
    ['shortlog', '-sn'], ['for-each-ref'], ['show-ref'], ['name-rev', 'HEAD'], ['rev-list', '--count', 'HEAD'],
    ['diff-tree', '-r', 'HEAD'], ['log', '--oneline', '--output-indicator-new=+'], ['-C', 'sub', 'status'],
    ['--git-dir=/x/.git', 'log'], ['-c', 'color.ui=never', 'log'], ['-c', 'core.quotepath=false', 'ls-files'],
    ['--no-pager', 'diff'], ['--version'], [],
    // idea-2897 L1: plain reads, --no-* forms and exact --text / --filter still pass (1219C-G sol H2: an option-shaped word
    // after `--` no longer does).
    ['diff'], ['log', '-p'], ['log', '-p', '--stat', '-3'], ['diff', '--no-ext-diff', '--no-textconv'], ['diff', '--text'],
    ['rev-list', '--filter=blob:none', 'HEAD'], ['log', '--', 'src/a.js'], ['show', '--stat', 'HEAD']]) {
    assert.equal(label(argv), null, argv.join(' '));
  }
  assert.equal(label(['show', '--textc=1', 'HEAD:a']), 'git show --textc');
  assert.equal(label(['diff', '--output', 'x']), 'git diff --output');
});

// rn-8e0f5a3b7e11 (1219C-G sol): Codex gpt-6.2-sol Tier A review of 7ccc91dc..9bdaae7b.
test('readOnlyGitWrite 1219C-G sol: scoped exact reads, whole-argv scan, gpg, list-mode operands, helper aliases', () => {
  const lookup = () => null;
  const label = (argv, opts = {}) => readOnlyGitWrite(argv, { cwd: tmpdir(), env: {}, lookup, ...opts });
  for (const argv of [
    // H1: cat-file has no exact --text (git resolves it to --textconv); an older cat-file has no --filter (-> --filters).
    ['cat-file', '--text', 'HEAD:a'], ['cat-file', '--text=1', 'HEAD:a'], ['cat-file', '--filter=blob:none', 'HEAD:a'],
    ['ls-tree', '--filter', 'HEAD'], ['diff', '--filter=x'],
    // H2: `--` may be an option's value (log --grep --, diff --no-index), so options after it still count.
    ['log', '--grep', '--', '--output=x'], ['log', '--', '--ext-diff'], ['diff', '--no-index', '--', '--textconv', 'a', 'b'],
    ['show', 'HEAD', '--', '--output=/x'], ['grep', 'x', '--', '-Ovi'],
    // H3: gpg runs for --show-signature (and abbreviations), tag -v, and %G / %(signature) format placeholders.
    ['log', '--show-signature'], ['show', '--show-sig', 'HEAD'], ['log', '--format=%G?'], ['log', '--pretty=format:%GS'],
    ['for-each-ref', '--format=%(signature)'], ['tag', '-v', 'v1'], ['tag', '--verify', 'v1'],
    // H3: range-diff runs textconv even with --no-textconv.
    ['range-diff', 'a...b'], ['range-diff', '--no-textconv', 'a', 'b', 'c'],
    // H4: a formatting option is no list mode: these create a ref.
    ['branch', '--format=x', 'new'], ['branch', '--sort=x', 'new'], ['branch', '--sort', 'x', 'new'], ['branch', '--color', 'new'],
    ['branch', '--color=always', 'new'], ['branch', '-v', 'new'], ['branch', '-vv', 'new'], ['branch', '--no-color', 'new'],
    ['branch', '--column', 'new'], ['branch', '--abbrev=4', 'new'], ['branch', '--no-abbrev', 'new'], ['branch', '-i', 'new'],
    ['branch', '--omit-empty', 'new'], ['branch', '--show-current', 'new'], ['branch', '--format', 'x', 'new'],
    ['tag', '--sort=x', 'new'], ['tag', '--format=x', 'new'], ['tag', '--color', 'new'], ['tag', '--column', 'new'],
    ['tag', '-i', 'new'], ['tag', '--sort', 'x', 'new'], ['branch', '--li', 'new']]) {
    assert.ok(label(argv), argv.join(' '));
  }
  for (const argv of [
    ['diff', '--text'], ['log', '-p', '--text'], ['show', '--text', 'HEAD'], ['grep', '--text', 'x'], ['blame', '--text', 'f'],
    ['diff-tree', '--text', '-p', 'HEAD'], ['rev-list', '--filter=blob:none', '--objects', 'HEAD'], ['log', '--filter=blob:none'],
    ['log', '--format=%H %s'], ['for-each-ref', '--format=%(refname)'], ['log', '--', 'src'],
    ['branch', '--list', 'feat*'], ['branch', '-l', 'feat*'], ['branch', '--format=%(refname)', '--list', 'x*'],
    ['branch', '--contains', 'HEAD'], ['branch', '--contains', 'HEAD', 'feat*'], ['branch', '--merged', 'HEAD', 'x*'],
    ['branch', '--points-at', 'HEAD'], ['branch', '--sort', 'refname'], ['branch', '--sort=-committerdate', '-v'],
    ['branch', '-a'], ['branch', '-r', '-v'], ['branch', '-a', 'x'], ['branch', '--color'], ['branch', '--format=%(refname)'],
    ['tag', '-l', 'v*'], ['tag', '-n', 'v*'], ['tag', '-n3', 'v*'], ['tag', '--contains', 'HEAD', 'v*'], ['tag', '--sort=v:refname'],
    ['tag', '--points-at', 'HEAD'], ['tag', '--list', '--format=%(refname)', 'v*']]) {
    assert.equal(label(argv), null, argv.join(' '));
  }
  // H3: the shim adds --no-textconv etc. after the subcommand word it sees, so an alias for a diff/log reader is refused.
  // 1219C-G grok r2: every alias is refused (the plan adds its options after the subcommand word git runs).
  const helperAliases = { lg: 'log -p', d: 'diff', st: 'status -s', l: '-c color.ui=never log' };
  const helperLookup = (globals, sub) => helperAliases[sub] ?? null;
  for (const sub of ['lg', 'd', 'l', 'st']) assert.match(label([sub], { lookup: helperLookup }), /an alias for git (log|diff|status)/, sub);
  // GIT_DIR in the env does not change the verdict; aliases resolve as git does.
  assert.equal(label(['status'], { env: { GIT_DIR: '/x/.git' } }), null);
  assert.ok(label(['commit'], { env: { GIT_DIR: '/x/.git' } }));
  const aliases = { st: 'status -s', ci: 'commit', co: 'checkout', rr: '-c core.pager=x log', sh: '!touch x', up: 'fetch --all' };
  const aliasLookup = (globals, sub) => aliases[sub] ?? null;
  for (const sub of ['st', 'ci', 'co', 'rr', 'sh', 'up']) assert.ok(label([sub], { lookup: aliasLookup }), sub);
});

// 1219C-G grok r2 (rn-b4e6ed9ea871 H1/H2): global options, env and read forms that reach a helper; the shim's plan.
test('readOnlyGitWrite 1219C-G grok r2: attached -c, config env, status -v, help; stash show -p and hash-object --path read', () => {
  const lookup = () => null;
  const label = (argv, opts = {}) => readOnlyGitWrite(argv, { cwd: tmpdir(), env: {}, lookup, ...opts });
  for (const argv of [['-ccore.fsmonitor=x', 'status'], ['-ccolor.ui=never', 'log'], ['--config-env', 'core.pager=HOME', 'log'],
    ['-p', 'log'], ['--paginate', 'status'], ['status', '-v'], ['status', '-vv'], ['status', '--verbose'], ['status', '-sv'],
    ['status', '--ignore-submodules=none'], ['diff', '--submodule=diff'], ['describe', '--dirty'], ['describe', '--broken'],
    ['-c', 'core.hooksPath=/x', 'status'], ['-c', 'alias.x=status', 'x'], ['-c', 'gpg.program=x', 'log'], ['-c']]) {
    assert.ok(label(argv), argv.join(' '));
  }
  for (const env of [{ GIT_CONFIG_COUNT: '1' }, { GIT_CONFIG_KEY_0: 'core.fsmonitor' }, { GIT_CONFIG_VALUE_0: 'x' },
    { GIT_CONFIG_PARAMETERS: "'a.b'='c'" }, { GIT_CONFIG: '/x' }, { GIT_CONFIG_GLOBAL: '/x' }, { GIT_CONFIG_SYSTEM: '/x' },
    { GIT_EXEC_PATH: '/x' }, { GIT_TRACE: '1' }, { GIT_INDEX_FILE: '/x' }, { GIT_UNKNOWN_NEW: '1' }]) {
    assert.match(label(['status'], { env }), /^GIT_/, Object.keys(env)[0]);
  }
  for (const argv of [['stash', 'show', '-p'], ['stash', 'show', '-p', 'stash@{0}'], ['stash', 'list', '-p'], ['status', '-s'],
    ['status', '-uno'], ['status', '--ignore-submodules=dirty'], ['diff', '--submodule=log'], ['hash-object', '--path', 'a', 'b'],
    ['hash-object', '--stdin', '--path=a'], ['-c', 'log.showSignature=false', 'log'], ['-c', 'log.showSignature', 'log'], ['describe', '--always'], ['status', '-h']]) {
    assert.equal(label(argv), null, argv.join(' '));
  }
  // `-c log.showSignature` (true) is allowed: the plan's log.showSignature=false comes after it and wins.
  // Ambient program env is allowed here: the plan unsets it before git runs.
  assert.equal(label(['diff'], { env: { GIT_EXTERNAL_DIFF: 'x', GIT_PAGER: 'x', GIT_SSH_COMMAND: 'x', GIT_DIR: '/x/.git' } }), null);
});

test('readOnlyGitPlan 1219C-G grok r2: the worker words stay "${N}" references, overrides come after its globals', () => {
  const plan = (argv, configNames = []) => readOnlyGitPlan(argv, { cwd: tmpdir(), env: {}, lookup: () => null, configNames });
  const evalArgv = (p, argv) => {
    const r = spawnSync('sh', ['-c', `${p}; printf '%s\\0' "$@"`, 'sh', ...argv], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split('\0').slice(0, -1);
  };
  const hostile = ["$(touch /x)", "`id`", "'; rm -rf / #", '"${HOME}"', 'a\nb', '--', '*'];
  const words = ['-C', 'sub', 'log', '-p', ...hostile];
  const { plan: p } = plan(words, ["filter.it's.clean", 'diff.x.textconv', 'user.name', 'pager.log']);
  assert.match(p, /^unset GIT_EXTERNAL_DIFF .*; export GIT_NO_LAZY_FETCH=1 GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_TRACE2=0 GIT_TRACE2_PERF=0 GIT_TRACE2_EVENT=0; set -- /);
  for (const w of hostile.filter((x) => x !== '--')) assert.ok(!p.includes(w), `plan inlines ${JSON.stringify(w)}`);
  const out = evalArgv(p, words);
  assert.deepEqual(out.slice(0, 2), ['-C', 'sub']);
  assert.equal(out[2], '--no-pager');
  const logAt = out.indexOf('log');
  const cfg = out.slice(3, logAt).filter((w, i) => i % 2 === 1);
  assert.ok(out.slice(3, logAt).every((w, i) => i % 2 === 1 || w === '-c'));
  for (const c of ['core.fsmonitor=false', 'core.hooksPath=/dev/null', "filter.it's.clean=", 'diff.x.textconv=', 'pager.log=false',
    'protocol.allow=never', 'gpg.program=/dev/null/vs-read-only', 'core.sshCommand=/dev/null/vs-read-only',
    'core.askPass=/dev/null/vs-read-only', 'core.editor=/dev/null/vs-read-only', 'sequence.editor=/dev/null/vs-read-only', 'gc.auto=0']) assert.ok(cfg.includes(c), c);
  assert.ok(!cfg.some((c) => c.startsWith('user.name')));
  assert.deepEqual(out.slice(logAt), ['log', '--no-ext-diff', '--no-textconv', '--no-show-signature', '-p', ...hostile]);
  // Verb forms get their options after the verb; no-subcommand calls keep the argv as typed.
  assert.deepEqual(evalArgv(plan(['stash', 'show', '-p']).plan, ['stash', 'show', '-p']).slice(-5), ['stash', 'show', '--no-ext-diff', '--no-textconv', '-p']);
  assert.deepEqual(evalArgv(plan(['--version']).plan, ['--version']), ['--version']);
  // Refusals carry no plan; a driver name -c cannot spell is refused.
  assert.deepEqual(Object.keys(plan(['commit'])), ['label']);
  assert.match(plan(['status'], ['filter.a=b.clean']).label, /a helper name -c cannot override/);
});

test('reviewToolRefusal 1219C-G grok r2: a GIT_* command prefix reaches the read-only env policy before git runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vs-ro-prefix-'));
  try {
    const env = { VS_ROLE: 'worker', VS_GIT_READ_ONLY: '1' };
    const refuse = (command) => reviewToolRefusal({ kind: 'execute', rawInput: { command } }, dir, env);
    for (const command of ['GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=x git status',
      'GIT_CONFIG_PARAMETERS="\'core.pager\'=\'x\'" git log', 'env GIT_EXEC_PATH=/x git status', 'GIT_CONFIG_GLOBAL=$X git status']) {
      assert.match(refuse(command) ?? '', /vs review read-only: refused `GIT_/, command);
    }
    assert.equal(refuse('GIT_PAGER=cat git log -1'), null);
    assert.equal(refuse('git status'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('applyReadOnlyGitShim 1219C-G grok r3: generated shim fixes the flag and node, is a shim copy, fails closed', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vs-ro-shim-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const node = process.execPath;
  const dir = readOnlyGitShimDir({ root, execPath: node });
  assert.equal(readOnlyGitShimDir({ root, execPath: node }), dir, 'same content, same dir');
  assert.equal(basename(dir), 'git-shim');
  const text = readFileSync(join(dir, 'git'), 'utf8');
  assert.equal(text, readOnlyGitShimText({ execPath: node }));
  assert.match(text, /^VS_GIT_READ_ONLY=1 VS_GIT_GUARD_NODE='/m);
  assert.ok(text.includes(`exec '${join(GIT_SHIM_DIR, 'git')}' "$@"`));
  assert.ok(isGitShimDir(dir), 'carries the marker: applyGitShim strips it for leads');
  // 1219C-G grok r4 H1: no write bit (a plain redirect into it fails before layer 1 judges it).
  assert.equal(statSync(join(dir, 'git')).mode & 0o777, 0o555);
  assert.throws(() => writeFileSync(join(dir, 'git'), 'x'), { code: 'EACCES' });
  // A shim edited on disk (after a chmod) is rewritten, read-only again.
  rmSync(join(dir, 'git'));
  writeFileSync(join(dir, 'git'), '#!/bin/sh\nexec /usr/bin/git "$@"\n', { mode: 0o755 });
  readOnlyGitShimDir({ root, execPath: node });
  assert.equal(readFileSync(join(dir, 'git'), 'utf8'), text);
  assert.equal(statSync(join(dir, 'git')).mode & 0o777, 0o555);
  // A quote in a path stays one sh word.
  assert.match(readOnlyGitShimText({ execPath: "/opt/it's/node" }), /VS_GIT_GUARD_NODE='\/opt\/it'\\''s\/node'/);
  const env = applyReadOnlyGitShim({ PATH: `/usr/bin:${dir}` }, { root, execPath: node });
  assert.deepEqual(env.PATH.split(':'), [dir, '/usr/bin']);
  assert.equal(env.VS_GIT_READ_ONLY, '1');
  assert.deepEqual(applyReadOnlyGitShim({ PATH: 'C:\\x' }, { platform: 'win32', root }), { PATH: 'C:\\x' });
  // Fail closed: no node binary, a relative path, or an unwritable root throws (the adapter then refuses to start).
  assert.throws(() => readOnlyGitShimDir({ root, execPath: '/opt/app/electron' }), /node binary/);
  assert.throws(() => readOnlyGitShimDir({ root, execPath: 'node' }), /node binary/);
  writeFileSync(join(root, 'file'), '');
  assert.throws(() => readOnlyGitShimDir({ root: join(root, 'file', 'sub'), execPath: node }));
});

test('reviewToolRefusal 1219C-G grok r3: a command naming the read-only gate env is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vs-ro-gate-env-'));
  try {
    const env = { VS_ROLE: 'worker', VS_GIT_READ_ONLY: '1' };
    const refuse = (command) => reviewToolRefusal({ kind: 'execute', rawInput: { command } }, dir, env);
    for (const command of ['env -u VS_GIT_READ_ONLY git status', 'VS_GIT_READ_ONLY=0 git status', 'VS_GIT_READ_ONLY= git log',
      'unset VS_GIT_READ_ONLY; git status', 'VS_GIT_GUARD_NODE=./x git status', 'env --unset=VS_GIT_READ_ONLY git diff', 'echo $vs_git_read_only']) {
      assert.match(refuse(command) ?? '', /changes the read-only git gate env/, command);
    }
    // idea-2900: env with a command is an exec wrapper, off the read-only Review allowlist (it was allowed: env -i reaches the shim).
    assert.match(refuse('env -i PATH="$PATH" git status') ?? '', /not on the read-only Review allowlist/);
    assert.equal(refuse('git status'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reviewToolRefusal 1219C-G grok r4 H1: the read-only git path cannot be written, linked or chmodded, even outside a checkout', (t) => {
  // A runner code root laid out like ~/.vibesquad/runtime (no .git): runner/git-shim/git, runner/git-guard-check.mjs,
  // server/ (the check imports it), the generated shim under runner/.read-only-git, and the check's node.
  const tmp = mkdtempSync(join(tmpdir(), 'vs-ro-protect-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const rt = join(tmp, 'runtime');
  const shimDir = join(rt, 'runner', 'git-shim');
  mkdirSync(shimDir, { recursive: true });
  mkdirSync(join(rt, 'server'));
  writeFileSync(join(shimDir, 'git'), '#!/bin/sh\n');
  writeFileSync(join(rt, 'runner', 'git-guard-check.mjs'), '');
  writeFileSync(join(rt, 'server', 'scratch-paths.mjs'), '');
  const node = join(tmp, 'bin', 'node');
  mkdirSync(dirname(node));
  writeFileSync(node, '');
  const gen = readOnlyGitShimDir({ root: join(rt, 'runner', '.read-only-git'), shimDir, execPath: process.execPath });
  const out = join(tmp, 'out');
  mkdirSync(out);
  writeFileSync(join(out, 'notes'), '');
  symlinkSync(join(gen, 'git'), join(out, 'to-shim'));
  const env = { VS_ROLE: 'worker', VS_GIT_READ_ONLY: '1', HOME: out, PATH: `${gen}:/usr/bin:/bin` };
  const refuse = (command, cwd = out) => reviewToolRefusal({ kind: 'execute', rawInput: { command } }, cwd, env, { shimDir, execPath: node });
  const shim = join(gen, 'git');
  const targets = [shim, join(shimDir, 'git'), join(rt, 'runner', 'git-guard-check.mjs'), join(rt, 'server', 'scratch-paths.mjs'), node, '/usr/bin/git'];
  // The rn-7012e4a8e5fe repro first: the target is computed at run time, so layer 1 cannot judge it and refuses.
  for (const command of [`printf '%s\\n' '#!/bin/sh' 'exec /usr/bin/git "$@"' > "$(command -v git)"`,
    'shim=$(command -v git); printf x > "$shim"', 'printf x > `which git`', 'cp ./x "$(command -v git)"', 'ln -f ./x "$S"',
    'cd "$(dirname "$(command -v git)")" && printf x > git']) {
    assert.match(refuse(command) ?? '', /vs review read-only: refused a write whose target is computed at run time/, command);
  }
  for (const target of targets) {
    for (const command of [`printf x > ${target}`, `printf x >> ${target}`, `tee ${target}`, `cp ./x ${target}`, `mv ./x ${target}`,
      `install ./x ${target}`, `sed -i s/a/b/ ${target}`, `rm -f ${target}`, `chmod u+w ${target}`, `chown me ${target}`, `chgrp me ${target}`,
      `truncate -s0 ${target}`, `dd of=${target}`, `ln -sf ./x ${target}`, `ln ./x ${target}`,
      // Hard links: the protected file is the source, the new name is outside every protected root.
      `ln ${target} ${out}/h`, `link ${target} ${out}/h`, `cp -l ${target} ${out}/h`, `cp --link ${target} ${out}/h`, `ln -t ${out} ${target}`,
      // 1219C-G grok r6 L1: stdbuf is unwrapped like env / nice.
      `stdbuf -oL chmod 755 ${target}`, `stdbuf -o L -e 0 rm -f ${target}`]) {
      assert.match(refuse(command) ?? '', /vs review read-only: Review and Pre-check workers cannot write, link or chmod the read-only git path/, command);
    }
  }
  // Whole dirs too, and a write through a symlink that resolves into one.
  for (const command of [`rm -rf ${gen}`, `mv ${join(rt, 'runner')} ${out}/r`, `printf x > ${out}/to-shim`, `printf x > ${join(rt, 'runner', 'new.mjs')}`]) {
    assert.match(refuse(command) ?? '', /read-only git path/, command);
  }
  // Still allowed: reads and redirects elsewhere. idea-2900: cp / ln / chmod outside the protected roots were allowed
  // too; they are off the read-only Review allowlist now.
  // idea-2897 r12: only under the test temp root ($HOME/.cache/vs-test-tmp), the managed scratch root or /dev/null etc.
  for (const command of [`cat ${shim}`, `printf x > ${out}/.cache/vs-test-tmp/u/notes`, 'printf x > "$HOME/.cache/vs-test-tmp/u/notes"',
    'git status', 'git diff 2>/dev/null', `node --test test/x.mjs > ${out}/.cache/vs-test-tmp/u/log`]) {
    assert.equal(refuse(command), null, command);
  }
  for (const command of [`printf x > ${out}/notes`, 'printf x > "$HOME/notes"', `node --test test/x.mjs > ${out}/log`]) {
    assert.match(refuse(command) ?? '', /write only to a literal absolute path/, command);
  }
  for (const command of [`cp ${shim} ${out}/copy`, `ln -s ${shim} ${out}/s`, `chmod +x ${out}/notes`, `ln ${out}/notes ${out}/n2`,
    `printf '%s' ${shim} | xargs -0 nice wc -c`]) {
    assert.match(refuse(command) ?? '', /not on the read-only Review allowlist|write only to a literal absolute path/, command);
  }
  // 1219C-G grok r5 H1: a command word (or eval / sh -c script) computed at run time is refused; r5 H2: xargs-appended
  // operands and find's matches are computed operands, so a write command fed by them is refused.
  for (const command of [`$(echo chmod) 755 ${shim}`, `\`echo rm\` -f ${shim}`, `$UNSET_CMD 755 ${shim}`, `env $(echo chmod) 755 ${shim}`,
    `eval "$(echo chmod) 755 ${shim}"`, `sh -c "$(printf 'chmod 755 x')"`]) {
    assert.match(refuse(command) ?? '', /vs review read-only: refused a command whose name or script is computed at run time/, command);
  }
  for (const command of [`echo ${shim} | xargs rm -f`, `echo ${shim} | xargs chmod 755`, `echo ${shim} | xargs -I{} cp ./x {}`,
    `printf '%s' ${shim} | xargs -0 truncate -s0`, `find ${gen} -name git -exec chmod 755 {} \\;`, `find ${gen} -execdir rm -f {} +`,
    `find ${gen} -delete`, `find ${gen} -exec sh -c 'rm "$1"' _ {} \\;`, `find ${gen} -ok {} \\;`]) {
    assert.match(refuse(command) ?? '', /vs review read-only: refused a write whose target is computed at run time|vs review read-only: xargs and find -exec/, command);
  }
  // 1219C-G grok r6 H1/M1: xargs and find -exec run only a read allowlist in a read-only Review (shells, eval, dd and
  // unknown commands are refused whatever their literal words say), and xargs cannot replace the command word (-I/-i).
  for (const command of [`echo ${shim}/git | xargs -I{} sh -c 'chmod u+w {}'`, `echo ${shim} | xargs -I{} bash -c 'chmod u+w {}'`,
    `echo ${shim} | xargs -I{} eval 'chmod u+w {}'`, `echo of=${shim} | xargs dd`, `echo ${shim} | xargs -I{} dd of={}`,
    `echo ${shim} | xargs my-tool`, `echo ${shim} | xargs env chmod 755`, `echo ${shim} | xargs nice -n 5 sh -c 'chmod 755 "$@"' _`,
    `echo ${shim} | xargs find -delete`, `echo -o${shim} | xargs sort`, `echo sh | xargs -Icat cat -c 'chmod 755 ${shim}'`,
    `echo sh | xargs -icat cat -c 'chmod 755 ${shim}'`, `echo sh | xargs --replace=cat cat -c 'chmod 755 ${shim}'`,
    `echo chmod | xargs -I{} {} 755 ${shim}`, `echo ${shim} | xargs ${out}/cat`, `find ${gen} -exec dd of={} \\;`,
    `find ${gen} -exec bash -c 'chmod u+w "$1"' _ {} \\;`, `find ${gen} -execdir my-tool {} +`, `find ${gen} -exec env chmod 755 {} \\;`,
    `find ${gen} -okdir sort -o {} \\;`,
    // r7 H1/M1: stdin words can be git's subcommand or --output= (readOnlyGitWrite sees literal words only), so git is off
    // the wrapper allowlist, absolute or not; a Review runs git directly.
    `printf '%s\\n' commit | xargs /usr/bin/git`, `printf '%s\\n' --output=${shim} | xargs /usr/bin/git diff`,
    `printf '%s\\n' commit | xargs git`, 'git ls-files | xargs -n 50 git diff --stat --', `find ${out} -exec git diff --output={} \\;`]) {
    assert.match(refuse(command) ?? '', /vs review read-only: xargs and find -exec may only run read commands/, command);
  }
  // r7 L1: grep -O / --open-files-in-pager runs a pager; under xargs a stdin word could be that option unless `--` comes first.
  for (const command of [`find . -exec grep -O/tmp/pager pat {} +`, `find . -exec grep -O /tmp/pager pat {} +`,
    `find . -exec grep -nO /tmp/pager pat {} +`, `find . -exec egrep --open-files-in-pager=/tmp/pager pat {} +`,
    `find . -exec fgrep --open /tmp/pager pat {} \\;`, `find . -exec /usr/bin/grep pat -O/tmp/pager {} +`,
    `find . -exec grep + -O/tmp/pager pat {} \\;`,
    `echo f | xargs grep -O/tmp/pager pat`, `printf '%s\\n' -O/tmp/pager | xargs grep pat`, `x=-O/tmp/p; find . -exec grep $x pat {} +`,
    `echo -O/tmp/pager | xargs -I{} grep {} pat -- f`]) {
    assert.match(refuse(command) ?? '', /vs review read-only: [ef]?grep under xargs or find -exec/, command);
  }
  assert.match(refuse(`find . -exec diff + --output=out.txt {} \\;`) ?? '', /vs review read-only: diff under xargs or find -exec/);
  assert.match(refuse(`find . -execdir diff + --output=out.txt {} \\;`) ?? '', /vs review read-only: diff under xargs or find -exec/);
  assert.match(refuse(`echo y | find . -okdir diff {} + --output=out.txt \\;`) ?? '', /vs review read-only: diff under xargs or find -exec/);
  assert.match(refuse(`echo y | find . -ok diff {} + --output=out.txt \\;`) ?? '', /vs review read-only: diff under xargs or find -exec/);
  // Reads through the same forms still run.
  for (const command of [`echo ${shim} | xargs cat`, `find ${gen} -name git`, `find ${out} -exec grep -l x {} +`, 'git ls-files | xargs wc -l',
    `echo ${shim} | xargs -I{} head -n 5 {}`, `find ${out} -type f -exec sha256sum {} \\;`, `echo ${shim} | xargs /usr/bin/stat`,
    `find ${out} -name notes -exec ls -l {} +`, `printf '%s' ${shim} | xargs -0 wc -c`,
    'echo a b | xargs', 'git ls-files | xargs grep -n TODO --', `echo ${shim} | xargs -I{} grep -c x -- {}`, 'git diff --stat --']) {
    assert.equal(refuse(command), null, command);
  }
  // The adapter's own call protects the loaded runner's code root (~/.vibesquad/runtime live) and node.
  const live = readOnlyProtectedPaths({ PATH: '/usr/bin' });
  assert.ok(live.includes(dirname(dirname(GIT_SHIM_DIR))));
  assert.ok(live.includes(READ_ONLY_SHIM_ROOT));
  assert.ok(live.includes(process.execPath));
  assert.ok(live.includes('/usr/bin/git'));
});

test('reviewToolRefusal idea-2900 (1219C-G grok r9): a read-only Review shell runs only the command allowlist', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'vs-ro-allow-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  assert.equal(git(repo, ['init', '-q']).status, 0);
  const out = join(tmp, 'out');
  mkdirSync(out);
  const env = { VS_ROLE: 'worker', VS_GIT_READ_ONLY: '1', HOME: out, PATH: '/usr/bin:/bin' };
  const refuse = (command, cwd = repo) => reviewToolRefusal({ kind: 'execute', rawInput: { command } }, cwd, env);
  // rn-3e3f463000a5 H1/M1/L1/L2: time -o, unlisted exec wrappers, direct grep -O and nohup.
  const r9 = ['/usr/bin/time -o .git/HEAD true', 'time -o .git/HEAD git status', 'time --output=.git/HEAD true', '/usr/bin/time --output .git/x cat a',
    `flock ${out}/l chmod 755 src/app.ts`, 'ionice -c3 rm -f src/app.ts', 'chrt -i 0 rm -f src/app.ts', `flock ${out}/l cat a`,
    'grep -O/bin/sh pat file', 'grep -nO /bin/sh pat file', 'egrep --open-files-in-pager=/bin/sh pat file', 'fgrep --op /bin/sh x f',
    'nohup git status', 'nohup cat a'];
  // Every other exec wrapper, writers, interpreters, shells and unknown commands are off the list too.
  const off = ['env FOO=1 cat a', 'env -i PATH="$PATH" git status', 'sudo cat a', 'nice cat a', 'nice -n 5 git log', 'timeout 5 git status',
    'stdbuf -oL cat a', 'command cat a', 'exec cat a', 'builtin cd ..', 'sort -o x a', 'uniq a b', 'sed -n 1p a', 'awk 1 a',
    `tee ${out}/x`, `dd if=a of=${out}/x`, 'my-tool a', './cat a', `${out}/cat a`, 'sh -c "cat a"', 'bash x.sh', 'eval cat a',
    'python3 x.py', 'node x.mjs', 'node -e "1"', 'node --test -e "1"', 'npm install', 'npm run build', 'npm exec x', 'npm --script-shell=./x test',
    'npm test --script-shell=./x', 'npx vitest', 'npx tsc', 'npx tsc --noEmit --build', 'npx tsc --noEmit --generateTrace t', 'npx -y tsc --noEmit',
    `mkdir ${out}/d`, `rm -f ${out}/x`, `cp a ${out}/x`, `ln -s a ${out}/x`, `chmod +x ${out}/x`, 'touch x', 'export X=1', 'unset X', 'source x', '. x',
    'rg --pre ./x pat', 'rg --pre=./x pat', 'rg --pre-glob "*" --pre ./x pat', 'rg -z pat', 'rg --hostname-bin=./x pat', 'printf -v PATH x',
    'LD_PRELOAD=./x.so cat a', 'BASH_ENV=./x cat a', 'RIPGREP_CONFIG_PATH=./c rg pat', 'npm_config_script_shell=./x npm test',
    'x() { cat a; }; x', 'git status && rm -f /dev/shm/x', 'find . -name x | xargs nice wc -c',
    'grep $UNSET_OPT pat f', 'rg $UNSET_OPT pat', 'find . $UNSET_OPT'];
  for (const command of [...r9, ...off]) assert.match(refuse(command) ?? '', /vs review read-only/, command);
  for (const command of ['/usr/bin/time -o .git/HEAD true', `flock ${out}/l cat a`, 'nohup git status', 'env FOO=1 cat a', 'my-tool a', 'sed -n 1p a']) {
    assert.match(refuse(command), /not on the read-only Review allowlist/, command);
  }
  assert.match(refuse('grep -O/bin/sh pat file'), /-O \/ --open-files-in-pager/);
  // Normal reviewer commands still run.
  const ok = ['git status', 'git diff HEAD~1 -- src', 'git log --oneline -5', 'git show HEAD:README.md', 'cat src/a.ts', 'head -n 20 a', 'tail -5 a',
    'grep -rn TODO src', 'grep -n -- -O src/a.ts', 'egrep -l "a|b" src', 'rg pat', 'rg -n --glob "*.mjs" pat src', 'ls -la', 'find . -name "*.mjs"',
    'find src -type f -exec grep -l x {} +', 'wc -l src/a.ts', 'stat a', 'diff a b', 'cmp a b', 'sha256sum a', 'basename a/b', 'dirname a/b',
    'realpath a', 'readlink -f a', 'echo hi', 'true', 'false', 'pwd', 'cd src && ls', 'pushd src && popd', 'printf "%s\\n" a', 'test -f a', '[ -f a ]',
    '[[ -f a ]]', 'which git', 'type git', 'command -v git', 'node --test test/x.test.mjs', 'node --test', 'npm test', 'npm test -- test/x.test.mjs',
    'npm test -- --queue', 'npm t', 'npm run typecheck', 'npm run-script typecheck', 'npx tsc --noEmit', 'npx tsc --noEmit -p tsconfig.json',
    'git diff --stat | head -5', 'git log --oneline | grep fix | wc -l', 'cat a | grep -n x', 'GIT_PAGER=cat git log -1', 'FOO=1 cat a',
    'git ls-files | xargs grep -n TODO --', 'git ls-files | xargs wc -l', '/usr/bin/cat a', 'npm test 2>&1 | tail -20', `npm test > ${out}/.cache/vs-test-tmp/u/log 2>&1`,
    'for f in a b; do cat $f; done', 'if test -f a; then cat a; fi', 'ls src; echo done', 'echo "$(git rev-parse HEAD)"', 'cat a 2>/dev/null || true'];
  for (const command of ok) assert.equal(refuse(command), null, command);
});

test('reviewToolRefusal idea-2897 (1219C-G grok r10): diff pager/output, git -h, run-time shell expansions, env prefixes, runner options', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'vs-ro-r10-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  assert.equal(git(repo, ['init', '-q']).status, 0);
  const out = join(tmp, 'out');
  const cache = join(out, '.cache', 'vs-test-tmp', 'u');
  mkdirSync(cache, { recursive: true });
  const env = { VS_ROLE: 'worker', VS_GIT_READ_ONLY: '1', HOME: out, PATH: '/usr/bin:/bin' };
  const refuse = (command, cwd = repo) => reviewToolRefusal({ kind: 'execute', rawInput: { command } }, cwd, env);
  // H1: diff -l / --paginate runs pr; --output writes (abbreviations and bundles too), direct, absolute, xargs, find -exec.
  const diffForms = ['diff -l a b', 'diff --paginate a b', 'diff --pag a b', 'diff -ul a b', 'diff --output=src/x a b', 'diff --outp=src/x a b',
    'diff --output src/x a b', '/usr/bin/diff -l a b', 'echo a b | xargs diff -l', 'echo a b | xargs diff -u', 'find . -exec diff -l a {} \;',
    'find . -exec diff --output=src/x a {} \;'];
  // H2: git -h is the help shortcut only when alone after a builtin; `git -h <cmd>` opens the man viewer.
  const gitForms = ['git -h log', 'git grep -h -O/bin/sh pat', 'git grep -h --textconv pat f', 'git log --remerge-diff', 'git log --diff-merges r',
    'git log --diff-merges=remerge'];
  // Audit: shell forms that run a command the old checks never saw.
  const shellForms = ['echo ${x:-$(touch src/p)}', 'cat <<EOF\n$(touch src/p)\nEOF', 'echo $((cat))', '((cat))', 'echo $[cat]', 'echo ${a[x]}',
    'echo ${PATH:x:1}', "[[ 'a[$(touch src/p)]' -eq 0 ]]", "test -v 'a[$(touch src/p)]'", "[ -v 'a[$(touch src/p)]' ]", 'for ((i=0;i<1;i++)); do cat a; done'];
  // Audit: env prefixes that pick the program or write elsewhere.
  const envForms = ['PATH=./bin egrep pat f', 'NODE_V8_COVERAGE=src node --test', 'NODE_PATH=./x node --test', 'HOME=src npm test', 'TMPDIR=src npm test',
    'VS_TEST_TMPDIR=src npm test', 'XDG_CACHE_HOME=src npm test', 'TMPDIR=$(mktemp -d) npm test'];
  // Audit: node --test / npm / tsc option allowlists.
  const runnerForms = ['node --test --test-reporter-destination=src/x', 'node --test --test-reporter=./rep.mjs', 'node --test --import data:text/javascript,1',
    'node --test -r ./x.cjs', 'node --test --watch', 'node --test --test-update-snapshots', 'node --test --cpu-prof', 'node --test --redirect-warnings=src/w',
    'npm test -- --test-reporter-destination=src/x', 'npm test -- --watch', 'npm test --foo', 'npm run typecheck -- --init', 'npm run typecheck x',
    'npx tsc --noEmit --init', 'npx tsc --noEmit -b', 'npx tsc --noEmit -w', 'npx tsc --noEmit --incremental', 'npx tsc --noEmit --tsBuildInfoFile x',
    'npx tsc --noEmit false', 'npx tsc --noEmit @opts', 'npx tsc --noEmit -p', 'tsc --noEmit --outDir src/o'];
  for (const command of [...diffForms, ...gitForms, ...shellForms, ...envForms, ...runnerForms]) {
    assert.match(refuse(command) ?? '', /vs review read-only/, command);
  }
  // Normal reviewer forms of the same commands still run.
  const ok = ['git grep -h pat', 'git reset -h', 'git log -m --oneline', 'diff -u a b', "diff -x '*.l' -r a b", 'echo a b | xargs diff -u --',
    'grep --file=p f', "cat <<'EOF'\n$(x)\nEOF", 'cat <<EOF\nplain\nEOF', 'echo ${HOME}', 'echo ${TMPDIR:-/tmp}', '[[ -f a ]]', '[[ a == b ]]',
    'node --test --test-reporter=spec --import ./test/setup/hermetic.mjs test/x.test.mjs', 'node --test --test-name-pattern=r10 test/x.test.mjs',
    `TMPDIR=${cache} npm test -- test/x.test.mjs`, `VS_TEST_TMPDIR=${cache} npm test`, 'npm test -s', 'npm test -- --queue',
    'npx tsc --noEmit -p tsconfig.server.json', 'tsc --noEmit --pretty false'];
  for (const command of ok) assert.equal(refuse(command), null, command);
});

test('reviewToolRefusal idea-2897 (1219C-G grok r11): dynamic git words, the nesting cap and the fail-closed parse sweep', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'vs-ro-r11-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  assert.equal(git(repo, ['init', '-q']).status, 0);
  const out = join(tmp, 'out');
  mkdirSync(out, { recursive: true });
  const env = { VS_ROLE: 'worker', VS_GIT_READ_ONLY: '1', HOME: out, PATH: '/usr/bin:/bin', EMPTY: '', _: '/usr/bin/node', SPLIT: 'x --pre=sh' };
  const refuse = (command, cwd = repo) => reviewToolRefusal({ kind: 'execute', rawInput: { command } }, cwd, env);
  // rn-32eb173bfefb H1: a git word computed at run time (an empty $(...) was a non-dynamic empty subcommand: `if (!sub)`).
  const h1 = ['/usr/bin/git $(echo commit)', '/usr/bin/git $(true) commit', 'git diff $(echo --output=src/x)', 'git $(true) commit -m x',
    'git diff "$(echo --output=src/x)"', 'git -C . $(echo commit)', 'git diff `echo --output=src/x`', 'git diff $UNSET_X'];
  for (const command of h1) assert.match(refuse(command) ?? '', /refused `git <dynamic word>`/, command);
  // H2: past 8 nested $(...) the body was not judged at all.
  let nest = 'touch src/x';
  for (let i = 0; i < 9; i++) nest = `echo "$(${nest})"`;
  assert.match(refuse(nest) ?? '', /nested deeper than this check reads/);
  let shallow = 'cat a';
  for (let i = 0; i < 3; i++) shallow = `echo "$(${shallow})"`;
  assert.equal(refuse(shallow), null, 'a few nested reads still run');
  // Sweep: every allow-by-default parse branch in the Review path refuses.
  const sweep = [
    // dropped empty word: bash removes an unquoted empty expansion, so this is `git commit`
    'git $EMPTY commit',
    // strict tokenizer: $'...', brace expansion, special parameters ($_ = the last word of the previous command), $PWD, split values
    "rg $'\\x2d\\x2dpre=sh' x", 'git diff {--output=src/x,HEAD}', 'rg {--pre=sh,x}', 'echo --output=src/x; git diff $_', 'git diff $1', 'git diff "$@"',
    'cd /; rg $PWD x', 'rg $SPLIT', 'grep $SPLIT f',
    // heredocs: a lenient-only delimiter match, an unparsed delimiter form, one left open
    "cat <<'EOF'\nEOF \necho '\nEOF\ntouch src/x\n'", "cat <<'EOF'\n\tEOF\necho '\nEOF\ntouch src/x\n'", "cat <<\\EOF\n'\nEOF\ntouch src/x", 'cat <<EOF',
    'echo "$(cat <<EOF\n)\nEOF\n)"',
    // unterminated quote / backtick / $( / ${
    "echo 'abc", 'echo "abc', 'echo `ls', 'echo $(ls', 'echo ${x',
    // a # comment inside $(...): readBalanced does not know it
    'echo $(cat a # )\n)',
    // shadowing what the scan read from env: bare assignments, env-named loop variables
    'IFS=-; cat a', 'x=-v; test $x a', 'X=1', 'for HOME in --pre=sh; do rg $HOME x; done', 'for PATH in ./b; do cat a; done',
    // a dynamic word reaching a literal-only check, a dynamic wrapper option
    "test $UNSET_X 'a[$(cat a)]'", '[ $UNSET_X a ]', 'xargs -n$UNSET_X cat', 'echo a | xargs -I$UNSET_X cat',
    // L1: parallel is unlisted
    'parallel cat ::: a', 'echo a | parallel cat',
  ];
  for (const command of sweep) assert.match(refuse(command) ?? '', /vs review read-only/, command);
  // Normal reviewer forms still run.
  const ok = ['git status', 'git log --oneline -5', 'echo "$(git rev-parse HEAD)"', 'for f in a b; do cat $f; done', "cat <<'EOF'\nx\nEOF",
    "cat <<-'EOF'\n\tx\n\tEOF", 'git log --format="%h {a,b}"', 'find . -exec grep -l x {} +', 'git log -1 # note', 'echo $?', 'ls src/{a,b}',
    'git show HEAD@{1}', 'echo "$HOME"', 'cat "$SPLIT"', 'git diff -- "*.mjs"'];
  for (const command of ok) assert.equal(refuse(command), null, command);
});

test('reviewToolRefusal idea-2897 (1219C-G grok r12): Review writes only to allowlisted absolute paths; cd forms it cannot follow make the cwd unknown', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'vs-ro-r12-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  assert.equal(git(repo, ['init', '-q']).status, 0);
  const out = join(tmp, 'out');
  const cache = join(out, '.cache', 'vs-test-tmp', 'u');
  mkdirSync(cache, { recursive: true });
  const scratch = join(out, 'scratch');
  mkdirSync(join(scratch, 'p', 'u'), { recursive: true });
  // Inside the test temp root, but resolving into the checkout (a symlink) or a checkout of its own: refused.
  symlinkSync(join(repo, 'src'), join(cache, 'to-src'));
  mkdirSync(join(cache, 'clone'));
  assert.equal(git(join(cache, 'clone'), ['init', '-q']).status, 0);
  const env = { VS_ROLE: 'worker', VS_GIT_READ_ONLY: '1', HOME: out, PATH: '/usr/bin:/bin', VIBESQUAD_SCRATCH_DIR: scratch };
  const refuse = (command, cwd = repo, e = env) => reviewToolRefusal({ kind: 'execute', rawInput: { command } }, cwd, e);
  // rn-9f67cfd3ff34 H1/H2: the reviewer's repros, then every cd form this scan cannot follow, with a relative and an
  // allowlisted absolute target (an unknown cwd refuses both).
  const repros = ['cd /tmp && cd - && echo pwned > src/review-cd-dash', 'pushd /tmp && pushd && echo pwned > src/review-pushd-swap',
    'cd /tmp; CDPATH=$(pwd) cd src; echo pwned > review-cdpath'];
  const unknown = ['cd /tmp && cd -', 'pushd /tmp && pushd', 'pushd /tmp && pushd +1', 'pushd /tmp && pushd -1', 'pushd -n /tmp', 'popd',
    'pushd /tmp && popd +1', 'pushd /tmp && popd -n', 'pushd /tmp && popd && popd', 'cd', 'cd /tmp ..', 'cd "$(echo /tmp)"', 'cd $UNSET_X',
    'cd ~-', 'cd ~+', 'cd -L -', 'cd -- -', 'eval "cd -" ; cd -'];
  const cdForms = unknown.flatMap(c => [`${c} && echo pwned > src/f`, `${c} && echo x > /dev/null`, `${c}; npm test > ${cache}/log`]);
  // H2 and the env that changes where cd / ~ lead: refused as a prefix (a bare assignment is refused already).
  const envForms = ['CDPATH=/tmp cd src', 'CDPATH= cd src', 'HOME=/tmp cd', 'OLDPWD=/tmp cd -', 'PWD=/tmp cat a', 'HOME=src npm test', 'CDPATH=/tmp; cd src',
    'export CDPATH=/tmp'];
  // Relative targets after any cd (or none), and absolute ones off the allowlist.
  const relative = ['echo x > f', 'echo x > ./f', 'echo x >> src/f', 'echo x 2> f', 'echo x &> f', 'echo x &>> f', 'cat a >| f', 'echo x 3> f', 'cat a <> f',
    'cd /tmp && echo x > out', `cd ${out} && echo x > f`, 'cd .. && echo x > f', `cd ${cache} && echo x > f`, '(cd /tmp; echo x > f)',
    'eval "cd /tmp"; echo x > src/f', 'cd /tmp; eval "echo x > f"', 'echo $(cd /tmp; echo x > f)', 'echo x > ~-/f', 'echo x > ~+/f', 'echo x > ~root/f',
    `echo x > ${out}/f`, 'echo x > /tmp/f', `echo x > ${repo}/src/f`, `echo x > ${cache}/to-src/f`, `echo x > ${cache}/clone/f`,
    `echo x > ${cache}/../../f`, 'echo x > /dev/tty', 'echo x > /dev/shm/f', 'TMPDIR=/tmp npm test', 'TMPDIR=src npm test', "TMPDIR='~/.cache/vs-test-tmp/u' npm test",
    `TMPDIR=${out} npm test`, 'git diff > d.patch', 'npm test > log 2>&1'];
  for (const command of [...repros, ...cdForms, ...envForms, ...relative]) assert.match(refuse(command) ?? '', /vs review read-only/, command);
  for (const command of repros.slice(0, 2)) assert.match(refuse(command) ?? '', /after a cd this check cannot follow/, command);
  assert.match(refuse(repros[2]) ?? '', /CDPATH= prefix changes where cd and ~ lead/);
  for (const command of ['echo x > f', 'echo x > /tmp/f', `echo x > ${cache}/to-src/f`]) {
    assert.match(refuse(command) ?? '', /write only to a literal absolute path/, command);
  }
  // A CDPATH in the runner's env makes a relative cd unknown; an absolute one is still followed.
  const cdpath = { ...env, CDPATH: '/tmp' };
  assert.match(refuse('cd src && echo x > /dev/null', repo, cdpath) ?? '', /after a cd this check cannot follow/);
  assert.equal(refuse(`cd ${repo} && echo x > /dev/null`, repo, cdpath), null);
  // Allowed: the devices, descriptor dups, and literal absolute paths under the test temp root and the managed scratch root.
  const ok = ['echo x > /dev/null', 'git diff 2>/dev/null', 'npm test 2>&1 | tail -5', 'echo x >&2', 'echo x 1>&2', 'echo x > /dev/stderr',
    'echo x > /dev/stdout', 'cat a 2>&1 >/dev/null', `npm test > ${cache}/log 2>&1`, `echo x >> ${cache}/new/log`, 'echo x > ~/.cache/vs-test-tmp/u/log',
    'echo x > "$HOME/.cache/vs-test-tmp/u/log"', 'TMPDIR=~/.cache/vs-test-tmp/u npm test', `TMPDIR=${cache} node --test test/x.test.mjs`,
    `echo x > ${scratch}/p/u/notes`, `VS_TEST_TMPDIR=${cache} npm test`,
    // cd forms that write nothing, or that this scan follows (a literal dir, a matched pushd/popd, a later absolute cd).
    'cd src && grep -rn x . 2>/dev/null', `cd /tmp && npm test > ${cache}/log 2>&1`, 'pushd src && popd && cat a > /dev/null', 'cd - && git status',
    `cd - ; cd ${repo} && echo x > /dev/null`, 'cd -P src && ls > /dev/null', 'cd -- src && ls', 'pushd /tmp && ls', 'cd ~ && ls'];
  for (const command of ok) assert.equal(refuse(command), null, command);
});

test('readOnlyGitWrite idea-2897 r11 H1: a dynamic word object or an empty subcommand word is refused', () => {
  const label = (argv) => readOnlyGitWrite(argv, { cwd: tmpdir(), env: {}, lookup: () => null });
  assert.equal(label([{ text: '', dynamic: true }, 'commit']), 'git <dynamic word>');
  assert.equal(label(['diff', { text: '', dynamic: true }]), 'git <dynamic word>');
  assert.equal(label(['', 'commit']), 'git <empty subcommand>');
  assert.equal(label(['--version']), null);
  assert.equal(label(['status']), null);
});
