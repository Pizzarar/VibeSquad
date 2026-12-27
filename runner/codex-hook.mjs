// codex PreToolUse hook (acp-shell-gate-codex, docs/lanes/model-agnostic-ops/SPEC.md). The ACP $SHELL gate (runner/shell-gate.mjs)
// never sees codex's commands: codex (0.177.3, bundled by @agentclientprotocol/codex-acp 2.14.1) runs each one as a literal
// `/bin/bash -lc '<cmd>'` (app-server commandExecution.command, live 12-12) and ignores $SHELL (probe rn-bd8ff2e73408: SHELL=<shim>,
// `sleep 45` ran 45 s). codex has its own PreToolUse hook instead (feature `hooks`, stable): for a shell command it sends
// {hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {command: "<the agent's command, unwrapped>"}, cwd, ...} on stdin
// (live capture 12-12). Same check and same scope as the shell gate: rule-gates.mjs acpGateRefusal on that command, reading
// VS_SHELL_GATE_DRAIN / VS_ROLE from the env codex passes down (the env the ACP adapter built).
// Install (codexGateEnv): codex-acp reads the JSON env CODEX_CONFIG; its `hooks` table goes to `codex app-server -c hooks=<toml>`
// (codex-acp dist/index.js prepareCodexStartupConfig), every other key into the thread/start, load and fork `config`.
// Trust, scoped to this one hook (r2 M2): hooks from `-c` are source "sessionFlags" and start "untrusted", and codex skips untrusted
// hooks (live hooks/list + a SessionStart probe 12-12). Trust is read from `hooks.state."<key>".trusted_hash`, and that table may
// ride in the same `-c hooks=` override (live: trustStatus "trusted"). So we trust exactly our entry: key
// `/<session-flags>/config.toml:pre_tool_use:<group>:0`, hash codexHookHash (codex's own sha256 over the sorted-key JSON of
// {event_name, hooks:[{async, command, timeout, type}], matcher}, reproduced against 4 hashes codex printed). No bypass_hook_trust:
// a `.codex/hooks.json` committed in a worktree stays untrusted and skipped. If a codex update changes the hash shape our hook goes
// untrusted: the ACP adapter checks the running app-server's hooks/list before opening a session.
// The owner's ~/.codex/config.toml (where persisted trust lives) is never written.
// Typed input: codex's write_stdin (text sent to a running exec_command session) fires NO PreToolUse (live 12-12: 2 write_stdin
// calls, 1 hook run), so `bash` started with a TTY could be fed `sleep 60` past the hook. For workers and lead/Buddy source checks the adapter also
// sets features.unified_exec_tty=false: exec_command then has no tty option and a running session's stdin is closed ("write_stdin
// failed: stdin is closed for this session", live 12-12).
// Contract: deny = stdout {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",
// "permissionDecisionReason":...}} (codex: "Command blocked by PreToolUse hook: <reason>"); pass = no output, exit 0.
// Failure (r2 M1, live 12-12 codex 0.177.3): a hook that exits non-zero (127: node missing) or outlives its timeout is reported
// `status:"failed"` ("hook exited with code 127" / "hook timed out after 2s") and the command RUNS: onFailure defaults to "continue".
// `onFailure="block"` exists (refuses: "PreToolUse hook failed. This hook is configured to block continuation on failure.") but we
// keep the default, fail open like the shell gate: a broken node would otherwise refuse every command. A crash inside this file
// prints a warning and exits 0 (same result).
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeGuardRefusal } from './dir-guard.mjs';
import { usesSourceGuard, isWorkerAgent } from './git-guard.mjs';
import { sourceToolRefusal, workerToolRefusal } from './source-guard.mjs';
import { acpGateRefusal } from './rule-gates.mjs';
import { lineReader } from './adapters/lines.mjs';
import { killTree } from './spawn.mjs';

export const CODEX_HOOK = fileURLToPath(import.meta.url);
/** codex's hook tool name for every shell-command tool (exec_command, shell, shell_command): the matcher of our group. */
export const CODEX_SHELL_TOOL = 'Bash';
export const CODEX_HOOK_TIMEOUT_S = 10;
const CONFIG_ENV = 'CODEX_CONFIG';
/** Records the scoped trust entry and feature changes for cleanup of an inherited gated env. */
export const CODEX_GATE_MARK_ENV = 'VS_CODEX_GATE';

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const quoteArg = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : sq(s));

/** The command text a payload hands the shell: a string, or an argv array joined with POSIX quoting when needed to preserve boundaries; null when there is none. */
export function codexCommandText(input, warn = (m) => process.stderr.write(`${m}\n`)) {
  const c = input?.tool_input?.command;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every((a) => typeof a === 'string')) return c.map(quoteArg).join(' ');
  if (c !== undefined && c !== null) warn(`vs codex-hook: tool_input.command is ${Array.isArray(c) ? 'an array with non-strings' : typeof c}, not judged; command allowed`);
  return null;
}

