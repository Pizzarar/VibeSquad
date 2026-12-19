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
import { dirGuardRefusal, dirsCreatedBy, isWorkerAllowedDir } from './dir-guard.mjs';
import { usesSourceGuard } from './git-guard.mjs';
import { workerToolRefusal, sourceArgvRefusal, sourceCommandRefusal } from './source-guard.mjs';
import { activeDrain, drainHookDecision } from './drain-hook.mjs';

/** R6: a foreground `sleep` this long (seconds) is a wait, not a pause. Waiting is `vs wait <id> --timeout` / `vs watch add`. */
export const WAIT_SLEEP_MAX_S = 30;
/** R6: a sleep this long inside a while/until/for loop is a poll loop. Shorter ones (retry-until-up in a test) pass. */
export const POLL_LOOP_SLEEP_MIN_S = 3;
/** R6 (idea-2949): a wait with a clear bound is a foreground check, not a heartbeat: a `timeout N` wrapper, or a finite for-loop, totalling at most this many seconds. */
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
    '`vs watch add <ids...>` and end the turn (leads/Buddies). A bounded foreground check passes: `timeout <=300 ...`, a finite `for` loop totalling <=300s, or an `npm test` / `node --test` / `npx playwright` run.';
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
const TIMEOUT_CALL = /(?:^|[;&|({`\s])timeout\s+(?:-[-\w=]+\s+)*(\d+(?:\.\d+)?[smhd]?)(?=\s)/g;
// A foreground test / e2e run (it owns its own waits; its readiness retries are not an agent heartbeat).
const TEST_RUN = /(?:^|[;&|({`\s])(?:npm\s+(?:run\s+)?(?:test|e2e)\b|npx\s+(?:--\S+\s+)*playwright\b|playwright\s+test\b|node\s+(?:\S+\s+)*--test\b|pytest\b)/;
const UNBOUNDED_LOOP = /\b(?:while\s+(?:true|:)\b|until\s+(?:false)\b|for\s*\(\(\s*;\s*;\s*\)\))/;
const SLEEP_CALL = /(?:^|[;&|({`\s])(?:sleep|Start-Sleep)\s+((?:-\w+\s+)?[^\s;&|)}]+)/gi;

/** True when a `timeout` wrapper in `src` caps the command at BOUNDED_WAIT_MAX_S or less. */
function hasBoundedTimeout(src) {
  for (const m of src.matchAll(TIMEOUT_CALL)) {
    const s = sleepSeconds(m[1]);
    if (s !== null && s > 0 && s <= BOUNDED_WAIT_MAX_S) return true;
  }
  return false;
}
/** Iterations of a `for x in <list>` loop head whose body starts at `span[0]`, or null when unknown / unbounded. */
function forIterations(src, [a, b]) {
  const head = /^for\s+\w+\s+in\s+([^;\n]*)[;\n]/.exec(src.slice(a, b));
  if (!head) return null;
  const list = head[1].trim();
  const brace = /^\{(\d+)\.\.(\d+)\}$/.exec(list);
  if (brace) return Math.abs(Number(brace[2]) - Number(brace[1])) + 1;
  const seq = /^\$\(\s*seq\s+(\d+)(?:\s+(\d+))?\s*\)$/.exec(list);
  if (seq) return seq[2] === undefined ? Number(seq[1]) : Math.abs(Number(seq[2]) - Number(seq[1])) + 1;
  if (/[$`*]/.test(list)) return null;
  return list.split(/\s+/).filter(Boolean).length;
}

/** R6 for a whole shell command line (the Claude hook): a long sleep anywhere, or a sleep of POLL_LOOP_SLEEP_MIN_S+ in a loop. */
export function pollCommandRefusal(command) {
  const t = String(command ?? '').replace(HEREDOC, '<<_$3\n').replace(COMMENT, '$1');
  const src = t.replace(STRIP, (s) => (/^["']/.test(s) ? ' _ ' : s)); // quoted text is data; bash -c bodies are rescanned below
  const spans = loopSpans(src);
  const timeoutBound = hasBoundedTimeout(src);
  if (timeoutBound) return null; // `timeout 120 bash -c 'until ...; do sleep 5; done'`: the wrapper is the bound
  const testRun = TEST_RUN.test(src) && !UNBOUNDED_LOOP.test(src);
  for (const m of src.matchAll(SLEEP_CALL)) {
    const span = spans.find(([a, b]) => m.index >= a && m.index < b);
    const inLoop = !!span;
    const operand = m[1].replace(/^-\w+\s+/, ''); // Start-Sleep -Seconds 5
    const s = sleepSeconds(operand);
    if (s === null) continue;
    if (s <= BOUNDED_WAIT_MAX_S) {
      if (testRun) continue; // a foreground test run with its own bounded retries
      const n = span && forIterations(src, span);
      if (n && n * s <= BOUNDED_WAIT_MAX_S && !UNBOUNDED_LOOP.test(src)) continue; // a finite for-loop with a clear total
    }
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
export function mkdirArgvRefusal(args, { cwd = process.cwd(), env = process.env } = {}) {
  const quoted = (args ?? []).map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
  const bad = dirsCreatedBy(`mkdir ${quoted}`, { cwd, env }).find((p) => !isWorkerAllowedDir(p, { env }));
  return bad ? dirGuardRefusal(bad) : null;
}

/** R19 for the Claude hook: any mkdir / git clone / cp -r in the command that creates a dir outside the managed roots. */
export function scratchCommandRefusal(command, { cwd = process.cwd(), env = process.env, powershell = false } = {}) {
  if (!/\b(mkdir|md|clone|cp|copy-item|new-item)\b/i.test(String(command ?? ''))) return null;
  const bad = dirsCreatedBy(command, { cwd, env, powershell }).find((p) => !isWorkerAllowedDir(p, { env }));
  return bad ? dirGuardRefusal(bad) : null;
}

/** The PreToolUse hook's worker-only checks for protected writes, R19 and R6. */
export function hookRuleRefusal(input, { env = process.env } = {}) {
  const protectedWrite = workerToolRefusal(input, input?.cwd, env);
  if (protectedWrite) return protectedWrite;
  const tool = input?.tool_name;
  if (tool !== 'Bash' && tool !== 'PowerShell') return null;
  const command = input?.tool_input?.command;
  if (typeof command !== 'string') return null;
  return scratchCommandRefusal(command, { cwd: input?.cwd || process.cwd(), env, powershell: tool === 'PowerShell' }) ?? pollCommandRefusal(command);
}

/**
 * The ACP $SHELL gate's decision for the command string an ACP agent hands its shell (`$SHELL -c <command>`), judged once at
 * depth 0: during an open restart `drain` (activeDrain), a command that backgrounds itself is refused for every role (the Claude
 * hook's drainHookDecision on the same text); a worker's long sleep / poll loop is refused (R6, pollCommandRefusal).
 */
export function shellCommandRefusal(command, { drain = null, worker = false, now = Date.now(), cwd, env } = {}) {
  const tool = { tool_name: 'Bash', tool_input: { command: String(command ?? '') } };
  return drainHookDecision(tool, drain, now) ?? (worker ? pollCommandRefusal(command) ?? workerToolRefusal(tool, cwd, env) : null);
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

/** The PATH gate's decision for one expanded command and its argv (R17 or worker R19). */
export function argvRuleRefusal(cmd, args, opts) {
  if (opts?.sourceGuard || usesSourceGuard({}, opts?.env)) return sourceArgvRefusal(cmd, args, opts);
  if (cmd === 'mkdir') return mkdirArgvRefusal(args, opts);
  return null;
}

export { RELEASE_LANE, releaseRefusal } from '../server/release-gate.mjs'; // R10 lives in server/ so the release scripts (and their test fixtures) carry it
