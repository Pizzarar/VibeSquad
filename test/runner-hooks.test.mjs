// B11 unit-run-hook-parity: the Paseo plugin hooks run for runner (rn-*) agents through the lifecycle bus.
// Hermetic: own VIBESQUAD_HOME / VIBESQUAD_ROOT, a fake adapter, an in-process runner on an ephemeral port.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import './helpers/clean-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, appendFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { poolIds } from "../server/headroom-spill.mjs";
import { budget } from "./helpers/load-budget.mjs";

const tmpDirs = [];
const runners = [];
const track = (r) => { runners.push(r); return r; };
test.after(() => {
  for (const r of runners) r.closeRosterWatch?.(); // before the dirs go: a watched dir is busy on Windows (idea-571/590)
  for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} }
});
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-rh-')); tmpDirs.push(d); return d; };
const VS_HOME = tmp();
const ROOT = tmp();
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = ROOT;
const CWD = path.join(tmp(), 'VibeSquad');
mkdirSync(CWD, { recursive: true });
writeFileSync(
  path.join(VS_HOME, 'teams.json'),
  JSON.stringify({ teams: [{ id: 'vibesquad', name: 'VibeSquad', studioEnabled: true, lanes: [{ id: 'bug-chaser', paths: ['VibeSquad'] }], paths: ['VibeSquad'] }] }),
);

const { Runner } = await import('../runner/runner.mjs');
const { createServer, writeDiscovery } = await import('../runner/server.mjs');
const { RunnerClient } = await import('../server/backend/runner-client.mjs');
const { RunnerBackend, reduceTurn } = await import('../server/backend/runner-backend.mjs');
const { startRunnerLifecycle: startLifecycle, stopRunnerLifecycle } = await import('../server/backend/runner-lifecycle.mjs');
const { createRunnerHookHost } = await import('../server/backend/runner-hooks.mjs');
const { createPlugin } = await import('../server/hooks/agent-duties.ts');

// These fake adapters have headroom unless a test explicitly exercises unread quota.
const startRunnerLifecycle = ({ deps, ...opts }) => startLifecycle({
  ...opts,
  deps: { usageProviders: poolIds().map(id => ({ id, usedPct: 0 })), ...deps },
});

const until = async (fn, ms = 6000, what = 'condition') => {
  const end = Date.now() + budget(ms);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));

// Fake provider. A prompt starting "USAGE:<n>" reports <n> context tokens; "FAIL:" ends the turn with an error.
function fakeAdapter(starts) {
  return {
    start({ emit, systemPrompt, model, meta }) {
      starts.push({ systemPrompt, model, meta });
      return {
        send(text) {
          emit('status', { status: 'running' });
          if (text.startsWith('HOLD:')) return;
          const u = /^USAGE:(\d+)/.exec(text);
          if (u) emit('usage', { contextTokens: Number(u[1]) });
          emit('output', { text: `echo:${text}` });
          if (text.startsWith('FAIL:')) emit('error', { message: 'stream idle timeout' });
          emit('turn_done', {});
          emit('status', { status: 'idle' });
        },
        cancel() {},
        kill() {},
      };
    },
  };
}

async function boot({ agy = false, deps, adapter } = {}) {
  const starts = [];
  const adapters = { claude: adapter ?? fakeAdapter(starts) };
  if (agy) adapters['antigravity-cli'] = fakeAdapter(starts);
  const home = tmp();
  const runner = track(new Runner({ dir: path.join(home, 'agents'), adapters }));
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home }), rootDir: ROOT, lanes: () => new Set(['bug-chaser']) });
  const lifecycle = await startRunnerLifecycle({ runner: backend, startWatcher: false, deps });
  return {
    runner, backend, starts, lifecycle,
    async close() {
      await stopRunnerLifecycle();
      runner.shutdown();
      server.close();
      server.closeAllConnections?.();
    },
  };
}

const req = (labels = {}, over = {}) => ({
  config: { provider: 'claude', model: 'claude-haiku-5-5', cwd: CWD, title: 'T', modeId: 'default' },
  initialPrompt: 'hi',
  labels,
  env: {},
  ...over,
});
const teamLog = () => {
  const f = path.join(VS_HOME, 'teams', 'vibesquad', 'log.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const inputs = async (b, id) => (await b.backend.fetchAgentTimeline(id)).entries.filter((e) => e.item.type === 'user_message').map((e) => e.item.text);

test('created: layered prompt applies before start; team/ord labels and parent are filled by the bus', async () => {
  const b = await boot();
  try {
    const lead = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'lead' }));
    // before("agent.create"): fixed-order layers reached the adapter via the system prompt
    const sys = b.starts.at(-1).systemPrompt;
    assert.match(sys, /^Team rules \(VibeSquad\):/);
    assert.ok(sys.includes('Role: lead.') || sys.includes('lead'), 'lead role pack layered');
    assert.match(sys, /Storybook duties:.*studio\/narrative\/.*vs story new.*vs story lint.*new `error` findings/);
    assert.equal(b.starts.at(-1).meta.team, 'vibesquad', 'team resolved before the agent starts (env/labels)');
    // agent.created: ord assigned by the plugin through RunnerBackend.updateAgent
    const labels = await until(async () => {
      const a = await b.backend.getAgent(lead.id);
      return a.labels.ord ? a.labels : null;
    }, 6000, 'lead ord label');
    assert.equal(labels.ord, '1');
    assert.equal(labels.team, 'vibesquad');

    const child = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'j', 'vs.parent': lead.id }));
    assert.equal(child.parentAgentId, lead.id);
    const metric = await until(() => teamLog().find((e) => /^first-dispatch context:/.test(e.text) && e.text.includes(`lead=${lead.id}`)), 6000, 'first-dispatch metric');
    assert.match(metric.text, /ord=1/);
    // no double fire: one agent.created timing line per agent
    await settle();
    const created = teamLog().filter((e) => e.text.startsWith('hook-timing hook=agent.created') && (e.refs ?? []).includes(lead.id));
    assert.equal(created.length, 1);
  } finally {
    await b.close();
  }
});

test('turn_ended: a worker with a job gets an inline [done] entry with zero digest agents spawned', async () => {
  const b = await boot({ agy: true });
  try {
    const w = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'build thing' }, { initialPrompt: 'PASS: built' }));
    const done = await until(() => teamLog().find((e) => e.type === 'done' && e.agent === w.id), 8000, 'inline done entry');
    assert.match(done.text, /^PASS: echo:PASS: built/);
    await settle(300);
    const all = (await b.backend.listAgents({ filter: { includeArchived: true } })).filter((a) => a.labels.digestFor);
    assert.equal(all.length, 0, 'zero digest agents spawned');
  } finally {
    await b.close();
  }
});

test('turn_ended: inline digest works without an antigravity adapter (zero digest agents spawned)', async () => {
  const b = await boot(); // no antigravity adapter: inline digest needs no provider spawn
  try {
    const w = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'build thing' }, { initialPrompt: 'PASS: built' }));
    const done = await until(() => teamLog().find((e) => e.type === 'done' && e.agent === w.id), 8000, 'inline done entry');
    assert.match(done.text, /^PASS: echo:PASS: built/);
    const all = (await b.backend.listAgents({ filter: { includeArchived: true } })).filter((a) => a.labels.digestFor);
    assert.equal(all.length, 0, 'zero digest agents spawned');
  } finally {
    await b.close();
  }
});

test('turn_ended: the plugin no longer runs the lead context check (server/token-watch.mjs owns it, so nothing double-fires)', async () => {
  const b = await boot();
  try {
    const lead = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'lead' }, { initialPrompt: 'USAGE:160000' }));
    await until(async () => (await b.backend.getAgent(lead.id)).labels.ord, 6000, 'lead ord label');
    await b.backend.sendAgentPrompt(lead.id, 'USAGE:260000');
    await settle(800);
    const a = await b.backend.getAgent(lead.id);
    assert.equal(a.labels['handoff-flagged'], undefined);
    assert.equal(a.labels['handoff-write-prompted'], undefined);
    assert.equal((await inputs(b, lead.id)).filter((t) => /handoff/i.test(t) && !t.startsWith('USAGE:')).length, 0);
  } finally {
    await b.close();
  }
});