/** Pure: codex's PreToolUse output for one hook payload: a deny with the gate's reason, or null (pass: print nothing). */
export function codexHookDecision(input, { env = process.env, now = Date.now(), warn } = {}) {
  let why;
  if (input?.tool_name === CODEX_SHELL_TOOL) {
    const command = codexCommandText(input, warn);
    if (!command?.trim()) return null;
    why = acpGateRefusal(command, { env, now, cwd: input.tool_input?.workdir || input.cwd });
  } else if (isWorkerAgent({}, env)) why = workerToolRefusal(input, input.cwd, env) ?? writeGuardRefusal(input, { cwd: input.cwd || process.cwd(), env });
  else if (usesSourceGuard({}, env)) why = sourceToolRefusal(input, input.cwd, env);
  if (!why) return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } };
}

/** The hook command codex runs (through a POSIX shell, like agy's hooks.json): the node applyShellGate recorded, else PATH node. */
export function codexHookCommand(hook = CODEX_HOOK) {
  return `NODE_OPTIONS= "\${VS_SHELL_GATE_NODE:-node}" ${sq(hook)}`;
}

/** Our PreToolUse matcher group, exactly as it goes into CODEX_CONFIG (no optional fields: each one changes codex's hash). */
export function codexHookGroup(hook = CODEX_HOOK) {
  return { matcher: CODEX_SHELL_TOOL, hooks: [{ type: 'command', command: codexHookCommand(hook), timeout: CODEX_HOOK_TIMEOUT_S }] };
}

const sortKeys = (o) => (Array.isArray(o) ? o.map(sortKeys) : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])])) : o);
/** codex 0.177.3's trust hash for a PreToolUse command group (async defaults to false, timeout to 600 s). */
export function codexHookHash(group) {
  const h = group.hooks[0];
  const canon = { event_name: 'pre_tool_use', hooks: [{ async: h.async ?? false, command: h.command, timeout: h.timeout ?? 600, type: 'command' }] };
  if (group.matcher !== undefined && group.matcher !== null) canon.matcher = group.matcher;
  return `sha256:${createHash('sha256').update(JSON.stringify(sortKeys(canon))).digest('hex')}`;
}
/** codex's key for the session-flag PreToolUse group at `index` (handler 0). */
export const codexHookKey = (index) => `/<session-flags>/config.toml:pre_tool_use:${index}:0`;

const isOurs = (group, hook) => (group?.matcher === CODEX_SHELL_TOOL || group?.matcher === '*')
  && Array.isArray(group.hooks) && group.hooks.length === 1
  && group.hooks[0]?.type === 'command' && group.hooks[0].command === codexHookCommand(hook);
function readMark(env) {
  try { const m = JSON.parse(env[CODEX_GATE_MARK_ENV] ?? 'null'); return m && typeof m === 'object' ? m : null; } catch { return null; }
}

/** An absent or changed hook in a successful listing is a startup failure. */
export function verifyCodexHookTrust(env, listing) {
  const key = readMark(env)?.stateKey;
  if (!Array.isArray(listing?.hooks)) throw new Error('Codex hook trust check returned an invalid hooks listing');
  const hook = listing.hooks.find((entry) => entry?.key === key && entry.command === codexHookCommand());
  if (hook?.trustStatus !== 'trusted') {
    const status = hook?.trustStatus ?? 'missing';
    throw new Error(`Codex PreToolUse gate unavailable: ${key} is ${status}. Check for hook trust hash or key drift after a Codex update.`);
  }
}

