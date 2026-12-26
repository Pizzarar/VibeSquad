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

/** Read process state, group id, and boot-relative start time from Linux /proc/<pid>/stat. */
function readProcStat(pid) {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 1) return null;
  let raw;
  try { raw = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { return null; }
  const close = raw.lastIndexOf(")");
  if (close === -1) return null;
  const fields = raw.slice(close + 2).trim().split(/\s+/);
  // Fields after "<pid> (<comm>) ": 0=state, 1=ppid, 2=pgrp, ..., 19=starttime
  if (fields.length < 20) return null;
  const state = fields[0];
  const pgrp = Number(fields[2]);
  const starttime = fields[19];
  if (!Number.isInteger(pgrp) || !starttime) return null;
  return { state, pgrp, starttime };
}

/** Snapshot live members of `pgid` with their start times (call only while leader identity is verified). */
function snapshotGroupMembers(pgid) {
  const members = new Map();
  if (process.platform !== "linux" || !Number.isInteger(pgid) || pgid <= 1) return members;
  let entries;
  try { entries = readdirSync("/proc"); } catch { return members; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const st = readProcStat(pid);
    if (st && st.pgrp === pgid && st.state !== "Z") members.set(pid, st.starttime);
  }
  return members;
}

/**
 * Run argv (no shell) in its own process group. Kills the group only while the leader is still alive and verified to be
 * ours (never after `exit` has reaped the leader pid, preventing hits on a reused pid); any group members snapshotted
 * while the leader was verified are followed/signalled only by matching /proc/<pid>/stat start time.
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
    let timedOut = false, done = false, leaderExited = false;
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
    const killKnownMembers = () => {
      for (const [pid, starttime] of recordedMembers) {
        if (pid === child.pid) continue;
        const st = readProcStat(pid);
        if (st && st.starttime === starttime && st.state !== "Z") {
          try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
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
      if (!isLeaderOurs()) {
        killKnownMembers();
        return;
      }
      for (const [pid, st] of snapshotGroupMembers(child.pid)) {
        recordedMembers.set(pid, st);
      }
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    };
    const waitGroupDead = async () => {
      if (isWin || !child.pid) return true;
      const deadline = Date.now() + 500;
      while (Date.now() < deadline) {
        if (isLeaderOurs()) {
          for (const [pid, st] of snapshotGroupMembers(child.pid)) {
            recordedMembers.set(pid, st);
          }
          killGroupIfOurs();
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }
        killKnownMembers();
        if (!anyKnownMemberAlive()) return true;
        await new Promise((r) => setTimeout(r, 15));
      }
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
