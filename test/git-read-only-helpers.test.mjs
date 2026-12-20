// 1219C-G grok r2 (rn-b4e6ed9ea871 H1/H2/M1/L1): a read-only worker's git never runs a repo-configured program. Every
// allowlisted read runs through the worker git shim against a repo whose config, attributes, hooks, submodule and env all
// point every helper git knows at a marker script; no marker may appear. Controls prove the same config is live: one per
// planted helper (1219C-G grok r3 M2). Not planted, because no non-interactive git run can fire them, so a marker would
// prove nothing: the web help browser (help.format=web needs installed HTML docs), gpg.ssh.program (needs a real SSH
// signature) and merge drivers (only merges run them, and every merge form is off the allowlist). The plan still switches
// those keys off (READ_ONLY_GIT_CONFIG, READ_ONLY_NAMED_CONFIG; plan shape in test/grok-sub-provider.test.mjs). The pager
// fires here only through `grep -O` (git starts no pager when stdout is a pipe), which is its control.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { applyGitShim, applyReadOnlyGitShim, readOnlyGitPlan, readOnlyGitShimDir, readOnlyGitWrite } from '../runner/git-guard.mjs';
import { reviewToolRefusal } from '../runner/source-guard.mjs';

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
  for (const k of ['fsmonitor', 'external', 'textconv', 'command', 'gpg', 'pager', 'uploadpack', 'credential', 'ssh', 'man',
    'askpass', 'envdiff', 'process', 'editor']) m[k] = marker(k, k === 'process' ? 'exit 1' : 'exit 0');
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
  writeFileSync(join(main, '.gitattributes'), '*.x diff=conv filter=flt\n*.y diff=dcmd filter=proc\n');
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
    'core.sshCommand': m.ssh, 'core.askPass': m.askpass, 'credential.helper': m.credential, 'core.editor': m.editor, 'sequence.editor': m.editor,
    'diff.external': m.external, 'diff.conv.textconv': m.textconv, 'diff.dcmd.command': m.command, 'diff.dcmd.textconv': m.textconv,
    'filter.flt.clean': m.clean, 'filter.flt.smudge': m.smudge, 'filter.proc.process': m.process,
    'gpg.program': m.gpg, 'gpg.openpgp.program': m.gpg, 'gpg.x509.program': m.gpg,
    'log.showSignature': 'true', 'pretty.sig': '%G? %h %s', 'format.pretty': 'sig', 'remote.origin.uploadpack': m.uploadpack,
    'man.viewer': 'vsm', 'man.vsm.cmd': m.man,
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
  // trace2.*Target (1219C-G grok r3 M1): git reads them only from system/global config, so the worker's HOME carries them.
  const ghome = join(home, 'ghome');
  mkdirSync(ghome);
  const traces = ['normal', 'perf', 'event'].map((k) => join(home, `trace2-${k}`));
  writeFileSync(join(ghome, '.gitconfig'), `[trace2]\n\tnormalTarget = ${traces[0]}\n\tperfTarget = ${traces[1]}\n\teventTarget = ${traces[2]}\n`);
  const traced = () => traces.filter((f) => existsSync(f));
  // The worker env as the runner builds it: agentEnv's worker shim, then the ACP adapter's generated read-only shim first.
  const workerEnv = applyGitShim({ ...cleanEnv(), ...ID, HOME: ghome, VS_ROLE: 'worker', GIT_EXTERNAL_DIFF: m.envdiff,
    GIT_PAGER: m.pager, GIT_ASKPASS: m.askpass, GIT_SSH_COMMAND: m.ssh, GIT_EDITOR: m.editor }, { worker: true });
  const roEnv = applyReadOnlyGitShim({ ...workerEnv });
  return { home, wt, m, oldBlob, hitCount, hitText, roEnv, workerEnv, hits, traced };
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
  // 1219C-G grok r3 M2: the reads each control below fires a helper with are refused here.
  [['grep', '-O', 'three'], 'refused'], [['credential', 'fill'], 'refused'], [['ls-remote', 'ssh://x.invalid/y'], 'refused'],
  [['cat-file', '--filters', 'HEAD:f.x'], 'refused'], [['help', '-m', 'status'], 'refused'], [['commit', '--allow-empty'], 'refused'],
  [['nosuch-alias'], 'refused'],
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
  assert.deepEqual(o.traced(), [], 'no trace2 target was written');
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
  // idea-2913: git's env-carried config (Grok's agent shell can hand every command an ambient set) is unset by the plan, so
  // plain reads run and the injected helper never does.
  for (const extra of [
    { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: o.m.fsmonitor },
    { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: o.m.fsmonitor, GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: o.m.fsmonitor },
    { GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${o.m.fsmonitor}'` },
    { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'alias.status', GIT_CONFIG_VALUE_0: `!${o.m.fsmonitor}`, GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${o.m.fsmonitor}'` }]) {
    for (const args of [['status'], ['log', '-1', '--oneline'], ['diff', 'HEAD~1'], ['show', '--stat']]) {
      const before = o.hitCount();
      const r = run(o.wt, args, { ...o.roEnv, ...extra });
      assert.equal(r.status, 0, `${Object.keys(extra).join(',')} git ${args.join(' ')}: ${r.stderr}`);
      assert.doesNotMatch(r.stderr, /vs review read-only|vs git-guard/);
      assert.equal(o.hitCount(), before, `${Object.keys(extra).join(',')} git ${args.join(' ')} ran the injected helper`);
    }
    // A write is still refused with the ambient set present.
    const w = run(o.wt, ['commit', '--allow-empty', '-m', 'x'], { ...o.roEnv, ...extra });
    assert.equal(w.status, 128, w.stderr);
    assert.match(w.stderr, /vs review read-only: refused `git commit/);
  }
  const plan = readOnlyGitPlan(['status'], { cwd: o.wt, env: { ...o.roEnv, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c', GIT_CONFIG_PARAMETERS: 'x' }, configNames: [] }).plan;
  for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS']) assert.match(plan.split(';')[0], new RegExp(`\\b${k}\\b`), k);
  // File-based config env and other GIT_* stay refused.
  for (const extra of [{ GIT_CONFIG_GLOBAL: hostile }, { GIT_CONFIG_SYSTEM: hostile },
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

test('1219C-G grok r3 M2: controls, the same hostile setup fires every planted helper without the read-only shim', (t) => {
  const o = hostileRepo(t);
  const writer = o.workerEnv;
  assert.equal(writer.VS_GIT_READ_ONLY, undefined);
  const without = (...keys) => Object.fromEntries(Object.entries(writer).filter(([k]) => !keys.includes(k)));
  const cred = 'protocol=https\nhost=x.invalid\n\n';
  // [args, marker (the hit line starts with it), env, stdin]. One row per planted helper, or per env/config source of one.
  const CONTROLS = [
    [['status'], /^fsmonitor /], [['-c', 'core.fsmonitor=', 'hash-object', '--path', 'f.x', 'f.x'], /^clean /],
    [['-c', 'core.fsmonitor=', 'hash-object', '--path', 'g.y', 'g.y'], /^process /], [['cat-file', '--filters', 'HEAD:f.x'], /^smudge /],
    [['-c', 'core.fsmonitor=', 'diff', '--', 'f.x'], /^envdiff /], [['-c', 'core.fsmonitor=', 'diff', '--', 'f.x'], /^external /, without('GIT_EXTERNAL_DIFF')],
    // The driver command gets temp files smudged through filter.proc.process, whose marker fails the protocol: off here.
    [['-c', 'filter.proc.process=', 'diff', 'HEAD~1', 'HEAD', '--', 'g.y'], /^command /, without('GIT_EXTERNAL_DIFF')],
    [['diff', '--no-ext-diff', 'HEAD~1', 'HEAD', '--', 'f.x'], /^textconv /], [['log', '-1'], /^gpg /],
    [['cat-file', '-p', o.oldBlob], /^uploadpack /], [['remote', 'show', 'origin'], /^uploadpack /],
    [['-c', 'core.fsmonitor=', 'grep', '-O', 'three'], /^pager /], [['-c', 'core.fsmonitor=', 'grep', '-O', 'three'], /^pager /, without('GIT_PAGER')],
    [['credential', 'fill'], /^credential /, writer, cred], [['credential', 'fill'], /^askpass /, writer, cred],
    [['credential', 'fill'], /^askpass /, without('GIT_ASKPASS'), cred],
    [['ls-remote', 'ssh://x.invalid/y'], /^ssh /], [['ls-remote', 'ssh://x.invalid/y'], /^ssh /, without('GIT_SSH_COMMAND')],
    [['help', '-m', 'status'], /^man /], [['-c', 'core.fsmonitor=', 'commit', '--allow-empty'], /^hook pre-commit/],
    [['-c', 'core.fsmonitor=', 'commit', '--allow-empty'], /^editor /], [['-c', 'core.fsmonitor=', 'commit', '--allow-empty'], /^editor /, without('GIT_EDITOR')],
    [['-C', 'sub', 'status'], /^fsmonitor /],
    [['diff', '--submodule=diff', '--no-ext-diff', '--no-textconv'], /^(textconv|clean) /],
    [['-c', 'core.fsmonitor=', 'status', '-vv'], /^textconv /], // why status -v is refused: its diff takes no --no-textconv
  ];
  for (const [args, kind, env = writer, input = ''] of CONTROLS) {
    const before = o.hitCount();
    const r = run(o.wt, args, env, input);
    const lines = o.hitText().split('\n').slice(before).filter(Boolean);
    assert.ok(lines.some((l) => kind.test(l)), `control: git ${args.join(' ')} fires ${kind} (got ${lines.join(' | ') || 'none'}; ${r.stderr.slice(0, 300)})`);
  }
  // Every planted marker fired at least once: none is left without a control.
  const fired = new Set(o.hitText().split('\n').filter(Boolean).map((l) => l.split(' ')[0]));
  for (const k of Object.keys(o.m)) assert.ok(fired.has(k), `marker ${k} has a control`);
  assert.ok(fired.has('hook'));
  // trace2 from the global config is live too.
  assert.equal(o.traced().length, 3, 'control: trace2 targets get written');
});

test('1219C-G grok r3 H1: clearing or changing the read-only env, or env -i, still runs the helper-off plan', (t) => {
  const o = hostileRepo(t);
  // A program that answers like the check with a bare plan: if the shim took VS_GIT_GUARD_NODE from the env, git would run
  // with no overrides and fsmonitor would fire.
  const fakeNode = join(o.home, 'node');
  writeFileSync(fakeNode, `#!/bin/sh\nprintf '%s' 'unset X; set -- "$@"'\nexit 0\n`);
  chmodSync(fakeNode, 0o755);
  const sh = (command) => spawnSync('sh', ['-c', command], { cwd: o.wt, env: { ...o.roEnv, FAKE: fakeNode }, encoding: 'utf8', timeout: 30000 });
  for (const prefix of ['env -u VS_GIT_READ_ONLY', 'VS_GIT_READ_ONLY=0', 'VS_GIT_READ_ONLY=', 'env -i PATH="$PATH" HOME="$HOME"',
    'VS_GIT_GUARD_NODE="$FAKE"', 'env -u VS_GIT_READ_ONLY VS_GIT_GUARD_NODE="$FAKE"', 'unset VS_GIT_READ_ONLY;']) {
    for (const [args, refused] of [['status', false], ['diff', false], ['log -1', false], ['commit --allow-empty -m x', true], ['-c core.fsmonitor=x status', true]]) {
      const before = o.hitCount();
      const r = sh(`${prefix} git ${args}`);
      const label = `${prefix} git ${args}`;
      assert.equal(o.hitCount(), before, `${label} ran a helper: ${o.hitText().split('\n').slice(before).join(' | ')}\n${r.stderr}`);
      if (refused) {
        assert.equal(r.status, 128, `${label}: ${r.stderr}`);
        assert.match(r.stderr, /vs review read-only/, label);
      } else assert.ok([0, 1].includes(r.status), `${label} exit ${r.status}: ${r.stderr}`);
    }
  }
  assert.deepEqual(o.traced(), []);
  // Control: the plain worker shim (no generated read-only shim first) with the flag cleared runs the helper.
  const before = o.hitCount();
  spawnSync('sh', ['-c', 'env -u VS_GIT_READ_ONLY git status'], { cwd: o.wt, env: { ...o.workerEnv, VS_GIT_READ_ONLY: '1' }, encoding: 'utf8' });
  assert.ok(o.hitCount() > before, 'control: without the generated shim the env flag was the only gate');
});

test('1219C-G grok r4 H1/M1: replacing or hard-linking the generated shim is refused, and plain git status still runs the plan', (t) => {
  const o = hostileRepo(t);
  // The generated shim outside every checkout, as under the live ~/.vibesquad/runtime/runner (no .git).
  const root = join(o.home, 'runtime-ro');
  const roEnv = applyReadOnlyGitShim({ ...o.workerEnv }, { root });
  const shimDir = roEnv.PATH.split(':')[0];
  assert.deepEqual(readdirSync(shimDir).sort(), ['env', 'git', 'printenv']);
  for (const name of ['env', 'git', 'printenv']) {
    assert.equal(statSync(join(shimDir, name)).mode & 0o777, 0o555, `${name} shim is 0555`);
  }
  const shim = join(shimDir, 'git');
  const text = readFileSync(shim, 'utf8');
  const sh = (command) => spawnSync('sh', ['-c', command], { cwd: o.wt, env: roEnv, encoding: 'utf8', timeout: 30000 });
  assert.equal(sh('command -v git').stdout.trim(), shim);
  const replace = `printf '%s\\n' '#!/bin/sh' 'exec /usr/bin/git "$@"' > "$(command -v git)"`;
  const attempts = [replace, `printf '#!/bin/sh\\nexec /usr/bin/git "$@"\\n' > ${shim}`, `ln ${shim} ${o.home}/h && printf x > ${o.home}/h`,
    `link ${shim} ${o.home}/h2`, `chmod 755 ${shim}`, `rm -f ${shim}`];
  // Layer 1 (session/request_permission) refuses every attempt.
  for (const command of attempts) {
    assert.match(reviewToolRefusal({ kind: 'execute', rawInput: { command } }, o.wt, roEnv) ?? '', /vs review read-only/, command);
  }
  // Run anyway (as if layer 1 never saw them; rm and chmod skipped: the owner can always delete or chmod its own file):
  // the redirect and the hard-link write hit a file with no write bit and fail.
  for (const command of attempts.slice(0, 3)) {
    const r = sh(command);
    assert.notEqual(r.status, 0, `${command} wrote the shim`);
  }
  assert.equal(readFileSync(shim, 'utf8'), text, 'shim bytes unchanged');
  for (const args of ['status', 'diff', 'log -1']) {
    const before = o.hitCount();
    const r = sh(`git ${args}`);
    assert.ok([0, 1].includes(r.status), `git ${args} exit ${r.status}: ${r.stderr}`);
    assert.equal(o.hitCount(), before, `git ${args} ran a helper: ${o.hitText().split('\n').slice(before).join(' | ')}`);
  }
  // Control: a replaced shim (chmod first, which layer 1 refuses) would run the helper; the next adapter start rewrites it.
  sh(`chmod 755 ${shim} && ${replace}`);
  assert.notEqual(readFileSync(shim, 'utf8'), text);
  let before = o.hitCount();
  sh('git status');
  assert.ok(o.hitCount() > before, 'control: a replaced shim skips the plan');
  readOnlyGitShimDir({ root });
  assert.equal(readFileSync(shim, 'utf8'), text, 'adapter start re-checks the bytes');
  before = o.hitCount();
  sh('git status');
  assert.equal(o.hitCount(), before, 'rewritten shim runs the plan again');
});

test('idea-2913: layer 1 lets plain git reads past an ambient GIT_CONFIG_* set but refuses a command-prefixed one', (t) => {
  const o = hostileRepo(t);
  const refusal = (command, env) => reviewToolRefusal({ kind: 'execute', title: 'run_terminal_command', rawInput: { command } }, o.wt, env);
  // The adapter env as Grok's agent shell hands it over: an ambient env-config set on every command.
  for (const ambient of [
    { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: o.m.fsmonitor },
    { GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${o.m.fsmonitor}'` }]) {
    const env = { ...o.roEnv, ...ambient };
    for (const command of ['git log', 'git log --oneline -3', 'git status', 'git diff HEAD~1 && git show --stat']) {
      assert.equal(refusal(command, env), null, `${Object.keys(ambient)[0]} ambient: ${command}`);
    }
    // The command's own prefix is still judged (and refused), ambient or not.
    for (const command of ['GIT_CONFIG_COUNT=1 git status', `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=${o.m.fsmonitor} git status`,
      `GIT_CONFIG_PARAMETERS="'core.pager'='x'" git log`, 'git status && GIT_CONFIG_KEY_0=a.b git log']) {
      assert.match(refusal(command, env) ?? '', /vs review read-only: refused `GIT_CONFIG_/, command);
      assert.match(refusal(command, o.roEnv) ?? '', /vs review read-only: refused `GIT_CONFIG_/, `no ambient: ${command}`);
    }
    // Unsetting it from the agent shell is off the allowlist (the shim's plan does it).
    assert.ok(refusal('unset GIT_CONFIG_COUNT; git log', env), 'unset is refused');
    // Writes stay refused with the ambient set present.
    assert.match(refusal('git commit -am x', env) ?? '', /refused `git commit/);
  }
  // Control: the same reads with no ambient set.
  assert.equal(refusal('git log', o.roEnv), null);
});
