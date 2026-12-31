import './helpers/clean-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createAcpAdapter } from '../runner/adapters/acp.mjs';
import { codexHookKey } from '../runner/codex-hook.mjs';

const sessionId = 'session';
const modeOption = currentValue => ({ id: 'mode', category: 'mode', currentValue });
const config = current => ({ configOptions: [modeOption(current)] });

function start(t, {
  id = 'rn-contain01', profile = 'Implement', via = 'session/new', expectedMode = 'workspace-write',
  env = {}, opened = config(expectedMode), onOpen, onPin, onPrompt, timeoutMs = 1500,
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'codex-containment-'));
  const homeDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'codex-containment-home-')));
  t.after(() => {
    rmSync(cwd, { force: true, recursive: true });
    rmSync(homeDir, { force: true, recursive: true });
  });
  const calls = [];
  const events = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit('exit', null, 'SIGTERM');
  const { promise: exited, resolve: onExit } = Promise.withResolvers();
  const { promise: prompted, resolve: promptReceived } = Promise.withResolvers();
  const send = (...messages) => child.stdout.write(messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n');
  const update = (update, id = sessionId) => send({ method: 'session/update', params: { sessionId: id, update } });
  let launchEnv;
  child.stdin.on('data', data => {
    for (const line of String(data).trim().split('\n')) {
      const msg = JSON.parse(line);
      calls.push(msg);
      const reply = result => send({ id: msg.id, result });
      if (msg.method === 'initialize') {
        reply({ agentCapabilities: { loadSession: via === 'session/load', sessionCapabilities: { resume: via === 'session/resume' } } });
      } else if (msg.method === '_codex/hooks/list') {
        const { hooks } = JSON.parse(launchEnv.CODEX_CONFIG);
        reply({ hooks: hooks.PreToolUse.map((group, i) => ({
          key: codexHookKey(i), command: group.hooks[0].command, trustStatus: 'trusted',
        })) });
      } else if (msg.method === via) {
        if (onOpen) onOpen({ id: msg.id, send, reply, update });
        else reply({ sessionId, ...opened });
      } else if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
        if (onPin) onPin({ id: msg.id, send, reply, update });
        else if (msg.method === 'session/set_mode') reply({ currentModeId: expectedMode });
        else reply(config(expectedMode));
      } else if (msg.method === 'session/prompt') {
        onPrompt?.({ send, update, cwd });
        reply({ stopReason: 'end_turn' });
        promptReceived();
      }
    }
  });
  const adapter = createAcpAdapter({
    provider: 'codex', resolved: { file: '/bin/fake', args: [] }, mcp: false, homeDir, codexStartupTimeoutMs: timeoutMs,
    spawnImpl: (_file, _args, opts) => { launchEnv = opts.env; return child; },
  });
  const handle = adapter.start({
    id, cwd, env: { ...process.env, ...env }, meta: { role: 'worker', profile, permissionMode: 'allow' },
    resume: via === 'session/new' ? undefined : sessionId, onExit, emit: (event, data) => events.push([event, data]),
  });
  t.after(() => child.stdin.destroy());
  handle.send('Work on the task');
  return { calls, events, handle, exited, prompted, update, cwd, homeDir, id, launchEnv };
}

