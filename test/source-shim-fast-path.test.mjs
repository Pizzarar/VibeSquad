// idea-2994 (P1 perf): every lead/Buddy git/cp/mv/rm/sed/... call goes through runner/source-shim/source-write, which starts
// `node runner/cmd-guard-check.mjs` unless the shell fast path (a read-only git ALLOWLIST, sed without -i) execs the real
// command first. Two guards here: (1) the checker's static import graph stays off the heavy server modules that once made each
// call ~100 ms (team-worktrees -> runner-backend, deps-sync; provider-registry); (2) no fast path lets a write in the shared
// MAIN checkout through: every refusal still refuses with a working check, and still refuses (fails closed) with a broken one.
import './helpers/clean-env.mjs';
import { fixtureNode } from './helpers/git-shim-home.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentEnv } from '../runner/runner.mjs';
import { GIT_SAFE_BUILTINS, isGitShimDir, isSourceShimDir, SOURCE_SHIM_DIR } from '../runner/git-guard.mjs';

const posix = process.platform !== 'win32';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Relative static imports / re-exports of an .mjs file, resolved (dynamic import() and require are not followed). */
function staticGraph(entry) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/^\s*(?:import|export)\s[^;]*?\sfrom\s+['"](\.[^'"]+)['"]/gms)) walk(path.resolve(path.dirname(file), m[1]));
    for (const m of src.matchAll(/^\s*import\s+['"](\.[^'"]+)['"]/gm)) walk(path.resolve(path.dirname(file), m[1]));
  };
  walk(entry);
  return [...seen].map((f) => path.relative(REPO, f).split(path.sep).join('/'));
}

test('idea-2994: the shim checker never statically loads the heavy server modules', () => {
  const graph = staticGraph(path.join(REPO, 'runner', 'cmd-guard-check.mjs'));
  assert.ok(graph.includes('runner/source-guard.mjs') && graph.includes('runner/dir-guard.mjs'), graph.join(' '));
  for (const heavy of ['server/team-worktrees.mjs', 'server/provider-registry.mjs', 'server/deps-sync.mjs', 'runner/runner.mjs']) {
    assert.ok(!graph.includes(heavy), `${heavy} is in the checker's import graph: ${graph.join(' ')}`);
  }
  assert.ok(!graph.some((f) => f.startsWith('server/backend/')), graph.join(' '));
});

test('idea-2994: workerRecords still reads the provider table (lazy load)', async () => {
  const { workerRecords } = await import('../runner/source-guard.mjs');
  const home = '/home/fixture';
  const { files } = workerRecords({ HOME: home });
  assert.ok(files.includes(path.join(home, '.grok', 'auth.json')), files.join(' '));
});

