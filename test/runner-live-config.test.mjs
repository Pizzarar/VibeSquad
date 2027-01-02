// N4: live model / mode / thinking change on a runner agent. The change is a `meta` patch in the agent log; the NEXT
// process start (process per turn) reads it. A running turn keeps the settings it started with.
import "./helpers/clean-env.mjs";
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Runner, configPatch } from '../runner/runner.mjs';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { createAcpAdapter } from '../runner/adapters/acp.mjs';
import { LEAD_PIN_LABEL } from '../server/lead-model-guard.mjs';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-liveconf-')); dirs.push(d); return d; };
const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fakeChild(onLine) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.kill = () => { child.exitCode = 0; child.emit('exit', 0, null); };
  child.push = (o) => child.stdout.write(JSON.stringify(o) + '\n');
  let buf = '';
  child.stdin.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) { try { onLine(JSON.parse(l), child); } catch { /* not json */ } } }
  });
  return child;
}

// Claude fake: a turn ends only when the test calls child.finish().
function claudeSpawn() {
  const calls = [];
  const impl = (file, args) => {
    const child = fakeChild(() => {});
    child.finish = () => child.push({ type: 'result', subtype: 'success' });
    const sid = `sess-${calls.length + 1}`;
    setImmediate(() => child.push({ type: 'system', subtype: 'init', session_id: sid, model: 'm' }));
    calls.push({ args, child });
    return child;
  };
  impl.calls = calls;
  return impl;
}
const flag = (args, name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };

const claudeRunner = () => {
  const spawnImpl = claudeSpawn();
  const runner = new Runner({ dir: tmp(), adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) }, parkGraceMs: 60_000, turnCaps: { claude: 6 } });
  return { runner, spawnImpl };
};

test('claude: idle agent inside the park grace window -> setConfig drops the old process, next turn runs --model/--permission-mode/--effort', async () => {
  const { runner, spawnImpl } = claudeRunner();
  const id = runner.create({ provider: 'claude', model: 'claude-sonnet-5-5', cwd: '.', prompt: 'hi', meta: { permissionMode: 'auto' } });
  await tick();
  spawnImpl.calls[0].child.finish();
  await tick();
  assert.equal(runner.status(id).status, 'idle');
  const r = runner.setConfig(id, { model: 'claude-opus-5-5', modeId: 'plan', thinkingOptionId: 'high' });
  assert.deepEqual(r, { appliesFrom: 'next-turn', busy: false });
  assert.equal(runner.status(id).status, 'parked', 'the stale idle process was parked, not reused');
  assert.equal(runner.status(id).model, 'claude-opus-5-5', 'the record shows the effective model');
  runner.send(id, 'again');
  await tick();
  assert.equal(spawnImpl.calls.length, 2);
  const a = spawnImpl.calls[1].args;
  assert.equal(flag(a, '--model'), 'claude-opus-5-5');
  assert.equal(flag(a, '--permission-mode'), 'plan');
  assert.equal(flag(a, '--effort'), 'high');
  assert.equal(flag(a, '--resume'), 'sess-1', 'the session is resumed, not dropped');
  assert.ok(runner.timeline(id).some((e) => e.type === 'meta' && e.patch.model === 'claude-opus-5-5'));
});

test('claude: a change mid-turn is not applied to the running turn; it applies to the next process', async () => {
  const { runner, spawnImpl } = claudeRunner();
  const id = runner.create({ provider: 'claude', model: 'claude-sonnet-5-5', cwd: '.', prompt: 'work', meta: { permissionMode: 'auto' } });
  await tick();
  assert.equal(runner.status(id).status, 'running');
  const r = runner.setConfig(id, { model: 'claude-opus-5-5' });
  assert.deepEqual(r, { appliesFrom: 'next-turn', busy: true });
  assert.equal(spawnImpl.calls.length, 1, 'no respawn while the turn runs');
  assert.equal(spawnImpl.calls[0].child.exitCode, null, 'the running process was not killed');
  assert.equal(flag(spawnImpl.calls[0].args, '--model'), 'claude-sonnet-5-5');
  spawnImpl.calls[0].child.finish();
  await tick(50);
  assert.equal(runner.status(id).status, 'parked', 'the finished stale process is parked at once despite the long grace');
  runner.send(id, 'next');
  await tick();
  assert.equal(flag(spawnImpl.calls[1].args, '--model'), 'claude-opus-5-5');
});

test('claude: rejects unsupported values with a clear error and appends nothing', async () => {
  const { runner } = claudeRunner();
  const id = runner.create({ provider: 'claude', cwd: '.', meta: {} });
  const before = runner.timeline(id).length;
  assert.throws(() => runner.setConfig(id, { modeId: 'yolo' }), /claude: unsupported mode "yolo"/);
  assert.throws(() => runner.setConfig(id, { thinkingOptionId: 'turbo' }), /claude: unsupported thinking "turbo"/);
  assert.throws(() => runner.setConfig(id, { model: '--dangerous' }), /unsupported model/);
  assert.throws(() => runner.setConfig(id, {}), /nothing to change/);
  assert.throws(() => runner.setConfig('rn-nope', { model: 'x' }), /no such agent/);
  assert.equal(runner.timeline(id).length, before);
});

