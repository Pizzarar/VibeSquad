// Ideas 228 + 229 (live 11-14: an URGENT restart deferred 3x on rn-83342416653e). The runner's `held` must be the truth a
// restart drains on: (1) stopping a held agent's background work kills each shell's whole tree (taskkill /T /F), not only
// the direct child; (2) before held is reported or used it is checked against reality (a held entry whose shells are all
// dead is dropped at once, not after the next poll); (3) the restart drain guard cross-checks a lead's 'drained restart'
// self-report against the runner's held list instead of taking it as truth.
import "./setup/hermetic.mjs";
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Runner, isCriticalDrainCommand, criticalToolCommand, maskCommandSecrets } from '../runner/runner.mjs';
import { killPidTree } from '../runner/spawn.mjs';
import { createServer as createRunnerServer, writeDiscovery } from '../runner/server.mjs';
import { drainGuard, drainGuardMessage } from '../server/restart-coord.mjs';
import { restartRuntime, parseArgs, criticalGraceDefault, CRITICAL_GRACE_DEFAULT_SEC } from '../scripts/restart-runtime.mjs';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), 'vs-heldtruth-')); dirs.push(d); return d; };
const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await tick(10); } };
const types = (runner, id) => runner.timeline(id).map((e) => e.type);

// Fake agents with fake pids. `work` (cli pid -> shells) is what the probe sees; `alive` is the set of pids the
// liveness check reports; killPid records tree kills.
function harness(opts = {}) {
  const work = new Map();
  const alive = new Set();
  const kills = [];
  const treeKills = [];
  const ems = new Map();
  const exits = new Map();
  let nextPid = 1000;
  const adapter = {
    canPark: true,
    start({ id, emit, onExit }) {
      const pid = nextPid++;
      ems.set(id, emit);
      exits.set(id, onExit);
      return { pid, sends: [], send(t) { this.sends.push(t); emit('status', { status: 'running' }); }, cancel() {}, kill() { kills.push(id); } };
    },
  };
  const bgProbe = async (pid) => work.get(pid) ?? [];
  const runner = new Runner({ dir: tmp(), adapters: { fake: adapter }, parkGraceMs: 0, parkHoldPollMs: 60_000, parkHoldMaxMs: 3_600_000, bgProbe, pidAlive: (pid) => alive.has(pid), killPid: (pid) => { treeKills.push(pid); alive.delete(pid); }, ...opts });
  const create = () => {
    const id = runner.create({ provider: 'fake', cwd: os.tmpdir(), prompt: 'go' });
    ems.get(id)('session', { sessionId: `s-${id}` });
    return id;
  };
  const endTurn = (id) => { const em = ems.get(id); em('turn_done', {}); em('status', { status: 'idle' }); };
  const pidOf = (id) => runner.live.get(id)?.handle.pid;
  const shells = (id, list) => { work.set(pidOf(id), list); for (const s of list) alive.add(s.pid); };
  return { runner, work, alive, kills, treeKills, ems, exits, create, endTurn, pidOf, shells };
}
const GODOT = { pid: 27324, name: 'bash', cmd: "bash tools/run_godot.sh suite --timeout 7000 > /tmp/so_suite.out 2>&1; echo exit=$? >> /tmp/so_suite.out" };
const WAITER = { pid: 24420, name: 'bash', cmd: "until grep -q '^exit=' /tmp/so_suite.out; do sleep 30; done" };

// ---- (1) tree kill -------------------------------------------------------------------------------------------------

