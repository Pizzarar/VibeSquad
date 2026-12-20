// idea-2832 / idea-2943 (Slice 1/3): env/printenv redacting shims + Review worker agentEnv read-only shim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ENV_SHIM_MARKER, envPlan, isSecretEnvName, isSecretValue, printenvPlan, realBinary, redactEnvLine } from '../runner/env-redact.mjs';
import { applyReadOnlyGitShim, envShimText, isReviewProfile, readOnlyGitShimDir } from '../runner/git-guard.mjs';
import { agentEnv } from '../runner/runner.mjs';

const REDACTED = '<redacted by VibeSquad Review>';

test('redactEnvLine, isSecretEnvName and isSecretValue redact secrets by name, shape, and URL password', () => {
  assert.equal(isSecretEnvName('VS_AGENT_TOKEN'), true);
  assert.equal(isSecretEnvName('OPENAI_API_KEY'), true);
  assert.equal(isSecretEnvName('GITHUB_PAT'), true);
  assert.equal(isSecretEnvName('HOME'), false);
  assert.equal(isSecretEnvName('NODE_ENV'), false);

  assert.equal(isSecretValue('sk-1234567890abcdef'), true);
  assert.equal(isSecretValue('ghp_abc123def456'), true);
  assert.equal(isSecretValue('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig'), true);
  assert.equal(isSecretValue('/home/u'), false);

  assert.equal(redactEnvLine('VS_AGENT_TOKEN=tok-secret'), `VS_AGENT_TOKEN=${REDACTED}`);
  assert.equal(redactEnvLine('CUSTOM_VAR=sk-live-secret'), `CUSTOM_VAR=${REDACTED}`);
  assert.equal(redactEnvLine('HOME=/home/u'), 'HOME=/home/u');
  assert.equal(
    redactEnvLine('PROXY_URL=https://user:s3cr3t@proxy.internal:8080/path'),
    'PROXY_URL=https://user:<redacted>@proxy.internal:8080/path',
  );
  assert.equal(redactEnvLine('NO_EQUALS'), 'NO_EQUALS');
});

test('envPlan: dumps redacted env, handles flags, delegates commands, fails closed on bad options', () => {
  const base = {
    HOME: '/home/u',
    NODE_ENV: 'test',
    VS_AGENT_TOKEN: 'tok-live-123',
    OPENAI_API_KEY: 'sk-proj-secret',
    CUSTOM_VAR: 'ghp_1234567890',
    PROXY_URL: 'https://user:pass@proxy.internal:8080/path',
  };

  const dump = envPlan([], base);
  assert.equal(dump.run, undefined);
  assert.equal(dump.status, 0);
  assert.match(dump.out, /^HOME=\/home\/u$/m);
  assert.match(dump.out, /^NODE_ENV=test$/m);
  assert.match(dump.out, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^OPENAI_API_KEY=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^CUSTOM_VAR=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^PROXY_URL=https:\/\/user:<redacted>@proxy\.internal:8080\/path$/m);
  assert.doesNotMatch(dump.out, /tok-live-123|sk-proj-secret|ghp_1234567890|user:pass@/);

  assert.equal(envPlan(['-0'], { HOME: '/h' }).out, 'HOME=/h\0');
  assert.equal(envPlan(['--null'], { HOME: '/h' }).out, 'HOME=/h\0');
  assert.equal(envPlan(['-i', 'FOO=bar', 'API_KEY=xyz'], base).out, `FOO=bar\nAPI_KEY=${REDACTED}\n`);
  assert.equal(envPlan(['-', 'FOO=bar'], base).out, 'FOO=bar\n');
  assert.doesNotMatch(envPlan(['-u', 'NODE_ENV'], base).out, /NODE_ENV/);
  assert.doesNotMatch(envPlan(['--unset=NODE_ENV'], base).out, /NODE_ENV/);
  assert.doesNotMatch(envPlan(['-uNODE_ENV'], base).out, /NODE_ENV/);
  assert.ok(envPlan(['-C', '/tmp'], { HOME: '/h' }).out.includes('HOME=/h'));
  assert.ok(envPlan(['--chdir=/tmp', '-v'], { HOME: '/h' }).out.includes('HOME=/h'));
  assert.ok(envPlan(['--'], { HOME: '/h' }).out.includes('HOME=/h'));

  // Command invocation delegates to real env
  assert.deepEqual(envPlan(['FOO=1', 'node', '-v'], base), { run: true });
  assert.deepEqual(envPlan(['--', 'ls'], base), { run: true });
  assert.deepEqual(envPlan(['--', 'FOO=bar', 'node', '-v'], base), { run: true });
  assert.deepEqual(envPlan(['--', '-i'], base), { run: true });

  // Unrecognized options and missing option arguments fail closed (never delegate)
  for (const args of [['--help'], ['-S', 'echo hi'], ['--default-signal=PIPE'], ['-i0'], ['-u'], ['--unset'], ['-C'], ['--chdir']]) {
    const p = envPlan(args, base);
    assert.equal(p.run, undefined, `env ${args.join(' ')} must not delegate`);
    assert.equal(p.out, '');
    assert.equal(p.status, 125, `env ${args.join(' ')} status`);
    assert.match(p.err ?? '', /vs env-redact/);
  }
});