// ACP fake: advertises models + modes, records set_model / set_mode / resume per process.
function acpSpawn({ session: offered, holdFirst = false, modelConfigOptions, effortConfigOptions } = {}) {
  const state = { procs: [] };
  const impl = () => {
    const proc = { calls: [] };
    state.procs.push(proc);
    return fakeChild((m, child) => {
      if (!m.method) return;
      proc.calls.push({ method: m.method, params: m.params });
      const reply = (result) => child.push({ jsonrpc: '2.0', id: m.id, result });
      const session = offered ?? { sessionId: 'S1', models: { currentModelId: 'gemini-4-argon-medium', availableModels: [{ modelId: 'gemini-4-argon-medium' }, { modelId: 'gemini-2.5-pro' }] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }] } };
      if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
      else if (m.method === 'session/new' || m.method === 'session/resume') reply(session);
      else if (m.method === 'session/prompt') {
        const finish = () => reply({ stopReason: 'end_turn' });
        if (holdFirst && !proc.finishFirst) proc.finishFirst = finish;
        else finish();
      } else if (m.method === 'session/set_config_option' && m.params.configId === 'model' && modelConfigOptions) {
        reply({ configOptions: modelConfigOptions(m.params.value) });
      } else if (m.method === 'session/set_config_option' && m.params.value === 'rejected') {
        child.push({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'provider rejected effort' } });
      } else if (m.method === 'session/set_config_option' && effortConfigOptions) {
        reply({ configOptions: effortConfigOptions(m.params.value) });
      } else reply({});
    });
  };
  impl.state = state;
  return impl;
}

test('antigravity-cli (ACP): next process resumes the session, then session/set_model + session/set_mode; thinking is refused', async () => {
  const spawnImpl = acpSpawn();
  const adapter = createAcpAdapter({ spawnImpl, provider: 'antigravity-cli', mcp: false, resolved: { file: '/bin/fake', args: [] } });
  const runner = new Runner({ dir: tmp(), adapters: { 'antigravity-cli': adapter }, parkGraceMs: 60_000 });
  const id = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: '.', prompt: 'hi' });
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(runner.status(id).status, 'idle');
  assert.throws(() => runner.setConfig(id, { thinkingOptionId: 'high' }), /antigravity-cli: thinking level is not supported/);
  assert.deepEqual(runner.setConfig(id, { model: 'gemini-2.5-pro', modeId: 'accept-edits' }), { appliesFrom: 'next-turn', busy: false });
  runner.send(id, 'again');
  for (let i = 0; i < 8; i++) await tick();
  const second = spawnImpl.state.procs[1].calls;
  assert.deepEqual(second.map((c) => c.method).filter((m) => m.startsWith('session/')), ['session/resume', 'session/set_model', 'session/set_mode', 'session/prompt']);
  assert.equal(second.find((c) => c.method === 'session/resume').params.sessionId, 'S1');
  assert.equal(second.find((c) => c.method === 'session/set_model').params.modelId, 'gemini-2.5-pro');
  assert.equal(second.find((c) => c.method === 'session/set_mode').params.modeId, 'accept-edits');
});

for (const mechanism of ['config option', 'bracketed model']) {
  test(`ACP advertises and applies live effort via ${mechanism} between prompts on the same process and session`, async (t) => {
    const config = mechanism === 'config option';
    const session = config
      ? { sessionId: 'S1', configOptions: [{ id: 'reasoning_effort', currentValue: 'medium', options: [{ value: 'medium' }, { value: 'low' }, { value: 'rejected' }, { value: 'low' }] }] }
      : { sessionId: 'S1', models: { currentModelId: 'm[medium]', availableModels: ['m[medium]', 'm[low]', 'other[max]'].map((modelId) => ({ modelId })) } };
    const spawnImpl = acpSpawn({
      session, holdFirst: true,
      effortConfigOptions: (value) => [
        { id: 'reasoning_effort', currentValue: value, options: [{ value: 'low' }, { value: 'rejected' }] },
      ],
    });
    const adapter = createAcpAdapter({ spawnImpl, provider: 'acme', command: 'acme', args: [], mcp: false, resolved: { file: '/bin/fake', args: [] } });
    const home = tmp();
    const runner = new Runner({ dir: path.join(home, 'agents'), adapters: { acme: adapter }, parkGraceMs: 60_000 });
    const id = runner.create({ provider: 'acme', cwd: '.', prompt: 'first' });
    t.after(() => runner.kill(id));
    for (let i = 0; i < 8 && !spawnImpl.state.procs[0]?.finishFirst; i++) await tick();
    const [proc] = spawnImpl.state.procs;
    assert.equal(typeof proc.finishFirst, 'function');
    const levels = config ? ['medium', 'low', 'rejected'] : ['medium', 'low'];
    const { toAgent, readRunnerAgentSync } = await import('../server/backend/runner-backend.mjs');
    assert.deepEqual(runner.timeline(id).find((event) => event.type === 'session').efforts, levels);
    assert.deepEqual(runner.status(id).offered.efforts, levels);
    const options = levels.map((id) => ({ id, label: id }));
    assert.deepEqual(toAgent(runner.status(id)).thinkingOptions, options);
    assert.deepEqual(readRunnerAgentSync(id, { home }).thinkingOptions, options);

    assert.throws(() => runner.setConfig(id, { thinkingOptionId: 'max' }), /reasoning effort "max" is not offered/);
    assert.deepEqual(runner.setConfig(id, { thinkingOptionId: 'low' }), { appliesFrom: 'next-turn', busy: true });
    const method = config ? 'session/set_config_option' : 'session/set_model';
    assert.equal(proc.calls.some((c) => c.method === method), false);
    runner.send(id, 'next');
    proc.finishFirst();
    for (let i = 0; i < 8 && runner.status(id).status !== 'idle'; i++) await tick();

    assert.equal(runner.status(id).status, 'idle');
    assert.equal(spawnImpl.state.procs.length, 1);
    assert.deepEqual(proc.calls.map((c) => c.method), ['initialize', 'session/new', 'session/prompt', method, 'session/prompt']);
    assert.deepEqual(proc.calls[3].params, config
      ? { sessionId: 'S1', configId: 'reasoning_effort', value: 'low' }
      : { sessionId: 'S1', modelId: 'm[low]' });
    assert.equal(runner.status(id).meta.thinkingOptionId, 'low');
    if (config) {
      const updated = [{ id: 'low', label: 'low' }, { id: 'rejected', label: 'rejected' }];
      assert.deepEqual(toAgent(runner.status(id)).thinkingOptions, updated);
      assert.deepEqual(readRunnerAgentSync(id, { home }).thinkingOptions, updated);
      assert.deepEqual(runner.status(id).offered.models, []);
      assert.deepEqual(runner.setConfig(id, { thinkingOptionId: 'rejected' }), { appliesFrom: 'next-turn', busy: false });
      await tick();
      assert.equal(runner.status(id).meta.thinkingOptionId, 'low');
      assert.ok(runner.timeline(id).some((e) => e.type === 'stderr' && e.line.includes('provider rejected effort')));
    }
  });
}

