// Spawn helpers: resolve executables ourselves and never use a shell.
// A shell on win32 (cmd.exe /c) truncates multi-line args (D1 in docs/UPSTREAM_ISSUES.md).
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { posixKillTree } from '../server/proc-tree.mjs';

const EXE_EXTS = ['.exe', '.com'];

// Claude Code's short aliases (https://code.claude.com/docs/en/model-config#model-aliases).
const CLAUDE_MODEL_ALIASES = new Set(['default', 'best', 'fable', 'sonnet', 'opus', 'haiku', 'opusplan']);

export function validateClaudeSpawnModel(model, env = process.env) {
  if (model == null || model === '') return;
  if (typeof model === 'string' && !model.startsWith('-')) {
    const base = model.toLowerCase().replace(/\[1m\]$/, '');
    // Accept the Claude ID namespace so newly released models work without a runner update.
    if (CLAUDE_MODEL_ALIASES.has(base) || /^claude-[a-z0-9][a-z0-9-]*$/.test(base)) return;
    // Gateways and third-party deployments can choose their own model names.
    if (env.ANTHROPIC_BASE_URL || [env.CLAUDE_CODE_USE_BEDROCK, env.CLAUDE_CODE_USE_VERTEX, env.CLAUDE_CODE_USE_FOUNDRY]
      .some(value => /^(1|true|yes|on)$/i.test(value))) return;
  }
  throw new Error(`invalid Claude model ${JSON.stringify(model)}: use a Claude alias (e.g. sonnet, opus, haiku) or a claude-* model ID`);
}

// Off win32 a PATH hit must be a regular file with the execute bit: a directory or a non-executable file that
// merely shares the binary's name is skipped (audit R19), so the search keeps going down PATH.
function isExecutableFile(p, fsImpl) {
  try {
    if (!fsImpl.statSync(p).isFile()) return false;
    fsImpl.accessSync(p, fsConstants.X_OK);
    return true;
  } catch { return false; }
}

// Resolve a bare command to a real executable path. On win32, a .cmd npm shim is followed
// to the .exe/.js it launches instead of being run through cmd.exe.
export function resolveExecutable(cmd, { env = process.env, platform = process.platform, fsImpl = { existsSync, accessSync, statSync } } = {}) {
  const win = platform === 'win32';
  const sep = win ? ';' : ':';
  const dirs = path.isAbsolute(cmd) ? [''] : (env.PATH || env.Path || '').split(sep).filter(Boolean);
  for (const dir of dirs) {
    const base = dir ? path.join(dir, cmd) : cmd;
    if (!win) {
      if (isExecutableFile(base, fsImpl)) return { file: base, args: [] };
      continue;
    }
    if (EXE_EXTS.includes(path.extname(base).toLowerCase()) && existsSync(base)) return { file: base, args: [] };
    for (const ext of EXE_EXTS) if (existsSync(base + ext)) return { file: base + ext, args: [] };
    if (existsSync(base + '.cmd')) {
      const target = parseCmdShim(base + '.cmd');
      if (target) return target;
    }
  }
  throw new Error(`executable "${cmd}" not found${path.isAbsolute(cmd) ? '' : ' on PATH'}`);
}

// npm .cmd shims end with: "%dp0%\path\to\target" %*   (target is an .exe, or a .js run by node)
export function parseCmdShim(shimPath) {
  const text = readFileSync(shimPath, 'utf8');
  const dp0 = path.dirname(shimPath);
  const found = [...text.matchAll(/"%dp0%\\([^"]+)"/gi)].map((x) => x[1]).filter((p) => /\.(exe|js|cjs|mjs)$/i.test(p));
  if (!found.length) return null;
  const target = path.join(dp0, found[found.length - 1]);
  if (!existsSync(target)) return null;
  if (/\.exe$/i.test(target)) return { file: target, args: [] };
  return { file: process.execPath, args: [target] };
}

// Set by the runner entry point; every spawned child is recorded so a hard-killed runner's orphans can be swept at next boot.
let childLedger = null;
export function setChildLedger(ledger) { childLedger = ledger; }

