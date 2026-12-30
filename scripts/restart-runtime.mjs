#!/usr/bin/env node
// Detached, one-shot restart of the VS runner + VS server (idea-78). Every agent, the Overlord included, runs ON the
// runner, so whoever stops it cuts their own turn. Its static imports are Node built-ins plus server/runtime-dir.mjs, server/proc-tree.mjs, server/posix-path.mjs and server/listener-pid.mjs (all built-ins only) (the coordinated-drain helpers,
// server/restart-coord.mjs, load lazily on a deferral or after a success; a load failure only loses the lead names). It is meant to
// be started detached (`vs restart`, or `Start-Process -WindowStyle Hidden node scripts/restart-runtime.mjs`), so it
// outlives both processes and finishes the job alone.
//
//   node scripts/restart-runtime.mjs [--dry-run] [--wait-timeout <sec=600>] [--stop-timeout <sec=30>] [--boot-timeout <sec=120>] [--no-wait]
//        [--no-force] [--no-resume] [--resume-all-lost] [--resume-verify <sec=90>] [--kill-background] [--port <4180>]
//        [--home <runner home>] [--runtime-dir <dir>] [--node <exe>] [--config-dir <desktop config dir>] [--out-dir <result dir>]
//        [--log <file>] [--vs-home <dir>]
//
// Steps (each logged with a timestamp, all recorded in ~/.vibesquad/restart-<ts>.json):
//   lock -> detect -> marker (server.restarting, refreshed) -> drain (runner refuses new background work, TTL) ->
//   wait runner initial in-flight turns:0 + held:0 (mid-wait turns do not lengthen the wait) -> stop runner -> stop server ->
//   start server (POSIX + the server belongs to the systemd user unit, VIBESQUAD_SYSTEMD_UNIT default vibesquad:
//   `systemctl --user start <unit>`, the unit's VIBESQUAD_START_RUNNER boots the runner; a systemctl failure or an unhealthy
//   unit falls back to the detached launch, loudly; a failed `systemctl stop` of the unit's MainPID aborts instead of SIGTERM,
//   which Restart= would race; result relaunch.mode records which ran) (it boots the runner; a live runner.lock holder still booting is waited on up to RUNNER_BOOT_MAX_MS; fallback,
//   only with no live holder: start the runner directly) -> verify -> resume lost agents -> check each
//   resumed agent leaves `starting` (retry once, then mark it failed) -> clear drain (if that runner is still up) -> clear marker ->
//   result file.
// Background work (an idle agent whose park is held by a suite/build it left running: /health `held`) is never killed by
// default. If it outlasts --wait-timeout the restart is deferred (nothing stopped, exit 4) unless --kill-background.
// idea-604: holders listed only until their first after-turn probe (no shell listed) are settled and repolled first
// (settleUnprobed, up to UNPROBED_SETTLE_MS), read the restart request's way (restart-coord heldShells); unknown is held.
// A deferral names each holder's lane lead (the `vs who lead` resolution) with a ready-to-send drain ask, in the result file
// and the log; `vs restart` then refuses for 30 min until every named lead logged restart-feedback 'drained restart'; the
// next successful restart logs restart-feedback 'restart-done' and sends it to every asked lead (docs/PLAN_COORDINATED_DRAIN.md).
// Stop order: runner (POST /shutdown, token-authed, keeps agents resumable), then the server (Windows: taskkill /T /F, since
// serve.mjs has no state to flush and a plain taskkill never stops headless node.exe; POSIX: SIGTERM then SIGKILL after
// --stop-timeout), then a sweep for a runner the server's supervisor respawned in the gap. Runner force-kill only after
// --stop-timeout or when the runner predates /shutdown; never with --no-force.
// Reuses: runner /health `running`, runner.json + token discovery, the desktop `server.restarting` marker
// (src-tauri restart_marker_fresh: valid 120s, so refreshed every 30s) and server.pid, the desktop's server launch
// (spawn_server_process: node server/serve.mjs, cwd = runtime dir, VIBESQUAD_RUNTIME_DIR/BUNDLED_NODE/PORT/START_RUNNER).
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeDir as sharedRuntimeDir } from '../server/runtime-dir.mjs';
import { posixKillTree } from '../server/proc-tree.mjs';
import { augmentedPath } from '../server/posix-path.mjs';
import { posixListenerPid } from '../server/listener-pid.mjs';

const IS_WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const BOOT_TIMEOUT_DEFAULT_SEC = 120;
// Restart drain (ideas 198 + 186): while the idle wait runs, the runner refuses NEW background work (runner POST /drain).
// TTL = wait timeout + stop timeout + this margin, capped at the runner's 2 h ceiling, so a restart that crashes before its
// finally never leaves the runner draining; the finally clears it on every path that keeps the old runner.
export const DRAIN_MARGIN_SEC = 120;
export const DRAIN_TTL_MAX_MS = 2 * 60 * 60 * 1000;
// idea-653: where this run says what it is doing (pid, phase, wait deadline, running/held), for `vs restart status` and the
// server's restart-request loop (a firing request whose script pid died with no result is aborted, not left for 3 h). Never
// named restart-*.json: server/restart-request.mjs restartResults reads those as results.
export const PROGRESS_FILE = 'vs-restart-progress.json';
export function writeProgress(outDir, rec) {
  const file = path.join(outDir, PROGRESS_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(rec)); renameSync(tmp, file); return true; } catch { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } return false; }
}
// idea-673: `vs restart extend <min>` / `vs restart abort` reach a script that is still waiting for runner idle through this
// file: { pid, nonce, by, at, extendUntil (ms) | abort: { reason } }. Read (and consumed) on each 2 s poll of the wait, for
// this pid only; past the wait (phase 'restarting') nothing reads it, so an abort never cuts a stop or relaunch halfway.
export const CONTROL_FILE = 'vs-restart-control.json';
// Positive acknowledgment written when this script reads and applies a control before leaving its idle wait.
// The CLI only reports cancel success when this ack (or progress.control with the matching nonce) is present.
export const CONTROL_ACK_FILE = 'vs-restart-control-ack.json';
export function writeControlAck(outDir, rec) {
  const file = path.join(outDir, CONTROL_ACK_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(rec)); renameSync(tmp, file); return true; } catch { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } return false; }
}
/**
 * The furthest a wait may be pushed out to, from this run's start (not from now: repeated extends are bounded, and the wait
 * stays well under server/restart-request.mjs FIRING_TIMEOUT_MS, 3 h after the fire).
 */
