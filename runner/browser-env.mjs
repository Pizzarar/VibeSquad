import crypto from "node:crypto";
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

/** True when `p` is a symlink (or symlink chain) resolving to `/usr/bin/snap` or `/snap/...`. */
export function isSymlinkToSnap(p) {
  if (!p) return false;
  let cur = p;
  for (let depth = 0; depth < 16; depth++) {
    let lst;
    try { lst = fs.lstatSync(cur); } catch { break; }
    if (!lst.isSymbolicLink()) break;
    let link;
    try { link = fs.readlinkSync(cur); } catch { break; }
    const next = path.resolve(path.dirname(cur), link);
    if (next === "/usr/bin/snap" || next.startsWith("/snap/")) return true;
    cur = next;
  }
  try {
    const real = fs.realpathSync(p);
    return real === "/usr/bin/snap" || real.startsWith("/snap/");
  } catch {
    return false;
  }
}

function normalizeShellHeader(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n")
    .replace(/\\\r?\n/g, "")
    .replace(/[ \t]+/g, " ");
}

const SNAP_NAME_PATTERN = "[a-z0-9][a-z0-9-]*(?:_[a-z0-9]+)?";
export const SNAP_NAME_RE = new RegExp(`^${SNAP_NAME_PATTERN}$`);
const SNAP_NAME_ALIASES = { "chromium-browser": "chromium" };

/** True when `name` is a safe Snap app/instance name (no slashes, traversal, whitespace, or uppercase). */
export function isValidSnapName(name) {
  return typeof name === "string" && SNAP_NAME_RE.test(name);
}

const SNAP_CMD_RE = "(?:\"(?:\\/usr\\/bin\\/)?snap\"|'(?:\\/usr\\/bin\\/)?snap'|(?:\\/usr\\/bin\\/)?snap)";
const SNAP_RUN_WORD_RE = "(?:\"run\"|'run'|run)";
const SNAP_RUN_PREFIX_RE = new RegExp(`(?:^|[\\s;&|\`(])${SNAP_CMD_RE}\\s+${SNAP_RUN_WORD_RE}(?=[\\s;&|\`)]|$)`);
const SNAP_RUN_NAME_RE = new RegExp(
  `(?:^|[\\s;&|\`(])${SNAP_CMD_RE}\\s+${SNAP_RUN_WORD_RE}\\s+(?:--[a-z0-9-]+(?:=\\S+)?\\s+)*(?:"(${SNAP_NAME_PATTERN})(?:\\.[a-z0-9-]+)?"|'(${SNAP_NAME_PATTERN})(?:\\.[a-z0-9-]+)?'|(${SNAP_NAME_PATTERN})(?:\\.[a-z0-9-]+)?)(?=[\\s;&|\`)]|$)`,
);
const SNAP_PATH_NAME_RE = new RegExp(`^\\/snap\\/(?:bin\\/)?(${SNAP_NAME_PATTERN})(?:\\.[a-z0-9-]+)?(?:\\/|$)`);
const SNAP_BIN_HEAD_RE = new RegExp(`\\/snap\\/bin\\/(${SNAP_NAME_PATTERN})(?:\\.[a-z0-9-]+)?`);

export function isSnapBrowser(exe, { readHead = readFileHead } = {}) {
  if (!exe) return false;
  if (exe.startsWith("/snap/")) return true;
  if (isSymlinkToSnap(exe)) return true;
  try {
    const head = normalizeShellHeader(readHead(exe));
    if (head.includes("/snap/bin/")) return true;
    if (head.includes("/usr/bin/snap")) return true;
    if (SNAP_RUN_PREFIX_RE.test(head)) return true;
    return false;
  } catch { return false; }
}

function normalizeSnapName(raw) {
  if (!raw) return null;
  const name = SNAP_NAME_ALIASES[raw] ?? raw;
  return isValidSnapName(name) ? name : null;
}

/**
 * Extract the snap app name from a snap browser binary, symlink, or wrapper script header.
 * Returns null if the snap name cannot be determined safely so callers fail closed instead of
 * executing a wrapper directly outside Snap confinement.
 */
export function resolveSnapNameFromBinary(exe, { readHead = readFileHead } = {}) {
  if (!exe) return null;
  let realResolved = exe;
  try { realResolved = fs.realpathSync(exe); } catch {}
  for (const candidate of [realResolved, exe]) {
    const match = String(candidate).match(SNAP_PATH_NAME_RE);
    if (match && match[1] !== "bin") {
      const normalized = normalizeSnapName(match[1]);
      if (normalized) return normalized;
    }
  }
  let head = "";
  try { head = normalizeShellHeader(readHead(exe)); } catch {}
  if (head) {
    const binMatch = head.match(SNAP_BIN_HEAD_RE);
    if (binMatch) {
      const normalized = normalizeSnapName(binMatch[1]);
      if (normalized) return normalized;
    }
    const runMatch = head.match(SNAP_RUN_NAME_RE);
    const runName = runMatch ? (runMatch[1] || runMatch[2] || runMatch[3]) : null;
    if (runName) {
      const normalized = normalizeSnapName(runName);
      if (normalized) return normalized;
    }
  }
  const base = path.basename(exe);
  const hasSnapRun = SNAP_RUN_PREFIX_RE.test(head);
  if (
    realResolved === "/usr/bin/snap" ||
    head.includes("/snap/chromium/") ||
    head.includes("/snap/bin/chromium") ||
    (!hasSnapRun && (base === "chromium" || base === "chromium-browser"))
  ) {
    return "chromium";
  }
  return null;
}

/**
 * Resolve the installed snap app name for `exe`, applying alias normalization and the direct
 * `/snap/bin/<alias>` fallback to `"chromium"` when that alias has no `/snap/<alias>/current`
 * install and `/snap/chromium/current/bin/chromium.launcher` exists.
 * Returns `null` when `exists` is provided and no matching launcher is installed (so wrapper scripts
 * naming an uninstalled snap app fail closed).
 */
