// "Unstick VibeSquad": list the node processes that could be closed, close only the ones the owner picked from that list, and
// restart the runner if it is unhealthy. A request that names no processes closes none.
// The kill set (what may be offered at all) is the explicit complement of a spare set: the serving VS server and its ancestors and descendants, the runner and
// its whole tree (every agent), the runner's child ledger, VS MCP servers, Playwright MCP, Paseo, everything below those, and every
// ancestor of any of them (taskkill /T on a wrapper parent would take a spared child down with it).
// When unsure (no/partial process list, unrecognised tree member) a process is spared, never killed.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readChildren } from "../runner/children.mjs";
import { pidAlive, readLock } from "../runner/lock.mjs";
import { readDiscovery, runnerHome } from "./backend/runner-client.mjs";
import { sharedRunnerBackend } from "./backend/index.mjs";
import { killTree } from "./proc-tree.mjs";
import { oncePerOwner, restartIfStillIdle, restartRunner as ownerRestart, restartRunnerNow, restartWhenIdle, runnerBusy } from "./runner-supervisor.mjs";

const NODE_IMAGE = /^node(\.exe)?$/i;
// Command lines that are VS infrastructure or tools an agent depends on, never strays.
const PROTECTED_CMD = [/server[\\/]mcp[\\/]/i, /vibesquad[\\/]+server[\\/]/i, /runner[\\/]server\.mjs/i, /playwright/i, /@playwright[\\/]mcp/i, /paseo/i, /vs-mcp/i];
const RUNNER_CMD = /runner[\\/]server\.mjs/i;

// A partial / timed-out listing has missing parent links, so it must fail the whole run, never be used.
function checkRun(r, what) {
  if (r?.error) throw new Error(`${what}: ${r.error.message ?? r.error}`);
  if (r?.status !== 0) throw new Error(`${what} exited ${r?.status ?? r?.signal}`);
}

/** All processes as [{ pid, ppid, name, cmd, startedMs }]. Windows: Win32_Process via PowerShell; elsewhere: ps. Throws on any failure. */
export function listProcesses({ platform = process.platform, run = spawnSync } = {}) {
  const out = [];
  if (platform === "win32") {
    // One line per process, "|"-delimited with the command line last (it may contain "|"); control chars in it are flattened.
    const script =
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { $c = if ($_.CommandLine) { [regex]::Replace($_.CommandLine, '[\\x00-\\x1f]', ' ') } else { '' }; $ms = if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }; [string]$_.ProcessId + '|' + [string]$_.ParentProcessId + '|' + $ms + '|' + $_.Name + '|' + $c }";
    const r = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
    checkRun(r, "powershell");
    for (const line of String(r.stdout ?? "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      const m = /^(\d+)\|(\d+)\|(\d+)\|([^|]*)\|(.*)$/.exec(line);
      if (!m) throw new Error(`unparseable process line: ${line.slice(0, 80)}`);
      out.push({ pid: +m[1], ppid: +m[2], name: m[4], cmd: m[5], startedMs: +m[3] || null });
    }
  } else {
    const r = run("ps", ["-eo", "pid=,ppid=,etimes=,comm=,args="], { encoding: "utf8", timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
    checkRun(r, "ps");
    for (const line of String(r.stdout ?? "").split("\n")) {
      if (!line.trim()) continue;
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
      if (!m) throw new Error(`unparseable process line: ${line.slice(0, 80)}`);
      out.push({ pid: +m[1], ppid: +m[2], name: m[4].split("/").pop(), cmd: m[5], startedMs: Date.now() - +m[3] * 1000 });
    }
  }
  if (!out.length) throw new Error("empty process list");
  return out;
}

/**
 * Pure. `procs` from listProcesses; `roots` = pids that anchor a spare tree (runner, ledger children).
 * Returns { kill: [proc], spared: [{ pid, why }] }, node processes only.
 */
export function computeKillSet(procs, { selfPid = process.pid, roots = [] } = {}) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const kids = new Map();
  for (const p of procs) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)).push(p.pid);
  const why = new Map();
  const spare = (pid, reason) => { if (!why.has(pid)) why.set(pid, reason); };
  const spareTree = (pid, reason) => {
    const stack = [pid];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      spare(cur, reason);
      for (const k of kids.get(cur) ?? []) stack.push(k);
    }
  };
  spare(selfPid, "this VS server");
  spareTree(selfPid, "this VS server tree");
  for (const r of roots) if (Number.isInteger(r) && r > 0) spareTree(r, "runner / agent tree");
  for (const p of procs) if (p.cmd && PROTECTED_CMD.some((re) => re.test(p.cmd))) spareTree(p.pid, "VS / MCP / Playwright / Paseo");
  // killTree is taskkill /T: killing a non-protected wrapper parent would take its spared child with it, so spare every ancestor too.
  for (const pid of [...why.keys()]) {
    for (let cur = byPid.get(byPid.get(pid)?.ppid), hops = 0; cur && hops < 64; cur = byPid.get(cur.ppid), hops++) spare(cur.pid, "ancestor of a spared process");
  }
  // A node without a command line cannot be judged: spare.
  const kill = procs.filter((p) => NODE_IMAGE.test(p.name) && !why.has(p.pid) && p.pid !== selfPid && p.pid !== 4 && p.cmd);
  return { kill, spared: [...why].map(([pid, reason]) => ({ pid, why: reason })) };
}

