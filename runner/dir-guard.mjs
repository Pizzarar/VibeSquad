// R19 scratch gate (idea-2040 C, hardened to a refusal by docs/lanes/model-agnostic-ops/SPEC.md B4): when a worker's Bash/PowerShell
// call is about to create a dir outside the managed roots (mkdir, git clone, cp -r targets), or mktemp -d / Write / Edit tool calls
// target ~/.vibesquad / $VIBESQUAD_HOME internal state outside worktrees/, scratch/, cache/ (idea-2049), it is refused: by the
// Claude PreToolUse hook (runner/drain-hook.mjs, workers only), by agy's PreToolUse hook (runner/agy-hook.mjs) and codex-hook for
// native Write/Edit, and, for every other provider's mkdir, by the PATH shim (runner/git-shim/mkdir).
// Under R0, ordinary mktemp (with or without `-d`) and Write/Edit paths outside ~/.vibesquad internal state are NOT hard-refused;
// the internal-state refusal protects R0's hard gates for secrets (auth tokens/credentials) and Tier A security review independence
// (agent/review/verdict state). Dynamic shell paths are ignored. Allowed dir roots: managed worktree / scratch / cache roots, test temp root ~/.cache/vs-test-tmp
// (and a $TMPDIR/$VS_TEST_TMPDIR that resolves under it; team rule R19), the VS temp area (os.tmpdir()/vs-*), and inside a git
// checkout not under the temp dir.
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { msysToWin, scratchRootsOf, tokenize } from './git-guard.mjs';
import { toolPaths } from './source-guard.mjs';
import { resolveManagedCacheRoot } from '../server/build-caches.mjs';
import { resolveManagedScratchRoot, resolveManagedWorktreeRoot, testTempRoot } from '../server/scratch-paths.mjs';

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const WRAPPERS = new Set(['sudo', 'env', 'nice', 'time', 'nohup', 'command', 'exec', 'then', 'else', 'do', '{', '!']);
const CD = new Set(['cd', 'pushd', 'set-location', 'push-location']);
// Options whose value is the next word.
const VALUE_OPTS = {
  mkdir: new Set(['-m', '--mode']),
  clone: new Set(['-b', '--branch', '-o', '--origin', '-c', '--config', '-j', '--jobs', '-u', '--upload-pack', '--depth', '--reference', '--reference-if-able', '--separate-git-dir', '--filter', '--template', '--server-option', '--shallow-since', '--shallow-exclude']),
  cp: new Set(['-S', '--suffix']),
};

const WRITE_TOOLS = /^(write|edit|multiedit|notebookedit|apply_patch|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$/i;

// idea-2949 M4: join WITHOUT collapsing `..`; `link/../x` must be resolved by real() through the symlink, not lexically first.
const joinRaw = (base, p) => (path.isAbsolute(p) ? p : `${base ?? '/'}${path.sep}${p}`);
const expandHome = (p, env) => {
  const home = env.HOME || os.homedir();
  if (p === '~') return home;
  return /^~[\\/]/.test(p) ? path.join(home, p.slice(2)) : p;
};
const exists = (p) => { try { statSync(p); return true; } catch { return false; } };
const within = (p, root) => { const r = path.relative(root, p); return r === '' || (!!r && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)); };

const MAX_SYMLINK_HOPS = 40;
const MAX_TRACKED_ENVS = 16;
const REDIR_STANDALONE = /^(?:\d*(?:>>|>\||>&|<>|<&|<<<|<<|>|<)|&>>?)$/;
const REDIR_ANY = /^(?:\d*(?:>>|>\||>&|<>|<&|<<<|<<|>|<)|&>>?)/;
const REDIR_OPS_BASH = ['&>>', '&>', '<<<', '<<', '>>', '>&', '<&', '<>', '>|', '>', '<'];
const REDIR_OPS_PS = ['>>', '>&', '>'];

function defaultTmpBase(env, dir, at) {
  if (env.TMPDIR === null) return null; // dynamic TMPDIR=... prefix on the command
  if (env.TMPDIR) return at(dir, { text: env.TMPDIR });
  if (process.platform === 'win32') return msysToWin(env.TMP || env.TEMP || os.tmpdir());
  return '/tmp';
}

