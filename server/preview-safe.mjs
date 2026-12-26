// TS2/TS7 shared safety helpers for branch previews: ref validation, a scrubbed child env, and a process-group runner.
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";

const REF_OK = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;

export class PreviewError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Refuse anything that could be a flag, a traversal, or a non-ref spelling before git sees it. */
export function checkRef(ref) {
  if (typeof ref !== "string" || !REF_OK.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) {
    throw new PreviewError("BAD_REF", `invalid ref: ${JSON.stringify(ref)}`);
  }
  return ref;
}

function assertNotSymlinkDir(target) {
  let cur = resolve(String(target ?? ""));
  while (true) {
    let st = null;
    try { st = lstatSync(cur); } catch (e) { if (e?.code !== "ENOENT") throw e; }
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PreviewError("UNSAFE_SCRATCH", `env dir must not be a symlink or non-directory: ${cur}`);
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * Child env for branch code (build, repro): PATH = node's dir + system dirs, HOME/TMPDIR = a throwaway dir (created here),
 * nothing inherited (no VIBESQUAD_*, no API tokens, no NODE_OPTIONS).
 */
export function scrubbedEnv(tmpDir) {
  assertNotSymlinkDir(tmpDir);
  mkdirSync(tmpDir, { recursive: true });
  assertNotSymlinkDir(tmpDir);
  const sys = process.platform === "win32" ? [] : ["/usr/bin", "/bin"];
  return { PATH: [dirname(process.execPath), ...sys].join(delimiter), HOME: tmpDir, USERPROFILE: tmpDir, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir, CI: "1" };
}

/** Read process state, parent pid, group id, and boot-relative start time from Linux /proc/<pid>/stat. */
export function readProcStat(pid) {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 1) return null;
  let raw;
  try { raw = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { return null; }
  const close = raw.lastIndexOf(")");
  if (close === -1) return null;
  const fields = raw.slice(close + 2).trim().split(/\s+/);
  // Fields after "<pid> (<comm>) ": 0=state, 1=ppid, 2=pgrp, ..., 19=starttime
  if (fields.length < 20) return null;
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgrp = Number(fields[2]);
  const starttime = fields[19];
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !/^\d+$/.test(starttime)) return null;
  return { state, ppid, pgrp, starttime };
}

/**
 * Snapshot live members of `pgid` with their start times.
 * If a process with `pid === pgid` exists with a different start time than `leaderStartTime`, the leader PID was reused:
 * report `leaderReused: true` with an empty member map so unrelated processes are never touched.
 */
function snapshotGroupMembers(pgid, leaderStartTime = null) {
  const members = new Map();
  if (process.platform !== "linux" || !Number.isInteger(pgid) || pgid <= 1) return { members, leaderReused: false };
  let entries;
  try { entries = readdirSync("/proc"); } catch { return { members, leaderReused: false }; }
  const leaderStartBig = leaderStartTime && /^\d+$/.test(leaderStartTime) ? BigInt(leaderStartTime) : null;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const st = readProcStat(pid);
    if (!st) continue;
    if (pid === pgid && leaderStartTime && st.starttime !== leaderStartTime) {
      return { members: new Map(), leaderReused: true };
    }
    if (st.pgrp === pgid && st.state !== "Z") {
      if (leaderStartBig !== null && BigInt(st.starttime) < leaderStartBig) continue;
      members.set(pid, st.starttime);
    }
  }
  return { members, leaderReused: false };
}

/**
 * Run argv (no shell) in its own process group. While the leader is alive and verified ours, kills `-pgid`.
 * After the leader exits, never calls `kill(-pgid)` blindly; instead scans Linux `/proc` for remaining live members
 * with `pgrp === pgid` (aborting if the leader PID was reused) plus any previously snapshotted members matching their
 * recorded start time, and signals those verified PIDs individually (SIGTERM then SIGKILL) until none remain.
 */