// ---- What the page shows, and how a picked process is recognised again ----

/** Splits a command line on spaces, keeping "quoted parts" whole (Windows quotes paths; ps does not). */
const words = (cmd) => [...String(cmd ?? "").matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
const slashed = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
const baseName = (p) => slashed(p).split("/").pop();
const isAbsolute = (p) => /^(\/|[a-z]:\/)/i.test(slashed(p));
// Node flags followed by a separate value, so the value is not mistaken for the script.
const VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--title", "--input-type"]);
const INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-pe"]);

/** The script a node command line runs; null when it runs none (inline code, a bare node). */
function scriptOf(cmd) {
  const w = words(cmd);
  for (let i = 1; i < w.length; i++) {
    if (INLINE_FLAGS.has(w[i])) return null;
    if (VALUE_FLAGS.has(w[i])) i++;
    else if (!w[i].startsWith("-")) return w[i];
  }
  return null;
}

/**
 * "server" / "runner" when the command line proves this is VibeSquad's own server or runner, else null. Strict on purpose: the
 * script must come straight after node, as a full path to exactly that file in this install, the live runtime copy or a VibeSquad
 * worktree. A relative path, a flag first, a ".." or a folder that merely has VibeSquad in its name is not proof.
 */
export function ownScript(cmd, { home = join(homedir(), ".vibesquad"), root = resolve(import.meta.dirname, "..") } = {}) {
  const [node, script] = words(cmd);
  if (!NODE_IMAGE.test(baseName(node)) || !script || !isAbsolute(script)) return null;
  const fold = (p) => (/^[a-z]:/i.test(p) ? p.toLowerCase() : p); // Windows paths ignore case
  const path = fold(slashed(script));
  if (path.split("/").includes("..")) return null;
  const file = /\/(server\/serve|runner\/server)\.mjs$/.exec(path);
  if (!file) return null;
  const dir = path.slice(0, file.index);
  const trees = fold(slashed(join(home, "worktrees", "VibeSquad")));
  const unit = dir.startsWith(`${trees}/`) ? dir.slice(trees.length + 1) : "";
  const ours = [root, join(home, "runtime")].some((r) => fold(slashed(r)) === dir) || (unit !== "" && !unit.includes("/"));
  return ours ? (file[1] === "server/serve" ? "server" : "runner") : null;
}

const sigOf = (cmd) => createHash("sha256").update(String(cmd ?? "")).digest("hex").slice(0, 32);
// ps gives whole seconds counted back from "now", so the same process can read a second or two apart between listings.
const START_TOLERANCE_MS = 3000;

/** Is the process now at this pid the one the page listed? Same command and, where the system tells, same start time. */
function sameProcess(p, want) {
  if (want.sig !== sigOf(p.cmd)) return false;
  const a = p.startedMs ?? null;
  const b = want.startedMs ?? null;
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) <= START_TOLERANCE_MS;
}

