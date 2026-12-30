// Worker main-checkout git guard (idea-767, R12 from EFI lesson 9011cb76: a worker's `git reset` in EFI's shared main
// checkout wiped 3 Buddies' uncommitted edits). Runs inside the claude PreToolUse hook (runner/drain-hook.mjs
// --git-guard), which adapters/claude.mjs installs for every role=worker agent on this runner, so it covers every Squad
// on the machine. The non-worker source guard shares the commit check (R17, idea-2793).
//
// A worker's Bash/PowerShell call is refused when it would run a destructive git command (reset --hard, checkout of
// paths / `checkout .` / checkout -f, switch -f, clean (not -n), stash push/pop/apply/drop/clear/branch, restore) in a
// repo's MAIN checkout: the first `.git` found walking up from the target dir is a directory, not a gitfile. Inside a
// linked worktree (`.git` is a file) or outside any repo it passes. The target dir follows the hook's cwd through
// `cd`/`pushd`/Set-Location, `( )` subshells, `git -C` (cumulative), `--work-tree`/`--git-dir` (and GIT_WORK_TREE /
// GIT_DIR prefixes, exports or the agent's inherited env, carried into every nested shell), `env -C`/`sudo -D`,
// `bash -c`/`sh -c`/eval/`env -S` bodies and $(...) substitutions (checked in the dir the shell is in at that point),
// case arms and pushd/popd stacks. Compound-command keywords (if/then/do/while/{/function ...) and wrappers
// (env/sudo/nice/time/timeout/exec/command/xargs by basename, with their option arguments) are stripped first; operands
// xargs appends count as paths. A destructive command whose dir cannot be resolved (cd "$(...)", unset $VAR) fails
// closed. Read-only git, `--help`, `checkout -b`/branch switches and `clean -n`/`stash list|show` always pass.
// idea-888 adds the shared-branch writes R17 names (commit, merge, rebase, pull, cherry-pick, revert, am) to the same
// classifier, so the hook and the PATH gate below refuse the same set.
//
// Provider-neutral PATH gate (idea-888): the hook above exists only for Claude. Every role=worker agent, whatever its
// provider (claude, agy/Gemini, opencode, Codex over ACP), also gets runner/git-shim/ first on PATH (applyGitShim, called by
// runner.mjs agentEnv). Its `git` is a POSIX sh script: argv that holds none of the write subcommand names execs the real git
// at once (no node start: git is called constantly); otherwise runner/git-guard-check.mjs judges the real argv + cwd +
// GIT_DIR/GIT_WORK_TREE with gitArgvViolation (this file: same classifier, same main-checkout test) and the shim execs the
// real git only on exit 0. Any other outcome (refusal, node missing, a crash) refuses the write: it fails closed.
// Main checkouts under fixed scratch roots are exempt there only: unlike the hook, the PATH gate also sees git run by scripts and
// test suites (`git init` + commit in a mkdtemp repo), and a shared project checkout never lives in a temp dir.
// Aliases (round 1 of the Tier A review): the shim's fast path runs only for a subcommand on GIT_SAFE_BUILTINS (git never
// lets an alias shadow a builtin), so `git -c alias.x=reset x --hard`, --config-env and config-file aliases all reach the
// check, and classifyGit (hook and shim alike) resolves a non-builtin subcommand with `git <globals> config --get
// alias.<sub>` and judges the expansion; a `!shell` alias, or one that cannot be resolved, is refused in a main checkout.
// What the PATH gate does NOT cover (an accident guard, not a sandbox): an absolute git path (/usr/bin/git), a PATH
// the agent rewrites, libgit2/JGit tools that never exec git, git writes outside the classifier (apply, rm, mv,
// non-branch update-ref, branch -f, read-tree -u, checkout-index, external git-<x> commands), and win32 (no shim yet: the Claude hook
// still covers Claude workers there). git's own children (hooks, `pull` -> merge, an external git-<x>) get git's exec-path
// first on PATH, so they bypass the shim; only the outer command is judged.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants as fsConstants, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveManagedScratchRoot, testTempRoot } from '../server/scratch-paths.mjs';
import { ENV_SHIM_MARKER } from './env-redact.mjs';

const OPS = ['&&', '||', ';;', ';', '|&', '|', '&', '\n', '(', ')'];
// Leading reserved words of compound commands: `if x; then git ...; fi`, `for ...; do git ...; done`, `{ git ...; }`.
// They are words, not tokenizer operators, so `find -exec {} \;` and `--format={x}` keep their braces.
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', 'fi', 'done', 'esac', '{', '}', '!']);
// Command wrappers: `short` = short flags that take a value, `long` = long options that take one (also `--x=v`),
// `chdir` = flags that move the wrapped command's dir, `split` = flags whose value is itself a command line,
// `positional` = leading operands before the command (timeout's DURATION), `unset`/`clear` = env flags that drop variables,
// `appends` = the wrapper adds operands to the end of the command. Matched by basename, quoted or not (`/usr/bin/env`, "env").
const WRAPPERS = {
  env: { short: 'uCS', long: ['unset', 'chdir', 'split-string'], chdir: ['-C', '--chdir'], split: ['-S', '--split-string'], unset: ['-u', '--unset'], clear: ['-i', '--ignore-environment'] },
  sudo: { short: 'ugCDhprtUTR', long: ['user', 'group', 'close-from', 'chdir', 'host', 'prompt', 'role', 'type', 'other-user', 'command-timeout', 'chroot'], chdir: ['-D', '--chdir'] },
  nice: { short: 'n', long: ['adjustment'] },
  time: { short: 'fo', long: ['format', 'output'] },
  timeout: { short: 'sk', long: ['signal', 'kill-after'], positional: 1 },
  exec: { short: 'a', long: [] },
  nohup: {},
  // 1219C-G grok r6 L1: `stdbuf -oL chmod 755 <file>` (each of -i/-o/-e takes a buffering mode).
  stdbuf: { short: 'ioe', long: ['input', 'output', 'error'] },
  // xargs appends stdin words as operands (`echo . | xargs git checkout --`); optional-value flags (-i/-e/-l) only attach.
  // `optional` = flags whose value only attaches (`-icat`), `replace` = the replace-string flags (-I R, -i[R], --replace[=R]).
  xargs: { short: 'ILnPdEsa', long: ['max-args', 'max-procs', 'delimiter', 'max-chars', 'arg-file', 'process-slot-var'], appends: true,
    optional: 'iel', replace: ['-I', '-i', '--replace'] },
  command: {},
  builtin: {},
};
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const CD = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const UNKNOWN = Symbol('unknown-dir');

/**
 * Git Bash (MSYS) drive paths on win32: `/c/Users/x` and `/cygdrive/c/Users/x` are C:\Users\x (bash cd goes there, and MSYS
 * converts such argv and GIT_DIR / GIT_WORK_TREE values before native git.exe sees them), while path.resolve('/c/x') is
 * <current drive>:\c\x and would miss the main checkout. Other platforms, and other strings, are returned unchanged.
 */
export function msysToWin(p, platform = process.platform) {
  if (platform !== 'win32' || typeof p !== 'string') return p;
  const m = /^\/(?:cygdrive\/)?([A-Za-z])(\/.*)?$/.exec(p);
  return m ? `${m[1].toUpperCase()}:${m[2] ?? '/'}` : p;
}
/** path.resolve over host paths: every part goes through msysToWin first. */
const resolveHost = (...ps) => path.resolve(...ps.map((p) => msysToWin(p)));

// ---- shell tokenizer ----

function readBalanced(s, i, open, close) {
  // s[i] is just past `open`; returns [inner, indexAfterClose, closed] (closed: false when the input ends first)
  let depth = 1;
  let q = '';
  const start = i;
  for (; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = ''; else if (c === '\\' && q === '"') i++; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === '\\') i++;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return [s.slice(start, i), i + 1, true];
  }
  return [s.slice(start), s.length, false];
}

/**
 * Split a command line into words and operators. Words: { text, dynamic } (dynamic = holds a substitution or an
 * unresolvable variable). Each word's `subs` holds its $(...) / `...` bodies, checked as commands in the dir the shell is
 * in when that word is expanded; the top-level `subs` lists them all.
 *
 * `strict` (idea-2897 r11, the read-only Review only; other callers keep the older scan): fail closed on what this scan
 * cannot judge. A word is `dynamic` when bash would compute it at run time beyond a plain env lookup: $'...' (ANSI-C
 * escapes), brace expansion (`{a,b}`, `{a..b}`), special parameters ($1 $@ $* $# $? $- $$ $! $0 $_), $PWD / $OLDPWD (cd
 * changes them), and an unquoted value holding IFS whitespace or glob characters (it splits or globs). It also reports
 * `unterminated` (an open quote, backtick, $( or ${), `heredocOpen` (a heredoc still open at the end), `comment` (a # comment:
 * readBalanced does not know them, so a $(...) body with one may have been cut short) and sets heredocOdd for a `<<` form
 * this scan does not parse and a delimiter line only the lenient match took (`EOF ` or a tab before EOF without `<<-`).
 * r12: bash also expands an unquoted `~/` right after an unquoted `NAME=` (`TMPDIR=~/x`), so strict does too, and a word
 * starting with any other tilde form (`~-` = $OLDPWD, `~+` = $PWD, `~2` the dir stack, `~user`) is `dynamic`.
 */
