import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Linux browser names, looked up on PATH and in the standard install dirs (forge audit R8).
const LINUX_BROWSER_NAMES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"];
const LINUX_BROWSER_DIRS = ["/usr/bin", "/snap/bin", "/usr/local/bin", "/opt/google/chrome", "/opt/microsoft/msedge"];

export const BROWSER_SHIM_MARKER = "# vibesquad-browser-shim";
export const SNAP_RUN_PREFIX = "vs-pw-";
export const SNAP_RUN_MAX_AGE_MS = 3 * 3_600_000;

function browserCandidates({ platform = process.platform, env = process.env } = {}) {
  const override = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (platform === "win32") {
    const l = env.LOCALAPPDATA;
    return [
      override,
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
      l && `${l}/Microsoft/Edge/Application/msedge.exe`,
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      l && `${l}/Google/Chrome/Application/chrome.exe`,
    ].filter(Boolean);
  }
  const pathDirs = (env.PATH || "").split(":").filter(Boolean);
  const dirs = [...pathDirs, ...LINUX_BROWSER_DIRS.filter((d) => !pathDirs.includes(d))];
  const names = platform === "darwin" ? ["Google Chrome", "chromium", "microsoft-edge"] : LINUX_BROWSER_NAMES;
  const found = [];
  for (const d of dirs) for (const n of names) found.push(`${d}/${n}`);
  if (platform === "darwin") found.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
  return [override, ...found].filter(Boolean);
}

/** First existing browser executable. Windows candidates are unchanged; off win32 the Linux list is tried instead. */
export function findBrowser({ platform = process.platform, env = process.env, exists } = {}) {
  const has = exists ?? ((p) => { try { return fs.existsSync(p); } catch { return false; } });
  return browserCandidates({ platform, env }).find(has) ?? null;
}

/** True when `exe` is a snap Chromium: it lives under /snap, or it is the /usr/bin wrapper script that execs /snap/bin/chromium. */
function readFileHead(p, n = 4096) {
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got).toString("latin1");
  } finally { fs.closeSync(fd); }
}

export function isBrowserShim(exe, { readHead = readFileHead } = {}) {
  if (!exe) return false;
  try { return readHead(exe, 512).includes(BROWSER_SHIM_MARKER); } catch { return false; }
}

/** First existing non-shim browser executable (used by the worker browser shim and workerBrowserEnv to avoid recursion). */
export function findRealBrowser({ platform = process.platform, env = process.env, exists, readHead = readFileHead } = {}) {
  const has = exists ?? ((p) => { try { return fs.existsSync(p); } catch { return false; } });
  return browserCandidates({ platform, env }).find((p) => has(p) && !isBrowserShim(p, { readHead })) ?? null;
}

export function isSnapBrowser(exe, { readHead = readFileHead } = {}) {
  if (!exe) return false;
  if (exe.startsWith("/snap/")) return true;
  try { return readHead(exe).includes("/snap/bin/"); } catch { return false; }
}

// Snap Chromium sees its own private /tmp and cannot write under a hidden $HOME dir. ~/snap/chromium/common is the one place it and
// the host see identically, so Playwright can delete what the browser wrote there (idea-1834/1840).
// Chromium binds a unix socket under TMPDIR (107 bytes max): <common>/vs-pw-XXXXXX/org.chromium.Chromium.XXXXXX/SingletonSocket.
const SNAP_COMMON_MAX_LEN = 107 - 13 - 45;

/** True on Linux when `targetPath` lives under a hidden directory inside `home` (e.g. ~/.vibesquad, ~/.cache), which snap AppArmor blocks. */
export function isSnapHiddenPath(targetPath, { home = os.homedir(), cwd = process.cwd(), platform = process.platform } = {}) {
  if (platform !== "linux" || !targetPath) return false;
  const abs = path.resolve(cwd, targetPath);
  const rel = path.relative(home, abs);
  const underHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  return underHome && rel.split(path.sep).some((seg) => seg.startsWith("."));
}

/**
 * Where a snap browser's temp files must go, or null to leave TMPDIR alone. Playwright makes its temp profile and artifacts
 * dirs under os.tmpdir() at launch. Two tmpdirs break that for a snap: a hidden dir under $HOME (the forge service's
 * ~/.cache/vibesquad-tmp), where the profile (SingletonLock) cannot be created, and /tmp, where the browser writes into the
 * snap's private /tmp, so the host dir stays empty and the real profile is never removed. Both move to ~/snap/chromium/common;
 * without that dir (or with a too-long path) a hidden tmpdir falls back to /tmp and a /tmp one stays.
 */