/** Working folder of a pid where the system tells (Linux), else null. */
function cwdOfPid(pid) {
  try { return readlinkSync(`/proc/${pid}/cwd`); } catch { return null; }
}

/** One row for the page. Never the raw command line: arguments can hold secrets. */
function describe(p, own, cwdOf) {
  const script = scriptOf(p.cmd);
  const pkg = script && /\/node_modules\/(?:\.bin\/)?((?:@[^/]+\/)?[^/]+)(?!.*\/node_modules\/)/.exec(slashed(script))?.[1];
  const name = own ? `VibeSquad ${own}` : pkg || (script ? baseName(script) : "Node program");
  const folder = own ? slashed(words(p.cmd)[1]).replace(/\/(server|runner)\/[^/]+$/, "") : cwdOf(p.pid) || (script && isAbsolute(script) ? slashed(script).replace(/\/[^/]*$/, "") : null);
  return { pid: p.pid, startedMs: p.startedMs ?? null, sig: sigOf(p.cmd), name: name.slice(0, 80), folder: folder || null };
}

/** Closes one process only. Not killTree: that takes the whole group or tree, which can hold programs the owner did not pick. */
const closeOnly = (pid) => process.kill(pid, "SIGKILL");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitDead(pid, alive, ms) {
  const end = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() >= end) return false;
    await sleep(50);
  }
  return true;
}

/**
 * Runs the whole thing. `close` is the owner's pick, rows of an earlier `found` ({ pid, startedMs, sig }). Each is closed only if a
 * fresh listing still offers it and it is still the same process. Without `close` nothing is closed. `confirmRestart` is the
 * separate yes to stopping a hung runner. Everything environmental is injectable: `list`, `killPid` (hung runner's tree),
 * `closePid` (one picked process), `cwdOf`, `runnerHealthy`, `restartRunner`, `alive`, `now`.
 * Returns { ok, killed: [{pid, name}], skipped: [{pid, why}], found: { ours, others }, snapshot, runner: { healthy, restarted, ... } },
 * where `found` is what could still be closed, or { ok: false, error } and nothing killed.
 */
