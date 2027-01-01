// R5: cap TTL (expired caps are ignored and pruned) and archived-worker revival through RunnerBackend.send.
import "./setup/hermetic.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireWorktreeRunLock, WORKTREE_CLEANUP_BUSY } from '../runner/lock.mjs';
import { Runner } from '../runner/runner.mjs';
import { createServer, writeDiscovery } from '../runner/server.mjs';
import { RunnerClient } from '../server/backend/runner-client.mjs';
import { RunnerBackend } from '../server/backend/runner-backend.mjs';
import { isCapExpired, readCappedProviders } from '../server/provider-failover.mjs';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'vs-r5-'));
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();

test('cap TTL: a passed resetsAt is ignored and pruned from the file; a cap with no reset time stays (idea-1073)', () => {
  const dir = tmp();
  const file = path.join(dir, 'capped-providers.json');
  try {
    writeFileSync(file, JSON.stringify({ capped: { claude: { reason: 'old', updatedAt: hoursAgo(6), resetsAt: Date.now() - 1000 }, gemini: { reason: 'fresh', updatedAt: hoursAgo(1), resetsAt: Date.now() + 3600_000 }, opencode: { reason: 'cli cap', updatedAt: hoursAgo(48) } } }), 'utf8');
    const caps = readCappedProviders({ cappedProvidersPath: file, useDiskCaps: true });
    assert.deepEqual(Object.keys(caps).sort(), ['antigravity-cli', 'opencode'], 'the fresh gemini cap (normalized family) and the indefinite cli cap');
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).capped).sort(), ['gemini', 'opencode'], 'expired cap pruned from disk');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cap TTL: a stated reset time decides expiry in both directions; no reset time never expires', () => {
  const now = Date.now();
  assert.equal(isCapExpired({ reason: 'cli cap', updatedAt: hoursAgo(500) }, now), false, 'idea-1073: no reset time = indefinite');
  assert.equal(isCapExpired({ updatedAt: hoursAgo(10), resetsAt: new Date(now + 3600_000).toISOString() }, now), false, 'reset still ahead');
  assert.equal(isCapExpired({ updatedAt: hoursAgo(1), resetsAt: new Date(now - 1000).toISOString() }, now), true, 'reset passed');
  assert.equal(isCapExpired({ reason: 'no timestamp' }, now), false, 'unknown age never expires');
});

test('cap TTL: epoch-seconds resetsAt is read as seconds, a BOM does not hide the file, and pruning keeps a concurrent cap', () => {
  const now = Date.now();
  assert.equal(isCapExpired({ resetsAt: Math.floor(now / 1000) - 60 }, now), true, 'seconds in the past');
  assert.equal(isCapExpired({ resetsAt: Math.floor(now / 1000) + 3600 }, now), false, 'seconds in the future');
  const dir = tmp();
  const file = path.join(dir, 'c.json');
  try {
    writeFileSync(file, '\uFEFF' + JSON.stringify({ capped: { claude: { updatedAt: hoursAgo(8), resetsAt: now - 60_000 }, deepseek: { updatedAt: hoursAgo(1) } } }), 'utf8');
    assert.deepEqual(Object.keys(readCappedProviders({ cappedProvidersPath: file, useDiskCaps: true })), ['deepseek']);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).capped), ['deepseek']);
    assert.deepEqual(readdirSync(dir).filter((f) => f !== 'teams'), ['c.json'], 'no tmp file left behind (teams/ holds the idea-1073 lapse log line)');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('vs cap list never shows an expired cap', () => {
  const dir = tmp();
  const home = path.join(dir, '.vibesquad');
  mkdirSync(home, { recursive: true });
  try {
    writeFileSync(path.join(home, 'capped-providers.json'), JSON.stringify({ capped: { claude: { reason: 'stale cap', updatedAt: hoursAgo(9), resetsAt: Date.now() - 60_000 } } }), 'utf8');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PASEO_(AGENT_|CLI)|VS_)/.test(k)));
    const r = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '..', 'cli', 'vs.mjs'), 'cap', 'list'], {
      encoding: 'utf8', env: { ...env, VIBESQUAD_HOME: home, PASEO_HOME: path.join(dir, '.paseo') },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '(no capped providers)\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A parkable fake provider: sessions survive a park, and a send to a revived agent echoes.
function parkableAdapter() {
  return {
    canPark: true,
    start({ emit, resume }) {
      setImmediate(() => emit('session', { sessionId: resume ?? 'sess-1' }));
      return {
        send(text) { emit('status', { status: 'running' }); emit('output', { text: `echo:${text}` }); emit('turn_done', {}); emit('status', { status: 'idle' }); },
        cancel() {}, kill() {},
      };
    },
  };
}

test('create and revive retry the worktree lock, then a follow-up reaches the auto-archived worker', async () => {
  const runner = new Runner({ dir: tmp(), adapters: { claude: parkableAdapter() } });
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = tmp();
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const client = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client, buildPrefix: async () => '' });
  const busyRoutes = [];
  let release = acquireWorktreeRunLock(runner.store.dir);
  assert.ok(release);
  const request = client.request.bind(client);
  client.request = async (method, route, ...args) => {
    try {
      return await request(method, route, ...args);
    } catch (err) {
      if (err.status === 409 && err.message === WORKTREE_CLEANUP_BUSY) {
        busyRoutes.push(route);
        release();
        release = null;
      }
      throw err;
    }
  };
  try {
    const agent = await backend.createAgent({
      config: { provider: 'claude', model: 'm', cwd: process.cwd(), title: 'W' }, initialPrompt: 'work',
      labels: { team: 'vibesquad', lane: 'bug', role: 'worker' }, env: {},
    });
    await backend.waitForFinish(agent.id, 2000);
    await new Promise((r) => setTimeout(r, 20)); // session event
    runner.park(agent.id); // R4 parks an idle agent right after turn_done; the close path then archives
    await backend.updateAgent(agent.id, { labels: { 'vs.auto-archived': '1' } }); // what the plugin's close path sets
    await backend.archiveAgent(agent.id);
    assert.equal(runner.live.size, 0, 'no live process');
    assert.equal((await backend.fetchAgents()).entries.length, 0, 'archived from the roster');

    release = acquireWorktreeRunLock(runner.store.dir);
    assert.ok(release);
    await backend.sendAgentPrompt(agent.id, 'follow-up');
    assert.deepEqual(busyRoutes, ['/agents', `/agents/${agent.id}/unarchive`]);
    const tl = await backend.getAgentTimeline(agent.id);
    assert.equal(tl.at(-1).item.text, 'echo:follow-up', 'the send was delivered, not dropped');
    assert.equal((await backend.fetchAgents()).entries.length, 1, 'back on the roster');
  } finally {
    release?.();
    runner.shutdown();
    server.close(); server.closeAllConnections?.();
  }
});

