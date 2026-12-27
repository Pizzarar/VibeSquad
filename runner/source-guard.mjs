// B1 / R17. Check the destination's checkout, including a missing file below a symlink.
// Like R19 this judges visible paths, not arbitrary program effects. Unknown paths pass.
// Hook entry points fail open on a broken checker. The PATH shim fails closed.
import { lstatSync, readlinkSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { resolveManagedScratchRoot, testTempRoot } from '../server/scratch-paths.mjs';
import { classifyGit, findViolation, GIT_SHIM_DIR, READ_ONLY_SHIM_ROOT, gitAliasLookup, gitGuardRefusalText, isScratchRepo, mainCommitViolation, msysToWin, readOnlyGitRefusalText, readOnlyGitWrite, repoKind, withoutEnvGitConfig, scanArgs, shellScript, tokenize, unwrapCommand } from './git-guard.mjs';

export const SOURCE_DIRS = ['src', 'server', 'runner'];

export function physical(file) {
  const seen = new Set();
  const tail = [];
  for (;;) {
    try { return path.join(realpathSync.native(file), ...tail.reverse()); } catch (error) {
      // realpath cannot follow a link whose destination has yet to be created.
      if (error.code === 'ENOENT' && !seen.has(file) && seen.size < 40) {
        try {
          if (lstatSync(file).isSymbolicLink()) {
            seen.add(file);
            file = path.resolve(path.dirname(file), readlinkSync(file));
            continue;
          }
        } catch { /* missing component, try its parent */ }
      }
      const parent = path.dirname(file);
      if (parent === file) return path.join(file, ...tail.reverse());
      tail.push(path.basename(file));
      file = parent;
    }
  }
}

function checkSource(cwd, targets) {
  for (const target of targets) {
    if (typeof target !== 'string' || !target) continue;
    const file = path.resolve(msysToWin(cwd), msysToWin(target));
    // Preserve symlink/.. until the OS has resolved the existing parent.
    const raw = process.platform === 'win32' ? file : path.isAbsolute(target) ? target : cwd + '/' + target;
    for (const dest of new Set([file, physical(raw)])) {
      const { kind, root } = repoKind(dest);
      if (kind !== 'main') continue;
      const top = path.relative(root, dest).split(path.sep)[0];
      if (SOURCE_DIRS.includes(process.platform === 'win32' ? top.toLowerCase() : top)) {
        return `vs source-guard R17: refused write to ${dest} in the main checkout. Use a linked worktree for source edits.`;
      }
    }
  }
  return null;
}

// Literal file writes in common inline scripts. Never evaluate agent code.
function scriptTargets(text) {
  const paths = [];
  for (const pattern of [
    /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|unlinkSync)\s*\(\s*['"\x60]([^'"\x60]+)['"\x60]/g,
    /\bopen\s*\(\s*['"]([^'"]+)['"]\s*,\s*(?:mode\s*=\s*)?['"][^'"]*[wax+]/g,
    /\bPath\s*\(\s*['"]([^'"]+)['"]\s*\)\.(?:write_text|write_bytes|touch|unlink)\s*\(/g,
  ]) {
    for (const m of text.matchAll(pattern)) paths.push(m[1]);
  }
  return paths;
}

function patchPaths(text) {
  return Array.from(String(text ?? '').matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm), m => m[1].replace(/\r$/, ''));
}

// Only allow a file-backed git apply in main when its standard patch headers
// identify the destinations. Stdin and custom path rewriting need a worktree.
function applyRefusal(root, dir, args, files) {
  const unknown = 'vs source-guard R17: apply patches with unknown destinations in a linked worktree.';
  const checks = ['--check', '--stat', '--numstat', '--summary', '--cached'];
  const known = [...checks, '--apply', '--index', '--3way', '-3', '-R', '--reverse', '--verbose', '-v'];
  if (args.some(a => !known.includes(a))) return unknown;
  if (!args.includes('--apply') && args.some(a => checks.includes(a))) return null;
  if (!files.length || files.includes('-')) return unknown;
  for (const name of files) {
    const file = path.resolve(dir, name);
    try {
      const st = statSync(file);
      if (!st.isFile() || st.size > 4 * 1024 * 1024) return unknown;
      const lines = readFileSync(file, 'utf8').split('\n');
      const paths = [];
      for (const line of lines) {
        if (!/^(?:--- |\+\+\+ |rename (?:from|to) |copy (?:from|to) |diff --git )/.test(line)) continue;
        if (line.includes('"')) return unknown;
        if (line.startsWith('diff --git ')) {
          const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
          if (!match) return unknown;
          paths.push(match[1], match[2]);
        } else if (/^(---|\+\+\+) /.test(line)) {
          const target = line.slice(4).split('\t')[0];
          if (target !== '/dev/null') paths.push(target.slice(target.indexOf('/') + 1));
        } else paths.push(line.replace(/^(rename|copy) (from|to) /, ''));
      }
      if (!paths.length) return unknown;
      const why = checkSource(root, paths);
      if (why) return why;
    } catch { return unknown; }
  }
  return null;
}

function gitOutputTargets(g) {
  const targets = [];
  for (let i = 0; i < g.args.length; i++) {
    const arg = g.args[i];
    if (arg === '--') break;
    if (arg === '--output') { targets.push(g.args[++i]); continue; }
    if (arg.startsWith('--output=')) { targets.push(arg.slice('--output='.length)); continue; }
    if (g.sub === 'format-patch' || g.sub === 'archive') {
      if (arg === '-o' || arg === '--output-directory') { targets.push(g.args[++i]); continue; }
      if (arg.startsWith('--output-directory=')) { targets.push(arg.slice('--output-directory='.length)); continue; }
      if (arg.startsWith('-o') && arg.length > 2) { targets.push(arg.slice(2)); continue; }
    }
    if (g.sub === 'config') {
      if (arg === '-f' || arg === '--file') { targets.push(g.args[++i]); continue; }
      if (arg.startsWith('--file=')) { targets.push(arg.slice('--file='.length)); continue; }
    }
  }
  return targets;
}

function gitRefusal(args, cwd, env, fromPath = false) {
  const { g, label, unsafeAlias } = classifyGit(args.map(text => ({ text })), cwd,
    { workTree: env.GIT_WORK_TREE, gitDir: env.GIT_DIR },
    { lookup: (globals, sub) => gitAliasLookup(globals, sub, { cwd, env }) });
  if (fromPath) {
    const v = mainCommitViolation(label, g);
    if (v) return v.root && isScratchRepo(v.root, env) ? null : gitGuardRefusalText(v);
  }
  // idea-2997: explicit output files/dirs (--output, format-patch -o/--output-directory, archive -o, config -f)
  // can point into main's source dirs even from a linked worktree or on a read-only subcommand.
  const outTargets = gitOutputTargets(g);
  if (outTargets.length) {
    const outWhy = checkSource(typeof g.dir === 'string' ? g.dir : cwd, outTargets);
    if (outWhy) return outWhy;
  }
  // A lead can merge in a clean main checkout they own. Check the rest of
  // the shell command (including redirects) independently of this exemption.
  if (typeof g.dir !== 'string' || g.sub === 'merge') return null;
  const dir = physical(g.dir);
  const { root, kind } = repoKind(dir);
  if (kind !== 'main' || (fromPath && isScratchRepo(root, env))) return null;
  const rewrite = 'vs source-guard R17: use a linked worktree for operations that rewrite the main checkout.';
  if (unsafeAlias || ['cherry-pick', 'revert', 'rebase', 'am'].includes(g.sub) ||
      (g.sub === 'stash' && label) || (g.sub === 'switch' && label) ||
      (g.sub === 'reset' && /^git reset --(hard|merge|keep)/.test(label))) return rewrite;

  const { opts, pos, after } = scanArgs(g.args, g.sub === 'clean'
    ? { short: 'e', long: ['exclude'] }
    : { long: ['pathspec-from-file'] });
  const files = [...pos, ...(after ?? [])];
  if (g.sub === 'apply') return applyRefusal(root, dir, opts, files);
  if (!['rm', 'mv', 'restore', 'checkout', 'checkout-index', 'clean'].includes(g.sub)) return null;
  if (label === 'git checkout -f' || opts.some(o => o.startsWith('--p') &&
      '--pathspec-from-file'.startsWith(o.split('=')[0]))) return rewrite;
  if (g.sub === 'rm' && opts.includes('--cached') && !opts.includes('--no-cached')) return null;
  if (['clean', 'rm', 'mv'].includes(g.sub) && !opts.includes('--no-dry-run') &&
      opts.some(o => o === '--dry-run' || /^-[A-Za-z]*n/.test(o))) return null;
  if (g.sub === 'checkout-index' && opts.some(o => /^-[A-Za-z]*a/.test(o) || o === '--all' || o === '--stdin')) return rewrite;
  if (g.sub === 'clean' && !files.length) return rewrite;

  // Magic and globs in the first component can reach any tree. A literal
  // prefix such as docs/ still scopes a wildcard to that directory.
  const targets = files.map(a => a.startsWith(':/') ? path.join(root, a.slice(2)) : a);
  for (const target of targets) {
    const top = path.relative(root, path.resolve(dir, target)).split(path.sep)[0];
    if (!top || target.startsWith(':') || /[*?\[]/.test(top)) return rewrite;
  }
  return checkSource(dir, targets);
}

// idea-2994: provider-registry (~135 KB, ~12 ms to load) is needed only for worker records, never by the lead/Buddy
// source shim (runner/cmd-guard-check.mjs runs once per shimmed git/cp/mv/rm/...). Load it on first use (require(esm),
// as server/provider-registry.mjs:2055 does); an importer that already loaded it gets the same module instance.
let providerTable;
const providers = () => (providerTable ??= createRequire(import.meta.url)('../server/provider-registry.mjs').PROVIDERS);

// Worker writes are checked against authoritative state, even in a linked
// worktree. Match both the requested name and the destination of symlinks.
export function workerRecords(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const vs = env.VIBESQUAD_HOME || path.join(home, '.vibesquad');
  const files = [env.VIBESQUAD_PROFILES_PATH, env.VIBESQUAD_CAPPED_PROVIDERS_PATH,
    path.join(vs, 'profiles.json'), path.join(vs, 'stakes-ladder.json'), path.join(vs, 'capped-providers.json')];
  // Grok auto-runs reads without permission prompts. E5 must verify credential read protection before any row goes active.
  for (const { setup, credentialStore } of Object.values(providers())) {
    // Same data and legacy config roots as runner/limits.mjs.
    if (credentialStore?.directory) {
      const { directory } = credentialStore;
      for (const base of [env.XDG_DATA_HOME, env.XDG_CONFIG_HOME, env.LOCALAPPDATA,
        path.join(home, '.local', 'share'), path.join(home, '.config')].filter(Boolean)) {
        for (const name of ['auth.json', directory + '.json', directory + '.db']) files.push(path.join(base, directory, name));
      }
    }
    if (!setup) continue;
    for (const name of setup.credentials ?? []) files.push(path.join(home, name));
    const root = setup.credentialHome;
    if (root) for (const name of root.files) {
      files.push(path.join(home, root.dir, name));
      if (env[root.env]) files.push(path.join(env[root.env], name));
    }
  }
  return { files: files.filter(Boolean), dirs: [env.VS_RUNNER_AGENT_DIR, path.join(vs, 'runner', 'agents'), path.join(vs, 'logs'),
    path.join(vs, 'review-waivers')].filter(Boolean) };
}

// True when `dest` is `p` or inside it.
function under(p, dest) {
  const rel = path.relative(p, dest);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

/**
 * 1219C-G grok r4 H1: what a read-only worker's git runs through, so replacing any of it would turn the helper-off plan
 * off with PATH unchanged. The code root the runner loaded from (runner/ with git-shim/, the generated .read-only-git/
 * shims and git-guard-check.mjs, and server/ that the check imports: ~/.vibesquad/runtime live, a checkout in dev), the
 * node that runs the check, and the `git` file in every PATH dir (the main shim's real-git pick). Literal and real paths.
 */
export function readOnlyProtectedPaths(env = process.env, { execPath = process.execPath, shimDir = GIT_SHIM_DIR } = {}) {
  const codeRoot = path.dirname(path.dirname(shimDir));
  const pathGits = String(env?.PATH ?? '').split(path.delimiter).filter(d => d && path.isAbsolute(d)).map(d => path.join(d, 'git'));
  return [codeRoot, READ_ONLY_SHIM_ROOT, execPath, ...pathGits].filter(p => typeof p === 'string' && p && path.isAbsolute(p))
    .flatMap(p => [path.resolve(p), physical(path.resolve(p))]);
}

export function workerKillRefusalText(what) {
  return `vs rule-gate: refused \`${what}\` (pattern/name process kill can terminate other agents' processes). Stop only processes you started, by pid (\`kill <pid>\`).`;
}

const PS_FILTER_CMDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'awk', 'gawk', 'mawk', 'sed']);

function isFuserKill(cmd, args) {
  if (cmd !== 'fuser') return false;
  for (const a of args) {
    if (a === '--') break;
    if (a === '--kill' || /^-[a-zA-Z0-9]*k/.test(a)) return true;
  }
  return false;
}

function isLsofTerse(cmd, args) {
  if (cmd !== 'lsof') return false;
  for (const a of args) {
    if (a === '--') break;
    if (a === '-t' || /^-[a-zA-Z]*t/.test(a)) return true;
  }
  return false;
}

function containsProcessLookup(script, env, powershell, depth = 0) {
  if (depth > 4 || typeof script !== 'string' || !script.trim()) return null;
  const { tokens } = tokenize(script, { env, powershell });
  let words = [];
  let prevPipePs = false;
  for (const token of [...tokens, { type: 'op' }]) {
    if (token.type === 'word') {
      for (const sub of token.subs) {
        const hit = containsProcessLookup(sub, env, powershell, depth + 1);
        if (hit) return hit;
      }
      words.push(token);
      continue;
    }
    const { ws } = unwrapCommand(words, process.cwd(), { env, powershell });
    words = [];
    const cmd = path.basename(ws[0]?.text ?? '').toLowerCase().replace(/\.exe$/, '');
    const args = ws.slice(1).map(w => w.text);
    if (cmd === 'pgrep' || cmd === 'pidof') return cmd;
    if (isLsofTerse(cmd, args)) return 'lsof -t';
    if (prevPipePs && PS_FILTER_CMDS.has(cmd)) return `ps | ${cmd}`;
    if (cmd === 'eval' || SHELLS.includes(cmd)) {
      const inner = cmd === 'eval' ? ws.slice(ws[1]?.text === '--' ? 2 : 1).map(w => w.text).join(' ') : shellScript(ws)?.text;
      const hit = inner && containsProcessLookup(inner, env, powershell, depth + 1);
      if (hit) return hit;
    }
    prevPipePs = token.op === '|' ? (prevPipePs || cmd === 'ps') : false;
  }
  return null;
}

function recordChecker(env) {
  let protectedPaths;
  const fn = (cwd, targets) => {
    for (const target of targets) {
      if (typeof target !== 'string' || !target) continue;
      if (!protectedPaths) {
        const { files, dirs } = workerRecords(env);
        protectedPaths = [...files, ...dirs].flatMap(p => [path.resolve(p), physical(path.resolve(p))]);
      }
      const name = msysToWin(target);
      const raw = path.isAbsolute(name) ? name : cwd + path.sep + name;
      for (const dest of [path.resolve(raw), physical(raw)]) {
        if (protectedPaths.some(p => under(p, dest))) return 'vs rule-gate: workers cannot write routing, provenance or credential records.';
      }
    }
    return null;
  };
  fn.worker = true;
  return fn;
}

export function sourceArgvRefusal(cmd, args, { cwd = process.cwd(), env = process.env, check = checkSource, words } = {}) {
  const operands = args.filter(a => !a.startsWith('-'));
  switch (cmd) {
    case 'git': {
      if (check === checkSource) return gitRefusal(args, msysToWin(cwd), env, true);
      // idea-2897 r11 H1 (read-only Review): a git word computed at run time is refused (readOnlyGitWrite judges literal
      // words only; `$(echo commit)` / `$(true)` reached it as an empty, non-dynamic subcommand). `words` = the word objects.
      if (check.dynamic && args.includes(DYNAMIC_TARGET)) return readOnlyGitRefusalText('git <dynamic word>');
      if (check.gitWrite) {
        const label = readOnlyGitWrite(check.dynamic && words?.length === args.length ? words : args, { cwd, env });
        if (label) return readOnlyGitRefusalText(label);
      }
      // R17 guards checkouts. Explicit file targets can point outside one.
      const { g } = classifyGit(args.map(text => ({ text })), cwd, {});
      return check(typeof g.dir === 'string' ? g.dir : cwd, gitOutputTargets(g));
    }
    case 'cp': case 'install': case 'ln': case 'mv': case 'copy-item': case 'copy': {
      // 1219C-G grok r4 H1: a hard link shares the inode, so a later write through it edits its source. A policy with
      // `sources` (reviewToolRefusal) judges every operand of a hard-link `ln` / `cp -l` as a write target too.
      if (check.sources && ((cmd === 'ln' && !args.some(a => a === '--symbolic' || /^-[a-zA-Z]*s/.test(a)))
        || (cmd === 'cp' && args.some(a => a === '--link' || /^-[a-zA-Z]*l/.test(a))))) {
        const why = check.sources(cwd, operands);
        if (why) return why;
      }
      let target;
      let directories = false;
      for (const [i, arg] of args.entries()) {
        if (arg === '--') break;
        if (arg === '--directory' || /^-[a-zA-Z]*d/.test(arg)) directories = true;
        if (arg === '--target-directory') target = args[i + 1];
        else if (arg.startsWith('--target-directory=')) target = arg.slice('--target-directory='.length);
        else {
          const match = /^-[a-zA-Z]*?t(.*)$/.exec(arg);
          if (match) target = match[1] || args[i + 1];
        }
      }
      // idea-2897 r12 (read-only Review): mv removes its sources, so a protected source is named before its new name's
      // allowlist refusal (the joined names below would be judged first otherwise).
      if (check.dynamic && cmd === 'mv') {
        const why = check(cwd, [...operands, target]);
        if (why) return why;
      }
      // A directory destination implicitly appends each source basename.
      if (check !== checkSource) {
        const dest = target ?? operands.at(-1);
        if (dest) {
          const reason = check(cwd, operands.map(src => path.join(dest, path.basename(src))));
          if (reason) return reason;
        }
      }
      // mv removes its inputs too. install -d creates every operand.
      if (cmd === 'mv' || (cmd === 'install' && directories)) return check(cwd, [...operands, target]);
      return check(cwd, [target ?? operands.at(-1)]);
    }
    case 'find': {
      // 1219C-G grok r5 H2 (read-only Review only): find's matches are computed at run time. -delete / -fprint* write them,
      // and -exec / -execdir / -ok / -okdir run a command on each ({} = a computed operand).
      if (!check.dynamic) return null;
      if (args.some(a => a === '-delete' || a.startsWith('-fprint') || a.startsWith('-fls'))) return check(cwd, [DYNAMIC_TARGET]);
      for (const [i, arg] of args.entries()) {
        if (!['-exec', '-execdir', '-ok', '-okdir'].includes(arg)) continue;
        const allowsPlus = arg === '-exec' || arg === '-execdir';
        const end = args.findIndex((a, j) => j > i && (a === ';' || (allowsPlus && a === '+' && args[j - 1] === '{}')));
        const word = args[i + 1] ?? '';
        // 1219C-G grok r6 H1: only a read command may run on the matches (a `{}` in the command word is computed too).
        const subArgs = args.slice(i + 2, end < 0 ? undefined : end);
        const subWords = words?.slice(i + 2, end < 0 ? undefined : end);
        const sub = subArgs.map(a => (a.includes('{}') ? DYNAMIC_TARGET : a));
        const refused = wrappedReadRefusal(word, ['{}'], subArgs, false, subWords);
        if (refused) return refused;
        const name = path.basename(word).toLowerCase().replace(/\.exe$/, '');
        const why = sourceArgvRefusal(name, [...sub, DYNAMIC_TARGET], { cwd, env, check, words: subWords });
        if (why) return why;
      }
      return null;
    }
    case 'set-content': case 'add-content': case 'out-file': case 'new-item':
      return check(cwd, [operands[0]]);
    case 'sed': case 'perl':
      if (!args.some(a => /^-[a-zA-Z]*i|^--in-place/.test(a))) return null;
      break;
    case 'dd': return check(cwd, args.filter(a => a.startsWith('of=')).map(a => a.slice(3)));
    case 'pkill': case 'killall': {
      if (!check.worker) return null;
      if (args.length === 1 && ['--help', '-h', '--version', '-V'].includes(args[0])) return null;
      return workerKillRefusalText(cmd);
    }
    case 'touch': case 'tee': case 'rm': case 'mkdir': case 'rmdir':
    case 'truncate': case 'unlink': case 'vim': case 'vi': case 'nano':
    case 'link': case 'chmod': case 'chown': case 'chgrp': case 'shred':
    case 'remove-item': case 'move-item': case 'clear-content': case 'tee-object':
      break;
    default: return null;
  }
  return check(cwd, operands);
}

const SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh'];

/**
 * 1219C-G grok r6 H1 (read-only Review only): xargs and find -exec feed a command operands computed at run time, and
 * judging each write form under them never converged (sh -c / eval scripts, dd's of=, sort -o, find -delete). So the
 * wrapped command must be on this read allowlist: no write, output-file or exec option in any of them. '' = bare xargs
 * (runs echo). r7 H1: git is not on it (stdin words can be its subcommand or --output=; readOnlyGitWrite judges literal
 * words only); a Review runs git directly. r7 L1: grep's -O / --open-files-in-pager runs a pager, so it is refused, and
 * under xargs (stdin words could be options) grep needs a literal `--` first.
 * `parallel` is not unwrapped: it is off REVIEW_COMMANDS, so a Review refuses it as unlisted (r11 L1).
 */
export const WRAPPED_READ_COMMANDS = Object.freeze(['', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'ls', 'stat', 'diff', 'cmp',
  'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'basename', 'dirname', 'realpath', 'readlink', 'echo', 'true', 'false',
  'cut', 'tr', 'nl', 'comm', 'paste']);

const GREPS = ['grep', 'egrep', 'fgrep'];

// 1219C-G grok r10: getopt takes a unique prefix of a long option (`--outp=x` is --output=x), so a word whose name is a
// prefix of a refused name counts (an ambiguous prefix only errors). `exact` = real options that are such a prefix.
const longPrefixOf = (a, names, exact = []) => {
  if (!a.startsWith('--') || a.length < 3) return false;
  const n = a.slice(2).split('=')[0];
  return !exact.includes(n) && names.some(name => name.startsWith(n));
};
// grep: -O / --open-files-in-pager runs a pager (git grep, ugrep); ugrep's --filter / --pager / --view run a program,
// --save-config writes .ugrep, --config / `---` load one (GNU grep 3.12 has none of them: refused in case grep is ugrep).
const GREP_REFUSED_LONG = ['open-files-in-pager', 'filter', 'pager', 'view', 'save-config', 'config'];
// diff: --output=FILE writes (diffutils builds that have it), -l / --paginate runs pr. GNU diff's short options with a value.
const DIFF_REFUSED_LONG = ['output', 'paginate'];
// A short bundle holding -l before any of GNU diff's short options that take a value (-C -U -W -F -x -X -S -I -D: the rest is it).
const DIFF_SHORT_L = /^-[^-CUWFxXSID]*l/;
// idea-2832 census commands (sort, file, uniq): guarded read-only options/operands.
const SORT_REFUSED_LONG = ['output', 'compress-program', 'temporary-directory'];
const SORT_SHORT_OT = /^-[^-ktSTo]*[oT]/;
const FILE_REFUSED_LONG = ['compile', 'uncompress', 'uncompress-noreport', 'preserve-date'];
const FILE_SHORT_REFUSED = /^-[^-mefFP]*[CzZp]/;
const GREP_VALUED = {
  short: 'efmABCDd',
  long: ['regexp', 'file', 'max-count', 'after-context', 'before-context', 'context', 'devices', 'directories',
    'binary-files', 'label', 'exclude', 'exclude-from', 'exclude-dir', 'include'],
};
const READ_VALUED_OPTS = {
  grep: GREP_VALUED,
  egrep: GREP_VALUED,
  fgrep: GREP_VALUED,
  diff: {
    short: 'CUWFxXSID',
    long: ['width', 'show-function-line', 'exclude', 'exclude-from', 'starting-file', 'ignore-matching-lines',
      'ifdef', 'label', 'from-file', 'to-file'],
  },
  sort: {
    short: 'ktSTo',
    long: ['key', 'field-separator', 'buffer-size', 'temporary-directory', 'output', 'compress-program',
      'parallel', 'batch-size', 'random-source', 'files0-from', 'sort'],
  },
  file: {
    short: 'mefFP',
    long: ['magic-file', 'exclude', 'exclude-quiet', 'files-from', 'separator', 'parameter'],
  },
};
// uniq: valued long options that consume the next arg when given without `=` (unique prefixes only, so `--c` stays ambiguous with `--count`).
const UNIQ_VALUED_LONG = [
  ['skip-fields', 6], // --skip-f...
  ['skip-chars', 6],  // --skip-c...
  ['check-chars', 2], // --ch...
];

function uniqRefused(args, argWords) {
  if (args.includes(DYNAMIC_TARGET) || argWords?.some(w => w?.glob)) return true;
  let positional = 0;
  let afterDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (afterDash) {
      positional++;
    } else if (a === '--') {
      afterDash = true;
    } else if (a === '-' || !a.startsWith('-')) {
      positional++;
    } else if (a.startsWith('--')) {
      if (!a.includes('=')) {
        const name = a.slice(2);
        if (UNIQ_VALUED_LONG.some(([full, min]) => name.length >= min && full.startsWith(name))) i++;
      }
    } else {
      for (let j = 1; j < a.length; j++) {
        if (a[j] === 'f' || a[j] === 's' || a[j] === 'w') {
          if (j + 1 === a.length) i++;
          break;
        }
      }
    }
    if (positional >= 2) return true;
  }
  return false;
}

// Walk a guarded read command's args token-by-token so a `--` consumed as a preceding option's value does not
// terminate option scanning (idea-2832 r1 H3), and refuse any unquoted glob before `--` (r2 H1) since pathname
// expansion could synthesize options. Returns `{ opts, end }`: `end` is the index of a standalone end-of-options `--`
// (or -1), and `opts` holds non-value tokens before `end` plus any DYNAMIC_TARGET / pre-`--` glob before `end`.
function scanReadOptions(name, args, argWords) {
  const spec = READ_VALUED_OPTS[name] ?? { short: '', long: [] };
  const opts = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === DYNAMIC_TARGET || argWords?.[i]?.glob) { opts.push(DYNAMIC_TARGET); continue; }
    if (a === '--') return { opts, end: i };
    opts.push(a);
    if (a.startsWith('--')) {
      if (!a.includes('=')) {
        const optName = a.slice(2);
        if (spec.long.includes(optName)) {
          if (i + 1 < args.length) {
            if (args[i + 1] === DYNAMIC_TARGET || argWords?.[i + 1]?.glob) opts.push(DYNAMIC_TARGET);
            i++;
          }
        } else if (longPrefixOf(a, spec.long) && args[i + 1] === '--') {
          i++;
        }
      }
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        if (spec.short.includes(a[j])) {
          if (j + 1 === a.length && i + 1 < args.length) {
            if (args[i + 1] === DYNAMIC_TARGET || argWords?.[i + 1]?.glob) opts.push(DYNAMIC_TARGET);
            i++;
          }
          break;
        }
      }
    }
  }
  return { opts, end: -1 };
}

