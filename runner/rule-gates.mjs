// Model-agnostic rule gates (docs/lanes/model-agnostic-ops/SPEC.md, block B4). A team rule that only lives in the prompt is skipped
// by providers that follow prompts loosely, so each rule here is a pure check that every provider reaches:
//   Claude  -> the PreToolUse hook (runner/drain-hook.mjs --git-guard, workers only) calls hookRuleRefusal.
//   any ACP -> the PATH gate (runner/git-shim/mkdir -> runner/cmd-guard-check.mjs) calls argvRuleRefusal. R6 has no PATH gate: a
//              `sleep` shim runs for the worker's whole process tree, so it cannot tell an agent's wait from a test's dummy child.
//              R6 and the restart-drain background refusal reach ACP through the $SHELL gate instead (runner/shell-shim/bash ->
//              runner/shell-gate-check.mjs -> shellCommandRefusal): it judges only the agent's own top-level command.
//   agy     -> runs run_command in a PTY terminal, never `$SHELL -c`, so its native PreToolUse hook (runner/agy-hook.mjs, installed
//              by the ACP adapter with --add-dir runner/agy-gate) calls the same acpGateRefusal.
//   R17     -> lead/Buddy source edits use source-guard.mjs through native edit hooks, the shell gate and source-shim.
//              Hook failures allow with the existing provider behavior. A failed PATH checker refuses the invocation.
//   R10     -> the release scripts call releaseRefusal themselves, so no agent path (hook, shim or none) can skip it.
// R10 (release scripts) is server/release-gate.mjs, re-exported here.
// Each function returns the refusal text, or null to allow. Not a sandbox (see the header of runner/git-guard.mjs).
import path from 'node:path';
import { depsArgvRefusal } from './deps-guard.mjs';
import { analyzeDirsCreatedBy, dirGuardRefusal, dirsCreatedBy, isVibesquadInternalPath, isWorkerAllowedDir, writeGuardRefusal } from './dir-guard.mjs';
import { usesSourceGuard } from './git-guard.mjs';
import { workerToolRefusal, sourceArgvRefusal, sourceCommandRefusal } from './source-guard.mjs';
import { activeDrain, drainHookDecision } from './drain-hook.mjs';

/** R6: a foreground `sleep` this long (seconds) is a wait, not a pause. Waiting is `vs wait <id> --timeout` / `vs watch add`. */
export const WAIT_SLEEP_MAX_S = 30;
/** R6: a sleep this long inside a while/until/for loop is a poll loop. Shorter ones (retry-until-up in a test) pass. */
export const POLL_LOOP_SLEEP_MIN_S = 3;
/** R6 (idea-2949): a simple command that starts with `timeout N` (N at most this many seconds) is a bounded foreground check, not a heartbeat. */
export const BOUNDED_WAIT_MAX_S = 300;
const UNIT = { s: 1, m: 60, h: 3600, d: 86400 };

/** Seconds named by a GNU sleep operand (`5`, `0.5`, `2m`, `1h`, `inf`), or null when it is not a duration (a variable, a flag). */
export function sleepSeconds(arg) {
  const t = String(arg ?? '').trim().toLowerCase();
  if (/^inf(inity)?$/.test(t)) return Infinity;
  const m = /^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$/.exec(t);
  return m ? Number(m[1]) * UNIT[m[2] || 's'] : null;
}

export function pollRefusalText(why) {
  return `vs rule-gate R6: refused (${why}). Waiting is not done with sleep: use \`vs wait <id> --timeout <s>\` (workers) or ` +
    '`vs watch add <ids...>` and end the turn (leads/Buddies). A command that starts with `timeout <=300 ...` or an `npm test` / `node --test` / `npx playwright` run passes.';
}

