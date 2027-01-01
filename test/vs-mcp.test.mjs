// Block 3/4: runner auto mode + child env, VS MCP server (stdio round trip + Paseo-name aliases), vs spawn/send/status,
// and rn- identity through the backend seam. Every filesystem touch is under a temp HOME/VIBESQUAD_HOME.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner, agentEnv } from '../runner/runner.mjs';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { createAcpAdapter } from '../runner/adapters/acp.mjs';
import { toAgent, readRunnerAgentSync } from '../server/backend/runner-backend.mjs';
import { DEFAULT_PACK_PROFILES } from '../server/profiles.mjs';
import { ALIASES, callTool, createContext, VS_TOOLS } from '../server/mcp/tools.mjs';
import { appendVsLogEntry } from '../server/brainstorm.mjs';
import { collectOpenDecisions } from '../server/decisions.mjs';
import { handleMessage, toolList } from '../server/mcp/server.mjs';
import { commandAgentVerb, parseArgs, resolveIdentity, runAgentVerb } from '../cli/vs.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const MCP_SERVER = path.join(ROOT, 'server', 'mcp', 'server.mjs');
const CLI = path.join(ROOT, 'cli', 'vs.mjs');
// idea-672: every temp dir this file makes is removed in a file-level after(), pass or fail (node:test runs it on failure too).
const tmpDirs = [];
const tmp = () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'vs-mcp-'));
  tmpDirs.push(d);
  return d;
};
after(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tick = () => new Promise((r) => setTimeout(r, 15));

function isolatedEnv(extra = {}) {
  const home = tmp();
  return {
    ...process.env, HOME: home, USERPROFILE: home, VIBESQUAD_HOME: path.join(home, '.vibesquad'), PASEO_HOME: path.join(home, '.paseo'),
    PASEO_AGENT_ID: '', VS_AGENT_ID: '', VS_AGENT_TOKEN: '', VS_TEAM: '', VS_LANE: '', VS_ROLE: '', VS_ORD: '', VS_RUNNER_LANES: '', ...extra,
  };
}

function fakeSpawn() {
  const calls = [];
  const impl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.written = [];
    child.stdin.on('data', (d) => { for (const l of String(d).split('\n').filter(Boolean)) child.written.push(JSON.parse(l)); });
    child.kill = () => child.emit('exit', null, 'SIGTERM');
    calls.push({ file, args, opts, child });
    return child;
  };
  impl.calls = calls;
  return impl;
}

const flagValue = (args, name) => args[args.indexOf(name) + 1];

// ---------- runner: permission mode, MCP wiring, child env ----------

test('claude adapter: permission mode defaults to auto, explicit mode wins', () => {
  const spawnImpl = fakeSpawn();
  const adapter = createClaudeAdapter({ spawnImpl, command: process.execPath });
  adapter.start({ cwd: process.cwd(), meta: {}, emit() {}, onExit() {} });
  adapter.start({ cwd: process.cwd(), meta: { permissionMode: 'plan' }, emit() {}, onExit() {} });
  assert.equal(flagValue(spawnImpl.calls[0].args, '--permission-mode'), 'auto');
  assert.equal(flagValue(spawnImpl.calls[1].args, '--permission-mode'), 'plan');
});

test('toAgent: modeId reflects the effective claude mode', () => {
  assert.equal(toAgent({ id: 'rn-1', provider: 'claude', meta: {} }).modeId, 'auto');
  assert.equal(toAgent({ id: 'rn-1', provider: 'claude', meta: { permissionMode: 'plan' } }).modeId, 'plan');
  assert.equal(toAgent({ id: 'rn-1', provider: 'opencode', meta: {} }).modeId, null);
});

test('claude adapter: --mcp-config names the vibesquad server and tools are pre-allowed', (t) => {
  const spawnImpl = fakeSpawn();
  const cfgRoot = mkdtempSync(path.join(os.tmpdir(), 'vs-mcp-cfg-'));
  t.after(() => rmSync(cfgRoot, { recursive: true, force: true }));
  const promptsDir = path.join(cfgRoot, 'prompts');
  const adapter = createClaudeAdapter({ spawnImpl, command: process.execPath, promptsDir });
  const env = { VS_AGENT_ID: 'rn-a1', VS_LANE: 'own', SECRET_THING: 'nope' };
  adapter.start({ cwd: process.cwd(), meta: {}, env, emit() {}, onExit() {} });
  const { args } = spawnImpl.calls[0];
  const cfgFile = flagValue(args, '--mcp-config'); // a file path, not inline JSON
  const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  adapter.cleanup('agent');
  assert.ok(!existsSync(cfgFile));
  assert.equal(cfg.mcpServers.vibesquad.command, process.execPath);
  assert.deepEqual(cfg.mcpServers.vibesquad.args, [MCP_SERVER]);
  assert.equal(cfg.mcpServers.vibesquad.env.VS_AGENT_ID, 'rn-a1');
  assert.equal(cfg.mcpServers.vibesquad.env.SECRET_THING, undefined);
  assert.equal(flagValue(args, '--allowedTools'), 'mcp__vibesquad');
  assert.ok(existsSync(cfg.mcpServers.vibesquad.args[0]));
});

test('acp adapter: session/new carries the vibesquad MCP server', async () => {
  const spawnImpl = fakeSpawn();
  const adapter = createAcpAdapter({ spawnImpl, command: process.execPath });
  adapter.start({ cwd: process.cwd(), env: { VS_AGENT_ID: 'rn-b2' }, emit() {}, onExit() {} });
  const child = spawnImpl.calls[0].child;
  await tick();
  child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\n');
  await tick();
  const sessionNew = child.written.find((m) => m.method === 'session/new');
  assert.equal(sessionNew.params.mcpServers.length, 1);
  const srv = sessionNew.params.mcpServers[0];
  assert.equal(srv.name, 'vibesquad');
  assert.equal(srv.command, process.execPath);
  assert.deepEqual(srv.args, [MCP_SERVER]);
  assert.deepEqual(srv.env, [{ name: 'VS_AGENT_ID', value: 'rn-b2' }]);
});

test('agentEnv: stale runner identity is replaced by the agent\'s own', () => {
  const base = { PASEO_AGENT_ID: 'lead-that-started-runner', VS_AGENT_ID: 'stale', VS_TEAM: 'old', VS_LANE: 'old', VS_ROLE: 'lead', VS_ORD: '9', KEEP: '1' };
  const env = agentEnv('rn-abc', { team: 'efi', lane: 'own', role: 'worker', ord: 3 }, base);
  assert.equal(env.VS_AGENT_ID, 'rn-abc');
  assert.equal(env.PASEO_AGENT_ID, 'rn-abc');
  assert.deepEqual([env.VS_TEAM, env.VS_LANE, env.VS_ROLE, env.VS_ORD], ['efi', 'own', 'worker', '3']);
  assert.equal(env.KEEP, '1');
  const bare = agentEnv('rn-abc', {}, base);
  assert.equal(bare.VS_TEAM, undefined, 'no stale team leaks into an agent without one');
});

test('runner passes the per-agent env to the child process', () => {
  const spawnImpl = fakeSpawn();
  const runner = new Runner({ dir: tmp(), adapters: { claude: createClaudeAdapter({ spawnImpl, command: process.execPath }) } });
  const id = runner.create({ provider: 'claude', cwd: process.cwd(), meta: { team: 'efi', lane: 'own', role: 'worker' } });
  const { env } = spawnImpl.calls[0].opts;
  assert.equal(env.VS_AGENT_ID, id);
  assert.equal(env.PASEO_AGENT_ID, id);
  assert.equal(env.VS_LANE, 'own');
  assert.equal(env.VS_ROLE, 'worker');
});

// ---------- MCP server ----------

// X1d: every identity tool verifies its caller first, so a fake caller carries a token and the stub `verifyAgent` answers
// with the identity the test claims (the real one asks the runner over GET /verify-agent).
const FAKE_TOKEN = 'fake-agent-token';
function fakeCtx({ identity = { agentId: 'rn-caller', team: 'efi', lane: 'own', role: 'lead' }, runnerBackend, paseoBackend } = {}) {
  const logs = [];
  const used = [];
  const profiles = [{ id: 'agent_profile_x', name: 'Implement - Sonnet', role: 'worker', provider: 'claude', model: 'claude-sonnet-5-5', modeId: 'auto', notes: 'be good' },
    { id: 'agent_profile_l', name: 'Lead - Opus', role: 'lead', provider: 'claude', model: 'claude-opus-5-5', modeId: 'auto', notes: 'lead it' }];
  if (identity.agentId && !identity.token) identity = { ...identity, token: FAKE_TOKEN };
  const claimed = { ...identity };
  return {
    logs, used, identity, cwd: '/work',
    exp14: false, // EXP14 ctx arm (result.ctx + worker-ctx-arm metric) is covered in exp14-ctx.test.mjs
    verifyAgent: async ({ id, token }) => {
      if (id !== claimed.agentId || token !== claimed.token) throw Object.assign(new Error('agent token invalid'), { status: 403 });
      return { id, role: claimed.role, profile: claimed.role === "worker" ? "Implement" : claimed.profile, lane: claimed.lane, team: claimed.team };
    },
    loadProfiles: async () => profiles,
    resolveProfile: async (name) => {
      const p = profiles.find((x) => x.name === name || x.id === name);
      return p ? { profile: p, spawn: { provider: p.provider, model: p.model, modeId: p.modeId, systemPrompt: p.notes } } : null;
    },
    writeLog: async (e) => { logs.push(e); },
    withBackend: async (target, fn) => {
      const onRunner = String(target.id ?? '').startsWith('rn-') || (!target.id && target.lane === 'own');
      used.push(onRunner ? 'runner' : 'paseo');
      return fn(onRunner ? runnerBackend : paseoBackend);
    },
  };
}