export async function unstick({
  home = process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"),
  selfPid = process.pid,
  list = () => listProcesses(),
  killPid,
  closePid = killPid ?? closeOnly,
  cwdOf = cwdOfPid,
  close,
  backend,
  runnerHealthy,
  restartRunner,
  confirmRestart = false,
  alive = pidAlive,
  healthTimeoutMs = 3000,
  deadTimeoutMs = 5000,
  now = () => new Date(),
} = {}) {
  const rHome = runnerHome({ VIBESQUAD_HOME: home });
  const be = backend ?? sharedRunnerBackend();
  const healthy = runnerHealthy ?? (() => be.rc.healthy());
  const restart = restartRunner ?? ((opts) => ownerRestart(be, opts));
  const killRunner = killPid ?? ((pid) => killTree(pid, { sync: true }));
  const check = () => Promise.race([Promise.resolve(healthy()).catch(() => false), new Promise((r) => setTimeout(() => r(false), healthTimeoutMs).unref?.())]);
  // Can take seconds, so it comes before the listing: nothing slow may sit between listing the processes and closing them.
  const wasHealthy = await check();
  let procs;
  try {
    procs = list();
    if (!Array.isArray(procs) || !procs.some((p) => p.pid === selfPid)) throw new Error("listing does not contain this server");
  } catch (e) {
    // idea-249 L1: the spawn/PowerShell error can name host paths: server log only.
    console.warn(`[vibesquad] unstick: process list failed: ${e?.message ?? e}`);
    return { ok: false, error: "process list failed; see the server log", killed: [] };
  }
  const disc = readDiscovery(rHome);
  const runnerPid = disc?.pid;
  const ledger = readChildren(rHome).map((r) => r.pid);
  const hung = !wasHealthy && Number.isInteger(runnerPid) && alive(runnerPid); // alive pid that does not answer: a start would wait on its lock forever

  const roots = [runnerPid, ...ledger].filter(Number.isInteger);
  const { kill, spared } = computeKillSet(procs, { selfPid, roots });
  const ts = now().toISOString().replace(/[:.]/g, "-");
  const dir = join(home, "logs");
  mkdirSync(dir, { recursive: true });
  const snapshot = join(dir, `unstick-${ts}.json`);
  const nodes = procs.filter((p) => NODE_IMAGE.test(p.name));
  writeFileSync(snapshot, JSON.stringify({ at: now().toISOString(), selfPid, runnerPid: runnerPid ?? null, runnerHealthy: wasHealthy, runnerHung: hung, confirmRestart, close: Array.isArray(close) ? close.map((c) => c?.pid ?? null) : null, node: nodes, wouldKill: kill.map((p) => p.pid), spared }, null, 2));

  const found = { ours: [], others: [] };
  const rows = new Map();
  for (const p of kill) {
    const own = ownScript(p.cmd, { home });
    const row = describe(p, own, cwdOf);
    rows.set(p.pid, row);
    found[own ? "ours" : "others"].push(row);
  }
  const killed = [];
  const skipped = [];
  const picks = new Map((Array.isArray(close) ? close : []).filter((c) => Number.isInteger(c?.pid)).map((c) => [c.pid, c]));
  for (const [pid, want] of picks) {
    const p = kill.find((k) => k.pid === pid);
    if (!p || !sameProcess(p, want)) {
      skipped.push({ pid, why: "changed" }); // gone, now in use by VibeSquad, or another program has its pid
      continue;
    }
    try {
      closePid(pid);
      killed.push({ pid, name: rows.get(pid).name });
    } catch (e) {
      skipped.push({ pid, why: e?.code === "ESRCH" ? "changed" : "failed" });
      if (e?.code !== "ESRCH") continue; // still running: keep it on the list
    }
    for (const k of ["ours", "others"]) found[k] = found[k].filter((row) => row.pid !== pid);
  }
  let restarted = false;
  let healthyNow = wasHealthy;
  let needsRestart = false;
  let note;
  if (hung && !confirmRestart) {
    needsRestart = true; // never kill the runner (and the agents under it) without an explicit yes
  } else if (!wasHealthy) {
    let forced = false;
    let dead = true;
    // Route the whole kill -> wait -> clear -> restart through the same single-flight as the supervisor's restartRunnerNow,
    // so a concurrent forced/hash restart can never spawn a duplicate runner.
    await oncePerOwner(be, async () => {
      if (hung) {
        // Kill the runner tree only if the pid still looks like the runner (pids get reused), then clear what blocks a fresh start.
        const rp = procs.find((p) => p.pid === runnerPid);
        if (rp && RUNNER_CMD.test(rp.cmd ?? "")) {
          try { killRunner(runnerPid); killed.push({ pid: runnerPid, name: "VibeSquad runner" }); } catch { /* gone */ }
          dead = await waitDead(runnerPid, alive, deadTimeoutMs);
        } else {
          dead = !alive(runnerPid) ? true : false;
          if (!dead) note = "runner pid no longer looks like the runner; left alone";
        }
        if (!dead) note ??= "runner process did not exit";
        // superviseRunner may have started a new runner during the health check: delete lock/discovery only if they still name the pid we killed.
        if (dead) {
          if (readLock(join(rHome, "runner.lock"))?.pid === runnerPid) rmSync(join(rHome, "runner.lock"), { force: true });
          if (readDiscovery(rHome)?.pid === runnerPid) rmSync(join(rHome, "runner.json"), { force: true });
          forced = true;
        }
      }
      if (dead) {
        // A fresh owner-confirmed restart must not no-op on the failure cooldown or join a doomed in-flight start: force it.
        await Promise.resolve(restart({ force: forced })).catch(() => false);
      }
    }).catch(() => {});
    healthyNow = await check();
    restarted = dead && healthyNow;
    if (!restarted && !note) note = "runner did not come back healthy";
  }
  return { ok: true, killed, skipped, found, snapshot, runner: { healthy: healthyNow, wasHealthy, hung, needsRestart, restarted, pid: runnerPid ?? null, ...(note ? { note } : {}) } };
}