test('ACP accepts a parked agent’s advertised effort and applies it on resume', async (t) => {
  const session = {
    sessionId: 'S1',
    models: { currentModelId: 'm[medium]', availableModels: ['m[medium]', 'm[low]', 'other'].map((modelId) => ({ modelId })) },
  };
  const spawnImpl = acpSpawn({ session });
  const adapter = createAcpAdapter({ spawnImpl, provider: 'acme', command: 'acme', args: [], mcp: false, resolved: { file: '/bin/fake', args: [] } });
  const runner = new Runner({ dir: tmp(), adapters: { acme: adapter }, parkGraceMs: 60_000 });
  const id = runner.create({ provider: 'acme', model: 'm', cwd: '.', prompt: 'first' });
  t.after(() => runner.kill(id));
  for (let i = 0; i < 8 && runner.status(id).status !== 'idle'; i++) await tick();
  runner.park(id);
  assert.equal(runner.status(id).status, 'parked');
  assert.throws(() => runner.setConfig(id, { thinkingOptionId: 'max' }), /reasoning effort "max" is not offered/);
  assert.deepEqual(runner.setConfig(id, { thinkingOptionId: 'low' }), { appliesFrom: 'next-turn', busy: false });
  assert.equal(runner.status(id).meta.thinkingOptionId, 'low');

  runner.send(id, 'next');
  for (let i = 0; i < 8 && runner.status(id).status !== 'idle'; i++) await tick();
  assert.equal(runner.status(id).status, 'idle');
  const calls = spawnImpl.state.procs[1].calls;
  assert.deepEqual(calls.slice(-2).map((call) => call.method), ['session/set_model', 'session/prompt']);
  assert.equal(calls.at(-2).params.modelId, 'm[low]');
  assert.equal(runner.status(id).meta.thinkingOptionId, 'low');

  runner.park(id);
  runner.setConfig(id, { model: 'other' });
  assert.deepEqual(runner.status(id).offered.efforts, []);
  assert.throws(() => runner.setConfig(id, { thinkingOptionId: 'medium' }), /without a live session advertising effort/);
});

test('ACP applies a combined model and effort patch using the target model’s config options on restart', async (t) => {
  const modelConfigOptions = (model) => [
    { id: 'model', currentValue: model, options: [{ value: 'm' }, { value: 'other' }] },
    { id: 'reasoning_effort', currentValue: 'medium', options: [{ value: 'medium' }, { value: model === 'm' ? 'low' : 'high' }] },
  ];
  const spawnImpl = acpSpawn({ session: { sessionId: 'S1', configOptions: modelConfigOptions('m') }, modelConfigOptions });
  const adapter = createAcpAdapter({ spawnImpl, provider: 'acme', command: 'acme', args: [], mcp: false, resolved: { file: '/bin/fake', args: [] } });
  const runner = new Runner({ dir: tmp(), adapters: { acme: adapter }, parkGraceMs: 60_000 });
  const id = runner.create({ provider: 'acme', model: 'm', cwd: '.', prompt: 'first' });
  t.after(() => runner.kill(id));
  for (let i = 0; i < 8 && runner.status(id).status !== 'idle'; i++) await tick();
  assert.equal(runner.status(id).status, 'idle');

  assert.deepEqual(runner.setConfig(id, { model: 'other', thinkingOptionId: 'high' }), { appliesFrom: 'next-turn', busy: false });
  assert.equal(runner.status(id).status, 'parked');
  runner.send(id, 'next');
  for (let i = 0; i < 8 && runner.status(id).status !== 'idle'; i++) await tick();

  assert.equal(runner.status(id).status, 'idle');
  assert.deepEqual(runner.status(id).offered.efforts, ['medium', 'high']);
  assert.equal(runner.status(id).meta.thinkingOptionId, 'high');
  const calls = spawnImpl.state.procs[1].calls;
  assert.deepEqual(calls.map((c) => c.method), ['initialize', 'session/resume', 'session/set_config_option', 'session/set_config_option', 'session/prompt']);
  assert.deepEqual(calls.slice(2, 4).map((c) => c.params), [
    { sessionId: 'S1', configId: 'model', value: 'other' },
    { sessionId: 'S1', configId: 'reasoning_effort', value: 'high' },
  ]);
});

