// agy (antigravity-cli) PreToolUse hook (acp-shell-gate-agy-verify, docs/lanes/model-agnostic-ops/SPEC.md). The ACP $SHELL gate
// (runner/shell-gate.mjs) never sees agy's commands: agy's run_command types them into a PTY terminal (live probe 12-11, agy
// 1.5.29: `echo gate=$VS_SHELL_GATE shell0=$0; sleep 45` printed `gate= shell0=bash`, ran 45s, output CRLF). agy has its own
// PreToolUse hook instead (hooks.json in a customization root: `<workspace>/.agents/hooks.json`), so the ACP adapter adds
// `--add-dir runner/agy-gate` (agyGateArgs) whenever it installs the $SHELL gate; that dir holds only `.agents/hooks.json`, which
// runs this file for every run_command. Same check and same scope as the shell gate: rule-gates.mjs acpGateRefusal on the
// command line, reading VS_SHELL_GATE_DRAIN / VS_ROLE from the env agy passes down (the env the adapter built).
// Contract (agy's embedded hooks doc): stdin = {toolCall: {name, args: {CommandLine, ...}}, cwd, ...}; stdout = protojson.
// Refuse = {"decision":"deny","reason":...} (agy fails the step: "tool call denied by pre-tool hook: <reason>"). Pass =
// {"decision":"ask"} (AGY_PASS): agy's normal permission request, which the ACP adapter answers (permissionOutcome, so a lane's
// permissionMode 'deny' still holds); "allow" would bypass that. Live 12-11: `{}` (no decision) is a DENY with an empty reason, so
// every path, the crash path included, prints an explicit decision. Fail open on a crash, like the shell gate; the turn-end
// _drainRefusesHold stays the backstop.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acpGateRefusal } from './rule-gates.mjs';

/** The dir passed to `agy acp --add-dir`: its `.agents/hooks.json` names this file (relative: agy runs a hook in the hooks.json dir). */
export const AGY_GATE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agy-gate');
/** agy tools whose args carry an agent-written shell command line. */
export const AGY_COMMAND_TOOLS = new Set(['run_command']);

/** The pass output: hand the call to agy's own permission flow. Never `{}`: agy reads a missing decision as deny. */
export const AGY_PASS = Object.freeze({ decision: 'ask' });

/** Pure: agy's PreToolUse output for one hook payload: a deny with the gate's reason, or null (pass: print AGY_PASS). */
export function agyHookDecision(input, { env = process.env, now = Date.now() } = {}) {
  const call = input?.toolCall;
  if (!AGY_COMMAND_TOOLS.has(call?.name)) return null;
  const command = call?.args?.CommandLine;
  if (typeof command !== 'string' || !command.trim()) return null;
  const why = acpGateRefusal(command, { env, now });
  return why ? { decision: 'deny', reason: why } : null;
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
  let out = AGY_PASS;
  try {
    out = agyHookDecision(JSON.parse(readFileSync(0, 'utf8') || '{}')) ?? AGY_PASS;
  } catch (e) {
    process.stderr.write(`vs agy-hook: the drain/R6 check could not run (${e?.message ?? e}); command allowed\n`);
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
