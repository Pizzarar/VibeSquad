// @Dra M3b fix5: every server reader of a mock seat's text gets the owner-only stub (H1 census), the server SSE fails closed
// for an unlabelled seat snapshot (M1), a failed seat turn's status record carries no error text (L1) and toAgent (the agent
// payload of roster / agent events, which skip the stream redactor) stays transcript-free (L2).
// Hermetic: own VIBESQUAD_HOME / ROOT under the test temp root, in-process runner on an ephemeral port, fake adapters.
import "./setup/hermetic.mjs";
import './helpers/clean-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { poolIds } from "../server/headroom-spill.mjs";
import { budget } from "./helpers/load-budget.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), '.cache', 'vs-test-tmp');
mkdirSync(tmpRoot, { recursive: true });
const tmpDirs = [];
const runners = [];
test.after(() => {
  for (const r of runners) r.closeRosterWatch?.();
  for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} }
});
const tmp = () => { const d = mkdtempSync(path.join(tmpRoot, 'vs-seat-census-')); tmpDirs.push(d); return d; };
const VS_HOME = tmp();
const ROOT = tmp();
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = ROOT;
const CWD = path.join(tmp(), 'VibeSquad');
mkdirSync(CWD, { recursive: true });
// The seat's cwd sits inside a registered team path on purpose: without the hook guard, teamOf() resolves it to a lane and
// the inline digest writes the seat's reply into that lane's team log.
writeFileSync(
  path.join(VS_HOME, 'teams.json'),
  JSON.stringify({ teams: [{ id: 'vibesquad', name: 'VibeSquad', studioEnabled: true, lanes: [{ id: 'bug-chaser', paths: ['VibeSquad'] }], paths: ['VibeSquad'] }] }),
);

const { Runner } = await import('../runner/runner.mjs');
const { createServer, writeDiscovery } = await import('../runner/server.mjs');
const { RunnerClient } = await import('../server/backend/runner-client.mjs');
const { RunnerBackend, toAgent } = await import('../server/backend/runner-backend.mjs');
const { startRunnerLifecycle: startLifecycle, stopRunnerLifecycle } = await import('../server/backend/runner-lifecycle.mjs');
const { runnerPaseoFacade } = await import('../server/backend/runner-hooks.mjs');
const { SEAT_OWNER_READ, SEAT_REDACTED, redactSeatStreamEvent, seatLabelsKnown, seatOfStreamEvent } = await import('../runner/seat-transcript.mjs');
const { SEAT_LABELS } = await import('../server/mock-seat.mjs');
const { handleRunnerApi } = await import('../server/runner-api.mjs');

const SECRET = 'NEXT-MOCK-SECRET-REPLY';
const until = async (fn, ms = 6000, what = 'condition') => {
  const end = Date.now() + budget(ms);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

// Text-only capable fake (the seat label vs.tools=none needs it). "FAILX:" ends the turn on an error carrying the secret and
// exits with that error (a failed turn whose result string is the next mock).
function adapter() {
  return {
    canPark: true,
    textOnly: true,
    start({ emit, onExit }) {
      return {
        send(text) {
          emit('status', { status: 'running' });
          if (text.startsWith('FAILX:')) {
            emit('error', { message: `${SECRET} failed` });
            emit('status', { status: 'idle' });
            setImmediate(() => onExit({ code: 1, error: `${SECRET} exit` }));
            return;
          }
          emit('output', { text: text.startsWith('PASS:') ? `${text} ${SECRET}` : `${SECRET}:${text}` }); // PASS-led: an inline digest would log it
          emit('turn_done', {});
          emit('status', { status: 'idle' });
        },
        cancel() {}, kill() {},
      };
    },
  };
}

async function boot({ lifecycle = true } = {}) {
  const runner = new Runner({ dir: tmp(), adapters: { claude: adapter() } });
  runners.push(runner);
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = tmp();
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home }), rootDir: ROOT, lanes: () => new Set(['bug-chaser']) });
  if (lifecycle) await startLifecycle({ runner: backend, startWatcher: false, deps: { usageProviders: poolIds().map((id) => ({ id, usedPct: 0 })) } });
  const port = server.address().port;
  const get = async (hdr, route) => { const r = await fetch(`http://127.0.0.1:${port}${route}`, { headers: hdr }); return { status: r.status, text: await r.text() }; };
  return {
    runner, backend, get,
    agentHdr: (id) => ({ 'x-vs-agent-id': id, 'x-vs-agent-token': runner.tokensById.get(id) }),
    async close() { if (lifecycle) await stopRunnerLifecycle(); runner.shutdown(); server.close(); server.closeAllConnections?.(); },
  };
}
const req = (labels, prompt) => ({ config: { provider: 'claude', model: 'claude-haiku-5-5', cwd: CWD, title: 'Mock seat', modeId: 'default' }, initialPrompt: prompt, labels, env: {} });
const teamLogText = () => { const f = path.join(VS_HOME, 'teams', 'vibesquad', 'log.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8') : ''; };
const idleOf = (b, id) => until(async () => (await b.backend.getAgent(id)).status === 'idle', 6000, `${id} idle`);