export const EXTEND_MAX_MS = 2 * 60 * 60 * 1000;
export function takeControl(outDir, pid = process.pid) {
  const file = path.join(outDir, CONTROL_FILE);
  let c;
  try { c = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  if (!c || typeof c !== 'object' || c.pid !== pid) return null; // another (or an earlier) run's: left alone
  try { rmSync(file, { force: true }); } catch { /* read once: the nonce dedupes a repeat */ }
  return c;
}
export function drainTtlMs(opts) {
  const sec = (Number(opts.waitTimeoutSec) || 0) + (Number(opts.stopTimeoutSec) || 0) + DRAIN_MARGIN_SEC;
  return Math.min(DRAIN_TTL_MAX_MS, Math.max(1000, Math.round(sec * 1000)));
}
// Blank, non-numeric or <= 0 env values fall back to the default (a 0ms wait would fail every slow start).
export function bootDefault(v) { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN; return Number.isFinite(n) && n > 0 ? n : BOOT_TIMEOUT_DEFAULT_SEC; }
// idea-1408: bounded grace past the wait deadline when /health reports an in-flight critical shell call (git push,
// git merge, gh pr create|merge). Never defers or aborts: polls up to this grace until critical clears, then cuts.
export const CRITICAL_GRACE_DEFAULT_SEC = 180;
export function criticalGraceDefault(v) { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN; return Number.isFinite(n) && n >= 0 ? n : CRITICAL_GRACE_DEFAULT_SEC; }

// idea-695: the agent that asked for this restart (vs restart passes its caller; the restart-request loop its requester).
export const REQUESTER_RE = /^[A-Za-z0-9][\w.-]{0,63}$/;
// Calm Restarts S2 (RC2): request id binding restart-<ts>.json and vs-restart-progress.json to a restart-request entry.
export const REQUEST_ID_RE = /^[A-Za-z0-9][\w.-]{0,127}$/;
// Calm Restarts S3 (RC1/RC4): expected runtime build-stamp commit verified before stopping anything.
export const EXPECTED_COMMIT_RE = /^[0-9a-f]{7,40}$/i;
/**
 * idea-695 (rr-20261123212542-a218 deferred only on the requester's own `vs restart status` poll loop, pid 951750): a runner
 * /health body with the requester's own held background work taken out, so it never holds or defers the restart that agent
 * asked for. -> { health, excluded } (excluded: { id, work } when the requester held something, else null). Its running
 * turns still count (it ends its turn as before); any other holder is untouched.
 */
export function withoutRequester(h, requester) {
  if (!requester || !h || typeof h !== 'object' || !Array.isArray(h.heldAgents) || !h.heldAgents.includes(requester)) return { health: h, excluded: null };
  const heldAgents = h.heldAgents.filter((id) => id !== requester);
  const heldWork = h.heldWork && typeof h.heldWork === 'object' ? Object.fromEntries(Object.entries(h.heldWork).filter(([id]) => id !== requester)) : h.heldWork;
  const held = typeof h.held === 'number' ? Math.max(0, h.held - (h.held === h.heldAgents.length ? 1 : 0)) : undefined;
  return { health: { ...h, heldAgents, ...(heldWork !== undefined ? { heldWork } : {}), ...(held !== undefined ? { held } : {}) }, excluded: { id: requester, work: h.heldWork?.[requester] ?? [] } };
}

export function parseArgs(argv) {
  const o = { dryRun: false, serverOnly: false, wait: true, force: true, resume: true, killBackground: false, waitTimeoutSec: 600, stopTimeoutSec: 30, resumeVerifySec: 90, bootTimeoutSec: bootDefault(process.env.VS_RESTART_BOOT_TIMEOUT), criticalGraceSec: criticalGraceDefault(process.env.VS_RESTART_CRITICAL_GRACE) };
  const val = (i) => { if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--server-only') o.serverOnly = true;
    else if (a === '--no-wait') o.wait = false;
    else if (a === '--no-force') o.force = false;
    else if (a === '--no-resume') o.resume = false;
    else if (a === '--resume-all-lost') o.resumeAllLost = true;
    else if (a === '--kill-background') o.killBackground = true;
    else if (a === '--resume-verify') o.resumeVerifySec = Number(val(i++));
    else if (a === '--wait-timeout') o.waitTimeoutSec = Number(val(i++));
    else if (a === '--critical-grace') o.criticalGraceSec = Number(val(i++));
    else if (a === '--boot-timeout') { const v = val(i++); o.bootTimeoutSec = v.trim() === '' ? NaN : Number(v); }
    else if (a === '--stop-timeout') o.stopTimeoutSec = Number(val(i++));
    else if (a === '--port') o.port = Number(val(i++));
    else if (a === '--home') o.home = val(i++);
    else if (a === '--runtime-dir') o.runtimeDir = val(i++);
    else if (a === '--node') o.node = val(i++);
    else if (a === '--config-dir') o.configDir = val(i++);
    else if (a === '--out-dir') o.outDir = val(i++);
    else if (a === '--log') o.log = val(i++);
    else if (a === '--vs-home') o.vsHome = val(i++);
    else if (a === '--requester') { const v = val(i++); if (!REQUESTER_RE.test(v)) throw new Error('bad --requester (an agent id)'); o.requester = v; }
    else if (a === '--request-id') { const v = val(i++); if (!REQUEST_ID_RE.test(v)) throw new Error('bad --request-id (a request id)'); o.requestId = v; }
    else if (a === '--expected-commit') { const v = val(i++); if (!EXPECTED_COMMIT_RE.test(v)) throw new Error('bad --expected-commit (7-40 hex chars)'); o.expectedCommit = v.toLowerCase(); }
    else throw new Error(`unknown flag ${a}`);
  }
  for (const k of ['waitTimeoutSec', 'stopTimeoutSec', 'resumeVerifySec', 'criticalGraceSec']) if (!Number.isFinite(o[k]) || o[k] < 0) throw new Error(`bad ${k}`);
  if (!Number.isFinite(o.bootTimeoutSec) || o.bootTimeoutSec <= 0) throw new Error('bad bootTimeoutSec');
  return o;
}

// X1b (docs/PLAN_X1_IDENTITY.md): the relaunched server and runner must never inherit the caller's agent identity. A lead
// running `vs restart` carries VS_AGENT_ID + VS_AGENT_TOKEN; a server started with them would call the runner as that lead.
export const AGENT_ENV_KEYS = ['VS_AGENT_ID', 'PASEO_AGENT_ID', 'VS_AGENT_TOKEN', 'VS_ROLE', 'VS_LANE', 'VS_TEAM', 'VS_ORD', 'VS_PROFILE']; // + the identity claims (R1 L1)
export function stripAgentEnv(env = process.env) {
  const out = { ...env };
  for (const k of AGENT_ENV_KEYS) delete out[k];
  return out;
}

/** Raw `reg query <key> /v Path` -> { type, value } or null. Injectable so tests never touch the registry. */
export function regQueryPath(key, name = 'Path') {
  const r = spawnSync('reg', ['query', key, '/v', name], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0 || !r.stdout) throw new Error(`reg query ${key} failed (${r.status ?? r.error?.message})`);
  const m = new RegExp(`^\\s*${name}\\s+(REG_EXPAND_SZ|REG_SZ)\\s+(.*?)\\s*$`, 'im').exec(r.stdout);
  if (!m) throw new Error(`reg query ${key}: no ${name} value`);
  return { type: m[1], value: m[2] };
}
const PATH_KEYS = ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'HKCU\\Environment'];
const GIT_KEYS = ['HKLM\\SOFTWARE\\GitForWindows', 'HKCU\\SOFTWARE\\GitForWindows', 'HKLM\\SOFTWARE\\WOW6432Node\\GitForWindows'];
const EMPTY_DROP_KEYS = ['HOME', 'SHELL'];
const pathNorm = (p) => p.trim().replace(/[\\/]+$/, '').toLowerCase();
const SYS_DIR_RE = /[\\/](system32|syswow64)([\\/]|$)/i;
/** `where git` (first hit) -> absolute git.exe path or ''. */
export function whereGit() {
  try { const r = spawnSync('where', ['git'], { windowsHide: true, encoding: 'utf8', timeout: 5000 }); return (r.stdout || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || ''; } catch { return ''; }
}
/** Git for Windows root (registry InstallPath, else derived from git.exe on PATH) that has bin\bash.exe or usr\bin\sh.exe; '' if none. Never throws. */
const unq = (s) => String(s ?? '').trim().replace(/^"+|"+$/g, '').trim(); // PATH entries / registry values may be quoted
/** Root for the known git.exe layouts only (<root>\cmd, <root>\bin, <root>\mingw64\bin); '' otherwise (e.g. a scoop shim). */
function gitRootFromExe(exe) {
  const w = path.win32; const dir = w.dirname(unq(exe));
  const leaf = w.basename(dir).toLowerCase();
  if (leaf === 'cmd' || leaf === 'bin') {
    const parent = w.dirname(dir);
    if (/^(mingw64|mingw32)$/i.test(w.basename(parent)) && leaf === 'bin') return w.dirname(parent);
    return parent;
  }
  return '';
}
/**
 * Git for Windows root (registry InstallPath, else derived from git.exe on PATH) that has bin\bash.exe or usr\bin\sh.exe;
 * '' if none. Never throws. regQuery/exists/which are explicit: a missing one means "unavailable", never the real thing.
 */
export function findGitRoot({ regQuery, exists, which, pathList = [] } = {}) {
  const ok = (r) => { try { return !!r && !!exists && (exists(path.win32.join(r, 'bin', 'bash.exe')) || exists(path.win32.join(r, 'usr', 'bin', 'sh.exe'))); } catch { return false; } };
  if (regQuery) for (const k of GIT_KEYS) { try { const r = unq(regQuery(k, 'InstallPath')?.value); if (ok(r)) return r; } catch { /* next */ } }
  const cands = [];
  try { const w = which?.(); if (w) cands.push(w); } catch { /* none */ }
  for (const e of pathList) { try { const g = path.win32.join(unq(e), 'git.exe'); if (exists?.(g)) cands.push(g); } catch { /* skip */ } }
  for (const g of cands) { const r = gitRootFromExe(g); if (ok(r)) return r; }
  return '';
}
/** Put <root>\bin and <root>\usr\bin ahead of the first System32/SysWOW64 entry (the WSL bash.exe stub lives there). */
export function insertGitBin(list, root) {
  const bins = [path.win32.join(root, 'bin'), path.win32.join(root, 'usr', 'bin')];
  const drop = new Set(bins.map(pathNorm));
  const rest = list.filter((e) => !drop.has(pathNorm(e)));
  let at = rest.findIndex((e) => SYS_DIR_RE.test(e));
  if (at < 0) at = rest.length;
  rest.splice(at, 0, ...bins);
  return rest;
}
/**
 * A runtime relaunched from an agent tool shell inherits a stripped env (no Git bin on PATH, HOME=''), and every restart
 * compounds it (idea-178). Win32: PATH = registry machine+user entries first, then inherited extras (dedupe, nothing
 * lost); empty HOME/SHELL removed; exactly one Path key. Never throws. Non-win32 (A6): login-shell PATH + nvm/fnm/volta/npm-prefix dirs appended to PATH.
 */
export function repairShellEnv(env = process.env, { regQuery, exists, which, platform = process.platform, log = () => {}, posixOpts = {} } = {}) {
  if (platform !== 'win32') { // A6: thin systemd/agent PATH -> login-shell PATH + node-manager dirs, merged (nothing dropped)
    try {
      const cur = env.PATH ?? '';
      const next = augmentedPath(env, { ...posixOpts, platform });
      return next === cur ? env : { ...env, PATH: next };
    } catch { return env; }
  }
  const out = { ...env };
  for (const k of EMPTY_DROP_KEYS) if (out[k] === '') delete out[k];
  const pathKeys = Object.keys(out).filter((k) => k.toLowerCase() === 'path');
  const inherited = pathKeys.map((k) => out[k]).find((v) => v) || '';
  try {
    const reg = []; let lastErr = null; let got = 0;
    for (const key of PATH_KEYS) { // read independently: a missing HKCU Path must not discard HKLM (idea-179 L1)
      try {
        if (!regQuery) throw new Error('no registry reader');
        const { type, value } = regQuery(key);
        const v = type === 'REG_EXPAND_SZ' ? value.replace(/%([^%]+)%/g, (m, n) => { const hit = Object.keys(out).find((k) => k.toLowerCase() === n.toLowerCase()); return hit ? out[hit] : m; }) : value;
        reg.push(...v.split(';')); got++;
      } catch (e) { lastErr = e; }
    }
    if (!got) throw lastErr || new Error('no registry Path');
    const seen = new Set(); let list = [];
    for (const e of [...reg, ...inherited.split(';')]) {
      const q = unq(e);
      const n = pathNorm(q);
      if (!n || seen.has(n)) continue;
      seen.add(n); list.push(q);
    }
    try {
      const root = findGitRoot({ regQuery, exists, which, pathList: list });
      if (root) list = insertGitBin(list, root);
    } catch (e) { log(`env repair: git bin skipped (${e?.message || e})`); }
    for (const k of pathKeys) delete out[k];
    out.Path = list.join(';');
  } catch (e) {
    log(`env repair: registry PATH unavailable (${e?.message || e}); keeping inherited PATH`);
    if (pathKeys.length > 1) { for (const k of pathKeys) delete out[k]; out.Path = inherited; } // idea-179 L2: one Path key
  }
  return out;
}

export function vsHome(env = process.env) { return env.VIBESQUAD_HOME || path.join(os.homedir(), '.vibesquad'); }
/** Same rule as src-tauri config_dir(). */
export function desktopConfigDir(env = process.env) {
  if (env.VIBESQUAD_DESKTOP_CONFIG_DIR?.trim()) return env.VIBESQUAD_DESKTOP_CONFIG_DIR.trim();
  if (env.LOCALAPPDATA?.trim()) return path.join(env.LOCALAPPDATA, 'com.vibesquad.desktop');
  if (env.APPDATA?.trim()) return path.join(env.APPDATA, 'com.vibesquad.desktop');
  return path.join(os.homedir(), '.config', 'com.vibesquad.desktop');
}

// ---- process helpers (injectable through deps) ---------------------------------------------------------------------
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * { pid, ppid, cmd } or null (the pid is gone). `cmd: ''` with `unknown: true` means the query failed (Get-CimInstance came
 * back empty or timed out under load, idea-148/328) or the OS would not show the command line: the caller must treat that
 * as UNKNOWN identity, never as "a different process". An empty answer is retried (attempts) before giving up.
 */
export function procInfo(pid, { run = spawnSync, alive = pidAlive, win = IS_WIN, attempts = 3 } = {}) {
  if (!alive(pid)) return null;
  for (let i = 0; i < attempts; i++) {
    let line = '';
    try {
      const r = win
        ? run('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){"$($p.ParentProcessId)|$($p.CommandLine)"}`], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
        : run('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
      line = String(r?.stdout ?? '').trim();
    } catch { /* query failed: retried below */ }
    if (line) {
      let ppid = null; let cmd = '';
      if (win) { const j = line.indexOf('|'); ppid = Number(line.slice(0, j)) || null; cmd = j >= 0 ? line.slice(j + 1).trim() : ''; }
      else { const m = /^\s*(\d+)\s*(.*)$/.exec(line); ppid = m ? Number(m[1]) : null; cmd = m?.[2]?.trim() ?? ''; }
      // The process answered but its command line is hidden (another user / protected): a retry would not change that.
      return cmd ? { pid, ppid, cmd } : { pid, ppid, cmd: '', unknown: true };
    }
    if (!alive(pid)) return null; // exited while we asked
  }
  return { pid, ppid: null, cmd: '', unknown: true };
}

/**
 * The pid in a desktop server.pid file, trusted only when it is alive and a node process (idea-373). A dead pid, a reused pid that
 * is now something else, or garbage is ignored and the file deleted. Unknown identity (command line hidden) counts as live: never
 * delete a pid file on a failed query. Returns the pid or null.
 */
export function readLiveServerPid(file, { info = procInfo, remove = (f) => rmSync(f, { force: true }), read = (f) => readFileSync(f, 'utf8') } = {}) {
  let text;
  try { text = String(read(file)).trim(); } catch { return null; } // no file: nothing to clean
  const pid = /^\d+$/.test(text) ? Number(text) : 0;
  const p = pid > 0 ? info(pid) : null;
  if (p && (p.unknown || /(^|[\\/\s"'])node(\.exe)?(\s|["']|$)/i.test(p.cmd))) return pid;
  try { remove(file); } catch { /* best effort */ }
  return null;
}

/** Pid listening on a TCP port (the VS server), or null. */
export function listenerPid(port, { win = IS_WIN, posix = {} } = {}) {
  try {
    if (win) {
      const r = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      for (const line of String(r.stdout ?? '').split(/\r?\n/)) {
        const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
        if (m && Number(m[1]) === port) return Number(m[2]);
      }
      return null;
    }
    return posixListenerPid(port, posix);
  } catch { return null; }
}

// POSIX (audit R27): the server and runner are started `detached`, so each leads its own process group; signal the group
// (-pid) so their non-detached children go too, else the pid alone (one this script did not start). No /proc descendant walk
// here: a ppid walk from the server would reach the runner it spawned (its own group) and every agent. No escalation timer:
// stopProc waits and calls killHard itself. `win`/`run`/`posix` are test overrides; the win32 branches are unchanged.
const posixSignal = (pid, signal, posix) => {
  try { posixKillTree(pid, { signal, graceMs: null, walk: false, ...posix }); } catch { /* gone */ }
};
/** Graceful: SIGTERM on POSIX (to the process group when pid leads one); plain `taskkill /PID` (no /F) on Windows. */
export function termGracefully(pid, { win = IS_WIN, run = spawnSync, posix = {} } = {}) {
  if (win) { run('taskkill', ['/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 10000 }); return; }
  posixSignal(pid, 'SIGTERM', posix);
}
/** Last resort only. */
export function killHard(pid, { win = IS_WIN, run = spawnSync, posix = {} } = {}) {
  if (win) { run('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 }); return; }
  posixSignal(pid, 'SIGKILL', posix);
}

/** Starts a fully detached process whose stdio goes to a log file. Returns the pid. */
export function spawnDetached(cmd, args, { cwd, env, logFile, onExit }) {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = openSync(logFile, 'a');
  try {
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd], windowsHide: true, shell: false });
    child.on('error', () => {});
    if (typeof onExit === 'function') child.once('exit', (code, signal) => onExit({ code, signal }));
    child.unref();
    return child.pid;
  } finally { closeSync(fd); }
}

const PRE_LISTEN_LOCK_RE = /\b(SERVER_LOCK_REAP_TIMEOUT|SERVER_LOCK_HELD)\b/;

/**
 * idea-3651: read new log output written since `offset` by a replacement server that exited pre-listen.
 * Returns a concise reason string (exit code/signal + stderr reason) when the process exited non-zero or
 * logged SERVER_LOCK_REAP_TIMEOUT / SERVER_LOCK_HELD, or null otherwise (so normal handoff launchers stay unaffected).
 */
function readPreListenDeathReason(logFile, offset, exitInfo) {
  let chunk = '';
  if (logFile) {
    try {
      const size = statSync(logFile).size;
      const start = Math.max(0, Math.min(Number(offset) || 0, size));
      const len = Math.min(4096, Math.max(0, size - start));
      if (len > 0) {
        const fd = openSync(logFile, 'r');
        try {
          const buf = Buffer.alloc(len);
          const n = readSync(fd, buf, 0, len, size - len);
          chunk = buf.subarray(0, n).toString('utf8');
        } finally { closeSync(fd); }
      }
    } catch { /* log file unreadable or missing */ }
  }
  const lines = chunk.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const lockLine = [...lines].reverse().find((l) => PRE_LISTEN_LOCK_RE.test(l)) ?? null;
  const tailLine = lockLine || lines.at(-1) || '';
  const cleanLine = tailLine.replace(/\s+/g, ' ').slice(0, 240);
  const hasBadExit = Boolean(exitInfo && ((exitInfo.code != null && exitInfo.code !== 0) || exitInfo.signal != null));
  if (!hasBadExit && !lockLine) return null;
  const status = exitInfo?.signal
    ? `signal ${exitInfo.signal}`
    : exitInfo?.code != null
      ? `exit code ${exitInfo.code}`
      : 'exited pre-listen';
  return cleanLine ? `${status}: ${cleanLine}` : status;
}

// ---- systemd user unit (forge-host follow-up R, idea-649) ------------------------------------------------------------
// On a forge the server is the systemd user unit vibesquad.service (KillMode=process, Restart=on-failure, env from the unit
// and its drop-ins). A detached relaunch left the unit inactive (MainPID 0) with the new server orphaned in its cgroup, on
// the OLD server's env, so drop-ins (godot.conf) never applied and Restart= supervision was lost. When the restart's server
// belongs to that unit, the stop goes through `systemctl --user stop` (if the unit's MainPID is the server: a plain SIGTERM
// makes serve.mjs exit 128, which Restart=on-failure would restart) and the relaunch is `systemctl --user start`.
// Never on win32. The real systemctl is wired only by the CLI entry below (deps.systemd): tests and other importers get none.
export const SYSTEMD_UNIT_DEFAULT = 'vibesquad';
const LIVE_SERVER_GUARD_SYM = Symbol.for('vibesquad.test.liveServerGuard');
const TEST_FILE_RE = /(^|[\\/])[^\\/]+\.test\.[cm]?[jt]sx?$/;
const TEST_SCRATCH_SEG_RE = /(^|[\\/])(vs-t-|vs-test-home-|vs-test-runtime-)[^\\/]+/;
const SYSTEMD_READONLY_VERBS = new Set(['show', 'status', 'is-active', 'is-enabled', 'cat', 'list-units', 'list-unit-files']);

/** True when `systemctl --user <args>` is mutating (anything outside the read-only allowlist, e.g. stop/start/restart). */
export function isSystemdMutatingArgs(args = []) {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? '');
    if (!a) continue;
    if (a === '--user' || a === '--no-pager' || a === '--quiet' || a === '-q') continue;
    if (a === '-p' || a === '--property') { i++; continue; }
    if (a.startsWith('-')) continue;
    return !SYSTEMD_READONLY_VERBS.has(a);
  }
  return true;
}

/** Walk Linux /proc/<ppid> ancestors for a node test runner (catches grandchildren whose env was wiped). */
function detectTestRunnerAncestor({ startPid = process.ppid, platform = process.platform, readFile = readFileSync } = {}) {
  if (platform !== 'linux') return null;
  let pid = Number(startPid);
  for (let i = 0; i < 8 && Number.isInteger(pid) && pid > 1; i++) {
    try {
      const raw = String(readFile(`/proc/${pid}/cmdline`, 'utf8'));
      const argv = raw.split('\0').filter(Boolean);
      if (argv.length >= 2 && /(^|[\\/])node(\.exe)?$/i.test(argv[0])) {
        for (let j = 1; j < argv.length; j++) {
          const a = argv[j];
          if (a === '-e' || a === '--eval' || a === '--') break;
          if (/^--test(=|-|$)/.test(a) || /live-server-guard-preload\.mjs|test[\\/]setup[\\/]hermetic\.mjs/.test(a) || TEST_FILE_RE.test(a)) {
            return `ancestor pid ${pid} is a test runner`;
          }
        }
      }
      const status = String(readFile(`/proc/${pid}/status`, 'utf8'));
      const m = /^PPid:\s*(\d+)/m.exec(status);
      pid = m ? Number(m[1]) : 0;
    } catch { break; }
  }
  return null;
}

/**
 * Recognises a test run even in a detached grandchild whose env was partly cleaned.
 * Returns a non-empty reason string when under a test run, else null.
 * Only inspects process.argv/execArgv/in-process guard/ancestors when `env === process.env` (so unit tests passing a
 * synthetic clean env object can exercise non-test behavior).
 */
export function detectTestRun(env = process.env, { argv = env === process.env ? process.argv : [], execArgv = env === process.env ? process.execArgv : [], platform = process.platform, readFile = readFileSync, startPid = process.ppid } = {}) {
  if (env) {
    if (env.NODE_TEST_CONTEXT) return 'NODE_TEST_CONTEXT';
    if (env.VITEST) return 'VITEST';
    if (env.JEST_WORKER_ID) return 'JEST_WORKER_ID';
    if (env.NODE_ENV === 'test') return 'NODE_ENV=test';
    if (String(env.VS_TEST_RUN ?? '').trim() === '1') return 'VS_TEST_RUN=1';
    if (env.VIBESQUAD_TEST_LOCK_DIR) return 'VIBESQUAD_TEST_LOCK_DIR';
    if (env.VS_TEST_TMPDIR) return 'VS_TEST_TMPDIR';
    if (env.VS_TEST_REAL_HOME) return 'VS_TEST_REAL_HOME';
    const nodeOpts = String(env.NODE_OPTIONS ?? '');
    if (/live-server-guard-preload\.mjs|test[\\/]setup[\\/]hermetic\.mjs|(?:^|\s)--test(?:=|-|\s|$)/.test(nodeOpts)) return 'NODE_OPTIONS test preload';
    for (const k of ['TMPDIR', 'TEMP', 'TMP']) {
      if (TEST_SCRATCH_SEG_RE.test(String(env[k] ?? ''))) return `${k} is test scratch`;
    }
    for (const k of ['VIBESQUAD_HOME', 'VIBESQUAD_RUNTIME_DIR']) {
      if (TEST_SCRATCH_SEG_RE.test(String(env[k] ?? ''))) return `${k} is test scratch`;
    }
  }
  if (Array.isArray(execArgv) && execArgv.some((a) => /^--test(=|-|$)/.test(a) || /live-server-guard-preload\.mjs|test[\\/]setup[\\/]hermetic\.mjs/.test(a))) return 'execArgv test runner';
  if (Array.isArray(argv) && TEST_FILE_RE.test(argv[1] ?? '')) return 'argv[1] test file';
  if (env === process.env) {
    if (net.Socket.prototype[LIVE_SERVER_GUARD_SYM]) return 'live-server-guard preloaded';
    const anc = detectTestRunnerAncestor({ startPid, platform, readFile });
    if (anc) return anc;
  }
  return null;
}

/** Realpath of deepest existing ancestor + missing tail, for reliable home equality across symlinks/slashes. */
export function normalizeHomePath(dir) {
  let cur = path.resolve(String(dir));
  const tail = [];
  for (;;) {
    try { return path.join(realpathSync(cur), ...tail.reverse()); } catch { /* walk up */ }
    const up = path.dirname(cur);
    if (up === cur) return path.resolve(String(dir));
    tail.push(path.basename(cur));
    cur = up;
  }
}

/** Read a process's environment from Linux `/proc/<pid>/environ` -> plain object, or null when unavailable. */
export function readProcEnv(pid, { platform = process.platform, readFile = readFileSync } = {}) {
  if (platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = String(readFile(`/proc/${pid}/environ`, 'utf8'));
    if (!raw) return null;
    const out = {};
    for (const entry of raw.split('\0')) {
      const i = entry.indexOf('=');
      if (i > 0) out[entry.slice(0, i)] = entry.slice(i + 1);
    }
    return Object.keys(out).length ? out : null;
  } catch { return null; }
}

/**
 * Establish that a running server PID on `port` belongs to `callerHome`. Fails closed when ownership cannot be established.
 * Precedence: (1) authoritative process env (`/proc/<pid>/environ` on Linux); (2) `<callerHome>/server.json` or
 * `<callerHome>/studio-scheduler/server.lock` matching `serverPid` when process env is unavailable (e.g. non-Linux).
 */
export function verifyServerHomeOwnership({ serverPid, port, callerHome, procEnv = readProcEnv, readJsonFn = readJson } = {}) {
  if (!serverPid) return { ok: true, serverHome: null, via: 'no-server' };
  if (!callerHome || !String(callerHome).trim()) {
    return { ok: false, serverHome: null, via: 'no-caller-home', reason: `caller VIBESQUAD_HOME is unknown; refusing to stop server pid ${serverPid} on port ${port}` };
  }
  const want = normalizeHomePath(callerHome);
  const pEnv = typeof procEnv === 'function' ? procEnv(serverPid) : null;
  if (pEnv && typeof pEnv === 'object') {
    const raw = String(pEnv.VIBESQUAD_HOME ?? '').trim() || (String(pEnv.HOME ?? '').trim() ? path.join(String(pEnv.HOME).trim(), '.vibesquad') : '');
    if (raw) {
      const got = normalizeHomePath(raw);
      if (got !== want) {
        return { ok: false, serverHome: got, via: 'proc-environ', reason: `running server pid ${serverPid} on port ${port} belongs to VIBESQUAD_HOME ${got}, not caller home ${want}; refusing to stop it` };
      }
      return { ok: true, serverHome: got, via: 'proc-environ' };
    }
  }
  const disc = readJsonFn(path.join(want, 'server.json'));
  if (disc && Number(disc.pid) === serverPid && (disc.port == null || Number(disc.port) === port)) {
    return { ok: true, serverHome: want, via: 'server.json' };
  }
  const lock = readJsonFn(path.join(want, 'studio-scheduler', 'server.lock'));
  if (lock && Number(lock.pid) === serverPid) {
    return { ok: true, serverHome: want, via: 'server.lock' };
  }
  return { ok: false, serverHome: null, via: 'unknown', reason: `cannot establish that running server pid ${serverPid} on port ${port} belongs to caller VIBESQUAD_HOME ${want} (no matching /proc environ, server.json, or server.lock); refusing to stop it` };
}

/** VIBESQUAD_SYSTEMD_UNIT: { unit } (default vibesquad, a trailing .service dropped), or { unit: null, reason } when off/invalid. */
export function systemdUnitName(env = process.env) {
  const raw = String(env.VIBESQUAD_SYSTEMD_UNIT ?? '').trim();
  if (!raw) return { unit: SYSTEMD_UNIT_DEFAULT };
  if (/^(off|none|no|0|false)$/i.test(raw)) return { unit: null, reason: `disabled by VIBESQUAD_SYSTEMD_UNIT=${raw}` };
  if (!/^[A-Za-z0-9:_.@-]+$/.test(raw) || raw.startsWith('-')) return { unit: null, reason: `VIBESQUAD_SYSTEMD_UNIT=${JSON.stringify(raw)} is not a unit name` };
  return { unit: raw.replace(/\.service$/, '') };
}
/** `systemctl --user <args>` -> { status, stdout, stderr }; never throws. Agent identity stripped; XDG_RUNTIME_DIR defaulted (the user bus). */
export function systemctlUser(args, { env = process.env, run = spawnSync, uid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  if (isSystemdMutatingArgs(args)) {
    const testReason = detectTestRun(env);
    if (testReason) {
      const msg = `REFUSED: systemctl --user ${args.join(' ')} blocked under a test run (${testReason})`;
      try { process.stderr.write(`${msg}\n`); } catch { /* ignore */ }
      return { status: 1, stdout: '', stderr: msg };
    }
  }
  const e = stripAgentEnv(env);
  if (!e.XDG_RUNTIME_DIR && uid != null) e.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  try {
    const r = run('systemctl', ['--user', ...args], { env: e, encoding: 'utf8', timeout: 150000 }); // stop waits out TimeoutStopSec (90s default)
    return { status: r.status ?? null, stdout: String(r.stdout ?? ''), stderr: String(r.stderr || r.error?.message || (r.signal ? `killed by ${r.signal}` : '')).trim() };
  } catch (e2) { return { status: null, stdout: '', stderr: String(e2?.message ?? e2) }; }
}
/**
 * idea-666 nit: `systemctl --user <args>` without blocking the event loop -> Promise<{ status, stdout, stderr }>; never rejects.
 * Used for stop/start, which can block up to TimeoutStopSec: under spawnSync the 30s marker refresh could not run and the
 * desktop's 120s restart marker went stale mid-restart. Same env handling and 150s cap as systemctlUser (status null on timeout).
 */
export function systemctlUserAsync(args, { env = process.env, spawnFn = spawn, uid = typeof process.getuid === 'function' ? process.getuid() : null, timeoutMs = 150000 } = {}) {
  if (isSystemdMutatingArgs(args)) {
    const testReason = detectTestRun(env);
    if (testReason) {
      const msg = `REFUSED: systemctl --user ${args.join(' ')} blocked under a test run (${testReason})`;
      try { process.stderr.write(`${msg}\n`); } catch { /* ignore */ }
      return Promise.resolve({ status: 1, stdout: '', stderr: msg });
    }
  }
  const e = stripAgentEnv(env);
  if (!e.XDG_RUNTIME_DIR && uid != null) e.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  return new Promise((resolve) => {
    let out = ''; let err = ''; let done = false; let child; let timer = null;
    const finish = (status, why = '') => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve({ status, stdout: out, stderr: (err || why).trim() }); };
    try { child = spawnFn('systemctl', ['--user', ...args], { env: e, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e2) { finish(null, String(e2?.message ?? e2)); return; }
    child.stdout?.on('data', (c) => { out += c; });
    child.stderr?.on('data', (c) => { err += c; });
    child.on('error', (e2) => finish(null, String(e2?.message ?? e2)));
    child.on('close', (code, signal) => finish(code ?? null, signal ? `killed by ${signal}` : ''));
    timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* gone */ } finish(null, `timed out after ${Math.round(timeoutMs / 1000)}s`); }, timeoutMs);
  });
}
/** The real systemd deps (CLI entry only): ctl = systemctl --user (sync: show), ctlAsync = the same off the event loop (stop/start), cgroup = /proc/<pid>/cgroup text or null. */
export const realSystemd = (env = process.env) => ({ ctl: (args) => systemctlUser(args, { env }), ctlAsync: (args) => systemctlUserAsync(args, { env }), cgroup: (pid) => { try { return readFileSync(`/proc/${pid}/cgroup`, 'utf8'); } catch { return null; } } });
const SHOW_PROPS = ['LoadState', 'ActiveState', 'SubState', 'UnitFileState', 'MainPID', 'ControlGroup', 'Environment', 'EnvironmentFiles', 'WorkingDirectory', 'KillMode', 'Result', 'ExecMainStatus'];
/** `systemctl --user show <unit>` -> { ok, props } (props: key -> value), or { ok: false, error }. */
export function systemdShow(sd, unit) {
  const r = sd.ctl(['show', `${unit}.service`, ...SHOW_PROPS.flatMap((p) => ['-p', p])]);
  if (r.status !== 0) return { ok: false, error: `systemctl --user show ${unit}: ${r.stderr || `exit ${r.status}`}`.slice(0, 300) };
  const props = {};
  for (const line of r.stdout.split(/\r?\n/)) { const i = line.indexOf('='); if (i > 0) props[line.slice(0, i)] = line.slice(i + 1); }
  return { ok: true, props };
}
const unitEnvVar = (envProp, key) => { const m = new RegExp(`(?:^|\\s)"?${key}=([^\\s"]*)`).exec(envProp ?? ''); return m ? m[1] : null; };
const ACTIVE_STATES = new Set(['active', 'activating', 'reloading', 'deactivating']);
const ENABLED_STATES = new Set(['enabled', 'enabled-runtime', 'linked', 'linked-runtime']);
/** Does a /proc/<pid>/cgroup text place the pid in the unit's cgroup (v2 `0::/...`, v1 `N:name=systemd:/...`)? */
export function inUnitCgroup(text, unit, controlGroup = '') {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const p = line.split(':').slice(2).join(':').trim();
    if (!p) continue;
    if (controlGroup && (p === controlGroup || p.startsWith(`${controlGroup}/`))) return true;
    if (p.endsWith(`/${unit}.service`) || p.includes(`/${unit}.service/`)) return true;
  }
  return false;
}
/**
 * Should this restart relaunch through the systemd user unit? null off Linux or with no systemd deps (behaviour unchanged).
 * Else { unit, use, reason, evidence[], warnings[], refuse?, ... }. Needs: a loaded unit with KillMode=process whose
 * VIBESQUAD_PORT (default 4180) is this restart's port, plus any one of: the live server pid sits in the unit's cgroup (also the
 * orphaned state: unit inactive, detached server in its cgroup), the unit is active, or it is enabled (it is the declared owner
 * of this port, e.g. the server is down). `refuse` (a reason): the restart must not touch the server at all (R1 M1).
 */
export const READOPT_HINT = "docs/lanes/forge-host/RUNBOOK.md 'Re-adopt vibesquad.service'";
/** systemd WorkingDirectory as show prints it ('-' / '!' prefixes, '~' = home) -> an absolute path, or null when unset. */
const unitWorkDir = (wd) => { const v = String(wd ?? '').replace(/^[-!]+/, '').trim(); if (!v) return null; return v === '~' ? os.homedir() : v.startsWith('~/') ? path.join(os.homedir(), v.slice(2)) : v; };
export function detectSystemd({ port, serverPid, env = process.env, platform = process.platform, sd = null, launchCwd = null, callerHome = null, serverHome = null }) {
  if (platform !== 'linux' || !sd) return null; // systemd user units are Linux-only (no systemctl on macOS: no noise there)
  const { unit, reason } = systemdUnitName(env);
  if (!unit) return { unit: null, use: false, reason, evidence: [], warnings: [] };
  const testReason = detectTestRun(env);
  if (testReason) {
    const refuse = `refusing to stop/start/restart systemd unit ${unit}.service under a test run (${testReason}); set VIBESQUAD_SYSTEMD_UNIT=off for isolated restart tests`;
    return { unit, use: false, loadState: null, activeState: null, unitFileState: null, mainPid: 0, controlGroup: null, workingDirectory: null, environmentFiles: null, killMode: null, unitPort: null, serverStartsRunner: true, evidence: [], warnings: [], reason: `refused under test run (${testReason})`, refuse };
  }
  const show = systemdShow(sd, unit);
  // R1 L: a failed show means the restart cannot tell whether the unit owns the server: say so in result.warnings. No systemctl
  // binary at all (ENOENT: a Linux host without systemd) has no unit to own anything: reason only.
  if (!show.ok) return { unit, use: false, reason: show.error, evidence: [], warnings: /ENOENT/.test(show.error) ? [] : [`${show.error}; relaunching detached, not through ${unit}.service. If the server belongs to that unit, re-adopt it: ${READOPT_HINT}`] };
  const p = show.props;
  const unitPort = Number(unitEnvVar(p.Environment, 'VIBESQUAD_PORT')) || 4180;
  const sr = String(unitEnvVar(p.Environment, 'VIBESQUAD_START_RUNNER') ?? '').toLowerCase();
  const out = { unit, use: false, loadState: p.LoadState ?? null, activeState: p.ActiveState ?? null, unitFileState: p.UnitFileState ?? null, mainPid: Number(p.MainPID) || 0, controlGroup: p.ControlGroup || null, workingDirectory: unitWorkDir(p.WorkingDirectory), environmentFiles: p.EnvironmentFiles || null, killMode: p.KillMode || null, unitPort, serverStartsRunner: !(sr === '0' || sr === 'false'), evidence: [], warnings: [] };
  if (p.LoadState !== 'loaded') return { ...out, reason: `unit ${unit}.service not loaded (${p.LoadState ?? 'unknown'})` };
  // A port mismatch is a legitimate other server (a dev server on 4181 beside the forge unit): no warning.
  if (unitPort !== port) return { ...out, reason: `unit ${unit}.service serves port ${unitPort}, this restart is for port ${port}` };
  const serverIsMain = !!serverPid && serverPid === out.mainPid;
  if (serverPid && (serverIsMain || inUnitCgroup(sd.cgroup(serverPid), unit, p.ControlGroup))) out.evidence.push(serverIsMain ? 'server is the unit MainPID' : 'server pid in unit cgroup (orphaned: not the MainPID)');
  if (ACTIVE_STATES.has(p.ActiveState)) out.evidence.push(`unit ${p.ActiveState}`);
  if (ENABLED_STATES.has(p.UnitFileState)) out.evidence.push(`unit ${p.UnitFileState}`);
  out.use = out.evidence.length > 0;
  out.reason = out.use ? out.evidence.join(', ') : `unit ${unit}.service neither active nor enabled and the server is not in its cgroup`;
  // Home ownership check: a caller whose VIBESQUAD_HOME is not the unit's home must never stop/start/restart the unit.
  if (out.use || serverIsMain) {
    const rawUnitHome = unitEnvVar(p.Environment, 'VIBESQUAD_HOME');
    const rawUnitUserHome = unitEnvVar(p.Environment, 'HOME');
    let unitHome = null;
    if (rawUnitHome) unitHome = normalizeHomePath(rawUnitHome);
    else if (p.EnvironmentFiles) unitHome = serverHome ? normalizeHomePath(serverHome) : null;
    else unitHome = normalizeHomePath(path.join(rawUnitUserHome || os.homedir(), '.vibesquad'));
    out.unitHome = unitHome;
    const wantHome = normalizeHomePath(callerHome ?? vsHome(env));
    if (!unitHome) {
      out.use = false;
      out.refuse = `cannot establish VIBESQUAD_HOME for systemd unit ${unit}.service (EnvironmentFiles set without VIBESQUAD_HOME in Environment= and no verified running server home); refusing to stop/start/restart the unit`;
    } else if (unitHome !== wantHome) {
      out.use = false;
      out.refuse = `caller VIBESQUAD_HOME (${wantHome}) does not match systemd unit ${unit}.service home (${unitHome}); refusing to stop/start/restart the unit`;
    }
  }
  // R1 M1: only KillMode=process keeps the runner, the agents and this script (all in the unit's cgroup when the restart comes
  // from an agent or the server) alive when the unit's main process stops. With any other mode (control-group, mixed; empty =
  // systemd's default control-group) a `systemctl stop` kills the whole cgroup, and so does a plain SIGTERM of the MainPID (the
  // unit's main process exits, systemd stops the unit and kills what is left; a SIGTERM exit is clean, so Restart=on-failure
  // does not bring it back). So: never stop/start through such a unit, and if the server IS its MainPID refuse the restart
  // before anything is touched. An orphan (not the MainPID) or a down server is safe to relaunch detached: warned.
  if (out.use && out.killMode !== 'process') {
    const km = `KillMode=${out.killMode || '(unset: control-group)'}`;
    out.use = false;
    out.reason = `unit ${unit}.service has ${km}: stopping it kills its whole cgroup (runner, agents, this restart); set KillMode=process (was: ${out.evidence.join(', ')})`;
    if (serverIsMain) {
      out.refuse = `server pid ${serverPid} is the MainPID of ${unit}.service, which has ${km}: any stop of it (systemctl stop or SIGTERM) kills the unit's whole cgroup, including the runner, the agents and this restart, and leaves the server down. Nothing was stopped. Set KillMode=process in the unit (systemctl --user edit ${unit}; daemon-reload), then restart again`;
    } else out.warnings.push(`${out.reason}. Relaunching detached, not through the unit. Fix the unit, then re-adopt it: ${READOPT_HINT}`);
  }
  if (out.use) { // R1 L: the unit relaunch runs other code / env than the detached launch would
    if (launchCwd && out.workingDirectory && path.resolve(out.workingDirectory) !== path.resolve(launchCwd)) out.warnings.push(`unit ${unit}.service WorkingDirectory ${out.workingDirectory} differs from the server's runtime dir ${launchCwd}: the relaunched server and runner run the code in ${out.workingDirectory}`);
    if (!out.workingDirectory) out.warnings.push(`unit ${unit}.service sets no WorkingDirectory: serve.mjs is resolved against the user manager's cwd`);
    if (out.environmentFiles) out.warnings.push(`unit ${unit}.service has EnvironmentFiles (${out.environmentFiles}): VIBESQUAD_PORT / VIBESQUAD_START_RUNNER set there are not seen by this detection (read from Environment= only: port ${unitPort} assumed)`);
  }
  return out;
}

/** GET (or POST) returning { status, body } over http, or https with a self-signed cert (the server's mux). */
export function httpCall(url, { method = 'GET', headers = {}, timeoutMs = 5000, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers: body ? { 'content-type': 'application/json', ...headers } : headers, rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => { let body = s; try { body = s ? JSON.parse(s) : null; } catch { /* text */ } resolve({ status: res.statusCode, body }); });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(method === 'POST' ? (body ? JSON.stringify(body) : '{}') : undefined);
  });
}

const VS_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'vs.mjs');
/** One `vs` call as the owner's shell (agent identity stripped, X1b). Never throws: { ok } or { ok: false, error }. */
export function runVs(args, env = process.env) {
  const r = spawnSync(process.execPath, [VS_CLI, ...args], { env: stripAgentEnv(env), cwd: path.dirname(path.dirname(VS_CLI)), encoding: 'utf8', timeout: 60000, windowsHide: true });
  return r.status === 0 ? { ok: true } : { ok: false, error: String(r.error?.message || r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 300) };
}
const loadCoord = () => import('../server/restart-coord.mjs');
// runner.lock helpers (bootingHolder/readLock/RUNNER_BOOT_MAX_MS, idea-260), lazy like coord: the static imports stay Node built-ins.
const loadLock = () => import('../runner/lock.mjs');
const loadClosure = () => import('../server/runner-closure.mjs');
const loadFileLock = () => import('../server/file-lock.mjs');
const defaultDeps = { coord: loadCoord, coordFallback: loadCoord, lock: loadLock, runnerRestartNeeded: null, withSyncLock: null, runVs: (args, env = process.env) => runVs(args, env), regQuery: regQueryPath, exists: existsSync, which: whereGit, sleep, now: () => Date.now(), pidAlive, procInfo, procEnv: readProcEnv, listenerPid, termGracefully, killHard, spawnDetached, httpCall, serverStopMode: IS_WIN ? 'tree-kill' : 'graceful', platform: process.platform, systemd: null };

// ---- detection -----------------------------------------------------------------------------------------------------
function readJson(file) { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } }

const looksLikeRuntime = (dir) => !!dir && existsSync(path.join(dir, 'server', 'serve.mjs'));

/** Everything the run needs, from the live system. Pure reads. */
export async function detect(opts, d = defaultDeps, env = process.env, detectState) {
  const home = opts.home ?? path.join(vsHome(env), 'runner');
  const port = opts.port ?? (Number(env.VIBESQUAD_PORT) || 4180);
  const configDir = opts.configDir ?? desktopConfigDir(env);
  const runner = await detectRunner(home, d, { detectState });
  const spid = d.listenerPid(port);
  return finishDetect({ opts, d, env, home, port, configDir, runner, spid });
}

const isRunnerCmd = (cmd) => /runner[\\/]server\.mjs/.test(cmd ?? '');

/** The runner as discovery files (runner.json + runner.lock) + a live probe describe it right now (re-run before acting on it). */
export async function detectRunner(home, d = defaultDeps, { healthTimeouts = HEALTH_TIMEOUTS_MS, detectState } = {}) {
  const detectFn = detectState ?? (await resolveCoord(d, ['detectRunnerState'])).detectRunnerState.detectRunnerState;
  let bootMaxMs;
  try {
    const lockLib = await d.lock();
    if (Number.isFinite(lockLib?.RUNNER_BOOT_MAX_MS)) bootMaxMs = lockLib.RUNNER_BOOT_MAX_MS;
  } catch { /* use detectRunnerState default */ }
  return detectFn(home, {
    alive: d.pidAlive,
    procInfo: d.procInfo,
    probeHealth: (r) => probeRunnerHealth(r, d, healthTimeouts),
    now: d.now(),
    ...(bootMaxMs !== undefined ? { bootMaxMs } : {}),
  });
}

const COORD_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'restart-coord.mjs');
/** idea-3893: the refusal when server/restart-coord.mjs does not load or lacks a required export. */
export function coordLoadRefusal(e, { needDrainGuard = true } = {}) {
  const err = String(e?.message ?? e ?? 'unknown error').split(/\r?\n/)[0].slice(0, 200);
  const blocked = needDrainGuard ? 'the drain guard' : 'runner detection';
  return `vs restart: refused: restart-coord failed to load (${err}); ${blocked} cannot run, so nothing was stopped. ` +
    `Repair ${COORD_FILE} (check it with node --check, or re-sync the runtime by running npm run sync-runtime from the VibeSquad source checkout), then rerun vs restart; no timer retries. ` +
    `--kill-background is owner-only (the owner's per-run OK) and does not repair this; agents must not use it.`;
}