export function resolveInstalledSnapName(exe, { readHead = readFileHead, exists } = {}) {
  const rawName = resolveSnapNameFromBinary(exe, { readHead });
  if (!rawName) return null;
  const aliased = SNAP_NAME_ALIASES[rawName];
  if (!exists) return aliased ?? rawName;
  if (exists(`/snap/${rawName}/current/bin/chromium.launcher`)) return rawName;
  if (aliased && exists(`/snap/${aliased}/current/bin/chromium.launcher`)) return aliased;
  // Only fall back to the default "chromium" snap for direct /snap/bin/<alias> paths (Solid540 H1);
  // if a wrapper script explicitly names an uninstalled snap app, fail closed (null).
  const isDirectSnapBinAlias = /^\/snap\/bin\//.test(exe);
  if (isDirectSnapBinAlias && rawName !== "chromium" && !exists(`/snap/${rawName}/current`) && exists("/snap/chromium/current/bin/chromium.launcher")) {
    return "chromium";
  }
  return null;
}

/**
 * Resolve the verified snap launcher binary and snap app name for a snap browser executable.
 * Never returns a wrapper script for direct execution outside Snap confinement.
 * When `env.VS_TEST_SNAP_BIN` is set (for unit tests), verifies it is an executable regular file
 * (not a browser shim) and skips the host `/snap/<name>/current/bin/chromium.launcher` check.
 */
export function resolveSnapLaunch(
  exe,
  { env = process.env, platform = process.platform, readHead = readFileHead, exists = fs.existsSync, isExec } = {},
) {
  if (platform !== "linux" || !exe) return null;
  const checkExec = isExec ?? ((p) => isExecutableFile(p, platform));
  const testSnapBin = env?.VS_TEST_SNAP_BIN || "";
  const snapBin = testSnapBin || "/usr/bin/snap";
  if (!checkExec(snapBin) || isBrowserShim(snapBin, { readHead })) return null;
  const snapName = resolveInstalledSnapName(exe, {
    readHead,
    exists: testSnapBin ? undefined : exists,
  });
  if (!snapName) return null;
  return { snapBin, snapName };
}

/** True when `args` explicitly specifies `--user-data-dir` (before any `--` end-of-options marker). */
export function hasExplicitUserDataDirArg(args) {
  if (!Array.isArray(args)) return false;
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === "--") break;
    if (a === "--user-data-dir" || a.startsWith("--user-data-dir=")) return true;
  }
  return false;
}

export const BOUND_DIR_SUFFIX_BYTES = 3;
export const BOUND_DIR_SUFFIX_LEN = BOUND_DIR_SUFFIX_BYTES * 2;
const CHROMIUM_SOCKET_TAIL = "/org.chromium.Chromium.XXXXXX/SingletonSocket";
// Snap Chromium sees its own private /tmp and cannot write under a hidden $HOME dir. ~/snap/chromium/common is the one place it and
// the host see identically, so Playwright can delete what the browser wrote there (idea-1834/1840).
// Chromium binds a unix socket under TMPDIR (107 bytes max): <common>/<SNAP_RUN_PREFIX><6-hex>/org.chromium.Chromium.XXXXXX/SingletonSocket.
export const SNAP_COMMON_MAX_LEN = 107 - (1 + SNAP_RUN_PREFIX.length + BOUND_DIR_SUFFIX_LEN) - CHROMIUM_SOCKET_TAIL.length;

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

/** Existing snap common directory (`~/snap/<snapName>/common`) within the unix socket path length budget, or null. */
export function snapCommonDir({ home = os.homedir(), platform = process.platform, exists = fs.existsSync, snapName = "chromium" } = {}) {
  if (platform !== "linux" || !home) return null;
  if (!isValidSnapName(snapName)) return null;
  const common = path.join(home, "snap", snapName, "common");
  // Never resolve through a symlinked segment (even one landing inside home): staging must not follow it.
  for (const dir of [path.join(home, "snap"), path.join(home, "snap", snapName), common]) {
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) return null;
    } catch {
      if (exists === fs.existsSync) return null;
    }
  }
  const resolved = validateSnapDirInsideHome(common, { home, platform, exists });
  if (!resolved) return null;
  if (Buffer.byteLength(resolved, "utf8") > SNAP_COMMON_MAX_LEN) return null;
  return resolved;
}

/**
 * Ensure `~/snap/<snapName>/common` exists as a validated, non-symlink real directory strictly
 * inside `home` and within `SNAP_COMMON_MAX_LEN`. Walks `snap`, `<snapName>`, and `common` one
 * segment at a time (bound via open directory FDs on Linux) and refuses any symlink (even one
 * resolving inside `home`), non-directory, hidden segment, invalid/traversal `snapName`, or
 * canonical path exceeding `SNAP_COMMON_MAX_LEN`.
 */
