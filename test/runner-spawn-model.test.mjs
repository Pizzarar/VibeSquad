import assert from 'node:assert/strict';
import test from 'node:test';
import { createClaudeAdapter } from '../runner/adapters/claude.mjs';
import { spawnNoShell } from '../runner/spawn.mjs';

function claudeLaunchProbe() {
  const reachedSpawn = new Error('reached child spawn');
  const calls = [];
  const adapter = createClaudeAdapter({
    mcp: false,
    spawnImpl(_file, args) {
      calls.push(args);
      throw reachedSpawn;
    },
  });
  const start = (model, env = {}) => adapter.start({ id: 'rn-model', cwd: process.cwd(), model, env });
  return { start, calls, reachedSpawn };
}

test('native Claude rejects unknown aliases and foreign model IDs before launching a child', () => {
  const { start, calls } = claudeLaunchProbe();
  for (const model of ['m', 'sonnett', 'gpt-6.2-sol', 'claude-']) {
    assert.throws(() => start(model), { message: /invalid Claude model/ }, model);
  }
  assert.equal(calls.length, 0);
});

test('Claude launches with its default, aliases, versioned IDs and configured gateway models', () => {
  const { start, calls, reachedSpawn } = claudeLaunchProbe();
  const models = [undefined, 'default', 'best', 'sonnet', 'opus', 'haiku', 'fable', 'opusplan', 'sonnet[1m]',
    'claude-sonnet-4-20250514', 'claude-future-9-1[1m]'];
  for (const model of models) {
    assert.throws(() => start(model), error => error === reachedSpawn, model);
  }
  assert.throws(() => start('deployment', { ANTHROPIC_BASE_URL: 'https://gateway.example' }), error => error === reachedSpawn);
  assert.deepEqual(calls.map(args => args.includes('--model') ? args[args.indexOf('--model') + 1] : undefined),
    [...models, 'deployment']);
});

test('generic spawn forwards model IDs for other providers unchanged', () => {
  for (const model of ['gpt-6.2-sol', 'gemini-4-neon-medium', 'opencode-go/kimi-k3.1-pro']) {
    const args = ['--model', model];
    spawnNoShell('provider-cli', args, { resolved: { file: 'provider-cli', args: [] } }, (file, argv) => {
      assert.equal(file, 'provider-cli');
      assert.deepEqual(argv, args);
    });
  }
});