/**
 * idea-3893: the one place that picks restart-coord exports. For each name, the module that provides it: d.coord if its
 * export is callable, else d.coordFallback (loaded only when needed). checkCoord, detectRunner and the drain guard all go
 * through here, so they always use the same callable. Throws the first load error, or `no <name> export`.
 */
export async function resolveCoord(d, names) {
  const mods = [];
  let loadErr = null;
  const pick = (name) => mods.find((m) => typeof m?.[name] === 'function') ?? null;
  for (const load of [d.coord, d.coordFallback ?? loadCoord]) {
    if (mods.length && names.every(pick)) break;
    if (typeof load !== 'function') continue;
    try { const m = await load(); if (m) mods.push(m); } catch (e) { loadErr ??= e; }
  }
  if (!mods.length) throw loadErr ?? new Error('restart-coord did not load');
  const out = {};
  for (const name of names) {
    out[name] = pick(name);
    if (!out[name]) throw loadErr ?? new Error(`no ${name} export`);
  }
  return out;
}

/**
 * idea-3893 (Solid973 M1): only a full restart without --kill-background runs drainGuard. --server-only never drains and
 * never falls back to a full restart (it refuses instead), so it needs only detectRunnerState; the full branch still
 * resolves drainGuard itself before draining and refuses when it is missing.
 */
export function needsDrainGuard(opts) {
  return !opts?.killBackground && !opts?.serverOnly;
}

/**
 * idea-3893: load restart-coord (via resolveCoord) and check the exports this run needs, before detection, so a syntax
 * error or a missing export (detectRunnerState always; drainGuard for a full restart without --kill-background, see needsDrainGuard) goes through the coord-load
 * refusal in both --dry-run and normal mode. Returns the validated modules for each export.
 */
export async function checkCoord(d, { needDrainGuard = true } = {}) {
  return resolveCoord(d, ['detectRunnerState', ...(needDrainGuard ? ['drainGuard'] : [])]);
}

// idea-344 (2be31012 restart): with loop lag at lagMax 1981ms a single 3s /health window missed a live runner, which was
// then "treated as gone" and taken down by the server tree-kill with no graceful stop and no fold-index save. /health is now
// retried with growing timeouts and a backoff (worst case ~16s, spent only while it does not answer).
export const HEALTH_TIMEOUTS_MS = [3000, 5000, 5000];
/** First line a launched restart-runtime appends to its --log (cli/vs.mjs RESTART_STARTED_LINE mirrors it, idea-355). */
export const STARTED_LINE = 'restart-runtime started';
/** Machine-readable guard outcome line emitted after the pre-stop guard phase (cli/vs.mjs RESTART_GUARD_PREFIX mirrors it, S4 M1). */
export const GUARD_OUTCOME_PREFIX = 'restart-runtime guard: ';
/** Machine-readable lock-wait marker emitted when waiting on sync.lock (cli/vs.mjs RESTART_LOCK_WAIT_PREFIX mirrors it, idea-4011). */
export const LOCK_WAIT_PREFIX = 'restart-runtime lock-wait: ';
const HEALTH_BACKOFF_MS = [1000, 2000];
/** idea-375: how long a restart whose waited-on runner vanished polls runner.json for a supervisor-started replacement. */
export const REPLACEMENT_WAIT_MS = 10000;

/**
 * The runner's token-checked /health, lag-tolerant: { body, outcomes, refused }. body is the 200 body or null (no discovery,
 * no token, never answered, never 200). refused: every try was ECONNREFUSED, i.e. nothing listens on the runner's port (a
 * lagging runner still accepts the connection and times out instead). A 401 is another token: retrying cannot help.
 */
async function probeRunnerHealth(runner, d, timeouts = HEALTH_TIMEOUTS_MS) {
  if (!runner.port || !runner.token) return { body: null, outcomes: ['no runner discovery'], refused: false };
  const outcomes = [];
  for (let i = 0; i < timeouts.length; i++) {
    if (i) await d.sleep(HEALTH_BACKOFF_MS[i - 1] ?? HEALTH_BACKOFF_MS.at(-1));
    try {
      const h = await d.httpCall(`http://127.0.0.1:${runner.port}/health`, { headers: { authorization: `Bearer ${runner.token}` }, timeoutMs: timeouts[i] });
      if (h.status === 200) return { body: h.body, outcomes, refused: false };
      outcomes.push(`status ${h.status}`);
      if (h.status === 401) break;
    } catch (e) { outcomes.push(e?.code === 'ECONNREFUSED' ? 'refused' : String(e?.code || e?.message || e)); }
  }
  return { body: null, outcomes, refused: outcomes.length > 0 && outcomes.every((o) => o === 'refused') };
}

/**
 * Is runner.pid the runner right now? { state, pi, health? }. state: 'runner' (its command line says so, or the line was
 * unreadable and the token-checked /health answers with exactly that pid; a body without a pid does not count), 'recycled' (a readable command line that is not the
 * runner: the only positive mismatch), 'gone' (no such process, also when it exits while /health is retried), 'unknown'
 * (alive, unreadable command line, and the lag-tolerant /health does not confirm: never killed by pid; portClosed says
 * whether anything listens on the runner's port at all; see stopUnconfirmed in restartRuntime, idea-344).
 */
async function runnerIdentity(runner, d) {
  const pi = d.procInfo(runner.pid);
  if (!pi) return { state: 'gone', pi: null };
  if (pi.cmd) return { state: isRunnerCmd(pi.cmd) ? 'runner' : 'recycled', pi };
  const probe = await probeRunnerHealth(runner, d);
  if (probe.body && probe.body.pid === runner.pid) return { state: 'runner', pi, health: probe.body, via: 'health' };
  if (!d.pidAlive(runner.pid)) return { state: 'gone', pi: null };
  return { state: 'unknown', pi, portClosed: probe.refused, healthOutcomes: probe.outcomes };
}

async function finishDetect({ opts, d, env, home, port, configDir, runner, spid }) {
  const callerHome = opts.vsHome ?? opts.outDir ?? vsHome(env);
  const si = spid ? d.procInfo(spid) : null;
  const homeCheck = verifyServerHomeOwnership({ serverPid: spid, port, callerHome, procEnv: d.procEnv });
  const server = { port, pid: spid, cmd: si?.cmd ?? null, parent: si?.ppid ?? null, isServe: /serve\.mjs/.test(si?.cmd ?? ''), health: null, home: homeCheck.serverHome, homeCheck };
  if (spid) {
    for (const scheme of ['http', 'https']) {
      try {
        const h = await d.httpCall(`${scheme}://127.0.0.1:${port}/api/health`, { timeoutMs: 3000 });
        if (h.status === 200) { server.health = { scheme, ...(typeof h.body === 'object' && h.body ? h.body : {}) }; break; }
      } catch { /* try the next scheme */ }
    }
  }
  // Launch plan: flags > the live server's own node/runtime dir > the installed runtime > this checkout.
  let nodeExe = opts.node ?? null;
  let runtimeDir = opts.runtimeDir ?? null;
  let launchSource = opts.runtimeDir ? 'flag' : null;
  if (!runtimeDir) {
    const exe = /^"([^"]+)"|^(\S+)/.exec(server.cmd ?? '');
    const liveExe = exe?.[1] ?? exe?.[2];
    if (liveExe && looksLikeRuntime(path.dirname(liveExe))) { runtimeDir = path.dirname(liveExe); nodeExe ??= liveExe; launchSource = 'live server'; }
  }
  if (!runtimeDir) {
    const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const desktop = IS_WIN ? [path.join(local, 'com.vibesquad.desktop', 'runtime')] : [];
    const explicit = env.VIBESQUAD_RUNTIME_DIR?.trim(); // an explicit override outranks the desktop app's runtime
    for (const c of explicit ? [sharedRuntimeDir(env)] : [...desktop, sharedRuntimeDir(env)]) {
      if (looksLikeRuntime(c)) { runtimeDir = c; launchSource = 'installed runtime'; break; }
    }
  }
  if (!runtimeDir) { runtimeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); launchSource = 'this checkout'; }
  if (!nodeExe) {
    const bundled = path.join(runtimeDir, IS_WIN ? 'node.exe' : 'node');
    nodeExe = existsSync(bundled) ? bundled : process.execPath;
  }
  const serverLaunch = {
    node: nodeExe, args: ['server/serve.mjs'], cwd: runtimeDir, source: launchSource,
    logFile: path.join(opts.outDir ?? vsHome(env), `serve-${port}.log`),
    env: { VIBESQUAD_RUNTIME_DIR: runtimeDir, VIBESQUAD_BUNDLED_NODE: nodeExe, VIBESQUAD_PORT: String(port), VIBESQUAD_START_RUNNER: '1' },
  };
  const runnerLaunch = { node: nodeExe, args: [path.join(runtimeDir, 'runner', 'server.mjs'), '--home', home], cwd: runtimeDir, logFile: path.join(home, 'runner.log') };
  // forge-host R: is the server the systemd user unit's (null on win32 / without systemd deps: the detached launch, unchanged)
  const systemd = detectSystemd({ port, serverPid: spid, env, platform: d.platform, sd: d.systemd, launchCwd: runtimeDir, callerHome, serverHome: homeCheck.serverHome });
  return { home, callerHome, port, configDir, runner, server, serverLaunch, runnerLaunch, systemd, outDir: opts.outDir ?? vsHome(env) };
}

