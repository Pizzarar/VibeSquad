// idea-2832 / idea-2943 (Slice 1/3): env/printenv redacting shims + Review worker agentEnv env-redact shim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ENV_SHIM_MARKER, envPlan, isSecretEnvName, isSecretValue, printenvPlan, realBinary, redactEnvLine } from '../runner/env-redact.mjs';
import { applyEnvRedactShim, envRedactShimDir, envShimText, isEnvRedactShimDir, isReviewProfile } from '../runner/git-guard.mjs';
import { agentEnv } from '../runner/runner.mjs';

const REDACTED = '<redacted by VibeSquad Review>';

test('redactEnvLine, isSecretEnvName and isSecretValue redact secrets by name, shape, and URL credentials', () => {
  for (const name of ['VS_AGENT_TOKEN', 'OPENAI_API_KEY', 'GITHUB_PAT', 'PGPASSWORD', 'FOO_PASSPHRASE', 'ACCESSTOKEN', 'MY_CREDENTIAL', 'SESSIONCOOKIE']) {
    assert.equal(isSecretEnvName(name), true, name);
  }
  for (const name of ['HOME', 'NODE_ENV', 'PATH', 'GOPATH', 'GIT_AUTHOR_NAME', 'SAFE_VAR']) {
    assert.equal(isSecretEnvName(name), false, name);
  }

  for (const val of [
    'sk-1234567890abcdef',
    'ghp_abc123def456',
    'Bearer ghp_abc123def456',
    'foo\nsk-secret123456',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig',
    'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig',
  ]) {
    assert.equal(isSecretValue(val), true, val);
  }
  for (const val of ['/home/u', 'disk-image', 'risk-classifier.mjs', 'work_dir']) {
    assert.equal(isSecretValue(val), false, val);
  }

  assert.equal(redactEnvLine('VS_AGENT_TOKEN=tok-secret'), `VS_AGENT_TOKEN=${REDACTED}`);
  assert.equal(redactEnvLine('PGPASSWORD=pg-secret'), `PGPASSWORD=${REDACTED}`);
  assert.equal(redactEnvLine('FOO_PASSPHRASE=my-passphrase'), `FOO_PASSPHRASE=${REDACTED}`);
  assert.equal(redactEnvLine('ACCESSTOKEN=tok-access'), `ACCESSTOKEN=${REDACTED}`);
  assert.equal(redactEnvLine('CUSTOM_VAR=sk-live-secret'), `CUSTOM_VAR=${REDACTED}`);
  assert.equal(redactEnvLine('HEADER=Bearer ghp_1234567890'), `HEADER=${REDACTED}`);
  assert.equal(redactEnvLine('MULTI=foo\nsk-secret123'), `MULTI=${REDACTED}`);
  assert.equal(redactEnvLine('HOME=/home/u'), 'HOME=/home/u');
  assert.equal(
    redactEnvLine('PROXY_URL=https://user:s3cr3t@proxy.internal:8080/path'),
    'PROXY_URL=https://user:<redacted>@proxy.internal:8080/path',
  );
  assert.equal(
    redactEnvLine('SENTRY_DSN=https://keyDDD@sentry.io/1'),
    'SENTRY_DSN=https://<redacted>@sentry.io/1',
  );
  assert.equal(
    redactEnvLine('PLAIN_URL=https://example.com/user@domain.com'),
    'PLAIN_URL=https://example.com/user@domain.com',
  );
  assert.equal(redactEnvLine('NO_EQUALS'), 'NO_EQUALS');
});