/**
 * 1219C-G grok r10 H1: true when a read-only Review command's options (the words before a real end-of-options `--`) hold
 * one that writes a file or runs a program, or an option computed at run time (or an unquoted glob before `--`). The
 * others on the list have none (audit: docs/lanes/model-agnostic-ops/SPEC.md Grok row).
 */
function readOptionRefused(name, args, argWords) {
  const { opts } = scanReadOptions(name, args, argWords);
  if (opts.includes(DYNAMIC_TARGET)) return true;
  if (GREPS.includes(name)) {
    return opts.some(a => /^-[^-efmABCDd]*O/.test(a) || a.startsWith('---') || longPrefixOf(a, GREP_REFUSED_LONG, ['file']));
  }
  if (name === 'diff') {
    return opts.some(a => longPrefixOf(a, DIFF_REFUSED_LONG) || DIFF_SHORT_L.test(a));
  }
  if (name === 'sort') {
    return opts.some(a => longPrefixOf(a, SORT_REFUSED_LONG) || SORT_SHORT_OT.test(a));
  }
  if (name === 'file') {
    return opts.some(a => longPrefixOf(a, FILE_REFUSED_LONG) || FILE_SHORT_REFUSED.test(a));
  }
  return false;
}
const OPTION_CHECKED = [...GREPS, 'diff'];

