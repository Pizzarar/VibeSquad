// 1219C-G grok r2 (rn-b4e6ed9ea871 H1/H2/M1/L1): a read-only worker's git never runs a repo-configured program. Every
// allowlisted read runs through the worker git shim against a repo whose config, attributes, hooks, submodule and env all
// point every helper git knows at a marker script; no marker may appear. Controls prove the same config is live.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { applyGitShim, readOnlyGitWrite } from '../runner/git-guard.mjs';

const ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
// The test's own GIT_* (an editor, a trace) never leak into the repos or the gate under test.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const HOOKS = ['post-index-change', 'reference-transaction', 'pre-auto-gc', 'post-checkout', 'post-merge', 'pre-commit',
  'post-rewrite', 'push-to-checkout', 'fsmonitor-watchman', 'sendemail-validate', 'post-update'];

function hostileRepo(t) {
  const home = mkdtempSync(join(tmpdir(), 'vs-ro-helpers-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const hits = join(home, 'hits');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const marker = (kind, tail = 'exit 0') => {
    const f = join(bin, kind);
    writeFileSync(f, `#!/bin/sh\necho "${kind} $*" >> '${hits}'\n${tail}\n`);
    chmodSync(f, 0o755);
    return f;
  };
  const m = {};
  for (const k of ['fsmonitor', 'external', 'textconv', 'command', 'gpg', 'gpgssh', 'pager', 'uploadpack', 'credential', 'ssh',
    'browser', 'man', 'askpass', 'merge', 'envdiff', 'process']) m[k] = marker(k, k === 'process' ? 'exit 1' : 'exit 0');
  m.clean = marker('clean', 'exec cat');
  m.smudge = marker('smudge', 'exec cat');
  const hooks = join(home, 'hooks');
  mkdirSync(hooks);
  for (const h of HOOKS) { writeFileSync(join(hooks, h), `#!/bin/sh\necho "hook ${h}" >> '${hits}'\n`); chmodSync(join(hooks, h), 0o755); }
  const env = { ...cleanEnv(), ...ID };
  const git = (cwd, args, e = env) => {
    const r = spawnSync('git', args, { cwd, env: e, encoding: 'utf8' });
    assert.equal(r.status, 0, `setup git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  // Upstream with an old blob only in history: the partial clone below has to lazy-fetch it (remote.origin.uploadpack).
  const up = join(home, 'up');
  git(home, ['init', '-q', up]);
  writeFileSync(join(up, 'old.txt'), 'history only\n');
  git(up, ['add', '.']); git(up, ['commit', '-q', '-m', 'old']);
  const oldBlob = git(up, ['rev-parse', 'HEAD:old.txt']);
  git(up, ['rm', '-q', 'old.txt']); git(up, ['commit', '-q', '-m', 'drop old']);
  git(up, ['config', 'uploadpack.allowFilter', 'true']);
  // A submodule with its own hostile config (its child git sees only the superproject's overrides by name).
  const sub = join(home, 'sub');
  git(home, ['init', '-q', sub]);
  writeFileSync(join(sub, '.gitattributes'), '*.s filter=sflt diff=sconv\n');
  writeFileSync(join(sub, 'a.s'), 'sub one\n');
  git(sub, ['add', '.']); git(sub, ['commit', '-q', '-m', 'sub']);
  const main = join(home, 'repo');
  git(home, ['clone', '-q', '--filter=blob:none', `file://${up}`, main]);
  writeFileSync(join(main, '.gitattributes'), '*.x diff=conv filter=flt\n*.y diff=dcmd filter=proc merge=mdrv\n');
  writeFileSync(join(main, 'f.x'), 'x one\n');
  writeFileSync(join(main, 'g.y'), 'y one\n');
  git(main, ['add', '.']); git(main, ['commit', '-q', '-m', 'one']);
  git(main, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub']);
  writeFileSync(join(main, 'f.x'), 'x two\n');
  writeFileSync(join(main, 'g.y'), 'y two\n');
  git(main, ['commit', '-q', '-am', 'two']);
  // HEAD carries a (fake) PGP signature, so %G?, log.showSignature and pretty.<name> would call gpg.program.
  const raw = git(main, ['cat-file', 'commit', 'HEAD']).split('\n');
  const at = raw.findIndex((l) => l.startsWith('committer '));
  raw.splice(at + 1, 0, 'gpgsig -----BEGIN PGP SIGNATURE-----', ' ', ' iQ==', ' -----END PGP SIGNATURE-----');
  const signed = spawnSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: main, env, input: `${raw.join('\n')}\n`, encoding: 'utf8' }).stdout.trim();
  git(main, ['update-ref', 'refs/heads/master', signed]);
  git(main, ['reset', '-q', '--hard', signed]);
  const wt = join(home, 'wt');
  git(main, ['worktree', 'add', '-q', wt]);
  git(wt, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init']);
  writeFileSync(join(wt, 'f.x'), 'x stash\n');
  git(wt, ['stash', '-q']);
  git(wt, ['tag', 'v1', 'HEAD~1']);
  const config = {
    'core.fsmonitor': m.fsmonitor, 'core.hooksPath': hooks, 'core.pager': m.pager, 'pager.status': m.pager, 'pager.log': m.pager,
    'core.sshCommand': m.ssh, 'core.askPass': m.askpass, 'credential.helper': m.credential,
    'diff.external': m.external, 'diff.conv.textconv': m.textconv, 'diff.dcmd.command': m.command, 'diff.dcmd.textconv': m.textconv,
    'filter.flt.clean': m.clean, 'filter.flt.smudge': m.smudge, 'filter.proc.process': m.process, 'merge.mdrv.driver': m.merge,
    'gpg.program': m.gpg, 'gpg.openpgp.program': m.gpg, 'gpg.ssh.program': m.gpgssh, 'gpg.x509.program': m.gpg,
    'log.showSignature': 'true', 'pretty.sig': '%G? %h %s', 'format.pretty': 'sig', 'remote.origin.uploadpack': m.uploadpack,
    'help.format': 'web', 'web.browser': 'vsb', 'browser.vsb.cmd': m.browser, 'man.viewer': 'vsm', 'man.vsm.cmd': m.man,
    'status.submoduleSummary': 'true', 'diff.submodule': 'diff', 'submodule.recurse': 'true', 'submodule.sub.ignore': 'none',
  };
  for (const [k, v] of Object.entries(config)) git(main, ['config', k, v]);
  const subWt = join(wt, 'sub');
  for (const [k, v] of Object.entries({ 'core.fsmonitor': m.fsmonitor, 'filter.sflt.clean': m.clean, 'diff.sconv.textconv': m.textconv,
    'diff.external': m.external, 'core.hooksPath': hooks })) git(subWt, ['config', k, v]);
  // Dirty, stat-stale work tree files: status/diff re-read (and clean-filter) them.
  writeFileSync(join(wt, 'f.x'), 'x three\n');
  writeFileSync(join(wt, 'g.y'), 'y three\n');
  writeFileSync(join(subWt, 'a.s'), 'sub two\n');
  const hitCount = () => { try { return readFileSync(hits, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
  const hitText = () => { try { return readFileSync(hits, 'utf8'); } catch { return ''; } };
  const roEnv = applyGitShim({ ...cleanEnv(), ...ID, VS_ROLE: 'worker', VS_GIT_READ_ONLY: '1', GIT_EXTERNAL_DIFF: m.envdiff,
    GIT_PAGER: m.pager, GIT_ASKPASS: m.askpass, GIT_SSH_COMMAND: m.ssh, GIT_EDITOR: m.pager }, { worker: true });
  return { home, wt, m, oldBlob, hitCount, hitText, roEnv, hits };
}

const run = (cwd, args, env, input = '') => spawnSync('git', args, { cwd, env, input, encoding: 'utf8', timeout: 30000 });

// [argv, expect]: 'ok' = the read runs (exit 0/1), 'refused' = the read-only gate refuses it, 'any' = git itself may fail.
const TABLE = (o) => [
  [['status'], 'ok'], [['status', '--short'], 'ok'], [['status', '-s', '--ignore-submodules=all'], 'ok'],
  [['status', '-v'], 'refused'], [['status', '-vv'], 'refused'], [['status', '--verbose'], 'refused'], [['status', '-sv'], 'refused'],
  [['status', '--ignore-submodules=none'], 'refused'], [['status', '--ignore-sub=none'], 'refused'],
  [['diff'], 'ok'], [['diff', 'HEAD~1'], 'ok'], [['diff', '--cached'], 'ok'], [['diff', '--stat'], 'ok'], [['diff', 'HEAD~1', 'HEAD'], 'ok'],
  [['diff', '--submodule=diff'], 'refused'], [['diff', '--submodule=log'], 'ok'], [['diff', '--no-index', 'f.x', 'g.y'], 'ok'],
  [['log'], 'ok'], [['log', '-p', '-2'], 'ok'], [['log', '-p', '-3'], 'any'], [['log', '--pretty=sig', '-1'], 'ok'], [['log', '--format=sig'], 'ok'],
  [['log', '--stat', '--submodule', '-2'], 'ok'], [['log', '--format=%G?'], 'refused'], [['log', '--show-signature'], 'refused'],
  [['show'], 'ok'], [['show', 'HEAD~1'], 'ok'], [['show', 'HEAD:f.x'], 'ok'], [['show', '--pretty=sig', '--stat'], 'ok'],
  [['whatchanged', '-1', '--i-still-use-this'], 'any'], [['rev-parse', 'HEAD'], 'ok'], [['rev-list', '--count', 'HEAD'], 'ok'],
  [['rev-list', '--objects', '--all'], 'any'], [['ls-files', '-m'], 'ok'], [['ls-files', '-s'], 'ok'], [['ls-files', '--recurse-submodules'], 'ok'],
  [['ls-tree', '-r', 'HEAD'], 'ok'], [['cat-file', '-p', 'HEAD:f.x'], 'ok'], [['cat-file', '-p', o.oldBlob], 'any'],
  [['cat-file', '-t', o.oldBlob], 'any'], [['blame', 'f.x'], 'ok'], [['blame', 'g.y'], 'ok'], [['annotate', 'f.x'], 'ok'],
  [['grep', '-n', 'x'], 'ok'], [['grep', '--recurse-submodules', 'sub'], 'ok'], [['grep', 'one', 'HEAD~1'], 'ok'],
  [['merge-base', 'HEAD', 'HEAD~1'], 'ok'], [['describe', '--always'], 'ok'], [['describe', '--tags'], 'ok'],
  [['describe', '--dirty'], 'refused'], [['describe', '--broken'], 'refused'], [['describe', '--dirt'], 'refused'],
  [['shortlog', '-sn', 'HEAD'], 'ok'], [['for-each-ref'], 'ok'], [['show-ref'], 'ok'], [['name-rev', 'HEAD'], 'ok'],
  [['diff-tree', '-p', 'HEAD'], 'ok'], [['diff-index', '-p', 'HEAD'], 'ok'], [['diff-files', '-p'], 'ok'], [['show-branch'], 'ok'],
  [['cherry', '-v', 'HEAD~1'], 'ok'], [['count-objects', '-v'], 'ok'], [['check-ignore', 'x'], 'ok'], [['check-attr', '-a', 'f.x'], 'ok'],
  [['check-ref-format', 'refs/heads/x'], 'ok'], [['var', 'GIT_PAGER'], 'ok'], [['version'], 'ok'], [['--version'], 'ok'],
  [['branch', '-vv'], 'ok'], [['branch', '-a'], 'ok'], [['tag', '-l'], 'ok'], [['tag', '-n'], 'ok'], [['worktree', 'list'], 'ok'],
  [['config', '--list'], 'ok'], [['config', 'user.name'], 'ok'], [['stash', 'list'], 'ok'], [['stash', 'list', '-p'], 'ok'],
  [['stash', 'show'], 'ok'], [['stash', 'show', '-p'], 'ok'], [['stash', 'show', '-p', 'stash@{0}'], 'ok'],
  [['reflog'], 'ok'], [['reflog', 'show', '-p', '-2'], 'ok'], [['reflog', 'exists', 'HEAD'], 'ok'], [['remote', '-v'], 'ok'],
  [['remote', 'get-url', 'origin'], 'ok'], [['remote', 'show', 'origin'], 'any'], [['remote', 'show', '-n', 'origin'], 'ok'],
  [['symbolic-ref', 'HEAD'], 'ok'], [['hash-object', 'f.x'], 'ok'], [['hash-object', '--path', 'f.x', 'g.y'], 'ok'],
  [['hash-object', '--stdin', '--path=f.x'], 'ok'], [['-C', 'sub', 'status'], 'ok'], [['-C', 'sub', 'diff'], 'ok'],
  // Pager, help viewers, config and exec injection.
  [['status', '--help'], 'refused'], [['--help', 'status'], 'refused'], [['help', 'status'], 'refused'], [['-p', 'status'], 'refused'],
  [['--paginate', 'log'], 'refused'], [['-ccore.fsmonitor=x', 'status'], 'refused'], [['-c', 'core.fsmonitor=x', 'status'], 'refused'],
  [['--config-env=core.fsmonitor=HOME', 'status'], 'refused'], [['--config-env', 'core.fsmonitor=HOME', 'status'], 'refused'],
  [['--exec-path=/x', 'status'], 'refused'], [['-c', 'log.showSignature=true', 'log'], 'ok'], [['-c', 'color.ui=never', 'diff'], 'ok'],
];

test('1219C-G grok r2: no allowlisted read-only git runs a repo-configured program (hostile config table)', (t) => {
  const o = hostileRepo(t);
  const results = [];
  for (const [args, expect] of TABLE(o)) {
    const before = o.hitCount();
    const r = run(o.wt, args, o.roEnv, args.includes('--stdin') ? 'stdin\n' : '');
    const label = `git ${args.join(' ')}`;
    results.push(label);
    assert.equal(o.hitCount(), before, `${label} ran a helper: ${o.hitText().split('\n').slice(before).join(' | ')}\n${r.stderr}`);
    if (expect === 'refused') {
      assert.equal(r.status, 128, `${label}: ${r.stderr}`);
      assert.match(r.stderr, /vs review read-only/, label);
    } else {
      assert.doesNotMatch(r.stderr, /vs review read-only|vs git-guard/, `${label}: ${r.stderr}`);
      if (expect === 'ok') assert.ok([0, 1].includes(r.status), `${label} exit ${r.status}: ${r.stderr}`);
    }
  }
  assert.ok(results.length > 100);
  // The reads still read: raw blobs, the worker's dirty files and HEAD's signature line (no gpg ran, so not "G").
  assert.match(run(o.wt, ['show', 'HEAD:f.x'], o.roEnv).stdout, /^x two$/m);
  assert.match(run(o.wt, ['status', '--short'], o.roEnv).stdout, /f\.x/);
  assert.match(run(o.wt, ['diff'], o.roEnv).stdout, /\+x three/);
  assert.doesNotMatch(run(o.wt, ['log', '-1', '--pretty=sig'], o.roEnv).stdout, /^G /);
});

test('1219C-G grok r2: config and exec env injection is refused or neutralized', (t) => {
  const o = hostileRepo(t);
  const hostile = join(o.home, 'hostile.cfg');
  writeFileSync(hostile, `[core]\n\tfsmonitor = ${o.m.fsmonitor}\n`);
  for (const extra of [
    { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: o.m.fsmonitor },
    { GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${o.m.fsmonitor}'` }, { GIT_CONFIG_GLOBAL: hostile }, { GIT_CONFIG_SYSTEM: hostile },
    { GIT_CONFIG: hostile }, { GIT_EXEC_PATH: o.home }, { GIT_TRACE: join(o.home, 'trace') }, { GIT_INDEX_FILE: join(o.home, 'ix') },
    { GIT_SOMETHING_NEW: '1' }]) {
    const before = o.hitCount();
    const r = run(o.wt, ['status'], { ...o.roEnv, ...extra });
    assert.equal(r.status, 128, `${Object.keys(extra)[0]}: ${r.stderr}`);
    assert.match(r.stderr, /vs review read-only: refused `GIT_/, Object.keys(extra)[0]);
    assert.equal(o.hitCount(), before);
  }
  // Ambient program env a read never needs is unset, so these still read (the fixture env sets all of them).
  for (const k of ['GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_ASKPASS', 'GIT_SSH_COMMAND', 'GIT_EDITOR']) assert.ok(o.roEnv[k], k);
  assert.equal(run(o.wt, ['diff'], o.roEnv).status, 0);
  // The pure classifier sees the same env (layer 1 passes command env prefixes through).
  const label = (env) => readOnlyGitWrite(['status'], { cwd: tmpdir(), env, lookup: () => null });
  assert.match(label({ GIT_CONFIG_COUNT: '1' }), /^GIT_CONFIG_COUNT/);
  assert.match(label({ GIT_CONFIG_KEY_3: 'x' }), /^GIT_CONFIG_KEY_3/);
  assert.match(label({ GIT_CONFIG_PARAMETERS: "'a.b'='c'" }), /^GIT_CONFIG_PARAMETERS/);
  assert.equal(label({ GIT_DIR: '/x/.git', GIT_EDITOR: 'vi', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'a' }), null);
});

test('1219C-G grok r2: controls, the same hostile setup runs helpers without the read-only flag', (t) => {
  const o = hostileRepo(t);
  const writer = { ...o.roEnv };
  delete writer.VS_GIT_READ_ONLY;
  for (const [args, kind] of [[['status'], /fsmonitor|clean/], [['-c', 'filter.proc.process=', '-c', 'filter.flt.clean=', 'diff'], /envdiff|external/], [['log', '-1'], /gpg/],
    [['cat-file', '-p', o.oldBlob], /uploadpack/], [['remote', 'show', 'origin'], /uploadpack/], [['hash-object', '--path', 'f.x', 'g.y'], /clean/],
    [['diff', '--submodule=diff', '--no-ext-diff', '--no-textconv'], /textconv|clean/], [['-C', 'sub', 'status'], /fsmonitor|clean/],
    [['-c', 'diff.dcmd.textconv=', '-c', 'diff.conv.textconv=', '-c', 'filter.flt.clean=', 'status', '-vv'], /textconv|clean|fsmonitor/]]) {
    const before = o.hitCount();
    run(o.wt, args, writer);
    assert.match(o.hitText().split('\n').slice(before).join('\n'), kind, `control: git ${args.join(' ')} runs a helper`);
  }
});