/** Absolute dir(s) `mktemp -d` / `--directory` would create, best effort. Non-`-d` temp files, dry-runs, help/version, and dynamic dirs return []. */
function mktempTargets(args, dir, env, at) {
  let isDir = false;
  let useTmpFlag = false;
  let hasTmpdirOpt = false;
  let tmpdirWord = null;
  let tmpdirDynamic = false;
  let suffix = '';
  let literal = false;
  const templates = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    const t = w.text;
    if (!w.quoted && REDIR_ANY.test(t)) {
      if (REDIR_STANDALONE.test(t)) i++;
      continue;
    }
    if (!literal && t === '--') { literal = true; continue; }
    if (!literal && (t === '--dry-run' || t === '--help' || t === '--version')) return [];
    if (!literal && t === '--directory') { isDir = true; continue; }
    if (!literal && t === '--tmpdir') { hasTmpdirOpt = true; tmpdirDynamic = false; tmpdirWord = null; continue; }
    if (!literal && t.startsWith('--tmpdir=')) {
      hasTmpdirOpt = true;
      const rawV = t.slice('--tmpdir='.length);
      const v = w.quoted ? rawV : expandHome(rawV, env);
      if (w.dynamic) { tmpdirDynamic = true; tmpdirWord = null; } else { tmpdirDynamic = false; tmpdirWord = v ? { ...w, text: v } : null; }
      continue;
    }
    if (!literal && t === '--suffix') { suffix = args[++i]?.text ?? ''; continue; }
    if (!literal && t.startsWith('--suffix=')) { suffix = t.slice('--suffix='.length); continue; }
    if (!literal && /^--/.test(t)) continue;
    if (!literal && t.startsWith('-') && t.length > 1) {
      for (let j = 1; j < t.length; j++) {
        const ch = t[j];
        if (ch === 'u') return [];
        if (ch === 'd') isDir = true;
        else if (ch === 't') useTmpFlag = true;
        else if (ch === 'p') {
          hasTmpdirOpt = true;
          if (j + 1 < t.length) {
            const rawV = t.slice(j + 1);
            const v = w.quoted ? rawV : expandHome(rawV, env);
            if (w.dynamic) { tmpdirDynamic = true; tmpdirWord = null; } else { tmpdirDynamic = false; tmpdirWord = v ? { ...w, text: v } : null; }
          } else {
            const val = args[++i];
            if (!val) return [];
            if (val.dynamic) { tmpdirDynamic = true; tmpdirWord = null; } else { tmpdirDynamic = false; tmpdirWord = val.text ? val : null; }
          }
          break;
        }
      }
      continue;
    }
    templates.push(w);
  }
  if (!isDir) return [];
  if (!templates.length) {
    if (tmpdirDynamic) return [];
    const base = tmpdirWord ? at(dir, tmpdirWord) : defaultTmpBase(env, dir, at);
    return base ? [joinRaw(base, `tmp.XXXXXX${suffix}`)] : [];
  }
  const tpl = templates[0];
  if (tpl.dynamic) return [];
  const tplText = msysToWin(tpl.text);
  if (path.isAbsolute(tplText)) return [`${tplText}${suffix}`];
  if (useTmpFlag) {
    // GNU mktemp -t: $TMPDIR (non-empty) > -p DIR > /tmp.
    if (env.TMPDIR === null) return [];
    const base = env.TMPDIR ? at(dir, { text: env.TMPDIR }) : tmpdirDynamic ? null : tmpdirWord ? at(dir, tmpdirWord) : defaultTmpBase(env, dir, at);
    return base ? [joinRaw(base, `${tplText}${suffix}`)] : [];
  }
  if (hasTmpdirOpt) {
    if (tmpdirDynamic) return [];
    const base = tmpdirWord ? at(dir, tmpdirWord) : defaultTmpBase(env, dir, at);
    return base ? [joinRaw(base, `${tplText}${suffix}`)] : [];
  }
  const p = at(dir, tpl);
  return p ? [`${p}${suffix}`] : [];
}

function operands(words, valueOpts = new Set()) {
  const out = [];
  let literal = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const t = w.text;
    if (!literal && t === '--') literal = true;
    else if (!literal && t.length > 1 && t.startsWith('-')) { if (valueOpts.has(t)) i++; }
    else if (!w.quoted && REDIR_ANY.test(t)) { if (REDIR_STANDALONE.test(t)) i++; }
    else out.push(w);
  }
  return out;
}