test('ACP validates effort against the model queued for restart during a running turn', async (t) => {
  const session = { sessionId: 'S1', models: { currentModelId: 'm[medium]', availableModels: ['m[medium]', 'm[low]', 'other[medium]', 'other[high]'].map((modelId) => ({ modelId })) } };
  const spawnImpl = acpSpawn({ session, holdFirst: true });
  const adapter = createAcpAdapter({ spawnImpl, provider: 'acme', command: 'acme', args: [], mcp: false, resolved: { file: '/bin/fake', args: [] } });
  const runner = new Runner({ dir: tmp(), adapters: { acme: adapter }, parkGraceMs: 60_000 });
  const id = runner.create({ provider: 'acme', model: 'm', cwd: '.', prompt: 'first' });
  t.after(() => runner.kill(id));
  for (let i = 0; i < 8 && !spawnImpl.state.procs[0]?.finishFirst; i++) await tick();
  const [first] = spawnImpl.state.procs;
  assert.equal(typeof first.finishFirst, 'function');

  assert.deepEqual(runner.setConfig(id, { model: 'other' }), { appliesFrom: 'next-turn', busy: true });
  assert.throws(() => runner.setConfig(id, { thinkingOptionId: 'low' }), /reasoning effort "low" is not offered/);
  assert.deepEqual(runner.setConfig(id, { thinkingOptionId: 'high' }), { appliesFrom: 'next-turn', busy: true });
  assert.deepEqual(first.calls.map((c) => c.method), ['initialize', 'session/new', 'session/prompt']);
  first.finishFirst();
  for (let i = 0; i < 8 && runner.status(id).status !== 'parked'; i++) await tick();
  assert.equal(runner.status(id).status, 'parked');

  runner.send(id, 'next');
  for (let i = 0; i < 8 && !spawnImpl.state.procs[1]?.finishFirst; i++) await tick();
  const [, second] = spawnImpl.state.procs;
  assert.deepEqual(second.calls.map((c) => c.method), ['initialize', 'session/resume', 'session/set_model', 'session/prompt']);
  assert.deepEqual(second.calls[2].params, { sessionId: 'S1', modelId: 'other[high]' });
  second.finishFirst();
});

test('opencode (ACP): same patch path; mode lands in meta.acpMode, thinking null clears, thinking value refused', () => {
  assert.deepEqual(configPatch('opencode', { model: 'deepseek/deepseek-flash', modeId: 'build' }), { model: 'deepseek/deepseek-flash', acpMode: 'build' });
  assert.deepEqual(configPatch('opencode', { thinkingOptionId: null }), { thinkingOptionId: null });
  assert.throws(() => configPatch('opencode', { thinkingOptionId: 'low' }), /opencode: thinking level is not supported/);
  assert.deepEqual(configPatch('claude', { modeId: 'acceptEdits', thinkingOptionId: 'max' }), { permissionMode: 'acceptEdits', thinkingOptionId: 'max' });
  assert.throws(() => configPatch('claude', { modeId: 'build' }), /claude: unsupported mode/);
  assert.deepEqual(configPatch('custom-acp', { modeId: 'build' }), { acpMode: 'build' });
});

test('route: POST /agents/:id/config -> backend.setAgentConfig; runner 400 message surfaces; runner HTTP route validates', async () => {
  const { handleRunnerApi } = await import('../server/runner-api.mjs');
  const seen = [];
  const backend = { setAgentConfig: async (id, body) => { seen.push({ id, body }); if (body.modeId === 'bad') { const e = new Error('claude: unsupported mode "bad"'); e.status = 400; throw e; } return { appliesFrom: 'next-turn', busy: true }; } };
  const run = async (body) => {
    const out = {};
    await handleRunnerApi({ url: '/__vibesquad/runner/agents/rn-abc/config', method: 'POST' }, {}, { readBody: async () => body, sendJson: (_r, code, json) => Object.assign(out, { code, json }), backend, lanes: () => new Set(['x']) });
    return out;
  };
  assert.deepEqual(await run({ model: 'claude-opus-5-5' }), { code: 200, json: { ok: true, appliesFrom: 'next-turn', busy: true } });
  assert.deepEqual(seen[0], { id: 'rn-abc', body: { model: 'claude-opus-5-5' } });
  const bad = await run({ modeId: 'bad' });
  assert.equal(bad.code, 400);
  assert.match(bad.json.error, /unsupported mode/);
});