const STRIP = /\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g;
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?^\s*\2\s*$/gm;
const COMMENT = /(^|\s)#.*$/gm;
// A loop opens at a command-position while/until/for and closes at the matching `done` (command position too).
const LOOP_TOKEN = /(?:(?:^|[;&|({`]|\$\(|\n)\s*|\b(?:do|then|else|elif)\s+)(while|until|for|done)(?![\w-])/g;
/** [start,end) spans of outermost while/until/for ... done bodies; an unclosed loop runs to the end of the command. */
function loopSpans(src) {
  const spans = [];
  let depth = 0;
  let start = 0;
  for (const m of src.matchAll(LOOP_TOKEN)) {
    const at = m.index + m[0].length - m[1].length;
    if (m[1] !== 'done') { if (depth++ === 0) start = at; } else if (depth > 0 && --depth === 0) spans.push([start, at]);
  }
  if (depth > 0) spans.push([start, src.length]);
  return spans;
}
// idea-2949 (narrow cut): only a simple command that STARTS with `timeout <=300 ...` or a foreground test runner is exempt. No loop or
// sleep arithmetic: anything else is judged as before, and an ambiguous line is left to the nudge text.
const TIMEOUT_HEAD = /^timeout\s+(?:-[-\w=]+\s+)*(\d+(?:\.\d+)?[smhd]?)(?=\s)/;
const TEST_HEAD = /^(?:npm\s+(?:run\s+)?(?:test|e2e)\b|npx\s+(?:--\S+\s+)*playwright\b|playwright\s+test\b|node\s+(?:\S+\s+)*--test\b|pytest\b)/;
const LEAD_WORDS = /^(?:(?:do|then|else|elif|time|!|\{)\s+|[A-Za-z_]\w*=\S*\s+)+/;
const SLEEP_CALL = /(?:^|[;&|({`\s])(?:sleep|Start-Sleep)\s+((?:-\w+\s+)?[^\s;&|)}]+)/gi;

/** True when the simple command `seg` starts with a timeout wrapper capped at BOUNDED_WAIT_MAX_S, or with a foreground test run. */
function isBoundedCommand(seg) {
  const c = seg.trim().replace(LEAD_WORDS, '');
  const m = TIMEOUT_HEAD.exec(c);
  if (m) { const s = sleepSeconds(m[1]); return s !== null && s > 0 && s <= BOUNDED_WAIT_MAX_S; }
  return TEST_HEAD.test(c);
}
/** `t` with every bounded simple command (split quote-aware on ; & | ( ) { } backtick newline) blanked out. */
function withoutBoundedCommands(t) {
  let out = '';
  let seg = '';
  let q = '';
  const flush = () => { out += isBoundedCommand(seg) ? ' '.repeat(seg.length) : seg; seg = ''; };
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { seg += ch; if (ch === '\\' && q === '"') seg += t[++i] ?? ''; else if (ch === q) q = ''; continue; }
    if (ch === '\\') { seg += ch + (t[++i] ?? ''); continue; }
    if (ch === "'" || ch === '"') { q = ch; seg += ch; continue; }
    if (';&|(){}`\n'.includes(ch)) { flush(); out += ch; continue; }
    seg += ch;
  }
  flush();
  return out;
}