const TRACKED_ENV_VARS = new Set(['TMPDIR', 'TEMP', 'TMP', 'VIBESQUAD_HOME']);
const RAW_OPS = ['&&', '||', ';;', ';', '|&', '|', '&', '\n', '(', ')'];
const envKey = (envObj) => JSON.stringify(['TMPDIR', 'TEMP', 'TMP', 'VIBESQUAD_HOME'].map((k) => (envObj[k] === undefined ? ['U'] : envObj[k] === null ? ['D'] : ['S', envObj[k]])));
function mergeEnvs(listA, listB) {
  const seen = new Set();
  const out = [];
  for (const e of [...listA, ...listB]) {
    const k = envKey(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
    if (out.length >= MAX_TRACKED_ENVS) break;
  }
  return out;
}
const dedupeEnvs = (list) => mergeEnvs(list, []);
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

/** Absolute dirs `command` would newly create, best effort. `mktemp`: 'include' (default), 'exclude', or 'only'. */
export function dirsCreatedBy(command, { cwd = process.cwd(), env = process.env, powershell = false, depth = 0, mktemp = 'include' } = {}) {
  const out = [];
  if (depth > 3) return out;
  const segs = splitRawSegments(command, { powershell });
  const expandWord = (raw, envObj) => tokenize(raw, { env: tokenizeEnv(envObj), powershell }).tokens.filter((t) => t.type === 'word');
  let dir = path.isAbsolute(msysToWin(cwd)) ? msysToWin(cwd) : path.resolve(msysToWin(cwd));
  let envs = [env];
  let prevOp = null;
  let prevPureEnv = false;
  const stack = [];
  const at = (base, w) => (!w || w.dynamic || !w.text || (base === null && !path.isAbsolute(w.text)) ? null : joinRaw(base, msysToWin(w.text)));
  for (const { words: rawWords, op } of segs) {
    if (!rawWords.length) {
      if (op === '(') {
        stack.push({ dir, envs });
        prevPureEnv = false;
        prevOp = op;
      } else if (op === ')' && stack.length) {
        ({ dir, envs } = stack.pop());
        prevPureEnv = false;
        prevOp = op;
      } else if (op !== '\n' || (prevOp !== '&&' && prevOp !== '||')) {
        prevPureEnv = false;
        prevOp = op;
      }
      continue;
    }
    const conditional = prevOp === '||' || (prevOp === '&&' && !prevPureEnv);
    const nextEnvs = [];
    let allPureEnv = true;
    let nextDir = dir;
    let updatedDir = false;
    const segSeen = new Set();
    const emit = (p) => { if (p && !segSeen.has(p)) { segSeen.add(p); out.push(p); } };
    const add = (p) => { if (p && !exists(p)) emit(p); };
    for (const curEnv of envs) {
      let idx = 0;
      let segEnv = curEnv;
      let hasSubs = false;
      const prefixWords = [];
      while (idx < rawWords.length) {
        const toks = expandWord(rawWords[idx], segEnv);
        if (!toks.length) { idx++; continue; }
        const w = toks[0];
        if (!w.quoted && REDIR_ANY.test(w.text)) { idx += REDIR_STANDALONE.test(w.text) ? 2 : 1; continue; }
        if (!/^[A-Za-z_]\w*=/.test(w.text) && !WRAPPERS.has(w.text)) break;
        if (w.subs?.length) {
          hasSubs = true;
          if (dir) for (const sub of w.subs) for (const p of dirsCreatedBy(sub, { cwd: dir, env: segEnv, depth: depth + 1, mktemp })) emit(p);
        }
        segEnv = assignTrackedEnv(segEnv, w);
        prefixWords.push(w);
        idx++;
      }
      const cmdToks = idx < rawWords.length ? expandWord(rawWords[idx], curEnv) : [];
      const name = cmdToks.length ? path.basename(cmdToks[0].text).toLowerCase().replace(/\.exe$/, '') : '';
      const ws = [...cmdToks];
      for (let i = idx + 1; i < rawWords.length; i++) ws.push(...expandWord(rawWords[i], curEnv));
      for (const w of ws) {
        if (w.subs?.length) {
          hasSubs = true;
          if (dir) for (const sub of w.subs) for (const p of dirsCreatedBy(sub, { cwd: dir, env: curEnv, depth: depth + 1, mktemp })) emit(p);
        }
      }
      let args = ws.slice(1);
      let branchEnv = curEnv;
      let branchPureEnv = false;
      if (!name) {
        if (prefixWords.length && !prefixWords.some((w) => WRAPPERS.has(w.text))) {
          branchEnv = segEnv;
          branchPureEnv = !hasSubs;
        }
      } else if (name === 'export') {
        // In Bash, all export operands expand against the pre-command environment before any assignment applies.
        let expEnv = curEnv;
        for (const w of args) {
          if (/^[A-Za-z_]\w*=/.test(w.text)) expEnv = assignTrackedEnv(expEnv, w);
        }
        branchEnv = expEnv;
        branchPureEnv = !hasSubs;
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
          }
        }
        branchEnv = expEnv;
        branchPureEnv = !hasSubs;
      } else if (CD.has(name)) {
        if (!updatedDir) {
          const target = operands(args)[0];
          nextDir = target ? at(dir, target) : curEnv.HOME || os.homedir();
          updatedDir = true;
        }
      } else if (name === 'mktemp') {
        // mktemp randomizes the basename inside its parent dir, so an existing file/dir/symlink at the literal template path does not skip creation.
        if (mktemp !== 'exclude') for (const p of mktempTargets(args, dir, segEnv, at)) if (p) emit(p);
      } else if (SHELLS.has(name)) {
        const i = args.findIndex((w) => /^-[A-Za-z]*c$/.test(w.text));
        if (i >= 0 && args[i + 1] && dir) for (const p of dirsCreatedBy(args[i + 1].text, { cwd: dir, env: segEnv, depth: depth + 1, mktemp })) emit(p);
      } else if (mktemp !== 'only') {
        if (name === 'mkdir' || name === 'md') {
          for (const w of operands(args, VALUE_OPTS.mkdir)) if (!/^-/.test(w.text)) add(at(dir, w));
        } else if (name === 'git') {
          let base = dir;
          while (args.length && args[0].text.startsWith('-')) {
            if (args[0].text === '-C') { base = at(base, args[1]); args = args.slice(2); } else if (args[0].text === '-c') args = args.slice(2);
            else args = args.slice(1);
          }
          if (args[0]?.text === 'clone') {
            const [url, dest] = operands(args.slice(1), VALUE_OPTS.clone);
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
            const to = at(dir, dest);
            if (to && !exists(to)) add(to);
            else if (to) for (const src of ops) {
              const from = at(dir, src);
              try { if (statSync(from).isDirectory() && !/[\\/]\.?$/.test(src.text)) add(path.join(to, path.basename(from))); } catch { /* unknown source */ }
            }
          }
        } else if (name === 'new-item' && args.some((w) => /^directory$/i.test(w.text))) {
          const i = args.findIndex((w) => /^-path$/i.test(w.text));
          add(at(dir, i >= 0 ? args[i + 1] : operands(args, new Set(['-ItemType', '-Name']))[0]));
        }
      }
      if (!branchPureEnv) allPureEnv = false;
      nextEnvs.push(branchEnv);
    }
    dir = nextDir;
    envs = conditional ? mergeEnvs(envs, nextEnvs) : dedupeEnvs(nextEnvs);
    prevPureEnv = !conditional && allPureEnv;
    if (op === '(') {
      stack.push({ dir, envs });
      prevPureEnv = false;
    } else if (op === ')' && stack.length) {
      ({ dir, envs } = stack.pop());
      prevPureEnv = false;
    }
    prevOp = op;
  }
  return out;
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