// The only place the runner starts a child. shell is pinned to false.
// Off win32 the child is `detached`: it leads its own process group, so killTree can signal -pid and reach every
// descendant (audit R4). The runner still owns it: stdio stays piped and nothing is unref'd. win32 options are unchanged.
export function spawnNoShell(cmd, args, opts = {}, spawnImpl = spawn) {
  const { resolved, platform = process.platform, ...rest } = opts;
  const r = resolved ?? resolveExecutable(cmd, { env: opts.env ?? process.env });
  const group = platform === 'win32' ? {} : { detached: true };
  const child = spawnImpl(r.file, [...r.args, ...args], { ...rest, ...group, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  try { childLedger?.add(child, r.file); } catch { /* the ledger is best effort */ }
  return child;
}

// A spawn 'error' (not a normal child exit). ENOENT has two causes and node names the executable for both: the binary
// vanished after resolve (a CLI mid-update), or the cwd is gone (a swept worktree; idea-821: rn-bc6c5973958c and
// rn-f57bd761eafd read "claude/agy binary not found" while both binaries were present). Name the real one: a missing cwd
// is the task's problem, never the provider's, so it must not read as a binary fault (that caps the provider, idea-826).
export function spawnErrorMessage(cmd, err, { cwd, exists = existsSync } = {}) {
  if (err?.code === 'ENOENT') {
    if (cwd && !safeExists(exists, cwd)) return `working directory not found: ${cwd} (spawn ${cmd} ENOENT; worktree removed?)`;
    return `${cmd} binary not found at ${err.path ?? cmd}`;
  }
  return String(err?.message ?? err);
}
function safeExists(exists, p) { try { return exists(p); } catch { return false; } }

// Kill a child and its descendants. child.kill() on win32 only ends the direct child, so a claude/opencode
// that spawned tools would leak them. taskkill /T /F runs without a shell (args are a fixed list).
// POSIX (audit R4): SIGTERM to the child's process group (-pid; spawnNoShell made it the leader), SIGKILL after a grace if the
// group still lives, /proc descendant walk when the pid leads no group (posixKillTree in server/proc-tree.mjs). posix holds
// test overrides for it (killImpl, readTable, graceMs, selfPid, selfPgid, setTimer, clearTimer).
export function killTree(child, { platform = process.platform, spawnImpl = spawn, posix = {} } = {}) {
  if (!child || (child.exitCode !== null && child.exitCode !== undefined)) return false;
  if (platform === 'win32' && child.pid) {
    try {
      const k = spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      k.on?.('error', () => child.kill());
      k.unref?.();
      return true;
    } catch { /* fall through */ }
  }
  if (platform !== 'win32' && child.pid) {
    // 'refused' (pid <= 1, this process, or one of its ancestors) means nothing may be signalled: no child.kill() either.
    // Only a throw falls through to child.kill().
    let r = null;
    try { r = posixKillTree(child.pid, posix); } catch { /* fall through */ }
    if (r) return r.mode !== 'refused';
  }
  try { child.kill(); } catch { /* already gone */ }
  return true;
}

// Kill a process by pid AND its descendants (ideas 228 + 229): a held agent's background shell (bash run_godot.sh ->
// timeout.exe -> Godot). Killing only the shell on Windows leaves its native children running, orphaned out of the agent's
// tree where nothing counts or kills them. Windows: taskkill /pid <pid> /T /F (no shell, fixed args). POSIX (audit R4):
// posixKillTree with SIGKILL: the process group (a background shell is usually its leader), else a leaf-first /proc
// descendant walk; never pid <= 1, this process or its ancestors ('refused' -> false). A pending SIGTERM grace on the same pid
// escalates now. Callers pass only pids a fresh probe saw under the agent. posix holds test overrides (readTable, selfPid, ...).
export function killPidTree(pid, { platform = process.platform, spawnImpl = spawn, killImpl = process.kill.bind(process), posix = {}, onDone } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform !== 'win32') {
    if (pid <= 1) return false; // never kill(-1) (every process we may signal) or init
    try { return posixKillTree(pid, { ...posix, signal: 'SIGKILL', graceMs: null, killImpl }).mode !== 'refused'; } catch { /* fall through */ }
  }
  if (platform === 'win32') {
    try {
      const k = spawnImpl('taskkill', ['/pid', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      k.on?.('error', () => { try { killImpl(pid); } catch { /* gone */ } });
      k.unref?.();
      if (onDone) { let called = false; const once = (code) => { if (!called) { called = true; onDone(code); } }; k.on?.('close', once); k.on?.('error', () => once(-1)); }
      return true;
    } catch { /* fall through */ }
  }
  try { killImpl(-pid, 'SIGKILL'); return true; } catch { /* not a group leader */ }
  try { killImpl(pid, 'SIGKILL'); } catch { /* already gone */ }
  return true;
}

// killPidTree, resolved once the tree kill finished, with a distinct result: 'closed' (confirmed gone), 'timeout' (not
// confirmed within timeoutMs) or 'failed' (refused / kill or taskkill failed). Windows: taskkill exit 0 is closed; any non-zero exit
// (including 128, leader not found: descendants unknown) is 'failed', not confirmed. POSIX: signal the group (killPidTree), then poll until the group and the leader are gone, bounded by timeoutMs.
// posix.aliveImpl(pid) overrides the liveness probe (tests).
export function killPidTreeWait(pid, { timeoutMs = 5000, pollMs = 25, ...opts } = {}) {
  const win = (opts.platform ?? process.platform) === 'win32';
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    const onDone = win ? (code) => finish(code === 0 ? 'closed' : 'failed') : undefined;
    let sync;
    try { sync = killPidTree(pid, { ...opts, onDone }); } catch { sync = false; }
    if (!sync) return finish('failed');
    if (win) return;
    const probe = opts.posix?.aliveImpl ?? ((p) => {
      for (const target of [-p, p]) { try { process.kill(target, 0); return true; } catch (e) { if (e?.code === 'EPERM') return true; } }
      return false;
    });
    const poll = () => {
      if (settled) return;
      if (!probe(pid)) return finish('closed');
      setTimeout(poll, pollMs);
    };
    poll();
  });
}
