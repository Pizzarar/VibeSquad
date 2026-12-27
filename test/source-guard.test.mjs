import './helpers/clean-env.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { realpathSync, renameSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeGrokLogin } from './helpers/grok-login.mjs';
import { fixtureNode } from './helpers/git-shim-home.mjs';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROVIDERS, customProviders, registerCustomProvider, clearCustomProviders } from '../server/provider-registry.mjs';
import { createAcpAdapter } from '../runner/adapters/acp.mjs';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { gitArgvViolation, isScratchRepo } from '../runner/git-guard.mjs';
import { agentEnv } from '../runner/runner.mjs';
import { codexHookDecision } from '../runner/codex-hook.mjs';
import { agyHookDecision } from '../runner/agy-hook.mjs';
import { grokLeadToolRefusal, sourceArgvRefusal, sourceCommandRefusal, sourceToolRefusal, workerToolRefusal } from '../runner/source-guard.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'vs-source-')));
const main = join(root, 'main repo');
const linked = join(root, 'worktree');
const posix = process.platform !== 'win32';
after(() => { clearCustomProviders(); rmSync(root, { recursive: true, force: true }); });
for (const dir of [main, linked]) {
  for (const part of ['src', 'server', 'runner', 'docs', 'briefs']) mkdirSync(join(dir, part), { recursive: true });
}
mkdirSync(join(main, '.git'));
writeFileSync(join(linked, '.git'), 'gitdir: ../main repo/.git/worktrees/unit\n');
if (posix) symlinkSync(join(main, 'src'), join(main, 'docs', 'alias'));
const temp = join(root, 'tmp');
mkdirSync(temp);
const base = { ...process.env, HOME: root, VIBESQUAD_PROFILES_PATH: join(root, "profiles.json"), TMPDIR: temp, TMP: temp, TEMP: temp, SHELL: '/bin/bash' };
delete base.CODEX_CONFIG;

// Capture the actual adapter launch, then run its installed hook without a provider login.
function launch(provider, commandHook, role, cwd = main) {
  let call;
  const spawnImpl = (file, args, opts) => {
    call = { args, env: opts.env };
    const child = new EventEmitter();
    for (const key of ['stdin', 'stdout', 'stderr']) child[key] = new PassThrough();
    child.kill = () => child.emit('exit', null, 'SIGTERM');
    return child;
  };
  const options = { provider, spawnImpl, command: process.execPath, args: [], mcp: false, promptsDir: root, resolved: { file: process.execPath, args: [] } };
  const adapter = commandHook === 'drain' ? createClaudeAdapter(options) : createAcpAdapter(options);
  const meta = PROVIDERS[provider]?.readOnlyWorker && role === 'worker' ? { role, profile: 'Review' } : { role };
  const env = agentEnv('fixture', meta, base, { provider });
  const handle = adapter.start({ id: 'fixture', cwd, env, meta, emit() {}, onExit() {} });
  handle.kill?.();
  return call;
}

function run({ args, env }, hook, cwd, command) {
  const opts = { env, cwd, encoding: 'utf8', timeout: 10000 };
  if (hook === 'shell') {
    const r = spawnSync(env.SHELL, ['-c', command], opts);
    assert.ok([0, 2].includes(r.status), r.stderr);
    return r.status === 2 ? r.stderr : null;
  }
  let group;
  let payload = { tool_name: 'Bash', cwd, tool_input: { command } };
  if (hook === 'drain') group = JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PreToolUse[0];
  else if (hook === 'config') group = JSON.parse(env.CODEX_CONFIG).hooks.PreToolUse[0];
  else if (hook === 'add-dir') {
    opts.cwd = join(args[args.indexOf('--add-dir') + 1], '.agents');
    group = JSON.parse(readFileSync(join(opts.cwd, 'hooks.json')))['vibesquad-gate'].PreToolUse.find(g => g.matcher === 'run_command');
    payload = { toolCall: { name: group.matcher, args: { CommandLine: command, Cwd: cwd } } };
  } else assert.fail('missing fixture for commandHook ' + hook);
  const r = spawnSync('/bin/sh', ['-c', group.hooks[0].command], { ...opts, input: JSON.stringify(payload) });
  if (hook === 'drain' && r.status === 2) return r.stderr;
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout || '{}');
  return out.reason ?? out.hookSpecificOutput?.permissionDecisionReason ?? null;
}