test('H1 census: RunnerBackend.fetchAgentTimeline (every server reader) stubs a seat; only SEAT_OWNER_READ reads it; hooks write no digest', async () => {
  const b = await boot();
  try {
    const seat = await b.backend.createAgent(req({ ...SEAT_LABELS }, 'PASS: riff')); // verdict-shaped: a digest would write [done]
    const plain = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'j' }, 'PASS: plain'));
    await idleOf(b, seat.id);
    await idleOf(b, plain.id);
    // the backend entry point (vs status/wait snapshot, decisions, studio-scheduler, digestLogRecord, context guard, tester)
    for (const opts of [{}, { direction: 'tail', limit: 50 }, { limit: 1 }, { direction: 'tail', limit: 400 }]) {
      const page = await b.backend.fetchAgentTimeline(seat.id, opts);
      assert.ok(!JSON.stringify(page).includes(SECRET), `stubbed for ${JSON.stringify(opts)}`);
      assert.equal(page.redacted, true);
    }
    assert.ok(!JSON.stringify(await b.backend.getAgentTimeline(seat.id)).includes(SECRET));
    const owner = await b.backend.fetchAgentTimeline(seat.id, { direction: 'tail', limit: 400, seatOwner: SEAT_OWNER_READ });
    assert.ok(JSON.stringify(owner).includes(SECRET), 'the owner capability reads the reply (mock-seat dispatcher)');
    const forged = await b.backend.fetchAgentTimeline(seat.id, JSON.parse(JSON.stringify({ seatOwner: 'vs.seat-owner-read' })));
    assert.ok(!JSON.stringify(forged).includes(SECRET), 'a string (anything that crossed JSON) is not the capability');
    assert.ok(JSON.stringify(await b.backend.fetchAgentTimeline(plain.id)).includes(SECRET), 'null path: a non-seat is unredacted');
    // the hook facade (watch lastMessage, digest lastAssistantText, lastReviewTurn, waitForFinish turnAfter)
    const facade = runnerPaseoFacade(b.backend, {});
    const viaHook = await facade.agents.ref(seat.id).timeline.refetch({ direction: 'tail', limit: 20 });
    assert.ok(!JSON.stringify(viaHook).includes(SECRET) && JSON.stringify(viaHook).includes(SEAT_REDACTED));
    // server runner route: owner full, everyone else stubbed (now through the backend, not only the route check)
    const route = async (caller) => {
      const out = {};
      await handleRunnerApi({ url: `/__vibesquad/runner/agents/${seat.id}/timeline`, method: 'GET', headers: {} }, {}, { readBody: async () => ({}), sendJson: (_r, status, body) => { out.status = status; out.body = body; }, backend: b.backend, caller });
      return out;
    };
    assert.ok(JSON.stringify((await route({ kind: 'owner' })).body).includes(SECRET));
    assert.ok(!JSON.stringify((await route({ kind: 'readonly' })).body).includes(SECRET));
    // hooks: the plain worker gets its [done]; the seat (cwd inside a team path) gets none and no text reaches a team log
    await until(() => teamLogText().includes(plain.id) && /"type":"done"/.test(teamLogText()), 8000, 'plain worker done');
    await settle(400);
    const log = teamLogText();
    assert.ok(!log.split('\n').some((l) => l.includes(seat.id) && (l.includes(SECRET) || l.includes(SEAT_REDACTED))), 'no seat text (nor its stub) in a team log');
    assert.ok(!log.split('\n').some((l) => l.includes('"type":"done"') && l.includes(seat.id)), 'no [done] for a seat');
    assert.equal((await b.backend.getAgent(seat.id)).archivedAt ?? null, null, 'the hooks never close a seat before its dispatcher reads it');
  } finally {
    await b.close();
  }
});