test('backend.setAgentConfig posts the runner /config route and returns appliesFrom/busy', async () => {
  const { RunnerBackend } = await import('../server/backend/runner-backend.mjs');
  const calls = [];
  const b = Object.create(RunnerBackend.prototype);
  b.rc = { request: async (method, route, body) => { calls.push({ method, route, body }); return { ok: true, appliesFrom: 'next-turn', busy: true }; } };
  assert.deepEqual(await b.setAgentConfig('rn-1', { model: 'm', thinkingOptionId: null }), { appliesFrom: 'next-turn', busy: true });
  assert.deepEqual(calls, [{ method: 'POST', route: '/agents/rn-1/config', body: { model: 'm', thinkingOptionId: null } }]);
});

test('toAgent exposes currentModeId alongside modeId (the pickers read currentModeId)', async () => {
  const { toAgent } = await import('../server/backend/runner-backend.mjs');
  const a = toAgent({ id: 'rn-1', provider: 'claude', model: 'claude-opus-5-5', cwd: '.', meta: { permissionMode: 'plan' }, status: 'idle' });
  assert.equal(a.currentModeId, 'plan');
  assert.equal(a.modeId, 'plan');
});

test('DrawerHeader pickers call the runner config route and say "Applies from the next turn." only when busy', async () => {
  const src = readFileSync(path.join(ROOT, 'src', 'DrawerHeader.tsx'), 'utf8') + readFileSync(path.join(ROOT, 'src', 'useAgentConfig.tsx'), 'utf8');
  assert.doesNotMatch(src, /not supported on runner agents yet/);
  assert.match(src, /setModeHelper[\s\S]{0,200}runnerSetConfig\(agent\.id, \{ modeId \}\)/);
  assert.match(src, /setModelHelper[\s\S]{0,200}runnerSetConfig\(agent\.id, \{ model: modelId \}\)/);
  assert.match(src, /setThinkingHelper[\s\S]{0,220}runnerSetConfig\(agent\.id, \{ thinkingOptionId: optionId \}\)/);
  const start = src.indexOf('export const CONFIG_NEXT_TURN');
  const end = src.indexOf('export async function setModeHelper');
  const mod = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(stripTypeScriptTypes(src.slice(start, end)))}`);
  assert.equal(mod.configNote({ busy: true }), 'Applies from the next turn.');
  assert.equal(mod.configNote({ busy: false }), '');
  assert.equal(mod.configNote(undefined), '');
  for (const call of ['setModelHelper(agent, next)', 'setModeHelper(agent, next)', 'setModeHelper(agent, e.target.value)', 'setThinkingHelper(agent, e.target.value || null)']) {
    assert.ok(src.includes(`${call}.then((r) => setReloadError(configNote(r)))`), `${call} shows the note`);
  }
  const bridge = readFileSync(path.join(ROOT, 'src', 'runnerBridge.ts'), 'utf8');
  assert.match(bridge, /runnerSetConfig[\s\S]{0,200}post\(id, "config", \{ \.\.\.cfg, source: "ui-picker" \}\)/);
});

// ---- N4-fix1 ----
test('fix1.1 ACP agent reports the modes/models it really offers; unoffered values are refused with a clear error, never skipped', async () => {
  const { toAgent } = await import('../server/backend/runner-backend.mjs');
  const spawnImpl = acpSpawn();
  const adapter = createAcpAdapter({ spawnImpl, provider: 'antigravity-cli', mcp: false, resolved: { file: '/bin/fake', args: [] } });
  const runner = new Runner({ dir: tmp(), adapters: { 'antigravity-cli': adapter }, parkGraceMs: 60_000 });
  const id = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: '.', prompt: 'hi' });
  for (let i = 0; i < 8; i++) await tick();
  const rec = runner.status(id);
  assert.deepEqual(rec.offered.modes, ['default', 'accept-edits']);
  const agent = toAgent(rec);
  assert.deepEqual(agent.availableModes.map((m) => m.id), ['default', 'accept-edits'], 'real ACP modes, not claude permission modes');
  assert.deepEqual(agent.thinkingOptions, [], 'no ACP effort option was advertised');
  const before = runner.timeline(id).length;
  assert.throws(() => runner.setConfig(id, { modeId: 'plan' }), /mode "plan" is not offered \(one of default, accept-edits\)/);
  assert.throws(() => runner.setConfig(id, { model: 'gpt-9' }), /model "gpt-9" is not offered/);
  assert.equal(runner.timeline(id).length, before, 'refused change writes nothing');
  assert.doesNotThrow(() => runner.setConfig(id, { model: 'gemini-2.5-pro', modeId: 'accept-edits' }));
});

test('fix1.1 claude agents carry the 6 permission modes + effort levels; UI helpers use them, fallback only for DEMO/staged', async () => {
  const { toAgent } = await import('../server/backend/runner-backend.mjs');
  const a = toAgent({ id: 'rn-1', provider: 'claude', cwd: '.', meta: {}, status: 'idle' });
  assert.deepEqual(a.availableModes.map((m) => m.id), ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto']);
  assert.deepEqual(a.thinkingOptions.map((m) => m.id), ['low', 'medium', 'high', 'xhigh', 'max']);
  const g = toAgent({ id: 'rn-2', provider: 'opencode', cwd: '.', meta: {}, status: 'idle' });
  assert.deepEqual(g.availableModes, [], 'no modes known before the first session: no Claude fallback');
  const src = readFileSync(path.join(ROOT, 'src', 'DrawerHeader.tsx'), 'utf8');
  const hookSrc = readFileSync(path.join(ROOT, 'src', 'useAgentConfig.tsx'), 'utf8');
  const s = src.indexOf('export const FALLBACK_MODES');
  const e = src.indexOf('export function nextModeInCycle');
  const mod = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(stripTypeScriptTypes(src.slice(s, e)))}`);
  assert.deepEqual(mod.modesFor(g, false), []);
  assert.equal(mod.modesFor(g, true).length, 5, 'DEMO/staged keeps the fallback list');
  assert.deepEqual(mod.thinkingLevelsFor(g, false), []);
  assert.deepEqual(mod.thinkingLevelsFor(a, false), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.doesNotMatch(src, /availableModes\?\.length\) \? agent\.availableModes : FALLBACK_MODES/);
  assert.match(hookSrc, /thinkingSelect = !thinkingLevels\.length \? null/);
});