registerCustomProvider({ id: 'acme', family: 'acme', command: 'acme', models: [{ id: 'acme-one' }] });
assert.ok(customProviders().has('acme'));
for (const [id, { commandHook, editPermissionConfig }] of [...Object.entries(PROVIDERS), ...customProviders()]) {
  test(`B1 ${id} via ${commandHook} without a drain`, { skip: !posix }, () => {
    for (const role of ['lead', 'brainstorm', 'worker']) {
      if (PROVIDERS[id]?.readOnlyWorker && role !== 'worker' && !(PROVIDERS[id]?.allowExplicitLead && role === 'lead')) {
        assert.throws(() => launch(id, commandHook, role), /requires a Review or Pre-check worker/);
        continue;
      }
      if (commandHook === 'permission') {
        writeGrokLogin(root);
        const call = launch(id, commandHook, role);
        assert.equal(call.env.SHELL, base.SHELL); // PATH bash bypasses $SHELL. ACP denials have a separate fixture.
        if (role === 'lead') {
          assert.equal(call.env.VS_GIT_READ_ONLY, undefined);
          assert.match(sourceToolRefusal({ kind: 'edit', locations: [{ path: 'src/blocked.js' }] }, main, call.env), /source-guard R17/);
          assert.equal(sourceToolRefusal({ kind: 'edit', locations: [{ path: 'docs/plan.md' }] }, main, call.env), null);
          assert.equal(sourceToolRefusal({ kind: 'edit', locations: [{ path: 'src/ok.js' }] }, linked, call.env), null);
          // A readOnlyWorker provider without allowExplicitLead still rejects lead.
          const strict = createAcpAdapter({
            provider: id, allowExplicitLead: false, spawnImpl: () => { throw new Error('should not spawn'); },
            command: process.execPath, args: [], mcp: false, resolved: { file: process.execPath, args: [] },
          });
          assert.throws(() => strict.start({ id: 'fixture', cwd: main, env: { ...base, HOME: root }, meta: { role: 'lead' }, emit() {}, onExit() {} }), /requires a Review or Pre-check worker/);
        }
        continue;
      }
      const call = launch(id, commandHook, role);
      if (editPermissionConfig && role !== 'worker') {
        const rules = JSON.parse(call.env[editPermissionConfig]).permission.edit;
        assert.equal(rules[join(main, 'src', '*')], 'deny');
        assert.equal(rules[join(main, 'docs', '*')], undefined);
      }
      const check = (file, cwd = main) => run(call, commandHook, cwd, 'echo data >' + file);
      if (role === 'worker') {
        assert.equal(check('src/worker'), null);
        assert.match(check('"$VIBESQUAD_PROFILES_PATH"', linked), /workers cannot write/);
        assert.equal(existsSync(base.VIBESQUAD_PROFILES_PATH), false);
        if (editPermissionConfig) {
          const rules = JSON.parse(call.env[editPermissionConfig]).permission.edit;
          assert.equal(rules[base.VIBESQUAD_PROFILES_PATH], 'deny');
        }
      }
      else {
        assert.match(check('src/blocked'), /source-guard R17/);
        assert.equal(existsSync(join(main, 'src/blocked')), false);
        assert.equal(check('docs/plan'), null);
        assert.equal(check('runner/change', linked), null);
      }
    }
  });
}

test('R17: Codex and ACP install main-checkout guards without a current lead role', { skip: !posix }, () => {
  for (const role of [undefined, 'former-lead']) {
    for (const id of ['codex', 'opencode']) {
      const hook = PROVIDERS[id].commandHook;
      const call = launch(id, hook, role);
      if (id === 'codex') {
        const config = JSON.parse(call.env.CODEX_CONFIG);
        assert.equal(config.hooks.PreToolUse[0].matcher, '*');
        assert.equal(config.features.unified_exec_tty, false);
        const edit = { tool_name: 'Write', cwd: main, tool_input: { file_path: 'src/blocked' } };
        assert.equal(codexHookDecision(edit, { env: call.env })?.hookSpecificOutput.permissionDecision, 'deny');
      }
      assert.match(run(call, hook, main, 'git commit -m blocked'), /commit in a worktree/);
      assert.match(run(call, hook, main, 'git update-ref refs/heads/master HEAD'), /commit in a worktree/);
    }
  }
});