// The refusal for a command xargs or find -exec would run, or null when it is a read. A path must be a system bin dir
// (a same-named script elsewhere could do anything), and a word holding a replace string is computed at run time.
// `args` are the literal words after the command word; `stdin` = xargs (it appends stdin words, or substitutes them).
function wrappedReadRefusal(word, replace = [], args = [], stdin = false, argWords = undefined) {
  const name = path.basename(word).toLowerCase().replace(/\.exe$/, '');
  const ok = WRAPPED_READ_COMMANDS.includes(name) && !replace.some(r => !r || word.includes(r))
    && (!word.includes('/') || /^\/(?:usr\/(?:local\/)?)?bin\/[^/]+$/.test(word));
  if (!ok) return `vs review read-only: xargs and find -exec may only run read commands (${WRAPPED_READ_COMMANDS.filter(Boolean).join(', ')}); refused \`${word.slice(0, 40)}\`. Run it on literal paths instead.`;
  if (!OPTION_CHECKED.includes(name)) return null;
  const { end } = scanReadOptions(name, args, argWords);
  const beforeEnd = end < 0 ? args : args.slice(0, end);
  if (readOptionRefused(name, args, argWords) || (stdin && beforeEnd.some(a => replace.some(r => r && a.includes(r)))) || (stdin && end < 0)) {
    return `vs review read-only: ${name} under xargs or find -exec may not take an option that runs a program or writes a file (grep -O / --open-files-in-pager, diff -l / --paginate / --output) or one computed at run time; under xargs put a literal \`--\` before the stdin words (\`xargs ${name} -n pat --\`).`;
  }
  return null;
}

