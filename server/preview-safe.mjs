// TS2/TS7 shared safety helpers for branch previews: ref validation, a scrubbed child env, and a process-group runner.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { delimiter, dirname } from "node:path";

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

/**
 * Child env for branch code (build, repro): PATH = node's dir + system dirs, HOME/TMPDIR = a throwaway dir (created here),
 * nothing inherited (no VIBESQUAD_*, no API tokens, no NODE_OPTIONS).
 */
export function scrubbedEnv(tmpDir) {
  mkdirSync(tmpDir, { recursive: true });
  const sys = process.platform === "win32" ? [] : ["/usr/bin", "/bin"];
  return { PATH: [dirname(process.execPath), ...sys].join(delimiter), HOME: tmpDir, USERPROFILE: tmpDir, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir, CI: "1" };
}

/** Run argv (no shell) in its own process group; on timeout (and after exit) the WHOLE group is killed, grandchildren included. */
export function runGrouped(argv, { cwd, env, timeoutMs, captureOutput = false, maxOutputBytes = 64 * 1024 }) {
  return new Promise((ok) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      stdio: captureOutput ? ["ignore", "pipe", "pipe"] : "ignore",
      shell: false,
      detached: process.platform !== "win32",
    });
    let timedOut = false, done = false;
    const outChunks = [], errChunks = [];
    let outBytes = 0, errBytes = 0;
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
    const killGroup = () => { try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    const finish = (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killGroup();
      if (captureOutput) {
        ok({ code, signal, timedOut, stdout: Buffer.concat(outChunks).toString("utf8"), stderr: Buffer.concat(errChunks).toString("utf8") });
      } else {
        ok({ code, signal, timedOut });
      }
    };
    child.once("error", () => finish(null, null));
    child.once("exit", (code, signal) => finish(code, signal));
  });
}
