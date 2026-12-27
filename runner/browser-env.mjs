import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Linux browser names, looked up on PATH and in the standard install dirs (forge audit R8).
const LINUX_BROWSER_NAMES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"];
const LINUX_BROWSER_DIRS = ["/usr/bin", "/snap/bin", "/usr/local/bin", "/opt/google/chrome", "/opt/microsoft/msedge"];

export const BROWSER_SHIM_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "browser-shim");
export const BROWSER_SHIM_MARKER = "# vibesquad-browser-shim";
export const SNAP_RUN_PREFIX = "vs-pw-";
export const SNAP_CDP_PREFIX = "vs-c-";
export const SNAP_OWNER_PID_FILE = ".vs-owner-pid";
export const SNAP_RUN_MAX_AGE_MS = 3 * 3_600_000;

const browserShimExecOk = new Set();
const BROWSER_SHIM_COMMANDS = ["chromium-browser", "chromium"];

function ensureShimExecutable(file) {
  if (browserShimExecOk.has(file)) return;
  try { fs.accessSync(file, fs.constants.X_OK); browserShimExecOk.add(file); return; } catch {}
  try { fs.chmodSync(file, 0o755); browserShimExecOk.add(file); } catch {}
}

/** True when `p` resolves to an existing executable regular file (never a directory, FIFO, socket, or non-exec file). */
export function isExecutableFile(p, platform = process.platform) {
  if (!p) return false;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (platform !== "win32") fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function browserCandidates({ platform = process.platform, env = process.env, preferName = "" } = {}) {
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
  const baseNames = platform === "darwin" ? ["Google Chrome", "chromium", "microsoft-edge"] : LINUX_BROWSER_NAMES;
  const preferred = [];
  if (preferName && !preferName.includes("/") && !preferName.includes("\\")) {
    for (const d of dirs) preferred.push(`${d}/${preferName}`);
  }
  const rest = [];
  const restNames = preferName ? baseNames.filter((n) => n !== preferName) : baseNames;
  for (const d of dirs) for (const n of restNames) rest.push(`${d}/${n}`);
  if (platform === "darwin") rest.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");

  // When invoked via a standard shim alias (chromium vs chromium-browser), prefer a real executable matching the
  // invoked basename over an override that points to the alternate alias (e.g. agentEnv's default), while still
  // honoring an explicit user-pinned custom browser path outside the standard alias pair.
  const overrideBase = override ? path.basename(override) : "";
  const deferOverride = Boolean(
    override &&
    preferred.length > 0 &&
    BROWSER_SHIM_COMMANDS.includes(preferName) &&
    BROWSER_SHIM_COMMANDS.includes(overrideBase) &&
    overrideBase !== preferName,
  );
  return (deferOverride ? [...preferred, override, ...rest] : [override, ...preferred, ...rest]).filter(Boolean);
}

/** First existing browser executable. Windows candidates are unchanged; off win32 the Linux list is tried instead. */
export function findBrowser({ platform = process.platform, env = process.env, exists } = {}) {
  const has = exists ?? ((p) => isExecutableFile(p, platform));
  return browserCandidates({ platform, env }).find(has) ?? null;
}

/** Non-blocking header read: O_NONBLOCK + regular-file check ensures a FIFO on PATH can never block the runner. */
function readFileHead(p, n = 4096) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(p, flags);
  try {
    if (!fs.fstatSync(fd).isFile()) return "";
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got).toString("latin1");
  } finally { fs.closeSync(fd); }
}

export function isBrowserShim(exe, { readHead = readFileHead } = {}) {
  if (!exe) return false;
  try { return readHead(exe, 512).includes(BROWSER_SHIM_MARKER); } catch { return false; }
}

export function isBrowserShimDir(dir) {
  if (!dir || path.basename(path.resolve(dir)) !== "browser-shim") return false;
  return isBrowserShim(path.join(dir, "chromium-browser"));
}