export function tokenize(src, { env = process.env, vars = {}, powershell = false, redirects = false, strict = false } = {}) {
  const s = String(src ?? '');
  const out = [];
  const subs = [];
  let word = null;
  let unterminated = false;
  let comment = false;
  // `unq`: the word's unquoted literal characters, '\0' for any other part (quotes, expansions), for the brace check.
  const start = () => { if (!word) word = { text: '', dynamic: false, quoted: false, subs: [], unq: '' }; };
  const addSub = (body) => { start(); subs.push(body); word.subs.push(body); word.dynamic = true; word.unq += '\0'; };
  const BRACE = /\{[^{}]*(?:,|\.\.)[^{}]*\}/;
  const flush = () => {
    if (!word) return;
    const { unq, ...w } = word;
    if (strict && BRACE.test(unq)) w.dynamic = true;
    if (/[*?[]/.test(unq)) w.glob = true;
    out.push({ type: 'word', ...w });
    word = null;
  };
  const lookup = (name) => (Object.hasOwn(vars, name) ? vars[name] : env?.[name]);
  const STRICT_DYNAMIC = new Set(['_', 'PWD', 'OLDPWD']);
  const expandVar = (i, inQuotes = false) => {
    // s[i] === '$'; returns index after the reference
    if (strict && (/^[0-9@*#?$!-]$/.test(s[i + 1] ?? '') || (s[i + 1] === "'" && !inQuotes))) {
      // A special parameter or $'...': computed by bash. `$'` leaves the quote to the caller (its text is kept, marked dynamic).
      start(); word.dynamic = true; word.unq += '\0';
      return s[i + 1] === "'" ? i + 1 : i + 2;
    }
    if (s[i + 1] === '(') {
      const [inner, next, closed] = readBalanced(s, i + 2, '(', ')');
      if (!closed) unterminated = true;
      addSub(inner);
      if (inner.startsWith('(')) word.arith = true; // $((...)): arithmetic (idea-2900 r10)
      return next;
    }
    if (s[i + 1] === '{') {
      const [inner, next, closed] = readBalanced(s, i + 2, '{', '}');
      if (!closed) unterminated = true;
      const v = /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) && !(strict && STRICT_DYNAMIC.has(inner)) ? lookup(inner) : undefined;
      start(); word.unq += '\0';
      if (v === undefined) word.dynamic = true; else word.text += v;
      if (strict && v !== undefined && !inQuotes && /[\s*?[]/.test(v)) word.dynamic = true;
      // idea-2900 r10: a ${...} with an operator. Its body is not tokenized (`${x:-$(cmd)}` runs cmd unseen), and an
      // offset or subscript is arithmetic (`${a[x]}`, `${p:x}` with x='a[$(cmd)]' run cmd). A `${NAME:-literal}` default is not.
      if (v === undefined && !/^[A-Za-z_][A-Za-z0-9_]*(?::?[-+?=][^$`]*)?$/.test(inner)) word.paramOp = true;
      return next;
    }
    if (s[i + 1] === '[') { start(); word.arith = true; } // $[...]: old arithmetic syntax
    const m = /^(?:env:)?([A-Za-z_][A-Za-z0-9_]*)/i.exec(s.slice(i + 1));
    if (!m) { start(); word.text += '$'; word.unq += '\0'; return i + 1; }
    const v = strict && STRICT_DYNAMIC.has(m[1]) ? undefined : lookup(m[1]);
    start(); word.unq += '\0';
    if (v === undefined) word.dynamic = true; else word.text += v;
    if (strict && v !== undefined && !inQuotes && /[\s*?[]/.test(v)) word.dynamic = true;
    return i + 1 + m[0].length;
  };
  const heredocs = []; // delimiters whose bodies start after the next newline (bodies are data, not commands)
  // idea-2900 r10: an unquoted delimiter's body still expands $(...) / `...` / ${...} / $((...)) (heredocExpands), and a
  // delimiter word this scan cut short (`<<E"OF"`) ends somewhere else in bash (heredocOdd).
  let heredocExpands = false;
  let heredocOdd = false;
  const quotedDelims = [];
  const dashDelims = []; // `<<-` strips leading tabs from body lines; `<<` matches the delimiter line exactly
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<' && !powershell) {
      const m = /^<<-?[ \t]*(['"]?)([A-Za-z0-9_.-]+)\1/.exec(s.slice(i));
      if (m) {
        flush();
        heredocs.push(m[2]);
        quotedDelims.push(Boolean(m[1]));
        dashDelims.push(m[0].startsWith('<<-'));
        i += m[0].length;
        if (i < s.length && !/[\s;&|<>()]/.test(s[i])) heredocOdd = true;
        continue;
      }
      if (strict) heredocOdd = true; // `<<\EOF`, `<<"$x"`, `<<'E F'`: a delimiter form this scan does not parse
    }
    if (c === '\n' && heredocs.length) {
      flush();
      out.push({ type: 'op', op: '\n' });
      i++;
      while (heredocs.length && i < s.length) {
        const nl = s.indexOf('\n', i);
        const line = s.slice(i, nl < 0 ? s.length : nl);
        i = nl < 0 ? s.length : nl + 1;
        if (line.replace(/^\t+/, '').trimEnd() === heredocs[0]) {
          // bash ends the body only on the exact line (leading tabs stripped for `<<-`): a lenient-only match ends it elsewhere.
          if (strict && (dashDelims[0] ? line.replace(/^\t+/, '') : line) !== heredocs[0]) heredocOdd = true;
          heredocs.shift(); quotedDelims.shift(); dashDelims.shift();
        } else if (!quotedDelims[0] && /\$[({[]|`/.test(line)) heredocExpands = true;
      }
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) unterminated = true;
      start(); word.quoted = true; word.unq += '\0';
      word.text += s.slice(i + 1, end < 0 ? s.length : end);
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    if (c === '"') {
      start(); word.quoted = true; word.unq += '\0';
      i++;
      while (i < s.length && s[i] !== '"') {
        // In "...", bash keeps a backslash unless it escapes $ ` " \ or a newline: `cd "C:\Users\x\repo"` (Git Bash) is
        // C:\Users\x\repo, not C:Usersxrepo (that misread let a Windows main-checkout reset through).
        if (s[i] === '\\' && !powershell && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
          if (s[i + 1] !== '\n') word.text += s[i + 1];
          i += 2;
          continue;
        }
        if (s[i] === '$') { i = expandVar(i, true); continue; }
        if (s[i] === '`' && !powershell) {
          const end = s.indexOf('`', i + 1);
          if (end < 0) unterminated = true;
          addSub(s.slice(i + 1, end < 0 ? s.length : end));
          i = end < 0 ? s.length : end + 1;
          continue;
        }
        word.text += s[i++];
      }
      if (i >= s.length) unterminated = true;
      i++;
      continue;
    }
    if (c === '\\' && !powershell) {
      if (s[i + 1] === '\n') { i += 2; continue; }
      start(); word.text += s[i + 1] ?? ''; word.unq += '\0'; i += 2; continue;
    }
    if (c === '`' && !powershell) {
      const end = s.indexOf('`', i + 1);
      if (end < 0) unterminated = true;
      addSub(s.slice(i + 1, end < 0 ? s.length : end));
      i = end < 0 ? s.length : end + 1;
      continue;
    }
    if (c === '$') { i = expandVar(i); continue; }
    if (c === '#' && !word) { // comment to end of line
      comment = true;
      const nl = s.indexOf('\n', i);
      i = nl < 0 ? s.length : nl;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { flush(); i++; continue; }
    // Keep quoted > literal. Only the source guard needs output operators as separate tokens.
    if (redirects && (c === '>' || (c === '&' && s[i + 1] === '>'))) {
      if (c === '&') i++;
      else if (word && !word.quoted && /^\d+$/.test(word.text)) word = null; // fd prefix
      flush();
      out.push({ type: 'output', dup: c === '>' && s[i + 1] === '&' }); // dup: `>&N` duplicates a descriptor (idea-2900)
      i += ['>', '|', '&'].includes(s[i + 1]) ? 2 : 1;
      continue;
    }
    const op = OPS.find((o) => s.startsWith(o, i));
    if (op) {
      // redirections like 2>&1 / &> are not separators
      if (op === '&' && (s[i - 1] === '>' || s[i + 1] === '>')) { start(); word.text += c; i++; continue; }
      flush();
      // `((` opens an arithmetic command (`((x))`, `for ((...))`), not two subshells (idea-2900 r10).
      out.push(op === '(' && s[i + 1] === '(' ? { type: 'op', op, arith: true } : { type: 'op', op });
      i += op.length;
      continue;
    }
    const tildeEnd = s[i + 1] === '/' || s[i + 1] === undefined || /[\s;&|)]/.test(s[i + 1]);
    if (c === '~' && tildeEnd && (!word || (strict && word.unq === word.text && /^[A-Za-z_][A-Za-z0-9_]*=$/.test(word.text)))) {
      start(); word.text += env?.HOME || os.homedir(); word.unq += '\0'; i++; continue;
    }
    if (strict && c === '~' && !word && !tildeEnd) { start(); word.dynamic = true; word.text += c; word.unq += '\0'; i++; continue; }
    start(); word.text += c; word.unq += c; i++;
  }
  flush();
  return { tokens: out, subs, heredocExpands, heredocOdd, unterminated, comment, heredocOpen: heredocs.length > 0 };
}

// ---- repo kind ----

const isLinkedWorktreeModule = (gitDir, { readFile, sameDir }) => {
  // Submodules initialized inside a linked worktree store their gitdir at <commonDir>/worktrees/<wt>/modules/<name>
  // (names may contain slashes, e.g. modules/libs/foo; nested submodules: .../modules/<a>/modules/<b>) with no commondir
  // of their own. Climb only through `modules/<name>` pairs starting at `gitDir` so main-checkout submodules
  // (<main>/.git/modules/<name>) and unrelated paths stay 'main'.
  let cur = path.resolve(gitDir);
  try { cur = realpathSync.native(cur); } catch { /* keep resolved */ }
  for (;;) {
    let scan = path.dirname(cur);
    if (scan === cur) return false;
    while (path.basename(scan).toLowerCase() !== 'modules') {
      if (exists(path.join(scan, 'HEAD')) || exists(path.join(scan, '.git'))) return false;
      const up = path.dirname(scan);
      if (up === scan) return false;
      scan = up;
    }
    const parent = path.dirname(scan);
    if (parent === scan) return false;
    if (path.basename(path.dirname(parent)).toLowerCase() === 'worktrees') {
      if (!exists(path.join(parent, 'HEAD'))) return false;
      try {
        const wtCommon = readFile(path.join(parent, 'commondir'), 'utf8').trim();
        if (wtCommon && !sameDir(parent, path.resolve(parent, wtCommon))) return true;
      } catch { /* not a linked worktree dir */ }
      return false;
    }
    if (!exists(path.join(parent, 'HEAD'))) return false;
    cur = parent;
  }
};

/** Walk up from `dir`: the first `.git` decides. 'main' = a directory, or a gitfile whose gitdir has HEAD and no distinct commondir (main-checkout submodule / --separate-git-dir, matching server/git-refs-fs.mjs gitCheckoutKind); 'linked' = a linked worktree gitfile or a submodule whose gitdir sits under .git/worktrees/<wt>/modules/. */
export function repoKind(dir, { stat = statSync, readFile = readFileSync } = {}) {
  const sameDir = (a, b) => {
    let ra, rb;
    try { ra = realpathSync.native(a); rb = realpathSync.native(b); } catch { ra = path.resolve(a); rb = path.resolve(b); }
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  };
  let d = resolveHost(dir);
  for (;;) {
    const dotGit = path.join(d, '.git');
    let st = null;
    try { st = stat(dotGit); } catch { /* none here */ }
    if (st) {
      if (st.isDirectory()) return { kind: 'main', root: d };
      try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFile(dotGit, 'utf8'));
        if (m) {
          const gitDir = path.resolve(d, m[1]);
          if (exists(path.join(gitDir, 'HEAD'))) {
            let commonRaw = null;
            try { commonRaw = readFile(path.join(gitDir, 'commondir'), 'utf8'); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
            const commonTrim = commonRaw?.trim();
            if ((commonRaw === null || (commonTrim && sameDir(gitDir, path.resolve(gitDir, commonTrim)))) &&
                !isLinkedWorktreeModule(gitDir, { readFile, sameDir })) {
              return { kind: 'main', root: d };
            }
          }
        }
      } catch { /* unreadable/unparseable .git file: keep linked */ }
      return { kind: 'linked', root: d };
    }
    const up = path.dirname(d);
    if (up === d) return { kind: 'none', root: null };
    d = up;
  }
}

const exists = (p) => { try { statSync(p); return true; } catch { return false; } };

// ---- git classification ----

/** Short-flag cluster test: `-fdx` has `f`. */
const hasShort = (args, ch) => args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(ch));
/**
 * `--name`, `--name=v`, or an abbreviation of it: parse-options takes any unique prefix (`git reset --ha` is --hard). Used
 * only on the destructive side: a prefix that is ambiguous makes git exit with an error, so over-matching never lets a write
 * through. The allowing flags (--dry-run, --help) are matched exactly.
 */
const longIs = (a, name) => {
  if (!a.startsWith('--') || a.length < 3) return false;
  const n = a.slice(2).split('=')[0];
  return n.length > 0 && name.startsWith(n);
};
// Long options that write a file or run a helper command on read subcommands (diff/log/show/cat-file/grep ...): --output
// writes a file, --ext-diff / --textconv / --filters run diff drivers and filters, --open-files-in-pager a pager, --exec /
// --upload-pack / --receive-pack a program, --show-signature gpg (1219C-G sol H3). git accepts any unambiguous prefix (`--ext`,
// `--textc=x`), so a prefix counts. One list, shared with the review-writer gate (server/review-writer.mjs gitArgMayWrite,
// idea-2897 L1).
export const GIT_WRITE_LONG_OPTIONS = Object.freeze(['output', 'ext-diff', 'textconv', 'filters', 'open-files-in-pager', 'exec',
  'upload-pack', 'receive-pack', 'show-signature']);
// Real read options that are a prefix of a listed name, and the only subcommands where that exact option exists (git takes
// an exact match over an abbreviation there). Elsewhere the word is an abbreviation (1219C-G sol H1): `cat-file --text` is
// --textconv, and a git whose cat-file has no --filter reads `--filter` as --filters.
const GIT_EXACT_READ_LONG = Object.freeze({
  text: new Set(['diff', 'diff-tree', 'diff-index', 'diff-files', 'log', 'show', 'whatchanged', 'rev-list', 'shortlog', 'grep',
    'blame', 'annotate']),
  filter: new Set(['rev-list', 'log', 'show', 'whatchanged']),
});
/**
 * True for one argv word that is a GIT_WRITE_LONG_OPTIONS option or an abbreviation git would expand to one. `sub`: the
 * subcommand the word belongs to; without it no exact-read exemption applies (fail closed).
 */
export function isGitWriteLongOption(a, sub = '') {
  if (typeof a !== 'string' || !a.startsWith('--') || a.length < 3) return false;
  const n = a.slice(2).split('=')[0];
  if (!n || (Object.hasOwn(GIT_EXACT_READ_LONG, n) && GIT_EXACT_READ_LONG[n].has(sub))) return false;
  return GIT_WRITE_LONG_OPTIONS.some((name) => name.startsWith(n));
}
// Pretty-format placeholders that verify a signature (gpg): %G?, %GS, %GK ... and for-each-ref's %(signature...).
export const GIT_SIGNATURE_FORMAT_RE = /%G|%\(signature/;
const hasLongAbbr = (args, ...names) => args.some((a) => names.some((n) => longIs(a, n)));
const hasLongExact = (opts, ...names) => opts.some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)));

/**
 * A subcommand's args as parse-options reads them: stops at `--` and skips the value of an option that takes one (`-m <msg>`,
 * `-am <msg>`, `--file <f>` or an abbreviation of such a long option), so `commit -m -h` or `clean -e -n` never reads a value as
 * a flag. `short` = short flags with a value, `long` = long options with a value. Returns { opts, pos, after } (pos =
 * operands before `--`, after = the words after it, or null). Only the allowing tests use it; destructive flags are matched
 * on every word (over-matching only refuses).
 */
