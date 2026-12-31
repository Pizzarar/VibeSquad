import './helpers/clean-env.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAcpAdapter, resolveCodexWriterTempGrant } from '../runner/adapters/acp.mjs';
import { codexHookKey } from '../runner/codex-hook.mjs';

const testTmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), '.cache', 'vs-test-tmp');
mkdirSync(testTmpRoot, { recursive: true });

function makeFixture(t) {
  const root = mkdtempSync(path.join(testTmpRoot, 'acp-sandbox-roots-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'worktree');
  const outside = path.join(root, 'outside');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(outside, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, home: realpathSync.native(home), cwd: realpathSync.native(cwd), outside: realpathSync.native(outside) };
}

function launchCodex(t, opts = {}) {
  const {
    profile = 'Implement',
    cwd,
    homeDir,
    platform = 'linux',
    env = {},
    meta = {},
    confirmMode = true,
  } = opts;
  const id = 'id' in opts ? opts.id : 'rn-writer01';
  const events = [];
  const calls = [];
  let launchEnv;
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit('exit', null, 'SIGTERM');
  const { promise: exited, resolve: onExit } = Promise.withResolvers();
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const expectedMode = /^review|^ux review/i.test(profile) ? 'read-only' : 'workspace-write';

  child.stdin.on('data', (chunk) => {
    for (const line of String(chunk).trim().split('\n')) {
      if (!line) continue;
      const msg = JSON.parse(line);
      calls.push(msg);
      const reply = (result) => send({ id: msg.id, result });
      if (msg.method === 'initialize') {
        reply({ agentCapabilities: {} });
      } else if (msg.method === '_codex/hooks/list') {
        const { hooks } = JSON.parse(launchEnv.CODEX_CONFIG);
        reply({
          hooks: (hooks?.PreToolUse ?? []).map((group, i) => ({
            key: codexHookKey(i),
            command: group.hooks[0].command,
            trustStatus: 'trusted',
          })),
        });
      } else if (msg.method === 'session/new') {
        reply({ sessionId: 'sess-1', configOptions: [{ id: 'mode', category: 'mode', currentValue: expectedMode }] });
      } else if (msg.method === 'session/set_config_option') {
        reply(confirmMode
          ? { configOptions: [{ id: 'mode', category: 'mode', currentValue: expectedMode }] }
          : {});
      } else if (msg.method === 'session/prompt') {
        reply({ stopReason: 'end_turn' });
      }
    }
  });

  const adapter = createAcpAdapter({
    provider: 'codex',
    resolved: { file: '/bin/fake', args: [] },
    mcp: false,
    platform,
    homeDir,
    codexStartupTimeoutMs: 1500,
    spawnImpl: (_file, _args, opts) => {
      launchEnv = opts.env;
      return child;
    },
  });
  const handle = adapter.start({
    id,
    cwd,
    env: { ...process.env, ...env },
    meta: { role: 'worker', profile, permissionMode: 'allow', ...meta },
    onExit,
    emit: (event, data) => events.push([event, data]),
  });
  t.after(() => child.stdin.destroy());
  const config = launchEnv?.CODEX_CONFIG ? JSON.parse(launchEnv.CODEX_CONFIG) : null;
  const warnings = events.filter(([ev]) => ev === 'warning').map(([, data]) => data.message);
  return { handle, launchEnv, config, events, warnings, calls, exited };
}

test('Codex Implement and Planner writers get exactly one runner-resolved test-temp writable root', { timeout: 5000 }, async (t) => {
  for (const [profile, agentId] of [
    ['Implement', 'rn-impl4120'],
    ['Implement - Codex', 'rn-impl-codex'],
    ['Planner', 'rn-plan4120'],
    ['Planner - Sonnet', 'rn-plan-sonnet'],
  ]) {
    const fx = makeFixture(t);
    const run = launchCodex(t, { id: agentId, profile, cwd: fx.cwd, homeDir: fx.home });
    await run.handle.ready;

    const expectedRoot = path.join(fx.home, '.cache', 'vs-test-tmp', agentId);
    assert.equal(run.config.sandbox_mode, 'workspace-write', profile);
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, [expectedRoot], profile);
    assert.equal(run.config.sandbox_workspace_write.network_access, false, profile);
    assert.equal(run.config.sandbox_workspace_write.exclude_tmpdir_env_var, false, profile);
    assert.equal(run.config.sandbox_workspace_write.exclude_slash_tmp, false, profile);
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, expectedRoot, profile);
    assert.equal(lstatSync(expectedRoot).isDirectory(), true, profile);
    assert.equal(lstatSync(expectedRoot).isSymbolicLink(), false, profile);
    assert.equal(run.config.sandbox_workspace_write.writable_roots.some((r) => r.includes('.registry') || r.includes('.vibesquad')), false);
  }
});

