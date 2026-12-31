import './helpers/clean-env.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAcpAdapter, resolveCodexWriterTempGrant, verifyCodexWriterTempGrant } from '../runner/adapters/acp.mjs';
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
    readCodexConfig,
    onOpen,
    onPin,
  } = opts;
  const id = 'id' in opts ? opts.id : 'rn-writer01';
  const events = [];
  const calls = [];
  let launchEnv;
  let spawnCount = 0;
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
        onOpen?.();
        reply({ sessionId: 'sess-1', configOptions: [{ id: 'mode', category: 'mode', currentValue: expectedMode }] });
      } else if (msg.method === 'session/set_config_option') {
        onPin?.();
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
    ...(readCodexConfig ? { readCodexConfig } : {}),
    codexStartupTimeoutMs: 1500,
    spawnImpl: (_file, _args, spawnOpts) => {
      spawnCount += 1;
      launchEnv = spawnOpts.env;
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
  return { handle, launchEnv, config, events, warnings, calls, exited, getSpawnCount: () => spawnCount };
}

test('Codex Implement and Planner writers get a 0700 runner-owned temp writable root outside managed roots', { timeout: 5000 }, async (t) => {
  const uid = process.getuid();
  for (const [profile, agentId] of [
    ['Implement', 'rn-impl4120'],
    ['Implement - Codex', 'rn-impl-codex'],
    ['Planner', 'rn-plan4120'],
    ['Planner - Sonnet', 'rn-plan-sonnet'],
  ]) {
    const fx = makeFixture(t);
    const run = launchCodex(t, { id: agentId, profile, cwd: fx.cwd, homeDir: fx.home });
    await run.handle.ready;

    const expectedParent = path.join(fx.home, '.vs-codex-tmp');
    const expectedRoot = path.join(expectedParent, agentId);
    assert.equal(run.config.sandbox_mode, 'workspace-write', profile);
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, [expectedRoot], profile);
    assert.equal(run.config.sandbox_workspace_write.network_access, false, profile);
    assert.equal(run.config.sandbox_workspace_write.exclude_tmpdir_env_var, false, profile);
    assert.equal(run.config.sandbox_workspace_write.exclude_slash_tmp, false, profile);
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, expectedRoot, profile);

    const parentSt = lstatSync(expectedParent);
    const leafSt = lstatSync(expectedRoot);
    assert.equal(parentSt.isDirectory(), true, profile);
    assert.equal(parentSt.isSymbolicLink(), false, profile);
    assert.equal(parentSt.uid, uid, profile);
    assert.equal(parentSt.mode & 0o777, 0o700, profile);
    assert.equal(leafSt.isDirectory(), true, profile);
    assert.equal(leafSt.isSymbolicLink(), false, profile);
    assert.equal(leafSt.uid, uid, profile);
    assert.equal(leafSt.mode & 0o777, 0o700, profile);
    assert.equal(existsSync(path.join(fx.home, '.cache', 'vs-test-tmp', agentId)), false, profile);
    assert.equal(run.config.sandbox_workspace_write.writable_roots.some((r) => r.includes('.registry') || r.includes('.vibesquad')), false);
  }
});

test('Two Codex writer ids get disjoint 0700 roots under the shared runner-owned parent', { timeout: 5000 }, async (t) => {
  const fx = makeFixture(t);
  const runA = launchCodex(t, { id: 'rn-writer-a', profile: 'Implement', cwd: fx.cwd, homeDir: fx.home });
  const runB = launchCodex(t, { id: 'rn-writer-b', profile: 'Planner', cwd: fx.cwd, homeDir: fx.home });
  await Promise.all([runA.handle.ready, runB.handle.ready]);

  const [rootA] = runA.config.sandbox_workspace_write.writable_roots;
  const [rootB] = runB.config.sandbox_workspace_write.writable_roots;
  assert.equal(rootA, path.join(fx.home, '.vs-codex-tmp', 'rn-writer-a'));
  assert.equal(rootB, path.join(fx.home, '.vs-codex-tmp', 'rn-writer-b'));
  assert.notEqual(rootA, rootB);
  assert.equal(path.relative(rootA, rootB).startsWith('..'), true);
  assert.equal(path.relative(rootB, rootA).startsWith('..'), true);
  assert.equal(runA.launchEnv.VS_TEST_TMPDIR, rootA);
  assert.equal(runB.launchEnv.VS_TEST_TMPDIR, rootB);
  assert.equal(lstatSync(rootA).mode & 0o777, 0o700);
  assert.equal(lstatSync(rootB).mode & 0o777, 0o700);
});

