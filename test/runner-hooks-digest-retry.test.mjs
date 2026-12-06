// idea-207 H1/H2/M1: a digest whose turn dies on a transient EOF gets the A4 retry and logs ONE real verdict; UNVERIFIED only once
// retries are exhausted; the digest is archived exactly once, after the retry loop. Drives the REAL runner-hooks facade
// (waitForFinish over a fake runner timeline) and the real plugin hooks, so neither the wait nor the archive is mocked away.
import "./helpers/clean-env.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, appendFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-dr-')); tmpDirs.push(d); return d; };
const VS_HOME = tmp();
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = tmp();
const CWD = path.join(tmp(), 'VibeSquad');
mkdirSync(CWD, { recursive: true });
writeFileSync(
  path.join(VS_HOME, 'teams.json'),
  // idea-524: the hub lane 'vibesquad' hosts the Overlord (a watch owner outside the worker's lane); lanes resolve by label.
  JSON.stringify({ teams: [{ id: 'vibesquad', name: 'VibeSquad', lanes: [{ id: 'vibesquad', hub: true, paths: ['VibeSquad'] }, { id: 'bug-chaser', paths: ['VibeSquad'] }], paths: ['VibeSquad'] }] }),
);

const { createRunnerHookHost } = await import('../server/backend/runner-hooks.mjs');
const { addWatch } = await import('../server/watch-sets.mjs');

const LOG = path.join(VS_HOME, 'teams', 'vibesquad', 'log.jsonl');
const teamLog = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, what) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
};

/**
 * A fake runner backend. Each digest turn plays the next entry of `turns`:
 *  'claude-eof': the claude adapter's result error (error item, then idle)
 *  'acp-eof':    an ACP turn that streamed some text, then the prompt rejected on EOF (runner/adapters/acp.mjs: error, then idle)
 *  'verdict':    the digest runs `vs log done` (a team-log entry) and replies
 * Like the runner, a turn shows `running` a couple of polls after its prompt, the status goes idle BEFORE the lifecycle
 * turn_ended reaches the hooks (the A4 retry is scheduled late), and a send to an archived agent throws "is not running".
 */