test('Codex Reviews stay read-only with no extra writable roots and preserve TMPDIR without widening', { timeout: 5000 }, async (t) => {
  for (const profile of ['Review', 'Review - Codex', 'UX Review']) {
    const fx = makeFixture(t);
    const reviewTmp = path.join(fx.outside, 'vs-w-review-1');
    mkdirSync(reviewTmp, { recursive: true });
    const run = launchCodex(t, {
      id: 'rn-review4120',
      profile,
      cwd: fx.cwd,
      homeDir: fx.home,
      env: { TMPDIR: reviewTmp, VS_TEST_TMPDIR: path.join(fx.outside, 'ignored-tmp') },
    });
    await run.handle.ready;

    assert.equal(run.config.sandbox_mode, 'read-only', profile);
    assert.equal(run.launchEnv.INITIAL_AGENT_MODE, 'read-only', profile);
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, [], profile);
    assert.equal(run.config.sandbox_workspace_write.exclude_tmpdir_env_var, false, profile);
    assert.equal(run.config.sandbox_workspace_write.exclude_slash_tmp, false, profile);
    assert.equal(run.launchEnv.TMPDIR, reviewTmp, profile);
    assert.equal(existsSync(path.join(fx.home, '.cache', 'vs-test-tmp', 'rn-review4120')), false, profile);
  }
});

test('Non-writer worker profiles (Pre-check) do not receive writer temp grant', { timeout: 5000 }, async (t) => {
  const fx = makeFixture(t);
  const run = launchCodex(t, { id: 'rn-precheck1', profile: 'Pre-check', cwd: fx.cwd, homeDir: fx.home });
  await run.handle.ready;

  assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
  assert.equal(existsSync(path.join(fx.home, '.cache', 'vs-test-tmp', 'rn-precheck1')), false);
});

test('Caller-supplied env, cwd, CODEX_CONFIG, and labels are ignored for writer temp grant', { timeout: 5000 }, async (t) => {
  const fx = makeFixture(t);
  const evilHome = path.join(fx.outside, 'evil-home');
  const evilTmp = path.join(fx.outside, 'evil-tmp');
  const evilLabelDir = path.join(fx.outside, 'evil-label');
  mkdirSync(evilHome, { recursive: true });
  mkdirSync(evilTmp, { recursive: true });
  mkdirSync(evilLabelDir, { recursive: true });

  const run = launchCodex(t, {
    id: 'rn-trusted42',
    profile: 'Implement',
    cwd: fx.cwd,
    homeDir: fx.home,
    env: {
      HOME: evilHome,
      USERPROFILE: evilHome,
      VS_TEST_TMPDIR: evilTmp,
      TMPDIR: evilTmp,
      CODEX_CONFIG: JSON.stringify({
        sandbox_workspace_write: { writable_roots: [evilTmp, '/etc'], network_access: true },
        'sandbox_workspace_write.writable_roots': [evilLabelDir],
      }),
    },
    meta: {
      labels: {
        unit: '../evil-unit',
        testTempDir: evilLabelDir,
        scratch: evilLabelDir,
      },
    },
  });
  await run.handle.ready;

  const expectedRoot = path.join(fx.home, '.cache', 'vs-test-tmp', 'rn-trusted42');
  assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, [expectedRoot]);
  assert.equal(run.launchEnv.VS_TEST_TMPDIR, expectedRoot);
  assert.equal(run.config.sandbox_workspace_write.network_access, false);
  assert.equal(existsSync(path.join(evilHome, '.cache', 'vs-test-tmp')), false);
});