/**
 * Strip any inherited browser-shim dir from PATH, and on Linux workers prepend `shimDir` so worker Chromium invocations
 * use the snap-safe shim. Off Linux (macOS, Windows) or for non-workers (leads/Buddies), Chromium is never shadowed.
 */
export function applyBrowserShim(env, { worker = false, platform = process.platform, shimDir = BROWSER_SHIM_DIR } = {}) {
  if (platform === "win32" || !env) return env;
  const resolvedShim = path.resolve(shimDir);
  const rest = String(env.PATH ?? "").split(":").filter((d) => d && path.resolve(d) !== resolvedShim && !isBrowserShimDir(d));
  if (worker && platform === "linux") {
    for (const cmd of BROWSER_SHIM_COMMANDS) ensureShimExecutable(path.join(shimDir, cmd));
    env.PATH = [shimDir, ...rest].join(":");
  } else if (env.PATH !== undefined) {
    env.PATH = rest.join(":");
  }
  return env;
}

/** First existing non-shim browser executable (used by the worker browser shim and workerBrowserEnv to avoid recursion). */
export function findRealBrowser({ platform = process.platform, env = process.env, preferName = "", exists, readHead = readFileHead } = {}) {
  const has = exists ?? ((p) => isExecutableFile(p, platform));
  return browserCandidates({ platform, env, preferName }).find((p) => has(p) && !isBrowserShim(p, { readHead })) ?? null;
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

function isPathInside(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * Validate that `dir` is a snap-visible real directory strictly inside `home` (not a symlink resolving
 * outside `home`, not a hidden path under `home`, and not a non-directory). Returns the validated real
 * path (or `absDir` when a custom virtual `exists` mock is used on a non-existent path), or `null`.
 */
export function validateSnapDirInsideHome(dir, { home = os.homedir(), platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform !== "linux" || !dir || !home) return null;
  const absDir = path.resolve(dir);
  const absHome = path.resolve(home);
  if (!isPathInside(absDir, absHome)) return null;
  if (isSnapHiddenPath(absDir, { home: absHome, platform })) return null;
  if (!exists(absDir)) return null;
  let lst;
  try {
    lst = fs.lstatSync(absDir);
  } catch (err) {
    if (err?.code === "ENOENT" && exists !== fs.existsSync) return absDir;
    return null;
  }
  try {
    const st = lst.isSymbolicLink() ? fs.statSync(absDir) : lst;
    if (!st.isDirectory()) return null;
    const realDir = fs.realpathSync(absDir);
    const realHome = fs.realpathSync(absHome);
    if (!isPathInside(realDir, realHome)) return null;
    if (isSnapHiddenPath(realDir, { home: realHome, platform })) return null;
    return realDir;
  } catch {
    return null;
  }
}

/** Existing snap common directory within the unix socket path length budget, or null. */
export function snapCommonDir({ home = os.homedir(), platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform !== "linux" || !home) return null;
  const common = path.join(home, "snap", "chromium", "common");
  if (common.length > SNAP_COMMON_MAX_LEN) return null;
  return validateSnapDirInsideHome(common, { home, platform, exists });
}

/** True on Linux when `targetPath` lives under a hidden directory inside `home` (e.g. ~/.vibesquad, ~/.cache), which snap AppArmor blocks. */
export function isSnapHiddenPath(targetPath, { home = os.homedir(), cwd = process.cwd(), platform = process.platform } = {}) {
  if (platform !== "linux" || !targetPath) return false;
  const abs = path.resolve(cwd, targetPath);
  const rel = path.relative(home, abs);
  const underHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  return underHome && rel.split(path.sep).some((seg) => seg.startsWith("."));
}

function tryRealpath(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

/**
 * Inspect `tmpdir` on Linux beyond lexical path checks:
 * - Reject non-directories, broken symlinks, and symlink loops (`invalid: true`).
 * - Resolve symlinks (including symlinked ancestors) to check whether the real destination
 *   lives under a snap-hidden directory in `home` or under `/tmp`.
 */
function inspectSnapTmpdir(tmpdir, { home, platform }) {
  const absTmp = path.resolve(tmpdir);
  let invalid = false;
  let realTmp = null;
  try {
    const lst = fs.lstatSync(absTmp);
    if (lst.isSymbolicLink()) {
      try {
        const st = fs.statSync(absTmp);
        if (!st.isDirectory()) invalid = true;
        else realTmp = fs.realpathSync(absTmp);
      } catch {
        invalid = true;
      }
    } else if (!lst.isDirectory()) {
      invalid = true;
    } else {
      realTmp = tryRealpath(absTmp);
    }
  } catch (err) {
    if (err?.code === "ENOTDIR" || err?.code === "ELOOP") {
      invalid = true;
    } else if (err?.code === "ENOENT") {
      let cur = absTmp;
      const tail = [];
      let followed = 0;
      while (followed < 16) {
        try {
          const st = fs.statSync(cur);
          if (!st.isDirectory()) {
            invalid = true;
            break;
          }
          const realCur = fs.realpathSync(cur);
          realTmp = tail.length ? path.join(realCur, ...tail.reverse()) : realCur;
          break;
        } catch (ancErr) {
          if (ancErr?.code === "ENOTDIR" || ancErr?.code === "ELOOP") {
            invalid = true;
            break;
          }
          if (ancErr?.code !== "ENOENT") break;
        }
        try {
          if (fs.lstatSync(cur).isSymbolicLink()) {
            const linkTarget = fs.readlinkSync(cur);
            cur = path.resolve(path.dirname(cur), linkTarget);
            followed++;
            continue;
          }
        } catch {}
        const parent = path.dirname(cur);
        if (parent === cur) break;
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
  }
  if (invalid) return { hidden: true, privateTmp: false };
  if (!realTmp) return { hidden: false, privateTmp: false };
  const realHome = tryRealpath(home) ?? home;
  const rel = path.relative(realHome, realTmp);
  const underRealHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  const hidden = isSnapHiddenPath(realTmp, { home: realHome, platform });
  const privateTmp = !underRealHome && !path.relative("/tmp", realTmp).startsWith("..");
  return { hidden, privateTmp };
}

/**
 * Where a snap browser's temp files must go, or null to leave TMPDIR alone. Playwright makes its temp profile and artifacts
 * dirs under os.tmpdir() at launch. Two tmpdirs break that for a snap: a hidden dir under $HOME (the forge service's
 * ~/.cache/vibesquad-tmp), where the profile (SingletonLock) cannot be created, and /tmp, where the browser writes into the
 * snap's private /tmp, so the host dir stays empty and the real profile is never removed. Both move to ~/snap/chromium/common;
 * without that dir (or with a too-long path) a hidden tmpdir falls back to /tmp and a /tmp one stays.
 */
export function snapSafeTmpdir({ exe, tmpdir = os.tmpdir(), home = os.homedir(), platform = process.platform, snap, readHead, exists = fs.existsSync, snapCommon } = {}) {
  if (platform !== "linux") return null; // never touch the browser file off Linux
  if (!(snap ?? isSnapBrowser(exe, readHead ? { readHead } : undefined))) return null;
  const rel = path.relative(home, tmpdir);
  const underHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  const lexicalHidden = isSnapHiddenPath(tmpdir, { home, platform });
  const lexicalPrivateTmp = !underHome && !path.relative("/tmp", tmpdir).startsWith("..");
  const inspected = lexicalHidden || lexicalPrivateTmp
    ? { hidden: lexicalHidden, privateTmp: lexicalPrivateTmp }
    : inspectSnapTmpdir(tmpdir, { home, platform });
  const hidden = lexicalHidden || inspected.hidden;
  const privateTmp = lexicalPrivateTmp || inspected.privateTmp;
  if (!hidden && !privateTmp) return null; // a visible dir: snap and host agree on it
  const rawCommon = snapCommon === undefined ? snapCommonDir({ home, platform, exists }) : snapCommon;
  const common = rawCommon ? validateSnapDirInsideHome(rawCommon, { home, platform, exists }) : null;
  if (common) return common;
  return hidden ? "/tmp" : null;
}

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

/** True when `dir` carries a regular non-symlink `.vs-owner-pid` marker whose process is still alive. */
export function isStageDirOwnerAlive(dir, { pidAlive = defaultPidAlive } = {}) {
  const pidFile = path.join(dir, SNAP_OWNER_PID_FILE);
  let fd = null;
  try {
    const lst = fs.lstatSync(pidFile);
    if (!lst.isFile()) return false;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(pidFile, flags);
    if (!fs.fstatSync(fd).isFile()) return false;
    const buf = Buffer.allocUnsafe(32);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return false;
    const raw = buf.subarray(0, n).toString("utf8").trim();
    if (!/^\d+$/.test(raw)) return false;
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 && pidAlive(pid);
  } catch {
    return false;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * Sweep stale `vs-pw-*` stage dirs under `base` (skipping any whose owner PID is still alive, and never touching
 * CDP `vs-c-*` dirs) and create a fresh one owned by `ownerPid` for this run.
 */
export function createSnapStageDir(
  base,
  { now = Date.now(), maxAgeMs = SNAP_RUN_MAX_AGE_MS, ownerPid = process.pid, pidAlive = defaultPidAlive, home, platform = process.platform } = {},
) {
  let safeBase = base;
  if (home !== undefined) {
    safeBase = validateSnapDirInsideHome(base, { home, platform });
    if (!safeBase) {
      throw new Error(`[browser-env] Refusing to sweep or create snap stage dir outside home: ${base}`);
    }
  } else {
    let lst;
    try { lst = fs.lstatSync(base); } catch {
      throw new Error(`[browser-env] Refusing to sweep or create snap stage dir in invalid base: ${base}`);
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`[browser-env] Refusing to sweep or create snap stage dir in symlink/non-directory: ${base}`);
    }
    safeBase = fs.realpathSync(base);
  }
  const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch {} };
  try {
    for (const e of fs.readdirSync(safeBase, { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith(SNAP_RUN_PREFIX)) continue;
      const p = path.join(safeBase, e.name);
      try { if (now - fs.statSync(p).mtimeMs <= maxAgeMs) continue; } catch { continue; }
      if (isStageDirOwnerAlive(p, { pidAlive })) continue;
      rm(p);
    }
  } catch {}
  const dir = fs.mkdtempSync(path.join(safeBase, SNAP_RUN_PREFIX));
  if (Number.isInteger(ownerPid) && ownerPid > 0) {
    try { fs.writeFileSync(path.join(dir, SNAP_OWNER_PID_FILE), `${ownerPid}\n`, { mode: 0o600 }); } catch {}
  }
  return dir;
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
export function workerBrowserEnv(env = {}, { home = env.HOME || os.homedir(), platform = process.platform, shimDir = BROWSER_SHIM_DIR, exists, readHead = readFileHead } = {}) {
  const out = {};
  const hasFile = exists ?? fs.existsSync;
  const hasExec = exists ?? ((p) => isExecutableFile(p, platform));
  if (!env.PLAYWRIGHT_DIR && home) {
    const durable = path.join(home, ".vibesquad", "tools", "playwright", "node_modules");
    if (hasFile(path.join(durable, "playwright-core", "package.json"))) out.PLAYWRIGHT_DIR = durable;
  }
  if (!env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    const real = findRealBrowser({ platform, env, exists, readHead });
    if (real) {
      const shim = platform === "linux" && shimDir ? path.join(shimDir, "chromium-browser") : null;
      out.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = shim && isSnapBrowser(real, { readHead }) && hasExec(shim) ? shim : real;
    }
  }
  return out;
}