export function scanArgs(args, { short = '', long = [] } = {}) {
  const opts = [];
  const pos = [];
  let after = null;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === '--') { after = args.slice(k + 1); break; }
    if (a.startsWith('--')) { opts.push(a); if (!a.includes('=') && long.some((n) => longIs(a, n))) k++; continue; }
    if (a.startsWith('-') && a.length > 1) {
      opts.push(a);
      for (let j = 1; j < a.length; j++) if (short.includes(a[j])) {
        opts[opts.length - 1] = a.slice(0, j + 1); // -en excludes "n", it isn't a dry run
        if (j === a.length - 1) k++;
        break;
      }
      continue;
    }
    pos.push(a);
  }
  return { opts, pos, after };
}
const COMMIT_VALUES = { short: 'mFCct', long: ['message', 'file', 'reuse-message', 'reedit-message', 'fixup', 'squash', 'author', 'date', 'template', 'cleanup', 'trailer', 'pathspec-from-file'] };
const CLEAN_VALUES = { short: 'e', long: ['exclude'] };
const RESET_VALUES = { short: 'U', long: ['pathspec-from-file', 'unified', 'inter-hunk-context'] };

/**
 * Is `git <sub> <args>` destructive to uncommitted work or the shared branch? Returns a short label or null. `dir` (or
 * UNKNOWN) is used only to tell a path from a revision when no `--` separates them (`checkout <x>`, `reset <x>`).
 * `appended`: a wrapper (xargs) adds more operands at the end.
 */
export function destructiveGit(sub, args, dir, { appended = false } = {}) {
  // Help only as the first word: git turns `git <cmd> --help` into `git help <cmd>`, and `-h` first prints usage. Elsewhere
  // `-h` may be an option's value (`commit -m -h`).
  if (args[0] === '-h' || args[0] === '--help') return null;
  switch (sub) {
    case 'reset': {
      if (hasLongAbbr(args, 'hard')) return 'git reset --hard';
      if (hasLongAbbr(args, 'merge')) return 'git reset --merge'; // both rewrite work-tree files too
      if (hasLongAbbr(args, 'keep')) return 'git reset --keep';
      if (hasLongAbbr(args, 'soft')) return 'git reset --soft'; // only ever moves HEAD: the shared branch
      // Mixed: with paths it only unstages (index); with a lone revision it moves the shared branch like a commit.
      const { pos, after } = scanArgs(args, RESET_VALUES);
      if (after !== null || pos.length !== 1 || appended) return null; // `reset [<rev>] -- <paths>` / `reset <rev> <paths>`
      const p = pos[0];
      if (p === 'HEAD' || p === '@') return null;
      if (dir !== UNKNOWN && exists(path.resolve(dir, p))) return null; // `git reset a.txt`: unstage a path
      return 'git reset <commit>';
    }
    case 'checkout': {
      if (hasLongAbbr(args, 'force') || hasShort(args, 'f')) return 'git checkout -f';
      const dd = args.indexOf('--');
      if (dd >= 0 && (dd < args.length - 1 || appended)) return 'git checkout -- <paths>'; // xargs supplies the paths
      if (hasLongAbbr(args, 'pathspec-from-file')) return 'git checkout --pathspec-from-file';
      const creates = hasShort(args, 'b') || hasShort(args, 'B') || hasLongExact(args, '--orphan');
      const pos = [];
      for (let k = 0; k < args.length; k++) {
        const a = args[k];
        if (a === '--') break;
        if (/^-[bB]$/.test(a) || a === '--orphan' || a === '--conflict') { k++; continue; } // option with a value
        if (!a.startsWith('-')) pos.push(a);
      }
      if (pos.some((p) => p === '.' || p.startsWith(':/') || p === '*' || p.endsWith('/'))) return 'git checkout .';
      if (creates) return null; // checkout -b <new> [<start-point>]
      if (pos.length >= 2 || (appended && pos.length === 1)) return 'git checkout <tree-ish> <paths>'; // without -b, everything after the first is a path
      // A lone argument: a branch switch, unless it names something on disk (then git restores that path).
      if (pos.length === 1 && dir !== UNKNOWN && exists(path.resolve(dir, pos[0]))) return 'git checkout <paths>';
      return null;
    }
    case 'switch':
      return hasLongAbbr(args, 'discard-changes', 'force') || hasShort(args, 'f') ? 'git switch --discard-changes' : null;
    case 'clean': {
      const { opts } = scanArgs(args, CLEAN_VALUES);
      return hasLongExact(opts, '--dry-run') || hasShort(opts, 'n') ? null : 'git clean';
    }
    case 'stash': {
      const verb = args[0] && !args[0].startsWith('-') ? args[0] : 'push'; // `git stash -u` = push
      if (['list', 'show', 'create'].includes(verb)) return null;
      return `git stash ${verb}`;
    }
    case 'restore':
      return 'git restore';
    // idea-888 (R17): writes that move or rewrite the shared checkout's branch, index or files.
    case 'commit': {
      const { opts } = scanArgs(args, COMMIT_VALUES);
      return opts.includes('--dry-run') && !hasLongAbbr(opts, 'no-dry-run') ? null : 'git commit';
    }
    case 'update-ref': {
      // HEAD normally dereferences to the checked-out branch. Stdin transactions
      // can change any branch without exposing the destination in argv.
      const { opts, pos, after } = scanArgs(args, { short: 'm' });
      const ref = pos[0] ?? after?.[0];
      return hasLongAbbr(opts, 'stdin') || ref === 'HEAD' || ref?.startsWith('refs/heads/') ||
        (!ref && appended) ? 'git update-ref' : null;
    }
    case 'commit-tree':
    case 'merge':
    case 'rebase':
    case 'pull':
    case 'cherry-pick':
    case 'revert':
    case 'am':
      return `git ${sub}`;
    default:
      return null;
  }
}

/** Labels that write only the repository (HEAD, refs, index), never work-tree files: judged by the git dir when one is given. */
const COMMIT_WRITES = new Set(['git commit', 'git commit-tree', 'git update-ref']);
const REPO_ONLY = new Set([...COMMIT_WRITES, 'git reset --soft', 'git reset <commit>']);

/** Parse `git [global opts] <sub> <args>` from argv (without the leading `git`). */
export function parseGitArgv(argv, cwd, { workTree: envWorkTree = null, gitDir: envGitDir = null } = {}) {
  let dir = cwd;
  let workTree = envWorkTree; // GIT_WORK_TREE / GIT_DIR from the command's env; --work-tree / --git-dir override them
  let gitDir = envGitDir;
  const resolveFrom = (base, p) => {
    if (base === UNKNOWN || p === UNKNOWN) return path.isAbsolute(String(p)) ? resolveHost(p) : UNKNOWN;
    // git -C follows directory links before processing "..". Resolving
    // lexically first could turn a real checkout into a scratch path.
    const dir = msysToWin(p);
    if (dir && process.platform !== 'win32') {
      try { return realpathSync.native(path.isAbsolute(dir) ? dir : base + '/' + dir); } catch { /* unresolved */ }
    }
    return resolveHost(base, p);
  };
  let k = 0;
  for (; k < argv.length; k++) {
    const w = argv[k];
    const a = w.text;
    const val = () => { const n = argv[++k]; return !n ? UNKNOWN : n.dynamic ? UNKNOWN : n.text; };
    if (a === '-C') { dir = resolveFrom(dir, val()); continue; }
    if (a === '--work-tree') { workTree = val(); continue; }
    if (a.startsWith('--work-tree=')) { workTree = w.dynamic ? UNKNOWN : a.slice(12); continue; }
    if (a === '--git-dir') { gitDir = val(); continue; }
    if (a.startsWith('--git-dir=')) { gitDir = w.dynamic ? UNKNOWN : a.slice(10); continue; }
    // The other global options whose value is the next word (git.c handle_options; `--opt=value` forms fall through to the
    // `-` skip). Keep in sync with the shim's skip list (runner/git-shim/git).
    if (GIT_GLOBAL_VALUE_OPTS.has(a)) { k++; continue; }
    if (a.startsWith('-')) continue;
    break;
  }
  const sub = argv[k]?.text ?? '';
  const args = argv.slice(k + 1).map((w) => w.text);
  // Relative --git-dir / GIT_DIR resolve against the cwd (after every -C), as git does: never against the work tree.
  const base = dir;
  if (workTree !== null) dir = resolveFrom(dir, workTree);
  let forced = null;
  // The repository a --git-dir / GIT_DIR names (even next to a work tree): a commit writes only there, so a shadow repo over
  // the main checkout's files (opencode/agy snapshots: `--git-dir=<shadow> --work-tree=<checkout> commit`) is not the main repo.
  let gitDirRepo = null;
  if (gitDir !== null) {
    const gd = resolveFrom(base, gitDir);
    if (gd !== UNKNOWN) gitDirRepo = path.basename(gd) === '.git' ? repoKind(path.dirname(gd)) : { kind: 'linked', root: gd };
  }
  if (workTree === null && gitDir !== null) {
    if (gitDirRepo === null) dir = UNKNOWN;
    else forced = gitDirRepo; // .git/worktrees/<x> or a bare repo is 'linked': not the shared checkout
  }
  return {
    sub, args, dir, forced, gitDirRepo,
    // --work-tree alone changes the files, not where git discovers the repository.
    repoDir: gitDir !== null && !gitDirRepo ? UNKNOWN : base,
    subDynamic: !!argv[k]?.dynamic, globalWords: argv.slice(0, k), restWords: argv.slice(k + 1),
  };
}

// ---- aliases (Tier A review round 1) ----

/** Global options that take the next word as their value (git 2.53 handle_options; --super-prefix for older gits). */
export const GIT_GLOBAL_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--shallow-file', '--super-prefix']);
/** The write subcommands both gates classify (destructiveGit). Keep in sync with the shim's list. */
export const GIT_WRITE_VERBS = ['reset', 'checkout', 'switch', 'clean', 'stash', 'restore', 'commit', 'commit-tree', 'update-ref', 'merge', 'rebase', 'pull', 'cherry-pick', 'revert', 'am'];
/**
 * Long-standing git builtins (or git-core commands) that destructiveGit never refuses. git runs a builtin or a git-core
 * command before it looks at aliases, so no `-c alias.<x>=` / --config-env / config-file alias can turn one into a write:
 * the shim execs these at once (no node start) and classifyGit skips the alias lookup. Anything not here or in
 * GIT_WRITE_VERBS (an alias, an external git-<x>, a newer builtin) costs one `git config --get alias.<sub>`. Never add a
 * name that is not a builtin on every git a worker may run: an alias of that name would then skip the check.
 */
export const GIT_SAFE_BUILTINS = [
  'status', 'log', 'diff', 'show', 'rev-parse', 'rev-list', 'branch', 'tag', 'fetch', 'push', 'remote', 'config', 'worktree',
  'ls-files', 'ls-tree', 'ls-remote', 'cat-file', 'describe', 'blame', 'annotate', 'grep', 'for-each-ref', 'show-ref',
  'symbolic-ref', 'merge-base', 'name-rev', 'shortlog', 'reflog', 'format-patch', 'range-diff', 'diff-tree', 'diff-index',
  'diff-files', 'check-ignore', 'check-attr', 'check-ref-format', 'hash-object', 'count-objects', 'fsck', 'gc', 'var', 'help',
  'version', 'init', 'clone', 'add', 'rm', 'mv', 'notes', 'show-branch', 'cherry', 'archive', 'bundle', 'verify-commit',
  'verify-tag', 'submodule', 'bisect', 'difftool', 'mergetool',
];
const BUILTIN = new Set([...GIT_SAFE_BUILTINS, ...GIT_WRITE_VERBS, 'apply', 'checkout-index']);
const ALIAS_DEPTH = 8;

/** git's split_cmdline for an alias value: whitespace-separated words, '...' / "..." quoting, backslash escapes; null on an open quote. */
export function splitAlias(s) {
  const out = [];
  let cur = null;
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = '';
      else if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i];
      else cur += c;
      continue;
    }
    if (/\s/.test(c)) { if (cur !== null) out.push(cur); cur = null; continue; }
    if (cur === null) cur = '';
    if (c === "'" || c === '"') q = c;
    else if (c === '\\' && i + 1 < s.length) cur += s[++i];
    else cur += c;
  }
  if (q) return null;
  if (cur !== null) out.push(cur);
  return out;
}

/**
 * The alias git would expand for `git <globals> <sub>`: asks git itself, `git <globals> config --get alias.<sub>` in `cwd`
 * with `env`, so inline `-c alias.<sub>=`, --config-env, GIT_CONFIG_* and every config file (repo, worktree, global,
 * includes) count exactly as they would. Returns the value, null (no alias: an external git-<sub> or a typo), or UNKNOWN
 * (the lookup could not run: the caller fails closed).
 */