test('turn_ended failed with a transient error: A4 retry nudges the agent to continue', async () => {
  const b = await boot();
  try {
    const w = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'j' }, { initialPrompt: 'FAIL: x' }));
    // retryBaseMs is 5000 in the default deps: drive the same handler with a short one
    await b.lifecycle.stop?.();
    const host = await b.backend.attachHooks({ startWatcher: false, deps: { retryBaseMs: 20 } });
    const agent = await b.backend.getAgent(w.id);
    await host.emit('agent.turn_ended', { agent, turnId: '9', outcome: { kind: 'failed', error: { message: 'stream idle timeout' } } });
    await until(async () => (await inputs(b, w.id)).some((t) => /transient network error/.test(t)), 6000, 'retry prompt');
  } finally {
    await b.close();
  }
});

test('log.jsonl watcher: a team-log [done] entry wakes the rn- lead through the runner', async () => {
  const b = await boot();
  try {
    const lead = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'lead' }));
    await until(async () => (await b.backend.getAgent(lead.id)).labels.ord, 6000, 'lead labelled');
    await until(async () => (await b.backend.getAgent(lead.id)).status === 'idle', 6000, 'lead idle');
    await b.lifecycle.stop?.();
    await stopRunnerLifecycle();
    const host = await b.backend.attachHooks({ startWatcher: false, deps: { debounceMs: 20, leadWakeCooldownMs: 0 } });
    const workerId = b.runner.create({ provider: 'claude', cwd: CWD, meta: { team: 'vibesquad', lane: 'bug-chaser', role: 'worker' } });
    b.runner.send(workerId, 'shipped it');
    await until(() => b.runner.status(workerId).status === 'idle', 6000, 'worker idle');
    host.scanLogs(true); // baseline: skip history
    mkdirSync(path.join(VS_HOME, 'teams', 'vibesquad'), { recursive: true });
    appendFileSync(
      path.join(VS_HOME, 'teams', 'vibesquad', 'log.jsonl'),
      JSON.stringify({ ts: new Date().toISOString(), agent: workerId, lane: 'bug-chaser', type: 'done', text: 'PASS: shipped it', refs: [] }) + '\n',
    );
    host.scanLogs(false);
    const wake = await until(async () => (await b.backend.fetchAgentTimeline(lead.id)).entries
      .find(({ item }) => item.type === 'user_message' && /^New team log event in lane bug-chaser: \[done\] PASS: shipped it/.test(item.text)),
    6000, 'wakeup input');
    assert.equal(wake.item.serverPing, true);
  } finally {
    await b.close();
  }
});

test('send with a senderId to a retired lead is redirected to the live lead (turn_started handling for runner agents)', async () => {
  const b = await boot();
  try {
    const sender = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }));
    await until(async () => (await b.backend.getAgent(sender.id)).labels.team, 6000, 'sender labelled');
    const oldLead = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'lead' }));
    await until(async () => (await b.backend.getAgent(oldLead.id)).labels.ord, 6000, 'old lead labelled');
    const newLead = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'lead' }));
    // the new lead's agent.created retires the old one
    await until(async () => /^former/.test((await b.backend.getAgent(oldLead.id)).labels.role ?? ''), 8000, 'old lead retired');
    const before = (await inputs(b, newLead.id)).length;
    await b.backend.sendAgentPrompt(oldLead.id, 'hello old', { senderId: sender.id });
    await until(async () => (await inputs(b, newLead.id)).length > before, 6000, 'redirect to new lead');
    assert.ok((await inputs(b, newLead.id)).includes('hello old'));
    assert.ok(!(await inputs(b, oldLead.id)).includes('hello old'), 'not delivered to the retired lead');
    // an unknown sender is refused with 403 and nothing is delivered to either lead
    await assert.rejects(
      () => b.backend.sendAgentPrompt(oldLead.id, 'from unknown', { senderId: 'rn-does-not-exist' }),
      (err) => err?.status === 403 && /may not redirect input to/.test(String(err?.message ?? '')),
    );
    assert.ok(!(await inputs(b, newLead.id)).includes('from unknown'), 'unknown sender not delivered to new lead');
    assert.ok(!(await inputs(b, oldLead.id)).includes('from unknown'), 'unknown sender not delivered to retired lead');
    // a user (no senderId) typing to the retired lead stays with it
    await b.backend.sendAgentPrompt(oldLead.id, 'user says hi');
    assert.ok((await inputs(b, oldLead.id)).includes('user says hi'));
  } finally {
    await b.close();
  }
});

test('no double fire: the bus ignores non-rn ids, and the plugin run for Paseo is untouched', async () => {
  const b = await boot();
  try {
    const seen = [];
    b.lifecycle.host.emit = async (hook, payload) => { seen.push([hook, payload.agent?.id]); };
    b.backend.emitEvent({ kind: 'created', agentId: '0b6f3e7a-uuid', agent: { id: '0b6f3e7a-uuid' } });
    b.backend.emitEvent({ kind: 'turn_ended', agentId: '0b6f3e7a-uuid', agent: { id: '0b6f3e7a-uuid' }, turnId: '1', outcome: { kind: 'completed' } });
    assert.deepEqual(seen, []);
    b.backend.emitEvent({ kind: 'turn_started', agentId: 'rn-abc', agent: { id: 'rn-abc' } });
    await settle(50); // emits are serialized through the bus queue
    assert.deepEqual(seen, [['agent.turn_started', 'rn-abc']]);
    // the plugin itself still builds for a Paseo-style server with the original signature
    const handlers = [];
    const dispose = createPlugin({ startWatcher: false })({ before: () => () => {}, on: (n) => (handlers.push(n), () => {}), handle: () => {} });
    assert.ok(handlers.includes('agent.created') && handlers.includes('agent.turn_ended') && handlers.includes('agent.turn_started'));
    dispose();
  } finally {
    await b.close();
  }
});

test('runner events: turn_started / turn_ended (completed, failed) are derived from the log', async () => {
  const b = await boot();
  try {
    await stopRunnerLifecycle();
    const evs = [];
    const off = b.backend.subscribeEvents((e) => { if (['created', 'turn_started', 'turn_ended'].includes(e.kind)) evs.push(e); });
    const a = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'j' }, { initialPrompt: 'ok' }));
    await until(() => evs.some((e) => e.kind === 'turn_ended'), 6000, 'turn_ended');
    await b.backend.sendAgentPrompt(a.id, 'FAIL: nope');
    await until(() => evs.filter((e) => e.kind === 'turn_ended').length === 2, 6000, 'second turn_ended');
    const ended = evs.filter((e) => e.kind === 'turn_ended');
    assert.equal(ended[0].outcome.kind, 'completed');
    assert.equal(ended[1].outcome.kind, 'failed');
    assert.match(ended[1].outcome.error.message, /stream idle timeout/);
    assert.ok(evs.some((e) => e.kind === 'created' && e.agentId === a.id));
    assert.equal(evs.filter((e) => e.kind === 'turn_started').length, 2, 'exactly one turn_started per turn, including the first');
    off();
  } finally {
    await b.close();
  }
});

test('a signal-only exit marks the active turn errored', () => {
  const turn = { status: 'running', errored: false };
  const ended = reduceTurn(turn, { type: 'exit', seq: 1, code: null, signal: 'SIGKILL' });
  assert.equal(ended.outcome.kind, 'failed');
  assert.equal(ended.outcome.error.message, 'agent exited (signal SIGKILL)');
  assert.equal(turn.errored, true);
});