test('fix1.2 readRunnerAgentSync reports the effective (meta) model and offered modes', async () => {
  const { readRunnerAgentSync } = await import('../server/backend/runner-backend.mjs');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const home = tmp();
  mkdirSync(path.join(home, 'agents'));
  const ev = (o, seq) => JSON.stringify({ seq, ts: 1000 + seq, ...o });
  writeFileSync(path.join(home, 'agents', 'rn-sync1.jsonl'), [
    ev({ type: 'created', provider: 'antigravity-cli', model: 'gemini-4-argon', cwd: '.', meta: {} }, 1),
    ev({ type: 'session', sessionId: 'S', model: 'gemini-4-argon-medium', modes: ['default', 'accept-edits'], models: ['gemini-2.5-pro'] }, 2),
    ev({ type: 'meta', patch: { model: 'gemini-2.5-pro', acpMode: 'accept-edits' } }, 3),
  ].join('\n') + '\n');
  const a = readRunnerAgentSync('rn-sync1', { home, liveness: null });
  assert.equal(a.model, 'gemini-2.5-pro');
  assert.equal(a.modeId, 'accept-edits');
  assert.deepEqual(a.availableModes.map((m) => m.id), ['default', 'accept-edits']);
});

test('fix1.3 _resume of an unstarted queued agent uses the folded log spec, not the stale job spec', async () => {
  const spawnImpl = claudeSpawn();
  const runner = new Runner({ dir: tmp(), adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) }, parkGraceMs: 60_000, turnCaps: { claude: 1 } });
  runner.create({ provider: 'claude', model: 'claude-sonnet-5-5', cwd: '.', prompt: 'A' }); // takes the only turn slot
  const b = runner.create({ provider: 'claude', model: 'claude-sonnet-5-5', cwd: '.', prompt: 'B' });
  await tick();
  assert.equal(runner.status(b).status, 'queued');
  runner.queue = runner.queue.filter((j) => j.id !== b); // the in-memory job is gone (as after a runner restart); the log still says queued
  runner.setConfig(b, { model: 'claude-opus-5-5' });
  const stale = { provider: 'claude', model: 'claude-sonnet-5-5', cwd: '.', meta: {} };
  runner._resume(b, stale);
  await tick();
  assert.equal(flag(spawnImpl.calls.at(-1).args, '--model'), 'claude-opus-5-5');
});

// idea-2850: every post-spawn config change records who asked, next to (not inside) the meta patch.
test('setConfig records the source on the meta event; absent source defaults to "unknown"', async () => {
  const { runner, spawnImpl } = claudeRunner();
  const id = runner.create({ provider: 'claude', model: 'claude-sonnet-5-5', cwd: '.', prompt: 'hi', meta: { permissionMode: 'auto' } });
  await tick();
  spawnImpl.calls[0].child.finish();
  await tick();
  runner.setConfig(id, { thinkingOptionId: 'high', source: 'ui-picker' });
  runner.setConfig(id, { thinkingOptionId: 'medium' });
  runner.setConfig(id, { thinkingOptionId: 'low', source: '   ' });
  const metas = runner.timeline(id).filter((e) => e.type === 'meta' && e.patch?.thinkingOptionId);
  assert.deepEqual(metas.map((e) => [e.patch.thinkingOptionId, e.source]), [['high', 'ui-picker'], ['medium', 'unknown'], ['low', 'unknown']]);
  assert.equal('source' in metas[0].patch, false, 'source never leaks into the patch (the config itself is unchanged)');
});

