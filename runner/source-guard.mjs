// B1 / R17. Check the destination's checkout, including a missing file below a symlink.
// Like R19 this judges visible paths, not arbitrary program effects. Unknown paths pass.
// Hook entry points fail open on a broken checker. The PATH shim fails closed.
import { lstatSync, readlinkSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { PROVIDERS } from '../server/provider-registry.mjs';
import { classifyGit, findViolation, GIT_SHIM_DIR, READ_ONLY_SHIM_ROOT, gitAliasLookup, gitGuardRefusalText, isScratchRepo, mainCommitViolation, msysToWin, readOnlyGitRefusalText, readOnlyGitWrite, repoKind, scanArgs, shellScript, tokenize, unwrapCommand } from './git-guard.mjs';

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
  return Array.from(String(text ?? '').matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm), m => m[1].trim());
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

function gitRefusal(args, cwd, env, fromPath = false) {
  const { g, label, unsafeAlias } = classifyGit(args.map(text => ({ text })), cwd,
    { workTree: env.GIT_WORK_TREE, gitDir: env.GIT_DIR },
    { lookup: (globals, sub) => gitAliasLookup(globals, sub, { cwd, env }) });
  if (fromPath) {
    const v = mainCommitViolation(label, g);
    if (v) return v.root && isScratchRepo(v.root, env) ? null : gitGuardRefusalText(v);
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

// Worker writes are checked against authoritative state, even in a linked
// worktree. Match both the requested name and the destination of symlinks.
export function workerRecords(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const vs = env.VIBESQUAD_HOME || path.join(home, '.vibesquad');
  const files = [env.VIBESQUAD_PROFILES_PATH, env.VIBESQUAD_CAPPED_PROVIDERS_PATH,
    path.join(vs, 'profiles.json'), path.join(vs, 'stakes-ladder.json'), path.join(vs, 'capped-providers.json')];
  // Grok auto-runs reads without permission prompts. E5 must verify credential read protection before any row goes active.
  for (const { setup, credentialStore } of Object.values(PROVIDERS)) {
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

function recordChecker(env) {
  let protectedPaths;
  return (cwd, targets) => {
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
}

export function sourceArgvRefusal(cmd, args, { cwd = process.cwd(), env = process.env, check = checkSource } = {}) {
  const operands = args.filter(a => !a.startsWith('-'));
  switch (cmd) {
    case 'git': {
      if (check === checkSource) return gitRefusal(args, msysToWin(cwd), env, true);
      if (check.gitWrite) {
        const label = readOnlyGitWrite(args, { cwd, env });
        if (label) return readOnlyGitRefusalText(label);
      }
      // R17 guards checkouts. Explicit file targets can point outside one.
      const { g } = classifyGit(args.map(text => ({ text })), cwd, {});
      const targets = [];
      for (const [i, arg] of g.args.entries()) {
        if (arg === '--') break;
        if (arg === '--output' || (g.sub === 'config' && ['-f', '--file'].includes(arg))) targets.push(g.args[i + 1]);
        if (arg.startsWith('--output=') || (g.sub === 'config' && arg.startsWith('--file='))) targets.push(arg.slice(arg.indexOf('=') + 1));
      }
      return check(typeof g.dir === 'string' ? g.dir : cwd, targets);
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
        const end = args.findIndex((a, j) => j > i && (a === ';' || a === '+'));
        const word = args[i + 1] ?? '';
        // 1219C-G grok r6 H1: only a read command may run on the matches (a `{}` in the command word is computed too).
        const sub = args.slice(i + 2, end < 0 ? undefined : end).map(a => (a.includes('{}') ? DYNAMIC_TARGET : a));
        const refused = wrappedReadRefusal(word, ['{}'], args.slice(i + 2, end < 0 ? undefined : end));
        if (refused) return refused;
        const name = path.basename(word).toLowerCase().replace(/\.exe$/, '');
        const why = sourceArgvRefusal(name, [...sub, DYNAMIC_TARGET], { cwd, env, check });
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
 * `parallel` is not unwrapped (a documented residual, docs/lanes/model-agnostic-ops/SPEC.md).
 */
export const WRAPPED_READ_COMMANDS = Object.freeze(['', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'ls', 'stat', 'diff', 'cmp',
  'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'basename', 'dirname', 'realpath', 'readlink', 'echo', 'true', 'false']);

const GREPS = ['grep', 'egrep', 'fgrep'];

// The refusal for a command xargs or find -exec would run, or null when it is a read. A path must be a system bin dir
// (a same-named script elsewhere could do anything), and a word holding a replace string is computed at run time.
// `args` are the literal words after the command word; `stdin` = xargs (it appends stdin words, or substitutes them).
function wrappedReadRefusal(word, replace = [], args = [], stdin = false) {
  const name = path.basename(word).toLowerCase().replace(/\.exe$/, '');
  const ok = WRAPPED_READ_COMMANDS.includes(name) && !replace.some(r => !r || word.includes(r))
    && (!word.includes('/') || /^\/(?:usr\/(?:local\/)?)?bin\/[^/]+$/.test(word));
  if (!ok) return `vs review read-only: xargs and find -exec may only run read commands (${WRAPPED_READ_COMMANDS.filter(Boolean).join(', ')}); refused \`${word.slice(0, 40)}\`. Run it on literal paths instead.`;
  if (!GREPS.includes(name)) return null;
  const end = args.indexOf('--');
  const opts = end < 0 ? args : args.slice(0, end);
  if (opts.some(a => a === DYNAMIC_TARGET || /^-[^-]*O/.test(a) || a.startsWith('--op') || (stdin && replace.some(r => r && a.includes(r))))
    || (stdin && end < 0)) {
    return 'vs review read-only: grep under xargs or find -exec may not take -O / --open-files-in-pager or an option computed at run time; under xargs put a literal `--` before the stdin words (`xargs grep -n pat --`).';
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
export const REVIEW_COMMANDS = Object.freeze([...WRAPPED_READ_COMMANDS.filter(Boolean), 'cd', 'pushd', 'popd', 'pwd', 'printf', 'test', '[', '[[',
  'which', 'type', 'for', 'git', 'find', 'rg', 'node', 'npm', 'npx', 'tsc']);

// NAME=value prefixes that load code into any command (LD_PRELOAD, BASH_ENV) or a runner's config (rg, npm, node).
const REVIEW_ENV_REFUSED = /^(?:LD_\w*|DYLD_\w*|BASH_ENV|ENV|RIPGREP_CONFIG_PATH|NODE_OPTIONS|npm_config_\w*)$/i;
const SYSTEM_BIN = /^\/(?:usr\/(?:local\/)?)?bin\/[^/]+$/;
const TSC_REFUSED = new Set(['b', 'build', 'w', 'watch', 'incremental', 'tsbuildinfofile', 'generatetrace', 'generatecpuprofile']);

// grep's -O / --open-files-in-pager runs a pager; a computed option word could be it.
function grepOptionRefused(opts) {
  return opts.some(a => a === DYNAMIC_TARGET || /^-[^-]*O/.test(a) || a.startsWith('--op'));
}

function tscRefused(args) {
  const i = args.findIndex(a => a.toLowerCase() === '--noemit');
  return i < 0 || args[i + 1] === 'false' || args.some(a => a === DYNAMIC_TARGET || a.toLowerCase().startsWith('--noemit=')
    || (a.startsWith('-') && TSC_REFUSED.has(a.replace(/^--?/, '').split('=')[0].toLowerCase())));
}

// The refusal for a read-only Review command off the allowlist (or with a write/exec option), or null.
function reviewAllowRefusal(cmd, args, ws, { wrappers, assigns }) {
  const listed = `not on the read-only Review allowlist (${REVIEW_COMMANDS.join(', ')}; no exec wrappers but xargs). Ask your lead if you need it.`;
  const bad = assigns.find(n => REVIEW_ENV_REFUSED.test(n));
  if (bad) return `vs review read-only: the ${bad}= prefix loads code into the command, so it is refused in a read-only Review.`;
  // `command -v` / `-V` only looks a name up; xargs runs the read allowlist (wrappedReadRefusal). Every other wrapper is refused.
  const lookup = wrappers.length === 1 && wrappers[0].name === 'command' && wrappers[0].flags.some(f => /^-[a-zA-Z]*[vV]/.test(f));
  if (lookup) return null;
  const wrapper = wrappers.find((w, i) => !(w.name === 'xargs' && i === 0));
  if (wrapper) return `vs review read-only: \`${wrapper.name}\` is ${listed}`;
  if (!ws.length) return null;
  const word = ws[0].text;
  if (!REVIEW_COMMANDS.includes(cmd) || (word.includes('/') && !SYSTEM_BIN.test(word))) return `vs review read-only: \`${word.slice(0, 40) || '""'}\` is ${listed}`;
  const end = args.indexOf('--');
  const opts = end < 0 ? args : args.slice(0, end);
  const refused = `vs review read-only: \`${cmd}\` with these options is refused in a read-only Review (it can run a program or write a file, or an option is computed at run time). Ask your lead if you need it.`;
  switch (cmd) {
    case 'grep': case 'egrep': case 'fgrep':
      return grepOptionRefused(opts)
        ? 'vs review read-only: grep may not take -O / --open-files-in-pager (it runs a pager) or an option computed at run time; put a literal `--` before a computed pattern.'
        : null;
    case 'rg':
      return opts.some(a => a === DYNAMIC_TARGET || /^--(?:pre|hostname-bin|search-zip)/.test(a) || /^-[^-]*z/.test(a)) ? refused : null;
    case 'printf': return args[0] === DYNAMIC_TARGET || /^-v/.test(args[0] ?? '') ? refused : null;
    case 'find': return args.includes(DYNAMIC_TARGET) ? refused : null;
    case 'node':
      return !args.includes('--test') || args.some(a => a === DYNAMIC_TARGET || /^(?:-[a-zA-Z]*[ep]|--eval|--print)/.test(a)) ? refused : null;
    case 'npm': {
      const [sub, ...rest] = opts;
      const script = ['run', 'run-script'].includes(sub) ? rest.shift() : sub;
      if (!['test', 't', 'tst', 'typecheck'].includes(script) || (script === 'typecheck') !== ['run', 'run-script'].includes(sub)) return refused;
      return rest.some(a => a === DYNAMIC_TARGET || (a.startsWith('-') && !['-s', '--silent', '-q', '--quiet'].includes(a))) ? refused : null;
    }
    case 'npx': return args[0] !== 'tsc' || tscRefused(args.slice(1)) ? refused : null;
    case 'tsc': return tscRefused(args) ? refused : null;
    default: return null;
  }
}

export function sourceCommandRefusal(command, { cwd = process.cwd(), env = process.env, powershell = false, depth = 0, check = checkSource } = {}) {
  if (depth > 8 || typeof command !== 'string') return null;
  cwd = msysToWin(cwd);
  // Use the git guard's full shell walk for commits. It preserves dynamic
  // directories, exports and nested environments that flattening argv loses.
  if (depth === 0 && check === checkSource) {
    const v = findViolation(command, { cwd, env, powershell, commitsOnly: true });
    if (v) return gitGuardRefusalText(v);
  }
  const { tokens } = tokenize(command, { env, powershell, redirects: true });
  const nested = (text, at = cwd) => sourceCommandRefusal(text, { cwd: at, env, powershell, depth: depth + 1, check });
  const stack = [];
  const subshells = [];
  let words = [];
  let redirect = false;
  for (const token of [...tokens, { type: 'op' }]) {
    // idea-2900: a read-only Review skips `2>&1` / `>&-` (a descriptor, not a file); other policies judge it as before.
    if (token.type === 'output') { redirect = check.dynamic && token.dup ? 'dup' : true; continue; }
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
      } else words.push(token);
      continue;
    }
    if (token.op === '(') subshells.push(cwd);
    const unwrapped = unwrapCommand(words, cwd, { env, powershell });
    const { ws, appended, replace, segDir, segEnv } = unwrapped;
    const at = typeof segDir === 'string' ? segDir : cwd;
    // A policy with `dynamic` (reviewToolRefusal) sees a word computed at run time (`"$(command -v git)"`, `"$shim"`) as
    // DYNAMIC_TARGET, so it can refuse a write it cannot judge. git argv keeps its text (readOnlyGitWrite judges git).
    const cmd0 = path.basename(ws[0]?.text ?? '').toLowerCase().replace(/\.exe$/, '');
    const args = ws.map(w => (check.dynamic && w.dynamic && cmd0 !== 'git' ? DYNAMIC_TARGET : w.text));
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
      const why = wrappedReadRefusal(ws[0]?.text ?? '', replace, args, true);
      if (why) return why;
    }
    if (['cd', 'pushd', 'set-location', 'chdir'].includes(cmd)) {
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
      const gitEnv = { ...env };
      for (const key of ['GIT_WORK_TREE', 'GIT_DIR']) {
        if (typeof segEnv[key] === 'string') gitEnv[key] = segEnv[key];
        else delete gitEnv[key];
      }
      // 1219C-G grok r2: a read-only worker's `GIT_CONFIG_COUNT=1 git status` prefix is refused before it runs (the shim
      // refuses it too): every GIT_* prefix reaches readOnlyGitWrite's env policy, a dynamic value as '<dynamic>'.
      if (check.gitWrite) {
        for (const [key, value] of Object.entries(segEnv)) {
          if (key.toUpperCase().startsWith('GIT_') && !['GIT_WORK_TREE', 'GIT_DIR'].includes(key)) gitEnv[key] = typeof value === 'string' ? value : '<dynamic>';
        }
      }
      const why = check === checkSource ? gitRefusal(args, at, gitEnv) : sourceArgvRefusal(cmd, args, { cwd: at, env: gitEnv, check });
      if (why) return why;
    } else {
      // 1219C-G grok r5 H2: xargs appends stdin words (`echo <shim> | xargs rm -f`). A read-only Review runs only the read
      // allowlist under xargs (above); other policies judge the literal operands only, as before.
      const argv = check.dynamic && appended ? [...args, DYNAMIC_TARGET] : args;
      const why = cmd === 'apply_patch' ? check(at, patchPaths(command)) : sourceArgvRefusal(cmd, argv, { cwd: at, env, check });
      if (why) return why;
    }
    // idea-2900: past the write checks (their messages are more specific), a read-only Review runs only REVIEW_COMMANDS.
    if (check.dynamic) {
      const why = reviewAllowRefusal(cmd, args, ws, unwrapped);
      if (why) return why;
    }
    if (token.op === ')') cwd = subshells.pop() ?? cwd;
  }
  return null;
}

// Normalize native edit tools and ACP permission requests for both policies.
// The shell command of an execute/Bash tool call in every shape the ACP tool-call log reads (runner/adapters/acp.mjs
// tool_call: command, CommandLine, cmd, a bare string rawInput); an argv array is shell-quoted. null when none is readable.
export function toolCommandText(tool) {
  const input = tool?.tool_input ?? tool?.args ?? tool?.rawInput;
  if (typeof input === 'string') return input.trim() ? input : null;
  const raw = input?.command ?? input?.CommandLine ?? input?.cmd;
  if (Array.isArray(raw) && raw.length && raw.every((w) => typeof w === 'string')) {
    return raw.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(' ');
  }
  return typeof raw === 'string' && raw.trim() ? raw : null;
}

export function sourceToolRefusal(tool, cwd = process.cwd(), env = process.env, check = checkSource) {
  const input = tool?.tool_input ?? tool?.args ?? tool?.rawInput ?? {};
  const name = tool?.tool_name ?? tool?.name ?? tool?.kind;
  if (name === 'Bash' || name === 'PowerShell' || name === 'execute') {
    return sourceCommandRefusal(toolCommandText(tool), { cwd, env, powershell: name === 'PowerShell', check });
  }
  if (!/^(write|edit|multiedit|notebookedit|apply_patch|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|delete|move)$/i.test(name)) return null;
  return check(cwd, [input.file_path, input.notebook_path, input.path, input.Path, input.filePath, input.TargetFile,
    ...patchPaths(typeof input === 'string' ? input : input.patch ?? input.input ?? input.command),
    ...(Array.isArray(tool.locations) ? tool.locations.map(l => l?.path) : []),
    ...(Array.isArray(tool.content) ? tool.content.filter(c => c?.type === 'diff').map(c => c.path) : [])]);
}

export function workerToolRefusal(tool, cwd = process.cwd(), env = process.env) {
  return sourceToolRefusal(tool, cwd, env, recordChecker(env));
}

const REVIEW_WRITE_TOOL = /^(edit|delete|move|write|multiedit|notebookedit|apply_patch|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|search_replace|str_replace|create_file|delete_file)$/i;

const READ_ONLY_GATE_ENV = /VS_GIT_(READ_ONLY|GUARD_NODE)/i;

/** ACP tool kinds a readOnlyWorker may be granted (1219C-G review M1). Any other kind, or none, is denied. */
export const REVIEW_TOOL_KINDS = Object.freeze(['read', 'search', 'execute']);

// idea-2839: the ACP permission answer for a readOnlyWorker run (Grok Review/Pre-check in default mode). Fails closed: only
// the REVIEW_TOOL_KINDS are granted (a missing tool call or an unknown kind is denied). Shell reads and tests run; file edit
// tools, shell writes into any git checkout (redirects, rm, mv, sed -i ...) and any git off the read-only allowlist are
// denied, on top of the worker record guard. Writes outside a checkout (test temp under ~/.cache, /dev/null) stay allowed.
// Only what reaches session/request_permission is judged: the read-only git shim (applyReadOnlyGitShim) covers git run without asking.
// `protect` (tests): readOnlyProtectedPaths options ({ execPath, shimDir }); the adapter uses the loaded runner's own.
export function reviewToolRefusal(tool, cwd = process.cwd(), env = process.env, protect = {}) {
  const kind = tool && typeof tool === 'object' ? (tool.kind ?? tool.tool_name ?? tool.name) : undefined;
  if (!REVIEW_TOOL_KINDS.includes(kind)) {
    return `vs review read-only: refused a \`${typeof kind === 'string' && kind ? kind.slice(0, 40) : 'missing'}\` tool request. Review and Pre-check workers may only read, search and run commands.`;
  }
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
  if (REVIEW_WRITE_TOOL.test(title)) {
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
  const check = (at, targets) => (targets.some(t => typeof t === 'string' && (t.includes(DYNAMIC_TARGET) || String(at).includes(DYNAMIC_TARGET)))
    ? 'vs review read-only: refused a write whose target is computed at run time ($(...), `...`, an unset $var). Use a literal path.'
    : null) ?? inRecords(at, targets) ?? inGitPath(at, targets) ?? (targets.some((target) => {
    if (typeof target !== 'string' || !target || target === '/dev/null') return false;
    return repoKind(physical(path.resolve(msysToWin(at), msysToWin(target)))).kind !== 'none';
  }) ? 'vs review read-only: Review and Pre-check workers cannot write inside a checkout. Put the finding in your report instead.' : null);
  check.gitWrite = true;
  check.sources = check;
  check.dynamic = true;
  return sourceToolRefusal(tool, cwd, env, check);
}
