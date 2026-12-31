// Shared harness for the overlap guard: Playwright/Edge resolution, dist build, static server, API mocks.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureDirIdentity,
  createBoundDir,
  ensureSnapCommonDir,
  findBrowser,
  findRealBrowser,
  hasExplicitUserDataDirArg,
  isBrowserShim,
  isExecutableFile,
  isSnapBrowser,
  isSnapHiddenPath,
  isSnapVisibleTmpdir,
  isValidSnapName,
  needsSnapUserDataDirRewrite,
  removeBoundDir,
  resolveInstalledSnapName,
  SNAP_OWNER_PID_FILE,
  SNAP_RUN_MAX_AGE_MS,
  SNAP_RUN_PREFIX,
  snapCommonDir,
  snapSafeTmpdir,
  sweepStaleSnapRunDirs,
  verifyDirIdentity,
} from "../../runner/browser-env.mjs";
import { killTree } from "../orphan-guard.mjs";
import { discardStage, EMPTY_BUILD_ERROR, makeStageDir, promoteStage } from "../../server/build-dist.mjs";
export { EMPTY_BUILD_ERROR };
import { acquireBrowserSlot, BROWSER_SLOT_WAIT_MS, inTestContext, runWithSlotHeld, slotAlreadyHeld } from "./browser-slots.mjs";

export { findBrowser, isSnapBrowser, SNAP_RUN_MAX_AGE_MS, snapSafeTmpdir } from "../../runner/browser-env.mjs";

const require2 = createRequire(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Screenshot output for e2e tests: a fresh temp dir by default, the tracked docs/shots/<name> only with UPDATE_SHOTS=1.
// The dir is fixed at call time (before resolvePlaywright's snap TMPDIR switch); that works today.
// cleanupShotsDir only removes dirs this function created (allow-list), so it can never delete tracked paths.
const createdShotsDirs = new Set();
export function shotsDir(name) {
  if (process.env.UPDATE_SHOTS === "1") return path.join(REPO_ROOT, "docs", "shots", name);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vs-shots-${name}-`));
  createdShotsDirs.add(dir);
  return dir;
}
export function cleanupShotsDir(dir) {
  if (!createdShotsDirs.has(dir)) return;
  createdShotsDirs.delete(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

export const TEAMS_REGISTRY = {
  revision: "ui-overlap-guard",
  teams: [
    {
      id: "vibesquad", name: "VibeSquad", color: "#b07cf5",
      leadFlagTokens: 150000, leadAutoHandoffTokens: 250000, leadHardCapTokens: 300000,
      brainstormWarnTokens: 80000, brainstormRestartTokens: 150000,
      lanes: [
        { id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] },
        { id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"] },
      ],
      paths: ["VibeSquad"],
    },
  ],
};

// Playwright lookup order (idea-1147). The durable dir is under ~/.vibesquad because that is per-user state that
// survives /tmp clears and reboots; the npx cache is only a last resort because npm may prune it at any time.
export const DURABLE_TOOLS_DIR = path.join(os.homedir(), ".vibesquad", "tools", "playwright");
/** Quote for the install hint: cmd.exe takes double quotes as-is; POSIX sh needs backslash, dollar, backtick and quote escaped. */
export function shellQuote(s, platform = process.platform) {
  if (platform === "win32") return `"${s}"`;
  return `"${s.replace(/(["\\$`])/g, "\\$1")}"`;
}
export const PLAYWRIGHT_INSTALL_CMD = `npm i --prefix ${shellQuote(DURABLE_TOOLS_DIR)} playwright-core`;
export const PLAYWRIGHT_MISSING = `Playwright not found (set PLAYWRIGHT_DIR, or install it: ${PLAYWRIGHT_INSTALL_CMD})`;
const NPX_SCAN_LIMIT = 50; // bounded: at most this many ~/.npm/_npx entries are stat'ed

/**
 * Ordered candidate paths for Playwright's playwright-core/playwright entry (no loading here, so tests can inject
 * env/home/fs): PLAYWRIGHT_DIR; normal require resolution (+ Windows APPDATA mcp copy); the durable per-user dir;
 * then the newest `~/.npm/_npx/<hash>/node_modules/playwright-core` found by a bounded scan.
 */
export function playwrightCandidates({
  env = process.env, home = os.homedir(), resolveLocal = (n) => require2.resolve(n),
  readdir = fs.readdirSync, exists = fs.existsSync, mtime = (p) => fs.statSync(p).mtimeMs,
  npx = false, // true: also scan the npx caches (scripts/agents opt in, see resolvePlaywright)
} = {}) {
  const out = [];
  if (env.PLAYWRIGHT_DIR) out.push(path.join(env.PLAYWRIGHT_DIR, "playwright-core"));
  for (const n of ["playwright-core", "playwright"]) {
    try { out.push(resolveLocal(n)); } catch {}
  }
  if (env.APPDATA) {
    out.push(path.join(env.APPDATA, "npm/node_modules/@playwright/mcp/node_modules/playwright-core"));
    out.push(path.join(env.APPDATA, "npm/node_modules/@playwright/mcp/node_modules/playwright"));
  }
  const durable = path.join(home, ".vibesquad", "tools", "playwright", "node_modules");
  out.push(path.join(durable, "playwright-core"), path.join(durable, "playwright"));
  // npx caches: ~/.npm/_npx, plus %LOCALAPPDATA%/npm-cache/_npx when LOCALAPPDATA is set (Windows npm).
  const roots = npx ? [path.join(home, ".npm", "_npx")] : [];
  if (npx && env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, "npm-cache", "_npx"));
  const hits = [];
  for (const root of roots) {
    let dirs = [];
    try { dirs = readdir(root).slice(0, NPX_SCAN_LIMIT); } catch {}
    for (const d of dirs) {
      const p = path.join(root, d, "node_modules", "playwright-core");
      let has = false;
      try { has = exists(path.join(p, "package.json")); } catch {}
      if (!has) continue;
      let t = 0;
      try { t = mtime(p); } catch {}
      hits.push({ p, t });
    }
  }
  hits.sort((a, b) => b.t - a.t);
  for (const h of hits) out.push(h.p);
  return out;
}

const exitCleanupCallbacks = new Set();
let exitCleanupHookInstalled = false;

function registerExitCleanup(fn) {
  if (!exitCleanupHookInstalled) {
    exitCleanupHookInstalled = true;
    process.on("exit", () => {
      for (const cb of [...exitCleanupCallbacks]) {
        exitCleanupCallbacks.delete(cb);
        try { cb(); } catch {}
      }
    });
  }
  exitCleanupCallbacks.add(fn);
  return () => { exitCleanupCallbacks.delete(fn); };
}

function createSnapRunDirBound(
  base,
  { now = Date.now(), maxAgeMs = SNAP_RUN_MAX_AGE_MS, onExit = registerExitCleanup, ownerPid = process.pid, home, platform = process.platform } = {},
) {
  const baseId = captureDirIdentity(base, { home, platform });
  if (!baseId) {
    throw new Error(`[browser-env] Refusing to sweep or create snap run dir in invalid base: ${base}`);
  }
  sweepStaleSnapRunDirs(baseId, { now, maxAgeMs, home, platform });
  if (!verifyDirIdentity(baseId, { home, platform })) {
    throw new Error(`[browser-env] Refusing to create snap run dir after base directory changed: ${base}`);
  }
  const created = createBoundDir(baseId, SNAP_RUN_PREFIX, { ownerPid, home, platform });
  onExit(() => {
    removeBoundDir(created.identity, baseId, { home, platform });
  });
  return created;
}

/**
 * A per-process temp dir under `base`, removed when the process exits (pass, fail or process.exit). A SIGKILLed run leaves its
 * dir behind, so dirs older than maxAgeMs (and without a live owner PID) are swept first. Both sweeping and exit cleanup
 * are bound to the validated directory identity `(realPath, dev, ino)` so a concurrent swap cannot redirect deletion.
 */
export function snapRunDir(
  base,
  opts = {},
) {
  return createSnapRunDirBound(base, opts).path;
}

function readFileHeadSafe(p, n = 4096) {
  try {
    const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
      if (!fs.fstatSync(fd).isFile()) return "";
      const buf = Buffer.alloc(n);
      return buf.subarray(0, fs.readSync(fd, buf, 0, n, 0)).toString("latin1");
    } finally { fs.closeSync(fd); }
  } catch { return ""; }
}

function resolveShimTarget(
  exe,
  { platform = process.platform, env = process.env, exists, readHead = readFileHeadSafe } = {},
) {
  if (!exe) return null;
  if (!isBrowserShim(exe, { readHead })) return exe;
  const has = exists ?? fs.existsSync;
  if (!has(exe)) return null;
  const override = env?.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const carried = env?.VS_BROWSER_SHIM_REAL;
  if (carried && (!override || isBrowserShim(override, { readHead }))) {
    const isExec = exists ?? ((p) => isExecutableFile(p, platform));
    if (isExec(carried) && !isBrowserShim(carried, { readHead })) return carried;
  }
  return findRealBrowser({ platform, env, preferName: path.basename(String(exe)), exists, readHead });
}

/** Point TMPDIR at a snap-visible dir when the browser we will launch needs it (resolving worker browser shims first). */
export function applySnapSafeTmpdir(
  exe = findBrowser(),
  { platform = process.platform, env = process.env, targetEnv = env, home = os.homedir(), exists, readHead = readFileHeadSafe, tmpdir, snapCommon } = {},
) {
  try {
    const target = resolveShimTarget(exe, { platform, env, exists, readHead });
    if (!target) return null;
    const effectiveTmpdir = tmpdir ?? (
      env === process.env
        ? os.tmpdir()
        : env.TMPDIR || (platform === "win32" ? env.TEMP || env.TMP || os.tmpdir() : "/tmp")
    );
    const snapName = resolveSnapName(target, { platform, env, exists, readHead });
    const dir = snapSafeTmpdir({
      exe: target,
      tmpdir: effectiveTmpdir,
      home,
      platform,
      snap: isSnapBrowser(target, { readHead }),
      readHead,
      ...(exists ? { exists } : {}),
      ...(snapCommon !== undefined ? { snapCommon } : {}),
      ...(snapName ? { snapName } : {}),
    });
    if (dir) {
      if (dir === "/tmp") {
        targetEnv.TMPDIR = dir;
        return dir;
      }
      const next = getProcessSnapRunDir(dir, { home, platform, exists: exists ?? fs.existsSync });
      if (!next) return null;
      targetEnv.TMPDIR = next;
      return next;
    }
  } catch {}
  return null;
}