test('envPlan: dumps redacted env, handles flags, delegates commands, fails closed on bad options', () => {
  const base = {
    HOME: '/home/u',
    NODE_ENV: 'test',
    VS_AGENT_TOKEN: 'tok-live-123',
    OPENAI_API_KEY: 'sk-proj-secret',
    PGPASSWORD: 'pg-pw-secret',
    FOO_PASSPHRASE: 'pass-phrase-secret',
    ACCESSTOKEN: 'access-tok-secret',
    AUTH_HDR: 'Bearer ghp_1234567890',
    MULTI_VAL: 'foo\nsk-multiline-secret',
    PROXY_URL: 'https://user:pass@proxy.internal:8080/path',
    SENTRY_DSN: 'https://keyDDD@sentry.io/1',
  };

  const dump = envPlan([], base);
  assert.equal(dump.run, undefined);
  assert.equal(dump.status, 0);
  assert.match(dump.out, /^HOME=\/home\/u$/m);
  assert.match(dump.out, /^NODE_ENV=test$/m);
  assert.match(dump.out, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^OPENAI_API_KEY=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^PGPASSWORD=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^FOO_PASSPHRASE=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^ACCESSTOKEN=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^AUTH_HDR=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^MULTI_VAL=<redacted by VibeSquad Review>$/m);
  assert.match(dump.out, /^PROXY_URL=https:\/\/user:<redacted>@proxy\.internal:8080\/path$/m);
  assert.match(dump.out, /^SENTRY_DSN=https:\/\/<redacted>@sentry\.io\/1$/m);
  assert.doesNotMatch(dump.out, /tok-live-123|sk-proj-secret|pg-pw-secret|pass-phrase-secret|access-tok-secret|ghp_1234567890|sk-multiline-secret|user:pass@|keyDDD/);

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
    PGPASSWORD: 'pg-pw-secret',
    FOO_PASSPHRASE: 'pass-phrase-secret',
    ACCESSTOKEN: 'access-tok-secret',
    CUSTOM_VAR: 'Bearer ghp_1234567890',
    MULTI_VAR: 'foo\nsk-secret-value',
    PROXY_URL: 'https://u:pw@host.internal/p',
    SENTRY_DSN: 'https://keyDDD@sentry.io/1',
  };

  const peAll = printenvPlan([], base);
  assert.equal(peAll.status, 0);
  assert.equal(peAll.run, undefined);
  assert.match(peAll.out, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
  assert.match(peAll.out, /^PGPASSWORD=<redacted by VibeSquad Review>$/m);
  assert.match(peAll.out, /^FOO_PASSPHRASE=<redacted by VibeSquad Review>$/m);
  assert.match(peAll.out, /^ACCESSTOKEN=<redacted by VibeSquad Review>$/m);
  assert.match(peAll.out, /^CUSTOM_VAR=<redacted by VibeSquad Review>$/m);
  assert.match(peAll.out, /^MULTI_VAR=<redacted by VibeSquad Review>$/m);
  assert.match(peAll.out, /^SENTRY_DSN=https:\/\/<redacted>@sentry\.io\/1$/m);
  assert.doesNotMatch(peAll.out, /tok-live-123|pg-pw-secret|pass-phrase-secret|access-tok-secret|ghp_1234567890|sk-secret-value|u:pw@|keyDDD/);

  const peDash = printenvPlan(['--'], base);
  assert.equal(peDash.status, 0);
  assert.match(peDash.out, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);

  const peDashName = printenvPlan(['--', 'VS_AGENT_TOKEN'], base);
  assert.equal(peDashName.status, 0);
  assert.equal(peDashName.out, `${REDACTED}\n`);

  const peMix = printenvPlan(['HOME', 'VS_AGENT_TOKEN', 'PGPASSWORD', 'FOO_PASSPHRASE', 'ACCESSTOKEN', 'CUSTOM_VAR', 'MULTI_VAR', 'PROXY_URL', 'SENTRY_DSN', 'MISSING'], base);
  assert.equal(peMix.status, 1);
  assert.equal(
    peMix.out,
    `/home/u\n${REDACTED}\n${REDACTED}\n${REDACTED}\n${REDACTED}\n${REDACTED}\n${REDACTED}\nhttps://u:<redacted>@host.internal/p\nhttps://<redacted>@sentry.io/1\n`,
  );

  assert.deepEqual(printenvPlan(['-0', 'HOME'], base), { out: '/home/u\0', status: 0 });

  for (const args of [['--help'], ['-x'], ['--unknown']]) {
    const p = printenvPlan(args, base);
    assert.equal(p.run, undefined, `printenv ${args.join(' ')} must not delegate`);
    assert.equal(p.out, '');
    assert.equal(p.status, 2);
    assert.match(p.err ?? '', /vs env-redact/);
  }
});

