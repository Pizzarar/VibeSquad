// idea-783: the Art Director (duet partner) must stay reachable for its Painter across idle/park cycles.
// Unit: the pair rule (server/art-duet.mjs). Runner: a parked Director is resumed by its Painter's own (agent-caller) send,
// round after round; an archived one is not (a worker may not unarchive a peer it did not spawn), which is why the
// auto-close must never archive a Director whose Painter is live (server/hooks/agent-duties.ts).
import "./setup/hermetic.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner } from '../runner/runner.mjs';
import { createServer, writeDiscovery } from '../runner/server.mjs';
import { RunnerClient } from '../server/backend/runner-client.mjs';
import { RunnerBackend } from '../server/backend/runner-backend.mjs';
import { ART_DUET, isDuetDirector, isLiveDuetMember, liveDuetPainterOf, normalizeDuetJob } from '../server/art-duet.mjs';

const dirs = [];
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-duet-')); dirs.push(d); return d; };

const mk = (id, profile, over = {}, labels = {}) => ({ id, status: 'idle', ...over, labels: { team: 'efi', lane: 'art-pipeline', role: 'worker', profile, job: 'CB4 · paint', ...labels } });

test('pair rule: a Director is held only by a live Painter of the same job and lane; a Painter is never held', () => {
  const dir = mk('d', 'Art Director - Gemini');
  assert.equal(isDuetDirector(dir.labels), true);
  assert.equal(liveDuetPainterOf(dir, [dir, mk('p', 'Art Painter - Opus')]), 'p');
  assert.equal(liveDuetPainterOf(dir, [mk('p', 'Art Painter - Opus', { status: 'running' })]), 'p', 'running counts');
  assert.equal(liveDuetPainterOf(dir, [mk('p', 'Art Painter - Opus', { status: 'initializing' })]), 'p', 'queued counts');
  assert.equal(liveDuetPainterOf(mk('d2', 'Art Director'), [mk('p2', 'Art Painter')]), 'p2', 'P5c role names pair');
  // Not live / not its Painter.
  assert.equal(liveDuetPainterOf(dir, [mk('p', 'Art Painter - Opus', { archivedAt: '2026-11-24T10:00:00Z' })]), null, 'archived');
  for (const status of ['closed', 'error', 'exited', 'archived']) assert.equal(liveDuetPainterOf(dir, [mk('p', 'Art Painter - Opus', { status })]), null, status);
  assert.equal(liveDuetPainterOf(dir, [mk('p', 'Art Painter - Opus', {}, { job: 'other' })]), null, 'other job');
  assert.equal(liveDuetPainterOf(dir, [mk('p', 'Art Painter - Opus', {}, { lane: 'ui-raid' })]), null, 'other lane');
  assert.equal(liveDuetPainterOf(dir, [mk('p', 'Art Painter', {})]), null, 'old names pair with old names only');
  assert.equal(liveDuetPainterOf(dir, [mk('d9', 'Art Director - Gemini')]), null, 'another Director is not a Painter');
  // Never held: the Painter itself, a Director without a job, any other profile.
  assert.equal(isDuetDirector(mk('p', 'Art Painter - Opus').labels), false);
  assert.equal(liveDuetPainterOf(mk('p', 'Art Painter - Opus'), [mk('d', 'Art Director - Gemini')]), null);
  assert.equal(liveDuetPainterOf(mk('d', 'Art Director - Gemini', {}, { job: '' }), [mk('p', 'Art Painter - Opus', {}, { job: '' })]), null, 'no job: no pair key');
  assert.equal(isDuetDirector(mk('i', 'Implement - Sonnet').labels), false);
  assert.equal(isLiveDuetMember(null), false);
  assert.equal(ART_DUET['Art Painter - Opus'], 'Art Director - Gemini', 'the spawn tool pairs from the same table');
});

