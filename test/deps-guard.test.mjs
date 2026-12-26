// Shared node_modules symlink guard (idea-3753): unit + end-to-end PATH-shim tests using stub npm/pnpm/yarn only.
import './helpers/clean-env.mjs';
import { fixtureNode } from './helpers/git-shim-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { agentEnv } from '../runner/runner.mjs';
import { depsArgvRefusal, depsRefusalText, findLinkedNodeModules, parseDepsArgv } from '../runner/deps-guard.mjs';
import { GIT_SHIM_DIR, isGitShimDir, isSourceShimDir, SOURCE_SHIM_DIR } from '../runner/git-guard.mjs';

const posix = process.platform !== 'win32';
const testTmp = path.join(process.env.VS_TEST_TMPDIR || path.join(homedir(), '.cache', 'vs-test-tmp'), 'bug-3753-deps-guard');
mkdirSync(testTmp, { recursive: true });
const root = realpathSync(mkdtempSync(path.join(testTmp, 'dg-')));
after(() => rmSync(root, { recursive: true, force: true }));

function makeLayout(name) {
  const base = path.join(root, name);
  const main = path.join(base, 'main');
  const mainNm = path.join(main, 'node_modules');
  const linked = path.join(base, 'wt-linked');
  const linkedSub = path.join(linked, 'packages', 'app');
  const real = path.join(base, 'wt-real');
  const missing = path.join(base, 'wt-missing');
  const stage = path.join(base, 'stage');

  mkdirSync(path.join(main, '.git'), { recursive: true }); // main checkout (.git is a dir)
  mkdirSync(mainNm, { recursive: true });
  writeFileSync(path.join(mainNm, 'KEEP.txt'), 'keep');

  mkdirSync(linkedSub, { recursive: true });
  writeFileSync(path.join(linked, '.git'), 'gitdir: ../main/.git/worktrees/wt-linked\n'); // linked worktree (.git is a file)
  symlinkSync(mainNm, path.join(linked, 'node_modules'), 'dir');

  mkdirSync(path.join(real, 'node_modules'), { recursive: true });
  writeFileSync(path.join(real, '.git'), 'gitdir: ../main/.git/worktrees/wt-real\n');

  mkdirSync(missing, { recursive: true });
  writeFileSync(path.join(missing, '.git'), 'gitdir: ../main/.git/worktrees/wt-missing\n');

  mkdirSync(stage, { recursive: true });
  writeFileSync(path.join(stage, 'package.json'), '{}');

  return { base, main, mainNm, linked, linkedSub, real, missing, stage };
}

test('parseDepsArgv handles subcommands, directory flags, global, dry-run, and bare yarn', () => {
  assert.deepEqual(parseDepsArgv('npm', ['ci']), { sub: 'ci', dir: null, global: false, dryRun: false, packageLockOnly: false, fix: false, helpOrVersion: false });
  assert.equal(parseDepsArgv('npm', ['--prefix', 'wt', 'ci']).dir, 'wt');
  assert.equal(parseDepsArgv('npm', ['ci', '--prefix=wt']).dir, 'wt');
  assert.equal(parseDepsArgv('npm', ['-C', 'wt', 'install']).dir, 'wt');
  assert.equal(parseDepsArgv('npm', ['-Cwt', 'install']).dir, 'wt');
  assert.equal(parseDepsArgv('pnpm', ['--dir', 'wt', 'install']).dir, 'wt');
  assert.equal(parseDepsArgv('yarn', ['--cwd=wt', 'add', 'x']).dir, 'wt');
  assert.equal(parseDepsArgv('yarn', []).sub, 'install');
  assert.equal(parseDepsArgv('yarn', ['--cwd', 'wt']).sub, 'install');
  assert.equal(parseDepsArgv('yarn', ['--version']).helpOrVersion, true);
  assert.equal(parseDepsArgv('yarn', ['--version']).sub, null);
  assert.equal(parseDepsArgv('npm', ['install', '-g', 'pkg']).global, true);
  assert.equal(parseDepsArgv('npm', ['install', '--location', 'global', 'pkg']).global, true);
  assert.equal(parseDepsArgv('npm', ['install', '--location=global', 'pkg']).global, true);
  assert.equal(parseDepsArgv('npm', ['ci', '--dry-run']).dryRun, true);
  assert.equal(parseDepsArgv('npm', ['--registry', 'https://example.com', 'ci']).sub, 'ci');
});