/** R6 for a whole shell command line (the Claude hook): a long sleep anywhere, or a sleep of POLL_LOOP_SLEEP_MIN_S+ in a loop. */
export function pollCommandRefusal(command) {
  const t = withoutBoundedCommands(String(command ?? '').replace(HEREDOC, '<<_$3\n').replace(COMMENT, '$1'));
  const src = t.replace(STRIP, (s) => (/^["']/.test(s) ? ' _ ' : s)); // quoted text is data; bash -c bodies are rescanned below
  const spans = loopSpans(src);
  for (const m of src.matchAll(SLEEP_CALL)) {
    const inLoop = spans.some(([a, b]) => m.index >= a && m.index < b);
    const operand = m[1].replace(/^-\w+\s+/, ''); // Start-Sleep -Seconds 5
    const s = sleepSeconds(operand);
    if (s === null) continue;
    if (s >= WAIT_SLEEP_MAX_S) return pollRefusalText(`\`sleep ${operand}\` waits ${Number.isFinite(s) ? `${s}s` : 'forever'}, limit ${WAIT_SLEEP_MAX_S}s`);
    if (inLoop && s >= POLL_LOOP_SLEEP_MIN_S) return pollRefusalText(`\`sleep ${operand}\` inside a while/until/for loop is a poll loop`);
  }
  for (const m of t.matchAll(/\b(?:bash|sh|zsh|dash)\s+-[A-Za-z]*c\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/g)) {
    const inner = pollCommandRefusal(m[1] ?? m[2]);
    if (inner) return inner;
  }
  return null;
}

/** R19 for the PATH gate: `mkdir <args>` run in `cwd` must stay inside the managed roots / a checkout. */
export function mkdirArgvRefusal(args, { cwd = process.cwd(), env = process.env, sharedTempRoots } = {}) {
  const quoted = (args ?? []).map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
  const bad = dirsCreatedBy(`mkdir ${quoted}`, { cwd, env }).find((p) => !isWorkerAllowedDir(p, { env, sharedTempRoots }));
  return bad ? dirGuardRefusal(bad) : null;
}

const uncertainRefusalReason = (uncertain, uncertainReason) =>
  uncertainReason ?? (uncertain === 'unresolved-target' ? 'unresolved-target' : 'state-overflow');

/** R0 hard gate for worker shell gates: mktemp -d targeting ~/.vibesquad / $VIBESQUAD_HOME internal state protects secrets (auth tokens/credentials) and Tier A security review independence (agent/review/verdict state). */
export function mktempStateRefusal(command, { cwd = process.cwd(), env = process.env, powershell = false } = {}) {
  const src = String(command ?? '');
  // Check the resolved parent directory rather than the literal template path: mktemp randomizes the basename inside that parent
  // and does not follow a symlink at the literal template basename.
  // No raw-string `mktemp` pre-check: shell word assembly (`mk""temp`, `mk\temp`, `'mk'temp`) only resolves to `mktemp` after tokenization.
  const { dirs, uncertain, uncertainReason } = analyzeDirsCreatedBy(src, { cwd, env, powershell, mktemp: 'only' });
  const badState = dirs.find((p) => isVibesquadInternalPath(path.dirname(p), { env }));
  if (badState) return dirGuardRefusal(badState, { reason: 'vibesquad-state' });
  if (!uncertain) return null;
  return dirGuardRefusal(uncertain, { reason: uncertainRefusalReason(uncertain, uncertainReason) });
}

/** R19 for worker shell hooks: mkdir / git clone / cp -r outside managed roots, and R0 hard gate for mktemp -d targeting ~/.vibesquad internal state (protects secrets and Tier A security review independence). */
export function scratchCommandRefusal(command, { cwd = process.cwd(), env = process.env, powershell = false, sharedTempRoots } = {}) {
  const badState = mktempStateRefusal(command, { cwd, env, powershell });
  if (badState) return badState;
  const src = String(command ?? '');
  if (!/\b(mkdir|md|clone|cp|copy-item|new-item)\b/i.test(src)) return null;
  const { dirs, uncertain, uncertainReason } = analyzeDirsCreatedBy(src, { cwd, env, powershell, mktemp: 'exclude' });
  const bad = dirs.find((p) => !isWorkerAllowedDir(p, { env, sharedTempRoots }));
  if (bad) return dirGuardRefusal(bad);
  if (!uncertain) return null;
  return dirGuardRefusal(uncertain, { reason: uncertainRefusalReason(uncertain, uncertainReason) });
}

/** The PreToolUse hook's worker-only checks for protected writes, R19 and R6. */
export function hookRuleRefusal(input, { env = process.env, sharedTempRoots } = {}) {
  const protectedWrite = workerToolRefusal(input, input?.cwd, env);
  if (protectedWrite) return protectedWrite;
  const tool = input?.tool_name;
  if (tool !== 'Bash' && tool !== 'PowerShell') return writeGuardRefusal(input, { cwd: input?.cwd || process.cwd(), env });
  const command = input?.tool_input?.command;
  if (typeof command !== 'string') return null;
  return scratchCommandRefusal(command, { cwd: input?.cwd || process.cwd(), env, powershell: tool === 'PowerShell', sharedTempRoots }) ?? pollCommandRefusal(command);
}

/**
 * The ACP $SHELL gate's decision for the command string an ACP agent hands its shell (`$SHELL -c <command>`), judged once at
 * depth 0: during an open restart `drain` (activeDrain), a command that backgrounds itself is refused for every role (the Claude
 * hook's drainHookDecision on the same text); a worker's long sleep / poll loop is refused (R6, pollCommandRefusal).
 */
export function shellCommandRefusal(command, { drain = null, worker = false, now = Date.now(), cwd = process.cwd(), env = process.env } = {}) {
  const tool = { tool_name: 'Bash', tool_input: { command: String(command ?? '') } };
  return drainHookDecision(tool, drain, now)
    ?? (worker ? mktempStateRefusal(command, { cwd, env }) ?? pollCommandRefusal(command) ?? workerToolRefusal(tool, cwd, env) : null);
}

/**
 * shellCommandRefusal with its scope read from the env the ACP adapter built (agentEnv + applyShellGate): the drain from
 * VS_SHELL_GATE_DRAIN (activeDrain, the Claude hook's own read), the role from VS_ROLE (like isWorkerAgent). One reader for both ACP
 * gate points, so their scoping cannot drift: the $SHELL shim's check (runner/shell-gate-check.mjs) and agy's native PreToolUse
 * hook (runner/agy-hook.mjs; agy runs run_command in a PTY terminal, never `$SHELL -c`).
 */
export function acpGateRefusal(command, { env = process.env, cwd = process.cwd(), now = Date.now() } = {}) {
  const drainFile = env.VS_SHELL_GATE_DRAIN;
  const worker = String(env.VS_ROLE ?? '').trim().toLowerCase() === 'worker';
  return shellCommandRefusal(command, { drain: drainFile ? activeDrain(drainFile, now) : null, worker, now, cwd, env })
    ?? (usesSourceGuard({}, env) ? sourceCommandRefusal(command, { cwd, env }) : null);
}

/** The PATH gate's decision for one expanded command and its argv (idea-3753 deps, R17, or worker R19). */
export function argvRuleRefusal(cmd, args, opts) {
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') return depsArgvRefusal(cmd, args, opts);
  if (opts?.sourceGuard || usesSourceGuard({}, opts?.env)) return sourceArgvRefusal(cmd, args, opts);
  if (cmd === 'mkdir') return mkdirArgvRefusal(args, opts);
  return null;
}

export { RELEASE_LANE, releaseRefusal } from '../server/release-gate.mjs'; // R10 lives in server/ so the release scripts (and their test fixtures) carry it
