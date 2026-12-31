// R19 scratch gate (idea-2040 C, hardened to a refusal by docs/lanes/model-agnostic-ops/SPEC.md B4): when a worker's Bash/PowerShell
// call is about to create a dir outside the managed roots (mkdir, git clone, cp -r targets), or mktemp -d / Write / Edit tool calls
// target ~/.vibesquad / $VIBESQUAD_HOME internal state outside worktrees/, scratch/, cache/ (idea-2049), it is refused: by the
// Claude PreToolUse hook (runner/drain-hook.mjs, workers only), by agy's PreToolUse hook (runner/agy-hook.mjs) and codex-hook for
// native Write/Edit, and, for every other provider's mkdir, by the PATH shim (runner/git-shim/mkdir).
// Under R0, ordinary mktemp (with or without `-d`) and Write/Edit paths outside ~/.vibesquad internal state are NOT hard-refused;
// the internal-state refusal protects R0's hard gates for secrets (auth tokens/credentials) and Tier A security review independence
// (agent/review/verdict state). Dynamic shell paths are ignored. Allowed dir roots: managed worktree / scratch / cache roots, test temp root ~/.cache/vs-test-tmp
// (and a $TMPDIR/$VS_TEST_TMPDIR that resolves under it; team rule R19), the VS temp area (os.tmpdir()/vs-*), and inside a git
// checkout outside shared system temp roots.
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { msysToWin, scratchRootsOf, sharedTempRootsOf, tokenize } from './git-guard.mjs';
import { MOVE_DEST_FIELDS, MOVE_SOURCE_FIELDS, isWriteToolName, toolPaths } from './source-guard.mjs';
import { resolveManagedCacheRoot } from '../server/build-caches.mjs';
import { codexWriterTempRoot, resolveManagedScratchRoot, resolveManagedWorktreeRoot, testTempRoot } from '../server/scratch-paths.mjs';

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const WRAPPER_SPECS = {
  env: {
    short: 'uCSa',
    long: ['unset', 'chdir', 'split-string', 'argv0'],
    noValShort: '0v',
    noValLong: ['null', 'debug', 'ignore-environment', 'list-signal-handling', 'help', 'version'],
    optValLong: ['default-signal', 'ignore-signal', 'block-signal'],
    chdir: ['-C', '--chdir'],
    split: ['-S', '--split-string'],
    unset: ['-u', '--unset'],
    clear: ['-i', '--ignore-environment'],
    acceptsAssign: true,
    gnuLongPrefix: true,
  },
  sudo: {
    short: 'ugCDhprtUTR',
    long: ['user', 'group', 'close-from', 'chdir', 'host', 'prompt', 'role', 'type', 'other-user', 'command-timeout', 'chroot'],
    noValShort: 'AbEHikKnPSVv',
    noValLong: ['askpass', 'background', 'preserve-env', 'set-home', 'non-interactive', 'reset-timestamp', 'remove-timestamp', 'login', 'preserve-groups', 'shell', 'validate', 'version', 'help'],
    chdir: ['-D', '--chdir'],
    unknownRoot: ['-R', '--chroot'],
    unknownCwd: ['-i', '--login'],
    unknownEnv: ['-i', '--login', '-s', '--shell', '-H', '--set-home', '-u', '--user'],
    acceptsAssign: true,
  },
  command: {
    short: '',
    long: [],
    noValShort: 'p',
    queryShort: 'vV',
  },
  exec: {
    short: 'a',
    long: [],
    noValShort: 'l',
    clear: ['-c'],
  },
  timeout: {
    short: 'sk',
    long: ['signal', 'kill-after'],
    noValShort: 'vfp',
    noValLong: ['preserve-status', 'foreground', 'verbose', 'help', 'version'],
    positional: 1,
    gnuLongPrefix: true,
  },
  nice: {
    short: 'n',
    long: ['adjustment'],
    noValLong: ['help', 'version'],
    dashNumber: true,
    gnuLongPrefix: true,
  },
  stdbuf: {
    short: 'ioe',
    long: ['input', 'output', 'error'],
    noValLong: ['help', 'version'],
    gnuLongPrefix: true,
  },
  nohup: {
    short: '',
    long: [],
    noValLong: ['help', 'version'],
    gnuLongPrefix: true,
  },
  time: {
    short: 'fo',
    long: ['format', 'output'],
    noValShort: 'apv',
    noValLong: ['append', 'portability', 'verbose', 'help', 'version'],
  },
  setsid: {
    short: '',
    long: [],
    noValShort: 'wcf',
    noValLong: ['wait', 'ctty', 'fork', 'help', 'version'],
  },
  ionice: {
    short: 'cnpPu',
    long: ['class', 'classdata', 'pid', 'pgid', 'uid'],
    noValShort: 't',
    noValLong: ['ignore', 'help', 'version'],
  },
  chrt: {
    short: 'p',
    long: [],
    noValShort: 'abdfiorvRm',
    noValLong: ['all-tasks', 'batch', 'deadline', 'fifo', 'idle', 'other', 'rr', 'verbose', 'reset-on-fork', 'max', 'help', 'version'],
    positional: 1,
  },
  taskset: {
    short: 'p',
    long: [],
    noValShort: 'ac',
    noValLong: ['all-tasks', 'cpu-list', 'help', 'version'],
    positional: 1,
  },
  then: { keyword: true },
  else: { keyword: true },
  do: { keyword: true },
  '{': { keyword: true },
  '!': { keyword: true },
};
function resolveWrapperLongOpt(spec, flagName) {
  if (!spec || !flagName) return null;
  const all = [
    ...(spec.long ?? []),
    ...(spec.noValLong ?? []),
    ...(spec.optValLong ?? []),
  ];
  if (all.includes(flagName)) return flagName;
  if (!spec.gnuLongPrefix) return null;
  const matches = [...new Set(all)].filter((opt) => opt.startsWith(flagName));
  return matches.length === 1 ? matches[0] : null;
}
const CD = new Set(['cd', 'pushd', 'set-location', 'push-location']);
// Options whose value is the next word.
const VALUE_OPTS = {
  mkdir: new Set(['-m', '--mode']),
  clone: new Set(['-b', '--branch', '-o', '--origin', '-c', '--config', '-j', '--jobs', '-u', '--upload-pack', '--depth', '--reference', '--reference-if-able', '--separate-git-dir', '--filter', '--template', '--server-option', '--shallow-since', '--shallow-exclude']),
  cp: new Set(['-S', '--suffix']),
};

// idea-2949 M4: join WITHOUT collapsing `..`; `link/../x` must be resolved by real() through the symlink, not lexically first.
const joinRaw = (base, p) => (path.isAbsolute(p) ? p : `${base ?? '/'}${path.sep}${p}`);
const expandHome = (p, env) => {
  const home = env.HOME || os.homedir();
  if (p === '~') return home;
  return /^~[\\/]/.test(p) ? path.join(home, p.slice(2)) : p;
};
const exists = (p) => { try { statSync(p); return true; } catch { return false; } };
const isAccessibleDir = (p) => {
  if (!p) return false;
  try {
    if (!statSync(p).isDirectory()) return false;
    if (process.platform !== 'win32') accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const within = (p, root) => { const r = path.relative(root, p); return r === '' || (!!r && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)); };

const MAX_SYMLINK_HOPS = 40;
const MAX_TRACKED_ENVS = 16;
const REDIR_STANDALONE = /^(?:\d*(?:>>|>\||>&|<>|<&|<<<|<<|>|<)|&>>?)$/;
const REDIR_ANY = /^(?:\d*(?:>>|>\||>&|<>|<&|<<<|<<|>|<)|&>>?)/;
const REDIR_OPS_BASH = ['&>>', '&>', '<<<', '<<', '>>', '>&', '<&', '<>', '>|', '>', '<'];
const REDIR_OPS_PS = ['>>', '>&', '>'];
const redirText = (w) => (typeof w?.unq === 'string' ? w.unq : w?.text ?? '');
const isRedirToken = (w) => Boolean(w && !w.quoted && REDIR_ANY.test(redirText(w)));

function stripRedirs(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (isRedirToken(w)) {
      if (REDIR_STANDALONE.test(redirText(w))) i++;
      continue;
    }
    out.push(w);
  }
  return out;
}

const isWordDynamic = (w) => Boolean(!w || w.dynamic || w.rawExp || w.subs?.length);
const isAbsoluteFixedWord = (w) => !isWordDynamic(w) && Boolean(w.text) && path.isAbsolute(msysToWin(w.text));
const hasPathSeparator = (s) => s.includes('/') || (process.platform === 'win32' && s.includes('\\'));

function rawWordHasExpansion(raw, { powershell = false } = {}) {
  const s = String(raw ?? '');
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") {
      if (c === "'") q = '';
      continue;
    }
    if (q === '"') {
      if (powershell) {
        if (c === '`' && i + 1 < s.length) { i++; continue; }
      } else if (c === '\\' && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
        i++;
        continue;
      }
      if (c === '"') { q = ''; continue; }
      if (c === '$' || (!powershell && c === '`')) return true;
      continue;
    }
    if (powershell) {
      if (c === '`' && i + 1 < s.length) { i++; continue; }
    } else if (c === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '$' || (!powershell && c === '`')) return true;
  }
  return false;
}

function hasUnquotedExpansion(raw, { powershell = false } = {}) {
  const s = String(raw ?? '');
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") {
      if (c === "'") q = '';
      continue;
    }
    if (q === '"') {
      if (powershell) {
        if (c === '`' && i + 1 < s.length) { i++; continue; }
      } else if (c === '\\' && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
        i++;
        continue;
      }
      if (c === '"') q = '';
      continue;
    }
    if (powershell) {
      if (c === '`' && i + 1 < s.length) { i++; continue; }
    } else if (c === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '$' || (!powershell && c === '`')) return true;
  }
  return false;
}

const MKTEMP_LONG_OPTS = ['--directory', '--dry-run', '--quiet', '--suffix', '--tmpdir', '--help', '--version'];
function matchMktempLongOpt(flag) {
  if (!flag || !flag.startsWith('--') || flag.length <= 2) return null;
  if (MKTEMP_LONG_OPTS.includes(flag)) return flag;
  const matches = MKTEMP_LONG_OPTS.filter((opt) => opt.startsWith(flag));
  return matches.length === 1 ? matches[0] : null;
}

const isSafeMktempSuffixFlag = (w, optText = '--suffix') => Boolean(w && w.text === optText && w.raw === optText);
const isSafeMktempSuffixVal = (w, { powershell = false } = {}) => Boolean(w && !hasUnquotedExpansion(w.raw, { powershell }));
const isSafeMktempSuffixEq = (w, optText = '--suffix', { powershell = false } = {}) => {
  const raw = String(w?.raw ?? '');
  const prefix = `${optText}=`;
  if (!w?.text?.startsWith(prefix)) return false;
  if (raw.startsWith(prefix)) return !hasUnquotedExpansion(raw.slice(prefix.length), { powershell });
  if (raw.startsWith(`"${prefix}`) || raw.startsWith(`'${prefix}`)) return !hasUnquotedExpansion(raw, { powershell });
  return false;
};