test('envPlan: env -- FOO=bar assignment-only operands redact inside shim without delegating', () => {
  const base = {
    HOME: '/home/u',
    VS_AGENT_TOKEN: 'tok-live-123',
  };

  const p1 = envPlan(['--', 'FOO=bar'], base);
  assert.equal(p1.run, undefined);
  assert.equal(p1.status, 0);
  assert.match(p1.out, /^HOME=\/home\/u$/m);
  assert.match(p1.out, /^FOO=bar$/m);
  assert.match(p1.out, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
  assert.doesNotMatch(p1.out, /tok-live-123/);

  const p2 = envPlan(['-i', '--', 'FOO=bar', 'API_KEY=secretval'], base);
  assert.equal(p2.run, undefined);
  assert.equal(p2.status, 0);
  assert.equal(p2.out, `FOO=bar\nAPI_KEY=${REDACTED}\n`);

  const p3 = envPlan(['-u', 'HOME', '--', 'BAR=1'], base);
  assert.equal(p3.run, undefined);
  assert.equal(p3.status, 0);
  assert.doesNotMatch(p3.out, /^HOME=/m);
  assert.match(p3.out, /^BAR=1$/m);
  assert.match(p3.out, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
});

test('printenvPlan: dumps redacted env, looks up named vars, fails closed on unknown options', () => {
  const base = {
    HOME: '/home/u',
    VS_AGENT_TOKEN: 'tok-live-123',
    CUSTOM_VAR: 'sk-secret-value',
    PROXY_URL: 'https://u:pw@host.internal/p',
  };

  const peAll = printenvPlan([], base);
  assert.equal(peAll.status, 0);
  assert.equal(peAll.run, undefined);
  assert.match(peAll.out, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
  assert.doesNotMatch(peAll.out, /tok-live-123|sk-secret-value|u:pw@/);

  const peDash = printenvPlan(['--'], base);
  assert.equal(peDash.status, 0);
  assert.match(peDash.out, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);

  const peDashName = printenvPlan(['--', 'VS_AGENT_TOKEN'], base);
  assert.equal(peDashName.status, 0);
  assert.equal(peDashName.out, `${REDACTED}\n`);

  const peMix = printenvPlan(['HOME', 'VS_AGENT_TOKEN', 'CUSTOM_VAR', 'PROXY_URL', 'MISSING'], base);
  assert.equal(peMix.status, 1);
  assert.equal(peMix.out, `/home/u\n${REDACTED}\n${REDACTED}\nhttps://u:<redacted>@host.internal/p\n`);

  assert.deepEqual(printenvPlan(['-0', 'HOME'], base), { out: '/home/u\0', status: 0 });

  for (const args of [['--help'], ['-x'], ['--unknown']]) {
    const p = printenvPlan(args, base);
    assert.equal(p.run, undefined, `printenv ${args.join(' ')} must not delegate`);
    assert.equal(p.out, '');
    assert.equal(p.status, 2);
    assert.match(p.err ?? '', /vs env-redact/);
  }
});

test('live env/printenv shims in readOnlyGitShimDir redact secrets, delegate commands, and fail closed', { skip: process.platform === 'win32' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vs-env-redact-live-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dir = readOnlyGitShimDir({ root, execPath: process.execPath });
  assert.deepEqual(readdirSync(dir).sort(), ['env', 'git', 'printenv']);
  for (const name of ['env', 'git', 'printenv']) {
    assert.equal(statSync(join(dir, name)).mode & 0o777, 0o555, `${name} shim mode`);
  }
  assert.ok(readFileSync(join(dir, 'env'), 'utf8').includes(ENV_SHIM_MARKER));
  assert.ok(readFileSync(join(dir, 'printenv'), 'utf8').includes(ENV_SHIM_MARKER));
  assert.equal(readFileSync(join(dir, 'env'), 'utf8'), envShimText('env', { execPath: process.execPath }));

  const env = applyReadOnlyGitShim({
    PATH: process.env.PATH,
    HOME: '/home/test-u',
    VS_AGENT_TOKEN: 'tok-live-secret-999',
    OPENAI_API_KEY: 'sk-live-secret-888',
    SAFE_VAR: 'hello-world',
  }, { root, execPath: process.execPath });

  // realBinary skips our shim dir and finds the real system env
  const realEnv = realBinary('env', env);
  assert.ok(realEnv && !realEnv.startsWith(dir), `realBinary('env') should skip shim dir (got ${realEnv})`);

  // Live `env` dump redacts secrets
  const rEnv = spawnSync('sh', ['-c', 'env'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(rEnv.status, 0, rEnv.stderr);
  assert.match(rEnv.stdout, /^SAFE_VAR=hello-world$/m);
  assert.match(rEnv.stdout, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
  assert.match(rEnv.stdout, /^OPENAI_API_KEY=<redacted by VibeSquad Review>$/m);
  assert.doesNotMatch(rEnv.stdout, /tok-live-secret-999|sk-live-secret-888/);

  // Live `env -- FOO=bar` assignment-only redacts inside shim
  const rAssign = spawnSync('sh', ['-c', 'env -- FOO=bar'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(rAssign.status, 0, rAssign.stderr);
  assert.match(rAssign.stdout, /^FOO=bar$/m);
  assert.match(rAssign.stdout, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
  assert.doesNotMatch(rAssign.stdout, /tok-live-secret-999/);

  // Live `env --help` fails closed
  const rBadEnv = spawnSync('sh', ['-c', 'env --help'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(rBadEnv.status, 125);
  assert.equal(rBadEnv.stdout, '');
  assert.match(rBadEnv.stderr, /vs env-redact/);

  // Live `env FOO=bar <cmd>` delegates to real env
  const rRun = spawnSync('sh', ['-c', `env FOO=from-env "${process.execPath}" -e "process.stdout.write(process.env.FOO)"`], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(rRun.status, 0, rRun.stderr);
  assert.equal(rRun.stdout, 'from-env');

  // Live `printenv` redacts secrets
  const rPe = spawnSync('sh', ['-c', 'printenv SAFE_VAR VS_AGENT_TOKEN'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(rPe.status, 0, rPe.stderr);
  assert.equal(rPe.stdout, `hello-world\n${REDACTED}\n`);

  // Live `printenv --help` fails closed
  const rBadPe = spawnSync('sh', ['-c', 'printenv --help'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(rBadPe.status, 2);
  assert.equal(rBadPe.stdout, '');
  assert.match(rBadPe.stderr, /vs env-redact/);
});

test('agentEnv: drops inherited VS_GIT_READ_ONLY, installs read-only shims for Review/UX Review workers, and fails closed', { skip: process.platform === 'win32' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vs-agent-env-ro-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(isReviewProfile('Review'), true);
  assert.equal(isReviewProfile('UX Review'), true);
  assert.equal(isReviewProfile('ux-review'), true);
  assert.equal(isReviewProfile('Review - Gemini'), true);
  assert.equal(isReviewProfile('UX Reviewer - Opus'), true);
  assert.equal(isReviewProfile('Implement'), false);
  assert.equal(isReviewProfile('Pre-check'), false);

  const base = { PATH: '/usr/bin:/bin', HOME: '/home/u', VS_GIT_READ_ONLY: '1' };

  // Non-Review worker drops inherited VS_GIT_READ_ONLY
  const implEnv = agentEnv('rn-impl', { role: 'worker', profile: 'Implement' }, base, { readOnlyShimOpts: { root } });
  assert.equal(implEnv.VS_GIT_READ_ONLY, undefined);
  assert.equal(implEnv.GIT_OPTIONAL_LOCKS, undefined);

  // Lead drops inherited VS_GIT_READ_ONLY
  const leadEnv = agentEnv('rn-lead', { role: 'lead', profile: 'Review' }, base, { readOnlyShimOpts: { root } });
  assert.equal(leadEnv.VS_GIT_READ_ONLY, undefined);

  // Review and UX Review workers get read-only shim first on PATH + VS_GIT_READ_ONLY=1 + GIT_OPTIONAL_LOCKS=0
  for (const meta of [
    { role: 'worker', profile: 'Review' },
    { role: 'worker', profile: 'UX Review' },
    { role: 'worker', labels: { profile: 'ux-review' } },
    { role: 'worker', profile: 'Review - Gemini' },
  ]) {
    const revEnv = agentEnv('rn-rev', meta, { PATH: '/usr/bin:/bin', HOME: '/home/u' }, { readOnlyShimOpts: { root } });
    assert.equal(revEnv.VS_GIT_READ_ONLY, '1', JSON.stringify(meta));
    assert.equal(revEnv.GIT_OPTIONAL_LOCKS, '0', JSON.stringify(meta));
    const firstPath = revEnv.PATH.split(':')[0];
    assert.ok(firstPath.startsWith(root), `shim dir should be first on PATH (got ${firstPath})`);
    assert.deepEqual(readdirSync(firstPath).sort(), ['env', 'git', 'printenv']);
  }

  // Fail closed: throws when the read-only shim cannot be written
  const blockingFile = join(root, 'not-a-dir');
  writeFileSync(blockingFile, '');
  assert.throws(
    () => agentEnv('rn-rev-fail', { role: 'worker', profile: 'Review' }, { PATH: '/usr/bin:/bin' }, { readOnlyShimOpts: { root: join(blockingFile, 'sub') } }),
    /EEXIST|ENOTDIR|EACCES/,
  );
  assert.throws(
    () => agentEnv('rn-rev-badnode', { role: 'worker', profile: 'Review' }, { PATH: '/usr/bin:/bin' }, { readOnlyShimOpts: { root, execPath: '/opt/app/electron' } }),
    /node binary/,
  );
});