test('ACP-style failure before the first "running" still ends the turn as failed (status error, not closed)', async () => {
  const starts = [];
  const bad = { start({ emit }) { starts.push(1); return { send() { emit('error', { message: 'init failed' }); }, cancel() {}, kill() {} }; } };
  const runner = track(new Runner({ dir: tmp(), adapters: { claude: bad } }));
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = tmp();
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home }), rootDir: ROOT, hooks: false });
  const evs = [];
  const off = backend.subscribeEvents((e) => { if (e.kind === 'turn_ended') evs.push(e); });
  try {
    const a = await backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }));
    runner.store.append(a.id, 'exit', { code: 1, error: 'init failed' });
    await until(() => evs.length === 1, 6000, 'turn_ended on exit');
    assert.equal(evs[0].outcome.kind, 'failed');
    assert.equal(evs[0].agent.status, 'error');
  } finally {
    off();
    runner.shutdown();
    server.close();
    server.closeAllConnections?.();
  }
});

test('profile ids and names both resolve explicitly; spawn_worker labels carry the name', async () => {
  const { matchStoredProfile, loadStoredProfiles } = await import('../server/hooks/agent-duties.ts');
  // Hermetic: seed a fixture profile in a temp store (never the live/default one, nor ~/.paseo/config.json).
  const prev = { pp: process.env.VIBESQUAD_PROFILES_PATH, pc: process.env.PASEO_CONFIG_PATH };
  const store = path.join(tmp(), 'profiles.json');
  writeFileSync(store, JSON.stringify([{ id: 'fixture-profile-1', name: 'Fixture Worker', provider: 'claude', model: 'fixture-model', role: 'worker' }]));
  process.env.VIBESQUAD_PROFILES_PATH = store;
  process.env.PASEO_CONFIG_PATH = path.join(path.dirname(store), 'no-such-config.json');
  try {
  const p = loadStoredProfiles().find((x) => x.id);
  assert.equal(p?.id, 'fixture-profile-1', 'the seeded fixture profile is what loads');
  assert.equal(matchStoredProfile(p.name)?.explicit, true);
  assert.equal(matchStoredProfile(p.id)?.explicit, true);
  assert.equal(matchStoredProfile(p.id)?.profile.name, p.name);
  } finally {
    for (const [k, v] of [['VIBESQUAD_PROFILES_PATH', prev.pp], ['PASEO_CONFIG_PATH', prev.pc]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('digest: Art Director duet worker is skipped by inline digest (0 digest agents, 0 [done])', async () => {
  const b = await boot({ agy: true });
  try {
    const w = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', profile: 'Art Director', job: 'sprite duet' }, { initialPrompt: 'PASS: feedback' }));
    await settle(500);
    assert.equal(teamLog().filter((e) => e.type === 'done' && e.agent === w.id).length, 0, 'no [done] for Art Director');
    const all = (await b.backend.listAgents({ filter: { includeArchived: true } })).filter((a) => a.labels.digestFor);
    assert.equal(all.length, 0, 'zero digest agents spawned');
  } finally {
    await b.close();
  }
});

test('created agents carry thinkingOptionId/featureValues and a spawn-configured marker; agy alias is canonicalised', async () => {
  const b = await boot({ agy: true });
  try {
    const a = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }, { config: { provider: 'agy', cwd: CWD, title: 'T', thinkingOptionId: 'low', featureValues: { approvalPolicy: 'skip' } } }));
    assert.equal(a.provider, 'antigravity-cli');
    assert.equal(a.thinkingOptionId, 'low');
    assert.deepEqual(a.featureValues, { approvalPolicy: 'skip' });
    assert.equal(a.labels['vs.spawn-configured'], '1');
  } finally {
    await b.close();
  }
});

test('vs shim runtime closure carries the agent-duties hook module (.ts) and the runner alias table', async () => {
  const { installVsShim } = await import('../cli/vs.mjs');
  const base = tmp();
  installVsShim({ binDirs: [path.join(base, 'bin')], baseHome: base });
  for (const rel of ['server/hooks/agent-duties.ts', 'runner/adapters/acp.mjs', 'server/backend/runner-hooks.mjs', 'server/lead-handoff.mjs', 'server/lean-tools.mjs']) {
    assert.ok(existsSync(path.join(base, 'runtime', rel)), `${rel} copied into the runtime`);
  }
});

test('cold start: agent spawned before the event stream connects still gets exactly one created and one turn_started; a restart replays nothing', async () => {
  const starts = [];
  const home = tmp();
  const runner = track(new Runner({ dir: path.join(home, 'agents'), adapters: { claude: fakeAdapter(starts) } })); // the layout the real runner uses
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const rc = new RunnerClient({ home });
  const realStream = rc.stream.bind(rc);
  rc.stream = (opts) => { // the stream connects only after the agent's first events are already in the log
    let h;
    const t = setTimeout(() => { h = realStream(opts); }, 700);
    return { close() { clearTimeout(t); h?.close(); } };
  };
  const backend = new RunnerBackend({ client: rc, rootDir: ROOT, lanes: () => new Set(['bug-chaser']) });
  try {
    const lc = await startRunnerLifecycle({ runner: backend, startWatcher: false });
    const seen = [];
    const realEmit = lc.host.emit.bind(lc.host);
    lc.host.emit = async (hook, payload) => { seen.push([hook, payload.agent?.id]); return realEmit(hook, payload); };
    const a = await backend.createAgent(req({ lane: 'bug-chaser', role: 'lead' }));
    await until(() => seen.some(([h]) => h === 'agent.turn_ended'), 8000, 'replayed turn_ended');
    await settle(400);
    const mine = seen.filter(([, id]) => id === a.id).map(([h]) => h);
    assert.equal(mine.filter((h) => h === 'agent.created').length, 1);
    assert.equal(mine.filter((h) => h === 'agent.turn_started').length, 1);
    assert.equal(mine.filter((h) => h === 'agent.turn_ended').length, 1);
    await until(async () => (await backend.getAgent(a.id)).labels.ord, 6000, 'lead ord from the replayed created');

    // restart the lifecycle (serve.mjs restart): history is not replayed
    await stopRunnerLifecycle();
    const lc2 = await startRunnerLifecycle({ runner: backend, startWatcher: false });
    const seen2 = [];
    lc2.host.emit = async (hook, payload) => { seen2.push([hook, payload.agent?.id]); };
    await settle(3500); // stream reconnect + catch-up
    assert.deepEqual(seen2, []);
  } finally {
    await stopRunnerLifecycle();
    runner.shutdown();
    server.close();
    server.closeAllConnections?.();
  }
});

test('MCP/CLI spawns do not log orphan / fallback metrics twice (before and created)', async () => {
  const b = await boot();
  try {
    const a = await b.backend.createAgent(req({ role: 'worker', job: 'j' }, { config: { provider: 'claude', cwd: os.tmpdir(), title: 'O', modeId: 'default' } }));
    await until(() => teamLogAll().some((e) => e.text.startsWith('hook-timing hook=agent.created') && (e.refs ?? []).includes(a.id)), 6000, 'created hook ran');
    await settle(300);
    const orphans = teamLogAll().filter((e) => e.text.startsWith('orphan:'));
    assert.equal(orphans.length, 1, 'one orphan metric for the spawn, not two');
  } finally {
    await b.close();
  }
});
function teamLogAll() {
  const out = [];
  for (const t of ['vibesquad', '_unassigned']) {
    const f = path.join(VS_HOME, 'teams', t, 'log.jsonl');
    if (existsSync(f)) out.push(...readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  }
  return out;
}

// ── catch-up state (review r3) ───────────────────────────────────────────────────────────────────────────
// A controllable runner: the event stream is connected / dropped by the test, and one prompt can be held mid-turn.
async function bootCtl({ delayStream = 0 } = {}) {
  const ctl = { held: null, runner: null };
  const adapter = {
    start({ emit, id, onExit }) {
      ctl.exit = onExit;
      return {
        send(text) {
          if (text.startsWith('ERR:')) { emit('error', { message: 'init failed' }); return; } // fails before any "running"
          if (text.startsWith('META:')) ctl.runner.updateMeta(id, { title: 'renamed' }); // a meta event lands between input and running
          emit('status', { status: 'running' });
          if (text.startsWith('HOLD:')) { ctl.held = () => { emit('output', { text: 'done' }); emit('turn_done', {}); emit('status', { status: 'idle' }); }; return; }
          emit('output', { text: `echo:${text}` });
          emit('turn_done', {});
          emit('status', { status: 'idle' });
        },
        cancel() {},
        kill() {},
      };
    },
  };
  const home = tmp();
  const runner = track(new Runner({ dir: path.join(home, 'agents'), adapters: { claude: adapter } }));
  ctl.runner = runner;
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const rc = new RunnerClient({ home });
  const realStream = rc.stream.bind(rc);
  rc.stream = (opts) => {
    ctl.opts = opts;
    ctl.connect = () => { ctl.h?.close(); ctl.h = realStream(opts); };
    ctl.drop = () => { ctl.h?.close(); ctl.h = null; opts.onClose?.(); };
    const t = setTimeout(ctl.connect, delayStream || 1);
    return { close() { clearTimeout(t); ctl.h?.close(); } };
  };
  const backend = new RunnerBackend({ client: rc, rootDir: ROOT, lanes: () => new Set(['bug-chaser']) });
  const seen = [];
  const tap = (lc) => { const real = lc.host.emit.bind(lc.host); lc.host.emit = async (hook, payload) => { seen.push([hook, payload.agent?.id, payload.outcome?.kind, payload.failed]); return real(hook, payload); }; };
  return {
    ctl, backend, seen, tap, runner, home,
    count: (hook, id) => seen.filter(([h, i]) => h === hook && i === id).length,
    async close() { await stopRunnerLifecycle(); runner.shutdown(); server.close(); server.closeAllConnections?.(); },
  };
}

test('catch-up: a turn that started before a disconnect and ended during it yields one turn_ended', async () => {
  const b = await bootCtl();
  try {
    const lc = await startRunnerLifecycle({ runner: b.backend, startWatcher: false });
    b.tap(lc);
    const a = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }, { initialPrompt: 'HOLD: go' }));
    await until(() => b.count('agent.turn_started', a.id) === 1, 6000, 'turn_started');
    b.ctl.drop();
    b.ctl.held(); // the turn ends while the stream is down
    await settle(200);
    b.ctl.connect();
    await until(() => b.count('agent.turn_ended', a.id) === 1, 6000, 'turn_ended after reconnect');
    await settle(400);
    assert.equal(b.count('agent.turn_ended', a.id), 1);
    assert.equal(b.count('agent.turn_started', a.id), 1);
  } finally { await b.close(); }
});