/** Stand-in for a shell word computed at run time, for policies that set `check.dynamic` (no NUL: physical() resolves it). */
export const DYNAMIC_TARGET = '<vs-dynamic-word>';

/**
 * idea-2900 (1219C-G grok r9): the commands a read-only Review shell may run, judged after the write checks. Nine rounds
 * of denylisting write forms never converged (time -o, flock/ionice/chrt, nohup.out ...), so anything else is refused.
 * Each one either has no write or exec option, or has it refused below (grep -O, rg --pre, printf -v, find -delete/-exec,
 * npm/npx/tsc flags). git runs through the read-only git path. The test runners run repo code: the documented
 * interpreter residual (docs/lanes/model-agnostic-ops/SPEC.md).
 */
export const REVIEW_COMMANDS = Object.freeze([...WRAPPED_READ_COMMANDS.filter(Boolean), 'sort', 'uniq', 'file',
  'cd', 'pushd', 'popd', 'pwd', 'printf', 'test', '[', '[[',
  'which', 'type', 'for', 'git', 'find', 'rg', 'node', 'npm', 'npx', 'tsc']);

// NAME=value prefixes that load code into any command (LD_PRELOAD, BASH_ENV) or a runner's config (rg, npm, node).
// r10: PATH picks which program a name runs (egrep/fgrep exec `grep` by PATH); NODE_* covers NODE_V8_COVERAGE /
// NODE_REDIRECT_WARNINGS / NODE_COMPILE_CACHE (write a file or dir) and NODE_PATH (loads modules from elsewhere).
// r12 H2: CDPATH / HOME / PWD / OLDPWD change where cd (bare cd, cd -, a relative cd) and ~ lead, so they are refused too.
const REVIEW_ENV_REFUSED = /^(?:LD_\w*|DYLD_\w*|BASH_ENV|ENV|PATH|RIPGREP_CONFIG_PATH|NODE_\w*|npm_config_\w*|CDPATH|HOME|PWD|OLDPWD)$/i;
// r10: where a command writes its temp, cache and log files (npm logs under $HOME/.npm, tests under TMPDIR): judged as a
// write target, so `TMPDIR=~/.cache/vs-test-tmp/x npm test` runs and `TMPDIR=src npm test` does not.
const REVIEW_ENV_CWD = /^(?:CDPATH|HOME|PWD|OLDPWD)$/i;
const REVIEW_ENV_WRITE_DIR = /^(?:TMPDIR|TMP|TEMP|VS_TEST_TMPDIR|XDG_\w+)$/i;

/** idea-2897 r12: the devices a read-only Review may redirect to, by this exact path. */
export const REVIEW_WRITE_DEVICES = Object.freeze(['/dev/null', '/dev/stdout', '/dev/stderr']);

// idea-2897 r12 H1/H2 (read-only Review): where a cd / pushd / popd leaves the shell, or DYNAMIC_TARGET when this scan
// cannot know it: cd - / bare cd ($OLDPWD / $HOME), bare pushd (a stack swap), pushd / popd with any option or +N / -N, a
// popd past what this command pushed, a dynamic or option-like dir, more than one dir, and a relative dir while CDPATH
// is set. Write targets no longer depend on it (only allowlisted absolute paths are written); an unknown cwd refuses
// every write target on top (even an allowlisted one) until a cd to a literal absolute dir.
function reviewCwd(cmd, args, cwd, stack, env) {
  if (cmd === 'popd') return args.length ? DYNAMIC_TARGET : stack.pop() ?? DYNAMIC_TARGET;
  let i = 0;
  if (cmd !== 'pushd') while (/^-[LPe@]+$/.test(args[i] ?? '')) i++;
  if (args[i] === '--') i++;
  const rest = args.slice(i);
  if (cmd === 'pushd') stack.push(cwd);
  const dir = rest[0];
  if (rest.length !== 1 || !dir || dir === DYNAMIC_TARGET || /^[-+]/.test(dir)) return DYNAMIC_TARGET;
  const name = msysToWin(dir);
  if (env.CDPATH && !path.isAbsolute(name)) return DYNAMIC_TARGET;
  if (path.isAbsolute(name)) return path.resolve(name);
  return String(cwd).includes(DYNAMIC_TARGET) ? DYNAMIC_TARGET : path.resolve(cwd, name);
}
const SYSTEM_BIN = /^\/(?:usr\/(?:local\/)?)?bin\/[^/]+$/;

// 1219C-G grok r10 audit, tsc: an option allowlist. Off it: --init (writes tsconfig.json), -b/--build, -w/--watch,
// --incremental/--tsBuildInfoFile (write .tsbuildinfo even with --noEmit), --generateTrace/--generateCpuProfile (write),
// every emit option, and `@file` (a response file of more options). tsc lowercases option names.
const TSC_FLAGS = new Set(['noemit', 'pretty', 'listfiles', 'listfilesonly', 'extendeddiagnostics', 'diagnostics', 'explainfiles',
  'traceresolution', 'noerrortruncation', 'skiplibcheck', 'showconfig', 'version', 'v', 'help', 'h', 'all']);
function tscRefused(args) {
  if (!args.some(a => /^--?noemit$/i.test(a))) return true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === DYNAMIC_TARGET || a.startsWith('@')) return true;
    if (!a.startsWith('-')) continue; // a file to check
    const name = a.replace(/^--?/, '').toLowerCase();
    if (name === 'p' || name === 'project') {
      if (args[i + 1] === undefined || args[i + 1] === DYNAMIC_TARGET || args[i + 1].startsWith('@')) return true;
      i++;
      continue;
    }
    if (!TSC_FLAGS.has(name)) return true;
    // A boolean flag may take an explicit value: `--noEmit false` turns emit back on.
    if (['true', 'false'].includes(args[i + 1]?.toLowerCase())) {
      if (name === 'noemit' && args[i + 1].toLowerCase() === 'false') return true;
      i++;
    }
  }
  return false;
}

// 1219C-G grok r10 audit, node --test: an option allowlist (node takes no abbreviations). Off it: --test-reporter-destination
// (writes a file), a --test-reporter module path (loads code), --import data:/file: URLs, -r/--require/--loader, --watch,
// --test-update-snapshots (writes), --cpu-prof/--heap-prof/--prof/--redirect-warnings/--report-* (write files),
// --experimental-test-coverage and the -e/-p eval forms. A test file runs repo code: the interpreter residual.
const NODE_TEST_FLAGS = new Set(['--test', '--test-only', '--test-force-exit', '--no-warnings', '--trace-warnings',
  '--enable-source-maps', '--experimental-test-module-mocks']);
const NODE_TEST_VALUE = new Set(['--test-name-pattern', '--test-skip-pattern', '--test-concurrency', '--test-timeout', '--test-shard',
  '--test-reporter', '--import', '--experimental-test-isolation']);
const NODE_REPORTERS = new Set(['spec', 'tap', 'dot', 'junit', 'lcov']);
function nodeTestRefused(args) {
  if (!args.includes('--test')) return true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === DYNAMIC_TARGET) return true;
    if (!a.startsWith('-')) continue; // a test file or glob
    if (NODE_TEST_FLAGS.has(a)) continue;
    const eq = a.indexOf('=');
    const name = eq < 0 ? a : a.slice(0, eq);
    if (!NODE_TEST_VALUE.has(name)) return true;
    const value = eq < 0 ? args[++i] : a.slice(eq + 1);
    if (value === undefined || value === DYNAMIC_TARGET) return true;
    if (name === '--test-reporter' && !NODE_REPORTERS.has(value)) return true;
    if (name === '--import' && value.includes(':')) return true;
  }
  return false;
}
const NPM_QUIET = ['-s', '--silent', '-q', '--quiet'];

// Marks a bare-assignment refusal: sourceCommandRefusal returns it after the rest of the command, so a later statement's
// more specific refusal (a write into the git path) is the one reported.
const BARE_ASSIGN = '\u0000bare:';

