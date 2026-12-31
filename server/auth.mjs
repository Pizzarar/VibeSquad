import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, randomInt, randomUUID, timingSafeEqual, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { withFileLock, withFileLockSync } from "./file-lock.mjs";
import { getHostId } from "./host-id.mjs";
import { ensureLocalToken, LOCAL_TOKEN_FILE, LOCAL_TOKEN_HEADER, localTokenPath, readLocalToken } from "./local-token.mjs";
import { qrSvg } from "./qr.mjs";
import { readRestartRequest, TERMINAL as RESTART_TERMINAL } from "./restart-request.mjs";
import { buildBrowserRelayPairingLink, buildRelayPairingLink, publicRelayEndpoint } from "./relay-link.mjs";
import { isRelayRequest } from "./relay-tunnel.mjs";
import { downloadArtifactSha256s, downloadArtifactSha256sAsync, resolveAndroidApkPath } from "./vibesquad-api.mjs";
import { clearConfigWarning, readJsonFileWithBom } from "./user-settings.mjs";
import { revokeAllNativePushDevices, revokeNativePushDevice } from "./push-native.mjs";

export const DEVICE_COOKIE = "vs_device";

// ---- E6a scoped device roles (docs/PLAN_E6_TESTER_ROLES.md) ----
// A paired device is the "owner" (every record from before E6a: a missing role means owner) or a "bug-tester" scoped to
// `allowedTeams`. Only an owner device is owner proof; a tester is its own caller kind and the API allowlists it (deny by
// default). Non-browser clients (the in-game tester build) present the device token in DEVICE_TOKEN_HEADER or as
// `Authorization: Bearer <token>` instead of the vs_device cookie.
// PTO v1.1 (docs/lanes/playtest-overlay/PLAN_V1_1_ROLE.md): "owner-playtest" is the Godot playtest addon's least-privilege
// role. It covers every Squad (allowedTeams null) but is never owner proof and never mints a code; the API holds it to
// PLAYTEST_ROUTE_ALLOWLIST (report + reply thread + its own auth status), deny by default.
export const OWNER_PLAYTEST_ROLE = "owner-playtest";
export const DEVICE_ROLES = Object.freeze(["owner", "bug-tester", OWNER_PLAYTEST_ROLE]);
export const DEVICE_TOKEN_HEADER = "x-vs-device-token";
const TEAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEVICE_TOKEN_RE = /^[A-Za-z0-9_-]{16,256}$/; // base64url, like randomBytes(32).toString("base64url")
const MAX_ALLOWED_TEAMS = 32;

/** True iff `dev` is a device record with owner rights: no role (pre-E6a record) or role "owner". Unknown roles are not. */
export const isOwnerDevice = (dev) => Boolean(dev) && (!dev.role || dev.role === "owner");

const badScope = (msg) => Object.assign(new Error(msg), { status: 400 });

/**
 * The pairing scope a code / device carries: `{ role: "owner", allowedTeams: null }` (the default) or
 * `{ role: "bug-tester", allowedTeams: [<team id>, ...] }` (non-empty, lowercased, deduped) or
 * `{ role: "owner-playtest", allowedTeams: null }` (every Squad; a non-empty allowedTeams is refused, never silently dropped:
 * per-Squad playtest scoping does not exist yet). Throws a 400 Error otherwise.
 */
export function normalizePairScope({ role, allowedTeams } = {}) {
  const r = role === undefined || role === null ? "owner" : role;
  if (typeof r !== "string" || !DEVICE_ROLES.includes(r)) throw badScope(`unknown role (expected one of: ${DEVICE_ROLES.join(", ")})`);
  if (r === "owner") return { role: "owner", allowedTeams: null };
  if (r === OWNER_PLAYTEST_ROLE) {
    if (allowedTeams !== undefined && allowedTeams !== null && !(Array.isArray(allowedTeams) && allowedTeams.length === 0)) {
      throw badScope("an owner-playtest device covers every Squad: leave allowedTeams out");
    }
    return { role: OWNER_PLAYTEST_ROLE, allowedTeams: null };
  }
  if (!Array.isArray(allowedTeams) || allowedTeams.length === 0) throw badScope("a bug-tester needs allowedTeams: a non-empty list of Squad ids");
  if (allowedTeams.length > MAX_ALLOWED_TEAMS) throw badScope(`allowedTeams: at most ${MAX_ALLOWED_TEAMS} Squads`);
  const out = [];
  for (const t of allowedTeams) {
    const id = typeof t === "string" ? t.trim().toLowerCase() : "";
    if (!TEAM_ID_RE.test(id)) throw badScope("allowedTeams: every entry must be a Squad id (a-z, 0-9, _ or -, max 64 chars)");
    if (!out.includes(id)) out.push(id);
  }
  return { role: "bug-tester", allowedTeams: out };
}

/** The role a stored device record has (pre-E6a records have none: owner). An unknown stored role is kept as-is (no rights). */
const deviceRoleOf = (d) => (typeof d?.role === "string" && d.role ? d.role : "owner");

/**
 * A stored record's allowedTeams: null for an owner or an owner-playtest device (every Squad; display only, it grants
 * nothing), else only the entries that are still valid Squad ids (fail closed).
 */
function deviceAllowedTeamsOf(d) {
  if (isOwnerDevice(d) || d?.role === OWNER_PLAYTEST_ROLE) return null;
  if (!Array.isArray(d?.allowedTeams)) return [];
  const out = [];
  for (const t of d.allowedTeams) {
    const id = typeof t === "string" ? t.trim().toLowerCase() : "";
    if (TEAM_ID_RE.test(id) && !out.includes(id)) out.push(id);
  }
  return out;
}
const CODE_TTL_MS = 300_000;
const DEFAULT_MESHNET_IP = "";
const DEFAULT_MESHNET_HOST = "";
const HOST_RE = /^[A-Za-z0-9.-]+$/;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const DEFAULT_ROOT_DIR = resolve(import.meta.dirname, "..");

const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");
const vibesquadHome = () => process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
export const tlsDir = () => join(vibesquadHome(), "tls");
const devicesFile = () => join(vibesquadHome(), "devices.json");

// ---- Network config ----

const inCgnat = (ip) => {
  const [a, b] = ip.split(".").map(Number);
  return a === 100 && b >= 64 && b <= 127;
};

const is192168 = (ip) => { const [a, b] = ip.split(".").map(Number); return a === 192 && b === 168; };

const isPrivateLanIpv4 = (ip) => {
  const [a, b] = ip.split(".").map(Number);
  if (a === 192 && b === 168) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
};

// Windows-era names (unchanged, unanchored) plus Linux bridges / virtual NICs (audit R22), which are anchored at the
// start of the name so `eth0`/`enp3s0`/`wlan0` never match. Tailscale stays on the first list (a CGNAT overlay is never
// a LAN address; detectMeshnetIp / TAILSCALE_IFACE_RE pick it for the meshnet slot). No Linux term matches `tailscale0`.
export const VIRTUAL_IFACE_RE = /vEthernet|WSL|Hyper-V|Docker|VMware|VirtualBox|NordLynx|Tailscale|ZeroTier|Loopback|TAP|TUN|^(?:docker\d*|br-|veth|virbr|lxc|lxd|cni|flannel|podman)/i;

// idea-518: os.networkInterfaces() is a synchronous GetAdaptersAddresses call. On a Windows box with vEthernet/WSL/VPN
// adapters it held the server loop ~2 s per call, and netConfig() ran it twice per /api/auth/status poll (~43% of the
// loop blocked, 'server unreachable' prompts). Now: one synchronous read the first time an address is needed (boot binds
// its listeners from it), then the snapshot is refreshed in a worker thread, single-flight, once it is NET_REFRESH_MS
// old; readers get the last snapshot meanwhile. A failed refresh keeps the last snapshot. A missing address stays null
// (fail closed: pair/start 503s, isAllowedHostHeader drops it), never a guess.
export const NET_REFRESH_MS = 30_000;
let ifaceSnap = null; // { at, ifaces }: the last os.networkInterfaces() result
let ifaceRefresh = null; // in-flight background refresh
let ifaceWorker = null;

const IFACE_WORKER_SRC = `const { parentPort } = require("node:worker_threads");
const { networkInterfaces } = require("node:os");
parentPort.on("message", () => { let r = null; try { r = networkInterfaces(); } catch {} parentPort.postMessage(r); });`;

/** os.networkInterfaces() run in a persistent, unref'd worker thread: the GetAdaptersAddresses wait is off the loop. */
function readInterfacesOffLoop() {
  return new Promise((ok, fail) => {
    let w = ifaceWorker;
    if (!w) {
      w = ifaceWorker = new Worker(IFACE_WORKER_SRC, { eval: true });
      w.unref();
      w.on("error", () => { if (ifaceWorker === w) ifaceWorker = null; });
      w.on("exit", () => { if (ifaceWorker === w) ifaceWorker = null; });
    }
    const done = (fn) => (v) => { w.off("message", onMsg); w.off("error", onErr); w.off("exit", onExit); fn(v); };
    const onMsg = done(ok);
    const onErr = done(fail);
    const onExit = done(() => fail(new Error("interface worker exited")));
    w.once("message", onMsg);
    w.once("error", onErr);
    w.once("exit", onExit);
    w.postMessage(0);
  });
}

/** Refreshes the interface snapshot off the loop. Single-flight: concurrent callers share one read. */
export function refreshNetInterfaces({ read = readInterfacesOffLoop, now = Date.now } = {}) {
  if (ifaceRefresh) return ifaceRefresh;
  const p = Promise.resolve()
    .then(read)
    .then(
      (ifaces) => {
        if (ifaces && typeof ifaces === "object") ifaceSnap = { at: now(), ifaces };
        else if (ifaceSnap) ifaceSnap = { ...ifaceSnap, at: now() }; // no answer: keep the last snapshot, retry after the TTL
      },
      () => { if (ifaceSnap) ifaceSnap = { ...ifaceSnap, at: now() }; },
    )
    .finally(() => { if (ifaceRefresh === p) ifaceRefresh = null; });
  ifaceRefresh = p;
  return p;
}

/** The current interface snapshot: synchronous only the first time, then the cached one (stale ones refresh in the background). */
export function netInterfaces({ now = Date.now, read } = {}) {
  if (!ifaceSnap) {
    let ifaces = {};
    try { ifaces = networkInterfaces() ?? {}; } catch { /* no interfaces known: every address stays null */ }
    ifaceSnap = { at: now(), ifaces };
  } else if (now() - ifaceSnap.at >= NET_REFRESH_MS) {
    refreshNetInterfaces(read ? { read, now } : { now }).catch(() => {});
  }
  return ifaceSnap.ifaces;
}

/** Test seam: install a snapshot (null = forget it, so the next read is the synchronous first one). */
export function setNetInterfacesForTest(ifaces, at = Date.now()) {
  ifaceSnap = ifaces ? { at, ifaces } : null;
  ifaceRefresh = null;
}

/** Home/office LAN IPv4: env override, else first physical RFC-1918 interface. */
export function detectLanIp(interfaces = netInterfaces(), env = process.env) {
  if (env.VIBESQUAD_LAN_IP) return env.VIBESQUAD_LAN_IP.trim();
  const ifaces = Object.entries(interfaces ?? {});
  const v4 = (list) => (list ?? []).filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address);

  const physical = ifaces.filter(([name]) => !VIRTUAL_IFACE_RE.test(name));
  for (const [, list] of physical) {
    const hit = v4(list).find(is192168);
    if (hit) return hit;
  }
  for (const [, list] of physical) {
    const hit = v4(list).find((ip) => !inCgnat(ip) && isPrivateLanIpv4(ip));
    if (hit) return hit;
  }
  for (const [, list] of ifaces) {
    const hit = v4(list).find(is192168);
    if (hit) return hit;
  }
  for (const [, list] of ifaces) {
    const hit = v4(list).find((ip) => !inCgnat(ip) && isPrivateLanIpv4(ip));
    if (hit) return hit;
  }
  return null;
}

// Forge cutover A4: Tailscale's interface (Linux `tailscale0`, the Windows "Tailscale" adapter). Name alone never picks it.
const TAILSCALE_IFACE_RE = /^tailscale\d*$/i;

/**
 * Meshnet / Tailscale IPv4 (one transport slot): env override, else the NordLynx interface, else the Tailscale interface's
 * 100.64.0.0/10 address, else any 100.64.0.0/10 address.
 */
export function detectMeshnetIp(interfaces = netInterfaces(), env = process.env) {
  if (env.VIBESQUAD_MESHNET_IP) return env.VIBESQUAD_MESHNET_IP;
  const ifaces = Object.entries(interfaces ?? {});
  const v4 = (list) => (list ?? []).filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address);
  for (const [name, list] of ifaces) if (/NordLynx/i.test(name) && v4(list)[0]) return v4(list)[0];
  for (const [name, list] of ifaces) {
    const hit = TAILSCALE_IFACE_RE.test(name) && v4(list).find(inCgnat);
    if (hit) return hit;
  }
  for (const [, list] of ifaces) {
    const hit = v4(list).find(inCgnat);
    if (hit) return hit;
  }
  return null;
}

export function netConfig() {
  const ifaces = netInterfaces(); // one snapshot for both addresses (idea-518)
  return {
    port: Number(process.env.VIBESQUAD_PORT || 4180),
    meshnetIp: detectMeshnetIp(ifaces),
    meshnetHost: process.env.VIBESQUAD_MESHNET_HOST || DEFAULT_MESHNET_HOST,
    lanIp: detectLanIp(ifaces),
  };
}

export function hasDistIndex(rootDir = DEFAULT_ROOT_DIR) {
  if (existsSync(join(rootDir, "dist", "index.html"))) return true;
  if (rootDir.includes(".worktrees")) {
    const fallbackDist = resolve(rootDir, "../..", "dist", "index.html");
    if (existsSync(fallbackDist)) return true;
  }
  return false;
}

/** True when the APK route would serve a file (same lookup as /VibeSquad.apk; called at request time, so the circular import is safe). */
export function isAndroidApkBuilt(rootDir = resolve(import.meta.dirname, "..")) {
  return existsSync(resolveAndroidApkPath(rootDir));
}

// idea-384 + idea-3773 (U6): the Windows desktop installer is only ever linked over https (plain-http redirects 301 to
// https). The Android APK is served over plain http so phone browsers that reject our self-signed CA ("Peer's
// certificate has an invalid signature") can still download it, verified out of band by its SHA-256 shown in the
// pairing dialog and `vs pair` (same bootstrap model as /ca.crt).
export const installerHttpsUrl = (host, port) => (host ? `https://${host}:${port}/VibeSquad-setup.exe` : null);
export const apkHttpUrl = (host, port) => (host ? `http://${host}:${port}/VibeSquad.apk` : null);
export const apkHttpsUrl = (host, port) => (host ? `https://${host}:${port}/VibeSquad.apk` : null);

/** Lowercase hex SHA-256 -> the CA-fingerprint display shape: `full` = 64 uppercase hex (matches Get-FileHash), `short` = first 16. */
export function artifactShaFingerprint(hex) {
  if (!/^[0-9a-f]{64}$/i.test(String(hex ?? ""))) return null;
  const full = String(hex).toUpperCase();
  return { full, short: full.slice(0, 16) };
}
const artifactShaFields = ({ desktopInstaller, androidApk }) => ({
  desktopInstallerSha256: artifactShaFingerprint(desktopInstaller),
  androidApkSha256: artifactShaFingerprint(androidApk),
});

/** H1: compact open restart request for the phone Host block; null when none, terminal, or the file is missing/corrupt. */
function restartRequestSummary() {
  try {
    const r = readRestartRequest(vibesquadHome());
    if (!r || typeof r.state !== "string" || RESTART_TERMINAL.has(r.state)) return null;
    return { id: r.id ?? null, state: r.state, windowAt: r.windowAt ?? null, deadlineAt: r.deadline ?? null, summary: `${r.state}${r.tip ? ` · ${r.tip}` : ""}` };
  } catch {
    return null;
  }
}

export function getAuthStatus(rootDir = DEFAULT_ROOT_DIR) {
  const { port, meshnetIp, meshnetHost, lanIp } = netConfig();
  const distReady = hasDistIndex(rootDir);
  const tlsRefused = isTlsRefused();
  const lanOff = isLanDisabled();
  const lanListening = !lanIp || isIpListening(lanIp);
  const meshnetListening = !meshnetIp || isIpListening(meshnetIp);
  const caState = checkServedCa();
  const caMismatch = !tlsRefused && !lanOff && (caState.status === "mismatch" || caState.status === "unknown");
  const boundLan = lanIp ? getBoundListenerInfo(lanIp) : null;
  const boundLanIsDual = Boolean(boundLan && boundLan.mode === "lan" && boundLan.certPem && boundLan.caFingerprint?.full);
  const lanCert = tlsRefused
    ? { covered: false, reason: lanIp ? TLS_UNAVAILABLE_REASON : null, oldIp: null }
    : lanOff
      ? { covered: false, reason: lanIp ? LAN_DISABLED_REASON : null, oldIp: null }
      : caMismatch
        ? { covered: false, reason: lanIp ? caState.reason : null, oldIp: null }
        : boundLanIsDual
          ? lanCertCoverage(lanIp, meshnetIp, { certPem: boundLan.certPem, includeOldIp: false })
          : lanCertCoverage(lanIp, meshnetIp, { includeOldIp: false });
  const meshnetCert = tlsRefused || lanOff
    ? { covered: false, reason: meshnetIp ? (lanOff ? LAN_DISABLED_REASON : TLS_UNAVAILABLE_REASON) : null, oldIp: null }
    : caMismatch
      ? { covered: false, reason: meshnetIp ? caState.reason : null, oldIp: null }
      : meshnetCertCoverage(meshnetIp, { includeOldIp: false });
  const lanCoveredAndListening = !tlsRefused && !lanOff && !caMismatch && lanCert.covered && lanListening;
  const lanUsableIp = lanCoveredAndListening && lanIp ? lanIp : null;
  const lanUsesDualCa = Boolean(lanUsableIp && boundLanIsDual);
  const usableMeshnetIp = !tlsRefused && !lanOff && !caMismatch && meshnetIp && meshnetCert.covered && meshnetListening ? meshnetIp : null;
  const publicLanReason = lanOff
    ? (lanIp ? LAN_DISABLED_REASON : null)
    : caMismatch
      ? (lanIp ? caState.reason : null)
      : !tlsRefused && lanIp && lanCert.covered && !lanListening
        ? NOT_LISTENING_REASON
        : lanCert.reason;
  const fp = safeCaFingerprint();
  return {
    ok: true,
    hostId: getHostId(),
    hostLabel: process.env.VIBESQUAD_HOST_LABEL || hostname(),
    headless: Boolean(process.env.VIBESQUAD_HEADLESS || process.env.INVOCATION_ID),
    restartRequest: restartRequestSummary(),
    port,
    meshnetIp,
    meshnetHost,
    lanIp,
    detectLanIp: lanIp,
    lanCertCovered: lanCoveredAndListening,
    lanCertReason: publicLanReason,
    distReady,
    caFingerprint: fp,
    ...(lanUsesDualCa ? { lanCaFingerprint: boundLan.caFingerprint, lanCaMode: "lan" } : {}),
    lanHttpsUrl: lanUsableIp ? `https://${lanUsableIp}:${port}` : null,
    lanCaUrl: lanUsableIp ? `http://${lanUsableIp}:${port}/ca.crt` : null,
    lanDesktopInstallerUrl: installerHttpsUrl(lanUsableIp, port),
    meshnetHttpsUrl: usableMeshnetIp && meshnetHost ? `https://${meshnetHost}:${port}` : null,
    caHttpUrl: usableMeshnetIp ? `http://${usableMeshnetIp}:${port}/ca.crt` : lanUsableIp ? `http://${lanUsableIp}:${port}/ca.crt` : null,
    desktopSetupHttpUrl: installerHttpsUrl(usableMeshnetIp || lanUsableIp, port),
  };
}

// ---- TLS artifacts (Root CA with Name Constraints + leaf) ----

/** The openssl the server runs: Git for Windows' copy when present (none on PATH there by default), else `openssl`. */
export function opensslBin() {
  const git = "C:\\Program Files\\Git\\usr\\bin\\openssl.exe";
  return existsSync(git) ? git : "openssl";
}

export function openssl(args, cwd) {
  return execFileSync(opensslBin(), args, { cwd, stdio: "pipe", windowsHide: true }).toString();
}

// Rule 2: only the current Windows user may read the keys. Run before any key is written.
function lockDown(dir) {
  if (process.platform !== "win32") return;
  const user = process.env.USERNAME;
  if (!user) throw new Error("USERNAME is not set; refusing to create TLS keys without restricting the directory");
  execFileSync("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], { stdio: "pipe", windowsHide: true });
}

// Secrets that live directly in ~/.vibesquad (VAPID private key, device token hashes, push endpoints, daemon password,
// the E5 relay host keypair).
export const HOME_SECRET_FILES = ["local-token", "vapid.json", "push-subs.json", "devices.json", "daemon-password", "host-keypair.json"];

/**
 * Restricts ~/.vibesquad to the current user: icacls on Windows, 0700 dir + 0600 secret files elsewhere.
 * Runs at every startup (not only when LAN/TLS is on). `deps` lets tests stub the platform and fs/exec calls.
 */
export function lockDownVibesquadHome({ home = vibesquadHome(), platform = process.platform, lock = lockDown, chmod = chmodSync, exists = existsSync, mkdir = mkdirSync } = {}) {
  mkdir(home, { recursive: true });
  if (platform === "win32") {
    lock(home);
    return;
  }
  try { chmod(home, 0o700); } catch {}
  for (const name of HOME_SECRET_FILES) {
    const f = join(home, name);
    if (exists(f)) {
      try { chmod(f, 0o600); } catch {}
    }
  }
}

const CA_VERSION = 4;
const LAN_CA_VERSION = 1;
const TLS_SWAP_FILES = ["ca.key", "ca.crt", "server.key", "server.crt", "ca.srl", "ca.cnf", "leaf.cnf", "meta.json"];
const LAN_TLS_SWAP_FILES = ["ca-lan.key", "ca-lan.crt", "server-lan.key", "server-lan.crt", "ca-lan.srl", "ca-lan.cnf", "leaf-lan.cnf", "meta-lan.json"];
const TLS_LOCK_OPTS = { timeoutMs: 15_000, checkProcessStart: true, keepProvenLive: true };
const warnedCaDrift = new Set();
const warnedCaKeyDamaged = new Set();

function unreadableTlsError(dir, code) {
  return new Error(
    `Could not read your existing phone security certificate or key (${code}). Existing files were kept so paired phones stay connected. Check file permissions on ${dir} and try again.`,
  );
}

function validateTlsConfig(cfg = netConfig()) {
  const { meshnetIp = detectMeshnetIp(), meshnetHost = DEFAULT_MESHNET_HOST, lanIp = detectLanIp() } = cfg ?? {};
  const okHost = meshnetHost && HOST_RE.test(meshnetHost) ? meshnetHost : "";
  const okMeshIp = meshnetIp && IPV4_RE.test(meshnetIp) ? meshnetIp : "";
  const okLanIp = lanIp && IPV4_RE.test(lanIp) ? lanIp : "";
  if ((meshnetHost && !okHost) || (meshnetIp && !okMeshIp) || (lanIp && !okLanIp)) {
    throw new Error("Cannot create phone security certificates: the configured host name or IP address contains unexpected characters.");
  }
  return { okHost, okMeshIp, okLanIp };
}

function caHasWideConstraints(caText) {
  return caText.includes("10.0.0.0") || caText.includes("172.16.0.0");
}

/**
 * Checks a certificate + private key pair using node:crypto only (never invokes openssl).
 * Returns { status: "missing" | "unreadable" | "invalid" | "ok", ... }.
 */
function statTlsEntry(filePath) {
  try {
    return { status: "exists", stat: statSync(filePath) };
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing", stat: null };
    return { status: "unreadable", stat: null, code: err?.code || "read error" };
  }
}

function tlsFileExists(filePath, errDir) {
  const res = statTlsEntry(filePath);
  if (res.status === "unreadable") throw unreadableTlsError(errDir, res.code);
  return res.status === "exists";
}

function listBackupFiles(backupPath) {
  try {
    return new Set(readdirSync(backupPath));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw unreadableTlsError(backupPath, err?.code || "read error");
  }
}

function checkCertKeyPair(crtFile, keyFile) {
  let crtPem;
  let keyPem;
  let crtMissing = false;
  try {
    crtPem = readFileSync(crtFile);
  } catch (err) {
    if (err?.code === "ENOENT") crtMissing = true;
    else return { status: "unreadable", error: err, code: err?.code || "read error" };
  }
  try {
    keyPem = readFileSync(keyFile);
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing" };
    return { status: "unreadable", error: err, code: err?.code || "read error" };
  }
  if (crtMissing) return { status: "missing" };
  try {
    const cert = new X509Certificate(crtPem);
    const priv = createPrivateKey(keyPem);
    const pubFromKey = createPublicKey(priv).export({ type: "spki", format: "der" });
    const pubFromCert = cert.publicKey.export({ type: "spki", format: "der" });
    if (!pubFromKey.equals(pubFromCert)) return { status: "invalid", reason: "key-mismatch" };
    return { status: "ok", cert };
  } catch {
    return { status: "invalid", reason: "parse-error" };
  }
}

function readCaText(crtFile, opensslFn = openssl) {
  try {
    return { ok: true, text: opensslFn(["x509", "-in", crtFile, "-noout", "-text"]), error: null };
  } catch (err) {
    return { ok: false, text: "", error: err };
  }
}

const LEAF_RENEW_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function isCertWithinValidity(cert, nowMs = Date.now(), renewLeadMs = 0) {
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  return Number.isFinite(from) && Number.isFinite(to) && nowMs >= from && nowMs <= to - renewLeadMs;
}

function readCaCert(crtFile, errDir) {
  let raw;
  try {
    raw = readFileSync(crtFile);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw unreadableTlsError(errDir, err?.code || "read error");
  }
  try {
    return new X509Certificate(raw);
  } catch {
    return null;
  }
}

function describeCaKeyIssue(caPair, keyFile) {
  if (caPair.status === "missing") return { code: "missing", text: "is missing" };
  if (caPair.reason === "key-mismatch") return { code: "mismatch", text: "does not match the CA certificate" };
  try {
    if (readFileSync(keyFile).length === 0) return { code: "empty", text: "is empty" };
  } catch {}
  return { code: "damaged", text: "is damaged" };
}

function warnCaKeyDamagedOnce(dir, caFp, issue) {
  const key = `${dir}|${caFp}|${issue.code}`;
  if (warnedCaKeyDamaged.has(key)) return;
  warnedCaKeyDamaged.add(key);
  console.warn(
    `[vibesquad] Your phone security CA key (ca.key) ${issue.text}. Paired phones keep working for now, but the server certificate cannot be renewed or changed for new addresses. Run \`vs tls renew\` to replace it (phones will need to pair again).`,
  );
}

function checkLiveCaAndLeaf(targetDir) {
  const ca = checkCertKeyPair(join(targetDir, "ca.crt"), join(targetDir, "ca.key"));
  if (ca.status === "unreadable") return { ca, leaf: null, complete: false, unreadable: ca };
  const leaf = checkCertKeyPair(join(targetDir, "server.crt"), join(targetDir, "server.key"));
  if (leaf.status === "unreadable") return { ca, leaf, complete: false, unreadable: leaf };
  return {
    ca,
    leaf,
    complete: ca.status === "ok" && leaf.status === "ok" && certSignedByCa(leaf.cert, ca.cert),
    unreadable: null,
  };
}

function checkCompleteUsableSet(targetDir) {
  const res = checkLiveCaAndLeaf(targetDir);
  return { complete: res.complete, unreadable: res.unreadable };
}

const FSYNC_IGNORE_CODES = new Set(["EINVAL", "ENOSYS", "EROFS", "EBADF", "EPERM", "EISDIR"]);

function fsyncFile(filePath, fsyncFn = fsyncSync) {
  let fd;
  try {
    fd = openSync(filePath, "r+");
  } catch (err) {
    if (err?.code === "EACCES" || err?.code === "EPERM" || err?.code === "EROFS") {
      fd = openSync(filePath, "r");
    } else {
      throw err;
    }
  }
  try {
    fsyncFn(fd, filePath);
  } catch (err) {
    if (!FSYNC_IGNORE_CODES.has(err?.code)) throw err;
  } finally {
    closeSync(fd);
  }
}

function fsyncDir(dirPath, fsyncFn = fsyncSync) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = openSync(dirPath, "r");
  } catch (err) {
    if (FSYNC_IGNORE_CODES.has(err?.code) || err?.code === "ENOENT") return;
    throw err;
  }
  try {
    fsyncFn(fd, dirPath);
  } catch (err) {
    if (!FSYNC_IGNORE_CODES.has(err?.code)) throw err;
  } finally {
    closeSync(fd);
  }
}