export function ensureSnapCommonDir({ home = os.homedir(), platform = process.platform, snapName = "chromium" } = {}) {
  if (platform !== "linux" || !home) return null;
  if (!isValidSnapName(snapName)) return null;
  const absHome = path.resolve(home);
  let realHome;
  try {
    realHome = fs.realpathSync(absHome);
    const hst = fs.lstatSync(realHome);
    if (hst.isSymbolicLink() || !hst.isDirectory()) return null;
  } catch {
    return null;
  }
  const expectedCommon = path.join(realHome, "snap", snapName, "common");
  if (isSnapHiddenPath(expectedCommon, { home: realHome, platform })) return null;
  if (Buffer.byteLength(expectedCommon, "utf8") > SNAP_COMMON_MAX_LEN) return null;

  const segments = ["snap", snapName, "common"];
  const useProcFd = platform === "linux" && process.platform === "linux";
  const dirFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  let parentFd = null;
  let cur = realHome;
  try {
    if (useProcFd) {
      parentFd = fs.openSync(realHome, dirFlags);
    }
    for (const seg of segments) {
      const nextPath = path.join(cur, seg);
      const stepPath = useProcFd ? `/proc/self/fd/${parentFd}/${seg}` : nextPath;
      let lst;
      try {
        lst = fs.lstatSync(stepPath);
      } catch (err) {
        if (err?.code !== "ENOENT") return null;
        try {
          fs.mkdirSync(stepPath, 0o700);
        } catch (mkErr) {
          if (mkErr?.code !== "EEXIST") return null;
        }
        try {
          lst = fs.lstatSync(stepPath);
        } catch {
          return null;
        }
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
      if (useProcFd) {
        const nextFd = fs.openSync(stepPath, dirFlags);
        const nextFst = fs.fstatSync(nextFd);
        if (!nextFst.isDirectory() || nextFst.dev !== lst.dev || nextFst.ino !== lst.ino) {
          try { fs.closeSync(nextFd); } catch {}
          return null;
        }
        try { fs.closeSync(parentFd); } catch {}
        parentFd = nextFd;
      }
      cur = nextPath;
    }
  } catch {
    return null;
  } finally {
    if (parentFd !== null) { try { fs.closeSync(parentFd); } catch {} }
  }
  const resolved = validateSnapDirInsideHome(cur, { home: realHome, platform });
  if (!resolved || resolved !== expectedCommon) return null;
  if (Buffer.byteLength(resolved, "utf8") > SNAP_COMMON_MAX_LEN) return null;
  return resolved;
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

function isDirOrInside(p, root) {
  if (!p) return false;
  const rel = path.relative(root, path.resolve(p));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function isTmpOrInsideTmp(p) {
  return isDirOrInside(p, "/tmp");
}

function isVarTmpOrInsideVarTmp(p) {
  return isDirOrInside(p, "/var/tmp");
}

/** True when `dir` is lexically inside a snap `common` dir for a snap other than `snapName`. */
function isLexicalOtherSnapCommon(dir, home, snapName) {
  if (!dir || !home) return false;
  const rel = path.relative(home, dir);
  const underHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  if (!underHome) return false;
  const parts = rel.split(path.sep);
  return parts[0] === "snap" && parts.length >= 3 && parts[2] === "common" && parts[1] !== snapName;
}

/**
 * Inspect `tmpdir` on Linux beyond lexical path checks:
 * - Reject non-directories, broken symlinks, and symlink loops (`invalid: true`).
 * - When `requireExisting` is true, also reject nonexistent (`ENOENT`) paths.
 * - Resolve symlinks (including symlinked ancestors) to check whether the real destination
 *   lives under a snap-hidden directory in `home`, under `/tmp`, under `/var/tmp`
 *   (Chromium's AppArmor profile only permits reads and `etilqs_*` writes under `/var/tmp`),
 *   or (when `snapName` is provided) inside another snap's `~/snap/<other>/common` directory.
 */
function inspectSnapTmpdir(tmpdir, { home, platform, requireExisting = false, snapName }) {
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
      if (requireExisting) {
        invalid = true;
      } else {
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
    } else if (requireExisting) {
      invalid = true;
    }
  }
  if (invalid) return { hidden: true, privateTmp: false, varTmp: false, otherSnapCommon: false };
  if (!realTmp) return { hidden: requireExisting, privateTmp: false, varTmp: false, otherSnapCommon: false };
  const realHome = tryRealpath(home) ?? home;
  const rel = path.relative(realHome, realTmp);
  const underRealHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  const hidden = isSnapHiddenPath(realTmp, { home: realHome, platform });
  const privateTmp = !underRealHome && isTmpOrInsideTmp(realTmp);
  const varTmp = !underRealHome && isVarTmpOrInsideVarTmp(realTmp);
  const otherSnapCommon = snapName !== undefined
    ? isLexicalOtherSnapCommon(realTmp, realHome, snapName)
    : false;
  return { hidden, privateTmp, varTmp, otherSnapCommon };
}

/**
 * True when `tmpdir` is lexically or canonically (via symlinks or symlinked ancestors)
 * inside another snap's `~/snap/<other>/common` directory. Always false off Linux.
 */
export function isOtherSnapCommonTmpdir(tmpdir, { home = os.homedir(), platform = process.platform, snapName = "chromium" } = {}) {
  if (platform !== "linux" || !tmpdir || !home) return false;
  if (isLexicalOtherSnapCommon(tmpdir, home, snapName)) return true;
  return inspectSnapTmpdir(tmpdir, { home, platform, snapName }).otherSnapCommon;
}

/**
 * True when `tmpdir` is an existing snap-visible directory (neither under a hidden `$HOME` path nor under `/tmp` or `/var/tmp`,
 * nor nonexistent, nor a symlink/non-directory resolving there). Always true off Linux.
 */
export function isSnapVisibleTmpdir(tmpdir, { home = os.homedir(), platform = process.platform } = {}) {
  if (platform !== "linux") return true;
  if (!tmpdir) return false;
  const rel = path.relative(home, tmpdir);
  const underHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  const lexicalHidden = isSnapHiddenPath(tmpdir, { home, platform });
  const lexicalPrivateTmp = !underHome && isTmpOrInsideTmp(tmpdir);
  const lexicalVarTmp = !underHome && isVarTmpOrInsideVarTmp(tmpdir);
  if (lexicalHidden || lexicalPrivateTmp || lexicalVarTmp) return false;
  const inspected = inspectSnapTmpdir(tmpdir, { home, platform, requireExisting: true });
  return !inspected.hidden && !inspected.privateTmp && !inspected.varTmp;
}

/**
 * True when an explicit `--user-data-dir` (or Playwright `launchPersistentContext` userDataDir)
 * must be rewritten into a snap-visible staging/isolation directory on Linux snap launches.
 * Shared across CDP, CLI, and Playwright paths so hidden `$HOME`, `/tmp`, `/var/tmp`, symlinks
 * resolving there, and non-directory/invisible existing paths are handled identically.
 */
export function needsSnapUserDataDirRewrite(
  rawDir,
  { home = os.homedir(), cwd = process.cwd(), platform = process.platform } = {},
) {
  if (platform !== "linux" || !rawDir) return false;
  const absDir = path.resolve(cwd, rawDir);
  if (isSnapHiddenPath(absDir, { home, cwd, platform })) return true;
  const relHome = path.relative(home, absDir);
  const underHome = !(relHome === ".." || relHome.startsWith(".." + path.sep) || path.isAbsolute(relHome));
  if (!underHome && (isTmpOrInsideTmp(absDir) || isVarTmpOrInsideVarTmp(absDir))) return true;
  const inspected = inspectSnapTmpdir(absDir, { home, platform, requireExisting: false });
  if (inspected.hidden || inspected.privateTmp || inspected.varTmp) return true;
  if (fs.existsSync(absDir) && !isSnapVisibleTmpdir(absDir, { home, platform })) return true;
  try {
    if (fs.lstatSync(absDir).isSymbolicLink()) return true;
  } catch {}
  return false;
}

/**
 * Where a snap browser's temp files must go, or null to leave TMPDIR alone. Playwright makes its temp profile and artifacts
 * dirs under os.tmpdir() at launch. Three tmpdirs break that for a snap: a hidden dir under $HOME (the forge service's
 * ~/.cache/vibesquad-tmp), where the profile (SingletonLock) cannot be created; /var/tmp, where Chromium's AppArmor profile
 * only allows reads and `etilqs_*` writes; and /tmp, where the browser writes into the snap's private /tmp, so the host dir
 * stays empty and the real profile is never removed. All three move to ~/snap/chromium/common; without that dir (or with a
 * too-long path) a hidden or /var/tmp tmpdir falls back to /tmp and a /tmp one stays.
 */
export function snapSafeTmpdir({ exe, tmpdir = os.tmpdir(), home = os.homedir(), platform = process.platform, snap, readHead, exists = fs.existsSync, snapCommon, snapName } = {}) {
  if (platform !== "linux") return null; // never touch the browser file off Linux
  if (!(snap ?? isSnapBrowser(exe, readHead ? { readHead } : undefined))) return null;
  const rel = path.relative(home, tmpdir);
  const underHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  const lexicalHidden = isSnapHiddenPath(tmpdir, { home, platform });
  const lexicalPrivateTmp = !underHome && isTmpOrInsideTmp(tmpdir);
  const lexicalVarTmp = !underHome && isVarTmpOrInsideVarTmp(tmpdir);
  const resolvedSnapName = snapName !== undefined
    ? snapName
    : (exe ? resolveSnapNameFromBinary(exe, readHead ? { readHead } : undefined) : "chromium");
  // TMPDIR left inside a different snap's common dir (e.g. ~/snap/chromium/common while launching chromium_alt),
  // either lexically or via a symlink / symlinked ancestor.
  const lexicalOtherSnapCommon = isLexicalOtherSnapCommon(tmpdir, home, resolvedSnapName);
  const inspected = lexicalHidden || lexicalPrivateTmp || lexicalVarTmp
    ? { hidden: lexicalHidden, privateTmp: lexicalPrivateTmp, varTmp: lexicalVarTmp, otherSnapCommon: false }
    : inspectSnapTmpdir(tmpdir, { home, platform, snapName: resolvedSnapName });
  const hidden = lexicalHidden || inspected.hidden;
  const privateTmp = lexicalPrivateTmp || inspected.privateTmp;
  const varTmp = lexicalVarTmp || inspected.varTmp;
  const otherSnapCommon = lexicalOtherSnapCommon || inspected.otherSnapCommon;
  if (!hidden && !privateTmp && !varTmp && !otherSnapCommon) return null; // a visible dir: snap and host agree on it
  const rawCommon = snapCommon === undefined
    ? (resolvedSnapName ? snapCommonDir({ home, platform, exists, snapName: resolvedSnapName }) : null)
    : snapCommon;
  const common = rawCommon ? validateSnapDirInsideHome(rawCommon, { home, platform, exists }) : null;
  if (common) return common;
  return hidden || varTmp || otherSnapCommon ? "/tmp" : null;
}

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

/**
 * Read and validate a stage directory's `.vs-owner-pid` marker. Returns the positive integer PID only when
 * `.vs-owner-pid` is a non-symlink regular file with `nlink === 1`, owned by the current UID (when available),
 * size in `(0, 32]`, and strictly decimal digits parsing to a positive integer. Otherwise returns `null`.
 */
export function readStageDirOwnerPid(dir) {
  const pidFile = path.join(dir, SNAP_OWNER_PID_FILE);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  let fd = null;
  try {
    const lst = fs.lstatSync(pidFile);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1) return null;
    if (currentUid !== null && lst.uid !== currentUid) return null;
    if (lst.size <= 0 || lst.size > 32) return null;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(pidFile, flags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.nlink !== 1) return null;
    if (currentUid !== null && fst.uid !== currentUid) return null;
    if (fst.size <= 0 || fst.size > 32) return null;
    const buf = Buffer.allocUnsafe(32);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n <= 0) return null;
    const raw = buf.subarray(0, n).toString("utf8").trim();
    if (!/^\d+$/.test(raw)) return null;
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/** True when `dir` carries a valid regular non-symlink `.vs-owner-pid` marker whose process is still alive. */
export function isStageDirOwnerAlive(dir, { pidAlive = defaultPidAlive } = {}) {
  const pid = readStageDirOwnerPid(dir);
  return pid !== null && pidAlive(pid);
}

function openAndFstatDir(realPath, platform = process.platform) {
  if (platform === "win32") return null;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  let fd = null;
  try {
    fd = fs.openSync(realPath, flags);
    const fst = fs.fstatSync(fd);
    return fst.isDirectory() ? fst : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * Capture a directory's validated real path and filesystem identity `(dev, ino)` so subsequent sweeps
 * and exit cleanups can verify the directory (and its validated home anchor) were not concurrently swapped.
 */
export function captureDirIdentity(dir, { home, platform = process.platform } = {}) {
  if (!dir) return null;
  try {
    const rawLst = fs.lstatSync(dir);
    if (rawLst.isSymbolicLink() || !rawLst.isDirectory()) return null;
  } catch {
    return null;
  }
  let safeReal = null;
  let homeReal = null;
  let homeDev = null;
  let homeIno = null;
  if (home !== undefined) {
    safeReal = validateSnapDirInsideHome(dir, { home, platform });
    if (!safeReal) return null;
    try {
      homeReal = fs.realpathSync(path.resolve(home));
      const hst = fs.lstatSync(homeReal);
      if (hst.isSymbolicLink() || !hst.isDirectory()) return null;
      homeDev = hst.dev;
      homeIno = hst.ino;
    } catch {
      return null;
    }
  } else {
    try {
      const lst = fs.lstatSync(dir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
      safeReal = fs.realpathSync(dir);
    } catch {
      return null;
    }
  }
  try {
    const lst = fs.lstatSync(safeReal);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    if (fs.realpathSync(safeReal) !== safeReal) return null;
    if (platform !== "win32") {
      const fst = openAndFstatDir(safeReal, platform);
      if (!fst || fst.dev !== lst.dev || fst.ino !== lst.ino) return null;
    }
    return { realPath: safeReal, dev: lst.dev, ino: lst.ino, homeReal, homeDev, homeIno };
  } catch {
    return null;
  }
}

/**
 * Re-verify that a previously captured directory identity still resolves to the exact same real directory
 * `(realPath, dev, ino)` (non-symlink, unchanged parent chain, and still inside its validated `home`).
 */
export function verifyDirIdentity(identity, { home, platform = process.platform } = {}) {
  if (!identity?.realPath) return false;
  try {
    const lst = fs.lstatSync(identity.realPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
    if (lst.dev !== identity.dev || lst.ino !== identity.ino) return false;
    if (fs.realpathSync(identity.realPath) !== identity.realPath) return false;
    if (identity.homeReal || home !== undefined) {
      const expectedHomeReal = identity.homeReal ?? fs.realpathSync(path.resolve(home));
      const curHomeReal = home !== undefined ? fs.realpathSync(path.resolve(home)) : expectedHomeReal;
      if (curHomeReal !== expectedHomeReal) return false;
      if (identity.homeDev != null && identity.homeIno != null) {
        const hst = fs.lstatSync(curHomeReal);
        if (hst.isSymbolicLink() || !hst.isDirectory() || hst.dev !== identity.homeDev || hst.ino !== identity.homeIno) {
          return false;
        }
      }
      if (!isPathInside(identity.realPath, curHomeReal)) return false;
      if (isSnapHiddenPath(identity.realPath, { home: curHomeReal, platform })) return false;
    }
    if (platform !== "win32") {
      const fst = openAndFstatDir(identity.realPath, platform);
      if (!fst || fst.dev !== identity.dev || fst.ino !== identity.ino) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isSafeDirEntryName(name, platform = process.platform) {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) return false;
  if (platform !== "linux" && name.includes("\\")) return false;
  return true;
}

function emptyOpenDirLinux(dirFd, dirFlags) {
  const dirProc = `/proc/self/fd/${dirFd}`;
  const entries = fs.readdirSync(dirProc, { withFileTypes: true });
  for (const entry of entries) {
    if (!isSafeDirEntryName(entry.name, "linux")) {
      continue;
    }
    const childPath = `${dirProc}/${entry.name}`;
    let lst;
    try {
      lst = fs.lstatSync(childPath);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      const childFd = fs.openSync(childPath, dirFlags);
      try {
        const childFst = fs.fstatSync(childFd);
        if (!childFst.isDirectory() || childFst.dev !== lst.dev || childFst.ino !== lst.ino) {
          throw new Error("[browser-env] directory identity changed during bound cleanup");
        }
        if ((childFst.mode & 0o700) !== 0o700) {
          try { fs.fchmodSync(childFd, 0o700); } catch {}
        }
        emptyOpenDirLinux(childFd, dirFlags);
        // POSIX rmdir(2) only removes an empty directory; holding childFd open across
        // the lstat verification and parent-FD-bound rmdirSync prevents inode reuse
        // and ancestor-swap redirection between check and removal.
        const finalChildLst = fs.lstatSync(childPath);
        if (finalChildLst.isSymbolicLink() || !finalChildLst.isDirectory() || finalChildLst.dev !== childFst.dev || finalChildLst.ino !== childFst.ino) {
          throw new Error("[browser-env] directory identity changed before rmdir");
        }
        fs.rmdirSync(childPath);
      } finally {
        try { fs.closeSync(childFd); } catch {}
      }
    } else {
      fs.unlinkSync(childPath);
    }
  }
}

function removeOpenBoundDirLinux(parentFd, targetFd, entryName, targetStat, parentIdentity, { home, platform }) {
  const dirFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  if (!isSafeDirEntryName(entryName, platform)) {
    return false;
  }
  const parentFst = fs.fstatSync(parentFd);
  if (!parentFst.isDirectory()) return false;
  if (parentIdentity) {
    if (parentFst.dev !== parentIdentity.dev || parentFst.ino !== parentIdentity.ino) return false;
    if (!verifyDirIdentity(parentIdentity, { home, platform })) return false;
  }

  const targetViaParent = `/proc/self/fd/${parentFd}/${entryName}`;
  const preLst = fs.lstatSync(targetViaParent);
  if (preLst.isSymbolicLink() || !preLst.isDirectory() || preLst.dev !== targetStat.dev || preLst.ino !== targetStat.ino) {
    return false;
  }

  if ((targetStat.mode & 0o700) !== 0o700) {
    try { fs.fchmodSync(targetFd, 0o700); } catch {}
  }
  emptyOpenDirLinux(targetFd, dirFlags);

  // POSIX rmdir(2) only removes an empty directory; holding parentFd and targetFd open
  // across the lstat verification and parent-FD-bound rmdirSync prevents both inode reuse
  // and concurrent ancestor swaps from redirecting removal.
  const finalParentFst = fs.fstatSync(parentFd);
  if (!finalParentFst.isDirectory() || finalParentFst.dev !== parentFst.dev || finalParentFst.ino !== parentFst.ino) {
    return false;
  }
  const finalLst = fs.lstatSync(targetViaParent);
  if (finalLst.isSymbolicLink() || !finalLst.isDirectory() || finalLst.dev !== targetStat.dev || finalLst.ino !== targetStat.ino) {
    return false;
  }
  fs.rmdirSync(targetViaParent);
  return true;
}

function removeBoundDirLinux(targetIdentity, parentIdentity, { home, platform }) {
  const dirFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const parentPath = parentIdentity ? parentIdentity.realPath : path.dirname(targetIdentity.realPath);
  const baseName = path.basename(targetIdentity.realPath);
  if (!isSafeDirEntryName(baseName, platform)) return false;

  let parentFd = null;
  let targetFd = null;
  try {
    parentFd = fs.openSync(parentPath, dirFlags);
    const parentFst = fs.fstatSync(parentFd);
    if (!parentFst.isDirectory()) return false;
    if (parentIdentity && (parentFst.dev !== parentIdentity.dev || parentFst.ino !== parentIdentity.ino)) {
      return false;
    }

    const targetViaParent = `/proc/self/fd/${parentFd}/${baseName}`;
    targetFd = fs.openSync(targetViaParent, dirFlags);
    const targetFst = fs.fstatSync(targetFd);
    if (!targetFst.isDirectory() || targetFst.dev !== targetIdentity.dev || targetFst.ino !== targetIdentity.ino) {
      return false;
    }

    if (parentIdentity && !verifyDirIdentity(parentIdentity, { home, platform })) return false;
    if (!verifyDirIdentity(targetIdentity, { home, platform })) return false;

    return removeOpenBoundDirLinux(parentFd, targetFd, baseName, targetFst, parentIdentity, { home, platform });
  } catch {
    return false;
  } finally {
    if (targetFd !== null) { try { fs.closeSync(targetFd); } catch {} }
    if (parentFd !== null) { try { fs.closeSync(parentFd); } catch {} }
  }
}

/**
 * Remove a directory bound to `(targetIdentity, parentIdentity)`. Refuses deletion and returns `false`
 * if either the parent base directory or the target directory changed identity or resolved outside `home`.
 * On Linux, keeps the verified parent and target directory file descriptors open throughout recursive deletion
 * so concurrent ancestor swaps cannot redirect deletion.
 */
export function removeBoundDir(targetIdentity, parentIdentity = null, { home, platform = process.platform } = {}) {
  if (!targetIdentity?.realPath) return false;
  if (parentIdentity) {
    if (!verifyDirIdentity(parentIdentity, { home, platform })) return false;
    if (path.dirname(targetIdentity.realPath) !== parentIdentity.realPath) return false;
  }
  if (!verifyDirIdentity(targetIdentity, { home, platform })) return false;
  if (platform === "linux" && process.platform === "linux") {
    return removeBoundDirLinux(targetIdentity, parentIdentity, { home, platform });
  }
  try {
    fs.rmSync(targetIdentity.realPath, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Sweep stale stage directories matching `prefix` (default `vs-pw-`, never touching CDP `vs-c-*` dirs unless
 * explicitly requested) under a validated `baseIdentity`. REQUIRES a valid `.vs-owner-pid` marker (regular file,
 * `nlink === 1`, owned by current UID, positive integer PID) whose process is no longer alive; directories with
 * missing, unreadable, non-regular, or unparseable markers are skipped and never deleted. On Linux, opens
 * `baseIdentity` and each entry directly via `/proc/self/fd/${baseFd}/${name}` with `O_DIRECTORY | O_NOFOLLOW`
 * so prefix, age, owner, and recursive removal all bind to the same directory entry without following symlinks.
 */
export function sweepStaleSnapRunDirs(
  baseIdentity,
  { now = Date.now(), maxAgeMs = SNAP_RUN_MAX_AGE_MS, pidAlive = defaultPidAlive, home, platform = process.platform, prefix = SNAP_RUN_PREFIX } = {},
) {
  let removed = 0;
  if (!prefix || !verifyDirIdentity(baseIdentity, { home, platform })) return { removed };
  const enforceAge = maxAgeMs !== null && maxAgeMs >= 0;
  if (platform === "linux" && process.platform === "linux") {
    const dirFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
    const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
    let baseFd = null;
    try {
      baseFd = fs.openSync(baseIdentity.realPath, dirFlags);
      const baseFst = fs.fstatSync(baseFd);
      if (!baseFst.isDirectory() || baseFst.dev !== baseIdentity.dev || baseFst.ino !== baseIdentity.ino) {
        return { removed };
      }
      const baseProc = `/proc/self/fd/${baseFd}`;
      for (const e of fs.readdirSync(baseProc, { withFileTypes: true })) {
        if (!e.name.startsWith(prefix) || e.isSymbolicLink() || !e.isDirectory()) continue;
        let entryFd = null;
        try {
          entryFd = fs.openSync(`${baseProc}/${e.name}`, dirFlags);
          const entryStat = fs.fstatSync(entryFd);
          if (!entryStat.isDirectory()) continue;
          if (currentUid !== null && entryStat.uid !== currentUid) continue;
          if (enforceAge && now - entryStat.mtimeMs <= maxAgeMs) continue;
          const ownerPid = readStageDirOwnerPid(`/proc/self/fd/${entryFd}`);
          if (ownerPid === null || pidAlive(ownerPid)) continue;
          if (removeOpenBoundDirLinux(baseFd, entryFd, e.name, entryStat, baseIdentity, { home, platform })) {
            removed++;
          }
        } catch {
          // Entry disappeared, became a symlink (ELOOP/ENOTDIR), or changed concurrently; skip.
        } finally {
          if (entryFd !== null) { try { fs.closeSync(entryFd); } catch {} }
        }
      }
    } catch {} finally {
      if (baseFd !== null) { try { fs.closeSync(baseFd); } catch {} }
    }
    return { removed };
  }
  try {
    for (const e of fs.readdirSync(baseIdentity.realPath, { withFileTypes: true })) {
      if (!e.isDirectory() || e.isSymbolicLink() || !e.name.startsWith(prefix)) continue;
      const p = path.join(baseIdentity.realPath, e.name);
      const targetId = captureDirIdentity(p, { home, platform });
      if (!targetId) continue;
      if (enforceAge) {
        try { if (now - fs.lstatSync(targetId.realPath).mtimeMs <= maxAgeMs) continue; } catch { continue; }
      }
      const ownerPid = readStageDirOwnerPid(targetId.realPath);
      if (ownerPid === null || pidAlive(ownerPid)) continue;
      if (removeBoundDir(targetId, baseIdentity, { home, platform })) removed++;
    }
  } catch {}
  return { removed };
}

function writeAllSync(fd, content) {
  const buf = Buffer.isBuffer(content) || content instanceof Uint8Array
    ? content
    : Buffer.from(String(content ?? ""), "utf8");
  let offset = 0;
  while (offset < buf.length) {
    offset += fs.writeSync(fd, buf, offset, buf.length - offset);
  }
}

function resolveValidatedFileSpecs(files, dirPath, platform) {
  const raw = typeof files === "function" ? files(dirPath) : files;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const spec of raw) {
    if (!spec || typeof spec !== "object") {
      throw new Error("[browser-env] Invalid bound file specification");
    }
    const { name, content = "", mode = 0o600 } = spec;
    if (typeof name !== "string" || !isSafeDirEntryName(name, platform) || name.includes("\\")) {
      throw new Error(`[browser-env] Invalid bound file name: ${name}`);
    }
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
      throw new Error(`[browser-env] Invalid bound file mode for ${name}: ${mode}`);
    }
    out.push({ name, content, mode });
  }
  return out;
}

/**
 * Atomically create a fresh random-suffixed directory inside a validated parent base directory,
 * verify ownership and strict emptiness through an open FD (`O_RDONLY | O_DIRECTORY | O_NOFOLLOW`),
 * optionally write `.vs-owner-pid`, create `subdirs`, and exclusively create `files` (array or `(dirPath) => [...]`)
 * via `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` while `dirFd` is open, and capture the child's
 * `(dev, ino)` directly from `fstatSync(dirFd)` (never re-capturing by pathname).
 */
export function createBoundDir(
  baseIdentityOrPath,
  prefix = "vs-",
  { ownerPid, ownerPidFile, subdirs = [], files = [], home, platform = process.platform, maxRetries = 8 } = {},
) {
  if (!prefix || typeof prefix !== "string" || prefix.includes("/") || prefix.includes("\\") || prefix.includes("..")) {
    throw new Error(`[browser-env] Invalid bound directory prefix: ${prefix}`);
  }
  const validatedSubdirs = [];
  if (Array.isArray(subdirs)) {
    for (const sub of subdirs) {
      if (typeof sub !== "string" || !isSafeDirEntryName(sub, platform) || sub.includes("\\")) {
        throw new Error(`[browser-env] Invalid bound subdirectory name: ${sub}`);
      }
      validatedSubdirs.push(sub);
    }
  }
  const baseIdentity = typeof baseIdentityOrPath === "string"
    ? captureDirIdentity(baseIdentityOrPath, { home, platform })
    : (baseIdentityOrPath && verifyDirIdentity(baseIdentityOrPath, { home, platform }) ? baseIdentityOrPath : null);
  if (!baseIdentity) {
    throw new Error(`[browser-env] Refusing to create bound dir in invalid base: ${typeof baseIdentityOrPath === "string" ? baseIdentityOrPath : baseIdentityOrPath?.realPath}`);
  }
  const effectiveOwnerPid = Number.isInteger(ownerPid) && ownerPid > 0
    ? ownerPid
    : (Number.isInteger(ownerPidFile) && ownerPidFile > 0
      ? ownerPidFile
      : (ownerPidFile === true ? process.pid : null));
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  const pidFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);

  if (platform === "linux" && process.platform === "linux") {
    const dirFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
    let baseFd = null;
    try {
      baseFd = fs.openSync(baseIdentity.realPath, dirFlags);
      const baseFst = fs.fstatSync(baseFd);
      if (!baseFst.isDirectory() || baseFst.dev !== baseIdentity.dev || baseFst.ino !== baseIdentity.ino) {
        throw new Error(`[browser-env] Base directory identity changed before bound dir creation: ${baseIdentity.realPath}`);
      }
      if (!verifyDirIdentity(baseIdentity, { home, platform })) {
        throw new Error(`[browser-env] Base directory failed containment verification before bound dir creation: ${baseIdentity.realPath}`);
      }
      // Note: mkdir(2) on Linux does not return an FD and Node's fs lacks mkdirat/unlinkat,
      // so same-UID same-FS empty-dir replacement within a shared user-owned parent is bounded
      // by dev/uid/0o700/nlink===2/empty checks on dirFd plus FD-bound child setup.
      for (let attempt = 0; attempt < maxRetries; attempt++) {
        const name = `${prefix}${crypto.randomBytes(BOUND_DIR_SUFFIX_BYTES).toString("hex")}`;
        const childViaBase = `/proc/self/fd/${baseFd}/${name}`;
        try {
          fs.mkdirSync(childViaBase, 0o700);
        } catch (err) {
          if (err?.code === "EEXIST") continue;
          throw err;
        }
        let dirFd = null;
        try {
          dirFd = fs.openSync(childViaBase, dirFlags);
          const st = fs.fstatSync(dirFd);
          if (!st.isDirectory()) continue;
          if (st.dev !== baseFst.dev) continue;
          if (currentUid !== null && st.uid !== currentUid) continue;
          if ((st.mode & 0o777) !== 0o700) continue;
          if (st.nlink !== 2) continue;
          const dirProc = `/proc/self/fd/${dirFd}`;
          if (fs.readdirSync(dirProc).length !== 0) continue;
          if (effectiveOwnerPid !== null) {
            let pidFd = null;
            try {
              pidFd = fs.openSync(`${dirProc}/${SNAP_OWNER_PID_FILE}`, pidFlags, 0o600);
              fs.writeSync(pidFd, `${effectiveOwnerPid}\n`);
            } catch (pidErr) {
              if (pidErr?.code === "EEXIST" || pidErr?.code === "ELOOP") continue;
              throw pidErr;
            } finally {
              if (pidFd !== null) { try { fs.closeSync(pidFd); } catch {} }
            }
          }
          let subdirFailed = false;
          for (const sub of validatedSubdirs) {
            try {
              fs.mkdirSync(`${dirProc}/${sub}`, 0o700);
            } catch (subErr) {
              if (subErr?.code === "EEXIST" || subErr?.code === "ELOOP") {
                subdirFailed = true;
                break;
              }
              throw subErr;
            }
          }
          if (subdirFailed) continue;
          const dirPath = path.join(baseIdentity.realPath, name);
          const validatedFiles = resolveValidatedFileSpecs(files, dirPath, platform);
          let fileFailed = false;
          for (const spec of validatedFiles) {
            let fileFd = null;
            try {
              fileFd = fs.openSync(`${dirProc}/${spec.name}`, pidFlags, spec.mode);
              const fileSt = fs.fstatSync(fileFd);
              if (!fileSt.isFile() || fileSt.nlink !== 1) {
                throw new Error(`[browser-env] Refusing to use unexpected bound file identity: ${spec.name}`);
              }
              writeAllSync(fileFd, spec.content);
              if ((fileSt.mode & 0o777) !== spec.mode) {
                fs.fchmodSync(fileFd, spec.mode);
              }
            } catch (fileErr) {
              if (fileErr?.code === "EEXIST" || fileErr?.code === "ELOOP") {
                fileFailed = true;
                break;
              }
              if (fileFd !== null) { try { fs.closeSync(fileFd); fileFd = null; } catch {} }
              try { removeOpenBoundDirLinux(baseFd, dirFd, name, st, baseIdentity, { home, platform }); } catch {}
              throw fileErr;
            } finally {
              if (fileFd !== null) { try { fs.closeSync(fileFd); } catch {} }
            }
          }
          if (fileFailed) continue;
          const identity = {
            realPath: dirPath,
            dev: st.dev,
            ino: st.ino,
            homeReal: baseIdentity.homeReal ?? null,
            homeDev: baseIdentity.homeDev ?? null,
            homeIno: baseIdentity.homeIno ?? null,
          };
          return {
            path: dirPath,
            realPath: dirPath,
            dev: st.dev,
            ino: st.ino,
            basePath: baseIdentity.realPath,
            baseDev: baseIdentity.dev,
            baseIno: baseIdentity.ino,
            baseIdentity,
            identity,
          };
        } catch (err) {
          if (err?.code === "ELOOP" || err?.code === "ENOTDIR" || err?.code === "ENOENT") continue;
          throw err;
        } finally {
          if (dirFd !== null) { try { fs.closeSync(dirFd); } catch {} }
        }
      }
      throw new Error(`[browser-env] Failed to create verified empty bound directory under ${baseIdentity.realPath}`);
    } finally {
      if (baseFd !== null) { try { fs.closeSync(baseFd); } catch {} }
    }
  }

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const name = `${prefix}${crypto.randomBytes(BOUND_DIR_SUFFIX_BYTES).toString("hex")}`;
    const dirPath = path.join(baseIdentity.realPath, name);
    try {
      fs.mkdirSync(dirPath, { mode: 0o700 });
    } catch (err) {
      if (err?.code === "EEXIST") continue;
      throw err;
    }
    let dirFd = null;
    try {
      let st;
      if (platform !== "win32" && process.platform !== "win32") {
        const dirFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
        dirFd = fs.openSync(dirPath, dirFlags);
        st = fs.fstatSync(dirFd);
      } else {
        st = fs.lstatSync(dirPath);
        if (st.isSymbolicLink()) continue;
      }
      if (!st.isDirectory()) continue;
      if (currentUid !== null && st.uid !== currentUid) continue;
      if (fs.readdirSync(dirPath).length !== 0) continue;
      if (effectiveOwnerPid !== null) {
        let pidFd = null;
        try {
          pidFd = fs.openSync(path.join(dirPath, SNAP_OWNER_PID_FILE), pidFlags, 0o600);
          fs.writeSync(pidFd, `${effectiveOwnerPid}\n`);
        } catch (pidErr) {
          if (pidErr?.code === "EEXIST" || pidErr?.code === "ELOOP") continue;
          throw pidErr;
        } finally {
          if (pidFd !== null) { try { fs.closeSync(pidFd); } catch {} }
        }
      }
      let subdirFailed = false;
      for (const sub of validatedSubdirs) {
        try {
          fs.mkdirSync(path.join(dirPath, sub), { mode: 0o700 });
        } catch (subErr) {
          if (subErr?.code === "EEXIST" || subErr?.code === "ELOOP") {
            subdirFailed = true;
            break;
          }
          throw subErr;
        }
      }
      if (subdirFailed) continue;
      const validatedFiles = resolveValidatedFileSpecs(files, dirPath, platform);
      let fileFailed = false;
      for (const spec of validatedFiles) {
        let fileFd = null;
        try {
          fileFd = fs.openSync(path.join(dirPath, spec.name), pidFlags, spec.mode);
          const fileSt = fs.fstatSync(fileFd);
          if (!fileSt.isFile() || fileSt.nlink !== 1) {
            throw new Error(`[browser-env] Refusing to use unexpected bound file identity: ${spec.name}`);
          }
          writeAllSync(fileFd, spec.content);
          if (platform !== "win32" && process.platform !== "win32" && (fileSt.mode & 0o777) !== spec.mode) {
            fs.fchmodSync(fileFd, spec.mode);
          }
        } catch (fileErr) {
          if (fileErr?.code === "EEXIST" || fileErr?.code === "ELOOP") {
            fileFailed = true;
            break;
          }
          if (fileFd !== null) { try { fs.closeSync(fileFd); fileFd = null; } catch {} }
          try { fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3 }); } catch {}
          throw fileErr;
        } finally {
          if (fileFd !== null) { try { fs.closeSync(fileFd); } catch {} }
        }
      }
      if (fileFailed) continue;
      const identity = {
        realPath: dirPath,
        dev: st.dev,
        ino: st.ino,
        homeReal: baseIdentity.homeReal ?? null,
        homeDev: baseIdentity.homeDev ?? null,
        homeIno: baseIdentity.homeIno ?? null,
      };
      return {
        path: dirPath,
        realPath: dirPath,
        dev: st.dev,
        ino: st.ino,
        basePath: baseIdentity.realPath,
        baseDev: baseIdentity.dev,
        baseIno: baseIdentity.ino,
        baseIdentity,
        identity,
      };
    } catch (err) {
      if (err?.code === "ELOOP" || err?.code === "ENOTDIR" || err?.code === "ENOENT") continue;
      throw err;
    } finally {
      if (dirFd !== null) { try { fs.closeSync(dirFd); } catch {} }
    }
  }
  throw new Error(`[browser-env] Failed to create verified empty bound directory under ${baseIdentity.realPath}`);
}

/**
 * Sweep stale `vs-pw-*` stage dirs under `base` (skipping any whose owner PID is still alive, and never touching
 * CDP `vs-c-*` dirs) and create a fresh one owned by `ownerPid` for this run.
 */
export function createSnapStageDir(
  base,
  { now = Date.now(), maxAgeMs = SNAP_RUN_MAX_AGE_MS, ownerPid = process.pid, pidAlive = defaultPidAlive, home, platform = process.platform } = {},
) {
  const baseIdentity = captureDirIdentity(base, { home, platform });
  if (!baseIdentity) {
    throw new Error(
      home !== undefined
        ? `[browser-env] Refusing to sweep or create snap stage dir outside home: ${base}`
        : `[browser-env] Refusing to sweep or create snap stage dir in invalid/symlink base: ${base}`,
    );
  }
  sweepStaleSnapRunDirs(baseIdentity, { now, maxAgeMs, pidAlive, home, platform });
  if (!verifyDirIdentity(baseIdentity, { home, platform })) {
    throw new Error(`[browser-env] Refusing to create snap stage dir after base directory changed: ${base}`);
  }
  return createBoundDir(baseIdentity, SNAP_RUN_PREFIX, { ownerPid, home, platform }).path;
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
      if (needsSnapUserDataDirRewrite(dir, { home, cwd, platform })) {
        args.push(`--user-data-dir=${path.join(stageDir, "profile")}`);
        rewritten = true;
      } else args.push(a);
    } else if (a === "--user-data-dir" && i + 1 < argv.length) {
      const dir = String(argv[++i]);
      if (needsSnapUserDataDirRewrite(dir, { home, cwd, platform })) {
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
      if (shim && hasExec(shim)) {
        out.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = shim;
        if (!env.VS_BROWSER_SHIM_REAL) out.VS_BROWSER_SHIM_REAL = real;
      } else {
        out.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = real;
      }
    }
  }
  return out;
}
