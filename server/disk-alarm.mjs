// M1 (PLAN_DISK_LIFECYCLE_1121, idea-464 part 5): disk-free alarm. Every 10 min read free/total for the drive holding the VS
// sanctuary/runtime (%LOCALAPPDATA%) and the projects drive. Logs a `metric` 'disk-free drive=<X> free=<GB> pct=<n>' (at most hourly unless pct
// moves >2 points), and raises ONE needs-you to the Squad Overlord per episode when free < 20%; re-arms once free recovers above 25%.
// Inodes (PLAN_INBOX_1211A B): each volume with an inode table is also alarmed on free inode %, same threshold and re-arm;
// off win32 the tmpdir and the literal /tmp (tmpfs) are targets.
// The needs-you names the biggest dirs under the managed roots (<project>/<unit> of the worktree sanctuary and its
// scratch root). The sampled scratch walk also reports project totals and warns before disk space runs low.
// A remote Windows host (no inodes) is probed over `vs remote` at most every 30 min, but only a host the user opted in with
// `"diskAlarm": true` in <VIBESQUAD_HOME>/remote-hosts.json (0.4.1-beta.1 H1: no built-in host, so no config = no probe and
// no ssh spawn). A busy slot or offline host is a skip.
// Same shape as idle-lane-kick.mjs: setInterval tick, errors caught, VS_DISK_ALARM=0 opts out. All I/O injectable for tests.
import { lstat, readdir, stat as fsStat, statfs } from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";
import { homedir } from "node:os";
import { loadHostMap } from "../cli/remote.mjs";
import { appendVsLogEntry } from "./brainstorm.mjs";
import { primaryProjectsDir } from "./brief-path.mjs";
import { execOffLoop } from "./git-spawn.mjs";
import { resolveManagedWorktreeRoot } from "./team-worktrees.mjs";
import { SCRATCH_REGISTRY_DIR, SCRATCH_TRASH_DIR } from "./managed-scratch.mjs";
import { resolveManagedScratchRoot } from "./scratch-paths.mjs";
import { underTestRunner } from "./test-guard.mjs";
import { isSweepProject } from "./owner-actions.mjs";
import { collectOpenDecisions } from "./decisions.mjs";

export const DISK_ALARM_TICK_MS = 10 * 60_000;
export const DISK_LOG_EVERY_MS = 60 * 60_000;
export const DISK_LOG_DELTA_PTS = 2;
export const DISK_LOW_PCT = 20;
export const DISK_REARM_PCT = 25;
const GB = 1024 ** 3;
const SCRATCH_REARM_RATIO = 0.8;
// idea-2844: a project's scratch-budget card is refiled at most once per day, and never while its card is still open.
export const SCRATCH_REALERT_MS = 24 * 60 * 60_000;
const SCRATCH_LOG_DELTA_RATIO = 0.05;
const SCRATCH_LOG_DELTA_BYTES = 100 * 1024 ** 2;

function budgetBytes(value, defaultGiB) {
  const bytes = Number(value) * GB;
  return Number.isFinite(bytes) && bytes > 0 ? bytes : defaultGiB * GB;
}

export const TOP_DIRS = 5;
export const TOP_CAP_MS = 20_000;
const SCRATCH_LOOKUP_TIMEOUT_MS = 15_000;
const SCRATCH_LOOKUP_MAX_FAILS = 3;
export const NEEDS_YOU_MAX = 240; // appendVsLogEntry cuts longer text
export const REMOTE_PROBE_EVERY_MS = 30 * 60_000;
export const REMOTE_TIMEOUT_SEC = 60;
export const REMOTE_WALK_CAP_MS = 20_000;
const VS_CLI = resolve(import.meta.dirname, "..", "cli", "vs.mjs");

export const OVERLORD_TEAM = "vibesquad";
export const OVERLORD_LANE = "vibesquad";

/** Normalized drive key: `X:` (uppercase) for a drive-letter path with either slash style, else the POSIX/UNC root without trailing separators. */
export function driveOf(p) {
  const str = String(p);
  const m = /^([A-Za-z]):/.exec(str);
  if (m) return `${m[1].toUpperCase()}:`;
  return parse(str).root.replace(/[\\/]+$/, "") || "/";
}