export function gitAliasLookup(globals, sub, { cwd, env = process.env, git = 'git' } = {}) {
  if (!cwd || cwd === UNKNOWN || globals.some((g) => g === UNKNOWN)) return UNKNOWN;
  const e = env?.PATH ? env : { ...env, PATH: process.env.PATH ?? '' };
  let r;
  try {
    r = spawnSync(git, [...globals, 'config', '--get', `alias.${sub}`], { cwd, env: e, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch { return UNKNOWN; }
  if (r.status === 0) return r.stdout.replace(/\r?\n$/, '');
  if (r.status === 1 && !r.error) return null;
  return UNKNOWN;
}

/**
 * Classify one git invocation (words after `git`): parse it, expand aliases the way git would (a non-builtin subcommand
 * through `lookup(globalTexts, sub)`, repeatedly, alias words re-parsed in place so an alias may carry global options),
 * then destructiveGit. Returns { label, g } with g the final parseGitArgv result. A `!shell` alias (its commands run with
 * git's exec-path first on PATH, past the shim) and an alias that cannot be resolved get a label, so judgeGit refuses
 * them in a main checkout or an unresolved dir.
 */
export function classifyGit(words, cwd, gitEnv, { appended = false, lookup = () => UNKNOWN } = {}) {
  let ws = words;
  for (let depth = 0; ; depth++) {
    const g = parseGitArgv(ws, cwd, gitEnv);
    if (!g.sub || g.subDynamic || BUILTIN.has(g.sub)) return { label: destructiveGit(g.sub, g.args, g.dir, { appended }), g };
    const globals = g.globalWords.map((w) => (w.dynamic ? UNKNOWN : w.text));
    const value = depth >= ALIAS_DEPTH ? UNKNOWN : lookup(globals, g.sub);
    if (value === null) return { label: null, g };
    if (value === UNKNOWN) return { unsafeAlias: true, label: `git ${g.sub} (an alias that could not be resolved)`, g };
    if (value.trimStart().startsWith('!')) return { unsafeAlias: true, label: `git ${g.sub} (a !shell alias)`, g };
    const expanded = splitAlias(value);
    if (!expanded || !expanded.length) return { unsafeAlias: true, label: `git ${g.sub} (an alias that could not be resolved)`, g };
    ws = [...g.globalWords, ...expanded.map((text) => ({ text, dynamic: false, quoted: true })), ...g.restWords];
  }
}

/** The violation for a classified git command `g` (parseGitArgv) with destructive label `label`, or null. */
function judgeGit(label, g) {
  const target = REPO_ONLY.has(label) && g.gitDirRepo ? g.gitDirRepo : g.forced;
  if (target) return target.kind === 'main' ? { label, dir: target.root, root: target.root, unresolved: false } : null;
  const dir = COMMIT_WRITES.has(label) ? g.repoDir : g.dir;
  if (dir === UNKNOWN || g.dir === UNKNOWN) return { label, dir: null, root: null, unresolved: true };
  const rk = repoKind(dir);
  return rk.kind === 'main' ? { label, dir, root: rk.root, unresolved: false } : null;
}

// A stopped merge needs at least one new parent. Check the target repo,
// independent of the caller's cwd, work tree and Git environment.
function pendingMerge(root) {
  const gd = path.join(root, '.git');
  const file = path.join(gd, 'MERGE_HEAD');
  try {
    const st = statSync(file);
    if (!st.isFile() || !st.size || st.size > 65536 || !statSync(path.join(gd, 'MERGE_MSG')).isFile()) return false;
    const heads = readFileSync(file, 'utf8').trim().split(/\s+/);
    return heads.every(sha => {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) return false;
      // Only exit 1 means a valid non-ancestor. Missing objects, invalid
      // parents, a missing HEAD and failed checks all deny the exception.
      const result = spawnSync('git', ['--git-dir=' + gd, 'merge-base', '--is-ancestor', sha + '^{commit}', 'HEAD'], {
        cwd: root, stdio: 'ignore', timeout: 5000,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_NO_REPLACE_OBJECTS: '1' },
      });
      return result.status === 1 && !result.error;
    });
  } catch { return false; }
}

export function mainCommitViolation(label, g) {
  if (!COMMIT_WRITES.has(label)) return null;
  const v = judgeGit(label, g);
  return label === 'git commit' && v?.root && pendingMerge(v.root) ? null : v;
}

// ---- command walk ----

/**
 * Find the first destructive git command a worker would run in a main checkout. Returns null (allow) or
 * { label, dir, root, unresolved } for the refusal message.
 */
const GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE'];

/** GIT_DIR / GIT_WORK_TREE of an env-like object (values: string or UNKNOWN). */
const gitEnvOf = (e) => Object.fromEntries(GIT_ENV.filter((k) => e && Object.hasOwn(e, k) && e[k] !== undefined && e[k] !== '').map((k) => [k, e[k]]));

const resolveDir = (base, w) => {
  if (!w || w === UNKNOWN || w.dynamic) return UNKNOWN;
  if (path.isAbsolute(w.text)) return resolveHost(w.text);
  return base === UNKNOWN ? UNKNOWN : resolveHost(base, w.text);
};

// Common parsing for the worker git guard and lead source guard.
export function unwrapCommand(words, dir, { env, exported = gitEnvOf(env), vars = {}, powershell, onEsac } = {}) {
  let ws = words;
  let appended = false;
  const replace = []; // xargs replace strings: a command word holding one is computed at run time
  let segDir = dir; // env -C / sudo -D move only the wrapped command
  const segEnv = { ...exported };
  // idea-2900: what was stripped, for the read-only Review allowlist (other callers ignore both).
  const wrappers = []; // { name, flags } per wrapper, in order
  const assigns = []; // NAME of each NAME=value prefix
  // Strip leading NAME=value prefixes, compound-command keywords and wrappers (with their option values), in any order.
  for (let guard = 0; ws.length && guard < 64; guard++) {
    const w0 = ws[0];
    if (ASSIGN.test(w0.text)) {
      const eq = w0.text.indexOf('=');
      segEnv[w0.text.slice(0, eq)] = w0.dynamic ? UNKNOWN : w0.text.slice(eq + 1);
      assigns.push(w0.text.slice(0, eq));
      ws = ws.slice(1);
      continue;
    }
    if (!w0.quoted && w0.text === 'function') { ws = ws.slice(2); continue; } // `function f { ...; }`: name, then the body
    if (!w0.quoted && w0.text === 'esac') { onEsac?.(); ws = ws.slice(1); continue; }
    if (!w0.quoted && KEYWORDS.has(w0.text)) { ws = ws.slice(1); continue; }
    const wname = path.basename(w0.text).toLowerCase().replace(/\.exe$/, '');
    const spec = Object.hasOwn(WRAPPERS, wname) ? WRAPPERS[wname] : null;
    if (!spec) break;
    const entry = { name: wname, flags: [] };
    wrappers.push(entry);
    ws = ws.slice(1);
    if (spec.appends) appended = true;
    const apply = (flag, value) => {
      if (value === UNKNOWN || value?.dynamic) entry.dynamic = true; // r11: a wrapper option computed at run time (Review refuses it)
      if (spec.replace?.includes(flag)) replace.push(value === UNKNOWN || value.dynamic ? '' : value.text);
      else if (spec.chdir?.includes(flag)) segDir = resolveDir(segDir, value);
      else if (spec.unset?.includes(flag) && value && value !== UNKNOWN) delete segEnv[value.text];
      else if (spec.split?.includes(flag) && value && value !== UNKNOWN) {
        ws = [...tokenize(value.text, { env, vars, powershell }).tokens.filter((t) => t.type === 'word'), ...ws];
      }
    };
    while (ws.length) {
      const a = ws[0].text;
      if (a === '--') { ws = ws.slice(1); break; }
      if (!a.startsWith('-') || a === '-') break;
      const flagWord = ws[0];
      entry.flags.push(a);
      if (flagWord.dynamic) entry.dynamic = true;
      ws = ws.slice(1);
      const iAt = /^-[A-Za-z]+$/.test(a) ? a.indexOf('i') : -1; // `-i` or a cluster with i before any value flag (`-iC dir`)
      if (spec.clear?.includes(a) || (spec.clear && iAt > 0 && !/[uCS]/.test(a.slice(1, iAt)))) {
        for (const k of GIT_ENV) delete segEnv[k]; // env -i: the command starts with an empty environment
      }
      if (a.startsWith('--')) {
        const eq = a.indexOf('=');
        const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
        // `--replace[=R]` (getopt takes any unambiguous prefix, `--re=R`); bare means `{}`.
        if (spec.replace && name && 'replace'.startsWith(name)) {
          apply('--replace', eq < 0 ? { text: '{}' } : { text: a.slice(eq + 1), dynamic: flagWord.dynamic });
          continue;
        }
        if (!(spec.long ?? []).includes(name)) continue;
        let value;
        if (eq >= 0) value = { text: a.slice(eq + 1), dynamic: flagWord.dynamic };
        else { value = ws[0] ?? UNKNOWN; ws = ws.slice(1); }
        apply(`--${name}`, value);
        continue;
      }
      for (let j = 1; j < a.length; j++) {
        if ((spec.optional ?? '').includes(a[j])) { // the rest of the cluster is its value
          apply(`-${a[j]}`, { text: a.slice(j + 1) || '{}', dynamic: flagWord.dynamic });
          break;
        }
        if (!(spec.short ?? '').includes(a[j])) continue;
        const rest = a.slice(j + 1);
        let value;
        if (rest) value = { text: rest, dynamic: flagWord.dynamic };
        else { value = ws[0] ?? UNKNOWN; ws = ws.slice(1); }
        apply(`-${a[j]}`, value);
        break;
      }
    }
    ws = ws.slice(spec.positional ?? 0);
  }
  return { ws, appended, replace, segDir, segEnv, wrappers, assigns };
}

export function shellScript(ws) {
  // bash parses every option first (`-c -- 'x'`, `-o pipefail -c 'x'`, `-ec 'x'`); with -c the first operand is the script
  let sawC = false;
  let script = null;
  for (let i = 1; i < ws.length; i++) {
    const t = ws[i].text;
    if (t === '--') { if (sawC) script = ws[i + 1] ?? null; break; }
    if (/^[-+][oO]$/.test(t)) { i++; continue; }
    if (/^[-+][A-Za-z]+$/.test(t)) { if (t[0] === '-' && t.includes('c')) sawC = true; continue; }
    if (t.startsWith('--')) continue;
    if (sawC) script = ws[i];
    break;
  }
  return script;
}

export function findViolation(command, { cwd = process.cwd(), env = process.env, powershell = false, depth = 0, gitEnv = null, commitsOnly = false, exemptScratch = false, scratchRoots } = {}) {
  const src = String(command ?? '');
  if (depth > 4 || !/git/i.test(src)) return null;
  // Pass 1 collects literal `NAME=value` assignment statements, so pass 2 can expand `D=/x; cd $D` (approximation: the
  // last literal assignment of a name wins wherever it is used).
  const vars = {};
  {
    let stmt = [];
    const take = () => {
      if (stmt.length && stmt.every((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text) && !w.dynamic)) {
        for (const w of stmt) { const eq = w.text.indexOf('='); vars[w.text.slice(0, eq)] = w.text.slice(eq + 1); }
      }
      stmt = [];
    };
    for (const t of tokenize(src, { env, powershell }).tokens) { if (t.type === 'op') take(); else stmt.push(t); }
    take();
  }
  const { tokens } = tokenize(src, { env, vars, powershell });
  // split into segments
  const segs = [];
  let cur = [];
  for (const t of tokens) {
    if (t.type === 'op') { segs.push({ words: cur, op: t.op }); cur = []; } else cur.push(t);
  }
  segs.push({ words: cur, op: null });

  let dir = cwd ? resolveHost(cwd) : UNKNOWN;
  // GIT_DIR / GIT_WORK_TREE every git here sees: inherited from the agent's env (the hook's own env), or handed down by the
  // caller (bash -c / eval / xargs / $(...) bodies get the env their shell had), then `export`/`unset` along the line.
  const exported = gitEnv ? { ...gitEnv } : gitEnvOf(env);
  const nested = (body, at, e) => findViolation(body, { cwd: at === UNKNOWN ? null : at, env, powershell, depth: depth + 1, gitEnv: gitEnvOf(e), commitsOnly, exemptScratch, scratchRoots });
  const stack = []; // open `( ... )` subshells ({ kind: 'sub', dir }) and `case ... esac` ({ kind: 'case' }): a case pattern's `)` closes nothing
  const dirStack = [];
  let prevOp = null;
  for (const { words, op } of segs) {
    const piped = prevOp === '|' || prevOp === '|&' || op === '|' || op === '|&' || op === '&';
    prevOp = op;
    // $(...) / `...` in any word run first, in the dir the shell is in now (before this segment's cd takes effect)
    for (const w of words) {
      for (const body of w.subs ?? []) {
        const v = nested(body, dir, exported);
        if (v) return v;
      }
    }
    const endSeg = () => {
      if (op === '(') stack.push({ kind: 'sub', dir });
      else if (op === ')' && stack.at(-1)?.kind === 'sub') dir = stack.pop().dir;
    };
    const { ws, appended, segDir, segEnv } = unwrapCommand(words, dir, {
      exported, env, vars, powershell, onEsac() { if (stack.at(-1)?.kind === 'case') stack.pop(); },
    });
    if (!ws.length) { endSeg(); continue; }
    const cmd = ws[0].text;
    const base = path.basename(cmd).toLowerCase().replace(/\.exe$/, '');
    if (!ws[0].quoted && cmd === 'case') {
      stack.push({ kind: 'case' }); // `case WORD in PATTERN)`: that `)` (and later ones) are pattern ends until esac
    } else if (CD.has(cmd.toLowerCase())) {
      const t = ws.slice(1).filter((w) => !/^-(L|P|e|@|Path|LiteralPath)$/i.test(w.text))[0];
      const push = cmd.toLowerCase() === 'pushd' || cmd.toLowerCase() === 'push-location';
      if (!piped) {
        if (push && !t) {
          // bare pushd swaps the current dir with the top of the stack (an error, no change, when the stack is empty)
          if (dirStack.length) { const top = dirStack.pop(); dirStack.push(dir); dir = top; }
        } else if (push && /^[+-]\d+$/.test(t.text)) {
          dir = UNKNOWN; // stack rotation
        } else {
          const next = !t ? resolveHost(env?.HOME || os.homedir()) : t.text === '-' ? UNKNOWN : resolveDir(dir, t);
          if (push) dirStack.push(dir);
          dir = next;
        }
      }
    } else if (base === 'popd' || base === 'pop-location') {
      if (!piped) dir = dirStack.length ? dirStack.pop() : UNKNOWN;
    } else if (base === 'unset') {
      if (!piped) for (const w of ws.slice(1)) delete exported[w.text];
    } else if (base === 'export') {
      for (const w of ws.slice(1)) {
        if (!ASSIGN.test(w.text)) continue;
        const eq = w.text.indexOf('=');
        if (!piped) exported[w.text.slice(0, eq)] = w.dynamic ? UNKNOWN : w.text.slice(eq + 1);
      }
    } else if (SHELLS.has(base)) {
      const script = shellScript(ws);
      if (script) {
        const v = nested(script.text, segDir, segEnv);
        if (v) return v;
      }
    } else if (base === 'eval') {
      const rest = ws.slice(1);
      const v = nested((rest[0]?.text === '--' ? rest.slice(1) : rest).map((w) => w.text).join(' '), segDir, segEnv);
      if (v) return v;
    } else if (base === 'git') {
      const gitEnv = {
        workTree: Object.hasOwn(segEnv, 'GIT_WORK_TREE') ? segEnv.GIT_WORK_TREE : null,
        gitDir: Object.hasOwn(segEnv, 'GIT_DIR') ? segEnv.GIT_DIR : null,
      };
      // Alias lookups see the env this git would: the hook's env with this segment's GIT_DIR / GIT_WORK_TREE.
      const lookup = (globals, sub) => {
        if (gitEnv.workTree === UNKNOWN || gitEnv.gitDir === UNKNOWN) return UNKNOWN;
        const e = { ...env };
        for (const k of GIT_ENV) delete e[k];
        if (gitEnv.workTree !== null) e.GIT_WORK_TREE = gitEnv.workTree;
        if (gitEnv.gitDir !== null) e.GIT_DIR = gitEnv.gitDir;
        return gitAliasLookup(globals, sub, { cwd: segDir, env: e });
      };
      const { label, g } = classifyGit(ws.slice(1), segDir, gitEnv, { appended, lookup });
      const v = commitsOnly ? mainCommitViolation(label, g) : label && judgeGit(label, g);
      if (exemptScratch && v?.root && isScratchRepo(v.root, env, scratchRoots)) { endSeg(); continue; }
      if (v) return v;
    }
    endSeg();
  }
  return null;
}

/** Claude Code shows hook stderr on exit 2. */
export function gitGuardRefusalText(v) {
  if (COMMIT_WRITES.has(v.label)) {
    const where = v.unresolved ? 'the repository could not be resolved' : 'this is the shared MAIN checkout';
    return `vs git-guard: refused \`${v.label}\`${v.root ? ' in ' + v.root : ''}: ${where} (R17). Please commit in a worktree: vs worktree create <unit>`;
  }
  if (v.unresolved) {
    return `vs git-guard: refused \`${v.label}\`: workers may run it only inside their own linked worktree, and the directory it runs in ` +
      'could not be resolved (a dynamic cd / -C target such as $(...) or an unset variable). ' +
      'Use a literal path: `cd <your worktree> && pwd` first, or `git -C <absolute worktree path> ...`. ' +
      'No worktree yet? `vs worktree create <unit>`, then cd into the path it prints.';
  }
  return `vs git-guard: refused \`${v.label}\` in ${v.root}: that is the repo's MAIN checkout (.git is a directory), shared by every agent; ` +
    'other agents\' uncommitted edits live there and this would wipe them or rewrite the branch under them (R17: workers never run git writes in a main checkout). ' +
    'Run it in your own linked worktree instead: `vs worktree create <unit>`, then `cd <the path it prints> && pwd`, and rerun it there. ' +
    'Read-only git (status, diff, log, show), `git checkout -b`, `git clean -n` and `git stash list` are fine here.';
}

// ---- read-only workers (idea-2839) ----

/**
 * Env flag for readOnlyWorker runs (Grok Review/Pre-check). The worker may clear or change it, so it is not what makes git
 * read-only (1219C-G grok r3 H1): the ACP adapter's applyReadOnlyGitShim puts a generated shim first on PATH that sets it
 * itself on every call. git-guard-check.mjs and the main shim read it only as that shim's signal.
 */
export const GIT_READ_ONLY_ENV = 'VS_GIT_READ_ONLY';
/**
 * Fail closed (1219C-G review H1): the only git a read-only worker runs. READ_ONLY_GIT_SUBS have no form that writes the
 * index, refs, HEAD, config, objects or work tree (`--output` aside, refused below). READ_ONLY_GIT_FORMS take only the listed
 * read forms. Everything else is refused: fetch, reset, checkout, switch, update-ref, plumbing, an external git-<x>.
 */
export const READ_ONLY_GIT_SUBS = Object.freeze(['status', 'diff', 'log', 'show', 'whatchanged', 'rev-parse', 'rev-list',
  'ls-files', 'ls-tree', 'cat-file', 'blame', 'annotate', 'grep', 'merge-base', 'describe', 'shortlog', 'for-each-ref',
  'show-ref', 'name-rev', 'diff-tree', 'diff-index', 'diff-files', 'show-branch', 'cherry', 'count-objects',
  'check-ignore', 'check-attr', 'check-ref-format', 'var', 'version']);
// 1219C-G grok r2 (rn-b4e6ed9ea871 H1/H2): a read-only worker's git never runs a repo-configured program, for every
// allowlisted subcommand. The worker git shim runs each allowed call with readOnlyGitPlan's plan: READ_ONLY_GIT_ENV_UNSET
// unset, READ_ONLY_GIT_ENV_SET exported, then after the worker's own global options (so these win over its allowed `-c`):
// --no-pager, READ_ONLY_GIT_CONFIG, and every configured driver/helper name in the effective config neutralized by name
// (READ_ONLY_NAMED_CONFIG: filter.<x>.clean/smudge/process, diff.<x>.textconv/command, merge.<x>.driver,
// protocol.<x>.allow, pager.<x>, gpg.<x>.program, credential.<x>.helper), then READ_ONLY_GIT_SUB_OPTS right after the
// subcommand (or its verb). test/git-read-only-helpers.test.mjs runs every form against hostile config. `range-diff` is off
// the allowlist: its inner log runs textconv even with --no-textconv (git 2.53).
const NO_PROGRAM = '/dev/null/vs-read-only'; // a program path that cannot exist: a helper set to it fails without running
export const READ_ONLY_GIT_CONFIG = Object.freeze([
  'core.fsmonitor=false', 'core.hooksPath=/dev/null', 'core.pager=cat', `diff.external=${NO_PROGRAM}`,
  // A submodule's child git (status, diff --submodule=diff, status.submoduleSummary) reads the submodule's own config,
  // whose driver names the superproject's list misses: never look inside submodule work trees.
  'diff.ignoreSubmodules=dirty', 'diff.submodule=short', 'status.submoduleSummary=false', 'submodule.recurse=false',
  // gpg: log.showSignature, %G?/%GS in --format, pretty.<name> and format.pretty all verify through gpg.<fmt>.program.
  'log.showSignature=false', `gpg.program=${NO_PROGRAM}`, `gpg.openpgp.program=${NO_PROGRAM}`, `gpg.x509.program=${NO_PROGRAM}`,
  `gpg.ssh.program=${NO_PROGRAM}`,
  // No transport at all: remote show, a partial clone's lazy fetch (remote.<x>.uploadpack, core.sshCommand, credentials).
  'protocol.allow=never', 'credential.helper=', `core.sshCommand=${NO_PROGRAM}`, `core.askPass=${NO_PROGRAM}`,
  // 1219C-G grok r3 (rn-f6e1c81de107 M1): every other key that names a program a git command may start. A read starts none
  // of them today; switched off anyway so a git that grows one stays helper-off. trace2.*Target (an output file) is not
  // here: git reads trace2 only from system/global config and ignores -c, so READ_ONLY_GIT_ENV_SET turns it off by env.
  `core.editor=${NO_PROGRAM}`, `sequence.editor=${NO_PROGRAM}`, `core.alternateRefsCommand=${NO_PROGRAM}`,
  `gpg.ssh.defaultKeyCommand=${NO_PROGRAM}`, 'gc.auto=0', 'maintenance.auto=false',
  // 1219C-G grok r10 audit: a repo's log.diffMerges=remerge would turn `log -m` into --remerge-diff (refused above).
  'log.diffMerges=separate',
]);
const READ_ONLY_NAMED_CONFIG = [
  [/^filter\..+\.(clean|smudge|process)$/, ''], [/^filter\..+\.required$/, 'false'], [/^diff\..+\.(textconv|command)$/, ''],
  [/^merge\..+\.driver$/, ''], [/^protocol\..+\.allow$/, 'never'], [/^pager\..+$/, 'false'], [/^gpg\..+\.program$/, NO_PROGRAM],
  [/^credential\..+\.helper$/, ''],
];
const NO_DIFF_HELPERS = ['--no-ext-diff', '--no-textconv'];
const DIFF_OPTS = [...NO_DIFF_HELPERS, '--ignore-submodules=dirty'];
const LOG_OPTS = [...NO_DIFF_HELPERS, '--no-show-signature'];
export const READ_ONLY_GIT_SUB_OPTS = Object.freeze({
  diff: DIFF_OPTS, 'diff-tree': DIFF_OPTS, 'diff-index': DIFF_OPTS, 'diff-files': DIFF_OPTS, status: ['--ignore-submodules=dirty'],
  log: LOG_OPTS, show: LOG_OPTS, whatchanged: LOG_OPTS, 'stash list': LOG_OPTS, 'reflog show': LOG_OPTS, 'stash show': NO_DIFF_HELPERS,
  grep: ['--no-textconv'], blame: ['--no-textconv'], annotate: ['--no-textconv'],
});
// Env a read never needs that only names a program: unset (an agent shell or the runner may carry GIT_EDITOR / GIT_PAGER).
export const READ_ONLY_GIT_ENV_UNSET = Object.freeze(['GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR',
  'GIT_ASKPASS', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_PROXY_COMMAND']);
// GIT_TRACE2*=0 (1219C-G grok r3 M1): git takes trace2.normalTarget/perfTarget/eventTarget from system or global config
// (HOME, XDG_CONFIG_HOME) and never from -c; the env vars win over that config, so a read writes no trace file.
export const READ_ONLY_GIT_ENV_SET = Object.freeze({ GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
  GIT_TRACE2: '0', GIT_TRACE2_PERF: '0', GIT_TRACE2_EVENT: '0' });
// GIT_* env a read-only git may carry. Any other GIT_* is refused (fail closed): GIT_CONFIG_COUNT/KEY_<n>/VALUE_<n>,
// GIT_CONFIG_PARAMETERS, GIT_CONFIG(_GLOBAL/_SYSTEM) inject config; GIT_EXEC_PATH, GIT_TRACE*, GIT_INDEX_FILE, unknown ones.
const READ_ONLY_GIT_ENV_OK = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_TERMINAL_PROMPT', 'GIT_OPTIONAL_LOCKS', 'GIT_NO_LAZY_FETCH',
  'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE', 'GIT_FLUSH', 'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS',
  'GIT_NO_REPLACE_OBJECTS', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_DEFAULT_HASH', 'GIT_ADVICE',
  'GIT_ATTR_NOSYSTEM', 'GIT_ATTR_SOURCE', 'GIT_PAGER_IN_USE', 'GIT_REFLOG_ACTION', ...READ_ONLY_GIT_ENV_UNSET]);
const READ_SUB_SET = new Set(READ_ONLY_GIT_SUBS);
export const READ_ONLY_GIT_FORMS = Object.freeze(['branch (list forms)', 'tag (list forms)', 'worktree list',
  'config --get/--get-all/--get-regexp/--list/get/list/<key>', 'stash list/show', 'reflog [show|exists]',
  'remote [-v]/show/get-url', 'symbolic-ref <name>', 'hash-object (no -w)']);
// -c keys that never name a command or a write target (core.pager, diff.external, core.fsmonitor, alias.* ... are refused).
const READ_ONLY_CONFIG_KEY = /^(color(\..+)?|column\..+|core\.(quotepath|abbrev)|log\.[a-z]+|grep\.[a-z]+|i18n\.[a-z]+|advice\.[a-z]+|safe\.directory|diff\.(noprefix|mnemonicprefix|renames|renamelimit|algorithm|context|interhunkcontext|relative|indentheuristic|colormoved|statgraphwidth))$/i;
// branch/tag options whose value is the next word (`--sort refname`); --color / --abbrev / --column take only `=value`.
const LISTING_VALUE_OPTS = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format']);
/**
 * branch/tag with no mutating option, and operands only in an explicit list mode (1219C-G sol H4): `git branch --format=x new`,
 * `branch -v new` and `tag --sort=x new` create a ref, so a formatting option is not a list mode. `list` = the exact words
 * (or `word=value`) that switch on list mode; abbreviations of them do not count (fail closed).
 */
function listsOnly(args, { mutate, list }) {
  if (args.some((a) => (/^-[A-Za-z]+$/.test(a) && [...a.slice(1)].some((c) => mutate.short.includes(c))) ||
    mutate.long.some((n) => longIs(a, n)))) return false;
  const pos = [];
  for (let k = 0; k < args.length; k++) {
    if (args[k] === '--') { pos.push(...args.slice(k + 1)); break; }
    if (LISTING_VALUE_OPTS.has(args[k])) { k++; continue; }
    if (!args[k].startsWith('-')) pos.push(args[k]);
  }
  return !pos.length || args.some((a) => list.some((l) => (l instanceof RegExp ? l.test(a) : a.split('=')[0] === l)));
}
const LIST_MODE_OPTS = ['--list', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at'];
const READ_FORMS = {
  // -a / -r with a name: git refuses ("do not take a branch name"), so they count as list mode.
  branch: (args) => listsOnly(args, { mutate: { short: 'dDmMcCfu', long: ['delete', 'move', 'copy', 'force', 'set-upstream-to', 'unset-upstream', 'edit-description', 'track', 'create-reflog', 'recurse-submodules'] },
    list: ['-l', '-a', '--all', '-r', '--remotes', ...LIST_MODE_OPTS] }),
  // tag -v / --verify runs gpg: refused. -n[<num>] is list mode.
  tag: (args) => listsOnly(args, { mutate: { short: 'dasuFmfev', long: ['delete', 'annotate', 'sign', 'local-user', 'force', 'message', 'file', 'edit', 'create-reflog', 'trailer', 'verify'] },
    list: ['-l', /^-n\d*$/, ...LIST_MODE_OPTS] }),
  worktree: (args) => args[0] === 'list',
  stash: (args) => ['list', 'show'].includes(args[0]),
  reflog: (args) => !args.length || ['show', 'exists'].includes(args[0]),
  remote: (args) => ['show', 'get-url'].includes(args[0]) || args.every((a) => a === '-v' || a === '--verbose'),
  config: (args) => {
    if (args.some((a) => (/^-[A-Za-z]+$/.test(a) && a.includes('e')) ||
      ['unset', 'unset-all', 'add', 'replace-all', 'rename-section', 'remove-section', 'edit'].some((n) => longIs(a, n)))) return false;
    if (['get', 'list'].includes(args[0])) return true;
    if (args.some((a) => /^--(get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool|list)$/.test(a) || /^-[A-Za-z]*l[A-Za-z]*$/.test(a))) return true;
    return args.length === 1 && !args[0].startsWith('-') && args[0].includes('.'); // `git config user.name`: a get
  },
  'symbolic-ref': (args) => !args.some((a) => /^-[A-Za-z]*d/.test(a) || longIs(a, 'delete') || a === '-m' || longIs(a, 'message')) &&
    args.filter((a) => !a.startsWith('-')).length === 1,
  'hash-object': (args) => !args.some((a) => (/^-[A-Za-z]+$/.test(a) && a.includes('w')) || longIs(a, 'write')),
};

// Global options a read-only worker may pass (git 2.53 handle_options), all else refused: -c only with a key on
// READ_ONLY_CONFIG_KEY and spaced (git has no attached `-ckey=value`; refused anyway), no --config-env, no --exec-path=,
// no -p/--paginate (the pager), no --help (`git --help <cmd>` is `git help <cmd>`: help.format=web / man.<tool>.cmd viewers).
const READ_ONLY_GLOBAL_FLAGS = new Set(['--no-pager', '-P', '--bare', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs',
  '--icase-pathspecs', '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch', '--no-advice', '--version', '-v', '-h',
  '--html-path', '--man-path', '--info-path', '--exec-path']);
const READ_ONLY_GLOBAL_VALUE = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--attr-source']);

/** The global option a read-only worker may not pass, as a label, else null. */
function readOnlyGlobalRefusal(globalWords) {
  for (let k = 0; k < globalWords.length; k++) {
    const { text, dynamic } = globalWords[k];
    if (text === '-c') {
      const next = globalWords[++k];
      const key = next && !next.dynamic ? next.text.split('=')[0] : '';
      if (!READ_ONLY_CONFIG_KEY.test(key)) return `git -c ${key || '<dynamic>'}`;
      continue;
    }
    if (dynamic) return 'git <dynamic global option>';
    if (READ_ONLY_GLOBAL_VALUE.has(text)) { k++; continue; }
    const name = text.split('=')[0];
    if (READ_ONLY_GLOBAL_FLAGS.has(text) || (name !== text && name.startsWith('--') && READ_ONLY_GLOBAL_VALUE.has(name))) continue;
    return `git ${name}`;
  }
  return null;
}

// idea-2913: git's env-carried config (GIT_CONFIG_COUNT + KEY_<n>/VALUE_<n>, GIT_CONFIG_PARAMETERS). Grok's agent shell can
// hand every command an ambient set, which made a Review's plain `git log` refused. The shim's plan now unsets the
// ambient set instead (git never sees it, so nothing is injected); a command's own `GIT_CONFIG_*=... git` prefix is
// still refused by layer 1 (source-guard), which judges prefixes on top of withoutEnvGitConfig(env).
const ENV_GIT_CONFIG = /^GIT_CONFIG_(COUNT|PARAMETERS|KEY_[0-9]+|VALUE_[0-9]+)$/;
/** The ambient env-config names in `env` (exact case: the names git reads). */
export const envGitConfigNames = (env) => Object.keys(env ?? {}).filter((k) => ENV_GIT_CONFIG.test(k) && env[k] !== undefined);
/** `env` without git's env-carried config (the read-only plan unsets it before git runs). */
export function withoutEnvGitConfig(env) {
  const out = { ...(env ?? {}) };
  for (const k of envGitConfigNames(env)) delete out[k];
  return out;
}

/** The GIT_* env var a read-only git may not run with, as a label, else null. */
function readOnlyEnvRefusal(env) {
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v === undefined || !k.toUpperCase().startsWith('GIT_') || READ_ONLY_GIT_ENV_OK.has(k)) continue;
    return `${k} (git config or program env)`;
  }
  return null;
}

