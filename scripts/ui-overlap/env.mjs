// Shared harness for the overlap guard: Playwright/Edge resolution, dist build, static server, API mocks.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  findBrowser,
  isStageDirOwnerAlive,
  SNAP_OWNER_PID_FILE,
  SNAP_RUN_MAX_AGE_MS,
  SNAP_RUN_PREFIX,
  snapSafeTmpdir,
} from "../../runner/browser-env.mjs";
import { killTree } from "../orphan-guard.mjs";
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

/**
 * A per-process temp dir under `base`, removed when the process exits (pass, fail or process.exit). A SIGKILLed run leaves its
 * dir behind, so dirs older than maxAgeMs (and without a live owner PID) are swept first.
 */
export function snapRunDir(base, { now = Date.now(), maxAgeMs = SNAP_RUN_MAX_AGE_MS, onExit = (fn) => process.on("exit", fn), ownerPid = process.pid } = {}) {
  const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch {} };
  for (const e of fs.readdirSync(base, { withFileTypes: true })) {
    if (!e.isDirectory() || !e.name.startsWith(SNAP_RUN_PREFIX)) continue;
    const p = path.join(base, e.name);
    if (isStageDirOwnerAlive(p)) continue;
    try { if (now - fs.statSync(p).mtimeMs > maxAgeMs) rm(p); } catch {}
  }
  const dir = fs.mkdtempSync(path.join(base, SNAP_RUN_PREFIX));
  if (Number.isInteger(ownerPid) && ownerPid > 0) {
    try { fs.writeFileSync(path.join(dir, SNAP_OWNER_PID_FILE), `${ownerPid}\n`, { mode: 0o600 }); } catch {}
  }
  onExit(() => rm(dir));
  return dir;
}

/** Point TMPDIR at a snap-visible dir when the browser we will launch needs it. */
function applySnapSafeTmpdir(exe = findBrowser()) {
  try {
    const dir = snapSafeTmpdir({ exe });
    if (dir) process.env.TMPDIR = dir === "/tmp" ? dir : snapRunDir(dir);
  } catch {}
}

const RAW_BROWSER = Symbol("vsRawBrowser");
const MARK_BROWSER_CLOSED = Symbol("vsMarkBrowserClosed");
export const MAX_CRASH_RELAUNCHES = 2;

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
 * Wrap a loaded Playwright module so plain `chromium.launch()` / `launchPersistentContext()` / `launchServer()` and
 * `chromium.executablePath()` default to the resolved host/snap-safe `exe` instead of Playwright's cached binary under
 * `~/.cache/ms-playwright` (idea-3031). Explicit `executablePath` or `channel` options are always respected.
 * idea-3395 / idea-2924: headless launches also get `--disable-gpu`, and a shared `Browser` that disconnects unexpectedly
 * (not via `browser.close()`) relaunches once for the next `newContext()` call (capped at MAX_CRASH_RELAUNCHES), so one
 * crash or wedged page does not cascade into every remaining test in the file while the failing test still surfaces.
 */
