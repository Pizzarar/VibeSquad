// Claude Code PreToolUse hook for runner agents (ideas 198 + 186): while a `vs restart` drains the runner, a NEW background
// command (Bash/PowerShell with run_in_background) is refused with a clear message instead of becoming a park hold the
// restart has to wait out. idea-697: so is a FOREGROUND command that backgrounds itself (`nohup x &`, setsid; selfBackgrounds).
// Other foreground commands and everything outside a drain pass untouched.
//   node runner/drain-hook.mjs <runner home>/drain.json      (installed by adapters/claude.mjs via --settings hooks)
// The drain file is written by Runner.setDrain and removed on clear, expiry and runner start; the hook also checks `until`
// itself, so a file a crashed runner left behind never blocks anything past its TTL. Any read/parse error allows (exit 0).
// Exit 2 + stderr is Claude Code's "block this tool call and show the model why".
// idea-767: with --git-guard (installed for role=worker agents only) the same hook also refuses destructive git in a repo's
// main checkout (runner/git-guard.mjs). Workers always read stdin; everyone else keeps the no-drain fast path.
// B4: it also refuses a dir created outside the managed roots (R19) and a long sleep / poll loop (R6): runner/rule-gates.mjs.
// idea-3396: with --suite-guard (installed for non-textOnly Claude agents) it refuses background full-suite runs under 2 h.
//   node runner/drain-hook.mjs [--git-guard] [--source-guard] [--suite-guard] <drain.json | ->
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyTestRun } from './suite-classify.mjs';

export const DRAIN_TOOLS = new Set(['Bash', 'PowerShell']);

/** The refusal text an agent sees for a background launch while draining. */
export function drainRefusalText(drain) {
  if (drain?.kind === 'request') { // idea-476: a server-side restart request is open (runner setRequestDrain); vs restart has not started yet
    const what = drain.request?.id ? `restart request ${drain.request.id}${drain.request.tip ? `, tip ${drain.request.tip}` : ''}` : 'a restart request';
    return `restart drain open (${what}): new background commands are refused so the restart is not held up. ` +
      'Run it in the foreground, or start it after the restart: leads/Buddies arm `vs watch add --restart` and end the turn; workers finish the turn and rerun it after the restart. Already-running background work keeps running.';
  }
  const until = Number.isFinite(drain?.until) ? new Date(drain.until).toISOString() : 'shortly';
  return `VibeSquad is draining for a runtime restart (${drain?.reason || 'vs restart'}; drain ends by ${until} at the latest): ` +
    'new background commands are refused so the restart is not held up. Already-running background work keeps running. ' +
    'Do not start the suite/build in the foreground instead: end your turn (leads/Buddies: arm `vs watch add --restart` first; workers: just finish) and rerun it after the restart.';
}