test('catch-up: a failure before the first "running" while disconnected yields one failed turn_ended', async () => {
  const b = await bootCtl();
  try {
    const lc = await startRunnerLifecycle({ runner: b.backend, startWatcher: false });
    b.tap(lc);
    const a = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }));
    await until(() => b.count('agent.turn_ended', a.id) === 1, 6000, 'first turn_ended');
    b.ctl.drop();
    await b.backend.sendAgentPrompt(a.id, 'ERR: boom');
    b.runner.store.append(a.id, 'exit', { code: 1, error: 'init failed' });
    b.ctl.connect();
    await until(() => b.count('agent.turn_ended', a.id) === 2, 6000, 'failed turn_ended');
    assert.equal(b.seen.filter(([h, i, o]) => h === 'agent.turn_ended' && i === a.id && o === 'failed').length, 1);
  } finally { await b.close(); }
});

test('catch-up: meta between input and status:running still yields exactly one turn_started', async () => {
  const b = await bootCtl();
  try {
    const lc = await startRunnerLifecycle({ runner: b.backend, startWatcher: false });
    b.tap(lc);
    const a = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }));
    await until(() => b.count('agent.turn_ended', a.id) === 1, 6000, 'first turn');
    b.ctl.drop();
    await b.backend.sendAgentPrompt(a.id, 'META: go');
    b.ctl.connect();
    await until(() => b.count('agent.turn_ended', a.id) === 2, 6000, 'second turn_ended');
    await settle(300);
    assert.equal(b.count('agent.turn_started', a.id), 2, 'one per turn');
  } finally { await b.close(); }
});

test('ordering: lifecycle subscribes before another listener opens the stream; slow hook attach loses nothing', async () => {
  const b = await bootCtl();
  try {
    const realAttach = b.backend.attachHooks.bind(b.backend);
    b.backend.attachHooks = async (o) => { await settle(700); return realAttach(o); }; // cold plugin import
    const ready = startRunnerLifecycle({ runner: b.backend, startWatcher: false });
    b.backend.subscribeEvents(() => {}); // another consumer subscribes during attachment
    const a = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'lead' }));
    const lc = await ready;
    b.tap(lc);
    await until(async () => (await b.backend.getAgent(a.id)).labels.ord === '1', 8000, 'created hook ran after the slow attach');
    await until(() => teamLogAll().some((e) => e.text.startsWith('hook-timing hook=agent.created') && (e.refs ?? []).includes(a.id)), 6000, 'created timing');
    assert.equal(teamLogAll().filter((e) => e.text.startsWith('hook-timing hook=agent.created') && (e.refs ?? []).includes(a.id)).length, 1);
  } finally { await b.close(); }
});

test('catch-up: leads created before the stream connects are processed in createdAt order, not id order', async () => {
  const b = await bootCtl({ delayStream: 900 });
  try {
    await startRunnerLifecycle({ runner: b.backend, startWatcher: false });
    // Fixed ids whose alphabetical order is the reverse of their creation order.
    const mk = (id, ts) => {
      const dir = path.join(b.home, 'agents');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, id + '.jsonl'), JSON.stringify({ seq: 0, ts, type: 'created', provider: 'claude', model: null, cwd: CWD, meta: { title: id, role: 'lead', lane: 'bug-chaser', team: 'vibesquad' } }) + '\n');
    };
    mk('rn-ccc000000001', Date.now() - 3000);
    mk('rn-bbb000000001', Date.now() - 2000);
    mk('rn-aaa000000001', Date.now() - 1000);
    await until(async () => (await b.backend.getAgent('rn-aaa000000001')).labels.ord, 10000, 'last lead labelled');
    const ords = [];
    for (const id of ['rn-ccc000000001', 'rn-bbb000000001', 'rn-aaa000000001']) ords.push((await b.backend.getAgent(id)).labels.ord);
    assert.deepEqual(ords, ['1', '2', '3'], 'oldest created gets ord 1 even though its id sorts last');
  } finally { await b.close(); }
});

test('a roster fetch failure on created and on idle still emits exactly one created and one turn_ended', async () => {
  const rec = { id: 'rn-fail00000001', provider: 'claude', model: null, cwd: CWD, meta: { title: 'F', role: 'worker', lane: 'bug-chaser' }, status: 'idle', pendingPermissions: [], createdAt: 1, updatedAt: 1, lastSeq: 9 };
  let failures = 2;
  const client = { request: async () => { if (failures-- > 0) throw new Error('runner restarting'); return rec; } };
  const backend = new RunnerBackend({ client, rootDir: ROOT, hooks: false });
  backend.live.hwm = new Map();
  const got = [];
  backend.listeners.add((e) => { if (['created', 'turn_started', 'turn_ended'].includes(e.kind)) got.push(e.kind); });
  const ev = (seq, type, o) => ({ id: rec.id, event: { seq, ts: 1000 + seq, type, ...o } });
  await backend.handleLogEvent(ev(0, 'created', { provider: 'claude', model: null, cwd: CWD, meta: rec.meta })); // fetch #1 throws
  await backend.handleLogEvent(ev(1, 'input', { text: 'hi' }));
  await backend.handleLogEvent(ev(2, 'status', { status: 'running' })); // fetch #2 throws
  await backend.handleLogEvent(ev(3, 'status', { status: 'idle' }));
  assert.deepEqual(got, ['created', 'turn_started', 'turn_ended']);
});