export function withDefaultBrowserExecutable(mod, { exe = findBrowser(), applyTmpdir = applySnapSafeTmpdir, maxCrashRelaunches = MAX_CRASH_RELAUNCHES } = {}) {
  if (!exe || !mod?.chromium || typeof mod.chromium.launch !== "function") return mod;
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
  const injectExe = (options) => {
    const opts = options ?? {};
    const resolvedExe = opts.executablePath ?? (opts.channel ? undefined : exe);
    if (resolvedExe && applyTmpdir) applyTmpdir(resolvedExe);
    const withExe = resolvedExe && opts.executablePath === undefined ? { ...opts, executablePath: resolvedExe } : options;
    return withHeadlessGpuFlag(withExe);
  };
  const wrapBrowser = (initial, target, options) => {
    if (!initial || typeof initial.newContext !== "function" || typeof initial.isConnected !== "function" || typeof initial.close !== "function") {
      return initial;
    }
    let current = initial;
    let callerClosed = false;
    let relaunches = 0;
    let relaunching = null;
    const ensureConnected = async () => {
      if (callerClosed || current.isConnected()) return current;
      if (relaunches >= maxCrashRelaunches) return current;
      if (!relaunching) {
        relaunches++;
        console.warn(`[browser-env] browser disconnected unexpectedly; relaunching (${relaunches}/${maxCrashRelaunches})`);
        relaunching = withSlot(() => target.launch(injectExe(options)))
          .then((next) => {
            if (callerClosed) {
              void next.close?.().catch(() => {});
              return current;
            }
            current = next;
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
    const proxy = new Proxy(initial, {
      get(_t, p) {
        if (p === RAW_BROWSER) return current;
        if (p === MARK_BROWSER_CLOSED) return () => { callerClosed = true; };
        if (p === "close") return (...a) => { callerClosed = true; return current.close(...a); };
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
  const wrappedChromium = new Proxy(mod.chromium, {
    get(target, prop) {
      if (prop === "executablePath") return () => exe;
      if (prop === "launch") return async (options) => wrapBrowser(await withSlot(() => target.launch(injectExe(options))), target, options);
      if (prop === "launchPersistentContext") return (userDataDir, options) => withSlot(() => target.launchPersistentContext(userDataDir, injectExe(options)), "close");
      if (prop === "launchServer") return (options) => withSlot(() => target.launchServer(injectExe(options)), "close");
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
      applySnapSafeTmpdir(exe);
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
  await new Promise((res, rej) => {
    const child = spawn(process.execPath, [viteBin, "build"], { cwd: repoRoot, stdio: ["ignore", "ignore", "pipe"] });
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
      await build(repoRoot);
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
  browser?.[MARK_BROWSER_CLOSED]?.();
  const target = browser?.[RAW_BROWSER] ?? browser;
  if (!target && !extraProcs.length) return;
  // A disposed Playwright channel can throw while resolving its internal process handle.
  // Keep the captured child handles available even when either lookup fails.
  let bp;
  let proc;
  try { bp = target?._connection?.toImpl?.(target)?.options?.browserProcess; } catch {}
  try { proc = target?.process?.(); } catch {}
  const direct = [proc, bp?.process].filter(Boolean);
  const procs = [...new Set(direct.length ? direct : extraProcs.filter(Boolean))];
  if ((!force || (!bp && !procs.length)) && target?.close) {
    try {
      await withStepTimeout("browser.close", () => target.close(), force ? Math.min(timeoutMs, 250) : timeoutMs);
      for (const p of procs) { try { p.unref?.(); } catch {} }
      return;
    } catch {}
  }
  if (bp?.kill) {
    await withStepTimeout("browserProcess.kill", () => bp.kill(), Math.min(timeoutMs, 1000)).catch(() => {});
  }
  for (const p of procs) forceKillProc(p);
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
  let browser = null;
  let forceClose = false;
  let preLaunchKids = null;
  const spawnedKids = new Set();
  const captureNewKids = () => {
    if (!preLaunchKids) return [];
    for (const h of activeChildHandles()) {
      if (!preLaunchKids.has(h)) spawnedKids.add(h);
    }
    return [...spawnedKids];
  };

  let slot = null; // idea-3277: held from launch to teardown so only a few Chromium sessions run at once suite-wide
  let workTimer = null;
  let workController = null;
  let sessionSignal = signal;
  let gracefulCleanup = null;
  let forcedCleanup = null;
  const teardown = (force = false) => {
    if (force) {
      forcedCleanup ??= Promise.all([
        closeServer(server, closeTimeoutMs),
        closeBrowser(browser, { timeoutMs: closeTimeoutMs, force: true, extraProcs: captureNewKids() }),
      ]);
      return forcedCleanup;
    }
    gracefulCleanup ??= Promise.all([
      closeServer(server, closeTimeoutMs),
      closeBrowser(browser, { timeoutMs: closeTimeoutMs, force: false, extraProcs: captureNewKids() }),
    ]);
    return gracefulCleanup;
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
    if (isRealBrowser) {
      slot = await acquireBrowserSlot({ signal, waitMs: slotWaitMs }); // outside any step(): queueing must not eat the launch/step/work deadlines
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
    preLaunchKids = activeChildHandles();
    const launchPromise = Promise.resolve().then(() => runWithSlotHeld(() =>
      chromium.launch(withHeadlessGpuFlag({ executablePath: exe, headless, args, timeout: launchTimeoutMs })),
    ));
    launchPromise.then(
      (b) => {
        if (forceClose || sessionSignal?.aborted) {
          void closeBrowser(b, { timeoutMs: closeTimeoutMs, force: true, extraProcs: captureNewKids() });
        }
      },
      () => {},
    );
    browser = await step("chromium.launch", () => launchPromise, launchTimeoutMs + 2_000);
    captureNewKids();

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
      const context = await step(`${label}: browser.newContext`, () => browser.newContext(contextOptions));
      try {
        context.setDefaultTimeout?.(defaultTimeout);
        context.setDefaultNavigationTimeout?.(defaultTimeout);
        if (initScript) await step(`${label}: context.addInitScript`, () => context.addInitScript(initScript));
        if (routes) await step(`${label}: installRoutes`, () => routes(context));
        for (const [pattern, handler] of routeHandlers) {
          await step(`${label}: context.route(${pattern})`, () => context.route(pattern, handler));
        }
        const page = await step(`${label}: context.newPage`, () => context.newPage());
        page.setDefaultTimeout?.(defaultTimeout);
        page.setDefaultNavigationTimeout?.(defaultTimeout);
        if (url) await step(`${label}: page.goto`, () => page.goto(url, { waitUntil, timeout: defaultTimeout }));
        return { context, page };
      } catch (err) {
        // idea-2924: never leak a half-opened context when addInitScript / routes / newPage / goto fails or times out.
        await withStepTimeout(`${label}: context.close`, () => context.close?.(), closeTimeoutMs).catch(() => {});
        throw err;
      }
    };

    if (!workController) {
      return await fn({ browser, server, baseUrl, step, openPage });
    }
    const fnPromise = Promise.resolve().then(() => fn({ browser, server, baseUrl, step, openPage }));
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
  } finally {
    if (workTimer) clearTimeout(workTimer);
    if (workController) workController.signal.removeEventListener("abort", onAbort);
    if (signal) signal.removeEventListener("abort", onAbort);
    try {
      await teardown(forceClose || !!sessionSignal?.aborted);
    } finally {
      slot?.release();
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
