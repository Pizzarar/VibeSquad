import { persistTemplateReconcile } from "./bug-lane-backfill.mjs";
import { createServer, get } from "node:http";
import { guardHandler, installUncaughtGuard } from "./safe-handler.mjs";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { openUrlPosix } from "./open-url.mjs";
import { startLoopLagMonitor } from "../runner/loop-lag.mjs";
import { sharedSchedules, vsHome } from "./schedules.mjs";
import { SERVER_DISCOVERY_FILE } from "./local-token.mjs";
import { loadTeamsRegistry } from "./identity.mjs";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { homedir as osHomedir } from "node:os";
import { REAP_GUARD_STALE_MS, isLockStale, processStart, reapStaleLock } from "./file-lock.mjs";
import { migrateWaveState } from "./studio-scheduler.mjs";
import { reconcileWavesOnBoot } from "./wave-loop.mjs";
import { pidAlive, readLock, tryCreateLock } from "../runner/lock.mjs";
import {
  createVibesquadMiddleware,
  handleAndroidApk,
  isAndroidApkPath,
  handleAuthStatus,
  handleDesktopInstaller,
  handleDesktopUpdateJson,
  handleHealth,
  setExposure,
  setRelayStatus,
} from "./vibesquad-api.mjs";
import { startRelayFromSettings } from "./relay-wiring.mjs";
import { createTryFrameStore, isTryFrameAssetRequest } from "./try-frame.mjs";
import { createDeviceRoutes, installDeviceShutdown } from "./device-routes.mjs";
import {
  authenticate,
  discardPlainHttpPairCode,
  getLocalToken,
  getLanTls,
  getTls,
  invalidateLanTlsCache,
  mintLocalLoginNonce,
  handleCaCrt,
  handleEnter,
  handlePairRedeem,
  handlePairStatus,
  isAllowedHostHeader,
  lanCertCoverage,
  lockDownVibesquadHome,
  netConfig,
  originRefusal,
  sendCrossSiteRefused,
  sendUnpaired,
  dropLanIpListening,
  recordLanIpListening,
  setLanListeningState,
  setLanStarting,
  setLanTlsRefused,
  setNoFraming,
} from "./auth.mjs";
import "./brainstorm.mjs";
import "./inbox.mjs";
import { installVsShim } from "../cli/vs.mjs";
import { requestLocalLoginUrl } from "./local-token.mjs";
import { startPushWatcher, broadcastWebPush, pushKindEnabled } from "./push.mjs";
import { startQuotaAlertWatcher } from "./quota-alert.mjs";
import { startUsageWeeklyWatcher } from "./usage-weekly.mjs";
import { startInboxUnparkWatcher } from "./inbox-unpark.mjs";
import { startCreditGuardWatcher } from "./credit-guard.mjs";
import { startGrokUsageWatcher } from "./grok-usage-guard.mjs";
import { startOpencodeGoUsageWatcher } from "./go-usage-guard.mjs";
import { startShadowTrials } from "./shadow-trials.mjs";
import { loadRunnerSettings, onUsageRefresh, readLimits, readUsageLedger, startUsageWarm } from "./providers-catalog.mjs";
import { runVsAsync } from "./restart-request.mjs";
import { startTokenWatcher } from "./token-watch.mjs";
import { startIdleLaneKick } from "./idle-lane-kick.mjs";
import { startOneChatContinuity } from "./one-chat-continuity.mjs";
import { startTempScratchTtl } from "./disk-dedupe.mjs";
import { underTestRunner } from "./test-guard.mjs";
import { compileCacheAfterBacklog, startWorktreeAutoSweep } from "./worktree-autosweep.mjs";
import { startDiskAlarm } from "./disk-alarm.mjs";
import { sharedRunnerBackend } from "./backend/index.mjs";
import { shouldSuperviseRunner, superviseRunner } from "./runner-supervisor.mjs";
import { startRunnerLifecycle } from "./backend/runner-lifecycle.mjs";
import { logServerStart } from "./server-start.mjs";
import { recordServerStart } from "./sync-runtime.mjs";
import { runBriefOrphanSweep } from "./brief-orphan-sweep.mjs";
import { captureBootBuildStamp, refreshStale } from "./stale-runtime.mjs";
import { loadUserSettings } from "./user-settings.mjs";

const rootDir = resolve(import.meta.dirname, "..");
// Freeze the build stamp this process actually loaded before any later sync can overwrite it.
captureBootBuildStamp(rootDir);
const distDir = join(rootDir, "dist");
const fallbackDistDir = rootDir.includes(".worktrees") ? resolve(rootDir, "../..", "dist") : null;
export const DEFAULT_SERVER_PORT = 4180;
const port = Number(process.env.VIBESQUAD_PORT || DEFAULT_SERVER_PORT);
const url = `http://localhost:${port}`;
const wantOpen = process.argv.includes("--open");

/**
 * Only write the machine-wide ~/.local/bin/vs shim at boot when running with the default VS home
 * (~/.vibesquad) and default port (4180). Secondary clones started with VIBESQUAD_HOME or
 * VIBESQUAD_PORT overrides must not write the global shim even when it is missing or broken.
 * (serve.mjs reads only VIBESQUAD_HOME via vsHome() and VIBESQUAD_PORT; it has no --home/--vs-home/--port
 * CLI flags or PORT env var.)
 */
export function shouldInstallShimAtBoot({
  env = process.env,
  homeDir = vsHome(env),
  homedir = osHomedir(),
  resolvedPort = port,
} = {}) {
  const defaultHome = resolve(homedir, ".vibesquad");
  const resolvedHome = resolve(homeDir);
  const sameHome = process.platform === "win32"
    ? resolvedHome.toLowerCase() === defaultHome.toLowerCase()
    : resolvedHome === defaultHome;
  if (!sameHome) return false;
  const rawPort = String(env?.VIBESQUAD_PORT ?? "").trim();
  if (rawPort && Number(rawPort) !== DEFAULT_SERVER_PORT) return false;
  if (Number(resolvedPort) !== DEFAULT_SERVER_PORT) return false;
  return true;
}