/**
 * Owner-confirmed "Restart runner" (Settings / phone cockpit): restart a HEALTHY runner so new runner code loads (the gap that left
 * runner code changes not live after build + sync). idea-786: it never cancels a turn and never kills a busy runner. It used to
 * cancel every running turn and hard-kill the runner tree; on 11-24 12:28:46Z that cut three running workers mid-turn
 * (rn-980b4f09bcc1, rn-c5e00414319c, rn-c6b295ee98be). Now:
 *   - runner idle (runner-supervisor runnerBusy: no /health turn, no held background work, no running-ish agent): restart now;
 *   - runner busy or the busy count unknown: arm restartWhenIdle(); the supervisor restarts it on its first idle tick (RR1's gate);
 *   - runner down (neither /health nor the agent list answers): start a fresh one, as before (nothing it runs can answer).
 * Never archives or cancels anything. `cancelled` stays [] for the UI. idea-870: the idle restart goes through
 * restartIfStillIdle (the runner re-checks idle while it closes its restart gate, so a turn that started after our check is
 * never killed: that case arms restartWhenIdle like any busy runner). Injectable for tests: `health`, `listAgents`,
 * `restartRunner` (the down-runner start), `restartIdle` (the gated idle restart), `whenIdle`.
 */
export async function forceRestartRunner({
  backend,
  health,
  listAgents,
  restartRunner = (be) => restartRunnerNow(be),
  restartIdle = (be) => restartIfStillIdle(be, { restart: restartRunner }),
  whenIdle = (be) => restartWhenIdle(be),
} = {}) {
  const be = backend ?? sharedRunnerBackend();
  const h = await Promise.resolve()
    .then(() => (health ?? (() => be.rc.request("GET", "/health")))())
    .then((x) => (x && typeof x === "object" ? x : null), () => null);
  const agents = await Promise.resolve()
    .then(() => (listAgents ?? (() => be.listAgents()))())
    .then((a) => (Array.isArray(a) ? a : null), () => null);
  if (!h && !agents) {
    await restartRunner(be);
    return { ok: true, cancelled: [], restarted: true };
  }
  const gate = runnerBusy(h, agents);
  if (gate.busy) {
    const armed = whenIdle(be);
    return { ok: true, cancelled: [], restarted: false, deferred: true, alreadyArmed: !armed, busy: gate.ids, running: gate.running, held: gate.held, unknown: gate.unknown };
  }
  const r = await restartIdle(be);
  if (r?.restarted === false) {
    // idea-870: a turn started between runnerBusy() and the kill; the runner's own check under its restart gate caught it.
    const g = r.gate ?? {};
    const armed = whenIdle(be);
    return { ok: true, cancelled: [], restarted: false, deferred: true, alreadyArmed: !armed, raced: true, busy: g.ids ?? [], running: g.running ?? null, held: g.held ?? null, unknown: Boolean(g.unknown) };
  }
  return { ok: true, cancelled: [], restarted: true };
}