function fakeBackend(tag) {
  const calls = [];
  return {
    calls,
    createAgent: async (req) => { calls.push(['createAgent', req]); return { id: `${tag}-new`, title: req.config.title }; },
    sendAgentPrompt: async (id, text) => { calls.push(['send', id, text]); },
    waitForFinish: async (id, ms) => { calls.push(['wait', id, ms]); return { status: 'idle' }; },
    fetchAgent: async (id) => ({ agent: { id, status: 'idle', title: 'T' } }),
    fetchAgentTimeline: async () => ({ entries: [{ item: { type: 'assistant_message', text: 'x'.repeat(5000) } }] }),
    fetchAgents: async () => ({ entries: [
      { agent: { id: `${tag}-1`, title: 'a', status: 'idle', labels: { lane: 'own', team: 'efi', role: 'worker' } } },
      { agent: { id: `${tag}-2`, title: 'b', status: 'idle', labels: { lane: 'other' } } },
    ] }),
    cancelAgent: async (id) => { calls.push(['cancel', id]); },
  };
}

test('MCP: initialize / tools/list / tools/call round trip over stdio', async () => {
  const env = isolatedEnv({ VS_AGENT_ID: 'rn-w1', VS_TEAM: 'efi', VS_LANE: 'own', VS_ROLE: 'worker' });
  const child = spawn(process.execPath, [MCP_SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const rpc = async (msg) => {
    child.stdin.write(JSON.stringify(msg) + '\n');
    for (let n = 0; n < 200; n++) { const hit = lines.find((l) => l.id === msg.id); if (hit) return hit; await tick(); }
    throw new Error('no response');
  };
  try {
    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    assert.equal(init.result.serverInfo.name, 'vibesquad');
    assert.ok(init.result.capabilities.tools);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = list.result.tools.map((t) => t.name);
    for (const n of [...Object.keys(VS_TOOLS), ...Object.keys(ALIASES)]) assert.ok(names.includes(n), `tool ${n} listed`);
    // X1d guard: an MCP server launched with VS_AGENT_ID and no VS_AGENT_TOKEN is nobody: report is a 403 tool error and
    // nothing lands on disk (before X1d the rollout fallback wrote the entry as rn-w1 straight to the team log).
    const call = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'report', arguments: { type: 'done', text: 'finished the thing' } } });
    assert.equal(call.result.isError, true, JSON.stringify(call));
    assert.match(call.result.content[0].text, /403/);
    assert.equal(existsSync(path.join(env.VIBESQUAD_HOME, 'teams', 'efi', 'log.jsonl')), false, 'no entry was written');
    const bad = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'report', arguments: { type: 'nope', text: 'x' } } });
    assert.equal(bad.result.isError, true);
    const unknown = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'zzz', arguments: {} } });
    assert.ok(unknown.error);
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test('MCP: handleMessage ignores notifications and lists every tool', async () => {
  assert.equal(await handleMessage({}, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(toolList().length, Object.keys(VS_TOOLS).length + Object.keys(ALIASES).length);
});

test('spawn_worker: profile -> provider/model/mode, inherits team+lane, role=worker, routes to the runner lane', async () => {
  const runnerBackend = fakeBackend('rn');
  const ctx = fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') });
  const out = await callTool(ctx, 'spawn_worker', { title: 'Do it', profile: 'Implement - Sonnet', prompt: 'go', labels: { role: 'brainstorm', lane: 'evil', feature: 'Do it', doing: 'Doing the task.' } });
  assert.deepEqual({ ...out, ab: undefined, route: undefined, spawned: undefined }, { id: 'rn-new', title: 'Do it', ab: undefined, route: undefined, spawned: undefined });
  assert.match(out.spawned, /^Implement · \S+ · arm$/, 'R2: Role · model · reason');
  const [, req] = runnerBackend.calls[0];
  assert.deepEqual([req.config.provider, req.config.model, req.config.modeId, req.config.cwd], ['claude', 'claude-sonnet-5-5', 'auto', '/work']);
  assert.equal(req.initialPrompt, 'go');
  assert.equal(req.labels.team, 'efi');
  assert.equal(req.labels.lane, 'own');
  assert.equal(req.labels.role, 'worker');
  assert.equal(req.labels.profile, 'Implement - Sonnet'); // by name: the plugin, failover and digest identity match names
  assert.equal(req.labels.job, 'Do it');
  assert.equal(req.env.VS_ROLE, 'worker');
  await assert.rejects(callTool(ctx, 'spawn_worker', { title: 't', profile: 'Nope', prompt: 'p' }), /unknown profile/);
});

const LEAD_TEAMS = [{ id: 'efi', name: 'EFI', paths: ['efi'], lanes: [{ id: 'own', name: 'Own', aliases: ['mine'] }, { id: 'ui', name: 'UI' }] }];
const leadAgent = (id, over = {}) => ({ id, title: id, status: 'idle', labels: { team: 'efi', lane: 'own', role: 'lead', ...over } });

// The real findLiveLeads (vs who filter) over a stubbed backend list; no runner needed.
function leadCtx({ role = 'brainstorm', lane = 'own', team = 'efi', agents = [], list, env = {} } = {}) {
  const runnerBackend = { ...fakeBackend('rn'), fetchAgents: list ?? (async () => ({ entries: agents.map((agent) => ({ agent })) })) };
  const ctx = fakeCtx({ identity: { agentId: 'rn-buddy', team, lane, role }, runnerBackend, paseoBackend: fakeBackend('ps') });
  ctx.teams = LEAD_TEAMS;
  ctx.findLiveLeads = createContext({ env, identity: ctx.identity, withBackend: ctx.withBackend, teams: LEAD_TEAMS }).findLiveLeads;
  return { ctx, runnerBackend };
}
const askLead = (ctx, extra = {}) => callTool(ctx, 'spawn_worker', { title: 'L', profile: 'Lead - Opus', prompt: 'lead', labels: { role: 'lead' }, ...extra });

test('spawn_worker: a Buddy starts the lane lead when none is live (lead labels + VS_ROLE=lead)', async () => {
  const { ctx, runnerBackend } = leadCtx({ agents: [leadAgent('rn-old', { role: 'former-lead' }), { ...leadAgent('rn-closed'), status: 'closed' }, leadAgent('rn-otherlane', { lane: 'ui' })] });
  assert.equal((await askLead(ctx)).id, 'rn-new');
  const req = runnerBackend.calls[0][1];
  assert.deepEqual([req.labels.role, req.labels.lane, req.labels.team, req.labels.lead, req.labels.profile], ['lead', 'own', 'efi', 'own', 'Lead - Opus']);
  assert.deepEqual([req.env.VS_ROLE, req.env.VS_LANE, req.env.VS_TEAM, req.env.VS_PROFILE], ['lead', 'own', 'efi', 'Lead - Opus']);
});

test('spawn_worker: cross-lane Lead alias uses the canonical target lane', async () => {
  for (const [callerLane, target, targetLane, profile, modelFamily] of [
    ['vibesquad', 'feature', 'feature', 'Lead - Claude', /^claude-opus-/],
    ['feature', 'bugs', 'bug-chaser', 'Lead - Claude', /^claude-opus-/],
  ]) {
    // Only a hub lead can spawn cross-lane, so make the feature lane the hub in the second Squad fixture.
    const { ctx, runnerBackend } = leadCtx({ role: 'lead', lane: callerLane });
    ctx.teams = [{ id: 'efi', lanes: [
      { id: callerLane, hub: true },
      { id: targetLane, aliases: [target] },
    ] }];
    runnerBackend.fetchAgent = async (id) => ({ agent: leadAgent(id, { lane: callerLane }) });
    ctx.withBackend = async (_target, fn) => fn(runnerBackend);
    const real = createContext({ identity: ctx.identity, teams: ctx.teams, withBackend: ctx.withBackend });
    ctx.findLiveLeads = real.findLiveLeads;
    ctx.resolveProfile = real.resolveProfile;
    ctx.loadProfiles = async () => DEFAULT_PACK_PROFILES;

    await askLead(ctx, { profile: 'Lead', labels: { lane: target } });
    const req = runnerBackend.calls[0][1];
    assert.deepEqual([req.labels.role, req.labels.lead, req.labels.lane, req.labels.profile], ['lead', targetLane, targetLane, profile]);
    assert.match(req.config.model, modelFamily);
    assert.deepEqual([req.env.VS_LANE, req.env.VS_PROFILE], [targetLane, profile]);
  }
});

test('spawn_worker: lead request is an error (no downgrade) unless Buddy + own lane + Lead profile + no live lead', async () => {
  for (const role of ['worker', 'lead', '']) {
    const { ctx, runnerBackend } = leadCtx({ role });
    await assert.rejects(askLead(ctx), role ? /only a brainstorm/ : /unrecognized callers/, role);
    assert.equal(runnerBackend.calls.length, 0);
  }
  const live = leadCtx({ agents: [leadAgent('rn-live')] });
  await assert.rejects(askLead(live.ctx), /already has a live lead \(rn-live\)/);
  const plain = leadCtx();
  await assert.rejects(askLead(plain.ctx, { profile: 'Implement - Sonnet' }), /not a "Lead - " profile/);
  await assert.rejects(askLead(plain.ctx, { labels: { role: 'lead', lane: 'ui' } }), /not the caller's lane/);
  assert.equal(plain.runnerBackend.calls.length, 0);
});

test('spawn_worker: lead spawn refuses when the lane list cannot be verified (fail closed)', async () => {
  const down = leadCtx({ list: async () => null });
  await assert.rejects(askLead(down.ctx), /can't verify the lane has no live lead/);
  const thrown = leadCtx({ list: async () => { throw new Error('boom'); } });
  await assert.rejects(askLead(thrown.ctx), /can't verify the lane has no live lead: boom/);
  for (const c of [down, thrown]) assert.equal(c.runnerBackend.calls.length, 0);
});

test('spawn_worker: lead spawn normalizes team/lane through the registry; a mismatched label is rejected', async () => {
  const alias = leadCtx({ lane: 'mine', team: 'EFI', agents: [leadAgent('rn-live')] });
  await assert.rejects(askLead(alias.ctx), /already has a live lead \(rn-live\)/); // alias caller still sees the canonical lane's lead
  const ok = leadCtx({ lane: 'mine', team: 'EFI' });
  await askLead(ok.ctx, { labels: { role: 'lead', lane: 'own', team: 'efi' } });
  assert.deepEqual([ok.runnerBackend.calls[0][1].labels.lane, ok.runnerBackend.calls[0][1].labels.team], ['own', 'efi']);
  await assert.rejects(askLead(leadCtx().ctx, { labels: { role: 'lead', team: 'other' } }), /not the caller's team/);
  await assert.rejects(askLead(leadCtx({ lane: 'ghost' }).ctx), /not in the team registry/);
});

test('spawn_worker: identity-affecting labels are stripped on the lead and worker paths', async () => {
  const smuggle = { digestFor: 'x', lead: 'ui', orphan: '1', topic: 't', ord: '9' };
  const lead = leadCtx();
  await askLead(lead.ctx, { labels: { role: 'lead', ...smuggle } });
  const l = lead.runnerBackend.calls[0][1].labels;
  assert.deepEqual([l.digestFor, l.orphan, l.topic, l.ord, l.lead, l.role], [undefined, undefined, undefined, undefined, 'own', 'lead']);
  const worker = leadCtx();
  await callTool(worker.ctx, 'spawn_worker', { title: 'W', provider: 'claude', model: 'm', prompt: 'p', labels: { role: 'worker', ...smuggle } });
  const w = worker.runnerBackend.calls[0][1].labels;
  assert.deepEqual([w.digestFor, w.lead, w.orphan, w.topic, w.ord, w.role], [undefined, undefined, undefined, undefined, undefined, 'worker']);
});

test('spawn_worker: the profile selects lead identity even without a role label', async () => {
  const { ctx, runnerBackend } = leadCtx();
  await callTool(ctx, 'spawn_worker', { title: 'W', profile: 'Implement - Sonnet', prompt: 'p', labels: { role: 'brainstorm' } });
  await callTool(ctx, 'spawn_worker', { title: 'L', profile: 'Lead - Opus', prompt: 'Run docs/PLAN_Q.md', labels: { lane: 'mine' } });
  const [[, worker], [, lead]] = runnerBackend.calls;
  assert.deepEqual([worker.labels.role, worker.env.VS_ROLE], ['worker', 'worker']);
  assert.deepEqual([lead.labels.role, lead.env.VS_ROLE, lead.labels.lead, lead.labels.lane], ['lead', 'lead', 'own', 'own']);
  assert.ok(ctx.logs.some(e => e.type === 'handoff' && e.plan === 'docs/PLAN_Q.md'));
});

test('spawn_worker: a stored Lead profile ID goes through lead authorization', async () => {
  const { ctx, runnerBackend } = leadCtx();
  const args = { title: 'L', profileId: 'agent_profile_l', prompt: 'lead' };
  await callTool(ctx, 'spawn_worker', args);
  assert.equal(runnerBackend.calls[0][1].labels.role, 'lead');
  await assert.rejects(callTool(leadCtx({ role: 'worker' }).ctx, 'spawn_worker', args), /caller role is "worker"/);
});

test('spawn_worker: inferred leads must pass caller, lane, registry and live-lead checks', async () => {
  for (const [caller, labels, error] of [
    [{ role: 'worker' }, {}, /caller role is "worker"/],
    [{ role: 'lead' }, {}, /non-hub lane/],
    [{}, { lane: 'ui' }, /not the caller's lane/],
    [{ lane: 'missing' }, {}, /not in the team registry/],
    [{ team: 'missing' }, {}, /not in the team registry/],
  ]) {
    const { ctx, runnerBackend } = leadCtx(caller);
    for (const profile of ['Lead', 'lead', 'lEaD - Custom', 'Builder - Gemini']) {
      await assert.rejects(askLead(ctx, { profile, labels }), error, profile);
    }
    assert.equal(runnerBackend.calls.length, 0);
  }
  const live = leadCtx({ agents: [leadAgent('rn-live')] });
  await assert.rejects(askLead(live.ctx, { labels: { role: 'worker' } }), /already has a live lead/);
  assert.equal(live.runnerBackend.calls.length, 0);
});

test('spawn_worker: Brainstorm requests direct callers to Buddy restart', async () => {
  const { ctx, runnerBackend } = leadCtx();
  for (const profile of ['Brainstorm', 'brainstorm', 'Brainstorm - Claude', 'BRAINSTORM - Custom', 'Buddy']) {
    await assert.rejects(askLead(ctx, { profile, labels: {} }), /restart_buddy.*vs buddy restart/, profile);
  }
  assert.equal(runnerBackend.calls.length, 0);
});

test('spawn_worker: unexpected coordinator profiles from the resolver never become workers', async () => {
  const { ctx, runnerBackend } = leadCtx();
  for (const [profile, error] of [
    [{ name: 'Custom', roleKey: 'lead' }, /cannot spawn a lead/],
    [{ name: 'Lead - Custom' }, /cannot spawn a lead/],
    [{ name: 'Custom', roleKey: 'brainstorm' }, /restart_buddy/],
    [{ name: 'Brainstorm - Custom' }, /restart_buddy/],
  ]) {
    ctx.resolveProfile = async () => ({ profile, spawn: { provider: 'claude' } });
    await assert.rejects(askLead(ctx, { profile: 'Unrecognized alias', labels: {} }), error);
  }
  assert.equal(runnerBackend.calls.length, 0);
});

test('send / wait / status / cancel / list route by id and lane; status caps lastMessage by default, full returns it all', async () => {
  const runnerBackend = fakeBackend('rn');
  const paseoBackend = fakeBackend('ps');
  const ctx = fakeCtx({ runnerBackend, paseoBackend });
  await callTool(ctx, 'send', { id: 'rn-1', text: 'hi' });
  await callTool(ctx, 'send', { id: 'uuid-1', text: 'yo' });
  assert.deepEqual(runnerBackend.calls[0], ['send', 'rn-1', 'hi']);
  assert.deepEqual(paseoBackend.calls[0], ['send', 'uuid-1', 'yo']);
  const w = await callTool(ctx, 'wait', { id: 'rn-1', timeoutSec: 7 });
  assert.equal(w.status, 'idle');
  assert.equal(w.lastMessage.length, 600, 'G2: compact by default');
  assert.equal((await callTool(ctx, 'wait', { id: 'rn-1', full: true })).lastMessage.length, 5000);
  assert.deepEqual(runnerBackend.calls[1], ['wait', 'rn-1', 7000]);
  const s = await callTool(ctx, 'status', { id: 'rn-1' });
  assert.deepEqual([s.status, s.title, s.lastMessage.length], ['idle', 'T', 600]);
  assert.equal((await callTool(ctx, 'status', { id: 'rn-1', full: true })).lastMessage.length, 5000);
  await callTool(ctx, 'cancel', { id: 'rn-1' });
  assert.deepEqual(runnerBackend.calls.at(-1), ['cancel', 'rn-1']);
  const l = await callTool(ctx, 'list', {});
  assert.deepEqual(l.map((a) => a.id), ['rn-1'], 'lane-scoped');
});

test('status / get_agent_status surface the queue position for a queued agent (idea-683)', async () => {
  const runnerBackend = { ...fakeBackend('rn'), fetchAgent: async (id) => ({ agent: { id, status: 'initializing', title: 'T', queued: { ahead: 3 } } }) };
  const ctx = fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') });
  const s = await callTool(ctx, 'status', { id: 'rn-1' });
  assert.equal(s.status, 'initializing');
  assert.deepEqual(s.queued, { ahead: 3 }, 'a queued agent reports its queue position, not a bare initializing');
  const st = await callTool(ctx, 'get_agent_status', { agentId: 'rn-1' });
  assert.equal(st.status, 'initializing');
  assert.deepEqual(st.queued, { ahead: 3 }, 'the Paseo-name alias carries it too');
});

test('status / get_agent_status read "archived" for an archived agent, never its parked "idle" (idea-783: status and send agree)', async () => {
  let archivedAt = '2026-11-24T10:48:39.000Z';
  const runnerBackend = { ...fakeBackend('rn'), fetchAgent: async (id) => ({ agent: { id, status: 'idle', title: 'Art Director', archivedAt } }) };
  const ctx = fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') });
  assert.equal((await callTool(ctx, 'status', { id: 'rn-1' })).status, 'archived', 'send answers "not running" for it: status must not say idle');
  assert.equal((await callTool(ctx, 'get_agent_status', { agentId: 'rn-1' })).status, 'archived');
  archivedAt = null; // a parked (unarchived) agent: send resumes it, so idle is the truth
  assert.equal((await callTool(ctx, 'status', { id: 'rn-1' })).status, 'idle');
});

test('unchanged MCP status polls steer callers to watch without counting as alias hits (idea-3955)', async () => {
  const id = 'rn-polled';
  const identity = { agentId: 'rn-poller', team: 'efi', lane: 'own', role: 'lead' };
  const runnerBackend = fakeBackend('rn');
  let now = 100_000;
  let status = 'running';
  let message = 'x'.repeat(5000);
  runnerBackend.fetchAgent = async (id) => ({ agent: { id, status, title: 'Worker' } });
  runnerBackend.fetchAgentTimeline = async () => ({ entries: [{ item: { type: 'assistant_message', text: message } }] });
  const contextFor = (identity) => Object.assign(fakeCtx({ identity, runnerBackend }), { now: () => now });
  const ctx = contextFor(identity);
  const poll = (ctx, options) => callTool(ctx, 'get_agent_status', { agentId: id, ...options });
  const first = await poll(ctx);
  assert.equal(first.lastMessage.length, 600);

  now += 2_000;
  const { hint, ...unchanged } = await poll(ctx);
  assert.deepEqual(unchanged, first);
  assert.equal(hint, 'unchanged since 2s ago; use watch (vs watch add rn-polled) instead of polling');
  for (let repeat = 2; repeat <= 5; repeat++) {
    now += 1_000;
    const { hint } = await callTool(ctx, 'status', { id });
    assert.match(hint, repeat < 5 ? /; use watch/ : /; stop polling/);
  }
  assert.match((await poll(contextFor(identity))).hint, /stop polling/, 'same caller across contexts');
  assert.equal(ctx.logs.length, 1);

  const other = contextFor({ ...identity, agentId: 'rn-other-poller' });
  assert.deepEqual(await poll(other), first);
  assert.equal(other.logs.length, 1);
  assert.equal((await callTool(ctx, 'status', { id: 'rn-another-target' })).hint, undefined);

  message = message.slice(0, 2500) + 'y' + message.slice(2501);
  assert.deepEqual(await poll(ctx), first, 'change in the clipped middle still resets the streak');
  assert.equal(ctx.logs.length, 2);
  assert.match((await poll(ctx)).hint, /; use watch/, 'fresh change starts a new streak');

  status = 'idle';
  assert.equal((await poll(ctx)).hint, undefined);
  const full = await poll(ctx, { full: true });
  assert.equal(full.hint, undefined);
  assert.equal(full.lastMessage, message);
  now += 59_999;
  assert.match((await poll(ctx)).hint, /unchanged since 59s ago/);
  now += 60_000;
  assert.equal((await poll(ctx)).hint, undefined, 'a full minute between polls resets the streak');
});

test('status poll history evicts the least recently used caller/target pair', async () => {
  const ctx = fakeCtx({
    identity: { agentId: 'rn-lru-poller', team: 'efi', lane: 'own', role: 'lead' },
    runnerBackend: { ...fakeBackend('rn'), fetchAgentTimeline: async () => ({ entries: [] }) },
  });
  ctx.now = () => 100_000;
  const poll = (index) => callTool(ctx, 'status', { id: `rn-lru-${index}` });
  for (let index = 0; index < 1024; index++) await poll(index);
  assert.ok((await poll(0)).hint, 'reading the oldest pair makes it most recent');
  await poll(1024);
  assert.equal((await poll(1)).hint, undefined, 'the next oldest pair was evicted');
  assert.ok((await poll(0)).hint);
});

test('report writes as the caller; types are restricted', async () => {
  const ctx = fakeCtx({ runnerBackend: fakeBackend('rn'), paseoBackend: fakeBackend('ps') });
  await callTool(ctx, 'report', { type: 'blocker', text: 'stuck' });
  assert.deepEqual(ctx.logs, [{ type: 'blocker', text: 'stuck', refs: undefined }]);
  await assert.rejects(callTool(ctx, 'report', { type: 'metric', text: 'x' }), /type must be/);
});

test('report needs-you: lettered options without alts warn (idea-1142); alts present or other types do not', async () => {
  const ctx = fakeCtx({ runnerBackend: fakeBackend('rn'), paseoBackend: fakeBackend('ps') });
  const r1 = await callTool(ctx, 'report', { type: 'needs-you', text: 'Pick A, B, or C?' });
  assert.match(r1.warning, /lettered/);
  assert.equal(ctx.logs.length, 1, 'still logged');
  const r2 = await callTool(ctx, 'report', { type: 'needs-you', text: 'Pick A, B, or C?', gate: 'public-outward', do: 'A: fast', alt: ['B: slow', 'C: skip'] });
  assert.equal(r2.warning, undefined);
  const rNoGate = await callTool(ctx, 'report', { type: 'needs-you', text: 'Pick A, B, or C?', do: 'A: fast', alt: ['B: slow', 'C: skip'] });
  assert.match(rNoGate.warning, /hard gates only/);
  const rd = await callTool(ctx, 'report', { type: 'needs-you', text: 'Pick A, B, or C?', do: 'A: fast', alt: ['A: fast'] });
  assert.match(rd.warning, /lettered/, 'an alt that duplicates do is stripped, so it still warns');
  const r3 = await callTool(ctx, 'report', { type: 'blocker', text: 'Pick A, B, or C?' });
  assert.equal(r3.warning, undefined);
});

test('report needs-you: bare-letter lean without a matching alt warns (idea-1155) and still logs', async () => {
  const ctx = fakeCtx({ runnerBackend: fakeBackend('rn'), paseoBackend: fakeBackend('ps') });
  for (const lean of ['B', '(b)', 'Option B', 'B.', 'B:', 'B)', 'B -']) {
    const r = await callTool(ctx, 'report', { type: 'needs-you', text: 'Which policy?', do: lean, alt: ['A: fast'] });
    assert.match(r.warning, /bare letter/, lean);
    assert.equal(r.logged, true, lean);
  }
  const ok = await callTool(ctx, 'report', { type: 'needs-you', text: 'Which policy?', gate: 'public-outward', do: 'Option B', alt: ['A: fast', 'B: slow'] });
  assert.equal(ok.warning, undefined);
  const spelled = await callTool(ctx, 'report', { type: 'needs-you', text: 'Which policy?', gate: 'public-outward', do: 'B: slow', alt: ['A: fast'] });
  assert.equal(spelled.warning, undefined);
});

test('report needs-you carries validated structured fields (D1); fields on other types are refused', async () => {
  const ctx = fakeCtx({ runnerBackend: fakeBackend('rn'), paseoBackend: fakeBackend('ps') });
  const rStruct = await callTool(ctx, 'report', { type: 'needs-you', text: 'Pick a db', decides: 'storage engine', do: 'sqlite', alt: ['postgres', 'sqlite'], kind: 'answer' });
  assert.equal(ctx.logs.length, 1);
  assert.match(rStruct.warning, /hard gates only/);
  assert.deepEqual({ ...ctx.logs[0] }, { type: 'needs-you', text: 'Pick a db', refs: undefined, summary: 'Pick a db', decides: 'storage engine', do: 'sqlite', alt: ['postgres'], kind: 'answer' }, 'omitted gate is preserved as undefined across write boundary');
  await assert.rejects(callTool(ctx, 'report', { type: 'needs-you', text: 'x', decides: 'y', kind: 'maybe' }), /invalid kind/);
  await assert.rejects(callTool(ctx, 'report', { type: 'needs-you', text: 'x', alt: ['1', '2', '3', '4', '5', '6', '7'] }), /max 6/);
  await assert.rejects(callTool(ctx, 'report', { type: 'blocker', text: 'x', decides: 'y' }), /only apply to type needs-you/);
  assert.equal(ctx.logs.length, 1, 'rejected calls write nothing');
  const rPlain = await callTool(ctx, 'report', { type: 'needs-you', text: 'plain' });
  assert.equal(rPlain.logged, true);
  assert.match(rPlain.warning, /hard gates only/);
  assert.deepEqual({ ...ctx.logs[1] }, { type: 'needs-you', text: 'plain', refs: undefined }, 'omitted gate stays unstructured and does not fabricate gate=none');
  const badGate = await callTool(ctx, 'report', { type: 'needs-you', text: 'Unknown gate', gate: 'nope' });
  assert.equal(badGate.logged, true);
  assert.match(badGate.warning, /hard gates only/);
  assert.deepEqual({ ...ctx.logs[2] }, { type: 'needs-you', text: 'Unknown gate', refs: undefined, gate: 'nope', gateAmbiguous: true }, 'raw invalid gate and ambiguous provenance preserved across write boundary');
  const goodGate = await callTool(ctx, 'report', { type: 'needs-you', text: 'Rotate secret?', gate: 'secrets' });
  assert.equal(goodGate.logged, true);
  assert.equal(goodGate.warning, undefined);
  assert.deepEqual({ ...ctx.logs[3] }, { type: 'needs-you', text: 'Rotate secret?', refs: undefined, gate: 'secrets' }, 'gate-only stays unstructured');
  const explicitNone = await callTool(ctx, 'report', { type: 'needs-you', text: 'Use 6px radius?', gate: 'none' });
  assert.equal(explicitNone.logged, true);
  assert.deepEqual({ ...ctx.logs[4] }, { type: 'needs-you', text: 'Use 6px radius?', refs: undefined, gate: 'none' }, 'explicit gate=none preserved across write boundary');
});

test('report needs-you fails closed to an open Decide card for omitted/invalid/ambiguous gates while explicit gate=none ordinary asks route to chatFyi', async () => {
  const homeDir = tmp();
  const base = fakeCtx({ runnerBackend: fakeBackend('rn'), paseoBackend: fakeBackend('ps') });
  const ctx = {
    ...base,
    async writeLog(payload) {
      base.logs.push(payload);
      return appendVsLogEntry({
        teamId: 'sq',
        laneId: 'desk',
        agent: 'rn-caller',
        ...payload,
      }, { homeDir }).entry;
    },
  };

  const omitted = await callTool(ctx, 'report', { type: 'needs-you', text: 'Pushing to master now?' });
  assert.equal(omitted.logged, true);
  assert.equal(omitted.type, 'needs-you');
  assert.equal(omitted.chatFyi, undefined);
  assert.match(omitted.warning, /hard gates only/);
  assert.equal('gate' in base.logs[0], false, 'omitted gate must not fabricate gate=none');

  for (const [label, gate] of [['unknown', 'nope'], ['legacy', 'master-push'], ['blank', '   ']]) {
    const res = await callTool(ctx, 'report', { type: 'needs-you', text: `Fail closed ${label}`, gate });
    assert.equal(res.logged, true, label);
    assert.equal(res.type, 'needs-you', label);
    assert.equal(res.chatFyi, undefined, label);
    assert.match(res.warning, /hard gates only/, label);
  }
  assert.equal(base.logs[1].gate, 'nope');
  assert.equal(base.logs[1].gateAmbiguous, true);
  assert.equal(base.logs[2].gate, 'master-push');
  assert.equal(base.logs[2].gateAmbiguous, true);
  assert.equal(base.logs[3].gate, '   ');
  assert.equal(base.logs[3].gateAmbiguous, true);

  const ord = await callTool(ctx, 'report', { type: 'needs-you', text: 'Use 6px border radius?', gate: 'none', do: 'Use 6px' });
  assert.equal(ord.logged, true);
  assert.equal(ord.type, 'decision');
  assert.equal(ord.chatFyi, true);
  assert.ok(ord.note);
  assert.equal(ord.warning, undefined);

  const open = await collectOpenDecisions({
    teams: [{ id: 'sq', name: 'Sq', lanes: [{ id: 'desk', name: 'Desk' }] }],
    agents: [],
    homeDir,
  });
  const texts = open.map((item) => item.rawText);
  assert.deepEqual(texts, ['Pushing to master now?', 'Fail closed unknown', 'Fail closed legacy', 'Fail closed blank']);
  for (const item of open) assert.equal(item.gate, 'none');
});

test('every Paseo-name alias maps to its VS tool and logs a metric with caller + lane', async () => {
  const runnerBackend = fakeBackend('rn');
  const ctx = fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') });
  const created = await callTool(ctx, 'create_agent', { title: 'W', provider: 'claude', model: 'claude-haiku-5-5', mode: 'plan', initialPrompt: 'hello', cwd: '/x', labels: { profile: 'Implement - Sonnet' } });
  assert.equal(created.agentId, 'rn-new');
  assert.equal(created.id, 'rn-new');
  const [, req] = runnerBackend.calls[0];
  assert.deepEqual([req.config.provider, req.config.model, req.config.modeId, req.config.cwd, req.initialPrompt], ['claude', 'claude-haiku-5-5', 'plan', '/x', 'hello']);
  assert.equal(req.labels.profile, 'Implement - Sonnet'); // by name: the plugin, failover and digest identity match names

  await callTool(ctx, 'send_agent_prompt', { agentId: 'rn-1', prompt: 'next' });
  assert.deepEqual(runnerBackend.calls.at(-1), ['send', 'rn-1', 'next']);
  const st = await callTool(ctx, 'get_agent_status', { agentId: created.agentId });
  assert.equal(st.agentId, created.agentId);
  assert.equal(st.status, 'idle');
  const la = await callTool(ctx, 'list_agents', {});
  assert.equal(la.agents[0].agentId, 'rn-1');
  await callTool(ctx, 'cancel_agent', { agentId: 'rn-1' });
  assert.deepEqual(runnerBackend.calls.at(-1), ['cancel', 'rn-1']);
  await callTool(ctx, 'wait_for_agent', { agentId: 'rn-1', timeout: 3 });
  assert.deepEqual(runnerBackend.calls.at(-1), ['wait', 'rn-1', 3000]);

  // idea-962: create_agent's explicit model on an implementer profile is an `override` opt-out, which logs its arm metric too.
  const all = ctx.logs.filter((l) => l.type === 'metric').map((l) => l.text);
  assert.equal(all.filter((t) => /^implementer-arm: .* reason=override /.test(t)).length, 1);
  const metrics = all.filter((t) => t.startsWith('mcp-alias:'));
  for (const name of Object.keys(ALIASES)) assert.ok(metrics.includes(`mcp-alias: tool=${name} caller=rn-caller lane=own`), `metric for ${name}`);
  assert.equal(metrics.length, Object.keys(ALIASES).length);
  await callTool(ctx, 'send', { id: 'rn-1', text: 'canonical' });
  assert.equal(ctx.logs.filter((l) => l.type === 'metric' && l.text.startsWith('mcp-alias:')).length, Object.keys(ALIASES).length, 'canonical tools log no alias metric');
});

// ---------- vs CLI parity ----------

test('vs spawn / send / status run the shared tools against a fake backend', async () => {
  const runnerBackend = fakeBackend('rn');
  const ctx = fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') });
  const spawned = await runAgentVerb('spawn', { _: [], title: 'CLI job', profile: 'Implement - Sonnet', prompt: 'do x' }, ctx);
  assert.deepEqual({ ...spawned, ab: undefined, route: undefined, spawned: undefined, warning: undefined }, { id: 'rn-new', title: 'CLI job', ab: undefined, route: undefined, spawned: undefined, warning: undefined });
  assert.match(spawned.warning ?? '', /labels\.feature/);
  assert.match(spawned.spawned, /^Implement · \S+ · arm$/, 'R2: Role · model · reason');
  assert.equal(runnerBackend.calls[0][1].labels.role, 'worker');
  assert.deepEqual(await runAgentVerb('send', { _: ['rn-1', 'hello', 'there'] }, ctx), { id: 'rn-1', sent: true });
  assert.deepEqual(runnerBackend.calls.at(-1), ['send', 'rn-1', 'hello there']);
  const st = await runAgentVerb('status', { _: ['rn-1'] }, ctx);
  assert.equal(st.status, 'idle');
  assert.equal(st.lastMessage.length, 600);
});

test('vs spawn --stakes parses and the stakes value reaches the spawn request (idea-461)', async () => {
  assert.equal(parseArgs(['--stakes', 'mechanical']).stakes, 'mechanical');
  const runnerBackend = fakeBackend('rn');
  const ctx = fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') });
  const spawned = await runAgentVerb('spawn', { _: [], title: 'CLI job', profile: 'Implement - Sonnet', prompt: 'do x', stakes: 'mechanical' }, ctx);
  assert.deepEqual({ ...spawned, warning: undefined }, { id: 'rn-new', title: 'CLI job', spawned: 'Implement · claude-sonnet-5-5 · legacy-name', warning: undefined }); // mechanical is never EXP6-picked: no ab
  assert.match(spawned.warning ?? '', /labels\.feature/);
  assert.equal(runnerBackend.calls[0][1].labels.stakes, 'mechanical');
  await assert.rejects(runAgentVerb('spawn', { _: [], title: 't', profile: 'Implement - Sonnet', prompt: 'p', stakes: 'bogus' }, ctx), /unknown stakes/);
});

test('vs spawn --kind parses and labels.kind reaches the spawn request; blank --kind sets none (@per C fu1 L5)', async () => {
  assert.equal(parseArgs(['--kind', 'docs']).kind, 'docs');
  const runnerBackend = fakeBackend('rn');
  const ctx = fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') });
  await runAgentVerb('spawn', { _: [], title: 'CLI docs', profile: 'Implement - Sonnet', prompt: 'do x', stakes: 'normal', kind: ' docs ' }, ctx);
  assert.equal(runnerBackend.calls[0][1].labels.kind, 'docs');
  await runAgentVerb('spawn', { _: [], title: 'CLI none', profile: 'Implement - Sonnet', prompt: 'do x', kind: '  ' }, ctx);
  assert.equal(runnerBackend.calls.at(-1)[1].labels.kind, undefined);
});

test('vs status --full returns the whole lastMessage; the default stays capped (idea-466)', async () => {
  const runnerBackend = fakeBackend('rn');
  const ctx = fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') });
  const full = await runAgentVerb('status', { _: ['rn-1'], full: true }, ctx);
  assert.equal(full.lastMessage.length, 5000, '--full returns the whole message under 64KB (fakeBackend timeline is 5000 chars)');
  const compact = await runAgentVerb('status', { _: ['rn-1'] }, ctx);
  assert.equal(compact.lastMessage.length, 600, 'default stays compact');
});

test('vs status --full caps at 64KB keeping the head plus a truncation marker (idea-466 M1)', async () => {
  const head = 'ROOT-CAUSE: ' + 'a'.repeat(70000); // > 64KB
  const runnerBackend = { ...fakeBackend('rn'), fetchAgentTimeline: async () => ({ entries: [{ item: { type: 'assistant_message', text: head } }] }) };
  const ctx = fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') });
  const full = await runAgentVerb('status', { _: ['rn-1'], full: true }, ctx);
  assert.ok(full.lastMessage.length <= 65536, `capped at 64KB (got ${full.lastMessage.length})`);
  assert.ok(full.lastMessage.startsWith('ROOT-CAUSE: '), 'keeps the head');
  assert.ok(full.lastMessage.endsWith('…[truncated at 64KB]'), 'clear truncation marker');
  const compact = await runAgentVerb('status', { _: ['rn-1'] }, ctx);
  assert.equal(compact.lastMessage.length, 600, 'default stays compact');
});

test('vs spawn with VS_AGENT_ID derives caller identity from runner labels; --role/--lane/--team/--agent cannot spoof', async () => {
  const env = isolatedEnv();
  mkdirSync(env.VIBESQUAD_HOME, { recursive: true });
  writeRunnerAgent(env.VIBESQUAD_HOME, 'rn-work1', { team: 'efi', lane: 'own', role: 'worker', title: 'Worker One' });
  writeRunnerAgent(env.VIBESQUAD_HOME, 'rn-lead-other', { team: 'oth', lane: 'other', role: 'lead', title: 'Other Lead' });
  const vars = {
    VIBESQUAD_HOME: env.VIBESQUAD_HOME,
    VS_AGENT_ID: 'rn-work1',
    PASEO_AGENT_ID: 'rn-work1',
    VS_AGENT_TOKEN: FAKE_TOKEN, // X1d: the shared tools verify the caller; fakeCtx answers for this token
    VS_ROLE: 'lead',
    VS_LANE: 'other',
    VS_TEAM: 'oth',
  };
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; process.env[k] = v; }
  try {
    const runnerBackend = fakeBackend('rn');
    const seen = [];
    const makeContext = (opts) => {
      seen.push(opts.identity);
      return fakeCtx({ identity: opts.identity, runnerBackend, paseoBackend: fakeBackend('ps') });
    };
    let out = '';
    const code = await commandAgentVerb(
      'spawn',
      { _: [], title: 'Sub job', profile: 'Implement - Sonnet', prompt: 'do x', role: 'lead', lane: 'other', team: 'oth', agent: 'rn-lead-other', ord: '9' },
      makeContext,
      (s) => { out += s; },
    );
    assert.equal(code, 0);
    assert.deepEqual({ ...JSON.parse(out), ab: undefined, route: undefined, spawned: undefined }, { id: 'rn-new', title: 'Sub job', ab: undefined, route: undefined, spawned: undefined });
    assert.deepEqual(seen, [{ agentId: 'rn-work1', token: FAKE_TOKEN, team: 'efi', lane: 'own', role: 'worker' }]);
    const req = runnerBackend.calls[0][1];
    assert.deepEqual(
      [req.labels.team, req.labels.lane, req.labels.role, req.labels['vs.parent']],
      ['efi', 'own', 'worker', 'rn-work1'],
    );
    // Direct resolveIdentity check: recordWins ignores flags+env; default mode still honours flags for other verbs.
    const locked = resolveIdentity({ role: 'lead', lane: 'other', team: 'oth', agent: 'rn-lead-other' }, { recordWins: true });
    assert.deepEqual([locked.agentId, locked.team.id, locked.lane, locked.role], ['rn-work1', 'efi', 'own', 'worker']);
    // Default mode (log/spec/task/pin...): a runner caller's --agent/--role/--ord are claims and never override its record; --lane/--team still aim.
    const open = resolveIdentity({ role: 'lead', lane: 'other', team: 'oth', agent: 'rn-lead-other', ord: '9' });
    assert.deepEqual([open.agentId, open.team.id, open.lane, open.role], ['rn-work1', 'oth', 'other', 'worker']);
    assert.notEqual(open.ord, '9');
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

function writeRunnerAgent(home, id, meta) {
  const dir = path.join(home, 'runner', 'agents');
  mkdirSync(dir, { recursive: true });
  const ev = (seq, type, data) => JSON.stringify({ seq, ts: Date.now(), type, ...data });
  writeFileSync(path.join(dir, `${id}.jsonl`), [
    ev(0, 'created', { provider: 'claude', model: 'm', cwd: process.cwd(), meta }),
    ev(1, 'status', { status: 'idle' }),
  ].join('\n') + '\n');
}

test('rn- agents resolve through the runner log: vs log as a runner lead, vs who lists runner agents', () => {
  const env = isolatedEnv();
  mkdirSync(env.VIBESQUAD_HOME, { recursive: true });
  writeFileSync(path.join(env.VIBESQUAD_HOME, 'teams.json'), JSON.stringify({ teams: [{ id: 'efi', name: 'EFI', paths: ['efi'], lanes: [{ id: 'own', name: 'Own' }, { id: 'ui', name: 'UI' }] }] }));
  writeRunnerAgent(env.VIBESQUAD_HOME, 'rn-lead1', { team: 'efi', lane: 'own', role: 'lead', title: 'Lead One' });
  writeRunnerAgent(env.VIBESQUAD_HOME, 'rn-work1', { team: 'efi', lane: 'own', role: 'worker', title: 'Worker One' });
  Object.assign(env, { VIBESQUAD_ROOT: env.VIBESQUAD_HOME });
  // X1d guard: the lead's record on disk is not an identity; without VS_AGENT_TOKEN `vs log` is a 403 and writes nothing
  const asLead = spawnSync(process.execPath, [CLI, 'log', 'decision', 'runner lead can log'], { env: { ...env, PASEO_AGENT_ID: 'rn-lead1' }, encoding: 'utf8' });
  assert.notEqual(asLead.status, 0);
  assert.match(asLead.stderr, /403/);
  assert.equal(existsSync(path.join(env.VIBESQUAD_HOME, 'teams', 'efi', 'log.jsonl')), false, 'no entry was written');
  const asWorker = spawnSync(process.execPath, [CLI, 'log', 'decision', 'worker may not'], { env: { ...env, PASEO_AGENT_ID: 'rn-work1' }, encoding: 'utf8' });
  assert.notEqual(asWorker.status, 0);
  assert.match(asWorker.stderr, /role=worker cannot write/);
  const who = spawnSync(process.execPath, [CLI, 'who', 'all', '--lane', 'own', '--json'], { env: { ...env, VS_TEAM: 'efi' }, encoding: 'utf8' });
  const ids = JSON.parse(who.stdout).entries.map((e) => `${e.id}:${e.role}`).sort();
  assert.deepEqual(ids, ['rn-lead1:lead', 'rn-work1:worker']);
  assert.equal(readRunnerAgentSync('rn-lead1', { env })?.labels.role, 'lead');
});

test('aliases expose Paseo-shaped schemas and every alias result carries agentId', async () => {
  const tools = Object.fromEntries(toolList().map((t) => [t.name, t]));
  assert.ok(tools.create_agent.inputSchema.properties.initialPrompt);
  assert.deepEqual(tools.create_agent.inputSchema.required, []);
  for (const n of ['send_agent_prompt', 'get_agent_status', 'cancel_agent', 'wait_for_agent']) assert.ok(tools[n].inputSchema.properties.agentId, n);
  assert.ok(tools.spawn_worker.inputSchema.required.includes('profile'), 'canonical schema untouched');
  assert.deepEqual(tools.handoff_lead.inputSchema.properties.action, { type: 'string', enum: ['handoff', 'retire'] }, 'handoff_lead exposes action in tools/list');
  const ctx = fakeCtx({ runnerBackend: fakeBackend('rn'), paseoBackend: fakeBackend('ps') });
  for (const [name, args] of [['send_agent_prompt', { agentId: 'rn-1', prompt: 'x' }], ['cancel_agent', { agentId: 'rn-1' }], ['wait_for_agent', { agentId: 'rn-1' }]]) {
    assert.equal((await callTool(ctx, name, args)).agentId, 'rn-1', name);
  }
});

test('agentEnv clears a stale VS_PROFILE; spawn_worker drops labels.ord', async () => {
  assert.equal(agentEnv('rn-1', {}, { VS_PROFILE: 'old' }).VS_PROFILE, undefined);
  assert.equal(agentEnv('rn-1', { profile: 'p' }, {}).VS_PROFILE, 'p');
  const runnerBackend = fakeBackend('rn');
  await callTool(fakeCtx({ runnerBackend, paseoBackend: fakeBackend('ps') }), 'spawn_worker', { title: 't', profile: 'Implement - Sonnet', prompt: 'p', labels: { ord: '9' } });
  assert.equal(runnerBackend.calls[0][1].labels.ord, undefined);
});

test('whoami reads rn- agents from the runner log; installVsShim ships server/mcp and server/backend (isolated HOME)', async () => {
  const env = isolatedEnv();
  mkdirSync(env.VIBESQUAD_HOME, { recursive: true });
  writeFileSync(path.join(env.VIBESQUAD_HOME, 'teams.json'), JSON.stringify({ teams: [{ id: 'efi', name: 'EFI', paths: ['efi'], lanes: [{ id: 'own', name: 'Own' }, { id: 'ui', name: 'UI' }] }] }));
  writeRunnerAgent(env.VIBESQUAD_HOME, 'rn-lead2', { team: 'efi', lane: 'ui', role: 'lead', title: 'L2' });
  const out = spawnSync(process.execPath, [CLI, 'whoami', '--agent', 'rn-lead2', '--json'], { env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /"lead"/);
  assert.match(out.stdout, /"ui"/);
  const { installVsShim } = await import('../cli/vs.mjs');
  const binDir = path.join(env.HOME, 'bin');
  mkdirSync(binDir, { recursive: true });
  installVsShim({ binDirs: [binDir], baseHome: path.join(env.HOME, 'base') });
  for (const rel of ['server/mcp/server.mjs', 'server/mcp/tools.mjs', 'server/backend/index.mjs', 'server/backend/runner-backend.mjs']) {
    assert.ok(existsSync(path.join(env.HOME, 'base', 'runtime', rel)), rel);
  }
});

// ---------- X1b (docs/PLAN_X1_IDENTITY.md): the caller is resolved from VS_AGENT_TOKEN, never from the env id alone ----------
import { identityFromEnv, verifyCaller } from '../server/mcp/tools.mjs';
import http from 'node:http';

const X1B_TEAMS = [{ id: 'efi', name: 'EFI', hub: 'hub', paths: [], lanes: [{ id: 'hub', name: 'Hub', hub: true }, { id: 'own', name: 'Own' }] }];
const LEAD_REC = { id: 'rn-lead1', role: 'lead', lane: 'own', team: 'efi', profile: 'Lead - Opus', digest: false, digestFor: null, status: 'idle', overlord: false };
const BUDDY_REC = { ...LEAD_REC, id: 'rn-buddy1', role: 'brainstorm', profile: 'Brainstorm - Claude' };
const WORKER_REC = { ...LEAD_REC, id: 'rn-work1', role: 'worker', profile: 'Implement - Sonnet' };
const RIGHT = 'right-token';

/** A runner stub: verifyAgent (GET /verify-agent) answers 403 unless the token is RIGHT; the rest is the fake backend. */
function tokenBackend(records, extra = {}) {
  const rec = (r) => ({ id: r.id, status: 'idle', title: r.id, labels: { team: r.team, lane: r.lane, role: r.role, profile: r.profile } });
  return {
    ...fakeBackend('rn'),
    fetchAgents: async () => ({ entries: records.map((r) => ({ agent: rec(r) })) }),
    fetchAgent: async (id) => { const r = records.find((x) => x.id === id); return { agent: r ? rec(r) : null }; },
    verifyAgent: async ({ id, token }) => {
      const r = records.find((x) => x.id === id);
      if (!r || token !== RIGHT) throw Object.assign(new Error('agent token invalid (x-vs-agent-id does not match x-vs-agent-token, or the agent is gone/retired)'), { status: 403 });
      return { ...r };
    },
    ...extra,
  };
}
function tokenCtx({ id, token, role = '', env = {}, records = [LEAD_REC, BUDDY_REC, WORKER_REC], backend, vsPort } = {}) {
  const b = backend ?? tokenBackend(records);
  const ctx = createContext({
    env: { ...isolatedEnv(), ...(vsPort ? { VIBESQUAD_PORT: String(vsPort) } : {}), ...env },
    identity: { agentId: id, token, team: 'efi', lane: 'own', role },
    teams: X1B_TEAMS,
    withBackend: async (_o, fn) => fn(b),
    loadProfiles: async () => [{ id: 'p1', name: 'Lead - Opus', role: 'lead', provider: 'claude', model: 'm' }, { id: 'p2', name: 'Implement - Sonnet', role: 'worker', provider: 'claude', model: 'm' }],
    resolveProfile: async (name, profiles) => { const p = profiles.find((x) => x.name === name); return p ? { profile: p, spawn: { provider: p.provider, model: p.model } } : null; },
    watchSets: { addWatch: async (s) => ({ id: 'w1', ...s }), listWatches: async () => [], cancelWatch: async () => ({ cancelled: true }) },
  });
  return { ctx, backend: b };
}

test('X1b: identityFromEnv carries VS_AGENT_TOKEN; verifyCaller overwrites role/lane/team from the runner record and 403s a wrong token', async () => {
  assert.equal(identityFromEnv({ VS_AGENT_ID: 'rn-a', VS_AGENT_TOKEN: ' tok ' }).token, 'tok');
  // right token: the record wins over the env claim (role "lead" claimed, record says brainstorm)
  const { ctx } = tokenCtx({ id: 'rn-buddy1', token: RIGHT, role: 'lead' });
  const who = await verifyCaller(ctx);
  assert.equal(who.role, 'brainstorm');
  assert.deepEqual([ctx.identity.role, ctx.identity.lane, ctx.identity.team, ctx.identity.verified], ['brainstorm', 'own', 'efi', true]);
  // wrong token: 403 propagates unwrapped
  await assert.rejects(verifyCaller(tokenCtx({ id: 'rn-buddy1', token: 'wrong' }).ctx), /403/);
  // no agent id: nothing to verify (owner / unknown)
  assert.equal(await verifyCaller(tokenCtx({ id: '', token: '' }).ctx), null);
  // X1d guard: an id without a token is a 403 before the runner is asked; the env identity is never kept as a claim
  const seen = [];
  const { ctx: fb } = tokenCtx({ id: 'rn-buddy1', token: '', role: 'brainstorm', backend: tokenBackend([BUDDY_REC], { verifyAgent: async () => { seen.push(1); throw new Error('must not verify'); } }) });
  await assert.rejects(verifyCaller(fb), /403/);
  assert.equal(seen.length, 0, 'nothing was sent to the runner');
  assert.notEqual(fb.identity.verified, true);
  // the old X1a-X1b rollout flag changes nothing
  await assert.rejects(verifyCaller(tokenCtx({ id: 'rn-buddy1', token: '', env: { VS_AGENT_TOKEN_REQUIRED: '0' } }).ctx), /403/);
});

test('X1b: spawn-lead / handoff_lead / restart_buddy / watch / report / send / cancel with a live lead id and a wrong or missing token -> 403; right token -> the existing path', async () => {
  const calls = {
    spawn_worker: (ctx) => callTool(ctx, 'spawn_worker', { title: 'L', profile: 'Lead - Opus', prompt: 'lead', labels: { role: 'lead' } }),
    handoff_lead: (ctx) => callTool(ctx, 'handoff_lead', {}),
    restart_buddy: (ctx) => callTool(ctx, 'restart_buddy', { lane: 'own' }),
    watch: (ctx) => callTool(ctx, 'watch', { action: 'list' }),
    report: (ctx) => callTool(ctx, 'report', { type: 'done', text: 'x' }),
    send: (ctx) => callTool(ctx, 'send', { id: 'rn-work1', text: 'hi' }),
    cancel: (ctx) => callTool(ctx, 'cancel', { id: 'rn-work1' }),
  };
  for (const [name, run] of Object.entries(calls)) {
    const wrong = tokenCtx({ id: 'rn-lead1', token: 'wrong', role: 'lead' });
    await assert.rejects(run(wrong.ctx), /403/, `${name} wrong token`);
    assert.equal(wrong.backend.calls.length, 0, `${name}: nothing reached the backend on a wrong token`);
    const missing = tokenCtx({ id: 'rn-lead1', token: '', role: 'lead' });
    await assert.rejects(run(missing.ctx), /403/, `${name} missing token`);
    assert.equal(missing.backend.calls.length, 0, `${name}: nothing reached the backend on a missing token`);
  }
  // right token: the Buddy's lead spawn still works (its verified role is brainstorm even though env claims worker)
  const { ctx, backend } = tokenCtx({ id: 'rn-buddy1', token: RIGHT, role: 'worker', records: [BUDDY_REC, WORKER_REC] });
  const spawned = await callTool(ctx, 'spawn_worker', { title: 'L', profile: 'Lead - Opus', prompt: 'lead', labels: { role: 'lead' } });
  assert.equal(spawned.id, 'rn-new');
  assert.deepEqual([backend.calls[0][1].labels.role, backend.calls[0][1].labels['vs.parent']], ['lead', 'rn-buddy1']);
  // a worker with the right token cannot spawn a lead: its verified role is worker, whatever VS_ROLE claims
  await assert.rejects(callTool(tokenCtx({ id: 'rn-work1', token: RIGHT, role: 'brainstorm' }).ctx, 'spawn_worker', { title: 'L', profile: 'Lead - Opus', prompt: 'lead', labels: { role: 'lead' } }), /only a brainstorm/);
});

test('X1b: send with an empty id and no owner proof passes no opts; with the local token it is the owner turn; an agent sends senderId', async () => {
  const seen = [];
  const b = tokenBackend([LEAD_REC], { sendAgentPrompt: async (id, text, opts) => { seen.push(opts); } });
  await callTool(tokenCtx({ id: '', token: '', backend: b }).ctx, 'send', { id: 'rn-lead1', text: 'hi', serverPing: true });
  assert.equal(seen[0], undefined, 'no proof: not the owner');
  const env = isolatedEnv();
  mkdirSync(env.VIBESQUAD_HOME, { recursive: true });
  writeFileSync(path.join(env.VIBESQUAD_HOME, 'local-token'), 'a'.repeat(64) + '\n');
  await callTool(tokenCtx({ id: '', token: '', backend: b, env: { VIBESQUAD_HOME: env.VIBESQUAD_HOME } }).ctx, 'send', { id: 'rn-lead1', text: 'hi' });
  assert.deepEqual(seen[1], { owner: true });
  await callTool(tokenCtx({ id: 'rn-lead1', token: RIGHT, backend: b, env: { VIBESQUAD_HOME: env.VIBESQUAD_HOME } }).ctx, 'send', { id: 'rn-lead1', text: 'hi', serverPing: true });
  assert.deepEqual(seen[2], { senderId: 'rn-lead1' }, 'an agent with a token never sends owner');
  const owner = tokenCtx({ id: '', token: '', backend: b, env: { VIBESQUAD_HOME: env.VIBESQUAD_HOME } }).ctx;
  await runAgentVerb('send', parseArgs(['rn-lead1', 'restart done', '--server-ping']), owner);
  assert.deepEqual(seen[3], { serverPing: true });
});

test('X1b: report goes through POST /vs-log with agent headers only; a worker decision is 403, a worker done is logged with refs [self]', async () => {
  const posts = [];
  const vs = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = JSON.parse(body || '{}');
      posts.push({ url: req.url, headers: req.headers, body: json });
      const id = req.headers['x-vs-agent-id'];
      if (json.type === 'decision' && id === 'rn-work1') {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'a worker may only log done, blocker or metric, not decision' }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entry: { ...json, agent: id, refs: id === 'rn-work1' ? [id] : json.refs } }));
    });
  });
  const vsPort = await new Promise((r) => vs.listen(0, '127.0.0.1', () => r(vs.address().port)));
  try {
    const worker = tokenCtx({ id: 'rn-work1', token: RIGHT, vsPort });
    await assert.rejects(callTool(worker.ctx, 'report', { type: 'decision', text: 'nope' }), /403/);
    const done = await callTool(worker.ctx, 'report', { type: 'done', text: 'finished', refs: ['rn-other'] });
    assert.deepEqual(done.refs, ['rn-work1']);
    const last = posts.at(-1);
    assert.equal(last.url, '/__vibesquad/vs-log');
    assert.deepEqual([last.headers['x-vs-agent-id'], last.headers['x-vs-agent-token'], last.headers['x-vibesquad-token']], ['rn-work1', RIGHT, undefined], 'agent headers, never the owner token');
    assert.equal(last.body.type, 'done');
  } finally {
    vs.close();
  }
});

// ---------- X1b review R1 (Bug17): M1 a token without an id is never the owner; M2 alias metric after verifyCaller ----------
import { agentCallerOf, hasOwnerProof, vsServerHeaders } from '../server/mcp/tools.mjs';

test('X1b R1 M1: VS_AGENT_TOKEN with the agent id cleared or masked never reads as the owner: no local-token header, no owner proof, verifyCaller 403', async () => {
  const env = isolatedEnv();
  mkdirSync(env.VIBESQUAD_HOME, { recursive: true });
  writeFileSync(path.join(env.VIBESQUAD_HOME, 'local-token'), 'a'.repeat(64) + '\n');
  const home = { VIBESQUAD_HOME: env.VIBESQUAD_HOME };
  const { ctx } = tokenCtx({ id: '', token: 'leftover-token', env: home });
  assert.deepEqual(agentCallerOf(ctx), { id: '', token: 'leftover-token' }, 'a token makes the caller an (unverifiable) agent, not the owner');
  await assert.rejects(vsServerHeaders(ctx), /403/, 'never the local token: an incomplete (id, token) pair is a 403 before any header exists');
  assert.equal(await hasOwnerProof(ctx), false);
  await assert.rejects(verifyCaller(ctx), /403/);
  // X1d: an id alone (no token) is an agent shell too, never the owner, and never a claim
  const idOnly = tokenCtx({ id: 'rn-lead1', token: '', env: home });
  assert.deepEqual(agentCallerOf(idOnly.ctx), { id: 'rn-lead1', token: '' });
  await assert.rejects(vsServerHeaders(idOnly.ctx), /403/);
  assert.equal(await hasOwnerProof(idOnly.ctx), false);
  // send / report from such a shell: 403, no owner turn, nothing sent or logged
  const seen = [];
  const b = tokenBackend([LEAD_REC], { sendAgentPrompt: async (id, text, opts) => { seen.push(opts); } });
  await assert.rejects(callTool(tokenCtx({ id: '', token: 'leftover-token', backend: b, env: home }).ctx, 'send', { id: 'rn-lead1', text: 'hi' }), /403/);
  assert.equal(seen.length, 0);
  // identityFromEnv: an empty PASEO_AGENT_ID never masks VS_AGENT_ID
  assert.equal(identityFromEnv({ VS_AGENT_ID: 'rn-a', PASEO_AGENT_ID: '' }).agentId, 'rn-a');
  // resolveIdentity (default mode): same rule
  const saved = {};
  const vars = { VS_AGENT_ID: 'rn-a', PASEO_AGENT_ID: '', VS_AGENT_TOKEN: '' };
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; process.env[k] = v; }
  try {
    assert.equal(resolveIdentity({}).agentId, 'rn-a');
  } finally {
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

test('X1b R1 M2: a Paseo-alias call verifies the caller before its metric is logged (wrong token: 403 and no metric; right token: one verify, then the metric)', async () => {
  const logs = [];
  const wrong = tokenCtx({ id: 'rn-lead1', token: 'wrong', role: 'lead' });
  wrong.ctx.writeLog = async (e) => { logs.push(e); };
  await assert.rejects(callTool(wrong.ctx, 'send_agent_prompt', { agentId: 'rn-work1', prompt: 'hi' }), /403/);
  assert.equal(logs.length, 0, 'no alias metric before the caller is verified');
  assert.equal(wrong.backend.calls.length, 0);
  let verifies = 0;
  const b = tokenBackend([BUDDY_REC, WORKER_REC], { verifyAgent: async ({ id, token }) => { verifies += 1; if (token !== RIGHT) throw Object.assign(new Error('bad'), { status: 403 }); return { ...BUDDY_REC, id }; } });
  const ok = tokenCtx({ id: 'rn-buddy1', token: RIGHT, role: 'worker', backend: b });
  const order = [];
  ok.ctx.writeLog = async (e) => { order.push(`log:${e.type}:${ok.ctx.identity.verified === true}`); };
  await callTool(ok.ctx, 'send_agent_prompt', { agentId: 'rn-work1', prompt: 'hi' });
  assert.equal(verifies, 1, 'the caller is verified once per call, not once per step');
  assert.deepEqual(order, ['log:metric:true'], 'the metric is logged after verification, as the verified caller');
  assert.deepEqual(b.calls.at(-1).slice(0, 2), ['send', 'rn-work1']);
});

test('G2 review H1: compact status/wait keeps a long reply line-1 verdict and its tail', async () => {
  const text = ['VERDICT: FAIL 1/2/1', 'm'.repeat(5000), 'TAIL-MARK'].join(String.fromCharCode(10));
  const ctx = fakeCtx({ runnerBackend: { ...fakeBackend('rn'), fetchAgentTimeline: async () => ({ entries: [{ item: { type: 'assistant_message', text } }] }) }, paseoBackend: fakeBackend('ps') });
  for (const tool of ['status', 'wait']) {
    const r = await callTool(ctx, tool, { id: 'rn-1', timeoutSec: 1 });
    assert.ok(r.lastMessage.startsWith('VERDICT: FAIL 1/2/1'), tool);
    assert.ok(r.lastMessage.endsWith('TAIL-MARK'), tool);
    assert.ok(r.lastMessage.length <= 600, tool);
  }
  assert.ok((await callTool(ctx, 'status', { id: 'rn-1', full: true })).lastMessage.endsWith('TAIL-MARK'));
});

test('idea-527: clipText names the real cap in the truncation marker', async () => {
  const { clipText } = await import('../server/mcp/tools.mjs');
  const long = 'x'.repeat(100000);
  assert.ok(clipText(long, 2000).endsWith('…[truncated at 2000 chars]'));
  assert.equal(clipText(long, 2000).length, 2000);
  assert.ok(clipText(long, 65536).endsWith('…[truncated at 64KB]'));
});

test('R1: spawn/handoff/restart tool descriptions say role name, stakes picks the model, provider/model to override', () => {
  const sw = VS_TOOLS.spawn_worker.description;
  assert.match(sw, /profile = a role name/);
  assert.match(sw, /stakes picks the model/);
  assert.match(sw, /provider\/model only to override/);
  assert.doesNotMatch(sw, / - (Sonnet|Opus|Gemini|DSP|Claude)\b/, 'no old model-named profile in spawn_worker');
  assert.match(VS_TOOLS.handoff_lead.description, /role name "lead"/);
  assert.doesNotMatch(VS_TOOLS.handoff_lead.description, /Lead - Claude/);
  assert.match(VS_TOOLS.restart_buddy.description, /role name "brainstorm"/);
});