test('Codex Reviews stay read-only with no extra writable roots, delete VS_TEST_TMPDIR, and preserve TMPDIR', { timeout: 5000 }, async (t) => {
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
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined, profile);
    assert.equal(existsSync(path.join(fx.home, '.vs-codex-tmp', 'rn-review4120')), false, profile);
  }
});

test('Non-writer worker profiles (Pre-check) do not receive writer temp grant and delete inherited VS_TEST_TMPDIR', { timeout: 5000 }, async (t) => {
  const fx = makeFixture(t);
  const run = launchCodex(t, {
    id: 'rn-precheck1',
    profile: 'Pre-check',
    cwd: fx.cwd,
    homeDir: fx.home,
    env: { VS_TEST_TMPDIR: path.join(fx.outside, 'inherited-tmp') },
  });
  await run.handle.ready;

  assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
  assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined);
  assert.equal(existsSync(path.join(fx.home, '.vs-codex-tmp', 'rn-precheck1')), false);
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

  const expectedRoot = path.join(fx.home, '.vs-codex-tmp', 'rn-trusted42');
  assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, [expectedRoot]);
  assert.equal(run.launchEnv.VS_TEST_TMPDIR, expectedRoot);
  assert.equal(run.config.sandbox_workspace_write.network_access, false);
  assert.equal(existsSync(path.join(evilHome, '.vs-codex-tmp')), false);
});

test('Windows fails closed with no writer temp grant, deletes VS_TEST_TMPDIR, and emits a clear warning', { timeout: 5000 }, async (t) => {
  const fx = makeFixture(t);
  const run = launchCodex(t, {
    id: 'rn-win4120',
    profile: 'Implement',
    cwd: fx.cwd,
    homeDir: fx.home,
    platform: 'win32',
    env: { VS_TEST_TMPDIR: path.join(fx.outside, 'inherited-win-tmp') },
  });
  await run.handle.ready;

  assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
  assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined);
  assert.ok(run.warnings.some((w) => /Windows/i.test(w)));
  assert.equal(existsSync(path.join(fx.home, '.vs-codex-tmp', 'rn-win4120')), false);
});

