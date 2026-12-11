// The ACP $SHELL gate's check (acp-mid-turn-drain-gate, docs/lanes/model-agnostic-ops/SPEC.md): runner/shell-shim/bash runs
// `node shell-gate-check.mjs <command>` with the agent's env when the command needs judging. Exit 0 = run it; exit 77 = refused
// (the reason is on stderr). Scope is read from that env by rule-gates.mjs acpGateRefusal (the drain exactly as the Claude hook
// reads it, drain-hook.mjs activeDrain; the role from VS_ROLE), the same reader agy's PreToolUse hook (runner/agy-hook.mjs) uses.
import { acpGateRefusal } from './rule-gates.mjs';

const why = acpGateRefusal(process.argv[2] ?? '');
if (why) {
  process.stderr.write(`${why}\n`);
  process.exitCode = 77;
}