// Public default is loopback only; LAN/meshnet listeners are opt-in via CLI/env or ~/.vibesquad/settings.json.
export function resolveLanEnabled({ argv = process.argv, env = process.env, settings = loadUserSettings() } = {}) {
  if (argv.includes("--no-lan")) return false;
  if (argv.includes("--lan")) return true;
  const envVal = String(env.VIBESQUAD_LAN ?? "").trim().toLowerCase();
  if (envVal === "1" || envVal === "true") return true;
  if (envVal === "0" || envVal === "false") return false;
  return Boolean(settings?.lanEnabled);
}
const lanEnabled = resolveLanEnabled();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
  ".apk": "application/vnd.android.package-archive",
  ".txt": "text/plain; charset=utf-8",
};

// Restores and focuses an existing window titled "VibeSquad"; exit 0 = found and activated.
const FOCUS_PS = `
Add-Type -Namespace W -Name U -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
"@
$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like "VibeSquad*" } | Select-Object -First 1
if (-not $p) { exit 1 }
[W.U]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null
[W.U]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
exit 0
`;

function focusExistingWindow() {
  return new Promise((ok) => {
    const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", FOCUS_PS], {
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      ps.kill();
      ok(false);
    }, 8000);
    ps.on("error", () => ok(false));
    ps.on("exit", (code) => {
      clearTimeout(timer);
      ok(code === 0);
    });
  });
}

function findExe(candidates) {
  return candidates.find((c) => c.includes(sep) && existsSync(c)) ?? null;
}

// The launcher's own URL: a single-use local-login nonce (never the master token, which would sit on the
// browser's command line). The serving process mints it in memory; a second --open asks the running server.
const servedOpenUrl = () => `${url}/__vibesquad/local-login?t=${mintLocalLoginNonce()}`;
const runningServerOpenUrl = () => requestLocalLoginUrl({ port }).catch(() => url);