function fakeRunner(turns, workerId, { extraAgents = [] } = {}) {
  const agents = new Map();
  const timelines = new Map();
  const archived = [];
  const sends = [];
  let seq = 0;
  let host = null;
  let n = 0;
  const push = (id, item) => {
    const s = ++seq;
    timelines.get(id).push({ item, seqStart: s, seqEnd: s, timestamp: new Date().toISOString() });
  };
  const playTurn = async (id) => {
    const kind = turns[n++] ?? 'verdict';
    await sleep(40); // queued/starting: still idle on the first polls after the prompt (M1 window)
    agents.get(id).status = 'running';
    await sleep(30);
    let outcome = { kind: 'completed' };
    if (kind === 'claude-eof') {
      push(id, { type: 'error', message: 'API Error: unexpected EOF' });
      outcome = { kind: 'failed', error: { message: 'API Error: unexpected EOF' } };
    } else if (kind === 'acp-eof') {
      push(id, { type: 'assistant_message', text: 'Reading the worker report...' });
      push(id, { type: 'error', message: 'stream error: unexpected EOF' });
      outcome = { kind: 'failed', error: { message: 'stream error: unexpected EOF' } };
    } else {
      mkdirSync(path.dirname(LOG), { recursive: true });
      appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), agent: id, lane: 'bug-chaser', type: 'done', text: `PASS: real verdict for ${workerId}`, refs: [workerId] }) + '\n');
      push(id, { type: 'assistant_message', text: 'Logged.' });
    }
    agents.get(id).status = 'idle';
    await sleep(60); // the lifecycle stream trails the status the waiter polls
    await host.emit('agent.turn_ended', { agent: { ...agents.get(id) }, turnId: String(seq), outcome });
  };
  const backend = {
    async getAgent(id) {
      const a = agents.get(id);
      if (!a) throw new Error(`no agent ${id}`);
      return { ...a, labels: { ...a.labels } };
    },
    async fetchAgentTimeline(id, opts = {}) {
      const all = timelines.get(id) ?? [];
      return { entries: Number(opts.limit) > 0 ? all.slice(-Number(opts.limit)) : all.slice() };
    },
    async listAgents() {
      return [...agents.values()].map((a) => ({ ...a }));
    },
    async createAgent({ config, prompt, labels }) {
      const id = `rn-dig-${agents.size}`;
      agents.set(id, { id, title: config.title, cwd: config.cwd, provider: config.provider, modeId: config.modeId, status: 'idle', labels: { ...labels }, archivedAt: null, createdAt: new Date().toISOString() });
      timelines.set(id, []);
      push(id, { type: 'user_message', text: prompt });
      void playTurn(id);
      return { ...agents.get(id) };
    },
    async sendAgentPrompt(id, text) {
      const a = agents.get(id);
      if (!a || a.archivedAt) throw new Error(`agent ${id} is not running`); // runner/runner.mjs send()
      sends.push({ id, text });
      push(id, { type: 'user_message', text });
      if (a.labels?.digestFor) void playTurn(id); // a lead woken by a watch ping plays no digest turn
      return { queued: false };
    },
    async archiveAgent(id) {
      archived.push(id);
      const a = agents.get(id);
      if (a) a.archivedAt = new Date().toISOString();
    },
    async updateAgent() {},
    async cancelAgent() {},
    async deleteHeartbeat() {},
  };
  agents.set(workerId, { id: workerId, title: 'Bug1 · thing', cwd: CWD, provider: 'claude', status: 'idle', labels: { team: 'vibesquad', lane: 'bug-chaser', role: 'worker', job: 'j' }, archivedAt: null });
  timelines.set(workerId, []);
  push(workerId, { type: 'user_message', text: 'build thing' });
  push(workerId, { type: 'assistant_message', text: 'PASS: built thing' });
  for (const a of extraAgents) {
    agents.set(a.id, { ...a, labels: { ...a.labels } });
    timelines.set(a.id, []);
  }
  return {
    backend, agents, archived, sends,
    /** The worker runs another turn that ends with `text` (a later round: a different final). */
    workerTurn: (text) => {
      push(workerId, { type: 'user_message', text: 'fix round' });
      push(workerId, { type: 'assistant_message', text });
    },
    setHost: (h) => (host = h),
    digestIds: () => [...agents.values()].filter((a) => a.labels.digestFor === workerId).map((a) => a.id),
  };
}

async function run(turns, workerId, { cappedProviders = [] } = {}) {
  const f = fakeRunner(turns, workerId);
  // retryBaseMs 1200: the A4 resend goes out well after the waiter's next poll (also the old 1s poll), so a waiter that
  // archives or gives up on the failed turn (H1/H2) is caught instead of being masked by a retry that already finished.
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, deps: { retryBaseMs: 1200, cappedProviders }, pollMs: 20 });
  f.setHost(host);
  try {
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: 't1', outcome: { kind: 'completed' } });
    const [dig] = await until(() => (f.digestIds().length ? f.digestIds() : null), 2000, 'digest spawned');
    const doneEntries = () => teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId));
    // Settled: an entry for the turn is in, and every digest (the primary and any idea-218 alternate) is archived.
    await until(() => doneEntries().length && f.digestIds().every((id) => f.archived.includes(id)), 30000, 'digest(s) settled');
    await sleep(400); // anything late (a second verdict, a fallback, a second archive, a third digest) lands here
    const entries = doneEntries();
    return { ...f, dig, entries };
  } finally {
    host.dispose();
  }
}