test('send revives auto-archived workers, former-leads, leads and brainstorms: unmarked archives and overlords stay archived and fail', async () => {
  const runner = new Runner({ dir: tmp(), adapters: { claude: parkableAdapter() } });
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = tmp();
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), buildPrefix: async () => '' });
  const mk = (role, lane = 'bug') => backend.createAgent({ config: { provider: 'claude', model: 'm', cwd: process.cwd(), title: role }, initialPrompt: 'x', labels: { team: 'vibesquad', lane, role }, env: {} });
  try {
    const overlord = await mk('overlord', 'vibesquad');
    const lead = await mk('lead', 'feat-a');
    const buddy = await mk('brainstorm', 'feat-a');
    const formerLead = await mk('former-lead', 'bug');
    const worker = await mk('worker', 'bug');
    for (const a of [overlord, lead, buddy, formerLead, worker]) { await backend.waitForFinish(a.id, 2000); await new Promise((r) => setTimeout(r, 20)); runner.park(a.id); }
    // Unmarked archives (manual archive of any role) are never revived.
    for (const a of [overlord, lead, buddy, formerLead, worker]) {
      await backend.archiveAgent(a.id);
      await assert.rejects(() => backend.sendAgentPrompt(a.id, 'hi'), /not running/, `unmarked ${a.labels.role} archive is not revived`);
    }
    // Marked overlord is still never revived.
    await backend.updateAgent(overlord.id, { labels: { 'vs.auto-archived': '1' } });
    await assert.rejects(() => backend.sendAgentPrompt(overlord.id, 'hi'), /not running/, 'overlord is never revived even if marked');
    // Marked worker, former-lead, lead and brainstorm all revive on a later message.
    await backend.updateAgent(worker.id, { labels: { 'vs.auto-archived': '1' } });
    await backend.sendAgentPrompt(worker.id, 'hi');
    assert.equal((await backend.getAgentTimeline(worker.id)).at(-1).item.text, 'echo:hi');
    await backend.updateAgent(formerLead.id, { labels: { 'vs.auto-archived': '1' } });
    await backend.sendAgentPrompt(formerLead.id, 'handoff-q');
    assert.equal((await backend.getAgentTimeline(formerLead.id)).at(-1).item.text, 'echo:handoff-q');
    assert.equal((await backend.fetchAgent(formerLead.id)).agent.archivedAt, null);
    await backend.updateAgent(lead.id, { labels: { 'vs.auto-archived': '1' } });
    await backend.sendAgentPrompt(lead.id, 'lead-wake');
    assert.equal((await backend.getAgentTimeline(lead.id)).at(-1).item.text, 'echo:lead-wake');
    assert.equal((await backend.fetchAgent(lead.id)).agent.archivedAt, null);
    await backend.updateAgent(buddy.id, { labels: { 'vs.auto-archived': '1' } });
    await backend.sendAgentPrompt(buddy.id, 'buddy-wake');
    assert.equal((await backend.getAgentTimeline(buddy.id)).at(-1).item.text, 'echo:buddy-wake');
    assert.equal((await backend.fetchAgent(buddy.id)).agent.archivedAt, null);
  } finally {
    runner.shutdown();
    server.close(); server.closeAllConnections?.();
  }
});