test('B1 PATH handles expanded argv, fails closed and drops the shim across roles', { skip: !posix }, () => {
  const env = agentEnv('fixture', { labels: { role: 'brainstorm' } }, base);
  const touch = (file, e = env) => spawnSync('touch', [file], { cwd: main, env: e, encoding: 'utf8' });
  assert.match(touch('server/new').stderr, /source-guard R17/);
  assert.equal(existsSync(join(main, 'server/new')), false);
  assert.equal(touch('docs/plan').status, 0);
  assert.equal(touch(join(linked, 'src/new')).status, 0);
  assert.equal(touch('docs/no', { ...env, VS_SOURCE_NODE: join(root, 'missing') }).status, 77);
  assert.equal(touch('server/new', agentEnv('next', { role: 'worker' }, env)).status, 0);
});

// Set up all trusted directories before the first Git check snapshots them.
const home = join(root, 'account');
const trusted = [join(temp, 'vs-test-tmp'), join(temp, 'vibesquad-tmp'), join(home, '.vibesquad/scratch')];
if (posix) {
  for (const dir of trusted) mkdirSync(dir, { recursive: true });
  symlinkSync(temp, join(home, '.cache'));
}

test('B1 and R17 ignore caller-selected home and temp roots', { skip: !posix }, t => {
  t.mock.method(os, 'userInfo', () => ({ homedir: home }));
  assert.equal(isScratchRepo('/tmp'), false);
  const fake = join(root, 'fake');
  const repo = join(fake, '.cache', 'vs-test-tmp', 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  assert.equal(isScratchRepo(repo, { HOME: fake }), false);
  assert.equal(isScratchRepo(repo, { USERPROFILE: fake }), false);
  const args = ['reset', '--hard'];
  const env = agentEnv('fixture', { role: 'lead' }, base);
  env.VS_SOURCE_NODE = fixtureNode(home);
  for (const parent of [join(home, 'projects'), join(home, 'work')]) {
    const cwd = join(parent, 'VibeSquad');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    const spoofed = { HOME: fake, TMPDIR: parent, VIBESQUAD_SCRATCH_DIR: parent };
    const result = spawnSync('git', args, { cwd, env: { ...env, ...spoofed }, encoding: 'utf8' });
    assert.equal(result.status, 77, result.stderr);
    assert.match(result.stderr, /R17/);
    for (const extra of [spoofed, { HOME: '/tmp/fake', TMPDIR: parent }, { VS_TEST_TMPDIR: parent }, { TMP: parent }, { TEMP: parent }]) {
      const opts = { cwd, env: { ...base, ...extra } };
      assert.match(sourceArgvRefusal('git', args, opts), /R17/);
      assert.equal(gitArgvViolation(args, opts)?.root, cwd);
    }
  }
});

test('Git PATH gates resolve linked cache roots, projects and checkout paths', { skip: !posix }, t => {
  t.mock.method(os, 'userInfo', () => ({ homedir: home }));
  const check = (cwd, allowed) => {
    const opts = { cwd: root, env: base };
    const args = ['-C', cwd, 'reset', '--hard'];
    assert.equal(sourceArgvRefusal('git', args, opts) === null, allowed, cwd);
    assert.equal(gitArgvViolation(args, opts) === null, allowed, cwd);
  };
  for (const dir of trusted) {
    const repo = join(dir, 'throwaway');
    mkdirSync(join(repo, '.git'), { recursive: true });
    assert.equal(isScratchRepo(dir), false);
    check(repo, true);
    assert.match(sourceCommandRefusal('git reset --hard', { cwd: repo, env: base }), /R17/);
    const link = join(repo, 'outside');
    symlinkSync(join(main, 'src'), link);
    check(link, false);
    check(link + '/..', false);
    for (const file of [link + '/new', link + '/../src/new']) {
      assert.match(sourceArgvRefusal('touch', [file], { cwd: root, env: base }), /R17/);
    }
  }
  // Changing the cache link after initialization cannot bless a new checkout.
  const other = join(home, 'other');
  const repo = join(other, 'vs-test-tmp', 'source');
  mkdirSync(join(repo, '.git'), { recursive: true });
  renameSync(join(home, '.cache'), join(home, 'original-cache'));
  symlinkSync(other, join(home, '.cache'));
  check(repo, false);
  if (existsSync(join(home, 'projects'))) renameSync(join(home, 'projects'), join(home, 'original-projects'));
  symlinkSync(join(temp, 'vs-test-tmp'), join(home, 'projects'));
  check(join(temp, 'vs-test-tmp', 'throwaway'), false);
  check(join(home, 'projects', 'throwaway'), false);
});

test('B1 file-backed git apply preserves docs-only changes and checks both sides of a rename', () => {
  writeFileSync(join(main, 'review.patch'), 'diff --git a/docs/a b/docs/a\n--- a/docs/a\n+++ b/docs/a\n');
  const apply = () => sourceCommandRefusal('git apply review.patch', { cwd: main });
  assert.equal(apply(), null);
  writeFileSync(join(main, 'review.patch'), 'diff --git a/docs/a b/src/a\nrename from docs/a\nrename to src/a\n');
  assert.match(apply(), /R17/);
});

test('B1 direct edits, patches, shell composition, destination checkout and merge boundary', () => {
  for (const cmd of [`node -e 'fs.writeFileSync("src/x", data)'`,
    "python3 - <<'PY'\nPath('server/y').write_text('hello')\nPY", 'git reset --hard', 'git checkout -- .', `(cd "${linked}" && true); echo x >src/y`, 'cd src && echo x >>new', 'tee server/a', 'sed -i s/a/b/ runner/x', 'git restore src/a',
    'git merge --ff-only topic && touch src/x', 'git merge topic >src/log', 'cp docs/a src/a',
    'apply_patch <<\'PATCH\'\n*** Update File: src/x\nPATCH', "sh -c 'echo x > src/a'",
    ...(posix ? ['touch docs/alias/new'] : [])]) assert.match(sourceCommandRefusal(cmd, { cwd: main }), /R17/, cmd);
  for (const cmd of ['git merge --ff-only topic', 'git diff -- src/file', 'cat src/x >docs/log',
    'cp src/a briefs/a', 'echo "write > src/a" > docs/plan', `cd "${linked}" && touch src/a`]) {
    assert.equal(sourceCommandRefusal(cmd, { cwd: main }), null, cmd);
  }
  assert.match(sourceCommandRefusal(`echo x > "${main}/server/x"`, { cwd: linked }), /R17/);
  for (const tool of [{ tool_name: 'Edit', tool_input: { file_path: 'src/x' } },
    { name: 'write_to_file', args: { TargetFile: 'server/x' } },
    { kind: 'edit', locations: [{ path: 'runner/x' }] },
    { tool_name: 'apply_patch', tool_input: { input: '*** Move to: src/x' } }]) {
    assert.match(sourceToolRefusal(tool, main), /R17/);
    assert.equal(sourceToolRefusal(tool, linked), null);
  }
  if (posix) {
    const safeNote = join(linked, 'note.txt');
    const spaceLink = join(linked, 'note.txt ');
    const leadLink = join(linked, ' note.txt');
    writeFileSync(safeNote, 'ok');
    symlinkSync(join(main, 'src/a'), spaceLink);
    symlinkSync(join(main, 'src/a'), leadLink);
    assert.match(grokLeadToolRefusal({ kind: 'move', rawInput: { source: safeNote, destination: spaceLink } }, linked) ?? '', /R17/);
    assert.match(grokLeadToolRefusal({ kind: 'move', rawInput: { source: safeNote, destination: ' note.txt' } }, linked) ?? '', /R17/);
    assert.match(sourceToolRefusal({ tool_name: 'apply_patch', tool_input: { input: `*** Update File: ${spaceLink}\n` } }, linked) ?? '', /R17/);
    assert.equal(grokLeadToolRefusal({ kind: 'move', rawInput: { source: safeNote, destination: join(linked, 'note2.txt') } }, linked), null);
    assert.equal(sourceToolRefusal({ tool_name: 'apply_patch', tool_input: { input: `*** Update File: ${safeNote}\r\n` } }, linked), null);
  }
});

test('1219C-G grok r5 L1: Implement and Lead keep chmod/ln/link and computed or appended operands in their worktree and scratch', () => {
  const scratch = join(root, 'scratch-unit');
  mkdirSync(scratch, { recursive: true });
  const implement = (command, cwd) => workerToolRefusal({ kind: 'execute', rawInput: { command } }, cwd, { ...base, VS_ROLE: 'worker' });
  const lead = (command, cwd) => sourceCommandRefusal(command, { cwd, env: { ...base, VS_ROLE: 'lead' } });
  for (const cwd of [linked, scratch]) {
    for (const command of ['chmod +x src/a.sh', 'chmod -R u+w src', 'ln src/a src/b', 'ln -sf ../a src/c', 'link src/a src/d', 'cp -l src/a src/e',
      // The r5 forms a read-only Review refuses stay allowed for literal targets in the worker's own tree.
      '$(echo chmod) +x src/a.sh', 'echo src/a | xargs rm -f', 'echo src/a | xargs chmod +x', 'find src -name "*.sh" -exec chmod +x {} \\;',
      'find src -name "*.tmp" -delete', 'eval "$(echo chmod) +x src/a.sh"',
      // r6: the read allowlist for xargs / find -exec and the stdbuf unwrap are Review-only too.
      'echo src/a.sh | xargs -I{} sh -c "chmod +x {}"', 'echo of=src/a | xargs dd', 'find src -exec my-tool {} +', 'stdbuf -oL chmod +x src/a.sh']) {
      assert.equal(implement(command, cwd), null, `implement ${cwd}: ${command}`);
      assert.equal(lead(command, cwd), null, `lead ${cwd}: ${command}`);
    }
  }
  // The Lead's R17 guard still refuses the literal forms in the main checkout.
  for (const command of ['chmod +x src/a.sh', 'ln src/a src/b', 'link src/a src/d', 'stdbuf -oL chmod +x src/a.sh']) assert.match(lead(command, main) ?? '', /R17/, command);
});

test('idea-2897 r12: Implement and Lead keep cwd tracking and relative writes; the Review write allowlist is Review-only', () => {
  const scratch = join(root, 'scratch-unit');
  mkdirSync(scratch, { recursive: true });
  const implement = (command, cwd) => workerToolRefusal({ kind: 'execute', rawInput: { command } }, cwd, { ...base, VS_ROLE: 'worker' });
  const lead = (command, cwd) => sourceCommandRefusal(command, { cwd, env: { ...base, VS_ROLE: 'lead' } });
  for (const cwd of [linked, scratch]) {
    for (const command of ['echo x > out.txt', 'cd src && echo x > a', 'cd /tmp && cd - && echo x > src/a', 'pushd src && pushd && echo x > a',
      'pushd src && popd +1', 'CDPATH=/tmp cd src && echo x > a', 'HOME=/tmp npm test', 'TMPDIR=/tmp npm test', 'echo x > ~-/a', 'echo x > /tmp/vs-r12']) {
      assert.equal(implement(command, cwd), null, `implement ${cwd}: ${command}`);
      assert.equal(lead(command, cwd), null, `lead ${cwd}: ${command}`);
    }
  }
  // The Lead's R17 guard still follows a literal cd into the main checkout.
  assert.match(lead('cd src && echo x > a', main) ?? '', /R17/);
  assert.match(lead(`cd "${main}" && echo x > server/x`, linked) ?? '', /R17/);
});

for (const name of ['write_file', 'edit_file']) test('H1 agy ' + name, () => {
  const toolCall = { name, args: { Path: 'src/new.js' } };
  const env = { VS_ROLE: 'brainstorm' };
  assert.match(sourceToolRefusal(toolCall, main), /R17/);
  assert.equal(agyHookDecision({ cwd: main, toolCall }, { env })?.decision, 'deny');
  assert.equal(agyHookDecision({ cwd: linked, toolCall }, { env }), null);
  assert.equal(agyHookDecision({ cwd: main, toolCall }, { env: { VS_ROLE: 'worker' } }), null);
});

test('M2 dangling symlinks', { skip: !posix }, () => {
  symlinkSync('../src/new.js', join(main, 'docs/dangling'));
  symlinkSync('dangling', join(main, 'docs/chain'));
  for (const name of ['dangling', 'chain']) assert.match(sourceCommandRefusal('echo > docs/' + name, { cwd: main }), /R17/);
});

test('L1 Git Bash cwd', { skip: posix }, () => {
  const cwd = main.replaceAll('\\', '/').replace(/^([a-z]):/i, '/$1');
  assert.match(sourceToolRefusal({ name: 'edit', args: { path: 'server/x' } }, cwd), /R17/);
});

for (const [id, { commandHook, editPermissionConfig: key }] of Object.entries(PROVIDERS)) {
  if (!key) continue;
  test('M3 ' + id + ' relative and physical edit rules', { skip: !posix }, () => {
    const alias = join(root, id + '-alias');
    const sub = join(root, id + '-sub');
    symlinkSync(main, alias);
    symlinkSync(join(main, 'docs'), sub);
    const rules = cwd => JSON.parse(launch(id, commandHook, 'lead', cwd).env[key] || '{}').permission?.edit ?? {};
    for (const cwd of [main, alias, sub]) {
      const edit = rules(cwd);
      for (const dir of ['runner', 'server', 'src']) {
        assert.equal(edit[dir + '/*'], 'deny');
        assert.equal(edit[join(main, dir, '*')], 'deny');
        if (cwd === alias) assert.equal(edit[join(alias, dir, '*')], 'deny');
      }
    }
    assert.equal(rules(linked)['src/*'], undefined);
  });
}

for (const command of [
  'env -u VS_ROLE touch src/x', 'env -i command -p touch src/x', 'env -C src touch x',
  'sudo -u guest touch src/x', 'exec -a label touch src/x',
]) test('H2 ' + command, () => assert.match(sourceCommandRefusal(command, { cwd: main }), /R17/));

test('H2 shim without VS_ROLE', { skip: !posix }, () => {
  const env = agentEnv('fixture', { role: 'lead' }, base);
  const result = spawnSync('env', ['-u', 'VS_ROLE', 'touch', 'src/env'], { cwd: main, env, encoding: 'utf8' });
  assert.match(result.stderr, /R17/);
  assert.equal(existsSync(join(main, 'src/env')), false);
});

test('H2 drain without VS_ROLE', { skip: !posix }, () => {
  const [id] = Object.entries(PROVIDERS).find(([, p]) => p.commandHook === 'drain');
  const call = launch(id, 'drain', 'lead');
  delete call.env.VS_ROLE;
  assert.match(run(call, 'drain', main, 'touch src/x'), /R17/);
});

for (const command of [
  "eval 'echo hi > src/x'", "sh -c -- 'touch runner/x'", "bash -ec -o pipefail -- 'touch server/x'",
  "zsh -c -- 'touch src/x'", 'echo hi >& src/x', 'echo hi &>src/x',
]) test('H3 ' + command, () => assert.match(sourceCommandRefusal(command, { cwd: main }), /R17/));

test('H3 preserve descriptor duplication, literal text and scoped cwd', () => {
  for (const command of ['echo hi >&2', 'cat src/x 2>&1', 'echo ">& src/x"', 'env -C src true && touch docs/x']) {
    assert.equal(sourceCommandRefusal(command, { cwd: main }), null);
  }
});

for (const command of [
  'cp -tsrc docs/a', 'mv -tsrc docs/a', 'mv --target-directory=src docs/a', 'cp --target-directory=src docs/a',
  'install -d src/a docs/b', 'install -Dtsrc docs/a', 'install -D docs/a server/a',
]) test('M1 ' + command, () => {
  const [cmd, ...args] = command.split(' ');
  assert.match(sourceArgvRefusal(cmd, args, { cwd: main }), /R17/);
  assert.equal(sourceArgvRefusal(cmd, args, { cwd: linked }), null);
});

for (const command of [
  "git -c alias.w='!echo x > src/x' w", "git -c alias.w='checkout -f' w",
  'git checkout -f', 'git checkout -f HEAD', 'git checkout-index -a', 'git checkout-index -af',
  'git checkout --pathspec-from-file=docs/paths', 'git restore --pathspec-from-file docs/list',
  'git rm -f --ignore-unmatch -- --cached src/x', 'git clean -fd -e -n', 'git clean -fd -en',
  'git rm --pathspec-from-file --cached', 'git apply --exclude --cached docs/missing.patch',
  'git checkout-index --all', 'git checkout-index --stdin',
  'git stash pop', 'git stash apply', 'git cherry-pick topic', 'git revert HEAD', 'git rebase main', 'git am docs/patch',
  'git apply -- --cached src/patch', 'git restore -- :/server/x', 'git restore -- ":(top)src/x"',
  'git restore -- src/x', 'git restore -- .', 'git restore -- "*"',
]) test('H4 ' + command, () => {
  assert.match(sourceCommandRefusal(command, { cwd: main }), /R17/);
  assert.equal(sourceCommandRefusal(command, { cwd: linked }), null);
});

test('H4 main merge, docs and read-only Git operations', () => {
  for (const command of ['git merge --ff-only topic', 'git clean -fdn', 'git rm --cached src/x',
    'git clean -fd docs', 'git restore -- "docs/*"', 'git checkout -- docs/a', 'git restore docs/a', 'git stash list', 'git stash show']) {
    assert.equal(sourceCommandRefusal(command, { cwd: main }), null, command);
  }
});

test('H4 Git work tree set by a command wrapper', () => {
  assert.match(sourceCommandRefusal(`env GIT_WORK_TREE="${main}" git checkout -f`, { cwd: linked }), /R17/);
  assert.equal(sourceCommandRefusal(`env GIT_WORK_TREE="${linked}" git checkout -f`, { cwd: main }), null);
});

test('H4 git shim checks inline aliases', { skip: !posix }, () => {
  const env = agentEnv('fixture', { role: 'lead' }, base);
  env.VS_SOURCE_NODE = fixtureNode(root);
  const result = spawnSync('git', ['-c', 'alias.w=checkout -f', 'w'], { cwd: main, env, encoding: 'utf8' });
  assert.match(result.stderr, /R17/);
});

for (const [cmd, ...args] of [['git', 'status', '--short'], ['git', 'diff', '--stat'], ['git', 'log', '-1'], ['sed', 's/a/b/']]) {
  test('L2 no Node for ' + [cmd, ...args].join(' '), { skip: !posix }, () => {
    const env = agentEnv('fixture', { role: 'lead' }, { ...base });
    env.VS_SOURCE_NODE = join(root, 'missing');
    const run = argv => spawnSync(cmd, argv, { env, encoding: 'utf8', input: 'a\n' });
    assert.equal(run(args).status, 0);
    assert.equal(run(cmd === 'git' ? ['restore', '--help'] : ['-i', 's/a/b/']).status, 77);
  });
}

test('idea-2997: git --output and format-patch -o/--output-directory refuse writes into main source dirs', () => {
  const refusedInMain = [
    ['diff', '--output=src/x.mjs'],
    ['diff', '--output', 'src/x.mjs'],
    ['log', '--output=server/x.mjs'],
    ['log', '--output', 'server/x.mjs'],
    ['format-patch', '-o', 'runner', '-1'],
    ['format-patch', '-orunner', '-1'],
    ['format-patch', '--output-directory=src', '-1'],
    ['format-patch', '--output-directory', 'server', '-1'],
    ['archive', '-o', 'src/a.tar', 'HEAD'],
    ['archive', '--output=server/a.tar', 'HEAD'],
  ];
  for (const args of refusedInMain) {
    assert.match(sourceArgvRefusal('git', args, { cwd: main }) ?? '', /R17/, `argv main: git ${args.join(' ')}`);
    assert.match(sourceCommandRefusal(`git ${args.join(' ')}`, { cwd: main }) ?? '', /R17/, `cmd main: git ${args.join(' ')}`);
    assert.equal(sourceArgvRefusal('git', args, { cwd: linked }), null, `argv linked: git ${args.join(' ')}`);
    assert.equal(sourceCommandRefusal(`git ${args.join(' ')}`, { cwd: linked }), null, `cmd linked: git ${args.join(' ')}`);
  }
  const refusedFromLinked = [
    ['diff', `--output=${join(main, 'src', 'x.mjs')}`],
    ['log', '--output', join(main, 'server', 'x.mjs')],
    ['format-patch', '-o', join(main, 'runner'), '-1'],
    ['format-patch', `-o${join(main, 'runner')}`, '-1'],
    ['format-patch', `--output-directory=${join(main, 'src')}`, '-1'],
    ['format-patch', '--output-directory', join(main, 'server'), '-1'],
  ];
  for (const args of refusedFromLinked) {
    assert.match(sourceArgvRefusal('git', args, { cwd: linked }) ?? '', /R17/, `argv linked->main: git ${args.join(' ')}`);
    const quoted = args.map(a => (a.includes(' ') ? `"${a}"` : a)).join(' ');
    assert.match(sourceCommandRefusal(`git ${quoted}`, { cwd: linked }) ?? '', /R17/, `cmd linked->main: git ${quoted}`);
  }
  const allowed = [
    ['diff', '--output=docs/out.diff'],
    ['log', '--output', join(root, 'log.txt')],
    ['format-patch', '-o', 'docs', '-1'],
    ['format-patch', '-o', join(root, 'patches'), '-1'],
    ['format-patch', `--output-directory=${join(root, 'patches')}`, '-1'],
    ['diff', '--', '--output=src/x.mjs'],
  ];
  for (const args of allowed) {
    assert.equal(sourceArgvRefusal('git', args, { cwd: main }), null, `allowed main: git ${args.join(' ')}`);
  }
});

test('idea-3011: worker guard refuses pkill, killall, wrapped forms and kill $(pgrep), allows kill <pid>', { skip: !posix }, () => {
  const runWorker = command => workerToolRefusal({ tool_name: 'Bash', tool_input: { command } }, linked, { ...base, VS_ROLE: 'worker' });
  const refused = [
    "pkill -f 'node --test test/'",
    'pkill node',
    'pkill -9 -f server',
    'killall node',
    'killall -9 chromium',
    '/usr/bin/pkill -f node',
    '/usr/bin/killall node',
    "sh -c \"pkill -f 'node --test'\"",
    "bash -lc 'killall node'",
    "eval 'pkill -f test'",
    'env pkill -f node',
    'env -i command pkill node',
    'timeout 5 pkill node',
    'echo node | xargs pkill',
    'echo node | xargs -r killall -9',
    "kill $(pgrep -f 'node --test')",
    'kill -9 $(pidof node)',
    'kill `pgrep node`',
    "pgrep -f 'node --test' | xargs kill",
    'pgrep node | grep -v 1 | xargs -r kill -9',
    'pidof node | xargs kill',
    'ps aux | grep node | awk "{print $2}" | xargs kill -9',
    'ps -ef | grep server | xargs kill',
    'kill $(ps aux | grep node | awk "{print $2}")',
    'lsof -t -i :4180 | xargs kill',
    'lsof -ti :4180 | xargs -r kill -9',
    'kill $(lsof -ti :4180)',
    'fuser -k 4180/tcp',
    'fuser -km /tmp/app',
    'fuser --kill 4180/tcp',
    'for p in $(pgrep -f node); do kill $p; done',
    'for p in $(lsof -ti :4180); do kill -9 "$p"; done',
    'pgrep -f node | while read p; do kill $p; done',
    'lsof -t -i :4180 | while read -r p; do kill "$p"; done',
    'ps aux | grep node | while read u p rest; do kill $p; done',
    'true && pkill node',
    '(killall node)',
  ];
  for (const command of refused) {
    const why = runWorker(command);
    assert.match(why ?? '', /kill <pid>/i, `should refuse: ${command}`);
  }
  const allowed = [
    'kill 12345',
    'kill -9 12345',
    'kill -TERM 12345 67890',
    'kill -0 12345',
    'kill "$PID"',
    'kill $(cat server.pid)',
    'pgrep -f node',
    'lsof -i :4180',
    'fuser 4180/tcp',
    'ps aux | grep node',
    'for p in 123 456; do kill $p; done',
    'echo "pkill -f node"',
    'git commit -m "refuse pkill and killall"',
    'echo 12345 | xargs kill',
    'pkill --help',
    'pkill --version',
    'killall --version',
  ];
  for (const command of allowed) {
    assert.equal(runWorker(command), null, `should allow: ${command}`);
  }
  // PATH shim with stub binaries (never executes real pkill/killall).
  const stubDir = join(root, 'kill-stubs');
  const marker = join(root, 'kill-stub-called');
  mkdirSync(stubDir, { recursive: true });
  for (const bin of ['pkill', 'killall']) {
    const stub = join(stubDir, bin);
    writeFileSync(stub, `#!/bin/sh\necho "$0 $*" >> "${marker}"\n`, { mode: 0o755 });
  }
  const workerEnv = agentEnv('fixture-3011', { role: 'worker' }, { ...base, PATH: `${stubDir}:${base.PATH}` });
  for (const [cmd, args] of [['pkill', ['-f', 'node --test test/']], ['killall', ['node']]]) {
    const res = spawnSync(cmd, args, { cwd: linked, env: workerEnv, encoding: 'utf8' });
    assert.equal(res.status, 77, `${cmd} ${args.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /kill <pid>/i);
  }
  assert.equal(existsSync(marker), false, 'stub pkill/killall must not run on refused invocations');
  for (const cmd of ['pkill', 'killall']) {
    const res = spawnSync(cmd, ['--version'], { cwd: linked, env: workerEnv, encoding: 'utf8' });
    assert.equal(res.status, 0, `${cmd} --version: ${res.stderr}`);
  }
  assert.equal(existsSync(marker), true, 'stub pkill/killall should run for --version');
});