function parseMktempArgs(rawArgs, env, { powershell = false } = {}) {
  const args = stripRedirs(rawArgs);
  const nonSuffixArgs = [];
  let isDir = false;
  let skip = false;
  let useTmpFlag = false;
  let hasTmpdirOpt = false;
  let tmpdirWord = null;
  let tmpdirDynamic = false;
  let tmpdirAltWord = null;
  let tmpdirAltDynamic = false;
  let tmpdirAltTpl = null;
  let suffix = '';
  let suffixDynamic = false;
  let unsafeSuffixArg = false;
  let literal = false;
  const templates = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    const t = w.text;
    if (!literal && t === '--') { literal = true; nonSuffixArgs.push(w); continue; }
    if (!literal && t.startsWith('--') && t.length > 2) {
      const eqIdx = t.indexOf('=');
      const rawFlag = eqIdx >= 0 ? t.slice(0, eqIdx) : t;
      const opt = matchMktempLongOpt(rawFlag);
      const hasEq = eqIdx >= 0;
      const eqVal = hasEq ? t.slice(eqIdx + 1) : '';
      if (opt === '--dry-run' || opt === '--help' || opt === '--version') {
        if (!hasEq) { skip = true; break; }
      } else if (opt === '--directory') {
        if (!hasEq) { isDir = true; nonSuffixArgs.push(w); continue; }
      } else if (opt === '--quiet') {
        if (!hasEq) { nonSuffixArgs.push(w); continue; }
      } else if (opt === '--tmpdir') {
        hasTmpdirOpt = true;
        nonSuffixArgs.push(w);
        tmpdirAltWord = null;
        tmpdirAltDynamic = false;
        tmpdirAltTpl = null;
        if (hasEq) {
          const v = w.quoted ? eqVal : expandHome(eqVal, env);
          if (w.dynamic) { tmpdirDynamic = true; tmpdirWord = null; } else { tmpdirDynamic = false; tmpdirWord = v ? { ...w, text: v } : null; }
        } else {
          tmpdirDynamic = false;
          tmpdirWord = null;
          const next = args[i + 1];
          if (next && next.text !== '--' && !(next.text.startsWith('-') && next.text.length > 1)) {
            if (next.dynamic) { tmpdirAltDynamic = true; }
            else if (next.text) {
              tmpdirAltWord = next;
              const next2 = args[i + 2];
              if (next2 && next2.text !== '--' && !(next2.text.startsWith('-') && next2.text.length > 1)) tmpdirAltTpl = next2;
            }
          }
        }
        continue;
      } else if (opt === '--suffix') {
        if (hasEq) {
          suffix = eqVal;
          suffixDynamic = isWordDynamic(w);
          if (!isSafeMktempSuffixEq(w, rawFlag, { powershell })) {
            unsafeSuffixArg = true;
            nonSuffixArgs.push(w);
          }
        } else {
          const val = args[++i];
          suffix = val?.text ?? '';
          suffixDynamic = isWordDynamic(w) || isWordDynamic(val);
          if (!isSafeMktempSuffixFlag(w, rawFlag) || (val && !isSafeMktempSuffixVal(val, { powershell }))) {
            unsafeSuffixArg = true;
            nonSuffixArgs.push(w);
            if (val) nonSuffixArgs.push(val);
          }
        }
        continue;
      }
      nonSuffixArgs.push(w);
      continue;
    }
    nonSuffixArgs.push(w);
    if (!literal && t.startsWith('-') && t.length > 1) {
      for (let j = 1; j < t.length; j++) {
        const ch = t[j];
        if (ch === 'u') { skip = true; break; }
        if (ch === 'd') isDir = true;
        else if (ch === 't') useTmpFlag = true;
        else if (ch === 'p') {
          hasTmpdirOpt = true;
          tmpdirAltWord = null;
          tmpdirAltDynamic = false;
          tmpdirAltTpl = null;
          if (j + 1 < t.length) {
            const rawV = t.slice(j + 1);
            const v = w.quoted ? rawV : expandHome(rawV, env);
            if (w.dynamic) { tmpdirDynamic = true; tmpdirWord = null; } else { tmpdirDynamic = false; tmpdirWord = v ? { ...w, text: v } : null; }
          } else if (w.dynamic) {
            tmpdirDynamic = true;
            tmpdirWord = null;
          } else {
            const val = args[++i];
            if (val) nonSuffixArgs.push(val);
            if (!val || val.dynamic) { tmpdirDynamic = true; tmpdirWord = null; }
            else { tmpdirDynamic = false; tmpdirWord = val.text ? val : null; }
          }
          break;
        }
      }
      if (skip) break;
      continue;
    }
    templates.push(w);
  }
  return { args, nonSuffixArgs, isDir, skip, useTmpFlag, hasTmpdirOpt, tmpdirWord, tmpdirDynamic, tmpdirAltWord, tmpdirAltDynamic, tmpdirAltTpl, suffix, suffixDynamic, unsafeSuffixArg, templates };
}

function mktempDependsOnOverflow(rawArgs, { env, cmdHasExp = false, inlineTmpdirOverride = false, inlineTmpdirExp = false, overflow = null, powershell = false } = {}) {
  const ov = cloneOverflow(overflow);
  if (!hasOverflow(ov)) return false;
  const parsed = parseMktempArgs(rawArgs, env, { powershell });
  if (parsed.skip || !parsed.isDir) return false;
  if (cmdHasExp) return true;
  // GNU mktemp rejects a literal --suffix containing a path separator before creating anything.
  if (!parsed.suffixDynamic && hasPathSeparator(parsed.suffix)) return false;
  if (ov.allEnv || ov.root || ov.vars.has('VIBESQUAD_HOME')) return true;
  if (parsed.nonSuffixArgs.some((w) => wordDependsOnOverflow(w, ov))) return true;
  const tmpBaseDepends = () => {
    if (inlineTmpdirOverride) {
      if (inlineTmpdirExp) return true;
      if (!env.TMPDIR) return process.platform === 'win32' && (ov.vars.has('TMP') || ov.vars.has('TEMP'));
      return ov.cwd && !path.isAbsolute(msysToWin(env.TMPDIR));
    }
    if (ov.vars.has('TMPDIR')) return true;
    if (!env.TMPDIR) return process.platform === 'win32' && (ov.vars.has('TMP') || ov.vars.has('TEMP'));
    return ov.cwd && !path.isAbsolute(msysToWin(env.TMPDIR));
  };
  if (parsed.unsafeSuffixArg && (tmpBaseDepends() || ov.cwd)) return true;
  if (parsed.useTmpFlag) {
    return tmpBaseDepends() || (parsed.hasTmpdirOpt && (parsed.tmpdirDynamic || (parsed.tmpdirWord ? (!isAbsoluteFixedWord(parsed.tmpdirWord) && ov.cwd) : false)));
  }
  if (parsed.hasTmpdirOpt) {
    if (parsed.tmpdirDynamic) return true;
    if (parsed.tmpdirWord) return !isAbsoluteFixedWord(parsed.tmpdirWord) && ov.cwd;
    return tmpBaseDepends();
  }
  if (!parsed.templates.length) return tmpBaseDepends();
  const tpl = parsed.templates[0];
  if (isWordDynamic(tpl)) {
    if (!tpl.text) return tmpBaseDepends() || ov.cwd;
    return ov.cwd && !path.isAbsolute(msysToWin(tpl.text));
  }
  return !isAbsoluteFixedWord(tpl) && ov.cwd;
}

function defaultTmpBase(env, dir, at) {
  if (env.TMPDIR === null) return null; // dynamic TMPDIR=... prefix on the command
  if (env.TMPDIR) return at(dir, { text: env.TMPDIR });
  if (process.platform === 'win32') return msysToWin(env.TMP || env.TEMP || os.tmpdir());
  return '/tmp';
}

/** Resolve `mktemp -d` / `--directory` target dir(s) against `dir`/`env`. Reports `unresolved: true` when a recognized `mktemp -d` destination cannot be resolved. */
function analyzeMktempTargets(rawArgs, dir, env, at, { powershell = false } = {}) {
  const { isDir, skip, useTmpFlag, hasTmpdirOpt, tmpdirWord, tmpdirDynamic, tmpdirAltWord, tmpdirAltDynamic, tmpdirAltTpl, suffix, templates } = parseMktempArgs(rawArgs, env, { powershell });
  if (skip || !isDir) return { targets: [], unresolved: false };
  // GNU mktemp rejects any --suffix containing a path separator before creating anything.
  if (hasPathSeparator(suffix)) return { targets: [], unresolved: false };
  const targets = [];
  let unresolved = tmpdirDynamic && !(useTmpFlag && env.TMPDIR);
  if (!templates.length) {
    if (tmpdirDynamic) {
      unresolved = true;
    } else {
      const base = tmpdirWord ? at(dir, tmpdirWord) : defaultTmpBase(env, dir, at);
      if (base) targets.push(joinRaw(base, `tmp.XXXXXX${suffix}`));
      else unresolved = true;
    }
  } else {
    const tpl = templates[0];
    if (tpl.dynamic) {
      unresolved = true;
    } else {
      const tplText = msysToWin(tpl.text);
      if (path.isAbsolute(tplText)) {
        targets.push(`${tplText}${suffix}`);
      } else if (useTmpFlag) {
        // GNU mktemp -t: $TMPDIR (non-empty) > -p DIR > /tmp.
        if (env.TMPDIR === null) {
          unresolved = true;
        } else {
          const base = env.TMPDIR ? at(dir, { text: env.TMPDIR }) : tmpdirDynamic ? null : tmpdirWord ? at(dir, tmpdirWord) : defaultTmpBase(env, dir, at);
          if (base) targets.push(joinRaw(base, `${tplText}${suffix}`));
          else unresolved = true;
        }
      } else if (hasTmpdirOpt) {
        if (tmpdirDynamic) {
          unresolved = true;
        } else {
          const base = tmpdirWord ? at(dir, tmpdirWord) : defaultTmpBase(env, dir, at);
          if (base) targets.push(joinRaw(base, `${tplText}${suffix}`));
          else unresolved = true;
        }
      } else {
        const p = at(dir, tpl);
        if (p) targets.push(`${p}${suffix}`);
        else unresolved = true;
      }
    }
  }
  // Conservative check when bare --tmpdir is followed by a space-separated DIR (e.g. `mktemp -d --tmp "$HOME/.vibesquad"`).
  if (tmpdirAltDynamic) {
    unresolved = true;
  } else if (tmpdirAltWord) {
    if (tmpdirAltTpl?.dynamic) {
      unresolved = true;
    } else {
      const altBase = at(dir, tmpdirAltWord);
      if (altBase) {
        const altName = tmpdirAltTpl ? msysToWin(tmpdirAltTpl.text) : 'tmp.XXXXXX';
        const altTarget = path.isAbsolute(altName) ? `${altName}${suffix}` : joinRaw(altBase, `${altName}${suffix}`);
        if (!targets.includes(altTarget)) targets.push(altTarget);
      } else {
        unresolved = true;
      }
    }
  }
  return { targets, unresolved };
}

function operands(rawWords, valueOpts = new Set()) {
  const words = stripRedirs(rawWords);
  const out = [];
  let literal = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const t = w.text;
    if (!literal && t === '--') literal = true;
    else if (!literal && t.length > 1 && t.startsWith('-')) { if (valueOpts.has(t)) i++; }
    else out.push(w);
  }
  return out;
}

function cdUsesPhysical(args) {
  let physical = false;
  for (const w of args) {
    const t = w.text;
    if (t === '--') break;
    if (t.length > 1 && t.startsWith('-')) {
      if (/^-[LPe@]+$/.test(t)) {
        for (const ch of t.slice(1)) {
          if (ch === 'P') physical = true;
          else if (ch === 'L') physical = false;
        }
      }
      continue;
    }
    break;
  }
  return physical;
}