test('Windows fails closed with no writer temp grant and a clear warning', { timeout: 5000 }, async (t) => {
  const fx = makeFixture(t);
  const run = launchCodex(t, {
    id: 'rn-win4120',
    profile: 'Implement',
    cwd: fx.cwd,
    homeDir: fx.home,
    platform: 'win32',
  });
  await run.handle.ready;

  assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
  assert.ok(run.warnings.some((w) => /Windows/i.test(w)));
  assert.equal(existsSync(path.join(fx.home, '.cache', 'vs-test-tmp', 'rn-win4120')), false);
});

test('Unverified agent ids, symlinks, and protected-root overlaps fail closed with clear warnings', { timeout: 5000 }, async (t) => {
  for (const badId of [undefined, '', '../escape', '.hidden', 'a/b', 'bad..id']) {
    const fx = makeFixture(t);
    const run = launchCodex(t, { id: badId, profile: 'Implement', cwd: fx.cwd, homeDir: fx.home });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, [], `badId=${String(badId)}`);
    assert.ok(run.warnings.some((w) => /agent id/i.test(w)), `warning for badId=${String(badId)}`);
  }

  // Symlinked .cache directory escapes outside home
  {
    const fx = makeFixture(t);
    symlinkSync(fx.outside, path.join(fx.home, '.cache'));
    const run = launchCodex(t, { id: 'rn-sym1', profile: 'Implement', cwd: fx.cwd, homeDir: fx.home });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
    assert.ok(run.warnings.some((w) => /symlink|non-directory/i.test(w)));
  }

  // Symlinked unit directory (including dangling symlink)
  {
    const fx = makeFixture(t);
    const base = path.join(fx.home, '.cache', 'vs-test-tmp');
    mkdirSync(base, { recursive: true });
    symlinkSync(path.join(fx.outside, 'does-not-exist'), path.join(base, 'rn-dangling'));
    const run = launchCodex(t, { id: 'rn-dangling', profile: 'Implement', cwd: fx.cwd, homeDir: fx.home });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
    assert.ok(run.warnings.some((w) => /symlink|non-directory/i.test(w)));
  }

  // Non-directory file at unit path
  {
    const fx = makeFixture(t);
    const base = path.join(fx.home, '.cache', 'vs-test-tmp');
    mkdirSync(base, { recursive: true });
    writeFileSync(path.join(base, 'rn-file'), 'nope');
    const grant = resolveCodexWriterTempGrant({ agentId: 'rn-file', platform: 'linux', homeDir: fx.home });
    assert.equal(grant.root, null);
    assert.match(grant.reason, /symlink|non-directory/i);
  }

  // VIBESQUAD_HOME overlapping .cache/vs-test-tmp fails closed
  {
    const fx = makeFixture(t);
    const vsHome = path.join(fx.home, '.cache');
    mkdirSync(vsHome, { recursive: true });
    const grant = resolveCodexWriterTempGrant({
      agentId: 'rn-overlap',
      platform: 'linux',
      homeDir: fx.home,
      vsHomes: [vsHome],
    });
    assert.equal(grant.root, null);
    assert.match(grant.reason, /protected VibeSquad state/i);
  }
});

test('Unconfirmed sandbox policy during handshake still fails closed before any prompt', { timeout: 5000 }, async (t) => {
  const fx = makeFixture(t);
  const run = launchCodex(t, {
    id: 'rn-unconfirmed',
    profile: 'Implement',
    cwd: fx.cwd,
    homeDir: fx.home,
    confirmMode: false,
  });
  run.handle.send('Do work');
  await assert.rejects(run.handle.ready, /did not confirm required Codex sandbox mode/);
  await run.exited;
  assert.equal(run.calls.some((m) => m.method === 'session/prompt'), false);
});