test('lifecycle: a failing attachHooks is loud, stops buffering and lets a later start retry', async () => {
  const b = await bootCtl();
  try {
    const real = b.backend.attachHooks.bind(b.backend);
    let calls = 0;
    b.backend.attachHooks = async (o) => { if (++calls === 1) throw new Error('plugin import failed'); return real(o); };
    await assert.rejects(startRunnerLifecycle({ runner: b.backend, startWatcher: false }), /plugin import failed/);
    assert.ok(teamLogAll().some((e) => /runner hooks unavailable.*plugin import failed/.test(e.text)), 'metric written');
    b.backend.attachHooks = async () => null;
    await assert.rejects(startRunnerLifecycle({ runner: b.backend, startWatcher: false }), /hook host was not attached/);

    b.backend.attachHooks = real;
    const lc = await startRunnerLifecycle({ runner: b.backend, startWatcher: false });
    assert.ok(lc.host, 'start succeeds after both failed attempts');
  } finally { await b.close(); }
});

test('fetch failures during created / turn_ended keep a lead a lead and still digest a worker (no label downgrade)', async () => {
  const b = await bootCtl();
  try {
    const lc = await startRunnerLifecycle({ runner: b.backend, startWatcher: false });
    b.tap(lc);
    b.ctl.connect();
    await until(() => b.backend.live.stream, 3000, 'stream');
    await settle(300);
    // The runner is reachable for writes but every roster read fails (getAgent / fetchAgent / list), as in a restart hiccup.
    const realFetch = b.backend.fetchAgent.bind(b.backend);
    const realList = b.backend.listAgents.bind(b.backend);
    b.backend.fetchAgent = async () => { throw new Error('runner restarting'); };
    b.backend.listAgents = async () => { throw new Error('runner restarting'); };
    const base = { provider: 'claude', model: null, cwd: CWD, prompt: 'go' };
    const leadId = b.ctl.runner.create({ ...base, meta: { title: 'L', role: 'lead', lane: 'bug-chaser', team: 'vibesquad' } });
    const workerId = b.ctl.runner.create({ ...base, prompt: 'PASS: built', meta: { title: 'W', role: 'worker', lane: 'bug-chaser', team: 'vibesquad', labels: { job: 'build thing' } } });
    await until(() => b.count('agent.turn_ended', leadId) === 1 && b.count('agent.turn_ended', workerId) === 1, 8000, 'both turns ended');
    // Hooks finish while reads still fail: wait for the digest to land (real read) instead of a fixed sleep that is too short under load.
    await until(async () => (await realList({ filter: { includeArchived: true } })).some((a) => a.labels.digestFor === workerId) || teamLogAll().some((e) => e.type === 'done' && e.agent === workerId), 20000, 'worker digest');
    await settle(300);
    b.backend.fetchAgent = realFetch;
    b.backend.listAgents = realList;
    const lead = await b.backend.getAgent(leadId);
    assert.equal(lead.labels.role, 'lead', 'role not downgraded to worker');
    assert.ok(lead.labels.ord, 'ord assigned from the payload labels');
    const worker = await b.backend.getAgent(workerId);
    assert.equal(worker.labels.role, 'worker');
    const all = await b.backend.listAgents({ filter: { includeArchived: true } });
    assert.ok(all.some((a) => a.labels.digestFor === workerId) || teamLogAll().some((e) => e.type === 'done' && e.agent === workerId), 'digest agent spawned (or direct-write fallback)');
  } finally { await b.close(); }
});

test('archive is terminal: trailing exit never resurrects the row, and an open turn closes once', async () => {
  const rec = { id: 'rn-arch00000001', provider: 'claude', cwd: CWD, meta: { role: 'worker' }, status: 'exited', pendingPermissions: [], createdAt: 1, updatedAt: 1, lastSeq: 9 };
  const backend = new RunnerBackend({ client: { request: async () => rec }, rootDir: ROOT, hooks: false });
  backend.live.hwm = new Map();
  const got = [];
  backend.listeners.add((e) => { if (['agent', 'remove', 'turn_ended', 'status'].includes(e.kind)) got.push(e.kind + (e.outcome ? ':' + e.outcome.kind : '')); });
  const ev = (seq, type, o) => ({ id: rec.id, event: { seq, ts: 1000 + seq, type, ...o } });
  await backend.handleLogEvent(ev(0, 'created', { provider: 'claude', cwd: CWD, meta: rec.meta }));
  await backend.handleLogEvent(ev(1, 'input', { text: 'x' }));
  await backend.handleLogEvent(ev(2, 'status', { status: 'running' }));
  got.length = 0;
  await backend.handleLogEvent(ev(3, 'archive', {}));
  await backend.handleLogEvent(ev(4, 'exit', { code: 1 }));
  await backend.handleLogEvent(ev(5, 'status', { status: 'idle' }));
  assert.deepEqual(got, ['remove', 'turn_ended:failed'], 'one remove, one closing turn_ended, no agent_update after remove');
});

test('baseline sees an archive that is followed by exit / error / idle', async () => {
  const home = tmp();
  const dir = path.join(home, 'agents');
  mkdirSync(dir, { recursive: true });
  const line = (seq, type, o) => JSON.stringify({ seq, ts: seq, type, ...o }) + '\n';
  writeFileSync(path.join(dir, 'rn-a1.jsonl'), line(0, 'created', { provider: 'claude', meta: {} }) + line(1, 'archive', {}) + line(2, 'exit', { code: 0 }));
  writeFileSync(path.join(dir, 'rn-a2.jsonl'), line(0, 'created', { provider: 'claude', meta: {} }) + line(1, 'status', { status: 'running' }) + line(2, 'archive', {}) + line(3, 'error', { message: 'x' }) + line(4, 'status', { status: 'idle' }));
  writeFileSync(path.join(dir, 'rn-live.jsonl'), line(0, 'created', { provider: 'claude', meta: {} }) + line(1, 'status', { status: 'idle' }));
  const backend = new RunnerBackend({ client: new RunnerClient({ home }), rootDir: ROOT, hooks: false });
  await backend.enableCatchUp();
  assert.ok(backend.live.archived.has('rn-a1') && backend.live.archived.has('rn-a2'));
  assert.ok(!backend.live.archived.has('rn-live'));
  assert.equal(backend.live.hwm.get('rn-a2'), 4);
});

test('catch-up: a worker that finished and was archived while the stream was down still gets turn_ended and remove', async () => {
  const b = await bootCtl();
  try {
    const lc = await startRunnerLifecycle({ runner: b.backend, startWatcher: false });
    b.tap(lc);
    const removed = [];
    b.backend.listeners.add((e) => { if (e.kind === 'remove') removed.push(e.agentId); });
    const a = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'j' }, { initialPrompt: 'HOLD: go' }));
    await until(() => b.count('agent.turn_started', a.id) === 1, 6000, 'turn_started');
    b.ctl.drop();
    b.ctl.held(); // turn ends...
    b.runner.archive(a.id); // ...and the worker is auto-archived, all while the stream is down
    await settle(200);
    b.ctl.connect();
    await until(() => b.count('agent.turn_ended', a.id) === 1, 6000, 'turn_ended replayed for the archived agent');
    await until(() => removed.includes(a.id), 6000, 'remove replayed');
    await settle(300);
    assert.equal(b.count('agent.turn_ended', a.id), 1);
  } finally { await b.close(); }
});

