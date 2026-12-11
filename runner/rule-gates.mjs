// Model-agnostic rule gates (docs/lanes/model-agnostic-ops/SPEC.md, block B4). A team rule that only lives in the prompt is skipped
// by providers that follow prompts loosely, so each rule here is a pure check that every provider reaches:
//   Claude  -> the PreToolUse hook (runner/drain-hook.mjs --git-guard, workers only) calls hookRuleRefusal.
//   any ACP -> the PATH gate (runner/git-shim/{mkdir,sleep} -> runner/cmd-guard-check.mjs) calls argvRuleRefusal.
//   R10     -> the release scripts call releaseRefusal themselves, so no agent path (hook, shim or none) can skip it.
// R10 (release scripts) is server/release-gate.mjs, re-exported here.
// Each function returns the refusal text, or null to allow. Not a sandbox (see the header of runner/git-guard.mjs).
import { dirGuardRefusal, dirsCreatedBy, isManagedDir } from './dir-guard.mjs';

/** R6: a foreground `sleep` this long (seconds) is a wait, not a pause. Waiting is `vs wait <id> --timeout` / `vs watch add`. */
export const WAIT_SLEEP_MAX_S = 30;
/** R6: a sleep this long inside a while/until/for loop is a poll loop. Shorter ones (retry-until-up in a test) pass. */
export const POLL_LOOP_SLEEP_MIN_S = 3;
const UNIT = { s: 1, m: 60, h: 3600, d: 86400 };

/** Seconds named by a GNU sleep operand (`5`, `0.5`, `2m`, `1h`, `inf`), or null when it is not a duration (a variable, a flag). */
export function sleepSeconds(arg) {
  const t = String(arg ?? '').trim().toLowerCase();
  if (/^inf(inity)?$/.test(t)) return Infinity;
  const m = /^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$/.exec(t);
  return m ? Number(m[1]) * UNIT[m[2] || 's'] : null;
}
/** Total seconds of a sleep's operands (GNU sleep adds them); null when none parses. */
const sleepTotal = (args) => {
  const vals = args.filter((a) => !a.startsWith('-')).map(sleepSeconds);
  return vals.length && vals.every((v) => v !== null) ? vals.reduce((a, b) => a + b, 0) : null;
};

export function pollRefusalText(why) {
  return `vs rule-gate R6: refused (${why}). Waiting is not done with sleep: use \`vs wait <id> --timeout <s>\` (workers) or ` +
    '`vs watch add <ids...>` and end the turn (leads/Buddies); run tests and builds in the foreground with a larger timeout.';
}

/** R6 for ONE sleep invocation (the PATH gate sees argv only): refuses a long wait. */
export function sleepArgvRefusal(args) {
  const total = sleepTotal(args ?? []);
  return total !== null && total >= WAIT_SLEEP_MAX_S ? pollRefusalText(`\`sleep ${args.join(' ')}\` waits ${Number.isFinite(total) ? `${total}s` : 'forever'}, limit ${WAIT_SLEEP_MAX_S}s`) : null;
}

const STRIP = /\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g;
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?^\s*\2\s*$/gm;
const COMMENT = /(^|\s)#.*$/gm;
const LOOP = /(?:^|[;&|({`]|\$\()\s*(?:while|until|for)\b/m;
const SLEEP_CALL = /(?:^|[;&|({`\s])(?:sleep|Start-Sleep)\s+((?:-\w+\s+)?[^\s;&|)}]+)/gi;

/** R6 for a whole shell command line (the Claude hook): a long sleep anywhere, or a sleep of POLL_LOOP_SLEEP_MIN_S+ in a loop. */
export function pollCommandRefusal(command) {
  const t = String(command ?? '').replace(HEREDOC, '<<_$3\n').replace(COMMENT, '$1');
  const src = t.replace(STRIP, (s) => (/^["']/.test(s) ? ' _ ' : s)); // quoted text is data; bash -c bodies are rescanned below
  const inLoop = LOOP.test(src);
  for (const m of src.matchAll(SLEEP_CALL)) {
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
export function mkdirArgvRefusal(args, { cwd = process.cwd(), env = process.env } = {}) {
  const quoted = (args ?? []).map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
  const bad = dirsCreatedBy(`mkdir ${quoted}`, { cwd, env }).find((p) => !isManagedDir(p, { env }));
  return bad ? dirGuardRefusal(bad) : null;
}

/** R19 for the Claude hook: any mkdir / git clone / cp -r in the command that creates a dir outside the managed roots. */
export function scratchCommandRefusal(command, { cwd = process.cwd(), env = process.env, powershell = false } = {}) {
  if (!/\b(mkdir|md|clone|cp|copy-item|new-item)\b/i.test(String(command ?? ''))) return null;
  const bad = dirsCreatedBy(command, { cwd, env, powershell }).find((p) => !isManagedDir(p, { env }));
  return bad ? dirGuardRefusal(bad) : null;
}

/** The PreToolUse hook's worker-only decision for a Bash/PowerShell call: R19 then R6. */
export function hookRuleRefusal(input, { env = process.env } = {}) {
  const tool = input?.tool_name;
  if (tool !== 'Bash' && tool !== 'PowerShell') return null;
  const command = input?.tool_input?.command;
  if (typeof command !== 'string') return null;
  return scratchCommandRefusal(command, { cwd: input?.cwd || process.cwd(), env, powershell: tool === 'PowerShell' }) ?? pollCommandRefusal(command);
}

/** The PATH gate's decision for one command (`mkdir` | `sleep`) and its argv. */
export function argvRuleRefusal(cmd, args, opts) {
  if (cmd === 'mkdir') return mkdirArgvRefusal(args, opts);
  if (cmd === 'sleep') return sleepArgvRefusal(args);
  return null;
}

export { RELEASE_LANE, releaseRefusal } from '../server/release-gate.mjs'; // R10 lives in server/ so the release scripts (and their test fixtures) carry it