test('H1/M1: a Claude digest whose turn 1 dies on EOF gets the A4 retry; one real verdict, no UNVERIFIED, archived once', async () => {
  const r = await run(['claude-eof', 'verdict'], 'rn-w-claude');
  assert.equal(r.digestIds().length, 1, 'one digest');
  assert.equal(r.sends.filter((s) => s.id === r.dig && /transient network error/.test(s.text)).length, 1, 'the retry reached the (unarchived) digest');
  assert.deepEqual(r.entries.map((e) => e.text), ['PASS: real verdict for rn-w-claude'], 'exactly one verdict, the real one');
  assert.deepEqual(r.archived, [r.dig], 'archived exactly once, after the retry');
});

test('H2: an ACP turn that errors then goes idle is a failed turn: retried, then one real verdict', async () => {
  const r = await run(['acp-eof', 'verdict'], 'rn-w-acp');
  assert.equal(r.sends.filter((s) => s.id === r.dig).length, 1, 'one A4 resend');
  assert.deepEqual(r.entries.map((e) => e.text), ['PASS: real verdict for rn-w-acp']);
  assert.deepEqual(r.archived, [r.dig]);
});

test('retries exhausted, no alternate (claude + opencode capped): two resends, then exactly one UNVERIFIED, archived once', async () => {
  const r = await run(['claude-eof', 'acp-eof', 'claude-eof'], 'rn-w-dead', { cappedProviders: ['claude', 'opencode'] });
  assert.equal(r.digestIds().length, 1, 'no alternate: never respawned');
  assert.equal(r.sends.filter((s) => s.id === r.dig).length, 2, 'MAX_RETRIES resends');
  assert.equal(r.entries.length, 1, 'one entry for the turn');
  assert.match(r.entries[0].text, /^UNVERIFIED \(digest failed\): PASS: built thing/);
  assert.deepEqual(r.archived, [r.dig]);
});

const EXHAUST = ['claude-eof', 'acp-eof', 'claude-eof']; // turn 1 + MAX_RETRIES resends, all EOF

test('idea-218: primary EOF through its retries -> respawned ONCE on the failover alternate (Check - Haiku); one real verdict, each archived once', async () => {
  const r = await run([...EXHAUST, 'verdict'], 'rn-w-alt');
  const ids = r.digestIds();
  assert.equal(ids.length, 2, 'primary + one alternate');
  const [primary, alt] = ids.map((id) => r.agents.get(id));
  assert.equal(primary.labels.profile, 'pre-check', 'idea-1707: spawned by role');
  assert.equal(primary.provider, 'antigravity-cli');
  assert.equal(alt.labels.profile, 'pre-check', 'idea-1707: the role + a claude/haiku route override, not the old Check - Haiku name');
  assert.equal(alt.labels['vs.route-override'], 'provider=claude model=claude-haiku-5-5');
  assert.equal(alt.provider, 'claude', 'a different provider');
  assert.equal(alt.labels.digestFor, 'rn-w-alt');
  assert.equal(r.sends.filter((s) => s.id === primary.id).length, 2, 'the primary got its MAX_RETRIES resends first');
  assert.deepEqual(r.entries.map((e) => e.text), ['PASS: real verdict for rn-w-alt'], 'exactly one entry: the alternate verdict, no UNVERIFIED');
  assert.deepEqual(r.archived, [primary.id, alt.id], 'each archived exactly once, the primary before the alternate spawned');
});

test('idea-218: the alternate skips capped providers; claude capped -> Mechanical - DSF (build), never plan-mode Audit - DSF', async () => {
  const r = await run([...EXHAUST, 'verdict'], 'rn-w-skip', { cappedProviders: ['claude'] });
  const ids = r.digestIds();
  assert.equal(ids.length, 2);
  const alt = r.agents.get(ids[1]);
  // L1: the failover chain's opencode pick is Audit - DSF (plan mode: no tool execution, so no `vs log done --digest`).
  assert.equal(alt.labels.profile, 'Mechanical - DSF', 'the executing same-model opencode profile');
  assert.equal(alt.modeId, 'build', 'a mode that can run the vs command');
  assert.equal(alt.provider, 'opencode');
  assert.deepEqual(r.entries.map((e) => e.text), ['PASS: real verdict for rn-w-skip']);
  assert.deepEqual(r.archived, ids);
});