function toml(value) {
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') {
    return `{ ${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)} = ${toml(item)}`).join(', ')} }`;
  }
  return JSON.stringify(value);
}

/** Sessionless listings honor the project's hooks feature. Probe the same binary in isolation when the listing is empty. */
export async function probeCodexHookTrust(env, spawnCli, signal) {
  signal.throwIfAborted();
  const home = mkdtempSync(path.join(tmpdir(), 'vs-codex-hook-'));
  try {
    const { hooks } = JSON.parse(env[CONFIG_ENV]);
    const probeEnv = { ...env, CODEX_HOME: home };
    delete probeEnv.APP_SERVER_LOGS;
    const child = spawnCli(['cli', 'app-server', '-c', 'features.hooks=true', '-c', `hooks=${toml(hooks)}`], home, probeEnv);
    const closed = new Promise((resolve) => {
      child.once('close', resolve);
      child.once('error', resolve);
    });
    let timer;
    let abort;
    try {
      return await new Promise((resolve, reject) => {
        const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
        abort = () => reject(signal.reason);
        timer = setTimeout(() => reject(new Error('isolated hooks/list timed out')), 5000);
        child.once('close', () => reject(new Error('isolated app-server exited before hooks/list')));
        child.on('error', reject);
        child.stdin.on('error', reject);
        child.stderr.resume();
        signal.addEventListener('abort', abort, { once: true });
        lineReader(child.stdout, (line) => {
          try {
            const reply = JSON.parse(line);
            if (reply.error) throw new Error(reply.error.message);
            if (reply.id === 1) {
              send({ method: 'initialized' });
              send({ id: 2, method: 'hooks/list', params: { cwds: [home] } });
            } else if (reply.id === 2) {
              resolve({ hooks: reply.result.data.flatMap((entry) => entry.hooks) });
            }
          } catch (error) { reject(error); }
        });
        send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'vs-hook-canary', version: '1' }, capabilities: { experimentalApi: true } } });
      });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      killTree(child);
      await closed;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Install (gate=true) or remove our hook in env.CODEX_CONFIG in place; returns `env`. Merges into an existing CODEX_CONFIG (other
 * hooks, their trust state, gateway settings stay). Workers, leads and Buddies turn TTY exec sessions off (typed input skips PreToolUse, see the
 * header). Every call first drops exactly what an earlier call added (recorded in VS_CODEX_GATE: an env inherited from a gated codex
 * agent). Gating replaces invalid config with a fresh object. win32: unchanged (no shell gate there, as for agy).
 */
export function codexGateEnv(env, { gate = false, worker = false, platform = process.platform, hook = CODEX_HOOK, warn = (message) => process.stderr.write(`${message}\n`) } = {}) {
  if (platform === 'win32' || !env) return env;
  let cfg = {};
  if (env[CONFIG_ENV] !== undefined) {
    try { cfg = JSON.parse(env[CONFIG_ENV]); } catch { cfg = null; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      if (!gate) return env;
      warn('vs codex-hook: CODEX_CONFIG must be a JSON object. Installing the gate with a fresh config.');
      cfg = {};
    }
  }
  const mark = readMark(env);
  delete env[CODEX_GATE_MARK_ENV];
  const hooks = cfg.hooks && typeof cfg.hooks === 'object' ? { ...cfg.hooks } : {};
  const state = hooks.state && typeof hooks.state === 'object' ? { ...hooks.state } : {};
  const features = cfg.features && typeof cfg.features === 'object' ? { ...cfg.features } : {};
  hooks.PreToolUse = (Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : []).filter((g) => !isOurs(g, hook));
  if (mark?.stateKey) delete state[mark.stateKey];
  if (mark?.ttyOff) delete features.unified_exec_tty;
  if (mark?.hooksPin && features.hooks === true) {
    if (Object.hasOwn(mark.hooksPin, 'previous')) features.hooks = mark.hooksPin.previous;
    else delete features.hooks;
  }
  if (mark?.hooksPin && Object.hasOwn(mark.hooksPin, 'dotted') && !Object.hasOwn(cfg, 'features.hooks')) {
    cfg['features.hooks'] = mark.hooksPin.dotted;
  }
  const added = {};
  if (gate) {
    const group = codexHookGroup(hook);
    const guarded = worker || usesSourceGuard({}, env);
    if (guarded) group.matcher = '*'; // include native edit payloads in the trusted group
    added.stateKey = codexHookKey(hooks.PreToolUse.length);
    hooks.PreToolUse.push(group);
    state[added.stateKey] = { trusted_hash: codexHookHash(group) };
    if (features.hooks !== true || Object.hasOwn(cfg, 'features.hooks')) {
      added.hooksPin = { previous: features.hooks, dotted: cfg['features.hooks'] };
      delete cfg['features.hooks'];
      features.hooks = true;
    }
    if (guarded && features.unified_exec_tty !== false) { features.unified_exec_tty = false; added.ttyOff = true; }
  }
  if (!hooks.PreToolUse.length) delete hooks.PreToolUse;
  if (Object.keys(state).length) hooks.state = state; else delete hooks.state;
  if (Object.keys(hooks).length) cfg.hooks = hooks; else delete cfg.hooks;
  if (Object.keys(features).length) cfg.features = features; else delete cfg.features;
  if (Object.keys(cfg).length) env[CONFIG_ENV] = JSON.stringify(cfg); else delete env[CONFIG_ENV];
  if (gate) env[CODEX_GATE_MARK_ENV] = JSON.stringify(added);
  return env;
}

const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
if (process.argv[1] && norm(CODEX_HOOK) === norm(process.argv[1])) {
  let out = null;
  try {
    out = codexHookDecision(JSON.parse(readFileSync(0, 'utf8') || '{}'));
  } catch (e) {
    process.stderr.write(`vs codex-hook: the drain/R6 check could not run (${e?.message ?? e}); command allowed\n`);
  }
  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
}
