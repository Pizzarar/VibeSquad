import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { computeKillSet, forceRestartRunner, listProcesses, ownScript, unstick } from '../server/unstick.mjs';
import { restartRunnerNow } from '../server/runner-supervisor.mjs';

const P = (pid, ppid, cmd, name = 'node.exe') => ({ pid, ppid, name, cmd, startedMs: 1 });
const procs = [
  P(1, 0, 'explorer', 'explorer.exe'),
  P(10, 1, 'cmd', 'cmd.exe'),
  P(100, 10, 'node server/serve.mjs'),        // serving VS server
  P(101, 100, 'node child-of-server'),
  P(200, 1, String.raw`node C:\x\runner\server.mjs --home x`), // runner
  P(201, 200, 'node codex-agent'),            // agent tree
  P(202, 201, 'node agent-grandchild'),
  P(300, 1, String.raw`node C:\x\server\mcp\vs-mcp.mjs`),
  P(400, 1, 'node @playwright/mcp'),
  P(500, 1, 'node -e setInterval(()=>{},1e9)'), // stray
  P(501, 1, 'chrome', 'chrome.exe'),
];

test('kill set spares server, ancestors, runner, agent trees, MCP; kills the stray only', () => {
  const { kill, spared } = computeKillSet(procs, { selfPid: 100, roots: [200] });
  assert.deepEqual(kill.map((p) => p.pid), [500]);
  for (const pid of [100, 101, 10, 200, 201, 202, 300, 400]) assert.ok(spared.some((s) => s.pid === pid), `spared ${pid}`);
});

test('ledger roots spare their trees even without a recognisable cmdline', () => {
  const { kill } = computeKillSet([...procs, P(600, 1, 'node odd-agent'), P(601, 600, 'node odd-kid')], { selfPid: 100, roots: [200, 600] });
  assert.deepEqual(kill.map((p) => p.pid), [500]);
});

function setup(healthy) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vs-unstick-'));
  const killed = [];
  const calls = { restart: 0 };
  let up = healthy;
  const opts = {
    home, selfPid: 100, list: () => procs, killPid: (pid) => killed.push(pid),
    runnerHealthy: () => up, restartRunner: () => { calls.restart++; up = true; return true; },
    now: () => new Date('2026-11-06T12:00:00Z'),
  };
  return { home, killed, calls, opts };
}