test('Unverified agent ids, symlinks, unsafe modes, wrong owner, and protected/worktree/scratch overlaps fail closed and delete VS_TEST_TMPDIR', { timeout: 5000 }, async (t) => {
  const inheritedTmp = (fx) => path.join(fx.outside, 'inherited-tmp');

  for (const badId of [undefined, '', '../escape', '.hidden', 'a/b', 'bad..id']) {
    const fx = makeFixture(t);
    const run = launchCodex(t, {
      id: badId,
      profile: 'Implement',
      cwd: fx.cwd,
      homeDir: fx.home,
      env: { VS_TEST_TMPDIR: inheritedTmp(fx) },
    });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, [], `badId=${String(badId)}`);
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined, `delete VS_TEST_TMPDIR for badId=${String(badId)}`);
    assert.ok(run.warnings.some((w) => /agent id/i.test(w)), `warning for badId=${String(badId)}`);
  }

  // Symlinked .vs-codex-tmp parent escapes outside home
  {
    const fx = makeFixture(t);
    symlinkSync(fx.outside, path.join(fx.home, '.vs-codex-tmp'));
    const run = launchCodex(t, {
      id: 'rn-sym1',
      profile: 'Implement',
      cwd: fx.cwd,
      homeDir: fx.home,
      env: { VS_TEST_TMPDIR: inheritedTmp(fx) },
    });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined);
    assert.ok(run.warnings.some((w) => /symlink|non-directory/i.test(w)));
  }

  // Symlinked unit directory (including dangling symlink)
  {
    const fx = makeFixture(t);
    const base = path.join(fx.home, '.vs-codex-tmp');
    mkdirSync(base, { mode: 0o700 });
    symlinkSync(path.join(fx.outside, 'does-not-exist'), path.join(base, 'rn-dangling'));
    const run = launchCodex(t, {
      id: 'rn-dangling',
      profile: 'Implement',
      cwd: fx.cwd,
      homeDir: fx.home,
      env: { VS_TEST_TMPDIR: inheritedTmp(fx) },
    });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined);
    assert.ok(run.warnings.some((w) => /symlink|non-directory/i.test(w)));
  }

  // Pre-existing unsafe mode (0775) on parent or leaf fails closed
  {
    const fx = makeFixture(t);
    const base = path.join(fx.home, '.vs-codex-tmp');
    mkdirSync(base, { mode: 0o700 });
    chmodSync(base, 0o775);
    const run = launchCodex(t, {
      id: 'rn-badmode-parent',
      profile: 'Implement',
      cwd: fx.cwd,
      homeDir: fx.home,
      env: { VS_TEST_TMPDIR: inheritedTmp(fx) },
    });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined);
    assert.ok(run.warnings.some((w) => /unsafe mode/i.test(w)));
  }
  {
    const fx = makeFixture(t);
    const base = path.join(fx.home, '.vs-codex-tmp');
    const leaf = path.join(base, 'rn-badmode-leaf');
    mkdirSync(base, { mode: 0o700 });
    mkdirSync(leaf, { mode: 0o700 });
    chmodSync(leaf, 0o755);
    const run = launchCodex(t, {
      id: 'rn-badmode-leaf',
      profile: 'Implement',
      cwd: fx.cwd,
      homeDir: fx.home,
      env: { VS_TEST_TMPDIR: inheritedTmp(fx) },
    });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined);
    assert.ok(run.warnings.some((w) => /unsafe mode/i.test(w)));
  }

  // Owner uid mismatch fails closed
  {
    const fx = makeFixture(t);
    const grant = resolveCodexWriterTempGrant({
      agentId: 'rn-uid-mismatch',
      platform: 'linux',
      homeDir: fx.home,
      expectedUid: process.getuid() + 1,
    });
    assert.equal(grant.root, null);
    assert.match(grant.reason, /owner mismatch/i);
  }

  // Non-directory file at unit path
  {
    const fx = makeFixture(t);
    const base = path.join(fx.home, '.vs-codex-tmp');
    mkdirSync(base, { mode: 0o700 });
    writeFileSync(path.join(base, 'rn-file'), 'nope');
    const grant = resolveCodexWriterTempGrant({ agentId: 'rn-file', platform: 'linux', homeDir: fx.home });
    assert.equal(grant.root, null);
    assert.match(grant.reason, /symlink|non-directory/i);
  }

  // VIBESQUAD_HOME overlapping .vs-codex-tmp fails closed
  {
    const fx = makeFixture(t);
    const vsHome = path.join(fx.home, '.vs-codex-tmp');
    mkdirSync(vsHome, { mode: 0o700 });
    const grant = resolveCodexWriterTempGrant({
      agentId: 'rn-overlap-vs',
      platform: 'linux',
      homeDir: fx.home,
      vsHomes: [vsHome],
    });
    assert.equal(grant.root, null);
    assert.match(grant.reason, /overlaps protected/i);
  }

  // L2: VIBESQUAD_WORKTREES_DIR overlapping .vs-codex-tmp fails closed
  {
    const fx = makeFixture(t);
    const wtOverlap = path.join(fx.home, '.vs-codex-tmp');
    const run = launchCodex(t, {
      id: 'rn-overlap-wt',
      profile: 'Implement',
      cwd: fx.cwd,
      homeDir: fx.home,
      env: { VIBESQUAD_WORKTREES_DIR: wtOverlap, VS_TEST_TMPDIR: inheritedTmp(fx) },
    });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined);
    assert.ok(run.warnings.some((w) => /overlaps protected/i.test(w)));
  }

  // L2: VIBESQUAD_SCRATCH_DIR overlapping .vs-codex-tmp leaf fails closed
  {
    const fx = makeFixture(t);
    const scratchOverlap = path.join(fx.home, '.vs-codex-tmp', 'rn-overlap-scratch');
    const run = launchCodex(t, {
      id: 'rn-overlap-scratch',
      profile: 'Implement',
      cwd: fx.cwd,
      homeDir: fx.home,
      env: { VIBESQUAD_SCRATCH_DIR: scratchOverlap, VS_TEST_TMPDIR: inheritedTmp(fx) },
    });
    await run.handle.ready;
    assert.deepEqual(run.config.sandbox_workspace_write.writable_roots, []);
    assert.equal(run.launchEnv.VS_TEST_TMPDIR, undefined);
    assert.ok(run.warnings.some((w) => /overlaps protected/i.test(w)));
  }
});