test('depsArgvRefusal refuses mutating npm/pnpm/yarn on linked node_modules and gives working fix text', { skip: !posix }, () => {
  const f = makeLayout('unit-refuse');
  const cases = [
    ['npm', ['ci']],
    ['npm', ['clean-install']],
    ['npm', ['ic']],
    ['npm', ['install']],
    ['npm', ['i']],
    ['npm', ['add', 'foo']],
    ['npm', ['uninstall', 'foo']],
    ['npm', ['un', 'foo']],
    ['npm', ['rm', 'foo']],
    ['npm', ['update']],
    ['npm', ['up']],
    ['npm', ['prune']],
    ['npm', ['dedupe']],
    ['npm', ['ddp']],
    ['npm', ['audit', '--fix']],
    ['npm', ['--registry', 'https://registry.example', 'ci']],
    ['pnpm', ['install']],
    ['pnpm', ['i']],
    ['pnpm', ['add', 'foo']],
    ['pnpm', ['remove', 'foo']],
    ['pnpm', ['update']],
    ['pnpm', ['prune']],
    ['pnpm', ['dedupe']],
    ['yarn', []],
    ['yarn', ['install']],
    ['yarn', ['add', 'foo']],
    ['yarn', ['remove', 'foo']],
    ['yarn', ['upgrade']],
    ['yarn', ['prune']],
    ['yarn', ['dedupe']],
  ];
  for (const [cmd, args] of cases) {
    const why = depsArgvRefusal(cmd, args, { cwd: f.linked });
    assert.ok(why, `expected refusal for ${cmd} ${args.join(' ')}`);
    assert.match(why, /symlink\/junction/, why);
    assert.ok(why.includes(f.mainNm), `expected link target in message: ${why}`);
    assert.match(why, /rm node_modules &&/, `expected rm fix (no -r, no trailing slash): ${why}`);
    assert.doesNotMatch(why, /rm -r|node_modules\//, why);
    assert.doesNotMatch(why, /vs worktree deps --own/, why);
  }
});

test('depsArgvRefusal allows real dir, missing dir, staging dir, main checkout (even symlinked), -g, --dry-run, and read-only commands', { skip: !posix }, () => {
  const f = makeLayout('unit-allow');
  // Even if main checkout's node_modules were itself a link, main checkout is explicitly allowed.
  const mainLinkTarget = path.join(f.base, 'external-nm');
  mkdirSync(mainLinkTarget, { recursive: true });
  rmSync(f.mainNm, { recursive: true, force: true });
  symlinkSync(mainLinkTarget, f.mainNm, 'dir');
  assert.equal(findLinkedNodeModules(f.main), null);
  assert.equal(depsArgvRefusal('npm', ['ci'], { cwd: f.main }), null);

  for (const cwd of [f.real, f.missing, f.stage]) {
    assert.equal(depsArgvRefusal('npm', ['ci'], { cwd }), null, cwd);
    assert.equal(depsArgvRefusal('pnpm', ['install'], { cwd }), null, cwd);
    assert.equal(depsArgvRefusal('yarn', [], { cwd }), null, cwd);
  }

  for (const [cmd, args] of [
    ['npm', ['run', 'test']],
    ['npm', ['test']],
    ['npm', ['ls']],
    ['npm', ['audit']],
    ['npm', ['ci', '--dry-run']],
    ['npm', ['install', '--dry-run']],
    ['npm', ['install', '-g', 'pkg']],
    ['npm', ['install', '--global', 'pkg']],
    ['npm', ['install', '--location=global', 'pkg']],
    ['npm', ['install', '--location', 'global', 'pkg']],
    ['npm', ['--version']],
    ['npm', ['--help']],
    ['pnpm', ['install', '-g', 'pkg']],
    ['yarn', ['global', 'add', 'pkg']],
    ['yarn', ['--version']],
    ['yarn', ['--help']],
  ]) {
    assert.equal(depsArgvRefusal(cmd, args, { cwd: f.linked }), null, `${cmd} ${args.join(' ')}`);
  }
});

test('depsArgvRefusal honors directory flags and subdirectory walk-up', { skip: !posix }, () => {
  const f = makeLayout('unit-dirs');
  for (const [cmd, args] of [
    ['npm', ['ci', '--prefix', 'wt-linked']],
    ['npm', ['--prefix=wt-linked', 'ci']],
    ['npm', ['-C', 'wt-linked', 'install']],
    ['npm', ['-Cwt-linked', 'i']],
    ['pnpm', ['--dir', 'wt-linked', 'install']],
    ['pnpm', ['--dir=wt-linked', 'add', 'x']],
    ['yarn', ['--cwd', 'wt-linked']],
    ['yarn', ['--cwd=wt-linked', 'install']],
  ]) {
    const why = depsArgvRefusal(cmd, args, { cwd: f.base });
    assert.ok(why, `expected refusal for ${cmd} ${args.join(' ')}`);
    assert.ok(why.includes(f.mainNm), why);
    assert.match(why, /rm wt-linked\/node_modules &&/, why);
  }
  assert.equal(depsArgvRefusal('npm', ['ci', '--prefix', 'wt-real'], { cwd: f.base }), null);
  assert.equal(depsArgvRefusal('npm', ['ci', '--prefix', 'wt-missing'], { cwd: f.base }), null);

  // Subdirectory walk-up inside linked worktree.
  const subWhy = depsArgvRefusal('npm', ['ci'], { cwd: f.linkedSub });
  assert.ok(subWhy);
  assert.ok(subWhy.includes(f.mainNm));
  assert.ok(subWhy.includes(`rm ${path.join(f.linked, 'node_modules')}`));
});

test('PATH shims refuse linked installs and allow safe calls for workers and leads/Buddies (stub binaries only)', { skip: !posix }, () => {
  const f = makeLayout('shim-e2e');
  const stubDir = path.join(f.base, 'stub-bin');
  const logFile = path.join(f.base, 'stub.log');
  mkdirSync(stubDir, { recursive: true });
  for (const tool of ['npm', 'pnpm', 'yarn']) {
    writeFileSync(
      path.join(stubDir, tool),
      `#!/bin/sh\necho "${tool}:$*" >> "${logFile}"\n`,
      { mode: 0o755 },
    );
  }
  const node = fixtureNode(f.base);
  const broken = path.join(f.base, 'no-such-node');
  const cleanPath = [stubDir, ...String(process.env.PATH ?? '').split(':').filter((d) => d && !isGitShimDir(d) && !isSourceShimDir(d))].join(':');
  const baseEnv = { ...process.env, HOME: f.base, PATH: cleanPath };
  for (const k of ['VS_AGENT_ID', 'VS_ROLE', 'VS_LANE', 'VS_TEAM', 'VS_GIT_GUARD_NODE', 'VS_SOURCE_NODE']) delete baseEnv[k];

  const workerEnv = { ...agentEnv('rn-3753-w', { team: 'sq', lane: 'bug-chaser', role: 'worker' }, baseEnv), VS_GIT_GUARD_NODE: node };
  const leadEnv = { ...agentEnv('rn-3753-l', { team: 'sq', lane: 'bug-chaser', role: 'lead' }, baseEnv), VS_SOURCE_NODE: node };
  assert.equal(workerEnv.PATH.split(':')[0], GIT_SHIM_DIR);
  assert.equal(leadEnv.PATH.split(':')[0], SOURCE_SHIM_DIR);

  const run = (cmd, args, cwd, env) => spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
  const clearLog = () => rmSync(logFile, { force: true });
  const readLog = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim() : '');

  for (const [label, env, nodeVar] of [['worker', workerEnv, 'VS_GIT_GUARD_NODE'], ['lead', leadEnv, 'VS_SOURCE_NODE']]) {
    // Linked worktree refused, stub never invoked.
    clearLog();
    for (const [cmd, args] of [['npm', ['ci']], ['npm', ['install']], ['pnpm', ['install']], ['yarn', []]]) {
      const r = run(cmd, args, f.linked, env);
      assert.equal(r.status, 77, `${label} ${cmd} ${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, /rm node_modules &&/, `${label} stderr: ${r.stderr}`);
      assert.ok(r.stderr.includes(f.mainNm), `${label} stderr: ${r.stderr}`);
    }
    // Directory flag from parent refused.
    const rp = run('npm', ['ci', '--prefix', 'wt-linked'], f.base, env);
    assert.equal(rp.status, 77, `${label} --prefix: ${rp.stderr}`);
    assert.equal(readLog(), '', `${label}: stub should never have run for refused commands`);

    // Nested child spawned from a node script also hits the PATH shim.
    const nested = run(process.execPath, ['-e', `const r = require('child_process').spawnSync('npm', ['ci'], { encoding: 'utf8' }); process.stderr.write(r.stderr || ''); process.exit(r.status ?? 1);`], f.linked, env);
    assert.equal(nested.status, 77, `${label} nested npm ci: ${nested.stderr}`);
    assert.equal(readLog(), '', `${label}: nested stub should not run`);

    // Real, missing, main, -g, and npm run all pass and invoke stub.
    clearLog();
    assert.equal(run('npm', ['ci'], f.real, env).status, 0);
    assert.equal(run('npm', ['ci'], f.missing, env).status, 0);
    assert.equal(run('npm', ['ci'], f.main, env).status, 0);
    assert.equal(run('npm', ['install', '-g', 'pkg'], f.linked, env).status, 0);
    assert.equal(run('npm', ['run', 'build'], f.linked, env).status, 0);
    assert.equal(
      readLog(),
      ['npm:ci', 'npm:ci', 'npm:ci', 'npm:install -g pkg', 'npm:run build'].join('\n'),
      `${label} allowed log mismatch`,
    );

    // Fast path: `npm run` still works with broken checker node.
    clearLog();
    const brokenEnv = { ...env, [nodeVar]: broken };
    assert.equal(run('npm', ['run', 'test'], f.linked, brokenEnv).status, 0, `${label} fast-path failed`);
    assert.equal(readLog(), 'npm:run test');

    // Fail closed: mutating command with broken checker node exits 77 and never invokes stub.
    clearLog();
    assert.equal(run('npm', ['ci'], f.real, brokenEnv).status, 77, `${label} fail-closed failed`);
    assert.equal(readLog(), '');
  }
});

test('M1: findLinkedNodeModules follows npm project-root and workspace rules', { skip: !posix }, () => {
  const f = makeLayout('unit-m1');
  // Non-workspace subpackage (like server/): own package.json, no root workspaces -> allowed when server/node_modules missing.
  writeFileSync(path.join(f.linked, 'package.json'), JSON.stringify({ name: 'root' }));
  const serverDir = path.join(f.linked, 'server');
  const serverSrc = path.join(serverDir, 'src');
  mkdirSync(serverSrc, { recursive: true });
  writeFileSync(path.join(serverDir, 'package.json'), JSON.stringify({ name: 'server' }));
  assert.equal(findLinkedNodeModules(serverDir), null);
  assert.equal(findLinkedNodeModules(serverSrc), null);
  assert.equal(depsArgvRefusal('npm', ['ci'], { cwd: serverDir }), null);
  // Still refused if the subpackage's own node_modules is a symlink.
  symlinkSync(f.mainNm, path.join(serverDir, 'node_modules'), 'dir');
  const srvWhy = depsArgvRefusal('npm', ['ci'], { cwd: serverDir });
  assert.ok(srvWhy, 'expected refusal when server/node_modules is symlinked');
  assert.ok(srvWhy.includes(f.mainNm), srvWhy);
  rmSync(path.join(serverDir, 'node_modules'));

  // Workspace member (array form): counts as workspace root and refuses root's linked node_modules.
  writeFileSync(path.join(f.linked, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*', '!packages/isolated'] }));
  const wsMember = path.join(f.linked, 'packages', 'app');
  const wsMemberSrc = path.join(wsMember, 'src');
  const wsIsolated = path.join(f.linked, 'packages', 'isolated');
  mkdirSync(wsMemberSrc, { recursive: true });
  mkdirSync(wsIsolated, { recursive: true });
  writeFileSync(path.join(wsMember, 'package.json'), JSON.stringify({ name: 'app' }));
  writeFileSync(path.join(wsIsolated, 'package.json'), JSON.stringify({ name: 'isolated' }));

  const wsWhy = depsArgvRefusal('npm', ['ci'], { cwd: wsMember });
  assert.ok(wsWhy, 'expected refusal for workspace member');
  assert.ok(wsWhy.includes(f.mainNm), wsWhy);
  assert.ok(wsWhy.includes(path.join(f.linked, 'node_modules')), wsWhy);
  assert.ok(depsArgvRefusal('npm', ['ci'], { cwd: wsMemberSrc }), 'expected refusal from nested dir inside workspace member');
  // Negated pattern excludes isolated package.
  assert.equal(depsArgvRefusal('npm', ['ci'], { cwd: wsIsolated }), null);

  // Workspace member (object { packages } form).
  writeFileSync(path.join(f.linked, 'package.json'), JSON.stringify({ name: 'root', workspaces: { packages: ['packages/**'] } }));
  const wsObjWhy = depsArgvRefusal('npm', ['ci'], { cwd: wsMember });
  assert.ok(wsObjWhy, 'expected refusal for object workspaces.packages form');
  assert.ok(wsObjWhy.includes(f.mainNm), wsObjWhy);

  // Malformed root package.json does not throw.
  writeFileSync(path.join(f.linked, 'package.json'), '{not-json');
  assert.equal(depsArgvRefusal('npm', ['ci'], { cwd: wsMember }), null);
});

test('M2: per-tool VALUE_FLAGS prevent pnpm -w and npm value flags from bypassing the guard', { skip: !posix }, () => {
  const f = makeLayout('unit-m2');
  assert.equal(parseDepsArgv('pnpm', ['-w', 'install']).sub, 'install');
  assert.equal(parseDepsArgv('pnpm', ['-w', 'add', 'x']).sub, 'add');
  assert.equal(parseDepsArgv('yarn', ['-w', 'install']).sub, 'install');
  assert.equal(parseDepsArgv('npm', ['--omit', 'dev', 'ci']).sub, 'ci');
  assert.equal(parseDepsArgv('npm', ['--include', 'optional', 'ci']).sub, 'ci');
  assert.equal(parseDepsArgv('npm', ['--color', 'ci']).sub, 'ci');
  assert.equal(parseDepsArgv('npm', ['--color', 'always', 'ci']).sub, 'ci');
  assert.equal(parseDepsArgv('npm', ['-c', 'echo hi', 'ci']).sub, 'ci');
  assert.equal(parseDepsArgv('npm', ['-w', 'pkg-a', 'ci']).sub, 'ci');

  const mustRefuse = [
    ['pnpm', ['-w', 'install']],
    ['pnpm', ['-w', 'add', 'x']],
    ['pnpm', ['--filter', 'app', 'install']],
    ['yarn', ['-w', 'install']],
    ['npm', ['--omit', 'dev', 'ci']],
    ['npm', ['--include', 'optional', 'ci']],
    ['npm', ['--install-strategy', 'hoisted', 'ci']],
    ['npm', ['--lockfile-version', '3', 'ci']],
    ['npm', ['--audit-level', 'high', 'audit', '--fix']],
    ['npm', ['--before', '2026-01-01', 'install']],
    ['npm', ['--script-shell', '/bin/sh', 'ci']],
    ['npm', ['--fetch-timeout', '5000', 'ci']],
    ['npm', ['--browser', 'firefox', 'ci']],
    ['npm', ['--color', 'always', 'ci']],
    ['npm', ['--color', 'ci']],
    ['npm', ['-c', 'foo', 'ci']],
    ['npm', ['-w', 'pkg-a', 'ci']],
    ['npm', ['-L', 'project', 'ci']],
    ['npm', ['--reg', 'https://registry.example', 'ci']],
    ['npm', ['--enjoy-by', '2026-01-01', 'ci']],
  ];
  for (const [cmd, args] of mustRefuse) {
    assert.ok(depsArgvRefusal(cmd, args, { cwd: f.linked, env: {} }), `expected refusal for ${cmd} ${args.join(' ')}`);
  }
});

test('L3: suggested rm uses -- when the relative link path starts with -', { skip: !posix }, () => {
  const f = makeLayout('unit-l3');
  const dashWt = path.join(f.base, '-wt');
  mkdirSync(dashWt, { recursive: true });
  writeFileSync(path.join(dashWt, '.git'), 'gitdir: ../main/.git/worktrees/-wt\n');
  const dashNm = path.join(dashWt, 'node_modules');
  symlinkSync(f.mainNm, dashNm, 'dir');

  const why = depsArgvRefusal('npm', ['--prefix', '-wt', 'ci'], { cwd: f.base, env: {} });
  assert.ok(why, 'expected refusal for --prefix -wt');
  assert.match(why, /rm -- -wt\/node_modules &&/, `expected rm -- for leading dash path: ${why}`);

  const direct = depsRefusalText('npm', ['ci'], { nmPath: dashNm, target: f.mainNm }, f.base);
  assert.match(direct, /rm -- -wt\/node_modules &&/, direct);
});

test('L1: npm honours npm_config_global and npm_config_location, while npm_config_prefix stays global-only', { skip: !posix }, () => {
  const f = makeLayout('unit-l1');
  // npm_config_global=true (case-insensitive) allows global installs.
  assert.equal(depsArgvRefusal('npm', ['ci'], { cwd: f.linked, env: { npm_config_global: 'true' } }), null);
  assert.equal(depsArgvRefusal('npm', ['ci'], { cwd: f.linked, env: { NPM_CONFIG_GLOBAL: 'true' } }), null);
  // CLI overrides env global=true -> still refused.
  assert.ok(depsArgvRefusal('npm', ['--no-global', 'ci'], { cwd: f.linked, env: { npm_config_global: 'true' } }));
  assert.ok(depsArgvRefusal('npm', ['--local', 'ci'], { cwd: f.linked, env: { npm_config_global: 'true' } }));
  assert.ok(depsArgvRefusal('npm', ['--global=false', 'ci'], { cwd: f.linked, env: { npm_config_global: 'true' } }));
  // CLI -g overrides env global=false.
  assert.equal(depsArgvRefusal('npm', ['-g', 'install', 'pkg'], { cwd: f.linked, env: { npm_config_global: 'false' } }), null);
  // Ambiguous/non-true env values fail closed.
  for (const val of ['false', '0', 'no', 'yes']) {
    assert.ok(depsArgvRefusal('npm', ['ci'], { cwd: f.linked, env: { npm_config_global: val } }), `expected refusal for npm_config_global=${val}`);
  }

  // npm_config_location=global allows; CLI --location/-L overrides.
  assert.equal(depsArgvRefusal('npm', ['ci'], { cwd: f.linked, env: { npm_config_location: 'global' } }), null);
  assert.ok(depsArgvRefusal('npm', ['--location=project', 'ci'], { cwd: f.linked, env: { npm_config_location: 'global' } }));
  assert.ok(depsArgvRefusal('npm', ['-L', 'project', 'ci'], { cwd: f.linked, env: { npm_config_location: 'global' } }));
  assert.ok(depsArgvRefusal('npm', ['-Lproject', 'ci'], { cwd: f.linked, env: { npm_config_location: 'global' } }));
  // Match npm 10.9.9: --local does not clear location=global, and --location=project does not clear global=true.
  assert.equal(depsArgvRefusal('npm', ['--local', 'ci'], { cwd: f.linked, env: { npm_config_location: 'global' } }), null);
  assert.equal(depsArgvRefusal('npm', ['--location=project', 'ci'], { cwd: f.linked, env: { npm_config_global: 'true' } }), null);

  // npm_config_prefix sets globalPrefix only, never localPrefix: must still refuse in linked worktree.
  assert.ok(depsArgvRefusal('npm', ['ci'], { cwd: f.linked, env: { npm_config_prefix: f.real } }));

  // pnpm and yarn ignore npm_config_global.
  assert.ok(depsArgvRefusal('pnpm', ['install'], { cwd: f.linked, env: { npm_config_global: 'true' } }));
  assert.ok(depsArgvRefusal('yarn', ['install'], { cwd: f.linked, env: { npm_config_global: 'true' } }));
});

test('idea-3762: --package-lock-only, npm -- ci, abbreviations, rebuild/link, --prefix no walk-up, npm_config_global=1', { skip: !posix }, () => {
  const f = makeLayout('unit-3762');
  // L5: --package-lock-only does not mutate node_modules (unless overridden with --no-package-lock-only, or npm ci).
  for (const args of [
    ['install', '--package-lock-only'],
    ['i', '--package-lock-only'],
    ['install', '--package-lock-only=true'],
    ['update', '--package-lock-only'],
    ['audit', '--fix', '--package-lock-only'],
  ]) {
    assert.equal(depsArgvRefusal('npm', args, { cwd: f.linked, env: {} }), null, `should allow: npm ${args.join(' ')}`);
  }
  assert.equal(depsArgvRefusal('npm', ['install'], { cwd: f.linked, env: { npm_config_package_lock_only: 'true' } }), null);
  assert.equal(depsArgvRefusal('npm', ['install'], { cwd: f.linked, env: { npm_config_package_lock_only: '1' } }), null);
  assert.ok(depsArgvRefusal('npm', ['install', '--no-package-lock-only'], { cwd: f.linked, env: { npm_config_package_lock_only: 'true' } }));
  assert.ok(depsArgvRefusal('npm', ['ci', '--package-lock-only'], { cwd: f.linked, env: {} }));

  // L1: `npm -- ci` and `npm -- install` must still be refused; `npm run test -- ci` stays allowed.
  assert.ok(depsArgvRefusal('npm', ['--', 'ci'], { cwd: f.linked, env: {} }), 'npm -- ci');
  assert.ok(depsArgvRefusal('npm', ['--', 'install'], { cwd: f.linked, env: {} }), 'npm -- install');
  assert.equal(depsArgvRefusal('npm', ['run', 'test', '--', 'ci'], { cwd: f.linked, env: {} }), null, 'npm run test -- ci');

  // L2 + rebuild/link: npm abbreviations and rebuild/link mutating commands are refused.
  for (const [cmd, args] of [
    ['npm', ['upd']],
    ['npm', ['upda']],
    ['npm', ['pru']],
    ['npm', ['prun']],
    ['npm', ['ded']],
    ['npm', ['dedu']],
    ['npm', ['uni', 'foo']],
    ['npm', ['unin', 'foo']],
    ['npm', ['rebuild']],
    ['npm', ['rb']],
    ['npm', ['reb']],
    ['npm', ['link']],
    ['npm', ['ln']],
    ['npm', ['lin']],
    ['pnpm', ['rebuild']],
    ['pnpm', ['link']],
    ['yarn', ['link']],
  ]) {
    assert.ok(depsArgvRefusal(cmd, args, { cwd: f.linked, env: {} }), `should refuse: ${cmd} ${args.join(' ')}`);
  }
  // Nearby read-only commands stay allowed.
  for (const [cmd, args] of [['npm', ['prefix']], ['npm', ['profile', 'get']], ['npm', ['list']], ['npm', ['ls']], ['npm', ['repo']]]) {
    assert.equal(depsArgvRefusal(cmd, args, { cwd: f.linked, env: {} }), null, `should allow: ${cmd} ${args.join(' ')}`);
  }

  // L3: `npm --prefix newdir i` does no walk-up from newdir to the linked worktree root.
  const newdir = path.join(f.linked, 'newdir');
  mkdirSync(newdir, { recursive: true });
  assert.equal(depsArgvRefusal('npm', ['--prefix', 'newdir', 'i'], { cwd: f.linked, env: {} }), null, 'npm --prefix newdir i');
  assert.equal(depsArgvRefusal('npm', ['--prefix', 'missing-dir', 'i'], { cwd: f.linked, env: {} }), null, 'npm --prefix missing-dir i');
  assert.ok(depsArgvRefusal('npm', ['--prefix', f.linked, 'i'], { cwd: f.base, env: {} }), 'npm --prefix <linked> i still refused');

  // L4: npm_config_global=1 is treated as global (not local).
  assert.equal(depsArgvRefusal('npm', ['ci'], { cwd: f.linked, env: { npm_config_global: '1' } }), null);
  assert.equal(depsArgvRefusal('npm', ['install', 'pkg'], { cwd: f.linked, env: { NPM_CONFIG_GLOBAL: '1' } }), null);
  assert.ok(depsArgvRefusal('npm', ['--no-global', 'ci'], { cwd: f.linked, env: { npm_config_global: '1' } }));
});
