// codex PreToolUse hook (acp-shell-gate-codex, docs/lanes/model-agnostic-ops/SPEC.md). The ACP $SHELL gate (runner/shell-gate.mjs)
// never sees codex's commands: codex (0.177.3, bundled by @agentclientprotocol/codex-acp 2.14.1) runs each one as a literal
// `/bin/bash -lc '<cmd>'` (app-server commandExecution.command, live 12-12) and ignores $SHELL (probe rn-bd8ff2e73408: SHELL=<shim>,
// `sleep 45` ran 45 s). codex has its own PreToolUse hook instead (feature `hooks`, stable): for a shell command it sends
// {hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {command: "<the agent's command, unwrapped>"}, cwd, ...} on stdin
// (live capture 12-12). Same check and same scope as the shell gate: rule-gates.mjs acpGateRefusal on that command, reading
// VS_SHELL_GATE_DRAIN / VS_ROLE from the env codex passes down (the env the ACP adapter built).
// Install (codexGateEnv): codex-acp reads the JSON env CODEX_CONFIG; its `hooks` table goes to `codex app-server -c hooks=<toml>`
// (codex-acp dist/index.js prepareCodexStartupConfig), every other key into the thread/start, load and fork `config`. Hooks from
// `-c` are source "sessionFlags" and start "untrusted" (codex skips them: live hooks/list + SessionStart probe 12-12) unless the
// thread config sets `bypass_hook_trust: true` (a non-boolean is refused: "`bypass_hook_trust` override must be a boolean"). The
// owner's ~/.codex/config.toml (where persisted hook trust lives) is never written.
// Typed input: codex's write_stdin (text sent to a running exec_command session) fires NO PreToolUse (live 12-12: 2 write_stdin
// calls, 1 hook run), so `bash` started with a TTY could be fed `sleep 60` past the hook. For workers (R6's scope) the adapter also
// sets features.unified_exec_tty=false: exec_command then has no tty option and a running session's stdin is closed ("write_stdin
// failed: stdin is closed for this session", live 12-12). Leads keep TTY sessions; their typed input is the gap the SPEC lists.
// Contract: deny = stdout {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",
// "permissionDecisionReason":...}} (codex: "Command blocked by PreToolUse hook: <reason>"); pass = no output, exit 0. A crash prints a
// warning and exits 0 (fail open, like the shell gate); missing node (127) is a failed hook, which codex runs past by default.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acpGateRefusal } from './rule-gates.mjs';

export const CODEX_HOOK = fileURLToPath(import.meta.url);
/** codex's hook tool name for every shell-command tool (exec_command, shell, shell_command): the matcher of our group. */
export const CODEX_SHELL_TOOL = 'Bash';
const CONFIG_ENV = 'CODEX_CONFIG';

/** Pure: codex's PreToolUse output for one hook payload: a deny with the gate's reason, or null (pass: print nothing). */
export function codexHookDecision(input, { env = process.env, now = Date.now() } = {}) {
  if (input?.tool_name !== CODEX_SHELL_TOOL) return null;
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || !command.trim()) return null;
  const why = acpGateRefusal(command, { env, now });
  if (!why) return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } };
}

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** The hook command codex runs (through a POSIX shell, like agy's hooks.json): the node applyShellGate recorded, else PATH node. */
export function codexHookCommand(hook = CODEX_HOOK) {
  return `NODE_OPTIONS= "\${VS_SHELL_GATE_NODE:-node}" ${sq(hook)}`;
}
const isOurs = (group, hook) => Array.isArray(group?.hooks) && group.hooks.some((h) => typeof h?.command === 'string' && h.command.includes(path.basename(hook)));

/**
 * Install (gate=true) or remove our hook in env.CODEX_CONFIG in place; returns `env`. Merges into an existing CODEX_CONFIG (other
 * hooks, gateway settings stay). `worker` also turns TTY exec sessions off (typed input skips PreToolUse, see the header). Every
 * call first drops our own earlier entries (an env inherited from a gated codex agent). An unparseable CODEX_CONFIG is left as is
 * (codex-acp fails on it at startup anyway). win32: unchanged (no shell gate there, as for agy).
 */
export function codexGateEnv(env, { gate = false, worker = false, platform = process.platform, hook = CODEX_HOOK } = {}) {
  if (platform === 'win32' || !env) return env;
  let cfg = {};
  if (env[CONFIG_ENV]) {
    try { cfg = JSON.parse(env[CONFIG_ENV]); } catch { return env; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return env;
  }
  const hooks = cfg.hooks && typeof cfg.hooks === 'object' ? { ...cfg.hooks } : {};
  const pre = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const had = pre.some((g) => isOurs(g, hook));
  hooks.PreToolUse = pre.filter((g) => !isOurs(g, hook));
  if (had) {
    delete cfg.bypass_hook_trust;
    if (cfg.features?.unified_exec_tty === false) { cfg.features = { ...cfg.features }; delete cfg.features.unified_exec_tty; }
  }
  if (gate) {
    hooks.PreToolUse.push({ matcher: CODEX_SHELL_TOOL, hooks: [{ type: 'command', command: codexHookCommand(hook), timeout: 10 }] });
    cfg.bypass_hook_trust = true;
    if (worker) cfg.features = { ...(cfg.features ?? {}), unified_exec_tty: false };
  }
  if (!hooks.PreToolUse.length) delete hooks.PreToolUse;
  if (Object.keys(hooks).length) cfg.hooks = hooks; else delete cfg.hooks;
  if (cfg.features && !Object.keys(cfg.features).length) delete cfg.features;
  if (Object.keys(cfg).length) env[CONFIG_ENV] = JSON.stringify(cfg); else delete env[CONFIG_ENV];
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