test('normalizeDuetJob strips trailing continuation suffixes and liveDuetPainterOf holds a Director across (cont. N) respawns', () => {
  assert.equal(normalizeDuetJob('raid aim (cont. 2)'), 'raid aim');
  assert.equal(normalizeDuetJob('raid aim (cont 10)'), 'raid aim');
  assert.equal(normalizeDuetJob('raid aim cont. 3'), 'raid aim');
  assert.equal(normalizeDuetJob('  raid aim (CONT. 4)  '), 'raid aim');
  assert.equal(normalizeDuetJob('raid aim (cont. 2) (cont 3)'), 'raid aim');
  assert.equal(normalizeDuetJob('CB4 · paint'), 'CB4 · paint');
  assert.equal(normalizeDuetJob('recont 2'), 'recont 2');
  assert.equal(normalizeDuetJob('(cont. 2)'), '');
  assert.equal(normalizeDuetJob(''), '');

  const dir = mk('d', 'Art Director - Gemini', {}, { job: 'raid aim' });
  assert.equal(liveDuetPainterOf(dir, [
    mk('p1', 'Art Painter - Opus', { status: 'closed' }, { job: 'raid aim' }),
    mk('p2', 'Art Painter - Opus', { status: 'running' }, { job: 'raid aim (cont. 2)' }),
  ]), 'p2');
  assert.equal(liveDuetPainterOf(mk('d2', 'Art Director', {}, { job: 'raid aim' }), [
    mk('p3', 'Art Painter', { status: 'idle' }, { job: 'raid aim cont 10' }),
  ]), 'p3');
  assert.equal(liveDuetPainterOf(dir, [
    mk('p2', 'Art Painter - Opus', { status: 'exited' }, { job: 'raid aim (cont. 2)' }),
  ]), null);
  assert.equal(liveDuetPainterOf(mk('d3', 'Art Director', {}, { job: '(cont. 2)' }), [
    mk('p4', 'Art Painter', { status: 'running' }, { job: '(cont. 3)' }),
  ]), null, 'empty normalized job never pairs');
});

// A parkable fake provider (as in worker-close-cap-ttl.test.mjs): sessions survive a park, a send echoes.
function parkableAdapter(starts) {
  return {
    canPark: true,
    start({ emit, resume }) {
      starts.push(resume ?? null);
      setImmediate(() => emit('session', { sessionId: resume ?? 'sess-dir' }));
      return {
        send(text) { emit('status', { status: 'running' }); emit('output', { text: `echo:${text}` }); emit('turn_done', {}); emit('status', { status: 'idle' }); },
        cancel() {}, kill() {},
      };
    },
  };
}