function writeTempFileNoFollow(tmpPath, data, { mode, fsyncFn = fsyncSync } = {}) {
  const existing = lstatSync(tmpPath, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isDirectory()) {
      throw new Error(`Refusing to overwrite directory at temporary TLS path: ${tmpPath}`);
    }
    unlinkSync(tmpPath);
  }
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmpPath, flags, mode ?? 0o666);
  try {
    writeFileSync(fd, data);
    if (process.platform !== "win32" && mode !== undefined) fchmodSync(fd, mode);
    try {
      fsyncFn(fd, tmpPath);
    } catch (err) {
      if (!FSYNC_IGNORE_CODES.has(err?.code)) throw err;
    }
  } catch (err) {
    try {
      closeSync(fd);
    } catch {}
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  closeSync(fd);
  const st = lstatSync(tmpPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw new Error(`Temporary TLS path is not a regular file: ${tmpPath}`);
  }
}

function copyFileIntoPlace(srcPath, dstPath, renameFn = renameSync, fsyncFn = fsyncSync, tmpSuffix = ".restore-tmp") {
  const tmpPath = `${dstPath}${tmpSuffix}`;
  let createdTmp = false;
  try {
    const data = readFileSync(srcPath);
    writeTempFileNoFollow(tmpPath, data, { mode: dstPath.endsWith(".key") ? 0o600 : undefined, fsyncFn });
    createdTmp = true;
    // On Windows, renaming over an existing file can fail; remove only after the copy succeeded.
    if (process.platform === "win32" && tlsFileExists(dstPath, resolve(dstPath, ".."))) rmSync(dstPath, { force: true });
    renameFn(tmpPath, dstPath);
    fsyncDir(resolve(dstPath, ".."), fsyncFn);
  } catch (err) {
    if (createdTmp) {
      try {
        unlinkSync(tmpPath);
      } catch {}
    }
    throw err;
  }
}

function writeMetaAtomic(metaPath, value, renameFn = renameSync, fsyncFn = fsyncSync, tmpSuffix = ".restore-tmp") {
  const tmpPath = `${metaPath}${tmpSuffix}`;
  let createdTmp = false;
  try {
    writeTempFileNoFollow(tmpPath, JSON.stringify(value), { fsyncFn });
    createdTmp = true;
    // On Windows, renaming over an existing file can fail; remove only after the temp write succeeded.
    if (process.platform === "win32" && tlsFileExists(metaPath, resolve(metaPath, ".."))) rmSync(metaPath, { force: true });
    renameFn(tmpPath, metaPath);
    fsyncDir(resolve(metaPath, ".."), fsyncFn);
  } catch (err) {
    if (createdTmp) {
      try {
        unlinkSync(tmpPath);
      } catch {}
    }
    throw err;
  }
}

function listLeftoverEntries(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return { backups: [], stages: [], restoreTmps: [] };
    throw unreadableTlsError(dir, err?.code || "read error");
  }
  const backups = [];
  const stages = [];
  const restoreTmps = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".backup-")) {
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch (err) {
          if (err?.code === "ENOENT") continue;
          throw unreadableTlsError(full, err?.code || "read error");
        }
        backups.push({ name: entry.name, path: full, mtimeMs });
      } else if (entry.name.startsWith(".renew-")) {
        let mtimeMs = 0;
        let unreadableError = null;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch (err) {
          if (err?.code === "ENOENT") continue;
          unreadableError = err;
        }
        stages.push({ name: entry.name, path: full, mtimeMs, unreadableError });
      }
    } else if (entry.isFile() && entry.name.endsWith(".restore-tmp")) {
      restoreTmps.push({ name: entry.name, path: full });
    }
  }
  backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
  stages.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { backups, stages, restoreTmps };
}

function logCaReplaced(reason) {
  console.warn(
    `[vibesquad] Phone security certificate replaced because ${reason}. Phones paired before must pair again (vs pair).`,
  );
}

function readTlsMeta(metaFile, dir, opts = {}) {
  try {
    readFileSync(metaFile);
  } catch (err) {
    if (err?.code === "ENOENT") {
      if (opts.recordWarning !== false) clearConfigWarning(metaFile);
      return { ok: true, exists: false, value: null };
    }
    throw unreadableTlsError(dir, err?.code || "read error");
  }
  const res = readJsonFileWithBom(metaFile, { fallback: null, label: "tls/meta.json", ...opts });
  if (res.detail) throw unreadableTlsError(dir, res.error?.split(":")[0] || "read error");
  return res;
}

function readRawTlsMeta(metaPath, errDir) {
  let raw;
  try {
    raw = readFileSync(metaPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, value: null };
    throw unreadableTlsError(errDir, err?.code || "read error");
  }
  try {
    const val = JSON.parse(raw.replace(/^\uFEFF/, ""));
    return { exists: true, value: val && typeof val === "object" && !Array.isArray(val) ? val : null };
  } catch {
    return { exists: true, value: null };
  }
}

function flushPendingReplaceLog(metaPath, errDir, liveCaFp, loggedFps, renameFn = renameSync) {
  const m = readRawTlsMeta(metaPath, errDir);
  const val = m.value;
  if (!val || typeof val.pendingReplaceLog !== "string" || !val.pendingReplaceLog) return false;
  if (val.pendingReplaceCaSha256 && val.pendingReplaceCaSha256 !== liveCaFp) return false;
  const dedupeKey = val.pendingReplaceCaSha256 || liveCaFp;
  if (!loggedFps.has(dedupeKey)) {
    logCaReplaced(val.pendingReplaceLog);
    loggedFps.add(dedupeKey);
  }
  const cleaned = { ...val };
  delete cleaned.pendingReplaceLog;
  delete cleaned.pendingReplaceCaSha256;
  writeMetaAtomic(metaPath, cleaned, renameFn);
  return true;
}

function certSignedByCa(leafCert, caCert) {
  try {
    return leafCert.verify(caCert.publicKey);
  } catch {
    return false;
  }
}

function readLiveLeafCert(dir) {
  let raw;
  try {
    raw = readFileSync(join(dir, "server.crt"));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw unreadableTlsError(dir, err?.code || "read error");
  }
  try {
    return new X509Certificate(raw);
  } catch {
    return null;
  }
}

/**
 * Recovers from an interrupted staged swap. Must be called while holding the TLS file lock so another live process's
 * staging or backup dir is never mistaken for a leftover.
 * Only restores a backup when the live CA itself is missing or broken; evaluates each backup overlaid on the live files
 * so partial backups from an interrupted swap still recover the CA.
 * When live ca.crt still parses, only accepts a backup or staging folder whose overlaid CA is that same certificate.
 * Never deletes any backup, staging dir, or *.restore-tmp while the live set isn't complete and usable.
 */
function recoverTlsLeftovers(dir, { renameFn = renameSync } = {}) {
  const { backups, stages, restoreTmps } = listLeftoverEntries(dir);
  if (backups.length === 0 && stages.length === 0 && restoreTmps.length === 0) {
    // Even without leftover dirs, flush any pending replacement log if killed between meta.json swap and log line.
    const liveCa = checkCertKeyPair(join(dir, "ca.crt"), join(dir, "ca.key"));
    if (liveCa.status === "unreadable") throw unreadableTlsError(dir, liveCa.code);
    if (liveCa.status === "ok") {
      flushPendingReplaceLog(join(dir, "meta.json"), dir, sha256Hex(liveCa.cert.raw), new Set(), renameFn);
    }
    return false;
  }

  const live = checkLiveCaAndLeaf(dir);
  if (live.unreadable) throw unreadableTlsError(dir, live.unreadable.code);

  // Read every backup and staging directory up front so an unreadable folder throws immediately and is never deleted.
  const readableBackups = [];
  for (const backup of backups) {
    const files = listBackupFiles(backup.path);
    if (files === null) continue;
    readableBackups.push({ ...backup, files });
  }
  const readableStages = [];
  for (const stage of stages) {
    if (stage.unreadableError) {
      if (live.complete) continue;
      throw unreadableTlsError(stage.path, stage.unreadableError?.code || "read error");
    }
    let files;
    try {
      files = listBackupFiles(stage.path);
    } catch (err) {
      if (live.complete) continue;
      throw err;
    }
    if (files === null) continue;
    readableStages.push({ ...stage, files });
  }

  let restored = false;
  if (live.ca.status !== "ok") {
    const liveCaCert = readCaCert(join(dir, "ca.crt"), dir);
    const liveCaFp = liveCaCert ? sha256Hex(liveCaCert.raw) : null;
    const liveLeafCert = readLiveLeafCert(dir);
    const candidates = [];
    for (const backup of readableBackups) {
      const hasBackupCaPart = backup.files.has("ca.crt") || backup.files.has("ca.key");
      if (!hasBackupCaPart) continue;
      const overlayPath = (name) => (backup.files.has(name) ? join(backup.path, name) : join(dir, name));
      const candidateCa = checkCertKeyPair(overlayPath("ca.crt"), overlayPath("ca.key"));
      if (candidateCa.status === "unreadable") throw unreadableTlsError(backup.path, candidateCa.code);
      if (candidateCa.status !== "ok") continue;
      if (liveCaFp && sha256Hex(candidateCa.cert.raw) !== liveCaFp) continue;
      candidates.push({
        backup,
        matchesLiveLeaf: Boolean(liveLeafCert && certSignedByCa(liveLeafCert, candidateCa.cert)),
      });
    }
    // Prefer the backup whose CA signed the live server.crt; fall back to newest folder mtime.
    candidates.sort((a, b) => {
      if (a.matchesLiveLeaf !== b.matchesLiveLeaf) return a.matchesLiveLeaf ? -1 : 1;
      return b.backup.mtimeMs - a.backup.mtimeMs;
    });
    for (const { backup } of candidates) {
      for (const name of TLS_SWAP_FILES) {
        if (!backup.files.has(name)) continue;
        const src = join(backup.path, name);
        try {
          copyFileIntoPlace(src, join(dir, name), renameFn);
        } catch (err) {
          throw new Error(
            `Found a previous phone security certificate saved in ${backup.path}, but could not restore it automatically (${err?.code || err?.message || "error"}). Do not delete that folder.`,
            { cause: err },
          );
        }
      }
      const afterRestore = checkCertKeyPair(join(dir, "ca.crt"), join(dir, "ca.key"));
      if (afterRestore.status === "unreadable") throw unreadableTlsError(dir, afterRestore.code);
      restored = afterRestore.status === "ok";
      if (restored) {
        tlsCache = undefined;
        console.warn("[vibesquad] Restored your previous phone security certificate after an interrupted update.");
        break;
      }
    }
    // If no usable backup restored the previous CA, finish an interrupted first setup or swap from a leftover
    // staging folder when live files overlaid with that folder form a complete, matching CA + server set.
    // When live ca.crt still parses, only accept a staging folder whose overlaid CA is that same certificate (idea-3775).
    if (!restored) {
      for (const stage of readableStages) {
        const hasStageCaPart = stage.files.has("ca.crt") || stage.files.has("ca.key");
        if (!hasStageCaPart) continue;
        const overlayPath = (name) => (stage.files.has(name) ? join(stage.path, name) : join(dir, name));
        const candidateCa = checkCertKeyPair(overlayPath("ca.crt"), overlayPath("ca.key"));
        if (candidateCa.status === "unreadable") throw unreadableTlsError(stage.path, candidateCa.code);
        if (candidateCa.status !== "ok") continue;
        if (liveCaFp && sha256Hex(candidateCa.cert.raw) !== liveCaFp) continue;
        const candidateLeaf = checkCertKeyPair(overlayPath("server.crt"), overlayPath("server.key"));
        if (candidateLeaf.status === "unreadable") throw unreadableTlsError(stage.path, candidateLeaf.code);
        if (candidateLeaf.status !== "ok") continue;
        if (!certSignedByCa(candidateLeaf.cert, candidateCa.cert)) continue;
        if (!isCertWithinValidity(candidateCa.cert) || !isCertWithinValidity(candidateLeaf.cert)) continue;
        for (const name of TLS_SWAP_FILES) {
          if (!stage.files.has(name)) continue;
          const src = join(stage.path, name);
          try {
            copyFileIntoPlace(src, join(dir, name), renameFn);
          } catch (err) {
            throw new Error(
              `Found an interrupted phone security certificate update in ${stage.path}, but could not finish applying it automatically (${err?.code || err?.message || "error"}). Do not delete that folder.`,
              { cause: err },
            );
          }
        }
        const afterStage = checkLiveCaAndLeaf(dir);
        if (afterStage.unreadable) throw unreadableTlsError(dir, afterStage.unreadable.code);
        if (afterStage.complete) {
          restored = true;
          tlsCache = undefined;
          console.warn("[vibesquad] Finished setting up your phone security certificate after an interrupted update.");
          break;
        }
      }
    }
  }

  const finalLive = checkLiveCaAndLeaf(dir);
  if (finalLive.unreadable) throw unreadableTlsError(dir, finalLive.unreadable.code);
  if (finalLive.ca.status === "ok") {
    const liveCaFp = sha256Hex(finalLive.ca.cert.raw);
    const loggedFps = new Set();
    flushPendingReplaceLog(join(dir, "meta.json"), dir, liveCaFp, loggedFps, renameFn);
    for (const stage of readableStages) {
      flushPendingReplaceLog(join(stage.path, "meta.json"), stage.path, liveCaFp, loggedFps, renameFn);
    }
  }
  if (finalLive.complete) {
    for (const d of [...readableBackups, ...readableStages]) {
      try {
        rmSync(d.path, { recursive: true, force: true });
      } catch {}
    }
    for (const f of restoreTmps) {
      try {
        rmSync(f.path, { force: true });
      } catch {}
    }
  }
  return restored;
}

function parseCaConstraints(caText) {
  const block = /X509v3 Name Constraints:[^\r\n]*\r?\n([\s\S]*?)\r?\n\s*(?:X509v3 |Signature Algorithm)/.exec(caText)?.[1];
  if (!block || /Excluded:/i.test(block) || !/Permitted:/i.test(block)) return null;
  const dns = [];
  const ips = [];
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === "Permitted:") continue;
    if (line.startsWith("DNS:")) {
      const host = line.slice(4);
      if (!host || !HOST_RE.test(host)) return null;
      dns.push(host);
    } else if (line.startsWith("IP:")) {
      const m = /^IP:(\d{1,3}(?:\.\d{1,3}){3})\/255\.255\.255\.255$/.exec(line);
      if (!m) return null;
      ips.push(m[1]);
    } else {
      return null;
    }
  }
  return { dns, ips };
}

function rebuildMetaCaFromCert(caText, live = null) {
  const parsed = parseCaConstraints(caText);
  if (!parsed) return null;
  const hosts = parsed.dns.filter((h) => h !== "localhost");
  if (hosts.length > 1) return null;
  const host = hosts[0] ?? "";
  const nonLoopbackIps = parsed.ips.filter((ip) => ip !== "127.0.0.1");
  if (nonLoopbackIps.length > 2) return null;
  const meshIps = nonLoopbackIps.filter(inCgnat);
  const otherIps = nonLoopbackIps.filter((ip) => !inCgnat(ip));
  if (meshIps.length > 1) return null;
  if (meshIps.length === 1) {
    return {
      host,
      ip: meshIps[0],
      lanIp: otherIps[0] ?? "",
      v: CA_VERSION,
    };
  }
  if (otherIps.length === 0) {
    return { host, ip: "", lanIp: "", v: CA_VERSION };
  }
  if (otherIps.length === 1) {
    const only = otherIps[0];
    if (live?.okMeshIp === only || !isPrivateLanIpv4(only)) {
      return { host, ip: only, lanIp: "", v: CA_VERSION };
    }
    // Single RFC-1918 IP with no CGNAT address and missing/corrupt meta.json: it may be a non-CGNAT VIBESQUAD_MESHNET_IP
    // or a home-network IP. Keep the CA rather than risk rotating a pinned phone CA.
    return {
      host,
      ip: "",
      lanIp: only,
      v: CA_VERSION,
      ...(host ? {} : { ambiguous: true }),
    };
  }
  // Two non-CGNAT IPs: one is likely a non-CGNAT VIBESQUAD_MESHNET_IP and one is the LAN IP.
  if (live?.okMeshIp && otherIps.includes(live.okMeshIp)) {
    return {
      host,
      ip: live.okMeshIp,
      lanIp: otherIps.find((ip) => ip !== live.okMeshIp) ?? "",
      v: CA_VERSION,
    };
  }
  if (live?.okLanIp && otherIps.includes(live.okLanIp)) {
    return {
      host,
      ip: otherIps.find((ip) => ip !== live.okLanIp) ?? "",
      lanIp: live.okLanIp,
      v: CA_VERSION,
    };
  }
  return {
    host,
    ip: otherIps[0],
    lanIp: otherIps[1],
    v: CA_VERSION,
    ...(host ? {} : { ambiguous: true }),
  };
}

function isMetaCaShapeOk(ca) {
  return (
    ca !== null &&
    typeof ca === "object" &&
    !Array.isArray(ca) &&
    typeof ca.host === "string" &&
    typeof ca.ip === "string" &&
    typeof ca.lanIp === "string" &&
    typeof ca.v === "number"
  );
}

function describeAddresses({ host, ip, lanIp }) {
  const parts = [];
  if (ip) parts.push(ip);
  if (host) parts.push(host);
  if (lanIp && !parts.length) parts.push(lanIp);
  return parts.length ? parts.join(" / ") : "none";
}

function warnCaDriftOnce(dir, stored, live, reason) {
  const key = `${dir}|${stored.host}|${stored.ip}|${stored.lanIp}|${live.host}|${live.ip}|${live.lanIp}|${reason}`;
  if (warnedCaDrift.has(key)) return;
  warnedCaDrift.add(key);
  console.warn(
    `[vibesquad] Phone security certificate was kept so paired phones stay connected (${reason}: saved ${describeAddresses(stored)}, detected ${describeAddresses(live)}). If this PC permanently moved to a new Meshnet address, run: vs tls renew`,
  );
}

function caPermitsIp(caText, ip) {
  if (!caText || !ip || !IPV4_RE.test(ip)) return false;
  const parsed = parseCaConstraints(caText);
  if (!parsed) return false;
  return parsed.ips.includes(ip);
}

function lanCaConstraintsOk(caText, lanIp) {
  if (!caText || !lanIp || !IPV4_RE.test(lanIp)) return false;
  const bcMatch = /X509v3 Basic Constraints:\s*critical\s*\r?\n\s*([^\r\n]+)/i.exec(caText);
  if (!bcMatch) return false;
  const bcLine = bcMatch[1].trim();
  if (!/\bCA:TRUE\b/i.test(bcLine) || !/\bpathlen:0\b/i.test(bcLine)) return false;
  const kuMatch = /X509v3 Key Usage:\s*critical\s*\r?\n\s*([^\r\n]+)/i.exec(caText);
  if (!kuMatch) return false;
  const kuTokens = kuMatch[1]
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!kuTokens.includes("certificate sign") || !kuTokens.every((t) => t === "certificate sign" || t === "crl sign")) {
    return false;
  }
  if (!/X509v3 Name Constraints:\s*critical/i.test(caText)) return false;
  const parsed = parseCaConstraints(caText);
  if (!parsed) return false;
  if (parsed.dns.length !== 1 || parsed.dns[0] !== "localhost") return false;
  const allowedIps = new Set(["127.0.0.1", lanIp]);
  if (!parsed.ips.includes("127.0.0.1") || !parsed.ips.includes(lanIp)) return false;
  return parsed.ips.every((ip) => allowedIps.has(ip));
}

function writeCaFiles(dir, { okHost, okMeshIp, okLanIp }, opensslFn = openssl) {
  const f = (n) => join(dir, n);
  const permitted = ["permitted;DNS:localhost", "permitted;IP:127.0.0.1/255.255.255.255"];
  if (okHost) permitted.push(`permitted;DNS:${okHost}`);
  for (const ip of new Set([okMeshIp, okLanIp])) if (ip) permitted.push(`permitted;IP:${ip}/255.255.255.255`);
  const cnSuffix = randomBytes(4).toString("hex");
  writeFileSync(
    f("ca.cnf"),
    [
      "[req]",
      "distinguished_name = dn",
      "prompt = no",
      "[dn]",
      `CN = VibeSquad Local CA (${cnSuffix})`,
      "[v3_ca]",
      "basicConstraints = critical, CA:TRUE, pathlen:0",
      "keyUsage = critical, keyCertSign, cRLSign",
      "subjectKeyIdentifier = hash",
      `nameConstraints = critical, ${permitted.join(", ")}`,
      "",
    ].join("\n"),
  );
  opensslFn(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", f("ca.key")]);
  if (process.platform !== "win32") chmodSync(f("ca.key"), 0o600);
  opensslFn([
    "req",
    "-x509",
    "-new",
    "-key",
    f("ca.key"),
    "-sha256",
    "-days",
    "3650",
    "-config",
    f("ca.cnf"),
    "-extensions",
    "v3_ca",
    "-out",
    f("ca.crt"),
  ]);
}

function writeLanCaFiles(dir, lanIp, opensslFn = openssl) {
  const f = (n) => join(dir, n);
  const permitted = [
    "permitted;DNS:localhost",
    "permitted;IP:127.0.0.1/255.255.255.255",
    `permitted;IP:${lanIp}/255.255.255.255`,
  ];
  const cnSuffix = randomBytes(4).toString("hex");
  writeFileSync(
    f("ca-lan.cnf"),
    [
      "[req]",
      "distinguished_name = dn",
      "prompt = no",
      "[dn]",
      `CN = VibeSquad LAN CA (${cnSuffix})`,
      "[v3_ca]",
      "basicConstraints = critical, CA:TRUE, pathlen:0",
      "keyUsage = critical, keyCertSign, cRLSign",
      "subjectKeyIdentifier = hash",
      `nameConstraints = critical, ${permitted.join(", ")}`,
      "",
    ].join("\n"),
  );
  opensslFn(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", f("ca-lan.key")]);
  if (process.platform !== "win32") chmodSync(f("ca-lan.key"), 0o600);
  opensslFn([
    "req",
    "-x509",
    "-new",
    "-key",
    f("ca-lan.key"),
    "-sha256",
    "-days",
    "3650",
    "-config",
    f("ca-lan.cnf"),
    "-extensions",
    "v3_ca",
    "-out",
    f("ca-lan.crt"),
  ]);
}

function writeLanLeafFiles(dir, lanIp, opensslFn = openssl, { caDir = dir } = {}) {
  const f = (n) => join(dir, n);
  const san = ["DNS:localhost", `IP:${lanIp}`, "IP:127.0.0.1"];
  writeFileSync(
    f("leaf-lan.cnf"),
    [
      "[req]",
      "distinguished_name = dn",
      "prompt = no",
      "[dn]",
      "CN = localhost",
      "[v3_leaf]",
      "basicConstraints = critical, CA:FALSE",
      "keyUsage = critical, digitalSignature, keyEncipherment",
      "extendedKeyUsage = serverAuth",
      `subjectAltName = ${san.join(", ")}`,
      "",
    ].join("\n"),
  );
  opensslFn(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", f("server-lan.key")]);
  if (process.platform !== "win32") chmodSync(f("server-lan.key"), 0o600);
  opensslFn(["req", "-new", "-key", f("server-lan.key"), "-config", f("leaf-lan.cnf"), "-out", f("server-lan.csr")]);
  opensslFn([
    "x509",
    "-req",
    "-in",
    f("server-lan.csr"),
    "-CA",
    join(caDir, "ca-lan.crt"),
    "-CAkey",
    join(caDir, "ca-lan.key"),
    "-CAserial",
    f("ca-lan.srl"),
    "-CAcreateserial",
    "-days",
    "825",
    "-sha256",
    "-extfile",
    f("leaf-lan.cnf"),
    "-extensions",
    "v3_leaf",
    "-out",
    f("server-lan.crt"),
  ]);
}

function listLanLeftoverEntries(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return { backups: [], stages: [], lanTmps: [] };
    throw unreadableTlsError(dir, err?.code || "read error");
  }
  const backups = [];
  const stages = [];
  const lanTmps = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".lan-backup-")) {
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch (err) {
          if (err?.code === "ENOENT") continue;
          throw unreadableTlsError(full, err?.code || "read error");
        }
        backups.push({ name: entry.name, path: full, mtimeMs });
      } else if (entry.name.startsWith(".lan-renew-")) {
        let mtimeMs = 0;
        let unreadableError = null;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch (err) {
          if (err?.code === "ENOENT") continue;
          unreadableError = err;
        }
        stages.push({ name: entry.name, path: full, mtimeMs, unreadableError });
      }
    } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".lan-tmp")) {
      lanTmps.push({ name: entry.name, path: full });
    }
  }
  backups.sort((a, b) => b.mtimeMs - a.mtimeMs);
  stages.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { backups, stages, lanTmps };
}

function readLiveLanLeafCert(dir) {
  let raw;
  try {
    raw = readFileSync(join(dir, "server-lan.crt"));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw unreadableTlsError(dir, err?.code || "read error");
  }
  try {
    return new X509Certificate(raw);
  } catch {
    return null;
  }
}

const LAN_LEAF_SWAP_FILES = ["leaf-lan.cnf", "ca-lan.srl", "server-lan.key", "server-lan.crt"];

/**
 * Recovers ca-lan from an interrupted staged swap (.lan-backup-*, .lan-renew-*, *.lan-tmp).
 * Must be called while holding the .tls-lan file lock; never touches primary TLS leftovers.
 */
