// The ACP $SHELL gate's check (acp-mid-turn-drain-gate, docs/lanes/model-agnostic-ops/SPEC.md): runner/shell-shim/bash runs
// `node shell-gate-check.mjs <command>` with the agent's env when the command needs judging. Exit 0 = run it; exit 77 = refused
// (the reason is on stderr). The drain is read exactly as the Claude hook reads it (drain-hook.mjs activeDrain); the role from
// VS_ROLE (runner agentEnv), like isWorkerAgent.
import { activeDrain } from './drain-hook.mjs';
import { shellCommandRefusal } from './rule-gates.mjs';

const drainFile = process.env.VS_SHELL_GATE_DRAIN;
const worker = String(process.env.VS_ROLE ?? '').trim().toLowerCase() === 'worker';
const why = shellCommandRefusal(process.argv[2] ?? '', { drain: drainFile ? activeDrain(drainFile) : null, worker });
if (why) {
  process.stderr.write(`${why}\n`);
  process.exitCode = 77;
}