async function runnerCall(det, d, method, route, timeoutMs = 10000, body = null) {
  const { runner } = det;
  if (!runner.port || !runner.token) throw Object.assign(new Error('no runner discovery'), { code: 'RUNNER_DOWN', transport: true });
  return d.httpCall(`http://127.0.0.1:${runner.port}${route}`, { method, headers: { authorization: `Bearer ${runner.token}` }, timeoutMs, ...(body ? { body } : {}) });
}
const agentList = (body) => (Array.isArray(body) ? body : Array.isArray(body?.agents) ? body.agents : []);
const brief = (a) => ({ id: a.id, title: a.title ?? a.name ?? null, status: a.status });

/**
 * A 202 from /resume only means the job was accepted. Each resumed agent must leave `starting` within --resume-verify;
 * a stuck one is retried once (POST /unwedge {retry}), and one still stuck after that is stopped and logged as failed
 * (POST /unwedge: it then reads `lost`, visible in vs who / the roster, and a send can still resume it) instead of sitting in
 * "initializing" with a live slot until the next restart re-resumes it (idea-109).
 */
async function verifyResumed(det, d, opts, result, step, fail) {
  const ids = result.resumedAgents.filter((a) => a.ok).map((a) => a.id);
  if (!ids.length) return;
  const stuck = async (list) => {
    const out = [];
    for (const id of list) {
      try {
        const r = await runnerCall(det, d, 'GET', `/agents/${encodeURIComponent(id)}`, 5000);
        if (r.status === 200 && r.body?.status === 'starting') out.push(id);
      } catch { /* unreachable: not proven stuck */ }
    }
    return out;
  };
  const waitOut = async (list) => {
    const end = d.now() + opts.resumeVerifySec * 1000;
    let left = await stuck(list);
    while (left.length && d.now() < end) { await d.sleep(2000); left = await stuck(left); }
    return left;
  };
  const unwedge = async (id, body) => {
    try {
      const r = await runnerCall(det, d, 'POST', `/agents/${encodeURIComponent(id)}/unwedge`, 10000, body);
      return r.status === 200 ? (r.body?.action ?? null) : `http ${r.status}`; // 404: a runner build without /unwedge
    } catch (e) { return `error ${e.message}`; }
  };
  let left = await waitOut(ids);
  if (!left.length) { step('resumed agents started', { count: ids.length }); return; }
  const retried = [];
  for (const id of left) retried.push({ id, action: await unwedge(id, { retry: true }) });
  step('resume stuck in starting, retried once', { afterSec: opts.resumeVerifySec, retried });
  left = await waitOut(left);
  for (const id of left) result.resumeFailed.push({ id, action: await unwedge(id, { retry: false, reason: `still starting ${opts.resumeVerifySec}s after a restart resume and one retry` }) });
  if (result.resumeFailed.length) fail('resume verify', `${result.resumeFailed.length} agent(s) never left 'starting': ${result.resumeFailed.map((x) => x.id).join(', ')}`);
  else step('resumed agents started after retry', { count: retried.length });
}

// K3 (H1): reconcile lane commitment ledgers against the verified post-restart build stamp
// BEFORE re-priming pilot leads or broadcasting restart-done, so leads never see stale ready_to_try chips.
export async function reconcilePilotCommitments(det, d, result, step, agents, { baseHome } = {}) {
  if (!baseHome) return;
  try {
    const [{ reconcileCommitments, commitmentLedgerPath }, { readPreview }, { readBuildStamp }, { toAgent }] = await Promise.all([
      import('../server/commitments.mjs'),
      import('../server/branch-preview.mjs'),
      import('../server/stale-runtime.mjs'),
      import('../server/backend/runner-backend.mjs'),
    ]);
    const stamp = typeof d.stampOf === 'function'
      ? d.stampOf()
      : (det.serverLaunch?.cwd ? readBuildStamp(det.serverLaunch.cwd) : null);
    const stampCommit = typeof stamp?.commit === 'string' && stamp.commit.trim() ? stamp.commit.trim() : null;
    const scopes = new Map();
    const addScope = (team, lane) => {
      const t = String(team ?? '').trim().toLowerCase();
      const l = String(lane ?? '').trim().toLowerCase();
      if (t && l) scopes.set(`${t}:${l}`, { teamId: t, laneId: l });
    };
    for (const raw of agents ?? []) {
      const a = raw?.meta && !raw?.labels ? toAgent(raw) : raw;
      addScope(a?.labels?.team, a?.labels?.lane);
    }
    const cmtRoot = path.join(baseHome, 'commitments');
    if (existsSync(cmtRoot)) {
      for (const entry of readdirSync(cmtRoot, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const stem = entry.name.slice(0, -5);
        const dotIdx = stem.indexOf('.');
        if (dotIdx > 0 && dotIdx === stem.lastIndexOf('.')) {
          addScope(stem.slice(0, dotIdx), stem.slice(dotIdx + 1));
        }
      }
    }
    const reconciled = [];
    const errors = [];
    for (const scope of scopes.values()) {
      try {
        const ledgerFile = commitmentLedgerPath(scope, { rootDir: baseHome });
        if (!existsSync(ledgerFile)) continue;
        const rec = await reconcileCommitments(scope, {
          rootDir: baseHome,
          currentStampCommit: stampCommit,
          getPreviewStampCommit: (record) => {
            if (!record?.previewRef) return null;
            try {
              return readPreview(scope.teamId, record.previewRef, { home: baseHome, forCommitmentSha: record.sha })?.pinnedSha ?? null;
            } catch {
              return null;
            }
          },
          nowMs: d.now(),
        });
        if (rec?.demoted?.length || rec?.added?.length) {
          reconciled.push({ ...scope, demoted: rec.demoted.length, added: rec.added.length });
        }
      } catch (err) {
        const error = err?.message ?? String(err);
        errors.push({ ...scope, error });
        step('reconcile commitment lane failed', { ...scope, error });
      }
    }
    if (reconciled.length) {
      result.reconciledCommitments = reconciled;
      step('reconciled commitments', { lanes: reconciled.length, demoted: reconciled.reduce((n, x) => n + x.demoted, 0) });
    }
    if (errors.length) {
      result.reconcileCommitmentErrors = errors;
    }
  } catch (err) {
    step('reconcile commitments failed', { error: err?.message ?? String(err) });
  }
}

// Reconcile only agents actually resumed by this restart. The lane transaction
// resolves an interrupted POST from its runner receipt before planning a resend.
export async function reprimePilotLeads(det, d, result, step, agents, opts = {}) {
  const ids = new Set(result.resumedAgents.filter(a => a.ok).map(a => a.id));
  for (const a of result.resumeFailed) ids.delete(a.id);
  if (!ids.size) return;
  const out = [];
  try {
    const { resumePilotLead, hasPilotLanes } = await import('../server/lead-handoff.mjs');
    if (!hasPilotLanes(opts)) return;
    const { toAgent } = await import('../server/backend/runner-backend.mjs');
    const convert = a => a.meta ? toAgent(a) : a;
    const roster = agents.map(convert);
    for (const agent of roster.filter(a => ids.has(a.id))) {
      const route = '/agents/' + encodeURIComponent(agent.id);
      try {
        const sent = await resumePilotLead(agent, roster, async () => {
          const r = await runnerCall(det, d, 'GET', route, 5000);
          return r.status === 200 && !['starting', 'lost', 'exited'].includes(r.body.status) ? convert(r.body) : null;
        }, async (text, ticket) => {
          const r = await runnerCall(det, d, 'POST', route + '/input', 15000, { text, ...ticket });
          return r.status === 202 ? r.body : { ok: false };
        }, opts);
        if (sent) out.push({ id: agent.id, ...sent });
      } catch (err) { out.push({ id: agent.id, ok: false, error: err.message }); }
    }
  } catch (err) { out.push({ ok: false, error: err.message }); }
  if (out.length) {
    result.reprimed = out;
    step('re-primed pilot leads', { count: out.length, failed: out.filter(a => !a.ok).length });
  }
}

/** idea-604: how long `vs restart` settles unprobed-only holders before deferring: park grace (3 s) + one snapshot (20 s cap) + margin. */
export const UNPROBED_SETTLE_MS = 30_000;
export const UNPROBED_SETTLE_POLL_MS = 2_000;

/**
 * idea-604: a runner /health body's held list read the restart request's way (restart-coord heldShells): { clean } when it
 * holds nothing, else heldShells' { shells, unprobed, unprobedOnly }. null = unknown (no held list in the body, ids that do
 * not match the held count, no heldWork map, no heldShells): never read as clean or as unprobed.
 */
export function healthHeldTruth(h, coord) {
  if (!h || typeof h !== 'object' || !Array.isArray(h.heldAgents)) return null;
  const held = h.held ?? h.heldAgents.length;
  if (held === 0 && h.heldAgents.length === 0) return { clean: true };
  if (h.heldAgents.length !== held || !h.heldWork || typeof h.heldWork !== 'object' || typeof coord?.heldShells !== 'function') return null;
  return coord.heldShells({ ids: h.heldAgents, work: h.heldWork });
}

/**
 * idea-604: settle-and-repoll at the wait deadline. Only when the last /health (`last`) is unprobed-only per
 * healthHeldTruth: repoll through `fetchHealth` until the runner holds nothing (clean), a holder shows real shells
 * (shells), a poll fails or reads as unknown (unknown), or UNPROBED_SETTLE_MS / its poll count runs out (timeout).
 * Returns null when no settle applied, else { outcome, health, pollError? }: `health` is the last body read as a
 * consistent held list (the caller applies it); an unknown poll is never applied, so the caller defers on the last
 * consistent list. Only clean lets the restart go on. A coord load failure skips the settle (it defers as before).
 */
export async function settleUnprobed({ d, fetchHealth, step, last }) {
  let coord = null;
  try { coord = await d.coord(); } catch { return null; }
  const first = healthHeldTruth(last, coord);
  if (!first?.unprobedOnly) return null;
  step('settling unprobed holders', { unprobed: first.unprobed, settleSec: UNPROBED_SETTLE_MS / 1000, note: 'no shell listed yet: held until the first after-turn probe; repolled before any deferral' });
  const end = d.now() + UNPROBED_SETTLE_MS;
  let outcome = 'timeout';
  let health = null;
  let pollError = null;
  for (let i = 0; i < Math.ceil(UNPROBED_SETTLE_MS / UNPROBED_SETTLE_POLL_MS) && d.now() < end; i++) {
    await d.sleep(UNPROBED_SETTLE_POLL_MS);
    let h;
    try { h = await fetchHealth(); } catch (e) { pollError = e?.message ?? String(e); outcome = 'unknown'; break; }
    const t = healthHeldTruth(h, coord);
    if (!t) { outcome = 'unknown'; break; }
    health = h;
    if (t.clean) { outcome = 'clean'; break; }
    if (!t.unprobedOnly) { outcome = 'shells'; break; }
  }
  step('unprobed holders settled', { outcome, ...(health ? { held: health.held ?? health.heldAgents.length, heldAgents: health.heldAgents } : {}), ...(pollError ? { error: pollError } : {}) });
  return { outcome, health, ...(pollError ? { pollError } : {}) };
}

/**
 * D3 done broadcast: after a successful restart, every lead asked to drain by the deferrals since the last successful
 * restart gets restart-feedback 'restart-done' in its lane log and a direct message, so it lifts the hold. Best effort:
 * a failed log/send is recorded in result.doneBroadcast, never turns a good restart into a failure.
 */
async function captureDoneBroadcast(d, outDir) {
  try {
    const coord = await d.coord();
    const chain = coord.deferralChain(outDir, { now: d.now() });
    return { coord, chain, error: null };
  } catch (e) {
    return { coord: null, chain: null, error: e };
  }
}

async function doneBroadcast(d, outDir, result, step, captured = null) {
  try {
    if (captured?.error) throw captured.error;
    const coord = captured?.coord ?? await d.coord();
    const chain = captured ? captured.chain : coord.deferralChain(outDir, { now: d.now() });
    if (!chain?.leads.length) return;
    const text = coord.doneText(new Date(d.now()).toISOString());
    const lanes = new Map(chain.leads.map((l) => [`${l.team}/${l.lane}`, l]));
    const logged = [...lanes.values()].map((l) => ({ team: l.team, lane: l.lane, ...d.runVs(['log', 'restart-feedback', coord.DONE_TEXT, '--team', l.team, '--lane', l.lane]) }));
    const sent = chain.leads.map((l) => ({ leadId: l.leadId, lane: l.lane, ...d.runVs(['send', l.leadId, text, '--server-ping']) }));
    result.doneBroadcast = { leads: chain.leads.map((l) => l.leadId), logged, sent };
    step('done broadcast', result.doneBroadcast);
  } catch (e) {
    result.doneBroadcast = { error: e.message };
    step('done broadcast failed', { error: e.message });
  }
}

/** `vs restart` runs us via WMI, which drops its env: restore what it passed as flags (VIBESQUAD_HOME, R2 L2 VIBESQUAD_PORT). */
export function applyLaunchEnv(opts, env = process.env) {
  if (opts.vsHome) env.VIBESQUAD_HOME = opts.vsHome;
  if (Number.isInteger(opts.port) && opts.port > 0) env.VIBESQUAD_PORT = String(opts.port);
  return env;
}

// idea-4002: OS-owned mutex name in front of restart-runtime.lock; only the name holder touches the lock file, busy/unavailable always refuses.
// Single-user app: another Linux account holding the abstract socket only causes refusal, never two restarts (M2 accepted).
export function restartPipePath(outDir, platform = process.platform) {
  const key = platform === 'win32' ? realpathSync.native(outDir).toLowerCase() : realpathSync(outDir);
  const name = 'vs-restart-' + createHash('sha256').update(key).digest('hex').slice(0, 32);
  return platform === 'linux' ? '\0' + name : '\\\\.\\pipe\\' + name;
}
export function takeRestartName(outDir, platform = process.platform, onError = null) {
  if (platform !== 'linux' && platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const sockPath = restartPipePath(outDir, platform);
      const srv = net.createServer((sock) => sock.destroy());
      srv.once('error', (e) => { onError?.(e); done('busy'); });
      srv.listen({ path: sockPath, exclusive: true }, () => { srv.removeAllListeners('error'); srv.on('error', () => {}); srv.unref(); done(srv); });
    } catch (e) { onError?.(e); done('busy'); }
  });
}
const releaseRestartName = (srv) => srv ? new Promise((r) => { try { srv.close(() => r()); } catch { r(); } }) : Promise.resolve();