export function snapSafeTmpdir({ exe, tmpdir = os.tmpdir(), home = os.homedir(), platform = process.platform, snap, readHead, exists = fs.existsSync } = {}) {
  if (platform !== "linux") return null; // never touch the browser file off Linux
  if (!(snap ?? isSnapBrowser(exe, readHead ? { readHead } : undefined))) return null;
  const rel = path.relative(home, tmpdir);
  const underHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  const hidden = isSnapHiddenPath(tmpdir, { home, platform });
  const privateTmp = !underHome && !path.relative("/tmp", tmpdir).startsWith("..");
  if (!hidden && !privateTmp) return null; // a visible dir: snap and host agree on it
  const common = path.join(home, "snap", "chromium", "common");
  if (common.length <= SNAP_COMMON_MAX_LEN && exists(common)) return common;
  return hidden ? "/tmp" : null;
}

/**
 * Sweep stale `vs-pw-*` stage dirs under `base` and create a fresh one for this run.
 */
export function createSnapStageDir(base, { now = Date.now(), maxAgeMs = SNAP_RUN_MAX_AGE_MS } = {}) {
  const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch {} };
  try {
    for (const e of fs.readdirSync(base, { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith(SNAP_RUN_PREFIX)) continue;
      const p = path.join(base, e.name);
      try { if (now - fs.statSync(p).mtimeMs > maxAgeMs) rm(p); } catch {}
    }
  } catch {}
  return fs.mkdtempSync(path.join(base, SNAP_RUN_PREFIX));
}

/**
 * Rewrite snap-blocked Chromium CLI paths (under hidden $HOME dirs like ~/.vibesquad or ~/.cache) into `stageDir` so snap
 * Chromium can write them and the caller can copy output files back to `dest`. Pure function; no-op off Linux.
 */
export function stageSnapArgs(argv, { stageDir, home = os.homedir(), cwd = process.cwd(), platform = process.platform } = {}) {
  if (platform !== "linux" || !stageDir) return { args: [...argv], outputs: [], rewritten: false };
  const args = [];
  const outputs = [];
  let rewritten = false;
  let endOfOpts = false;
  const stageOutput = (flag, rawDest, defaultName, ext) => {
    const dest = path.resolve(cwd, rawDest || defaultName);
    if (!isSnapHiddenPath(dest, { home, cwd, platform })) return null;
    const staged = path.join(stageDir, `${ext === ".pdf" ? "print" : "shot"}-${outputs.length}${ext}`);
    outputs.push({ staged, dest, flag });
    rewritten = true;
    return `${flag}=${staged}`;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (endOfOpts) { args.push(a); continue; }
    if (a === "--") { endOfOpts = true; args.push(a); continue; }
    if (a === "--screenshot" || a.startsWith("--screenshot=")) {
      const val = a === "--screenshot" ? "" : a.slice("--screenshot=".length);
      args.push(stageOutput("--screenshot", val, "screenshot.png", ".png") ?? a);
    } else if (a === "--print-to-pdf" || a.startsWith("--print-to-pdf=")) {
      const val = a === "--print-to-pdf" ? "" : a.slice("--print-to-pdf=".length);
      args.push(stageOutput("--print-to-pdf", val, "output.pdf", ".pdf") ?? a);
    } else if (a.startsWith("--user-data-dir=")) {
      const dir = a.slice("--user-data-dir=".length);
      if (isSnapHiddenPath(dir, { home, cwd, platform })) {
        args.push(`--user-data-dir=${path.join(stageDir, "profile")}`);
        rewritten = true;
      } else args.push(a);
    } else if (a === "--user-data-dir" && i + 1 < argv.length) {
      const dir = String(argv[++i]);
      if (isSnapHiddenPath(dir, { home, cwd, platform })) {
        args.push("--user-data-dir", path.join(stageDir, "profile"));
        rewritten = true;
      } else args.push(a, dir);
    } else {
      args.push(a);
    }
  }
  return { args, outputs, rewritten };
}

/**
 * Env defaults for workers so Playwright scripts resolve the durable playwright-core install and the host/snap-safe browser
 * instead of falling back to Playwright's broken cached Chromium (idea-3031). Never overwrites caller-supplied values.
 */
export function workerBrowserEnv(env = {}, { home = env.HOME || os.homedir(), platform = process.platform, shimDir, exists = fs.existsSync, readHead = readFileHead } = {}) {
  const out = {};
  if (!env.PLAYWRIGHT_DIR && home) {
    const durable = path.join(home, ".vibesquad", "tools", "playwright", "node_modules");
    if (exists(path.join(durable, "playwright-core", "package.json"))) out.PLAYWRIGHT_DIR = durable;
  }
  if (!env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    const real = findRealBrowser({ platform, env, exists, readHead });
    if (real) {
      const shim = platform === "linux" && shimDir ? path.join(shimDir, "chromium-browser") : null;
      out.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = shim && isSnapBrowser(real, { readHead }) && exists(shim) ? shim : real;
    }
  }
  return out;
}
