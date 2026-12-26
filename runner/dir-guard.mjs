// R19 scratch gate (idea-2040 C, hardened to a refusal by docs/lanes/model-agnostic-ops/SPEC.md B4): when a worker's Bash/PowerShell
// call is about to create a dir outside the managed roots (mkdir, git clone, cp -r targets), it is refused: by the Claude
// PreToolUse hook (runner/drain-hook.mjs, workers only) and, for every other provider, by the PATH shim (runner/git-shim/mkdir)
// through runner/rule-gates.mjs. Anything it cannot resolve (a dynamic path) is ignored.
// Allowed: the managed worktree / scratch / cache roots, the test temp root ~/.cache/vs-test-tmp (and a $TMPDIR that resolves
// under it; team rule R19), the VS temp area (os.tmpdir()/vs-*), and inside a git checkout that is not under the temp dir
// (project work, not scratch). A target that already exists creates nothing.
import { realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { msysToWin, scratchRootsOf, tokenize } from './git-guard.mjs';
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

// idea-2949 M4: join WITHOUT collapsing `..`; `link/../x` must be resolved by real() through the symlink, not lexically first.
const joinRaw = (base, p) => (path.isAbsolute(p) ? p : `${base ?? '/'}${path.sep}${p}`);
const exists = (p) => { try { statSync(p); return true; } catch { return false; } };
const within = (p, root) => { const r = path.relative(root, p); return r === '' || (!!r && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r)); };

function operands(words, valueOpts = new Set()) {
  const out = [];
  let literal = false;
  for (let i = 0; i < words.length; i++) {
    const t = words[i].text;
    if (!literal && t === '--') literal = true;
    else if (!literal && t.length > 1 && t.startsWith('-')) { if (valueOpts.has(t)) i++; }
    else if (/^\d?>>?/.test(t) || t === '<') { if (/^(\d?>>?|<)$/.test(t)) i++; }
    else out.push(words[i]);
  }
  return out;
}

/** Absolute dirs `command` would newly create, best effort. */
export function dirsCreatedBy(command, { cwd = process.cwd(), env = process.env, powershell = false, depth = 0 } = {}) {
  const out = [];
  if (depth > 3) return out;
  const segs = [];
  let cur = [];
  for (const t of tokenize(command, { env, powershell }).tokens) {
    if (t.type === 'op') { segs.push({ words: cur, op: t.op }); cur = []; } else cur.push(t);
  }
  segs.push({ words: cur, op: null });
  let dir = path.isAbsolute(msysToWin(cwd)) ? msysToWin(cwd) : path.resolve(msysToWin(cwd));
  const stack = [];
  const at = (base, w) => (!w || w.dynamic || !w.text || (base === null && !path.isAbsolute(w.text)) ? null : joinRaw(base, msysToWin(w.text)));
  const add = (p) => { if (p && !exists(p)) out.push(p); };
  for (const { words, op } of segs) {
    let ws = words;
    while (ws.length && (/^[A-Za-z_]\w*=/.test(ws[0].text) || WRAPPERS.has(ws[0].text))) ws = ws.slice(1);
    const name = ws.length ? path.basename(ws[0].text).toLowerCase().replace(/\.exe$/, '') : '';
    let args = ws.slice(1);
    if (CD.has(name)) {
      const target = operands(args)[0];
      dir = target ? at(dir, target) : env.HOME || os.homedir();
    } else if (name === 'mkdir' || name === 'md') {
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
    } else if (SHELLS.has(name)) {
      const i = args.findIndex((w) => /^-[A-Za-z]*c$/.test(w.text));
      if (i >= 0 && args[i + 1] && dir) out.push(...dirsCreatedBy(args[i + 1].text, { cwd: dir, env, depth: depth + 1 }));
    }
    if (op === '(') stack.push(dir);
    else if (op === ')' && stack.length) dir = stack.pop();
  }
  return out;
}

/** `p` with symlinks resolved on its nearest existing parent, so a link inside a managed root cannot stand for what it points at. */
function real(p) {
  const rest = [];
  // Walk up the RAW path (no lexical `..` collapse): realpath of the nearest existing parent follows symlinks before any `..` applies.
  let d = path.isAbsolute(p) ? p.replace(/[\\/]+$/, '') || path.sep : path.resolve(p);
  for (;;) {
    try { return path.join(realpathSync.native(d), ...rest); } catch { /* not there yet */ }
    const up = d.slice(0, Math.max(d.lastIndexOf('/'), d.lastIndexOf(path.sep)));
    if (!up || up === d) return path.resolve(p);
    rest.unshift(d.slice(up.length + 1));
    d = up;
  }
}

/** True when a new dir at `target` is in a place scratch or project work belongs. Every comparison is on resolved paths. */
export function isManagedDir(target, { env = process.env } = {}) {
  const at = real(target);
  const home = path.resolve(env.HOME || os.homedir());
  // R19 test temp: this also covers a $TMPDIR that resolves under it.
  const roots = [resolveManagedWorktreeRoot(env), resolveManagedScratchRoot(env), resolveManagedCacheRoot(env), testTempRoot(home)];
  if (roots.some((r) => within(at, real(r)))) return true;
  if (scratchRootsOf(env).map(real).filter((r) => path.dirname(r) !== r).some((r) => within(at, r) && (path.basename(r).startsWith('vs-') || path.relative(r, at).split(path.sep)[0].startsWith('vs-')))) return true;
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

/** The refusal text for a command that would create `dir` outside the managed roots (R19). */
export function dirGuardRefusal(dir) {
  return `vs dir-guard: refused: this creates ${dir} outside the managed roots. ` +
    'Scratch, clones and copies belong under the managed scratch root (`vs scratch create <unit>` prints a unit path; any new dir under the root is allowed too, team rule R19), where they are swept after the merge; ' +
    'test temp (TMPDIR) belongs under ~/.cache/vs-test-tmp. Never /tmp or loose folders.';
}