const TRACKED_ENV_KEYS = ['TMPDIR', 'TEMP', 'TMP', 'VIBESQUAD_HOME'];
const TRACKED_ENV_VARS = new Set(TRACKED_ENV_KEYS);
const RAW_OPS = ['&&', '||', ';;', ';', '|&', '|', '&', '\n', '(', ')'];
const stateKey = (st) => JSON.stringify([
  st.cwd ?? null,
  st.pwd ?? null,
  ...TRACKED_ENV_KEYS.map((k) => (st.env[k] === undefined ? ['U'] : st.env[k] === null ? ['D'] : ['S', st.env[k]])),
]);
const emptyOverflow = () => ({ vars: new Set(), cwd: false, root: false, allEnv: false, stateOverflow: false });
const hasOverflow = (ov) => Boolean(ov && (ov === true || ov.cwd || ov.root || ov.allEnv || ov.stateOverflow || ov.vars?.size > 0));
const cloneOverflow = (ov) => {
  if (!ov) return emptyOverflow();
  if (ov === true) return { vars: new Set(), cwd: true, root: false, allEnv: true, stateOverflow: true };
  return { vars: new Set(ov.vars), cwd: Boolean(ov.cwd), root: Boolean(ov.root), allEnv: Boolean(ov.allEnv), stateOverflow: Boolean(ov.stateOverflow) };
};
const mergeOverflow = (...ovs) => {
  const out = emptyOverflow();
  for (const ov of ovs) {
    if (!ov) continue;
    if (ov === true) { out.cwd = true; out.allEnv = true; out.stateOverflow = true; continue; }
    if (ov.cwd) out.cwd = true;
    if (ov.root) out.root = true;
    if (ov.allEnv) out.allEnv = true;
    if (ov.stateOverflow) out.stateOverflow = true;
    if (ov.vars) for (const k of ov.vars) out.vars.add(k);
  }
  return out;
};
const wordUsesTilde = (w) => {
  const raw = String(w?.raw ?? '');
  return /^~(?=$|[\\/:])/.test(raw) || raw.includes('=~');
};
const wordDependsOnOverflow = (w, ov) => {
  if (!w || !hasOverflow(ov)) return false;
  const o = cloneOverflow(ov);
  if (o.allEnv) return true;
  if (o.vars.has('HOME') && wordUsesTilde(w)) return true;
  if (!isWordDynamic(w)) return false;
  if (w.subs?.length) return true;
  const raw = String(w.raw ?? '');
  if (raw.includes('${!') || raw.includes('$(') || raw.includes('`')) return true;
  const refs = [];
  const re = /\$(?:\{([A-Za-z_]\w*)|([A-Za-z_]\w*))/g;
  let m;
  while ((m = re.exec(raw)) !== null) refs.push(m[1] || m[2]);
  if (!refs.length) return true;
  return refs.some((name) => o.vars.has(name));
};

function mergeStateSets(...sets) {
  const seen = new Set();
  const states = [];
  let overflow = emptyOverflow();
  for (const set of sets) {
    if (!set) continue;
    if (set.overflow) overflow = mergeOverflow(overflow, set.overflow);
    for (const st of set.states) {
      const k = stateKey(st);
      if (seen.has(k)) continue;
      seen.add(k);
      if (states.length >= MAX_TRACKED_ENVS) {
        overflow.stateOverflow = true;
        const ref = states[0];
        if (!ref) {
          overflow = { vars: new Set(), cwd: true, root: false, allEnv: true, stateOverflow: true };
        } else {
          if (st.cwd !== ref.cwd || st.pwd !== ref.pwd) overflow.cwd = true;
          for (const key of TRACKED_ENV_KEYS) {
            if (st.env[key] !== ref.env[key]) overflow.vars.add(key);
          }
        }
        continue;
      }
      states.push(st);
    }
  }
  return { states, overflow };
}
const assignTrackedEnv = (target, word) => {
  const m = /^([A-Za-z_]\w*)=(.*)$/.exec(word.text);
  if (!m || !TRACKED_ENV_VARS.has(m[1])) return target;
  return { ...target, [m[1]]: word.dynamic ? null : word.quoted ? m[2] : expandHome(m[2], target) };
};

// Strip null markers (dynamic tracked env vars) before calling tokenize so $VAR stays dynamic instead of stringifying "null".
function tokenizeEnv(envObj) {
  let copy = null;
  for (const [k, v] of Object.entries(envObj)) {
    if (v === null) {
      if (!copy) copy = { ...envObj };
      delete copy[k];
    }
  }
  return copy ?? envObj;
}

function readBalancedRaw(s, i, open, close) {
  let depth = 1;
  let q = '';
  for (; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = ''; else if (c === '\\' && q === '"') i++; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === '\\') i++;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i + 1;
  }
  return s.length;
}

// Split a command line into raw segment word slices WITHOUT expanding variables, so each segment/operand
// can be tokenized against the active environment (curEnv / segEnv) in effect for that command.
function splitRawSegments(src, { powershell = false } = {}) {
  const s = String(src ?? '');
  const segs = [];
  let words = [];
  let word = null;
  const heredocs = [];
  const start = () => { if (word === null) word = ''; };
  const flushWord = () => { if (word !== null) { words.push(word); word = null; } };
  const flushSeg = (op) => { segs.push({ words, op }); words = []; };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<' && !powershell) {
      const m = /^<<-?[ \t]*(['"]?)([A-Za-z0-9_.-]+)\1/.exec(s.slice(i));
      if (m) {
        flushWord();
        heredocs.push(m[2]);
        i += m[0].length;
        continue;
      }
    }
    if (c === '\n' && heredocs.length) {
      flushWord();
      flushSeg('\n');
      i++;
      while (heredocs.length && i < s.length) {
        const nl = s.indexOf('\n', i);
        const line = s.slice(i, nl < 0 ? s.length : nl);
        i = nl < 0 ? s.length : nl + 1;
        if (line.replace(/^\t+/, '').trimEnd() === heredocs[0]) heredocs.shift();
      }
      continue;
    }
    if (c === "'") {
      start();
      const end = s.indexOf("'", i + 1);
      const next = end < 0 ? s.length : end + 1;
      word += s.slice(i, next);
      i = next;
      continue;
    }
    if (c === '"') {
      start();
      word += c;
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && !powershell && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
          word += s.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (s[i] === '$' && (s[i + 1] === '(' || s[i + 1] === '{')) {
          const open = s[i + 1];
          const next = readBalancedRaw(s, i + 2, open, open === '(' ? ')' : '}');
          word += s.slice(i, next);
          i = next;
          continue;
        }
        if (s[i] === '`' && !powershell) {
          const end = s.indexOf('`', i + 1);
          const next = end < 0 ? s.length : end + 1;
          word += s.slice(i, next);
          i = next;
          continue;
        }
        word += s[i++];
      }
      if (i < s.length) word += s[i++];
      continue;
    }
    if (c === '\\' && !powershell) {
      start();
      word += s.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === '`' && !powershell) {
      start();
      const end = s.indexOf('`', i + 1);
      const next = end < 0 ? s.length : end + 1;
      word += s.slice(i, next);
      i = next;
      continue;
    }
    if (c === '$' && (s[i + 1] === '(' || s[i + 1] === '{')) {
      start();
      const open = s[i + 1];
      const next = readBalancedRaw(s, i + 2, open, open === '(' ? ')' : '}');
      word += s.slice(i, next);
      i = next;
      continue;
    }
    if (c === '#' && word === null) {
      const nl = s.indexOf('\n', i);
      i = nl < 0 ? s.length : nl;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      flushWord();
      i++;
      continue;
    }
    const redirOp = (powershell ? REDIR_OPS_PS : REDIR_OPS_BASH).find((o) => s.startsWith(o, i));
    if (redirOp) {
      if (!redirOp.startsWith('&') && word !== null && /^\d+$/.test(word)) {
        words.push(word + redirOp);
        word = null;
      } else {
        flushWord();
        words.push(redirOp);
      }
      i += redirOp.length;
      continue;
    }
    const op = RAW_OPS.find((o) => s.startsWith(o, i));
    if (op) {
      flushWord();
      flushSeg(op);
      i += op.length;
      continue;
    }
    start();
    word += c;
    i++;
  }
  flushWord();
  flushSeg(null);
  return segs;
}

const BENIGN_DEPTH_CMDS = new Set(['echo', 'true', 'false', 'printf', ':']);
const DIR_CREATING_CMDS = new Set(['mktemp', 'mkdir', 'md', 'git', 'cp', 'copy-item', 'new-item']);
const GIT_DIR_CREATING_SUBCMDS = new Set(['clone', 'init']);
const GIT_WORKTREE_SAFE_ACTIONS = new Set(['list', 'lock', 'unlock', 'prune', 'repair', 'remove']);
const GIT_SUBMODULE_SAFE_ACTIONS = new Set(['status', 'summary']);
const GIT_SUBMODULE_SAFE_FLAGS = new Set(['--quiet', '-q', '--cached']);
const GIT_GLOBAL_VAL_OPTS_SHORT = new Set(['C', 'c']);
const GIT_GLOBAL_CONFIG_VAL_OPTS_SHORT = new Set(['c']);
const GIT_GLOBAL_EXIT_OPTS_SHORT = new Set(['v', 'h']);
const GIT_GLOBAL_NOVAL_OPTS_SHORT = new Set(['p', 'P', 'v', 'h']);
const GIT_GLOBAL_VAL_OPTS_LONG = new Set([
  'git-dir', 'work-tree', 'namespace', 'super-prefix', 'config-env', 'attr-source', 'list-cmds',
]);
const GIT_GLOBAL_CONFIG_VAL_OPTS_LONG = new Set(['config-env']);
function hasUnquotedBrace(raw) {
  const s = String(raw ?? '');
  let q = '';
  let unq = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = ''; unq += '\0'; continue; }
    if (q === '"') {
      if (c === '\\' && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) { i++; unq += '\0'; continue; }
      if (c === '"') q = '';
      unq += '\0';
      continue;
    }
    if (c === '\\' && i + 1 < s.length) { i++; unq += '\0'; continue; }
    if (c === "'" || c === '"') { q = c; unq += '\0'; continue; }
    unq += c;
  }
  return /\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(unq);
}
const isSafeOptVal = (raw, t, { powershell = false } = {}) => !t.arith && !t.paramOp && !t.subs?.length && !t.glob
  && !hasUnquotedExpansion(raw, { powershell }) && (powershell || !hasUnquotedBrace(raw));
const GIT_GLOBAL_EXIT_OPTS_LONG = new Set([
  'version', 'help', 'html-path', 'man-path', 'info-path',
]);
const GIT_GLOBAL_NOVAL_OPTS_LONG = new Set([
  'paginate', 'no-pager', 'no-replace-objects', 'no-lazy-fetch', 'no-optional-locks', 'no-advice',
  'bare', 'literal-pathspecs', 'glob-pathspecs', 'noglob-pathspecs', 'icase-pathspecs',
]);
const CP_DIR_CREATING_LONG_PREFIXES = [['--rec', '--recursive'], ['--ar', '--archive'], ['--pa', '--parents']];
function isCpDirCreatingFlag(flag) {
  if (/^-[A-Za-z]*[rRa][A-Za-z]*$/.test(flag)) return true;
  const opt = flag.split('=', 1)[0];
  return CP_DIR_CREATING_LONG_PREFIXES.some(([min, full]) => opt.startsWith(min) && full.startsWith(opt));
}
const MAX_BENIGN_DEPTH_STEPS = 64;

const MAX_WRAPPER_STATES = 64;