test('a parked Director is resumed by its Painter\'s send across park cycles and stays on the roster; an archived one is not', async () => {
  const starts = [];
  const runner = new Runner({ dir: tmp(), adapters: { claude: parkableAdapter(starts) } });
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = tmp();
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), buildPrefix: async () => '' });
  const spawn = (title, profile, labels = {}) => backend.createAgent({
    config: { provider: 'claude', model: 'm', cwd: process.cwd(), title }, initialPrompt: 'start',
    labels: { team: 'efi', lane: 'art-pipeline', role: 'worker', profile, job: 'CB4 · paint', ...labels }, env: {},
  });
  const settle = () => new Promise((r) => setTimeout(r, 20)); // the session event
  try {
    const lead = await spawn('Lead', 'Lead - Opus', { role: 'lead' });
    const painter = await spawn('Painter', 'Art Painter - Opus', { 'vs.parent': lead.id });
    const director = await spawn('Director', 'Art Director - Gemini', { 'vs.parent': lead.id }); // the lead's child, NOT the Painter's
    for (const a of [lead, painter, director]) { await backend.waitForFinish(a.id, 2000); await settle(); }
    const asPainter = { senderId: painter.id, caller: { id: painter.id, token: runner.tokensById.get(painter.id) } };
    const onRoster = async () => (await backend.fetchAgents()).entries.some((e) => (e.agent ?? e).id === director.id);

    for (const round of [1, 2, 3]) {
      runner.park(director.id); // R4 parks an idle agent right after turn_done
      assert.equal(runner.live.has(director.id), false, `round ${round}: parked, no process`);
      const parked = (await backend.fetchAgent(director.id)).agent;
      assert.equal(parked.status, 'idle', `round ${round}: a parked Director reads idle`);
      assert.equal(parked.archivedAt ?? null, null, `round ${round}: and is not archived`);
      assert.equal(await onRoster(), true, `round ${round}: still on the roster (vs who)`);
      await backend.sendAgentPrompt(director.id, `gallery r${round}`, asPainter); // the Painter's own send: resumes in place
      await backend.waitForFinish(director.id, 2000);
      await settle();
      assert.equal((await backend.getAgentTimeline(director.id)).at(-1).item.text, `echo:gallery r${round}`, `round ${round}: delivered`);
    }
    assert.deepEqual(starts.slice(-3), ['sess-dir', 'sess-dir', 'sess-dir'], 'every round resumed the same session');

    // The incident state: the done-report close archived the parked Director. Under H3 (97e4b11a2),
    // direct unarchive stays caller-scoped (403 for its Painter), a manually archived Director is
    // never revived by send, and a same-lane send to an auto-archived (vs.auto-archived=1) Director
    // gates on scoped('input') before performing the server-side unarchive.
    runner.park(director.id);
    await backend.archiveAgent(director.id);
    assert.equal(await onRoster(), false, 'archived: off the roster');
    assert.ok((await backend.fetchAgent(director.id)).agent.archivedAt, 'archivedAt is what status must report (tools.mjs snapshot)');
    assert.equal((await backend.fetchAgent(director.id)).agent.labels['vs.parent'], lead.id);
    await assert.rejects(() => backend.unarchiveAgent(director.id, asPainter), {
      status: 403,
      message: `${painter.id} may not unarchive ${director.id}`,
    });
    await assert.rejects(() => backend.sendAgentPrompt(director.id, 'gallery manual', asPainter), /not running/);
    assert.equal(await onRoster(), false, 'manual archive stays off the roster');
    // With vs.auto-archived=1, direct unarchive is still 403 for the Painter, while its allowed send revives it.
    await backend.updateAgent(director.id, { labels: { 'vs.auto-archived': '1' } });
    await assert.rejects(() => backend.unarchiveAgent(director.id, asPainter), {
      status: 403,
      message: `${painter.id} may not unarchive ${director.id}`,
    });
    await backend.sendAgentPrompt(director.id, 'gallery r4', asPainter);
    await backend.waitForFinish(director.id, 2000);
    await settle();
    assert.equal((await backend.getAgentTimeline(director.id)).at(-1).item.text, 'echo:gallery r4');
    // Its parent lead may unarchive it directly.
    runner.park(director.id);
    await backend.archiveAgent(director.id);
    await backend.unarchiveAgent(director.id, { caller: { id: lead.id, token: runner.tokensById.get(lead.id) } });
    await backend.sendAgentPrompt(director.id, 'lead nudge', { senderId: lead.id, caller: { id: lead.id, token: runner.tokensById.get(lead.id) } });
    await backend.waitForFinish(director.id, 2000);
    assert.equal((await backend.getAgentTimeline(director.id)).at(-1).item.text, 'echo:lead nudge');

    runner.park(director.id);
    await backend.archiveAgent(director.id);
    const outsider = await spawn('Other lead', 'Lead - Opus', { team: 'other', role: 'lead' });
    for (const respawnedAs of ['', 'rn-private-successor']) {
      await backend.updateAgent(director.id, { labels: { respawnedAs } });
      for (const caller of [asPainter.caller, { id: outsider.id, token: runner.tokensById.get(outsider.id) }]) {
        await assert.rejects(() => backend.unarchiveAgent(director.id, { caller }), {
          status: 403, message: `${caller.id} may not unarchive ${director.id}`,
        });
      }
      for (const id of [director.id, 'rn-missing']) {
        await assert.rejects(() => backend.unarchiveAgent(id, { caller: { id: painter.id, token: 'invalid' } }),
          (err) => err.status === 403 && /agent token invalid/.test(err.message) && !err.successorId);
      }
    }
    await assert.rejects(() => backend.unarchiveAgent('rn-missing', asPainter), { status: 404 });
    await assert.rejects(() => backend.unarchiveAgent(director.id, {
      caller: { id: lead.id, token: runner.tokensById.get(lead.id) },
    }), { code: 'WORKER_SUPERSEDED', successorId: 'rn-private-successor' });
  } finally {
    runner.shutdown();
    server.close(); server.closeAllConnections?.();
  }
});