test('idea-218: the alternate also fails through its retries -> no third digest, exactly one UNVERIFIED, both archived once', async () => {
  const r = await run([...EXHAUST, ...EXHAUST], 'rn-w-both');
  const ids = r.digestIds();
  assert.equal(ids.length, 2, 'respawned once, never twice');
  assert.equal(r.sends.filter((s) => s.id === ids[1]).length, 2, 'the alternate gets its own A4 retries');
  assert.equal(r.entries.length, 1, 'one entry for the turn');
  assert.match(r.entries[0].text, /^UNVERIFIED \(digest failed\): PASS: built thing/);
  assert.deepEqual(r.archived, ids, 'each archived exactly once');
});

// idea-524: the lane lead (lead-1) and the Squad Overlord (ovl, hub lane), both live, for the watch-ping cases below.
const LEAD = { id: 'lead-1', title: 'Bug lead', cwd: CWD, provider: 'claude', status: 'idle', labels: { team: 'vibesquad', lane: 'bug-chaser', role: 'lead' }, archivedAt: null };
const OVERLORD = { id: 'ovl', title: 'Overlord', cwd: CWD, provider: 'claude', status: 'idle', labels: { team: 'vibesquad', lane: 'vibesquad', role: 'lead' }, archivedAt: null };

/**
 * idea-524: `owner`'s watch on the worker fires on its final through the REAL watch engine and wake path (the ping is sent to
 * the owner, which marks the final forwarded on delivery); then (optionally after a later turn with a different final) the
 * worker's digest fails through every retry and the alternate, so the UNVERIFIED fallback runs. Returns the worker's [done] entries.
 */
async function watchPingThenFailedDigest(workerId, owner, { laterFinal = '' } = {}) {
  const f = fakeRunner([...EXHAUST, ...EXHAUST], workerId, { extraAgents: [LEAD, OVERLORD] });
  const clock = { t: Date.now() };
  const { id: setId } = addWatch({ owner, team: 'vibesquad', lane: 'bug-chaser', items: [{ kind: 'agent', ref: workerId }] }, { home: VS_HOME, now: clock.t });
  const host = await createRunnerHookHost(f.backend, {
    startWatcher: false,
    deps: { retryBaseMs: 1200, debounceMs: 20, leadWakeCooldownMs: 40, watchSets: { home: VS_HOME, retryMs: 0, now: () => clock.t } },
    pollMs: 20,
  });
  f.setHost(host);
  try {
    const watch = host.dispose.watchSets;
    const ev = (status) => ({ kind: 'status', agentId: workerId, agent: { id: workerId, status, labels: { role: 'worker' } } });
    watch.onRunnerEvent({ kind: 'turn_started', agentId: workerId });
    watch.onRunnerEvent(ev('running'));
    clock.t += 60_000;
    watch.onRunnerEvent(ev('idle'));
    watch.onRunnerEvent({ kind: 'turn_ended', agentId: workerId });
    clock.t += 20 * 60_000;
    await watch.tick();
    const ping = await until(() => f.sends.find((s) => s.id === owner && s.text.includes(`Watch ${setId}`)), 5000, 'watch ping delivered');
    assert.match(ping.text, /PASS: built thing/, 'the ping carried the worker final');
    if (laterFinal) f.workerTurn(laterFinal);
    await host.emit('agent.turn_ended', { agent: await f.backend.getAgent(workerId), turnId: laterFinal ? 't2' : 't1', outcome: { kind: 'completed' } });
    // Both digests (primary + idea-218 alternate) are archived after their failed retries; the fallback ran (or skipped) by then.
    await until(() => f.digestIds().length && f.digestIds().every((id) => f.archived.includes(id)), 30000, 'digest(s) settled');
    await sleep(400); // anything late (a UNVERIFIED fallback) lands here
    return teamLog().filter((e) => e.type === 'done' && (e.refs ?? []).includes(workerId));
  } finally {
    host.dispose();
  }
}

