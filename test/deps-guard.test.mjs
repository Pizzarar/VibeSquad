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
import { depsArgvRefusal, findLinkedNodeModules, parseDepsArgv } from '../runner/deps-guard.mjs';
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
  assert.deepEqual(parseDepsArgv('npm', ['ci']), { sub: 'ci', dir: null, global: false, dryRun: false, fix: false, helpOrVersion: false });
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
