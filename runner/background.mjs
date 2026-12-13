// Background work under an idle agent: shells its CLI started during a turn that are still running (Claude Code's
// run_in_background Bash, a gemini/agy shell tool left running: a full test suite, a build). park() kills the agent's whole
// process tree, so the runner holds the park while any exist (see Runner._parkWhenClear).
// What counts: a SHELL process in the CLI's tree that is not an MCP sidecar. A live tree always has more than the CLI
// (conhost.exe on Windows, the vs MCP server, playwright, user MCPs like blender-mcp under agy), and gemini relaunches
// itself as a node child, so "any descendant" would hold every agent forever. Every agent-run command goes through a shell.
import { spawn } from 'node:child_process';
import { spawnCaptureOffLoop } from './spawn-off-loop.mjs';

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'ksh', 'tcsh', 'csh', 'nu', 'cmd', 'powershell', 'pwsh']);
const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'ksh', 'tcsh', 'csh']);
const JS_RUNTIMES = new Set(['node', 'bun', 'deno', 'npx']);
const imageOf = (name) => String(name ?? '').replace(/^["']|["']$/g, '').split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');

function firstToken(cmd) {
  const s = String(cmd ?? '').trim();
  if (!s) return '';
  if (s[0] === '"' || s[0] === "'") {
    const end = s.indexOf(s[0], 1);
    return end > 1 ? s.slice(1, end) : s.slice(1);
  }
  return s.split(/\s+/)[0] ?? '';
}

/**
 * Classifies a process as a runner-managed provider process (shared by health-diag orphan reporting and
 * backgroundWork launcher-shell detection), or null. Matches only executable images / runtime launchers of supported
 * providers so shells (`bash -c "grep opencode"`) and unrelated scripts are never flagged.
 */
export function matchProviderProcess(proc) {
  if (!proc || typeof proc !== 'object') return null;
  const img = imageOf(proc.name);
  const cmd = String(proc.cmd ?? '');
  const exe = imageOf(firstToken(cmd)).replace(/\.cmd$/, '');

  if (img === 'opencode' || exe === 'opencode') return 'opencode';
  if (JS_RUNTIMES.has(img) || JS_RUNTIMES.has(exe)) {
    if (/(?:^|[\s"'\\/])opencode(?:\.(?:m?js|cjs))?["']?\s+(?:acp|serve)\b/i.test(cmd)) return 'opencode';
    if (/(?:@anthropic-ai[\\/]claude-code|claude-code[\\/]cli\.(?:m?js|cjs))\b/i.test(cmd) &&
        (/--(?:input-format|output-format)\s+stream-json\b/i.test(cmd) || /--strict-mcp-config\b/i.test(cmd) || /\s-p(?:\s|$)/.test(cmd))) {
      return 'claude';
    }
    if (/(?:^|[\s"'\\/])(?:agy|antigravity-cli)(?:\.(?:m?js|cjs))?["']?\s+acp\b/i.test(cmd)) return 'antigravity-cli';
    if (/@(?:zed-industries|agentclientprotocol)[\\/]codex-acp\b|(?:^|[\s"'\\/])codex-acp(?:\.(?:m?js|cjs))?["']?(?:\s|$)/i.test(cmd)) return 'codex';
  }

  if (img === 'claude' || exe === 'claude') {
    if (/--(?:input-format|output-format)\s+stream-json\b/i.test(cmd) || /--strict-mcp-config\b/i.test(cmd) || /\s-p(?:\s|$)/.test(cmd)) {
      return 'claude';
    }
    return null;
  }

  if (img === 'agy' || exe === 'agy' || img === 'antigravity-cli' || exe === 'antigravity-cli') {
    return /\bacp\b/i.test(cmd) ? 'antigravity-cli' : null;
  }

  if (img === 'codex-acp' || exe === 'codex-acp') return 'codex';

  return null;
}

// A tool shell's launcher (Claude Code: shell-snapshots / CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT; agy/gemini PowerShell:
// `-Command "try { $OutputEncoding ...`) is always work, whatever its command mentions.
const TOOL_SHELL = /shell-snapshots|CLAUDE_CODE_SHELL_LAUNCHER|\$OutputEncoding/i;
const SHELL_META_RE = /[;&|`$()<>\r\n]/;
const POSIX_SH_C_RE = /^(?:"[^"]+"|'[^']+'|\S+)\s+-c\s+([\s\S]+)$/;
const POSIX_SH_SCRIPT_RE = /^(?:"[^"]+"|'[^']+'|\S+)\s+([^\s-][\s\S]*)$/;
const CMD_C_RE = /^(?:"[^"]+"|'[^']+'|\S+)(?:\s+\/[a-z](?::\S+)?)*\s+\/c\s+([\s\S]+)$/i;

// idea-2482: a shell whose command ONLY launches a provider CLI (e.g. npx's `sh -c codex-acp`, Windows
// `cmd.exe /d /s /c codex-acp`, or a `/bin/sh /path/to/codex-acp` shim) is part of the CLI, not background work.
// Rejects TOOL_SHELL launchers, POSIX `-l`/`-lc` tool shells (codex runs `/bin/bash -lc '<cmd>'`), and any compound
// shell syntax (`&&`, `;`, `|`, redirects, subshells) so real agent work is never under-counted.
function isProviderLauncherShell(p) {
  const cmd = String(p?.cmd ?? '').trim();
  if (!cmd || TOOL_SHELL.test(cmd)) return false;
  const img = imageOf(p?.name);
  let m = null;
  if (img === 'cmd') m = CMD_C_RE.exec(cmd);
  else if (POSIX_SHELLS.has(img)) m = POSIX_SH_C_RE.exec(cmd) ?? POSIX_SH_SCRIPT_RE.exec(cmd);
  if (!m) return false;
  let inner = m[1].trim();
  if (!inner || SHELL_META_RE.test(inner)) return false;
  if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
    inner = inner.slice(1, -1).trim();
  }
  if (!inner) return false;
  return Boolean(matchProviderProcess({ name: '', cmd: inner }));
}
// An MCP server a CLI (or a wrapper it runs, e.g. `opencode serve`) launched, maybe via a shell (`cmd /c npx some-mcp`):
// real launcher shapes only, never a bare "mcp" substring (`npm run test:mcp`, `node scripts/check-mcp.mjs` are work).
const END = String.raw`(?=$|[\s"'@])`;
const MCP_LAUNCHERS = [
  /@playwright[\\/]mcp\b/i,
  /@modelcontextprotocol[\\/]/i,
  /[\\/]server[\\/]mcp[\\/]server\.m?js\b/i, // the vs MCP server
  new RegExp(String.raw`(?:^|[\s"'\\/@])mcp-server(?:-[\w-]+)?(?:\.(?:exe|cmd))?` + END, 'i'), // mcp-server-fetch
  new RegExp(String.raw`(?:^|[\s"'\\/@])[\w-]+-mcp(?:\.(?:exe|cmd))?` + END, 'i'), // blender-mcp, foo-mcp.exe (a package/binary, not a script file)
];
// idea-475: Claude Code's Bash tool wraps every command as `bash -c -l "source <snapshot> && eval '<cmd>' < /dev/null && pwd -P >|
// <tmp>/claude-XXXX-cwd"`. A tail cut kept only that wrapper (restart deferrals named "pid 2680: done' < /dev/null && pwd -P
// >| .../claude-96be-cwd"), so the display text drops the trailing wrapper first and then keeps the last `max` chars.
// A cut drops the word it landed in (R2): a half path ("sers/<name>/AppData/...") would slip past the server's host-path
// redaction, which only knows whole paths.
const CLAUDE_WRAP_TAIL = /'?\s*<\s*\/dev\/null\s*&&\s*pwd\s+-P\s*>\|\s*\S+?"?\s*$/;
export function shellCmdTail(cmd, max = 160) {
  const t = String(cmd ?? '').replace(CLAUDE_WRAP_TAIL, '').trimEnd();
  return t.length > max ? t.slice(-max).replace(/^\S*\s*/, '') : t;
}
const isSidecar = (p) => { const cmd = String(p.cmd ?? ''); return !TOOL_SHELL.test(cmd) && MCP_LAUNCHERS.some((re) => re.test(cmd)); };

// Pure: shells under rootPid that are not inside an MCP sidecar's subtree, topmost first (a shell's own subtree is its
// work, not more entries). procs: [{ pid, ppid, name, cmd, createdMs? }]. A child created before its parent is a stale
// Windows ParentProcessId (pid reuse), not a descendant. cmd keeps the tail: Claude Code puts the real command last.
export function backgroundWork(procs, rootPid) {
  const kids = new Map();
  const byPid = new Map();
  for (const p of procs) {
    byPid.set(p.pid, p);
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p);
  }
  const out = [];
  const seen = new Set([rootPid]);
  const walk = (pid) => {
    const parent = byPid.get(pid);
    for (const c of kids.get(pid) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      if (parent?.createdMs && c.createdMs && c.createdMs + Math.max(50, c.createdTolMs ?? 0, parent.createdTolMs ?? 0) < parent.createdMs) continue; // createdTolMs: ps etimes is whole seconds, read per row
      if (isSidecar(c)) continue; // at any depth: wrapper CLIs start their MCP servers one level down
      if (SHELLS.has(imageOf(c.name))) {
        if (isProviderLauncherShell(c)) { walk(c.pid); continue; } // part of the CLI itself (e.g. npx's `sh -c codex-acp`), not work; children can still be real work
        out.push({ pid: c.pid, name: imageOf(c.name), cmd: shellCmdTail(c.cmd, 240), ...(c.createdMs ? { createdMs: c.createdMs } : {}) });
        continue;
      } // createdMs: a restart drain refuses holds on work started after it (Runner._drainRefusesHold)
      walk(c.pid);
    }
  };
  walk(rootPid);
  return out;
}

const WIN_SCRIPT = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; q = $_.ParentProcessId; n = $_.Name; c = $_.CommandLine; t = $(if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }) } } | ConvertTo-Json -Compress";

// One snapshot of the whole process table (Windows: a single CIM query, not a per-pid loop; POSIX: one ps). Async: the
// CIM query takes ~0.5-1.5 s and must never block the runner's event loop.
// idea-545: the default spawn runs in a worker thread (spawn blocks its caller ~0.5-1s+ on Windows); an injected spawnImpl stays in-process.
export function snapshotProcesses({ platform = process.platform, spawnImpl = null, timeoutMs = 20_000 } = {}) {
  const win = platform === 'win32';
  const [file, args] = win
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_SCRIPT]]
    : ['ps', ['-A', '-o', 'pid=', '-o', 'ppid=', ...(platform === 'linux' ? ['-o', 'etimes='] : []), '-o', 'args=']]; // idea-697: etimes (Linux procps) gives createdMs
  const now = Date.now();
  const parse = (out) => (win ? parseWin(out) : parsePs(out, { etimes: platform === 'linux', now }));
  if (!spawnImpl) return spawnCaptureOffLoop(file, args, { timeoutMs }).then(parse);
  return new Promise((resolve, reject) => {
    let out = '';
    let done = false;
    const child = spawnImpl(file, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(reject, new Error('process snapshot timed out')); }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => {
      if (code !== 0) return finish(reject, new Error(`process snapshot exited ${code}`));
      try { finish(resolve, parse(out)); } catch (err) { finish(reject, err); }
    });
  });
}

function parseWin(text) {
  const j = JSON.parse(text || '[]');
  return (Array.isArray(j) ? j : [j]).map((r) => ({ pid: r.p, ppid: r.q, name: r.n ?? '', cmd: r.c ?? '', createdMs: r.t || 0 }));
}

// POSIX `ps -o pid= -o ppid= [-o etimes=] -o args=`. idea-697: with etimes (Linux) each row gets createdMs, so a restart drain
// can tell work started after it (Runner._drainRefusesHold) on Linux too. etimes counts whole seconds back from `now`, so
// createdMs is the earliest the process can have started (now - (etimes + 1) s: work from just before a drain never reads as
// after it) and createdTolMs says how coarse it is. A row without the etimes column (3 fields) parses as before, undated.
export function parsePs(text, { etimes = false, now = Date.now() } = {}) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const e = etimes ? /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*)$/.exec(line) : null;
    if (e) { out.push({ pid: Number(e[1]), ppid: Number(e[2]), name: e[4].split(/\s+/)[0] ?? '', cmd: e[4], createdMs: now - (Number(e[3]) + 1) * 1000, createdTolMs: 2000 }); continue; }
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3].split(/\s+/)[0] ?? '', cmd: m[3] });
  }
  return out;
}