// idea-697: a FOREGROUND command that backgrounds itself (`nohup x > log &`, `setsid x`, `(x &)`, `disown`) leaves the tool
// shell at once: the shell exits, the work is reparented outside the CLI's tree and no park hold or drain refusal ever sees
// it. Quoted strings, escapes and comments are dropped first (`echo "a & b"`, `grep '&'`), so only a real control operator
// counts; `&&`, `2>&1`, `>&2`, `&>`, `|&` never match. PowerShell: `&` is the call operator, so only Start-Job /
// Start-ThreadJob, Start-Process without -Wait, and a statement-ending `&` (PowerShell 7's background job) count.
const BASH_STRIP = /\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g;
const PS_STRIP = /`[\s\S]|'(?:[^']|'')*'|"(?:[^"`]|`[\s\S])*"/g;
const COMMENT = /(^|\s)#.*$/gm;
const BASH_AMP = /(?:^|[^&|<>])&(?![&>])/m;
// Review L3: nohup / setsid / disown count only in COMMAND position (line start, or after ; & | && || ( { ` $( and an
// optional `then`/`do`/`else`, `sudo`/`exec`/`command`/`time`/`env`, and VAR=value prefixes), so an argument such as
// `cat nohup.out` or `git checkout fix/nohup-leak` passes.
const BASH_DETACH = /(?:^|[;&|({`]|\$\()\s*(?:(?:then|do|else|sudo|exec|command|time|env)\s+)*(?:[A-Za-z_]\w*=\S*\s+)*(?:nohup|setsid|disown)(?=$|[\s;&|)])/m;
// Arithmetic ($(( a & b )), (( x & 1 ))) is not a control operator: dropped before the & check.
const ARITH = /\$?\(\((?:[^()]|\([^()]*\))*\)\)/g;
// A heredoc body is data (`git commit -F - <<'EOF' ... R&D ... EOF`): dropped, its opening line kept.
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?^\s*\2\s*$/gm;
export function selfBackgrounds(command, tool = 'Bash') {
  const raw = String(command ?? '');
  if (!raw.trim()) return false;
  if (tool === 'PowerShell') {
    const t = raw.replace(PS_STRIP, ' _ ').replace(COMMENT, '$1'); // a placeholder: a call operator's quoted path stays an operand
    if (/\bStart-(?:Thread)?Job\b/i.test(t)) return true;
    if (/&\s*(?:$|;|\r?\n)/m.test(t.replace(/&&/g, ' '))) return true;
    return t.split(/[;\r\n|]/).some((seg) => /\bStart-Process\b|\bsaps\b/i.test(seg) && !/-Wait\b/i.test(seg));
  }
  const t = raw.replace(HEREDOC, '<<_$3\n').replace(BASH_STRIP, ' _ ').replace(COMMENT, '$1').replace(ARITH, ' _ ');
  return BASH_AMP.test(t) || BASH_DETACH.test(t);
}

/** The refusal text for a foreground command that backgrounds itself while draining (idea-697). */
export function drainDetachRefusalText(drain) {
  const what = drain?.kind === 'request'
    ? `restart drain open (${drain.request?.id ? `restart request ${drain.request.id}` : 'a restart request'})`
    : `VibeSquad is draining for a runtime restart (${drain?.reason || 'vs restart'})`;
  return `${what}: this command backgrounds itself (\`&\`, nohup, setsid or disown; PowerShell Start-Job / Start-Process without -Wait). ` +
    'Work started that way leaves your shell at once, outside anything the restart can see, so new detached work is refused during a drain ' +
    '(and the runner stops any that slips through). Run it in the foreground without & / nohup only if it is short; otherwise end your turn (leads/Buddies: arm `vs watch add --restart` first; workers: just finish) and rerun it after the restart.';
}

// idea-3396 / idea-3522: a background Bash/PowerShell suite run the harness kills at its default 30 min timeout loses the suite slot (Bug59).
// Fails toward refusal (Bug128): only runs that `classifyTestRun` (runner/suite-classify.mjs) places in the small lane (1..4 explicit
// test files, no globs/dirs/flags, and no --queue) are exempted. Over-refusal costs one retry with `timeout: 7200000`.
export const SUITE_BG_MIN_TIMEOUT_MS = 7200000;
const SUITE_WORDS = /\b(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?test|npm\s+t)\b|run-tests\.mjs|--queue/;

function splitShellWords(seg) {
  const words = [];
  let cur = '';
  let inWord = false;
  let hasDynamic = false;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === "'") {
      inWord = true;
      const end = seg.indexOf("'", i + 1);
      if (end < 0) return null;
      cur += seg.slice(i + 1, end);
      i = end;
      continue;
    }
    if (c === '"') {
      inWord = true;
      i++;
      while (i < seg.length && seg[i] !== '"') {
        if (seg[i] === '\\' && i + 1 < seg.length) { cur += seg[i + 1]; i += 2; continue; }
        if (seg[i] === '$' || seg[i] === '`') hasDynamic = true;
        cur += seg[i++];
      }
      if (i >= seg.length) return null;
      continue;
    }
    if (/\s/.test(c)) {
      if (inWord) { words.push({ text: cur, dynamic: hasDynamic }); cur = ''; inWord = false; hasDynamic = false; }
      continue;
    }
    if (c === '>' || c === '<') {
      if (inWord && /^\d+$/.test(cur)) { cur = ''; inWord = false; hasDynamic = false; }
      else if (inWord) { words.push({ text: cur, dynamic: hasDynamic }); cur = ''; inWord = false; hasDynamic = false; }
      // Stop collecting command args once a redirection starts.
      break;
    }
    if (c === '\\' && i + 1 < seg.length) { inWord = true; cur += seg[++i]; continue; }
    if (c === '$' || c === '`') hasDynamic = true;
    inWord = true;
    cur += c;
  }
  if (inWord) words.push({ text: cur, dynamic: hasDynamic });
  return words;
}

function extractSuiteFiles(words) {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i].text) || /^\$env:/i.test(words[i].text) || ['env', 'command', 'exec', 'time', 'nice'].includes(path.basename(words[i].text).toLowerCase()))) {
    i++;
  }
  const cmd = path.basename(words[i]?.text ?? '').toLowerCase().replace(/\.exe$/, '');
  let argStart = -1;
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') {
    if (words[i + 1]?.text === 'test' || (cmd === 'npm' && words[i + 1]?.text === 't')) argStart = i + 2;
    else if (words[i + 1]?.text === 'run' && words[i + 2]?.text === 'test') argStart = i + 3;
  } else if (cmd === 'node' || cmd === 'node.exe') {
    const idx = words.findIndex((w, j) => j > i && /(?:^|[\\/])run-tests\.mjs$/.test(w.text));
    if (idx >= 0) argStart = idx + 1;
  } else if (/(?:^|[\\/])run-tests\.mjs$/.test(words[i]?.text ?? '')) {
    argStart = i + 1;
  }
  if (argStart < 0) return null;
  let rest = words.slice(argStart);
  if (rest[0]?.text === '--') rest = rest.slice(1);
  if (rest.some((w) => w.dynamic)) return null;
  return rest.map((w) => w.text).filter((a) => a !== '--ignore-drain');
}