/** Walks up to the nearest existing ancestor (a fresh sanctuary root may not exist yet) and returns fn(thatPath). */
async function viaExisting(p, fn, probe = fsStat) {
  let cur = String(p);
  for (;;) {
    try {
      await probe(cur);
      return await fn(cur);
    } catch (e) {
      const up = dirname(cur);
      if (up === cur) throw e;
      cur = up;
    }
  }
}

async function defaultStat(p) {
  const s = await viaExisting(p, (q) => statfs(q));
  return {
    free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize),
    inodesFree: Number(s.ffree), inodes: Number(s.files),
  };
}

/** Off win32 a volume is its device id (`stat.dev`), not a path root: `/` alone would lump every mount into one. */
export async function defaultVolumeKey(p, platform = process.platform, probe = fsStat) {
  if (platform === "win32") return driveOf(p);
  try {
    return `dev:${await viaExisting(p, async (q) => (await probe(q)).dev, probe)}`;
  } catch {
    return driveOf(p);
  }
}

export function defaultTargets(rootDir, { platform = process.platform, env = process.env } = {}) {
  const local = env.LOCALAPPDATA || env.HOME || homedir();
  const base = [local, primaryProjectsDir(rootDir)];
  // Off win32 the sanctuary is not under LOCALAPPDATA, so it can sit on its own volume: watch it explicitly.
  // /tmp is often its own tmpfs with a small inode table (idea-1636). Named literally: the server's TMPDIR may point
  // elsewhere (scripts/forge-bootstrap.sh); the device-id dedupe drops the overlap.
  return platform === "win32" ? base : [...base, resolveManagedWorktreeRoot(env), env.TMPDIR || "/tmp", "/tmp"];
}

/** Roots VS owns on this host: the worktree sanctuary and the `scratch` sibling under the same managed base. */
export function managedRoots(env = process.env) {
  return [resolveManagedWorktreeRoot(env), resolveManagedScratchRoot(env)];
}