// `--name[=value]` or an abbreviation git would expand (at least `min` chars of the name): its value, else undefined.
const longValue = (a, name, min, bare) => {
  if (!a.startsWith('--')) return undefined;
  const n = a.slice(2).split('=')[0];
  if (n.length < min || !name.startsWith(n)) return undefined;
  return a.includes('=') ? a.slice(a.indexOf('=') + 1) : bare;
};

/** A read form whose child git or diff path would run a helper the plan cannot switch off, as a label, else null. */
function readOnlyArgRefusal(sub, args) {
  for (const a of args) {
    if (a === '--help' || a.startsWith('--help=')) return `git ${sub} --help (help viewers are config programs: use -h)`;
    // --ignore-submodules=none|untracked and --submodule=diff run a child git inside each submodule, with its own config.
    const ignore = longValue(a, 'ignore-submodules', 'ignore-su'.length, 'all');
    if (ignore !== undefined && !['dirty', 'all'].includes(ignore)) return `git ${sub} --ignore-submodules=${ignore}`;
    const submodule = longValue(a, 'submodule', 'sub'.length, 'log');
    if (submodule !== undefined && !['short', 'log'].includes(submodule)) return `git ${sub} --submodule=${submodule}`;
    // 1219C-G grok r10 audit: --remerge-diff (log/show) redoes each merge through a temporary object dir in .git/objects.
    if (longIs(a, 'remerge-diff')) return `git ${sub} --remerge-diff`;
  }
  const merges = args.findIndex((a) => longValue(a, 'diff-merges', 'diff-m'.length, '') !== undefined);
  if (merges >= 0) {
    const value = args[merges].includes('=') ? longValue(args[merges], 'diff-merges', 'diff-m'.length, '') : args[merges + 1];
    if (['remerge', 'r'].includes(value)) return `git ${sub} --diff-merges=remerge`;
  }
  // status -v/-vv shows diffs with textconv (git 2.53) and takes no --no-textconv: use git diff / git diff --cached.
  if (sub === 'status' && args.some((a) => longIs(a, 'verbose') || (/^-[A-Za-z]/.test(a) && /^-[^u]*v/.test(a)))) return 'git status -v';
  // describe --dirty/--broken refresh the index and check every submodule work tree through a child git.
  if (sub === 'describe' && args.some((a) => longValue(a, 'dirty', 1, '') !== undefined || longValue(a, 'broken', 1, '') !== undefined)) {
    return 'git describe --dirty';
  }
  return null;
}

