// agy (antigravity-cli) PreToolUse hook (acp-shell-gate-agy-verify, docs/lanes/model-agnostic-ops/SPEC.md). The ACP $SHELL gate
// (runner/shell-gate.mjs) never sees agy's commands: agy's run_command types them into a PTY terminal (live probe 12-11, agy
// 1.5.29: `echo gate=$VS_SHELL_GATE shell0=$0; sleep 45` printed `gate= shell0=bash`, ran 45s, output CRLF). agy has its own
// PreToolUse hook instead (hooks.json in a customization root: `<workspace>/.agents/hooks.json`), so the ACP adapter adds
// `--add-dir runner/agy-gate` (agyGateArgs) whenever it installs the $SHELL gate; that dir holds only `.agents/hooks.json`, which
// runs this file for shell commands, task input, and native schedule calls. Shell text goes to rule-gates.mjs acpGateRefusal
// with the env the adapter built. Native schedule calls are gated directly because they carry a prompt instead of shell text.
// Contract (agy's embedded hooks doc): stdin = {toolCall: {name, args}, cwd, ...}; stdout = protojson. Refuse =
// {"decision":"deny","reason":...} (agy fails the step: "tool call denied by pre-tool hook: <reason>"). Live 12-11: `{}` (no decision)
// is a DENY with an empty reason, but an EMPTY stdout (or a hook that exits non-zero, e.g. 127 when node is missing) fails open and
// the call runs exactly as with no hook: no message to the model, agy's own permission flow unchanged (agy-gate-gaps probe S3).
// agy-gate-gaps: besides run_command, the text a worker types into a running command is judged too (agy 1.5.29 sends it with
// manage_task {Action: "send_input", Input, TaskId}; older step types send_command_input {Input} and shell_exec {Command} are
// matched as well), so `bash` sent to the background cannot be fed `sleep 60` or `x &` past the gate.
// Pass output per tool (agyPassOutput, agy-gate-gaps L1): run_command prints {"decision":"ask"} (AGY_PASS): agy sends
// session/request_permission for every run_command with or without the hook (live baseline S2: 2 commands, 2 requests; gated: the
// same), so it adds no round trip, and the ACP adapter answers it (permissionOutcome: a lane's permissionMode 'deny' still holds).
// The task and schedule tools print nothing on pass: `ask` adds a permission request (live: manage_task asked only under
// an `ask` hook), and agy's changelog says `ask` on such tools is denied in headless/autonomous runs. A crash prints nothing too (fail
// open, like the shell gate); the turn-end _drainRefusesHold stays the backstop.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeDrain } from './drain-hook.mjs';
import { writeGuardRefusal } from './dir-guard.mjs';
import { isLeadAgent, isWorkerAgent } from './git-guard.mjs';
import { sourceToolRefusal, workerToolRefusal } from './source-guard.mjs';
import { acpGateRefusal } from './rule-gates.mjs';

/** The dir passed to `agy acp --add-dir`: its `.agents/hooks.json` names this file (relative: agy runs a hook in the hooks.json dir). */
export const AGY_GATE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agy-gate');
/** agy tools whose args carry agent-written shell text: one PreToolUse group each in agy-gate/.agents/hooks.json. */
export const AGY_EDIT_TOOLS = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
export const AGY_COMMAND_TOOLS = new Set(['run_command', 'manage_task', 'send_command_input', 'shell_exec']);

/** The pass output for run_command: agy's normal permission request. Never `{}`: agy reads a missing decision as deny. */
export const AGY_PASS = Object.freeze({ decision: 'ask' });

/** Pure: the shell text a gated agy tool call hands a shell (a command line, or input typed into a running command), else null. */
export function agyCommandText(call) {
  const args = call?.args ?? {};
  switch (call?.name) {
    case 'run_command': return args.CommandLine;
    case 'shell_exec': return args.Command ?? args.CommandLine;
    case 'send_command_input': return args.Input;
    case 'manage_task': return String(args.Action ?? '').trim().toLowerCase() === 'send_input' ? args.Input : null;
    default: return null;
  }
}

function commandForCheck(call) {
  let text = agyCommandText(call);
  if (call.name === 'manage_task' || call.name === 'send_command_input') {
    // Check the whole write so CR/LF submissions and chunks in the same call retain their command boundaries.
    if (Array.isArray(text) && text.every((chunk) => typeof chunk === 'string')) text = text.join('');
    if (typeof text === 'string') text = text.replace(/\r\n?/g, '\n');
  }
  // Ignore terminal controls throughout the command while preserving tabs and newlines.
  return typeof text === 'string' ? text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '') : null;
}

/** Pure: agy's PreToolUse output for one hook payload: a deny with the gate's reason, or null (pass: agyPassOutput). */
export function agyHookDecision(input, { env = process.env, now = Date.now() } = {}) {
  const call = input?.toolCall;
  if (call?.name === 'schedule') {
    if (activeDrain(env.VS_SHELL_GATE_DRAIN, now)) {
      return { decision: 'deny', reason: 'VibeSquad restart drain gate: new native schedule calls are refused.' };
    }
    if (isWorkerAgent({}, env)) {
      return { decision: 'deny', reason: 'vs rule-gate R6: workers cannot schedule background prompts. Use `vs wait <id> --timeout <s>` to wait for a run.' };
    }
    return null;
  }
  if (AGY_EDIT_TOOLS.has(call?.name) && (isLeadAgent({}, env) || isWorkerAgent({}, env))) {
    const worker = isWorkerAgent({}, env);
    const reason = (worker ? workerToolRefusal : sourceToolRefusal)(call, input.cwd, env)
      ?? (worker ? writeGuardRefusal(call, { cwd: input.cwd || process.cwd(), env }) : null);
    return reason ? { decision: 'deny', reason } : null;
  }
  if (!AGY_COMMAND_TOOLS.has(call?.name)) return null;
  const command = commandForCheck(call);
  if (!command?.trim()) return null;
  const why = acpGateRefusal(command, { env, now, cwd: call.args?.Cwd || input.cwd });
  if (!why) return null;
  return { decision: 'deny', reason: call.name === 'run_command' ? why : `input sent to a running command (${call.name}): ${why}` };
}

/** The pass output (null = print nothing: agy fails open, the call runs as with no hook). */
export function agyPassOutput(input) {
  return input?.toolCall?.name === 'run_command' ? AGY_PASS : null;
}

/** agy launch args with the hook dir added (once), when the shell gate is on; win32 has no gate (the hook command is POSIX sh). */
export function agyGateArgs(args, { gate = false, platform = process.platform, dir = AGY_GATE_DIR } = {}) {
  const list = [...(args ?? [])];
  if (!gate || platform === 'win32') return list;
  for (let i = 0; i < list.length - 1; i++) if (list[i] === '--add-dir' && path.resolve(list[i + 1]) === path.resolve(dir)) return list;
  return [...list, '--add-dir', dir];
}

const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
if (process.argv[1] && norm(fileURLToPath(import.meta.url)) === norm(process.argv[1])) {
  let out = null;
  try {
    const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
    out = agyHookDecision(input) ?? agyPassOutput(input);
  } catch (e) {
    process.stderr.write(`vs agy-hook: the drain/R6 check could not run (${e?.message ?? e}); command allowed\n`);
  }
  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
}