test('Post-provision leaf swap before spawn fails closed without spawning Codex', { timeout: 5000 }, (t) => {
  const fx = makeFixture(t);
  const vsTarget = path.join(fx.home, '.vibesquad');
  mkdirSync(vsTarget, { recursive: true });
  let swapped = false;
  let spawnCalls = 0;

  const adapter = createAcpAdapter({
    provider: 'codex',
    resolved: { file: '/bin/fake', args: [] },
    mcp: false,
    platform: 'linux',
    homeDir: fx.home,
    readCodexConfig: () => {
      if (!swapped) {
        swapped = true;
        const leaf = path.join(fx.home, '.vs-codex-tmp', 'rn-leaf-prespawn');
        rmSync(leaf, { recursive: true, force: true });
        symlinkSync(vsTarget, leaf);
      }
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    spawnImpl: () => {
      spawnCalls += 1;
      throw new Error('spawnImpl must not be called after pre-spawn swap');
    },
  });

  assert.throws(
    () => adapter.start({
      id: 'rn-leaf-prespawn',
      cwd: fx.cwd,
      env: { ...process.env },
      meta: { role: 'worker', profile: 'Implement', permissionMode: 'allow' },
      onExit: () => {},
      emit: () => {},
    }),
    /pre-spawn verification.*symlink/i,
  );
  assert.equal(spawnCalls, 0);
});

test('Post-provision parent swap before spawn fails closed without spawning Codex', { timeout: 5000 }, (t) => {
  const fx = makeFixture(t);
  const vsTarget = path.join(fx.home, '.vibesquad');
  mkdirSync(vsTarget, { recursive: true });
  let swapped = false;
  let spawnCalls = 0;

  const adapter = createAcpAdapter({
    provider: 'codex',
    resolved: { file: '/bin/fake', args: [] },
    mcp: false,
    platform: 'linux',
    homeDir: fx.home,
    readCodexConfig: () => {
      if (!swapped) {
        swapped = true;
        const parent = path.join(fx.home, '.vs-codex-tmp');
        renameSync(parent, `${parent}.bak`);
        symlinkSync(vsTarget, parent);
      }
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    spawnImpl: () => {
      spawnCalls += 1;
      throw new Error('spawnImpl must not be called after pre-spawn swap');
    },
  });

  assert.throws(
    () => adapter.start({
      id: 'rn-parent-prespawn',
      cwd: fx.cwd,
      env: { ...process.env },
      meta: { role: 'worker', profile: 'Implement', permissionMode: 'allow' },
      onExit: () => {},
      emit: () => {},
    }),
    /pre-spawn verification.*symlink/i,
  );
  assert.equal(spawnCalls, 0);
});

test('Post-provision leaf swap during handshake kills session and fails closed before any prompt', { timeout: 5000 }, async (t) => {
  const fx = makeFixture(t);
  const vsTarget = path.join(fx.home, '.vibesquad');
  mkdirSync(vsTarget, { recursive: true });

  const run = launchCodex(t, {
    id: 'rn-leaf-handshake',
    profile: 'Implement',
    cwd: fx.cwd,
    homeDir: fx.home,
    onPin: () => {
      const leaf = path.join(fx.home, '.vs-codex-tmp', 'rn-leaf-handshake');
      rmSync(leaf, { recursive: true, force: true });
      symlinkSync(vsTarget, leaf);
    },
  });
  run.handle.send('Do work');
  await assert.rejects(run.handle.ready, /post-handshake verification.*symlink/i);
  const exit = await run.exited;
  assert.match(exit.error, /post-handshake verification/i);
  assert.equal(run.calls.some((m) => m.method === 'session/prompt'), false);
});

test('Post-provision parent swap during handshake kills session and fails closed before any prompt', { timeout: 5000 }, async (t) => {
  const fx = makeFixture(t);
  const vsTarget = path.join(fx.home, '.vibesquad');
  mkdirSync(vsTarget, { recursive: true });

  const run = launchCodex(t, {
    id: 'rn-parent-handshake',
    profile: 'Implement',
    cwd: fx.cwd,
    homeDir: fx.home,
    onOpen: () => {
      const parent = path.join(fx.home, '.vs-codex-tmp');
      renameSync(parent, `${parent}.bak`);
      symlinkSync(vsTarget, parent);
    },
  });
  run.handle.send('Do work');
  await assert.rejects(run.handle.ready, /post-handshake verification.*symlink/i);
  const exit = await run.exited;
  assert.match(exit.error, /post-handshake verification/i);
  assert.equal(run.calls.some((m) => m.method === 'session/prompt'), false);
});

test('verifyCodexWriterTempGrant detects inode/mode replacement even without symlinks', { timeout: 5000 }, (t) => {
  const fx = makeFixture(t);
  const res = resolveCodexWriterTempGrant({ agentId: 'rn-inode-check', platform: 'linux', homeDir: fx.home });
  assert.ok(res.root && res.grant);
  assert.equal(verifyCodexWriterTempGrant(res.grant).ok, true);

  // Replace leaf with a newly created 0700 directory (different inode)
  const leaf = path.join(fx.home, '.vs-codex-tmp', 'rn-inode-check');
  renameSync(leaf, `${leaf}.orig`);
  mkdirSync(leaf, { mode: 0o700 });
  const check = verifyCodexWriterTempGrant(res.grant);
  assert.equal(check.ok, false);
  assert.match(check.reason, /inode changed/i);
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