// The refusal for a read-only Review command off the allowlist (or with a write/exec option), or null.
function reviewAllowRefusal(cmd, args, ws, { wrappers, assigns, segEnv }, check, at, env) {
  const listed = `not on the read-only Review allowlist (${REVIEW_COMMANDS.join(', ')}; no exec wrappers but xargs). Ask your lead if you need it.`;
  // r11: a wrapper option or value computed at run time (`xargs -n$x ...`) can carry more words or the command itself.
  if (wrappers.some(w => w.dynamic)) return 'vs review read-only: refused a command wrapper option computed at run time. Spell it out.';
  // `command -v` / `-V` only looks a name up; xargs runs the read allowlist (wrappedReadRefusal). Every other wrapper is refused.
  const lookup = wrappers.length === 1 && wrappers[0].name === 'command' && wrappers[0].flags.some(f => /^-[a-zA-Z]*[vV]/.test(f));
  if (lookup) return null;
  const wrapper = wrappers.find((w, i) => !(w.name === 'xargs' && i === 0));
  if (wrapper) return `vs review read-only: \`${wrapper.name}\` is ${listed}`;
  const bad = assigns.find(n => REVIEW_ENV_REFUSED.test(n));
  if (bad && REVIEW_ENV_CWD.test(bad)) return `vs review read-only: the ${bad}= prefix changes where cd and ~ lead, so it is refused in a read-only Review.`;
  if (bad) return `vs review read-only: the ${bad}= prefix picks or loads the code a command runs, so it is refused in a read-only Review.`;
  for (const n of assigns.filter(k => REVIEW_ENV_WRITE_DIR.test(k))) {
    const why = check(at, [typeof segEnv[n] === 'string' ? segEnv[n] : DYNAMIC_TARGET]);
    if (why) return `${why} (${n}= is where the command writes its temp, cache or log files)`;
  }
  // r11: a bare NAME=value (no command) stays set for the rest of the shell, so a later $NAME (or IFS splitting, PATH
  // lookup) is no longer what this scan read from env: refused. Keywords alone (`then`, `{`) run nothing.
  if (!ws.length) return assigns.length ? `${BARE_ASSIGN}vs review read-only: refused a bare \`${assigns[0]}=\` assignment (it changes later commands this check reads from env). Spell the value out in each command.` : null;
  const word = ws[0].text;
  if (!REVIEW_COMMANDS.includes(cmd) || (word.includes('/') && !SYSTEM_BIN.test(word))) return `vs review read-only: \`${word.slice(0, 40) || '""'}\` is ${listed}`;
  const refused = `vs review read-only: \`${cmd}\` with these options is refused in a read-only Review (it can run a program or write a file, or an option is computed at run time). Ask your lead if you need it.`;
  switch (cmd) {
    case 'grep': case 'egrep': case 'fgrep': case 'diff':
      return readOptionRefused(cmd, args, ws.slice(1))
        ? `vs review read-only: ${cmd} may not take an option that runs a program or writes a file (grep -O / --open-files-in-pager, ugrep --filter/--pager/--view/--config; diff -l / --paginate / --output) or one computed at run time; put a literal \`--\` before a computed pattern.`
        : null;
    case 'sort': case 'file':
      return readOptionRefused(cmd, args, ws.slice(1)) ? refused : null;
    case 'uniq':
      return uniqRefused(args, ws.slice(1)) ? refused : null;
    case 'test': case '[': case '[[':
      // bash evaluates an array subscript in `-v name` / `-R name`, and [[ ]] evaluates -eq/-lt/... operands as arithmetic:
      // `[[ 'a[$(cmd)]' -eq 0 ]]` and `test -v 'a[$(cmd)]'` run cmd (r10 audit, bash 5.3).
      // r11: a word computed at run time can be -v / -R too (`test $x 'a[$(cmd)]'`), so it is refused here.
      return args.some(a => a === DYNAMIC_TARGET || a === '-v' || a === '-R' || (cmd === '[[' && /^-(?:eq|ne|lt|le|gt|ge)$/.test(a))) ? refused : null;
    case 'rg': {
      const end = args.indexOf('--');
      const opts = end < 0 ? args : args.slice(0, end);
      return opts.some(a => a === DYNAMIC_TARGET || /^--(?:pre|hostname-bin|search-zip)/.test(a) || /^-[^-]*z/.test(a)) ? refused : null;
    }
    case 'for':
      // r11: a loop variable named like an env var shadows the value this scan read from env (`for HOME in --pre=x; do rg
      // $HOME; done`), and IFS / PATH change how later words split or which program runs: refused. Lowercase names run.
      return typeof args[0] !== 'string' || args[0] === DYNAMIC_TARGET || Object.hasOwn(env, args[0]) || /^[A-Z_][A-Z0-9_]*$/.test(args[0])
        ? `vs review read-only: \`for ${String(args[0]).slice(0, 40)}\` would shadow an env or shell variable this check reads; use a lowercase loop name.` : null;
    case 'printf': return args[0] === DYNAMIC_TARGET || /^-v/.test(args[0] ?? '') ? refused : null;
    case 'find': return args.includes(DYNAMIC_TARGET) ? refused : null;
    case 'node': return nodeTestRefused(args) ? refused : null;
    case 'npm': {
      // r10: every word, `--` and after included (they reach the script: run-tests.mjs passes all but --queue to node --test).
      const [sub, ...rest] = args;
      const run = ['run', 'run-script'].includes(sub);
      const script = run ? rest.shift() : sub;
      if (!['test', 't', 'tst', 'typecheck'].includes(script) || (script === 'typecheck') !== run) return refused;
      const dash = rest.indexOf('--');
      const npmOpts = dash < 0 ? rest : rest.slice(0, dash);
      const passed = dash < 0 ? [] : rest.slice(dash + 1);
      if (npmOpts.some(a => a === DYNAMIC_TARGET || (a.startsWith('-') && !NPM_QUIET.includes(a)))) return refused;
      // typecheck's tsc takes no extra word (`-- --init` writes tsconfig.json, `@file` loads options); tests take files and --queue.
      if (script === 'typecheck') return rest.some(a => !NPM_QUIET.includes(a)) ? refused : null;
      return [...npmOpts, ...passed].some(a => a === DYNAMIC_TARGET || a.startsWith('@') || (a.startsWith('-') && !NPM_QUIET.includes(a) && a !== '--queue'))
        ? refused : null;
    }
    case 'npx': return args[0] !== 'tsc' || tscRefused(args.slice(1)) ? refused : null;
    case 'tsc': return tscRefused(args) ? refused : null;
    default: return null;
  }
}