export function runGrouped(argv, { cwd, env, timeoutMs, captureOutput = false, maxOutputBytes = 64 * 1024 }) {
  return new Promise((ok) => {
    const isWin = process.platform === "win32";
    const isLinux = process.platform === "linux";
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      stdio: captureOutput ? ["ignore", "pipe", "pipe"] : "ignore",
      shell: false,
      detached: !isWin,
    });
    const leaderStartTime = !isWin && isLinux && child.pid ? (readProcStat(child.pid)?.starttime ?? null) : null;
    const recordedMembers = new Map();
    let timedOut = false, done = false, leaderExited = false, leaderReused = false;
    const outChunks = [], errChunks = [];
    let outBytes = 0, errBytes = 0;
    const closed = captureOutput
      ? new Promise((resolveClosed) => { child.once("close", resolveClosed); })
      : Promise.resolve();
    if (captureOutput) {
      child.stdout?.on("data", (chunk) => {
        if (outBytes >= maxOutputBytes) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const take = buf.subarray(0, maxOutputBytes - outBytes);
        outChunks.push(take);
        outBytes += take.length;
      });
      child.stderr?.on("data", (chunk) => {
        if (errBytes >= maxOutputBytes) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const take = buf.subarray(0, maxOutputBytes - errBytes);
        errChunks.push(take);
        errBytes += take.length;
      });
    }
    const isLeaderOurs = () => {
      if (!child.pid || leaderExited) return false;
      if (isWin || !isLinux) return true;
      if (!leaderStartTime) return false;
      const st = readProcStat(child.pid);
      return Boolean(st && st.pgrp === child.pid && st.starttime === leaderStartTime);
    };
    const recordGroupMembers = () => {
      if (isWin || !isLinux || !child.pid || leaderReused) return;
      const snap = snapshotGroupMembers(child.pid, leaderStartTime);
      if (snap.leaderReused) {
        leaderReused = true;
        return;
      }
      for (const [pid, st] of snap.members) {
        if (pid !== child.pid) recordedMembers.set(pid, st);
      }
    };
    const signalKnownMembers = (sig) => {
      for (const [pid, starttime] of recordedMembers) {
        if (pid === child.pid) continue;
        const st = readProcStat(pid);
        if (st && st.starttime === starttime && st.state !== "Z") {
          try { process.kill(pid, sig); } catch { /* already gone */ }
        }
      }
    };
    const anyKnownMemberAlive = () => {
      for (const [pid, starttime] of recordedMembers) {
        if (pid === child.pid) continue;
        const st = readProcStat(pid);
        if (st && st.starttime === starttime && st.state !== "Z") return true;
      }
      return false;
    };
    const killGroupIfOurs = () => {
      if (!child.pid) return;
      if (isWin) {
        if (!leaderExited) {
          try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ }
        }
        return;
      }
      recordGroupMembers();
      if (!isLeaderOurs()) {
        signalKnownMembers("SIGKILL");
        return;
      }
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    };
    const waitGroupDead = async () => {
      if (isWin || !isLinux || !child.pid) return true;
      const deadline = Date.now() + 500;
      let termSentAt = 0;
      recordGroupMembers();
      while (Date.now() < deadline) {
        if (isLeaderOurs()) {
          killGroupIfOurs();
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }
        recordGroupMembers();
        if (!anyKnownMemberAlive()) return true;
        if (termSentAt === 0) {
          signalKnownMembers("SIGTERM");
          termSentAt = Date.now();
        } else if (Date.now() - termSentAt >= 60) {
          signalKnownMembers("SIGKILL");
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      recordGroupMembers();
      return !isLeaderOurs() && !anyKnownMemberAlive();
    };
    const timer = setTimeout(() => { timedOut = true; killGroupIfOurs(); }, timeoutMs);
    const finish = async (code, signal) => {
      if (done) return;
      done = true;
      leaderExited = true;
      clearTimeout(timer);
      const groupDead = await waitGroupDead();
      const finalCode = !groupDead && (code === 0 || code === null) ? 1 : code;
      const extra = groupDead ? {} : { groupStillAlive: true };
      if (captureOutput) {
        await Promise.race([closed, new Promise((r) => setTimeout(r, 100))]);
        child.stdout?.destroy();
        child.stderr?.destroy();
        ok({ code: finalCode, signal, timedOut, ...extra, stdout: Buffer.concat(outChunks).toString("utf8"), stderr: Buffer.concat(errChunks).toString("utf8") });
      } else {
        ok({ code: finalCode, signal, timedOut, ...extra });
      }
    };
    child.once("error", () => { void finish(null, null); });
    child.once("exit", (code, signal) => { void finish(code, signal); });
  });
}