test('turn_ended: rapid or concurrent duplicate turn_ended triggers for the same worker turn log one inline [done], and a later new turn gets one', async () => {
  const b = await boot({ agy: true });
  const doneOf = (id) => teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(id));
  try {
    const w = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'build thing' }, { initialPrompt: 'PASS: built' }));
    await until(() => doneOf(w.id).length === 1, 8000, 'first inline done');
    const agent = await b.backend.getAgent(w.id);

    // Late duplicate turn_ended triggers with null turnId after digest finished do not log extra entries
    await b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: null, outcome: { kind: 'completed' } });
    await settle(150);
    assert.equal(doneOf(w.id).length, 1, 'duplicate turn_ended triggers without a new turn do not log extra [done]');

    // A genuinely new turn (with turn_started) logs its own [done]
    await b.backend.sendAgentPrompt(w.id, 'PASS: second turn');
    await until(() => doneOf(w.id).length === 2, 8000, 'second turn gets its own inline done');

    // Missed turn_started (e.g. reconnect/catch-up replaying only turn_ended) still logs one [done], while concurrent
    // duplicate turn_ended events in the same epoch (same, reassigned, or null turnId) are suppressed by inflight/key guards
    b.runner.store.append(w.id, 'output', { text: 'PASS: third turn without turn_started' });
    await Promise.all([
      b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: '200', outcome: { kind: 'completed' } }),
      b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: '200', outcome: { kind: 'completed' } }),
      b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: '201', outcome: { kind: 'completed' } }),
      b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: null, outcome: { kind: 'completed' } }),
    ]);
    await until(() => doneOf(w.id).length === 3, 8000, 'third turn (missed turn_started) gets its own inline done');
    await b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: '200', outcome: { kind: 'completed' } });
    await settle(150);
    assert.equal(
      doneOf(w.id).length,
      3,
      'concurrent and repeated same-turnId turn_ended events log only one [done] for the third turn',
    );

    // A new turn (turn_started bumped epoch) ending with turnId: null still logs once, and a duplicate null-turnId does not
    await b.lifecycle.host.emit('agent.turn_started', { agent });
    await b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: null, outcome: { kind: 'completed' } });
    await until(() => doneOf(w.id).length === 4, 8000, 'fourth turn (null turnId after turn_started) gets its own inline done');
    await b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: null, outcome: { kind: 'completed' } });
    await settle(150);
    assert.equal(doneOf(w.id).length, 4, 'duplicate null-turnId after fourth turn skipped');

    // Archive path (including closeFinishedWorker on turnEnded: true): after a done report marks and auto-archives the worker,
    // late/duplicate turn_ended events do not log another [done]
    b.lifecycle.host.scanLogs(false);
    await b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: null, outcome: { kind: 'completed' } });
    assert.ok((await b.backend.getAgent(w.id)).archivedAt, 'worker auto-archived on turn_ended');
    await b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: null, outcome: { kind: 'completed' } });
    await b.lifecycle.host.emit('agent.turn_ended', { agent, turnId: '201', outcome: { kind: 'completed' } });
    await settle(200);
    assert.equal(doneOf(w.id).length, 4, 'no extra [done] logged after worker archive');
    assert.equal((await b.backend.listAgents({ filter: { includeArchived: true } })).filter((a) => a.labels.digestFor === w.id).length, 0, 'zero digest agents spawned');
  } finally {
    await b.close();
  }
});

test('turn_ended: does not digest a worker that is still running or queued, and aborts inline digest if worker restarts mid-read', async () => {
  const b = await boot({ agy: true });
  const doneOf = (id) => teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(id));
  try {
    const w = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'build thing' }, { initialPrompt: 'PASS: built' }));
    await until(() => doneOf(w.id).length === 1, 8000, 'first inline done');
    const agent = await b.backend.getAgent(w.id);

    // 1. Worker restarts (turn_started), then a stale/sub-step turn_ended fires while the worker is still running
    await b.lifecycle.host.emit('agent.turn_started', { agent });
    const origGetAgent = b.backend.getAgent.bind(b.backend);
    let overrideStatus = 'running';
    b.backend.getAgent = async (id) => {
      const a = await origGetAgent(id);
      if (id === w.id && overrideStatus) return { ...a, status: overrideStatus, ...(overrideStatus === 'initializing' ? { queued: { ahead: 0 } } : {}) };
      return a;
    };

    await b.lifecycle.host.emit('agent.turn_ended', { agent: { ...agent, status: 'running' }, turnId: '301', outcome: { kind: 'completed' } });
    overrideStatus = 'initializing';
    await b.lifecycle.host.emit('agent.turn_ended', { agent: { ...agent, status: 'initializing', queued: { ahead: 0 } }, turnId: '302', outcome: { kind: 'completed' } });
    await settle(150);
    assert.equal(doneOf(w.id).length, 1, 'no [done] logged while target worker is running or queued');

    // 2. When the worker actually goes idle on the next turn_ended, inline digest logs (not poisoned by the skipped turn_ended)
    overrideStatus = null;
    b.backend.getAgent = origGetAgent;
    await b.lifecycle.host.emit('agent.turn_ended', { agent: { ...agent, status: 'idle' }, turnId: '303', outcome: { kind: 'completed' } });
    await until(() => doneOf(w.id).length === 2, 8000, 'inline done on real idle');

    // 2b. Even without a new turn_started (same epoch, null turnId), if a busy turn_ended is skipped, the next real idle still digests
    await b.lifecycle.host.emit('agent.turn_ended', { agent: { ...agent, status: 'running' }, turnId: null, outcome: { kind: 'completed' } });
    await settle(100);
    assert.equal(doneOf(w.id).length, 2, 'busy turn_ended skipped without logging [done]');
    await b.lifecycle.host.emit('agent.turn_ended', { agent: { ...agent, status: 'idle' }, turnId: null, outcome: { kind: 'completed' } });
    await until(() => doneOf(w.id).length === 3, 8000, 'next real idle after busy skip still digests even in same epoch with null turnId');

    // 3. If worker starts a new turn (turn_started) while inline digest is awaiting timeline read, turnEpoch moves and no [done] is written
    const origFetchTl = b.backend.fetchAgentTimeline.bind(b.backend);
    let releaseTl = null;
    b.backend.fetchAgentTimeline = async (id, opts) => {
      if (id === w.id && !releaseTl) {
        await new Promise((r) => { releaseTl = r; });
      }
      return origFetchTl(id, opts);
    };
    await b.lifecycle.host.emit('agent.turn_started', { agent });
    const pending = b.lifecycle.host.emit('agent.turn_ended', { agent: { ...agent, status: 'idle' }, turnId: '304', outcome: { kind: 'completed' } });
    await until(() => releaseTl, 4000, 'inline digest reading timeline');
    await b.lifecycle.host.emit('agent.turn_started', { agent });
    releaseTl();
    b.backend.fetchAgentTimeline = origFetchTl;
    await pending;
    await settle(100);
    assert.equal(doneOf(w.id).length, 3, 'moved turnEpoch aborts stale inline digest');
    assert.equal((await b.backend.listAgents({ filter: { includeArchived: true } })).filter((a) => a.labels.digestFor === w.id).length, 0, 'zero digest agents spawned');
  } finally {
    await b.close();
  }
});


// idea-62 / idea-150: inline digesting persists digested turn ids across server restarts (no duplicate [done] on replayed turn_ended),
// and sweepStaleDigests still archives any orphaned pre-existing digest agents left on the backend.
const lastIdleSeq = (b, id) => String(b.runner.store.read(id).filter((e) => e.type === 'status' && e.status === 'idle').at(-1).seq);
const digestsOf = async (b, workerId, { archived = true } = {}) =>
  (await b.backend.listAgents({ filter: { includeArchived: archived } })).filter((a) => a.labels.digestFor === workerId);

