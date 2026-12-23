// idea-3396: a background `npm test -- --queue` (or full suite) without timeout >= 2 h is refused by the PreToolUse hook.
import "./helpers/clean-env.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DRAIN_HOOK_SCRIPT, drainHookSettings } from '../runner/adapters/claude.mjs';
import { suiteBgRefusal, isFullSuiteCommand } from '../runner/drain-hook.mjs';

const bg = (command, extra = {}) => ({ tool_name: 'Bash', tool_input: { command, run_in_background: true, ...extra } });

test('background suite shapes without a 2h timeout are refused (raw text, no parsing)', () => {
  const ps = (command, extra = {}) => ({ tool_name: 'PowerShell', tool_input: { command, run_in_background: true, ...extra } });
  for (const c of [
    'npm test -- --queue', 'npm test', 'npm t', 'npm run test', 'pnpm test', 'yarn test', 'node scripts/run-tests.mjs', 'cd /x && npm test -- --queue',
    'npm run test -- --queue 2>&1 | tail -5', 'cd /x && TMPDIR=~/.cache/u npm test -- --queue > log 2>&1', 'env TMPDIR=/a npm test -- --queue',
    // Bug128 shapes
    'cd /x\nnpm test -- --queue', 'TMPDIR="/a" npm test -- --queue', 'npm test -- "--queue"', 'if true; then npm test -- --queue; fi',
    'timeout 7200 npm test -- --queue', 'sudo npm test -- --queue', 'echo "npm test -- --queue"',
  ]) {
    assert.match(suiteBgRefusal(bg(c)), /timeout: 7200000/, c);
    assert.match(suiteBgRefusal(bg(c, { timeout: 1800000 })), /7200000/, c);
  }
  assert.match(suiteBgRefusal(ps('cd C:\\x\nnpm test -- --queue')), /7200000/);
  assert.match(suiteBgRefusal(ps('$env:TMPDIR="C:\\t"; npm test -- --queue')), /7200000/);
});
test('targeted runs naming a test file pass', () => {
  for (const c of ['npm test -- test/a.test.mjs', 'npm test -- "test/with space/a.test.mjs"', "npm test -- 'test/a.test.mjs'", 'TMPDIR=/a npm test -- test/a.test.mjs > log 2>&1', 'node --test test/a.test.mjs', 'npm test -- --queue test/a.test.ts']) {
    assert.equal(suiteBgRefusal(bg(c)), null, c);
  }
  assert.equal(suiteBgRefusal({ tool_name: 'PowerShell', tool_input: { command: 'npm test -- "test/a.test.mjs"', run_in_background: true } }), null);
});
test('2h timeout, foreground, and unrelated commands pass; errors fail open', () => {
  assert.equal(suiteBgRefusal(bg('npm test -- --queue', { timeout: 7200000 })), null);
  assert.equal(suiteBgRefusal(bg('npm test -- --queue', { timeout: 9000000 })), null);
  assert.equal(suiteBgRefusal({ tool_name: 'Bash', tool_input: { command: 'npm test -- --queue' } }), null);
  assert.equal(suiteBgRefusal(bg('npm run typecheck')), null);
  assert.equal(suiteBgRefusal({ tool_name: 'Read', tool_input: {} }), null);
  assert.equal(suiteBgRefusal(null), null);
  assert.equal(isFullSuiteCommand('git commit -m "fix"'), false);
  const boom = { tool_name: 'Bash', get tool_input() { throw new Error('boom'); } };
  assert.equal(suiteBgRefusal(boom), null);
});
test('hook process: exit 2 with no drain, only --suite-guard; exit 0 with the 2h timeout', () => {
  const run = (input) => spawnSync(process.execPath, [DRAIN_HOOK_SCRIPT, '--suite-guard', '-'], { input: JSON.stringify(input), encoding: 'utf8', timeout: 10_000 });
  const bad = run(bg('npm test -- --queue'));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /7200000/);
  assert.equal(run(bg('npm test -- --queue', { timeout: 7200000 })).status, 0);
  assert.equal(spawnSync(process.execPath, [DRAIN_HOOK_SCRIPT, '--suite-guard', '-'], { input: 'not json', encoding: 'utf8' }).status, 0);
});
test('no --suite-guard flag: hook stays inert (fast path)', () => {
  const r = spawnSync(process.execPath, [DRAIN_HOOK_SCRIPT, '-'], { input: JSON.stringify(bg('npm test -- --queue')), encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0);
});
test('adapter settings carry --suite-guard', () => {
  assert.match(drainHookSettings(null, DRAIN_HOOK_SCRIPT, { suiteGuard: true }).PreToolUse[0].hooks[0].command, /drain-hook\.mjs --suite-guard -$/);
});