/**
 * A read-only worker's git classifier: a short label unless `git <argv>` is on the read-only allowlist above, else null.
 * Holds in every repo, linked worktrees included. Aliases resolve as git does (classifyGit: -C, -c alias.x=, --git-dir,
 * GIT_DIR, config files) and every alias is refused (the plan adds its options after the subcommand word git runs); a
 * dynamic subcommand, config/exec env, and anything off the list are refused.
 */
export function readOnlyGitWrite(argv, { cwd = process.cwd(), env = process.env, git = 'git', lookup } = {}) {
  const envRefusal = readOnlyEnvRefusal(env);
  if (envRefusal) return envRefusal;
  const words = (argv ?? []).map((w) => (typeof w === 'object' ? w : { text: String(w), dynamic: false, quoted: true }));
  // idea-2897 r11 H1: a word computed at run time can be the subcommand or an option (`git $(echo commit)`, `git $(true)
  // commit`, `git diff $(echo --output=x)`), and every check below reads literal text: refused wherever it is.
  if (words.some((w) => w.dynamic)) return 'git <dynamic word>';
  const at = resolveHost(cwd);
  // The alias lookup is a git run of its own: trace2 off there too (1219C-G grok r3 M1; a global config may name a target).
  lookup ??= (globals, sub) => gitAliasLookup(globals, sub, { cwd: at, env: { ...env, ...READ_ONLY_GIT_ENV_SET }, git });
  const gitEnv = { workTree: env?.GIT_WORK_TREE || null, gitDir: env?.GIT_DIR || null };
  const { label, g, unsafeAlias } = classifyGit(words, at, gitEnv, { lookup });
  if (unsafeAlias) return label;
  if (g.subDynamic) return 'git <dynamic subcommand>';
  const globalRefusal = readOnlyGlobalRefusal(g.globalWords);
  if (globalRefusal) return globalRefusal;
  const { sub, args } = g;
  // `git --version`, `git -C x`: no subcommand runs. r11: an empty subcommand word is not that (refused, fail closed).
  if (!sub) return g.globalWords.length < words.length ? 'git <empty subcommand>' : null;
  const typed = parseGitArgv(words, at, gitEnv).sub;
  if (typed !== sub) return `git ${typed} (an alias for git ${sub}: run git ${sub} directly)`;
  // 1219C-G grok r10 H2: `-h` is help only as the sole word after a builtin (parse-options' usage). Elsewhere it is an option
  // (`git grep -h` = --no-filename), so the scans below still run; a read with -h then passes them like any other read.
  if (args.length === 1 && args[0] === '-h' && BUILTIN.has(sub)) return null;
  // `git -h <cmd>` is `git help <cmd>`: help viewers are config programs (like --help).
  if (g.globalWords.some((w) => w.text === '-h')) return `git -h ${sub} (git help: help viewers are config programs)`;
  // --output=<file> writes a file; --ext-diff / --textconv / --filters / --show-signature (and abbreviations) run helper
  // commands (idea-2897 L1). Every word, `--` included (1219C-G sol H2): git may read a `--` as an option's value and keep
  // parsing options after it, so a pathspec spelled like one of these is refused too.
  const helperOpt = args.find((a) => isGitWriteLongOption(a, sub));
  if (helperOpt) return `git ${sub} ${helperOpt.split('=')[0]}`;
  if (args.some((a) => GIT_SIGNATURE_FORMAT_RE.test(a))) return `git ${sub} %G (a signature check runs gpg)`;
  const argRefusal = readOnlyArgRefusal(sub, args);
  if (argRefusal) return argRefusal;
  if (READ_SUB_SET.has(sub)) {
    // grep -O / --open-files-in-pager runs a command on the matches.
    if (sub === 'grep' && args.some((a) => (/^-[A-Za-z]+$/.test(a) && a.includes('O')) || a.startsWith('-O') || longIs(a, 'open-files-in-pager'))) return 'git grep -O';
    return null;
  }
  if (Object.hasOwn(READ_FORMS, sub) && READ_FORMS[sub](args)) return null;
  return `git ${sub}${args[0] && !args[0].startsWith('-') ? ` ${args[0]}` : ''}`;
}

const shQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
// Global options the config listing needs to read the same config git will (where the repo is, which -c keys).
const CONFIG_SCOPE_GLOBALS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--bare']);

/**
 * The worker git shim's plan for a read-only git call (1219C-G grok r2): { label } when refused, else { plan }, sh code the
 * shim evals right before `exec git "$@"`: unset/export READ_ONLY_GIT_ENV_*, then `set --` the argv with --no-pager, the
 * READ_ONLY_GIT_CONFIG `-c` overrides plus every configured driver/helper name neutralized (from `git config --name-only
 * --list` in the same cwd, env and scope), and READ_ONLY_GIT_SUB_OPTS. The worker's own words are referenced as "${i}", so
 * the argv git gets keeps their exact bytes. `configNames` (tests) skips the listing.
 */
export function readOnlyGitPlan(argv, { cwd = process.cwd(), env = process.env, git = 'git', lookup, configNames } = {}) {
  const words = (argv ?? []).map(String);
  // idea-2913: ambient env-config is unset by the plan, so it is judged (and git config listed) without it.
  const envConfig = envGitConfigNames(env);
  env = withoutEnvGitConfig(env);
  const label = readOnlyGitWrite(words, { cwd, env, git, lookup });
  if (label) return { label };
  const runEnv = { ...env };
  for (const k of READ_ONLY_GIT_ENV_UNSET) delete runEnv[k];
  Object.assign(runEnv, READ_ONLY_GIT_ENV_SET);
  const envPlan = `unset ${[...READ_ONLY_GIT_ENV_UNSET, ...envConfig].join(' ')}; export ${Object.entries(READ_ONLY_GIT_ENV_SET).map(([k, v]) => `${k}=${v}`).join(' ')}`;
  const at = resolveHost(cwd);
  const g = parseGitArgv(words.map((text) => ({ text, dynamic: false, quoted: true })), at,
    { workTree: env?.GIT_WORK_TREE || null, gitDir: env?.GIT_DIR || null });
  if (!g.sub) return { plan: `${envPlan}; set -- "$@"` };
  let names = configNames;
  if (!names) {
    const scope = [];
    for (let k = 0; k < g.globalWords.length; k++) {
      const w = g.globalWords[k].text;
      const name = w.split('=')[0];
      if (CONFIG_SCOPE_GLOBALS.has(w) && w !== '--bare') { scope.push(w, g.globalWords[++k].text); continue; }
      if (w === '--bare' || (name !== w && CONFIG_SCOPE_GLOBALS.has(name))) scope.push(w);
      else if (READ_ONLY_GLOBAL_VALUE.has(w)) k++;
    }
    let r;
    try {
      r = spawnSync(git, [...scope, 'config', '--name-only', '--list', '-z'], { cwd: at, env: runEnv, timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) { r = { error: err }; }
    // Exit 1 with no output: no config file at all.
    if (r.error || !(r.status === 0 || (r.status === 1 && !r.stdout?.length))) return { label: 'git config (could not list it to switch helpers off)' };
    try { names = new TextDecoder('utf-8', { fatal: true }).decode(r.stdout).split('\0').filter(Boolean); } catch {
      return { label: 'git config (a name that is not UTF-8)' };
    }
  }
  const overrides = [...READ_ONLY_GIT_CONFIG];
  for (const n of names) {
    const hit = READ_ONLY_NAMED_CONFIG.find(([re]) => re.test(n));
    if (!hit) continue;
    // `-c <name>=<value>` splits at the first '=': a driver name with '=' or a newline cannot be switched off.
    if (/[=\n]/.test(n)) return { label: `git config ${n.split('=')[0]}= (a helper name -c cannot override)` };
    overrides.push(`${n}=${hit[1]}`);
  }
  const k = g.globalWords.length; // argv index of the subcommand word (aliases are refused, so it is the one git runs)
  const verbKey = `${g.sub} ${g.args[0]}`;
  const after = Object.hasOwn(READ_ONLY_GIT_SUB_OPTS, verbKey) ? k + 1 : k;
  const subOpts = READ_ONLY_GIT_SUB_OPTS[Object.hasOwn(READ_ONLY_GIT_SUB_OPTS, verbKey) ? verbKey : g.sub] ?? [];
  const ref = (i) => `"\${${i + 1}}"`;
  const out = [];
  for (let i = 0; i < k; i++) out.push(ref(i));
  out.push('--no-pager', ...[...new Set(overrides)].flatMap((o) => ['-c', shQuote(o)]));
  for (let i = k; i <= after; i++) out.push(ref(i));
  out.push(...subOpts.map(shQuote));
  for (let i = after + 1; i < words.length; i++) out.push(ref(i));
  return { plan: `${envPlan}; set -- ${out.join(' ')}` };
}

/** Refusal text for a read-only worker's git write (`label` from readOnlyGitWrite). */
export function readOnlyGitRefusalText(label) {
  return `vs review read-only: refused \`${label}\`. Review and Pre-check workers never write files or git state ` +
    '(no commits, staging, branch, tag, stash or push). Put the finding in your report instead.';
}

/** Pure hook decision: refusal text for a worker's Bash/PowerShell call, else null. */
export function gitGuardDecision(input, { env = process.env, exemptScratch = true, scratchRoots } = {}) {
  const tool = input?.tool_name;
  if (tool !== 'Bash' && tool !== 'PowerShell') return null;
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || !/git/i.test(command)) return null;
  const v = findViolation(command, { cwd: input?.cwd || process.cwd(), env, powershell: tool === 'PowerShell', exemptScratch, scratchRoots });
  return v ? gitGuardRefusalText(v) : null;
}

// ---- provider-neutral PATH gate (idea-888) ----

/** The runner role that gets the guard (hook and PATH gate): the agent env (runner agentEnv's VS_ROLE) wins, then meta. */
const agentRole = (meta, env) => String(env?.VS_ROLE ?? meta?.role ?? meta?.labels?.role ?? '').trim().toLowerCase();
export const isWorkerAgent = (meta, env) => agentRole(meta, env) === 'worker';
export const isLeadAgent = (meta, env) => ['lead', 'brainstorm'].includes(agentRole(meta, env));
/** Review and UX Review profile names ('Review', 'Reviewer', 'ux review', 'UX-Review', 'UX Reviewer', and prefixed legacy names like 'Review - Gemini', 'UX Reviewer - Opus'). Pure string check (no heavy server/* imports, idea-2994). */
export function isReviewProfile(profile) {
  const norm = String(profile ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '-');
  return /^(?:ux-?)?review(?:er)?(?:$|-.+)/.test(norm);
}
// agentEnv always sets VS_AGENT_ID, including for agents without a role.
export const usesSourceGuard = (meta, env) => !isWorkerAgent(meta, env) && Boolean(agentRole(meta, env) || env?.VS_AGENT_ID);
export const SOURCE_SHIM_DIR = fileURLToPath(new URL('./source-shim', import.meta.url));

/** The dir whose shims go first on a worker's PATH: `git` (idea-888) plus the B4 rule gate `mkdir` (R19). No `sleep` shim: it ran for a worker's whole process tree and broke test child processes (R6 is hook-only). */
export const GIT_SHIM_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'git-shim');
/** Env var naming the node binary the shim runs the check with (the runner's own node); unset -> `node` from PATH. */
export const GIT_SHIM_NODE_ENV = 'VS_GIT_GUARD_NODE';

// A shim that lost its exec bit (a copy that dropped the mode) is skipped by every PATH lookup: git would run unguarded with
// no error. Restore 0755 once per runner process; a missing file stays a silent miss (the Claude hook still covers Claude).
const executableOk = new Set();
const SHIM_COMMANDS = ['git', 'mkdir', 'deps-guard', 'npm', 'pnpm', 'yarn', 'kill-guard', 'pkill', 'killall'];
function ensureExecutable(file) {
  if (executableOk.has(file)) return;
  try { accessSync(file, fsConstants.X_OK); executableOk.add(file); return; } catch { /* not executable or missing */ }
  try { chmodSync(file, 0o755); accessSync(file, fsConstants.X_OK); executableOk.add(file); } catch { /* missing or read-only: nothing to heal */ }
}

/** The marker line every copy of runner/git-shim/git carries in its header (since 77f30d4c, the shim's first commit). */
export const GIT_SHIM_MARKER = 'VibeSquad worker git gate';

/**
 * Is PATH entry `dir` a VibeSquad git-shim dir, of ANY copy (this module's, the runtime's, an older checkout's)? Two tests,
 * both required: the cheap path rule first (basename `git-shim`, the same rule the shim uses to skip shims when it looks
 * for the real git), then the content rule (its `git` opens, following symlinks, to a regular file whose first 512 bytes hold GIT_SHIM_MARKER). The
 * path rule keeps the cost at zero I/O for ordinary entries; the content rule keeps a user's own `git-shim` dir that holds
 * some other git (or none) on PATH. A dir like /usr/bin is never even opened. Unreadable or missing `git`: not a shim.
 */