test('backend.setAgentConfig forwards source only when given', async () => {
  const { RunnerBackend } = await import('../server/backend/runner-backend.mjs');
  const calls = [];
  const b = Object.create(RunnerBackend.prototype);
  b.rc = { request: async (m, route, body) => { calls.push(body); return { appliesFrom: 'next-turn' }; } };
  await b.setAgentConfig('rn-1', { thinkingOptionId: 'high', source: 'profile-enforce' });
  await b.setAgentConfig('rn-1', { thinkingOptionId: 'high' });
  assert.deepEqual(calls, [{ thinkingOptionId: 'high', source: 'profile-enforce' }, { thinkingOptionId: 'high' }]);
});

test('configChangeMetric: one metric line for a Buddy/lead effort change naming the source; none for workers or non-effort changes', async () => {
  const { configChangeMetric } = await import('../runner/server.mjs');
  const logs = [];
  const mk = (role) => ({ status: () => ({ meta: { role, team: 't', lane: 'l' } }) });
  configChangeMetric(mk('brainstorm'), (e) => logs.push(e), 'rn-1', { thinkingOptionId: 'high' }, 'ui-picker');
  configChangeMetric(mk('worker'), (e) => logs.push(e), 'rn-2', { thinkingOptionId: 'high' }, 'ui-picker');
  configChangeMetric(mk('lead'), (e) => logs.push(e), 'rn-3', { model: 'm' }, 'api');
  configChangeMetric({ status: () => { throw new Error('boom'); } }, (e) => logs.push(e), 'rn-4', { thinkingOptionId: 'x' }, 'api');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].type, 'metric');
  assert.match(logs[0].text, /rn-1 \(brainstorm\) thinkingOptionId -> high source=ui-picker/);
});

test('sanitizeSource strips C0/C1 control chars incl. newlines; empty after strip -> unknown', async () => {
  const { sanitizeSource } = await import('../runner/runner.mjs');
  assert.equal(sanitizeSource('ui\n[FAKE] x\u0085y\u0007'), 'ui[FAKE] xy');
  assert.equal(sanitizeSource('\n\u0001\u009f '), 'unknown');
  assert.equal(sanitizeSource(undefined), 'unknown');
  const { runner, spawnImpl } = claudeRunner();
  const id = runner.create({ provider: 'claude', model: 'claude-sonnet-5-5', cwd: '.', prompt: 'hi', meta: { permissionMode: 'auto' } });
  await tick();
  spawnImpl.calls[0].child.finish();
  await tick();
  runner.setConfig(id, { thinkingOptionId: 'high', source: 'a\nb' });
  runner.setConfig(id, { thinkingOptionId: 'low', source: '\r\n' });
  const metas = runner.timeline(id).filter((e) => e.type === 'meta' && e.patch?.thinkingOptionId);
  assert.deepEqual(metas.map((e) => e.source), ['ab', 'unknown']);
});

test('configChangeMetric: role read through identityOf (labels role / "buddy" alias)', async () => {
  const { configChangeMetric } = await import('../runner/server.mjs');
  const logs = [];
  const mk = (meta) => ({ status: () => ({ meta }) });
  configChangeMetric(mk({ team: 't', lane: 'l', labels: { role: 'Buddy' } }), (e) => logs.push(e), 'rn-1', { thinkingOptionId: 'high' }, 'api');
  configChangeMetric(mk({ team: 't', lane: 'l', labels: { role: 'lead' } }), (e) => logs.push(e), 'rn-2', { thinkingOptionId: 'high' }, 'api');
  assert.equal(logs.length, 2);
});

// idea-3109 r16 H2 (Review r2 rn-1dbbe3048c31): every runner launch re-checks the Lead model rule (server/lead-model-guard.mjs).
const LEAD_SESSION = { sessionId: 'S1', models: { currentModelId: 'gemini-4-neon-high', availableModels: ['gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low'].map((modelId) => ({ modelId })) }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } };
const leadRunner = () => {
  const spawnImpl = acpSpawn({ session: LEAD_SESSION });
  const adapter = createAcpAdapter({ spawnImpl, provider: 'antigravity-cli', mcp: false, resolved: { file: '/bin/fake', args: [] } });
  return { spawnImpl, runner: new Runner({ dir: tmp(), adapters: { 'antigravity-cli': adapter }, parkGraceMs: 60_000 }) };
};
const setModels = (proc) => proc.calls.filter((c) => c.method === 'session/set_model').map((c) => c.params.modelId);
const LEAD_META = (labels = {}) => ({ role: 'lead', thinkingOptionId: 'medium', labels: { role: 'lead', lane: 'l', ...labels } });

test('idea-3109 r16 H2: a pre-upgrade Hydrogen Lead with no recorded owner pin launches and resumes on gemini-4-neon', async () => {
  const { runner, spawnImpl } = leadRunner();
  const id = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-hydrogen-medium', cwd: '.', prompt: 'hi', meta: LEAD_META() });
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(runner.status(id).model, 'gemini-4-neon');
  assert.deepEqual(setModels(spawnImpl.state.procs[0]).filter((m) => /hydrogen/.test(m)), []);
  runner.park(id);
  runner.send(id, 'again');
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(spawnImpl.state.procs.length, 2);
  assert.deepEqual(spawnImpl.state.procs.flatMap(setModels).filter((m) => /hydrogen/.test(m)), []);
  assert.ok(runner.timeline(id).some((e) => e.type === 'meta' && e.source === 'lead-guard' && e.patch.model === 'gemini-4-neon'));
});