test('H3: agent-sent revive unarchives auto-archived retired/lead/buddy as server only when send is allowed; direct unarchive stays 403', async () => {
  const runner = new Runner({ dir: tmp(), adapters: { claude: parkableAdapter() } });
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = tmp();
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), buildPrefix: async () => '' });
  const mk = (team, lane, role) => backend.createAgent({ config: { provider: 'claude', model: 'm', cwd: process.cwd(), title: `${team}-${lane}-${role}` }, initialPrompt: 'x', labels: { team, lane, role, ...(role === "worker" ? { profile: "Implement" } : {}) }, env: {} });
  try {
    const sender = await mk('vibesquad', 'feat', 'worker');
    const foreign = await mk('other', 'other', 'lead');
    const formerLead = await mk('vibesquad', 'feat', 'former-lead');
    const lead = await mk('vibesquad', 'feat2', 'lead');
    const buddy = await mk('vibesquad', 'feat2', 'brainstorm');
    for (const a of [sender, foreign, formerLead, lead, buddy]) { await backend.waitForFinish(a.id, 2000); await new Promise((r) => setTimeout(r, 20)); runner.park(a.id); }
    for (const a of [formerLead, lead, buddy]) {
      await backend.updateAgent(a.id, { labels: { 'vs.auto-archived': '1' } });
      await backend.archiveAgent(a.id);
    }
    const senderCaller = { id: sender.id, token: runner.tokensById.get(sender.id) };
    const foreignCaller = { id: foreign.id, token: runner.tokensById.get(foreign.id) };

    // Direct unarchive by the agent caller stays 403 (permissions not widened).
    for (const a of [formerLead, lead, buddy]) {
      await assert.rejects(() => backend.unarchiveAgent(a.id, { caller: senderCaller }), (e) => e.status === 403, `direct unarchive of ${a.labels.role} stays 403`);
    }
    // Foreign-Squad send gets 403 and MUST NOT unarchive the target.
    await assert.rejects(() => backend.sendAgentPrompt(formerLead.id, 'intrude', { caller: foreignCaller }), (e) => e.status === 403);
    assert.ok((await backend.fetchAgent(formerLead.id)).agent.archivedAt, 'foreign 403 must leave former-lead archived');
    await assert.rejects(() => backend.sendAgentPrompt(lead.id, 'intrude', { caller: foreignCaller }), (e) => e.status === 403);
    assert.ok((await backend.fetchAgent(lead.id)).agent.archivedAt, 'foreign 403 must leave lead archived');

    // Allowed same-Squad agent send revives auto-archived former-lead, lead, and brainstorm via server-side unarchive.
    await backend.sendAgentPrompt(formerLead.id, 'from-worker', { caller: senderCaller });
    assert.equal((await backend.fetchAgent(formerLead.id)).agent.archivedAt, null);
    assert.equal((await backend.getAgentTimeline(formerLead.id)).at(-1).item.text, 'echo:from-worker');
    assert.equal(runner.status(formerLead.id).meta.labels['vs.auto-archived'], '');
    await backend.sendAgentPrompt(lead.id, 'wake-lead', { caller: senderCaller });
    assert.equal((await backend.fetchAgent(lead.id)).agent.archivedAt, null);
    await backend.sendAgentPrompt(buddy.id, 'wake-buddy', { caller: senderCaller });
    assert.equal((await backend.fetchAgent(buddy.id)).agent.archivedAt, null);
  } finally {
    runner.shutdown();
    server.close(); server.closeAllConnections?.();
  }
});