for (const via of ['session/new', 'session/resume', 'session/load']) {
  for (const profile of ['Implement', 'Review']) {
    test(`pins ${profile} policy on ${via} and denies every permission request`, { timeout: 3000 }, async t => {
      const expectedMode = profile === 'Review' ? 'read-only' : 'workspace-write';
      const env = {
        INITIAL_AGENT_MODE: 'agent', CODEX_ACP_EXTERNAL_SANDBOX: 'true',
        CODEX_CONFIG: JSON.stringify({
          sandbox_mode: 'danger-full-access', approval_policy: 'never', approvals_reviewer: 'auto_review',
          sandbox_workspace_write: { writable_roots: ['/extra'], network_access: true },
          'sandbox_workspace_write.writable_roots': ['/another'],
          default_permissions: 'custom', profile: 'custom', profiles: { custom: {} },
          'profiles.custom.sandbox_mode': 'danger-full-access', permissions: { custom: {} },
          model_auto_compact_token_limit: 100000,
        }),
      };
      const run = start(t, { profile, via, env, expectedMode, onPrompt({ send, cwd }) {
        // A workspace edit within the ordinary sandbox does not go through ACP approval.
        if (profile === 'Implement') writeFileSync(join(cwd, 'ordinary.txt'), 'edited');
        for (const [i, kind] of ['edit', 'execute', 'future_kind', undefined, 'edit'].entries()) {
          send({ id: 100 + i, method: 'session/request_permission', params: {
            sessionId,
            toolCall: { kind, title: 'Shell', rawInput: { command: 'echo hello' } },
            options: [
              { optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' },
              ...(i === 4 ? [] : [{ optionId: 'no', kind: 'reject_once' }]),
            ],
          } });
        }
      } });
      await run.handle.ready;
      await run.prompted;
      assert.equal(run.launchEnv.INITIAL_AGENT_MODE, expectedMode);
      assert.equal(run.launchEnv.CODEX_ACP_EXTERNAL_SANDBOX, undefined);
      const cfg = JSON.parse(run.launchEnv.CODEX_CONFIG);
      assert.equal(cfg.sandbox_mode, expectedMode);
      assert.equal(cfg.approval_policy, 'on-request');
      assert.equal(cfg.approvals_reviewer, 'user');
      const expectedWritableRoots = profile === 'Implement' && process.platform !== 'win32'
        ? [join(run.homeDir, '.vs-codex-tmp', run.id)]
        : [];
      assert.deepEqual(cfg.sandbox_workspace_write.writable_roots, expectedWritableRoots);
      assert.equal(run.launchEnv.VS_TEST_TMPDIR, expectedWritableRoots[0]);
      assert.equal(cfg.sandbox_workspace_write.network_access, false);
      for (const key of ['permissions', 'default_permissions', 'profile', 'profiles', 'profiles.custom.sandbox_mode', 'sandbox_workspace_write.writable_roots']) {
        assert.equal(Object.hasOwn(cfg, key), false, key);
      }
      assert.equal(cfg.model_auto_compact_token_limit, 100000);
      if (profile === 'Implement') assert.equal(readFileSync(join(run.cwd, 'ordinary.txt'), 'utf8'), 'edited');
      assert.deepEqual(run.calls.filter(m => m.id >= 100).map(m => m.result.outcome), [
        ...Array(4).fill({ outcome: 'selected', optionId: 'no' }), { outcome: 'cancelled' },
      ]);
      const methods = run.calls.map(m => m.method);
      assert.ok(methods.indexOf('session/set_config_option') > methods.indexOf(via));
      assert.ok(methods.indexOf('session/set_config_option') < methods.indexOf('session/prompt'));
    });
  }
}

test('a widening mode notification in the same output batch as the pin reply stops startup', { timeout: 3000 }, async t => {
  const run = start(t, { onPin({ id, send }) {
    const modeUpdate = currentModeId => ({
      method: 'session/update', params: { sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId } },
    });
    send({ id, result: config('workspace-write') }, modeUpdate('agent'), modeUpdate('workspace-write'));
  } });
  await assert.rejects(run.handle.ready, /required Codex sandbox mode/);
  await run.exited;
  assert.equal(run.calls.some(m => m.method === 'session/prompt'), false);
});

test('a widening config update following a successful load stops startup', { timeout: 3000 }, async t => {
  const run = start(t, { via: 'session/load', onOpen({ reply, update }) {
    reply(config('workspace-write'));
    update({ sessionUpdate: 'config_option_update', ...config('agent-full-access') });
  } });
  await assert.rejects(run.handle.ready, /required Codex sandbox mode/);
  await run.exited;
  assert.equal(run.calls.some(m => m.method === 'session/prompt'), false);
});

test('unrelated session updates are ignored and a later widening config update ends the active session', { timeout: 3000 }, async t => {
  const run = start(t, { onPin({ reply, update }) {
    reply(config('workspace-write'));
    update({ sessionUpdate: 'current_mode_update', currentModeId: 'agent' }, 'other');
  } });
  await run.handle.ready;
  await run.prompted;
  run.update({ sessionUpdate: 'config_option_update', ...config('agent') });
  assert.match((await run.exited).error, /required Codex sandbox mode/);
});

test('a missing pin response times out and exits without sending the queued prompt', { timeout: 3000 }, async t => {
  const run = start(t, { onPin() {}, timeoutMs: 40 });
  await assert.rejects(run.handle.ready, /session\/set_config_option timed out/);
  assert.match((await run.exited).error, /timed out/);
  assert.equal(run.calls.some(m => m.method === 'session/prompt'), false);
});

test('an acknowledgement with no mode confirmation fails closed', { timeout: 3000 }, async t => {
  const run = start(t, { onPin({ reply }) { reply({}); } });
  await assert.rejects(run.handle.ready, /did not confirm required Codex sandbox mode/);
  await run.exited;
  assert.equal(run.calls.some(m => m.method === 'session/prompt'), false);
});

test('a restore timeout exits without falling back to a fresh session', { timeout: 3000 }, async t => {
  const run = start(t, { via: 'session/resume', onOpen() {}, timeoutMs: 40 });
  await assert.rejects(run.handle.ready, /session\/resume timed out/);
  assert.match((await run.exited).error, /session\/resume timed out/);
  assert.equal(run.calls.some(m => ['session/new', 'session/prompt'].includes(m.method)), false);
});

test('legacy set_mode can confirm the policy through a mode update during the request', { timeout: 3000 }, async t => {
  const run = start(t, { opened: {}, onPin({ reply, update }) {
    update({ sessionUpdate: 'current_mode_update', currentModeId: 'workspace-write' });
    reply({});
  } });
  await run.handle.ready;
  await run.prompted;
  assert.deepEqual(run.calls.find(m => m.method === 'session/set_mode')?.params, { sessionId, modeId: 'workspace-write' });
});