function launchApp(exe, target) {
  // A bare name relies on PATH; spawn reports a missing binary via the error event.
  return new Promise((ok) => {
    const child = spawn(exe, [`--app=${target}`], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", () => ok(false));
    setTimeout(() => {
      child.unref();
      ok(true);
    }, 400);
  });
}

async function openBrowser(target) {
  // Test hook: report the URL instead of focusing or launching a browser.
  if (process.env.VIBESQUAD_TEST_OPEN_PRINT === "1") return void process.stdout.write(`VIBESQUAD_OPEN_URL=${target}\n`);
  if (process.platform !== "win32") return void openUrlPosix(target);
  if (await focusExistingWindow()) return;
  const pf = process.env["ProgramFiles"] ?? "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const browsers = [
    [join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"), join(pf, "Microsoft", "Edge", "Application", "msedge.exe"), "msedge"],
    [join(pf, "Google", "Chrome", "Application", "chrome.exe"), join(pf86, "Google", "Chrome", "Application", "chrome.exe"), "chrome"],
  ];
  for (const list of browsers) {
    const exe = findExe(list) ?? list[list.length - 1];
    if (await launchApp(exe, target)) return;
  }
  // `start` is a cmd builtin; the empty "" is the window title argument.
  spawn("cmd.exe", ["/c", "start", "", target], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

function isListening() {
  return new Promise((ok) => {
    const req = get(url + "/", { timeout: 1500 }, (res) => {
      res.resume();
      ok(true);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => ok(false));
  });
}

function fileIn(dir, urlPath) {
  let p;
  try {
    p = normalize(join(dir, decodeURIComponent(urlPath)));
  } catch {
    return null;
  }
  if (p !== dir && !p.startsWith(dir + sep)) return null;
  try {
    return statSync(p).isFile() ? p : null;
  } catch {
    return null;
  }
}

function findDistFile(urlPath) {
  const primary = fileIn(distDir, urlPath);
  if (primary) return primary;
  if (fallbackDistDir) {
    return fileIn(fallbackDistDir, urlPath);
  }
  return null;
}

// Static art (/office, /ui) revalidates every load: no max-age, so merged art shows up without a hard refresh.
const REVALIDATE_DIRS = [`${sep}office${sep}`, `${sep}ui${sep}`];

export function sendFile(res, file, req) {
  res.statusCode = 200;
  res.setHeader("content-type", MIME[extname(file).toLowerCase()] ?? "application/octet-stream");
  if (extname(file).toLowerCase() === ".html") setNoFraming(res);
  if (file.includes(`${sep}assets${sep}`)) {
    res.setHeader("cache-control", "public, max-age=31536000, immutable");
  } else if (req && REVALIDATE_DIRS.some((d) => file.includes(d))) {
    let st;
    try {
      st = statSync(file);
    } catch {
      res.statusCode = 404;
      return res.end("not found");
    }
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    res.setHeader("cache-control", "no-cache");
    res.setHeader("etag", etag);
    res.setHeader("last-modified", st.mtime.toUTCString());
    const inm = req.headers["if-none-match"];
    const ims = Date.parse(req.headers["if-modified-since"] ?? "");
    const fresh = inm ? inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag || t.trim() === "*") : ims >= Math.floor(st.mtimeMs / 1000) * 1000;
    if (fresh) {
      res.statusCode = 304;
      return res.end();
    }
  } else {
    res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  }
  createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

function renderMissingDistHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>VibeSquad — Building Frontend…</title>
<style>
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #0c0b14;
    color: #eef2ff;
    font-family: "JetBrains Mono", Consolas, monospace;
    padding: 20px;
  }
  .card {
    max-width: 520px;
    width: 100%;
    padding: 24px;
    background: #121120;
    border: 1px solid #ff2a85;
    box-shadow: 0 0 28px rgba(255, 42, 133, 0.2);
  }
  h1 {
    margin: 0 0 10px;
    font-size: 16px;
    color: #ff2a85;
    text-transform: uppercase;
    letter-spacing: 1.2px;
  }
  p {
    margin: 0 0 14px;
    font-size: 12px;
    line-height: 1.6;
    color: #8a93b2;
  }
  .actions {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    margin-top: 16px;
  }
  .btn {
    padding: 10px 14px;
    background: #00f0ff;
    color: #05060d;
    border: none;
    font-family: inherit;
    font-size: 12px;
    font-weight: 800;
    text-decoration: none;
    cursor: pointer;
    text-transform: uppercase;
  }
  .btn-sec {
    padding: 10px 14px;
    background: #18172b;
    color: #eef2ff;
    border: 1px solid #282644;
    font-family: inherit;
    font-size: 12px;
    font-weight: 700;
    text-decoration: none;
    cursor: pointer;
  }
</style>
</head>
<body>
  <div class="card">
    <h1>Frontend Not Built Yet (dist/index.html missing)</h1>
    <p>dist/index.html missing - run <code>npm run build</code> first, or connect to a VibeSquad server that is already running.</p>
    <p>Auto-reloading every 2 seconds…</p>
    <div class="actions">
      <a href="/__desktop/setup" class="btn">Change Server / Re-pair</a>
      <button type="button" class="btn-sec" onclick="window.location.reload()">Retry Now</button>
    </div>
  </div>
  <script>
    setTimeout(() => { window.location.reload(); }, 2000);
  </script>
</body>
</html>`;
}

// Mounts /__vibesquad/brainstorm-summary, /__vibesquad/vs-log, /__vibesquad/brainstorm-restart, /__vibesquad/push/*, /api/teams, etc.
// Lazy so a refused server (SERVER_LOCK_HELD) exits before touching the runner (refreshRunnerRoster) or guest seats.
// Share one try-frame token store between the API middleware (POST mint) and handleMeshnetHttps (cookie-less asset serving).
let tryFrameStore = null;
const getTryFrame = () => (tryFrameStore ??= createTryFrameStore());
let api = null;
const getApi = () => (api ??= createVibesquadMiddleware(rootDir, {
  getBootId: () => getServerLockState().bootId,
  tryFrame: getTryFrame(),
}));
// @and P3 phone pane: /__vibesquad/device/* has its own owner-only gate (server/device-routes.mjs deviceGate) and runs
// before the api middleware. Its WebSocket is wired only on the loopback server and the meshnet HTTPS server below.
const deviceRoutes = createDeviceRoutes();

function handle(req, res) {
  const device = deviceRoutes.handleHttp(req, res);
  if (device) return device;
  // Return the promise so guardHandler sees async rejections and answers 500.
  return getApi()(req, res, () => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
      return res.end();
    }
    const path = (req.url ?? "/").split("?")[0];
    const file = findDistFile(path === "/" ? "/index.html" : path);
    if (file) return sendFile(res, file, req);
    // Missing asset (has an extension and is not /index.html) is a real 404; anything else is an SPA route.
    if (extname(path) && path !== "/index.html") {
      res.statusCode = 404;
      res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
      return res.end("not found");
    }
    const index = findDistFile("/index.html");
    if (!index) {
      res.statusCode = 500;
      res.setHeader("content-type", "text/html; charset=utf-8");
      setNoFraming(res);
      res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
      return res.end(renderMissingDistHtml());
    }
    sendFile(res, index);
  });
}

/**
 * Where a plain-http request should go: the Host it used when this server answers to it, else the
 * meshnet name, else the meshnet IP (the TLS cert always carries it), else localhost. Never an empty
 * host: with no meshnet name configured the 426 page used to say "https://:4180" (PLAN_BUGS_BATCH1 block 5).
 */
export function httpsTargetHost(hostHeader, { port: p = port, meshnetHost = "", meshnetIp = "", allowed = isAllowedHostHeader } = {}) {
  if (hostHeader && allowed(hostHeader)) return /:\d+$/.test(hostHeader) ? hostHeader : `${hostHeader}:${p}`;
  return `${meshnetHost || meshnetIp || "localhost"}:${p}`;
}

export function createMeshnetMux({ port: p = port, meshnetHost = netConfig().meshnetHost, meshnetIp = netConfig().meshnetIp, tls = getTls(), tryFrame = getTryFrame(), rootDir: muxRootDir = rootDir } = {}) {
  const target = (req) => httpsTargetHost(req.headers.host, { port: p, meshnetHost, meshnetIp });
  const handleMeshnetHttp = (req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/ca.crt" && (req.method === "GET" || req.method === "HEAD")) {
      return handleCaCrt(req, res, { caPem: tls.ca });
    }
    // idea-3773 (U6): serve Android APK over plain HTTP so phones whose browser refuses our self-signed CA
    // ("Peer's certificate has an invalid signature") can still download the APK; SHA-256 is shown out of band
    // in the pairing dialog and `vs pair`. Windows desktop installer (.exe) stays HTTPS-only (301 below).
    if (isAndroidApkPath(path) && (req.method === "GET" || req.method === "HEAD")) {
      return handleAndroidApk(req, res, muxRootDir);
    }
    if (path === "/__vibesquad/desktop/update.json" && (req.method === "GET" || req.method === "HEAD")) {
      return handleDesktopUpdateJson(req, res, muxRootDir);
    }
    if ((path === "/api/health" || path === "/__vibesquad/health") && (req.method === "GET" || req.method === "HEAD")) {
      return handleHealth(req, res, muxRootDir);
    }
    if ((path === "/api/auth/status" || path === "/__vibesquad/auth/status") && (req.method === "GET" || req.method === "HEAD")) {
      return handleAuthStatus(req, res, muxRootDir);
    }
    if (path === "/pair" && (req.method === "GET" || req.method === "HEAD")) {
      // The code just crossed the LAN in cleartext: burn it and keep it out of the redirect.
      discardPlainHttpPairCode(new URL(req.url ?? "/", "http://x").searchParams.get("code"), req.socket?.remoteAddress);
      res.statusCode = 302;
      res.setHeader("location", `https://${target(req)}/pair`);
      res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
      return res.end();
    }
    // Phones type http://: send page loads straight to https instead of a dead-end 426.
    if (req.method === "GET" || req.method === "HEAD") {
      res.statusCode = 301;
      res.setHeader("location", `https://${target(req)}${req.url}`);
      res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
      return res.end();
    }
    res.statusCode = 426;
    res.setHeader("Upgrade", "TLS/1.3, HTTP/1.1");
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
    res.end(`426 Upgrade Required — use https://${target(req)} (or GET /ca.crt)`);
  };

  const handleMeshnetHttps = (req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/ca.crt" && (req.method === "GET" || req.method === "HEAD")) {
      return handleCaCrt(req, res, { caPem: tls.ca });
    }
    if ((path === "/VibeSquad-setup.exe" || path === "/__vibesquad/desktop/VibeSquad-setup.exe") && (req.method === "GET" || req.method === "HEAD")) {
      return handleDesktopInstaller(req, res, muxRootDir);
    }
    if (isAndroidApkPath(path) && (req.method === "GET" || req.method === "HEAD")) {
      return handleAndroidApk(req, res, muxRootDir);
    }
    if (path === "/__vibesquad/desktop/update.json" && (req.method === "GET" || req.method === "HEAD")) {
      return handleDesktopUpdateJson(req, res, muxRootDir);
    }
    if ((path === "/api/health" || path === "/__vibesquad/health") && (req.method === "GET" || req.method === "HEAD")) {
      return handleHealth(req, res, muxRootDir);
    }
    if ((path === "/api/auth/status" || path === "/__vibesquad/auth/status") && (req.method === "GET" || req.method === "HEAD")) {
      return handleAuthStatus(req, res, muxRootDir);
    }
    if (path === "/pair" && req.method === "GET") {
      return handlePairRedeem(req, res);
    }
    if (path === "/pair/status" && req.method === "GET") return handlePairStatus(req, res); // E4b waiting page poll (cookie-scoped)
    if (path === "/__vibesquad/enter") return handleEnter(req, res);
    // @and P3: device routes run their own gate (structural 403s for relay, agent headers and Host BEFORE any credential
    // lookup, then owner-only auth), so they go before the generic authenticate() and its 401.
    const device = deviceRoutes.handleHttp(req, res);
    if (device) return device;
    // Sandboxed try-frame assets carry no cookies and authenticate solely by their random per-build path token.
    // Route ONLY exact GET/HEAD asset paths straight to tryFrame so unknown/expired tokens end in its own 404
    // and can never read cookies, set cookies, or fall through to any other route.
    if (isTryFrameAssetRequest(req)) return tryFrame.handleAssetRequest(req, res, path);
    const dev = authenticate(req);
    if (!dev) return originRefusal(req) ? sendCrossSiteRefused(req, res) : sendUnpaired(req, res); // X1-E4b L4: cookie write off-site
    return handle(req, res);
  };

  const meshHttpServer = createServer(guardHandler(handleMeshnetHttp));
  // Leaf only, never `ca`: Node appends a `ca` cert to the presented chain, and Godot's mbedtls refuses the whole
  // handshake when the peer sends a cert it can't parse (the VS CA's critical nameConstraints: -9570 on 4.7, -98 on
  // 4.8). RFC 8446 4.4.2 lets a server omit the trust anchor, and every client pins or installs the CA out of band
  // (GET /ca.crt + fingerprint), so none reads it from the chain (@pto V1.4, PLAN_V1_4_CA_COMPAT).
  const httpsServer = createHttpsServer({ key: tls.key, cert: tls.cert }, guardHandler(handleMeshnetHttps));
  httpsServer.on("upgrade", deviceRoutes.upgradeListener); // TLS only: meshHttpServer has no upgrade listener, so Node drops plain-HTTP upgrades
  const mux = createTcpServer((socket) => {
    socket.once("readable", () => {
      const chunk = socket.read(1);
      if (!chunk) {
        socket.destroy();
        return;
      }
      const firstByte = chunk[0];
      socket.unshift(chunk);
      if (firstByte === 0x16) {
        httpsServer.emit("connection", socket);
      } else {
        meshHttpServer.emit("connection", socket);
      }
    });
    socket.on("error", () => socket.destroy());
  });
  return { mux, httpsServer, meshHttpServer };
}