test('C: reviving auto-archived leads in one lane reuses resolveLeadWinner and never creates two live leads', async () => {
  const runner = new Runner({ dir: tmp(), adapters: { claude: parkableAdapter() } });
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = tmp();
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), buildPrefix: async () => '' });
  const mk = (title, ord) => backend.createAgent({ config: { provider: 'claude', model: 'm', cwd: process.cwd(), title }, initialPrompt: 'x', labels: { team: 'vibesquad', lane: 'dup', role: 'lead', ord }, env: {} });
  try {
    const oldLead = await mk('Feat1 · old', '1');
    const winLead = await mk('★ Feat2 · new', '2');
    for (const a of [oldLead, winLead]) {
      await backend.waitForFinish(a.id, 2000);
      await new Promise((r) => setTimeout(r, 20));
      runner.park(a.id);
      await backend.updateAgent(a.id, { labels: { 'vs.auto-archived': '1' } });
      await backend.archiveAgent(a.id);
    }
    // Sending concurrently to both auto-archived leads only revives the winner.
    const results = await Promise.allSettled([
      backend.sendAgentPrompt(oldLead.id, 'hi-old'),
      backend.sendAgentPrompt(winLead.id, 'hi-win'),
    ]);
    assert.equal(results[1].status, 'fulfilled');
    if (results[0].status === 'rejected') {
      assert.match(String(results[0].reason?.message), /LEAD_ALREADY_LIVE|winning lead|already the live lead/);
    } else {
      assert.equal(results[0].value?.redirectedTo, winLead.id, 'L4: if winner revived first, owner send redirects to live winner');
    }
    assert.ok((await backend.fetchAgent(oldLead.id)).agent.archivedAt, 'losing lead stays archived');
    assert.equal((await backend.fetchAgent(winLead.id)).agent.archivedAt, null, 'winning lead revived');
    // L4: owner send (no senderId) to an auto-archived old lead while a newer live lead exists delivers once to the live lead.
    const redirected = await backend.sendAgentPrompt(oldLead.id, 'owner-followup', { owner: true });
    assert.equal(redirected?.redirectedTo, winLead.id, 'returns redirectedTo live lead');
    assert.ok((await backend.fetchAgent(oldLead.id)).agent.archivedAt, 'old lead stays archived');
    const winOutputs = (await backend.getAgentTimeline(winLead.id))
      .filter((e) => e.item?.type === 'assistant_message' && e.item?.text === 'echo:owner-followup');
    assert.equal(winOutputs.length, 1, 'owner message delivered exactly once to the live lead');
    const oldOutputs = (await backend.getAgentTimeline(oldLead.id))
      .filter((e) => e.item?.type === 'assistant_message' && e.item?.text === 'echo:owner-followup');
    assert.equal(oldOutputs.length, 0, 'old lead never received the redirected message');
    // Non-redirecting send (skipRedirect: true) still refuses with LEAD_ALREADY_LIVE.
    await assert.rejects(() => backend.sendAgentPrompt(oldLead.id, 'again', { skipRedirect: true }), (e) => e.code === 'LEAD_ALREADY_LIVE');
    assert.ok((await backend.fetchAgent(oldLead.id)).agent.archivedAt);
  } finally {
    runner.shutdown();
    server.close(); server.closeAllConnections?.();
  }
});

test('idea-3683 item 2: owner send redirects LEAD_REVIVE_LOSER to winnerId (reviving winner, keeping loser archived)', async () => {
  const runner = new Runner({ dir: tmp(), adapters: { claude: parkableAdapter() } });
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = tmp();
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), buildPrefix: async () => '' });
  const mk = (title, ord) => backend.createAgent({ config: { provider: 'claude', model: 'm', cwd: process.cwd(), title }, initialPrompt: 'x', labels: { team: 'vibesquad', lane: 'loser-redir', role: 'lead', ord }, env: {} });
  try {
    const oldLead = await mk('Feat1 · old', '1');
    const winLead = await mk('★ Feat2 · new', '2');
    for (const a of [oldLead, winLead]) {
      await backend.waitForFinish(a.id, 2000);
      await new Promise((r) => setTimeout(r, 20));
      runner.park(a.id);
      await backend.updateAgent(a.id, { labels: { 'vs.auto-archived': '1' } });
      await backend.archiveAgent(a.id);
    }
    // Non-redirecting send directly to the losing auto-archived lead refuses with LEAD_REVIVE_LOSER.
    await assert.rejects(
      () => backend.sendAgentPrompt(oldLead.id, 'no-redir', { skipRedirect: true }),
      (e) => e.code === 'LEAD_REVIVE_LOSER' && e.winnerId === winLead.id,
    );
    assert.ok((await backend.fetchAgent(oldLead.id)).agent.archivedAt, 'loser stays archived');
    assert.ok((await backend.fetchAgent(winLead.id)).agent.archivedAt, 'winner still archived after refused skipRedirect');

    // Owner send directly to the losing auto-archived lead redirects LEAD_REVIVE_LOSER -> winLead, reviving winLead.
    const redirected = await backend.sendAgentPrompt(oldLead.id, 'owner-to-loser', { owner: true });
    assert.equal(redirected?.redirectedTo, winLead.id, 'owner send redirects LEAD_REVIVE_LOSER to winnerId');
    assert.ok((await backend.fetchAgent(oldLead.id)).agent.archivedAt, 'old lead stays archived');
    assert.equal((await backend.fetchAgent(winLead.id)).agent.archivedAt, null, 'winning lead revived');
    const winOutputs = (await backend.getAgentTimeline(winLead.id))
      .filter((e) => e.item?.type === 'assistant_message' && e.item?.text === 'echo:owner-to-loser');
    assert.equal(winOutputs.length, 1, 'owner message delivered once to winner');
  } finally {
    runner.shutdown();
    server.close(); server.closeAllConnections?.();
  }
});