function wrapperRestCanCreateDirs(rawWords, startIdx, envObj, { wname = '', spec = null, skipPositional = false, unknownTakesVal = true, rejectUnknownOpts = false, powershell = false } = {}) {
  const tokEnv = tokenizeEnv(envObj);
  const nextNonRedir = (from) => {
    let k = from;
    while (k < rawWords.length) {
      const raw = rawWords[k];
      const res = tokenize(raw, { env: tokEnv, powershell, strict: true });
      if (res.unterminated || res.heredocOpen || res.heredocExpands || res.heredocOdd || res.comment) return { bad: true, k };
      const first = res.tokens.find((t) => t.type === 'word');
      if (!first) { k++; continue; }
      if (isRedirToken(first)) {
        k += REDIR_STANDALONE.test(redirText(first)) ? 2 : 1;
        continue;
      }
      return { bad: false, done: false, k, raw, res, first };
    }
    return { bad: false, done: true, k: rawWords.length };
  };
  const skipValueToken = (from) => {
    const nr = nextNonRedir(from);
    if (nr.bad) return null;
    return nr.done ? rawWords.length : nr.k + 1;
  };
  const tokenHasExp = (raw, t) => rawWordHasExpansion(raw, { powershell }) || Boolean(t.dynamic || t.arith || t.paramOp || t.subs?.length);
  const gitArgsCanCreateDirs = (from) => {
    let k = from;
    while (true) {
      const nr = nextNonRedir(k);
      if (nr.bad) return true;
      if (nr.done) return false;
      const { k: cur, raw, first } = nr;
      const ft = first.text;
      if (tokenHasExp(raw, first)) {
        // Allow quoted safe expansion in attached non-config global option values
        // (e.g. --git-dir="$DIR", "--git-dir=$DIR", -C"$PWD", -pC"$PWD") when the flag prefix is literal.
        if (ft.startsWith('--')) {
          const eq = ft.indexOf('=');
          const flagName = eq >= 0 ? ft.slice(2, eq) : '';
          const literalPrefix = flagName
            && (raw.startsWith(`--${flagName}=`) || raw.startsWith(`"--${flagName}=`));
          if (literalPrefix && GIT_GLOBAL_VAL_OPTS_LONG.has(flagName)
            && !GIT_GLOBAL_CONFIG_VAL_OPTS_LONG.has(flagName) && isSafeOptVal(raw, first, { powershell })) {
            k = cur + 1;
            continue;
          }
        } else if (raw.startsWith('-') && raw.length > 2) {
          let handled = false;
          for (let j = 1; j < raw.length; j++) {
            const ch = raw[j];
            if (GIT_GLOBAL_EXIT_OPTS_SHORT.has(ch)) break;
            if (GIT_GLOBAL_NOVAL_OPTS_SHORT.has(ch)) continue;
            if (GIT_GLOBAL_VAL_OPTS_SHORT.has(ch) && !GIT_GLOBAL_CONFIG_VAL_OPTS_SHORT.has(ch)
              && j + 1 < raw.length && isSafeOptVal(raw.slice(j + 1), first, { powershell })) {
              handled = true;
            }
            break;
          }
          if (handled) { k = cur + 1; continue; }
        }
        return true;
      }
      if (ft.startsWith('-') && ft !== '-') {
        if (ft === '--') return true;
        if (ft.startsWith('--')) {
          const eq = ft.indexOf('=');
          const flagName = eq >= 0 ? ft.slice(2, eq) : ft.slice(2);
          if (eq < 0 && (GIT_GLOBAL_EXIT_OPTS_LONG.has(flagName) || flagName === 'exec-path')) return false;
          if (eq >= 0 && flagName === 'exec-path') { k = cur + 1; continue; }
          if (GIT_GLOBAL_NOVAL_OPTS_LONG.has(flagName)) {
            if (eq >= 0) return true;
            k = cur + 1;
            continue;
          }
          if (GIT_GLOBAL_VAL_OPTS_LONG.has(flagName)) {
            if (eq >= 0) { k = cur + 1; continue; }
            const val = nextNonRedir(cur + 1);
            if (val.bad) return true;
            if (val.done) return false;
            const valBad = GIT_GLOBAL_CONFIG_VAL_OPTS_LONG.has(flagName)
              ? tokenHasExp(val.raw, val.first)
              : !isSafeOptVal(val.raw, val.first, { powershell });
            if (valBad) return true;
            k = val.k + 1;
            continue;
          }
          return true;
        }
        let nextK = cur + 1;
        for (let j = 1; j < ft.length; j++) {
          const ch = ft[j];
          if (GIT_GLOBAL_EXIT_OPTS_SHORT.has(ch)) return false;
          if (GIT_GLOBAL_NOVAL_OPTS_SHORT.has(ch)) continue;
          if (GIT_GLOBAL_VAL_OPTS_SHORT.has(ch)) {
            if (j + 1 === ft.length) {
              const val = nextNonRedir(cur + 1);
              if (val.bad) return true;
              if (val.done) return false;
              const valBad = GIT_GLOBAL_CONFIG_VAL_OPTS_SHORT.has(ch)
                ? tokenHasExp(val.raw, val.first)
                : !isSafeOptVal(val.raw, val.first, { powershell });
              if (valBad) return true;
              nextK = val.k + 1;
            }
            break;
          }
          return true;
        }
        k = nextK;
        continue;
      }
      if (GIT_DIR_CREATING_SUBCMDS.has(ft)) return true;
      if (ft === 'worktree') {
        const sub = nextNonRedir(cur + 1);
        if (sub.bad) return true;
        if (sub.done) return false;
        if (tokenHasExp(sub.raw, sub.first)) return true;
        const action = sub.first.text;
        return action !== '-h' && action !== '--help' && !GIT_WORKTREE_SAFE_ACTIONS.has(action);
      }
      if (ft === 'submodule') {
        let j = cur + 1;
        while (j < rawWords.length) {
          const sub = nextNonRedir(j);
          if (sub.bad) return true;
          if (sub.done) return false;
          if (tokenHasExp(sub.raw, sub.first)) return true;
          const action = sub.first.text;
          if (GIT_SUBMODULE_SAFE_FLAGS.has(action)) {
            j = sub.k + 1;
            continue;
          }
          return action !== '-h' && action !== '--help' && !GIT_SUBMODULE_SAFE_ACTIONS.has(action);
        }
        return false;
      }
      return false;
    }
  };
  const mktempArgsCanCreateDirs = (from) => {
    const argTokens = [];
    let literal = false;
    let k = from;
    while (true) {
      const nr = nextNonRedir(k);
      if (nr.bad) return true;
      if (nr.done) break;
      const { k: cur, raw, first } = nr;
      if (!literal && tokenHasExp(raw, first)) return true;
      if (!literal && first.text === '--') literal = true;
      argTokens.push({ ...first, raw });
      k = cur + 1;
    }
    const parsed = parseMktempArgs(argTokens, tokEnv, { powershell });
    return parsed.isDir && !parsed.skip;
  };
  const cpArgsCanCreateDirs = (from) => {
    let k = from;
    while (true) {
      const nr = nextNonRedir(k);
      if (nr.bad) return true;
      if (nr.done) return false;
      const { k: cur, raw, first } = nr;
      if (tokenHasExp(raw, first)) return true;
      const ft = first.text;
      if (ft === '--') return false;
      if (isCpDirCreatingFlag(ft)) return true;
      k = cur + 1;
    }
  };
  const candidateCmdCanCreateDirs = (base, argStart) => {
    if (SHELLS.has(base)) return true;
    if (Object.hasOwn(WRAPPER_SPECS, base) && !WRAPPER_SPECS[base].keyword) return true;
    if (base === 'git') return gitArgsCanCreateDirs(argStart);
    if (base === 'mktemp') return mktempArgsCanCreateDirs(argStart);
    if (base === 'cp') return cpArgsCanCreateDirs(argStart);
    return DIR_CREATING_CMDS.has(base);
  };
  const initPos = !skipPositional && spec?.positional ? spec.positional : 0;
  const visited = new Set();
  const worklist = [];
  const push = (k, posLeft, endOfOpts) => {
    const key = `${k}:${posLeft}:${endOfOpts ? 1 : 0}`;
    if (visited.has(key)) return;
    visited.add(key);
    worklist.push({ k, posLeft, endOfOpts });
  };
  // Unknown option without '=' may consume either 0 or 1 following token.
  push(startIdx, initPos, false);
  if (unknownTakesVal && startIdx < rawWords.length) {
    const after = skipValueToken(startIdx);
    if (after === null) return true;
    push(after, initPos, false);
  }
  let steps = 0;
  while (worklist.length > 0) {
    if (++steps > MAX_WRAPPER_STATES) return true;
    const { k: curK, posLeft, endOfOpts } = worklist.pop();
    const nr = nextNonRedir(curK);
    if (nr.bad) return true;
    if (nr.done) continue;
    const { k, raw, res, first } = nr;
    const ft = first.text;
    const hasExp = rawWordHasExpansion(raw, { powershell }) || Boolean(first.dynamic || first.arith || first.paramOp || first.subs?.length);
    if (spec && !endOfOpts) {
      if (ft === '--') {
        push(k + 1, posLeft, true);
        continue;
      }
      if (spec.dashNumber && /^[-+]\d+$/.test(ft)) {
        push(k + 1, posLeft, false);
        continue;
      }
      if (hasExp && (!spec.acceptsAssign || !/^[A-Za-z_]\w*=/.test(ft))) return true;
      if (ft.startsWith('-') && ft !== '-') {
        if (ft.startsWith('--')) {
          const eq = ft.indexOf('=');
          const rawFlagName = eq >= 0 ? ft.slice(2, eq) : ft.slice(2);
          const flagName = resolveWrapperLongOpt(spec, rawFlagName) ?? rawFlagName;
          const fullFlag = `--${flagName}`;
          if (spec.split?.includes(fullFlag)) return true;
          if (eq < 0 && (spec.clear?.includes(fullFlag) || spec.noValLong?.includes(flagName))) {
            push(k + 1, posLeft, false);
            continue;
          }
          if (spec.optValLong?.includes(flagName)) {
            push(k + 1, posLeft, false);
            continue;
          }
          if (spec.long?.includes(flagName)) {
            if (eq >= 0) {
              push(k + 1, posLeft, false);
            } else {
              const after = skipValueToken(k + 1);
              if (after === null) return true;
              push(after, posLeft, false);
            }
            continue;
          }
          if (rejectUnknownOpts) continue;
          push(k + 1, posLeft, false);
          if (eq < 0) {
            const after = skipValueToken(k + 1);
            if (after === null) return true;
            push(after, posLeft, false);
          }
          continue;
        }
        let posLeftNext = posLeft;
        let extra = 0;
        let hitSplit = false;
        let hitUnknown = false;
        for (let j = 1; j < ft.length; j++) {
          const ch = ft[j];
          const sf = `-${ch}`;
          if (spec.split?.includes(sf)) { hitSplit = true; break; }
          if (spec.clear?.includes(sf) || spec.noValShort?.includes(ch)) continue;
          if (spec.short?.includes(ch)) {
            if ((wname === 'chrt' || wname === 'taskset' || wname === 'ionice') && ch === 'p') posLeftNext = 0;
            if (j + 1 === ft.length) extra = 1;
            break;
          }
          hitUnknown = true;
          break;
        }
        if (hitSplit) return true;
        if (hitUnknown) {
          if (rejectUnknownOpts) continue;
          push(k + 1, posLeftNext, false);
          const after = skipValueToken(k + 1);
          if (after === null) return true;
          push(after, posLeftNext, false);
        } else if (extra) {
          const after = skipValueToken(k + 1);
          if (after === null) return true;
          push(after, posLeftNext, false);
        } else {
          push(k + 1, posLeftNext, false);
        }
        continue;
      }
    }
    if (spec?.acceptsAssign && /^[A-Za-z_]\w*=/.test(ft)) {
      push(k + 1, posLeft, endOfOpts);
      continue;
    }
    if (posLeft > 0) {
      if (hasExp) return true;
      // For `timeout`, the single positional argument must be a duration (number, hex float, or inf/infinity);
      // if an unknown option ate the real duration, a command name like `git` cannot be a valid timeout interval.
      if (wname === 'timeout' && !/^\s*[+-]?(?:\d|\.|inf(?:inity)?(?:[smhd]|$))/i.test(ft)) continue;
      push(k + 1, posLeft - 1, true);
      continue;
    }
    if (hasExp) return true;
    for (const t of res.tokens) {
      if (t.type !== 'word') continue;
      if (isRedirToken(t)) break;
      if (t.dynamic || t.arith || t.paramOp || t.subs?.length) return true;
      const base = path.basename(t.text).toLowerCase().replace(/\.exe$/, '');
      if (candidateCmdCanCreateDirs(base, k + 1)) return true;
    }
  }
  return false;
}

function hasNonSubExpansion(raw, { powershell = false } = {}) {
  const s = String(raw ?? '');
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") {
      if (c === "'") q = '';
      continue;
    }
    if (q === '"') {
      if (powershell) {
        if (c === '`' && i + 1 < s.length) { i++; continue; }
      } else if (c === '\\' && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
        i++;
        continue;
      }
      if (c === '"') { q = ''; continue; }
      if (c === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
        i = readBalancedRaw(s, i + 2, '(', ')') - 1;
        continue;
      }
      if (c === '$' || (!powershell && c === '`')) return true;
      continue;
    }
    if (powershell) {
      if (c === '`' && i + 1 < s.length) { i++; continue; }
    } else if (c === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
      i = readBalancedRaw(s, i + 2, '(', ')') - 1;
      continue;
    }
    if (c === '$' || (!powershell && c === '`')) return true;
  }
  return false;
}