export function sourceCommandRefusal(command, { cwd = process.cwd(), env = process.env, powershell = false, depth = 0, check = checkSource } = {}) {
  // idea-2897 r11 H2: past the nesting cap (or with no text) nothing is judged, so a read-only Review refuses it.
  if (depth > 8 || typeof command !== 'string') {
    return check.dynamic ? 'vs review read-only: refused a command nested deeper than this check reads ($(...) / eval / sh -c, 8 levels). Run the inner command directly.' : null;
  }
  cwd = msysToWin(cwd);
  // Use the git guard's full shell walk for commits. It preserves dynamic
  // directories, exports and nested environments that flattening argv loses.
  if (depth === 0 && check === checkSource) {
    const v = findViolation(command, { cwd, env, powershell, commitsOnly: true });
    if (v) return gitGuardRefusalText(v);
  }
  const { tokens, heredocExpands, heredocOdd, unterminated, heredocOpen, comment } = tokenize(command, { env, powershell, redirects: true, strict: !!check.dynamic && !powershell });
  // idea-2900 r10 (read-only Review only): shell expansions this scan cannot judge run commands: an unquoted heredoc body's
  // $(...) / ${...}, a heredoc delimiter it cut short, a ${...} with an operator (`${x:-$(cmd)}`), and arithmetic (`$((x))`,
  // `((x))`, `$[x]`, `${a[x]}`), where x='a[$(cmd)]' runs cmd. Implement and Lead keep the older scan.
  const unjudged = 'vs review read-only: refused a shell expansion this check cannot judge (an unquoted heredoc with $(...) or ${...}, ${var<op>...}, $((...)), ((...)), $[...]): bash can run a command inside it. Quote the heredoc delimiter, or spell the value out.';
  if (check.dynamic && !powershell && (heredocExpands || heredocOdd)) return unjudged;
  // r11 sweep: an open quote / backtick / $( / ${ or heredoc, and a # comment inside a $(...) / eval body (readBalanced does
  // not know comments, so the body may have been cut short), mean this scan's words are not bash's.
  if (check.dynamic && !powershell && (unterminated || heredocOpen || (depth > 0 && comment))) {
    return 'vs review read-only: refused a command this check cannot parse (an unterminated quote, backtick, $(, ${ or heredoc, or a # comment inside $(...)). Close it, or run the inner command directly.';
  }
  const nested = (text, at = cwd) => sourceCommandRefusal(text, { cwd: at, env, powershell, depth: depth + 1, check });
  const stack = [];
  const subshells = [];
  let words = [];
  let redirect = false;
  let bare = null; // r11: a bare NAME=value refusal, returned when nothing more specific is found
  let prevPipeLookup = null; // idea-3011: tracks `pgrep`/`pidof`/`lsof -t`/`ps | grep` feeding a downstream `xargs kill` or `while` loop
  let prevPipePs = false; // tracks `ps` in the current pipeline so `ps | grep | xargs kill` is caught
  const loopLookups = []; // stack of active `for`/`while` loops fed by a process lookup
  for (const token of [...tokens, { type: 'op' }]) {
    if (check.dynamic && !['word', 'output', 'op'].includes(token.type)) return 'vs review read-only: refused a shell form this check cannot parse.';
    // idea-2900: a read-only Review skips `2>&1` / `>&-` (a descriptor, not a file); other policies judge it as before.
    if (token.type === 'output') { redirect = check.dynamic && token.dup ? 'dup' : true; continue; }
    if (check.dynamic && !powershell && (token.arith || token.paramOp)) return unjudged;
    if (token.type === 'word') {
      for (const sub of token.subs) {
        const why = nested(sub);
        if (why) return why;
      }
      if (redirect === 'dup' && !token.dynamic && /^(?:\d+-?|-)$/.test(token.text)) redirect = false;
      else if (redirect) {
        const why = check(cwd, [check.dynamic && token.dynamic ? DYNAMIC_TARGET : token.text]);
        if (why) return why;
        redirect = false;
      } else if (!(check.dynamic && !token.quoted && !token.dynamic && token.text === '')) words.push(token);
      // r11: bash drops an unquoted word that expands to nothing (`git $EMPTY commit` runs `git commit`); so does a Review.
      continue;
    }
    if (token.op === '(') subshells.push(cwd);
    const rawWords = words;
    const leadWord = !rawWords[0]?.quoted ? rawWords[0]?.text : null;
    if (leadWord === 'for') {
      let hit = null;
      for (const w of rawWords) {
        for (const sub of w.subs ?? []) {
          hit = containsProcessLookup(sub, env, powershell);
          if (hit) break;
        }
        if (hit) break;
      }
      loopLookups.push(hit);
    } else if (leadWord === 'while' || leadWord === 'until') {
      loopLookups.push(prevPipeLookup);
    }
    const unwrapped = unwrapCommand(words, cwd, { env, powershell });
    const { ws, appended, replace, segDir, segEnv } = unwrapped;
    const at = typeof segDir === 'string' ? segDir : cwd;
    // A policy with `dynamic` (reviewToolRefusal) sees a word computed at run time (`"$(command -v git)"`, `"$shim"`) as
    // DYNAMIC_TARGET, so it can refuse a write it cannot judge. r11 H1: git's words too (a dynamic git word is refused).
    const args = ws.map(w => (check.dynamic && w.dynamic ? DYNAMIC_TARGET : w.text));
    words = [];
    redirect = false;
    const cmd = path.basename(args.shift() ?? '').toLowerCase().replace(/\.exe$/, '');
    // 1219C-G grok r5 H1: a command word computed at run time (`$(echo chmod) 755 <shim>`, backticks, an unset `$x`) cannot
    // be judged, so a read-only Review refuses it, and an eval / sh -c script built at run time too.
    if (check.dynamic && (ws[0]?.dynamic || (cmd === 'eval' && args.includes(DYNAMIC_TARGET))
      || (SHELLS.includes(cmd) && shellScript(ws)?.dynamic))) {
      return 'vs review read-only: refused a command whose name or script is computed at run time ($(...), `...`, an unset $var). Spell the command out.';
    }
    if (check.dynamic && appended) {
      const why = wrappedReadRefusal(ws[0]?.text ?? '', replace, args, true, ws.slice(1));
      if (why) return why;
    }
    if (check.dynamic && ['cd', 'pushd', 'popd', 'set-location', 'chdir'].includes(cmd)) cwd = reviewCwd(cmd, args, cwd, stack, env);
    else if (['cd', 'pushd', 'set-location', 'chdir'].includes(cmd)) {
      if (cmd === 'pushd') stack.push(cwd);
      cwd = path.resolve(cwd, msysToWin(args.at(-1) || env.HOME || cwd));
    } else if (cmd === 'popd') cwd = stack.pop() ?? cwd;
    else if (cmd === 'eval' || SHELLS.includes(cmd)) {
      const script = cmd === 'eval' ? args.slice(args[0] === '--' ? 1 : 0).join(' ') : shellScript(ws)?.text;
      const why = script && nested(script, at);
      if (why) return why;
    } else if (/^(node|python(?:\d+(?:\.\d+)?)?)$/.test(cmd)) {
      const i = args.findIndex(a => ['-c', '-e', '--eval'].includes(a));
      const why = check(at, scriptTargets(i < 0 ? command : args[i + 1] ?? ''));
      if (why) return why;
    } else if (cmd === 'git' && (check === checkSource || check.gitWrite)) {
      // idea-2913: a read-only worker's ambient GIT_CONFIG_* is unset by the shim's plan; only its own prefixes are judged.
      const gitEnv = check.gitWrite ? withoutEnvGitConfig(env) : { ...env };
      for (const key of ['GIT_WORK_TREE', 'GIT_DIR']) {
        if (typeof segEnv[key] === 'string') gitEnv[key] = segEnv[key];
        else delete gitEnv[key];
      }
      // 1219C-G grok r2: a read-only worker's `GIT_CONFIG_COUNT=1 git status` prefix is refused here, before it runs: every GIT_*
      // prefix reaches readOnlyGitWrite's env policy, a dynamic value as '<dynamic>'. This layer is the only one that refuses an
      // env-config prefix: the shim cannot tell a prefix from ambient env, so its plan (idea-2913, readOnlyGitPlan) unsets every
      // GIT_CONFIG_COUNT/KEY_<n>/VALUE_<n>/PARAMETERS it sees and judges the rest (GIT_CONFIG_GLOBAL, GIT_EXEC_PATH, ...).
      if (check.gitWrite) {
        for (const [key, value] of Object.entries(segEnv)) {
          if (key.toUpperCase().startsWith('GIT_') && !['GIT_WORK_TREE', 'GIT_DIR'].includes(key)) gitEnv[key] = typeof value === 'string' ? value : '<dynamic>';
        }
      }
      const why = check === checkSource ? gitRefusal(args, at, gitEnv) : sourceArgvRefusal(cmd, args, { cwd: at, env: gitEnv, check, words: ws.slice(1) });
      if (why) return why;
    } else {
      // 1219C-G grok r5 H2: xargs appends stdin words (`echo <shim> | xargs rm -f`). A read-only Review runs only the read
      // allowlist under xargs (above); other policies judge the literal operands only, as before.
      const argv = check.dynamic && appended ? [...args, DYNAMIC_TARGET] : args;
      const why = cmd === 'apply_patch' ? check(at, patchPaths(command)) : sourceArgvRefusal(cmd, argv, { cwd: at, env, check, words: ws.slice(1) });
      if (why) return why;
    }
    // idea-3011: refuse `kill $(pgrep/pidof/lsof -t/ps|grep ...)`, `... | xargs kill`, `fuser -k`, and `for`/`while` lookup loops for workers.
    if (check.worker) {
      if (isFuserKill(cmd, args)) return workerKillRefusalText('fuser -k');
      if (cmd === 'kill') {
        if (prevPipeLookup && appended) return workerKillRefusalText(`${prevPipeLookup} | xargs kill`);
        const activeLoop = loopLookups.findLast(Boolean);
        if (activeLoop) return workerKillRefusalText(`${activeLoop} loop -> kill`);
        for (const w of ws.slice(1)) {
          for (const sub of w.subs ?? []) {
            const hit = containsProcessLookup(sub, env, powershell);
            if (hit) return workerKillRefusalText(`kill $(${hit} ...)`);
          }
        }
      }
    }
    // idea-2900: past the write checks (their messages are more specific), a read-only Review runs only REVIEW_COMMANDS.
    if (check.dynamic) {
      const why = reviewAllowRefusal(cmd, args, ws, unwrapped, check, at, env);
      if (why?.startsWith(BARE_ASSIGN)) bare ??= why.slice(BARE_ASSIGN.length);
      else if (why) return why;
    }
    if (rawWords.some(w => !w.quoted && w.text === 'done') && loopLookups.length) loopLookups.pop();
    const stageLookup = (cmd === 'pgrep' || cmd === 'pidof')
      ? cmd
      : isLsofTerse(cmd, args)
        ? 'lsof -t'
        : (prevPipePs && PS_FILTER_CMDS.has(cmd))
          ? `ps | ${cmd}`
          : null;
    prevPipeLookup = token.op === '|' ? (prevPipeLookup || stageLookup) : null;
    prevPipePs = token.op === '|' ? (prevPipePs || cmd === 'ps') : false;
    if (token.op === ')') cwd = subshells.pop() ?? cwd;
  }
  return bare;
}

// Normalize native edit tools and ACP permission requests for both policies.
// The shell command of an execute/Bash tool call in every shape the ACP tool-call log reads (runner/adapters/acp.mjs
// tool_call: command, CommandLine, cmd, a bare string rawInput); an argv array is shell-quoted. null when none is readable.
export function toolCommandText(tool) {
  const input = tool?.tool_input ?? tool?.args ?? tool?.rawInput;
  if (typeof input === 'string') return input.trim() ? input : null;
  const raw = input?.command ?? input?.CommandLine ?? input?.Command ?? input?.cmd;
  if (Array.isArray(raw) && raw.length && raw.every((w) => typeof w === 'string')) {
    return raw.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(' ');
  }
  return typeof raw === 'string' && raw.trim() ? raw : null;
}

const MCP_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const MCP_CALL_TOOL_KEYS = new Set(['ServerName', 'ToolName', 'Arguments']);
const MCP_INPUT_SLOTS = ['tool_input', 'args', 'rawInput'];
const MCP_COMMAND_KEYS = new Set(['command', 'cmd', 'commandline', 'script', 'shell']);
const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