const RAW_BROWSER = Symbol("vsRawBrowser");
const MARK_BROWSER_CLOSED = Symbol("vsMarkBrowserClosed");
const BEGIN_BROWSER_CLOSE = Symbol("vsBeginBrowserClose");
const CLEANUP_BROWSER_ISOLATION = Symbol("vsCleanupBrowserIsolation");
const CONSUME_BROWSER_CRASH_LOG = Symbol("vsConsumeBrowserCrashLog");
export const MAX_CRASH_RELAUNCHES = 2;
export const BROWSER_LOG_TAIL_LINES = 40;
export const BROWSER_LOG_TAIL_BYTES = 8192;
const INITIAL_TMPDIR = process.env.TMPDIR || "";
let cachedSnapRunDir = null;
let cachedSnapRunDirIdentity = null;
const knownSnapRunDirIdentities = new Map();

function isPathInside(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function resolveRealDir(p) {
  if (!p) return null;
  try {
    if (!fs.statSync(p).isDirectory()) return null;
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Verify `child` is an existing real directory strictly inside `parent` after resolving symlinks,
 * and neither its lexical nor real path is hidden under `home` for snap AppArmor. Returns real path or null.
 */
function isRealDirInside(child, parent, { home = os.homedir(), platform = process.platform, exists = fs.existsSync } = {}) {
  if (!child || !parent) return null;
  const absChild = path.resolve(child);
  const absParent = path.resolve(parent);
  if (!isPathInside(absChild, absParent)) return null;
  if (!exists(absChild)) return null;
  const realChild = resolveRealDir(absChild);
  const realParent = resolveRealDir(absParent);
  if (!realChild || !realParent) return null;
  if (!isPathInside(realChild, realParent)) return null;
  const realHome = resolveRealDir(home) ?? home;
  if (isSnapHiddenPath(absChild, { home, platform }) || isSnapHiddenPath(realChild, { home: realHome, platform })) {
    return null;
  }
  return realChild;
}

function rewriteSnapUserDataDirArgs(args, ensureProfileDir, { home = os.homedir(), platform = process.platform } = {}) {
  if (!Array.isArray(args)) return args;
  const out = [];
  let endOfOpts = false;
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (endOfOpts) { out.push(a); continue; }
    if (a === "--") { endOfOpts = true; out.push(a); continue; }
    if (a.startsWith("--user-data-dir=")) {
      const dir = a.slice("--user-data-dir=".length);
      if (needsSnapUserDataDirRewrite(dir, { home, platform })) {
        out.push(`--user-data-dir=${ensureProfileDir()}`);
      } else {
        out.push(a);
      }
    } else if (a === "--user-data-dir" && i + 1 < args.length) {
      const dir = String(args[++i]);
      if (needsSnapUserDataDirRewrite(dir, { home, platform })) {
        out.push("--user-data-dir", ensureProfileDir());
      } else {
        out.push(a, dir);
      }
    } else {
      out.push(a);
    }
  }
  return out;
}

function verifyKnownSnapRunDir(tmpdir, { home = os.homedir(), platform = process.platform } = {}) {
  if (!tmpdir) return { known: false, valid: true };
  const absTmp = path.resolve(tmpdir);
  const realTmp = resolveRealDir(absTmp);
  const cachedAbs = cachedSnapRunDir ? path.resolve(cachedSnapRunDir) : null;
  const cachedMatches = Boolean(
    cachedSnapRunDir && (
      absTmp === cachedAbs ||
      (realTmp && realTmp === cachedAbs) ||
      (cachedSnapRunDirIdentity && (absTmp === cachedSnapRunDirIdentity.realPath || realTmp === cachedSnapRunDirIdentity.realPath))
    ),
  );
  const expectedId = cachedMatches
    ? cachedSnapRunDirIdentity
    : (realTmp ? knownSnapRunDirIdentities.get(realTmp) : null) ?? knownSnapRunDirIdentities.get(absTmp) ?? null;
  if (cachedMatches || expectedId) {
    if (!expectedId || !verifyDirIdentity(expectedId, { home, platform })) {
      if (cachedMatches) {
        cachedSnapRunDir = null;
        cachedSnapRunDirIdentity = null;
      }
      return { known: true, valid: false };
    }
    return { known: true, valid: true };
  }
  return { known: false, valid: true };
}

function getProcessSnapRunDir(commonDir, { home = os.homedir(), platform = process.platform, exists = fs.existsSync } = {}) {
  const validCommon = isRealDirInside(commonDir, home, { home, platform, exists });
  if (!validCommon) return null;
  if (cachedSnapRunDir && cachedSnapRunDirIdentity) {
    const reusable = isRealDirInside(cachedSnapRunDir, validCommon, { home, platform, exists });
    if (reusable && verifyDirIdentity(cachedSnapRunDirIdentity, { home, platform })) {
      return reusable;
    }
    cachedSnapRunDir = null;
    cachedSnapRunDirIdentity = null;
  }
  const created = createSnapRunDirBound(validCommon, { home, platform });
  cachedSnapRunDir = created.path;
  cachedSnapRunDirIdentity = created.identity;
  knownSnapRunDirIdentities.set(created.identity.realPath, created.identity);
  return cachedSnapRunDir;
}

function shSingleQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Detect snap name from `/snap/<name>/...`, a symlink to `/snap/...`, or a wrapper script header, sharing `resolveInstalledSnapName` with the worker shim. */
export function resolveSnapName(
  exe,
  { platform = process.platform, env = process.env, exists, readHead = readFileHeadSafe } = {},
) {
  const target = resolveShimTarget(exe, { platform, env, exists, readHead }) ?? exe;
  return resolveInstalledSnapName(target, { readHead, exists });
}

/**
 * True when `exe` points to an installed Linux snap Chromium that can run via `snap run --shell <name>`.
 * Guards against non-existent fake paths (e.g. unit test stubs like `/snap/safe/chromium-browser`) and
 * resolves worker browser shims (`browser-shim/chromium`, `browser-shim/chromium-browser`) to the real binary.
 */
export function isRealSnapChromium(
  exe,
  { platform = process.platform, env = process.env, snapBin = "/usr/bin/snap", exists, readHead = readFileHeadSafe } = {},
) {
  if (platform !== "linux" || !exe) return false;
  const has = exists ?? fs.existsSync;
  const target = resolveShimTarget(exe, { platform, env, exists, readHead });
  if (!target) return false;
  if (!isSnapBrowser(target, { readHead })) return false;
  if (!has(target) || !has(snapBin)) return false;
  const snapName = resolveSnapName(target, { platform, env, exists: has, readHead });
  if (!snapName) return false;
  return has(`/snap/${snapName}/current/bin/chromium.launcher`);
}

/**
 * Shell wrapper that invokes `snap run --shell <snapName>` so per-browser `HOME` / `XDG_*` survive
 * snap-confine (which otherwise resets them to `~/snap/chromium/<rev>` and shares `pki/nssdb` across
 * parallel browsers, causing `FATAL nss_util.cc:146 nss_error=-8023`). Preserves PID and CDP pipe fds via `exec`.
 */
export function buildSnapIsolationWrapper({ isoDir, snapName = "chromium", snapBin = "/usr/bin/snap" }) {
  const safeSnap = isValidSnapName(snapName) ? snapName : "chromium";
  return [
    "#!/bin/sh",
    `export VS_ISO_DIR=${shSingleQuote(isoDir)}`,
    `exec ${shSingleQuote(snapBin)} run --shell ${safeSnap} -c '`,
    '  export HOME="$VS_ISO_DIR/home"',
    '  export XDG_DATA_HOME="$VS_ISO_DIR/data"',
    '  export XDG_CONFIG_HOME="$VS_ISO_DIR/config"',
    '  export XDG_CACHE_HOME="$VS_ISO_DIR/cache"',
    '  export CHROME_CONFIG_HOME="$VS_ISO_DIR/config"',
    '  if [ "${VS_CLEAR_CHROME_USER_DATA_DIR:-}" = "1" ]; then',
    '    unset CHROME_USER_DATA_DIR',
    '  else',
    '    export CHROME_USER_DATA_DIR="$VS_ISO_DIR/user-data"',
    '  fi',
    '  unset VS_CLEAR_CHROME_USER_DATA_DIR',
    '  export VS_BROWSER_ISOLATED=1',
    '  mkdir -p "$HOME" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$VS_ISO_DIR/user-data"',
    '  exec "$SNAP/bin/chromium.launcher" "$@"',
    "' -- \"$@\"",
    "",
  ].join("\n");
}

function testTempRoot(env = process.env) {
  return env.VS_TEST_TMPDIR || env.TMPDIR || os.tmpdir();
}

/** True when an error indicates the browser/page died unexpectedly. */
export function isBrowserClosedError(err) {
  return /Target page, context or browser has been closed|Target crashed|browser has been closed|Browser closed|disconnected/i.test(
    String(err?.message ?? err ?? ""),
  );
}

/** Append `--enable-logging` and `--log-file=<logFile>` unless already set or default args are disabled. */
export function withBrowserLogArgs(args, logFile, { ignoreDefaultArgs = false } = {}) {
  const out = Array.isArray(args) ? [...args] : [];
  if (!logFile || ignoreDefaultArgs === true) return out;
  if (!out.some((a) => /^--enable-logging(?:=|$)/.test(String(a)))) out.push("--enable-logging");
  if (!out.some((a) => /^--log-file(?:=|$)/.test(String(a)))) out.push(`--log-file=${logFile}`);
  return out;
}

/**
 * Create an isolated per-browser profile/NSS dir (`home`, `data`, `config`, `cache`, `browser.log`) and return
 * `{ isoDir, logFile, isSnap, resolveUserDataDir, applyOptions, cleanup }`, or `null` when snap Chromium has no
 * snap-accessible real-home/common parent directory (never falling back to host `/tmp`).
 * - For real snap Chromium on Linux, places `isoDir` under the snap common run dir (`~/snap/chromium/common/vs-pw-*`)
 *   so snap AppArmor allows writes (reusing `TMPDIR` only when it is a real non-hidden directory inside `snapCommonDir`,
 *   and never picking a hidden `VS_TEST_TMPDIR` or host `/tmp`), wraps launch via `snap run --shell` so `HOME`/`XDG_*`
 *   survive snap-confine, and rewrites hidden `--user-data-dir` / `userDataDir` paths into `<isoDir>/profile`.
 * - For non-snap Linux Chromium, places `isoDir` under `VS_TEST_TMPDIR || TMPDIR || os.tmpdir()` and overrides
 *   `HOME`/`XDG_*` in `options.env` so every launch uses its own isolated NSS/profile directories.
 */
export function createBrowserIsolation({
  exe,
  baseDir,
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
  snapBin = "/usr/bin/snap",
  exists,
  readHead = readFileHeadSafe,
  isSnap,
  snapCommon,
} = {}) {
  const has = exists ?? fs.existsSync;
  let snap = isSnap;
  if (snap === undefined) {
    snap = isRealSnapChromium(exe, { platform, env, snapBin, exists, readHead });
    if (!snap && platform === "linux" && exe) {
      const target = resolveShimTarget(exe, { platform, env, exists, readHead });
      if (target && has(target) && isSnapBrowser(target, { readHead })) {
        return null;
      }
    }
  }
  const snapName = snap ? resolveSnapName(exe, { platform, env, exists: has, readHead }) : null;
  if (snap && !snapName) return null;
  let parent = baseDir;
  let validCommon = null;
  let invalidatedTmpdir = false;
  if (!parent) {
    if (snap) {
      const common = snapCommon === undefined
        ? (exists
          ? snapCommonDir({ home, platform, exists: has, snapName })
          : ensureSnapCommonDir({ home, platform, snapName }))
        : snapCommon;
      validCommon = common ? isRealDirInside(common, home, { home, platform, exists: has }) : null;
      if (validCommon) {
        let tmpParent = isRealDirInside(env.TMPDIR, validCommon, { home, platform, exists: has });
        if (tmpParent) {
          const check = verifyKnownSnapRunDir(env.TMPDIR, { home, platform });
          if (!check.valid) {
            invalidatedTmpdir = true;
            tmpParent = null;
          }
        }
        parent = tmpParent || getProcessSnapRunDir(validCommon, { home, platform, exists: has });
        if (!parent) return null;
      } else {
        parent = [env.TMPDIR, env.VS_TEST_TMPDIR, os.tmpdir()]
          .map((p) => isRealDirInside(p, home, { home, platform, exists: has }))
          .find(Boolean) ?? null;
        if (!parent) return null;
      }
    } else {
      parent = testTempRoot(env);
    }
  }
  fs.mkdirSync(parent, { recursive: true });
  const idOpts = snap && !baseDir ? { home, platform } : { platform };
  const parentId = captureDirIdentity(parent, idOpts);
  if (!parentId) {
    throw new Error(`[browser-env] Refusing to create isolation directory in invalid parent: ${parent}`);
  }
  const isoSubdirNames = ["home", "data", "config", "cache", "user-data"];
  const createdIso = createBoundDir(parentId, "vs-b-", {
    ...idOpts,
    subdirs: isoSubdirNames,
    files: (dirPath) => [
      { name: "browser.log", content: "", mode: 0o600 },
      ...(snap
        ? [{ name: "launch.sh", content: buildSnapIsolationWrapper({ isoDir: dirPath, snapName, snapBin }), mode: 0o700 }]
        : []),
    ],
  });
  const isoDir = createdIso.path;
  const isoId = createdIso.identity;
  const overrideTmpdir = snap && invalidatedTmpdir ? parentId.realPath : null;
  const subdirs = {
    home: path.join(isoDir, "home"),
    data: path.join(isoDir, "data"),
    config: path.join(isoDir, "config"),
    cache: path.join(isoDir, "cache"),
    userData: path.join(isoDir, "user-data"),
  };
  const profileDir = path.join(isoDir, "profile");
  const ensureProfileDir = () => {
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    return profileDir;
  };
  const logFile = path.join(isoDir, "browser.log");
  const wrapperPath = snap ? path.join(isoDir, "launch.sh") : null;
  const removeIso = () => {
    removeBoundDir(isoId, parentId, idOpts);
  };
  const unregisterExit = registerExitCleanup(removeIso);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    unregisterExit();
    removeIso();
  };
  const resolveUserDataDir = (userDataDir) => {
    if (!snap || !userDataDir) return userDataDir;
    return needsSnapUserDataDirRewrite(userDataDir, { home, platform }) ? ensureProfileDir() : userDataDir;
  };
  const applyOptions = (options = {}) => {
    const opts = { ...options };
    const explicitUdd = hasExplicitUserDataDirArg(wrapperPath
      ? rewriteSnapUserDataDirArgs(opts.args, ensureProfileDir, { home, platform })
      : opts.args);
    const baseEnv = options.env ?? process.env;
    const nextEnv = {
      ...baseEnv,
      CHROME_CONFIG_HOME: subdirs.config,
    };
    if (wrapperPath) {
      opts.executablePath = wrapperPath;
      opts.args = rewriteSnapUserDataDirArgs(opts.args, ensureProfileDir, { home, platform });
      if (overrideTmpdir) nextEnv.TMPDIR = overrideTmpdir;
      if (explicitUdd) {
        delete nextEnv.CHROME_USER_DATA_DIR;
        nextEnv.VS_CLEAR_CHROME_USER_DATA_DIR = "1";
      } else {
        delete nextEnv.VS_CLEAR_CHROME_USER_DATA_DIR;
        nextEnv.CHROME_USER_DATA_DIR = subdirs.userData;
      }
    } else {
      nextEnv.HOME = subdirs.home;
      nextEnv.XDG_DATA_HOME = subdirs.data;
      nextEnv.XDG_CONFIG_HOME = subdirs.config;
      nextEnv.XDG_CACHE_HOME = subdirs.cache;
      nextEnv.VS_BROWSER_ISOLATED = "1";
      if (explicitUdd) {
        delete nextEnv.CHROME_USER_DATA_DIR;
      } else {
        nextEnv.CHROME_USER_DATA_DIR = subdirs.userData;
      }
    }
    opts.env = nextEnv;
    opts.args = withBrowserLogArgs(opts.args, logFile, { ignoreDefaultArgs: opts.ignoreDefaultArgs });
    return opts;
  };
  return {
    isoDir,
    isoId,
    parentDir: parentId.realPath,
    snapRunDir: snap ? parentId.realPath : null,
    snapCommon: snap ? validCommon : null,
    snapName: snap ? snapName : null,
    overrideTmpdir,
    home,
    platform,
    logFile,
    wrapperPath,
    isSnap: snap,
    subdirs,
    resolveUserDataDir,
    applyOptions,
    cleanup,
  };
}

function truncateTailUtf8(text, maxBytes) {
  const s = String(text ?? "");
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return "";
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return s;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

function readLogTail(logFile, maxBytes = BROWSER_LOG_TAIL_BYTES, { isoDir, isoId, platform = process.platform } = {}) {
  if (!logFile) return "";
  const fileName = path.basename(logFile);
  if (!fileName || fileName === "." || fileName === "..") return "";
  const dirPath = isoId?.realPath || isoDir || path.dirname(logFile);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  let dirFd = null;
  let fd = null;
  try {
    const fileFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    if (platform !== "win32" && process.platform !== "win32") {
      const dirFlags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
      dirFd = fs.openSync(dirPath, dirFlags);
      const dirFst = fs.fstatSync(dirFd);
      if (!dirFst.isDirectory()) return "";
      if (currentUid !== null && dirFst.uid !== currentUid) return "";
      if (isoId) {
        if (dirFst.dev !== isoId.dev || dirFst.ino !== isoId.ino) return "";
        const logParent = path.dirname(path.resolve(logFile));
        if (logParent !== isoId.realPath && (!isoDir || logParent !== path.resolve(isoDir))) return "";
      }
      const openPath = platform === "linux" && process.platform === "linux"
        ? `/proc/self/fd/${dirFd}/${fileName}`
        : path.join(dirPath, fileName);
      fd = fs.openSync(openPath, fileFlags);
    } else {
      const lst = fs.lstatSync(logFile);
      if (lst.isSymbolicLink() || !lst.isFile()) return "";
      fd = fs.openSync(logFile, fileFlags);
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) return "";
    if (currentUid !== null && st.uid !== currentUid) return "";
    const size = st.size;
    if (size <= 0) return "";
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, size - len);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    if (dirFd !== null) { try { fs.closeSync(dirFd); } catch {} }
  }
}

/** Combine Chromium `--log-file` tail and Playwright `browserLogsCollector.recentLogs()` into a compact diagnostic tail. */
export function formatBrowserCrashLog({ logFile, isoDir, isoId, recentLogs = [], maxLines = BROWSER_LOG_TAIL_LINES, maxBytes = BROWSER_LOG_TAIL_BYTES } = {}) {
  const sections = [];
  const fileTail = readLogTail(logFile, maxBytes, { isoDir, isoId }).trim();
  if (fileTail) {
    const lines = fileTail.split(/\r?\n/).filter(Boolean).slice(-maxLines);
    if (lines.length) sections.push(`-- chromium log --\n${lines.join("\n")}`);
  }
  const filteredRecent = (Array.isArray(recentLogs) ? recentLogs : [])
    .map((l) => String(l))
    .filter((l) => l && !l.startsWith("<launching> "))
    .slice(-maxLines);
  if (filteredRecent.length) {
    sections.push(`-- playwright browser stderr --\n${filteredRecent.join("\n")}`);
  }
  const combined = sections.join("\n");
  return combined ? truncateTailUtf8(combined, maxBytes) : "";
}

/** Save a crash log file under the test temp root (`VS_TEST_TMPDIR || INITIAL_TMPDIR || TMPDIR || os.tmpdir()`). */
export function persistBrowserCrashLog(text, { env = process.env, pid = process.pid, now = Date.now(), dir, maxBytes = BROWSER_LOG_TAIL_BYTES } = {}) {
  if (!text || !String(text).trim()) return null;
  try {
    const targetDir = dir || env.VS_TEST_TMPDIR || INITIAL_TMPDIR || env.TMPDIR || os.tmpdir();
    fs.mkdirSync(targetDir, { recursive: true });
    const file = path.join(targetDir, `vs-browser-crash-${pid}-${now}-${Math.random().toString(36).slice(2, 8)}.log`);
    const body = maxBytes > 1 ? truncateTailUtf8(String(text), maxBytes - 1) : truncateTailUtf8(String(text), maxBytes);
    const payload = maxBytes > 1 && !body.endsWith("\n") ? `${body}\n` : body;
    fs.writeFileSync(file, payload, { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

function capturePlaywrightLogsCollector(target) {
  if (!target) return null;
  const collectorFromBrowser = (b) => {
    try {
      const impl = b?._connection?.toImpl?.(b);
      const collector = impl?.options?.browserLogsCollector;
      return collector && typeof collector.recentLogs === "function" ? collector : null;
    } catch {
      return null;
    }
  };
  const direct = collectorFromBrowser(target);
  if (direct) return direct;
  try {
    const owner = typeof target.browser === "function" ? target.browser() : null;
    if (owner && owner !== target) {
      const fromOwner = collectorFromBrowser(owner);
      if (fromOwner) return fromOwner;
    }
  } catch {}
  try {
    const impl = target?._connection?.toImpl?.(target);
    const collector = impl?._browser?.options?.browserLogsCollector;
    if (collector && typeof collector.recentLogs === "function") return collector;
  } catch {}
  return null;
}

function getPlaywrightRecentLogs(target, collector = null) {
  if (collector) {
    try {
      const logs = collector.recentLogs();
      if (Array.isArray(logs)) return logs;
    } catch {}
  }
  const live = capturePlaywrightLogsCollector(target);
  if (live) {
    try {
      const logs = live.recentLogs();
      if (Array.isArray(logs)) return logs;
    } catch {}
  }
  return [];
}

function attachStderrCapture(target, { maxLines = BROWSER_LOG_TAIL_LINES, maxBytes = BROWSER_LOG_TAIL_BYTES } = {}) {
  let stderr = null;
  try { stderr = typeof target?.process === "function" ? target.process()?.stderr : null; } catch {}
  if (!stderr || typeof stderr.on !== "function") {
    return { getLines: () => [], detach: () => {} };
  }
  const lines = [];
  let remainder = "";
  const pushLine = (line) => {
    if (!line) return;
    lines.push(line.length > maxBytes ? line.slice(-maxBytes) : line);
    if (lines.length > maxLines) lines.splice(0, lines.length - maxLines);
  };
  const flush = () => {
    if (remainder) {
      pushLine(remainder);
      remainder = "";
    }
  };
  const onData = (chunk) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
    if (!text) return;
    const parts = (remainder + text).split(/\r?\n/);
    remainder = parts.pop() ?? "";
    if (remainder.length > maxBytes) remainder = remainder.slice(-maxBytes);
    for (const line of parts) pushLine(line);
  };
  stderr.on("data", onData);
  let detached = false;
  const detach = () => {
    if (detached) return;
    detached = true;
    flush();
    try { stderr.removeListener?.("data", onData); } catch {}
  };
  return {
    getLines: () => {
      flush();
      return [...lines];
    },
    detach,
  };
}

/**
 * idea-3395: append --disable-gpu for headless launches unless the caller already picked a GPU flag,
 * opted into headed mode, or disabled default args. Avoids Chromium GPU process crashes under parallel load.
 */
export function withHeadlessGpuFlag(options) {
  const opts = options ?? {};
  if (opts.headless === false || opts.ignoreDefaultArgs === true) return options;
  const args = Array.isArray(opts.args) ? opts.args : [];
  if (args.some((a) => /^--(?:disable|enable)-gpu(?:=|$)/.test(String(a)))) return options;
  return { ...opts, args: [...args, "--disable-gpu"] };
}

/**
 * idea-4522: Playwright's default Chromium args include --enable-unsafe-swiftshader, so headless snap
 * Chromium still spawns a separate --type=gpu-process even with --disable-gpu. Under parallel suite
 * load, snap confinement can fail that child launch with error_code=1002 and kill the browser fatally.
 * Running SwiftShader in-process avoids spawning the GPU child process while keeping WebGL and screenshots working.
 */
export function withSnapInProcessGpuFlag(options) {
  const opts = options ?? {};
  if (opts.headless === false || opts.ignoreDefaultArgs === true) return options;
  const args = Array.isArray(opts.args) ? opts.args : [];
  if (args.some((a) => /^--(?:in-process-gpu|enable-gpu)(?:=|$)/.test(String(a)))) return options;
  return { ...opts, args: [...args, "--in-process-gpu"] };
}

/**
 * Wrap a loaded Playwright module so plain `chromium.launch()` / `launchPersistentContext()` / `launchServer()` and
 * `chromium.executablePath()` default to the resolved host/snap-safe `exe` instead of Playwright's cached binary under
 * `~/.cache/ms-playwright` (idea-3031). Explicit `executablePath` or `channel` options are always respected.
 * idea-3395 / idea-2924: headless launches also get `--disable-gpu`, and a shared `Browser` that disconnects unexpectedly
 * (not via `browser.close()`) relaunches once for the next `newContext()` call (capped at MAX_CRASH_RELAUNCHES), so one
 * crash or wedged page does not cascade into every remaining test in the file while the failing test still surfaces.
 * idea-3897: real Linux Chromium launches also get an isolated per-browser `HOME`/`XDG_*` + `--log-file` (for snap
 * Chromium, via `snap run --shell` under `~/snap/chromium/common`), cleaned up on close, with crash log tails surfaced
 * and saved on unexpected disconnect or launch failure.
 */
export function withDefaultBrowserExecutable(mod, { exe = findBrowser(), applyTmpdir = applySnapSafeTmpdir, maxCrashRelaunches = MAX_CRASH_RELAUNCHES, isolateBrowser, createIsolation = createBrowserIsolation } = {}) {
  if (!mod?.chromium || typeof mod.chromium.launch !== "function") return mod;
  const defaultIsolate = isolateBrowser ?? (process.platform === "linux" && typeof mod.chromium.name === "function");
  // idea-3277: plain chromium.launch() callers occupy a browser slot when one is free (frees when the browser disconnects) so
  // withBrowserSession queuers see them, but never wait: their launch sits inside the caller's own step/hook deadline.
  const withSlot = async (launch, closeEvent = "disconnected") => {
    if (slotAlreadyHeld()) return launch();
    const slot = await acquireBrowserSlot({ waitMs: 0 });
    try {
      const b = await launch();
      if (typeof b?.on === "function") b.on(closeEvent, () => slot.release()); // Browser: "disconnected"; persistent context and launchServer: "close"
      else slot.release();
      return b;
    } catch (err) {
      slot.release();
      throw err;
    }
  };
  const prepareLaunch = (options) => {
    const opts = options ?? {};
    const shimEnv = opts.env ?? process.env;
    const rawResolvedExe = opts.executablePath || (opts.channel ? undefined : exe);
    const shimTarget = rawResolvedExe && isBrowserShim(rawResolvedExe)
      ? resolveShimTarget(rawResolvedExe, { env: shimEnv })
      : null;
    const resolvedExe = shimTarget || rawResolvedExe;
    let childEnv = opts.env;
    if (resolvedExe && applyTmpdir) {
      // Validate Node's TMPDIR independently (Playwright creates its profile/artifacts under os.tmpdir()).
      applyTmpdir(resolvedExe, { env: process.env, targetEnv: process.env });
      // Independently validate a caller-supplied child env directly (Playwright passes opts.env without merging process.env).
      if (opts.env) {
        const nextChildEnv = { ...opts.env };
        applyTmpdir(resolvedExe, { env: nextChildEnv, targetEnv: nextChildEnv });
        if (nextChildEnv.TMPDIR !== opts.env.TMPDIR) childEnv = nextChildEnv;
      }
    }
    const effectiveEnv = childEnv ? { ...process.env, ...childEnv } : process.env;
    let withExe = resolvedExe && (shimTarget || !opts.executablePath)
      ? { ...opts, executablePath: resolvedExe }
      : options;
    if (childEnv && childEnv !== opts.env) {
      withExe = { ...(withExe ?? opts), env: childEnv };
    }
    const withGpu = withHeadlessGpuFlag(withExe);
    if (!defaultIsolate) {
      return { launchOpts: withGpu, iso: null };
    }
    const iso = createIsolation({ exe: resolvedExe, env: effectiveEnv });
    if (!iso) {
      const targetDesc = resolvedExe || (opts.channel ? `channel:${opts.channel}` : "bundled-chromium");
      throw new Error(
        `[browser-env] Refusing unisolated browser launch for ${targetDesc}: no snap-visible isolation directory is available (would share ~/.pki/nssdb).`,
      );
    }
    try {
      let launchInput = withGpu;
      if (iso.isSnap) {
        launchInput = withSnapInProcessGpuFlag(launchInput);
        const snapTmpFallback = iso.overrideTmpdir || iso.parentDir || (iso.isoDir ? path.dirname(iso.isoDir) : null);
        const forceTmpdir = Boolean(iso.overrideTmpdir);
        const isoHome = iso.home ?? os.homedir();
        const isoPlatform = iso.platform ?? process.platform;
        const nodeTmpCheck = verifyKnownSnapRunDir(process.env.TMPDIR, { home: isoHome, platform: isoPlatform });
        const childTmpCheck = launchInput?.env
          ? verifyKnownSnapRunDir(launchInput.env.TMPDIR, { home: isoHome, platform: isoPlatform })
          : { known: false, valid: true };
        let freshSnapRunDir = iso.overrideTmpdir || null;
        if ((!nodeTmpCheck.valid || !childTmpCheck.valid) && !freshSnapRunDir) {
          const common = iso.snapCommon ?? snapCommonDir({ home: isoHome, platform: isoPlatform, ...(iso.snapName ? { snapName: iso.snapName } : {}) });
          if (common) freshSnapRunDir = getProcessSnapRunDir(common, { home: isoHome, platform: isoPlatform });
        }
        const nodeFallback = !nodeTmpCheck.valid ? (freshSnapRunDir || snapTmpFallback) : snapTmpFallback;
        const childFallback = !childTmpCheck.valid ? (freshSnapRunDir || snapTmpFallback) : snapTmpFallback;
        if (nodeFallback && isSnapVisibleTmpdir(nodeFallback, { home: isoHome, platform: isoPlatform })) {
          if (forceTmpdir || !nodeTmpCheck.valid || !isSnapVisibleTmpdir(process.env.TMPDIR, { home: isoHome, platform: isoPlatform })) {
            process.env.TMPDIR = nodeFallback;
          }
        }
        if (childFallback && isSnapVisibleTmpdir(childFallback, { home: isoHome, platform: isoPlatform })) {
          if (launchInput?.env) {
            if (forceTmpdir || !childTmpCheck.valid || !isSnapVisibleTmpdir(launchInput.env.TMPDIR, { home: isoHome, platform: isoPlatform })) {
              launchInput = { ...launchInput, env: { ...launchInput.env, TMPDIR: childFallback } };
            }
          } else if (forceTmpdir || !nodeTmpCheck.valid) {
            launchInput = { ...(launchInput ?? {}), env: { ...process.env, TMPDIR: nodeFallback } };
          }
        }
      }
      return { launchOpts: iso.applyOptions(launchInput), iso };
    } catch (err) {
      iso.cleanup();
      throw err;
    }
  };
  const surfaceCrash = (iso, browser, extraLogs = [], collector = null, reason = "browser disconnected unexpectedly") => {
    const recentLogs = [...getPlaywrightRecentLogs(browser, collector), ...extraLogs];
    const text = formatBrowserCrashLog({ logFile: iso?.logFile, isoDir: iso?.isoDir, isoId: iso?.isoId, recentLogs });
    if (!text) return null;
    const saved = persistBrowserCrashLog(text);
    const header = saved
      ? `[browser-env] ${reason} (log: ${saved})`
      : `[browser-env] ${reason}`;
    const full = `${header}\n${text}`;
    console.warn(full);
    return { text, saved, full, warned: true };
  };
  const extractErrorLogLines = (err) => {
    const msg = typeof err?.message === "string" ? err.message : "";
    if (!msg) return [];
    return msg.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  };
  const attachLaunchFailureLog = (err, iso) => {
    if (!iso) return err;
    const extraLogs = extractErrorLogLines(err);
    const text = formatBrowserCrashLog({ logFile: iso.logFile, isoDir: iso.isoDir, isoId: iso.isoId, recentLogs: extraLogs });
    if (!text) return err;
    const saved = persistBrowserCrashLog(text);
    if (err && typeof err === "object" && typeof err.message === "string" && !err.message.includes("[browser-env] browser log")) {
      if (text.includes("-- chromium log --")) {
        err.message += `\n${saved ? `[browser-env] browser log (${saved}):` : "[browser-env] browser log:"}\n${text}`;
      } else if (saved) {
        err.message += `\n[browser-env] browser log (${saved})`;
      }
    }
    return err;
  };
  const launchWithIso = async (fn, options, closeEvent = "disconnected") => {
    const { launchOpts, iso } = prepareLaunch(options);
    try {
      const b = await withSlot(() => fn(launchOpts, iso), closeEvent);
      return { browser: b, iso };
    } catch (err) {
      attachLaunchFailureLog(err, iso);
      iso?.cleanup();
      throw err;
    }
  };
  const wrapBrowser = (initial, initialIso, target, options) => {
    if (!initial || typeof initial.newContext !== "function" || typeof initial.isConnected !== "function" || typeof initial.close !== "function") {
      initialIso?.cleanup();
      return initial;
    }
    let current = initial;
    let currentIso = initialIso;
    let currentCollector = capturePlaywrightLogsCollector(initial);
    let callerClosed = false;
    let closing = false;
    let activeCloseCount = 0;
    let crashHandledForCurrent = false;
    let lastCrashInfo = null;
    let relaunches = 0;
    let relaunching = null;
    const handleDisconnect = (b, iso, collector) => {
      if (b !== current) {
        iso?.cleanup();
        return;
      }
      if (closing) {
        // Defer cleanup until close()/closeBrowser() settles so browser.log stays intact on rejection/timeout.
        return;
      }
      if (callerClosed) {
        iso?.cleanup();
        return;
      }
      if (!crashHandledForCurrent) {
        crashHandledForCurrent = true;
        lastCrashInfo = surfaceCrash(iso, b, [], collector);
      }
      iso?.cleanup();
    };
    const bindDisconnect = (b, iso, collector) => {
      if (typeof b?.on === "function") b.on("disconnected", () => handleDisconnect(b, iso, collector));
    };
    bindDisconnect(initial, initialIso, currentCollector);
    const ensureConnected = async () => {
      if (callerClosed || current.isConnected()) return current;
      if (relaunches >= maxCrashRelaunches) return current;
      if (!relaunching) {
        relaunches++;
        console.warn(`[browser-env] browser disconnected unexpectedly; relaunching (${relaunches}/${maxCrashRelaunches})`);
        relaunching = launchWithIso((o) => target.launch(o), options)
          .then(({ browser: next, iso: nextIso }) => {
            if (callerClosed) {
              void next.close?.().catch(() => {});
              nextIso?.cleanup();
              return current;
            }
            const oldIso = currentIso;
            const nextCollector = capturePlaywrightLogsCollector(next);
            current = next;
            currentIso = nextIso;
            currentCollector = nextCollector;
            crashHandledForCurrent = false;
            bindDisconnect(next, nextIso, nextCollector);
            oldIso?.cleanup();
            return next;
          })
          .finally(() => { relaunching = null; });
      }
      return relaunching;
    };
    const wrapContext = (ctx) => {
      if (!ctx || typeof ctx !== "object" || typeof ctx.browser !== "function") return ctx;
      return new Proxy(ctx, {
        get(t, prop) {
          if (prop === "browser") return () => proxy;
          const v = Reflect.get(t, prop, t);
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    };
    const beginClose = () => {
      callerClosed = true;
      closing = true;
      activeCloseCount++;
      const closeIso = currentIso;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        activeCloseCount--;
        if (activeCloseCount === 0) {
          closing = false;
          closeIso?.cleanup();
        }
      };
    };
    const proxy = new Proxy(initial, {
      get(_t, p) {
        if (p === RAW_BROWSER) return current;
        if (p === MARK_BROWSER_CLOSED) return () => { callerClosed = true; closing = true; };
        if (p === BEGIN_BROWSER_CLOSE) return beginClose;
        if (p === CLEANUP_BROWSER_ISOLATION) return () => {
          if (activeCloseCount > 0) return;
          closing = false;
          currentIso?.cleanup();
        };
        if (p === CONSUME_BROWSER_CRASH_LOG) return ({ extraLogs = [], warn = false, reason = "" } = {}) => {
          if (lastCrashInfo) {
            const info = lastCrashInfo;
            lastCrashInfo = null;
            if (warn && info.full && !info.warned) {
              info.warned = true;
              console.warn(info.full);
            }
            return info;
          }
          if (!crashHandledForCurrent && currentIso) {
            if (warn) {
              const info = surfaceCrash(currentIso, current, extraLogs, currentCollector, reason || "browser log");
              if (info) {
                crashHandledForCurrent = true;
                return info;
              }
              return null;
            }
            const recentLogs = [...getPlaywrightRecentLogs(current, currentCollector), ...extraLogs];
            const text = formatBrowserCrashLog({
              logFile: currentIso.logFile,
              isoDir: currentIso.isoDir,
              isoId: currentIso.isoId,
              recentLogs,
            });
            if (text) {
              crashHandledForCurrent = true;
              const saved = persistBrowserCrashLog(text);
              const full = `${saved ? `[browser-env] ${reason || "browser log"} (${saved}):` : `[browser-env] ${reason || "browser log"}:`}\n${text}`;
              return { text, saved, full, warned: false };
            }
          }
          return null;
        };
        if (p === "close" || p === Symbol.asyncDispose) {
          const fn = Reflect.get(current, p, current);
          if (typeof fn !== "function") return fn;
          return async (...a) => {
            const closeIso = currentIso;
            const closeBrowserRef = current;
            const closeCollector = currentCollector;
            const endClose = beginClose();
            try {
              return await fn.apply(closeBrowserRef, a);
            } catch (err) {
              if (!crashHandledForCurrent) {
                const info = surfaceCrash(closeIso, closeBrowserRef, extractErrorLogLines(err), closeCollector, "browser.close failed");
                if (info) {
                  crashHandledForCurrent = true;
                  lastCrashInfo = info;
                }
              }
              throw err;
            } finally {
              endClose();
            }
          };
        }
        if (p === "newContext") return async (...a) => {
          const active = await ensureConnected();
          return wrapContext(await active.newContext(...a));
        };
        const v = Reflect.get(current, p, current);
        return typeof v === "function" ? v.bind(current) : v;
      },
    });
    return proxy;
  };
  const bindIsolatedClose = (res, iso) => {
    if (!iso) return res;
    if (!res || typeof res !== "object" || typeof res.on !== "function") {
      iso.cleanup();
      return res;
    }
    let callerClosed = false;
    let closing = false;
    let activeCloseCount = 0;
    let crashHandled = false;
    let lastCrashInfo = null;
    const collector = capturePlaywrightLogsCollector(res);
    const stderrCapture = attachStderrCapture(res);
    const consumeCrashLog = ({ extraLogs = [], warn = false, reason = "" } = {}) => {
      if (lastCrashInfo) {
        const info = lastCrashInfo;
        lastCrashInfo = null;
        if (warn && info.full && !info.warned) {
          info.warned = true;
          console.warn(info.full);
        }
        return info;
      }
      if (!crashHandled) {
        const mergedLogs = [...stderrCapture.getLines(), ...extraLogs];
        if (warn) {
          const info = surfaceCrash(iso, res, mergedLogs, collector, reason || "browser log");
          if (info) {
            crashHandled = true;
            return info;
          }
          return null;
        }
        const recentLogs = [...getPlaywrightRecentLogs(res, collector), ...mergedLogs];
        const text = formatBrowserCrashLog({
          logFile: iso.logFile,
          isoDir: iso.isoDir,
          isoId: iso.isoId,
          recentLogs,
        });
        if (text) {
          crashHandled = true;
          const saved = persistBrowserCrashLog(text);
          const full = `${saved ? `[browser-env] ${reason || "browser log"} (${saved}):` : `[browser-env] ${reason || "browser log"}:`}\n${text}`;
          return { text, saved, full, warned: false };
        }
      }
      return null;
    };
    res.on("close", () => {
      const captured = stderrCapture.getLines();
      if (closing) {
        // Defer detach/cleanup until close()/kill() settles so diagnostics remain intact on rejection/timeout.
        return;
      }
      stderrCapture.detach();
      if (!callerClosed && !crashHandled) {
        crashHandled = true;
        lastCrashInfo = surfaceCrash(iso, res, captured, collector);
      }
      iso.cleanup();
    });
    const beginClose = () => {
      callerClosed = true;
      closing = true;
      activeCloseCount++;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        activeCloseCount--;
        if (activeCloseCount === 0) {
          closing = false;
          stderrCapture.detach();
          iso.cleanup();
        }
      };
    };
    return new Proxy(res, {
      get(t, p) {
        if (p === RAW_BROWSER) return t;
        if (p === MARK_BROWSER_CLOSED) return () => { callerClosed = true; closing = true; };
        if (p === BEGIN_BROWSER_CLOSE) return beginClose;
        if (p === CLEANUP_BROWSER_ISOLATION) return () => {
          if (activeCloseCount > 0) return;
          closing = false;
          stderrCapture.detach();
          iso.cleanup();
        };
        if (p === CONSUME_BROWSER_CRASH_LOG) return consumeCrashLog;
        if (p === "close" || p === "kill" || p === Symbol.asyncDispose) {
          const fn = Reflect.get(t, p, t);
          if (typeof fn !== "function") return fn;
          return async (...a) => {
            const endClose = beginClose();
            try {
              return await fn.apply(t, a);
            } catch (err) {
              if (!crashHandled) {
                const reason = p === "kill" ? "browser.kill failed" : "browser.close failed";
                const info = surfaceCrash(iso, res, [...stderrCapture.getLines(), ...extractErrorLogLines(err)], collector, reason);
                if (info) {
                  crashHandled = true;
                  lastCrashInfo = info;
                }
              }
              throw err;
            } finally {
              endClose();
            }
          };
        }
        const v = Reflect.get(t, p, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  };
  const wrappedChromium = new Proxy(mod.chromium, {
    get(target, prop) {
      if (prop === "executablePath" && exe) return () => exe;
      if (prop === "launch") return async (options) => {
        const { browser, iso } = await launchWithIso((o) => target.launch(o), options, "disconnected");
        return wrapBrowser(browser, iso, target, options);
      };
      if (prop === "launchPersistentContext") return async (userDataDir, options) => {
        const { browser, iso } = await launchWithIso(
          (o, curIso) => target.launchPersistentContext(curIso ? curIso.resolveUserDataDir(userDataDir) : userDataDir, o),
          options,
          "close",
        );
        return bindIsolatedClose(browser, iso);
      };
      if (prop === "launchServer") return async (options) => {
        const { browser, iso } = await launchWithIso((o) => target.launchServer(o), options, "close");
        return bindIsolatedClose(browser, iso);
      };
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return new Proxy(mod, {
    get(target, prop) {
      if (prop === "chromium") return wrappedChromium;
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** { mod, from } for the first candidate that loads, or null. `load` is injectable for tests (and skips the TMPDIR hook). */
export function resolvePlaywrightInfo({ load, ...opts } = {}) {
  const real = !load;
  load ??= (c) => require2(c);
  for (const c of playwrightCandidates(opts)) {
    let mod;
    try { mod = load(c); } catch { continue; }
    if (real) {
      const exe = findBrowser({ env: opts.env });
      applySnapSafeTmpdir(exe, { env: opts.env ?? process.env, targetEnv: process.env });
      mod = withDefaultBrowserExecutable(mod, { exe });
    }
    return { mod, from: c };
  }
  return null;
}

/**
 * The npx-cache scan is opt-in (`{ npx: true }`): scripts (ui-clicks, ui-overlap) and agents pass it. The default, used
 * by the test suite, excludes it so a stray npx cache cannot flip browser-gated tests from skip to run (a snap Chromium
 * cannot launch in our tmp profile dirs and fails them). Tests still run when PLAYWRIGHT_DIR, repo node_modules or the
 * durable dir has Playwright.
 */
export function resolvePlaywright(opts) {
  return resolvePlaywrightInfo(opts)?.mod ?? null;
}

/** Why browser-gated tests cannot run, or false when they can. Used for a loud, counted skip. */
export function browserSkipReason({ pw, exe }) {
  if (pw && exe) return false;
  const parts = [];
  if (!pw) parts.push(`no Playwright found (set PLAYWRIGHT_DIR, or run: ${PLAYWRIGHT_INSTALL_CMD})`);
  if (!exe) parts.push("no Chromium/Chrome/Edge found (set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)");
  return parts.join("; ");
}

/** Newest mtime (ms) among the given files and, for directories, every file beneath them. 0 when none exist. */
export function newestMtime(paths) {
  let newest = 0;
  const stack = [...paths];
  while (stack.length) {
    const p = stack.pop();
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (st.isDirectory()) {
      let entries;
      try { entries = fs.readdirSync(p); } catch { continue; }
      for (const e of entries) stack.push(path.join(p, e));
    } else if (st.mtimeMs > newest) {
      newest = st.mtimeMs;
    }
  }
  return newest;
}

/** vite.config.* files at the repo root (vite.config.ts / .js / .mts / .mjs / .cjs). */
function viteConfigPaths(repoRoot) {
  let entries;
  try { entries = fs.readdirSync(repoRoot); } catch { return []; }
  return entries.filter((e) => /^vite\.config\./.test(e)).map((e) => path.join(repoRoot, e));
}

// ── dist build coordination ──────────────────────────────────────────────────
const PROCESS_START = Date.now();
const LOCK_POLL_MS = 250;
export const LOCK_WAIT_MS = 5 * 60 * 1000;   // cap on waiting for a build to finish
const LOCK_STALE_MS = 10 * 60 * 1000; // a lock older than this (or a dead holder) is reclaimed

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lockPath = (repoRoot) => path.join(repoRoot, ".dist-build.lock");
const stampPath = (repoRoot) => path.join(repoRoot, "dist", ".build-stamp");

/** Newest mtime among the UI sources (src/ tree, index.html, vite.config.*). */
function sourceMtime(repoRoot) {
  return newestMtime([path.join(repoRoot, "index.html"), path.join(repoRoot, "src"), ...viteConfigPaths(repoRoot)]);
}

function readLock(repoRoot) {
  try { return JSON.parse(fs.readFileSync(lockPath(repoRoot), "utf8")); } catch { return null; }
}

function readStamp(repoRoot) {
  try { return JSON.parse(fs.readFileSync(stampPath(repoRoot), "utf8")); } catch { return null; }
}

function writeStamp(repoRoot, srcMtime) {
  fs.mkdirSync(path.dirname(stampPath(repoRoot)), { recursive: true });
  fs.writeFileSync(stampPath(repoRoot), JSON.stringify({ srcMtime, builtAt: Date.now(), pid: process.pid }));
}

function processAlive(pid) {
  if (!Number.isInteger(pid)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function isLockStale(lock, now = Date.now()) {
  if (!lock) return false;
  if (Number.isInteger(lock.pid) && !processAlive(lock.pid)) return true;
  return now - (lock.startedAt ?? 0) > LOCK_STALE_MS;
}

/** Atomically create the lock (wx = fail if it exists). Returns false when another process holds it. */
function acquireLock(repoRoot) {
  let fd;
  try {
    fd = fs.openSync(lockPath(repoRoot), "wx");
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
  try {
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/** Re-read before deleting: only remove a lock this process still owns, never a successor's. */
function releaseLock(repoRoot) {
  const lock = readLock(repoRoot);
  if (lock && lock.pid === process.pid) {
    try { fs.rmSync(lockPath(repoRoot), { force: true }); } catch {}
  }
}

/** Wait until the lock is gone (or reclaim a stale one). Throws after the shared deadline. */
async function waitForLock(repoRoot, { deadline, pollMs = LOCK_POLL_MS }) {
  for (;;) {
    const lock = readLock(repoRoot);
    if (!lock) return;
    if (isLockStale(lock)) {
      // Re-read before reclaiming: a live holder may have replaced the lock we just saw.
      const re = readLock(repoRoot);
      if (re && re.pid === lock.pid && re.startedAt === lock.startedAt && isLockStale(re)) {
        try { fs.rmSync(lockPath(repoRoot), { force: true }); } catch {}
        return;
      }
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for dist build lock: ${lockPath(repoRoot)}`);
    await sleep(pollMs);
  }
}

/**
 * Whether dist/ needs a (re)build: missing dist/index.html or stamp, a forced rebuild honoured only
 * when the last build predates this run (runStart), or any source newer than the stamped source mtime.
 */
export function distNeedsBuild({ repoRoot = REPO_ROOT, override = process.env.UI_OVERLAP_REBUILD, runStart = PROCESS_START } = {}) {
  const distIndex = path.join(repoRoot, "dist", "index.html");
  const stamp = readStamp(repoRoot);
  if (!fs.existsSync(distIndex) || !stamp) return true;
  if (override === "1" && (stamp.builtAt ?? 0) < runStart) return true;
  return sourceMtime(repoRoot) > (stamp.srcMtime ?? 0);
}

export const VITE_BUILD_MS = 150 * 1000; // under the click tests' 180s timeout, so the build and its lock die before the test gives up; // a hung build would hold .dist-build.lock and its own caller forever
async function runViteBuild(repoRoot) {
  const viteBin = path.join(repoRoot, "node_modules", "vite", "bin", "vite.js");
  // Solid952 M2: build into a build-specific stage dir; only a stage with its own non-empty index.html replaces dist/.
  const stage = makeStageDir(repoRoot);
  try {
    await runViteInto(repoRoot, viteBin, stage);
    promoteStage(repoRoot, stage);
  } finally {
    discardStage(stage);
  }
}
async function runViteInto(repoRoot, viteBin, stage) {
  await new Promise((res, rej) => {
    const child = spawn(process.execPath, [viteBin, "build", "--outDir", stage], { cwd: repoRoot, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr?.on("data", (d) => (err += String(d)));
    const killer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} child.stderr?.destroy(); rej(new Error(`vite build timed out after ${VITE_BUILD_MS}ms`)); }, VITE_BUILD_MS);
    killer.unref?.();
    child.on("error", (e) => { clearTimeout(killer); rej(e); });
    child.on("exit", (code) => { clearTimeout(killer); if (code === 0) res(); else rej(new Error(`vite build failed:\n${err.slice(0, 3000)}`)); });
  });
}

/**
 * Ensure dist/ is built and current, coordinating across processes with a lock file:
 *  1. wait for any in-flight build (or reclaim a stale lock: dead pid / older than 10 min);
 *  2. re-check freshness, then build under the lock only if still needed;
 *  3. write dist/.build-stamp (the source mtime it built from) so waiters see a completed build.
 * UI_OVERLAP_REBUILD=1 forces at most one rebuild per run: it is honoured only when the existing
 * stamp is older than this process's start (PROCESS_START), so parallel test processes share one rebuild.
 */
export async function ensureDist({ repoRoot = REPO_ROOT, override = process.env.UI_OVERLAP_REBUILD, build = runViteBuild, runStart = PROCESS_START, lockWaitMs = LOCK_WAIT_MS, pollMs = LOCK_POLL_MS } = {}) {
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    await waitForLock(repoRoot, { deadline, pollMs });
    if (!distNeedsBuild({ repoRoot, override, runStart })) return;
    if (!acquireLock(repoRoot)) continue; // lost the race: wait for the winner, then re-check
    try {
      if (!distNeedsBuild({ repoRoot, override, runStart })) return; // another process built while we waited
      const builtSrcMtime = sourceMtime(repoRoot);
      // Solid952 M2: `build` (runViteBuild) promotes only a stage dir holding its own non-empty index.html and throws
      // EMPTY_BUILD_ERROR otherwise, so a concurrent writer of dist/index.html cannot mask an empty build. Never stamp then.
      await build(repoRoot);
      // Backstop for an injected build that claims success: dist/index.html must exist.
      const distIndex = path.join(repoRoot, "dist", "index.html");
      if (!fs.existsSync(distIndex)) throw new Error(`${EMPTY_BUILD_ERROR} (${distIndex} is missing); check vite.config.ts and the server modules it imports (a top-level await there makes vite exit silently)`);
      writeStamp(repoRoot, builtSrcMtime);
      return;
    } finally {
      releaseLock(repoRoot);
    }
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".png": "image/png", ".ico": "image/x-icon", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json",
  ".txt": "text/plain", ".woff": "font/woff", ".woff2": "font/woff2",
};

export async function serveDist() {
  const distDir = path.join(REPO_ROOT, "dist");
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    let filePath = path.join(distDir, pathname === "/" ? "index.html" : pathname);
    let isFile = false;
    try { isFile = fs.statSync(filePath).isFile(); } catch {}
    if (!isFile) filePath = path.join(distDir, "index.html");
    res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
    fs.createReadStream(filePath).on("error", () => { res.statusCode = 404; res.end("Not found"); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => closeServer(server) };
}

export const DEFAULT_LAUNCH_TIMEOUT_MS = 45_000;
export const DEFAULT_STEP_TIMEOUT_MS = 30_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
export const DEFAULT_WORK_TIMEOUT_MS = 120_000;

export function resolveWorkTimeoutMs({ workTimeoutMs, chromium } = {}) {
  const isRealBrowser = typeof chromium?.name === "function";
  return workTimeoutMs ?? (isRealBrowser && inTestContext() ? DEFAULT_WORK_TIMEOUT_MS : 0);
}

/**
 * Run `work` (a promise or thunk) under a hard deadline and optional AbortSignal, rejecting with an error
 * naming `label`. Late rejections after a timeout/abort are swallowed so they never crash the process.
 */
export async function withStepTimeout(label, work, timeoutMs = DEFAULT_STEP_TIMEOUT_MS, { signal } = {}) {
  const reasonOf = (s) => s?.reason?.message ?? s?.reason ?? "aborted";
  if (signal?.aborted) {
    if (work && typeof work.catch === "function") work.catch(() => {});
    throw new Error(`${label} aborted (${reasonOf(signal)})`);
  }
  const p = Promise.resolve().then(typeof work === "function" ? work : () => work);
  let timer = null;
  let onAbort = null;
  try {
    return await Promise.race([
      p,
      new Promise((_, rej) => {
        timer = setTimeout(() => {
          p.catch(() => {});
          rej(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (signal) {
          onAbort = () => {
            p.catch(() => {});
            rej(new Error(`${label} aborted (${reasonOf(signal)})`));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Close an http.Server promptly, destroying idle + active keep-alive connections and unref'ing the handle. */
export async function closeServer(server, timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS) {
  if (!server) return;
  const drop = () => {
    try { server.closeIdleConnections?.(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    try { server.unref?.(); } catch {}
  };
  drop();
  if (!server.listening) return;
  await withStepTimeout(
    "server.close",
    () => new Promise((r) => {
      try { server.close(() => r()); } catch { r(); }
      drop();
    }),
    timeoutMs,
  ).catch(() => {});
}

function activeChildHandles() {
  if (typeof process._getActiveHandles !== "function") return new Set();
  return new Set(process._getActiveHandles().filter((h) => h && Number.isInteger(h.pid) && typeof h.kill === "function"));
}

function forceKillProc(proc) {
  if (!proc) return;
  const pid = proc.pid;
  if (Number.isInteger(pid) && pid > 0) {
    if (process.platform !== "win32") {
      try { process.kill(-pid, "SIGKILL"); } catch {}
    }
    try { process.kill(pid, "SIGKILL"); } catch {}
    if (process.platform === "win32" || processAlive(pid)) {
      killTree(pid);
    }
  }
  for (const s of proc.stdio ?? []) {
    try { s?.destroy?.(); } catch {}
  }
  try { proc.unref?.(); } catch {}
}

/**
 * Close a Playwright browser within `timeoutMs`, falling back (or jumping straight when `force` is true)
 * to killing the underlying Chromium child process group/tree and releasing its stdio handles.
 * Playwright's client Browser has no `.process()` method, so we also inspect its internal `browserProcess`
 * and any new ChildProcess handles captured across `chromium.launch`.
 */
export async function closeBrowser(browser, { timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS, force = false, extraProcs = [] } = {}) {
  const endClose = browser?.[BEGIN_BROWSER_CLOSE]?.();
  if (!endClose) browser?.[MARK_BROWSER_CLOSED]?.();
  const target = browser?.[RAW_BROWSER] ?? browser;
  if (!target && !extraProcs.length) {
    endClose?.();
    return;
  }
  // A disposed Playwright channel can throw while resolving its internal process handle.
  // Keep the captured child handles available even when either lookup fails.
  let bp;
  let proc;
  try { bp = target?._connection?.toImpl?.(target)?.options?.browserProcess; } catch {}
  try { proc = target?.process?.(); } catch {}
  const direct = [proc, bp?.process].filter(Boolean);
  const procs = [...new Set(direct.length ? direct : extraProcs.filter(Boolean))];
  try {
    if ((!force || (!bp && !procs.length)) && target?.close) {
      try {
        await withStepTimeout("browser.close", () => target.close(), force ? Math.min(timeoutMs, 250) : timeoutMs);
        for (const p of procs) { try { p.unref?.(); } catch {} }
        return;
      } catch (closeErr) {
        const extraLogs = closeErr
          ? String(closeErr?.message ?? closeErr).split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean)
          : [];
        browser?.[CONSUME_BROWSER_CRASH_LOG]?.({
          extraLogs,
          warn: true,
          reason: "browser.close failed",
        });
      }
    }
    if (bp?.kill) {
      await withStepTimeout("browserProcess.kill", () => bp.kill(), Math.min(timeoutMs, 1000)).catch(() => {});
    }
    for (const p of procs) forceKillProc(p);
  } finally {
    if (endClose) endClose();
    else browser?.[CLEANUP_BROWSER_ISOLATION]?.();
  }
}

/**
 * Run a browser test body with bounded setup/step deadlines and immediate teardown on error, step timeout,
 * or `signal` abort (e.g. `t.signal` when `node:test` times out while a Playwright await is still pending).
 */
export async function withBrowserSession({
  signal,
  chromium,
  exe = findBrowser(),
  headless = true,
  args = ["--no-sandbox"],
  ensure = ensureDist,
  serve = serveDist,
  lockWaitMs = LOCK_WAIT_MS,
  ensureTimeoutMs,
  launchTimeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS,
  stepTimeoutMs = DEFAULT_STEP_TIMEOUT_MS,
  closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
  slotWaitMs = BROWSER_SLOT_WAIT_MS,
  workTimeoutMs,
} = {}, fn) {
  let server = null;
  let baseUrl = "";
  let forceClose = false;
  let attempt;
  let firstPageFailure;
  let workTimer = null;
  let workController = null;
  let sessionSignal = signal;
  let serverCleanup;
  const closeAttempt = (current, force) => {
    if (!current) return;
    if (force) {
      current.forcedCleanup ??= closeBrowser(current.browser, { timeoutMs: closeTimeoutMs, force, extraProcs: current.captureNewKids() });
      return current.forcedCleanup;
    }
    current.gracefulCleanup ??= closeBrowser(current.browser, { timeoutMs: closeTimeoutMs, force, extraProcs: current.captureNewKids() });
    return current.gracefulCleanup;
  };
  const teardown = (force = false) => {
    serverCleanup ??= closeServer(server, closeTimeoutMs);
    return Promise.all([serverCleanup, closeAttempt(attempt, force)]);
  };

  const onAbort = () => {
    forceClose = true;
    void teardown(true);
  };
  if (signal) {
    if (signal.aborted) throw new Error(`browser session aborted (${signal.reason?.message ?? signal.reason ?? "aborted"})`);
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const step = async (label, work, ms = stepTimeoutMs) => {
    try {
      return await withStepTimeout(label, work, ms, { signal: sessionSignal });
    } catch (err) {
      if (/timed out after \d+ms|aborted/.test(String(err?.message ?? ""))) forceClose = true;
      throw err;
    }
  };
  const launch = async (slot) => {
    const preLaunchKids = activeChildHandles();
    const spawnedKids = new Set();
    const current = {
      slot,
      captureNewKids() {
        for (const h of activeChildHandles()) {
          if (!preLaunchKids.has(h)) spawnedKids.add(h);
        }
        return [...spawnedKids];
      },
    };
    attempt = current;
    const launchPromise = Promise.resolve().then(() => runWithSlotHeld(() =>
      chromium.launch(withHeadlessGpuFlag({ executablePath: exe, headless, args, timeout: launchTimeoutMs })),
    ));
    launchPromise.then(
      (browser) => {
        if (forceClose || sessionSignal?.aborted) {
          void closeBrowser(browser, { timeoutMs: closeTimeoutMs, force: true, extraProcs: current.captureNewKids() });
        }
      },
      () => {},
    );
    current.browser = await step("chromium.launch", () => launchPromise, launchTimeoutMs + 2_000);
    current.captureNewKids();
  };

  try {
    if (ensure) {
      await step("ensureDist", () => ensure({ lockWaitMs }), ensureTimeoutMs ?? lockWaitMs + VITE_BUILD_MS + 5_000);
    }
    if (serve) {
      const served = await step("serveDist", () => serve(), stepTimeoutMs);
      server = served?.server ?? null;
      baseUrl = served?.baseUrl ?? "";
    }
    applySnapSafeTmpdir(exe);
    // Only a real Playwright BrowserType queues: the hang-guard tests inject fakes under 2s deadlines that a queue wait would eat.
    const isRealBrowser = typeof chromium?.name === "function";
    const effectiveWorkTimeoutMs = resolveWorkTimeoutMs({ workTimeoutMs, chromium });
    // The initial queue stays outside the work deadline. Retry acquisition shares the running work deadline.
    const slot = isRealBrowser ? await acquireBrowserSlot({ signal, waitMs: slotWaitMs }) : null;
    if (signal?.aborted) {
      slot?.release();
      signal.throwIfAborted();
    }
    if (effectiveWorkTimeoutMs > 0) {
      workController = new AbortController();
      workTimer = setTimeout(() => {
        workController.abort(new Error(`browser session timed out after ${effectiveWorkTimeoutMs}ms`));
      }, effectiveWorkTimeoutMs);
      workTimer.unref?.();
      workController.signal.addEventListener("abort", onAbort, { once: true });
      sessionSignal = signal ? AbortSignal.any([signal, workController.signal]) : workController.signal;
    }
    await launch(slot);

    let startupOnly = isRealBrowser && inTestContext();
    let pageRequested = false;
    let restarting;
    const restartBrowser = async (failed) => {
      await closeAttempt(failed, true);
      failed.slot?.release();
      sessionSignal?.throwIfAborted();
      const nextSlot = await acquireBrowserSlot({ signal: sessionSignal, waitMs: slotWaitMs, throwOnTimeout: true });
      if (sessionSignal?.aborted) {
        nextSlot.release();
        sessionSignal.throwIfAborted();
      }
      forceClose = false;
      await launch(nextSlot);
    };
    const openPage = async ({
      label = "openPage",
      contextOptions = {},
      initScript,
      routes = installRoutes,
      routeHandlers = [],
      url = baseUrl ? `${baseUrl}/?demo=1` : null,
      waitUntil = "domcontentloaded",
      defaultTimeout = stepTimeoutMs,
    } = {}) => {
      // Caller-provided route setup can run arbitrary code. Only replay built-in setup and registrations.
      if (pageRequested || (routes && routes !== installRoutes)) startupOnly = false;
      pageRequested = true;
      if (restarting) await restarting;
      let retried = false;
      const pageLabel = `${label}: context.newPage`;
      for (;;) {
        const current = attempt;
        const context = await step(`${label}: browser.newContext`, () => current.browser.newContext(contextOptions));
        let pageStartedAt;
        try {
          context.setDefaultTimeout?.(defaultTimeout);
          context.setDefaultNavigationTimeout?.(defaultTimeout);
          if (initScript) await step(`${label}: context.addInitScript`, () => context.addInitScript(initScript));
          if (routes) await step(`${label}: installRoutes`, () => routes(context));
          for (const [pattern, handler] of routeHandlers) {
            await step(`${label}: context.route(${pattern})`, () => context.route(pattern, handler));
          }
          pageStartedAt = performance.now();
          const page = await step(pageLabel, () => context.newPage());
          pageStartedAt = undefined;
          if (retried) firstPageFailure = undefined;
          startupOnly = false;
          page.setDefaultTimeout?.(defaultTimeout);
          page.setDefaultNavigationTimeout?.(defaultTimeout);
          if (url) await step(`${label}: page.goto`, () => page.goto(url, { waitUntil, timeout: defaultTimeout }));
          return { context, page };
        } catch (err) {
          const pageTimeout = err?.message === `${pageLabel} timed out after ${stepTimeoutMs}ms`
            || (err?.name === "TimeoutError" && /^context\.newPage: Timeout \d+ms exceeded/.test(err.message));
          const retryable = startupOnly && pageStartedAt !== undefined && pageTimeout && !sessionSignal?.aborted;
          if (retryable) {
            const elapsedMs = Math.round(performance.now() - pageStartedAt);
            firstPageFailure = {
              error: err,
              details: `slot ${current.slot?.slot ?? -1}, context.newPage elapsed ${elapsedMs}ms: ${err.stack ?? err.message}`,
            };
          }
          // Closing the failed context also closes any page that appeared after the deadline.
          await withStepTimeout(`${label}: context.close`, () => context.close?.(), closeTimeoutMs).catch(() => {});
          if (!retryable || !startupOnly || sessionSignal?.aborted) throw err;
          startupOnly = false;
          retried = true;
          console.warn(`[browser-session] retrying page startup once; ${firstPageFailure.details}`);
          restarting = restartBrowser(current);
          await restarting;
        }
      }
    };

    const runBody = () => fn({
      // A caller using the browser or running a step directly may already have test work in progress.
      get browser() { startupOnly = false; return attempt.browser; },
      server,
      baseUrl,
      step(...args) { startupOnly = false; return step(...args); },
      openPage,
    });
    if (!workController) {
      return await runBody();
    }
    const fnPromise = Promise.resolve().then(runBody);
    fnPromise.catch(() => {});
    return await new Promise((resolve, reject) => {
      const onWorkAbort = () => {
        forceClose = true;
        reject(workController.signal.reason ?? new Error(`browser session timed out after ${effectiveWorkTimeoutMs}ms`));
      };
      if (workController.signal.aborted) {
        onWorkAbort();
        return;
      }
      workController.signal.addEventListener("abort", onWorkAbort, { once: true });
      fnPromise.then(
        (v) => { workController.signal.removeEventListener("abort", onWorkAbort); resolve(v); },
        (e) => { workController.signal.removeEventListener("abort", onWorkAbort); reject(e); },
      );
    });
  } catch (err) {
    const browser = attempt?.browser;
    if (browser && isBrowserClosedError(err)) {
      const info = browser?.[CONSUME_BROWSER_CRASH_LOG]?.();
      if (info?.full && err && typeof err === "object" && typeof err.message === "string" && !err.message.includes("-- chromium log --") && !err.message.includes("-- playwright browser stderr --")) {
        err.message += `\n${info.full}`;
      }
    }
    if (firstPageFailure) {
      const errors = new Set([firstPageFailure.error, err]);
      throw new AggregateError(errors, `${err?.message ?? err}\nFirst page startup failure: ${firstPageFailure.details}`);
    }
    throw err;
  } finally {
    if (workTimer) clearTimeout(workTimer);
    if (workController) workController.signal.removeEventListener("abort", onAbort);
    if (signal) signal.removeEventListener("abort", onAbort);
    try {
      await teardown(forceClose || !!sessionSignal?.aborted);
    } finally {
      attempt?.slot?.release();
    }
  }
}

/** Route mocks: teams registry, /health with exposed LAN IPs (EXPOSED banner), everything else {ok:true}. */
export async function installRoutes(context) {
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    if (/\.(woff2?|ttf|otf|eot)(\?|$)/i.test(p)) return route.fulfill({ status: 200, contentType: "font/woff2", body: "" });
    if (p === "/api/teams" && req.method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TEAMS_REGISTRY) });
    if (p === "/__vibesquad/health") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, lanEnabled: true, exposedIps: ["192.168.1.20", "100.64.0.5"], configWarnings: [] }) });
    }
    if (p === "/__vibesquad/decisions" && req.method() === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items: [] }) });
    }
    if (p === "/__vibesquad/proposals/find" && req.method() === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items: [] }) });
    }
    if (p === "/__vibesquad/timeline-promises" && req.method() === "GET") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ promises: [] }) });
    }
    if (p.startsWith("/__vibesquad/")) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    return route.continue();
  });
}