test('H1 hooks: with the backend stub bypassed (every read is the owner read), turn_ended still writes no [done] for a seat', async () => {
  const b = await boot();
  try {
    // Defense in depth: the hook guard alone must keep a verdict-shaped seat reply out of the team log.
    const raw = RunnerBackend.prototype.fetchAgentTimeline;
    b.backend.fetchAgentTimeline = (id, opts = {}) => raw.call(b.backend, id, { ...opts, seatOwner: SEAT_OWNER_READ });
    // job: a seat has none today (isDigestNoise would skip it); the guard must hold without leaning on that.
    const seat = await b.backend.createAgent(req({ ...SEAT_LABELS, job: 'j' }, 'PASS: seat-riff'));
    const plain = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'worker', job: 'j' }, 'PASS: plain2'));
    await idleOf(b, seat.id);
    await idleOf(b, plain.id);
    await until(() => teamLogText().split('\n').some((l) => l.includes(plain.id) && l.includes('"type":"done"')), 8000, 'plain worker done');
    await settle(400);
    const lines = teamLogText().split('\n');
    assert.ok(!lines.some((l) => l.includes(seat.id) && l.includes('"type":"done"')), 'no [done] for a seat');
    assert.ok(!lines.some((l) => l.includes('seat-riff')), 'the seat reply never reaches a team log');
  } finally {
    await b.close();
  }
});

test('H1 census: the runner marks seat timelines for every caller; a backend with a labelled known seat stubs without the flag', async () => {
  const b = await boot({ lifecycle: false });
  try {
    const seat = await b.backend.createAgent(req({ ...SEAT_LABELS }, 'riff'));
    await idleOf(b, seat.id);
    const admin = JSON.parse((await b.get({ authorization: 'Bearer t' }, `/agents/${seat.id}/timeline`)).text);
    assert.equal(admin.seat, true, 'admin read carries seat: true');
    assert.ok(JSON.stringify(admin).includes(SECRET), 'admin (the VS server) still gets raw events');
    // fake runner without the flag (older runner / injected client): the known labelled record decides
    const f = Object.create(RunnerBackend.prototype);
    f.rc = { request: async () => ({ events: admin.events, from: 0, total: admin.events.length }) };
    f.live = { known: new Map() };
    assert.ok(JSON.stringify(await f.fetchAgentTimeline(seat.id)).includes(SECRET), 'precondition: no flag, no record = raw');
    f.live.known.set(seat.id, toAgent(b.runner.status(seat.id)));
    assert.ok(!JSON.stringify(await f.fetchAgentTimeline(seat.id)).includes(SECRET), 'known seat record = stub');
  } finally {
    await b.close();
  }
});