/** True when a new dir at `target` is in a place scratch or project work belongs. Every comparison is on resolved paths. */
export function isManagedDir(target, { env = process.env } = {}) {
  const at = real(target);
  const home = path.resolve(env.HOME || os.homedir());
  // R19 test temp: this also covers a $TMPDIR that resolves under it.
  const roots = [resolveManagedWorktreeRoot(env), resolveManagedScratchRoot(env), resolveManagedCacheRoot(env), testTempRoot(home)];
  if (roots.some((r) => within(at, real(r)))) return true;
  if (scratchRootsOf(env).map((r) => real(r)).filter((r) => path.dirname(r) !== r).some((r) => within(at, r) && (path.basename(r).startsWith('vs-') || path.relative(r, at).split(path.sep)[0].startsWith('vs-')))) return true;
  const realHome = real(home);
  for (let d = path.dirname(at); path.dirname(d) !== d; d = path.dirname(d)) {
    if (d !== realHome && exists(path.join(d, '.git'))) return true;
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
export function isWorkerAllowedDir(target, { env = process.env } = {}) {
  return isManagedDir(target, { env }) || isToolStateDir(target, { env });
}

/** Lexical and resolved VibeSquad internal-state roots and managed worktree/scratch/cache subroots inside them. */
export function vibesquadBoundaryRoots(env = process.env) {
  const home = path.resolve(env.HOME || env.USERPROFILE || os.homedir());
  const managedRaw = [resolveManagedWorktreeRoot(env, home), resolveManagedScratchRoot(env, home), resolveManagedCacheRoot(env, home)];
  const vsRaw = [env.VIBESQUAD_HOME, path.join(home, '.vibesquad')].filter(Boolean);
  const managed = [...new Set(managedRaw.flatMap((r) => [path.resolve(r), real(r)]))];
  const vsHomes = [...new Set(vsRaw.flatMap((r) => [path.resolve(r), real(r)]))];
  const deniedVs = vsHomes.filter((vs) => !managed.some((m) => within(vs, m)));
  const allowedSubroots = managed.filter((m) => deniedVs.some((vs) => within(m, vs)));
  return { deniedVs, allowedSubroots };
}

/** True when `target` is inside ~/.vibesquad (or VIBESQUAD_HOME) outside the managed worktree/scratch/cache roots. */
export function isVibesquadInternalPath(target, { env = process.env } = {}) {
  const at = real(target);
  const home = path.resolve(env.HOME || os.homedir());
  const managed = [resolveManagedWorktreeRoot(env, home), resolveManagedScratchRoot(env, home), resolveManagedCacheRoot(env, home)].map((r) => real(r));
  if (managed.some((r) => within(at, r))) return false;
  const vsHomes = [env.VIBESQUAD_HOME, path.join(home, '.vibesquad')].filter(Boolean).map((r) => real(r));
  return vsHomes.some((vs) => within(at, vs));
}

function writeToolPaths(tool) {
  return toolPaths(tool).filter((p) => typeof p === 'string' && p.trim());
}

function isWriteTool(tool) {
  if (tool && typeof tool === 'object' && Object.hasOwn(tool, 'kind') && tool.kind !== undefined) {
    return typeof tool.kind === 'string' && WRITE_TOOLS.test(tool.kind);
  }
  const name = tool?.tool_name ?? tool?.name;
  return typeof name === 'string' && WRITE_TOOLS.test(name);
}

/**
 * R0 hard gate for non-Bash Write/Edit PreToolUse and ACP tool payloads (idea-2049): refuses only writes into
 * ~/.vibesquad (or VIBESQUAD_HOME) internal state outside worktrees/, scratch/, cache/, protecting secrets (auth
 * tokens/credentials stored under ~/.vibesquad) and Tier A security review independence (agent/review/verdict state
 * under ~/.vibesquad). Ordinary paths outside ~/.vibesquad are not hard-refused.
 */
export function writeGuardRefusal(tool, { cwd = tool?.cwd || process.cwd(), env = process.env } = {}) {
  if (!isWriteTool(tool)) return null;
  const base = path.isAbsolute(msysToWin(cwd)) ? msysToWin(cwd) : path.resolve(msysToWin(cwd));
  for (const raw of writeToolPaths(tool)) {
    const expanded = msysToWin(expandHome(raw.trim(), env));
    const target = joinRaw(base, expanded);
    if (isVibesquadInternalPath(target, { env })) return dirGuardRefusal(target, { reason: 'vibesquad-state' });
  }
  return null;
}

/** The refusal text for a command/write that targets `dir` outside the managed roots (R19), or inside VibeSquad internal state (R0). */
export function dirGuardRefusal(dir, { reason } = {}) {
  if (reason === 'vibesquad-state') {
    return `vs dir-guard: refused: ${dir} is under VibeSquad internal state outside the managed worktree/scratch/cache roots ` +
      '(R0 hard gates: secrets — auth tokens/credentials stored under ~/.vibesquad — and Tier A security review independence — agent/review/verdict state under ~/.vibesquad). ' +
      'Use your linked worktree, the managed scratch root (`vs scratch create <unit>`), or ~/.cache/vs-test-tmp.';
  }
  return `vs dir-guard: refused: this creates ${dir} outside the managed roots. ` +
    'Scratch, clones and copies belong under the managed scratch root (`vs scratch create <unit>` prints a unit path; any new dir under the root is allowed too, team rule R19), where they are swept after the merge; ' +
    'test temp (TMPDIR) belongs under ~/.cache/vs-test-tmp. Never /tmp or loose folders.';
}