/**
 * Manages the Home LAN / Meshnet HTTPS+HTTP mux listeners.
 * Extracted so server/serve.mjs and tests exercise the exact same bind/fallback/exposure logic.
 * Returns a Promise from applyLanListeners(wantLan) that resolves once all listen attempts settle,
 * so toggle responses (POST /__vibesquad/settings) immediately receive the populated exposedIps list.
 */
export function createLanListenerController({
  port: p = port,
  netConfigFn = netConfig,
  getTlsFn = getTls,
  getLanTlsFn = getLanTls,
  createMuxFn = createMeshnetMux,
} = {}) {
  let activeMuxes = [];
  let currentListenGen = 0;
  let resolvePrev = null;

  const applyLanListeners = (wantLan) => {
    if (resolvePrev) {
      const done = resolvePrev;
      resolvePrev = null;
      done({ lanEnabled: Boolean(wantLan), exposedIps: [] });
    }
    for (const m of activeMuxes) {
      try {
        m.close();
      } catch {}
    }
    activeMuxes = [];
    invalidateLanTlsCache();
    const { meshnetIp, meshnetHost, lanIp } = netConfigFn();
    const bindIps = wantLan ? [...new Set([lanIp, meshnetIp].filter((ip) => ip && ip !== "127.0.0.1"))] : [];
    // Only advertise IPs after mux.listen succeeds (failed binds stay excluded from exposedIps).
    setExposure(wantLan, [], applyLanListeners);
    const listenGen = setLanListeningState({ enabled: Boolean(wantLan), starting: Boolean(wantLan) && bindIps.length > 0 });
    currentListenGen = listenGen;
    if (!wantLan) {
      setLanTlsRefused(null);
      console.log("Loopback only. Pass --lan (or VIBESQUAD_LAN=1) or enable in Settings to listen on LAN/meshnet.");
      return Promise.resolve({ lanEnabled: false, exposedIps: [] });
    }
    if (bindIps.length === 0) {
      setLanTlsRefused(null);
      return Promise.resolve({ lanEnabled: true, exposedIps: [] });
    }

    const nextMuxes = [];
    const boundIps = new Set();
    const syncExposure = () => {
      if (listenGen !== currentListenGen) return;
      setExposure(true, [...boundIps], applyLanListeners);
    };
    let pending = bindIps.length;
    let resolveListen;
    const listenPromise = new Promise((resolve) => {
      resolveListen = resolve;
    });
    resolvePrev = resolveListen;
    const finishListen = () => {
      if (resolvePrev === resolveListen) resolvePrev = null;
      resolveListen({ lanEnabled: true, exposedIps: [...boundIps] });
    };

    try {
      const primaryTls = getTlsFn();
      for (const ip of bindIps) {
        let listenerTls = {
          key: primaryTls.key,
          cert: primaryTls.cert,
          ca: primaryTls.ca,
          mode: "primary",
        };
        if (ip === lanIp) {
          try {
            listenerTls = getLanTlsFn({ lanIp, primaryTls });
          } catch (lanErr) {
            // idea-4094 L2: fall back cleanly to the primary listener instead of dropping the LAN listener,
            // so plain HTTP /ca.crt and Android APK downloads remain available on Home LAN while HTTPS
            // coverage stays honestly reported as unavailable for the uncovered LAN IP.
            console.warn(
              `Home LAN ca-lan TLS setup on ${ip}:${p} failed; falling back to primary listener (plain /ca.crt and APK remain available):`,
              lanErr?.message ?? lanErr,
            );
          }
        }
        const lanCovered =
          ip === lanIp
            ? listenerTls.mode === "lan" || lanCertCoverage(lanIp, meshnetIp, { certPem: listenerTls.cert }).covered
            : false;
        const { mux } = createMuxFn({ port: p, meshnetHost, tls: listenerTls });
        let muxDead = false;
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          pending -= 1;
          if (pending <= 0) {
            setLanStarting(false, listenGen);
            finishListen();
          }
        };
        mux.on("error", (err) => {
          muxDead = true;
          dropLanIpListening(ip, mux, listenGen);
          boundIps.delete(ip);
          syncExposure();
          console.warn(`TLS/HTTP mux listener on ${ip}:${p} failed:`, err.message);
          settle();
        });
        mux.on("close", () => {
          muxDead = true;
          dropLanIpListening(ip, mux, listenGen);
          boundIps.delete(ip);
          syncExposure();
          settle();
        });
        mux.listen(p, ip, () => {
          if (muxDead || listenGen !== currentListenGen) {
            settle();
            return;
          }
          recordLanIpListening(ip, mux, listenGen, listenerTls.ca, {
            mode: listenerTls.mode,
            certPem: listenerTls.cert,
            caFingerprint: listenerTls.caFingerprint,
          });
          boundIps.add(ip);
          syncExposure();
          const label = ip === lanIp
            ? listenerTls.mode === "lan"
              ? `Home LAN https://${ip}:${p} (ca-lan)`
              : lanCovered
                ? `Home LAN https://${ip}:${p}`
                : `Home LAN ${ip}:${p} (HTTPS unavailable: certificate doesn't cover ${ip})`
            : `Meshnet https://${meshnetHost}:${p} (${ip}:${p})`;
          console.log(`VibeSquad HTTPS/HTTP mux serving on ${label}`);
          settle();
        });
        nextMuxes.push(mux);
      }
      activeMuxes = nextMuxes;
      setLanTlsRefused(null);
    } catch (err) {
      for (const m of nextMuxes) {
        try {
          m.close();
        } catch {}
      }
      setLanListeningState({ enabled: true, starting: false });
      setExposure(true, [], applyLanListeners);
      setLanTlsRefused(err);
      console.warn("TLS setup skipped:", err);
      finishListen();
    }
    return listenPromise;
  };

  return { applyLanListeners };
}