test('L1: a failed seat turn: agent callers read status / roster with no exit or error text; admin keeps it', async () => {
  const b = await boot({ lifecycle: false });
  try {
    const seat = await b.backend.createAgent(req({ ...SEAT_LABELS }, 'FAILX: riff'));
    const watcher = await b.backend.createAgent(req({ lane: 'bug-chaser', role: 'lead' }, 'hi'));
    await until(() => b.runner.status(seat.id)?.exit, 6000, 'seat exit');
    const raw = b.runner.status(seat.id);
    assert.ok(JSON.stringify(raw).includes(SECRET), 'precondition: the exit record holds the failed turn text');
    const hdr = b.agentHdr(watcher.id);
    const one = await b.get(hdr, `/agents/${seat.id}`);
    assert.equal(one.status, 200);
    const rec = JSON.parse(one.text);
    assert.ok(!one.text.includes(SECRET), `status leaked: ${one.text}`);
    assert.equal(rec.exit.code, 1, 'structure kept (exit code)');
    assert.equal(rec.exit.error, SEAT_REDACTED);
    const list = await b.get(hdr, '/agents?full=1');
    assert.ok(!list.text.includes(SECRET), 'roster leaked a seat exit error');
    const tl = await b.get(hdr, `/agents/${seat.id}/timeline`);
    assert.ok(!tl.text.includes(SECRET), 'failed turn error event stubbed on the agent timeline');
    assert.ok((await b.get({ authorization: 'Bearer t' }, `/agents/${seat.id}`)).text.includes(SECRET), 'null path: admin record is whole');
    assert.ok(!JSON.stringify(await b.backend.fetchAgentTimeline(seat.id)).includes(SECRET), 'server readers get the stub for the failed turn too');
    assert.ok(!JSON.stringify(toAgent(raw)).includes(SECRET), 'toAgent drops the exit record');
  } finally {
    await b.close();
  }
});

test('L1 routing: before(agent.create) leaves a seat on its pinned Claude rung (profile=Implement never re-routes it); a non-Claude seat is refused', async () => {
  const b = await boot();
  try {
    const seat = await b.backend.createAgent(req({ ...SEAT_LABELS }, 'riff'));
    await idleOf(b, seat.id);
    const meta = b.runner.status(seat.id);
    assert.equal(meta.provider, 'claude');
    assert.equal(meta.model, 'claude-haiku-5-5', `seat model re-routed: ${meta.model}`);
    const other = { ...req({ ...SEAT_LABELS }, 'riff'), config: { ...req({}, '').config, provider: 'codex', model: 'gpt-6.2-sol' } };
    await assert.rejects(b.backend.createAgent(other), /mock seat must run on claude/);
  } finally {
    await b.close();
  }
});

// ---- M1: server SSE seatOf with an unlabelled ev.agent
function sseClient(backend, caller) {
  const r = Object.assign(new EventEmitter(), { url: '/__vibesquad/runner/events', method: 'GET', headers: {} });
  const res = Object.assign(new EventEmitter(), { chunks: [], writableEnded: false, destroyed: false, writeHead() {}, write(c) { this.chunks.push(c); return true; } });
  handleRunnerApi(r, res, { readBody: async () => ({}), sendJson: () => { throw new Error('json'); }, backend, caller });
  return { sent: () => res.chunks.join('').split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))), text: () => res.chunks.join(''), close: () => r.emit('close') };
}
test('M1: an unlabelled ev.agent falls through to the known record; neither labelled = stubbed (fail closed) for text events', async () => {
  const listeners = new Set();
  const placeholder = (id) => ({ id, title: id, labels: { backend: 'runner' }, status: 'idle', backend: 'runner' }); // snapshotFor fallback
  const known = new Map([
    ['rn-seat', { id: 'rn-seat', labels: { ...SEAT_LABELS, backend: 'runner' } }],
    ['rn-plain', { id: 'rn-plain', labels: { role: 'worker', backend: 'runner' } }],
  ]);
  const backend = { subscribeEvents: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }, live: { known } };
  const c = sseClient(backend, { kind: 'readonly' });
  const fail = (id, tag) => ({ kind: 'turn_ended', agentId: id, agent: placeholder(id), turnId: '1', outcome: { kind: 'failed', error: { message: `${SECRET}-${tag}` } } });
  const evs = [
    fail('rn-seat', 'known-seat'),
    { kind: 'upstream_exit', agentId: 'rn-seat', agent: placeholder('rn-seat'), error: `${SECRET}-up` },
    fail('rn-unknown', 'unknown'),
    { kind: 'upstream_exit', agentId: 'rn-unknown', agent: placeholder('rn-unknown'), error: `${SECRET}-up-unknown` },
    fail('rn-plain', 'PLAINOK'),
    { kind: 'status', agentId: 'rn-unknown', agent: placeholder('rn-unknown'), from: 'running', to: 'idle' },
  ];
  for (const ev of evs) for (const fn of listeners) fn(ev);
  const text = c.text();
  assert.ok(!text.includes(`${SECRET}-known-seat`) && !text.includes(`${SECRET}-up`), 'known seat behind a placeholder agent is stubbed');
  assert.ok(!text.includes(`${SECRET}-unknown`) && !text.includes(`${SECRET}-up-unknown`), 'unknown labels fail closed for turn_ended / upstream_exit');
  assert.ok(text.includes(`${SECRET}-PLAINOK`), 'null path: a known non-seat behind a placeholder keeps its error');
  const status = c.sent().find((e) => e.kind === 'status');
  assert.equal(status.redacted, undefined, 'a non-text event of an unknown agent passes as is');
  c.close();
  // unit edges
  assert.equal(seatLabelsKnown(placeholder('x')), false);
  assert.equal(seatLabelsKnown({ labels: { role: 'worker' } }), true);
  assert.equal(seatLabelsKnown(undefined), false);
  assert.equal(seatOfStreamEvent({ kind: 'turn_ended', agent: { labels: { role: 'worker' } } }, undefined), false, 'labelled non-seat agent decides');
  assert.equal(seatOfStreamEvent({ kind: 'turn_ended', agent: placeholder('x') }, { labels: { role: 'lead' } }), false);
  assert.equal(seatOfStreamEvent({ kind: 'turn_ended' }, undefined), true);
  assert.equal(seatOfStreamEvent({ kind: 'timeline' }, undefined), false);
});