// Exact agy ACP MCP call shape (captured in idea-4003): kind 'execute', name 'call_mcp_tool', and deeply equal structured
// ServerName='vibesquad' + plain ToolName across every present input slot, with no command field. Never inspects title.
export function isVibesquadMcpToolCall(tool) {
  if (!isPlainObj(tool)) return false;
  if (tool.kind !== 'execute') return false;
  if (tool.name !== 'call_mcp_tool') return false;
  if (Object.hasOwn(tool, 'tool_name') && tool.tool_name !== undefined && tool.tool_name !== 'call_mcp_tool') return false;
  if (Object.keys(tool).some((k) => MCP_COMMAND_KEYS.has(k.toLowerCase()))) return false;
  if (toolCommandText(tool) !== null) return false;
  const slots = MCP_INPUT_SLOTS.filter((k) => Object.hasOwn(tool, k) && tool[k] !== undefined).map((k) => tool[k]);
  if (!slots.length) return false;
  const first = slots[0];
  if (!isPlainObj(first) || Object.keys(first).some((k) => !MCP_CALL_TOOL_KEYS.has(k))) return false;
  if (!Object.hasOwn(first, 'ServerName') || first.ServerName !== 'vibesquad') return false;
  if (!Object.hasOwn(first, 'ToolName') || typeof first.ToolName !== 'string' || !MCP_TOOL_NAME_RE.test(first.ToolName)) return false;
  if (Object.hasOwn(first, 'Arguments') && first.Arguments !== undefined && !isPlainObj(first.Arguments)) return false;
  return slots.slice(1).every((s) => {
    if (!isPlainObj(s)) return false;
    try { return isDeepStrictEqual(first, s); } catch { return false; }
  });
}

const AGY_PERMISSION_KINDS = new Set(['allow_once', 'allow_always', 'reject_once', 'reject_always']);

// Exact agy ACP session/request_permission frame for a VibeSquad MCP call (idea-4003 r9):
// every frame-level check lives here so acp.mjs only combines session checks, this predicate, and live currentMeta.
// Fields the captured frame does not have are ignored on purpose.
export function isAgyVibesquadPermission(m) {
  try {
    if (!isPlainObj(m) || m.jsonrpc !== '2.0' || m.method !== 'session/request_permission') return false;
    if (!((typeof m.id === 'string' && m.id.length > 0) || (typeof m.id === 'number' && Number.isFinite(m.id)))) return false;
    const params = m.params;
    if (!isPlainObj(params) || typeof params.sessionId !== 'string' || !params.sessionId.trim()) return false;
    const toolCall = params.toolCall;
    if (!isPlainObj(toolCall) || toolCall.sessionUpdate !== 'tool_call' || toolCall.status !== 'pending') return false;
    if (typeof toolCall.toolCallId !== 'string' || !toolCall.toolCallId.trim()) return false;
    if (Object.hasOwn(toolCall, 'title') && toolCall.title !== undefined && typeof toolCall.title !== 'string') return false;
    const options = params.options;
    if (!Array.isArray(options) || options.length === 0) return false;
    const seen = new Set();
    let allowOnce = 0;
    for (const o of options) {
      if (!isPlainObj(o)) return false;
      if (typeof o.optionId !== 'string' || !o.optionId.trim()) return false;
      if (Object.hasOwn(o, 'name') && o.name !== undefined && typeof o.name !== 'string') return false;
      if (seen.has(o.optionId)) return false;
      seen.add(o.optionId);
      if (!AGY_PERMISSION_KINDS.has(o.kind)) return false;
      if (o.kind === 'allow_once') allowOnce++;
    }
    if (allowOnce !== 1) return false;
    return isVibesquadMcpToolCall(toolCall);
  } catch {
    return false;
  }
}

export const MOVE_SOURCE_FIELDS = Object.freeze([
  'source', 'from', 'old_path', 'oldPath', 'src', 'source_path', 'sourcePath',
]);
export const MOVE_DEST_FIELDS = Object.freeze([
  'destination', 'dest', 'to', 'new_path', 'newPath', 'dst', 'target', 'destination_path', 'destinationPath', 'dest_path', 'destPath', 'target_path', 'targetPath',
]);
export const MOVE_PATH_FIELDS = Object.freeze([...MOVE_SOURCE_FIELDS, ...MOVE_DEST_FIELDS]);

export function toolPaths(tool) {
  const input = tool?.tool_input ?? tool?.args ?? tool?.rawInput ?? {};
  return [input.file_path, input.notebook_path, input.path, input.Path, input.filePath, input.TargetFile,
    input.target_file, input.targetFile, input.filename, input.fileName,
    ...patchPaths(typeof input === 'string' ? input : input.patch ?? input.input ?? input.command),
    ...(Array.isArray(tool?.locations) ? tool.locations.map(l => l?.path) : []),
    ...(Array.isArray(tool?.content) ? tool.content.filter(c => c?.type === 'diff').map(c => c.path) : [])];
}

export function sourceToolRefusal(tool, cwd = process.cwd(), env = process.env, check = checkSource) {
  const name = tool?.tool_name ?? tool?.name ?? tool?.kind;
  if (name === 'Bash' || name === 'PowerShell' || name === 'execute') {
    return sourceCommandRefusal(toolCommandText(tool), { cwd, env, powershell: name === 'PowerShell', check });
  }
  if (!/^(write|edit|multiedit|notebookedit|apply_patch|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|delete|move)$/i.test(name)) return null;
  return check(cwd, toolPaths(tool));
}

// An explicit Grok Lead uses the ACP kind for both validation and R17 enforcement. A tool's programmatic name cannot
// bypass the destination checks, and an unknown or omitted kind fails closed even when its input carries a path.
export function grokLeadToolRefusal(tool, cwd = process.cwd(), env = process.env, check = checkSource) {
  if (!tool || typeof tool !== 'object' || !Object.hasOwn(tool, 'kind') || tool.kind === undefined) {
    return 'Grok Lead refused an unknown or missing tool kind';
  }
  const kind = reviewToolKind(tool);
  if (['read', 'search', 'think', 'fetch'].includes(kind)) return null;
  if (kind === 'execute') {
    const command = toolCommandText(tool);
    if (!command) return 'Grok Lead refused an execute request with no readable command';
    return sourceCommandRefusal(command, { cwd, env, powershell: String(tool.kind).trim().toLowerCase() === 'powershell', check });
  }
  if (kind === 'move') {
    const input = tool?.tool_input ?? tool?.args ?? tool?.rawInput ?? {};
    const paths = [...new Set([...toolPaths(tool), ...MOVE_PATH_FIELDS.map(field => input?.[field])]
      .filter(p => typeof p === 'string' && p.trim().length > 0))];
    if (paths.length < 2) return 'Grok Lead refused a move request with no usable destination path (both endpoints required)';
    return check(cwd, paths);
  }
  if (['edit', 'write', 'delete'].includes(kind)) {
    const paths = toolPaths(tool);
    if (!paths.some(p => typeof p === 'string' && p.trim())) return 'Grok Lead refused a write request with no usable destination path';
    return check(cwd, paths);
  }
  return 'Grok Lead refused an unknown or missing tool kind';
}

/** idea-2832: a Review / UX Review worker (any family) or a read-only worker (Grok Review/Pre-check): VS_GIT_READ_ONLY=1
 * (set by the ACP adapter for `readOnlyWorker` providers), or a review `VS_PROFILE` with `VS_ROLE=worker` (set by
 * `runner.mjs` `agentEnv`). Hook and `$SHELL` gate processes inherit that env. */
export function isReviewWorkerEnv(env = process.env) {
  if (String(env?.VS_GIT_READ_ONLY ?? '') === '1') return true;
  return isReviewProfile(env?.VS_PROFILE) && String(env?.VS_ROLE ?? '').trim().toLowerCase() === 'worker';
}

/** Review and UX Review profile names ('Review', 'Review - Gemini', 'UX Review', 'UX Reviewer - Opus', 'Reviewer', ...). */
export function isReviewProfile(profile) {
  const norm = String(profile ?? '').normalize('NFKC').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  return /^(?:ux ?)?review(?:er)?(?:\s|$)/.test(norm);
}

export function workerToolRefusal(tool, cwd = process.cwd(), env = process.env) {
  return sourceToolRefusal(tool, cwd, env, recordChecker(env));
}

export const EDIT_TOOL_NAMES = Object.freeze([
  'edit', 'write', 'multiedit', 'notebookedit', 'apply_patch', 'write_file', 'edit_file', 'write_to_file',
  'replace_file_content', 'multi_replace_file_content', 'search_replace', 'str_replace', 'create_file',
]);
export const DELETE_TOOL_NAMES = Object.freeze(['delete', 'delete_file', 'remove_file']);
export const MOVE_TOOL_NAMES = Object.freeze(['move']);
export const WRITE_TOOL_NAMES = Object.freeze([...EDIT_TOOL_NAMES, ...DELETE_TOOL_NAMES, ...MOVE_TOOL_NAMES]);
const WRITE_TOOL_SET = new Set(WRITE_TOOL_NAMES);

/** True when `name` is a recognized write, edit, delete, or move tool name/alias (case-insensitive). */
export function isWriteToolName(name) {
  return typeof name === 'string' && WRITE_TOOL_SET.has(name.trim().toLowerCase());
}

const READ_ONLY_GATE_ENV = /VS_GIT_(READ_ONLY|GUARD_NODE)/i;

// Tool names (Claude, Codex, agy, Grok/opencode ACP titles) -> the ACP kind the Review policy judges them as.
const TOOL_KIND = new Map([
  ...['execute', 'bash', 'powershell', 'run_command', 'shell', 'shell_exec', 'run_terminal_command', 'exec_command', 'local_shell'].map(n => [n, 'execute']),
  ...EDIT_TOOL_NAMES.map(n => [n, 'edit']),
  ...DELETE_TOOL_NAMES.map(n => [n, 'delete']),
  ...MOVE_TOOL_NAMES.map(n => [n, 'move']),
  ...['read', 'read_file', 'view_file', 'notebookread', 'cat'].map(n => [n, 'read']),
  ...['search', 'grep', 'glob', 'grep_search', 'find_by_name', 'list_dir', 'ls', 'codebase_search'].map(n => [n, 'search']),
  ...['fetch', 'webfetch', 'read_url_content', 'web_fetch', 'websearch', 'web_search', 'search_web'].map(n => [n, 'fetch']),
]);
const READ_METHODS = new Set(['GET', 'HEAD']);
const FETCH_ALLOWED_KEYS = new Set(['url', 'method', 'format', 'timeout', 'prompt']);
const COMMAND_INPUT_KEYS = ['command', 'cmd', 'CommandLine', 'Command'];