// ---- the shim, end to end, in a real main checkout + linked worktree ----
const root = posix ? realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vs-src-fast-'))) : '';
const altTmp = posix ? realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vs-src-fast-tmp-'))) : '';
after(() => { if (posix) { rmSync(root, { recursive: true, force: true }); rmSync(altTmp, { recursive: true, force: true }); } });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const MAIN = path.join(root, 'repo');
const WT = path.join(root, 'sanctuary', 'unit-x');
const SRC = path.join(MAIN, 'server', 'x.mjs');
let leadEnv; let node; let broken;
if (posix) {
  node = fixtureNode(root); // the account home is `root`, so this main checkout under the temp dir is not a scratch repo
  broken = path.join(root, 'no-such-node');
  mkdirSync(path.join(MAIN, 'server', 'd'), { recursive: true });
  git(MAIN, 'init', '-q', '-b', 'master');
  git(MAIN, 'config', 'user.email', 't@example.com');
  git(MAIN, 'config', 'user.name', 't');
  writeFileSync(path.join(MAIN, 'a.txt'), 'a\n');
  writeFileSync(SRC, 'export const x = 1;\n');
  writeFileSync(path.join(MAIN, 'server', 'd', 'keep'), '');
  git(MAIN, 'add', '.');
  git(MAIN, 'commit', '-q', '-m', 'init');
  git(MAIN, 'branch', 'side');
  git(MAIN, 'worktree', 'add', '-q', '-b', 'unit-x', WT);
  const base = { ...process.env, HOME: root, TMPDIR: altTmp, TMP: altTmp, TEMP: altTmp, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES']) delete base[k];
  base.PATH = base.PATH.split(':').filter((d) => d && !isGitShimDir(d) && !isSourceShimDir(d)).join(':');
  leadEnv = agentEnv('rn-2994-lead', { team: 'sq', lane: 'bug', role: 'lead' }, base);
}
/** `<cmd> <args>` looked up on the lead's PATH (source-shim first), with the checker's node set to `nodeBin`. */
const run = (cwd, cmd, args, nodeBin = node) => spawnSync(cmd, args, { cwd, env: { ...leadEnv, VS_SOURCE_NODE: nodeBin }, encoding: 'utf8', input: 'tee-input\n' });
const label = (cmd, args) => `${cmd} ${args.join(' ')}`;
const snapshot = () => ({ head: git(MAIN, 'rev-parse', 'HEAD'), branch: git(MAIN, 'rev-parse', '--abbrev-ref', 'HEAD'),
  status: git(MAIN, 'status', '--porcelain'), src: readFileSync(SRC, 'utf8'), stash: git(MAIN, 'stash', 'list') });

test('idea-2994: the lead PATH puts this source shim first', { skip: !posix }, () => {
  assert.equal(leadEnv.PATH.split(':')[0], SOURCE_SHIM_DIR);
});

const READS = [['status', '--short'], ['log', '-1', '--format=%s'], ['diff', '--stat'], ['show', '--stat', 'HEAD'], ['rev-parse', 'HEAD'],
  ['rev-list', '--count', 'HEAD'], ['ls-files'], ['ls-tree', 'HEAD'], ['cat-file', '-t', 'HEAD'], ['for-each-ref', '--format=%(refname)'],
  ['show-ref'], ['merge-base', 'HEAD', 'side'], ['name-rev', 'HEAD'], ['blame', 'a.txt'], ['grep', '-n', 'x'], ['diff-tree', 'HEAD'],
  ['diff-index', 'HEAD'], ['diff-files'], ['check-ignore', '-q', 'nope'], ['count-objects'], ['var', 'GIT_AUTHOR_IDENT'], ['version'],
  ['show-branch'], ['worktree', 'list', '--porcelain'], ['config', '--get', 'user.name'], ['config', '--list'],
  ['--no-pager', 'log', '-1'], ['-C', 'server', 'status'], ['-c', 'core.pager=cat', 'show', '-s'], ['-c', 'alias.status=commit', 'status']];

test('idea-2994: allowlisted git reads in MAIN run with no node start (a broken check still passes them)', { skip: !posix }, () => {
  const before = snapshot();
  for (const args of READS) {
    const r = run(MAIN, 'git', args, broken);
    // check-ignore -q exits 1 for "not ignored"; every other read exits 0. Never 77 (the shim's refusal / failed check).
    assert.ok(r.status === 0 || (args[0] === 'check-ignore' && r.status === 1), `${label('git', args)}: ${r.status} ${r.stderr}`);
  }
  assert.equal(run(MAIN, 'git', ['rev-parse', 'HEAD'], broken).stdout.trim(), before.head);
  assert.deepEqual(snapshot(), before);
  // Each fast-path subcommand is a builtin git runs before any alias (the shim comment's premise).
  const sh = readFileSync(path.join(SOURCE_SHIM_DIR, 'source-write'), 'utf8').replace(/\\\r?\n\s*/g, '');
  const fast = sh.match(/\n\s*(status\|[^)]*)\) fast=1/)[1].split('|');
  for (const sub of [...fast, 'worktree', 'config']) assert.ok(GIT_SAFE_BUILTINS.includes(sub), sub);
});

// Every argv that is NOT on the fast path, including read-looking ones that carry a write word or --output.
const NOT_FAST = [['commit', '--allow-empty', '-m', 'x'], ['log', '--output=server/x.mjs'], ['diff', '--output', 'server/x.mjs'],
  ['show', 'HEAD', '--', 'commit'], ['log', 'reset'], ['worktree', 'add', '../z'], ['worktree'], ['config', 'core.x', 'y'],
  ['config', '--unset', 'user.name'], ['branch', '-D', 'side'], ['--version'], ['-p', 'status'], ['x-alias'], ['--git-dir=.git', 'stash'],
  ['', 'status'], ['', 'log']];

test('idea-2994: anything off the allowlist reaches the check; a broken check refuses it (fail closed)', { skip: !posix }, () => {
  const before = snapshot();
  for (const args of NOT_FAST) assert.equal(run(MAIN, 'git', args, broken).status, 77, label('git', args));
  assert.deepEqual(snapshot(), before);
});