function recoverLanTlsLeftovers(dir, { lanIp = null, nowMs = Date.now(), renameFn = renameSync, fsyncFn = fsyncSync } = {}) {
  const { backups, stages, lanTmps } = listLanLeftoverEntries(dir);
  if (backups.length === 0 && stages.length === 0 && lanTmps.length === 0) return false;

  const live = checkLanSetComplete(dir);
  if (live.unreadable) throw unreadableTlsError(dir, live.unreadable.code);

  const readableBackups = [];
  for (const backup of backups) {
    const files = listBackupFiles(backup.path);
    if (files === null) continue;
    readableBackups.push({ ...backup, files });
  }
  const readableStages = [];
  for (const stage of stages) {
    if (stage.unreadableError) {
      if (live.complete) continue;
      throw unreadableTlsError(stage.path, stage.unreadableError?.code || "read error");
    }
    let files;
    try {
      files = listBackupFiles(stage.path);
    } catch (err) {
      if (live.complete) continue;
      throw err;
    }
    if (files === null) continue;
    readableStages.push({ ...stage, files });
  }

  let restored = false;
  if (live.ca.status !== "ok") {
    const liveCaCert = readCaCert(join(dir, "ca-lan.crt"), dir);
    const liveCaFp = liveCaCert ? sha256Hex(liveCaCert.raw) : null;
    const liveLeafCert = readLiveLanLeafCert(dir);
    const candidates = [];
    for (const backup of readableBackups) {
      const hasBackupCaPart = backup.files.has("ca-lan.crt") || backup.files.has("ca-lan.key");
      if (!hasBackupCaPart) continue;
      const overlayPath = (name) => (backup.files.has(name) ? join(backup.path, name) : join(dir, name));
      const candidateCa = checkCertKeyPair(overlayPath("ca-lan.crt"), overlayPath("ca-lan.key"));
      if (candidateCa.status === "unreadable") throw unreadableTlsError(backup.path, candidateCa.code);
      if (candidateCa.status !== "ok") continue;
      if (liveCaFp && sha256Hex(candidateCa.cert.raw) !== liveCaFp) continue;
      candidates.push({
        backup,
        matchesLiveLeaf: Boolean(liveLeafCert && certSignedByCa(liveLeafCert, candidateCa.cert)),
      });
    }
    candidates.sort((a, b) => {
      if (a.matchesLiveLeaf !== b.matchesLiveLeaf) return a.matchesLiveLeaf ? -1 : 1;
      return b.backup.mtimeMs - a.backup.mtimeMs;
    });
    for (const { backup } of candidates) {
      for (const name of LAN_TLS_SWAP_FILES) {
        if (!backup.files.has(name)) continue;
        copyFileIntoPlace(join(backup.path, name), join(dir, name), renameFn, fsyncFn, ".lan-tmp");
      }
      const afterRestore = checkCertKeyPair(join(dir, "ca-lan.crt"), join(dir, "ca-lan.key"));
      if (afterRestore.status === "unreadable") throw unreadableTlsError(dir, afterRestore.code);
      if (afterRestore.status === "ok") {
        restored = true;
        lanTlsCache = undefined;
        break;
      }
    }
    if (!restored) {
      for (const stage of readableStages) {
        const hasStageCaPart = stage.files.has("ca-lan.crt") || stage.files.has("ca-lan.key");
        if (!hasStageCaPart) continue;
        const overlayPath = (name) => (stage.files.has(name) ? join(stage.path, name) : join(dir, name));
        const candidateCa = checkCertKeyPair(overlayPath("ca-lan.crt"), overlayPath("ca-lan.key"));
        if (candidateCa.status === "unreadable") throw unreadableTlsError(stage.path, candidateCa.code);
        if (candidateCa.status !== "ok") continue;
        if (liveCaFp && sha256Hex(candidateCa.cert.raw) !== liveCaFp) continue;
        const candidateLeaf = checkCertKeyPair(overlayPath("server-lan.crt"), overlayPath("server-lan.key"));
        if (candidateLeaf.status === "unreadable") throw unreadableTlsError(stage.path, candidateLeaf.code);
        if (candidateLeaf.status !== "ok") continue;
        if (!certSignedByCa(candidateLeaf.cert, candidateCa.cert)) continue;
        if (!isCertWithinValidity(candidateCa.cert, nowMs) || !isCertWithinValidity(candidateLeaf.cert, nowMs)) continue;
        for (const name of LAN_TLS_SWAP_FILES) {
          if (!stage.files.has(name)) continue;
          copyFileIntoPlace(join(stage.path, name), join(dir, name), renameFn, fsyncFn, ".lan-tmp");
        }
        const afterStage = checkLanSetComplete(dir);
        if (afterStage.unreadable) throw unreadableTlsError(dir, afterStage.unreadable.code);
        if (afterStage.complete) {
          restored = true;
          lanTlsCache = undefined;
          break;
        }
      }
    }
  } else {
    // Live CA is healthy: still recover an interrupted staged leaf swap (.lan-renew-*) when the live leaf is
    // missing, mismatched, expired/near-expiry, or does not cover the requested lanIp.
    const liveLeafUsable =
      live.complete &&
      isCertWithinValidity(live.leaf.cert, nowMs, LEAF_RENEW_WINDOW_MS) &&
      (!lanIp || live.leaf.cert.checkIP(lanIp) === lanIp);
    if (!liveLeafUsable) {
      const leafCandidates = [];
      for (const stage of readableStages) {
        const hasStageLeafPart = stage.files.has("server-lan.crt") || stage.files.has("server-lan.key");
        if (!hasStageLeafPart) continue;
        const overlayPath = (name) => (stage.files.has(name) ? join(stage.path, name) : join(dir, name));
        const candidateLeaf = checkCertKeyPair(overlayPath("server-lan.crt"), overlayPath("server-lan.key"));
        if (candidateLeaf.status === "unreadable") throw unreadableTlsError(stage.path, candidateLeaf.code);
        if (candidateLeaf.status !== "ok") continue;
        if (!certSignedByCa(candidateLeaf.cert, live.ca.cert)) continue;
        if (!isCertWithinValidity(candidateLeaf.cert, nowMs)) continue;
        const candidateFresh = isCertWithinValidity(candidateLeaf.cert, nowMs, LEAF_RENEW_WINDOW_MS);
        const candidateHasIp = !lanIp || candidateLeaf.cert.checkIP(lanIp) === lanIp;
        if (live.complete && (!candidateFresh || !candidateHasIp)) continue;
        leafCandidates.push({ stage, ideal: candidateFresh && candidateHasIp });
      }
      leafCandidates.sort((a, b) => {
        if (a.ideal !== b.ideal) return a.ideal ? -1 : 1;
        return b.stage.mtimeMs - a.stage.mtimeMs;
      });
      for (const { stage } of leafCandidates) {
        for (const name of LAN_LEAF_SWAP_FILES) {
          if (!stage.files.has(name)) continue;
          copyFileIntoPlace(join(stage.path, name), join(dir, name), renameFn, fsyncFn, ".lan-tmp");
        }
        const afterStage = checkLanSetComplete(dir);
        if (afterStage.unreadable) throw unreadableTlsError(dir, afterStage.unreadable.code);
        if (afterStage.complete) {
          restored = true;
          lanTlsCache = undefined;
          break;
        }
      }
    }
  }

  const finalLive = checkLanSetComplete(dir);
  if (finalLive.unreadable) throw unreadableTlsError(dir, finalLive.unreadable.code);
  if (finalLive.complete) {
    for (const d of [...readableBackups, ...readableStages]) {
      try {
        rmSync(d.path, { recursive: true, force: true });
      } catch {}
    }
    for (const f of lanTmps) {
      try {
        rmSync(f.path, { force: true });
      } catch {}
    }
  }
  return restored;
}

function checkLanSetComplete(dir) {
  const ca = checkCertKeyPair(join(dir, "ca-lan.crt"), join(dir, "ca-lan.key"));
  if (ca.status === "unreadable") return { ca, leaf: null, complete: false, unreadable: ca };
  const leaf = checkCertKeyPair(join(dir, "server-lan.crt"), join(dir, "server-lan.key"));
  if (leaf.status === "unreadable") return { ca, leaf, complete: false, unreadable: leaf };
  return {
    ca,
    leaf,
    complete: ca.status === "ok" && leaf.status === "ok" && certSignedByCa(leaf.cert, ca.cert),
    unreadable: null,
  };
}