test('idea-524: the lane lead\'s own watch ping already delivered the final -> a failed digest logs no duplicate UNVERIFIED [done]', async () => {
  const entries = await watchPingThenFailedDigest('rn-w-dup', 'lead-1');
  assert.equal(entries.length, 0, 'no duplicate UNVERIFIED [done] for a verdict the lead already received: ' + JSON.stringify(entries));
});

test('idea-524 H1: an Overlord\'s watch ping does not suppress the lane lead\'s UNVERIFIED [done] (recipient-scoped)', async () => {
  const entries = await watchPingThenFailedDigest('rn-w-ovl', 'ovl');
  assert.equal(entries.length, 1, JSON.stringify(entries));
  assert.match(entries[0].text, /^UNVERIFIED \(digest failed\): PASS: built thing/);
});

test('idea-524: a later turn with a different final is not suppressed by the earlier forwarded final', async () => {
  const entries = await watchPingThenFailedDigest('rn-w-later', 'lead-1', { laterFinal: 'FAIL: second round broke' });
  assert.equal(entries.length, 1, JSON.stringify(entries));
  assert.match(entries[0].text, /^UNVERIFIED \(digest failed\): FAIL: second round broke/);
});

test('idea-218 L1: a plan/read-only pick is swapped for an executing worker profile on its provider, or skipped when it has none', async () => {
  const { digestCanExecute, executingDigestProfileOn } = await import('../server/hooks/agent-duties.ts');
  assert.equal(digestCanExecute({ modeId: 'plan' }), false);
  assert.equal(digestCanExecute({ modeId: 'read-only' }), false);
  assert.equal(digestCanExecute({ modeId: 'build' }), true);
  assert.equal(digestCanExecute({ modeId: 'auto' }), true);
  assert.equal(executingDigestProfileOn('opencode', 'deepseek/deepseek-flash', []).name, 'Mechanical - DSF', 'same model preferred over Work Order - DSP');
  const planOnly = [{ name: 'Audit - CX', role: 'worker', provider: 'codex', model: 'gpt-x', modeId: 'read-only' }];
  assert.equal(executingDigestProfileOn('codex', 'gpt-x', planOnly), null, 'a provider with only read-only profiles has no digest substitute');
});

test('M1: a second waitForFinish after a resend does not return on the previous turn (floor past the reported turn)', async () => {
  const f = fakeRunner(['claude-eof', 'verdict'], 'rn-w-floor');
  const { runnerPaseoFacade } = await import('../server/backend/runner-hooks.mjs');
  f.setHost({ emit: async () => {} }); // no hooks: this drives the handle alone
  const facade = runnerPaseoFacade(f.backend, { splitProviderModel: (p, m) => ({ provider: p, model: m }) }, { pollMs: 20 });
  const h = await facade.agents.create({ config: { provider: 'claude' }, title: 't', prompt: 'p', labels: { digestFor: 'rn-w-floor' } });
  const first = await h.waitForFinish(5000);
  assert.equal(first.status, 'error');
  assert.match(first.error, /EOF/);
  await f.backend.sendAgentPrompt(h.id, 'retry');
  const second = await h.waitForFinish(5000);
  assert.equal(second.status, 'idle', 'turn 2 (the verdict turn), not turn 1 again');
  const tail = (await f.backend.fetchAgentTimeline(h.id)).entries.at(-1);
  assert.equal(tail.item.text, 'Logged.', 'returned only after turn 2 produced its reply');
  assert.deepEqual(f.archived, [], 'no autoArchive requested: the handle never archives');
});