export function isFullSuiteCommand(command, { root = process.cwd() } = {}) {
  const t = String(command ?? '');
  if (/--queue(?=$|[\s"'=])/.test(t)) return true;
  if (!SUITE_WORDS.test(t)) return false;
  // Split on shell command separators (outside quotes) and verify every suite invocation qualifies for the small lane.
  const segs = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      cur += c;
      if (c === '\\' && q === '"' && i + 1 < t.length) cur += t[++i];
      else if (c === q) q = '';
      continue;
    }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      segs.push(cur);
      cur = '';
      if ((c === '|' || c === '&') && t[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) segs.push(cur);
  let sawSuite = false;
  for (const seg of segs) {
    if (!SUITE_WORDS.test(seg)) continue;
    const words = splitShellWords(seg);
    if (!words) return true;
    const files = extractSuiteFiles(words);
    if (!files) return true;
    sawSuite = true;
    if (!classifyTestRun(files, { root }).small) return true;
  }
  return !sawSuite;
}
export function suiteBgRefusal(input) {
  try {
    if (input?.tool_name !== 'Bash' && input?.tool_name !== 'PowerShell') return null;
    const ti = input?.tool_input;
    if (ti?.run_in_background !== true || !isFullSuiteCommand(ti?.command, { root: input?.cwd || process.cwd() })) return null;
    const to = Number(ti?.timeout);
    if (Number.isFinite(to) && to >= SUITE_BG_MIN_TIMEOUT_MS) return null;
    return `background full-suite run (npm test / run-tests.mjs / --queue) needs \`timeout: ${SUITE_BG_MIN_TIMEOUT_MS}\` (2 h): the harness kills a background command at its default 30 min, ` +
      'which loses your FIFO suite slot while queued or running. Only small-lane runs (1-4 explicit test files, no globs/dirs/flags, no --queue) are exempt. Rerun with timeout 7200000 (and run_in_background true).';
  } catch {
    return null; // fail open, like the other guards
  }
}

/** Pure: the refusal text when `input` (the hook's stdin JSON) is a background launch during an unexpired drain, else null. */
export function drainHookDecision(input, drain, now = Date.now()) {
  if (!drain || !Number.isFinite(drain.until) || now >= drain.until) return null;
  if (!DRAIN_TOOLS.has(input?.tool_name)) return null;
  if (input?.tool_input?.run_in_background === true) return drainRefusalText(drain);
  if (selfBackgrounds(input?.tool_input?.command, input.tool_name)) return drainDetachRefusalText(drain); // idea-697
  return null;
}

// idea-673: the drain file lags an abort (the server clears the request drain on its next tick, ~15 s, or the drain lapses
// within its 5 min TTL if that call fails). A request-only drain is lifted here at once when the request it names is
// no longer current or no longer holds background work: aborted, done, queued, or firing once vs restart launch is
// confirmed or failed (not pending, idea-4011: the script's own drain, kind 'restart', hasn't taken over yet) or past
// FIRING_DRAIN_MAX_MS. A missing or unreadable request file keeps the refusal (fail closed: the drain file is the
// runner's word, this is only a shortcut). <vs home>/restart-request.json = dirname(dirname(drainFile)).
export const FIRING_DRAIN_MAX_MS = 15 * 60_000; // keep in sync with server/restart-request.mjs FIRING_DRAIN_MAX_MS
export const REQUEST_FILE = 'restart-request.json';
export function requestFileFor(drainFile) { return path.join(path.dirname(path.dirname(path.resolve(drainFile))), REQUEST_FILE); }
export function requestDrainLifted(drain, doc, now = Date.now()) {
  if (drain?.kind !== 'request' || !doc || typeof doc !== 'object' || !('current' in doc)) return false;
  const cur = doc.current;
  if (!cur) return true;
  if (drain.request?.id && cur.id !== drain.request.id) return true;
  if (cur.state === 'done' || cur.state === 'aborted' || cur.state === 'queued') return true;
  if (cur.state !== 'firing') return false;
  if (cur.launch && !cur.launch.pending) return true;
  const fired = Date.parse(cur.firedAt ?? '');
  return Number.isFinite(fired) && now - fired >= FIRING_DRAIN_MAX_MS;
}
export function readRequestDoc(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

// idea-476: an unreadable drain file fails OPEN (a broken file must never block every background command), but not
// silently: anything but "no file" (no drain, the common case) leaves a line on stderr, which the CLI keeps in its hook
// output, so the agent and the transcript show that the drain could not be checked.
export function readDrain(file, warn = (m) => process.stderr.write(`${m}\n`)) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch (e) {
    if (e?.code !== 'ENOENT') warn(`vs drain-hook: drain file unreadable (${e?.code ?? e?.message ?? e}); background commands are allowed`);
    return null;
  }
  try { return JSON.parse(raw); } catch (e) {
    warn(`vs drain-hook: drain file is not valid JSON (${e?.message ?? e}); background commands are allowed`);
    return null;
  }
}

/** The drain in force for `file` now (unexpired, its request not lifted), else null. Shared by this hook and the ACP shell gate
 *  (runner/shell-gate-check.mjs), so both see the same drain. */
export function activeDrain(file, now = Date.now()) {
  const drain = file && file !== '-' ? readDrain(file) : null;
  if (!drain || !Number.isFinite(drain.until) || now >= drain.until) return null;
  return requestDrainLifted(drain, readRequestDoc(requestFileFor(file)), now) ? null : drain;
}

const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
if (process.argv[1] && norm(fileURLToPath(import.meta.url)) === norm(process.argv[1])) {
  const argv = process.argv.slice(2);
  const gitGuard = argv.includes('--git-guard');
  const drainPath = argv.find((a) => !a.startsWith('--')) ?? '';
  // idea-673: a request drain whose request already ended (or was replaced) is lifted here, before the server's next tick.
  const drain = activeDrain(drainPath);
  const draining = Boolean(drain);
  const sourceGuard = argv.includes('--source-guard');
  const suiteGuard = argv.includes('--suite-guard'); // idea-3396: installed for every Claude agent by adapters/claude.mjs
  if (!draining && !gitGuard && !sourceGuard && !suiteGuard) process.exit(0);
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('error', () => process.exit(0));
  process.stdin.on('end', async () => {
    let input = null;
    try { input = JSON.parse(raw); } catch { process.exit(0); }
    let why = draining ? drainHookDecision(input, drain) : null;
    if (!why && suiteGuard) why = suiteBgRefusal(input);
    if (!why && sourceGuard) {
      try {
        const { sourceToolRefusal } = await import('./source-guard.mjs');
        why = sourceToolRefusal(input, input?.cwd || process.cwd(), process.env);
      } catch (e) {
        process.stderr.write(`vs source-guard: check failed (${e.message}); command allowed\n`);
      }
    }
    if (!why && gitGuard) {
      try {
        const { gitGuardDecision } = await import('./git-guard.mjs');
        why = gitGuardDecision(input);
      } catch (e) {
        process.stderr.write(`vs git-guard: check failed (${e?.message ?? e}); command allowed\n`);
      }
    }
    if (!why && gitGuard) {
      // B4 (docs/lanes/model-agnostic-ops/SPEC.md): the worker-only rule gates, shared with the ACP PATH shims (runner/rule-gates.mjs).
      try {
        const { hookRuleRefusal } = await import('./rule-gates.mjs');
        why = hookRuleRefusal(input);
      } catch (e) {
        process.stderr.write(`vs rule-gates: check failed (${e?.message ?? e}); command allowed\n`);
      }
    }
    if (!why) process.exit(0);
    process.stderr.write(why + '\n');
    process.exit(2);
  });
}