test('idea-150: after a server restart, a replayed turn_ended for an already-digested turn logs no duplicate [done] and spawns zero digest agents', async () => {
  const b = await boot({ agy: true });
  let host2 = null;
  const doneOf = (id) => teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(id));
  try {
    const w = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'build thing' }, { initialPrompt: 'PASS: built' }));
    await until(() => doneOf(w.id).length === 1, 8000, 'first inline done');
    const tid = lastIdleSeq(b, w.id);
    // A fresh plugin closure over the same runner = a restarted VS server (empty in-memory digested map).
    host2 = await createRunnerHookHost(b.backend, { startWatcher: false });
    const agent = await b.backend.getAgent(w.id);
    await host2.emit('agent.turn_ended', { agent, turnId: tid, outcome: { kind: 'completed' } });
    await settle(200);
    assert.equal(doneOf(w.id).length, 1, 'persisted digested-turns.json skips replayed turn_ended after restart');
    assert.equal((await digestsOf(b, w.id)).length, 0, 'zero digest agents spawned');
  } finally {
    host2?.dispose?.();
    await b.close();
  }
});

test('idea-150: after a server restart, a newer turn_ended (different turnId) still gets an inline [done] with zero digest agents', async () => {
  const b = await boot({ agy: true });
  let host2 = null;
  const doneOf = (id) => teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(id));
  try {
    const w = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'build thing' }, { initialPrompt: 'PASS: built' }));
    await until(() => doneOf(w.id).length === 1, 8000, 'first inline done');
    host2 = await createRunnerHookHost(b.backend, { startWatcher: false });
    const agent = await b.backend.getAgent(w.id);
    // The worker ran another turn while the server was down (turn_started was history, only the turn end replays).
    await host2.emit('agent.turn_ended', { agent, turnId: '9999', outcome: { kind: 'completed' } });
    await until(() => doneOf(w.id).length === 2, 8000, 'inline done for newer turn');
    assert.equal((await digestsOf(b, w.id)).length, 0, 'zero digest agents spawned');
  } finally {
    host2?.dispose?.();
    await b.close();
  }
});

test('idea-62: the stale-digest sweep archives an orphaned digest (no waiter left) and writes the UNVERIFIED verdict; a fresh one is kept', async () => {
  const b = await boot({ agy: true });
  let host2 = null;
  try {
    // Seed a worker with no job (so inline digest skips it) and a pre-existing orphaned digest agent on the backend.
    const w = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }, { initialPrompt: 'PASS: swept' }));
    await until(async () => (await b.backend.getAgent(w.id)).status === 'idle', 8000, 'worker idle');
    const d1 = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', profile: 'Pre-check - Flash', digestFor: w.id }, { initialPrompt: 'HOLD: digest' }));
    host2 = await createRunnerHookHost(b.backend, { startWatcher: false });
    assert.deepEqual(await host2.dispose.sweepStaleDigests(Date.now()), [], 'a digest younger than the stale age is kept');
    assert.equal((await b.backend.getAgent(d1.id)).archivedAt, null);
    const swept = await host2.dispose.sweepStaleDigests(Date.now() + 60 * 60_000);
    assert.deepEqual(swept, [d1.id]);
    assert.ok((await b.backend.getAgent(d1.id)).archivedAt, 'orphaned digest archived');
    const done = await until(() => teamLog().find((e) => e.type === 'done' && (e.refs ?? []).includes(w.id) && /^UNVERIFIED \(digest orphaned\)/.test(e.text)), 4000, 'UNVERIFIED verdict');
    assert.match(done.text, /echo:PASS: swept/);
    // A days-old orphan (the live backlog on first deploy) is archived without a late verdict.
    const w2 = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }, { initialPrompt: 'PASS: old' }));
    await until(async () => (await b.backend.getAgent(w2.id)).status === 'idle', 8000, 'worker 2 idle');
    const d2 = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', profile: 'Pre-check - Flash', digestFor: w2.id }, { initialPrompt: 'HOLD: digest' }));
    assert.deepEqual(await host2.dispose.sweepStaleDigests(Date.now() + 3 * 24 * 60 * 60_000), [d2.id]);
    await settle(200);
    assert.ok(!teamLog().some((e) => e.type === 'done' && (e.refs ?? []).includes(w2.id) && /digest orphaned/.test(e.text)), 'no late verdict for a days-old orphan');
  } finally {
    host2?.dispose?.();
    await b.close();
  }
});

test('plugin-log-leak: the hook host routes plugin logs to stderr via a module sink and never sets VS_PLUGIN_LOG', async () => {
  const prev = process.env.VS_PLUGIN_LOG;
  delete process.env.VS_PLUGIN_LOG;
  const b = await boot({ agy: true });
  let host = null;
  try {
    host = await createRunnerHookHost(b.backend, { startWatcher: false });
    assert.equal(process.env.VS_PLUGIN_LOG, undefined, 'process.env untouched');
    const mod = await import('../server/hooks/agent-duties.ts');
    assert.equal(typeof mod.setLogStream, 'function');
  } finally {
    if (prev !== undefined) process.env.VS_PLUGIN_LOG = prev;
    await host?.dispose?.();
    await b.close();
  }
});

test("an idle runner archive releases the dispatch lease without a turn ending", async () => {
  const file = path.join(tmp(), "dispatch-slots.json");
  const b = await boot({ deps: { dispatchSlots: createDispatchSlots({ file }) } });
  try {
    const slots = createDispatchSlots({ file });
    const pool = req().config.provider;
    const id = b.runner.create({ provider: pool, cwd: CWD, meta: { title: "Idle agent" } });
    await until(async () => (await b.backend.fetchAgent(id)).agent.status === "idle");
    await slots.reserve(pool, "worker", { usedPct: 10, hard: 95 }, id);
    b.runner.archive(id);
    await until(() => {
      slots.refresh();
      return slots.state(pool, "worker", true).count === 0;
    }, 6000, "dispatch lease release on idle archive");
  } finally { await b.close(); }
});

test("a clean promptless exit releases the dispatch lease without ending a turn", async () => {
  const b = await bootCtl();
  const slots = createDispatchSlots();
  try {
    const lc = await startRunnerLifecycle({ runner: b.backend, startWatcher: false, deps: { dispatchSlots: slots, usageProviders: [] } });
    b.tap(lc);
    const { provider, model } = req().config;
    const id = b.runner.create({ provider, model, cwd: b.home });
    await until(async () => b.count("agent.created", id) === 1 && (await b.backend.getAgent(id)).status === "idle");
    await slots.reserve(provider, "worker", {}, id);
    assert.equal(slots.state(provider, "worker", false).blocked, "canary-in-flight");

    b.ctl.exit({ code: 0 });
    await until(() => slots.state(provider, "worker", true).count === 0, 6000, "dispatch lease release on clean exit");
    assert.equal(slots.state(provider, "worker", false).blocked, undefined);
    assert.equal(b.count("agent.closed", id), 1);
    assert.equal(b.count("agent.turn_ended", id), 0);
    assert.equal(b.count("agent.archived", id), 0);
    assert.equal(b.count("agent.upstream_exit", id), 0);
  } finally { await b.close(); }
});

for (const { status, exit } of [
  { status: "initializing", exit: { code: 1 } },
  { status: "idle", exit: { code: null, error: "killed" } },
  { status: "idle", exit: { code: null, signal: "SIGKILL" } },
]) {
  test(`a failed promptless exit from ${status} (${exit.signal ?? exit.error ?? exit.code}) releases the lease and records canary failure`, async () => {
    const b = await bootCtl();
    const slots = createDispatchSlots();
    try {
      const lc = await startRunnerLifecycle({ runner: b.backend, startWatcher: false, deps: { dispatchSlots: slots, usageProviders: [] } });
      b.tap(lc);
      const { provider, model } = req().config;
      const id = b.runner.create({ provider, model, cwd: b.home });
      b.runner.store.append(id, "status", { status: status === "initializing" ? "starting" : "idle" });
      await until(async () => b.count("agent.created", id) === 1 && (await b.backend.getAgent(id)).status === status);
      await slots.reserve(provider, "worker", {}, id);
      assert.equal(slots.state(provider, "worker", false).blocked, "canary-in-flight");

      b.ctl.exit(exit);
      await until(() => slots.state(provider, "worker", false).blocked === "canary-failed", 6000, "canary failure on promptless exit");
      assert.equal(slots.state(provider, "worker", true).count, 0);
      assert.deepEqual(b.seen.filter(([hook, agentId]) => hook === "agent.closed" && agentId === id),
        [["agent.closed", id, undefined, true]]);
      assert.equal(b.count("agent.turn_ended", id), 0);
      assert.equal(b.count("agent.upstream_exit", id), 0);
    } finally { await b.close(); }
  });
}