const subDirs = async (p, fs, strict) => {
  try {
    return (await fs.readdir(p, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => ({ name: e.name, path: join(p, e.name) }));
  } catch (e) {
    if (strict && e?.code !== "ENOENT") throw e;
    return [];
  }
};

/** Walks one candidate until done or `deadline`; keeps its stack, so a later call resumes. Symlinks are never followed. */
async function walk(c, deadline, clock, fs) {
  while (c.stack.length && clock() < deadline) {
    const { path, dir } = c.stack.pop();
    try {
      if (dir) {
        const entries = await fs.readdir(path, { withFileTypes: true });
        // Files are pushed last so they are counted before the walk goes deeper: a cut-off walk still has bytes.
        for (const e of entries.sort((x, y) => y.isDirectory() - x.isDirectory())) {
          if (e.isDirectory() || e.isFile()) c.stack.push({ path: join(path, e.name), dir: e.isDirectory() });
        }
        continue;
      }
      const s = await fs.lstat(path);
      if (s.nlink > 1) {
        const id = `${s.dev}:${s.ino}`;
        if (c.seen.has(id)) continue;
        c.seen.add(id);
      }
      c.bytes += s.blocks !== undefined ? s.blocks * 512 : s.size;
    } catch (e) {
      if (e?.code !== "ENOENT") c.unreadable = true;
    }
  }
}

/**
 * Biggest `<root>/<project>/<unit>` dirs (a project with no sub-dirs counts itself). Sampled: half the time cap is split
 * evenly over all candidates, the rest resumes the biggest so far. `partial` marks a size that is only a lower bound.
 */
export async function biggestDirs(roots, { limit = TOP_DIRS, capMs = TOP_CAP_MS, clock = Date.now, fs = { readdir, lstat }, scratch = false } = {}) {
  const t0 = clock();
  const cands = [];
  for (const root of roots) {
    for (const project of await subDirs(root, fs, scratch)) {
      if (scratch && (project.name === SCRATCH_REGISTRY_DIR || project.name === SCRATCH_TRASH_DIR)) continue;
      const units = await subDirs(project.path, fs, scratch);
      for (const u of units.length ? units : [project]) {
        cands.push({ name: u.name, project: project.name, unit: u !== project, stack: [{ path: u.path, dir: true }], bytes: 0, seen: new Set() });
      }
    }
  }
  const half = t0 + capMs / 2;
  for (let i = 0; i < cands.length && clock() < half; i++) {
    await walk(cands[i], clock() + (half - clock()) / (cands.length - i), clock, fs);
  }
  for (const c of [...cands].sort((a, b) => b.bytes - a.bytes)) {
    if (clock() >= t0 + capMs) break;
    await walk(c, t0 + capMs, clock, fs);
  }
  return cands
    .filter((c) => scratch || c.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, limit)
    .map((c) => ({
      name: c.name, bytes: c.bytes, partial: c.stack.length > 0 || Boolean(c.unreadable),
      ...(scratch ? { project: c.project, unit: c.unit } : {}),
    }));
}

const fmtSize = ({ bytes, partial }) => {
  const g = bytes / GB;
  const n = g >= 10 ? `${Math.round(g)}G` : g >= 1 ? `${g.toFixed(1)}G` : `${Math.round(bytes / 1024 ** 2)}M`;
  return partial ? `${n}+` : n;
};

/** `<prefix> name 12G, name2 3.1G+` within `max` chars: names are shortened to fit; the smallest dirs drop only if even short names cannot. */
export function formatTop(prefix, dirs, max = NEEDS_YOU_MAX) {
  for (let n = Math.min(dirs.length, TOP_DIRS); n > 0; n--) {
    const items = dirs.slice(0, n).map((d) => ({ name: String(d.name).replace(/[\s,|]+/g, "-"), size: fmtSize(d) }));
    const room = max - prefix.length - items.reduce((a, i) => a + i.size.length + 2, 0) - (n - 1);
    // Shortest names first, so what they leave unused goes to the longer ones.
    let left = room, todo = n;
    for (const i of [...items].sort((a, b) => a.name.length - b.name.length)) {
      i.width = Math.min(i.name.length, Math.floor(left / todo));
      left -= i.width;
      todo--;
    }
    if (items.some((i) => i.width < Math.min(i.name.length, 8))) continue;
    return `${prefix} ${items.map((i) => `${i.name.slice(0, i.width)} ${i.size}`).join(", ")}`;
  }
  return null;
}

/**
 * PowerShell for one probe of the user-profile drive: `VSDISK|C:|<free>|<total>`, then (only when `want` and free is
 * below `lowPct`) one `VSDIR|<bytes>|<partial>|<name>` per <project>/<unit> under vs-scratch and the worktree sanctuary.
 */
export function remoteDiskScript({ want = true, lowPct = DISK_LOW_PCT, capMs = REMOTE_WALK_CAP_MS } = {}) {
  return `$u=$env:USERPROFILE
$d=Get-PSDrive -Name $u.Substring(0,1)
$t=$d.Used+$d.Free
"VSDISK|$($d.Name):|$($d.Free)|$t"
if(${want ? "$t -gt 0 -and $d.Free*100/$t -lt " + lowPct : "$false"}){
$c=@(foreach($r in "$u\\vs-scratch","$env:LOCALAPPDATA\\VibeSquad\\worktrees"){foreach($p in Get-ChildItem -LiteralPath $r -Directory -EA 0){$s=@(Get-ChildItem -LiteralPath $p.FullName -Directory -EA 0);if($s.Count){$s}else{$p}}})
$w=[Diagnostics.Stopwatch]::StartNew()
$i=0
foreach($x in $c){
$now=$w.ElapsedMilliseconds
if($now -ge ${capMs}){break}
$end=$now+(${capMs}-$now)/($c.Count-$i++)
$n=0L;$cut=0;$q=New-Object Collections.Stack;$q.Push($x.FullName)
while($q.Count){
if($w.ElapsedMilliseconds -ge $end){$cut=1;break}
try{foreach($e in (New-Object IO.DirectoryInfo $q.Pop()).EnumerateFileSystemInfos()){
if($e.Attributes -band 1024){continue}
if($e -is [IO.DirectoryInfo]){$q.Push($e.FullName)}else{$n+=$e.Length}
if($w.ElapsedMilliseconds -ge $end){$cut=1;break}
}}catch{}
}
"VSDIR|$n|$cut|$($x.Name)"
}
}`;
}

/** `{ drive, free, total, dirs }` from the probe's stdout, or null when it carries no usable disk line. */
export function parseRemoteDiskProbe(out) {
  let disk = null;
  const dirs = [];
  for (const line of String(out ?? "").split(/\r?\n/)) {
    let m = /^VSDISK\|([A-Z]:)\|(\d+)\|(\d+)\s*$/.exec(line);
    if (m) disk = { drive: m[1], free: Number(m[2]), total: Number(m[3]) };
    else if ((m = /^VSDIR\|(\d+)\|([01])\|(.+?)\s*$/.exec(line)) && Number(m[1]) > 0) {
      dirs.push({ name: m[3], bytes: Number(m[1]), partial: m[2] === "1" });
    }
  }
  if (!(disk?.total > 0)) return null;
  return { ...disk, dirs: dirs.sort((a, b) => b.bytes - a.bytes).slice(0, TOP_DIRS) };
}

/** One `vs remote <host>` call in a child (off the server loop, own slot lock and signal handling). Any failure is null. */
export async function probeRemoteDisk(host, { want = true, exec = execOffLoop, env = process.env } = {}) {
  if (!host) return null;
  const r = await exec(process.execPath, [VS_CLI, "remote", host, "--ps", "--timeout", String(REMOTE_TIMEOUT_SEC), "--", remoteDiskScript({ want })], {
    env: { ...env }, timeoutMs: (REMOTE_TIMEOUT_SEC + 30) * 1000,
  });
  return r?.ok ? parseRemoteDiskProbe(r.out) : null; // exit 75 busy, 255 offline, 124 timeout
}

/**
 * 0.4.1-beta.1 H1: the remote hosts the disk alarm may probe, i.e. remote-hosts.json object entries with `"diskAlarm": true`
 * (sorted). No config, no flag or an unreadable config = [] (never a built-in default host).
 */
export function diskAlarmHosts({ env = process.env, configPath } = {}) {
  try {
    return Object.entries(loadHostMap({ env, configPath }))
      .filter(([, v]) => v?.diskAlarm === true)
      .map(([k]) => k)
      .sort();
  } catch (e) {
    console.warn(`[vibesquad] disk-alarm: remote host config unreadable, no remote probe: ${e?.message ?? e}`);
    return [];
  }
}

/** Live remote wiring for createDiskAlarm: hosts re-read from config each probe window, one `vs remote` probe per host. */
export function remoteProbeWiring({ env = process.env, configPath, exec = execOffLoop } = {}) {
  return {
    remoteHosts: () => diskAlarmHosts({ env, configPath }),
    remote: ({ host, want }) => probeRemoteDisk(host, { want, exec, env }),
  };
}

export function createDiskAlarm({
  targets,
  rootDir,
  env = process.env,
  projectWarnBytes = budgetBytes(env.VS_SCRATCH_PROJECT_WARN_GB, 20),
  unitWarnBytes = budgetBytes(env.VS_SCRATCH_UNIT_WARN_GB, 5),
  scanScratch = null, // same biggestDirs walk, with project metadata and all candidates
  stat = defaultStat,
  platform = process.platform,
  volumeKey = (p) => defaultVolumeKey(p, platform),
  now = () => Date.now(),
  log = (type, text, fields) => appendVsLogEntry({ teamId: OVERLORD_TEAM, laneId: OVERLORD_LANE, agent: "vibesquad-server", type, text, ...fields }),
  // Checked after every await so a stopped alarm never issues another stat/log: an in-flight tick must not
  // keep counting after stop() (test/disk-alarm.test.mjs:116 flaked on exactly that race).
  shouldRun = () => true,
  top = null, // () => Promise<{name, bytes, partial}[]>, the biggest managed dirs on this host
  remote = null, // ({ host, want }) => Promise<parseRemoteDiskProbe result | null>; `want` asks for the dir sizes
  remoteHosts = () => [], // () => host names to probe (diskAlarmHosts); empty = no remote probe at all
  openScratchCard = async () => false, // (project) => Promise<boolean>: an owner-open scratch-budget card for the project exists
  realertMs = SCRATCH_REALERT_MS,
  lookupTimeoutMs = SCRATCH_LOOKUP_TIMEOUT_MS,
} = {}) {
  const cardFiledAt = new Map(); // project -> ms of the last scratch-budget card this process filed
  const lookupFails = new Map(); // project -> consecutive open-card lookup failures
  const state = new Map(); // drive -> { loggedAt, loggedPct, alarmed }
  const scratchState = new Map(); // budget key -> { alarmed, loggedAt, loggedBytes }
  let probedAt = -Infinity;

  async function judgeScratch(dirs) {
    const projects = new Map();
    const units = [];
    for (const dir of dirs) {
      const total = projects.get(dir.project) ?? { name: `project=${dir.project}`, project: dir.project, bytes: 0, partial: false };
      total.bytes += dir.bytes;
      total.partial ||= dir.partial;
      projects.set(dir.project, total);
      if (dir.unit) units.push({ ...dir, name: `unit=${dir.project}/${dir.name}` });
    }
    const budgets = [...[...projects.values()].map((d) => ({ ...d, budget: projectWarnBytes })),
      ...units.map((d) => ({ ...d, budget: unitWarnBytes }))];
    const t0 = now();
    const over = [];
    for (const d of budgets) {
      const st = scratchState.get(d.name) ?? { alarmed: false, loggedAt: -Infinity, loggedBytes: 0 };
      scratchState.set(d.name, st);
      if (!d.unit) {
        const delta = Math.abs(d.bytes - st.loggedBytes);
        const moved = delta > st.loggedBytes * SCRATCH_LOG_DELTA_RATIO || delta >= SCRATCH_LOG_DELTA_BYTES;
        if (t0 - st.loggedAt >= DISK_LOG_EVERY_MS || moved) {
          await log("metric", `scratch-size ${d.name} bytes=${d.bytes}${d.partial ? " partial=true" : ""}`);
          if (!shouldRun()) return;
          st.loggedAt = t0;
          st.loggedBytes = d.bytes;
        }
      }
      if (!st.alarmed && d.bytes > d.budget) over.push(d);
      if (!d.partial && d.bytes < d.budget * SCRATCH_REARM_RATIO) st.alarmed = false;
    }
    if (!budgets.some((d) => d.partial)) {
      const present = new Set(budgets.map((d) => d.name));
      for (const key of scratchState.keys()) {
        if (!present.has(key)) scratchState.delete(key);
      }
    }
    const overByProject = new Map();
    for (const d of over) {
      if (!overByProject.has(d.project)) overByProject.set(d.project, []);
      overByProject.get(d.project).push(d);
    }
    for (const [project, exceeded] of overByProject) {
      // idea-2844: one card per project. An open card (or a refile inside the floor) is updated by a metric, not duplicated.
      let open = false;
      try {
        let timer;
        const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("open scratch card lookup timed out")), lookupTimeoutMs); });
        try {
          open = await Promise.race([openScratchCard(project), timeout]);
        } finally {
          clearTimeout(timer);
        }
        lookupFails.delete(project);
      } catch (e) {
        const n = (lookupFails.get(project) ?? 0) + 1;
        lookupFails.set(project, n);
        console.warn(`[vibesquad] disk-alarm: open scratch card lookup failed (${n}x): ${e?.message ?? e}`);
        // Fail closed for a few ticks (a duplicate card is the bug being fixed), but never stay silent for good:
        // after SCRATCH_LOOKUP_MAX_FAILS in a row the floor alone decides, and a duplicate beats no alarm.
        if (n < SCRATCH_LOOKUP_MAX_FAILS) continue;
        open = false;
      }
      if (!shouldRun()) return;
      const floored = t0 - (cardFiledAt.get(project) ?? -Infinity) < realertMs;
      if (open || floored) {
        const sizes = exceeded.map((d) => `${d.name} bytes=${d.bytes}`).join(" ");
        await log("metric", `scratch-budget card ${open ? "open" : "recent"}, updated: ${sizes}`);
        if (!shouldRun()) return;
        for (const d of exceeded) scratchState.get(d.name).alarmed = true;
        continue;
      }
      const fields = isSweepProject(project)
        ? { kind: "action", action: { verb: "sweep-apply", args: { project } } }
        : undefined;
      const hint = fields ? "" : ". Run vs scratch list to review; pin with .vs-keep.";
      // The fallback keeps a `project=` tag so the restart-safe matcher still finds a card whose list could not be formatted.
      const text = formatTop(`Scratch budget exceeded (${project}):`, exceeded, NEEDS_YOU_MAX - hint.length) ?? `Scratch budget exceeded (${project})`;
      await log("needs-you", text + hint, fields);
      if (!shouldRun()) return;
      cardFiledAt.set(project, t0);
      for (const d of exceeded) scratchState.get(d.name).alarmed = true;
    }
  }

  async function judge(key, drive, s, topDirs) {
    const pct = Math.round((s.free / s.total) * 100);
    const freeGb = (s.free / GB).toFixed(1);
    // NTFS, btrfs and friends report no inode table (files = 0): blocks only there.
    const ipct = s.inodes > 0 ? Math.round((s.inodesFree / s.inodes) * 100) : null;
    const t0 = now();
    const st = state.get(key) ?? { loggedAt: -Infinity, loggedPct: null, loggedIpct: null, alarmed: false };
    state.set(key, st);
    let logged = false, raised = false;
    const moved = Math.abs(pct - st.loggedPct) > DISK_LOG_DELTA_PTS || (ipct !== null && Math.abs(ipct - st.loggedIpct) > DISK_LOG_DELTA_PTS);
    if (t0 - st.loggedAt >= DISK_LOG_EVERY_MS || moved) {
      await log("metric", `disk-free drive=${drive} free=${freeGb} pct=${pct}${ipct === null ? "" : ` inodes=${ipct}`}`);
      if (!shouldRun()) return null;
      st.loggedAt = t0;
      st.loggedPct = pct;
      st.loggedIpct = ipct;
      logged = true;
    }
    const worst = Math.min(pct, ipct ?? 100); // blocks OR inodes: either one crossing opens (or holds) the episode
    if (!st.alarmed && worst < DISK_LOW_PCT) {
      const head = `Disk low on ${drive.replace(/:$/, "")}: ${freeGb} GB free (${pct}%)${ipct === null ? "" : `, ${ipct}% inodes`}.`;
      let dirs = [];
      try {
        dirs = (await topDirs?.()) ?? [];
      } catch (e) {
        console.warn(`[vibesquad] disk-alarm: top dirs failed: ${e?.message ?? e}`); // never blocks the alarm
      }
      if (!shouldRun()) return null;
      await log("needs-you", formatTop(`${head} Biggest:`, dirs) ?? `${head} Free space or move worktrees/artifacts before it hits zero.`);
      if (!shouldRun()) return null;
      st.alarmed = true; // only after the write succeeded: a failed log retries next tick
      raised = true;
    } else if (st.alarmed && worst > DISK_REARM_PCT) st.alarmed = false;
    return { drive, pct, ipct, logged, raised };
  }

  async function tick() {
    const results = [];
    const seen = new Set();
    let walked; // one walk per tick: every volume that crosses shares the same managed roots
    let scratchScan;
    const scratchOnce = () => (scratchScan ??= Promise.resolve().then(scanScratch));
    const topOnce = top && (() => (walked ??= (async () => {
      const worktrees = await top();
      if (!scanScratch || !shouldRun()) return worktrees;
      const scratch = await scratchOnce().catch(() => []);
      return [...worktrees, ...scratch.filter((d) => d.bytes > 0)].sort((a, b) => b.bytes - a.bytes).slice(0, TOP_DIRS);
    })()));
    for (const p of targets ?? defaultTargets(rootDir, { platform })) {
      if (!shouldRun()) return results;
      const drive = platform === "win32" ? driveOf(p) : await volumeKey(p);
      if (!shouldRun()) return results;
      if (seen.has(drive)) continue; // two paths on one drive: one reading
      seen.add(drive);
      let s;
      try {
        s = await stat(p);
      } catch (e) {
        console.warn(`[vibesquad] disk-alarm: stat ${drive} failed: ${e?.message ?? e}`);
        continue;
      }
      if (!shouldRun()) return results;
      if (!(s.total > 0)) continue;
      const r = await judge(drive, drive, s, topOnce);
      if (!r) return results;
      results.push(r);
    }
    if (scanScratch && shouldRun()) {
      const dirs = await scratchOnce().catch((e) => {
        console.warn(`[vibesquad] disk-alarm: scratch scan failed: ${e?.message ?? e}`);
        return null;
      });
      if (dirs && shouldRun()) await judgeScratch(dirs);
    }
    if (remote && shouldRun() && now() - probedAt >= REMOTE_PROBE_EVERY_MS) {
      probedAt = now();
      let hosts = [];
      try {
        hosts = (await remoteHosts()) ?? [];
      } catch (e) {
        console.warn(`[vibesquad] disk-alarm: remote hosts failed: ${e?.message ?? e}`);
      }
      for (const host of hosts) {
        if (!shouldRun()) return results;
        const key = `remote:${host}`; // never collides with a local drive/volume key
        let m = null;
        try {
          m = await remote({ host, want: !state.get(key)?.alarmed });
        } catch (e) {
          console.warn(`[vibesquad] disk-alarm: ${host} probe failed: ${e?.message ?? e}`);
        }
        if (m && shouldRun()) {
          const r = await judge(key, `${host} ${m.drive}`, m, async () => m.dirs);
          if (r) results.push(r);
        }
      }
    }
    return results;
  }
  return { tick };
}