test('idea-3109 r16 H2: a recorded owner pin keeps exactly the pinned Hydrogen model; a non-Lead keeps Hydrogen', async () => {
  const { runner } = leadRunner();
  const pinned = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-hydrogen-medium', cwd: '.', prompt: 'hi', meta: LEAD_META({ 'vs.lead-pin': 'gemini-4-hydrogen-medium' }) });
  const worker = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-hydrogen-low', cwd: '.', prompt: 'hi', meta: { role: 'worker', labels: { role: 'worker' } } });
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(runner.status(pinned).model, 'gemini-4-hydrogen-medium');
  assert.equal(runner.status(worker).model, 'gemini-4-hydrogen-low');
});

test('idea-3109 r16 H2: a Lead config change to Hydrogen is refused without an owner pin; the owner change records the pin and launches', async () => {
  const { runner, spawnImpl } = leadRunner();
  const id = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-neon', cwd: '.', prompt: 'hi', meta: LEAD_META() });
  for (let i = 0; i < 8; i++) await tick();
  assert.throws(() => runner.setConfig(id, { model: 'gemini-4-hydrogen-medium', source: 'rn-lead' }), (e) => e.status === 403);
  assert.throws(() => runner.setConfig(id, { model: 'gemini-4-hydrogen-medium', source: 'profile-enforce' }), (e) => e.status === 403);
  assert.equal(runner.status(id).model, 'gemini-4-neon');
  runner.setConfig(id, { model: 'gemini-4-hydrogen-medium', source: 'ui-picker', ownerPin: true });
  runner.send(id, 'again');
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(runner.status(id).model, 'gemini-4-hydrogen-medium');
  assert.ok(spawnImpl.state.procs.length >= 2);
  assert.deepEqual(setModels(spawnImpl.state.procs.at(-1)), ['gemini-4-hydrogen-medium']);
});

test('idea-3126: a Lead owner pin is recorded with the model only after config validation succeeds', async () => {
  const { runner } = leadRunner();
  const id = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-neon', cwd: '.', prompt: 'hi', meta: LEAD_META() });
  for (let i = 0; i < 8; i++) await tick();
  const model = 'gemini-4-hydrogen-medium';
  const ownerConfig = { source: 'ui-picker', ownerPin: true };
  const before = runner.timeline(id).filter((event) => event.type === 'meta');

  assert.throws(() => runner.setConfig(id, { ...ownerConfig, model, modeId: 'plan' }), /mode "plan" is not offered/);
  assert.equal(runner.status(id).meta.labels[LEAD_PIN_LABEL], undefined);
  assert.deepEqual(runner.timeline(id).filter((event) => event.type === 'meta'), before);

  runner.setConfig(id, { ...ownerConfig, model });
  assert.deepEqual(runner.status(id).meta.labels, LEAD_META({ [LEAD_PIN_LABEL]: model }).labels);
  const accepted = runner.timeline(id).filter((event) => event.type === 'meta');
  assert.equal(accepted.length, before.length + 1);
  assert.deepEqual(accepted.at(-1).patch, { model, labels: { [LEAD_PIN_LABEL]: model } });
  assert.equal(accepted.at(-1).source, ownerConfig.source);

  assert.throws(() => runner.setConfig(id, { ...ownerConfig, model: 'gemini-4-hydrogen-low', modeId: 'plan' }), /mode "plan" is not offered/);
  assert.equal(runner.status(id).meta.labels[LEAD_PIN_LABEL], model);
  assert.deepEqual(runner.timeline(id).filter((event) => event.type === 'meta'), accepted);
});

// idea-3109 r16 gap 4b: an admin meta patch (updateMeta) is held to the same rule at write time, not only at the next launch.
test('idea-3109 r16 gap 4b: an admin meta patch moving an unpinned Lead to Hydrogen records gemini-4-neon; a pinned Lead and a worker keep the patch', async () => {
  const { runner } = leadRunner();
  const lead = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-neon', cwd: '.', prompt: 'hi', meta: LEAD_META() });
  const pinned = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-neon', cwd: '.', prompt: 'hi', meta: LEAD_META({ 'vs.lead-pin': 'gemini-4-hydrogen-low' }) });
  const worker = runner.create({ provider: 'antigravity-cli', model: 'gemini-4-neon', cwd: '.', prompt: 'hi', meta: { role: 'worker', labels: { role: 'worker' } } });
  for (let i = 0; i < 8; i++) await tick();
  await runner.updateMeta(lead, { model: 'gemini-4-hydrogen-medium' });
  await runner.updateMeta(pinned, { model: 'gemini-4-hydrogen-low', thinkingOptionId: 'low' });
  await runner.updateMeta(worker, { model: 'gemini-4-hydrogen-medium' });
  const metaModel = (id) => runner.timeline(id).filter((e) => e.type === 'meta' && e.patch?.model).at(-1)?.patch.model;
  assert.equal(metaModel(lead), 'gemini-4-neon');
  assert.equal(metaModel(pinned), 'gemini-4-hydrogen-low');
  assert.equal(metaModel(worker), 'gemini-4-hydrogen-medium');
});