/** The kind a tool request is judged as: an explicit ACP kind is authoritative (an unknown, null, or empty kind fails closed
 * and cannot be reclassified by tool_name/name/title); only when kind is omitted (undefined / key absent) do we fall back
 * to command-bearing input (-> 'execute') and then tool_name/name/title (idea-2832 H4/M1/M2). */
export function reviewToolKind(tool) {
  if (!tool || typeof tool !== 'object') return undefined;
  if (Object.hasOwn(tool, 'kind') && tool.kind !== undefined) {
    const declared = typeof tool.kind === 'string' ? tool.kind.trim().toLowerCase() : '';
    return TOOL_KIND.has(declared) ? TOOL_KIND.get(declared) : (declared || 'other');
  }
  const input = tool.tool_input ?? tool.args ?? tool.rawInput;
  if (input && typeof input === 'object' && !Array.isArray(input)
    && COMMAND_INPUT_KEYS.some((key) => Object.hasOwn(input, key) && input[key] !== undefined)) {
    return 'execute';
  }
  for (const n of [tool.tool_name, tool.name, tool.title]) {
    const k = typeof n === 'string' ? TOOL_KIND.get(n.trim().toLowerCase()) : undefined;
    if (k) return k;
  }
  return undefined;
}

/** Hardened ACP fetch validation for Review workers: requires an object input with only allowlisted scalar top-level keys
 * (`url`, `method`, `format`, `timeout`, `prompt`), no duplicate keys or nested objects/arrays, an optional GET/HEAD method
 * (omitted defaults to GET), and an explicit HTTP(S) URL with a hostname and no embedded credentials. */
export function reviewFetchRefusal(tool) {
  const input = tool?.tool_input ?? tool?.args ?? tool?.rawInput;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return 'vs review read-only: refused a fetch request with missing or unrecognized input.';
  }
  const seen = new Set();
  let rawUrl;
  let rawMethod;
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const norm = key.toLowerCase();
    if (!FETCH_ALLOWED_KEYS.has(norm)) {
      return `vs review read-only: refused a fetch request with disallowed field \`${key.slice(0, 40)}\` (allowed: ${[...FETCH_ALLOWED_KEYS].join(', ')}).`;
    }
    if (seen.has(norm)) {
      return `vs review read-only: refused a fetch request with duplicate \`${norm}\` field.`;
    }
    seen.add(norm);
    if (value === null || typeof value === 'object') {
      return `vs review read-only: refused a fetch request with non-scalar value in \`${key.slice(0, 40)}\`.`;
    }
    if (norm === 'url') rawUrl = value;
    if (norm === 'method') rawMethod = value;
  }
  let method = 'GET';
  if (rawMethod !== undefined) {
    if (typeof rawMethod !== 'string' || !rawMethod.trim()) {
      return 'vs review read-only: refused a fetch request with an invalid HTTP method (must be GET or HEAD).';
    }
    method = rawMethod.trim().toUpperCase();
  }
  if (!READ_METHODS.has(method)) {
    return `vs review read-only: refused a ${method} fetch (a network post). Reviewers may fetch (GET/HEAD) but never send; put it in your report.`;
  }
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return 'vs review read-only: refused a fetch request with no explicit HTTP(S) URL.';
  }
  const trimmedUrl = rawUrl.trim();
  let parsed;
  try { parsed = new URL(trimmedUrl); } catch { parsed = null; }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return `vs review read-only: refused a fetch request with an invalid or non-HTTP(S) URL (\`${trimmedUrl.slice(0, 80)}\`).`;
  }
  if (parsed.username || parsed.password) {
    return 'vs review read-only: refused a fetch request with embedded URL credentials.';
  }
  return null;
}

/** ACP tool kinds a readOnlyWorker may be granted (1219C-G review M1; idea-2832 slice 2 adds validated fetch). Any other kind, or none, is denied. */
export const REVIEW_TOOL_KINDS = Object.freeze(['read', 'search', 'execute', 'fetch']);

// idea-2839: the ACP permission answer for a readOnlyWorker run (Grok Review/Pre-check in default mode). Fails closed: only
// the REVIEW_TOOL_KINDS are granted (a missing tool call or an unknown kind is denied). Shell reads and tests run; file edit
// tools, shell writes into any git checkout (redirects, rm, mv, sed -i ...) and any git off the read-only allowlist are
// denied, on top of the worker record guard. Writes outside a checkout (test temp under ~/.cache, /dev/null) stay allowed.
// Only what reaches session/request_permission is judged: the read-only git shim (applyReadOnlyGitShim) covers git run without asking.
// `protect` (tests): readOnlyProtectedPaths options ({ execPath, shimDir }); the adapter uses the loaded runner's own.
export function reviewToolRefusal(tool, cwd = process.cwd(), env = process.env, protect = {}) {
  const kind = reviewToolKind(tool);
  if (!REVIEW_TOOL_KINDS.includes(kind)) {
    return `vs review read-only: refused a \`${typeof kind === 'string' && kind ? kind.slice(0, 40) : 'missing'}\` tool request. Review and Pre-check workers may only read, search, fetch (GET/HEAD) and run commands.`;
  }
  if (kind === 'fetch') return reviewFetchRefusal(tool);
  if (kind === 'execute' && !toolCommandText(tool)) {
    return 'vs review read-only: refused a shell request with no readable command.';
  }
  // 1219C-G grok r3 H1 (belt and braces: the generated read-only git shim sets both itself): a command that names the
  // read-only flag or the check's node (`env -u VS_GIT_READ_ONLY`, `VS_GIT_READ_ONLY=0`, `VS_GIT_GUARD_NODE=x`) is refused.
  if (kind === 'execute' && READ_ONLY_GATE_ENV.test(toolCommandText(tool))) {
    return 'vs review read-only: refused a command that changes the read-only git gate env (VS_GIT_READ_ONLY, VS_GIT_GUARD_NODE).';
  }
  // Judge it as the kind it declares: a tool_name/name beside the kind cannot steer it off the execute check.
  tool = { ...tool, tool_name: kind };
  const records = workerToolRefusal(tool, cwd, env);
  if (records) return records;
  const title = typeof tool.title === 'string' ? tool.title : '';
  if (isWriteToolName(title)) {
    return 'vs review read-only: Review and Pre-check workers cannot edit files. Put the finding in your report instead.';
  }
  const inRecords = recordChecker(env);
  // 1219C-G grok r4 H1: the read-only git path (shims, runner code, the check's node, PATH gits) is refused outside a
  // checkout too, so `printf ... > "$(command -v git)"` cannot swap in an unguarded git.
  let guarded;
  const inGitPath = (at, targets) => {
    guarded ??= readOnlyProtectedPaths(env, protect);
    for (const target of targets) {
      if (typeof target !== 'string' || !target) continue;
      const name = msysToWin(target);
      const raw = path.isAbsolute(name) ? name : msysToWin(at) + path.sep + name;
      if ([path.resolve(raw), physical(raw)].some(dest => guarded.some(p => under(p, dest)))) {
        return 'vs review read-only: Review and Pre-check workers cannot write, link or chmod the read-only git path (git shims, runner code, node, PATH git).';
      }
    }
    return null;
  };
  // idea-2897 r12 (the class behind r12 H1/H2: cd -, pushd swaps, CDPATH, eval 'cd ..' or a persistent shell all left the
  // tracked cwd wrong): a write target is allowed only as a literal absolute path that is one of REVIEW_WRITE_DEVICES, or
  // that sits (as typed and as resolved through symlinks) under the test temp root ($HOME/.cache/vs-test-tmp) or the
  // managed scratch root, outside any checkout. A relative target is refused whatever the cwd, so no cwd tracking matters.
  const home = env.HOME || env.USERPROFILE || homedir();
  let roots;
  const allowed = (target) => {
    const name = msysToWin(target);
    if (REVIEW_WRITE_DEVICES.includes(name)) return true;
    if (!path.isAbsolute(name)) return false;
    roots ??= [testTempRoot(home), resolveManagedScratchRoot(env, home)].flatMap(r => [r, physical(r)]);
    const dest = path.resolve(name);
    const real = physical(dest);
    return [dest, real].every(d => roots.some(r => under(r, d))) && repoKind(real).kind === 'none';
  };
  const check = (at, targets) => (targets.some(t => typeof t === 'string' && (t.includes(DYNAMIC_TARGET) || String(at).includes(DYNAMIC_TARGET)))
    ? 'vs review read-only: refused a write whose target is computed at run time ($(...), `...`, an unset $var), or made after a cd this check cannot follow (cd -, a bare cd, pushd or popd, +N/-N, CDPATH). Use a literal absolute path.'
    : null) ?? inRecords(at, targets) ?? inGitPath(at, targets) ?? (() => {
    const bad = targets.find(t => typeof t === 'string' && t && !allowed(t));
    return bad === undefined ? null : `vs review read-only: Review and Pre-check workers cannot write inside a checkout, and write only to a literal absolute path: ${REVIEW_WRITE_DEVICES.join(', ')}, or under ~/.cache/vs-test-tmp/ or the managed scratch root (refused \`${bad.slice(0, 80)}\`). Put the finding in your report instead.`;
  })();
  check.gitWrite = true;
  check.sources = check;
  check.dynamic = true;
  return sourceToolRefusal(tool, cwd, env, check);
}
