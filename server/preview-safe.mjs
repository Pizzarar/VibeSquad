// TS2/TS7 shared safety helpers for branch previews: ref validation, a scrubbed child env, and a process-group runner.
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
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

/** Run argv (no shell) in its own process group; on timeout (and after exit) the WHOLE group is killed, grandchildren included. */
export function runGrouped(argv, { cwd, env, timeoutMs, captureOutput = false, maxOutputBytes = 64 * 1024 }) {
  return new Promise((ok) => {
    const isWin = process.platform === "win32";
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      stdio: captureOutput ? ["ignore", "pipe", "pipe"] : "ignore",
      shell: false,
      detached: !isWin,
    });
    let timedOut = false, done = false;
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
    const killGroup = () => {
      if (!child.pid) return;
      try { process.kill(isWin ? child.pid : -child.pid, "SIGKILL"); } catch { /* already gone */ }
    };
    const waitGroupDead = async () => {
      if (isWin || !child.pid) return true;
      const deadline = Date.now() + 500;
      while (Date.now() < deadline) {
        try {
          process.kill(-child.pid, 0);
        } catch (err) {
          if (err?.code === "ESRCH") return true;
          return false;
        }
        killGroup();
        await new Promise((r) => setTimeout(r, 15));
      }
      try {
        process.kill(-child.pid, 0);
        return false;
      } catch (err) {
        return err?.code === "ESRCH";
      }
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    const finish = async (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killGroup();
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