// The MAIN-checkout writes the checker refuses (sourceArgvRefusal / mainCommitViolation), git and file commands alike.
const GIT_WRITES = [['commit', '--allow-empty', '-m', 'x'], ['commit-tree', 'HEAD^{tree}', '-m', 'x'], ['update-ref', 'HEAD', 'side'],
  ['reset', '--hard', 'HEAD'], ['checkout', '--', 'server/x.mjs'], ['checkout', '-f', 'side'], ['restore', 'server/x.mjs'],
  ['rm', 'server/x.mjs'], ['mv', 'server/x.mjs', 'server/y.mjs'], ['clean', '-f'], ['stash'], ['switch', '-f', 'side'],
  ['cherry-pick', 'side'], ['rebase', 'side'], ['revert', 'HEAD'], ['am', 'x.patch'], ['-C', 'server', 'rm', 'x.mjs'],
  ['-c', 'core.pager=cat', 'reset', '--hard'], ['--no-pager', 'checkout', '--', 'server/x.mjs'], ['-c', 'alias.st=reset --hard', 'st'],
  ['diff', '--output=server/x.mjs'], ['diff', '--output', 'server/x.mjs'], ['log', '--output=server/x.mjs'],
  ['format-patch', '-o', 'server', '-1'], ['format-patch', '--output-directory=server', '-1']];
const FILE_WRITES = [['rm', ['server/x.mjs']], ['rm', ['-f', 'server/x.mjs']], ['cp', ['a.txt', 'server/x.mjs']], ['cp', ['a.txt', 'server']],
  ['mv', ['server/x.mjs', 'server/y.mjs']], ['mv', ['a.txt', 'server/']], ['mkdir', ['server/new']], ['touch', ['server/x.mjs']],
  ['tee', ['server/x.mjs']], ['sed', ['-i', 's/1/2/', 'server/x.mjs']], ['sed', ['--in-place', 's/1/2/', 'server/x.mjs']],
  ['truncate', ['-s', '0', 'server/x.mjs']], ['ln', ['-s', 'a.txt', 'server/l']], ['install', ['a.txt', 'server/i']],
  ['unlink', ['server/x.mjs']], ['rmdir', ['server/d']], ['cp', ['-t', 'server', 'a.txt']]];

test('idea-2994: MAIN-checkout writes are still refused through the shim, with a working check and with a broken one', { skip: !posix }, () => {
  const before = snapshot();
  const link = path.join(root, 'src-link');
  symlinkSync(path.join(MAIN, 'server'), link); // a write through a symlink into MAIN/server is judged at its real path
  for (const nodeBin of [node, broken]) {
    for (const args of GIT_WRITES) {
      const r = run(MAIN, 'git', args, nodeBin);
      assert.equal(r.status, 77, `${label('git', args)} (${nodeBin === node ? 'check' : 'broken check'}): ${r.status} ${r.stderr}`);
      if (nodeBin === node) assert.match(r.stderr, /vs (source|git)-guard/, label('git', args));
    }
    for (const [cmd, args] of [...FILE_WRITES, ['rm', [path.join(link, 'x.mjs')]], ['tee', [path.join(link, 'x.mjs')]]]) {
      const r = run(MAIN, cmd, args, nodeBin);
      assert.equal(r.status, 77, `${label(cmd, args)} (${nodeBin === node ? 'check' : 'broken check'}): ${r.status} ${r.stderr}`);
      if (nodeBin === node) assert.match(r.stderr, /vs source-guard R17/, label(cmd, args));
    }
  }
  assert.deepEqual(snapshot(), before);
  for (const f of ['server/new', 'server/l', 'server/i', 'server/y.mjs', 'server/a.txt']) assert.ok(!existsSync(path.join(MAIN, f)), f);
  assert.ok(existsSync(path.join(MAIN, 'server', 'd')));
});

test('idea-2994: the same writes pass in the linked worktree (the intended path)', { skip: !posix }, () => {
  for (const [cmd, args] of [['cp', ['a.txt', 'server/c.txt']], ['sed', ['-i', 's/1/2/', 'server/x.mjs']], ['mkdir', ['server/n']],
    ['rm', ['server/c.txt']], ['git', ['commit', '-q', '-am', 'wt']]]) {
    const r = run(WT, cmd, args);
    assert.equal(r.status, 0, `${label(cmd, args)}: ${r.stderr}`);
  }
  assert.equal(readFileSync(path.join(WT, 'server', 'x.mjs'), 'utf8'), 'export const x = 2;\n');
  assert.equal(readFileSync(SRC, 'utf8'), 'export const x = 1;\n');
});