test('live env/printenv shims in envRedactShimDir redact secrets, delegate commands, and fail closed', { skip: process.platform === 'win32' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vs-env-redact-live-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dir = envRedactShimDir({ root, execPath: process.execPath });
  assert.equal(isEnvRedactShimDir(dir), true);
  assert.deepEqual(readdirSync(dir).sort(), ['env', 'printenv']);
  for (const name of ['env', 'printenv']) {
    assert.equal(statSync(join(dir, name)).mode & 0o777, 0o555, `${name} shim mode`);
  }
  assert.ok(readFileSync(join(dir, 'env'), 'utf8').includes(ENV_SHIM_MARKER));
  assert.ok(readFileSync(join(dir, 'printenv'), 'utf8').includes(ENV_SHIM_MARKER));
  assert.equal(readFileSync(join(dir, 'env'), 'utf8'), envShimText('env', { execPath: process.execPath }));

  const env = applyEnvRedactShim({
    PATH: `${dir}:${process.env.PATH}`,
    HOME: '/home/test-u',
    VS_AGENT_TOKEN: 'tok-live-secret-999',
    OPENAI_API_KEY: 'sk-live-secret-888',
    PGPASSWORD: 'pg-live-secret-777',
    FOO_PASSPHRASE: 'phrase-live-secret-666',
    ACCESSTOKEN: 'access-live-secret-555',
    AUTH_HDR: 'Bearer ghp_live123456',
    MULTI_SECRET: 'line1\nsk-multiline-live-444',
    SENTRY_DSN: 'https://keyDDD@sentry.io/1',
    SAFE_VAR: 'hello-world',
  }, { root, execPath: process.execPath });
  assert.equal(env.VS_GIT_READ_ONLY, undefined);
  assert.equal(env.PATH.split(':').filter((d) => d === dir).length, 1, 'deduplicates inherited env-redact shim dir');

  // realBinary skips our shim dir and finds the real system env
  const realEnv = realBinary('env', env);
  assert.ok(realEnv && !realEnv.startsWith(dir), `realBinary('env') should skip shim dir (got ${realEnv})`);

  // Live `env` dump redacts secrets
  const rEnv = spawnSync('sh', ['-c', 'env'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(rEnv.status, 0, rEnv.stderr);
  assert.match(rEnv.stdout, /^SAFE_VAR=hello-world$/m);
  assert.match(rEnv.stdout, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
  assert.match(rEnv.stdout, /^OPENAI_API_KEY=<redacted by VibeSquad Review>$/m);
  assert.match(rEnv.stdout, /^PGPASSWORD=<redacted by VibeSquad Review>$/m);
  assert.match(rEnv.stdout, /^FOO_PASSPHRASE=<redacted by VibeSquad Review>$/m);
  assert.match(rEnv.stdout, /^ACCESSTOKEN=<redacted by VibeSquad Review>$/m);
  assert.match(rEnv.stdout, /^AUTH_HDR=<redacted by VibeSquad Review>$/m);
  assert.match(rEnv.stdout, /^MULTI_SECRET=<redacted by VibeSquad Review>$/m);
  assert.match(rEnv.stdout, /^SENTRY_DSN=https:\/\/<redacted>@sentry\.io\/1$/m);
  assert.doesNotMatch(rEnv.stdout, /tok-live-secret-999|sk-live-secret-888|pg-live-secret-777|phrase-live-secret-666|access-live-secret-555|ghp_live123456|sk-multiline-live-444|keyDDD/);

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
  const rPe = spawnSync('sh', ['-c', 'printenv SAFE_VAR VS_AGENT_TOKEN PGPASSWORD FOO_PASSPHRASE ACCESSTOKEN AUTH_HDR MULTI_SECRET SENTRY_DSN'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(rPe.status, 0, rPe.stderr);
  assert.equal(rPe.stdout, `hello-world\n${REDACTED}\n${REDACTED}\n${REDACTED}\n${REDACTED}\n${REDACTED}\n${REDACTED}\nhttps://<redacted>@sentry.io/1\n`);

  // Live `printenv --help` fails closed
  const rBadPe = spawnSync('sh', ['-c', 'printenv --help'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(rBadPe.status, 2);
  assert.equal(rBadPe.stdout, '');
  assert.match(rBadPe.stderr, /vs env-redact/);
});

test('agentEnv: drops inherited VS_GIT_READ_ONLY, installs env-redact shims (no git) for Review/UX Review workers, allows temp git init, and fails closed', { skip: process.platform === 'win32' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vs-agent-env-redact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.equal(isReviewProfile('Review'), true);
  assert.equal(isReviewProfile('  reviewer  '), true);
  assert.equal(isReviewProfile('UX Review'), true);
  assert.equal(isReviewProfile('ux-review'), true);
  assert.equal(isReviewProfile('ux reviewer'), true);
  assert.equal(isReviewProfile('Review - Gemini'), true);
  assert.equal(isReviewProfile('Review  -  Sonnet'), true);
  assert.equal(isReviewProfile('UX Reviewer - Opus'), true);
  assert.equal(isReviewProfile('Implement'), false);
  assert.equal(isReviewProfile('Pre-check'), false);
  assert.equal(isReviewProfile('reviewing'), false);
  assert.equal(isReviewProfile('code-review-helper'), false);
  assert.equal(isReviewProfile(''), false);
  assert.equal(isReviewProfile(null), false);

  const inheritedDir = envRedactShimDir({ root, execPath: process.execPath });
  const base = { PATH: `${inheritedDir}:${process.env.PATH}`, HOME: '/home/u', VS_GIT_READ_ONLY: '1' };

  // Non-Review worker drops inherited VS_GIT_READ_ONLY and env-redact shim dir
  const implEnv = agentEnv('rn-impl', { role: 'worker', profile: 'Implement' }, base, { envRedactShimOpts: { root } });
  assert.equal(implEnv.VS_GIT_READ_ONLY, undefined);
  assert.equal(implEnv.GIT_OPTIONAL_LOCKS, undefined);
  assert.ok(!implEnv.PATH.split(':').includes(inheritedDir), 'Implement worker strips inherited env-redact shim dir');

  // Lead drops inherited VS_GIT_READ_ONLY and env-redact shim dir
  const leadEnv = agentEnv('rn-lead', { role: 'lead', profile: 'Review' }, base, { envRedactShimOpts: { root } });
  assert.equal(leadEnv.VS_GIT_READ_ONLY, undefined);
  assert.ok(!leadEnv.PATH.split(':').includes(inheritedDir), 'Lead strips inherited env-redact shim dir');

  // Review and UX Review workers get env-redact shim first on PATH (env+printenv only, NO VS_GIT_READ_ONLY) + GIT_OPTIONAL_LOCKS=0
  for (const meta of [
    { role: 'worker', profile: 'Review' },
    { role: 'worker', profile: 'UX Review' },
    { role: 'worker', labels: { profile: 'ux-review' } },
    { role: 'worker', profile: 'Review - Gemini' },
  ]) {
    const revEnv = agentEnv('rn-rev', meta, base, { envRedactShimOpts: { root } });
    assert.equal(revEnv.VS_GIT_READ_ONLY, undefined, JSON.stringify(meta));
    assert.equal(revEnv.GIT_OPTIONAL_LOCKS, '0', JSON.stringify(meta));
    const firstPath = revEnv.PATH.split(':')[0];
    assert.ok(firstPath.startsWith(root), `shim dir should be first on PATH (got ${firstPath})`);
    assert.deepEqual(readdirSync(firstPath).sort(), ['env', 'printenv']);
  }

  // H1 regression: running `git init` in a temp dir inside a Review worker's agentEnv succeeds while env/printenv redact secrets
  const revEnv = agentEnv('rn-rev-git', { role: 'worker', profile: 'Review' }, {
    PATH: process.env.PATH,
    HOME: '/home/u',
    VS_GIT_READ_ONLY: '1',
    PGPASSWORD: 'pg-secret-regression',
  }, { token: 'tok-agent-regression', envRedactShimOpts: { root } });
  const tempRepo = join(root, 'temp-repo');
  const rGit = spawnSync('git', ['init', '-q', tempRepo], { env: revEnv, encoding: 'utf8', timeout: 15000 });
  assert.equal(rGit.status, 0, `git init in temp dir must succeed: ${rGit.stderr}`);
  assert.doesNotMatch(rGit.stderr, /vs review read-only|VS_GIT_READ_ONLY/);
  const rEnv = spawnSync('sh', ['-c', 'env'], { env: revEnv, encoding: 'utf8', timeout: 15000 });
  assert.equal(rEnv.status, 0, rEnv.stderr);
  assert.match(rEnv.stdout, /^VS_AGENT_TOKEN=<redacted by VibeSquad Review>$/m);
  assert.match(rEnv.stdout, /^PGPASSWORD=<redacted by VibeSquad Review>$/m);
  assert.doesNotMatch(rEnv.stdout, /tok-agent-regression|pg-secret-regression/);
  const rPe = spawnSync('sh', ['-c', 'printenv VS_AGENT_TOKEN PGPASSWORD'], { env: revEnv, encoding: 'utf8', timeout: 15000 });
  assert.equal(rPe.status, 0, rPe.stderr);
  assert.equal(rPe.stdout, `${REDACTED}\n${REDACTED}\n`);

  // Fail closed: throws when the env-redact shim cannot be written
  const blockingFile = join(root, 'not-a-dir');
  writeFileSync(blockingFile, '');
  assert.throws(
    () => agentEnv('rn-rev-fail', { role: 'worker', profile: 'Review' }, { PATH: '/usr/bin:/bin' }, { envRedactShimOpts: { root: join(blockingFile, 'sub') } }),
    /EEXIST|ENOTDIR|EACCES/,
  );
  assert.throws(
    () => agentEnv('rn-rev-badnode', { role: 'worker', profile: 'Review' }, { PATH: '/usr/bin:/bin' }, { envRedactShimOpts: { root, execPath: '/opt/app/electron' } }),
    /node binary/,
  );
});