// Lightweight non-recursive check used past the analysis depth limit: returns true ONLY when
// every command in the remaining snippet (and nested $(...) substitutions within a bounded
// worklist) is a benign non-dir-creating builtin with no wrappers, dynamic invocations, or odd syntax.
function isBenignDepthSnippet(command, { powershell = false } = {}) {
  const worklist = [String(command ?? '')];
  let steps = 0;
  while (worklist.length > 0) {
    if (++steps > MAX_BENIGN_DEPTH_STEPS) return false;
    const src = worklist.pop();
    if (!src.trim()) continue;
    const full = tokenize(src, { env: {}, powershell, strict: true });
    if (full.unterminated || full.heredocOpen || full.heredocExpands || full.heredocOdd || full.comment) return false;
    const segs = splitRawSegments(src, { powershell });
    for (const { words: rawWords, op } of segs) {
      if (op === '(' || op === ')') return false;
      if (!rawWords.length) continue;
      const expanded = [];
      for (const raw of rawWords) {
        const res = tokenize(raw, { env: {}, powershell, strict: true });
        if (res.unterminated || res.heredocOpen || res.heredocExpands || res.heredocOdd || res.comment) return false;
        const toks = res.tokens.filter((t) => t.type === 'word');
        for (const t of toks) {
          if (t.arith || t.paramOp) return false;
          if (hasNonSubExpansion(raw, { powershell })) return false;
          if (t.dynamic && !t.subs?.length) return false;
          for (const sub of t.subs ?? []) {
            if (worklist.length >= MAX_BENIGN_DEPTH_STEPS) return false;
            worklist.push(sub);
          }
          expanded.push(t);
        }
      }
      const words = stripRedirs(expanded);
      if (!words.length) continue;
      const cmd = words[0];
      if (isWordDynamic(cmd)) return false;
      const name = path.basename(cmd.text).toLowerCase().replace(/\.exe$/, '');
      if (!BENIGN_DEPTH_CMDS.has(name)) return false;
      if (name === 'printf' && words.slice(1).some((w) => w.text === '-v' || w.text.startsWith('-v'))) return false;
    }
  }
  return true;
}

/**
 * Analyze dirs `command` would newly create, best effort, tracking `{ env, cwd }` per reachable branch.
 * `uncertain` is non-null when tracked state overflowed, nesting depth exceeded the analysis limit before checking a dir-creating command (`mktemp -d`, `mkdir`, `git clone`, `cp -r`, `new-item`), or a `mktemp -d` destination could not be resolved against `curEnv` (`unresolved-target`).
 * `mktemp`: 'include' (default), 'exclude', or 'only'.
 */