test('killPidTree: Windows kills the whole tree with taskkill /pid <pid> /T /F (no shell); POSIX signals the pid', () => {
  const calls = [];
  const spawnImpl = (file, args, o) => { calls.push({ file, args, o }); return { on() {}, unref() {} }; };
  assert.equal(killPidTree(4242, { platform: 'win32', spawnImpl }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'taskkill');
  assert.deepEqual(calls[0].args, ['/pid', '4242', '/T', '/F'], 'tree (/T) + force (/F), not only the direct child');
  assert.equal(calls[0].o.shell, false);
  const sigs = [];
  // posix pins an empty proc table + group so the POSIX path never reads this machine's real process table.
  assert.equal(killPidTree(4243, { platform: 'linux', killImpl: (pid, sig) => sigs.push([pid, sig]), posix: { readTable: () => new Map(), selfPid: 10, selfPgid: 10 } }), true);
  assert.deepEqual(sigs[0], [-4243, 'SIGKILL'], 'POSIX: the process group first');
  assert.equal(killPidTree(0, { platform: 'win32', spawnImpl }), false, 'no pid: nothing to kill');
  assert.equal(killPidTree(-5, { platform: 'win32', spawnImpl }), false);
  assert.equal(calls.length, 1);
});

test('stopBackground: kills each held shell tree from a fresh probe, logs bg-stopped, drops the hold, no bg-wake, then parks', async () => {
  const h = harness();
  const id = h.create();
  h.shells(id, [GODOT, WAITER]);
  h.endTurn(id);
  await until(() => types(h.runner, id).includes('park-held'));
  assert.deepEqual(h.runner.heldIds(), [id]);
  h.work.set(h.pidOf(id), [GODOT, WAITER]);
  const r = await h.runner.stopBackground(id);
  assert.deepEqual(r.stopped.map((w) => w.pid), [27324, 24420]);
  assert.deepEqual(h.treeKills, [27324, 24420], 'every shell is tree-killed (killPidTree: taskkill /T /F)');
  const ev = h.runner.timeline(id).find((e) => e.type === 'bg-stopped');
  assert.deepEqual(ev.work.map((w) => w.pid), [27324, 24420]);
  assert.deepEqual(h.runner.heldIds(), [], 'not held any more');
  h.work.delete(h.pidOf(id)); // the trees are gone
  await until(() => h.kills.length === 1);
  assert.equal(h.runner.status(id).status, 'parked');
  assert.ok(!types(h.runner, id).includes('bg-wake'), 'stopped on purpose: no "your work finished" wake');
  h.runner.shutdown();
});

test('stopBackground: mid-turn kills nothing, an unknown agent; nothing to stop is a clean no-op', async () => {
  const h = harness();
  const id = h.create(); // mid-turn
  assert.deepEqual((await h.runner.stopBackground(id)).stopped, [], 'idea-315: mid-turn is allowed but kills nothing');
  await assert.rejects(h.runner.stopBackground('rn-nope'), (e) => e.status === 404);
  h.endTurn(id);
  await until(() => h.kills.length === 1); // no work: parked
  await assert.rejects(h.runner.stopBackground(id), (e) => e.status === 409, 'parked: no live tree');
  const h2 = harness();
  const id2 = h2.create();
  h2.shells(id2, [GODOT]);
  h2.endTurn(id2);
  await until(() => types(h2.runner, id2).includes('park-held'));
  h2.work.delete(h2.pidOf(id2)); // gone by the time the stop probes
  assert.deepEqual((await h2.runner.stopBackground(id2)).stopped, []);
  assert.deepEqual(h2.treeKills, [], 'only pids the fresh probe saw under the agent are ever killed');
  h.runner.shutdown(); h2.runner.shutdown();
});

test('stopBackground (idea-231): a turn that starts while the probe runs -> nothing is killed, the new turn\'s work is not wiped', async () => {
  const h = harness();
  const id = h.create();
  h.shells(id, [GODOT]);
  h.endTurn(id);
  await until(() => types(h.runner, id).includes('park-held'));
  const NEW_SHELL = { pid: 31337, name: 'bash', cmd: 'npm test' }; // the new turn's own shell, seen by the stop's probe
  let release;
  const gate = new Promise((r) => { release = r; });
  let probing = false;
  h.runner.bgProbe = async () => { probing = true; await gate; return [GODOT, NEW_SHELL]; };
  const stop = h.runner.stopBackground(id);
  await until(() => probing);
  h.runner.send(id, 'next task'); // a new turn starts mid-probe
  const entry = h.runner.live.get(id);
  entry.work = [NEW_SHELL]; // what the new turn holds
  release();
  await assert.rejects(stop, (e) => e.status === 409 && /started a turn/.test(e.message));
  assert.deepEqual(h.treeKills, [], 'no shell in the snapshot is killed: it may be the new turn\'s');
  assert.deepEqual(entry.work, [NEW_SHELL], 'the new turn\'s work is not wiped');
  assert.ok(!types(h.runner, id).includes('bg-stopped'));
  assert.equal(h.runner.status(id).status, 'running');
  h.runner.shutdown();
});

// ---- (2) held checks reality ---------------------------------------------------------------------------------------

test('a held entry whose shells are all dead is dropped when held is read (no waiting for the next poll), then the idea-112 wake runs', async () => {
  const h = harness(); // poll 60 s: without the reality check the stale hold would stand a full minute
  const id = h.create();
  h.shells(id, [GODOT]);
  h.endTurn(id);
  await until(() => types(h.runner, id).includes('park-held'));
  assert.deepEqual(h.runner.heldIds(), [id], 'pid alive: held');
  h.alive.delete(GODOT.pid); // the tree died (killed by a lead, or it finished)
  h.work.delete(h.pidOf(id));
  assert.deepEqual(h.runner.heldIds(), [], 'dead pid: dropped at once');
  const dead = h.runner.timeline(id).find((e) => e.type === 'park-held-dead');
  assert.deepEqual(dead.pids, [GODOT.pid]);
  await until(() => types(h.runner, id).includes('bg-wake')); // idea-112 kept: the agent still reads its finished work
  await until(() => h.runner.status(id).status === 'running');
  h.runner.shutdown();
});

test('held follows the LATEST probe: one shell died, another is still alive -> still held; no pid known -> kept (fail safe)', async () => {
  const h = harness({ parkHoldPollMs: 20 });
  const id = h.create();
  h.shells(id, [GODOT, WAITER]);
  h.endTurn(id);
  await until(() => types(h.runner, id).includes('park-held'));
  h.alive.delete(GODOT.pid);
  h.work.set(h.pidOf(id), [WAITER]); // the 11-14 shape: Godot gone, the until-loop waiter still alive
  await tick(80); // a poll or two
  assert.deepEqual(h.runner.heldIds(), [id], 'the waiter is real background work');
  h.alive.delete(WAITER.pid); // dead but the poll has not seen it yet
  assert.deepEqual(h.runner.heldIds(), [], 'all known shells dead');
  h.runner.shutdown();
  const r = new Runner({ dir: tmp(), adapters: {}, bgProbe: null, pidAlive: () => false });
  r.live.set('rn-held', { inflight: 0, quiet: false, heldSince: Date.now() }); // no pids recorded
  assert.deepEqual(r.heldIds(), ['rn-held']);
  r.live.delete('rn-held');
  r.shutdown();
});

test('/health reports held agents with their live shells (heldWork) after the reality check; POST stop-background is scoped', async () => {
  const h = harness();
  const id = h.create();
  h.shells(id, [WAITER]);
  h.endTurn(id);
  await until(() => types(h.runner, id).includes('park-held'));
  const srv = createRunnerServer(h.runner, { token: 't0k', hash: 'h' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const call = (method, route) => fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { authorization: 'Bearer t0k' } }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    let hb = (await call('GET', '/health')).body;
    assert.deepEqual([hb.held, hb.heldAgents], [1, [id]]);
    assert.deepEqual(hb.heldWork[id].map((w) => w.pid), [WAITER.pid]);
    assert.match(hb.heldWork[id][0].cmd, /until grep/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/agents/${id}/stop-background`, { method: 'POST' })).status, 401);
    assert.equal((await call('POST', '/agents/rn-nope/stop-background')).status, 404);
    const r = await call('POST', `/agents/${id}/stop-background`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.stopped.map((w) => w.pid), [WAITER.pid]);
    assert.deepEqual(h.treeKills, [WAITER.pid]);
    h.work.delete(h.pidOf(id));
    hb = (await call('GET', '/health')).body;
    assert.deepEqual([hb.held, hb.heldAgents, hb.heldWork], [0, [], {}]);
  } finally { await new Promise((r) => srv.close(r)); h.runner.shutdown(); }
});

test('idea-475: /health heldWork dates each shell (createdMs) and shows its command without Claude\'s Bash wrapper (shellCmdTail)', async () => {
  const h = harness();
  const id = h.create();
  const createdMs = Date.now() - 14 * 60_000;
  const wrapped = { pid: 31001, name: 'bash', createdMs, cmd: `/usr/bin/bash -c -l "source /c/Users/x/.claude/shell-snapshots/snap.sh && eval 'npm test > logs/p5.log 2>&1; echo rc=$? >> logs/p5.log' < /dev/null && pwd -P >| /c/Users/x/AppData/Local/Temp/claude-ccc6-cwd"` };
  const undated = { pid: 31002, name: 'bash', cmd: `echo ${'w '.repeat(120)}done` };
  h.shells(id, [wrapped, undated]);
  h.endTurn(id);
  await until(() => types(h.runner, id).includes('park-held'));
  const srv = createRunnerServer(h.runner, { token: 't0k', hash: 'h' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const hb = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: 'Bearer t0k' } }).then((r) => r.json());
    const [a, b] = hb.heldWork[id];
    assert.equal(a.pid, 31001);
    assert.equal(a.createdMs, createdMs, 'the probe\'s createdMs reaches /health');
    assert.match(a.cmd, /echo rc=\$\? >> logs\/p5\.log$/, 'the command, not the wrapper tail');
    assert.ok(!/pwd -P|claude-ccc6-cwd/.test(a.cmd), a.cmd);
    assert.ok(a.cmd.length <= 160);
    assert.equal('createdMs' in b, false, 'no createdMs when the probe had none');
    assert.ok(b.cmd.length <= 160 && b.cmd.endsWith('done') && /^w /.test(b.cmd), `tail kept, cut word dropped: ${b.cmd}`);
  } finally { await new Promise((r) => srv.close(r)); h.runner.shutdown(); }
});

// ---- (3) drained is cross-checked against the runner's held list ---------------------------------------------------

function deferredHome() {
  const home = tmp();
  const now = Date.parse('2026-11-14T05:25:00.000Z');
  const iso = (min) => new Date(now - min * 60000).toISOString();
  const L = (leadId, lane, held) => ({ team: 'efi', lane, leadId, leadTitle: null, heldAgents: held, ask: 'x' });
  writeFileSync(path.join(home, `restart-${iso(11).replace(/[:.]/g, '-')}.json`), JSON.stringify({ startedAt: iso(11), finishedAt: iso(2), dryRun: false, ok: false, errors: [],
    deferred: { held: 2, heldAgents: ['rn-83342416653e', 'rn-b'], running: 0, leads: [L('rn-cdc0bf03dfbf', 'ui-shell-hideout', ['rn-83342416653e']), L('rn-lead-ui', 'ui', ['rn-b'])], unresolved: [] } }));
  const drain = (agent, min) => { mkdirSync(path.join(home, 'teams', 'efi'), { recursive: true }); writeFileSync(path.join(home, 'teams', 'efi', 'log.jsonl'), JSON.stringify({ ts: iso(min), agent, lane: 'x', type: 'metric', text: 'restart-feedback: drained restart', refs: [] }) + '\n', { flag: 'a' }); };
  return { home, now, drain };
}

test("drain guard: a lead's 'drained restart' is not accepted while the runner still holds its agents; it names what still holds", () => {
  const { home, now, drain } = deferredHome();
  drain('rn-cdc0bf03dfbf', 1);
  drain('rn-lead-ui', 1);
  const held = { ids: ['rn-83342416653e'], work: { 'rn-83342416653e': [WAITER] } };
  const g = drainGuard(home, { now, held });
  assert.deepEqual(g.pending.map((l) => l.leadId), ['rn-cdc0bf03dfbf'], 'drained but still held: pending');
  assert.deepEqual(g.pending[0].stillHeld, ['rn-83342416653e']);
  assert.equal(g.pending[0].drainedButHeld, true);
  const msg = drainGuardMessage(g, now);
  assert.match(msg, /rn-cdc0bf03dfbf/);
  assert.match(msg, /logged 'drained restart' but the runner still holds rn-83342416653e/);
  assert.match(msg, /pid 24420: until grep/, 'names the live shell so the lead can act on it');
  assert.match(msg, /stop-background/);
  assert.ok(!/rn-lead-ui/.test(msg), 'drained and not held: accepted');
  // a thunk works too, and held lists as a plain id array
  assert.deepEqual(drainGuard(home, { now, held: () => ['rn-83342416653e'] }).pending.map((l) => l.leadId), ['rn-cdc0bf03dfbf']);
});

test('drain guard: a named lead whose agents the runner no longer holds is accepted without a drained log; unknown held keeps the old self-report rule', () => {
  const { home, now } = deferredHome();
  const g = drainGuard(home, { now, held: [] });
  assert.deepEqual(g.pending, [], 'runner holds nothing: nothing to drain');
  assert.deepEqual(g.cleared.map((l) => l.leadId), ['rn-cdc0bf03dfbf', 'rn-lead-ui']);
  assert.deepEqual(drainGuard(home, { now, held: ['rn-b'] }).pending.map((l) => l.leadId), ['rn-lead-ui'], 'only the lead whose agent still holds');
  for (const held of [undefined, null, () => null, () => { throw new Error('runner down'); }]) {
    assert.deepEqual(drainGuard(home, { now, held }).pending.map((l) => l.leadId), ['rn-cdc0bf03dfbf', 'rn-lead-ui'], 'fail closed: self-report rule');
  }
});

test('restart-runtime passes the runner held list to the drain guard (S4: enforced in restart-runtime under lock)', async () => {
  const { home, now, drain } = deferredHome();
  drain('rn-cdc0bf03dfbf', 1);
  drain('rn-lead-ui', 1);
  const runnerHome = path.join(home, 'runner');
  mkdirSync(runnerHome, { recursive: true });
  const runnerPid = 4201;
  writeFileSync(path.join(runnerHome, 'runner.json'), JSON.stringify({ pid: runnerPid, port: 49901, startedAt: now - 1000, lockStartedAt: now - 1000 }));
  writeFileSync(path.join(runnerHome, 'runner.lock'), JSON.stringify({ pid: runnerPid, startedAt: now - 1000 }));
  writeFileSync(path.join(runnerHome, 'token'), 'tok-held');
  const runWithHealth = async (healthBody) => {
    const alive = new Set(healthBody ? [runnerPid] : []);
    let curNow = now;
    return restartRuntime(
      { ...parseArgs(['--no-wait', '--no-resume', '--stop-timeout', '1', '--boot-timeout', '1']), home: runnerHome, port: 49902, configDir: path.join(home, 'cfg'), outDir: home, runtimeDir: path.resolve(import.meta.dirname, '..') },
      {
        now: () => curNow,
        sleep: async (ms) => { curNow += ms; },
        pidAlive: (p) => alive.has(p),
        procInfo: (p) => (alive.has(p) ? { pid: p, ppid: 1, cmd: 'node runner/server.mjs' } : null),
        listenerPid: () => null,
        httpCall: async (url) => {
          if (url.endsWith('/health') && healthBody) return { status: 200, body: { ok: true, pid: runnerPid, running: 0, ...healthBody } };
          if (url.endsWith('/agents?full=1')) return { status: 200, body: { agents: [] } };
          throw new Error('offline');
        },
        spawnDetached: () => 4202,
      },
      { ...process.env, VIBESQUAD_HOME: home },
      () => {},
    );
  };
  const rHeld = await runWithHealth({ held: 1, heldAgents: ['rn-83342416653e'], heldWork: {} });
  assert.equal(rHeld.ok, false);
  assert.ok(rHeld.drainGuardRefused, 'still held by runner: refused by drain guard');
  assert.match(rHeld.errors[0], /still holds rn-83342416653e/);
  const rClear = await runWithHealth({ held: 0, heldAgents: [], heldWork: {} });
  assert.equal(rClear.drainGuardRefused, undefined, 'nothing held: drain guard passes');
  const rUnreachable = await runWithHealth(null);
  assert.equal(rUnreachable.drainGuardRefused, undefined, 'runner unreachable: the old self-report rule (both drained)');
});

// ---- idea-1408: in-flight git push / git merge / gh pr create|merge gets a bounded critical grace (never held/deferred)

test('idea-1408: isCriticalDrainCommand / criticalToolCommand match only push, merge and PR create|merge (L1 + L2 + H1 narrowing)', () => {
  for (const cmd of [
    'git push origin bug-1408',
    'git -C /repo push -u origin feat',
    'git -C "/path with space" push origin main',
    'git --no-pager push origin main',
    'git --no-pager -C /repo -c a=b push',
    '/usr/bin/git push origin main',
    '/usr/local/bin/git --no-pager merge --no-ff feat',
    'cd /repo && git push --force-with-lease',
    'true || git push',
    'echo ok; git merge --no-ff feat',
    'timeout 60 git push origin main',
    'timeout -k 5 60s git push',
    'nice git push',
    'nice -n 10 git push',
    'env A=B git push',
    'env FOO=1 BAR=2 timeout 30 nice -n 5 /usr/bin/git --no-pager push origin main',
    'gh pr create --title "fix" --body "ok"',
    'gh -R org/repo pr merge 42 --squash',
    'GH_TOKEN=ghp_abc123 gh pr merge 3',
    '/usr/bin/gh pr create --fill',
  ]) {
    assert.equal(isCriticalDrainCommand(cmd), true, `should match: ${cmd}`);
    assert.ok(criticalToolCommand({ phase: 'call', name: 'Bash', input: { command: cmd } }), `Bash should match: ${cmd}`);
  }
  for (const cmd of [
    '',
    // H1 narrowing: routine test/typecheck commands must NOT be critical.
    'npm test -- --queue',
    'pnpm run test',
    'yarn test',
    'bun test',
    'npx tsc --noEmit -p tsconfig.server.json',
    'env FOO=1 node --test test/drain-held-truth.test.mjs',
    'pytest tests/',
    'cargo test',
    'go test ./...',
    'vitest run',
    'jest',
    // L2 explicitly skipped wrappers:
    'bash -c "git push"',
    'sudo git push',
    'sudo -u root git push',
    // L1 multi-line / heredoc / commit-message negatives:
    'git commit -m "fix\ngit push later"',
    'cat <<EOF\ngit push origin main\nEOF',
    'echo hi\ngit push origin main',
    // Ordinary commands:
    'git status',
    'git diff --stat',
    'git log --grep="git push"',
    'echo "git push origin main"',
    'grep -n "npm test" README.md',
    'ls -la',
  ]) {
    assert.equal(isCriticalDrainCommand(cmd), false, `should NOT match: ${cmd}`);
    assert.equal(criticalToolCommand({ phase: 'call', name: 'Bash', input: { command: cmd } }), null, `Bash should NOT match: ${cmd}`);
  }
  // Non-shell tools (Edit/Write) whose body mentions "git push" must never trigger critical.
  assert.equal(criticalToolCommand({ phase: 'call', name: 'Edit', input: { file_path: 'a.md', new_string: 'git push origin main' } }), null);
  // ACP execute tool: both explicit `command` (from rawInput) and `name` (title) work.
  assert.equal(criticalToolCommand({ phase: 'call', kind: 'execute', name: 'Push branch', command: 'git push origin feat' }), 'git push origin feat');
  assert.equal(criticalToolCommand({ phase: 'call', kind: 'execute', name: 'git push origin feat' }), 'git push origin feat');
  assert.equal(criticalToolCommand({ phase: 'call', kind: 'edit', name: 'git push origin feat' }), null);
});

test('idea-1408 (M2): maskCommandSecrets masks URL userinfo and env-style secrets before storage/exposure', () => {
  assert.equal(
    maskCommandSecrets('git push https://x-access-token:ghp_SECRET123@github.com/org/repo.git main'),
    'git push https://***@github.com/org/repo.git main',
  );
  assert.equal(
    maskCommandSecrets('git push https://user:pass@example.com/r.git'),
    'git push https://***@example.com/r.git',
  );
  assert.equal(
    maskCommandSecrets('GH_TOKEN=ghp_ABCDEF123456 API_KEY=k999 MY_SECRET="s 1" DB_PASSWORD=hunter2 gh pr merge 3'), // gitleaks:allow fake tokens: masking test input
    'GH_TOKEN=*** API_KEY=*** MY_SECRET=*** DB_PASSWORD=*** gh pr merge 3',
  );
  assert.equal(maskCommandSecrets('git push origin main'), 'git push origin main');

  const h = harness();
  try {
    const id = h.create();
    h.ems.get(id)('tool', {
      phase: 'call', id: 'tc-sec', name: 'Bash',
      input: { command: 'GH_TOKEN=ghp_TOPSECRET git push https://user:pw123@github.com/o/r.git' },
    });
    const crit = h.runner.criticalCalls();
    assert.equal(crit.length, 1);
    assert.equal(crit[0].id, id);
    assert.ok(!crit[0].cmd.includes('ghp_TOPSECRET'), `GH_TOKEN leaked: ${crit[0].cmd}`);
    assert.ok(!crit[0].cmd.includes('user:pw123'), `URL userinfo leaked: ${crit[0].cmd}`);
    assert.match(crit[0].cmd, /GH_TOKEN=\*\*\*/);
    assert.match(crit[0].cmd, /https:\/\/\*\*\*@github\.com\/o\/r\.git/);
  } finally {
    h.runner.shutdown();
  }
});

test('idea-1408 (L4): critical calls release on result, ACP update completed/failed, status idle, turn_done, and exit', () => {
  const h = harness();
  try {
    // 1. phase: 'result'
    const a = h.create();
    h.ems.get(a)('tool', { phase: 'call', id: 'c1', name: 'Bash', input: { command: 'git push origin a' } });
    assert.equal(h.runner.criticalCalls().length, 1);
    assert.deepEqual(h.runner.heldIds(), [], 'critical call must NOT appear in heldIds');
    assert.deepEqual(h.runner.heldWork(), {}, 'critical call must NOT appear in heldWork');
    h.ems.get(a)('tool', { phase: 'result', id: 'c1' });
    assert.deepEqual(h.runner.criticalCalls(), []);

    // 2. ACP tool_call_update completed & failed
    h.ems.get(a)('tool', { phase: 'call', id: 'c2', kind: 'execute', name: 'git push origin a' });
    assert.equal(h.runner.criticalCalls().length, 1);
    h.ems.get(a)('tool', { phase: 'update', id: 'c2', status: 'completed' });
    assert.deepEqual(h.runner.criticalCalls(), []);

    h.ems.get(a)('tool', { phase: 'call', id: 'c3', kind: 'execute', name: 'git merge feat' });
    assert.equal(h.runner.criticalCalls().length, 1);
    h.ems.get(a)('tool', { phase: 'update', id: 'c3', status: 'failed' });
    assert.deepEqual(h.runner.criticalCalls(), []);

    // 3. status: 'idle'
    h.ems.get(a)('tool', { phase: 'call', id: 'c4', name: 'Bash', input: { command: 'git push origin a' } });
    assert.equal(h.runner.criticalCalls().length, 1);
    h.ems.get(a)('status', { status: 'idle' });
    assert.deepEqual(h.runner.criticalCalls(), []);

    // 4. turn_done
    const b = h.create();
    h.ems.get(b)('tool', { phase: 'call', id: 'c5', name: 'Bash', input: { command: 'gh pr create --fill' } });
    assert.equal(h.runner.criticalCalls().length, 1);
    h.ems.get(b)('turn_done', {});
    assert.deepEqual(h.runner.criticalCalls(), []);

    // 5. exit
    const c = h.create();
    h.ems.get(c)('tool', { phase: 'call', id: 'c6', name: 'Bash', input: { command: 'git push origin c' } });
    assert.equal(h.runner.criticalCalls().length, 1);
    h.exits.get(c)({ code: 0 });
    assert.deepEqual(h.runner.criticalCalls(), []);
  } finally {
    h.runner.shutdown();
  }
});

async function startRealRunnerForRestart(opts = {}) {
  const home = tmp();
  const h = harness({ dir: path.join(home, 'agents'), ...opts });
  const token = 'drain-push-tok';
  let shutdowns = 0;
  const srv = createRunnerServer(h.runner, { token, hash: 'h1408', onShutdown: () => { shutdowns += 1; } });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  writeDiscovery(home, { port, pid: process.pid, token, startedAt: Date.now() });
  const serverStub = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); });
  const serverPort = await new Promise((r) => serverStub.listen(0, '127.0.0.1', () => r(serverStub.address().port)));
  const configDir = tmp();
  const outDir = tmp();
  const runtimeDir = tmp();
  let t = Date.now();
  const logs = [];
  const runRestart = (extra = {}, { onSleep } = {}) => restartRuntime(
    { home, configDir, outDir, runtimeDir, port: serverPort, wait: true, waitTimeoutSec: 0.05, criticalGraceSec: 10, stopTimeoutSec: 1, bootTimeoutSec: 1, resume: false, force: false, ...extra },
    {
      now: () => t,
      sleep: async (ms) => { t += Math.max(ms, 60); await onSleep?.(t); },
      pidAlive: () => true,
      procEnv: (pid) => (pid === 99999 ? { VIBESQUAD_HOME: outDir } : null),
      procInfo: (pid) => ({ pid, ppid: 1, cmd: pid === 99999 ? 'node server/serve.mjs' : 'node runner/server.mjs' }),
      listenerPid: () => 99999,
      killTree: () => {},
      spawnDetached: () => 88888,
      coord: () => import('../server/restart-coord.mjs'),
    },
    { VIBESQUAD_HOME: outDir },
    (msg) => logs.push(msg),
  );
  const cleanup = async () => {
    h.runner.shutdown();
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
    await new Promise((r) => { serverStub.closeAllConnections?.(); serverStub.close(() => r()); });
  };
  return { h, port, token, logs, getShutdowns: () => shutdowns, runRestart, cleanup };
}

test('idea-1408: /health exposes critical separately from held; restart-runtime grace waits until critical clears, then proceeds', async () => {
  const env = await startRealRunnerForRestart();
  try {
    const id = env.h.create();
    env.h.ems.get(id)('tool', { phase: 'call', id: 'tc-push', name: 'Bash', input: { command: 'git push origin bug-1408' } });

    // /health keeps held=0 / heldAgents=[] / heldWork={} and reports critical separately.
    const health = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: env.port, path: '/health', headers: { authorization: `Bearer ${env.token}` } }, (res) => {
        let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve(JSON.parse(s)));
      });
      req.on('error', reject);
    });
    assert.equal(health.held, 0, 'critical call must not increment held');
    assert.deepEqual(health.heldAgents, [], 'critical call must not populate heldAgents');
    assert.deepEqual(health.heldWork, {}, 'critical call must not populate heldWork');
    assert.equal(health.critical.length, 1);
    assert.equal(health.critical[0].id, id);
    assert.equal(health.critical[0].tool, 'Bash');
    assert.equal(typeof health.critical[0].since, 'number');

    // Clear the critical call on the 2nd sleep tick (inside the grace window) and end the turn.
    let sleeps = 0;
    const r = await env.runRestart({ criticalGraceSec: 10 }, {
      onSleep: () => {
        sleeps += 1;
        if (sleeps === 2) {
          env.h.ems.get(id)('tool', { phase: 'result', id: 'tc-push' });
          env.h.endTurn(id);
        }
      },
    });
    assert.equal(r.deferred, undefined, 'critical call must never defer the restart');
    assert.equal(r.cutCritical, undefined, 'cleared critical call must not be reported as cutCritical');
    assert.deepEqual(r.cutAgents, [], 'turn ended during critical grace, so nothing cut');
    assert.ok(r.steps.some((s) => s.step === 'critical grace: waiting for in-flight push/merge/PR'), 'grace step logged');
    assert.ok(r.steps.some((s) => s.step === 'critical grace cleared'), 'grace cleared step logged');
    assert.equal(env.getShutdowns(), 1, 'runner /shutdown runs once critical clears');
  } finally {
    await env.cleanup();
  }
});

test('idea-1408: when critical grace expires, restart-runtime cuts as before and logs which agents were cut mid-push', async () => {
  const env = await startRealRunnerForRestart();
  try {
    const id = env.h.create();
    env.h.ems.get(id)('tool', { phase: 'call', id: 'tc-hung', name: 'Bash', input: { command: 'git push origin stuck' } });

    const r = await env.runRestart({ criticalGraceSec: 4 });
    assert.equal(r.deferred, undefined, 'expired critical grace must never defer or abort');
    assert.equal(r.cutAgents.length, 1);
    assert.equal(r.cutAgents[0].id, id);
    assert.equal(r.cutCritical.length, 1);
    assert.equal(r.cutCritical[0].id, id);
    assert.ok(env.logs.some((l) => l.includes('critical grace expired') && l.includes(id)), `log must name cut agent: ${env.logs.join(' | ')}`);
    assert.equal(env.getShutdowns(), 1, 'runner /shutdown is called after grace expires');
  } finally {
    await env.cleanup();
  }
});

test('idea-1408: a normal running turn (including npm test) is cut at wait deadline with no critical grace', async () => {
  const env = await startRealRunnerForRestart();
  try {
    const id = env.h.create();
    env.h.ems.get(id)('tool', { phase: 'call', id: 'tc-test', name: 'Bash', input: { command: 'npm test -- --queue' } });
    assert.deepEqual(env.h.runner.heldIds(), []);
    assert.deepEqual(env.h.runner.criticalCalls(), []);

    const r = await env.runRestart();
    assert.equal(r.deferred, undefined, 'normal running turn must not defer');
    assert.ok(!r.steps.some((s) => s.step === 'critical grace: waiting for in-flight push/merge/PR'), 'npm test must not trigger critical grace');
    assert.equal(r.cutAgents.length, 1, 'normal running turn is recorded in cutAgents');
    assert.equal(r.cutAgents[0].id, id);
    assert.equal(env.getShutdowns(), 1, 'runner /shutdown is called to cut the normal turn');
  } finally {
    await env.cleanup();
  }
});

test('idea-1408: criticalGraceSec defaults to 180s and is overridable by --critical-grace or VS_RESTART_CRITICAL_GRACE', () => {
  assert.equal(CRITICAL_GRACE_DEFAULT_SEC, 180);
  assert.equal(criticalGraceDefault(undefined), 180);
  assert.equal(criticalGraceDefault(''), 180);
  assert.equal(criticalGraceDefault('-5'), 180);
  assert.equal(criticalGraceDefault('0'), 0);
  assert.equal(criticalGraceDefault('45'), 45);
  assert.equal(parseArgs(['--critical-grace', '90']).criticalGraceSec, 90);
  assert.throws(() => parseArgs(['--critical-grace', '-1']), /bad criticalGraceSec/);
});