// probe(rootPid, minAt) -> Promise<[{ pid, name, cmd, createdMs? }]>. Probes that land together share one snapshot (many agents park
// at once when a burst of turns ends), and a snapshot is reused for ttlMs. minAt (the agent's turn end): a snapshot that
// STARTED before it, cached or still in flight, may miss a shell started late in that turn, so it is never used.
export function createBackgroundProbe({ snapshot = snapshotProcesses, ttlMs = 1000 } = {}) {
  let inflight = null; // { startedAt, promise }
  let cached = null; // { startedAt, procs }
  const table = (minAt = 0) => {
    if (cached && cached.startedAt >= minAt && Date.now() - cached.startedAt < ttlMs) return Promise.resolve(cached.procs);
    if (inflight && inflight.startedAt >= minAt) return inflight.promise;
    const startedAt = Date.now();
    const promise = Promise.resolve().then(() => snapshot()).then(
      (procs) => { if (!cached || startedAt >= cached.startedAt) cached = { startedAt, procs }; if (inflight?.promise === promise) inflight = null; return procs; },
      (err) => { if (inflight?.promise === promise) inflight = null; throw err; },
    );
    inflight = { startedAt, promise };
    return promise;
  };
  return async (rootPid, minAt) => backgroundWork(await table(Number.isFinite(minAt) ? minAt : 0), rootPid);
}