export function analyzeDirsCreatedBy(command, { cwd = process.cwd(), pwd, env = process.env, powershell = false, depth = 0, mktemp = 'include', overflow = false } = {}) {
  const out = [];
  if (depth > 3) {
    const benign = isBenignDepthSnippet(command, { powershell });
    return benign ? { dirs: out, uncertain: null } : { dirs: out, uncertain: 'depth-limit', uncertainReason: 'state-overflow' };
  }
  const segs = splitRawSegments(command, { powershell });
  const expandWord = (raw, envObj) => {
    const rawExp = rawWordHasExpansion(raw, { powershell });
    return tokenize(raw, { env: tokenizeEnv(envObj), powershell }).tokens
      .filter((t) => t.type === 'word')
      .map((t) => (rawExp ? { ...t, rawExp: true, raw } : { ...t, raw }));
  };
  const initDir = cwd === null ? null : (path.isAbsolute(msysToWin(cwd)) ? msysToWin(cwd) : path.resolve(msysToWin(cwd)));
  const initPwd = cwd === null ? null : (pwd === undefined ? path.resolve(initDir) : (pwd === null ? null : path.resolve(msysToWin(pwd))));
  const initPhysical = initDir === null ? null : real(initDir);
  const initOverflow = initPhysical === null ? mergeOverflow(overflow, { cwd: true }) : cloneOverflow(overflow);
  let succ = { states: [{ env, cwd: initPhysical, pwd: initPwd }], overflow: initOverflow };
  let fail = { states: [], overflow: emptyOverflow() };
  let prevOp = null;
  let uncertain = null;
  let uncertainReason = null;
  const markUncertain = (label, reason = 'state-overflow') => { if (!uncertain) { uncertain = label; uncertainReason = reason; } };
  const stack = [];
  const at = (base, w) => (!w || w.dynamic || !w.text || (base === null && !path.isAbsolute(w.text)) ? null : joinRaw(base, msysToWin(w.text)));
  const pushSubshell = () => {
    const subIn = prevOp === '&&' ? succ : prevOp === '||' ? fail : mergeStateSets(fail, succ);
    stack.push({ prevOp, succ, fail, subIn });
    succ = subIn;
    fail = { states: [], overflow: emptyOverflow() };
    prevOp = null;
  };
  const popSubshell = () => {
    const frame = stack.pop();
    // Subshell env/cwd changes stay isolated; its exit status is unknown so it may feed either && or ||.
    if (frame.prevOp === '&&') {
      succ = frame.subIn;
      fail = mergeStateSets(frame.fail, frame.subIn);
    } else if (frame.prevOp === '||') {
      succ = mergeStateSets(frame.succ, frame.subIn);
      fail = frame.subIn;
    } else {
      succ = frame.subIn;
      fail = frame.subIn;
    }
  };
  for (const { words: rawWords, op } of segs) {
    if (!rawWords.length) {
      if (op === '(') {
        pushSubshell();
      } else if (op === ')' && stack.length) {
        popSubshell();
        prevOp = op;
      } else if (op !== '\n' || (prevOp !== '&&' && prevOp !== '||')) {
        prevOp = op;
      }
      continue;
    }
    const inSet = prevOp === '&&'
      ? succ
      : prevOp === '||'
        ? fail
        : mergeStateSets(fail, succ);
    const inOv = cloneOverflow(inSet.overflow);
    const inOvAny = hasOverflow(inOv);
    const allOrVsHome = inOv.allEnv || inOv.vars.has('VIBESQUAD_HOME');
    const anyDynamicUncertain = (words) => words.some((w) => wordDependsOnOverflow(w, inOv));
    const nextSucc = [];
    const nextSuccOvs = [];
    const nextFail = [];
    const nextFailOvs = [];
    const segSeen = new Set();
    const emit = (p) => { if (p && !segSeen.has(p)) { segSeen.add(p); out.push(p); } };
    const add = (p) => { if (p && !exists(p)) emit(p); };
    const scanSubs = (word, subDir, subPwd, subEnv) => {
      if (!word.subs?.length) return false;
      const subOv = subDir === null ? mergeOverflow(inOv, { cwd: true }) : inOv;
      for (const sub of word.subs) {
        const subRes = analyzeDirsCreatedBy(sub, { cwd: subDir, pwd: subPwd, env: subEnv, depth: depth + 1, mktemp, overflow: subOv });
        for (const p of subRes.dirs) emit(p);
        if (subRes.uncertain) markUncertain(subRes.uncertain, subRes.uncertainReason);
      }
      return true;
    };
    for (const cur of inSet.states) {
      const curEnv = cur.env;
      const curDir = cur.cwd;
      const curPwd = cur.pwd;
      let idx = 0;
      let segEnv = curEnv;
      let segDir = curDir;
      let segPwd = curPwd;
      let segOv = cloneOverflow(inOv);
      let hasSubs = false;
      let inlineTmpdirOverride = false;
      let inlineTmpdirExp = false;
      let sawWrapper = false;
      let queryOnly = false;
      let handledBySplit = false;
      let wrapperUnknownRoot = false;
      let wrapperUnknownCwd = false;
      let wrapperUnknownEnv = false;
      const prefixWords = [];
      const consumePrefixRedir = (envForRedir) => {
        if (REDIR_STANDALONE.test(redirText(expandWord(rawWords[idx], envForRedir)[0]))) {
          if (idx + 1 < rawWords.length) {
            for (const rw of expandWord(rawWords[idx + 1], envForRedir)) {
              if (scanSubs(rw, segDir, segPwd, envForRedir)) hasSubs = true;
            }
          }
          idx += 2;
        } else {
          idx += 1;
        }
      };
      const applyWrapperContextFlags = (spec, flag) => {
        if (spec.unknownRoot?.includes(flag)) {
          wrapperUnknownRoot = true;
          wrapperUnknownCwd = true;
          segDir = null;
          segPwd = null;
          segOv.cwd = true;
          segOv.root = true;
        }
        if (spec.unknownCwd?.includes(flag)) {
          wrapperUnknownCwd = true;
          segDir = null;
          segPwd = null;
          segOv.cwd = true;
        }
        if (spec.unknownEnv?.includes(flag)) {
          wrapperUnknownEnv = true;
          segEnv = {};
          segOv.vars.add('TMPDIR');
          segOv.vars.add('TEMP');
          segOv.vars.add('TMP');
          segOv.vars.add('HOME');
          inlineTmpdirOverride = false;
          inlineTmpdirExp = false;
        }
      };
      const applyWrapperChdir = (valWord) => {
        if (wrapperUnknownCwd) return;
        if (!valWord || valWord.dynamic || !valWord.text) {
          segDir = null;
          segPwd = null;
          return;
        }
        const operand = msysToWin(expandHome(valWord.text, curEnv));
        const base = path.isAbsolute(operand) ? operand : segDir === null ? null : joinRaw(segDir, operand);
        segDir = base === null ? null : real(base);
        segPwd = segDir;
        if (isAbsoluteFixedWord(valWord) && segOv.cwd) segOv.cwd = false;
      };
      const applyWrapperUnset = (valWord) => {
        if (!valWord || valWord.dynamic || !valWord.text) {
          markUncertain('env -u', 'unresolved-context');
          return;
        }
        if (TRACKED_ENV_VARS.has(valWord.text)) {
          const next = { ...segEnv };
          delete next[valWord.text];
          segEnv = next;
          if (valWord.text === 'TMPDIR' && !wrapperUnknownEnv) {
            inlineTmpdirOverride = true;
            inlineTmpdirExp = false;
          }
        }
      };
      const applyWrapperClear = () => {
        segEnv = {};
        if (!wrapperUnknownEnv) {
          inlineTmpdirOverride = true;
          inlineTmpdirExp = false;
        }
      };
      const applyWrapperSplit = (valWord) => {
        if (!valWord || valWord.dynamic || !valWord.text) {
          markUncertain('env -S', 'unresolved-context');
          handledBySplit = true;
          return;
        }
        // Reject GNU env -S backslash escapes beyond literal quote/backslash escapes (e.g. \s, \t, \c, \_).
        if (/\\[^\\'"]/.test(valWord.text) || depth >= 3) {
          markUncertain('env -S', depth >= 3 && !/\\[^\\'"]/.test(valWord.text) ? 'state-overflow' : 'unresolved-context');
          handledBySplit = true;
          return;
        }
        const trailing = [];
        for (let k = idx; k < rawWords.length; k++) {
          const raw = rawWords[k];
          const exp = expandWord(raw, curEnv);
          if (exp.some((t) => t.dynamic) || (segEnv !== curEnv && rawWordHasExpansion(raw, { powershell }))) {
            if (exp.length === 1 && !exp[0].dynamic) {
              trailing.push(`'${exp[0].text.replace(/'/g, `'\\''`)}'`);
            } else {
              markUncertain('env -S', 'unresolved-context');
              handledBySplit = true;
              return;
            }
          } else {
            trailing.push(raw);
          }
        }
        const splitCmd = [valWord.text, ...trailing].join(' ');
        const subOv = segDir === null ? mergeOverflow(segOv, { cwd: true }) : segOv;
        const subRes = analyzeDirsCreatedBy(splitCmd, { cwd: segDir, pwd: segPwd, env: segEnv, depth: depth + 1, mktemp, overflow: subOv });
        for (const p of subRes.dirs) emit(p);
        if (subRes.uncertain) markUncertain(subRes.uncertain, subRes.uncertainReason);
        handledBySplit = true;
      };
      const applyWrapperValFlag = (wname, spec, flag, valWord) => {
        applyWrapperContextFlags(spec, flag);
        if (spec.chdir?.includes(flag)) applyWrapperChdir(valWord);
        else if (spec.unset?.includes(flag)) applyWrapperUnset(valWord);
        else if (spec.split?.includes(flag)) applyWrapperSplit(valWord);
      };
      while (idx < rawWords.length && !handledBySplit && !queryOnly) {
        const toks = expandWord(rawWords[idx], segEnv);
        if (!toks.length) { idx++; continue; }
        const w = toks[0];
        if (isRedirToken(w)) {
          consumePrefixRedir(segEnv);
          continue;
        }
        if (/^[A-Za-z_]\w*=/.test(w.text)) {
          if (scanSubs(w, segDir, segPwd, segEnv)) hasSubs = true;
          if (/^TMPDIR=/.test(w.text)) {
            inlineTmpdirOverride = true;
            inlineTmpdirExp = isWordDynamic(w);
          }
          segEnv = assignTrackedEnv(segEnv, w);
          prefixWords.push(w);
          idx++;
          continue;
        }
        const wname = path.basename(w.text).toLowerCase().replace(/\.exe$/, '');
        const spec = Object.hasOwn(WRAPPER_SPECS, wname) ? WRAPPER_SPECS[wname] : null;
        if (!spec || (spec.keyword && w.quoted)) break;
        sawWrapper = true;
        if (scanSubs(w, segDir, segPwd, curEnv)) hasSubs = true;
        prefixWords.push(w);
        idx++;
        if (spec.keyword) continue;
        // Parse wrapper options before advancing to the wrapped command.
        let sawEndOfOpts = false;
        let skipPidOnly = false;
        while (idx < rawWords.length && !handledBySplit && !queryOnly) {
          const otoks = expandWord(rawWords[idx], curEnv);
          if (!otoks.length) { idx++; continue; }
          const ow = otoks[0];
          if (isRedirToken(ow)) {
            consumePrefixRedir(curEnv);
            continue;
          }
          if (scanSubs(ow, segDir, segPwd, curEnv)) hasSubs = true;
          const ot = ow.text;
          if (sawEndOfOpts) {
            if (spec.acceptsAssign && /^[A-Za-z_]\w*=/.test(ot)) {
              const eq = ot.indexOf('=');
              const k = ot.slice(0, eq);
              const v = ow.dynamic ? null : ow.quoted ? ot.slice(eq + 1) : expandHome(ot.slice(eq + 1), curEnv);
              if (k === 'TMPDIR' && !wrapperUnknownEnv) {
                inlineTmpdirOverride = true;
                inlineTmpdirExp = isWordDynamic(ow);
              }
              if (TRACKED_ENV_VARS.has(k)) segEnv = { ...segEnv, [k]: v };
              idx++;
              continue;
            }
            break;
          }
          if (ot === '--') {
            sawEndOfOpts = true;
            idx++;
            continue;
          }
          if (spec.dashNumber && /^[-+]\d+$/.test(ot)) {
            idx++;
            continue;
          }
          if (ow.dynamic && (!spec.acceptsAssign || !/^[A-Za-z_]\w*=/.test(ot))) {
            if (wname === 'timeout' && spec.positional === 1 && isSafeOptVal(rawWords[idx], ow, { powershell })) {
              if (wrapperRestCanCreateDirs(rawWords, idx + 1, curEnv, { wname, spec, rejectUnknownOpts: true, powershell })) {
                markUncertain(wname, 'unresolved-context');
                for (let k = idx + 1; k < rawWords.length; k++) {
                  for (const rw of expandWord(rawWords[k], curEnv)) {
                    if (scanSubs(rw, segDir, segPwd, curEnv)) hasSubs = true;
                  }
                }
                handledBySplit = true;
              }
              break;
            }
            markUncertain(wname, 'unresolved-context');
            handledBySplit = true;
            break;
          }
          if (!ot.startsWith('-') || ot === '-') {
            if (spec.acceptsAssign && /^[A-Za-z_]\w*=/.test(ot)) {
              const eq = ot.indexOf('=');
              const k = ot.slice(0, eq);
              const v = ow.dynamic ? null : ow.quoted ? ot.slice(eq + 1) : expandHome(ot.slice(eq + 1), curEnv);
              if (k === 'TMPDIR' && !wrapperUnknownEnv) {
                inlineTmpdirOverride = true;
                inlineTmpdirExp = isWordDynamic(ow);
              }
              if (TRACKED_ENV_VARS.has(k)) segEnv = { ...segEnv, [k]: v };
              idx++;
              continue;
            }
            break;
          }
          idx++;
          if (ot.startsWith('--')) {
            const eq = ot.indexOf('=');
            const rawFlagName = eq >= 0 ? ot.slice(2, eq) : ot.slice(2);
            const flagName = resolveWrapperLongOpt(spec, rawFlagName) ?? rawFlagName;
            const fullFlag = `--${flagName}`;
            if (eq < 0 && spec.clear?.includes(fullFlag)) {
              applyWrapperClear();
              continue;
            }
            if (eq < 0 && spec.noValLong?.includes(flagName)) {
              applyWrapperContextFlags(spec, fullFlag);
              continue;
            }
            if (spec.optValLong?.includes(flagName)) {
              applyWrapperContextFlags(spec, fullFlag);
              continue;
            }
            if (spec.long?.includes(flagName)) {
              let valWord;
              if (eq >= 0) {
                valWord = { ...ow, text: ot.slice(eq + 1) };
              } else if (idx < rawWords.length) {
                const vtoks = expandWord(rawWords[idx], curEnv);
                valWord = vtoks[0] ?? null;
                if (valWord && scanSubs(valWord, segDir, segPwd, curEnv)) hasSubs = true;
                idx++;
              } else {
                valWord = null;
              }
              applyWrapperValFlag(wname, spec, fullFlag, valWord);
              continue;
            }
            if (wrapperRestCanCreateDirs(rawWords, idx, curEnv, { wname, spec, skipPositional: skipPidOnly, unknownTakesVal: eq < 0, powershell })) {
              markUncertain(wname, 'unresolved-context');
            }
            for (let k = idx; k < rawWords.length; k++) {
              for (const rw of expandWord(rawWords[k], curEnv)) {
                if (scanSubs(rw, segDir, segPwd, curEnv)) hasSubs = true;
              }
            }
            handledBySplit = true;
            break;
          }
          // Short option or combined short option cluster (e.g. -iC dir, -oL, -pv).
          for (let j = 1; j < ot.length; j++) {
            const ch = ot[j];
            const sf = `-${ch}`;
            if (spec.queryShort?.includes(ch)) {
              queryOnly = true;
              break;
            }
            if (spec.clear?.includes(sf)) {
              applyWrapperClear();
              continue;
            }
            if (spec.noValShort?.includes(ch)) {
              applyWrapperContextFlags(spec, sf);
              continue;
            }
            if (spec.short?.includes(ch)) {
              if ((wname === 'chrt' || wname === 'taskset' || wname === 'ionice') && ch === 'p') skipPidOnly = true;
              const rest = ot.slice(j + 1);
              let valWord;
              if (rest) {
                valWord = { ...ow, text: rest };
              } else if (idx < rawWords.length) {
                const vtoks = expandWord(rawWords[idx], curEnv);
                valWord = vtoks[0] ?? null;
                if (valWord && scanSubs(valWord, segDir, segPwd, curEnv)) hasSubs = true;
                idx++;
              } else {
                valWord = null;
              }
              applyWrapperValFlag(wname, spec, sf, valWord);
              break;
            }
            if (wrapperRestCanCreateDirs(rawWords, idx, curEnv, { wname, spec, skipPositional: skipPidOnly, unknownTakesVal: true, powershell })) {
              markUncertain(wname, 'unresolved-context');
            }
            for (let k = idx; k < rawWords.length; k++) {
              for (const rw of expandWord(rawWords[k], curEnv)) {
                if (scanSubs(rw, segDir, segPwd, curEnv)) hasSubs = true;
              }
            }
            handledBySplit = true;
            break;
          }
        }
        if (handledBySplit || queryOnly) break;
        if (spec.acceptsAssign && sawEndOfOpts) {
          // Already consumed NAME=VALUE after -- inside the inner loop.
        }
        if (spec.positional && !skipPidOnly) {
          for (let p = 0; p < spec.positional && idx < rawWords.length; p++) {
            const ptoks = expandWord(rawWords[idx], curEnv);
            for (const pw of ptoks) if (scanSubs(pw, segDir, segPwd, curEnv)) hasSubs = true;
            idx++;
          }
        }
      }
      if (handledBySplit) {
        nextSucc.push({ env: curEnv, cwd: curDir, pwd: curPwd });
        nextSuccOvs.push(cloneOverflow(inOv));
        nextFail.push(cur);
        nextFailOvs.push(cloneOverflow(inOv));
        continue;
      }
      if (queryOnly) {
        for (let i = idx; i < rawWords.length; i++) {
          for (const rw of expandWord(rawWords[i], curEnv)) {
            if (scanSubs(rw, segDir, segPwd, curEnv)) hasSubs = true;
          }
        }
        nextSucc.push({ env: curEnv, cwd: curDir, pwd: curPwd });
        nextSuccOvs.push(cloneOverflow(inOv));
        if (hasSubs) {
          nextFail.push(cur);
          nextFailOvs.push(cloneOverflow(inOv));
        }
        continue;
      }
      const cmdToks = idx < rawWords.length ? expandWord(rawWords[idx], curEnv) : [];
      const cmdHasExp = cmdToks.some(isWordDynamic);
      const name = cmdToks.length ? path.basename(cmdToks[0].text).toLowerCase().replace(/\.exe$/, '') : '';
      const ws = [...cmdToks];
      for (let i = idx + 1; i < rawWords.length; i++) ws.push(...expandWord(rawWords[i], curEnv));
      for (const w of ws) {
        if (scanSubs(w, segDir, segPwd, curEnv)) hasSubs = true;
      }
      let args = stripRedirs(ws.slice(1));
      const origArgs = args;
      let branchEnv = curEnv;
      let branchCwd = curDir;
      let branchPwd = curPwd;
      let branchCanFail = true;
      let succOv = cloneOverflow(inOv);
      let failOv = cloneOverflow(inOv);
      const effOv = segOv;
      const effOvAny = hasOverflow(effOv);
      const effOvReason = effOv.stateOverflow ? 'state-overflow' : 'unresolved-context';
      const effAllOrVsHome = effOv.allEnv || effOv.vars.has('VIBESQUAD_HOME');
      const effAnyDynamicUncertain = (words) => words.some((w) => wordDependsOnOverflow(w, effOv));
      if (!name) {
        if (prefixWords.length && !sawWrapper) {
          branchEnv = segEnv;
          branchCanFail = hasSubs;
          if (!inOv.allEnv) {
            const clearedVars = new Set();
            for (const w of prefixWords) {
              const m = /^([A-Za-z_]\w*)=/.exec(w.text);
              if (!m || !TRACKED_ENV_VARS.has(m[1])) continue;
              if (!isWordDynamic(w)) clearedVars.add(m[1]);
              else clearedVars.delete(m[1]);
            }
            for (const k of clearedVars) succOv.vars.delete(k);
          }
        }
      } else if (name === 'export') {
        // In Bash, all export operands expand against the pre-command environment before any assignment applies.
        let expEnv = curEnv;
        const clearedVars = new Set();
        for (const w of args) {
          const m = /^([A-Za-z_]\w*)=/.exec(w.text);
          if (!m) continue;
          expEnv = assignTrackedEnv(expEnv, w);
          if (!inOv.allEnv && TRACKED_ENV_VARS.has(m[1])) {
            if (!isWordDynamic(w)) clearedVars.add(m[1]);
            else clearedVars.delete(m[1]);
          }
        }
        for (const k of clearedVars) succOv.vars.delete(k);
        branchEnv = expEnv;
        branchCanFail = hasSubs;
      } else if (name === 'unset') {
        let unsetFuncs = false;
        let literal = false;
        let expEnv = curEnv;
        for (const w of args) {
          if (!literal && w.text === '--') { literal = true; continue; }
          if (!literal && w.text === '-f') { unsetFuncs = true; continue; }
          if (!literal && w.text === '-v') { unsetFuncs = false; continue; }
          if (!unsetFuncs && TRACKED_ENV_VARS.has(w.text)) {
            const next = { ...expEnv };
            delete next[w.text];
            expEnv = next;
            if (!inOv.allEnv && !isWordDynamic(w)) succOv.vars.delete(w.text);
          }
        }
        branchEnv = expEnv;
        branchCanFail = hasSubs;
      } else if (CD.has(name)) {
        const physical = cdUsesPhysical(args);
        const target = operands(args)[0];
        const operand = target ? msysToWin(target.text) : msysToWin(curEnv.HOME || os.homedir());
        if (target && (target.dynamic || !target.text)) {
          branchPwd = null;
          branchCwd = null;
        } else if (physical) {
          const base = path.isAbsolute(operand) ? operand : curDir === null ? null : joinRaw(curDir, operand);
          branchCwd = base === null ? null : real(base);
          branchPwd = branchCwd;
        } else {
          const base = path.isAbsolute(operand) ? path.resolve(operand) : curPwd === null ? null : path.resolve(curPwd, operand);
          branchPwd = base;
          branchCwd = base === null ? null : real(base);
        }
        const cdFixedAbs = Boolean(target && !cmdHasExp && !origArgs.some(isWordDynamic) && !hasSubs && isAbsoluteFixedWord(target));
        branchCanFail = true;
        if (cdFixedAbs) {
          succOv.cwd = false;
          if (isAccessibleDir(branchCwd)) {
            failOv.cwd = false;
            if (inOv.cwd) branchCanFail = false;
          }
        }
      } else if (name === 'mktemp') {
        // mktemp randomizes the basename inside its parent dir, so an existing file/dir/symlink at the literal template path does not skip creation.
        if (mktemp !== 'exclude') {
          if (effOvAny && mktempDependsOnOverflow(args, { env: segEnv, cmdHasExp, inlineTmpdirOverride, inlineTmpdirExp, overflow: effOv, powershell })) markUncertain('mktemp -d', effOvReason);
          const { targets, unresolved } = analyzeMktempTargets(args, segDir, segEnv, at, { powershell });
          if (unresolved) markUncertain('unresolved-target', 'unresolved-target');
          for (const p of targets) if (p) emit(p);
        }
      } else if (SHELLS.has(name)) {
        const i = args.findIndex((w) => /^-[A-Za-z]*c$/.test(w.text));
        if (i >= 0 && args[i + 1]) {
          if ((effOvAny || segDir === null) && (cmdHasExp || isWordDynamic(args[i + 1]))) markUncertain(name, effOvReason);
          else if (depth >= 3) markUncertain('depth-limit', 'state-overflow');
          else {
            const subOv = segDir === null ? mergeOverflow(effOv, { cwd: true }) : effOv;
            const subRes = analyzeDirsCreatedBy(args[i + 1].text, { cwd: segDir, pwd: segPwd, env: segEnv, depth: depth + 1, mktemp, overflow: subOv });
            for (const p of subRes.dirs) emit(p);
            if (subRes.uncertain) markUncertain(subRes.uncertain, subRes.uncertainReason);
          }
        }
      } else if (mktemp !== 'only') {
        if (name === 'mkdir' || name === 'md') {
          const ops = operands(args, VALUE_OPTS.mkdir).filter((w) => !/^-/.test(w.text));
          if (effOvAny && ops.length && (effAllOrVsHome || effOv.root || cmdHasExp || effAnyDynamicUncertain(origArgs) || (effOv.cwd && ops.some((w) => !isAbsoluteFixedWord(w))))) markUncertain(name, effOvReason);
          for (const w of ops) add(at(segDir, w));
        } else if (name === 'git') {
          let base = segDir;
          let baseIsFixed = false;
          let gitFlagDynamic = false;
          while (args.length && args[0].text.startsWith('-')) {
            if (wordDependsOnOverflow(args[0], effOv)) gitFlagDynamic = true;
            if (args[0].text === '-C') {
              const cArg = args[1];
              if (wordDependsOnOverflow(cArg, effOv)) { gitFlagDynamic = true; baseIsFixed = false; }
              else if (isAbsoluteFixedWord(cArg)) baseIsFixed = true;
              base = at(base, cArg);
              args = args.slice(2);
            } else if (args[0].text === '-c') {
              if (wordDependsOnOverflow(args[1], effOv)) gitFlagDynamic = true;
              args = args.slice(2);
            } else {
              args = args.slice(1);
            }
          }
          if (args[0]?.text === 'clone') {
            const cloneArgs = args.slice(1);
            const [url, dest] = operands(cloneArgs, VALUE_OPTS.clone);
            if (effOvAny) {
              const destFixed = dest ? isAbsoluteFixedWord(dest) || (baseIsFixed && !isWordDynamic(dest)) : (baseIsFixed && Boolean(url) && !isWordDynamic(url));
              if (effAllOrVsHome || effOv.root || cmdHasExp || gitFlagDynamic || effAnyDynamicUncertain(cloneArgs) || (effOv.cwd && !destFixed)) markUncertain('git clone', effOvReason);
            }
            const derived = url && !url.dynamic ? url.text.replace(/[\\/]+$/, '').split(/[\\/:]/).pop().replace(/\.git$/i, '') : '';
            add(at(base, dest ?? (derived ? { text: derived } : null)));
          }
        } else if (name === 'cp' || name === 'copy-item') {
          const recursive = args.some((w) => (name === 'cp' ? /^(-[A-Za-z]*[rRa][A-Za-z]*|--recursive|--archive)$/.test(w.text) : /^-rec/i.test(w.text)));
          if (recursive) {
            const flag = args.findIndex((w) => /^(-t|--target-directory|-Destination)$/i.test(w.text));
            const eq = args.find((w) => w.text.startsWith('--target-directory='));
            let dest = eq ? { ...eq, text: eq.text.slice('--target-directory='.length) } : flag >= 0 ? args[flag + 1] : null;
            if (flag >= 0) args = args.filter((_, i) => i !== flag && i !== flag + 1);
            const ops = operands(args.filter((w) => w !== eq), VALUE_OPTS.cp);
            if (!dest) dest = ops.pop();
            const to = at(segDir, dest);
            if (effOvAny) {
              const destFixed = isAbsoluteFixedWord(dest);
              const srcFixed = !to || !exists(to) || ops.every(isAbsoluteFixedWord);
              if (effAllOrVsHome || effOv.root || cmdHasExp || effAnyDynamicUncertain(origArgs) || (effOv.cwd && (!destFixed || !srcFixed))) markUncertain(name, effOvReason);
            }
            if (to && !exists(to)) add(to);
            else if (to) for (const src of ops) {
              const from = at(segDir, src);
              try { if (statSync(from).isDirectory() && !/[\\/]\.?$/.test(src.text)) add(path.join(to, path.basename(from))); } catch { /* unknown source */ }
            }
          }
        } else if (name === 'new-item' && args.some((w) => /^directory$/i.test(w.text))) {
          const i = args.findIndex((w) => /^-path$/i.test(w.text));
          const target = i >= 0 ? args[i + 1] : operands(args, new Set(['-ItemType', '-Name']))[0];
          if (effOvAny && (effAllOrVsHome || effOv.root || cmdHasExp || effAnyDynamicUncertain(origArgs) || (effOv.cwd && !isAbsoluteFixedWord(target)))) markUncertain(name, effOvReason);
          add(at(segDir, target));
        }
      }
      nextSucc.push({ env: branchEnv, cwd: branchCwd, pwd: branchPwd });
      nextSuccOvs.push(succOv);
      if (branchCanFail) {
        nextFail.push(cur);
        nextFailOvs.push(failOv);
      }
    }
    const segSucc = mergeStateSets({
      states: nextSucc,
      overflow: nextSucc.length ? mergeOverflow(...nextSuccOvs) : emptyOverflow(),
    });
    const segFail = mergeStateSets({
      states: nextFail,
      overflow: nextFail.length ? mergeOverflow(...nextFailOvs) : emptyOverflow(),
    });
    if (prevOp === '&&') {
      succ = segSucc;
      fail = mergeStateSets(fail, segFail);
    } else if (prevOp === '||') {
      succ = mergeStateSets(succ, segSucc);
      fail = segFail;
    } else {
      succ = segSucc;
      fail = segFail;
    }
    if (op === '(') {
      prevOp = op;
      pushSubshell();
    } else if (op === ')' && stack.length) {
      popSubshell();
      prevOp = op;
    } else {
      prevOp = op;
    }
  }
  return uncertain ? { dirs: out, uncertain, uncertainReason } : { dirs: out, uncertain: null };
}

/** Absolute dirs `command` would newly create, best effort. `mktemp`: 'include' (default), 'exclude', or 'only'. */
export function dirsCreatedBy(command, opts = {}) {
  return analyzeDirsCreatedBy(command, opts).dirs;
}

/** `p` with symlinks resolved component-by-component (including dangling symlinks, bounded by `maxHops`), so a link inside a managed root cannot stand for what it points at. */
function real(p, maxHops = MAX_SYMLINK_HOPS) {
  const abs = path.isAbsolute(p) ? p : path.resolve(p);
  const sepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const root = path.parse(abs).root;
  let cur = root;
  const queue = abs.slice(root.length).split(sepRe).filter((seg) => seg && seg !== '.');
  let hops = 0;

  // Walk the RAW components (no lexical `..` collapse) so symlinks are followed before any `..` applies.
  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === '.') continue;
    if (seg === '..') {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, seg);
    let st;
    try {
      st = lstatSync(next);
    } catch {
      cur = next;
      while (queue.length > 0) {
        const rest = queue.shift();
        if (!rest || rest === '.') continue;
        if (rest === '..') cur = path.dirname(cur);
        else cur = path.join(cur, rest);
      }
      break;
    }
    if (st.isSymbolicLink()) {
      if (hops >= maxHops) {
        cur = path.join(next, ...queue);
        break;
      }
      hops++;
      let target;
      try {
        target = readlinkSync(next);
      } catch {
        cur = path.join(next, ...queue);
        break;
      }
      const tTarget = msysToWin(target);
      if (path.isAbsolute(tTarget)) {
        const tRoot = path.parse(tTarget).root;
        cur = tRoot;
        queue.unshift(...tTarget.slice(tRoot.length).split(sepRe).filter((s) => s && s !== '.'));
      } else {
        queue.unshift(...tTarget.split(sepRe).filter((s) => s && s !== '.'));
      }
      continue;
    }
    cur = next;
  }
  try {
    return realpathSync.native(cur);
  } catch {
    return cur;
  }
}

function hasCheckout(dir) {
  const dotGit = path.join(dir, '.git');
  try {
    const entry = statSync(dotGit);
    let gitDir = dotGit;
    if (entry.isFile()) {
      // Linked worktrees and separate Git directories use a gitfile.
      const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(dotGit, 'utf8'));
      if (!match) return false;
      gitDir = path.resolve(dir, match[1]);
    } else if (!entry.isDirectory()) {
      return false;
    }
    // Codex can leave an empty .git directory at a shared temp root.
    return statSync(path.join(gitDir, 'HEAD')).isFile();
  } catch {
    return false;
  }
}

const DIR_GUARD_EXTRA_POSIX_TEMP_ROOTS = Object.freeze(['/dev/shm']);

/** Shared system temp roots excluded from dir-guard's checkout exemption (reuses git-guard's roots plus POSIX /dev/shm). */
export function dirGuardSharedTempRootsOf({ platform = process.platform, home } = {}) {
  const roots = sharedTempRootsOf({ platform, home });
  if (platform !== 'win32') roots.push(...DIR_GUARD_EXTRA_POSIX_TEMP_ROOTS);
  return roots;
}

const SAFE_CODEX_WRITER_LEAF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/**
 * True only for strict subdirectories inside a Codex writer's own already-provisioned runner-owned temp leaf
 * (`$HOME/.vs-codex-tmp/<agentId>/...`). The parent (`$HOME/.vs-codex-tmp`) and leaf itself are NOT worker-writable
 * managed roots (idea-4120b H1).
 */
function isOwnCodexWriterTempSubdir(at, home, env) {
  const granted = typeof env?.VS_TEST_TMPDIR === 'string' ? env.VS_TEST_TMPDIR.trim() : '';
  if (!granted || !path.isAbsolute(granted)) return false;
  const parent = path.resolve(codexWriterTempRoot(home));
  const grantedAbs = path.resolve(granted);
  if (path.dirname(grantedAbs) !== parent) return false;
  const leaf = path.basename(grantedAbs);
  if (!SAFE_CODEX_WRITER_LEAF_RE.test(leaf) || leaf.includes('..')) return false;
  try {
    const parentSt = lstatSync(parent);
    const leafSt = lstatSync(grantedAbs);
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) return false;
    if (leafSt.isSymbolicLink() || !leafSt.isDirectory()) return false;
    if (process.platform !== 'win32' && ((parentSt.mode & 0o777) !== 0o700 || (leafSt.mode & 0o777) !== 0o700)) return false;
  } catch {
    return false;
  }
  const realParent = real(parent);
  const realLeaf = real(grantedAbs);
  if (path.dirname(realLeaf) !== realParent) return false;
  return at !== realLeaf && within(at, realLeaf);
}

/** True when a new dir at `target` is in a place scratch or project work belongs. Every comparison is on resolved paths. */
export function isManagedDir(target, { env = process.env, sharedTempRoots } = {}) {
  const at = real(target);
  const home = path.resolve(env.HOME || os.homedir());
  // R19 test temp: this also covers a $TMPDIR that resolves under it.
  const roots = [resolveManagedWorktreeRoot(env), resolveManagedScratchRoot(env), resolveManagedCacheRoot(env), testTempRoot(home)];
  if (roots.some((r) => within(at, real(r)))) return true;
  if (isOwnCodexWriterTempSubdir(at, home, env)) return true;
  if (scratchRootsOf(env).map((r) => real(r)).filter((r) => path.dirname(r) !== r).some((r) => within(at, r) && (path.basename(r).startsWith('vs-') || path.relative(r, at).split(path.sep)[0].startsWith('vs-')))) return true;
  // Shared system temp roots (e.g. /tmp, /var/tmp, /dev/shm) must never grant a checkout exemption,
  // even when TMPDIR is overridden or a stray/real .git exists at or inside one.
  const tempRoots = [...new Set(
    (sharedTempRoots ?? dirGuardSharedTempRootsOf({ home }))
      .map((r) => real(r))
      .filter((r) => path.dirname(r) !== r)
  )];
  const realHome = real(home);
  for (let d = path.dirname(at); path.dirname(d) !== d; d = path.dirname(d)) {
    if (d === realHome || tempRoots.some((r) => within(d, r) || within(r, d))) continue;
    if (hasCheckout(d)) return true;
  }
  return false;
}

/**
 * Tool state dirs a build or test legitimately makes (PATH-shim mkdir only: the shim sees child processes, the Claude hook must stay strict):
 * the XDG roots (~/.config, ~/.cache, ~/.local/share|state, or their env overrides) and node_modules beside a package.json.
 * An XDG override that is relative, is / or $HOME itself, or sits outside $HOME is ignored (it would open everything).
 */
export function isToolStateDir(target, { env = process.env } = {}) {
  const at = real(target);
  const home = path.resolve(env.HOME || os.homedir());
  const realHome = real(home);
  const xdg = (v, dflt) => {
    const o = env[v];
    if (o && path.isAbsolute(o)) {
      const r = real(o);
      if (r !== realHome && r !== path.parse(r).root && within(r, realHome)) return r;
    }
    return real(path.join(home, dflt));
  };
  const roots = [xdg('XDG_CONFIG_HOME', '.config'), xdg('XDG_CACHE_HOME', '.cache'), xdg('XDG_DATA_HOME', '.local/share'), xdg('XDG_STATE_HOME', '.local/state')];
  if (roots.some((r) => within(at, r))) return true;
  const parts = at.split(path.sep);
  for (let i = 1; i < parts.length; i++) {
    if (parts[i] === 'node_modules' && exists(path.join(parts.slice(0, i).join(path.sep) || path.sep, 'package.json'))) return true;
  }
  return false;
}

/**
 * THE root decision for a worker's new dir, shared by every handler (Claude hook, ACP PATH shim, $SHELL gate callers): the managed
 * roots (worktrees, scratch, cache, ~/.cache/vs-test-tmp and a $TMPDIR under it, so no prior `vs scratch create` is needed), a
 * non-temp git checkout, the VS temp area, and tool state dirs. idea-2949: the hook used to skip the tool-state allowance, so the same
 * mkdir passed on ACP and was refused on Claude.
 */
export function isWorkerAllowedDir(target, { env = process.env, sharedTempRoots } = {}) {
  return isManagedDir(target, { env, sharedTempRoots }) || isToolStateDir(target, { env });
}

const VS_MANAGED_SUBDIRS = ['worktrees', 'scratch', 'cache'];
const isSafeManagedRoot = (p, vsRoots) =>
  !vsRoots.some((vs) => within(vs, p))
  && vsRoots.every((vs) => !within(p, vs) || VS_MANAGED_SUBDIRS.some((sub) => within(p, path.join(vs, sub))));

function resolveVibesquadBoundary(env = process.env) {
  const home = path.resolve(env.HOME || env.USERPROFILE || os.homedir());
  const managedRaw = [resolveManagedWorktreeRoot(env, home), resolveManagedScratchRoot(env, home), resolveManagedCacheRoot(env, home)];
  const vsRaw = [env.VIBESQUAD_HOME, path.join(home, '.vibesquad')].filter(Boolean);
  const vsReal = [...new Set(vsRaw.map((r) => real(r)))];
  const deniedVs = [...new Set(vsRaw.flatMap((r) => [path.resolve(r), real(r)]))];
  const safeManaged = [];
  const safeManagedReal = [];
  for (const r of managedRaw) {
    const lex = path.resolve(r);
    const resolved = real(r);
    if (isSafeManagedRoot(lex, deniedVs) && isSafeManagedRoot(resolved, deniedVs)) {
      safeManaged.push(lex, resolved);
      safeManagedReal.push(resolved);
    }
  }
  return {
    vsReal,
    deniedVs,
    safeManagedReal: [...new Set(safeManagedReal)],
    allowedSubroots: [...new Set(safeManaged)].filter((m) => deniedVs.some((vs) => within(m, vs))),
  };
}

/** Lexical and resolved VibeSquad internal-state roots and safe managed worktree/scratch/cache subroots inside them. */
export function vibesquadBoundaryRoots(env = process.env) {
  const { deniedVs, allowedSubroots } = resolveVibesquadBoundary(env);
  return { deniedVs, allowedSubroots };
}

/** Resolve the parent directory's symlinks while keeping the final entry name intact (so a symlink entry inside ~/.vibesquad is seen directly). */
function realEntry(p) {
  const abs = path.isAbsolute(p) ? p : path.resolve(p);
  const parsedRoot = path.parse(abs).root;
  const trimmed = abs.length > parsedRoot.length ? abs.replace(/[\\/]+$/, '') : abs;
  if (trimmed === parsedRoot) return trimmed;
  const dir = path.dirname(trimmed);
  const base = path.basename(trimmed);
  if (!base || base === '.' || base === '..') return real(abs);
  return path.join(real(dir), base);
}

function isResolvedInternal(at, vsReal, safeManagedReal) {
  if (safeManagedReal.some((r) => within(at, r))) return false;
  return vsReal.some((vs) => within(at, vs));
}

/** True when `target` (or its directory entry, without following a final symlink) is inside ~/.vibesquad (or VIBESQUAD_HOME) outside the managed worktree/scratch/cache roots. */
export function isVibesquadInternalPath(target, { env = process.env } = {}) {
  const { vsReal, safeManagedReal } = resolveVibesquadBoundary(env);
  return isResolvedInternal(real(target), vsReal, safeManagedReal)
    || isResolvedInternal(realEntry(target), vsReal, safeManagedReal);
}

function isMoveTool(tool) {
  if (!tool || typeof tool !== 'object') return false;
  if (Object.hasOwn(tool, 'kind') && tool.kind !== undefined) {
    return typeof tool.kind === 'string' && tool.kind.trim().toLowerCase() === 'move';
  }
  return [tool.tool_name, tool.name, tool.title].some((n) => typeof n === 'string' && n.trim().toLowerCase() === 'move');
}

const nonEmptyStrings = (arr) => arr.filter((p) => typeof p === 'string' && p.trim().length > 0);

function moveToolPaths(tool) {
  const input = tool?.tool_input ?? tool?.args ?? tool?.rawInput;
  const obj = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const sources = nonEmptyStrings(MOVE_SOURCE_FIELDS.map((field) => obj[field]));
  const dests = nonEmptyStrings(MOVE_DEST_FIELDS.map((field) => obj[field]));
  const extra = nonEmptyStrings(toolPaths(tool));
  const locations = [...new Set(nonEmptyStrings(Array.isArray(tool?.locations) ? tool.locations.map((l) => l?.path) : []))];
  const paths = [...new Set([...extra, ...sources, ...dests])];
  return { paths, hasBothEndpoints: (sources.length > 0 && dests.length > 0) || locations.length >= 2 };
}

function isWriteTool(tool) {
  if (!tool || typeof tool !== 'object') return false;
  if (Object.hasOwn(tool, 'kind') && tool.kind !== undefined) {
    return isWriteToolName(tool.kind);
  }
  return [tool.tool_name, tool.name, tool.title].some(isWriteToolName);
}

/**
 * R0 hard gate for non-Bash Write/Edit PreToolUse and ACP tool payloads (idea-2049): refuses only writes into
 * ~/.vibesquad (or VIBESQUAD_HOME) internal state outside worktrees/, scratch/, cache/, protecting secrets (auth
 * tokens/credentials stored under ~/.vibesquad) and Tier A security review independence (agent/review/verdict state
 * under ~/.vibesquad). Ordinary paths outside ~/.vibesquad are not hard-refused.
 */
export function writeGuardRefusal(tool, { cwd = tool?.cwd || process.cwd(), env = process.env } = {}) {
  if (!isWriteTool(tool)) return null;
  const move = isMoveTool(tool) ? moveToolPaths(tool) : null;
  const paths = move ? move.paths : nonEmptyStrings(toolPaths(tool));
  const base = path.isAbsolute(msysToWin(cwd)) ? msysToWin(cwd) : path.resolve(msysToWin(cwd));
  for (const raw of paths) {
    const expanded = msysToWin(expandHome(raw, env));
    const target = joinRaw(base, expanded);
    if (isVibesquadInternalPath(target, { env })) return dirGuardRefusal(target, { reason: 'vibesquad-state' });
  }
  if (!paths.length || (move && !move.hasBothEndpoints)) return dirGuardRefusal('write target', { reason: 'missing-target' });
  return null;
}

/** The refusal text for a command/write that targets `dir` outside the managed roots (R19), or inside VibeSquad internal state (R0). */
export function dirGuardRefusal(dir, { reason } = {}) {
  if (reason === 'vibesquad-state') {
    return `vs dir-guard: refused: ${dir} is under VibeSquad internal state outside the managed worktree/scratch/cache roots ` +
      '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad). ' +
      'Use your linked worktree, the managed scratch root (`vs scratch create <unit>`), or ~/.cache/vs-test-tmp.';
  }
  if (reason === 'missing-target') {
    return 'vs dir-guard: refused: no target path could be verified for this write/edit/delete/move operation, so VibeSquad internal state safety cannot be verified ' +
      '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad). ' +
      'Provide an explicit target path outside VibeSquad internal state (or under a managed worktree/scratch/cache root).';
  }
  if (reason === 'unresolved-target') {
    return `vs dir-guard: refused: ${dir} could not be checked safely because the mktemp -d destination could not be resolved against the known environment, so VibeSquad internal state safety cannot be verified ` +
      '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad). ' +
      'Use a literal or already-set path for the mktemp -d template, -p/--tmpdir, or TMPDIR.';
  }
  if (reason === 'unresolved-context') {
    return `vs dir-guard: refused: ${dir} could not be checked safely because the execution context (root, working directory, environment, or wrapper options) could not be resolved, so VibeSquad internal state safety cannot be verified ` +
      '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad). ' +
      'Remove ambiguous wrapper options or context flags, or use a literal path outside VibeSquad internal state.';
  }
  if (reason === 'state-overflow') {
    const why = dir === 'depth-limit'
      ? 'nested command/substitution depth exceeded the analysis limit'
      : 'tracked environment/directory branches exceeded the state limit';
    const hint = dir === 'depth-limit'
      ? 'Split or flatten the nested shell commands.'
      : 'Split the command or simplify conditional cd/env branches.';
    return `vs dir-guard: refused: ${dir} could not be checked safely because ${why}, so VibeSquad internal state safety cannot be verified ` +
      '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad). ' +
      hint;
  }
  return `vs dir-guard: refused: this creates ${dir} outside the managed roots. ` +
    'Scratch, clones and copies belong under the managed scratch root (`vs scratch create <unit>` prints a unit path; any new dir under the root is allowed too, team rule R19), where they are swept after the merge; ' +
    'test temp (TMPDIR) belongs under ~/.cache/vs-test-tmp. Never /tmp or loose folders.';
}