if (wantOpen && (await isListening())) {
  await openBrowser(await runningServerOpenUrl());
  process.exit(0);
}

export const server = createServer(guardHandler(handle));
server.on("upgrade", deviceRoutes.upgradeListener);
server.on("error", async (e) => {
  // Lost a race with another launcher: if it is ours, behave like the already-running case.
  if (e.code === "EADDRINUSE" && (await isListening())) {
    if (wantOpen) await openBrowser(await runningServerOpenUrl());
    process.exit(0);
  }
  console.error(e);
  process.exit(1);
});
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);

export const SERVER_LOCK_HELD = "SERVER_LOCK_HELD";
export const SERVER_LOCK_REAP_TIMEOUT = "SERVER_LOCK_REAP_TIMEOUT";
export const SERVER_LOCK_REAP_TIMEOUT_MS = REAP_GUARD_STALE_MS + 1000;
const SERVER_LOCK_POLL_MS = 10;
let activeServerLock = null;
let lockSleepBuf = null;

function sleepSync(ms) {
  if (typeof SharedArrayBuffer === "undefined") return;
  lockSleepBuf ??= new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(lockSleepBuf, 0, 0, ms);
}

export function serverLockPath(homeDir = vsHome()) {
  return join(homeDir, "studio-scheduler", "server.lock");
}

export function getServerLockState() {
  return {
    held: Boolean(activeServerLock?.stillOwned()),
    bootId: activeServerLock?.bootId ?? null,
    file: activeServerLock?.file ?? null,
  };
}