test('snapshot is written, a request without a pick closes nothing, healthy runner is not restarted', async () => {
  const { home, killed, calls, opts } = setup(true);
  try {
    const r = await unstick(opts);
    assert.deepEqual(killed, []);
    assert.deepEqual(r.killed, []);
    assert.deepEqual(r.found.others.map((p) => p.pid), [500]);
    assert.equal(calls.restart, 0);
    assert.ok(existsSync(r.snapshot));
    const snap = JSON.parse(readFileSync(r.snapshot, 'utf8'));
    assert.ok(snap.node.length >= 7 && snap.node.every((n) => 'pid' in n && 'ppid' in n && 'cmd' in n && 'startedMs' in n));
    assert.equal(snap.runnerHealthy, true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('unhealthy runner restarts on the first press, with nothing closed', async () => {
  const { home, killed, calls, opts } = setup(false);
  try {
    const r = await unstick(opts);
    assert.equal(calls.restart, 1);
    assert.deepEqual(killed, []);
    assert.equal(r.runner.restarted, true);
    assert.equal(r.runner.healthy, true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

function hung(confirmRestart, { lockPid = 200, discPid = 200, onKill } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vs-unstick-'));
  const rHome = path.join(home, 'runner');
  mkdirSync(rHome, { recursive: true });
  writeFileSync(path.join(rHome, 'runner.json'), JSON.stringify({ port: 1, pid: discPid }));
  writeFileSync(path.join(rHome, 'token'), 't');
  writeFileSync(path.join(rHome, 'runner.lock'), JSON.stringify({ pid: lockPid }));
  const killed = [];
  let restarts = 0;
  const forceArgs = [];
  const run = () => unstick({
    home, selfPid: 100, list: () => procs, killPid: (pid) => { killed.push(pid); onKill?.(pid); }, alive: (pid) => !killed.includes(pid),
    runnerHealthy: () => restarts > 0, restartRunner: (o) => { restarts++; forceArgs.push(o?.force); return true; },
    confirmRestart, healthTimeoutMs: 50,
  });
  return { home, rHome, killed, run, forceArgs, restarts: () => restarts };
}

test('hung runner without confirm is spared and reports needsRestart', async () => {
  const h = hung(false);
  try {
    const r = await h.run();
    assert.deepEqual(h.killed, []);
    assert.equal(r.runner.needsRestart, true);
    assert.equal(r.runner.restarted, false);
    assert.equal(h.restarts(), 0);
    assert.ok(existsSync(path.join(h.rHome, 'runner.lock')));
    assert.ok(existsSync(r.snapshot));
  } finally { rmSync(h.home, { recursive: true, force: true }); }
});

test('hung runner with confirm is killed, lock/discovery cleared, restarted', async () => {
  const h = hung(true);
  try {
    const r = await h.run();
    assert.deepEqual(h.killed, [200], 'the restart yes covers the runner only');
    assert.equal(r.runner.needsRestart, false);
    assert.equal(r.runner.restarted, true);
    assert.equal(r.runner.healthy, true);
    assert.ok(!existsSync(path.join(h.rHome, 'runner.lock')));
    assert.ok(!existsSync(path.join(h.rHome, 'runner.json')));
  } finally { rmSync(h.home, { recursive: true, force: true }); }
});

test('listProcesses throws on spawn error, non-zero exit, empty or unparseable output', () => {
  const ok = { status: 0, stdout: '1|0|5|node.exe|node x' };
  assert.equal(listProcesses({ platform: 'win32', run: () => ok }).length, 1);
  assert.throws(() => listProcesses({ platform: 'win32', run: () => ({ error: new Error('ETIMEDOUT'), status: null, stdout: '1|0|5|node.exe|x' }) }), /ETIMEDOUT/);
  assert.throws(() => listProcesses({ platform: 'win32', run: () => ({ status: 1, stdout: '1|0|5|node.exe|x' }) }), /exited 1/);
  assert.throws(() => listProcesses({ platform: 'win32', run: () => ({ status: 0, stdout: '' }) }), /empty/);
  assert.throws(() => listProcesses({ platform: 'win32', run: () => ({ status: 0, stdout: 'garbage line' }) }), /unparseable/);
  assert.throws(() => listProcesses({ platform: 'linux', run: () => ({ status: 0, stdout: 'oops' }) }), /unparseable/);
});

test('failed process list kills nothing and says so', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vs-unstick-'));
  const killed = [];
  try {
    const r = await unstick({ home, selfPid: 100, list: () => { throw new Error('powershell exited 1'); }, killPid: (p) => killed.push(p), runnerHealthy: () => true });
    assert.equal(r.ok, false);
    assert.match(r.error, /process list failed/);
    assert.deepEqual(killed, []);
    const r2 = await unstick({ home, selfPid: 999, list: () => procs, killPid: (p) => killed.push(p), runnerHealthy: () => true });
    assert.equal(r2.ok, false); // listing without this server = partial
    assert.deepEqual(killed, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ancestors of spared processes are spared (taskkill /T would take the child)', () => {
  const list = [P(1, 0, 'explorer', 'explorer.exe'), P(100, 1, 'node server/serve.mjs'), P(700, 1, 'node wrapper.js'), P(701, 700, 'node agent-child'), P(800, 700, 'node sibling-stray')];
  const { kill, spared } = computeKillSet(list, { selfPid: 100, roots: [701] });
  assert.ok(spared.some((s) => s.pid === 700), 'wrapper spared');
  assert.deepEqual(kill.map((p) => p.pid), [800]);
});

test('confirmed restart is forced, and lock/discovery of a newer runner are kept', async () => {
  const h = hung(true);
  try {
    await h.run();
    assert.deepEqual(h.forceArgs, [true]);
  } finally { rmSync(h.home, { recursive: true, force: true }); }
  const g = hung(true, { lockPid: 4242, discPid: 200 });
  try {
    await g.run();
    assert.ok(existsSync(path.join(g.rHome, 'runner.lock')), 'lock of a different (new) runner kept');
    assert.ok(!existsSync(path.join(g.rHome, 'runner.json')), 'discovery still named the killed pid');
  } finally { rmSync(g.home, { recursive: true, force: true }); }
});

test('runner that does not die is not cleaned up or restarted', async () => {
  const h = hung(true);
  try {
    const r = await unstick({ home: h.home, selfPid: 100, list: () => procs, killPid: () => {}, alive: () => true, runnerHealthy: () => false, restartRunner: () => { throw new Error('should not restart'); }, confirmRestart: true, healthTimeoutMs: 50, deadTimeoutMs: 100 });
    assert.equal(r.runner.restarted, false);
    assert.match(r.runner.note, /did not exit/);
    assert.ok(existsSync(path.join(h.rHome, 'runner.lock')));
  } finally { rmSync(h.home, { recursive: true, force: true }); }
});

test('RunnerBackend.startOwned({force}) bypasses the failure cooldown and a doomed in-flight start', async () => {
  const { RunnerBackend } = await import('../server/backend/runner-backend.mjs');
  let calls = 0;
  const rc = { starting: 'doomed', startOwned: () => { calls++; return Promise.resolve(); } };
  const b = new RunnerBackend({ client: rc, buildPrefix: async () => '', hooks: false });
  b.ensureFailedAt = Date.now();
  assert.equal(await b.startOwned(), false); // cooldown
  assert.equal(calls, 0);
  assert.equal(await b.startOwned({ force: true }), true);
  assert.equal(calls, 1);
  assert.equal(rc.starting, null);
  b.ensuring = new Promise(() => {}); // never settles
  assert.equal(await b.startOwned({ force: true }), true);
  assert.equal(calls, 2);
});

// idea-786: 11-24 12:28:46Z the owner's Restart runner cancelled three running workers (rn-980b4f09bcc1 + 2) and hard-killed
// the runner. A restart must never kill busy agents: busy -> armed for idle, nothing cancelled, nothing killed.
const be786 = (agents) => {
  const calls = { cancelled: [], archived: [] };
  return {
    calls,
    backend: {
      listAgents: async () => agents,
      rc: { request: async (method, route) => (route === '/restart-gate' ? { ok: true, gated: method === 'POST' } : {}) }, // idea-870: an idle runner closes its gate
      cancelAgent: async (id) => calls.cancelled.push(id),
      archiveAgent: async (id) => calls.archived.push(id),
    },
  };
};

test('idea-786: forceRestartRunner with a running worker never cancels or restarts; it arms restart-when-idle', async () => {
  const { backend, calls } = be786([
    { id: 'rn-980b4f09bcc1', status: 'running', archivedAt: null },
    { id: 'rn-idle', status: 'idle', archivedAt: null },
    { id: 'rn-archived', status: 'running', archivedAt: '2026-11-07T00:00:00Z' },
  ]);
  let restarted = 0;
  const armed = [];
  const r = await forceRestartRunner({
    backend,
    health: async () => ({ running: 1, held: 0, heldAgents: [] }),
    restartRunner: async () => { restarted++; return true; },
    whenIdle: (be) => { armed.push(be); return true; },
  });
  assert.equal(restarted, 0, 'a busy runner is never killed');
  assert.deepEqual(calls.cancelled, [], 'no turn is cancelled');
  assert.deepEqual(calls.archived, []);
  assert.deepEqual(armed, [backend]);
  assert.equal(r.ok, true);
  assert.equal(r.restarted, false);
  assert.equal(r.deferred, true);
  assert.deepEqual(r.busy, ['rn-980b4f09bcc1']);
  assert.deepEqual(r.cancelled, []);
});

test('idea-786: a running agent /health does not count yet (queued/starting) still blocks the restart', async () => {
  for (const status of ['queued', 'starting', 'initializing', 'working']) {
    const { backend } = be786([{ id: 'rn-q', status, archivedAt: null }]);
    let restarted = 0;
    const r = await forceRestartRunner({ backend, health: async () => ({ running: 0, held: 0, heldAgents: [] }), restartRunner: async () => { restarted++; }, whenIdle: () => true });
    assert.equal(restarted, 0, status);
    assert.equal(r.deferred, true, status);
  }
});

test('idea-786: an idle agent holding background work blocks the restart (held), named in busy', async () => {
  const { backend } = be786([{ id: 'rn-suite', status: 'idle', archivedAt: null }]);
  let restarted = 0;
  const r = await forceRestartRunner({ backend, health: async () => ({ running: 0, held: 1, heldAgents: ['rn-suite'] }), restartRunner: async () => { restarted++; }, whenIdle: () => true });
  assert.equal(restarted, 0);
  assert.equal(r.deferred, true);
  assert.deepEqual(r.busy, ['rn-suite']);
  assert.equal(r.held, 1);
});

test('idea-786: /health open turns block the restart even when the agent list says idle', async () => {
  const { backend } = be786([{ id: 'rn-a', status: 'idle', archivedAt: null }]);
  let restarted = 0;
  const r = await forceRestartRunner({ backend, health: async () => ({ running: 2, held: 0, heldAgents: [] }), restartRunner: async () => { restarted++; }, whenIdle: () => true });
  assert.equal(restarted, 0);
  assert.equal(r.running, 2);
});

test('idea-786: unknown busy count (/health fails, list answers) is busy, never idle', async () => {
  const { backend } = be786([]);
  let restarted = 0;
  const r = await forceRestartRunner({ backend, health: async () => { throw new Error('ECONNRESET'); }, restartRunner: async () => { restarted++; }, whenIdle: () => true });
  assert.equal(restarted, 0);
  assert.equal(r.deferred, true);
  assert.equal(r.unknown, true);
});

test('idea-786: an idle runner restarts now, nothing cancelled', async () => {
  const { backend, calls } = be786([{ id: 'rn-idle', status: 'idle', archivedAt: null }, { id: 'rn-closed', status: 'closed', archivedAt: null }]);
  let restarted = 0;
  const r = await forceRestartRunner({ backend, health: async () => ({ running: 0, held: 0, heldAgents: [] }), restartRunner: async () => { restarted++; return true; }, whenIdle: () => assert.fail('idle runner must not arm') });
  assert.equal(restarted, 1);
  assert.deepEqual(calls.cancelled, []);
  assert.deepEqual(r, { ok: true, cancelled: [], restarted: true });
});

test('forceRestartRunner still restarts when the runner is down (neither /health nor the agent list answers)', async () => {
  let restarted = 0;
  const r = await forceRestartRunner({
    health: async () => { throw new Error('runner down'); },
    listAgents: async () => { throw new Error('runner down'); },
    restartRunner: async () => { restarted++; return true; },
  });
  assert.equal(restarted, 1);
  assert.equal(r.ok, true);
  assert.deepEqual(r.cancelled, []);
});

test('idea-786: the server no longer cancels turns in forceRestartRunner (source guard)', () => {
  const src = readFileSync(new URL('../server/unstick.mjs', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('export async function forceRestartRunner'));
  assert.doesNotMatch(body, /cancelAgent/);
});

test('restart-runner route is owner-only: POST without the local token is 403', async () => {
  const { createVibesquadMiddleware } = await import('../server/vibesquad-api.mjs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vs-restart-route-'));
  const prev = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = path.join(dir, '.vibesquad');
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const mw = createVibesquadMiddleware(repo);
  const server = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end(); }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const noToken = await fetch(`http://127.0.0.1:${port}/__vibesquad/restart-runner`, { method: 'POST' });
    assert.equal(noToken.status, 403);
  } finally {
    await new Promise((r) => server.close(r));
    prev === undefined ? delete process.env.VIBESQUAD_HOME : (process.env.VIBESQUAD_HOME = prev);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unstick({confirmRestart:true}) concurrent with restartRunnerNow: one kill + one startOwned', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vs-unstick-conc-'));
  const rHome = path.join(home, 'runner');
  mkdirSync(rHome, { recursive: true });
  writeFileSync(path.join(rHome, 'runner.json'), JSON.stringify({ port: 1, pid: 200 }));
  writeFileSync(path.join(rHome, 'token'), 't');
  writeFileSync(path.join(rHome, 'runner.lock'), JSON.stringify({ pid: 200 }));
  const kills = [];
  const starts = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const backend = {
    rc: { home: rHome, healthy: async () => false },
    startOwned: async () => { starts.push('start'); await gate; return true; },
  };
  const alive = (pid) => !kills.includes(pid);
  const procs = [P(100, 1, 'node server/serve.mjs'), P(200, 1, String.raw`node C:\x\runner\server.mjs --home x`)];
  try {
    const p1 = restartRunnerNow(backend, { kill: (pid) => kills.push(pid), alive, waitMs: 0 });
    const p2 = unstick({
      home, selfPid: 100, list: () => procs,
      killPid: (pid) => kills.push(pid), alive,
      runnerHealthy: () => false, confirmRestart: true,
      healthTimeoutMs: 50, deadTimeoutMs: 50, backend,
    });
    // Let both reach the single-flight (restartRunnerNow is in-flight on the gate) before releasing the start.
    await new Promise((r) => setTimeout(r, 30));
    release();
    await Promise.all([p1, p2]);
    assert.equal(kills.length, 1, `exactly one kill, got ${JSON.stringify(kills)}`);
    assert.equal(starts.length, 1, `exactly one startOwned, got ${starts.length}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---- hub-unstick-asks: list first, close only what the owner picked ----
const HOME = '/home/u/.vibesquad';
const ROOT = '/home/u/projects/VibeSquad';
const OLD_SERVER = `/usr/bin/node ${HOME}/worktrees/VibeSquad/some-unit/server/serve.mjs`;

test('ownScript: only a full path to our own server or runner is ours; anything uncertain is not', () => {
  const own = (cmd) => ownScript(cmd, { home: HOME, root: ROOT });
  assert.equal(own(OLD_SERVER), 'server');
  assert.equal(own(`node ${HOME}/runtime/server/serve.mjs --port 1`), 'server');
  assert.equal(own(`node ${HOME}/runtime/runner/server.mjs --home x`), 'runner');
  assert.equal(own(`node ${ROOT}/server/serve.mjs`), 'server');
  assert.equal(ownScript(String.raw`"C:\Program Files\nodejs\node.exe" "c:\Users\U\.vibesquad\runtime\server\serve.mjs"`, { home: String.raw`C:\Users\u\.vibesquad`, root: ROOT }), 'server');
  for (const cmd of [
    'node server/serve.mjs', // relative: could be any project's
    'node /home/u/projects/other/server/serve.mjs',
    `node ${HOME}/worktrees/OtherProject/unit/server/serve.mjs`, // another project's worktree in our folder
    '/usr/bin/node /home/u/projects/VibeSquad-fork/server/serve.mjs',
    `node ${HOME}/worktrees/VibeSquad/unit/packages/x/server/serve.mjs`,
    `node ${HOME}/worktrees/VibeSquad/../Other/server/serve.mjs`,
    `node ${ROOT}/scripts/run-tests.mjs`,
    `node /home/u/other/tool.js ${ROOT}/server/serve.mjs`, // only mentions ours
    `node -e x ${ROOT}/server/serve.mjs`,
    `node --require /home/u/other/hook.js ${ROOT}/server/serve.mjs`,
    `python ${ROOT}/server/serve.mjs`,
    'node', '', null,
  ]) assert.equal(own(cmd), null, String(cmd));
});

/** A machine with one VibeSquad leftover (510), two other programs (500, 520) and the usual spared set. `edit` changes the second listing. */
function pickSetup() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vs-unstick-'));
  const at = (pid, cmd, startedMs = 1_000_000) => ({ ...P(pid, 1, cmd), startedMs });
  const state = {
    list: [
      ...procs.filter((p) => p.pid !== 500),
      at(500, '/usr/bin/node /home/u/game/node_modules/.bin/vite --token=hunter2'),
      at(510, `/usr/bin/node ${home}/worktrees/VibeSquad/old-unit/server/serve.mjs`),
      at(520, 'node -e setInterval(()=>{},1e9)'),
    ],
  };
  const closed = [];
  const opts = {
    home, selfPid: 100, list: () => state.list, closePid: (pid) => closed.push(pid), killPid: () => assert.fail('a pick never closes a whole tree'),
    cwdOf: (pid) => (pid === 500 ? '/home/u/game' : null), runnerHealthy: () => true, restartRunner: () => assert.fail('healthy runner'),
  };
  const set = (pid, change) => { state.list = state.list.map((p) => (p.pid === pid ? { ...p, ...change } : p)); };
  return { closed, state, set, run: (extra) => unstick({ ...opts, ...extra }), done: () => rmSync(home, { recursive: true, force: true }) };
}

test('first press lists ours and others with name, folder and pid, closes nothing, and never sends the command line', async () => {
  const m = pickSetup();
  try {
    const r = await m.run();
    assert.deepEqual(m.closed, []);
    assert.deepEqual(r.found.ours.map((p) => [p.pid, p.name]), [[510, 'VibeSquad server']]);
    assert.match(r.found.ours[0].folder, /worktrees\/VibeSquad\/old-unit$/);
    assert.deepEqual(r.found.others.map((p) => [p.pid, p.name, p.folder]), [[500, 'vite', '/home/u/game'], [520, 'Node program', null]]);
    assert.doesNotMatch(JSON.stringify(r), /hunter2/);
  } finally { m.done(); }
});

test('an old-style or malformed request closes nothing', async () => {
  const m = pickSetup();
  try {
    for (const extra of [{ confirmRestart: false }, { confirmRestart: true }, { close: null }, { close: true }, { close: 'all' }, { close: {} }, { close: [] }, { close: [500, '510', null, {}] }, { close: [{ pid: 500 }, { pid: 510, startedMs: 1_000_000 }] }]) {
      const r = await m.run(extra);
      assert.equal(r.ok, true);
      assert.deepEqual(r.killed, [], JSON.stringify(extra));
    }
    assert.deepEqual(m.closed, []);
  } finally { m.done(); }
});

test('only the picked programs close; an unticked one is left and stays on the list', async () => {
  const m = pickSetup();
  try {
    const { found } = await m.run();
    const r = await m.run({ close: found.ours });
    assert.deepEqual(m.closed, [510]);
    assert.deepEqual(r.killed, [{ pid: 510, name: 'VibeSquad server' }]);
    assert.deepEqual(r.found.ours, []);
    assert.deepEqual(r.found.others.map((p) => p.pid), [500, 520]);
    await m.run({ close: [found.others[0], found.others[0]] });
    assert.deepEqual(m.closed, [510, 500], 'a repeated pick closes once');
  } finally { m.done(); }
});

test('a reused pid is left alone: other command, other start time, or a start time that is no longer known', async () => {
  for (const change of [{ cmd: 'node /home/u/work/app.js' }, { startedMs: 1_060_000 }, { startedMs: null }]) {
    const m = pickSetup();
    try {
      const { found } = await m.run();
      m.set(500, change);
      const r = await m.run({ close: [found.others[0]] });
      assert.deepEqual(m.closed, [], JSON.stringify(change));
      assert.deepEqual(r.skipped, [{ pid: 500, why: 'changed' }]);
    } finally { m.done(); }
  }
});

test('the same process still closes when its start time reads a second apart, or is unknown both times', async () => {
  const m = pickSetup();
  try {
    m.set(520, { startedMs: null });
    const { found } = await m.run();
    m.set(500, { startedMs: 1_001_000 });
    await m.run({ close: found.others });
    assert.deepEqual(m.closed, [500, 520]);
  } finally { m.done(); }
});

test('a pick that is gone, or that VibeSquad now uses, is left alone; so is a spared pid sent by hand', async () => {
  const m = pickSetup();
  try {
    const { found } = await m.run();
    m.state.list = m.state.list.filter((p) => p.pid !== 510);
    m.set(500, { ppid: 200 }); // now under the runner
    const r = await m.run({ close: [...found.ours, ...found.others.slice(0, 1), { ...found.others[0], pid: 200 }, { ...found.others[0], pid: 100 }] });
    assert.deepEqual(m.closed, []);
    assert.deepEqual(r.skipped.map((s) => s.pid), [510, 500, 200, 100]);
  } finally { m.done(); }
});

test('the list used to close is made after the slow health check', async () => {
  const m = pickSetup();
  try {
    const { found } = await m.run();
    await m.run({ close: [found.others[0]], runnerHealthy: async () => { m.set(500, { cmd: 'node reused.js' }); return true; } });
    assert.deepEqual(m.closed, []);
  } finally { m.done(); }
});

test('a program that will not close is reported and stays on the list', async () => {
  const m = pickSetup();
  try {
    const { found } = await m.run();
    const r = await m.run({ close: found.others, closePid: (pid) => { throw Object.assign(new Error('x'), { code: pid === 500 ? 'EPERM' : 'ESRCH' }); } });
    assert.deepEqual(r.killed, []);
    assert.deepEqual(r.skipped, [{ pid: 500, why: 'failed' }, { pid: 520, why: 'changed' }]);
    assert.deepEqual(r.found.others.map((p) => p.pid), [500]);
  } finally { m.done(); }
});

test('both unstick paths are owner-only: POST without the local token is 403', async () => {
  const { createVibesquadMiddleware } = await import('../server/vibesquad-api.mjs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vs-unstick-route-'));
  const prev = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = path.join(dir, '.vibesquad');
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const mw = createVibesquadMiddleware(repo);
  const server = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end(); }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    for (const route of ['unstick', 'unstick/ask']) {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/__vibesquad/${route}`, { method: 'POST' });
      assert.equal(r.status, 403, route);
    }
    assert.equal(existsSync(path.join(dir, '.vibesquad', 'logs')), false, 'refused before anything is listed');
  } finally {
    await new Promise((r) => server.close(r));
    prev === undefined ? delete process.env.VIBESQUAD_HOME : (process.env.VIBESQUAD_HOME = prev);
    rmSync(dir, { recursive: true, force: true });
  }
});