export function isGitShimDir(dir) {
  if (!dir || path.basename(path.resolve(dir)) !== 'git-shim') return false;
  let fd;
  try {
    // One open, then fstat and read on that same fd: no stat/open TOCTOU (Gemini Tier A low on d7f115fe). O_NONBLOCK so a
    // FIFO named `git` fails the isFile check instead of hanging the open. Symlinks are followed (no O_NOFOLLOW): the fd is
    // what gets checked, and a `git` that links to a real shim IS a shim; not stripping it would re-gate leads (idea-1167).
    fd = openSync(path.join(dir, 'git'), fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return false;
    const buf = Buffer.alloc(512);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, n).includes(GIT_SHIM_MARKER);
  } catch { return false; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
}

export function isSourceShimDir(dir) {
  if (!dir || path.basename(path.resolve(dir)) !== 'source-shim') return false;
  return exists(path.join(dir, 'source-write'));
}

/** Is PATH entry `dir` a VibeSquad env-redact shim dir (`<root>/<sha>/env-redact-shim`)? */
export function isEnvRedactShimDir(dir) {
  if (!dir || path.basename(path.resolve(dir)) !== 'env-redact-shim') return false;
  let fd;
  try {
    fd = openSync(path.join(dir, 'env'), fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return false;
    const buf = Buffer.alloc(512);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, n).includes(ENV_SHIM_MARKER);
  } catch { return false; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
}

/**
 * Install the worker git shim or the lead/Buddy source shim first on PATH, in place on `env` (runner.mjs agentEnv's copy). Every role first loses EVERY
 * inherited git-shim entry, whichever copy it is (isGitShimDir; idea-1167): a runner or a test suite started from a worker's
 * shell carries the runtime copy (~/.vibesquad/runtime/runner/git-shim), not this module's, and must not gate its leads.
 * Workers then carry exactly one shim, their own `shimDir`, first. win32: no-op (the shim is a POSIX sh script; cmd/PowerShell
 * would not run it). Returns `env`.
 */
export function applyGitShim(env, { worker = false, platform = process.platform, execPath = process.execPath, shimDir = GIT_SHIM_DIR } = {}) {
  if (platform === 'win32' || !env) return env;
  const rest = String(env.PATH ?? '').split(':').filter((d) => d && path.resolve(d) !== shimDir && !isGitShimDir(d) && !isSourceShimDir(d) && !isEnvRedactShimDir(d));
  delete env[GIT_SHIM_NODE_ENV];
  delete env.VS_SOURCE_NODE;
  if (worker) {
    for (const cmd of SHIM_COMMANDS) ensureExecutable(path.join(shimDir, cmd));
    env.PATH = [shimDir, ...rest].join(':');
    // Only a real node binary: a runner hosted in another executable (electron etc.) leaves the shim on PATH's node.
    if (/^node(\.exe)?$/i.test(path.basename(execPath ?? ''))) env[GIT_SHIM_NODE_ENV] = execPath;
  } else if (usesSourceGuard({}, env)) {
    ensureExecutable(path.join(SOURCE_SHIM_DIR, 'source-write'));
    env.PATH = [SOURCE_SHIM_DIR, ...rest].join(':');
    if (/^node(\.exe)?$/i.test(path.basename(execPath ?? ''))) env.VS_SOURCE_NODE = execPath;
  } else if (env.PATH !== undefined) {
    env.PATH = rest.join(':');
  }
  return env;
}

// ---- read-only workers by construction (1219C-G grok r3, rn-f6e1c81de107 H1) ----
// A flag in the worker's env made git read-only, and the worker's shell could clear it (`env -u VS_GIT_READ_ONLY git status`,
// `VS_GIT_READ_ONLY=0 git ...`, `env -i PATH="$PATH" git ...`) or point VS_GIT_GUARD_NODE at a program that prints a bare
// plan. Now the ACP adapter puts a generated `git-shim` dir first on a read-only worker's PATH. Its `git` sets the flag and
// the runner's own node itself, then execs the main shim by absolute path, so nothing in the env can turn the plan off.
// Not a sandbox: an absolute git (/usr/bin/git, or runner/git-shim/git itself), a rewritten PATH and other programs that
// read git config skip it (docs/lanes/model-agnostic-ops/SPEC.md Grok row residuals).
/** Root of the generated read-only shim dirs (gitignored): one `<hash>/git-shim` per (node, main shim) pair. */
export const READ_ONLY_SHIM_ROOT = path.join(path.dirname(GIT_SHIM_DIR), '.read-only-git');
/** Root of the generated Review env-redaction shim dirs (gitignored): one `<hash>/env-redact-shim` per (node, script) pair. */
export const ENV_REDACT_SHIM_ROOT = path.join(path.dirname(GIT_SHIM_DIR), '.env-redact-shim');

function validateShimArgs({ execPath, shimDir }, label) {
  if (!path.isAbsolute(execPath ?? '') || !/^node(\.exe)?$/i.test(path.basename(execPath))) {
    throw new Error(`${label}: the runner must run on a node binary (got ${execPath})`);
  }
  if (!path.isAbsolute(shimDir)) throw new Error(`${label}: shimDir must be absolute (got ${shimDir})`);
}

function writeReadOnlyShims(dir, shims) {
  for (const [name, body] of Object.entries(shims)) {
    const file = path.join(dir, name);
    let same = false;
    try { same = readFileSync(file, 'utf8') === body; } catch { /* missing: write it */ }
    if (!same) {
      mkdirSync(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, body, { mode: 0o555 });
      renameSync(tmp, file);
    }
    // 1219C-G grok r4 H1: no write bit, so a plain `> "$(command -v git)"` fails even before layer 1 (which refuses
    // writes, links and chmod on it: source-guard.mjs readOnlyProtectedPaths). Bytes are re-checked on every adapter start.
    chmodSync(file, 0o555);
    accessSync(file, fsConstants.X_OK);
  }
}

/** The read-only `git` file text: GIT_SHIM_MARKER first (applyGitShim strips it like any shim copy), fixed flag and node. */
export function readOnlyGitShimText({ execPath = process.execPath, shimDir = GIT_SHIM_DIR } = {}) {
  validateShimArgs({ execPath, shimDir }, 'read-only git shim');
  return '#!/bin/sh\n' +
    `# ${GIT_SHIM_MARKER}, read-only (idea-2839, 1219C-G grok r3). Generated by runner/git-guard.mjs readOnlyGitShimDir: do not edit.\n` +
    '# The read-only flag and the check\'s node are fixed here, not read from the env: clearing or changing VS_GIT_READ_ONLY or\n' +
    '# VS_GIT_GUARD_NODE, or `env -i PATH="$PATH"`, still runs every git through readOnlyGitPlan in the main shim.\n' +
    `${GIT_READ_ONLY_ENV}=1 ${GIT_SHIM_NODE_ENV}=${shQuote(execPath)}\n` +
    `export ${GIT_READ_ONLY_ENV} ${GIT_SHIM_NODE_ENV}\n` +
    `exec ${shQuote(path.join(shimDir, 'git'))} "$@"\n`;
}

/**
 * Write (once per content; rewritten when its bytes differ) and return the read-only shim dir: `<root>/<sha>/git-shim`
 * holding readOnlyGitShimText as a read-only (0555) executable `git` alongside `env` and `printenv` redaction shims
 * (runner/env-redact.mjs). The dir is named git-shim so the main shim's real-git lookup and applyGitShim's strip both skip it.
 * Throws when it cannot write: the adapter then refuses to start the read-only worker (fail closed).
 */
export function readOnlyGitShimDir({ execPath = process.execPath, shimDir = GIT_SHIM_DIR, root = READ_ONLY_SHIM_ROOT } = {}) {
  const text = readOnlyGitShimText({ execPath, shimDir });
  // idea-2832: `env` / `printenv` beside it print secret values redacted (runner/env-redact.mjs; R0 gate: secrets).
  const shims = { git: text, env: envShimText('env', { execPath, shimDir }), printenv: envShimText('printenv', { execPath, shimDir }) };
  const dir = path.join(root, createHash('sha256').update(Object.values(shims).join('\0')).digest('hex').slice(0, 16), 'git-shim');
  writeReadOnlyShims(dir, shims);
  return dir;
}

/** idea-2832: the Review `env` / `printenv` shim text: ENV_SHIM_MARKER, fixed node and runner/env-redact.mjs script. */
export function envShimText(name, { execPath = process.execPath, shimDir = GIT_SHIM_DIR } = {}) {
  validateShimArgs({ execPath, shimDir }, 'env-redact shim');
  const script = path.join(path.dirname(shimDir), 'env-redact.mjs');
  return '#!/bin/sh\n' +
    `# ${ENV_SHIM_MARKER} (idea-2832). Generated by runner/git-guard.mjs envRedactShimDir: do not edit.\n` +
    `exec ${shQuote(execPath)} ${shQuote(script)} ${name} "$@"\n`;
}

/**
 * Write (once per content; rewritten when its bytes differ) and return the Review env-redaction shim dir:
 * `<root>/<sha>/env-redact-shim` holding ONLY 0555 `env` and `printenv` shims (no `git`, no `VS_GIT_READ_ONLY`).
 * Throws when it cannot write (fail closed).
 */
export function envRedactShimDir({ execPath = process.execPath, shimDir = GIT_SHIM_DIR, root = ENV_REDACT_SHIM_ROOT } = {}) {
  const shims = { env: envShimText('env', { execPath, shimDir }), printenv: envShimText('printenv', { execPath, shimDir }) };
  const dir = path.join(root, createHash('sha256').update(Object.values(shims).join('\0')).digest('hex').slice(0, 16), 'env-redact-shim');
  writeReadOnlyShims(dir, shims);
  return dir;
}

/** Put the env-redaction shim dir first on `env.PATH` (in place), stripping any inherited copy. Does NOT set VS_GIT_READ_ONLY. win32: no-op. Returns `env`. */
export function applyEnvRedactShim(env, { platform = process.platform, ...opts } = {}) {
  if (platform === 'win32' || !env) return env;
  const dir = envRedactShimDir(opts);
  const rest = String(env.PATH ?? '').split(':').filter((d) => d && path.resolve(d) !== dir && !isEnvRedactShimDir(d));
  env.PATH = [dir, ...rest].join(':');
  return env;
}

/** Put the read-only shim first on `env.PATH` (in place) and set the flag for layer-1 checks. win32: no-op. Returns `env`. */
export function applyReadOnlyGitShim(env, { platform = process.platform, ...opts } = {}) {
  if (platform === 'win32' || !env) return env;
  const dir = readOnlyGitShimDir(opts);
  const rest = String(env.PATH ?? '').split(':').filter((d) => d && path.resolve(d) !== dir);
  env.PATH = [dir, ...rest].join(':');
  env[GIT_READ_ONLY_ENV] = '1';
  return env;
}

function within(p, root, { strict = false } = {}) {
  const r = path.relative(root, p);
  if (!r) return !strict;
  return r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
}

/** R19 mkdir policy uses the configured temp directory. Never use this list for Git exemptions. */
export function scratchRootsOf(env = process.env) {
  const t = env?.TMPDIR || env?.TMP || env?.TEMP || os.tmpdir();
  const resolved = resolveHost(t);
  const roots = new Set([resolved]);
  try { roots.add(realpathSync(resolved)); } catch { /* missing temp dir: the literal path only */ }
  return [...roots].filter((r) => path.dirname(r) !== r); // never `/`: TMPDIR=/ must not exempt every repo
}

/** Fixed POSIX shared temp roots (independent of caller env). */
export const POSIX_SHARED_TEMP_ROOTS = Object.freeze([
  '/tmp',
  '/var/tmp',
  '/private/tmp',
  '/var/folders',
  '/private/var/folders',
]);

/** Fixed platform shared temp roots (independent of caller env). */
export function sharedTempRootsOf({ platform = process.platform, home } = {}) {
  if (platform === 'win32') {
    // Use the NT SystemRoot link, independent of the caller's SystemRoot variable.
    const roots = [String.raw`\\?\GLOBALROOT\SystemRoot\Temp`];
    if (home) roots.unshift(path.join(home, 'AppData', 'Local', 'Temp'));
    return roots;
  }
  return [...POSIX_SHARED_TEMP_ROOTS];
}

// Both Git PATH gates see test subprocesses. The caller controls HOME and
// even os.tmpdir(), so only trust the account home and fixed system paths.
function resolveGitScratchPolicy() {
  // os.homedir() can fall back to HOME. If the account lookup fails, refuse
  // exemptions rather than accepting an environment-selected home.
  const home = realpathSync.native(os.userInfo().homedir);
  const candidates = [
    testTempRoot(home),
    path.join(home, '.cache', 'vibesquad-tmp'),
    resolveManagedScratchRoot({}, home),
    ...sharedTempRootsOf({ home }),
  ];
  const roots = new Set();
  for (const candidate of candidates) {
    let base;
    try { base = realpathSync.native(candidate); } catch { continue; }
    if (path.dirname(base) !== base && !within(home, base)) roots.add(base);
  }
  return { projects: path.join(home, 'projects'), roots: [...roots] };
}

// Snapshot allowed roots once per shim process. Resolve the target and the
// protected projects directory on each check, including newly created links.
let gitScratchPolicy;
export function gitScratchRoots() {
  gitScratchPolicy ??= resolveGitScratchPolicy();
  return [...gitScratchPolicy.roots];
}
export function isScratchRepo(root, _env, scratchRoots) {
  let repo;
  try {
    gitScratchPolicy ??= resolveGitScratchPolicy();
    repo = realpathSync.native(root);
  } catch { return false; }
  const { projects, roots } = gitScratchPolicy;
  if (within(repo, projects)) return false;
  try {
    if (within(repo, realpathSync.native(projects))) return false;
  } catch (err) {
    if (err.code !== 'ENOENT') return false;
  }

  // Explicit roots are an in-process classifier test fixture only.
  if (scratchRoots) return scratchRoots.some(r => within(repo, r));
  return roots.some(base => within(repo, base, { strict: true }));
}

/**
 * The PATH gate's decision for one real git invocation: `argv` without the leading `git`, run in `cwd` with `env`
 * (GIT_DIR / GIT_WORK_TREE read from it). Same classifier and main-checkout test as the hook. `git`: the real git for
 * alias lookups (the shim passes its own pick, VS_GIT_REAL). Returns null (allow) or the violation for gitGuardRefusalText.
 */
export function gitArgvViolation(argv, { cwd = process.cwd(), env = process.env, scratchRoots, git = 'git', allowMergeCommit = false } = {}) {
  const words = (argv ?? []).map((text) => ({ text: String(text), dynamic: false, quoted: true }));
  const at = resolveHost(cwd);
  const lookup = (globals, sub) => gitAliasLookup(globals, sub, { cwd: at, env, git });
  const { label, g } = classifyGit(words, at, { workTree: env?.GIT_WORK_TREE || null, gitDir: env?.GIT_DIR || null }, { lookup });
  const v = allowMergeCommit && label === 'git commit' ? mainCommitViolation(label, g) : label && judgeGit(label, g);
  if (v?.root && isScratchRepo(v.root, env, scratchRoots)) return null;
  return v;
}