function statMtime(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Process-lifetime exclusivity lock (`<vsHome>/studio-scheduler/server.lock`, H-1 / M3).
 * Reuses server/file-lock.mjs semantics (staleMs: Infinity, checkProcessStart: true):
 * an unknown processStart is never death; reaps only on !pidAlive or a processStart mismatch.
 * Keeps polling (bounded by reapTimeoutMs) while a stale lock's .reap guard is briefly held,
 * and throws SERVER_LOCK_HELD only for a live holder. Does not mkdir before checking an existing live lock.
 */
export function acquireServerLock({
  homeDir = vsHome(),
  bootId = randomUUID(),
  alive = pidAlive,
  getProcessStart = processStart,
  reapTimeoutMs = SERVER_LOCK_REAP_TIMEOUT_MS,
  pollMs = SERVER_LOCK_POLL_MS,
  mkdirFn = mkdirSync,
} = {}) {
  const lockFile = serverLockPath(homeDir);
  const staleOptions = { staleMs: Infinity, alive, checkProcessStart: true, getProcessStart };

  const heldError = (info) =>
    Object.assign(
      new Error(`${SERVER_LOCK_HELD}: server lock ${lockFile} is held by live process pid=${info?.pid ?? "unknown"} bootId=${info?.bootId ?? "unknown"}`),
      { code: SERVER_LOCK_HELD, lockFile, holder: info ?? null },
    );

  const reapTimeoutError = (info) =>
    Object.assign(
      new Error(`${SERVER_LOCK_REAP_TIMEOUT}: timed out after ${reapTimeoutMs}ms reaping stale server lock ${lockFile} (pid=${info?.pid ?? "unknown"})`),
      { code: SERVER_LOCK_REAP_TIMEOUT, lockFile, holder: info ?? null },
    );

  // Fast-path check before any mkdir or write: if a live holder already owns the lock, refuse without touching disk.
  const existingMtime = statMtime(lockFile);
  if (existingMtime !== null) {
    const existingInfo = readLock(lockFile);
    if (!isLockStale(existingInfo, existingMtime, staleOptions)) throw heldError(existingInfo);
  }

  mkdirFn(dirname(lockFile), { recursive: true });
  const start = getProcessStart(process.pid);
  const body = { bootId, ...(start ? { processStart: start } : {}) };
  const deadline = Date.now() + reapTimeoutMs;

  for (;;) {
    if (tryCreateLock(lockFile, process.pid, { body })) {
      const stillOwned = () => {
        const now = readLock(lockFile);
        return now?.pid === process.pid && now?.bootId === bootId;
      };
      const release = () => {
        if (stillOwned()) rmSync(lockFile, { force: true });
        if (activeServerLock === handle) activeServerLock = null;
      };
      const handle = { file: lockFile, bootId, pid: process.pid, processStart: start, stillOwned, release };
      activeServerLock = handle;
      return handle;
    }
    const mtime = statMtime(lockFile);
    if (mtime === null) {
      if (Date.now() >= deadline) throw reapTimeoutError(null);
      continue; // vanished between create and stat
    }
    const info = readLock(lockFile);
    if (!isLockStale(info, mtime, staleOptions)) throw heldError(info);
    if (reapStaleLock(lockFile, info, mtime, staleOptions)) {
      if (Date.now() >= deadline) throw reapTimeoutError(info);
      continue;
    }
    const afterMtime = statMtime(lockFile);
    if (afterMtime === null) {
      if (Date.now() >= deadline) throw reapTimeoutError(null);
      continue;
    }
    const afterInfo = readLock(lockFile);
    if (!isLockStale(afterInfo, afterMtime, staleOptions)) throw heldError(afterInfo);
    if (Date.now() >= deadline) throw reapTimeoutError(afterInfo);
    sleepSync(pollMs);
  }
}

if (isMain) {
  let serverLock;
  try {
    serverLock = acquireServerLock({ homeDir: vsHome() });
  } catch (err) {
    console.error(err?.code === SERVER_LOCK_HELD ? err.message : `Failed to acquire server.lock: ${err?.message ?? err}`);
    process.exit(1);
  }
  const releaseServerLock = () => {
    try {
      serverLock.release();
    } catch {}
  };
  process.once("exit", releaseServerLock);
  server.once("close", releaseServerLock);
  server.once("error", releaseServerLock);
  if (shouldInstallShimAtBoot()) {
    try {
      // When start-up skips a shim pointing elsewhere, sync-runtime owns refreshing ~/.vibesquad/runtime.
      const shimRes = installVsShim({ repoint: false });
      for (const entry of shimRes?.skipped ?? []) {
        console.log(`[vs-shim] ${entry.reason}`);
      }
    } catch {}
  } else {
    console.log("[vs-shim] skipping global vs shim install (non-default VIBESQUAD_HOME or port)");
  }
  try {
    lockDownVibesquadHome();
  } catch (err) {
    console.warn("Could not restrict ~/.vibesquad to the current user:", err?.message ?? err);
  }
  getLocalToken();
  installUncaughtGuard();
  // @and P3: a restart (SIGTERM from restart-runtime / systemd, Ctrl-C) tears the device streams down first, awaited and
  // bounded, so a stream in progress or still starting leaves no scrcpy launcher or adb forward behind; then the signal
  // is re-raised (same exit status as before).
  installDeviceShutdown(() => deviceRoutes.closeAll());
  startLoopLagMonitor("server");
  try {
    const mig = await migrateWaveState({ homeDir: vsHome(), rootDir });
    if (mig?.conflicts && Object.keys(mig.conflicts).length > 0) {
      console.error("migrateWaveState detected wave store conflict(s) (needs-owner):", JSON.stringify(mig.conflicts));
    }
  } catch (err) {
    console.error("migrateWaveState failed (wave subsystem failed closed):", err?.message ?? err);
  }
  try {
    const rec = await reconcileWavesOnBoot({ homeDir: vsHome(), rootDir, bootId: serverLock.bootId, backend: sharedRunnerBackend() });
    if (rec?.errors?.length) {
      console.error("reconcileWavesOnBoot flagged unsettled wave items:", JSON.stringify(rec.errors));
    }
  } catch (err) {
    console.error("reconcileWavesOnBoot failed (server continues booting):", err?.message ?? err);
  }
  getApi();
  setLanListeningState({ enabled: Boolean(lanEnabled), starting: Boolean(lanEnabled) });
  server.listen(port, "127.0.0.1", async () => {
    // Only the bound server owns the lifecycle. Attach it before opening the shared runner stream for push notifications.
    if (process.env.VS_RUNNER_HOOKS !== "0") {
      try {
        await startRunnerLifecycle();
      } catch (err) {
        console.error("Runner lifecycle failed to start:", err);
        server.close();
        process.exit(1);
      }
    }
    console.log(`VibeSquad serving ${distDir} on ${url}`);
    logServerStart({ rootDir });
    if (serverLock?.stillOwned()) {
      const boundPort = Number(server.address()?.port ?? port);
      const discFile = join(vsHome(), SERVER_DISCOVERY_FILE);
      const discBody = { port: boundPort, pid: process.pid, bootId: serverLock.bootId, startedAt: new Date().toISOString() };
      try { writeFileSync(discFile, JSON.stringify(discBody) + "\n", { mode: 0o600 }); } catch {}
      server.once("close", () => {
        try {
          const cur = JSON.parse(readFileSync(discFile, "utf8"));
          if (cur?.pid === process.pid && cur?.bootId === serverLock.bootId) rmSync(discFile, { force: true });
        } catch {}
      });
    }
    // idea-116: clear server-restart debt for whatever commit this process loaded, so a manual/desktop-respawn restart
    // (which never writes a vs-restart record) isn't reported as "pending" on the next sync.
    try {
      recordServerStart({ repoRoot: rootDir });
    } catch (err) {
      console.warn("recordServerStart failed:", err?.message ?? err);
    }
    setImmediate(() => runBriefOrphanSweep(rootDir));
    // This server is the runner's only owner: start it now and keep it up (backoff). All other callers only connect.
    if (shouldSuperviseRunner()) {
      const sup = superviseRunner(sharedRunnerBackend());
      server.once("close", () => sup.stop());
    }
    // Before the audit seeding below, so a backfilled Perfection lane gets its schedule on this same start.
    // Async (its teams.json lock wait must not block requests), so the seeding is chained after it.
    const reconciled = persistTemplateReconcile(rootDir).catch((e) => console.warn("template reconcile failed:", e?.message ?? e));
    void reconciled.then(() => sharedSchedules()).then((st) => { try { st.seedAuditSchedules(loadTeamsRegistry(rootDir), rootDir); } catch {} st.start(); }).catch(() => {});
    server.once("close", () => void sharedSchedules().then((st) => st.stop()).catch(() => {}));
    // idea-347: the durable restart request (vs restart request): drain asks -> drained logs -> one vs restart, timed here, not in an agent turn.
    const restartRequests = import("./restart-request.mjs").then((m) => m.startRestartRequestLoop()).catch((e) => console.warn("restart-request loop failed to start:", e?.message ?? e));
    server.once("close", () => void restartRequests.then((l) => l?.stop()).catch(() => {}));
    void refreshStale({ rootDir }).catch(() => {});
    const { applyLanListeners } = createLanListenerController({ port });
    void applyLanListeners(lanEnabled);
    // E5 outbound E2EE relay (server/relay-wiring.mjs): opt-in via settings.json relay.endpoint (wss://), off otherwise.
    // Relayed requests run in-process through this same `handle` as a remote relayDevice principal: never a loopback
    // fetch, so a relayed device can never look like the PC itself (threat model H1).
    try {
      const relay = startRelayFromSettings({ requestListener: guardHandler(handle) });
      if (relay) {
        setRelayStatus(() => relay.status());
        server.once("close", () => relay.stop());
        console.log(`VibeSquad relay: dialing ${relay.endpoint} as host ${relay.hostId} (key ${relay.fingerprint})`);
      }
    } catch (err) {
      console.warn("relay not started:", err?.message ?? err);
    }
    startPushWatcher(rootDir);
    if (!underTestRunner()) {
      const shadows = startShadowTrials({ subscribe: onUsageRefresh });
      server.once("close", shadows.stop);
    }
    if (process.env.VS_QUOTA_ALERT !== "0" && !underTestRunner()) {
      try { const qa = startQuotaAlertWatcher({ readLimits, readLedger: readUsageLedger, push: broadcastWebPush, pushEnabled: pushKindEnabled, runVs: runVsAsync, log: (m) => console.warn(m) }); server.once("close", () => qa.stop()); } catch (err) { console.warn("quota alert not started:", err?.message ?? err); }
    }
    if (process.env.VS_USAGE_WEEKLY !== "0" && !underTestRunner()) {
      try { const uw = startUsageWeeklyWatcher({ runVs: runVsAsync, researchDir: join(rootDir, "docs", "lanes", "usage"), log: (m) => console.warn(m) }); server.once("close", () => uw.stop()); } catch (err) { console.warn("usage-weekly not started:", err?.message ?? err); }
    }
    if (process.env.VS_INBOX_UNPARK !== "0" && !underTestRunner()) {
      try {
        const iu = startInboxUnparkWatcher({
          log: (m) => console.warn(m),
          logMetric: (text) => import("./brainstorm.mjs").then(({ appendVsLogEntry }) => appendVsLogEntry({ teamId: "vibesquad", laneId: "perfection", agent: "vibesquad-server", type: "metric", text })).catch(() => {}),
        });
        server.once("close", () => iu.stop());
      } catch (err) { console.warn("inbox-unpark not started:", err?.message ?? err); }
    }
    if (process.env.VS_CREDIT_GUARD !== "0" && !underTestRunner()) {
      try { const cg = startCreditGuardWatcher({ getThreshold: () => loadRunnerSettings().creditGuard.thresholdUsd }); server.once("close", () => cg.stop()); } catch (err) { console.warn("credit guard not started:", err?.message ?? err); }
    }
    // usa-93: OpenCode Go usage meters (5h / weekly / monthly) -> limits.jsonl as provider opencode-go, every 30 min + on Go run end.
    if (process.env.VS_GO_USAGE !== "0" && !underTestRunner()) {
      try { const gu = startOpencodeGoUsageWatcher(); server.once("close", () => gu.stop()); } catch (err) { console.warn("opencode-go usage poller not started:", err?.message ?? err); }
    }
    if (process.env.VS_GROK_USAGE !== "0" && !underTestRunner()) {
      try { const gu = startGrokUsageWatcher(); server.once("close", () => gu.stop()); } catch { console.warn("Grok usage poller not started"); }
    }
    // Reads the run logs and git history once in the background, so the first Usage open after a restart only adds up costs.
    if (process.env.VS_USAGE_WARM !== "0" && !underTestRunner()) {
      try { const uw = startUsageWarm(); server.once("close", () => uw.stop()); } catch (err) { console.warn("usage warm-up not started:", err?.message ?? err); }
    }
    // Context budget duties for runner agents (lead nudge / successor handoff, Buddy warn / retire).
    if (process.env.VS_TOKEN_WATCH !== "0") {
      try { const tw = startTokenWatcher({ rootDir }); server.once("close", () => tw.stop()); } catch (err) { console.warn("token watcher not started:", err?.message ?? err); }
    }
    // idea-2821: one-shot boot sweep of stale token-flag needs-you labels on retired/archived agents (idempotent; retried while
    // the runner comes up). Clears only exact token-flag reasons; logs the count as a vibesquad metric.
    if (process.env.VS_TOKEN_FLAG_SWEEP !== "0" && !underTestRunner()) {
      // Retries (bounded) on a throw while the runner comes up AND on a partial failure (`failed > 0`), which never throws.
      import("./lead-handoff.mjs").then(({ scheduleTokenFlagSweep, sweepStaleTokenFlags }) => scheduleTokenFlagSweep(() => {
        const runner = sharedRunnerBackend();
        return sweepStaleTokenFlags({
          listAgents: () => runner.listAgents({ filter: { includeArchived: true } }),
          clearLabelsIf: (id, op) => runner.updateLabelsIf(id, op), // compare-and-clear: a newer owner ask survives
          dropTransfers: () => import("./decisions.mjs").then(({ dropTokenFlagTransfers }) => dropTokenFlagTransfers()),
          log: (text) => {
            console.info(`[vibesquad] ${text}`);
            import("./brainstorm.mjs").then(({ appendVsLogEntry }) => appendVsLogEntry({ teamId: "vibesquad", laneId: "vibesquad", agent: "vibesquad-server", type: "metric", text })).catch(() => {});
          },
        });
      })).catch((err) => console.warn("token-flag sweep not started:", err?.message ?? err));
    }
    // @Dra seat fix M2: archive (= scrub) mock seats a crash or restart stranded mid-riff, so their owner-only transcript
    // does not sit raw in the runner log until the next riff. Retried while the runner comes up.
    if (process.env.VS_SEAT_RECOVERY !== "0" && !underTestRunner()) {
      import("./mock-seat.mjs").then(({ scheduleSeatRecovery }) => scheduleSeatRecovery({ backend: sharedRunnerBackend(), home: vsHome() }))
        .catch((err) => console.warn("mock seat recovery not started:", err?.message ?? err));
    }
    const autosweepHolder = { trigger: null }; // idea-3134: the disk alarm kicks the existing worktree/scratch autosweep
    if (process.env.VS_DISK_ALARM !== "0") { try { const da = startDiskAlarm({ rootDir, autosweep: () => autosweepHolder.trigger?.({ forceScratch: true, backlog: true }) }); server.once("close", () => da.stop()); } catch (err) { console.warn("disk alarm not started:", err?.message ?? err); } }
    if (process.env.VS_IDLE_KICK !== "0") { try { const ik = startIdleLaneKick({ runner: sharedRunnerBackend(), rootDir }); server.once("close", () => ik.stop()); } catch (err) { console.warn("idle lane kick not started:", err?.message ?? err); } }
    if (process.env.VS_ONE_CHAT_CONTINUITY !== "0") { try { const oc = startOneChatContinuity({ runner: sharedRunnerBackend(), rootDir }); server.once("close", () => oc.stop()); } catch (err) { console.warn("one-chat continuity not started:", err?.message ?? err); } }
    // B1 (PLAN_DISK_LIFECYCLE_1121): slow-tick TTL on VS's own "vs-<name>-XXXXXX" Temp scratch dirs; never under a test runner.
    if (process.env.VS_TEMP_TTL !== "0" && !underTestRunner()) {
      try {
        const tt = startTempScratchTtl({ logMetric: (text) => import("./brainstorm.mjs").then(({ appendVsLogEntry }) => appendVsLogEntry({ teamId: "vibesquad", laneId: "vibesquad", agent: "vibesquad-server", type: "metric", text })).catch(() => {}) });
        server.once("close", () => tt.stop());
      } catch (err) { console.warn("temp scratch TTL not started:", err?.message ?? err); }
    }
    // W1 (PLAN_DISK_LIFECYCLE_1121): when a unit's merge lands on the default branch, report (default) or, with
    // VS_WORKTREE_AUTOSWEEP=apply, remove its worktree (merged + clean + no live cwd; branch kept). =0 turns the tick off.
    if (process.env.VS_WORKTREE_AUTOSWEEP !== "0") { try { const ws = startWorktreeAutoSweep({ runner: sharedRunnerBackend(), apply: process.env.VS_WORKTREE_AUTOSWEEP === "apply", afterBacklog: compileCacheAfterBacklog() }); autosweepHolder.trigger = ws.trigger; server.once("close", () => ws.stop()); } catch (err) { console.warn("worktree auto-sweep not started:", err?.message ?? err); } }

    if (wantOpen) void openBrowser(servedOpenUrl());
  });
}
