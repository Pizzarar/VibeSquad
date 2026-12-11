// ACP $SHELL gate (acp-mid-turn-drain-gate, docs/lanes/model-agnostic-ops/SPEC.md rows R6 + "ACP mid-turn drain veto"). ACP
// providers have no PreToolUse hook, but they run each tool command as `$SHELL -c <command>` (opencode: process.env.SHELL when
// it is an absolute file, else `bash` from PATH). So the ACP adapter points $SHELL at runner/shell-shim/bash, which judges that
// one command (rule-gates.mjs shellCommandRefusal) and then execs the real shell with VS_SHELL_GATE=1, so the command's own
// descendants are never judged. Not on PATH, and never for Claude (its hook covers it). Not a sandbox: a provider that runs
// /bin/bash directly, or ignores $SHELL, skips it (see the SPEC gap list).
import { accessSync, chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHELL_SHIM = path.join(path.dirname(fileURLToPath(import.meta.url)), 'shell-shim', 'bash');
export const SHELL_SHIM_MARKER = 'VibeSquad ACP shell gate';
/** Set by the shim before it execs the real shell: everything below an agent's command passes through unjudged. */
export const SHELL_GATE_DEPTH_ENV = 'VS_SHELL_GATE';
const KEYS = { real: 'VS_SHELL_REAL', drain: 'VS_SHELL_GATE_DRAIN', node: 'VS_SHELL_GATE_NODE' };
/** Shells that take `-c <command>` the way the shim forwards it; anything else (fish, nu) is replaced by bash/sh. */
const POSIX_SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh']);

// A shim that lost its exec bit would make the provider fail to spawn every command: restore 0755 once per process.
const executableOk = new Set();
function ensureExecutable(file) {
  if (executableOk.has(file)) return;
  try { accessSync(file, fsConstants.X_OK); executableOk.add(file); return; } catch { /* not executable or missing */ }
  try { chmodSync(file, 0o755); accessSync(file, fsConstants.X_OK); executableOk.add(file); } catch { /* read-only: nothing to heal */ }
}

/** Is `file` a copy of the shim (any checkout's): basename bash in a `shell-shim` dir, and its header holds the marker. */
export function isShellShim(file) {
  if (!file || path.basename(file) !== 'bash' || path.basename(path.dirname(path.resolve(file))) !== 'shell-shim') return false;
  let fd;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return false;
    const buf = Buffer.alloc(512);
    return buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0)).includes(SHELL_SHIM_MARKER);
  } catch { return false; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
}

/** The shell the shim execs: the agent's own $SHELL when it is an absolute POSIX shell, else bash, else /bin/sh. */
export function realShellFor(shell, exists = existsSync) {
  const s = String(shell ?? '').trim();
  if (path.isAbsolute(s) && POSIX_SHELLS.has(path.basename(s)) && !isShellShim(s) && exists(s)) return s;
  return exists('/bin/bash') ? '/bin/bash' : '/bin/sh';
}

/**
 * Install (gate=true) or remove the shell gate on `env` in place; returns `env`. Every call first drops what an inherited env
 * carries (a runner started from an agent's shell has VS_SHELL_GATE=1 and SHELL=<a shim>): the depth marker would let every
 * command through, and the shim must not gate an agent that should not have it. win32 or no env: unchanged (the shim is POSIX sh,
 * like runner/git-shim).
 */
export function applyShellGate(env, { gate = false, drainFile = null, platform = process.platform, execPath = process.execPath, shim = SHELL_SHIM } = {}) {
  if (platform === 'win32' || !env) return env;
  const inherited = isShellShim(env.SHELL) || (env.SHELL && path.resolve(env.SHELL) === shim);
  const original = inherited ? env[KEYS.real] : env.SHELL;
  delete env[SHELL_GATE_DEPTH_ENV];
  for (const k of Object.values(KEYS)) delete env[k];
  if (!gate) {
    if (inherited) { if (original) env.SHELL = original; else delete env.SHELL; }
    return env;
  }
  ensureExecutable(shim);
  env[KEYS.real] = realShellFor(original);
  env.SHELL = shim;
  if (drainFile) env[KEYS.drain] = String(drainFile);
  if (/^node(\.exe)?$/i.test(path.basename(execPath ?? ''))) env[KEYS.node] = execPath;
  return env;
}