// ---- the run -------------------------------------------------------------------------------------------------------
export async function restartRuntime(opts, deps = {}, env = process.env, log = (line) => console.log(line)) {
  // R2 L2: D3's vs log/send run with restartRuntime's env (the WMI child's restored VIBESQUAD_HOME/PORT), not a bare process.env.
  const injectedRunVs = deps.runVs ?? defaultDeps.runVs;
  const d = { ...defaultDeps, ...deps, runVs: (args) => injectedRunVs(args, env) };
  opts = { resumeVerifySec: 90, ...opts };
  const outDir = opts.outDir ?? vsHome(env);
  const confHome = opts.vsHome ?? outDir;
  const configDir = opts.configDir ?? desktopConfigDir(env);
  const needDrainGuard = needsDrainGuard(opts);
  const result = {
    startedAt: new Date(d.now()).toISOString(),
    dryRun: !!opts.dryRun,
    ...(opts.requestId ? { requestId: opts.requestId } : {}),
    mode: 'full',
    serverRestarted: false,
    runnerRestarted: false,
    targetCommit: null,
    steps: [],
    cutAgents: [],
    resumedAgents: [],
    resumeFailed: [],
    errors: [],
    oldHash: null,
    newHash: null,
    forced: [],
    ok: false,
  };
  const step = (name, detail = {}) => {
    const rec = { step: name, at: new Date(d.now()).toISOString(), ...detail };
    result.steps.push(rec);
    log(`[${rec.at}] ${name}${Object.keys(detail).length ? ' ' + JSON.stringify(detail) : ''}`);
  };

  if (opts.dryRun) {
    // idea-3893: a restart-coord that does not load (or lacks an export) refuses here, as the normal run does.
    let coord;
    try { coord = await checkCoord(d, { needDrainGuard }); } catch (e) {
      const msg = coordLoadRefusal(e, { needDrainGuard });
      step('refused: restart-coord failed to load', { error: String(e?.message ?? e) });
      result.errors.push(msg);
      log(msg);
      return result;
    }
    const det = await detect(opts, d, env, coord.detectRunnerState.detectRunnerState);
    let agents = [];
    if (det.runner.health) { try { agents = agentList((await runnerCall(det, d, 'GET', '/agents?full=1')).body); } catch { /* listed below as unknown */ } }
    let runningConferences = [];
    try {
      const coord = await d.coord();
      if (coord?.liveConferenceRounds) runningConferences = coord.liveConferenceRounds(confHome, { now: d.now(), alive: d.pidAlive });
    } catch { /* best effort */ }
    result.plan = {
      detected: {
        runner: { pid: det.runner.pid, alive: det.runner.alive, state: det.runner.state ?? null, booting: !!det.runner.booting, ...(det.runner.lockPid ? { lockPid: det.runner.lockPid } : {}), identity: det.runner.identity ?? null, port: det.runner.port, parentPid: det.runner.parent, cmd: det.runner.cmd, health: det.runner.health, hasToken: !!det.runner.token },
        server: { pid: det.server.pid, port: det.server.port, cmd: det.server.cmd, isServe: det.server.isServe, parentPid: det.server.parent, health: det.server.health },
        runningAgents: agents.filter((a) => a.status === 'running').map(brief),
        heldAgents: det.runner.health?.heldAgents ?? [],
        lostAgents: agents.filter((a) => a.status === 'lost').map(brief),
        runningConferences,
        markerFile: path.join(det.configDir, 'server.restarting'),
        ...(det.systemd ? { systemd: det.systemd } : {}),
      },
      steps: [
        ...(opts.serverOnly ? [
          (d.platform === 'win32' || d.serverStopMode === 'tree-kill')
            ? `server-only requested: refused on ${d.platform} (${d.serverStopMode}); run vs restart request for a full restart with a drain`
            : 'server-only requested: under sync.lock verify build-stamp.json, runner bootCommit, empty pending["runner-restart"], and runnerRestartNeeded=false (else refuse; nothing is restarted)',
        ] : []),
        ...(opts.expectedCommit ? [`verify build-stamp.json matches --expected-commit ${opts.expectedCommit.slice(0, 7)}`] : []),
        `touch ${path.join(det.configDir, 'server.restarting')} (refreshed every 30s)`,
        ...(opts.wait ? [`drain: runner POST /drain (ttl ${Math.round(drainTtlMs(opts) / 1000)}s): new background work is refused while waiting; cleared at the end`] : []),
        opts.wait ? `wait for runner /health running:0 and held:0${opts.requester ? ` (not counting requester ${opts.requester}'s own held work)` : ''} (timeout ${opts.waitTimeoutSec}s; then running turns are cut and recorded, and held background work ${opts.killBackground ? 'is killed (--kill-background)' : 'defers the restart (nothing stopped, exit 4)'})` : 'skip waiting (--no-wait)',
        det.runner.alive ? `stop runner pid ${det.runner.pid} via POST /shutdown (token-authed, keeps agents resumable: no exit events), force after ${opts.stopTimeoutSec}s${opts.force ? '' : ' (disabled: --no-force)'}` : det.runner.booting ? `runner pid ${det.runner.lockPid} booting (holds runner.lock, runner.json not yet published)` : det.runner.identity === 'unknown' && det.runner.pid ? `runner pid ${det.runner.pid} alive, identity unknown: stop only via token /shutdown (never killed by pid)` : 'runner not running: nothing to stop',
        det.systemd?.refuse ? `REFUSE: ${det.systemd.refuse}` : (det.server.pid && det.server.homeCheck && !det.server.homeCheck.ok) ? `REFUSE: ${det.server.homeCheck.reason}` : det.server.pid ? (det.server.isServe ? `stop server pid ${det.server.pid}: ${d.serverStopMode === 'tree-kill' ? 'taskkill /T /F (serve.mjs has no state to flush)' : det.systemd?.use && det.systemd.mainPid === det.server.pid ? `systemctl --user stop ${det.systemd.unit} (KillMode=process: the main pid only); a failed stop aborts the restart (no SIGTERM: Restart= would race the relaunch)` : `SIGTERM, force after ${opts.stopTimeoutSec}s`}; then sweep any runner it respawned` : `REFUSE: pid ${det.server.pid} on port ${det.server.port} is not a serve.mjs process`) : `server not running on port ${det.server.port}: nothing to stop`,
        det.systemd?.use
          ? `start server: systemctl --user start ${det.systemd.unit} (systemd user unit, ${det.systemd.reason}; unit env + drop-ins apply, code from the unit WorkingDirectory ${det.systemd.workingDirectory ?? '(unset)'}${det.systemd.serverStartsRunner ? '; it boots the runner' : '; unit sets VIBESQUAD_START_RUNNER off: runner started directly below'}); if systemctl fails or the server is not healthy in time: systemctl --user stop ${det.systemd.unit}, free the port (a serve.mjs is stopped, anything else aborts), then detached ${det.serverLaunch.node} ${det.serverLaunch.args.join(' ')} (cwd ${det.serverLaunch.cwd}), logged loudly`
          : `start server: ${det.serverLaunch.node} ${det.serverLaunch.args.join(' ')} (cwd ${det.serverLaunch.cwd}, from ${det.serverLaunch.source}, log ${det.serverLaunch.logFile}); it boots the runner`,
        `fallback if the runner is not up after 45s: ${det.runnerLaunch.node} ${det.runnerLaunch.args.join(' ')}`,
        'verify: runner /health hash, GET /agents?full=1, server /api/health',
        opts.resume ? `POST /agents/:id/resume for every agent that is status=lost after the restart but was not lost before it (--resume-all-lost: every lost agent); each must leave 'starting' within ${opts.resumeVerifySec}s, else one retry, else it is stopped and logged as failed (reads lost)` : 'skip resume (--no-resume)',
        `clear marker, write ${path.join(det.outDir, 'restart-<ts>.json')}`,
      ],
      launch: { server: det.serverLaunch, runner: det.runnerLaunch },
    };
    result.ok = true;
    return result;
  }

  // Idempotence: one restart at a time. Only the OS-name holder may touch the lock file; a live holder under 45 min refuses.
  mkdirSync(outDir, { recursive: true });
  const lockFile = path.join(outDir, 'restart-runtime.lock');
  const markerFile = path.join(configDir, 'server.restarting');
  const takeLock = () => {
    let fd;
    try { fd = openSync(lockFile, 'wx'); } catch { return false; }
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: d.now() }));
      const toClose = fd; fd = undefined;
      closeSync(toClose);
      return true;
    } catch {
      if (fd !== undefined) { try { closeSync(fd); } catch {} }
      try { rmSync(lockFile, { force: true }); } catch {}
      return false;
    }
  };
  const emitGuardOutcome = (payload) => {
    log(`[${new Date(d.now()).toISOString()}] ${GUARD_OUTCOME_PREFIX}${JSON.stringify(payload)}`);
  };

  const LOCK_STALE_MS = 45 * 60000;
  let lastCode = null;
  const refuseBusy = (holder) => {
    const who = holder?.pid ? ` (pid ${holder.pid})` : '';
    step('abort', { reason: `another restart is running${who}` });
    emitGuardOutcome({ ok: false, reason: 'already-running', message: `vs restart: another restart is already running${who}` });
    result.errors.push('already running'); result.alreadyRunning = true; return result;
  };
  const refuseName = () => {
    if (lastCode === 'EADDRINUSE') {
      const msg = `another restart is already running; if it has been going for more than 45 minutes it may be stuck, and the lock file at ${lockFile} names its pid`;
      step('abort', { reason: msg });
      emitGuardOutcome({ ok: false, reason: 'already-running', message: `vs restart: ${msg}` });
      result.errors.push('already running'); result.alreadyRunning = true; return result;
    }
    const suffix = lastCode ? ` (${lastCode})` : '';
    step('restart mutex unavailable', { code: lastCode });
    emitGuardOutcome({ ok: false, reason: 'lock-failed', message: `vs restart: could not take restart lock${suffix}` });
    result.errors.push(`could not take restart lock${suffix}`); return result;
  };
  const nameServer = await takeRestartName(outDir, d.platform, (e) => { lastCode = e?.code ?? null; });
  if (nameServer === 'busy') return refuseName();
  let lockTaken = false;
  try {
    if (!takeLock()) {
      const holder = readJson(lockFile);
      if (holder && d.pidAlive(holder.pid) && holder.pid !== process.pid && d.now() - holder.at < LOCK_STALE_MS) return refuseBusy(holder);
      rmSync(lockFile, { force: true });
      if (!takeLock()) { emitGuardOutcome({ ok: false, reason: 'lock-failed', message: 'vs restart: could not take restart lock' }); result.errors.push('could not take restart lock'); return result; }
    }
    lockTaken = true;
  } finally { if (!lockTaken) await releaseRestartName(nameServer); }
  // idea-653 / Calm Restarts S2: progress for vs restart status and the request loop (best effort: a write failure never fails the restart).
  const progress = (phase, extra = {}) => writeProgress(outDir, { pid: process.pid, startedAt: result.startedAt, ...(opts.requestId ? { requestId: opts.requestId } : {}), phase, at: new Date(d.now()).toISOString(), ...extra });
  let lastControl = null; // idea-673: the last control read (its nonce is the CLI's acknowledgement; kept on 'finished')
  const touchMarker = () => {
    try { mkdirSync(configDir, { recursive: true }); if (existsSync(markerFile)) utimesSync(markerFile, new Date(), new Date()); else writeFileSync(markerFile, String(process.pid)); } catch (e) { result.errors.push(`marker: ${e.message}`); }
  };
  let markerTimer = null;
  // idea-666 nit: systemctl stop/start can block up to TimeoutStopSec (90s default; capped at 150s). Run them off the event loop
  // (ctlAsync: the 30s marker refresh keeps firing) and touch the marker right before and after, so the desktop never sees a
  // stale (>120s) marker mid-call. A deps.systemd without ctlAsync (tests, importers) uses its ctl.
  const ctlLong = async (args) => {
    touchMarker();
    try { return await (d.systemd.ctlAsync ? d.systemd.ctlAsync(args) : d.systemd.ctl(args)); } finally { touchMarker(); }
  };
  let drainOn = null; // { runner: { port, token } }: the runner this restart set a drain on (cleared in the finally)
  // S1 (RC3): shared 409 -> 503/transport rediscovery handler (server/restart-coord.mjs admitRunnerDrain).
  const getCoordHelpers = async () => {
    let mod = null;
    try { mod = await d.coord(); } catch {}
    if (!mod?.admitRunnerDrain || !mod?.handleDrainAdmission) {
      const fallback = await loadCoord();
      mod = { admitRunnerDrain: mod?.admitRunnerDrain ?? fallback.admitRunnerDrain, handleDrainAdmission: mod?.handleDrainAdmission ?? fallback.handleDrainAdmission };
    }
    return mod;
  };
  const setRunnerDrain = async (ttlMs, reason, handlers = {}) => {
    const { admitRunnerDrain: admit, handleDrainAdmission: dispatch } = await getCoordHelpers();
    const adm = await admit({
      attempt: () => runnerCall(det, d, 'POST', '/drain', 5000, { ttlMs, reason }),
      rediscover: async () => { det.runner = await detectRunner(det.home, d); },
      sleep: d.sleep,
      now: d.now,
      ...(opts.drainAdmitTimeoutMs !== undefined ? { timeoutMs: opts.drainAdmitTimeoutMs } : {}),
      ...(opts.drainAdmitIntervalMs !== undefined ? { intervalMs: opts.drainAdmitIntervalMs } : {}),
    });
    if (handlers && Object.keys(handlers).length) {
      dispatch(adm, {
        onDeferred: deferForRestartGate,
        ...handlers,
      });
    }
    return adm;
  };
  const deferForRestartGate = (adm) => {
    result.deferred = { reason: 'restart-gate', gateClosed: true, lastStatus: adm.lastStatus ?? 409, error: adm.error ?? 'restart gate is closed' };
    step('deferred: runner restart gate closed', result.deferred);
    result.errors.push(`deferred: runner restart gate closed (${adm.error ?? 'HTTP 409'}); nothing was stopped`);
    throw new Error('abort');
  };
  // R2 L (idea-375): an adopted replacement runner booted without our drain (drain.json may still hold the old one's until): set the
  // drain on it and point drainOn there, so an abort after the adoption (preflight refusal, a failed stop) clears it instead of
  // leaving it to its TTL. No drain was set (no /drain, --no-wait): nothing to move.
  const moveDrain = async (fromPid) => {
    if (!drainOn) return;
    await setRunnerDrain(drainTtlMs(opts), `vs restart pid ${process.pid} (adopted from pid ${fromPid})`, {
      onAccepted: () => { drainOn = { runner: { port: det.runner.port, token: det.runner.token } }; step('drain moved to adopted runner', { pid: det.runner.pid }); },
      onFailed: (adm) => step('drain not moved to adopted runner', { pid: det.runner.pid, ...(adm.httpStatus ? { status: adm.httpStatus } : {}), ...(adm.lastStatus ? { lastStatus: adm.lastStatus } : {}), error: adm.error }),
    });
  };
  const fail = (what, e) => { result.errors.push(`${what}: ${e?.message ?? e}`); step('error', { what, error: String(e?.message ?? e) }); };
  // forge-host R: a degraded-but-up outcome (systemd relaunch fell back, unit not adopted, odd unit config): never an error.
  const warn = (msg) => { result.warnings = [...(result.warnings ?? []), msg]; log(`WARNING: ${msg}`); };

  let det;
  const resultFile = path.join(outDir, `restart-${result.startedAt.replace(/[:.]/g, '-')}.json`);
  const writeResult = (logPath = false) => {
    result.finishedAt = new Date(d.now()).toISOString();
    try {
      // idea-3893: temp + rename in the same dir, so a reader never sees half a file (first write or the final rewrite).
      // Solid971 L1: a random name created exclusively (wx), so a planted file or symlink in a shared --out-dir is never followed;
      // a path that already existed (EEXIST) is never ours, so it is left alone on error.
      const tmpFile = `${resultFile}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        (d.writeFileSync ?? writeFileSync)(tmpFile, JSON.stringify(result, null, 2), { flag: 'wx', encoding: 'utf8' });
        renameSync(tmpFile, resultFile);
      } catch (e) { if (e?.code !== 'EEXIST') { try { rmSync(tmpFile, { force: true }); } catch { /* best effort */ } } throw e; }
      result.resultFile = resultFile;
      if (logPath) log(`result: ${resultFile}`);
      return true;
    } catch (e) {
      log(`could not write result: ${e.message}`);
      return false;
    }
  };
  const refuseCoord = (e) => {
    const msg = coordLoadRefusal(e, { needDrainGuard });
    step('refused: restart-coord failed to load', { error: String(e?.message ?? e) });
    result.errors.push(msg);
    // idea-3893: save before the ack so a request loop reading on the ack finds the full message; finally rewrites the same file.
    result.ok = false;
    const saved = writeResult(false) && existsSync(resultFile); // never point the ack at a file that is not there
    emitGuardOutcome({ ok: false, reason: 'coord-load-failed', message: msg, ...(saved ? { resultFile } : {}) });
    throw new Error('abort');
  };
  try {
    progress('starting');
    // idea-3893: detection and the drain guard need restart-coord; one that does not load (or lacks detectRunnerState /
    // drainGuard) refuses here, before anything is touched, so detection never fails with "detectFn is not a function".
    let coord;
    try { coord = await checkCoord(d, { needDrainGuard }); } catch (e) { refuseCoord(e); }
    // Detection happens under the lock: a concurrent run can no longer change what we read.
    det = await detect(opts, d, env, coord.detectRunnerState.detectRunnerState);
    result.oldHash = det.runner.health?.hash ?? null;
    const stampDir = (det.systemd?.use && det.systemd.workingDirectory) ? det.systemd.workingDirectory : det.serverLaunch?.cwd;
    for (const w of det.systemd?.warnings ?? []) warn(w); // forge-host R1: show failed, KillMode, WorkingDirectory, EnvironmentFiles
    // R1 M1: the server is the MainPID of a unit without KillMode=process: stopping it would take the unit's whole cgroup down
    // (runner, agents, this script). Refuse before the marker, the drain or any stop: nothing has been touched.
    if (det.systemd?.refuse) {
      result.relaunch = { mode: 'refused', unit: det.systemd.unit, detection: det.systemd };
      emitGuardOutcome({ ok: false, reason: 'systemd-refused', message: `vs restart: refused: ${det.systemd.refuse}`, resultFile });
      fail('server stop', det.systemd.refuse);
      throw new Error('abort');
    }
    if (det.server.pid && det.server.homeCheck && !det.server.homeCheck.ok) {
      emitGuardOutcome({ ok: false, reason: 'home-mismatch', message: `vs restart: refused: ${det.server.homeCheck.reason}`, resultFile });
      fail('server stop', det.server.homeCheck.reason);
      throw new Error('abort');
    }

    // Shared helpers used by both --server-only and full restart paths.
    const notServeMsg = (pid, pi) => (pi?.unknown
      ? `pid ${pid} on port ${det.port}: command line could not be read (process query failed or timed out); refusing to touch it`
      : `pid ${pid} on port ${det.port} is not serve.mjs; refusing to touch it`);
    const stopProc = async (label, pid, graceful) => {
      await graceful();
      const end = d.now() + opts.stopTimeoutSec * 1000;
      while (d.pidAlive(pid) && d.now() < end) await d.sleep(250);
      if (!d.pidAlive(pid)) { step(`${label} stopped gracefully`, { pid }); return true; }
      if (!opts.force) { fail(`${label} stop`, `pid ${pid} still alive after ${opts.stopTimeoutSec}s and --no-force`); return false; }
      d.killHard(pid);
      result.forced.push({ label, pid, reason: 'graceful stop timed out' });
      await d.sleep(500);
      step(`${label} force-killed`, { pid, alive: d.pidAlive(pid) });
      return !d.pidAlive(pid);
    };
    const sysd = det.systemd;
    const stopServerGracefully = async (pid) => {
      if (sysd?.use && sysd.killMode === 'process') { // R1 M1: detection already refuses other modes; never stop a cgroup-killing unit
        const now = systemdShow(d.systemd, sysd.unit);
        // A failed show cannot clear the pid: the detection's MainPID still counts (SIGTERMing it is the L1 race).
        if (now.ok ? (Number(now.props.MainPID) || 0) === pid : sysd.mainPid === pid) {
          const r = await ctlLong(['stop', `${sysd.unit}.service`]);
          if (r.status === 0) { step('server stop via systemd', { unit: sysd.unit, pid }); return; }
          const after = systemdShow(d.systemd, sysd.unit);
          const state = after.ok ? `${after.props.ActiveState ?? '?'}${after.props.SubState ? `/${after.props.SubState}` : ''}, MainPID ${Number(after.props.MainPID) || 0}` : after.error;
          if (after.ok && !ACTIVE_STATES.has(after.props.ActiveState) && !(Number(after.props.MainPID) || 0) && !d.pidAlive(pid)) {
            step('server stop via systemd (systemctl reported a failure, unit now inactive)', { unit: sysd.unit, pid, status: r.status, error: r.stderr, state });
            return;
          }
          step('SYSTEMCTL STOP FAILED, not signalling the unit MainPID', { unit: sysd.unit, pid, status: r.status, error: r.stderr, state });
          fail('server stop', `systemctl --user stop ${sysd.unit}.service failed (${r.stderr || `exit ${r.status}`}); unit now: ${state}. pid ${pid} is the unit's MainPID: a SIGTERM/SIGKILL exits nonzero and Restart= would start it again while this restart starts its own server on port ${det.port}, so nothing was signalled and nothing is started. The server is ${d.pidAlive(pid) ? `still up (pid ${pid}, under ${sysd.unit}.service)` : 'down; the unit owns its restart'}. Check systemctl --user status ${sysd.unit}, then restart again`);
          throw new Error('abort');
        }
      }
      d.termGracefully(pid);
    };
    const stopServerOnly = async () => {
      const cur = d.listenerPid(det.port);
      if (!cur) { step('server not running', { port: det.port }); return; }
      const info = d.procInfo(cur);
      if (!info || !/serve\.mjs/.test(info.cmd ?? '')) { fail('server stop', notServeMsg(cur, info)); throw new Error('abort'); }
      const hc = verifyServerHomeOwnership({ serverPid: cur, port: det.port, callerHome: det.callerHome ?? confHome, procEnv: d.procEnv });
      if (!hc.ok) { fail('server stop', hc.reason); throw new Error('abort'); }
      if (d.serverStopMode === 'tree-kill') {
        const again = d.procInfo(cur); // re-verify immediately before the kill: the pid may have been reused
        if (!again || !/serve\.mjs/.test(again.cmd ?? '')) { fail('server stop', `pid ${cur} changed identity before the kill`); throw new Error('abort'); }
        d.killHard(cur);
        await d.sleep(500);
        result.serverStop = 'tree-kill';
        step('server tree-killed', { pid: cur, alive: d.pidAlive(cur) });
      } else if (!(await stopProc('server', cur, () => stopServerGracefully(cur)))) throw new Error('server did not stop');
      if (d.pidAlive(cur)) { fail('server stop', `pid ${cur} still alive`); throw new Error('server did not stop'); }
    };
    const bootMs = opts.runnerBootMs ?? bootDefault(String(opts.bootTimeoutSec ?? '')) * 1000; // restartRuntime may be called without parseArgs: never NaN
    const slowNote = (label) => (el) => [`${label} slow start (${Math.round(el / 1000)} s)`, { seconds: Math.round(el / 1000) }];
    const bootWait = async (label, until, probe, isDead, note = slowNote(label)) => {
      const t0 = d.now(); let delay = 500; let nextNote = 15000;
      for (;;) {
        const h = await probe(); if (h) return h;
        if (isDead()) return 'died';
        const el = d.now() - t0;
        if (d.now() >= until) return null;
        if (el >= nextNote) { step(...note(el)); nextNote += 15000; }
        await d.sleep(delay); delay = Math.min(Math.round(delay * 1.5), 5000);
      }
    };
    const startServerAndWait = async () => {
      const probeHealthStatus = async () => { for (const s of ['http', 'https']) { try { const r = await d.httpCall(`${s}://127.0.0.1:${det.port}/api/health`, { timeoutMs: 3000 }); if (typeof r?.status === 'number') return r.status; } catch { /* next */ } } return null; };
      const healthy = async () => (await probeHealthStatus()) === 200;
      let spawnedServerPid = null;
      let serverLogFile = null;
      let serverLogOffset = 0;
      let serverExit = null;
      let serverDeathReason = null;
      readLiveServerPid(path.join(det.configDir, 'server.pid'), { info: (p) => d.procInfo?.(p) ?? null }); // drop a stale pid file left by an earlier launch (idea-373)
      const startDetached = () => {
        const sl = det.serverLaunch;
        serverLogFile = sl.logFile;
        serverLogOffset = (() => { try { return statSync(sl.logFile).size; } catch { return 0; } })();
        serverExit = null;
        serverDeathReason = null;
        const pid = d.spawnDetached(sl.node, sl.args, { cwd: sl.cwd, env: { ...repairShellEnv(stripAgentEnv(env), { regQuery: d.regQuery, exists: d.exists, which: d.which, log }), ...sl.env }, logFile: sl.logFile, onExit: (ev) => { serverExit = ev; } }); // never as an agent (X1b)
        try { mkdirSync(det.configDir, { recursive: true }); writeFileSync(path.join(det.configDir, 'server.pid'), String(pid)); } catch { /* desktop pid file is best effort */ }
        spawnedServerPid = pid;
        step('server started', { pid, cwd: sl.cwd, log: sl.logFile });
      };
      if (sysd) result.relaunch = { mode: null, unit: sysd.unit, detection: sysd };
      const fallBack = (what, detail) => {
        result.relaunch.mode = 'detached-fallback';
        result.relaunch.fallback = { what, ...detail };
        step('SYSTEMD RELAUNCH FAILED, detached fallback', { unit: sysd.unit, what, ...detail });
        warn(`${what}; falling back to a detached server launch (NOT supervised by ${sysd.unit}.service: unit env/drop-ins and Restart= do not apply). Re-adopt the unit: ${READOPT_HINT}`);
        startDetached();
      };
      const freePortForFallback = async (what, unitMain) => {
        const stop = await ctlLong(['stop', `${sysd.unit}.service`]);
        const unitStop = stop.status === 0 ? 'ok' : `failed (${stop.stderr || `exit ${stop.status}`})`;
        const after = systemdShow(d.systemd, sysd.unit); // Restart= may have cycled the MainPID since the start
        const mainNow = after.ok ? Number(after.props.MainPID) || null : null;
        for (const pid of [...new Set([unitMain, mainNow, d.listenerPid(det.port)])]) {
          if (pid == null || !d.pidAlive(pid)) continue;
          const listening = d.listenerPid(det.port) === pid;
          const pi = d.procInfo(pid);
          if (pi && /serve\.mjs/.test(pi.cmd ?? '')) {
            const hc = verifyServerHomeOwnership({ serverPid: pid, port: det.port, callerHome: det.callerHome ?? confHome, procEnv: d.procEnv });
            if (!hc.ok) { fail('server start', `${what}; ${hc.reason}`); throw new Error('abort'); }
            step('stopping the unit server before the fallback', { pid, listening, unitStop });
            if (!(await stopProc('unit server', pid, () => d.termGracefully(pid)))) { fail('server start', `${what}; unit server pid ${pid} did not stop; not starting a second server on port ${det.port}`); throw new Error('abort'); }
          } else if (listening) { fail('server start', `${what}; ${notServeMsg(pid, pi)}: port ${det.port} is taken, no fallback possible`); throw new Error('abort'); }
        }
        const lpNow = d.listenerPid(det.port);
        if (lpNow != null && d.pidAlive(lpNow)) { fail('server start', `${what}; port ${det.port} still held by pid ${lpNow} after the unit stop; not starting a second server`); throw new Error('abort'); }
        return { unitStop, stopOk: stop.status === 0 };
      };
      const fallBackFreed = async (what, detail, unitMain) => {
        const { unitStop, stopOk } = await freePortForFallback(what, unitMain);
        fallBack(what, { ...detail, unitStop });
        if (!stopOk) warn(`systemctl --user stop ${sysd.unit}.service ${unitStop}: the unit may still be active and retry its own start (Restart=); check systemctl --user status ${sysd.unit}`);
      };
      if (await healthy()) {
        step('server already up, not starting another', { port: det.port });
        if (sysd) result.relaunch.mode = 'already-up';
      } else if (sysd?.use) {
        serverLogFile = det.serverLaunch?.logFile ?? null;
        serverLogOffset = (() => { try { return serverLogFile ? statSync(serverLogFile).size : 0; } catch { return 0; } })();
        serverExit = null;
        serverDeathReason = null;
        const r = await ctlLong(['start', `${sysd.unit}.service`]);
        const now = systemdShow(d.systemd, sysd.unit);
        let pid = now.ok ? Number(now.props.MainPID) || null : null;
        let keptAfterNull = null;
        if (r.status === null) {
          const st = now.ok ? now.props.ActiveState : null;
          if (now.ok && ['active', 'activating', 'reloading'].includes(st) && pid) keptAfterNull = `unit ${st}, MainPID ${pid}`;
          else if (await healthy()) {
            const lp = d.listenerPid(det.port) ?? null;
            const li = lp != null ? d.procInfo(lp) : null;
            if (lp != null && li && /serve\.mjs/.test(li.cmd ?? '')) {
              if (!(pid && d.pidAlive(pid))) pid = lp;
              keptAfterNull = `server answers /api/health on port ${det.port} (${now.ok ? `unit ${st}` : now.error})`;
            } else warn(`systemctl --user start ${sysd.unit}.service returned no status (${r.stderr || 'no exit code'}) and port ${det.port} answers /api/health, but ${lp == null ? 'its listener pid is unknown' : notServeMsg(lp, li)}: not adopted as the unit server; treating the start as failed`);
          }
        }
        if (r.status === 0 || keptAfterNull) {
          result.relaunch.mode = 'systemd';
          if (pid) { spawnedServerPid = pid; try { mkdirSync(det.configDir, { recursive: true }); writeFileSync(path.join(det.configDir, 'server.pid'), String(pid)); } catch { /* best effort */ } }
          if (keptAfterNull) {
            result.relaunch.startNoStatus = { error: r.stderr, kept: keptAfterNull };
            warn(`systemctl --user start ${sysd.unit}.service returned no status (${r.stderr || 'no exit code'}), but ${keptAfterNull}: kept the unit server, no detached fallback`);
          }
          step('server started via systemd', { unit: sysd.unit, pid, activeState: now.ok ? now.props.ActiveState : null, ...(keptAfterNull ? { startStatus: null, kept: keptAfterNull } : {}) });
        } else await fallBackFreed(`systemctl --user start ${sysd.unit}.service failed`, { status: r.status, error: r.stderr }, null);
      } else {
        startDetached();
        if (sysd) result.relaunch.mode = 'detached';
      }
      let serverT0 = d.now();
      const serverBootMs = opts.serverBootMs ?? bootMs;
      let adoptedListener = false;
      const serverDead = () => {
        const isSystemd = result.relaunch?.mode === 'systemd' && Boolean(sysd?.unit);
        if (spawnedServerPid == null && !isSystemd) return false;
        const alive = spawnedServerPid != null && d.pidAlive(spawnedServerPid);
        if (!alive || serverExit) {
          const lp = d.listenerPid(det.port);
          if (lp != null && lp !== spawnedServerPid && d.pidAlive(lp)) {
            step('server launcher exited, tracking listener', { launcher: spawnedServerPid, pid: lp });
            spawnedServerPid = lp; adoptedListener = true; serverExit = null; serverDeathReason = null;
            try { writeFileSync(path.join(det.configDir, 'server.pid'), String(lp)); } catch { /* best effort, as at spawn */ }
            return false;
          }
          let sdExit = null;
          let sdReason = null;
          if (isSystemd) {
            const show = systemdShow(d.systemd, sysd.unit);
            if (show.ok) {
              const activeState = show.props.ActiveState;
              const subState = show.props.SubState;
              const resProp = show.props.Result;
              const execStatus = Number(show.props.ExecMainStatus);
              if (activeState === 'failed' || subState === 'failed' || subState === 'auto-restart' || activeState === 'inactive') {
                if (Number.isFinite(execStatus) && execStatus > 0) sdExit = { code: execStatus, signal: null };
                const detail = [resProp && resProp !== 'success' ? resProp : '', sdExit ? `exit code ${sdExit.code}` : ''].filter(Boolean).join(', ');
                sdReason = `systemd unit ${activeState}/${subState}${detail ? ` (${detail})` : ''}`;
              }
            }
          }
          const preListenReason = readPreListenDeathReason(serverLogFile, serverLogOffset, serverExit ?? sdExit);
          if (preListenReason) {
            serverDeathReason = preListenReason;
            return true;
          }
          if (sdReason) {
            serverDeathReason = sdReason;
            return true;
          }
        }
        if (d.now() - serverT0 <= 3000 || alive) return false;
        return adoptedListener;
      };
      let sres = await bootWait('server', serverT0 + serverBootMs, async () => ((await healthy()) ? true : null), serverDead);
      if (sres !== true && result.relaunch?.mode === 'systemd') {
        // Never stop a unit server that is actually serving on det.port (e.g. became 200 right at the deadline, or answers
        // HTTP 503 degraded while dist/ builds): falling back would tear down a live unit for a detached server with no Restart=.
        const finalStatus = await probeHealthStatus();
        if (finalStatus === 200) {
          sres = true;
        } else if (finalStatus !== null) {
          const lp = d.listenerPid(det.port);
          const li = lp != null ? d.procInfo(lp) : null;
          const nowShow = systemdShow(d.systemd, sysd.unit);
          const unitActive = nowShow.ok && ACTIVE_STATES.has(nowShow.props.ActiveState);
          if (unitActive && lp != null && li && /serve\.mjs/.test(li.cmd ?? '')) {
            result.relaunch.keptServingUnit = { status: finalStatus, pid: lp, activeState: nowShow.props.ActiveState };
            step('unit server is serving (non-200 health), keeping unit up without fallback', result.relaunch.keptServingUnit);
            fail('server start', `systemd unit ${sysd.unit}.service is serving on port ${det.port} (pid ${lp}, /api/health HTTP ${finalStatus}) after ${Math.round(serverBootMs / 1000)}s; kept unit running instead of stopping it for a detached fallback`);
            throw new Error('server not healthy');
          }
        }
      }
      if (sres !== true && result.relaunch?.mode === 'systemd') {
        const what = sres === 'died'
          ? `systemd-started server${spawnedServerPid != null ? ` ${spawnedServerPid}` : ''} died during start${serverDeathReason ? ` (${serverDeathReason})` : ''}`
          : `systemd-started server not healthy after ${Math.round(serverBootMs / 1000)}s`;
        const unitMain = spawnedServerPid;
        spawnedServerPid = null; adoptedListener = false;
        let fallbackSpawnError = null;
        try {
          await fallBackFreed(what, {}, unitMain);
        } catch (err) {
          if (err?.message === 'abort') throw err;
          fallbackSpawnError = err?.message ?? String(err);
        }
        if (fallbackSpawnError) {
          sres = 'died';
          serverDeathReason = fallbackSpawnError;
        } else {
          serverT0 = d.now();
          sres = await bootWait('server', serverT0 + serverBootMs, async () => ((await healthy()) ? true : null), serverDead);
        }
        // If the detached fallback failed after we stopped the unit, never leave the unit stopped and nothing serving:
        // stop any unhealthy detached child we spawned, start the unit again so systemd supervision resumes, and still fail the restart.
        if (sres !== true && sysd?.use) {
          if (spawnedServerPid != null && d.pidAlive(spawnedServerPid)) {
            await stopProc('failed detached fallback', spawnedServerPid, () => d.termGracefully(spawnedServerPid));
          }
          const rec = await ctlLong(['start', `${sysd.unit}.service`]);
          result.relaunch.recovery = { attempted: true, unit: sysd.unit, status: rec.status, ...(rec.stderr ? { error: rec.stderr } : {}) };
          step('detached fallback failed, restarted systemd unit', result.relaunch.recovery);
        }
      }
      if (sres !== true) {
        fail('server start', sres === 'died'
          ? `server process ${spawnedServerPid} died during start${serverDeathReason ? ` (${serverDeathReason})` : ''}`
          : `not healthy after ${Math.round(serverBootMs / 1000)}s`);
        throw new Error('server not healthy');
      }
      if (spawnedServerPid != null && !adoptedListener) {
        const lp = d.listenerPid(det.port);
        if (lp != null && lp !== spawnedServerPid && d.pidAlive(lp)) {
          step('server launcher handed off, tracking listener', { launcher: spawnedServerPid, pid: lp });
          spawnedServerPid = lp; adoptedListener = true;
          try { writeFileSync(path.join(det.configDir, 'server.pid'), String(lp)); } catch { /* best effort, as at spawn */ }
        }
      }
      result.serverRestarted = true;
      step('server healthy');
      if (result.relaunch?.mode === 'systemd' || (result.relaunch?.mode === 'already-up' && sysd.use)) {
        const now = systemdShow(d.systemd, sysd.unit);
        const lp = d.listenerPid(det.port);
        result.relaunch.after = now.ok ? { activeState: now.props.ActiveState, mainPid: Number(now.props.MainPID) || 0, listenerPid: lp, mainIsListener: (Number(now.props.MainPID) || 0) === lp } : { error: now.error };
        step('systemd unit after start', result.relaunch.after);
        if (now.ok && !result.relaunch.after.mainIsListener) {
          if (result.relaunch.mode === 'systemd') result.relaunch.mode = 'systemd-unadopted';
          warn(`${sysd.unit}.service MainPID ${result.relaunch.after.mainPid} (${result.relaunch.after.activeState}) is not the listener on port ${det.port} (pid ${lp}): the server is not supervised by the unit. Check systemctl --user status ${sysd.unit}, then re-adopt: ${READOPT_HINT}`);
        }
      }
    };

    const verifyStampAndExpectedCommit = () => {
      const stampObj = stampDir ? readJson(path.join(stampDir, 'build-stamp.json')) : null;
      const stampCommit = typeof stampObj?.commit === 'string' && stampObj.commit.trim() ? stampObj.commit.trim() : null;
      if (stampCommit) result.targetCommit = stampCommit;
      if (opts.expectedCommit) {
        result.expectedCommit = opts.expectedCommit;
        const got = stampCommit ? stampCommit.toLowerCase() : '';
        const want = opts.expectedCommit.toLowerCase();
        const matched = Boolean(got) && (got === want || got.startsWith(want) || want.startsWith(got));
        if (!matched) {
          const msg = `build-stamp.json mismatch: runtime has ${got ? got.slice(0, 7) : 'none'}, expected ${want.slice(0, 7)}; nothing was stopped`;
          emitGuardOutcome({ ok: false, reason: 'expected-commit', message: `vs restart: refused: ${msg}`, resultFile });
          fail('expected-commit', new Error(msg));
          throw new Error('abort');
        }
      }
      return { stampObj, stampCommit };
    };

    // Calm Restarts U1 (Phase 2): zero-drain --server-only mode.
    // On win32 / tree-kill, refuse immediately before touching anything.
    // Otherwise, under sync.lock + restart-runtime.lock, verify build-stamp.json, live healthy runner,
    // valid bootCommit, empty pending["runner-restart"], and runnerRestartNeeded(bootCommit, targetCommit) === false.
    // Fail closed: any check failure refuses with nothing restarted and releases sync.lock; never turns into a full restart.
    const refuseServerOnly = (reason) => {
      result.mode = 'server-only';
      result.ok = false;
      const msg = `vs restart: refused: server-only restart is not possible: ${reason}; nothing was restarted. Run vs restart request to get a full restart with a drain.`;
      step('refused: server-only restart not possible', { reason });
      fail('server-only', msg);
      emitGuardOutcome({ ok: false, reason: 'server-only-refused', message: msg, resultFile });
      throw new Error('abort');
    };
    if (opts.serverOnly) {
      if (d.platform === 'win32' || d.serverStopMode === 'tree-kill') {
        refuseServerOnly(`platform ${d.platform} / serverStopMode ${d.serverStopMode} requires full restart`);
      }
      const runUnderSyncLock = async (fn) => {
        if (!stampDir) throw new Error('no runtime dir for sync.lock');
        const lockBase = path.join(stampDir, 'sync');
        const timeoutMs = opts.syncLockTimeoutMs ?? 30_000;
        let sawContended = false;
        const onWait = () => {
          if (sawContended) return;
          sawContended = true;
          log(`[${new Date(d.now()).toISOString()}] ${LOCK_WAIT_PREFIX}${JSON.stringify({ lock: 'sync.lock', state: 'waiting', timeoutMs })}`);
          progress('waiting-sync-lock');
        };
        const wrapped = async () => {
          if (sawContended) {
            log(`[${new Date(d.now()).toISOString()}] ${LOCK_WAIT_PREFIX}${JSON.stringify({ lock: 'sync.lock', state: 'acquired' })}`);
            progress('starting');
          }
          return fn();
        };
        if (typeof d.withSyncLock === 'function') return d.withSyncLock(stampDir, wrapped, { onWait, timeoutMs });
        const { withFileLock } = await loadFileLock();
        return withFileLock(lockBase, wrapped, { timeoutMs, staleMs: Infinity, checkProcessStart: true, onWait });
      };
      let serverOnlyCommitted = false;
      const SERVER_ONLY_FATAL = new Set(['abort', 'server not healthy', 'server did not stop', 'runner changed during server-only restart']);
      try {
        await runUnderSyncLock(async () => {
          const { stampObj, stampCommit } = verifyStampAndExpectedCommit();

          // Re-detect runner under sync.lock + restart-runtime.lock so bootCommit/pid/health cannot be stale from lock wait.
          // idea-4004: if the first look already saw a present runner fail /health, re-check with one 3000ms probe so a
          // runner that exited, recovered, or was replaced is handled accurately while staying inside the CLI's 30s guard wait.
          const firstLookMissed = !det.runner.health && det.runner.present;
          const firstOutcomes = firstLookMissed ? (det.runner.healthOutcomes ?? []) : [];
          det.runner = firstLookMissed
            ? await detectRunner(det.home, d, { healthTimeouts: [3000] })
            : await detectRunner(det.home, d);
          if (det.runner.health?.hash) result.oldHash = det.runner.health.hash;

          // Fail-closed eligibility checks for staying in server-only:
          // idea-4004: never turn a server-only restart into a full restart; keep the distinct runner-health-timeout refusal.
          if (!det.runner.health) {
            if (!det.runner.present) {
              refuseServerOnly('runner is not running (absent)');
              return;
            }
            const pid = (det.runner.state === 'booting' || det.runner.state === 'wedged'
              ? [det.runner.lockPid, det.runner.pid]
              : [det.runner.pid, det.runner.lockPid]).find((p) => Number.isInteger(p) && p > 0) ?? null;
            const outcomes = [...firstOutcomes, ...(det.runner.healthOutcomes ?? [])];
            const attempts = outcomes.length;
            result.mode = 'server-only';
            result.ok = false;
            result.runnerHealthTimeout = { pid, state: det.runner.state, attempts, outcomes };
            const msg = `vs restart: refused: server-only restart aborted because live runner (pid ${pid ?? 'unknown'}, state ${det.runner.state}) did not answer /health after ${attempts} attempts; runner left running (not promoted to full)`;
            step('refused: runner /health timed out (server-only)', result.runnerHealthTimeout);
            fail('server-only-health', msg);
            emitGuardOutcome({ ok: false, reason: 'runner-health-timeout', message: msg, resultFile });
            throw new Error('abort');
          }
          if (!det.runner.alive || !Number.isInteger(det.runner.pid) || det.runner.pid <= 0) {
            refuseServerOnly('runner is not live and healthy');
            return;
          }
          const rawBootCommit = typeof det.runner.health.bootCommit === 'string' ? det.runner.health.bootCommit.trim() : '';
          if (!rawBootCommit || !EXPECTED_COMMIT_RE.test(rawBootCommit)) {
            refuseServerOnly('runner /health missing valid bootCommit');
            return;
          }
          if (!stampCommit || !EXPECTED_COMMIT_RE.test(stampCommit)) {
            refuseServerOnly('runtime build-stamp.json missing valid commit');
            return;
          }
          const liveNeedsFile = stampDir ? path.join(stampDir, 'live-needs.json') : null;
          if (liveNeedsFile && existsSync(liveNeedsFile)) {
            let liveNeeds = null;
            try { liveNeeds = JSON.parse(readFileSync(liveNeedsFile, 'utf8')); } catch { liveNeeds = 'corrupt'; }
            if (!liveNeeds || typeof liveNeeds !== 'object' || liveNeeds === 'corrupt') {
              refuseServerOnly('live-needs.json is unreadable or malformed');
              return;
            }
            const pendingRunner = liveNeeds.pending?.['runner-restart'];
            if (pendingRunner !== undefined && (!Array.isArray(pendingRunner) || pendingRunner.length > 0)) {
              refuseServerOnly(`pending["runner-restart"] is non-empty (${Array.isArray(pendingRunner) ? pendingRunner.length : 'invalid'})`);
              return;
            }
          }
          let checkFn = d.runnerRestartNeeded;
          if (typeof checkFn !== 'function') {
            try { checkFn = (await loadClosure()).runnerRestartNeeded; } catch (e) {
              refuseServerOnly(`cannot load runner-closure: ${e?.message ?? e}`);
              return;
            }
          }
          const repoRoot = opts.repoRoot
            ?? (typeof stampObj?.repo === 'string' && stampObj.repo.trim() ? stampObj.repo.trim() : null)
            ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
          let closureCheck;
          try {
            closureCheck = checkFn(rawBootCommit, stampCommit, { repoRoot });
          } catch (e) {
            closureCheck = { needed: true, failClosed: true, reason: `runnerRestartNeeded threw: ${e?.message ?? e}` };
          }
          if (!closureCheck || closureCheck.needed !== false) {
            refuseServerOnly(`runner restart needed: ${closureCheck?.reason ?? 'unknown'}`);
            return;
          }
          step('server-only closure check passed', { bootCommit: rawBootCommit.slice(0, 7), targetCommit: stampCommit.slice(0, 7), closureSize: closureCheck.closureSize ?? null });

          // Preflight listener identity before emitting guard ok or touching the marker.
          const pre = d.listenerPid(det.port);
          if (pre) {
            const pi = d.procInfo(pre);
            if (!pi || !/serve\.mjs/.test(pi.cmd ?? '')) {
              const msg = notServeMsg(pre, pi);
              emitGuardOutcome({ ok: false, reason: 'server-not-serve', message: `vs restart: refused: ${msg}`, resultFile });
              fail('server stop', msg);
              throw new Error('abort');
            }
          }

          serverOnlyCommitted = true;
          result.mode = 'server-only';
          emitGuardOutcome({ ok: true, mode: 'server-only' });
          touchMarker();
          markerTimer = setInterval(touchMarker, 30000);
          markerTimer.unref?.();
          step('marker touched', { file: markerFile, mode: 'server-only' });
          progress('restarting', { mode: 'server-only' });

          const initialRunnerPid = det.runner.pid;
          await stopServerOnly();
          await startServerAndWait();

          const runnerAfter = await detectRunner(det.home, d);
          const runnerPidUnchanged = runnerAfter.alive
            && runnerAfter.pid === initialRunnerPid
            && runnerAfter.health?.pid === initialRunnerPid
            && d.pidAlive(initialRunnerPid);
          if (!runnerPidUnchanged) {
            fail('verify', `server-only restart expected runner pid ${initialRunnerPid} unchanged and healthy, got pid=${runnerAfter.pid ?? 'none'} alive=${runnerAfter.alive} healthPid=${runnerAfter.health?.pid ?? 'none'}`);
            throw new Error('runner changed during server-only restart');
          }
          result.runnerRestarted = false;
          result.newHash = runnerAfter.health?.hash ?? result.oldHash;
          result.runnerPid = initialRunnerPid;
          step('verified (server-only)', { runnerPid: initialRunnerPid, runnerUnchanged: true, hash: result.newHash, serverHealthy: true });
          await reconcilePilotCommitments(det, d, result, step, [], { baseHome: vsHome(env) });
          result.ok = result.errors.length === 0;
        });
      } catch (e) {
        if (serverOnlyCommitted || SERVER_ONLY_FATAL.has(e?.message)) throw e;
        refuseServerOnly(`sync.lock failed: ${e?.message ?? e}`);
      }
    } else {
      // Calm Restarts S3 (RC1/RC4): verify build-stamp.json matches --expected-commit before touching the marker, drain, or processes.
      verifyStampAndExpectedCommit();
      // Calm Restarts S4 (RC5): single D2 retry guard enforced under restart-runtime.lock (deleted from cli/vs.mjs).
    // Within DRAIN_WINDOW_MS (30 min) of a deferral, every lead it named must have cleared (per live runner /health
    // heldAgents) or logged `restart-feedback: drained restart`. --kill-background (owner-only) overrides.
    if (!opts.killBackground) {
      let guardCoord = null;
      // idea-3893: never skip the guard silently; a restart-coord that does not load refuses with what broke and what to fix.
      // The same module selection as checkCoord/detectRunner (resolveCoord).
      try { guardCoord = (await resolveCoord(d, ['drainGuard'])).drainGuard; } catch (e) { guardCoord = null; refuseCoord(e); }
      if (guardCoord?.drainGuard) {
        const h = det.runner.health;
        // Fail closed (minimal r3 M3): missing or inconsistent heldAgents is NEVER treated as empty.
        const held = (h && typeof h === 'object' && Array.isArray(h.heldAgents)
          && (typeof h.held !== 'number' || h.held === h.heldAgents.length))
          ? { ids: h.heldAgents, work: h.heldWork && typeof h.heldWork === 'object' && !Array.isArray(h.heldWork) ? h.heldWork : {} }
          : null;
        // Fetch GET /agents?full=1 lazily only when an active deferral exists within DRAIN_WINDOW_MS.
        let guardAgents = null;
        const activeDeferral = guardCoord.deferralChain?.(confHome, { now: d.now(), maxAgeMs: guardCoord.DRAIN_WINDOW_MS });
        if (activeDeferral && det.runner.health) {
          try {
            const r = await runnerCall(det, d, 'GET', '/agents?full=1', 10000);
            if (r.status === 200) guardAgents = agentList(r.body);
          } catch { guardAgents = null; }
        }
        const g = guardCoord.drainGuard(confHome, {
          now: d.now(),
          agents: guardAgents,
          held,
          ...(opts.teams ? { teams: opts.teams } : {}),
        });
        if (g.pending.length) {
          const msg = guardCoord.drainGuardMessage(g, d.now(), { runnerAbsent: det.runner.state === 'absent' });
          result.drainGuardRefused = { pending: g.pending, skipped: g.skipped, cleared: g.cleared, since: g.since ?? null };
          step('refused: drain guard', { pending: g.pending.map((l) => l.leadId), skipped: g.skipped.map((l) => l.leadId) });
          result.errors.push(msg);
          emitGuardOutcome({ ok: false, reason: 'drain-guard', message: msg, resultFile });
          throw new Error('abort');
        }
        const skip = guardCoord.drainSkippedNote?.(g.skipped);
        if (skip) {
          step('drain guard skipped', { note: skip, skipped: g.skipped.map((l) => `${l.team}/${l.lane}`) });
          log(`vs restart: drain guard ${skip}`);
        }
      }
    }
    emitGuardOutcome({ ok: true });
    // 1. marker
    touchMarker();
    markerTimer = setInterval(touchMarker, 30000);
    markerTimer.unref?.();
    step('marker touched', { file: markerFile });

    // A foreground suite can be invisible to /health, even when owned by
    // the requester. Keep the existing explicit stop overrides.
    const slot = opts.wait && !opts.killBackground ? await import('../cli/suite-slot.mjs') : null;
    const readSuite = () => slot?.liveFullSuite({ env, now: d.now(), alive: d.pidAlive });
    const deferForSuite = (suite) => {
      const description = slot.suiteDescription(suite);
      result.deferred = { suite, blocking: [description], held: 0, heldAgents: [], leads: [], unresolved: [] };
      step('deferred: full suite still running', { suite });
      result.errors.push(`deferred: ${description} still running, nothing was stopped`);
      throw new Error('abort');
    };
    // idea-3830: running conference rounds live on the server, not the runner, so /health does not see them.
    // Wait for live rounds (bounded by waitTimeoutSec and each seat's timeout + grace in liveConferenceRounds);
    // --no-wait and --kill-background remain the explicit overrides.
    let confCoord = null;
    if (opts.wait && !opts.killBackground) {
      try { confCoord = await d.coord(); } catch { confCoord = null; }
    }
    const readConferences = () => {
      if (!confCoord?.liveConferenceRounds) return [];
      try { return confCoord.liveConferenceRounds(confHome, { now: d.now(), alive: d.pidAlive }); }
      catch { return []; }
    };
    const deferForConferences = (confs) => {
      const description = confCoord?.conferenceDescription ? confCoord.conferenceDescription(confs) : `${confs.length} running conference round(s)`;
      result.deferred = { conferences: confs, blocking: [description], held: 0, heldAgents: [], leads: [], unresolved: [] };
      step('deferred: conference round still running', { conferences: confs });
      result.errors.push(`deferred: ${description} still running, nothing was stopped`);
      throw new Error('abort');
    };

    // idea-673: extend or abort the wait (vs restart extend / abort). An extend refreshes the drain to cover the new deadline.
    const makeApplyControl = ({ getDeadline, setDeadline, target = 'runner idle' }) => async () => {
      const c = takeControl(outDir);
      if (!c || (lastControl && c.nonce && c.nonce === lastControl.nonce)) return;
      const by = String(c.by ?? 'owner').slice(0, 64);
      if (c.abort) {
        const reason = String(c.abort.reason ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
        result.controlAbort = { by, reason, at: new Date(d.now()).toISOString() };
        lastControl = { nonce: c.nonce ?? null, kind: 'abort', by, at: result.controlAbort.at };
        if (lastControl.nonce) writeControlAck(outDir, { pid: process.pid, nonce: lastControl.nonce, kind: 'abort', by, at: lastControl.at });
        step('aborted while waiting', result.controlAbort);
        result.errors.unshift(`aborted by ${by} while waiting for ${target}${reason ? `: ${reason}` : ''}; nothing was stopped`);
        progress('aborted', { control: lastControl });
        throw new Error('abort');
      }
      const until = Number(c.extendUntil);
      if (!Number.isFinite(until)) return;
      const to = Math.min(until, Date.parse(result.startedAt) + EXTEND_MAX_MS);
      if (to > getDeadline()) {
        setDeadline(to);
        if (drainOn) {
          const ttlMs = Math.min(DRAIN_TTL_MAX_MS, Math.max(1000, getDeadline() - d.now() + ((Number(opts.stopTimeoutSec) || 0) + DRAIN_MARGIN_SEC) * 1000));
          await setRunnerDrain(ttlMs, `vs restart pid ${process.pid}`, {
            onAccepted: () => { drainOn = { runner: { port: det.runner.port, token: det.runner.token } }; },
            onFailed: (extAdm) => result.errors.push(`extend: drain refresh failed (${extAdm.error}); the drain may lapse before the new deadline`),
          });
        }
      }
      lastControl = { nonce: c.nonce ?? null, kind: 'extend', by, at: new Date(d.now()).toISOString(), waitDeadline: new Date(getDeadline()).toISOString() };
      if (lastControl.nonce) writeControlAck(outDir, { pid: process.pid, nonce: lastControl.nonce, kind: 'extend', by, at: lastControl.at, waitDeadline: lastControl.waitDeadline });
      result.waitExtended = [...(result.waitExtended ?? []), lastControl];
      step('wait extended', lastControl);
    };

    // 2. wait for the runner to go idle: no open turns and no idle agent holding background work (a held park). A runner
    // build without the `held` field reports none.
    if (det.runner.health && opts.wait) {
      // Drain first (ideas 198 + 186): from now on the runner refuses new background work machine-wide, so held work only
      // drains while we wait. S1: a 409 (closed restart gate) waits/rediscovers through 503/transport errors and defers
      // while the gate is actively closed or within the rediscovery window; once the gate TTL / rediscovery window expires
      // while the runner is down/errored (status 'gate-expired'), fall back to base behavior (carry on without a drain and
      // re-detect/relaunch) instead of aborting. A legacy 404 runner or non-gate error waits as before.
      const ttlMs = drainTtlMs(opts);
      await setRunnerDrain(ttlMs, `vs restart pid ${process.pid}`, {
        onAccepted: (adm) => {
          drainOn = { runner: { port: det.runner.port, token: det.runner.token } };
          if (det.runner.health?.hash) result.oldHash = det.runner.health.hash;
          step('drain set', { ttlSec: Math.round(ttlMs / 1000), until: adm.body?.drain?.until ? new Date(adm.body.drain.until).toISOString() : null, ...(adm.attempts > 1 ? { attempts: adm.attempts, pid: det.runner.pid } : {}) });
        },
        onUnsupported: () => step('drain not set', { status: 404, error: 'runner predates /drain' }),
        onGateExpired: (adm) => step('drain not set', { ...(adm.lastStatus !== null ? { status: adm.lastStatus } : {}), error: `restart gate rediscovery expired (${adm.error}); carrying on without drain` }),
        onFailed: (adm) => step('drain not set', { ...(adm.httpStatus ? { status: adm.httpStatus } : {}), error: adm.error }),
      });
      let deadline = d.now() + opts.waitTimeoutSec * 1000; // idea-673: vs restart extend pushes it out
      // idea-695: the requester's own held work is recorded, never waited on or deferred for.
      const mine = (h) => {
        const { health, excluded } = withoutRequester(h, opts.requester);
        if (excluded) result.requesterExcluded = { id: excluded.id, work: excluded.work, at: new Date(d.now()).toISOString() };
        return health;
      };
      const health0 = mine(det.runner.health ?? { running: 0, held: 0, heldAgents: [] });
      let running = health0.running;
      let heldAgents = health0.heldAgents ?? [];
      let held = health0.held ?? heldAgents.length;
      let heldWork = health0.heldWork ?? {};
      let critical = Array.isArray(health0.critical) ? health0.critical : [];
      const criticalGraceSec = opts.criticalGraceSec !== undefined && Number.isFinite(Number(opts.criticalGraceSec)) && Number(opts.criticalGraceSec) >= 0
        ? Number(opts.criticalGraceSec)
        : criticalGraceDefault(env?.VS_RESTART_CRITICAL_GRACE);
      // idea-604: the last /health as read (the settle below reads its held list the restart request's way).
      let lastHealth = health0;
      let suite = readSuite();
      let conferences = readConferences();
      step('waiting for runner idle', { running, held, ...(suite ? { suite } : {}), ...(conferences.length ? { conferences } : {}), timeoutSec: opts.waitTimeoutSec, ...(opts.requester ? { requester: opts.requester } : {}) });
      const waitProgress = () => progress('waiting', { waitDeadline: new Date(deadline).toISOString(), waitTimeoutSec: opts.waitTimeoutSec, running, held, ...(suite ? { suite } : {}), ...(conferences.length ? { conferences } : {}), heldAgents: heldAgents.slice(0, 20), ...(critical.length ? { critical: critical.slice(0, 20) } : {}), ...(lastControl ? { control: lastControl } : {}) });
      const applyControl = makeApplyControl({ getDeadline: () => deadline, setDeadline: (to) => { deadline = to; } });
      waitProgress();
      let waitErr = det.runner.health ? null : 'runner discovery missing after drain rediscovery'; // idea-375: a failed /health poll ends the wait; say so instead of a bare 'runner idle'
      const fetchHealth = async () => mine((await runnerCall(det, d, 'GET', '/health', 5000)).body ?? {});
      const RUNNING_STATUSES = new Set(['running', 'initializing', 'starting', 'working', 'queued']);
      // Prefer /health liveAgents (which already counts inflight>0 even if status still lags at 'idle'),
      // falling back to GET /agents?full=1 when /health omits liveAgents.
      const runningIdsFromHealth = (h) => {
        if (!Array.isArray(h?.liveAgents)) return null;
        return new Set(h.liveAgents.filter((a) => a && a.id && a.state === 'running').map((a) => String(a.id)));
      };
      const listRunningIds = async (h = lastHealth) => {
        const fromHealth = runningIdsFromHealth(h);
        if (fromHealth) return fromHealth;
        try {
          const r = await runnerCall(det, d, 'GET', '/agents?full=1', 10000);
          if (r.status !== 200) return null;
          return new Set(agentList(r.body).filter((a) => RUNNING_STATUSES.has(String(a?.status ?? '').toLowerCase())).map((a) => String(a.id)));
        } catch { return null; }
      };
      // idea-2961: wait only for turns that were already running when the wait started, not for turns started mid-wait.
      let initialRunningIds = null;
      if (running === 0) {
        initialRunningIds = new Set();
      } else {
        const snap = await listRunningIds(health0);
        if (snap && snap.size > 0) initialRunningIds = snap;
      }
      const initialRunningLeft = () => (initialRunningIds ? initialRunningIds.size : running);
      const refreshInitialRunning = async () => {
        if (!initialRunningIds || initialRunningIds.size === 0) return;
        if (running === 0) { initialRunningIds.clear(); return; }
        const nowRunning = await listRunningIds(lastHealth);
        if (!nowRunning) return;
        for (const id of [...initialRunningIds]) {
          if (!nowRunning.has(id)) initialRunningIds.delete(id);
        }
      };
      const applyHealth = (h) => {
        suite = readSuite();
        conferences = readConferences();
        lastHealth = h;
        running = h.running ?? running;
        heldAgents = h.heldAgents ?? [];
        held = h.held ?? heldAgents.length;
        heldWork = h.heldWork ?? {};
        critical = Array.isArray(h.critical) ? h.critical : [];
      };
      while ((initialRunningLeft() > 0 || held > 0 || suite || conferences.length > 0) && d.now() < deadline) {
        await d.sleep(2000);
        await applyControl();
        try { applyHealth(await fetchHealth()); } catch (e) { running = 0; held = 0; critical = []; initialRunningIds?.clear(); waitErr = e?.message ?? String(e); break; } // runner died on its own (or did not answer)
        await refreshInitialRunning();
        waitProgress();
      }
      if (critical.length > 0 && criticalGraceSec > 0) {
        // idea-1408: bounded grace past the wait deadline while a git push / git merge / gh pr create|merge is in flight.
        // Never defers or aborts on critical calls: polls until critical clears or the grace expires, then proceeds.
        const graceDeadline = d.now() + criticalGraceSec * 1000;
        step('critical grace: waiting for in-flight push/merge/PR', { critical, graceSec: criticalGraceSec });
        while (critical.length > 0 && d.now() < graceDeadline) {
          await d.sleep(2000);
          await applyControl();
          try { applyHealth(await fetchHealth()); } catch (e) { running = 0; held = 0; critical = []; waitErr = e?.message ?? String(e); break; }
          waitProgress();
        }
        if (critical.length === 0 && !waitErr) step('critical grace cleared', { running, held });
      }
      if (held > 0 && !opts.killBackground) {
        // idea-604 (rr-20261123012408-ac64): the deadline's last /health may catch an agent whose turn just ended, listed
        // held only until its first after-turn probe (no shell listed: heldWork []), which lands seconds later. Deferring on
        // that snapshot blocked the restart on nothing. Settle and repoll first, reading the held list the way the restart
        // request does (restart-coord heldShells): only a consistent held list that holds nothing lets the restart go on;
        // real shells, still unprobed after the settle, an unreadable or inconsistent poll, or no heldWork map: defer.
        const settle = await settleUnprobed({ d, fetchHealth, step, last: lastHealth });
        if (settle?.health) applyHealth(settle.health);
        if (settle?.pollError) result.errors.push(`settle: /health failed (${settle.pollError}); deferring on the last held list`);
      }
      if (held > 0 && !opts.killBackground) {
        // Never kill a suite or build an agent left running (idea-88): defer, stop nothing, and say who holds it.
        // Coordinated drain (PLAN_COORDINATED_DRAIN D1): name each holder's lane lead and a ready-to-send drain ask. Timer
        // retries never drain anything; the holders' leads do (11-12: ~7 timed retries vs one coordinated round).
        let leads = [];
        let unresolved = [];
        let gone = [];
        let owners = null;
        let coord = null;
        try {
          coord = await d.coord();
          const agents = agentList((await runnerCall(det, d, 'GET', '/agents?full=1', 30000)).body);
          ({ leads, unresolved, gone = [], owners = null } = coord.holderLeads(heldAgents, agents));
        } catch (e) { unresolved = heldAgents.map((id) => ({ agentId: id, reason: `lead lookup failed: ${e.message}` })); }
        const blocking = owners && coord?.blockingLines ? coord.blockingLines(heldAgents, { owners, heldWork, unresolved, now: d.now() }) : [];
        // idea-475: a shell whose owner agent is archived or exited is nobody's live work: no lead can drain it and nothing
        // will ever wait on it. When EVERY holder is such a shell (read from a listed record, never a failed lookup or a
        // missing one), it is counted drainable and logged, and the restart goes on; any live or unknown owner still defers.
        if (gone.length && gone.length === heldAgents.length) {
          result.deadOwnerHeld = { heldAgents, heldWork, gone, blocking };
          step('dead-owner background work counted as drained', result.deadOwnerHeld);
          log(`dead-owner background work counted as drained (owner archived/exited, not waited on): ${blocking.join(' | ')}`);
        } else {
          const at = new Date(d.now()).toISOString();
          leads = leads.map((l) => ({ ...l, heldWork: Object.fromEntries(l.heldAgents.filter((id) => heldWork[id]?.length).map((id) => [id, heldWork[id]])) })); // idea-230: what holds it, in the ask and the record
          leads = leads.map((l) => ({ ...l, ask: coord ? coord.drainAskText(l, at) : null }));
          result.deferred = { held, heldAgents, heldWork, running, leads, unresolved, ...(owners ? { owners, gone, blocking } : {}) };
          step('deferred: background work still running', result.deferred);
          result.errors.push(coord ? coord.deferralMessage({ held, heldAgents, waitSec: opts.waitTimeoutSec, leads, unresolved, heldWork, owners, gone, now: d.now() })
            : `deferred: ${held} agent(s) still hold background work after ${opts.waitTimeoutSec}s (${heldAgents.join(', ') || 'ids unknown'}); no lead resolved (${unresolved[0]?.reason ?? 'unknown'}): ask the holders' leads to drain, wait for each 'drained', then rerun vs restart. No timer retries; --kill-background needs the owner's per-run OK.`);
          for (const l of leads) log(`drain ask -> vs send ${l.leadId} "${l.ask}"`);
          for (const u of unresolved) log(`no lead resolved for ${u.agentId}: ${u.reason}`);
          for (const b of blocking) log(`blocking: ${b}`);
          throw new Error('abort');
        }
      }
      if (suite) {
        const current = readSuite();
        if (current) deferForSuite(current);
      }
      if (conferences.length > 0) {
        const current = readConferences();
        if (current.length > 0) deferForConferences(current);
      }
      if (running !== 0 || held > 0 || critical.length > 0) {
        try { result.cutAgents = agentList((await runnerCall(det, d, 'GET', '/agents?full=1')).body).filter((a) => a.status === 'running').map(brief); } catch (e) { fail('list cut agents', e); }
        if (held > 0) result.killedBackground = heldAgents;
        if (critical.length > 0) {
          result.cutCritical = critical;
          const who = critical.map((c) => `${c.id} (${c.tool}${c.cmd ? `: ${c.cmd}` : ''})`).join(', ');
          log(`critical grace expired after ${criticalGraceSec}s; cutting mid-push/merge/PR: ${who}`);
        }
        step('wait timed out, proceeding', { running, cutAgents: result.cutAgents, ...(held > 0 ? { killedBackground: heldAgents } : {}), ...(critical.length > 0 ? { cutCritical: critical } : {}) });
      } else if (waitErr) step('runner unreachable during idle wait', { error: waitErr, note: 'not confirmed idle: /health failed; re-detected below before any stop' });
      else step('runner idle');
    } else if (opts.wait && !opts.killBackground && readConferences().length > 0) {
      let deadline = d.now() + opts.waitTimeoutSec * 1000;
      const applyControl = makeApplyControl({ getDeadline: () => deadline, setDeadline: (to) => { deadline = to; }, target: 'conference rounds' });
      let conferences = readConferences();
      const confProgress = () => progress('waiting', { waitDeadline: new Date(deadline).toISOString(), waitTimeoutSec: opts.waitTimeoutSec, runnerUnhealthy: true, ...(conferences.length ? { conferences } : {}), ...(lastControl ? { control: lastControl } : {}) });
      step('waiting for running conference rounds', { conferences, timeoutSec: opts.waitTimeoutSec });
      confProgress();
      while (conferences.length > 0 && d.now() < deadline) {
        await d.sleep(2000);
        await applyControl();
        conferences = readConferences();
        confProgress();
      }
      if (conferences.length > 0) deferForConferences(conferences);
      step('conference rounds finished');
    } else step('wait skipped', { reason: det.runner.health ? 'no-wait' : 'runner not healthy' });
    progress('restarting'); // idea-653: past the wait: stopping and relaunching (no abort from here on)

    // Re-detect right before acting: the wait can take minutes, and the runner may have restarted (new pid/port/token) meanwhile.
    const prev = det.runner;
    const waited = prev.alive ? prev.pid : null;
    det.runner = await detectRunner(det.home, d);
    // idea-375 (restart 01:22Z 11-20): the runner we waited on went idle and was gone 1.5 s later, before our /shutdown: the old
    // server's runner supervisor (RR1, 'runtime runner code changed') hard-killed it 2 ms after the idle poll, so it never ran its
    // shutdown fold-index save, and the log only said 'runner not running'. Say so truthfully, and wait for a replacement the
    // supervisor starts: it is adopted and stopped gracefully instead of being tree-killed with the server. A replacement that
    // holds runner.lock but is still folding (Bug24: a fold can take 120 s) is waited on up to RUNNER_BOOT_MAX_MS from its lock
    // time, not just the short publish window (R2 M). (A lagging-but-alive pid is identity 'unknown', not gone: idea-344's
    // stopUnconfirmed handles that one.)
    const stillWaited = det.runner.pid === waited && det.runner.identity !== 'gone' && det.runner.identity !== 'recycled';
    if (waited && !stillWaited) {
      let lockLib = null;
      try { lockLib = await d.lock(); } catch { /* no booting-holder check: the short window only */ }
      const bootMax = lockLib?.RUNNER_BOOT_MAX_MS ?? 0;
      const bootingReplacement = () => {
        if (det.runner.booting && det.runner.lock && det.runner.lock.pid !== waited) return det.runner.lock;
        const b = lockLib?.bootingHolder(det.home, { alive: d.pidAlive, now: d.now(), bootMaxMs: bootMax });
        return b && b.pid !== waited ? b : null;
      };
      const waitMs = opts.replacementWaitMs ?? REPLACEMENT_WAIT_MS;
      let end = d.now() + waitMs;
      let bootingPid = null;
      for (;;) {
        if (det.runner.alive) break;
        const b = bootingReplacement();
        if (b) {
          if (b.pid !== bootingPid) step('replacement runner booting, waiting for it to publish', { pid: b.pid, seconds: Math.max(0, Math.round((d.now() - (b.startedAt ?? d.now())) / 1000)), maxSec: Math.round(bootMax / 1000) });
          bootingPid = b.pid;
          end = Math.max(end, (b.startedAt ?? d.now()) + bootMax);
        }
        if (d.now() >= end) break;
        await d.sleep(500);
        det.runner = await detectRunner(det.home, d);
      }
      if (!det.runner.alive && d.pidAlive(waited)) {
        // runner.json no longer names it, but the runner we waited on never exited: it is not gone. Stop it through the normal
        // path (token /shutdown on its port; a force kill only after its identity is re-verified), never by the server tree-kill.
        step('waited runner unpublished but still alive, stopping it', { pid: waited, note: 'runner.json no longer names it; its pid is alive' });
        det.runner = { ...prev, health: null };
      } else {
        const reason = "it exited on its own after the idle wait, before vs restart sent /shutdown (the old server's runner supervisor RR1 hard-kills an idle runner whose code changed; or a crash): no graceful stop and no shutdown fold-index save by vs restart; the next boot refolds from the last saved index";
        step('runner exited before stop', { pid: waited, reason, replacement: det.runner.alive ? det.runner.pid : null });
        if (det.runner.alive) { step('runner replaced during restart, adopting', { oldPid: waited, pid: det.runner.pid }); await moveDrain(waited); }
        else {
          const stuck = det.runner.lockPid && det.runner.lockPid !== waited ? det.runner.lockPid : null;
          det.runner.goneNote = stuck
            ? `the runner this restart waited on (pid ${waited}) exited on its own; replacement pid ${stuck} holds runner.lock but did not publish within its boot max (${Math.round(bootMax / 1000)}s): the server tree-kill takes it down`
            : `the runner this restart waited on (pid ${waited}) exited on its own; no replacement published within ${waitMs / 1000}s`;
        }
      }
    }
    // Preflight: refuse before anything is stopped if the server port belongs to something that is not serve.mjs. An unreadable
    // command line (procInfo unknown, after its retries) also aborts here, before the runner is touched (idea-148).
    const pre = d.listenerPid(det.port);
    if (pre) {
      const pi = d.procInfo(pre);
      if (!pi || !/serve\.mjs/.test(pi.cmd ?? '')) { fail('server stop', notServeMsg(pre, pi)); throw new Error('abort'); }
    }

    // Snapshot right before the stop: which agents were already lost (historic; the roster holds hundreds) and which were mid-turn.
    let lostBefore = null;
    if (det.runner.health) {
      try {
        const before = agentList((await runnerCall(det, d, 'GET', '/agents?full=1', 30000)).body);
        lostBefore = new Set(before.filter((a) => a.status === 'lost').map((a) => a.id));
        result.runningAtStop = before.filter((a) => a.status === 'running').map(brief);
        step('snapshot before stop', { running: result.runningAtStop.length, alreadyLost: lostBefore.size });
      } catch (e) { fail('snapshot', e); }
    }

    // 3. stop the runner (keep-resumable: no exit events, so step 7 can resume the agents it cut)
    const clearRunnerFiles = (pid) => {
      for (const f of ['runner.json', 'runner.lock']) {
        const info = readJson(path.join(det.home, f));
        if (info && info.pid === pid) rmSync(path.join(det.home, f), { force: true }); // only that dead runner's files
      }
    };
    const notRunningNote = (r) => (r.goneNote ? { note: r.goneNote } : r.booting ? { note: `runner.lock holder pid ${r.lockPid} is booting (runner.json not yet published)` } : r.staleDiscovery ? { note: `runner.json names pid ${r.pid}, which is not a runner (recycled); left alone` } : {});
    // idea-344: runner.json names a LIVE pid whose command line cannot be read and whose /health stayed silent through the
    // lag-tolerant retries. That used to be "treated as gone", and the server tree-kill then took a lagging runner down hard.
    // Safe path, never a kill by pid: (a) nothing listens on the runner's port -> it is not serving as the runner (a lagging
    // runner still accepts connections): left alone, with a loud note; (b) otherwise send the token-checked /shutdown (only
    // the runner holding that token can accept it, so it cannot hit a recycled pid) with a lag-tolerant timeout and wait for
    // the pid to exit; (c) not accepted and the pid still alive: abort before the server is touched (nothing stopped yet).
    // Aborting costs one retry later; going on would cost a hard kill with no graceful stop and no fold-index save.
    const stopUnconfirmed = async (r) => {
      const base = `runner.json names pid ${r.pid}: alive, command line unreadable, /health did not confirm it (${(r.healthOutcomes ?? []).join(', ') || 'no answer'})`;
      if (r.portClosed) { step('runner not running', { note: `${base}; nothing listens on runner port ${r.port}, so it is not serving as the runner; left alone (not killed)` }); return true; }
      let accepted = false; let why = '';
      try { const res = await runnerCall(det, d, 'POST', '/shutdown', 15000); accepted = res.status === 202; if (!accepted) why = `status ${res.status}`; } catch (e) { why = e.message; }
      if (accepted) {
        const end = d.now() + opts.stopTimeoutSec * 1000;
        while (d.pidAlive(r.pid) && d.now() < end) await d.sleep(250);
        if (!d.pidAlive(r.pid)) { step('runner stopped gracefully', { pid: r.pid, via: 'token /shutdown (identity unconfirmed)' }); clearRunnerFiles(r.pid); return true; }
        fail('runner stop', `${base}; it accepted /shutdown but is still alive after ${opts.stopTimeoutSec}s; refusing to kill an unconfirmed pid`);
        return false;
      }
      if (!d.pidAlive(r.pid)) { step('runner exited before stop', { pid: r.pid }); clearRunnerFiles(r.pid); return true; }
      fail('runner stop', `${base}; token /shutdown not accepted (${why}). Refusing to go on: stopping the server would take this runner down with no graceful stop and no fold-index save. Nothing was stopped; retry when loop lag drops, or stop the runner by hand (or delete runner.json if pid ${r.pid} is not the runner)`);
      return false;
    };
    const stopRunner = async (adopted = false) => {
      const r0 = det.runner;
      if (!r0.alive && r0.identity === 'unknown') return stopUnconfirmed(r0);
      if (!r0.alive) { step('runner not running', notRunningNote(r0)); return true; }
      let accepted = false;
      try {
        const r = await runnerCall(det, d, 'POST', '/shutdown');
        accepted = r.status === 202;
        if (!accepted) step('runner /shutdown unavailable', { status: r.status, note: r.status === 404 ? 'runner predates /shutdown' : undefined });
      } catch (e) { step('runner /shutdown failed', { error: e.message }); }
      if (!accepted && !adopted) {
        // idea-220: the server's runner supervisor (RR1, 'runner code changed') may have restarted the runner under us. A new
        // runner in runner.json is adopted and stopped instead; an old one that has simply exited is already stopped.
        const now = await detectRunner(det.home, d);
        if (now.alive && now.pid !== r0.pid) {
          step('runner replaced during restart, adopting', { oldPid: r0.pid, pid: now.pid });
          clearRunnerFiles(r0.pid);
          det.runner = now;
          await moveDrain(r0.pid);
          return stopRunner(true);
        }
        if (!d.pidAlive(r0.pid)) { step('runner exited before stop', { pid: r0.pid }); clearRunnerFiles(r0.pid); return true; }
      }
      if (accepted) { if (!(await stopProc('runner', r0.pid, async () => {}))) return false; }
      else if (!opts.force) { fail('runner stop', 'no graceful stop available and --no-force'); return false; }
      else {
        // An old runner cannot be told to stop; a hard kill writes no exit events, so its agents stay resumable (lost).
        // Re-verify immediately before the kill: the pid may have been recycled. Only a confirmed runner is killed.
        const again = await runnerIdentity(r0, d);
        if (again.state !== 'runner') { fail('runner stop', again.state === 'unknown' ? `pid ${r0.pid} could not be confirmed as the runner (command line unreadable, /health silent); refusing to kill it` : `pid ${r0.pid} is no longer the runner; refusing to kill it`); return false; }
        d.killHard(r0.pid);
        result.forced.push({ label: 'runner', pid: r0.pid, reason: 'no /shutdown endpoint on this runner build' });
        await d.sleep(500);
        step('runner force-killed', { pid: r0.pid, alive: d.pidAlive(r0.pid) });
      }
      clearRunnerFiles(r0.pid);
      return true;
    };
    // Last check after all async preflight work, including the agent snapshot.
    // Also covers absent/unhealthy runners. Never defer halfway through a stop.
    const atStop = readSuite();
    if (atStop) deferForSuite(atStop);
    const atStopConf = readConferences();
    if (atStopConf.length > 0) deferForConferences(atStopConf);
    if (!(await stopRunner())) throw new Error('runner did not stop');

    // 4. stop the server (shared helper handles systemd, POSIX SIGTERM, and Windows tree-kill).
    await stopServerOnly();
    // Sweep: a runner the old server respawned in the gap holds no work, but it must not outlive the restart (or block ours).
    const stray = await detectRunner(det.home, d);
    if (stray.alive && stray.pid !== det.runner.pid) {
      det.runner = stray;
      step('stray runner found after server stop', { pid: stray.pid });
      if (!(await stopRunner())) throw new Error('stray runner did not stop');
    }

    // Anything runner.json says now is stale (e.g. a stray killed by the server tree-kill): clear it, so that any runner.json
    // present after the start was written by the new runner. Pid inequality is not freshness (the OS can reuse a pid).
    rmSync(path.join(det.home, 'runner.json'), { force: true });
    // 5. start the server (same launch as the desktop app); it boots the runner
    await startServerAndWait();

    let seenPid = null; let directPid = null; let directAt = 0;
    const fresh = async () => {
      const disc = readJson(path.join(det.home, 'runner.json'));
      let token = null;
      try { token = readFileSync(path.join(det.home, 'token'), 'utf8').trim(); } catch { /* not yet */ }
      if (!disc?.port || !token || !Number.isFinite(disc.pid)) return null; // runner.json was cleared before the start: any file now is the new runner's
      det.runner = { ...det.runner, port: disc.port, pid: disc.pid, token }; seenPid = disc.pid;
      try { const h = await runnerCall(det, d, 'GET', '/health', 3000); return h.status === 200 ? h.body : null; } catch { return null; }
    };
    const runnerDead = () => (seenPid != null && !d.pidAlive(seenPid)) || (seenPid == null && directPid != null && d.now() - directAt > 3000 && !d.pidAlive(directPid)); // direct-spawn pid counts until runner.json shows up
    // Bug24 (11-16): a server-booted runner took runner.lock and folded the roster for 120s before it published runner.json; the
    // old flat 45s grace then started a second runner, which died on alreadyRunning, and the restart failed while the first came
    // up healthy. A live runner.lock holder that has not published yet is booting (runner/lock.mjs bootingHolder, idea-260):
    // wait it out up to RUNNER_BOOT_MAX_MS from its lock time, never start another; start one directly only with no live holder.
    let lockLib = null;
    try { lockLib = await d.lock(); } catch (e) { step('runner lock helpers unavailable', { error: e.message, note: 'no booting-holder check: direct start after the grace window' }); }
    let lockStateReader = null;
    try { lockStateReader = (await d.coord())?.readRunnerLockState ?? (await loadCoord()).readRunnerLockState; } catch { lockStateReader = null; }
    const runnerLockFile = path.join(det.home, 'runner.lock');
    const bootMaxMs = lockLib?.RUNNER_BOOT_MAX_MS ?? 0;
    const readLockState = () => (lockStateReader ? lockStateReader(det.home, { alive: d.pidAlive, now: d.now(), bootMaxMs }) : null);
    const booting = () => {
      const s = readLockState();
      if (s) return s.booting ? s : null;
      return lockLib ? lockLib.bootingHolder(det.home, { alive: d.pidAlive, now: d.now() }) : null;
    };
    const liveHolder = () => {
      const s = readLockState();
      if (s) return s.alive && !s.recycled ? s : null;
      const h = lockLib?.readLock(runnerLockFile);
      return h && Number.isInteger(h.pid) && d.pidAlive(h.pid) ? h : null;
    };
    const secsSince = (t) => Math.max(0, Math.round((d.now() - (t ?? d.now())) / 1000));
    const runnerNote = (el) => {
      const b = booting();
      return b ? [`runner booting (pid ${b.pid}, ${secsSince(b.startedAt)}s)`, { pid: b.pid, seconds: secsSince(b.startedAt) }] : slowNote('runner')(el);
    };
    const runnerT0 = d.now();
    const hardEnd = runnerT0 + bootMaxMs + bootMs; // every holder wait is bounded by its own boot max; this caps a chain of them
    // Phase 1: give the server the usual 45s to boot the runner and publish runner.json.
    let health = await bootWait('runner', runnerT0 + Math.min(45000, bootMs), fresh, runnerDead, runnerNote);
    const waitedOn = new Set();
    // Phase 2 (nothing published yet): wait on a booting holder, else start one directly (once), else stop and report.
    while ((!health || health === 'died') && seenPid == null) {
      const b = booting();
      const key = b && `${b.pid}:${b.startedAt}`;
      if (b && !waitedOn.has(key)) {
        if (d.now() >= hardEnd) break; // a chain of holders past the cap: report it below
        waitedOn.add(key);
        step('runner booting, not starting another', { pid: b.pid, seconds: secsSince(b.startedAt), maxSec: Math.round(bootMaxMs / 1000) });
        // Dead = the holder exited before publishing (re-judged next turn) or the runner it published died.
        health = await bootWait('runner', Math.min((b.startedAt ?? d.now()) + bootMaxMs, hardEnd), fresh, () => (seenPid != null && !d.pidAlive(seenPid)) || (seenPid == null && !d.pidAlive(b.pid)), runnerNote);
        if (health === 'died' && seenPid == null) step('runner boot holder exited before publishing', { pid: b.pid });
        continue;
      }
      if (directPid != null || liveHolder()) break; // started one already, or a live holder past its boot max: never double it
      const rl = det.runnerLaunch;
      const pid = d.spawnDetached(rl.node, rl.args, { cwd: rl.cwd, env: repairShellEnv(stripAgentEnv(env), { regQuery: d.regQuery, exists: d.exists, which: d.which, log }), logFile: rl.logFile }); // never as an agent (X1b)
      directPid = pid; directAt = d.now();
      step('runner not booted by the server, started directly', { pid });
      health = await bootWait('runner', d.now() + bootMs, fresh, runnerDead, runnerNote);
    }
    if (!health && seenPid != null) health = await bootWait('runner', Math.max(runnerT0 + bootMs, d.now() + 15000), fresh, runnerDead, runnerNote); // a new runner published and is booting: wait out the full window
    if (!health || health === 'died') {
      // Report the real state, not a blanket failure: a runner that is healthy now (e.g. ours died on alreadyRunning because the
      // server's runner held the lock) is a success.
      const last = await fresh();
      if (last) { step('runner healthy on final check', { pid: seenPid }); health = last; }
    }
    if (!health || health === 'died') {
      const h = liveHolder();
      const pub = lockLib && h ? lockLib.publishedBy(det.home, h) : false;
      if (h) {
        const state = pub ? 'published runner.json but /health does not answer' : (booting() ? 'still booting' : `has not published runner.json after ${Math.round(bootMaxMs / 1000)}s (wedged)`);
        result.runnerHolder = { pid: h.pid, ageSec: secsSince(h.startedAt), published: pub, healthy: false, directPid };
        fail('runner start', `runner.lock holder pid ${h.pid} is alive (${secsSince(h.startedAt)}s) but not healthy: ${state}${directPid != null && directPid !== h.pid ? `; direct start pid ${directPid} ${d.pidAlive(directPid) ? 'alive' : 'exited'}` : ''}`);
      } else if (health === 'died') fail('runner start', `runner process ${seenPid ?? directPid} died during start`);
      else fail('runner start', `no healthy runner after start (${Math.round(bootMs / 1000)}s)`);
      throw new Error('runner not healthy');
    }

    // 6. verify
    result.runnerRestarted = true;
    result.newHash = health.hash ?? null;
    const list = await runnerCall(det, d, 'GET', '/agents?full=1', 30000);
    const agents = agentList(list.body);
    step('verified', { runnerPid: health.pid, hash: result.newHash, hashChanged: result.oldHash ? result.oldHash !== result.newHash : null, agents: agents.length, serverHealthy: true });
    if (list.status !== 200) fail('verify', `GET /agents?full=1 -> ${list.status}`);

    // K3 (H1): reconcile commitment ledgers and write result BEFORE re-priming pilot leads and broadcasting restart-done.
    await reconcilePilotCommitments(det, d, result, step, agents, { baseHome: vsHome(env) });

    // 7. resume lost agents
    let pendingDone = null;
    if (opts.resume) {
      // Only agents the restart lost: resuming the whole historic lost roster would wake hundreds of dead sessions.
      const targets = agents.filter((x) => x.status === 'lost' && (opts.resumeAllLost || (lostBefore && !lostBefore.has(x.id))));
      if (!lostBefore && !opts.resumeAllLost) step('resume skipped', { reason: 'no pre-stop snapshot to tell restart-lost agents from old ones' });
      for (const a of targets) {
        try {
          const r = await runnerCall(det, d, 'POST', `/agents/${encodeURIComponent(a.id)}/resume`);
          result.resumedAgents.push({ ...brief(a), httpStatus: r.status, ok: r.status === 202 });
        } catch (e) { result.resumedAgents.push({ ...brief(a), ok: false, error: e.message }); }
      }
      step('resumed lost agents', { count: result.resumedAgents.length, failed: result.resumedAgents.filter((x) => !x.ok).length });
      await verifyResumed(det, d, opts, result, step, fail);
      result.ok = result.errors.length === 0;
      if (result.ok) {
        pendingDone = await captureDoneBroadcast(d, outDir);
        if (!writeResult(false)) {
          fail('write result', 'could not persist restart result before reprime/broadcast');
          result.ok = false;
        }
      }
      if (result.ok) {
        await reprimePilotLeads(det, d, result, step, agents, { baseHome: vsHome(env) });
      }
    } else {
      result.ok = result.errors.length === 0;
      if (result.ok) {
        pendingDone = await captureDoneBroadcast(d, outDir);
        if (!writeResult(false)) {
          fail('write result', 'could not persist restart result before broadcast');
          result.ok = false;
        }
      }
    }
    if (result.ok) {
      await doneBroadcast(d, outDir, result, step, pendingDone);
    }
    }
  } catch (e) {
    if (e.message !== 'abort' && !result.errors.length) fail('restart', e);
    result.ok = false;
  } finally {
    try {
      // 8. end the drain, clear marker, release lock, write the result file. A drain on a runner this restart stopped ended
      // with it (the call then fails or meets a new runner's token: 401); a deferral or a failed stop leaves that runner up.
      if (drainOn) {
        try {
          const r = await runnerCall(drainOn, d, 'DELETE', '/drain', 3000);
          step(r.status === 200 ? 'drain cleared' : 'drain clear skipped', r.status === 200 ? { wasActive: r.body?.cleared === true } : { status: r.status, reason: 'not the drained runner any more' });
        } catch (e) { step('drain clear skipped', { reason: `drained runner gone (${e.message})` }); }
      }
      if (markerTimer) clearInterval(markerTimer);
      rmSync(markerFile, { force: true });
      step('marker cleared');
      writeResult(true);
      // idea-673: an abort throws straight here; keeping its control nonce lets vs restart abort's ack poll still see it.
      progress('finished', { ok: result.ok, resultFile: result.resultFile ?? null, ...(lastControl ? { control: lastControl } : {}) });
    } finally {
      try {
        rmSync(lockFile, { force: true });
      } finally {
        await releaseRestartName(nameServer);
      }
    }
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // idea-355: a detached launch has no console, so the log file is the only witness. `vs restart` waits for this STARTED_LINE
  // before reporting success; anything that stops us before restartRuntime runs is written there too.
  const argv = process.argv.slice(2);
  const li = argv.indexOf('--log');
  const earlyLog = (line) => { if (li >= 0 && argv[li + 1]) { try { appendFileSync(argv[li + 1], `[${new Date().toISOString()}] ${line}\n`); } catch { /* console only */ } } };
  earlyLog(`${STARTED_LINE} (pid ${process.pid})`);
  process.on('uncaughtException', (e) => { earlyLog(`restart-runtime crashed: ${e?.stack ?? e}`); process.exit(1); });
  let opts;
  try { opts = parseArgs(argv); } catch (e) { console.error(`restart-runtime: ${e.message}`); earlyLog(`restart-runtime: ${e.message}`); process.exit(2); }
  applyLaunchEnv(opts, process.env); // `vs restart` runs us via WMI, which drops its env
  const log = (line) => { console.log(line); if (opts.log) { try { appendFileSync(opts.log, line + '\n'); } catch { /* console only */ } } };
  // forge-host R: only this entry wires the real systemctl (tests and importers never reach it); never on win32.
  const r = await restartRuntime(opts, IS_WIN ? {} : { systemd: realSystemd(process.env) }, process.env, log);
  if (r.dryRun && r.plan) console.log(JSON.stringify(r.plan, null, 2));
  process.exit(r.ok ? 0 : r.alreadyRunning ? 3 : r.deferred ? 4 : 1);
}
