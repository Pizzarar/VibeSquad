// idea-2040 C warn-guard (docs/PLAN_INBOX_1211A.md): when a worker's Bash/PowerShell call is about to create a dir outside
// the managed roots (mkdir, git clone, cp -r targets), the PreToolUse hook (runner/drain-hook.mjs, workers only) adds ONE
// warning per agent to the context. It never blocks, and anything it cannot resolve (a dynamic path) is ignored.
// Allowed: the managed worktree / scratch / cache roots, the test temp root ~/.cache/vs-test-tmp (and a $TMPDIR that resolves
// under it; team rule R19), the VS temp area (os.tmpdir()/vs-*), and inside a git checkout that is not under the temp dir
// (project work, not scratch). A target that already exists creates nothing.
import { mkdirSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { msysToWin, scratchRootsOf, tokenize } from './git-guard.mjs';
import { resolveManagedCacheRoot } from '../server/build-caches.mjs';
import { resolveManagedScratchRoot, resolveManagedWorktreeRoot } from '../server/team-worktrees.mjs';

const MAYBE = /\b(mkdir|md|clone|cp|copy-item|new-item)\b/i;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const WRAPPERS = new Set(['sudo', 'env', 'nice', 'time', 'nohup', 'command', 'exec', 'then', 'else', 'do', '{', '!']);
const CD = new Set(['cd', 'pushd', 'set-location', 'push-location']);
// Options whose value is the next word.
const VALUE_OPTS = {
  mkdir: new Set(['-m', '--mode']),
  clone: new Set(['-b', '--branch', '-o', '--origin', '-c', '--config', '-j', '--jobs', '-u', '--upload-pack', '--depth', '--reference', '--reference-if-able', '--separate-git-dir', '--filter', '--template', '--server-option', '--shallow-since', '--shallow-exclude']),
  cp: new Set(['-S', '--suffix']),
};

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
  let dir = path.resolve(msysToWin(cwd));
  const stack = [];
  const at = (base, w) => (!w || w.dynamic || !w.text || (base === null && !path.isAbsolute(w.text)) ? null : path.resolve(base ?? '/', msysToWin(w.text)));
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
  for (let d = path.resolve(p); ; d = path.dirname(d)) {
    try { return path.join(realpathSync(d), ...rest); } catch { /* not there yet */ }
    if (path.dirname(d) === d) return path.resolve(p);
    rest.unshift(path.basename(d));
  }
}

/** True when a new dir at `target` is in a place scratch or project work belongs. Every comparison is on resolved paths. */
export function isManagedDir(target, { env = process.env } = {}) {
  const at = real(target);
  const home = path.resolve(env.HOME || os.homedir());
  // R19 test temp: this also covers a $TMPDIR that resolves under it.
  const roots = [resolveManagedWorktreeRoot(env), resolveManagedScratchRoot(env), resolveManagedCacheRoot(env), path.join(home, '.cache', 'vs-test-tmp')];
  if (roots.some((r) => within(at, real(r)))) return true;
  const temp = scratchRootsOf(env).map(real).find((r) => within(at, r));
  if (temp) return path.relative(temp, at).split(path.sep)[0].startsWith('vs-');
  const realHome = real(home);
  for (let d = path.dirname(at); path.dirname(d) !== d; d = path.dirname(d)) {
    if (d !== realHome && exists(path.join(d, '.git'))) return true;
  }
  return false;
}

const MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Best effort: drop markers of agents warned more than 7 days ago. */
function pruneMarkers(dir) {
  try {
    const cutoff = Date.now() - MARKER_TTL_MS;
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      try { if (statSync(file).mtimeMs < cutoff) unlinkSync(file); } catch { /* raced or not a file */ }
    }
  } catch { /* unreadable dir */ }
}

/** Records that `agentId` was warned; false when it already was, or when that cannot be recorded (never warn every call). */
function claimWarning(agentId, env) {
  const dir = path.join(path.dirname(resolveManagedWorktreeRoot(env)), 'dir-guard');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, String(agentId).replace(/[^A-Za-z0-9_-]/g, '_')), '', { flag: 'wx' });
  } catch {
    return false;
  }
  pruneMarkers(dir);
  return true;
}

/** Hook decision: the warning text for this call (once per agent), else null. */
export function dirGuardWarning(input, { env = process.env } = {}) {
  const tool = input?.tool_name;
  if (tool !== 'Bash' && tool !== 'PowerShell') return null;
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || !MAYBE.test(command)) return null;
  const bad = dirsCreatedBy(command, { cwd: input?.cwd || process.cwd(), env, powershell: tool === 'PowerShell' })
    .find((p) => !isManagedDir(p, { env }));
  if (!bad || !claimWarning(env.VS_AGENT_ID || 'unknown', env)) return null;
  return `vs dir-guard (warning only, the command still runs; shown once): this creates ${bad} outside the managed roots. ` +
    'Scratch, clones and copies belong under the path `vs scratch create <unit>` prints (team rule R19), where they are swept after the merge; ' +
    'test temp (TMPDIR) belongs under ~/.cache/vs-test-tmp. Never /tmp or loose folders.';
}