function writeLanLeafFilesStaged(dir, lanIp, { opensslFn = openssl, renameFn = renameSync, fsyncFn = fsyncSync, caCert = null } = {}) {
  const stageDir = mkdtempSync(join(dir, ".lan-renew-"));
  let swapStarted = false;
  let swapDone = false;
  try {
    lockDown(stageDir);
    if (tlsFileExists(join(dir, "ca-lan.srl"), dir)) {
      copyFileSync(join(dir, "ca-lan.srl"), join(stageDir, "ca-lan.srl"));
    }
    writeLanLeafFiles(stageDir, lanIp, opensslFn, { caDir: dir });
    rmSync(join(stageDir, "server-lan.csr"), { force: true });
    const stagedLeaf = checkCertKeyPair(join(stageDir, "server-lan.crt"), join(stageDir, "server-lan.key"));
    if (stagedLeaf.status !== "ok" || (caCert && !certSignedByCa(stagedLeaf.cert, caCert))) {
      throw new Error("The new Home LAN server certificate failed its safety check.");
    }
    const stagedNames = LAN_LEAF_SWAP_FILES.filter((name) =>
      tlsFileExists(join(stageDir, name), stageDir),
    );
    for (const name of stagedNames) {
      const src = join(stageDir, name);
      if (process.platform !== "win32" && name.endsWith(".key")) chmodSync(src, 0o600);
      fsyncFile(src, fsyncFn);
    }
    fsyncDir(stageDir, fsyncFn);
    swapStarted = true;
    for (const name of stagedNames) {
      const src = join(stageDir, name);
      const dst = join(dir, name);
      if (process.platform === "win32" && tlsFileExists(dst, dir)) rmSync(dst, { force: true });
      renameFn(src, dst);
    }
    fsyncDir(dir, fsyncFn);
    swapDone = true;
  } finally {
    if (!swapStarted || swapDone) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function buildAndSwapLanTls(dir, lanIp, { opensslFn = openssl, renameFn = renameSync, fsyncFn = fsyncSync } = {}) {
  const stageDir = mkdtempSync(join(dir, ".lan-renew-"));
  let backupDir = null;
  const backedUp = [];
  let keepBackup = false;
  try {
    lockDown(stageDir);
    writeLanCaFiles(stageDir, lanIp, opensslFn);
    writeLanLeafFiles(stageDir, lanIp, opensslFn);
    rmSync(join(stageDir, "server-lan.csr"), { force: true });

    const stagedCa = checkCertKeyPair(join(stageDir, "ca-lan.crt"), join(stageDir, "ca-lan.key"));
    const stagedText = stagedCa.status === "ok" ? readCaText(join(stageDir, "ca-lan.crt"), opensslFn) : null;
    const stagedLeaf = checkCertKeyPair(join(stageDir, "server-lan.crt"), join(stageDir, "server-lan.key"));
    if (
      stagedCa.status !== "ok" ||
      !stagedText?.ok ||
      !lanCaConstraintsOk(stagedText.text, lanIp) ||
      stagedLeaf.status !== "ok" ||
      !certSignedByCa(stagedLeaf.cert, stagedCa.cert)
    ) {
      throw new Error("The new Home LAN security certificate failed its safety check.");
    }
    const stagedMeta = { ca: { lanIp, v: LAN_CA_VERSION }, leaf: { lanIp } };
    writeFileSync(join(stageDir, "meta-lan.json"), JSON.stringify(stagedMeta));

    backupDir = mkdtempSync(join(dir, ".lan-backup-"));
    lockDown(backupDir);
    const toSwap = LAN_TLS_SWAP_FILES.filter((n) => tlsFileExists(join(stageDir, n), stageDir));
    for (const name of toSwap) {
      if (process.platform !== "win32" && name.endsWith(".key")) chmodSync(join(stageDir, name), 0o600);
      fsyncFile(join(stageDir, name), fsyncFn);
    }
    fsyncDir(stageDir, fsyncFn);
    const installed = [];
    try {
      for (const name of toSwap) {
        const livePath = join(dir, name);
        if (tlsFileExists(livePath, dir)) {
          renameFn(livePath, join(backupDir, name));
          backedUp.push(name);
        }
      }
      if (backedUp.length > 0) fsyncDir(backupDir, fsyncFn);
      for (const name of toSwap) {
        renameFn(join(stageDir, name), join(dir, name));
        installed.push(name);
      }
      fsyncDir(dir, fsyncFn);
    } catch (swapErr) {
      let rollbackFailed = false;
      for (const name of [...installed].reverse()) {
        try {
          rmSync(join(dir, name), { force: true });
        } catch {
          rollbackFailed = true;
        }
      }
      for (const name of [...backedUp].reverse()) {
        try {
          copyFileIntoPlace(join(backupDir, name), join(dir, name), renameFn, fsyncFn, ".lan-tmp");
        } catch {
          rollbackFailed = true;
        }
      }
      if (rollbackFailed) {
        keepBackup = true;
        throw new Error(
          `Could not finish updating the Home LAN security certificate, and restoring the previous files failed. Previous files are saved in ${backupDir}.`,
          { cause: swapErr },
        );
      }
      throw swapErr;
    }

    if (backedUp.length > 0 && !checkLanSetComplete(dir).complete) {
      keepBackup = true;
    }
    lockDown(dir);
  } finally {
    if (!keepBackup) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {}
    }
    if (backupDir && !keepBackup && (backedUp.length === 0 || checkLanSetComplete(dir).complete)) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function fileStamp(filePath) {
  const st = statSync(filePath, { throwIfNoEntry: false });
  return st ? `${st.mtimeMs}:${st.size}` : "missing";
}

function ensureLanTls(lanIp, { opensslFn = openssl, renameFn = renameSync, fsyncFn = fsyncSync, nowMs = Date.now() } = {}) {
  const dir = tlsDir();
  lockDownVibesquadHome();
  mkdirSync(dir, { recursive: true });
  return withFileLockSync(
    join(dir, ".tls-lan"),
    () => {
      lockDown(dir);
      recoverLanTlsLeftovers(dir, { lanIp, nowMs, renameFn, fsyncFn });
      const f = (n) => join(dir, n);
      const metaPath = f("meta-lan.json");
      const metaRead = readRawTlsMeta(metaPath, dir);
      const meta = metaRead.value;
      const caPair = checkCertKeyPair(f("ca-lan.crt"), f("ca-lan.key"));
      if (caPair.status === "unreadable") throw unreadableTlsError(dir, caPair.code);

      let keepCa = false;
      let metaNeedsWrite = false;
      if (caPair.status === "ok" && isCertWithinValidity(caPair.cert, nowMs, LEAF_RENEW_WINDOW_MS)) {
        const caTextRes = readCaText(f("ca-lan.crt"), opensslFn);
        if (caTextRes.ok && lanCaConstraintsOk(caTextRes.text, lanIp)) {
          keepCa = true;
          const metaOk =
            meta &&
            meta.ca &&
            meta.ca.v === LAN_CA_VERSION &&
            meta.ca.lanIp === lanIp;
          if (!metaOk) metaNeedsWrite = true;
        }
      }

      if (!keepCa) {
        buildAndSwapLanTls(dir, lanIp, { opensslFn, renameFn, fsyncFn });
        recoverLanTlsLeftovers(dir, { lanIp, nowMs, renameFn, fsyncFn });
      } else {
        const leafPair = checkCertKeyPair(f("server-lan.crt"), f("server-lan.key"));
        if (leafPair.status === "unreadable") throw unreadableTlsError(dir, leafPair.code);
        const leafExists = leafPair.status === "ok";
        const leafSigned = leafExists && certSignedByCa(leafPair.cert, caPair.cert);
        const leafFresh = leafExists && isCertWithinValidity(leafPair.cert, nowMs, LEAF_RENEW_WINDOW_MS);
        const leafHasIp = leafExists && leafPair.cert.checkIP(lanIp) === lanIp;
        if (!leafSigned || !leafFresh || !leafHasIp) {
          writeLanLeafFilesStaged(dir, lanIp, { opensslFn, renameFn, fsyncFn, caCert: caPair.cert });
          writeMetaAtomic(metaPath, { ca: { lanIp, v: LAN_CA_VERSION }, leaf: { lanIp } }, renameFn, fsyncFn, ".lan-tmp");
        } else if (metaNeedsWrite || meta?.leaf?.lanIp !== lanIp) {
          writeMetaAtomic(metaPath, { ca: { lanIp, v: LAN_CA_VERSION }, leaf: { lanIp } }, renameFn, fsyncFn, ".lan-tmp");
        }
      }

      const ca = readFileSync(f("ca-lan.crt"));
      const cert = readFileSync(f("server-lan.crt"));
      const key = readFileSync(f("server-lan.key"));
      return {
        key,
        cert,
        ca,
        caFingerprint: fingerprintFromPem(ca),
        mode: "lan",
        lanIp,
        certStamp: fileStamp(f("ca-lan.crt")),
        metaStamp: fileStamp(metaPath),
      };
    },
    TLS_LOCK_OPTS,
  );
}

let lanTlsCache;

export function invalidateLanTlsCache() {
  lanTlsCache = undefined;
}

/**
 * Resolves the TLS bundle for the Home LAN listener.
 * Option 2 (idea-3772): keeps the primary CA/leaf untouched for Meshnet, primary-covered LAN IPs, and LAN-only hosts.
 * Uses a dedicated ca-lan.{key,crt} + server-lan.{key,crt} + meta-lan.json ONLY when lanIp is non-empty, stored
 * primary meta.ca.ip is non-empty, and lanIp is NOT permitted by the primary CA's nameConstraints.
 */
export function getLanTls({
  lanIp = netConfig().lanIp,
  primaryTls = undefined,
  opensslFn = openssl,
  renameFn = renameSync,
  fsyncFn = fsyncSync,
  nowMs = Date.now(),
  invalidate = false,
} = {}) {
  if (invalidate) lanTlsCache = undefined;
  const cleanLanIp = typeof lanIp === "string" && IPV4_RE.test(lanIp.trim()) ? lanIp.trim() : "";
  const primary = primaryTls ?? getTls();
  const primaryCaFp = fingerprintFromPem(primary.ca);
  if (!cleanLanIp) {
    return { key: primary.key, cert: primary.cert, ca: primary.ca, caFingerprint: primaryCaFp, mode: "primary", lanIp: null };
  }
  const dir = tlsDir();
  const primaryMeta = readRawTlsMeta(join(dir, "meta.json"), dir).value;
  const hasStoredMeshnetIp = Boolean(typeof primaryMeta?.ca?.ip === "string" && primaryMeta.ca.ip.trim());
  if (!hasStoredMeshnetIp) {
    return { key: primary.key, cert: primary.cert, ca: primary.ca, caFingerprint: primaryCaFp, mode: "primary", lanIp: cleanLanIp };
  }
  const caPath = join(dir, "ca.crt");
  const caTextRes = existsSync(caPath) ? readCaText(caPath, opensslFn) : { ok: false, text: "" };
  const primaryCoversLan = caTextRes.ok
    ? caPermitsIp(caTextRes.text, cleanLanIp)
    : lanCertCoverage(cleanLanIp, null, { certPem: primary.cert, includeOldIp: false }).covered;
  if (primaryCoversLan) {
    return { key: primary.key, cert: primary.cert, ca: primary.ca, caFingerprint: primaryCaFp, mode: "primary", lanIp: cleanLanIp };
  }
  if (!caTextRes.ok) {
    throw new Error("Could not inspect the primary CA certificate to decide whether Home LAN needs a separate CA.");
  }
  const certStamp = fileStamp(join(dir, "ca-lan.crt"));
  const metaStamp = fileStamp(join(dir, "meta-lan.json"));
  if (
    lanTlsCache &&
    lanTlsCache.mode === "lan" &&
    lanTlsCache.lanIp === cleanLanIp &&
    lanTlsCache.primaryCaFp === primaryCaFp.full &&
    lanTlsCache.certStamp === certStamp &&
    lanTlsCache.metaStamp === metaStamp &&
    certStamp !== "missing" &&
    metaStamp !== "missing"
  ) {
    try {
      const diskFp = fingerprintFromPem(readFileSync(join(dir, "ca-lan.crt")));
      if (diskFp.full === lanTlsCache.caFingerprint.full) {
        return {
          key: lanTlsCache.key,
          cert: lanTlsCache.cert,
          ca: lanTlsCache.ca,
          caFingerprint: lanTlsCache.caFingerprint,
          mode: "lan",
          lanIp: cleanLanIp,
        };
      }
    } catch {}
  }
  const entry = ensureLanTls(cleanLanIp, { opensslFn, renameFn, fsyncFn, nowMs });
  lanTlsCache = {
    key: entry.key,
    cert: entry.cert,
    ca: entry.ca,
    caFingerprint: entry.caFingerprint,
    mode: "lan",
    lanIp: cleanLanIp,
    primaryCaFp: primaryCaFp.full,
    certStamp: entry.certStamp,
    metaStamp: entry.metaStamp,
  };
  return {
    key: entry.key,
    cert: entry.cert,
    ca: entry.ca,
    caFingerprint: entry.caFingerprint,
    mode: "lan",
    lanIp: cleanLanIp,
  };
}

function writeLeafFiles(dir, { okHost, okMeshIp, okLanIp }, opensslFn = openssl, { caDir = dir } = {}) {
  const f = (n) => join(dir, n);
  const san = ["DNS:localhost"];
  if (okHost) san.unshift(`DNS:${okHost}`);
  if (okMeshIp) san.push(`IP:${okMeshIp}`);
  if (okLanIp && okLanIp !== okMeshIp) san.push(`IP:${okLanIp}`);
  san.push("IP:127.0.0.1");
  writeFileSync(
    f("leaf.cnf"),
    [
      "[req]",
      "distinguished_name = dn",
      "prompt = no",
      "[dn]",
      `CN = ${okHost || "localhost"}`,
      "[v3_leaf]",
      "basicConstraints = critical, CA:FALSE",
      "keyUsage = critical, digitalSignature, keyEncipherment",
      "extendedKeyUsage = serverAuth",
      `subjectAltName = ${san.join(", ")}`,
      "",
    ].join("\n"),
  );
  opensslFn(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", f("server.key")]);
  if (process.platform !== "win32") chmodSync(f("server.key"), 0o600);
  opensslFn(["req", "-new", "-key", f("server.key"), "-config", f("leaf.cnf"), "-out", f("server.csr")]);
  opensslFn([
    "x509",
    "-req",
    "-in",
    f("server.csr"),
    "-CA",
    join(caDir, "ca.crt"),
    "-CAkey",
    join(caDir, "ca.key"),
    "-CAserial",
    f("ca.srl"),
    "-CAcreateserial",
    "-days",
    "825",
    "-sha256",
    "-extfile",
    f("leaf.cnf"),
    "-extensions",
    "v3_leaf",
    "-out",
    f("server.crt"),
  ]);
}

/**
 * Builds and verifies a new server certificate and key inside a staging dir before moving them into `dir`.
 * Never modifies `ca.crt` or `ca.key`, so a failure or kill cannot leave a half-written leaf or damage the CA.
 */
function writeLeafFilesStaged(dir, addrs, { opensslFn = openssl, renameFn = renameSync, fsyncFn = fsyncSync, caCert = null } = {}) {
  const stageDir = mkdtempSync(join(dir, ".renew-"));
  try {
    lockDown(stageDir);
    if (tlsFileExists(join(dir, "ca.srl"), dir)) {
      copyFileSync(join(dir, "ca.srl"), join(stageDir, "ca.srl"));
    }
    writeLeafFiles(stageDir, addrs, opensslFn, { caDir: dir });
    rmSync(join(stageDir, "server.csr"), { force: true });
    const stagedLeaf = checkCertKeyPair(join(stageDir, "server.crt"), join(stageDir, "server.key"));
    if (stagedLeaf.status !== "ok" || (caCert && !certSignedByCa(stagedLeaf.cert, caCert))) {
      throw new Error("The new server certificate failed its safety check, so your existing certificate files were kept untouched.");
    }
    const stagedNames = ["leaf.cnf", "ca.srl", "server.key", "server.crt"].filter((name) => tlsFileExists(join(stageDir, name), stageDir));
    for (const name of stagedNames) {
      const src = join(stageDir, name);
      if (process.platform !== "win32" && name.endsWith(".key")) chmodSync(src, 0o600);
      fsyncFile(src, fsyncFn);
    }
    fsyncDir(stageDir, fsyncFn);
    for (const name of stagedNames) {
      const src = join(stageDir, name);
      const dst = join(dir, name);
      if (process.platform === "win32" && tlsFileExists(dst, dir)) rmSync(dst, { force: true });
      renameFn(src, dst);
    }
    fsyncDir(dir, fsyncFn);
  } finally {
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Builds a complete CA + leaf + meta.json inside a staging dir, verifies everything with node:crypto + openssl,
 * then swaps into `dir` with a backup dir. Caller must already hold the TLS file lock.
 */
function buildAndSwapTls(dir, wantCa, wantLeaf, { opensslFn = openssl, renameFn = renameSync, fsyncFn = fsyncSync, rotateReason = "" } = {}) {
  const stageDir = mkdtempSync(join(dir, ".renew-"));
  let backupDir = null;
  let backedUp = [];
  let keepBackup = false;
  try {
    lockDown(stageDir);
    writeCaFiles(stageDir, { okHost: wantCa.host, okMeshIp: wantCa.ip, okLanIp: wantCa.lanIp }, opensslFn);
    writeLeafFiles(stageDir, { okHost: wantLeaf.host, okMeshIp: wantLeaf.ip, okLanIp: wantLeaf.lanIp }, opensslFn);
    rmSync(join(stageDir, "server.csr"), { force: true });

    const stagedCa = checkCertKeyPair(join(stageDir, "ca.crt"), join(stageDir, "ca.key"));
    const stagedText = stagedCa.status === "ok" ? readCaText(join(stageDir, "ca.crt"), opensslFn) : null;
    const stagedLeaf = checkCertKeyPair(join(stageDir, "server.crt"), join(stageDir, "server.key"));
    if (stagedCa.status !== "ok" || !stagedText?.ok || stagedLeaf.status !== "ok") {
      throw new Error("The new phone security certificate failed its safety check, so your existing certificate was kept untouched.");
    }
    const stagedMeta = { ca: wantCa, leaf: wantLeaf };
    if (rotateReason) {
      stagedMeta.pendingReplaceLog = rotateReason;
      stagedMeta.pendingReplaceCaSha256 = sha256Hex(stagedCa.cert.raw);
    }
    writeFileSync(join(stageDir, "meta.json"), JSON.stringify(stagedMeta));

    backupDir = mkdtempSync(join(dir, ".backup-"));
    lockDown(backupDir);
    const toSwap = TLS_SWAP_FILES.filter((n) => tlsFileExists(join(stageDir, n), stageDir));
    for (const name of toSwap) {
      fsyncFile(join(stageDir, name), fsyncFn);
    }
    fsyncDir(stageDir, fsyncFn);
    const installed = [];
    try {
      for (const name of toSwap) {
        const livePath = join(dir, name);
        if (tlsFileExists(livePath, dir)) {
          renameFn(livePath, join(backupDir, name));
          backedUp.push(name);
        }
      }
      if (backedUp.length > 0) fsyncDir(backupDir, fsyncFn);
      for (const name of toSwap) {
        renameFn(join(stageDir, name), join(dir, name));
        installed.push(name);
      }
      fsyncDir(dir, fsyncFn);
    } catch (swapErr) {
      let rollbackFailed = false;
      for (const name of [...installed].reverse()) {
        try {
          rmSync(join(dir, name), { force: true });
        } catch {
          rollbackFailed = true;
        }
      }
      for (const name of [...backedUp].reverse()) {
        try {
          copyFileIntoPlace(join(backupDir, name), join(dir, name), renameFn);
        } catch {
          rollbackFailed = true;
        }
      }
      if (rollbackFailed) {
        keepBackup = true;
        throw new Error(
          `Could not finish updating your phone security certificate, and restoring the previous files also failed. Your previous certificate files are still saved in ${backupDir} — do not delete that folder. VibeSquad will try to restore them the next time it starts.`,
          { cause: swapErr },
        );
      }
      throw swapErr;
    }

    if (backedUp.length > 0 && !checkCompleteUsableSet(dir).complete) {
      keepBackup = true;
    }
    lockDown(dir);
    tlsCache = undefined;
  } finally {
    if (!keepBackup) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {}
    }
    if (backupDir && !keepBackup && (backedUp.length === 0 || checkCompleteUsableSet(dir).complete)) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

/**
 * Creates (or reuses) ~/.vibesquad/tls/{ca,server}.{key,crt}.
 * A usable Meshnet CA is never rotated automatically: missing addresses keep the CA and leaf, and a changed Meshnet
 * host/IP keeps them with a warning pointing to `vs tls renew`. A LAN-only CA still rotates when a different LAN IP is
 * detected or when Meshnet appears for the first time (idea-69, idea-3775).
 * When `ca.crt` still parses but `ca.key` is missing, empty, damaged, or mismatched (and recovery from a backup or
 * leftover staging folder did not repair it), the CA is never replaced automatically: if the existing server cert/key
 * pair matches, is signed by `ca.crt`, and both certs are within their validity dates, it keeps serving with no file
 * writes and logs one warning per process start; otherwise it throws a plain error without modifying any file.
 */
export function ensureTls(cfg = netConfig(), { opensslFn = openssl, renameFn = renameSync, fsyncFn = fsyncSync, nowMs = Date.now() } = {}) {
  const { okHost, okMeshIp, okLanIp } = validateTlsConfig(cfg);
  const dir = tlsDir();
  lockDownVibesquadHome();
  mkdirSync(dir, { recursive: true });
  return withFileLockSync(
    join(dir, ".tls"),
    () => {
      lockDown(dir);
      recoverTlsLeftovers(dir, { renameFn });

      const f = (n) => join(dir, n);
      const metaFile = f("meta.json");
      const caPair = checkCertKeyPair(f("ca.crt"), f("ca.key"));
      if (caPair.status === "unreadable") throw unreadableTlsError(dir, caPair.code);

      if (caPair.status !== "ok") {
        const caCert = readCaCert(f("ca.crt"), dir);
        if (caCert) {
          // idea-3775: ca.crt still parses, so never replace a pinned CA automatically when ca.key is missing or damaged.
          const keyIssue = describeCaKeyIssue(caPair, f("ca.key"));
          const leafPair = checkCertKeyPair(f("server.crt"), f("server.key"));
          if (leafPair.status === "unreadable") throw unreadableTlsError(dir, leafPair.code);
          const caValidNow = isCertWithinValidity(caCert);
          const leafValidNow = leafPair.status === "ok" && isCertWithinValidity(leafPair.cert);
          const leafSignedByCa = leafPair.status === "ok" && certSignedByCa(leafPair.cert, caCert);
          if (leafPair.status === "ok" && leafSignedByCa && caValidNow && leafValidNow) {
            warnCaKeyDamagedOnce(dir, sha256Hex(caCert.raw), keyIssue);
            lockDown(dir);
            tlsRefusedError = null;
            tlsCache = { key: readFileSync(f("server.key")), cert: readFileSync(f("server.crt")), ca: readFileSync(f("ca.crt")) };
            return tlsCache;
          }
          const leafDesc = !caValidNow
            ? "the CA certificate (ca.crt) is expired or not yet valid"
            : leafPair.status === "missing"
              ? "the server certificate or key (server.crt / server.key) is missing"
              : leafPair.status === "invalid" && leafPair.reason === "key-mismatch"
                ? "the server certificate and key (server.crt / server.key) do not match"
                : leafPair.status === "invalid"
                  ? "the server certificate or key (server.crt / server.key) is damaged"
                  : !leafSignedByCa
                    ? "the server certificate (server.crt) was not signed by ca.crt"
                    : "the server certificate (server.crt) is expired or not yet valid";
          throw new Error(
            `Your phone security CA key (ca.key) ${keyIssue.text}, and ${leafDesc}. Existing files were kept. Restore ca.key from a backup, or run \`vs tls renew\` to create a new certificate (phones will need to pair again).`,
          );
        }
      }

      const metaRead = readTlsMeta(metaFile, dir);
      let meta = metaRead.ok && metaRead.value && typeof metaRead.value === "object" && !Array.isArray(metaRead.value) ? metaRead.value : null;
      const caTextRes = caPair.status === "ok" ? readCaText(f("ca.crt"), opensslFn) : null;
      const wantCa = { host: okHost, ip: okMeshIp, lanIp: okLanIp, v: CA_VERSION };

      let keepCa = false;
      let metaRebuilt = false;
      let meshnetChanged = false;
      let rotateReason = "";

      if (caPair.status === "ok") {
        if (!caTextRes.ok && (!meta || !isMetaCaShapeOk(meta.ca))) {
          throw new Error(
            "Could not inspect your existing phone security certificate because openssl failed to run, and its saved settings (meta.json) are missing or damaged. Existing files were kept so paired phones stay connected. Make sure openssl is installed and working, then try again.",
          );
        }
        const hasWide = caTextRes.ok && caHasWideConstraints(caTextRes.text);
        if (hasWide) {
          rotateReason = "its address limits were too wide";
        } else {
          if (!meta || !isMetaCaShapeOk(meta.ca)) {
            const rebuilt = rebuildMetaCaFromCert(caTextRes.text, { okHost, okMeshIp, okLanIp });
            if (!rebuilt) {
              throw new Error(
                "Could not read the saved settings for your phone security certificate (meta.json), and the certificate's allowed addresses couldn't be determined safely. Existing files were kept so paired phones stay connected. Run `vs tls show` to inspect or `vs tls renew` to replace it (phones will need to pair again).",
              );
            }
            meta = { ca: rebuilt, leaf: null };
            metaRebuilt = true;
          }
          if (meta.ca.v !== CA_VERSION) {
            rotateReason = `it used an older format (v${meta.ca.v} -> v${CA_VERSION})`;
          } else {
            const stored = meta.ca;
            const hasStoredMeshnet = Boolean(stored.ip || stored.host);
            const hasLiveMeshnet = Boolean(okMeshIp || okHost);
            if (stored.ambiguous) {
              // Rebuilt from a certificate whose address role couldn't be proven: prefer keeping the CA.
              keepCa = true;
              const liveIp = okMeshIp || okLanIp;
              const savedIps = [stored.ip, stored.lanIp].filter(Boolean);
              if ((okMeshIp && !savedIps.includes(okMeshIp)) || (okLanIp && !savedIps.includes(okLanIp)) || (okHost && okHost !== stored.host)) {
                meshnetChanged = true;
                warnCaDriftOnce(dir, stored, { host: okHost, ip: okMeshIp, lanIp: okLanIp }, liveIp ? "this PC's network address changed" : "this PC's address name changed");
              }
            } else if (hasStoredMeshnet) {
              // idea-3775: phones pin this CA, so a usable Meshnet CA is kept whether live addresses vanish or change.
              keepCa = true;
              const ipChanged = Boolean(okMeshIp && okMeshIp !== stored.ip);
              const hostChanged = Boolean(okHost && okHost !== stored.host);
              if (ipChanged || hostChanged) {
                meshnetChanged = true;
                const reason = ipChanged && hostChanged
                  ? "this PC's Meshnet IP and address name changed"
                  : ipChanged
                    ? "this PC's Meshnet IP changed"
                    : "this PC's Meshnet address name changed";
                warnCaDriftOnce(dir, stored, { host: okHost, ip: okMeshIp, lanIp: "" }, reason);
              }
            } else if (hasLiveMeshnet) {
              // First-time Meshnet setup on a LAN-only host rotates so the CA covers Meshnet.
              keepCa = false;
              rotateReason = "a Meshnet address was detected for the first time";
            } else if (!okLanIp) {
              // LAN-only CA with no live LAN IP detected: keep the CA.
              keepCa = true;
            } else {
              // LAN-only CA rotates only when a different live LAN IP is present.
              keepCa = okLanIp === stored.lanIp;
              if (!keepCa) rotateReason = `this PC's home-network address changed (${stored.lanIp || "-"} -> ${okLanIp})`;
            }
          }
        }
      } else if (caPair.status === "missing") {
        const hasCrt = tlsFileExists(f("ca.crt"), dir);
        const hasKey = tlsFileExists(f("ca.key"), dir);
        if (hasCrt && !hasKey) rotateReason = "its certificate could not be read or parsed";
        else if (hasKey && !hasCrt) rotateReason = "its certificate file was missing";
        else if (metaRead.exists || tlsFileExists(f("server.crt"), dir)) {
          rotateReason = "its certificate and key were missing";
        }
      } else if (caPair.status === "invalid") {
        rotateReason = "it could not be read or parsed";
      }

      let metaDirty = metaRebuilt;
      if (!keepCa) {
        const wantLeaf = { host: okHost, ip: okMeshIp, lanIp: okLanIp };
        buildAndSwapTls(dir, wantCa, wantLeaf, { opensslFn, renameFn, fsyncFn, rotateReason });
        meta = { ca: wantCa, leaf: wantLeaf };
        metaDirty = false;
        if (rotateReason) {
          logCaReplaced(rotateReason);
          writeMetaAtomic(metaFile, meta, renameFn, fsyncFn);
        }
      } else {
        const leafPair = checkCertKeyPair(f("server.crt"), f("server.key"));
        if (leafPair.status === "unreadable") throw unreadableTlsError(dir, leafPair.code);
        const leafExists = leafPair.status === "ok";
        const leafSignedByCa = leafExists && certSignedByCa(leafPair.cert, caPair.cert);
        const leafFresh = leafExists && isCertWithinValidity(leafPair.cert, nowMs, LEAF_RENEW_WINDOW_MS);
        if (!(meshnetChanged && leafSignedByCa && leafFresh)) {
          const caMeta = meta.ca;
          const hasCaMeshnet = Boolean(caMeta.ip || caMeta.host);
          // RFC 5280: every leaf SAN must be permitted by the active CA's /32 nameConstraints. Kept Meshnet CAs keep
          // covering their stored Meshnet host/IP and include the LAN IP only when it matches meta.ca.lanIp.
          const effectiveLeafHost = caMeta.host;
          const effectiveLeafMeshIp = caMeta.ip;
          const effectiveLeafLanIp = caMeta.ambiguous
            ? (caMeta.lanIp && (!okLanIp || okLanIp === caMeta.lanIp || !caMeta.ip) ? caMeta.lanIp : "")
            : hasCaMeshnet
              ? okLanIp && okLanIp === caMeta.lanIp ? okLanIp : ""
              : okLanIp
                ? okLanIp === caMeta.lanIp ? okLanIp : ""
                : caMeta.lanIp;
          const leafSan = leafExists ? (leafPair.cert.subjectAltName ?? "") : "";
          const leafHasLanIp =
            !effectiveLeafLanIp ||
            leafSan.split(",").map((s) => s.trim()).includes(`IP Address:${effectiveLeafLanIp}`);
          const wantLeaf = { host: effectiveLeafHost, ip: effectiveLeafMeshIp, lanIp: effectiveLeafLanIp };
          const leafOk =
            leafSignedByCa &&
            leafFresh &&
            leafHasLanIp &&
            meta.leaf?.host === wantLeaf.host &&
            meta.leaf?.ip === wantLeaf.ip &&
            meta.leaf?.lanIp === wantLeaf.lanIp;

          if (!leafOk) {
            writeLeafFilesStaged(
              dir,
              { okHost: effectiveLeafHost, okMeshIp: effectiveLeafMeshIp, okLanIp: effectiveLeafLanIp },
              { opensslFn, renameFn, fsyncFn, caCert: caPair.cert },
            );
            meta.leaf = wantLeaf;
            metaDirty = true;
          }
        }
      }

      if (metaDirty) writeMetaAtomic(metaFile, meta, renameFn, fsyncFn);
      lockDown(dir);
      tlsRefusedError = null;
      tlsCache = { key: readFileSync(f("server.key")), cert: readFileSync(f("server.crt")), ca: readFileSync(f("ca.crt")) };
      return tlsCache;
    },
    TLS_LOCK_OPTS,
  );
}

/** Read-only status of ~/.vibesquad/tls (never creates, modifies, or deletes files, never returns key material). */
export function inspectTls(cfg = netConfig(), { opensslFn = openssl } = {}) {
  const dir = tlsDir();
  const caFile = join(dir, "ca.crt");
  const keyFile = join(dir, "ca.key");
  const leafFile = join(dir, "server.crt");
  const metaFile = join(dir, "meta.json");
  const { okHost: liveHost, okMeshIp: liveIp, okLanIp: liveLanIp } = validateTlsConfig(cfg);
  const live = { host: liveHost, ip: liveIp, lanIp: liveLanIp };
  const caStat = statTlsEntry(caFile);
  const leafStat = statTlsEntry(leafFile);
  const metaStat = statTlsEntry(metaFile);
  if (caStat.status === "missing") {
    return {
      dir,
      caFile,
      exists: false,
      usable: false,
      fingerprint: { full: null, short: null },
      validTo: null,
      metaStatus: metaStat.status === "unreadable" ? "unreadable" : metaStat.status === "exists" ? "present" : "missing",
      stored: null,
      constraints: null,
      live,
      drift: metaStat.status === "unreadable" ? ["ca-missing", "meta-unreadable"] : ["ca-missing"],
      leaf: { exists: leafStat.status === "exists", san: null },
    };
  }
  const caPair = checkCertKeyPair(caFile, keyFile);
  let cert = caPair.status === "ok" ? caPair.cert : null;
  if (!cert) {
    try {
      cert = new X509Certificate(readFileSync(caFile));
    } catch {}
  }
  const caTextRes = cert ? readCaText(caFile, opensslFn) : { ok: false, text: "" };
  const caText = caTextRes.ok ? caTextRes.text : "";
  const fingerprint = cert
    ? (() => {
        const hex = sha256Hex(cert.raw).toUpperCase();
        const pairs = hex.match(/../g);
        return { full: pairs.join(":"), short: pairs.slice(0, 8).join(":") };
      })()
    : { full: null, short: null };
  const constraints = caText ? parseCaConstraints(caText) : null;
  const metaRead = metaStat.status === "unreadable"
    ? { ok: false, exists: true, value: null, detail: "unreadable" }
    : readJsonFileWithBom(metaFile, { fallback: null, recordWarning: false, rewriteBom: false, label: "tls/meta.json" });
  const metaObj = metaRead.ok && metaRead.value && typeof metaRead.value === "object" && !Array.isArray(metaRead.value) ? metaRead.value : null;
  const metaStatus = metaRead.detail
    ? "unreadable"
    : !metaRead.exists
      ? "missing"
      : metaObj && isMetaCaShapeOk(metaObj.ca)
        ? "ok"
        : "corrupt";
  const stored =
    metaStatus === "ok"
      ? { host: metaObj.ca.host, ip: metaObj.ca.ip, lanIp: metaObj.ca.lanIp, v: metaObj.ca.v }
      : caText
        ? rebuildMetaCaFromCert(caText, { okHost: liveHost, okMeshIp: liveIp, okLanIp: liveLanIp })
        : null;
  const drift = [];
  if (caPair.status === "unreadable") drift.push("ca-unreadable");
  else if (caPair.status !== "ok") drift.push("ca-unusable");
  else if (!caTextRes.ok) drift.push("openssl-unavailable");
  if (caText && caHasWideConstraints(caText)) drift.push("wide-constraints");
  if (metaStatus === "missing") drift.push("meta-missing");
  if (metaStatus === "corrupt") drift.push("meta-corrupt");
  if (metaStatus === "unreadable") drift.push("meta-unreadable");
  if (stored) {
    if (stored.v !== CA_VERSION) drift.push("legacy-version");
    if (stored.host && !live.host) drift.push("meshnet-host-missing");
    else if (live.host && stored.host !== live.host) drift.push("meshnet-host-changed");
    if (stored.ip && !live.ip) drift.push("meshnet-ip-missing");
    else if (live.ip && stored.ip !== live.ip) drift.push("meshnet-ip-changed");
    if (stored.lanIp && !live.lanIp) drift.push("lan-ip-missing");
    else if (live.lanIp && stored.lanIp !== live.lanIp) drift.push("lan-ip-changed");
  }
  let leafSan = null;
  if (leafStat.status === "exists") {
    try {
      leafSan = new X509Certificate(readFileSync(leafFile)).subjectAltName ?? null;
    } catch {}
  }
  return {
    dir,
    caFile,
    exists: true,
    usable: caPair.status === "ok",
    fingerprint,
    validTo: cert?.validTo ?? null,
    metaStatus,
    stored,
    constraints,
    live,
    drift,
    leaf: { exists: leafStat.status === "exists", san: leafSan },
  };
}

/**
 * Explicit CA renewal (`vs tls renew`). Builds the entire new CA + leaf in a staging dir inside tlsDir() and verifies
 * them before swapping into place, with backup rollback on swap failure. Refuses when no Meshnet or LAN IP is detected.
 */
export function renewTls(cfg = netConfig(), { opensslFn = openssl, renameFn = renameSync, fsyncFn = fsyncSync } = {}) {
  const { okHost, okMeshIp, okLanIp } = validateTlsConfig(cfg);
  if (!okMeshIp && !okLanIp) {
    throw new Error("Cannot replace the phone security certificate right now: no Meshnet or home-network address was detected. Connect to Meshnet or Wi-Fi and try again.");
  }
  const dir = tlsDir();
  lockDownVibesquadHome();
  mkdirSync(dir, { recursive: true });
  withFileLockSync(
    join(dir, ".tls"),
    () => {
      lockDown(dir);
      recoverTlsLeftovers(dir, { renameFn });
      const wantCa = { host: okHost, ip: okMeshIp, lanIp: okLanIp, v: CA_VERSION };
      const wantLeaf = { host: okHost, ip: okMeshIp, lanIp: okLanIp };
      buildAndSwapTls(dir, wantCa, wantLeaf, { opensslFn, renameFn, fsyncFn });
    },
    TLS_LOCK_OPTS,
  );
  return inspectTls(cfg, { opensslFn });
}

const TLS_UNAVAILABLE_REASON = "HTTPS pairing isn't available on this PC right now.";
const LAN_DISABLED_REASON = "Direct pairing is off in Settings.";
const NOT_LISTENING_REASON = "Direct pairing isn't listening on this address yet.";
const LAN_SETTING_LABEL = "Allow other devices (Home LAN / Meshnet)";

let tlsCache;
let servedTlsCa;
let tlsRefusedError = null;
let tlsListenerRefusedError = null;

// Tracks which direct IPs actually have a live mux listener (reported by server/serve.mjs applyLanListeners).
// When `reported` is false (e.g. unit tests calling handlers directly without serve.mjs), listening is treated
// as unknown and existing behaviour is preserved.
let lanListeningGeneration = 0;
let lanListeningState = { reported: false, enabled: true, starting: false, owners: new Map(), meta: new Map() };

export function setLanListeningState(state) {
  lanListeningGeneration += 1;
  servedTlsCa = undefined;
  if (state == null) {
    lanListeningState = { reported: false, enabled: true, starting: false, owners: new Map(), meta: new Map() };
    return lanListeningGeneration;
  }
  const enabled = Boolean(state.enabled);
  const starting = enabled && Boolean(state.starting);
  const owners = new Map();
  if (enabled && Array.isArray(state.ips)) {
    const sentinel = {};
    for (const rawIp of state.ips) {
      const ip = typeof rawIp === "string" ? rawIp.trim() : "";
      if (ip) owners.set(ip, sentinel);
    }
  }
  lanListeningState = { reported: true, enabled, starting, owners, meta: new Map() };
  return lanListeningGeneration;
}

export function setLanStarting(starting, gen = lanListeningGeneration) {
  if (gen !== lanListeningGeneration) return false;
  lanListeningState.starting = Boolean(starting) && lanListeningState.enabled;
  return true;
}

export function isLanStarting() {
  return lanListeningState.reported && lanListeningState.enabled && lanListeningState.starting;
}

export function recordLanIpListening(ip, owner, gen = lanListeningGeneration, caPem = undefined, listenerMeta = undefined) {
  const clean = typeof ip === "string" ? ip.trim() : "";
  if (!clean || gen !== lanListeningGeneration || !lanListeningState.enabled) return false;
  lanListeningState.reported = true;
  lanListeningState.owners.set(clean, owner);
  const mode = listenerMeta?.mode === "lan" ? "lan" : "primary";
  const certPem = listenerMeta?.certPem ?? null;
  let caFp = listenerMeta?.caFingerprint ?? null;
  if (!caFp && caPem) {
    try {
      caFp = fingerprintFromPem(caPem);
    } catch {
      caFp = null;
    }
  }
  lanListeningState.meta.set(clean, { owner, mode, caPem: caPem ?? null, certPem, caFingerprint: caFp });
  // Only primary listeners update servedTlsCa (checked against ca.crt on disk by checkServedCa).
  // A ca-lan listener serves a separate CA and must never trip a primary CA mismatch.
  if (caPem !== undefined && mode !== "lan") servedTlsCa = caPem;
  return true;
}

export function getBoundListenerInfo(ip) {
  const clean = typeof ip === "string" ? ip.trim() : "";
  if (!clean || !lanListeningState.reported || !lanListeningState.enabled) return null;
  return lanListeningState.meta.get(clean) ?? null;
}

export function dropLanIpListening(ip, owner, gen = undefined) {
  const clean = typeof ip === "string" ? ip.trim() : "";
  if (!clean) return false;
  if (gen !== undefined && gen !== lanListeningGeneration) return false;
  if (owner !== undefined && lanListeningState.owners.get(clean) !== owner) return false;
  lanListeningState.meta.delete(clean);
  return lanListeningState.owners.delete(clean);
}

export function isIpListening(ip) {
  const clean = typeof ip === "string" ? ip.trim() : "";
  if (!clean) return false;
  if (!lanListeningState.reported) return true;
  if (!lanListeningState.enabled) return false;
  return lanListeningState.owners.has(clean);
}

export function isLanDisabled() {
  return lanListeningState.reported && !lanListeningState.enabled;
}

function isTlsListenerRefused() {
  return tlsListenerRefusedError !== null;
}

export function isTlsRefused() {
  return tlsListenerRefusedError !== null || tlsRefusedError !== null;
}

/**
 * Called by server/serve.mjs applyLanListeners to record whether listener TLS setup failed or succeeded.
 * A refusal recorded here stays in force until listener setup succeeds (getTls/ensureTls succeeding elsewhere
 * must not clear it and cause links to be offered with no HTTPS listener running).
 */
export function setLanTlsRefused(err) {
  if (err) {
    servedTlsCa = undefined;
    tlsListenerRefusedError = err instanceof Error ? err : new Error(String(err));
  } else {
    tlsListenerRefusedError = null;
    tlsRefusedError = null;
  }
}

const caFingerprintWarned = new Set();
const CA_MISMATCH_REASON = "The phone security certificate on disk changed. Restart VibeSquad to apply it. Phones already paired will need to pair again after the restart.";
const STARTING_REASON = "VibeSquad is still starting. Try again in a moment.";
const CA_SERVED_UNKNOWN_REASON = "Could not verify the phone security certificate being served by this PC.";

function fingerprintFromPem(pem) {
  if (!pem) return { full: null, short: null };
  const hex = sha256Hex(new X509Certificate(pem).raw).toUpperCase();
  const pairs = hex.match(/../g);
  return { full: pairs.join(":"), short: pairs.slice(0, 8).join(":") };
}

function hasActiveLanListener() {
  return lanListeningState.reported && lanListeningState.enabled && lanListeningState.owners.size > 0;
}

/**
 * Compares the CA the active HTTPS listeners are serving against ca.crt on disk.
 * Fails closed when they differ (e.g. `vs tls renew` ran while the server is up) or when either CA cannot be
 * determined. Returns status "unloaded" only when no listener has loaded a served CA yet.
 */
export function checkServedCa() {
  const servedPem = servedTlsCa !== undefined ? servedTlsCa : tlsCache?.ca;
  if (servedPem === undefined) {
    if (hasActiveLanListener()) {
      return { status: "unknown", reason: CA_SERVED_UNKNOWN_REASON, fp: null };
    }
    return { status: "unloaded", reason: null, fp: null };
  }
  let servedFp;
  try {
    if (!servedPem) throw new Error("missing served CA");
    servedFp = fingerprintFromPem(servedPem);
    if (!servedFp.full) throw new Error("empty served CA");
  } catch {
    return { status: "unknown", reason: CA_SERVED_UNKNOWN_REASON, fp: null };
  }
  let diskPem;
  try {
    diskPem = caCrtPem();
  } catch (err) {
    return {
      status: "unknown",
      diskUnreadable: true,
      reason: err?.message || "Could not read phone security certificate.",
      fp: null,
    };
  }
  if (!diskPem) {
    return { status: "mismatch", reason: CA_MISMATCH_REASON, fp: null };
  }
  let diskFp;
  try {
    diskFp = fingerprintFromPem(diskPem);
    if (!diskFp.full) throw new Error("empty disk CA");
  } catch {
    return {
      status: "mismatch",
      reason: "The phone security certificate on disk is damaged. Restart VibeSquad to replace it. Phones already paired will need to pair again after the restart.",
      fp: null,
    };
  }
  if (servedFp.full !== diskFp.full) {
    return { status: "mismatch", reason: CA_MISMATCH_REASON, fp: null };
  }
  return { status: "match", reason: null, fp: servedFp };
}

/** True unless active listeners are serving a different or unverifiable CA relative to ca.crt on disk. */
export function isServedCaCurrent() {
  const state = checkServedCa();
  return state.status === "match" || state.status === "unloaded";
}

function warnCaOnce(msg) {
  if (!caFingerprintWarned.has(msg)) {
    caFingerprintWarned.add(msg);
    console.warn(`[vibesquad] ${msg}`);
  }
}

function safeCaFingerprint() {
  const state = checkServedCa();
  if (state.status === "mismatch" || state.status === "unknown") {
    warnCaOnce(state.reason || "Could not read phone security certificate.");
    return { full: null, short: null };
  }
  try {
    return state.status === "match" ? state.fp : caFingerprint();
  } catch (err) {
    warnCaOnce(err?.message || "Could not read phone security certificate.");
    return { full: null, short: null };
  }
}

export function getTls() {
  const cfg = netConfig();
  if (tlsCache) return tlsCache;
  try {
    tlsCache = ensureTls(cfg);
    tlsRefusedError = null;
    return tlsCache;
  } catch (err) {
    tlsRefusedError = err;
    throw err;
  }
}

/** Test seam: forget the in-memory served TLS cert cache, refusal state, and listener state so fixtures start clean. */
export function resetTlsCacheForTest() {
  tlsCache = undefined;
  lanTlsCache = undefined;
  servedTlsCa = undefined;
  tlsRefusedError = null;
  tlsListenerRefusedError = null;
  lanListeningGeneration += 1;
  lanListeningState = { reported: false, enabled: true, starting: false, owners: new Map(), meta: new Map() };
  caFingerprintWarned.clear();
}

function readServerCertPem() {
  try {
    const file = join(tlsDir(), "server.crt");
    return existsSync(file) ? readFileSync(file) : null;
  } catch {
    return null;
  }
}

/**
 * Read-only, fail-safe check of the stored CA files matching ensureTls()'s keep/replace rules:
 * - "ca-key-problem": ca.crt still parses, but ca.key is missing, empty, damaged, mismatched, or unreadable (restart changes nothing).
 * - "meshnet": valid stored ca.ip OR ca.host (not ambiguous, healthy matching ca.key); ensureTls() keeps this CA across restarts.
 * - "lan-only-rotates": explicit LAN-only meta (empty ca.ip and ca.host, not ambiguous, current CA version), healthy matching ca.key,
 *   and a different valid live LAN IP — the only case where a restart really replaces a LAN-only certificate without Meshnet.
 * - "lan-only": explicit LAN-only meta (empty ca.ip and ca.host, not ambiguous, current CA version), healthy matching ca.key,
 *   with the same or missing live LAN IP; ensureTls() replaces it with a Meshnet CA on the next start if Meshnet appears.
 * - "unknown": missing/unreadable/invalid/ambiguous meta, older CA version, or TLS setup refused.
 */
function isServedSetValid(dir = tlsDir()) {
  try {
    const caCert = readCaCert(join(dir, "ca.crt"), dir);
    const leafPair = checkCertKeyPair(join(dir, "server.crt"), join(dir, "server.key"));
    return Boolean(
      caCert &&
        leafPair.status === "ok" &&
        isCertWithinValidity(caCert) &&
        isCertWithinValidity(leafPair.cert) &&
        certSignedByCa(leafPair.cert, caCert),
    );
  } catch {
    return false;
  }
}

function readStoredCaMode({ lanIp = "", tlsRefused = false } = {}) {
  try {
    const dir = tlsDir();
    const crtFile = join(dir, "ca.crt");
    const keyFile = join(dir, "ca.key");
    const caPair = checkCertKeyPair(crtFile, keyFile);
    if (caPair.status !== "ok") {
      try {
        if (readCaCert(crtFile, dir)) return "ca-key-problem";
      } catch {
        // ca.crt itself is unreadable: do not claim it is a ca.key problem.
      }
      return "unknown";
    }
    if (tlsRefused) {
      // Read-only check: when listener setup failed earlier but the files on disk are now a valid signed set,
      // tell the owner to restart VibeSquad without claiming phones must pair again.
      if (tlsListenerRefusedError !== null && isServedSetValid(dir)) {
        return "listener-down-files-ok";
      }
      return "unknown";
    }

    const metaFile = join(dir, "meta.json");
    if (!existsSync(metaFile)) return "unknown";
    const parsed = readJsonFileWithBom(metaFile, { fallback: null, label: "tls/meta.json", recordWarning: false, rewriteBom: false });
    if (parsed.error || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
      return "unknown";
    }
    const ca = parsed.value.ca;
    if (!isMetaCaShapeOk(ca) || ca.ambiguous || ca.v !== CA_VERSION) return "unknown";
    if (ca.ip !== "" && isIP(ca.ip) !== 4) return "unknown";
    if (ca.host !== "" && !HOST_RE.test(ca.host)) return "unknown";
    if (ca.lanIp !== "" && !IPV4_RE.test(ca.lanIp)) return "unknown";
    // Match ensureTls(): a stored ip OR host is treated as a Meshnet CA and kept across restarts.
    if (ca.ip || ca.host) return "meshnet";

    const okLanIp = typeof lanIp === "string" && IPV4_RE.test(lanIp.trim()) ? lanIp.trim() : "";
    if (okLanIp && okLanIp !== ca.lanIp) return "lan-only-rotates";
    return "lan-only";
  } catch {
    return "unknown";
  }
}

/** Owner-only action state for an uncovered, disabled, non-listening, or refused direct pairing address. */
function resolveLanCertAction({
  covered,
  meshnetIp,
  meshnetUncovered = false,
  lanNotListening = false,
  meshnetNotListening = false,
  caMismatch = false,
  caDiskUnreadable = false,
  lanOff = false,
  starting = false,
  lanIp = "",
  tlsRefused = false,
} = {}) {
  if (lanOff) return "lan-off";
  if (starting && !tlsRefused && !caMismatch) return "starting";
  if (!tlsRefused && !meshnetUncovered && !lanNotListening && !meshnetNotListening && !caMismatch && (covered || (meshnetIp && !lanIp))) return null;
  const mode = readStoredCaMode({ lanIp, tlsRefused });
  // When the served cert is still valid and covers every detected address and only the listener needs a restart,
  // advise the restart ahead of a damaged ca.key warning.
  if (mode === "ca-key-problem" && !tlsRefused && !caMismatch && !meshnetUncovered && (lanNotListening || meshnetNotListening) && isServedSetValid()) {
    return "restart-listener";
  }
  if (mode === "ca-key-problem") return "ca-key-problem";
  if (mode === "listener-down-files-ok") return "restart-listener";
  // When disk ca.crt is only unreadable while a listener is already serving, do not advise restarting (a restart
  // would fail startup TLS setup and lose the working listener).
  if (caDiskUnreadable && !tlsRefused) return "unverified";
  if (caMismatch && !tlsRefused) return "restart-listener";
  if (meshnetUncovered && !tlsRefused) {
    if (mode === "meshnet") return "meshnet-ip-changed";
    if (mode === "lan-only" || mode === "lan-only-rotates") return "meshnet-new";
    return "meshnet-uncovered";
  }
  if (lanNotListening || meshnetNotListening) return "restart-listener";
  if (meshnetIp && lanIp && !covered) return "lan-uncovered";
  if (mode === "meshnet") return "turn-on-meshnet";
  if (mode === "lan-only-rotates") return "restart";
  return "unverified";
}

const TLS_RENEW_COMMAND = "vs tls renew";
const TLS_SHOW_COMMAND = "vs tls show";
const RE_PAIR_AFTER_RESTART = "Phones already paired will need to pair again after the restart.";
const TLS_CMD_LEAD = "Run this command in a terminal on this PC, then restart VibeSquad:";
const BACKUP_KEY_NOTE = "Only if you kept a backup of this PC's phone security key file (ca.key), restore that instead.";
const FIX_MESHNET_LATER = "To fix Meshnet later:";
const FIX_HOME_WIFI_LATER = "To fix Home Wi-Fi later:";

/** Owner-only next-step guidance for an uncovered, disabled, non-listening, or refused direct pairing address. */
export function buildLanCertNextStep({
  covered,
  meshnetIp,
  meshnetUncovered = false,
  lanNotListening = false,
  meshnetNotListening = false,
  caMismatch = false,
  lanOff = false,
  starting = false,
  lanIp = "",
  tlsRefused = false,
  hasMeshnet = false,
  hasLan = false,
  hasRelay = false,
  action = resolveLanCertAction({ covered, meshnetIp, meshnetUncovered, lanNotListening, meshnetNotListening, caMismatch, lanOff, starting, lanIp, tlsRefused }),
} = {}) {
  if (!action) return null;
  if (action === "starting") {
    if (hasLan && hasMeshnet) {
      return ["Pairing works now.", "VibeSquad is still starting; try again in a moment.", hasRelay ? "The relay link below works too." : null].filter(Boolean).join(" ");
    }
    if (hasLan) {
      return ["Pairing works now.", "VibeSquad is still starting NordVPN Meshnet pairing; try again in a moment.", hasRelay ? "Use Home Wi-Fi or the relay link below for now." : "Use Home Wi-Fi for now."].join(" ");
    }
    if (hasMeshnet) {
      return ["Pairing works now.", "VibeSquad is still starting Home Wi-Fi pairing; try again in a moment.", hasRelay ? "Use NordVPN Meshnet or the relay link below for now." : "Use NordVPN Meshnet for now."].join(" ");
    }
    return hasRelay ? `${STARTING_REASON} Use the relay link below for now.` : STARTING_REASON;
  }
  if (action === "lan-off") {
    const relay = hasRelay ? " Use the relay link below for now." : "";
    return `Direct pairing is off. In Settings, turn on ${LAN_SETTING_LABEL}.${relay}`;
  }
  const lanAlt = hasRelay ? "Use Home Wi-Fi or the relay link below for now." : "Use Home Wi-Fi for now.";
  const meshOnlyAlt = hasRelay ? "Use NordVPN Meshnet or the relay link below for now." : "Use NordVPN Meshnet for now.";
  const relayAlt = hasRelay ? "Use the relay link below for now." : null;
  if (action === "meshnet-ip-changed") {
    if (hasLan && !hasMeshnet) {
      return ["Pairing works now.", "This PC's Meshnet address changed, so the Meshnet link won't work.", lanAlt, `${FIX_MESHNET_LATER} ${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`, RE_PAIR_AFTER_RESTART].join(" ");
    }
    return [`${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`, "This PC's Meshnet address changed, so the Meshnet link won't work.", RE_PAIR_AFTER_RESTART, relayAlt]
      .filter(Boolean)
      .join(" ");
  }
  if (action === "meshnet-uncovered") {
    if (hasLan && !hasMeshnet) {
      return ["Pairing works now.", "This PC's certificate doesn't cover its Meshnet address, so the Meshnet link won't work.", lanAlt, `${FIX_MESHNET_LATER} ${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`, RE_PAIR_AFTER_RESTART].join(" ");
    }
    return [`${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`, "This PC's certificate doesn't cover its Meshnet address, so the Meshnet link won't work.", RE_PAIR_AFTER_RESTART, relayAlt]
      .filter(Boolean)
      .join(" ");
  }
  if (action === "lan-uncovered") {
    if (hasMeshnet && !hasLan) {
      return ["Pairing works now.", "This PC's certificate doesn't cover its Home Wi-Fi address, so the Home Wi-Fi link won't work.", meshOnlyAlt, `${FIX_HOME_WIFI_LATER} ${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`, RE_PAIR_AFTER_RESTART].join(" ");
    }
    return [`${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`, "This PC's certificate doesn't cover its Home Wi-Fi address, so the Home Wi-Fi link won't work.", RE_PAIR_AFTER_RESTART, relayAlt]
      .filter(Boolean)
      .join(" ");
  }
  if (action === "meshnet-new") {
    if (hasLan && !hasMeshnet) {
      return ["Pairing works now.", "Meshnet pairing starts after VibeSquad is restarted on this PC.", RE_PAIR_AFTER_RESTART, lanAlt].join(" ");
    }
    return ["Meshnet pairing starts after VibeSquad is restarted on this PC.", RE_PAIR_AFTER_RESTART, relayAlt]
      .filter(Boolean)
      .join(" ");
  }
  if (action === "turn-on-meshnet") {
    if (hasLan && !hasMeshnet) {
      return ["Pairing works now.", "NordVPN Meshnet is off; turn NordVPN Meshnet back on and restart VibeSquad on this PC to use Meshnet.", lanAlt].join(" ");
    }
    return hasRelay
      ? "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. Turn NordVPN Meshnet back on and restart VibeSquad on this PC. Use the relay link below for now."
      : "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. Turn NordVPN Meshnet back on and restart VibeSquad on this PC.";
  }
  if (action === "restart") {
    if (hasMeshnet && !hasLan) {
      return ["Home Wi-Fi pairing needs a VibeSquad restart on this PC.", RE_PAIR_AFTER_RESTART, meshOnlyAlt].join(" ");
    }
    if (hasLan && !hasMeshnet) {
      return ["Pairing works now.", "NordVPN Meshnet pairing needs a VibeSquad restart on this PC.", RE_PAIR_AFTER_RESTART, lanAlt].join(" ");
    }
    if (hasLan && hasMeshnet) {
      return ["Pairing works now.", "VibeSquad needs a restart on this PC to refresh pairing settings.", RE_PAIR_AFTER_RESTART, hasRelay ? "The relay link below works too." : null]
        .filter(Boolean)
        .join(" ");
    }
    return hasRelay
      ? ["Home Wi-Fi pairing needs a VibeSquad restart on this PC.", RE_PAIR_AFTER_RESTART, "Use the relay link below for now."].join(" ")
      : ["Restart VibeSquad on this PC.", RE_PAIR_AFTER_RESTART].join(" ");
  }
  if (action === "restart-listener") {
    const rePair = caMismatch ? RE_PAIR_AFTER_RESTART : null;
    if (hasMeshnet && !hasLan) {
      return [
        "Home Wi-Fi pairing needs a VibeSquad restart on this PC.",
        "Phone pairing over NordVPN Meshnet works now; no need to wait.",
        rePair,
        hasRelay ? "The relay link below works too." : null,
      ]
        .filter(Boolean)
        .join(" ");
    }
    if (hasLan && !hasMeshnet) {
      return ["Pairing works now.", "Restart VibeSquad on this PC to start Meshnet pairing.", rePair, lanAlt].filter(Boolean).join(" ");
    }
    if (hasLan && hasMeshnet) {
      return ["Pairing works now.", "Restart VibeSquad on this PC to finish starting direct pairing.", rePair, hasRelay ? "The relay link below works too." : null]
        .filter(Boolean)
        .join(" ");
    }
    return hasRelay
      ? ["Restart VibeSquad on this PC to start direct pairing again.", rePair, "Use the relay link below for now."].filter(Boolean).join(" ")
      : ["Restart VibeSquad on this PC to start direct pairing again.", rePair].filter(Boolean).join(" ");
  }
  if (action === "ca-key-problem") {
    if (hasLan && !hasMeshnet) {
      return [
        "Pairing works now.",
        "This PC's phone security key is damaged, so NordVPN Meshnet pairing can't be updated until it's replaced.",
        hasRelay ? "Home Wi-Fi and the relay link below work now." : "Home Wi-Fi works now.",
        `${FIX_MESHNET_LATER} ${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`,
        RE_PAIR_AFTER_RESTART,
        BACKUP_KEY_NOTE,
      ].join(" ");
    }
    if (hasMeshnet && !hasLan) {
      return [
        `${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`,
        "This PC's phone security key is damaged, so new phones can't pair over home Wi-Fi.",
        RE_PAIR_AFTER_RESTART,
        hasRelay ? "NordVPN Meshnet and the relay link below work now." : "NordVPN Meshnet works now.",
        BACKUP_KEY_NOTE,
      ].join(" ");
    }
    if (hasLan && hasMeshnet) {
      return [
        `${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`,
        "This PC's phone security key is damaged, so pairing addresses can't be updated until it's replaced.",
        RE_PAIR_AFTER_RESTART,
        hasRelay ? "Home Wi-Fi, NordVPN Meshnet, and the relay link below work now." : "Home Wi-Fi and NordVPN Meshnet work now.",
        BACKUP_KEY_NOTE,
      ].join(" ");
    }
    const scope = tlsRefused ? "can't pair directly" : "can't pair over home Wi-Fi";
    return [
      `${TLS_CMD_LEAD} ${TLS_RENEW_COMMAND}.`,
      `This PC's phone security key is damaged, so new phones ${scope}.`,
      RE_PAIR_AFTER_RESTART,
      hasRelay ? "Use the relay link below for now." : null,
      BACKUP_KEY_NOTE,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (action === "unverified" && tlsRefused) {
    return [
      `Direct pairing couldn't start on this PC. Run ${TLS_SHOW_COMMAND} in a terminal to see why; ${TLS_RENEW_COMMAND} replaces the certificate (phones pair again).`,
      hasRelay ? "Use the relay link below for now." : null,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (hasMeshnet && hasLan) {
    return ["Pairing works now.", hasRelay ? "Home Wi-Fi, NordVPN Meshnet, and the relay link below work now." : "Home Wi-Fi and NordVPN Meshnet work now."].join(" ");
  }
  if (hasMeshnet) {
    return hasRelay
      ? "Home Wi-Fi pairing isn't available on this PC right now. Use NordVPN Meshnet or the relay link below for now."
      : "Home Wi-Fi pairing isn't available on this PC right now. Use NordVPN Meshnet instead.";
  }
  if (hasLan) {
    return hasRelay
      ? "NordVPN Meshnet pairing isn't available on this PC right now. Use Home Wi-Fi or the relay link below for now."
      : "NordVPN Meshnet pairing isn't available on this PC right now. Use Home Wi-Fi instead.";
  }
  return hasRelay
    ? "Home Wi-Fi pairing isn't available right now. Use the relay link below for now."
    : "Home Wi-Fi pairing isn't available right now because this PC's pairing setup couldn't be verified. Close and reopen this window; if it stays, check your network connection or turn NordVPN Meshnet on.";
}

/** Informational hint for the previous LAN IP only; never used to decide certificate coverage. */
function readOldLanIpHint(lanIp, meshnetIp, leafIps = []) {
  const usable = (ip) => typeof ip === "string" && IPV4_RE.test(ip) && ip !== lanIp && ip !== meshnetIp && ip !== "127.0.0.1" && !inCgnat(ip);
  try {
    const metaFile = join(tlsDir(), "meta.json");
    if (existsSync(metaFile)) {
      const meta = readJsonFileWithBom(metaFile, { fallback: {}, label: "tls/meta.json", recordWarning: false, rewriteBom: false }).value ?? {};
      const fromMeta = meta?.ca?.lanIp;
      if (usable(fromMeta)) return fromMeta;
    }
  } catch {}
  return leafIps.find(usable) ?? null;
}

/**
 * Checks whether the leaf certificate actually being served covers `meshnetIp`, derived from the certificate's own IP SANs.
 * Fails closed when the certificate is missing, unreadable, or lacks `meshnetIp`.
 */
export function meshnetCertCoverage(meshnetIp, { certPem, includeOldIp = false } = {}) {
  const ip = typeof meshnetIp === "string" ? meshnetIp.trim() : "";
  if (!ip) return { covered: false, reason: null, oldIp: null };
  if (!IPV4_RE.test(ip)) {
    return { covered: false, reason: "The certificate phones trust doesn't cover this PC's Meshnet address.", oldIp: null };
  }
  const pem = certPem !== undefined ? certPem : (tlsCache?.cert ?? readServerCertPem());
  if (!pem) {
    return { covered: false, reason: "The certificate phones trust could not be checked for this PC's Meshnet address.", oldIp: null };
  }
  const leafIps = [];
  try {
    const x509 = new X509Certificate(pem);
    const san = x509.subjectAltName ?? "";
    for (const part of san.split(",")) {
      const m = /^\s*IP Address:\s*(\S+)\s*$/i.exec(part);
      if (m && IPV4_RE.test(m[1])) leafIps.push(m[1]);
    }
    if (x509.checkIP(ip) === ip) {
      return { covered: true, reason: null, oldIp: null };
    }
  } catch {
    return { covered: false, reason: "The certificate phones trust could not be checked for this PC's Meshnet address.", oldIp: null };
  }
  const oldIp = includeOldIp ? leafIps.find((x) => x !== ip && inCgnat(x)) ?? null : null;
  return {
    covered: false,
    reason: "The certificate phones trust doesn't cover this PC's Meshnet address.",
    oldIp,
  };
}

/**
 * Checks whether the leaf certificate actually being served covers `lanIp`, derived from the certificate's own IP SANs
 * (never meta.json alone). Fails closed when the certificate is missing, unreadable, or lacks `lanIp`.
 */
export function lanCertCoverage(lanIp, meshnetIp = null, { certPem, includeOldIp = true } = {}) {
  const ip = typeof lanIp === "string" ? lanIp.trim() : "";
  if (!ip) return { covered: false, reason: null, oldIp: null };
  const useMesh = meshnetIp ? ", so use Meshnet" : "";
  if (!IPV4_RE.test(ip)) {
    return {
      covered: false,
      reason: `The certificate phones trust doesn't cover this PC's home network address (${ip})${useMesh}.`,
      oldIp: null,
    };
  }
  const pem = certPem !== undefined ? certPem : (tlsCache?.cert ?? readServerCertPem());
  if (!pem) {
    return {
      covered: false,
      reason: `The certificate phones trust could not be checked for this PC's home network address (${ip})${useMesh}.`,
      oldIp: null,
    };
  }
  const leafIps = [];
  try {
    const x509 = new X509Certificate(pem);
    const san = x509.subjectAltName ?? "";
    for (const part of san.split(",")) {
      const m = /^\s*IP Address:\s*(\S+)\s*$/i.exec(part);
      if (m && IPV4_RE.test(m[1])) leafIps.push(m[1]);
    }
    if (x509.checkIP(ip) === ip) {
      return { covered: true, reason: null, oldIp: null };
    }
  } catch {
    return {
      covered: false,
      reason: `The certificate phones trust could not be checked for this PC's home network address (${ip})${useMesh}.`,
      oldIp: null,
    };
  }
  const oldIp = includeOldIp ? readOldLanIpHint(ip, meshnetIp, leafIps) : null;
  const reason = oldIp
    ? `This PC's home network address changed from ${oldIp} to ${ip}. The certificate phones trust doesn't cover the new one${useMesh}.`
    : `The certificate phones trust doesn't cover this PC's home network address (${ip})${useMesh}.`;
  return { covered: false, reason, oldIp };
}

// Read-only: never creates the CA. Unauthenticated GETs (/ca.crt, auth/status, devices) reach this, so CA creation
// stays with getTls(): LAN/meshnet startup and POST /__vibesquad/pair/start.
export function caCrtPem() {
  const dir = tlsDir();
  const file = join(dir, "ca.crt");
  try {
    return readFileSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw unreadableTlsError(dir, err?.code || "read error");
  }
}

/** Rule 4: SHA-256 of the CA's DER bytes, as XX:XX:... plus an 8-pair short form. */
export function caFingerprint() {
  const state = checkServedCa();
  if (state.status === "mismatch" || state.status === "unknown") {
    return { full: null, short: null };
  }
  if (state.status === "match") return state.fp;
  const pem = caCrtPem();
  return fingerprintFromPem(pem);
}

// ---- Devices ----

let devices; // [{ id, name, createdAt, lastSeenAt, tokenHash, mintedByDeviceId }]: in-memory mirror of devices.json
let lastPersist = 0;
// X1 E4a R2 L1: request-path callers (pair redeem/approve, UI revoke) wait at most this long for <devices.json>.lock, so
// a stalled CLI holder can't hold a request for the CLI's own 5 s budget. idea-227: they wait on the async lock, so the
// event loop keeps running meanwhile; the last-seen persist (inside the sync authenticate) only ever tries once.
const REQUEST_LOCK_MS = 200;
// devices.json is also written by other processes (`vs devices revoke` over SSH, E4a). Two rules keep that safe:
//  1. One locked writer: every change goes through mutateDevices() (mutateDevicesAsync on request paths, idea-227),
//     which re-reads the file under <devices.json>.lock
//     (server/file-lock.mjs, the same primitive the CLI uses through this module), edits, and writes atomically. A
//     revoke and a pairing can't undo each other.
//  2. The mirror is trusted only while the file's path + mtime + size match what was last read or written; a changed
//     stamp reloads before any read, and the sockets of devices that vanished are destroyed. A file that exists but
//     can't be read or parsed is never treated as "no devices": reads fail closed and nothing is written over it.
let devicesStamp = null;
let devicesReadWithoutRewrite = false;
let devicesReadError = null; // Error from the last failed read, or null

function devicesFileStamp() {
  const file = devicesFile();
  const st = statSync(file, { throwIfNoEntry: false });
  return st ? `${file}|${st.mtimeMs}|${st.size}` : `${file}|missing`;
}

/** The list on disk; throws when the file exists but is unreadable or malformed (a missing file is an empty list). */
function readDevicesFromDisk(rewriteBom = true) {
  const r = readJsonFileWithBom(devicesFile(), { fallback: { devices: [] }, label: "devices.json", rewriteBom });
  if (!r.ok && r.exists) throw new Error(`devices.json unreadable: ${r.error}`);
  return Array.isArray(r.value?.devices) ? r.value.devices : [];
}

// ---- Live sockets per device: every authenticated request registers its socket (keep-alive, SSE streams), so a
// revoke, from the UI or from another process, destroys the streams instead of waiting for the phone's TCP to drop.
const wsByDevice = new Map(); // deviceId -> Set<socket>
const DEVICE_WATCH_MS = 1000;
let deviceWatch = null;
const deviceDroppedListeners = new Set(); // E5: the relay host closes that device's sessions at once (relay-wiring.mjs)

/**
 * Called with a device id every time this process learns the device is gone: UI/CLI revoke (cascade members included),
 * an out-of-process edit of devices.json, or an unreadable file (fail closed). The E5 relay registers `relayHost.revoke`.
 * Returns an unsubscribe function. Listener errors are swallowed: a revoke must never fail because a hook did.
 */
export function onDeviceDropped(fn) {
  deviceDroppedListeners.add(fn);
  return () => deviceDroppedListeners.delete(fn);
}

function dropDeviceSockets(id) {
  for (const s of wsByDevice.get(id) ?? []) s.destroy();
  wsByDevice.delete(id);
  for (const fn of deviceDroppedListeners) {
    try {
      fn(id);
    } catch {}
  }
}

/** While any device socket is open, re-check devices.json every second so an external revoke cuts streams without a request. */
function ensureDeviceWatch() {
  if (deviceWatch) return;
  deviceWatch = setInterval(() => {
    if (!wsByDevice.size) {
      clearInterval(deviceWatch);
      deviceWatch = null;
      return;
    }
    try {
      loadDevices(false); // reloads on an external change and drops the sockets of devices that are gone
    } catch {
      // idea-232 L2: loadDevices fails closed by itself; anything else that throws here still cuts every stream.
      for (const id of [...wsByDevice.keys()]) dropDeviceSockets(id);
    }
  }, DEVICE_WATCH_MS);
  deviceWatch.unref?.();
}

export function trackSocket(deviceId, socket) {
  if (typeof socket?.once !== "function" || typeof socket?.destroy !== "function") return;
  let set = wsByDevice.get(deviceId);
  if (!set) wsByDevice.set(deviceId, (set = new Set()));
  if (set.has(socket)) return; // keep-alive: many requests, one close listener
  set.add(socket);
  socket.once("close", () => {
    set.delete(socket);
    if (!set.size) wsByDevice.delete(deviceId);
  });
  ensureDeviceWatch();
}

/** True while a device still has a registered socket (tests). */
export function hasDeviceSockets(id) {
  return (wsByDevice.get(id)?.size ?? 0) > 0;
}

function adoptDevices(fresh, stamp, readWithoutRewrite = false) {
  if (devices) {
    // The file changed under us (another process): anything it dropped is revoked here too, live sockets included.
    const keep = new Set(fresh.map((d) => d.id));
    for (const d of devices) {
      if (keep.has(d.id)) continue;
      dropDeviceSockets(d.id);
      discardPendingMintedBy(d.id); // Gemini E4b L2: an out-of-process revoke (vs devices) kills the minter's tickets too
      try {
        revokeNativePushDevice(d.id);
      } catch (err) {
        console.warn(`[vibesquad] native push revoke hook failed: ${err?.code || "write_error"}`);
      }
    }
  }
  devices = fresh;
  devicesStamp = stamp;
  devicesReadWithoutRewrite = readWithoutRewrite;
  devicesReadError = null;
}

/** The current list, re-read when another process changed the file. Null when the file can't be read (callers fail closed). */
function loadDevices(rewriteBom = true) {
  let stamp;
  let fresh;
  try {
    // idea-232 L2: the stat is inside the try too. A stat that throws (EACCES, ELOOP...) is "unreadable", not an escape
    // past the fail-closed path (from the 1 s watch timer that throw would also have been an uncaught exception).
    stamp = devicesFileStamp();
    if (devices && stamp === devicesStamp && !(rewriteBom && devicesReadWithoutRewrite)) return devices;
    fresh = readDevicesFromDisk(rewriteBom);
  } catch (e) {
    devicesReadError = e;
    // X1 E4a R2 L2: fail closed for live streams too. New requests are already refused; an open SSE/keep-alive socket of
    // a device that the unreadable rewrite may have revoked must not keep flowing. Clients reconnect once it's readable.
    for (const id of [...wsByDevice.keys()]) dropDeviceSockets(id);
    return null; // stamp not advanced: the next call tries the disk again
  }
  adoptDevices(fresh, stamp, !rewriteBom);
  return devices;
}

function writeDevicesFile(list, lock = null) {
  mkdirSync(vibesquadHome(), { recursive: true });
  const tmp = `${devicesFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ devices: list }, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    lock?.assertOwned(); // X1 E4a R2 L4: a holder reaped as stale must not rename over a newer writer's file
    renameSync(tmp, devicesFile());
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  clearConfigWarning(devicesFile());
}

/**
 * The only writer of devices.json. Under <devices.json>.lock the list is re-read from disk, `mutate(list)` edits it in
 * place (its return value is passed back), and the result is written atomically. Throws, writing nothing, when the
 * file exists but can't be read, or when the lock can't be taken (5 s for the CLI; request paths pass REQUEST_LOCK_MS).
 */
function mutateDevices(mutate, { timeoutMs } = {}) {
  return withFileLockSync(devicesFile(), (lock) => devicesMutation(mutate, lock), devicesLockOpts(timeoutMs));
}

/** mutateDevices for request paths (idea-227): same lock, body and timeout, but waits without blocking the event loop. */
function mutateDevicesAsync(mutate, { timeoutMs } = {}) {
  return withFileLock(devicesFile(), (lock) => devicesMutation(mutate, lock), devicesLockOpts(timeoutMs));
}

const devicesLockOpts = (timeoutMs) => (timeoutMs === undefined ? {} : { timeoutMs });

/** The locked body shared by mutateDevices / mutateDevicesAsync: re-read from disk, mutate, atomic write, adopt. */
function devicesMutation(mutate, lock) {
  const list = readDevicesFromDisk();
  const out = mutate(list);
  writeDevicesFile(list, lock);
  adoptDevices(list, devicesFileStamp());
  lastPersist = Date.now();
  return out;
}

/**
 * Writes the in-memory lastSeenAt times onto the file (every 60 s; never resurrects a device another process removed).
 * Runs inside the sync authenticate(), so it takes the lock only when it is free right now (timeoutMs: 0, never waits);
 * a busy lock throws and the caller retries in a minute.
 */
function persistLastSeen() {
  const mem = devices;
  if (!mem) return;
  mutateDevices(
    (list) => {
      for (const d of list) {
        const m = mem.find((x) => x.id === d.id);
        if (m?.lastSeenAt && String(m.lastSeenAt) > String(d.lastSeenAt ?? "")) d.lastSeenAt = m.lastSeenAt;
      }
    },
    { timeoutMs: 0 },
  );
}

/** Drops the in-memory device list so the next read comes from disk (tests that swap VIBESQUAD_HOME). */
export function resetDevicesForTest() {
  devices = undefined;
  devicesStamp = null;
  devicesReadWithoutRewrite = false;
  devicesReadError = null;
  lastPersist = 0;
  for (const id of [...wsByDevice.keys()]) dropDeviceSockets(id);
  pendingDevices.clear();
}

const publicDevice = (d, currentId) => ({
  id: d.id,
  name: d.name,
  createdAt: d.createdAt,
  lastSeenAt: d.lastSeenAt,
  mintedByDeviceId: typeof d.mintedByDeviceId === "string" ? d.mintedByDeviceId : null,
  role: deviceRoleOf(d),
  allowedTeams: deviceAllowedTeamsOf(d),
  current: d.id === currentId,
});

/** Ids of `id` plus every device it minted, recursively (E4b cascade). Pure; cycles and self-references terminate. */
export function cascadeIds(list, id) {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of list) {
      if (!out.has(d.id) && typeof d.mintedByDeviceId === "string" && out.has(d.mintedByDeviceId)) {
        out.add(d.id);
        grew = true;
      }
    }
  }
  return [...out];
}

/** The paired devices without their token hashes (what `vs devices list` and GET /__vibesquad/devices show). Throws when devices.json is unreadable. */
export function listDevices() {
  const list = loadDevices();
  if (!list) throw devicesReadError ?? new Error("devices.json unreadable");
  return list.map((d) => publicDevice(d, null));
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** The paired device whose token hash matches `tokenHash` (constant-time), or null (also when the list can't be read). */
function deviceByTokenHash(tokenHash, list = loadDevices()) {
  const hash = Buffer.from(tokenHash, "hex");
  if (!list) return null; // devices.json unreadable: fail closed rather than trust a stale or empty list
  return (
    list.find((d) => {
      const want = Buffer.from(String(d.tokenHash ?? ""), "hex");
      return want.length === hash.length && timingSafeEqual(want, hash);
    }) ?? null
  );
}

/**
 * E5 relay `authenticate(token)` callback: the device behind a bearer token presented INSIDE the E2EE channel.
 * `{ deviceId }` for a paired device, `{ pending: true }` for a token still waiting for the minter's approval (E4b; it
 * opens nothing until then), null when the token is definitively unknown, a throw when devices.json is unreadable
 * (idea-1659: the relay client keeps its token on a throw). Never a cookie, never a socket: the relay session carries the result.
 */
export function deviceForToken(token) {
  if (typeof token !== "string" || !token) return null;
  // idea-1659: null tells the browser to DROP its token ("invalid"), so an unreadable devices.json (a transient fault:
  // a half-done external edit, EACCES) must throw instead; the tunnel answers "error" and the browser keeps the token.
  // Still fail closed: a throw authenticates nothing. A ticket lives in memory, so it is still answered as pending.
  const list = loadDevices(); // read once: a second read could flip to unreadable and come back as "invalid"
  if (!list) {
    if (pendingForToken(token)) return { pending: true };
    throw new Error("devices.json unreadable");
  }
  const dev = deviceByTokenHash(sha256Hex(token), list);
  if (dev) return { deviceId: dev.id };
  return pendingForToken(token) ? { pending: true } : null;
}

/**
 * E5 relay `isRevoked` callback, re-checked on every relayed dispatch: true only while `id` is in devices.json right now.
 * Cheap by construction: loadDevices() is one statSync (path + mtime + size) unless another process changed the file.
 * An unreadable file counts as inactive (fail closed), like every other read.
 */
export function deviceActive(id) {
  const list = loadDevices();
  return Boolean(list?.some((d) => d.id === id));
}

const firstHeader = (h, name) => {
  const v = h?.[name];
  return Array.isArray(v) ? v[0] : v;
};

/**
 * The device token a request presents: the x-vs-device-token header or `Authorization: Bearer <token>` first
 * (`fromHeader: true`; non-browser clients such as the in-game tester build), else the vs_device cookie. A header that is
 * present but malformed yields `{ token: null, fromHeader: true }`: it never falls back to the cookie. Never logged.
 */
export function extractDeviceToken(req) {
  const h = req?.headers ?? {};
  const x = firstHeader(h, DEVICE_TOKEN_HEADER);
  if (typeof x === "string" && x.trim() !== "") {
    const t = x.trim();
    return { token: DEVICE_TOKEN_RE.test(t) ? t : null, fromHeader: true };
  }
  const a = firstHeader(h, "authorization");
  if (typeof a === "string" && /^\s*bearer\b/i.test(a)) {
    const m = /^\s*bearer\s+(\S+)\s*$/i.exec(a);
    return { token: m && DEVICE_TOKEN_RE.test(m[1]) ? m[1] : null, fromHeader: true };
  }
  const c = parseCookies(h.cookie)[DEVICE_COOKIE];
  return { token: c || null, fromHeader: false };
}

const readOnlyAuthRequests = new WeakSet();

/** Keep credential lookup and device activity tracking on these requests in memory. */
export function useReadOnlyAuth(req) {
  readOnlyAuthRequests.add(req);
}

/**
 * The paired, non-revoked device behind this request, or null. Two kinds of request:
 *  - LAN / loopback: the device token (x-vs-device-token / Bearer header, else the vs_device cookie), hashed and matched
 *    in constant time. Only a cookie needs the same-site proof for writes: a browser never attaches a custom header or
 *    Authorization to a cross-site request without a CORS preflight, which this server never grants.
 *  - E5 relay (req.relayDevice, set only by the in-process dispatcher after the device authenticated inside the E2EE
 *    channel): the device id itself, looked up in devices.json again so a revoke lands on the very next request. Any
 *    cookie or token header such a request carries is ignored: the channel identity is the only credential.
 */
export function authenticate(req) {
  const readOnly = readOnlyAuthRequests.has(req);
  if (isRelayRequest(req)) return authenticateRelayDevice(req, readOnly);
  const { token, fromHeader } = extractDeviceToken(req);
  if (!token) return null;
  // X1-E4b L4: a cookie-authenticated write must also prove it came from this site (Origin / Sec-Fetch-Site), not rest on
  // SameSite=Strict alone. Refused before the hash lookup: no devices.json read, no last-seen, no tracked socket. Nothing is
  // recorded on the request (Gemini R1 L1): originRefusal() recomputes the same answer when a gate wants the reason.
  // E6a: a header token (x-vs-device-token / Bearer) is not a CSRF vector, so only the cookie path takes this proof.
  if (!fromHeader) {
    if (cookieWriteRefusal(req)) return null;
  }
  const dev = deviceByTokenHash(sha256Hex(token), loadDevices(!readOnly));
  if (!dev) return null;
  const now = Date.now();
  dev.lastSeenAt = new Date(now).toISOString();
  if (!readOnly && now - lastPersist > 60_000) {
    try {
      persistLastSeen();
    } catch {
      lastPersist = now; // locked or unreadable: try again in a minute, never block a request on it
    }
  }
  // Register this connection so a revoke (UI, or `vs devices revoke` in another process) cuts its streams too.
  trackSocket(dev.id, req.socket);
  return dev;
}

function authenticateRelayDevice(req, readOnly) {
  const id = String(req.relayDevice.id);
  const list = loadDevices(!readOnly);
  const dev = list?.find((d) => d.id === id) ?? null; // unreadable list: fail closed, like the cookie path
  if (!dev) return null;
  const now = Date.now();
  dev.lastSeenAt = new Date(now).toISOString();
  if (!readOnly && now - lastPersist > 60_000) {
    try {
      persistLastSeen();
    } catch {
      lastPersist = now;
    }
  }
  return dev; // no trackSocket: the relay host closes the device's sessions through onDeviceDropped
}

// The loopback listener is the PC itself, but not only its owner (other apps, other Windows users):
// owner access there needs the local token (header) or the vs_local cookie the launcher sets.
// A relayed request (req.relayDevice) is never local, whatever its synthetic socket or headers say (E5 H1).
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
export const isLocal = (req) => !isRelayRequest(req) && LOOPBACK.has(req.socket.localAddress ?? "");

const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const TAURI_ORIGINS = new Set(["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]);

export const isLoopbackOrigin = (origin) => LOOPBACK_ORIGIN_RE.test(origin ?? "") || TAURI_ORIGINS.has(origin ?? "");

const isBrowserRequest = (h) => /^Mozilla\//.test(String(h["user-agent"] ?? "")) || h["sec-fetch-site"] !== undefined;

/**
 * Loopback-only calls also refuse foreign Host/Origin headers (DNS-rebinding / cross-site posts).
 * Browsers always send Origin on POST and Sec-Fetch-Site on every request; plain CLI/test clients send neither.
 * X1 origin-check L1: an Origin must be this listener's own origin (scheme://Host) or the Tauri shell's. Another loopback
 * port is a different origin on the same site, and a browser without Sec-Fetch-* would still attach the Strict vs_local
 * cookie to its POST. The launcher / `vs open` land the browser on the served URL and the desktop proxy sends
 * Origin: http://<Host> for a local upstream, so every shipped caller already matches.
 */
export function isLocalBrowserSafe(req) {
  if (isRelayRequest(req) || !isLocal(req)) return false;
  if (req.socket.remoteAddress && !LOOPBACK.has(req.socket.remoteAddress)) return false;
  const h = req.headers;
  if (!LOOPBACK_HOST_RE.test(h.host ?? "")) return false;
  const origin = h.origin;
  if (origin !== undefined && String(origin).toLowerCase() !== ownOrigin(req) && !TAURI_ORIGINS.has(origin)) return false;
  const site = h["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  if (["POST", "PUT", "DELETE", "PATCH"].includes(req.method ?? "") && isBrowserRequest(h) && origin === undefined) return false;
  return true;
}

// ---- X1-E4b L4: same-origin proof for cookie-authenticated writes (both listeners, one chokepoint: authenticate) ----
// vs_device is Secure; SameSite=Strict, so a browser withholds it from cross-site requests; this is the second layer for
// the day that fails (a WebView or browser quirk, a same-site sibling origin, a leaked cookie replayed from a page).
// Decision table for a non-GET/HEAD/OPTIONS request carrying vs_device:
//   Origin present      -> must equal this listener's own origin (scheme://Host); "null" or any other value is refused.
//   Origin absent       -> Sec-Fetch-Site absent, "none" or "same-origin" passes; "cross-site" / "same-site" is refused.
// Missing BOTH headers is allowed on purpose: every browser (and the Android WebView, which is Chromium) sends Origin on
// every POST/PUT/PATCH/DELETE, so a cross-site page cannot produce that shape. The clients that do produce it are not
// browsers: the desktop proxy forwarding to a remote host (src-tauri main.rs strips Origin/Referer and passes the
// webview's Sec-Fetch-Site through, which an older WebKit may omit altogether), curl-style tooling and the test suite.
// Failing closed there would break the desktop app on a remote host without stopping any browser attack.
// Relayed requests (req.relayDevice) never reach this: authenticate() answers them from the channel identity first.
// Token-header and agent-header callers are not cookie auth and are not checked here (isLocalBrowserSafe covers loopback).
// Safe = GET/HEAD only, the one definition the middleware's write rule uses too (vibesquad-api.mjs gated(); X1 I1): a
// cookie'd OPTIONS is a write here as well, even though no browser sends a credentialed one (no CORS headers, every
// handler answers 405).
const SAFE_METHODS = new Set(["GET", "HEAD"]);
export const CROSS_SITE_ERROR = "cross-site request refused: Origin / Sec-Fetch-Site do not match this host";

const singleHeader = (h, name) => {
  const v = h?.[name];
  return v === undefined ? undefined : String(Array.isArray(v) ? v.join(", ") : v).trim();
};

/** `scheme://host` as a browser on this listener puts it in Origin (lower-cased), or null without a Host header. */
export function ownOrigin(req) {
  const host = singleHeader(req.headers, "host")?.toLowerCase();
  if (!host) return null;
  return `${req.socket?.encrypted ? "https" : "http"}://${host}`;
}

/**
 * Same-origin proof for a vs_device cookie request regardless of HTTP method. See the decision table above:
 *   Origin present -> must equal this listener's own origin (scheme://Host); "null" or any other value is refused.
 *   Origin absent  -> Sec-Fetch-Site absent, "none" or "same-origin" passes; "cross-site" / "same-site" / other is refused.
 */
export function cookieOriginRefusal(req) {
  const h = req?.headers ?? {};
  const origin = singleHeader(h, "origin");
  if (origin !== undefined) {
    const own = ownOrigin(req);
    if (own && origin.toLowerCase() === own) return null;
    return `Origin ${origin || "(empty)"} is not this host${own ? ` (${own})` : ""}`;
  }
  const site = singleHeader(h, "sec-fetch-site");
  if (site === undefined || site === "none" || site === "same-origin") return null;
  return `Sec-Fetch-Site ${site} without an Origin`;
}

/**
 * Why a state-changing request must NOT be authenticated by its vs_device cookie, or null when it may be. Safe methods
 * (GET/HEAD) always pass: reads are not CSRF targets and the SSE/WebSocket upgrades are GETs. See the table above.
 */
export function cookieWriteRefusal(req) {
  if (SAFE_METHODS.has(String(req.method ?? "GET").toUpperCase())) return null;
  return cookieOriginRefusal(req);
}

/**
 * Same-origin proof for an opt-in sensitive owner read authenticated by the vs_device cookie (idea-4533).
 * Preserves E5 relay channel auth, header-token auth (x-vs-device-token / Bearer), proven local owners (loopback +
 * local token / vs_local, already checked by isLocalBrowserSafe), and expected no-Origin clients per cookieOriginRefusal.
 */
export function cookieReadOriginRefusal(req) {
  if (!req || isRelayRequest(req)) return null;
  const { token, fromHeader } = extractDeviceToken(req);
  if (!token || fromHeader) return null;
  if (req.socket && isLocalOwner(req)) return null;
  return cookieOriginRefusal(req);
}

/**
 * Why this request's vs_device cookie did not authenticate its write, or null (no cookie, a relayed request, a safe method,
 * or the proof held). Stateless on purpose (Gemini R1 L1): a pure function of the request's headers and method, so a gate
 * that asks after an earlier authenticate()/isTrusted() pass cannot read a stale answer, and a request that is the owner
 * by another credential (local token, vs_local) is never affected because the gates only ask on their not-owner branch.
 */
export function originRefusal(req) {
  if (!req || isRelayRequest(req)) return null;
  return parseCookies(req.headers?.cookie)[DEVICE_COOKIE] ? cookieWriteRefusal(req) : null;
}

/** 403 with a plain error for a refused cookie write: JSON on API paths / JSON callers, text otherwise. Never HTML. */
export function sendCrossSiteRefused(req, res) {
  const path = (req.url ?? "").split("?")[0];
  if (path.startsWith("/__vibesquad/") || path.startsWith("/api/") || String(req.headers.accept ?? "").includes("application/json")) {
    return sendJson(res, 403, { error: CROSS_SITE_ERROR });
  }
  res.statusCode = 403;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  res.end(CROSS_SITE_ERROR);
}

// ---- Local token (owner trust on loopback) ----

export const LOCAL_COOKIE = "vs_local";
const localTokenCache = new Map(); // token file -> token (keyed so a test that moves VIBESQUAD_HOME gets that home's token)

/** The per-install token, created on first use (server start calls this after locking the home dir). */
export function getLocalToken() {
  const file = localTokenPath();
  let token = localTokenCache.get(file);
  if (!token) localTokenCache.set(file, (token = ensureLocalToken(file)));
  return token;
}

export function resetLocalTokenForTest() {
  localTokenCache.clear();
}

// The cookie carries a value derived from the token, so a leaked cookie isn't the header secret too.
const localCookieValue = (token) => sha256Hex(`vs_local-cookie:${token}`);

const sameSecret = (got, want) => {
  const a = Buffer.from(String(got ?? ""), "utf8");
  const b = Buffer.from(want, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
};

/** True when the request carries the local token header or the vs_local cookie. Says nothing about the listener. Never for a relayed request. */
export function hasLocalToken(req) {
  if (isRelayRequest(req)) return false; // E5 L2: the channel identity is the only credential a relayed request has
  const token = readOnlyAuthRequests.has(req)
    ? localTokenCache.get(localTokenPath()) ?? readLocalToken()
    : getLocalToken();
  if (!token) return false;
  const header = req.headers[LOCAL_TOKEN_HEADER] ?? req.headers["x-vs-token"];
  if (typeof header === "string" && sameSecret(header.trim(), token)) return true;
  const cookie = parseCookies(req.headers.cookie)[LOCAL_COOKIE];
  return Boolean(cookie) && sameSecret(cookie, localCookieValue(token));
}

/** Owner on loopback: the existing Host/Origin checks plus the local token. */
export const isLocalOwner = (req) => isLocalBrowserSafe(req) && hasLocalToken(req);

/** True only for the x-vibesquad-token header (never the cookie): the nonce endpoint is for CLI/launcher callers. */
export function hasLocalTokenHeader(req) {
  if (isRelayRequest(req)) return false;
  const header = req.headers[LOCAL_TOKEN_HEADER] ?? req.headers["x-vs-token"];
  return typeof header === "string" && sameSecret(header.trim(), getLocalToken());
}

// ---- Caller kinds (X1c, docs/PLAN_X1_IDENTITY.md) ----
// Every /__vibesquad request has exactly one caller:
//   owner   = a paired device (vs_device cookie) or the loopback local token (x-vibesquad-token header / vs_local cookie),
//   agent   = x-vs-agent-id + x-vs-agent-token, verified against runner memory with GET /verify-agent (never the env, never a
//             claimed id). The record carries role/lane/team/profile/digest/digestFor/status/overlord; the token stays on the
//             caller as a non-enumerable field (so the VS server can forward the call as that agent) and is never serialised.
//   unknown = neither (read-only). An empty id is never the owner.
// A request that names an agent is never the owner, whatever else it carries: a wrong/missing token is a refusal
// ({ kind: "denied", status: 403 }); a runner that cannot answer is a refusal too (503), never a fallback to owner.
export const AGENT_ID_HEADER = "x-vs-agent-id";
export const AGENT_TOKEN_HEADER = "x-vs-agent-token";
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CALLER_PROMISE = Symbol("vibesquad.caller.promise");
const CALLER_VALUE = Symbol("vibesquad.caller");

const headerValue = (req, name) => {
  const v = req.headers?.[name];
  return String(Array.isArray(v) ? v[0] : v ?? "").trim();
};

/** True when the request names an agent (a non-empty x-vs-agent-id). Such a request is never the owner. */
export const hasAgentHeaders = (req) => headerValue(req, AGENT_ID_HEADER) !== "";

/**
 * Owner proof: an owner-role paired device (cookie / device token header), or the loopback local token (header or vs_local
 * cookie). Never for an agent request, never for a bug-tester device (E6a).
 */
export function ownerProof(req) {
  if (hasAgentHeaders(req)) return false;
  // Local owner first (Gemini R1 L1, same order as handlePairStart): a proven PC owner never runs the cookie path, so a
  // stray vs_device cookie neither touches devices.json / last-seen nor registers the socket for a device revoke.
  return isLocalOwner(req) || isOwnerDevice(authenticate(req));
}

/** E6a: the caller record for a bug-tester device. allowedTeams is a fresh copy (only valid Squad ids; [] = none). */
const testerCaller = (dev) => ({ kind: "tester", id: dev.id, name: dev.name, role: "bug-tester", allowedTeams: deviceAllowedTeamsOf(dev) ?? [] });

/**
 * PTO v1.1: the caller record for an owner-playtest device. Its own kind ("playtest"), never "owner" and never the handler-only
 * synthetic owner-playtest caller: vibesquad-api.mjs sends it to playtestGated (PLAYTEST_ROUTE_ALLOWLIST) before any other rule.
 */
export const playtestCaller = (dev) => ({ kind: "playtest", id: dev?.id, name: dev?.name, role: OWNER_PLAYTEST_ROLE });

/** owner | tester | playtest | unknown for a request without agent headers, with a single authenticate() pass. */
function nonAgentCaller(req) {
  if (hasAgentHeaders(req)) return { kind: "unknown" }; // defensive: an agent-naming request is never resolved here
  if (isLocalOwner(req)) return { kind: "owner" };
  const dev = authenticate(req);
  if (isOwnerDevice(dev)) return { kind: "owner" };
  if (dev?.role === "bug-tester") return testerCaller(dev);
  if (dev?.role === OWNER_PLAYTEST_ROLE) return playtestCaller(dev); // PTO R1 L1: by role alone; an id-less record still gets gated
  return { kind: "unknown" };
}

async function defaultVerifyAgent(caller) {
  const { sharedRunnerBackend } = await import("./backend/index.mjs"); // lazy: auth.mjs stays light for the pair/TLS callers
  return sharedRunnerBackend().verifyAgent(caller);
}

const denied = (status, error) => ({ kind: "denied", status, error });

async function resolveCaller(req, verifyAgent) {
  const id = headerValue(req, AGENT_ID_HEADER);
  if (!id) return nonAgentCaller(req);
  const token = headerValue(req, AGENT_TOKEN_HEADER);
  const bad = "agent token invalid (x-vs-agent-id does not match x-vs-agent-token, or the agent is gone/retired)";
  if (!AGENT_ID_RE.test(id) || !token) return denied(403, bad);
  let who = null;
  try {
    who = await verifyAgent({ id, token });
  } catch (e) {
    if (e?.status === 403) return denied(403, bad);
    // idea-249: the runner/fs error can name a host path (token file, runner address): log it, answer path-free.
    console.warn(`[vibesquad] agent check for ${id} failed: ${e?.message ?? e}`);
    return denied(503, "could not verify the agent caller (runner unreachable or failing); see the server log");
  }
  if (!who || typeof who !== "object" || who.id !== id) return denied(403, bad);
  const caller = { kind: "agent", ...who, id };
  Object.defineProperty(caller, "token", { value: token, enumerable: false });
  return caller;
}

/**
 * The caller of `req`, resolved once per request (later calls return the same record). `verifyAgent({ id, token })` is the
 * runner lookup (RunnerBackend.verifyAgent: GET /verify-agent as that agent; throws a 403 RunnerHttpError on mismatch).
 */
export function callerFromRequest(req, { verifyAgent = defaultVerifyAgent } = {}) {
  if (req[CALLER_PROMISE]) return req[CALLER_PROMISE];
  const p = resolveCaller(req, verifyAgent).then((c) => {
    req[CALLER_VALUE] = c;
    return c;
  });
  req[CALLER_PROMISE] = p;
  return p;
}

/** The already-resolved caller of `req` (set by callerFromRequest / the middleware), or null before resolution. */
export const callerOf = (req) => req?.[CALLER_VALUE] ?? null;

/** Synchronous resolution for a request without agent headers (owner | tester | playtest | unknown); cached like callerFromRequest. */
export function resolveNonAgentCaller(req) {
  if (req[CALLER_VALUE]) return req[CALLER_VALUE];
  const c = nonAgentCaller(req);
  req[CALLER_VALUE] = c;
  req[CALLER_PROMISE] = Promise.resolve(c);
  return c;
}

// Single-use login nonces: the URL a launcher puts on a command line never carries the master token.
const LOGIN_NONCE_TTL_MS = 60_000;
const loginNonces = new Map(); // nonce -> expiresAt

/** A fresh 128-bit nonce for /__vibesquad/local-login?t=, valid once for ~60 s. In memory, so mint it in the server process. */
export function mintLocalLoginNonce(ttlMs = LOGIN_NONCE_TTL_MS) {
  const now = Date.now();
  for (const [n, exp] of loginNonces) if (exp <= now) loginNonces.delete(n);
  const nonce = randomBytes(16).toString("hex");
  loginNonces.set(nonce, now + ttlMs);
  return nonce;
}

function consumeLocalLoginNonce(raw) {
  const nonce = String(raw ?? "").trim();
  if (!/^[0-9a-f]{32}$/.test(nonce)) return false;
  const exp = loginNonces.get(nonce);
  loginNonces.delete(nonce);
  return exp !== undefined && exp > Date.now();
}

export function resetLocalLoginNoncesForTest() {
  loginNonces.clear();
}

export const READ_ONLY_ERROR = "read-only: this loopback request has no VibeSquad local token. Open VibeSquad from its launcher or desktop app, or run `vs open`. Agents should use the vs CLI or VibeSquad MCP tools and must not use the owner's token.";

/**
 * GET /__vibesquad/local-login?t=<nonce>: launcher-only bootstrap. Sets the vs_local session cookie and redirects
 * to /. Loopback only; t must be an unused, unexpired nonce (never the master token), else 403 and no cookie.
 */
export function handleLocalLogin(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  res.setHeader("referrer-policy", "no-referrer");
  if (!isLocalBrowserSafe(req)) return sendJson(res, 403, { error: "local login is only available on the PC itself" });
  const t = new URL(req.url ?? "/", "http://x").searchParams.get("t");
  if (!consumeLocalLoginNonce(t)) return sendHtml(res, 403, "Local login failed", "That link is not valid, already used, or expired. Open VibeSquad from its launcher or desktop app, or run <code>vs open</code>.");
  res.statusCode = 302;
  // Session cookie (no Max-Age): a fresh launcher run unlocks the next browser session.
  res.setHeader("set-cookie", `${LOCAL_COOKIE}=${localCookieValue(getLocalToken())}; HttpOnly; SameSite=Strict; Path=/`);
  res.setHeader("location", "/");
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  res.end();
}

/** POST /__vibesquad/local-login/nonce with the x-vibesquad-token header: { nonce, path, expiresInMs } for `vs open`. */
export function handleLocalLoginNonce(req, res) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  if (!isLocalBrowserSafe(req) || !hasLocalTokenHeader(req)) return sendJson(res, 403, { error: "owner access is required for local login. Open VibeSquad from its launcher or desktop app, or run `vs open`. Agents should use the vs CLI or VibeSquad MCP tools and must not use the owner's token." });
  const nonce = mintLocalLoginNonce();
  sendJson(res, 200, { nonce, path: `/__vibesquad/local-login?t=${nonce}`, expiresInMs: LOGIN_NONCE_TTL_MS });
}

/** Host header values this server answers to; anything else is not echoed into redirects. */
export function isAllowedHostHeader(host) {
  const { meshnetHost, meshnetIp, lanIp } = netConfig();
  const name = String(host ?? "").replace(/:\d+$/, "");
  if (!name || !HOST_RE.test(name)) return false;
  return [meshnetHost, meshnetIp, lanIp, "localhost", "127.0.0.1"].filter(Boolean).includes(name);
}

function deviceNameFromUa(ua = "") {
  if (/VibeSquad-Desktop/i.test(ua)) {
    const os = /Windows/i.test(ua) ? "Windows" : /Mac OS X|Macintosh/i.test(ua) ? "macOS" : /Linux/i.test(ua) ? "Linux" : "Desktop";
    return `${os} · VibeSquad App`;
  }
  const os = /Android/i.test(ua) ? "Android" : /iPhone|iPad|iOS/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows" : /Mac OS X|Macintosh/i.test(ua) ? "macOS" : /Linux/i.test(ua) ? "Linux" : "Device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Browser";
  return `${os} · ${browser}`;
}

// ---- Revocation (cuts live sockets immediately; E4b cascades over mintedByDeviceId) ----

/**
 * Revokes `id` and, recursively, every device it minted (E4b MUST 3), in one locked read-modify-write so a concurrent
 * CLI write can't interleave halfway through the cascade. Returns the removed ids (empty when `id` is unknown).
 * The CLI keeps the lock's 5 s default; HTTP handlers pass { timeoutMs: REQUEST_LOCK_MS }.
 */
export function revokeDevice(id, { timeoutMs } = {}) {
  return afterRevoke(mutateDevices(cascadeRemoval(id), { timeoutMs }));
}

/** revokeDevice for the HTTP handler (idea-227): waits for the lock without blocking the event loop. */
export async function revokeDeviceAsync(id, { timeoutMs } = {}) {
  return afterRevoke(await mutateDevicesAsync(cascadeRemoval(id), { timeoutMs }));
}

/** The locked part of a revoke: drop `id` and its whole mintedByDeviceId cascade; returns the removed ids. */
const cascadeRemoval = (id) => (list) => {
  if (!list.some((d) => d.id === id)) return [];
  const gone = new Set(cascadeIds(list, id));
  for (let i = list.length - 1; i >= 0; i--) if (gone.has(list[i].id)) list.splice(i, 1);
  return [...gone];
};

/** After the write: cut the removed devices' live sockets and the tickets they minted. Returns `removed`. */
function afterRevoke(removed) {
  for (const rid of removed) {
    dropDeviceSockets(rid);
    discardPendingMintedBy(rid); // tickets the revoked device minted die with it
    try {
      revokeNativePushDevice(rid);
    } catch (err) {
      console.warn(`[vibesquad] native push revoke hook failed: ${err?.code || "write_error"}`);
    }
  }
  return removed;
}

/** Revokes every paired device (`vs devices revoke --all`, lost-phone fallback). Returns how many were dropped. */
export function revokeAllDevices() {
  const ids = mutateDevices((list) => {
    const was = list.map((d) => d.id);
    list.length = 0;
    return was;
  });
  for (const id of ids) dropDeviceSockets(id);
  try {
    revokeAllNativePushDevices();
  } catch (err) {
    console.warn(`[vibesquad] native push revoke-all hook failed: ${err?.code || "write_error"}`);
  }
  pendingDevices.clear();
  return ids.length;
}

// ---- One-time pairing codes ----

const codes = new Map(); // code -> { expiresAt, mintedBy, role, allowedTeams } (mintedBy: paired device id that minted it, null = PC / CLI)
const PAIR_WINDOW_MS = 60_000;

// ---- E4b two-step confirm: devices redeemed from a phone-minted code wait here, never in devices.json ----
// A pending ticket holds the new device's token hash in memory only. authenticate() reads devices.json, so the token
// authenticates nothing (HTTP, SSE, relay, CLI list) until the minting device approves it, which appends the device
// with mintedByDeviceId under the lock. Deny, the TTL, a server restart, or revoking the minter all discard it.
export const PENDING_TTL_MS = 60_000;
const pendingDevices = new Map(); // pendingId -> { id, tokenHash, name, ip, mintedBy, role, allowedTeams, createdAt, expiresAt }

function sweepPending(now = Date.now()) {
  for (const [pid, p] of pendingDevices) if (p.expiresAt <= now) pendingDevices.delete(pid);
}

function discardPendingMintedBy(deviceId) {
  for (const [pid, p] of pendingDevices) if (p.mintedBy === deviceId) pendingDevices.delete(pid);
}

/** The pending ticket behind a vs_device cookie value, or null (constant-time hash compare, like authenticate). */
function pendingForToken(token) {
  if (!token) return null;
  sweepPending();
  const hash = Buffer.from(sha256Hex(token), "hex");
  for (const p of pendingDevices.values()) {
    const want = Buffer.from(p.tokenHash, "hex");
    if (want.length === hash.length && timingSafeEqual(want, hash)) return p;
  }
  return null;
}

const publicPending = (p, now = Date.now()) => ({ pendingId: p.id, name: p.name, ip: p.ip, role: deviceRoleOf(p), allowedTeams: deviceAllowedTeamsOf(p), createdAt: p.createdAt, expiresInMs: Math.max(0, p.expiresAt - now) });

/** Pending tickets minted by `deviceId` (what the minting phone's sheet shows). */
export function listPendingMintedBy(deviceId) {
  sweepPending();
  return [...pendingDevices.values()].filter((p) => p.mintedBy === deviceId).map((p) => publicPending(p));
}

/** Tests: how many tickets are waiting. */
export function pendingCountForTest() {
  sweepPending();
  return pendingDevices.size;
}

/** Tests: age every waiting ticket past its TTL. */
export function expirePendingForTest() {
  for (const p of pendingDevices.values()) p.expiresAt = 0;
}
const PAIR_MAX_ATTEMPTS = 5;
// Bad codes lock out only the IP that sent them (other IPs' live codes stay valid): 1 min, doubling up to 1 h.
const PAIR_MAX_FAILURES = 5;
const PAIR_LOCK_BASE_MS = 60_000;
const PAIR_LOCK_MAX_MS = 60 * 60_000;
const PAIR_FAILURE_FORGET_MS = 60 * 60_000;
const pairAttempts = new Map(); // ip -> timestamps
const pairFailuresByIp = new Map(); // ip -> { count, lastAt, lockedUntil }

export function resetPairRateLimitForTest() {
  pairAttempts.clear();
  pairFailuresByIp.clear();
  codes.clear();
}

function prunePairState(now) {
  for (const [ip, ts] of pairAttempts) if (!ts.some((t) => now - t < PAIR_WINDOW_MS)) pairAttempts.delete(ip);
  for (const [ip, f] of pairFailuresByIp) if (f.lockedUntil <= now && now - f.lastAt > PAIR_FAILURE_FORGET_MS) pairFailuresByIp.delete(ip);
}

function pairLockRemainingMs(ip, now = Date.now()) {
  const f = pairFailuresByIp.get(ip);
  return f && f.lockedUntil > now ? f.lockedUntil - now : 0;
}

function recordPairFailure(ip, now = Date.now()) {
  const f = pairFailuresByIp.get(ip) ?? { count: 0, lastAt: 0, lockedUntil: 0 };
  f.count += 1;
  f.lastAt = now;
  if (f.count >= PAIR_MAX_FAILURES) {
    f.lockedUntil = now + Math.min(PAIR_LOCK_MAX_MS, PAIR_LOCK_BASE_MS * 2 ** (f.count - PAIR_MAX_FAILURES));
  }
  pairFailuresByIp.set(ip, f);
}

/**
 * A fresh one-shot code. `mintedBy` = the paired device that asked for it (E4b: its redeem lands in pending-approval).
 * X1 E4b L2 / plan guard 2: one active unredeemed code per minter slot. Minting again *replaces* the slot's previous live
 * code (the sheet's "New code" button; the old QR is dead at once), so a device can't stack codes for a LAN guesser.
 * The desktop dialog ("local:ui") and `vs pair` ("local:cli") each have their own local slot (idea-3785) so running
 * `vs pair` does not invalidate an open desktop dialog's code.
 * E6a: `scope` ({ role, allowedTeams }, normalizePairScope; throws a 400 Error when invalid) rides on the code and lands on
 * the device record (or pending ticket) it redeems into. Default: owner.
 */
export function createPairCode(ttlMs = CODE_TTL_MS, mintedBy = null, scope = { role: "owner", allowedTeams: null }, slot = null) {
  const { role, allowedTeams } = normalizePairScope(scope ?? {});
  sweepCodes();
  const minter = typeof mintedBy === "string" ? mintedBy : null;
  const codeSlot = typeof slot === "string" && slot ? slot : minter ?? "local:ui";
  for (const [c, v] of codes) if (v.slot === codeSlot) codes.delete(c);
  let code = String(randomInt(100_000, 1_000_000));
  while (codes.has(code)) code = String(randomInt(100_000, 1_000_000));
  codes.set(code, { expiresAt: Date.now() + ttlMs, mintedBy: minter, slot: codeSlot, role, allowedTeams });
  for (const fn of pairCodeMintedListeners) {
    try {
      fn();
    } catch {}
  }
  return code;
}

// E5 §7 item 8: serve.mjs registers the running relay wiring's status() (never key material) so pair/start can hand out a
// relay pairing link + QR for the code it just minted. null = no relay configured (the default); the link is built only
// while the wiring reports running on a wss:// endpoint. Read-only: nothing here can set relay settings.
let relayStatusProvider = null;
export function setRelayStatusProvider(fn) {
  relayStatusProvider = typeof fn === "function" ? fn : null;
}

/** The relay pairing offer for a freshly minted `code`, or null when no relay is running (or the status is unusable). */
export function relayPairingFor(code) {
  let st = null;
  try {
    st = relayStatusProvider?.() ?? null;
  } catch {
    return null;
  }
  if (!st || st.running !== true || typeof st.endpoint !== "string" || !/^wss:\/\//i.test(st.endpoint)) return null;
  const link = buildRelayPairingLink({ hostId: st.hostId, pub: st.pub, relay: st.endpoint, code });
  if (!link) return null;
  // E5-R2: a relay at wss://<host>/ws also serves the browser client at https://<host>/pair, so a work-PC browser can
  // pair with the same code ("Open on a computer"). Only present when that shape holds; never a guessed URL.
  const browserLink = buildBrowserRelayPairingLink({ hostId: st.hostId, pub: st.pub, relay: st.endpoint, code });
  return { endpoint: publicRelayEndpoint(st.endpoint), hostId: String(st.hostId), connected: st.connected === true, link, ...(browserLink ? { browserLink } : {}) };
}

const pairCodeMintedListeners = new Set(); // E5: relayHost.noteFreshMint() lifts the host-wide redeem lock (threat model T8)

/** Runs after every new pairing code exists (PC, CLI or device minted). Returns an unsubscribe function. */
export function onPairCodeMinted(fn) {
  pairCodeMintedListeners.add(fn);
  return () => pairCodeMintedListeners.delete(fn);
}

/** E5 relay `burnCodes` callback (T8): the host-wide failed-redeem limit invalidates every outstanding code at once. */
export function burnAllPairCodes() {
  const n = codes.size;
  codes.clear();
  return n;
}

/** Tests: live (unredeemed, unexpired) codes for a minter (null = PC / CLI). */
export function liveCodeCountForTest(mintedBy = null) {
  sweepCodes();
  const targetSlot = mintedBy === null ? "local:ui" : mintedBy;
  return [...codes.values()].filter((v) => v.slot === targetSlot).length;
}

function pairRateLimited(ip) {
  const now = Date.now();
  prunePairState(now);
  const recent = (pairAttempts.get(ip) ?? []).filter((t) => now - t < PAIR_WINDOW_MS);
  recent.push(now);
  pairAttempts.set(ip, recent);
  return recent.length > PAIR_MAX_ATTEMPTS;
}

/** Invalidates a pair code, e.g. one that arrived over plain HTTP and may have been seen on the LAN. */
export function discardPairCode(rawCode) {
  const raw = String(rawCode ?? "").trim();
  codes.delete(raw);
  codes.delete(raw.replace(/[-\s]/g, ""));
}

/**
 * Plain-HTTP /pair: burns the code under the same per-IP limits as /pair redeem, so a LAN host can't sweep the
 * code space over HTTP to wipe the real one. A miss counts as a failure; a locked or throttled IP burns nothing.
 */
export function discardPlainHttpPairCode(rawCode, ip) {
  const raw = String(rawCode ?? "").trim();
  if (!raw) return false; // no code: nothing to burn, and no rate-limit attempt used up
  const key = String(ip ?? "unknown").replace(/^::ffff:/, "");
  if (pairLockRemainingMs(key) > 0 || pairRateLimited(key)) return false;
  const existed = codes.has(raw) || codes.has(raw.replace(/[-\s]/g, ""));
  discardPairCode(raw);
  if (!existed) recordPairFailure(key);
  return existed;
}

function sweepCodes() {
  const now = Date.now();
  for (const [c, v] of codes) if (v.expiresAt <= now) codes.delete(c);
}

// ---- HTTP handlers ----

function sendJson(res, code, data) {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  res.end(JSON.stringify(data));
}

/** Anti-clickjacking for HTML responses: X-Frame-Options plus CSP frame-ancestors, merged into any CSP already set. */
export function setNoFraming(res) {
  res.setHeader("x-frame-options", "DENY");
  const prev = String(res.getHeader?.("content-security-policy") ?? "").trim().replace(/;\s*$/, "");
  res.setHeader("content-security-policy", !prev ? "frame-ancestors 'none'" : /(^|;)\s*frame-ancestors\b/i.test(prev) ? prev : `${prev}; frame-ancestors 'none'`);
}

/** The APK passes its own WebView origin as `vs_app` so server pages can send the user back; only Tauri origins count. */
function appOrigin(req) {
  const o = new URL(req.url ?? "/", "http://x").searchParams.get("vs_app") ?? "";
  return TAURI_ORIGINS.has(o) ? o : null;
}

function sendHtml(res, code, title, message, back = null, extra = "") {
  res.statusCode = code;
  res.setHeader("content-type", "text/html; charset=utf-8");
  setNoFraming(res);
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  res.end(htmlPage(title, message, back, extra));
}

/**
 * Recovery actions for the APK on PC-served failure pages. The WebView never completes a navigation from this https origin
 * back to http://tauri.localhost, so these pages carry no link to it: a vibesquad://pair deep link (host only, no token)
 * reopens the app's pair screen, and Back (history) returns to the app screen that offers Forget. Browsers get nothing.
 */
function apkRecoveryHtml(req) {
  if (!appOrigin(req)) return "";
  const host = String(req.headers?.host ?? "");
  const link = /^[a-z0-9.:\[\]-]{1,255}$/i.test(host) ? `vibesquad://pair?host=${encodeURIComponent(host)}` : "vibesquad://pair";
  return `<p><a href="${link}" style="color:#ff2a85">Pair again</a></p><p><a href="#" onclick="history.back();return false" style="color:#ff2a85">Back to the app (use Forget this PC there)</a></p>`;
}

/** `back` = { href, label, auto }: a link to the APK's pair screen (auto also redirects there at once). */
export function htmlPage(title, message, back = null, extra = "") {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${back?.auto ? `<meta http-equiv="refresh" content="0;url=${back.href}">` : ""}
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#070710;color:#eef2ff;font-family:"JetBrains Mono",Consolas,monospace}
.card{max-width:480px;margin:16px;padding:22px;background:#111326;border:1px solid #ff2a85;box-shadow:0 0 24px #ff2a8530}
h1{margin:0 0 10px;font-size:18px;color:#ff2a85;letter-spacing:1px;text-transform:uppercase}p{margin:0;line-height:1.5;color:#828ba8}</style></head>
<body><div class="card"><h1>${title}</h1><p>${message}</p>${back ? `<p><a href="${back.href}" style="color:#ff2a85">${back.label}</a></p>` : ""}${extra}</div></body></html>`;
}

export const UNPAIRED_MESSAGE = "Unpaired device — open VibeSquad on your PC, click Pair a device, install the CA certificate if needed, and scan the QR code.";

/** 401 for an unpaired Meshnet/LAN request: JSON for API/JSON clients, neon-noir HTML for browser navigation. */
export function sendUnpaired(req, res) {
  const path = (req.url ?? "").split("?")[0];
  if (path.startsWith("/__vibesquad/") || String(req.headers.accept ?? "").includes("application/json")) return sendJson(res, 401, { error: "unpaired device" });
  sendHtml(res, 401, "Unpaired device", UNPAIRED_MESSAGE, null, apkRecoveryHtml(req));
}

/**
 * Unauthenticated same-site hop for the APK. vs_device is SameSite=Strict, and the app (http://tauri.localhost) opens the
 * PC with a cross-site top-level navigation, which withholds it. This page only bounces to "/" (a fixed target, no token,
 * no open redirect); that second navigation is initiated by a page on this site, so Strict cookies are sent.
 */
export function handleEnter(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end();
  }
  const app = appOrigin(req);
  // Always a fixed same-site "/" (also after pairing). Returning to the app origin from here was the post-pair dead end:
  // the WebView never completed the https-PC -> http://tauri.localhost navigation, leaving this page stuck on "Continue".
  const href = app ? `/?${new URLSearchParams({ vs_app: app }).toString()}` : "/";
  res.statusCode = 200;
  res.setHeader("content-type", "text/html; charset=utf-8");
  setNoFraming(res);
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  const safe = href.replace(/&/g, "&amp;");
  if (req.method === "HEAD") return res.end();
  // Styled on purpose: the old bare page was a white screen with one "Continue" link whenever the automatic hop did not fire.
  // If this page is still showing after 2.5s the script prints what it can see, so a screenshot of it is a trace.
  const target = JSON.stringify(href).replace(/</g, "\u003c");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VibeSquad</title><meta http-equiv="refresh" content="0;url=${safe}">
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#070710;color:#eef2ff;font-family:"JetBrains Mono",Consolas,monospace}
.c{max-width:480px;margin:16px;padding:22px;background:#111326;border:1px solid #ff2a85}p{margin:0 0 10px;color:#828ba8}a{color:#ff2a85}#d{white-space:pre-wrap;font-size:12px;color:#828ba8}</style></head>
<body><div class="c"><p>Opening VibeSquad…</p><p><a id="go" href="${safe}">Continue</a></p><div id="d"></div></div>
<script>try{location.replace(${target})}catch(e){document.getElementById("d").textContent="redirect threw: "+e}
setTimeout(function(){document.getElementById("d").textContent="Redirect did not leave this page (hop to "+${target}+") | cookies enabled: "+navigator.cookieEnabled+" | UA: "+navigator.userAgent+" | ref: "+document.referrer}, 2500)</script></body></html>`);
}

export function handleCaCrt(req, res, opts = undefined) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end();
  }
  let pem;
  if (opts && Object.prototype.hasOwnProperty.call(opts, "caPem")) {
    // Bound listener path (idea-3772): serve the exact in-memory CA bound to this socket, never reading disk.
    pem = opts.caPem;
    if (!pem) return sendJson(res, 404, { error: "no CA yet" });
  } else {
    const state = checkServedCa();
    if (state.status === "mismatch" || state.status === "unknown") {
      console.warn(`[vibesquad] ${state.reason}`);
      return sendJson(res, 503, { error: "Phone security certificate is temporarily unreadable on this PC." });
    }
    try {
      pem = caCrtPem();
    } catch (err) {
      console.warn(`[vibesquad] ${err?.message || "Could not read phone security certificate."}`);
      return sendJson(res, 503, { error: "Phone security certificate is temporarily unreadable on this PC." });
    }
    if (!pem) return sendJson(res, 404, { error: "no CA yet" });
  }
  res.statusCode = 200;
  res.setHeader("content-type", "application/x-x509-ca-cert");
  res.setHeader("content-disposition", 'attachment; filename="vibesquad-ca.crt"');
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  res.end(req.method === "HEAD" ? undefined : pem);
}

/** `&fp=<64 hex>` for pairing links (the CA fingerprint without colons), or "" when there is no CA yet. */
export function pairFpQuery(fp = safeCaFingerprint()) {
  const full = fp?.full;
  return full ? `&fp=${full.replace(/:/g, "").toLowerCase()}` : "";
}

/** True when the request declares a body (content-length > 0 or a transfer-encoding). */
const declaresBody = (req) => {
  const h = req?.headers ?? {};
  return h["transfer-encoding"] !== undefined || Number(h["content-length"] ?? 0) > 0;
};

export async function handlePairStart(req, res, readBody) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  // Hub5 MUST / X1 M3: the handler gates itself, not only the router. A loopback caller needs the local token (header or
  // vs_local cookie); a token-less loopback process, browser or not, can't mint. A paired device may mint (E4b), but its
  // code lands in pending-approval (mintedBy) instead of granting access on redeem.
  // X1 E4b L5: the PC owner (local token) is the stronger principal and can edit devices.json directly, so its mints never
  // need a second tap, even when the same browser also carries a vs_device cookie. Only remote paired devices mint
  // approval-required codes.
  const localOwner = !hasAgentHeaders(req) && isLocalOwner(req); // an agent (x-vs-agent-id) is never the owner (ownerProof)
  const minter = localOwner || hasAgentHeaders(req) ? null : authenticate(req);
  // E6a: only the owner mints (PC local token or an owner-role device). A bug-tester or owner-playtest device can never mint any code.
  if (!localOwner && !isOwnerDevice(minter)) {
    return sendJson(res, 403, { error: "pairing can only be started by the owner from VibeSquad (open it from its launcher or desktop app, or run `vs open`) or an already paired owner device. Agents should use the vs CLI or VibeSquad MCP tools and must not use the owner's token." });
  }
  // E6a: optional JSON body { role, allowedTeams } (default owner). A body the router can't hand us is refused, never
  // silently read as "owner": a tester invite must not turn into a full-owner code.
  let scope;
  try {
    let body = {};
    if (typeof readBody === "function") body = (await readBody(req)) ?? {};
    else if (declaresBody(req)) return sendJson(res, 400, { error: "pair/start: request body not supported by this route" });
    if (typeof body !== "object" || Array.isArray(body)) throw badScope("pair/start body must be a JSON object");
    scope = normalizePairScope({ role: body.role, allowedTeams: body.allowedTeams });
  } catch (e) {
    return sendJson(res, e?.status === 413 ? 413 : 400, { error: e?.status === 400 ? e.message : "bad request body" });
  }
  const { port, meshnetIp, meshnetHost, lanIp } = netConfig();
  if (!meshnetIp && !lanIp) {
    return sendJson(res, 503, { error: "no LAN or Meshnet IP detected (check Wi-Fi/Ethernet or NordVPN Meshnet)" });
  }
  const effectiveMeshnetIp = meshnetIp || DEFAULT_MESHNET_IP;
  const lanOff = isLanDisabled();
  const lanStarting = isLanStarting();
  const lanListening = !lanIp || isIpListening(lanIp);
  const meshnetListening = !effectiveMeshnetIp || isIpListening(effectiveMeshnetIp);
  let caState = hasActiveLanListener() ? checkServedCa() : null;
  let tls = null;
  let tlsRefused = isTlsListenerRefused();
  if (!tlsRefused && !lanOff && !lanStarting && !(caState && (caState.status === "mismatch" || caState.status === "unknown"))) {
    try {
      tls = getTls();
    } catch (err) {
      tlsRefused = true;
      console.warn(`[vibesquad] TLS setup refused for pair/start: ${err?.message || "error"}`);
    }
  }
  if (!tlsRefused && !lanOff && !lanStarting && !caState) {
    caState = checkServedCa();
  }
  const caChanged = !tlsRefused && !lanOff && !lanStarting && Boolean(caState && caState.status === "mismatch");
  const caDiskUnreadable = !tlsRefused && !lanOff && !lanStarting && Boolean(caState?.diskUnreadable);
  const caMismatch = !tlsRefused && !lanOff && !lanStarting && Boolean(caState && (caState.status === "mismatch" || caState.status === "unknown"));
  const boundLan = lanIp ? getBoundListenerInfo(lanIp) : null;
  const boundLanIsDual = Boolean(boundLan && boundLan.mode === "lan" && boundLan.certPem && boundLan.caFingerprint?.full);
  const lanCert = tlsRefused
    ? { covered: false, reason: TLS_UNAVAILABLE_REASON, oldIp: null }
    : lanOff
      ? { covered: false, reason: LAN_DISABLED_REASON, oldIp: null }
      : lanStarting
        ? { covered: false, reason: STARTING_REASON, oldIp: null }
        : caMismatch
          ? { covered: false, reason: caState.reason, oldIp: null }
          : boundLanIsDual
            ? lanCertCoverage(lanIp, meshnetIp, { certPem: boundLan.certPem })
            : lanCertCoverage(lanIp, meshnetIp, { certPem: tls.cert });
  const meshnetCert = tlsRefused || lanOff || lanStarting
    ? { covered: false, reason: lanOff ? LAN_DISABLED_REASON : lanStarting ? STARTING_REASON : TLS_UNAVAILABLE_REASON, oldIp: null }
    : caMismatch
      ? { covered: false, reason: caState.reason, oldIp: null }
      : meshnetCertCoverage(effectiveMeshnetIp, { certPem: tls.cert });
  const meshnetUncovered = Boolean(effectiveMeshnetIp) && !tlsRefused && !lanOff && !lanStarting && !caMismatch && !meshnetCert.covered;
  const lanNotListening = Boolean(lanIp) && !tlsRefused && !lanOff && !lanStarting && !caMismatch && lanCert.covered && !lanListening;
  const meshnetNotListening = Boolean(effectiveMeshnetIp) && !tlsRefused && !lanOff && !lanStarting && !caMismatch && meshnetCert.covered && !meshnetListening;
  const directMeshnetIp = tlsRefused || lanOff || lanStarting || caMismatch || !meshnetCert.covered || !meshnetListening ? null : effectiveMeshnetIp;
  const directMeshnetHost = tlsRefused || lanOff || lanStarting || caMismatch || !meshnetCert.covered || !meshnetListening ? "" : meshnetHost;
  const lanCoveredAndListening = !tlsRefused && !lanOff && !lanStarting && !caMismatch && lanCert.covered && lanListening;
  const lanUsableIp = lanCoveredAndListening && lanIp ? lanIp : null;
  const lanUsesDualCa = Boolean(lanUsableIp && boundLanIsDual);
  const effectiveLanReason = caMismatch ? caState.reason : lanStarting ? STARTING_REASON : lanNotListening ? NOT_LISTENING_REASON : lanCert.reason;
  const noDirectPair503 = () => {
    const why = (lanOff ? LAN_DISABLED_REASON : null) || (lanStarting ? STARTING_REASON : null) || (caMismatch ? caState.reason : null) || (meshnetUncovered ? meshnetCert.reason : null) || effectiveLanReason || "No home network or Meshnet address was detected (check Wi-Fi/Ethernet or NordVPN Meshnet).";
    const ownerAction =
      scope.role === "owner"
        ? resolveLanCertAction({ covered: false, meshnetIp: directMeshnetIp, meshnetUncovered, lanNotListening, meshnetNotListening, caMismatch, caDiskUnreadable, lanOff, starting: lanStarting, lanIp, tlsRefused })
        : null;
    const ownerStep = ownerAction ? buildLanCertNextStep({ action: ownerAction, hasMeshnet: false, hasLan: false, hasRelay: false, tlsRefused, caMismatch: caChanged }) : null;
    return sendJson(res, 503, {
      error: tlsRefused || caMismatch || meshnetUncovered || lanOff || lanStarting || lanNotListening || meshnetNotListening
        ? ownerStep || "Phone pairing isn't available right now."
        : `Phone pairing isn't available right now. ${why}`,
      lanIp,
      lanCertCovered: false,
      lanCertReason: effectiveLanReason,
      lanCertOldIp: lanCert.oldIp,
      ...(ownerAction ? { lanCertAction: ownerAction } : {}),
      ...(ownerStep ? { lanCertNextStep: ownerStep } : {}),
      ...(tlsRefused && (ownerAction === "ca-key-problem" || ownerAction === "unverified") ? { lanCertDirectRefused: true } : {}),
      ...(caChanged && ownerAction === "restart-listener" ? { lanCertCaMismatch: true } : {}),
    });
  };
  const pairSlot = minter?.id ?? (req.headers?.["x-vs-pair-source"] === "cli" ? "local:cli" : "local:ui");
  // E5 §7 item 8: only refuse 503 when neither direct pairing nor a running relay can carry the code.
  // Probe before createPairCode so a 503 never mints a live code or fires pairCodeMintedListeners.
  if (!directMeshnetIp && !lanUsableIp && !relayPairingFor("000000")) {
    for (const [c, v] of codes) if (v.slot === pairSlot) codes.delete(c);
    return noDirectPair503();
  }
  const code = createPairCode(CODE_TTL_MS, minter?.id ?? null, scope, pairSlot);
  const expiresAt = codes.get(code).expiresAt;
  // E5 §7 item 8: the same one-time code also redeems inside the E2EE relay channel, so the dialog can show a relay
  // link/QR whenever the relay is running (the fragment carries the code; the server never sees it in a URL).
  const relayOffer = relayPairingFor(code);
  if (!directMeshnetIp && !lanUsableIp && !relayOffer) {
    codes.delete(code);
    return noDirectPair503();
  }
  // `fp` (CA SHA-256, hex) lets the Android app pin this PC's VS CA at pairing (see src-tauri/android/VsTrust.kt).
  const relayReq = isRelayRequest(req);
  const exposeLanCaFp = lanUsesDualCa && !relayReq;
  const primaryFp = safeCaFingerprint();
  const primaryFpQuery = pairFpQuery(primaryFp);
  const lanFp = lanUsesDualCa ? (exposeLanCaFp ? boundLan.caFingerprint : null) : primaryFp;
  const lanFpQuery = pairFpQuery(lanFp);
  // idea-69: pair by the Meshnet IP first (its CA survives LAN-IP changes), never by host name; LAN IP only as fallback.
  const pairHost = directMeshnetIp || lanUsableIp || null;
  const pairFp = directMeshnetIp ? primaryFpQuery : lanFpQuery;
  const pairUrl = pairHost ? `https://${pairHost}:${port}/pair?code=${code}${pairFp}` : null;
  const pairIpUrl = pairHost ? `https://${pairHost}:${port}/pair?code=${code}${pairFp}` : null;
  const lanPairUrl = lanUsableIp ? `https://${lanUsableIp}:${port}/pair?code=${code}${lanFpQuery}` : null;
  const caHttpUrl = directMeshnetIp ? `http://${directMeshnetIp}:${port}/ca.crt` : null;
  const ownerAction =
    scope.role === "owner" && (lanOff || lanStarting || caMismatch || meshnetUncovered || lanNotListening || meshnetNotListening || (!lanCert.covered && (Boolean(lanIp) || !directMeshnetIp)))
      ? resolveLanCertAction({ covered: lanCert.covered, meshnetIp: directMeshnetIp, meshnetUncovered, lanNotListening, meshnetNotListening, caMismatch, caDiskUnreadable, lanOff, starting: lanStarting, lanIp, tlsRefused })
      : null;
  const ownerStep = ownerAction
    ? buildLanCertNextStep({ action: ownerAction, hasMeshnet: Boolean(directMeshnetIp), hasLan: Boolean(lanUsableIp), hasRelay: Boolean(relayOffer), tlsRefused, caMismatch: caChanged })
    : null;
  sendJson(res, 200, {
    code,
    relay: relayOffer ? { ...relayOffer, qrSvg: await qrSvg(relayOffer.link) } : null,
    pairUrl,
    pairIpUrl,
    lanIp,
    lanCertCovered: lanCoveredAndListening,
    lanCertReason: effectiveLanReason,
    lanCertOldIp: lanCert.oldIp,
    ...(ownerAction ? { lanCertAction: ownerAction } : {}),
    ...(ownerStep ? { lanCertNextStep: ownerStep } : {}),
    ...(tlsRefused && (ownerAction === "ca-key-problem" || ownerAction === "unverified") ? { lanCertDirectRefused: true } : {}),
    ...(caChanged && ownerAction === "restart-listener" ? { lanCertCaMismatch: true } : {}),
    lanHttpsUrl: lanUsableIp ? `https://${lanUsableIp}:${port}` : null,
    lanCaUrl: lanUsableIp ? `http://${lanUsableIp}:${port}/ca.crt` : null,
    lanDesktopInstallerUrl: installerHttpsUrl(lanUsableIp, port),
    lanAndroidApkUrl: apkHttpUrl(lanUsableIp, port),
    lanPairUrl,
    lanQrSvg: lanPairUrl ? await qrSvg(lanPairUrl) : null,
    caHttpUrl,
    desktopSetupHttpUrl: installerHttpsUrl(directMeshnetIp, port),
    androidApkHttpUrl: apkHttpUrl(directMeshnetIp, port),
    androidApkAvailable: isAndroidApkBuilt(),
    caFingerprint: primaryFp,
    ...(exposeLanCaFp ? { lanCaFingerprint: boundLan.caFingerprint, lanCaMode: "lan" } : {}),
    ...artifactShaFields(await downloadArtifactSha256sAsync()),
    meshnetHost: directMeshnetHost,
    meshnetIp: directMeshnetIp,
    expiresAt,
    // E4b: a device-minted code needs the minting device's Approve tap after redeem (the sheet polls /pair/pending).
    requiresApproval: Boolean(minter),
    mintedByDeviceId: minter?.id ?? null,
    role: scope.role,
    allowedTeams: scope.allowedTeams,
    qrSvg: pairUrl ? await qrSvg(pairUrl) : null,
    qrSvgIp: pairIpUrl ? await qrSvg(pairIpUrl) : null,
  });
}

/** E6a: the redeem answer is JSON for `?format=json` or an `Accept: application/json` client (the in-game tester build). */
const wantsJsonRedeem = (req, q) => q.get("format") === "json" || String(req.headers?.accept ?? "").includes("application/json");

export async function handlePairRedeem(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  const json = wantsJsonRedeem(req, q);
  // X1 E4b L1: a device that is already paired keeps its live cookie. A device-minted link opened on the owner's phone
  // must not downgrade that phone to a pending token (and then make it a child of whoever minted). Spend nothing.
  // E6a: only an owner device short-circuits here. A bug-tester device redeems normally (a new record + token, e.g. the
  // owner re-scoping or upgrading it); it never passes as "already paired" owner.
  if (parseCookies(req.headers.cookie)[DEVICE_COOKIE] && isOwnerDevice(authenticate(req))) {
    if (json) return sendJson(res, 409, { ok: false, state: "already-paired", error: "this device is already paired with this PC; the code was left untouched" });
    const app = appOrigin(req);
    const href = app ? `/__vibesquad/enter?${new URLSearchParams({ vs_app: app }).toString()}` : "/__vibesquad/enter";
    return sendHtml(res, 200, "Already paired", "This device is already paired with this PC, so the pairing code was left untouched for the device it was meant for.", { href, label: "Open VibeSquad" });
  }
  const ip = String(req.socket?.remoteAddress ?? "unknown").replace(/^::ffff:/, "");
  const lockedMs = pairLockRemainingMs(ip);
  if (lockedMs > 0 || pairRateLimited(ip)) {
    const retrySecs = Math.max(60, Math.ceil(lockedMs / 1000));
    res.setHeader("retry-after", String(retrySecs));
    if (json) return sendJson(res, 429, { ok: false, state: "rate-limited", error: lockedMs > 0 ? "too many failed pairing attempts" : "too many pairing attempts", retryAfterSecs: retrySecs });
    res.statusCode = 429;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    return res.end(lockedMs > 0 ? `Too many failed pairing attempts. Try again in ${Math.ceil(retrySecs / 60)} min.` : "Too many pairing attempts. Try again in a minute.");
  }
  const rawCode = (q.get("code") ?? "").trim();
  if (!rawCode) {
    if (json) return sendJson(res, 400, { ok: false, state: "invalid", error: "no pairing code" });
    return sendHtml(res, 400, "No pairing code", "Scan the QR code on your PC (it opens an https:// link with the code).");
  }
  const name = (q.get("name") || deviceNameFromUa(String(req.headers["user-agent"] ?? ""))).slice(0, 40);
  const r = await redeemPairCode({ rawCode, ip, name });
  if (r.state === "invalid") {
    if (json) return sendJson(res, 401, { ok: false, state: "invalid", error: "pairing code invalid, already used, or expired" });
    return sendHtml(res, 401, "Pairing failed", "This pairing code is invalid, already used, or expired. Generate a new QR code on your PC.", null, apkRecoveryHtml(req));
  }
  if (r.state === "busy") {
    // devices.json locked or unreadable: the code is spent, nothing was written, and no cookie goes out.
    if (json) return sendJson(res, 503, { ok: false, state: "busy", error: "the PC could not record this device; generate a new code", retryable: false });
    return sendHtml(res, 503, "Pairing failed", "The PC could not record this device (its device list is locked or unreadable). Generate a new code and try again.");
  }
  const app = appOrigin(req);
  const enterHref = app ? `/__vibesquad/enter?${new URLSearchParams({ vs_app: app }).toString()}` : "/__vibesquad/enter";
  const token = r.token;
  res.setHeader("set-cookie", `${DEVICE_COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=31536000`);
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  if (json) {
    // E6a: non-browser clients keep the token themselves and send it as x-vs-device-token / Bearer. A pending token opens
    // nothing until the minter approves; GET /pair/status with the header tells the client when it did.
    return sendJson(res, 200, { ok: true, state: r.state, token, role: r.role, allowedTeams: r.allowedTeams, hostId: getHostId() });
  }
  if (r.state === "pending") {
    // E4b two-step confirm: the cookie's token is not in devices.json yet, so it opens nothing. This page polls the public
    // /pair/status (same-site fetch, so the Strict cookie is sent) and hops to /enter only once the minting device approved.
    return sendHtml(res, 200, "Waiting for approval", `Approve this device on the phone that showed the code (<b>${escapeHtml(r.mintedByName)}</b>) within ${Math.round(PENDING_TTL_MS / 1000)} s.`, null, waitingScript(enterHref) + apkRecoveryHtml(req));
  }
  res.statusCode = 302;
  // Not a direct redirect: the scan is a cross-site navigation, and a redirect chain started cross-site keeps Strict cookies
  // from being sent. Land on the same-site /__vibesquad/enter page (a 200, which ends the chain); its client-side hop to "/"
  // is same-site and carries vs_device. The APK saves its session before leaving (RemotePairScreen), not on a return trip.
  res.setHeader("location", enterHref);
  res.end();
}

const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Inline poller for the waiting page: every 2 s ask /pair/status; "approved" hops to `href`, anything else stops. */
function waitingScript(href) {
  const target = JSON.stringify(href).replace(/</g, "\\u003c");
  return `<p id="vs-wait-state">Waiting…</p><script>(function(){var el=document.getElementById("vs-wait-state");var t=setInterval(function(){fetch("/pair/status",{credentials:"same-origin",cache:"no-store"}).then(function(r){return r.json()}).then(function(j){if(j.state==="approved"){clearInterval(t);el.textContent="Approved. Opening…";location.replace(${target});}else if(j.state!=="pending"){clearInterval(t);el.textContent=j.state==="denied"?"Denied on the phone. Ask for a new code.":"The approval window closed. Ask for a new code.";}}).catch(function(){});},2000);})()</script>`;
}

/**
 * Spends `rawCode` and either records the device (PC/CLI-minted: state "paired", devices.json written) or parks it as a
 * pending ticket (device-minted: state "pending", nothing written until the minter approves). Shared by the HTTP /pair
 * route and, later, the E5 relay redeem. `token` is the value the new device must present as vs_device.
 * States: paired | pending | invalid (bad/used/expired code; a failure is recorded for `ip`) | busy (lock/unreadable).
 * Async (idea-227): the code is spent synchronously, before the only await (the devices.json lock wait), so two redeems
 * of one code can never both pass; only the write waits, without blocking the event loop.
 */
export async function redeemPairCode({ rawCode, ip = "unknown", name = "Device" }) {
  const code = /^\d{3}[-\s]?\d{3}$/.test(rawCode) ? rawCode.replace(/[-\s]/g, "") : rawCode;
  const entry = codes.get(code) ?? codes.get(rawCode);
  codes.delete(code); // one-shot, even when expired
  codes.delete(rawCode);
  if (!entry || entry.expiresAt <= Date.now()) {
    recordPairFailure(ip);
    return { state: "invalid" };
  }
  pairFailuresByIp.delete(ip);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = sha256Hex(token);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const id = randomUUID();
  // E6a: a code minted before scopes existed (or by an old caller) is an owner code.
  const { role, allowedTeams } = normalizePairScope({ role: entry.role, allowedTeams: entry.allowedTeams });
  if (entry.mintedBy) {
    // The minter must still be paired right now; a revoked minter's codes are dead (fail closed on an unreadable list).
    const list = loadDevices();
    const minter = list?.find((d) => d.id === entry.mintedBy);
    // E6a: only an owner device's code can still be redeemed (a minter re-scoped to tester since then mints nothing).
    if (!minter || !isOwnerDevice(minter)) return { state: "invalid" };
    sweepPending(nowMs);
    pendingDevices.set(id, { id, tokenHash, name, ip, mintedBy: minter.id, role, allowedTeams, createdAt: now, expiresAt: nowMs + PENDING_TTL_MS });
    return { state: "pending", token, pendingId: id, mintedByDeviceId: minter.id, mintedByName: minter.name, role, allowedTeams };
  }
  try {
    await mutateDevicesAsync((list) => list.push({ id, name, createdAt: now, lastSeenAt: now, tokenHash, mintedByDeviceId: null, role, allowedTeams }), { timeoutMs: REQUEST_LOCK_MS });
  } catch {
    return { state: "busy" };
  }
  return { state: "paired", token, deviceId: id, role, allowedTeams };
}

/**
 * GET /pair/status: public (both listeners), cookie-scoped. Tells the waiting page whether its vs_device token is still
 * pending, now approved (in devices.json), or gone (denied / expired / minter revoked). Reveals nothing else.
 */
const deniedTokenHashes = new Set(); // token hashes the minter denied, so the waiting page can say so (bounded; cleared past 64)
// idea-227: tickets whose approval is writing to devices.json right now. The approve waits on the async lock, so without
// this a second approve (or a deny) of the same ticket could run in that gap and push the device twice. While a ticket is
// here every other decision on it gets the same 404 a decided ticket gets; a failed write (503) frees it for the retry.
const approvingIds = new Set();
export function handlePairStatus(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  // E6a: the device token header (x-vs-device-token / Bearer) works too, so a non-browser client can poll its approval.
  const { token } = extractDeviceToken(req);
  if (!token) return sendJson(res, 200, { state: "gone" });
  const p = pendingForToken(token);
  if (p) return sendJson(res, 200, { state: "pending", role: deviceRoleOf(p), allowedTeams: deviceAllowedTeamsOf(p) });
  const dev = authenticate(req);
  if (dev) return sendJson(res, 200, { state: "approved", role: deviceRoleOf(dev), allowedTeams: deviceAllowedTeamsOf(dev) });
  return sendJson(res, 200, { state: deniedTokenHashes.has(sha256Hex(token)) ? "denied" : "gone" });
}

/** GET /__vibesquad/pair/pending: tickets waiting on *this* paired device's Approve (the minter only). */
export function handlePairPending(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  const dev = hasAgentHeaders(req) ? null : authenticate(req); // an agent (x-vs-agent-id) is never the owner (ownerProof)
  if (!isOwnerDevice(dev)) return sendJson(res, 403, { error: "only a paired owner device sees the approvals it minted" }); // E6a: never a tester
  sendJson(res, 200, { pending: listPendingMintedBy(dev.id), ttlMs: PENDING_TTL_MS });
}

/**
 * POST /__vibesquad/pair/approve { pendingId, approve: true|false } (E4b MUST 2). Only the device that minted the code
 * may decide. Approve appends the device with mintedByDeviceId under the lock (re-checking the minter is still on disk);
 * deny discards the ticket. A ticket past its TTL is gone either way.
 */
export async function handlePairApprove(req, res, readBody) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  const dev = hasAgentHeaders(req) ? null : authenticate(req); // an agent (x-vs-agent-id) is never the owner (ownerProof)
  if (!isOwnerDevice(dev)) return sendJson(res, 403, { error: "only the paired owner device that minted the code can approve it" }); // E6a: never a tester
  let body;
  try {
    body = await readBody(req);
  } catch {
    return sendJson(res, 400, { error: "bad request body" });
  }
  const pendingId = typeof body?.pendingId === "string" ? body.pendingId : "";
  sweepPending();
  const p = approvingIds.has(pendingId) ? null : pendingDevices.get(pendingId);
  if (!p) return sendJson(res, 404, { error: "no such pending device (expired or already decided)" });
  if (p.mintedBy !== dev.id) return sendJson(res, 403, { error: "only the device that minted this code can decide it" });
  if (body?.approve !== true) {
    pendingDevices.delete(pendingId);
    if (deniedTokenHashes.size > 64) deniedTokenHashes.clear();
    deniedTokenHashes.add(p.tokenHash);
    await auditPairDecision({ approved: false, pending: p, minter: dev });
    return sendJson(res, 200, { ok: true, approved: false, pending: listPendingMintedBy(dev.id) });
  }
  // Gemini E4b L1: the ticket is removed only once the device is on disk (or the minter is gone), so a 200 ms lock
  // timeout (503, retryable) leaves the ticket for the phone's retry instead of turning it into a 404 / "gone".
  approvingIds.add(pendingId); // claimed synchronously, before the lock wait
  try {
    await mutateDevicesAsync(
      (list) => {
        // E6a: the minter must still be an owner device on disk (a record re-scoped to tester since then decides nothing).
        if (!list.some((d) => d.id === dev.id && isOwnerDevice(d))) throw new Error("minter is no longer paired");
        const scope = normalizePairScope({ role: p.role, allowedTeams: p.allowedTeams });
        list.push({ id: p.id, name: p.name, createdAt: p.createdAt, lastSeenAt: p.createdAt, tokenHash: p.tokenHash, mintedByDeviceId: dev.id, role: scope.role, allowedTeams: scope.allowedTeams });
      },
      { timeoutMs: REQUEST_LOCK_MS },
    );
  } catch (e) {
    if (/no longer paired/.test(String(e?.message))) {
      pendingDevices.delete(pendingId);
      return sendJson(res, 403, { error: "this device is no longer paired" });
    }
    return sendJson(res, 503, { error: "device list busy or unreadable; retry", retryable: true });
  } finally {
    approvingIds.delete(pendingId);
  }
  pendingDevices.delete(pendingId);
  await auditPairDecision({ approved: true, pending: p, minter: dev });
  sendJson(res, 200, { ok: true, approved: true, device: publicDevice({ ...p, mintedByDeviceId: dev.id }, dev.id), pending: listPendingMintedBy(dev.id) });
}

export const PAIR_AUDIT_TEAM = "vibesquad";
export const PAIR_AUDIT_LANE = "security";

/**
 * X1 E4b L3 / plan guard 2: every decision on a phone-minted device is written to the vs log (team log + the `security`
 * lane log under ~/.vibesquad/logs), where all paired devices see it. An approval is a `needs-you` entry (the owner should
 * know a new device exists); a denial is a `metric`. Names, IP and ids only: never a token, hash or code. Best effort:
 * the device is already recorded, so a log write failure must not fail the approval.
 */
function auditPairDecision({ approved, pending, minter }) {
  const text = approved
    ? `Security: new device "${pending.name}" (${pending.ip}) was approved by "${minter.name}". Not you? Revoke it: vs devices revoke ${pending.id.slice(0, 8)} (cascades over devices it pairs).`
    : `Security: pairing of "${pending.name}" (${pending.ip}) was denied by "${minter.name}".`;
  const refs = [`device:${pending.id}`, `mintedBy:${minter.id}`];
  return import("./brainstorm.mjs")
    .then(({ appendVsLogEntry }) => appendVsLogEntry({ teamId: PAIR_AUDIT_TEAM, laneId: PAIR_AUDIT_LANE, agent: "vibesquad-server", type: approved ? "needs-you" : "metric", text, refs }))
    .catch((e) => console.error(`[vibesquad] pair audit log failed: ${e?.message ?? e}`));
}

// ---- Loopback server proof (X1 E4a L3): the server proves it holds the local token before a CLI sends it ----

export const LOCAL_PROOF_PREFIX = "vs-local-proof";
const NONCE_RE = /^[0-9a-f]{32}$/;

/** HMAC-SHA256(localToken, prefix \0 nonce \0 port). Pure, shared with the CLI-side verifier in local-token.mjs. */
export function localProof(token, nonce, port) {
  return createHmac("sha256", token).update(`${LOCAL_PROOF_PREFIX}\0${nonce}\0${port}`).digest("hex");
}

/**
 * GET /__vibesquad/local-proof?c=<32 hex>: public on loopback. Binding the accepted socket's local port stops a rogue
 * listener on one port from relaying the challenge to a real server on another. HMAC is a PRF, so the oracle leaks nothing.
 */
export function handleLocalProof(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  if (!isLocalBrowserSafe(req)) return sendJson(res, 403, { error: "loopback only" });
  const c = String(new URL(req.url ?? "/", "http://x").searchParams.get("c") ?? "");
  if (!NONCE_RE.test(c)) return sendJson(res, 400, { error: "c must be 32 hex chars" });
  const port = Number(req.socket?.localPort ?? 0);
  sendJson(res, 200, { proof: localProof(getLocalToken(), c, port), port });
}

export function handleDevices(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  // X1 E4a M3: the inventory (ids, names, last-seen, LAN/Meshnet IPs) needs the local token or a paired cookie, here and
  // in the router (isGatedRead), so a token-less local process can't read it.
  const list = loadDevices();
  if (!list) return sendJson(res, 503, { error: "devices.json is unreadable on the PC" }); // fail closed first (X1 M2); says nothing else
  if (!ownerProof(req)) return sendJson(res, 403, { error: READ_ONLY_ERROR, readOnly: true }); // paired cookie or loopback token, never an agent
  const current = authenticate(req)?.id;
  const { port, meshnetIp, meshnetHost, lanIp } = netConfig();
  const tlsRefused = isTlsRefused();
  const lanOff = isLanDisabled();
  const lanStarting = isLanStarting();
  const lanListening = !lanIp || isIpListening(lanIp);
  const meshnetListening = !meshnetIp || isIpListening(meshnetIp);
  const caState = checkServedCa();
  const caChanged = !tlsRefused && !lanOff && !lanStarting && caState.status === "mismatch";
  const caDiskUnreadable = !tlsRefused && !lanOff && !lanStarting && Boolean(caState?.diskUnreadable);
  const caMismatch = !tlsRefused && !lanOff && !lanStarting && (caState.status === "mismatch" || caState.status === "unknown");
  const boundLan = lanIp ? getBoundListenerInfo(lanIp) : null;
  const boundLanIsDual = Boolean(boundLan && boundLan.mode === "lan" && boundLan.certPem && boundLan.caFingerprint?.full);
  const lanCert = tlsRefused
    ? { covered: false, reason: TLS_UNAVAILABLE_REASON, oldIp: null }
    : lanOff
      ? { covered: false, reason: LAN_DISABLED_REASON, oldIp: null }
      : lanStarting
        ? { covered: false, reason: STARTING_REASON, oldIp: null }
        : caMismatch
          ? { covered: false, reason: caState.reason, oldIp: null }
          : boundLanIsDual
            ? lanCertCoverage(lanIp, meshnetIp, { certPem: boundLan.certPem })
            : lanCertCoverage(lanIp, meshnetIp);
  const meshnetCert = tlsRefused || lanOff || lanStarting
    ? { covered: false, reason: lanOff ? LAN_DISABLED_REASON : lanStarting ? STARTING_REASON : TLS_UNAVAILABLE_REASON, oldIp: null }
    : caMismatch
      ? { covered: false, reason: caState.reason, oldIp: null }
      : meshnetCertCoverage(meshnetIp);
  const meshnetUncovered = Boolean(meshnetIp) && !tlsRefused && !lanOff && !lanStarting && !caMismatch && !meshnetCert.covered;
  const lanNotListening = Boolean(lanIp) && !tlsRefused && !lanOff && !lanStarting && !caMismatch && lanCert.covered && !lanListening;
  const meshnetNotListening = Boolean(meshnetIp) && !tlsRefused && !lanOff && !lanStarting && !caMismatch && meshnetCert.covered && !meshnetListening;
  const directMeshnetIp = tlsRefused || lanOff || lanStarting || caMismatch || !meshnetCert.covered || !meshnetListening ? null : meshnetIp;
  const directMeshnetHost = tlsRefused || lanOff || lanStarting || caMismatch || !meshnetCert.covered || !meshnetListening ? "" : meshnetHost;
  const lanCoveredAndListening = !tlsRefused && !lanOff && !lanStarting && !caMismatch && lanCert.covered && lanListening;
  const lanUsableIp = lanCoveredAndListening && lanIp ? lanIp : null;
  const lanUsesDualCa = Boolean(lanUsableIp && boundLanIsDual);
  const effectiveLanReason = caMismatch ? caState.reason : lanStarting ? STARTING_REASON : lanNotListening ? NOT_LISTENING_REASON : lanCert.reason;
  const ownerAction =
    lanOff || lanStarting || caMismatch || meshnetUncovered || lanNotListening || meshnetNotListening || (!lanCert.covered && (Boolean(lanIp) || !directMeshnetIp))
      ? resolveLanCertAction({ covered: lanCert.covered, meshnetIp: directMeshnetIp, meshnetUncovered, lanNotListening, meshnetNotListening, caMismatch, caDiskUnreadable, lanOff, starting: lanStarting, lanIp, tlsRefused })
      : null;
  const ownerStep = ownerAction ? buildLanCertNextStep({ action: ownerAction, hasMeshnet: Boolean(directMeshnetIp), hasLan: Boolean(lanUsableIp), hasRelay: false, tlsRefused, caMismatch: caChanged }) : null;
  sendJson(res, 200, {
    devices: list.map((d) => publicDevice(d, current)),
    caFingerprint: safeCaFingerprint(),
    ...(lanUsesDualCa && !isRelayRequest(req) ? { lanCaFingerprint: boundLan.caFingerprint, lanCaMode: "lan" } : {}),
    meshnetHost: directMeshnetHost,
    meshnetIp: directMeshnetIp,
    lanIp,
    lanCertCovered: lanCoveredAndListening,
    lanCertReason: effectiveLanReason,
    lanCertOldIp: lanCert.oldIp,
    ...(ownerAction ? { lanCertAction: ownerAction } : {}),
    ...(ownerStep ? { lanCertNextStep: ownerStep } : {}),
    ...(tlsRefused && (ownerAction === "ca-key-problem" || ownerAction === "unverified") ? { lanCertDirectRefused: true } : {}),
    ...(caChanged && ownerAction === "restart-listener" ? { lanCertCaMismatch: true } : {}),
    port,
    caHttpUrl: directMeshnetIp ? `http://${directMeshnetIp}:${port}/ca.crt` : null,
    desktopSetupHttpUrl: installerHttpsUrl(directMeshnetIp, port),
    androidApkHttpUrl: apkHttpUrl(directMeshnetIp, port),
    lanHttpsUrl: lanUsableIp ? `https://${lanUsableIp}:${port}` : null,
    lanCaUrl: lanUsableIp ? `http://${lanUsableIp}:${port}/ca.crt` : null,
    lanDesktopInstallerUrl: installerHttpsUrl(lanUsableIp, port),
    lanAndroidApkUrl: apkHttpUrl(lanUsableIp, port),
    androidApkAvailable: isAndroidApkBuilt(),
    ...artifactShaFields(downloadArtifactSha256s()), // sync: cached/sidecar hash now, else null + a background hash
  });
}

export async function handleRevoke(req, res, readBody) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  if (!ownerProof(req)) return sendJson(res, 403, { error: READ_ONLY_ERROR, readOnly: true }); // paired cookie or loopback token, never an agent
  let id;
  try {
    ({ id } = await readBody(req));
  } catch {
    return sendJson(res, 400, { error: "bad request body" });
  }
  if (typeof id !== "string") return sendJson(res, 400, { error: "id required" });
  let removed;
  try {
    removed = await revokeDeviceAsync(id, { timeoutMs: REQUEST_LOCK_MS });
  } catch (e) {
    // X1 E4a R2 L3: a lock timeout or unreadable file is a retryable 503, never the lock path or holder pid. idea-232:
    // the detail goes to the server log only.
    console.warn(`[vibesquad] device revoke failed: ${e?.message ?? e}`);
    return sendJson(res, 503, { error: "device list busy or unreadable; retry", retryable: true });
  }
  if (!removed.length) return sendJson(res, 404, { error: "no such device" });
  const current = authenticate(req)?.id;
  sendJson(res, 200, { ok: true, removed, devices: (loadDevices() ?? []).map((d) => publicDevice(d, current)) });
}