// ---- L2: roster / agent events skip the stream redactor (no agentId), so toAgent itself must stay transcript-free
// lastUsage / tokenUsage: usageFields() numbers only (runner-backend.mjs).
// lastSeq: non-negative safe integer sequence counter only (runner-backend.mjs).
const TO_AGENT_KEYS = new Set(['id', 'provider', 'model', 'cwd', 'title', 'status', 'resumable', 'lost', 'exited', 'labels', 'parentAgentId', 'modeId', 'currentModeId', 'thinkingOptionId', 'availableModes', 'thinkingOptions', 'featureValues', 'queued', 'requiresAttention', 'pendingPermissions', 'contextTokens', 'contextMax', 'inputTokens', 'outputTokens', 'costUsd', 'usage', 'lastUsage', 'tokenUsage', 'compacted', 'lastSeq', 'createdAt', 'updatedAt', 'lastActivityAt', 'lastPromptAt', 'lastProgressAt', 'archivedAt', 'openToolSince', 'openToolName', 'openToolTimeoutMs', 'bgHeld', 'workspaceId', 'backend']);
test('L2: toAgent is a whitelist: a status record full of transcript-shaped fields yields none of them', () => {
  const rec = {
    id: 'rn-seat', provider: 'claude', model: 'm', cwd: '/c', status: 'idle', createdAt: 1, updatedAt: 2, lastSeq: 9,
    meta: { title: 'Mock seat', labels: { ...SEAT_LABELS }, systemPrompt: SECRET, prompt: SECRET, initialPrompt: SECRET, lastText: SECRET, error: SECRET },
    exit: { code: 1, error: SECRET }, error: SECRET, text: SECRET, lastMessage: SECRET, systemPrompt: SECRET, setupText: SECRET, retryText: SECRET,
    pending: [{ text: SECRET }], pendingPermissions: [{ id: 'p', toolName: 'Bash', input: SECRET }], openTool: { since: 1, name: 'x', input: SECRET },
    usage: { contextTokens: 1 },
  };
  const a = toAgent(rec);
  const extra = Object.keys(a).filter((k) => !TO_AGENT_KEYS.has(k));
  assert.deepEqual(extra, [], `toAgent grew keys outside the whitelist: ${extra.join(', ')} (check they carry no transcript text, then add them)`);
  assert.ok(!JSON.stringify(a).includes(SECRET), `toAgent copied transcript text: ${JSON.stringify(a)}`);
  for (const ev of [{ kind: 'agent', agent: a }, { kind: 'roster', agents: [a] }]) {
    assert.equal(redactSeatStreamEvent(ev, () => true), ev, 'agent-less events pass through the stream redactor whole');
    assert.ok(!JSON.stringify(ev).includes(SECRET));
  }
});