/** Server wiring: one tick per 10 min (plus one at start). Returns { stop, tick }. */
/** idea-2844: is a scratch-budget needs-you for `project` still open on the Decision Desk (Overlord Squad log)? */
export function scratchCardMatches(item, project) {
  if (item?.action?.verb === "sweep-apply" || item?.action?.args) return item.action?.args?.project === project;
  const ask = String(item?.ask ?? item?.rawText ?? "");
  if (!ask.startsWith("Scratch budget exceeded")) return false;
  // New cards lead with an untruncated `(P)` tag (row names get cut to fit, so they cannot be trusted). Older cards: a `project=P` row or a `unit=P/<unit>` row.
  if (ask.startsWith(`Scratch budget exceeded (${project})`)) return true;
  return ask.split(/[\s,;:]+/).some((t) => t === `project=${project}` || t.startsWith(`unit=${project}/`));
}

export async function openScratchCardFromLog(project, { collect = collectOpenDecisions, homeDir } = {}) {
  const items = await collect({ teams: [{ id: OVERLORD_TEAM }], agents: [], maxItems: Infinity, ...(homeDir ? { homeDir } : {}) });
  return items.some((i) => scratchCardMatches(i, project));
}

export function startDiskAlarm({ tickMs = DISK_ALARM_TICK_MS, env = process.env, ...rest } = {}) {
  if (env.VS_DISK_ALARM === "0") return { stop() {}, tick: async () => [], disabled: true };
  let stopped = false;
  // Real-host walks and the ssh probe never run from a test process. The ssh probe only reaches hosts the user flagged
  // with "diskAlarm": true in remote-hosts.json (remoteProbeWiring); no flagged host = no spawn.
  const [worktrees, scratchRoot] = managedRoots(env);
  const live = underTestRunner() ? {} : {
    top: () => biggestDirs([worktrees], { capMs: TOP_CAP_MS / 2 }),
    scanScratch: () => biggestDirs([scratchRoot], { scratch: true, limit: Infinity, capMs: TOP_CAP_MS / 2 }),
    ...remoteProbeWiring({ env }),
  };
  const alarm = createDiskAlarm({ env, ...(underTestRunner() ? {} : { openScratchCard: openScratchCardFromLog }), ...live, ...rest, shouldRun: () => !stopped });
  let running = false;
  const run = () => {
    if (stopped || running) return;
    running = true;
    alarm.tick().catch((e) => console.warn(`[vibesquad] disk-alarm: ${e?.message ?? e}`)).finally(() => { running = false; });
  };
  const t = setInterval(run, tickMs);
  t.unref?.();
  run();
  return {
    stop: () => {
      stopped = true; // an in-flight tick checks this after each await and stops before its next stat
      clearInterval(t);
    },
    tick: alarm.tick,
  };
}