test("an attached spawn hook error refuses creation while a bare backend can create", async () => {
  const b = await bootCtl();
  try {
    const error = new Error("spawn admission unavailable");
    let released = false;
    const opts = { client: b.backend.rc, rootDir: ROOT };
    const attached = new RunnerBackend({
      ...opts,
      hooks: {
        async before(name, { onDispatch }) {
          assert.equal(name, "agent.create");
          onDispatch(async id => { assert.equal(id, undefined); released = true; }, "test-lease");
          throw error;
        },
      },
    });
    const request = req({}, { initialPrompt: undefined });
    await assert.rejects(attached.createAgent(request), err => err === error);
    assert.equal(released, true);
    assert.deepEqual(await b.backend.listAgents(), []);

    const bare = new RunnerBackend({ ...opts, hooks: false });
    const agent = await bare.createAgent(request);
    assert.ok(agent.id);
    assert.equal((await bare.listAgents()).length, 1);
  } finally { await b.close(); }
});

test("Solid867 M1: a runner create that fails after its created record answers 500; a refusal before it stays 4xx", async () => {
  const b = await bootCtl();
  try {
    const { provider, model } = req().config;
    await assert.rejects(b.backend.rc.request("POST", "/agents", { provider: "no-such-provider", cwd: b.home, prompt: "hi" }),
      (err) => err.status === 400 && !err.transport, "a refusal before created is a 4xx");
    assert.equal(b.runner.list().length, 0);
    const realAppend = b.runner._appendInput;
    b.runner._appendInput = () => { throw new Error("disk full appending input"); };
    await assert.rejects(b.backend.rc.request("POST", "/agents", { provider, model, cwd: b.home, prompt: "hi" }),
      (err) => err.status === 500 && /disk full/.test(err.message), "a failure after created is a 5xx");
    b.runner._appendInput = realAppend;
    assert.equal(b.runner.list().length, 1, "the agent's created record was written before the failure");
  } finally { await b.close(); }
});

test('a failed unwedge releases the dispatch lease and records the canary failure', async () => {
  const b = await bootCtl();
  const slots = createDispatchSlots();
  try {
    const lc = await startRunnerLifecycle({ runner: b.backend, startWatcher: false, deps: { dispatchSlots: slots, usageProviders: [] } });
    b.tap(lc);
    const { provider, model } = req().config;
    const id = b.runner.create({ provider, model, cwd: b.home });
    await until(() => b.count('agent.created', id) === 1);
    await slots.reserve(provider, 'worker', {}, id);
    assert.equal(slots.state(provider, 'worker', false).blocked, 'canary-in-flight');

    assert.deepEqual(b.runner.unwedge(id), { action: 'failed', status: 'lost' });
    await until(() => slots.state(provider, 'worker', false).blocked === 'canary-failed');
    assert.equal(slots.state(provider, 'worker', true).count, 0);
    assert.equal(b.count('agent.turn_ended', id), 0);
  } finally { await b.close(); }
});

// W4 exercises the real runner, lifecycle bridge, hook timer and cap store.
for (const mode of ['idle', 'exit', 'setup', 'exit-only']) {
  test(`W4: ${mode} throttle uses two bounded same-agent retries and no cap`, async () => {
    const calls = [];
    const adapter = {
      canPark: true,
      start({ id, model, cwd, emit, onExit, resume }) {
        if (mode !== 'setup') emit('session', { sessionId: 'same-session' });
        return {
          send(text) {
            calls.push({ id, model, cwd, text, resume });
            if (mode !== 'setup') emit('status', { status: 'running' });
            if (mode === 'exit-only') return onExit({ code: 1, upstream: true, error: '429' });
            emit('error', { message: 'HTTP 429 Too Many Requests' });
            if (mode !== 'setup') emit('status', { status: 'idle' });
            if (mode !== 'idle') onExit({ code: 1, upstream: true, error: 'HTTP 429' });
          },
          kill() {},
        };
      },
    };
    const b = await boot({ adapter, deps: { retryBaseMs: 10 } });
    try {
      const events = [];
      b.backend.subscribeEvents(e => events.push(e));
      const a = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }, { initialPrompt: 'original task' }));
      const metrics = () => teamLog().filter(e => e.text.startsWith('fallback=transient') && e.text.includes(a.id)).map(e => e.text);
      await until(() => metrics().some(m => m.includes('result=exhausted')), 5000, 'bounded rate retries');
      assert.equal(calls.length, 3);
      assert.ok(calls.every(c => c.id === a.id && c.model === a.model && c.cwd === a.cwd));
      if (mode.startsWith('exit')) assert.ok(calls.slice(1).every(c => c.resume === 'same-session'));
      if (mode === 'setup') assert.ok(calls.every(c => c.text.includes('original task')));
      assert.deepEqual(metrics().map(m => m.split('result=')[1]), ['retry attempt=2 delayMs=10', 'retry attempt=3 delayMs=20', 'exhausted attempts=3']);
      assert.equal(events.some(e => e.kind === 'upstream_exit'), false);
      assert.equal(events.filter(e => e.outcome?.error?.kind === 'transient-rate-limit').length, 3);
      const { readLiveCapDoc } = await import('../server/provider-failover.mjs');
      assert.equal(readLiveCapDoc().capped[a.provider], undefined);
    } finally { await b.close(); }
  });
}

test('W4: confirmed quota stops an active writer at its checkpoint and records deferred fallback', async () => {
  const { readLiveCapDoc, setProviderCapped } = await import('../server/provider-failover.mjs');
  const b = await boot({ agy: true, deps: { retryBaseMs: 5 } });
  const events = [];
  let capAtBoundary;
  b.backend.subscribeEvents(e => {
    events.push(e);
    if (e.outcome?.error?.quotaExhausted) capAtBoundary = readLiveCapDoc().capped[e.agent.provider];
  });
  try {
    const a = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker' }, { initialPrompt: 'HOLD: edit task' }));
    const checkpoint = path.join(a.cwd, 'checkpoint.txt');
    writeFileSync(checkpoint, 'uncommitted work');
    b.runner.store.append(a.id, 'tool', { phase: 'call', id: 'edit', name: 'Edit', kind: 'edit' });
    const wall = b.runner.store.append(a.id, 'exit', { code: 1, upstream: true, error: '429 usage limit reached. Resets in 2h' });
    const row = await until(() => teamLog().find(e => e.text.startsWith('fallback=quota') && e.text.includes(a.id)));
    assert.match(row.text, /result=deferred .*taskBoundaryFallbackEligible=true/);
    const q = events.find(e => e.kind === 'turn_ended' && e.agentId === a.id).outcome.error.quotaExhausted;
    assert.deepEqual(q, {
      kind: 'confirmed-quota-exhausted', agentId: a.id, provider: a.provider, model: a.model, pool: a.provider, family: a.provider,
      resetAt: wall.ts + 7200000, cwd: a.cwd, checkpointPreserved: true, taskBoundaryFallbackEligible: true,
    });
    assert.deepEqual(events.find(e => e.kind === 'upstream_exit').quotaExhausted, q);
    assert.equal(capAtBoundary.resetsAt, q.resetAt);
    assert.equal(b.starts.length, 1);
    assert.equal((await inputs(b, a.id)).length, 1);
    assert.equal(readFileSync(checkpoint, 'utf8'), 'uncommitted work');
    assert.equal((await b.backend.getAgent(a.id)).archivedAt, null);
  } finally { await b.close(); setProviderCapped(req().config.provider, false); }
});