test('idea-3682 item 5: concurrent Buddy revives serialize so two archived Buddies in one lane never both come back', async () => {
  const runner = new Runner({ dir: tmp(), adapters: { claude: parkableAdapter() } });
  const server = createServer(runner, { token: 't' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = tmp();
  writeDiscovery(home, { port: server.address().port, token: 't' });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), buildPrefix: async () => '' });
  const mk = (title, ord) => backend.createAgent({ config: { provider: 'claude', model: 'm', cwd: process.cwd(), title }, initialPrompt: 'x', labels: { team: 'vibesquad', lane: 'buddy-dup', role: 'brainstorm', ord }, env: {} });
  try {
    const oldBuddy = await mk('Buddy · old', '1');
    const winBuddy = await mk('Buddy · new', '2');
    for (const a of [oldBuddy, winBuddy]) {
      await backend.waitForFinish(a.id, 2000);
      await new Promise((r) => setTimeout(r, 20));
      runner.park(a.id);
      await backend.updateAgent(a.id, { labels: { 'vs.auto-archived': '1' } });
      await backend.archiveAgent(a.id);
    }
    // Concurrent non-redirecting sends: exactly one Buddy revives, the loser refuses with BUDDY_REVIVE_LOSER or BUDDY_ALREADY_LIVE.
    const results = await Promise.allSettled([
      backend.sendAgentPrompt(oldBuddy.id, 'wake-old', { skipRedirect: true }),
      backend.sendAgentPrompt(winBuddy.id, 'wake-win', { skipRedirect: true }),
    ]);
    assert.equal(results[1].status, 'fulfilled', 'winning Buddy revives');
    assert.equal(results[0].status, 'rejected', 'losing Buddy must NOT revive');
    assert.match(String(results[0].reason?.code ?? ''), /^BUDDY_(?:ALREADY_LIVE|REVIVE_LOSER)$/);
    assert.equal(results[0].reason?.winnerId, winBuddy.id);
    assert.ok((await backend.fetchAgent(oldBuddy.id)).agent.archivedAt, 'losing Buddy stays archived');
    assert.equal((await backend.fetchAgent(winBuddy.id)).agent.archivedAt, null, 'winning Buddy is live');

    // Owner send to the losing archived Buddy redirects to the live winner.
    const redirected = await backend.sendAgentPrompt(oldBuddy.id, 'owner-to-old-buddy', { owner: true });
    assert.equal(redirected?.redirectedTo, winBuddy.id);
    assert.ok((await backend.fetchAgent(oldBuddy.id)).agent.archivedAt, 'losing Buddy remains archived');
    const winOutputs = (await backend.getAgentTimeline(winBuddy.id))
      .filter((e) => e.item?.type === 'assistant_message' && e.item?.text === 'echo:owner-to-old-buddy');
    assert.equal(winOutputs.length, 1);
  } finally {
    runner.shutdown();
    server.close(); server.closeAllConnections?.();
  }
});

test('cap TTL: numeric-string resetsAt is read as seconds or ms', () => {
  const now = Date.now();
  const sec = (d) => String(Math.floor(now / 1000) + d);
  assert.equal(isCapExpired({ resetsAt: sec(-60) }, now), true, 'seconds string, past');
  assert.equal(isCapExpired({ resetsAt: sec(3600) }, now), false, 'seconds string, future');
  assert.equal(isCapExpired({ resetsAt: String(now - 60_000) }, now), true, 'ms string, past');
  assert.equal(isCapExpired({ resetsAt: String(now + 3600_000) }, now), false, 'ms string, future');
});
