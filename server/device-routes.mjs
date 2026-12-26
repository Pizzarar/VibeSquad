// Phone pane routes (@and P3, docs/PLAN_ANDROID_PHONE_PANE_1219.md, threat model docs/lanes/android-app/PHONE_THREAT_MODEL.md).
// Implemented live Android device streaming with touch and keyboard control — Thanks to scrcpy by Genymobile (Romain Vimont).
//
//   GET  /__vibesquad/device/list              -> {devices:[{id, kind, state}], fake}
//   GET  /__vibesquad/device/practice          -> practice phone status (never starts or boots a device host)
//   POST /__vibesquad/device/practice/start    -> 202 promptly; boots the configured AVD (VS_DEVICE_PRACTICE_AVD; local defaults to vs_pixel_x86_64; ssh unset = not configured)
//   POST /__vibesquad/device/practice/cancel   -> 202 promptly; aborts an in-flight practice phone start and cleans up
//   POST /__vibesquad/device/practice/stop     -> stops only the practice phone this server process started (ends stream first, refuses while a deploy is busy)
//   POST /__vibesquad/device/<id>/session      -> {token, protocol, expiresInMs}: single use, 30 s, bound to <id> and to the caller
//   WS   /__vibesquad/device/<id>/stream       Sec-WebSocket-Protocol: "vs-device.v1, vs-token.<token>" (never in the URL;
//                                              any query string is refused). The server selects "vs-device.v1".
//   POST /__vibesquad/device/<id>/reset        retry a `stuck` stream teardown (host.retryLeaseStop): 200 {state:"closed"},
//                                              503 TEARDOWN_FAILED (still stuck), 409 LEASE_NOT_STUCK {state}; while the
//                                              lease is `stopping` it joins that in-flight pass (idea-2868 L2, RP3).
//   POST /__vibesquad/device/<id>/deploy       {ref, target?} -> 202 {job}: start a branch -> debug preview APK -> install ->
//                                              launch job promptly (never holds the request open for the build).
//                                              Errors: 400 BAD_BODY|BAD_REF|BAD_TARGET, 404 UNKNOWN_DEVICE,
//                                              409 DEPLOY_BUSY {job}, 413 BODY_TOO_LARGE, 503 HOST_ERROR|MISSING_TOOLCHAIN.
//   GET  /__vibesquad/device/<id>/deploy       -> 200 {job: DeployJob | null} (latest deploy for <id>; optional ?jobId=<id>
//                                              returns 404 NOT_FOUND when absent).
//   GET  /__vibesquad/device/<id>/deploy/<jid> -> 200 {job: DeployJob} (or 404 NOT_FOUND).
//   POST /__vibesquad/device/<id>/deploy/cancel {jobId} -> 200 {job} (cancels active deploy matching jobId, kills build process group, cleans scratch;
//                                              400 BAD_JOB_ID if jobId missing/invalid, 409 JOB_MISMATCH {job} if another job is live,
//                                              409 DEPLOY_BUSY {job, otherServer} if owned by another server, 409 NO_ACTIVE_DEPLOY {job} when idle).
//   DeployJob: {jobId, deviceId, project, ref, slug, sha, target, phase, reusedApk, startedAt, updatedAt, finishedAt, code, error}
//   Phases: queued | preparing | building | installing | launching | done | failed | cancelled.
//
// Stream ownership (docs/PLAN_PHONE_STREAM_LEASE_1224.md): the DeviceHost's per-device StreamLease owns the scrcpy child and
// the adb forwards. A teardown that cannot be confirmed leaves THAT lease `stuck`: only that device answers 503
// TEARDOWN_FAILED on /session and /stream, its session is dropped (so it leaves `maxStreams` and other devices stream), and
// POST /reset (or shutdown) retries it. There is no global poison and no background retry timer here.
//
// Every request passes deviceGate(): no relayed request, no agent headers, a Host this server answers to, an Origin equal to
// this listener's own origin (or the Tauri shell's), and the OWNER (loopback local token, or an owner-role paired device;
// bug-tester / owner-playtest devices are refused). Plain HTTP on the LAN never reaches here with an upgrade (serve.mjs only
// wires the upgrade on the loopback server and the meshnet HTTPS server), and the E5 relay denylists the whole prefix.
//
// Wire protocol v1 (for the P4 pane):
//   server -> client binary: [u8 kind=1 (video)][u8 flags: 0x01 = keyframe][u64 BE pts in µs][Annex-B H.264 access unit]
//            Keyframes always carry SPS/PPS in front, so any keyframe is a valid decoder entry point.
//   server -> client JSON:  {t:"hello", v:1, deviceId, viewer, maxTextBytes, inputRate}
//                           {t:"config", codec:"avc1.PPCCLL", width, height, name}     (configure the decoder; wait for a keyframe)
//                           {t:"role", role:"controller"|"viewer"}
//                           {t:"controller", held:boolean, you:boolean}                (broadcast when control changes hands)
//                           {t:"error", code, message}                                 (the socket stays open)
//                           {t:"ended", reason}                                        (the stream is over; the server closes)
//                           {t:"pong", id}
//   client -> server JSON (text frames, <= 8 KB): {t:"ping", id} | {t:"claim"} | {t:"release"} | input (controller only):
//     {t:"touch", a:"down"|"move"|"up"|"cancel", p:0-9, x, y, pressure?}  {t:"tap", x, y}  {t:"swipe", x1, y1, x2, y2, ms?}
//     {t:"scroll", x, y, dx, dy}  {t:"key", key:"home"|"back"|... | code:<0-316>, a?:"press"|"down"|"up", meta?}
//     {t:"text", s}  {t:"rotate"}            x/y are normalized [0,1] over the current video frame.
import { randomBytes } from "node:crypto";
import {
  authenticate as realAuthenticate,
  hasAgentHeaders as realHasAgentHeaders,
  isAllowedHostHeader as realIsAllowedHostHeader,
  isLocalOwner as realIsLocalOwner,
  isOwnerDevice as realIsOwnerDevice,
  originRefusal as realOriginRefusal,
  ownOrigin as realOwnOrigin,
} from "./auth.mjs";
import { isRelayRequest as realIsRelayRequest } from "./relay-tunnel.mjs";
import { AVD_RE, DEFAULT_LOCAL_PRACTICE_AVD, createDeviceHost } from "./device-host.mjs";
import { createFakeDeviceHost } from "./device-fake.mjs";
import { DeployError, JOB_ID_RE, createDeviceDeployManager } from "./device-deploy.mjs";
import { DeviceStream, KEY_ACTION, MAX_TEXT_BYTES, MOTION, encodeKey, encodeResetVideo, encodeTouch, inputCost, retargetTouch, translateInput } from "./device-stream.mjs";
import { acceptUpgrade, handshakeKey, rejectUpgrade } from "./device-ws.mjs";

export const DEVICE_PREFIX = "/__vibesquad/device/";
export const WS_PROTOCOL = "vs-device.v1";
export const TOKEN_PROTOCOL_PREFIX = "vs-token.";
export const VIDEO_KIND = 1;
export const FLAG_KEYFRAME = 0x01;
const ID_RE = /^dev_[A-Za-z0-9_-]{4,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const MAX_DEPLOY_BODY_BYTES = 4096;
const DEFAULT_BODY_TIMEOUT_MS = 10_000;
const PRACTICE_SHUTDOWN_STOP_TIMEOUT_MS = 4_000;
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,48}$/;
const TAURI_ORIGINS = new Set(["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]);
const INPUT_TYPES = new Set(["touch", "tap", "swipe", "scroll", "key", "text", "rotate"]);

function sanitizeErrorCode(code, fallback) {
  return typeof code === "string" && SAFE_ERROR_CODE_RE.test(code) ? code : fallback;
}

function plainPracticeError(code, action, { hasOwned = false, unregistered = false } = {}) {
  if (unregistered) {
    return "The practice phone couldn't be confirmed closed. Close it on that PC if it opened, then press Stop again.";
  }
  switch (code) {
    case "SDK_NOT_INSTALLED":
      return "The Android tools aren't installed on the device computer yet.";
    case "NO_FREE_PORT":
      return "No free port is available on the device computer to start the practice phone.";
    case "BOOT_TIMEOUT":
      return hasOwned
        ? "The practice phone took too long to start and couldn't be stopped yet. Press Stop to try again."
        : "The practice phone took too long to start. Press Start practice phone to try again.";
    case "EMULATOR_EXITED":
      return hasOwned
        ? "The practice phone closed unexpectedly and couldn't be confirmed stopped yet. Press Stop to try again."
        : "The practice phone closed before it finished starting. Press Start practice phone to try again.";
    case "BAD_AVD":
      return "The practice phone setting on the server isn't valid.";
    case "HOST_POISONED":
      return "The device connection needs recovery before starting the practice phone.";
    case "HOST_SHUTTING_DOWN":
      return "The server is shutting down, so the practice phone can't start right now.";
    case "TEARDOWN_FAILED":
      return "The phone stream didn't finish closing, so the practice phone was left running. Reset the stream or press Stop to try again.";
    case "EMU_STOP_FAILED":
      return "The practice phone couldn't be confirmed stopped yet. Press Stop to try again.";
    case "DEPLOY_BUSY":
      return "A branch build is running on this practice phone. Wait for it to finish or cancel it before stopping.";
    case "PEER_BUSY":
      return "Another VibeSquad server is using this practice phone right now. Wait for it to finish, then press Stop again.";
    case "NOT_OURS":
      return "This server didn't start that phone, so it won't stop it.";
    case "NOT_EMULATOR":
      return "Only a practice phone started by this server can be stopped here.";
    default:
      if (hasOwned) return "The practice phone didn't finish starting and couldn't be stopped yet. Press Stop to try again.";
      return action === "stop"
        ? "The practice phone couldn't be confirmed stopped yet. Press Stop to try again."
        : "The practice phone couldn't be started. Press Start practice phone to try again.";
  }
}

export const defaultAuth = Object.freeze({
  isRelayRequest: realIsRelayRequest,
  hasAgentHeaders: realHasAgentHeaders,
  isAllowedHostHeader: realIsAllowedHostHeader,
  ownOrigin: realOwnOrigin,
  isLocalOwner: realIsLocalOwner,
  authenticate: realAuthenticate,
  isOwnerDevice: realIsOwnerDevice,
  originRefusal: realOriginRefusal,
});

const header = (req, name) => {
  const v = req.headers?.[name];
  return v === undefined ? undefined : String(Array.isArray(v) ? v.join(", ") : v).trim();
};

/**
 * The single gate for every device route. Returns {principal} for the owner, else {status, error}. Order matters: the
 * cheap structural refusals come before any credential lookup, and the local owner is checked before the device cookie
 * (a proven PC owner never touches devices.json, same as auth.mjs ownerProof).
 */
/** Any agent header at all, including a token-only x-vs-agent-token (auth.mjs hasAgentHeaders only looks at a nonempty id). */
const anyAgentHeader = (req) => Object.keys(req.headers ?? {}).some((k) => k.toLowerCase().startsWith("x-vs-agent-"));

export function deviceGate(req, a = defaultAuth) {
  if (a.isRelayRequest(req)) return { status: 403, error: "device control is not available over the relay" };
  if (anyAgentHeader(req) || a.hasAgentHeaders(req)) return { status: 403, error: "agents cannot use device control" };
  if (!a.isAllowedHostHeader(header(req, "host"))) return { status: 403, error: "unknown Host" };
  const origin = header(req, "origin");
  if (origin !== undefined && origin.toLowerCase() !== a.ownOrigin(req) && !TAURI_ORIGINS.has(origin)) return { status: 403, error: "cross-site request refused" };
  const site = header(req, "sec-fetch-site");
  if (site !== undefined && site !== "same-origin" && site !== "none") return { status: 403, error: "cross-site request refused" };
  if (a.isLocalOwner(req)) return { principal: "local" };
  const dev = a.authenticate(req);
  if (!dev) return a.originRefusal(req) ? { status: 403, error: "cross-site request refused" } : { status: 401, error: "not signed in: pair this device or open VibeSquad on the PC" };
  if (!a.isOwnerDevice(dev)) return { status: 403, error: "device control is owner only" };
  return { principal: `dev:${dev.id}` };
}

function sendJson(res, status, body, { closeSocket = false, req = null } = {}) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  if (closeSocket) res.setHeader("connection", "close");
  res.end(JSON.stringify(body), () => {
    if (!closeSocket) return;
    const sock = req?.socket ?? res.socket;
    if (!sock || sock.destroyed) return;
    try { sock.end(); } catch {}
    const t = setTimeout(() => { try { if (!sock.destroyed) sock.destroy(); } catch {} }, 200);
    t.unref?.();
  });
}

function readJsonBody(req, { maxBytes = MAX_DEPLOY_BODY_BYTES, timeoutMs = DEFAULT_BODY_TIMEOUT_MS } = {}) {
  return new Promise((resolveBody, rejectBody) => {
    const cl = Number(req.headers?.["content-length"]);
    if (Number.isFinite(cl) && cl > maxBytes) {
      req.pause?.();
      return rejectBody(new DeployError("BODY_TOO_LARGE", `request body exceeds ${maxBytes} bytes`, { status: 413 }));
    }
    const chunks = [];
    let bytes = 0;
    let done = false;
    const cleanup = () => {
      clearTimeout(timer);
      req.off?.("data", onData);
      req.off?.("end", onEnd);
      req.off?.("error", onError);
      req.off?.("aborted", onAborted);
      req.off?.("close", onClose);
    };
    const fail = (err) => {
      if (done) return;
      done = true;
      cleanup();
      req.pause?.();
      rejectBody(err);
    };
    const onData = (c) => {
      if (done) return;
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      bytes += b.length;
      if (bytes > maxBytes) {
        return fail(new DeployError("BODY_TOO_LARGE", `request body exceeds ${maxBytes} bytes`, { status: 413 }));
      }
      chunks.push(b);
    };
    const onError = (e) => fail(new DeployError("BAD_BODY", e?.message ?? "failed reading request body", { status: 400 }));
    const onAborted = () => fail(new DeployError("BAD_BODY", "request aborted", { status: 400 }));
    const onClose = () => { if (!done && !req.complete) fail(new DeployError("BAD_BODY", "request closed before body completed", { status: 400 })); };
    const onEnd = () => {
      if (done) return;
      done = true;
      cleanup();
      let parsed;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
      catch { return rejectBody(new DeployError("BAD_BODY", "request body must be valid JSON", { status: 400 })); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return rejectBody(new DeployError("BAD_BODY", "request body must be a JSON object", { status: 400 }));
      }
      resolveBody(parsed);
    };
    const timer = setTimeout(() => {
      fail(new DeployError("BODY_TIMEOUT", "request body timed out", { status: 408 }));
    }, timeoutMs);
    timer.unref?.();
    req.on("data", onData);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
    req.on("end", onEnd);
  });
}

/** Binary video frame for the pane: [kind][flags][u64 pts][Annex-B]. */
export function encodeVideoFrame({ key, pts, data }) {
  const h = Buffer.alloc(10);
  h[0] = VIDEO_KIND;
  h[1] = key ? FLAG_KEYFRAME : 0;
  h.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(pts ?? 0))), 2);
  return Buffer.concat([h, data]);
}

let fakeHost = null;
/** The VS_DEVICE_FAKE=1 singleton the default routes use (created on first use; tests drive its lease controls). */
export const fakeDeviceHost = () => (fakeHost ??= createFakeDeviceHost());
const defaultGetHost = (env = process.env) => (env.VS_DEVICE_FAKE === "1" ? fakeDeviceHost() : createDeviceHost());
const defaultStreamFactory = (host, id) => new DeviceStream(host, id, host.kind === "fake" ? { skipPush: true } : {});

/**
 * createDeviceRoutes(opts) -> { handleHttp(req, res), handleUpgrade(req, socket, head), upgradeListener, sessions, closeAll() }.
 * handleHttp returns false when the path is not ours, else a promise. handleUpgrade returns false when not ours (the caller
 * then destroys the socket); otherwise it answered (101 or an HTTP error).
 */
export function createDeviceRoutes({
  getHost = defaultGetHost, auth = defaultAuth, streamFactory = defaultStreamFactory, now = Date.now, env = process.env,
  tokenTtlMs = 30_000, maxPendingTokens = 32, maxViewers = 4, maxStreams = 1, inputRatePerSec = 300, inputBurst = 300,
  maxQueuedControl = 512, pingMs = 20_000, resetMinGapMs = 1000, bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS,
  deployManager = null, deployOpts = {},
  practiceAvd = undefined, practiceHostKind = undefined, practiceBootOpts = {},
  practiceShutdownStopTimeoutMs = null, shutdownTimeoutMs = DEVICE_SHUTDOWN_TIMEOUT_MS,
} = {}) {
  const tokens = new Map(); // token -> {deviceId, principal, expiresAt}
  const sessions = new Map(); // deviceId -> Session
  const deploy = deployManager ?? createDeviceDeployManager({ now, ...deployOpts });
  const practice = {
    state: "idle", // idle | starting | running | stopping | stop_failed | failed
    ownedId: null,
    ownedHost: null,
    ownedUnregistered: false,
    startedAt: null,
    bootPromise: null,
    bootAbort: null,
    bootCancelRequested: false,
    stopPromise: null,
    shutdownFailure: null,
    shutdownDeadline: null,
    error: null,
    errorCode: null,
    unconfirmed: false,
    seenMissing: false,
    lastEvent: null, // "stopped" | "exited" | null
    closing: false,
    shutdownSeq: 0,
  };
  const sweepTokens = () => { const t = now(); for (const [k, v] of tokens) if (v.expiresAt <= t) tokens.delete(k); };
  // Every host getHost() actually handed out: closeAll() shuts down only these, so a restart never stops an adb server
  // (or touches a device host) that the pane never used.
  const usedHosts = new Set();
  const host = () => { const h = getHost(); usedHosts.add(h); return h; };
  // Never calls getHost(): GET status lookups must not start or boot a device host.
  const peekHostFor = (id) => {
    for (const h of usedHosts) {
      if (typeof h?.deviceKey !== "function") continue;
      try {
        if (h.deviceKey(id)) return h;
      } catch { /* unknown on this host */ }
    }
    return null;
  };
  const inferHostKind = (override = null) => {
    if (override) return override;
    if (practice.ownedHost?.kind) return practice.ownedHost.kind;
    for (const h of usedHosts) if (h?.kind) return h.kind;
    if (practiceHostKind) return practiceHostKind;
    if (env?.VS_DEVICE_FAKE === "1") return "fake";
    const spec = String(env?.VS_DEVICE_HOST ?? "local").trim() || "local";
    return spec.startsWith("ssh:") ? "ssh" : "local";
  };
  const resolvePracticeConfig = (hostKindOverride = null) => {
    const kind = inferHostKind(hostKindOverride);
    const raw = practiceAvd !== undefined ? practiceAvd : env?.VS_DEVICE_PRACTICE_AVD;
    if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
      const trimmed = String(raw).trim();
      if (!AVD_RE.test(trimmed) || trimmed.startsWith("-") || trimmed.includes("..")) {
        return {
          configured: false,
          avd: null,
          notSetUpReason: "invalid_config",
          errorCode: "INVALID_CONFIG",
          message: "The practice phone setting on the server isn't valid.",
        };
      }
      return { configured: true, avd: trimmed, notSetUpReason: null, errorCode: null, message: null };
    }
    if (kind === "ssh") {
      return {
        configured: false,
        avd: null,
        notSetUpReason: "not_configured",
        errorCode: "NOT_CONFIGURED",
        message: "The practice phone isn't set up for this remote computer yet.",
      };
    }
    return { configured: true, avd: DEFAULT_LOCAL_PRACTICE_AVD, notSetUpReason: null, errorCode: null, message: null };
  };
  const practiceStatus = (hostKindOverride = null) => {
    const cfg = resolvePracticeConfig(hostKindOverride);
    const canStart = cfg.configured && !practice.closing && !practice.ownedId && (practice.state === "idle" || practice.state === "failed");
    const canCancel = !practice.closing && practice.state === "starting";
    const canStop = Boolean(practice.ownedId && practice.ownedHost && (practice.state === "running" || practice.state === "stop_failed"));
    const stopUnavailableReason = practice.state === "starting"
      ? "Stop isn't available while the practice phone is starting."
      : practice.state === "stopping"
        ? "Stopping the practice phone now."
        : null;
    const elapsedMs = practice.state === "starting" && practice.startedAt !== null
      ? Math.max(0, now() - practice.startedAt)
      : null;
    return {
      configured: cfg.configured,
      state: practice.state,
      deviceId: practice.ownedId,
      startedAt: practice.state === "starting" ? practice.startedAt : null,
      elapsedMs,
      canStart,
      canCancel,
      canStop,
      stopUnavailableReason,
      error: practice.error ?? (!cfg.configured ? cfg.message : null),
      errorCode: practice.errorCode ?? (!cfg.configured ? cfg.errorCode : null),
      unconfirmed: practice.unconfirmed,
      lastEvent: practice.lastEvent,
      notSetUpReason: cfg.configured ? null : cfg.notSetUpReason,
    };
  };
  const leaseStateOf = (id) => { try { return host().leaseState?.(id) ?? "none"; } catch { return "none"; } };
  const stuckError = (id) => `device ${id} cleanup is not confirmed (TEARDOWN_FAILED): its adb forward or scrcpy server may remain; POST ${DEVICE_PREFIX}${id}/reset retries`;

  async function listDevices(res) {
    let h, list;
    try { h = host(); list = await h.listDevices(); } catch (e) { return sendJson(res, 503, { error: "device host unavailable", code: e?.code ?? "HOST_ERROR" }); }
    for (const d of list) deploy.rememberDeviceKey?.(d.id, h);
    if (practice.state === "running" && practice.ownedHost === h && practice.ownedId) {
      if (list.some((d) => d.id === practice.ownedId)) {
        if (practice.seenMissing) {
          practice.seenMissing = false;
          if (practice.lastEvent === "exited") {
            practice.lastEvent = null;
            practice.error = null;
            practice.errorCode = null;
          }
        }
      } else {
        practice.seenMissing = true;
        practice.lastEvent = "exited";
        practice.errorCode = "EMULATOR_EXITED";
        practice.error = "The practice phone went offline. Press Stop to clear it before starting a new one.";
      }
    }
    sendJson(res, 200, { devices: list.map((d) => ({ id: d.id, kind: d.kind, state: d.state })), fake: h.kind === "fake" });
  }

  function runPracticeBoot(targetHost, avd) {
    const startSeq = practice.shutdownSeq;
    const abort = new AbortController();
    practice.bootAbort = abort;
    const recordLateStopFailure = (id, err, context, hasOwned = true, unregistered = false) => {
      const code = sanitizeErrorCode(err?.code, "EMU_STOP_FAILED");
      const msg = plainPracticeError(code, context, { hasOwned, unregistered });
      practice.ownedId = id;
      practice.ownedHost = targetHost;
      practice.ownedUnregistered = unregistered;
      practice.state = "stop_failed";
      practice.startedAt = null;
      practice.unconfirmed = true;
      practice.errorCode = code;
      practice.error = msg;
      practice.lastEvent = null;
      if (practice.closing) {
        practice.shutdownFailure = { id: id ?? "practice", error: Object.assign(new Error(msg), { code }) };
      }
    };
    const p = (async () => {
      try {
        const bootOpts = {
          ...practiceBootOpts,
          signal: abort.signal,
          getCleanupDeadlineMs: () => practice.shutdownDeadline,
        };
        if (Number.isFinite(practiceShutdownStopTimeoutMs) && practiceShutdownStopTimeoutMs > 0) {
          bootOpts.cleanupTimeoutMs = practiceShutdownStopTimeoutMs;
          bootOpts.cleanupExitBudgetMs = practiceShutdownStopTimeoutMs;
        }
        const res = await targetHost.bootEmulator(avd, bootOpts);
        const id = typeof res?.id === "string" && ID_RE.test(res.id) ? res.id : null;
        if (!id) throw new Error("boot returned no valid device id");
        if (practice.closing || practice.shutdownSeq !== startSeq || abort.signal.aborted) {
          if (typeof targetHost.stopEmulator !== "function") {
            recordLateStopFailure(id, { code: "UNSUPPORTED" }, "stop");
            return;
          }
          const dl = practice.shutdownDeadline;
          const rem = dl !== null ? Math.max(1, dl - Date.now()) : (practiceShutdownStopTimeoutMs ?? PRACTICE_SHUTDOWN_STOP_TIMEOUT_MS);
          try {
            await targetHost.stopEmulator(id, { timeoutMs: rem, exitBudgetMs: rem, ...(dl !== null ? { deadlineMs: dl } : {}) });
          } catch (stopErr) {
            recordLateStopFailure(id, stopErr, "stop");
            return;
          }
          practice.ownedId = null;
          practice.ownedHost = null;
          practice.ownedUnregistered = false;
          practice.state = "idle";
          practice.startedAt = null;
          practice.error = null;
          practice.errorCode = null;
          practice.unconfirmed = false;
          practice.lastEvent = "stopped";
          return;
        }
        practice.ownedId = id;
        practice.ownedHost = targetHost;
        practice.ownedUnregistered = false;
        deploy.rememberDeviceKey?.(id, targetHost);
        practice.state = "running";
        practice.startedAt = null;
        practice.error = null;
        practice.errorCode = null;
        practice.unconfirmed = false;
        practice.seenMissing = false;
        practice.lastEvent = null;
      } catch (e) {
        const leakedId = typeof e?.ownedEmulatorId === "string" && ID_RE.test(e.ownedEmulatorId) ? e.ownedEmulatorId : null;
        const unregistered = Boolean(e?.unregistered);
        const unconfirmed = Boolean(e?.unconfirmed || leakedId);
        const isShutdown = practice.closing || practice.shutdownSeq !== startSeq || abort.signal.aborted;
        const code = sanitizeErrorCode(e?.code, leakedId ? "EMU_STOP_FAILED" : "BOOT_FAILED");
        if (isShutdown && leakedId && (unregistered || unconfirmed)) {
          // Unregistered launch must never receive emu kill (or burn shutdown time waiting for settle).
          // Registered unconfirmed failure already attempted stop inside bootEmulator.
          recordLateStopFailure(leakedId, { code }, "start", true, unregistered);
          return;
        }
        if (isShutdown && leakedId) {
          if (typeof targetHost.stopEmulator !== "function") {
            recordLateStopFailure(leakedId, { code: "UNSUPPORTED" }, "start");
            return;
          }
          const dl = practice.shutdownDeadline;
          const rem = dl !== null ? Math.max(1, dl - Date.now()) : (practiceShutdownStopTimeoutMs ?? PRACTICE_SHUTDOWN_STOP_TIMEOUT_MS);
          try {
            await targetHost.stopEmulator(leakedId, { timeoutMs: rem, exitBudgetMs: rem, ...(dl !== null ? { deadlineMs: dl } : {}) });
          } catch (stopErr) {
            recordLateStopFailure(leakedId, stopErr, "start");
            return;
          }
          practice.ownedId = null;
          practice.ownedHost = null;
          practice.ownedUnregistered = false;
          practice.state = "idle";
          practice.startedAt = null;
          practice.error = null;
          practice.errorCode = null;
          practice.unconfirmed = false;
          practice.lastEvent = "stopped";
          return;
        }
        if (leakedId) {
          practice.ownedId = leakedId;
          practice.ownedHost = targetHost;
          practice.ownedUnregistered = unregistered;
          practice.state = "stop_failed";
          practice.startedAt = null;
          practice.unconfirmed = true;
          practice.errorCode = code;
          practice.error = plainPracticeError(code, "start", { hasOwned: true, unregistered });
        } else if (unconfirmed) {
          const msg = plainPracticeError("EMU_STOP_FAILED", "stop", { unregistered });
          practice.ownedId = null;
          practice.ownedHost = targetHost;
          practice.ownedUnregistered = unregistered;
          practice.state = "stop_failed";
          practice.startedAt = null;
          practice.unconfirmed = true;
          practice.errorCode = code;
          practice.error = msg;
          practice.lastEvent = null;
          if (practice.closing) {
            practice.shutdownFailure = { id: "practice", error: Object.assign(new Error(msg), { code }) };
          }
        } else if (isShutdown && (e?.code === "ABORTED" || practice.bootCancelRequested)) {
          practice.ownedId = null;
          practice.ownedHost = null;
          practice.ownedUnregistered = false;
          practice.state = "idle";
          practice.startedAt = null;
          practice.error = null;
          practice.errorCode = null;
          practice.unconfirmed = false;
          practice.lastEvent = "stopped";
        } else {
          practice.ownedId = null;
          practice.ownedHost = null;
          practice.ownedUnregistered = false;
          practice.state = "failed";
          practice.startedAt = null;
          practice.unconfirmed = false;
          practice.errorCode = code;
          practice.error = plainPracticeError(code, "start");
        }
      } finally {
        if (practice.bootPromise === p) practice.bootPromise = null;
        if (practice.bootAbort === abort) practice.bootAbort = null;
        practice.bootCancelRequested = false;
      }
    })();
    practice.bootPromise = p;
    return p;
  }

  async function startPractice(req, res) {
    let body;
    try {
      body = await readJsonBody(req, { maxBytes: MAX_DEPLOY_BODY_BYTES, timeoutMs: bodyTimeoutMs });
    } catch (e) {
      const closeSocket = e?.status === 413 || e?.status === 408;
      return sendJson(res, e?.status ?? 400, { error: String(e?.message ?? "invalid request body"), code: e?.code ?? "BAD_BODY" }, { closeSocket, req });
    }
    if (Object.keys(body).length > 0) {
      return sendJson(res, 400, { error: "Start does not accept device or emulator options.", code: "BAD_ARGS" });
    }
    if (practice.closing) {
      return sendJson(res, 503, { error: plainPracticeError("HOST_SHUTTING_DOWN", "start"), code: "HOST_SHUTTING_DOWN", ...practiceStatus() });
    }
    const earlyCfg = resolvePracticeConfig();
    if (!earlyCfg.configured) {
      return sendJson(res, 409, { error: earlyCfg.message, code: earlyCfg.errorCode, ...practiceStatus() });
    }
    if (practice.state === "starting") {
      return sendJson(res, 202, { ...practiceStatus(), joined: true });
    }
    if (practice.state === "running") {
      return sendJson(res, 409, { error: "The practice phone is already running.", code: "ALREADY_RUNNING", ...practiceStatus() });
    }
    if (practice.state === "stopping") {
      return sendJson(res, 409, { error: "The practice phone is stopping. Wait for it to finish first.", code: "STOPPING", ...practiceStatus() });
    }
    if (practice.state === "stop_failed" || practice.ownedId) {
      return sendJson(res, 409, { error: "The previous practice phone couldn't be confirmed stopped yet. Press Stop to try again.", code: "STOP_REQUIRED", ...practiceStatus() });
    }
    let h;
    try { h = host(); } catch (e) {
      const code = sanitizeErrorCode(e?.code, "HOST_ERROR");
      return sendJson(res, 503, { error: "Device host is unavailable.", code, ...practiceStatus() });
    }
    const cfg = resolvePracticeConfig(h.kind);
    if (!cfg.configured) {
      return sendJson(res, 409, { error: cfg.message, code: cfg.errorCode, ...practiceStatus(h.kind) });
    }
    if (typeof h.bootEmulator !== "function") {
      return sendJson(res, 503, { error: "This server cannot start a practice phone.", code: "UNSUPPORTED", ...practiceStatus(h.kind) });
    }
    practice.state = "starting";
    practice.bootCancelRequested = false;
    practice.ownedId = null;
    practice.ownedHost = h;
    practice.ownedUnregistered = false;
    practice.startedAt = now();
    practice.error = null;
    practice.errorCode = null;
    practice.unconfirmed = false;
    practice.seenMissing = false;
    practice.lastEvent = null;
    runPracticeBoot(h, cfg.avd);
    return sendJson(res, 202, { ...practiceStatus(h.kind), joined: false });
  }

  const waitBounded = (promise, ms) => new Promise((resolve) => {
    let settled = false;
    const t = setTimeout(() => { if (!settled) { settled = true; resolve({ timedOut: true }); } }, Math.max(1, ms));
    t.unref?.();
    Promise.resolve(promise).then(
      (value) => { if (!settled) { settled = true; clearTimeout(t); resolve({ timedOut: false, ok: true, value }); } },
      (error) => { if (!settled) { settled = true; clearTimeout(t); resolve({ timedOut: false, ok: false, error }); } },
    );
  });

  async function executePracticeStop({ onShutdown = false, deadlineMs = null } = {}) {
    if (practice.state === "stopping" && practice.stopPromise) return practice.stopPromise;
    if (practice.state === "stopping" && practice.bootCancelRequested) {
      return { status: 409, ok: false, code: "BOOT_IN_PROGRESS", error: "The practice phone start is being cancelled. Wait a moment for it to finish." };
    }
    if (practice.state === "starting") {
      return { status: 409, ok: false, code: "BOOT_IN_PROGRESS", error: "Stop isn't available while the practice phone is starting. Wait for it to finish starting first." };
    }
    const targetId = practice.ownedId;
    const targetHost = practice.ownedHost;
    const targetUnregistered = Boolean(practice.ownedUnregistered);
    if (!targetId || !targetHost) {
      return { status: 409, ok: false, code: "NOT_OURS", error: plainPracticeError("NOT_OURS", "stop") };
    }
    if (typeof targetHost.stopEmulator !== "function") {
      return { status: 503, ok: false, code: "UNSUPPORTED", error: "This server cannot stop the practice phone." };
    }
    const checkDeployBusy = () => {
      if (onShutdown || targetUnregistered) return null;
      let deployBusy = false;
      let deployOtherServer = false;
      let deployCheckFailed = false;
      try {
        const st = deploy.getDeployStatus?.(targetId, { host: targetHost });
        deployBusy = Boolean(st?.busy);
        deployOtherServer = Boolean(st?.otherServer);
      }
      catch (e) {
        deployCheckFailed = true;
        console.warn(`[device-routes] getDeployStatus failed for ${targetId}: ${String(e?.message ?? e)}`);
      }
      if (deployCheckFailed) {
        return {
          status: 409,
          ok: false,
          code: "DEPLOY_BUSY",
          error: "Couldn't check if a phone build is running, so Stop paused for safety. Wait a moment and press Stop again.",
        };
      }
      if (deployBusy) {
        return {
          status: 409,
          ok: false,
          code: "DEPLOY_BUSY",
          error: plainPracticeError(deployOtherServer ? "PEER_BUSY" : "DEPLOY_BUSY", "stop"),
          ...(deployOtherServer ? { otherServer: true } : {}),
        };
      }
      return null;
    };
    const prev = {
      state: practice.state,
      error: practice.error,
      errorCode: practice.errorCode,
      unconfirmed: practice.unconfirmed,
    };
    const restorePrev = () => {
      practice.state = prev.state;
      practice.error = prev.error;
      practice.errorCode = prev.errorCode;
      practice.unconfirmed = prev.unconfirmed;
    };
    practice.state = "stopping";
    practice.error = null;
    practice.errorCode = null;
    practice.unconfirmed = false;
    const initialBusy = checkDeployBusy();
    if (initialBusy) {
      restorePrev();
      return initialBusy;
    }
    let releaseStopLock = null;
    if (!targetUnregistered && typeof deploy.acquireDeviceStopLock === "function") {
      try {
        releaseStopLock = deploy.acquireDeviceStopLock(targetId, targetHost);
      } catch (e) {
        const isBusy = e?.code === "DEPLOY_BUSY";
        const isPeer = Boolean(isBusy && e?.otherServer);
        if (onShutdown && !isPeer) {
          // Local deploy is already being aborted in parallel by closeAll(), and non-peer lock failures
          // (key unavailable, unwritable lock dir, mkdir/create error) must not strand our own emulator.
          if (!isBusy) {
            console.warn(`[device-routes] shutdown could not check peer lock for ${targetId} (${e?.code ?? "LOCK_ERROR"}: ${String(e?.message ?? e)}); stopping our own practice phone anyway`);
          }
        } else {
          if (onShutdown && isPeer) {
            // Do not kill an emulator while a live peer holds its lock; leaving it avoids disrupting the peer.
            // A later cleanup would need a persisted ownership record (or peer handoff) so a future server can reap it once the peer lock clears.
            console.warn(`[device-routes] shutdown skipped stopping practice phone ${targetId}: a live peer holds the device lock, so the emulator is left running with no owner in this process`);
          }
          restorePrev();
          const code = isBusy
            ? "DEPLOY_BUSY"
            : e?.code === "DEVICE_KEY_UNAVAILABLE"
              ? "DEVICE_KEY_UNAVAILABLE"
              : "LOCK_FAILED";
          const status = isBusy ? 409 : 503;
          const msg = isPeer
            ? plainPracticeError("PEER_BUSY", "stop")
            : isBusy
              ? plainPracticeError("DEPLOY_BUSY", "stop")
              : "Couldn't check if another VibeSquad server is using this phone, so Stop paused for safety. Wait a moment and press Stop again.";
          return { status, ok: false, code, error: msg, ...(isPeer ? { otherServer: true } : {}) };
        }
      }
    }
    const p = (async () => {
      try {
        for (const [tok, entry] of tokens) if (entry.deviceId === targetId) tokens.delete(tok);
        let teardownUnconfirmed = false;
        let ranAsyncTeardown = false;
        if (!targetUnregistered) {
          const leaseBudget = onShutdown
            ? Math.min(1_500, Math.max(100, Math.floor((deadlineMs !== null ? Math.max(0, deadlineMs - Date.now()) : (practiceShutdownStopTimeoutMs ?? PRACTICE_SHUTDOWN_STOP_TIMEOUT_MS)) * 0.25)))
            : null;
          const activeSession = sessions.get(targetId);
          if (activeSession) {
            ranAsyncTeardown = true;
            const ended = onShutdown
              ? await waitBounded(activeSession.end("EMULATOR_STOPPING"), leaseBudget)
              : { timedOut: false, ok: true, value: await activeSession.end("EMULATOR_STOPPING") };
            if (ended.timedOut || !ended.ok || !ended.value?.ok) {
              if (!onShutdown) {
                practice.state = "stop_failed";
                practice.unconfirmed = true;
                practice.errorCode = "TEARDOWN_FAILED";
                practice.error = plainPracticeError("TEARDOWN_FAILED", "stop");
                return { status: 503, ok: false, code: "TEARDOWN_FAILED", error: practice.error };
              }
              teardownUnconfirmed = true;
            }
          }
          const ls = targetHost.leaseState?.(targetId) ?? "none";
          if (onShutdown) {
            if ((ls === "stopping" || ls === "stuck") && typeof targetHost.retryLeaseStop === "function") {
              ranAsyncTeardown = true;
              const remLease = deadlineMs !== null ? Math.max(1, Math.min(leaseBudget, Math.floor(Math.max(0, deadlineMs - Date.now()) * 0.25))) : leaseBudget;
              const retryRes = await waitBounded(Promise.resolve().then(() => targetHost.retryLeaseStop(targetId)), remLease);
              if (retryRes.timedOut || !retryRes.ok) teardownUnconfirmed = true;
            } else if (ls === "stuck") {
              teardownUnconfirmed = true;
            }
          } else if (ls === "stopping" && typeof targetHost.retryLeaseStop === "function") {
            ranAsyncTeardown = true;
            try { await targetHost.retryLeaseStop(targetId); } catch {
              practice.state = "stop_failed";
              practice.unconfirmed = true;
              practice.errorCode = "TEARDOWN_FAILED";
              practice.error = plainPracticeError("TEARDOWN_FAILED", "stop");
              return { status: 503, ok: false, code: "TEARDOWN_FAILED", error: practice.error };
            }
          } else if (ls === "stuck") {
            practice.state = "stop_failed";
            practice.unconfirmed = true;
            practice.errorCode = "TEARDOWN_FAILED";
            practice.error = plainPracticeError("TEARDOWN_FAILED", "stop");
            return { status: 503, ok: false, code: "TEARDOWN_FAILED", error: practice.error };
          }
        }
        if (ranAsyncTeardown) {
          const recheckBusy = checkDeployBusy();
          if (recheckBusy) {
            restorePrev();
            return recheckBusy;
          }
        }
        const stopOpts = onShutdown
          ? (() => {
              const rem = deadlineMs !== null ? Math.max(0, deadlineMs - Date.now()) : (practiceShutdownStopTimeoutMs ?? PRACTICE_SHUTDOWN_STOP_TIMEOUT_MS);
              return { timeoutMs: Math.max(1, rem), exitBudgetMs: Math.max(1, rem), ...(deadlineMs !== null ? { deadlineMs } : {}) };
            })()
          : undefined;
        // On shutdown we stop the owned emulator even if the stream lease stayed stuck, otherwise it is orphaned.
        if (onShutdown && deadlineMs !== null && Date.now() >= deadlineMs) {
          throw Object.assign(new Error("no shutdown time remaining to stop emulator"), { code: "EMU_STOP_FAILED" });
        }
        await targetHost.stopEmulator(targetId, stopOpts);
        practice.ownedId = null;
        practice.ownedHost = null;
        practice.ownedUnregistered = false;
        practice.state = "idle";
        practice.startedAt = null;
        practice.error = null;
        practice.errorCode = null;
        practice.unconfirmed = false;
        practice.seenMissing = false;
        practice.lastEvent = "stopped";
        if (teardownUnconfirmed) {
          return { status: 503, ok: false, code: "TEARDOWN_FAILED", error: plainPracticeError("TEARDOWN_FAILED", "stop") };
        }
        return { status: 200, ok: true };
      } catch (e) {
        const code = sanitizeErrorCode(e?.code, "EMU_STOP_FAILED");
        practice.state = "stop_failed";
        practice.unconfirmed = true;
        practice.errorCode = code;
        practice.error = plainPracticeError(code, "stop", { hasOwned: true, unregistered: targetUnregistered });
        return { status: 503, ok: false, code, error: practice.error };
      } finally {
        if (releaseStopLock) {
          try { releaseStopLock(); } catch {}
          releaseStopLock = null;
        }
        if (practice.stopPromise === p) practice.stopPromise = null;
      }
    })();
    practice.stopPromise = p;
    return p;
  }

  async function cancelPractice(req, res) {
    let body;
    try {
      body = await readJsonBody(req, { maxBytes: MAX_DEPLOY_BODY_BYTES, timeoutMs: bodyTimeoutMs });
    } catch (e) {
      const closeSocket = e?.status === 413 || e?.status === 408;
      return sendJson(res, e?.status ?? 400, { error: String(e?.message ?? "invalid request body"), code: e?.code ?? "BAD_BODY" }, { closeSocket, req });
    }
    if (Object.keys(body).length > 0) {
      return sendJson(res, 400, { error: "Cancel does not accept device or emulator options.", code: "BAD_ARGS" });
    }
    if (practice.closing) {
      return sendJson(res, 503, { error: plainPracticeError("HOST_SHUTTING_DOWN", "stop"), code: "HOST_SHUTTING_DOWN", ...practiceStatus() });
    }
    if (practice.state === "stopping" && practice.bootCancelRequested) {
      return sendJson(res, 202, { ...practiceStatus(), joined: true });
    }
    if (practice.state !== "starting") {
      return sendJson(res, 409, { error: "The practice phone isn't starting right now.", code: "NOT_STARTING", ...practiceStatus() });
    }
    practice.bootCancelRequested = true;
    practice.state = "stopping";
    practice.startedAt = null;
    practice.error = null;
    practice.errorCode = null;
    practice.unconfirmed = false;
    practice.lastEvent = null;
    practice.bootAbort?.abort();
    return sendJson(res, 202, { ...practiceStatus(), joined: false });
  }

  async function stopPractice(req, res) {
    let body;
    try {
      body = await readJsonBody(req, { maxBytes: MAX_DEPLOY_BODY_BYTES, timeoutMs: bodyTimeoutMs });
    } catch (e) {
      const closeSocket = e?.status === 413 || e?.status === 408;
      return sendJson(res, e?.status ?? 400, { error: String(e?.message ?? "invalid request body"), code: e?.code ?? "BAD_BODY" }, { closeSocket, req });
    }
    if (Object.keys(body).length > 0) {
      return sendJson(res, 400, { error: "Stop does not accept device or emulator options.", code: "BAD_ARGS" });
    }
    const r = await executePracticeStop({ onShutdown: false });
    if (r.ok) return sendJson(res, r.status, { ok: true, ...practiceStatus() });
    return sendJson(res, r.status, { ...practiceStatus(), error: r.error, code: r.code, ...(r.otherServer ? { otherServer: true } : {}) });
  }

  async function mintSession(res, id, principal) {
    if (practice.ownedId === id && practice.state === "stopping") {
      return sendJson(res, 409, { error: "the practice phone is stopping", code: "EMULATOR_STOPPING" });
    }
    // A stuck lease locks only its own device (checked before the list: the host is not asked for anything else).
    if (leaseStateOf(id) === "stuck") return sendJson(res, 503, { error: stuckError(id), code: "TEARDOWN_FAILED" });
    let h, list;
    try { h = host(); list = await h.listDevices(); } catch (e) { return sendJson(res, 503, { error: "device host unavailable", code: e?.code ?? "HOST_ERROR" }); }
    if (!list.some((d) => d.id === id && d.state === "device")) return sendJson(res, 404, { error: "no such device online" });
    deploy.rememberDeviceKey?.(id, h);
    sweepTokens();
    if (tokens.size >= maxPendingTokens) return sendJson(res, 429, { error: "too many pending stream sessions" });
    const token = randomBytes(24).toString("base64url");
    tokens.set(token, { deviceId: id, principal, expiresAt: now() + tokenTtlMs });
    sendJson(res, 200, { token, protocol: WS_PROTOCOL, expiresInMs: tokenTtlMs });
  }

  /**
   * POST /reset: host.retryLeaseStop(id) is single-flight (from `stuck` it starts ONE fresh stop pass that concurrent
   * callers share; while `stopping` it joins the in-flight pass), so this route adds no state of its own.
   */
  async function resetDevice(res, id) {
    let h;
    try { h = host(); } catch (e) { return sendJson(res, 503, { error: "device host unavailable", code: e?.code ?? "HOST_ERROR" }); }
    if (typeof h.retryLeaseStop !== "function") return sendJson(res, 409, { error: "no stuck stream teardown for that device", code: "LEASE_NOT_STUCK", state: "none" });
    try {
      await h.retryLeaseStop(id);
      return sendJson(res, 200, { state: "closed" });
    } catch (e) {
      if (e?.code === "LEASE_NOT_STUCK") return sendJson(res, 409, { error: "no stuck stream teardown for that device", code: "LEASE_NOT_STUCK", state: e.state ?? "none" });
      if (e?.code === "TEARDOWN_FAILED") {
        console.error(`[device-routes] device ${id} reset: teardown still NOT confirmed: ${String(e?.message ?? e)}`);
        return sendJson(res, 503, { error: stuckError(id), code: "TEARDOWN_FAILED", held: Array.isArray(e.held) ? e.held : undefined });
      }
      return sendJson(res, 503, { error: "device host unavailable", code: e?.code ?? "HOST_ERROR" });
    }
  }

  function sendDeployError(res, e, { closeSocket = false, req = null } = {}) {
    const isDeployErr = e instanceof DeployError;
    const status = isDeployErr ? e.status : 500;
    const code = isDeployErr ? (e?.code ?? "DEPLOY_ERROR") : sanitizeErrorCode(e?.code, "DEPLOY_ERROR");
    if (!isDeployErr) {
      console.error(`[device-routes] deploy error (${code}): ${String(e?.message ?? e)}`);
    }
    const body = { error: isDeployErr ? String(e?.message ?? "deploy error") : "deploy error", code };
    if (isDeployErr && e?.missing) body.missing = e.missing;
    if (isDeployErr && e?.job) body.job = e.job;
    if (isDeployErr && e?.otherServer) body.otherServer = true;
    return sendJson(res, status, body, { closeSocket, req });
  }

  async function startDeviceDeploy(req, res, id) {
    let body;
    try {
      body = await readJsonBody(req, { maxBytes: MAX_DEPLOY_BODY_BYTES, timeoutMs: bodyTimeoutMs });
    } catch (e) {
      const closeSocket = e?.status === 413 || e?.status === 408;
      return sendDeployError(res, e, { closeSocket, req });
    }
    if (practice.ownedId === id && practice.state === "stopping") {
      return sendJson(res, 409, { error: "the practice phone is stopping", code: "EMULATOR_STOPPING" });
    }
    let h;
    try { h = host(); } catch (e) { return sendJson(res, 503, { error: "device host unavailable", code: e?.code ?? "HOST_ERROR" }); }
    try {
      const job = await deploy.startDeploy({ host: h, deviceId: id, ref: body.ref, target: body.target ?? null });
      return sendJson(res, 202, { job });
    } catch (e) {
      return sendDeployError(res, e);
    }
  }

  async function cancelDeviceDeploy(req, res, id) {
    let body;
    try {
      body = await readJsonBody(req, { maxBytes: MAX_DEPLOY_BODY_BYTES, timeoutMs: bodyTimeoutMs });
    } catch (e) {
      const closeSocket = e?.status === 413 || e?.status === 408;
      return sendDeployError(res, e, { closeSocket, req });
    }
    const jobId = body?.jobId;
    if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId)) {
      return sendDeployError(res, new DeployError("BAD_JOB_ID", "cancel requires a valid jobId", { status: 400 }));
    }
    try {
      const job = await deploy.cancelDeploy(id, jobId, { host: peekHostFor(id) });
      return sendJson(res, 200, { job });
    } catch (e) {
      return sendDeployError(res, e);
    }
  }

  /** false = not a device route. */
  function handleHttp(req, res) {
    const raw = String(req.url ?? "");
    const qIdx = raw.indexOf("?");
    const path = qIdx < 0 ? raw : raw.slice(0, qIdx);
    const query = qIdx < 0 ? "" : raw.slice(qIdx + 1);
    if (!path.startsWith(DEVICE_PREFIX)) return false;
    return (async () => {
      const g = deviceGate(req, auth);
      if (!g.principal) { req.pause?.(); return sendJson(res, g.status, { error: g.error }, { closeSocket: true, req }); }
      const rest = path.slice(DEVICE_PREFIX.length).split("/");
      if (rest.length === 1 && rest[0] === "list") {
        req.resume?.();
        if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });
        return listDevices(res);
      }
      if (rest.length === 1 && rest[0] === "practice") {
        req.resume?.();
        if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });
        return sendJson(res, 200, practiceStatus());
      }
      if (rest.length === 2 && rest[0] === "practice" && rest[1] === "start") {
        if (req.method !== "POST") { req.resume?.(); return sendJson(res, 405, { error: "method not allowed" }); }
        return startPractice(req, res);
      }
      if (rest.length === 2 && rest[0] === "practice" && rest[1] === "cancel") {
        if (req.method !== "POST") { req.resume?.(); return sendJson(res, 405, { error: "method not allowed" }); }
        return cancelPractice(req, res);
      }
      if (rest.length === 2 && rest[0] === "practice" && rest[1] === "stop") {
        if (req.method !== "POST") { req.resume?.(); return sendJson(res, 405, { error: "method not allowed" }); }
        return stopPractice(req, res);
      }
      if (rest.length === 2 && ID_RE.test(rest[0]) && rest[1] === "session") {
        req.resume?.();
        if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
        return mintSession(res, rest[0], g.principal);
      }
      if (rest.length === 2 && ID_RE.test(rest[0]) && rest[1] === "reset") {
        req.resume?.();
        if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
        return resetDevice(res, rest[0]);
      }
      if (rest.length === 2 && rest[0] === "deploy" && rest[1] === "refs") {
        req.resume?.();
        if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });
        const refs = typeof deploy.listRefs === "function"
          ? await deploy.listRefs()
          : { app: "VibeSquad", repo: "VibeSquad", options: [] };
        return sendJson(res, 200, { ok: true, ...refs });
      }
      if (rest.length === 2 && ID_RE.test(rest[0]) && rest[1] === "deploy") {
        if (req.method === "POST") return startDeviceDeploy(req, res, rest[0]);
        req.resume?.();
        if (req.method === "GET" || req.method === "HEAD") {
          const params = new URLSearchParams(query);
          const jobId = params.get("jobId");
          const knownHost = peekHostFor(rest[0]);
          if (jobId) {
            const job = deploy.getDeployById(rest[0], jobId, { host: knownHost });
            return job ? sendJson(res, 200, { job }) : sendJson(res, 404, { error: "deploy job not found", code: "NOT_FOUND" });
          }
          if (typeof deploy.getDeployStatus === "function") {
            const status = deploy.getDeployStatus(rest[0], { host: knownHost });
            const body = { job: status.job };
            if (status.busy) body.busy = true;
            if (status.otherServer) body.otherServer = true;
            return sendJson(res, 200, body);
          }
          return sendJson(res, 200, { job: deploy.getDeploy(rest[0], { host: knownHost }) });
        }
        return sendJson(res, 405, { error: "method not allowed" });
      }
      if (rest.length === 3 && ID_RE.test(rest[0]) && rest[1] === "deploy" && rest[2] === "cancel") {
        if (req.method !== "POST") { req.resume?.(); return sendJson(res, 405, { error: "method not allowed" }); }
        return cancelDeviceDeploy(req, res, rest[0]);
      }
      if (rest.length === 3 && ID_RE.test(rest[0]) && rest[1] === "deploy" && JOB_ID_RE.test(rest[2])) {
        req.resume?.();
        if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "method not allowed" });
        const job = deploy.getDeployById(rest[0], rest[2], { host: peekHostFor(rest[0]) });
        return job ? sendJson(res, 200, { job }) : sendJson(res, 404, { error: "deploy job not found", code: "NOT_FOUND" });
      }
      req.resume?.();
      if (rest.length === 2 && ID_RE.test(rest[0]) && rest[1] === "stream") return sendJson(res, 426, { error: "WebSocket upgrade required" });
      return sendJson(res, 404, { error: "not found" });
    })();
  }

  function handleUpgrade(req, socket, head) {
    const raw = String(req.url ?? "");
    const q = raw.indexOf("?");
    const path = q < 0 ? raw : raw.slice(0, q);
    if (!path.startsWith(DEVICE_PREFIX)) return false;
    socket.on("error", () => {});
    const m = /^\/__vibesquad\/device\/([^/]+)\/stream$/.exec(path);
    if (req.method !== "GET" || !m || !ID_RE.test(m[1])) { rejectUpgrade(socket, 404, "not found"); return true; }
    const id = m[1];
    const g = deviceGate(req, auth);
    if (!g.principal) { rejectUpgrade(socket, g.status, g.error); return true; }
    const key = handshakeKey(req);
    if (!key) { rejectUpgrade(socket, 400, "bad WebSocket handshake"); return true; }
    if (q >= 0) { rejectUpgrade(socket, 400, "no query string: the stream token goes in Sec-WebSocket-Protocol"); return true; }
    const offered = String(header(req, "sec-websocket-protocol") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const tokProtos = offered.filter((p) => p.startsWith(TOKEN_PROTOCOL_PREFIX));
    if (!offered.includes(WS_PROTOCOL) || tokProtos.length !== 1) { rejectUpgrade(socket, 401, "stream token missing"); return true; }
    const token = tokProtos[0].slice(TOKEN_PROTOCOL_PREFIX.length);
    const entry = TOKEN_RE.test(token) ? tokens.get(token) : undefined;
    if (entry) tokens.delete(token); // single use, also when it does not match below
    if (!entry || entry.expiresAt <= now() || entry.deviceId !== id || entry.principal !== g.principal) { rejectUpgrade(socket, 401, "stream token invalid or expired"); return true; }
    if (practice.ownedId === id && practice.state === "stopping") { rejectUpgrade(socket, 409, "the practice phone is stopping"); return true; }
    let s = sessions.get(id);
    // A stuck lease locks only this device; it holds no session, so it is not counted against maxStreams below.
    const lease = s ? null : leaseStateOf(id);
    if (lease === "stuck") { rejectUpgrade(socket, 503, stuckError(id), { code: "TEARDOWN_FAILED" }); return true; }
    // An ended session keeps its slot until its device teardown has finished (no overlapping scrcpy servers); a lease
    // still stopping with no session (a /reset in flight) is the same wait.
    if (s?.ended || (lease && lease !== "none")) { rejectUpgrade(socket, 409, "the previous stream is still shutting down"); return true; }
    if (!s && sessions.size >= maxStreams) { rejectUpgrade(socket, 409, "another device is already streaming"); return true; }
    if (s && s.viewers.size >= maxViewers) { rejectUpgrade(socket, 429, "too many viewers"); return true; }
    if (socket.destroyed) return true; // the client is already gone: register nothing
    const conn = acceptUpgrade(socket, key, WS_PROTOCOL, { pingMs });
    if (!s) { s = new Session(id); sessions.set(id, s); }
    s.add(conn, g.principal, head);
    return true;
  }

  class Session {
    viewers = new Set(); controller = null; stream = null; queue = []; pumping = null; lastReset = -Infinity; name = null; ended = false; config = null;
    pointers = new Map(); // pointerId -> last touch {x, y, width, height, pressure} sent down (or cancelled) and not yet up
    keys = new Map(); // keycode -> metaState of a key-down sent and not yet released
    done = Promise.resolve();
    constructor(id) { this.id = id; }
    /**
     * Registers a viewer. The close/text listeners go on BEFORE the bytes that came with the upgrade (`head`) are fed, so a
     * close frame or a protocol error in them unregisters the viewer instead of leaving a dead one holding control or the
     * stream slot. A connection that is already closed is never registered.
     */
    add(conn, principal, head) {
      if (conn.closed) { if (!this.viewers.size) this.end("NO_VIEWERS"); return; }
      const v = { conn, principal, tag: randomBytes(6).toString("base64url"), tokens: inputBurst, at: now(), waitingKey: true, lastRateErr: -Infinity };
      this.viewers.add(v);
      conn.on("text", (t) => this.onText(v, t));
      conn.on("close", () => this.remove(v));
      conn.sendJson({ t: "hello", v: 1, deviceId: this.id, viewer: v.tag, maxTextBytes: MAX_TEXT_BYTES, inputRate: inputRatePerSec });
      if (!this.controller) this.controller = v;
      conn.sendJson({ t: "role", role: this.controller === v ? "controller" : "viewer" });
      this.broadcastController();
      if (!this.stream) this.start();
      else if (this.config) { conn.sendJson(this.config); this.requestKeyframe(); } // late joiner: fresh keyframe
      conn.feed(head);
    }
    remove(v) {
      if (!this.viewers.delete(v)) return;
      if (this.controller === v) { this.dropInput(v); this.controller = null; this.broadcastController(); }
      if (!this.viewers.size) this.end("NO_VIEWERS");
    }
    /**
     * Control leaves `v` (release, disconnect): its queued input is dropped (a pending delayed step included), every pointer
     * it left down is ended with a touch-up at its last position (a cancelled pointer too: scrcpy 3.3.1 retires a finger
     * slot only on ACTION_UP, so a cancel alone leaves it held on the device), and every key it left down gets a key-up,
     * so the next controller starts from a clean device. The releases bypass the control backlog check (sendControl force).
     */
    dropInput(v) {
      this.queue = this.queue.filter((e) => e.owner !== v);
      if (this.pumping?.owner === v) { clearTimeout(this.pumping.timer); this.pumping = null; }
      // Built for the CURRENT video size (a rotation since the pointer went down would otherwise make scrcpy drop the up).
      for (const [pointerId, p] of this.pointers) this.stream?.sendControl(encodeTouch({ ...retargetTouch(p, this.stream?.size), action: MOTION.up, pointerId, pressure: 0 }), { force: true });
      this.pointers.clear();
      for (const [keycode, metaState] of this.keys) this.stream?.sendControl(encodeKey({ action: KEY_ACTION.up, keycode, metaState }), { force: true });
      this.keys.clear();
      this.pump();
    }
    start() {
      let stream;
      try { stream = this.stream = streamFactory(host(), this.id); } catch (e) { return this.fail(e); }
      stream.on("meta", ({ name }) => { this.name = name; });
      stream.on("config", (c) => {
        this.config = { t: "config", codec: c.codec, width: c.width, height: c.height, name: this.name };
        for (const v of this.viewers) { v.waitingKey = true; v.conn.sendJson(this.config); }
      });
      stream.on("packet", (p) => this.deliver(p));
      stream.on("closed", ({ reason }) => this.end(reason));
      stream.start().catch((e) => this.fail(e));
    }
    fail(e) {
      const code = e?.code ?? "START_FAILED";
      for (const v of this.viewers) v.conn.sendJson({ t: "error", code, message: String(e?.message ?? code).slice(0, 200) });
      this.end(code);
    }
    deliver(p) {
      let frame = null;
      for (const v of this.viewers) {
        if (v.waitingKey && !p.key) continue;
        frame ??= encodeVideoFrame(p);
        if (v.conn.sendBinary(frame, { droppable: true })) { if (p.key) v.waitingKey = false; }
        else if (!v.conn.closed) { v.waitingKey = true; this.requestKeyframe(); } // slow viewer: skip to the next keyframe
      }
    }
    requestKeyframe() {
      const t = now();
      if (t - this.lastReset < resetMinGapMs) return;
      this.lastReset = t;
      this.stream?.sendControl(encodeResetVideo());
    }
    broadcastController() {
      for (const v of this.viewers) v.conn.sendJson({ t: "controller", held: Boolean(this.controller), you: this.controller === v });
    }
    error(v, code, message) { v.conn.sendJson({ t: "error", code, message }); }
    onText(v, text) {
      // Token bucket per viewer: every message costs at least 1, input weighs inputCost(); over budget is dropped.
      const t = now();
      v.tokens = Math.min(inputBurst, v.tokens + ((t - v.at) * inputRatePerSec) / 1000);
      v.at = t;
      let msg, cost = 1;
      try { msg = JSON.parse(text); } catch { msg = null; }
      try { cost = inputCost(msg); } catch { cost = 1; } // never throws today; a throw here must not escape the WS handler
      if (v.tokens < cost) {
        if (t - v.lastRateErr >= 1000) { v.lastRateErr = t; this.error(v, "RATE_LIMITED", "input rate limit"); }
        return;
      }
      v.tokens -= cost;
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return this.error(v, "BAD_INPUT", "message must be a JSON object");
      if (msg.t === "ping") return v.conn.sendJson({ t: "pong", id: typeof msg.id === "number" && Number.isFinite(msg.id) ? msg.id : null });
      if (msg.t === "claim") {
        if (this.controller && this.controller !== v) return this.error(v, "CONTROLLED", "another viewer has control");
        this.controller = v;
        v.conn.sendJson({ t: "role", role: "controller" });
        return this.broadcastController();
      }
      if (msg.t === "release") {
        if (this.controller !== v) return;
        this.dropInput(v);
        this.controller = null;
        v.conn.sendJson({ t: "role", role: "viewer" });
        return this.broadcastController();
      }
      if (!INPUT_TYPES.has(msg.t)) return this.error(v, "BAD_INPUT", "unknown message type");
      if (this.controller !== v) return this.error(v, "VIEW_ONLY", "claim control first");
      let out;
      try { out = translateInput(msg, this.stream?.size); } catch (e) { return this.error(v, e?.code ?? "BAD_INPUT", String(e?.message ?? "bad input").slice(0, 200)); }
      if (this.queue.length + out.length > maxQueuedControl) return this.error(v, "RATE_LIMITED", "control queue full");
      for (const e of out) this.queue.push({ ...e, owner: v }); // scoped to this controller: dropped if control leaves it
      this.pump();
    }
    pump() {
      if (this.pumping || this.ended) return;
      const next = this.queue[0];
      if (!next) return;
      const send = () => {
        this.pumping = null;
        if (this.ended) return;
        if (this.queue[0] !== next) return this.pump(); // dropped while it waited
        this.queue.shift();
        if (this.controller !== next.owner) return this.pump(); // defensive: never send input for a former controller
        // A touch queued before a rotation is re-encoded for the current size, or scrcpy would drop it (and an up dropped
        // that way leaves the finger slot held on the device while we believe it is up).
        let buf = next.buf, touch = next.touch;
        if (touch) {
          const t = retargetTouch(touch, this.stream?.size);
          if (t !== touch) { touch = t; buf = encodeTouch(t); }
        }
        if (this.stream?.sendControl(buf)) {
          if (touch) {
            const { action, pointerId, ...p } = touch;
            // Only an up retires a pointer; a cancel leaves the scrcpy finger slot held, so it is still ours to release.
            if (action === MOTION.up) this.pointers.delete(pointerId);
            else this.pointers.set(pointerId, p);
          }
          if (next.key) {
            if (next.key.action === KEY_ACTION.up) this.keys.delete(next.key.keycode);
            else this.keys.set(next.key.keycode, next.key.metaState);
          }
        }
        this.pump();
      };
      if (next.delayMs > 0) { const timer = setTimeout(send, next.delayMs); timer.unref?.(); this.pumping = { owner: next.owner, timer }; }
      else send();
    }
    /**
     * Ends the session: viewers get 'ended' and are closed at once, but the session keeps its slot in `sessions` (so no
     * replacement stream can start) until the lease's stop pass settles. Either way the session is then dropped: confirmed
     * (lease closed) frees the device; unconfirmed (lease `stuck`, TEARDOWN_FAILED) leaves only that device locked by the
     * host's lease state (503 on /session and /stream, POST /reset retries) and out of `maxStreams`. No timer, no global
     * poison. Resolves {ok, error?}; never rejects.
     */
    end(reason) {
      if (this.ended) return this.done;
      this.ended = true;
      this.queue = [];
      if (this.pumping) { clearTimeout(this.pumping.timer); this.pumping = null; }
      this.pointers.clear(); this.keys.clear();
      for (const v of [...this.viewers]) { v.conn.sendJson({ t: "ended", reason }); v.conn.close(1000, String(reason).slice(0, 60)); }
      this.viewers.clear();
      let stopped;
      try { stopped = Promise.resolve(this.stream?.stop(reason)); } catch (e) { stopped = Promise.reject(e); }
      this.done = this.settle(stopped);
      return this.done;
    }
    settle(p) {
      const drop = () => { if (sessions.get(this.id) === this) sessions.delete(this.id); };
      return p.then(() => { drop(); return { ok: true }; }, (e) => {
        const error = e ?? new Error("teardown failed");
        drop();
        console.error(`[device-routes] device ${this.id} teardown NOT confirmed (lease stuck; POST /reset retries): ${error?.code ?? ""} ${error?.message ?? error}`);
        return { ok: false, error };
      });
    }
  }

  // Not a device path: refuse with a plain HTTP 404 (never a bare socket destroy, which clients see as a hang-up and which
  // hides the refusal), so attaching this listener does not change how the server answers any other upgrade (e.g. /ws).
  const upgradeListener = (req, socket, head) => { if (!handleUpgrade(req, socket, head)) { socket.on("error", () => {}); rejectUpgrade(socket, 404, "no WebSocket endpoint here"); } };
  /**
   * Shutdown: ends every session (awaiting each lease's stop pass), then runs shutdown() on every host getHost() returned
   * (one final stop pass per lease, then adb kill-server unless a lease stays stuck). A host the routes never used is not
   * touched. Resolves [{id, ok, error?}] (one per session, plus one per device the host reports stuck via
   * SHUTDOWN_UNCONFIRMED `.stuck`, plus `host:<key>` for any other host shutdown failure); never rejects. ok:false means
   * that device may still hold a scrcpy server or forward.
   */
  const closeAll = async () => {
    const totalMs = Number.isFinite(shutdownTimeoutMs) && shutdownTimeoutMs > 0 ? shutdownTimeoutMs : DEVICE_SHUTDOWN_TIMEOUT_MS;
    const deadline = Date.now() + totalMs;
    const remaining = () => Math.max(0, deadline - Date.now());
    const adbReserve = Math.min(2_000, Math.floor(totalMs * 0.25));
    const emuDeadline = deadline - adbReserve;
    const emuRemaining = () => Math.max(0, emuDeadline - Date.now());

    practice.closing = true;
    practice.shutdownSeq++;
    practice.shutdownFailure = null;
    practice.shutdownDeadline = emuDeadline;
    try {
      tokens.clear();
      const results = [];
      const recordResult = (id, error) => {
        const existing = results.find((x) => x.id === id);
        if (existing) { existing.ok = false; existing.error = error; }
        else results.push({ id, ok: false, error });
      };

      // Phase 1 (parallel): deploy closeAll + stream session teardown + practice emulator stop / aborted boot cleanup.
      const deployP = Promise.resolve().then(() => deploy.closeAll()).catch(() => {});

      const activeSessions = [...sessions.values()];
      const sessionPromises = activeSessions.map((s) =>
        s.end("SERVER_CLOSING").then((r) => {
          if (!r.ok) recordResult(s.id, r.error);
          else if (!results.some((x) => x.id === s.id)) results.push({ id: s.id, ok: true });
          return { id: s.id, ...r };
        })
      );

      const practiceHostAtStart = practice.ownedHost;
      const practiceP = (async () => {
        let reportedPracticeId = null;
        if (practice.bootPromise || practice.bootAbort) {
          const bp = practice.bootPromise;
          practice.bootAbort?.abort();
          if (bp) {
            const waited = await waitBounded(bp, Math.max(1, emuRemaining()));
            if (waited.timedOut) {
              const id = practice.ownedId ?? "practice";
              const err = Object.assign(new Error("The practice phone boot did not finish stopping before shutdown timeout."), { code: "EMU_STOP_FAILED" });
              practice.state = "stop_failed";
              practice.unconfirmed = true;
              practice.errorCode = "EMU_STOP_FAILED";
              practice.error = err.message;
              recordResult(id, err);
              reportedPracticeId = id;
            } else if (practice.shutdownFailure) {
              recordResult(practice.shutdownFailure.id, practice.shutdownFailure.error);
              reportedPracticeId = practice.shutdownFailure.id;
            }
          }
        }
        if (!practice.bootPromise && practice.ownedId && practice.ownedHost && practice.ownedId !== reportedPracticeId) {
          const practiceId = practice.ownedId;
          const stopped = await executePracticeStop({ onShutdown: true, deadlineMs: emuDeadline });
          if (!stopped.ok) {
            const err = Object.assign(new Error(stopped.error ?? "emulator stop unconfirmed"), { code: stopped.code ?? "EMU_STOP_FAILED" });
            recordResult(practiceId, err);
          }
        }
      })();

      // Emulator cleanup MUST finish or hit emuDeadline BEFORE host.shutdown() sets #stopping.
      const practiceWait = await waitBounded(practiceP, Math.max(1, emuRemaining()));
      if (practiceWait.timedOut) {
        const id = practice.ownedId ?? "practice";
        const err = Object.assign(new Error("The practice phone stop did not finish before shutdown timeout."), { code: "EMU_STOP_FAILED" });
        practice.state = "stop_failed";
        practice.unconfirmed = true;
        practice.errorCode = "EMU_STOP_FAILED";
        practice.error = err.message;
        recordResult(id, err);
      }

      // Wait for any remaining deploy/session teardowns up to emuDeadline (reserving adbReserve for host.shutdown()).
      const otherWait = await waitBounded(Promise.allSettled([deployP, ...sessionPromises]), Math.max(1, emuRemaining()));
      if (otherWait.timedOut) {
        for (const s of activeSessions) {
          if (!results.some((x) => x.id === s.id)) {
            recordResult(s.id, Object.assign(new Error("stream teardown did not finish before shutdown timeout"), { code: "TEARDOWN_FAILED" }));
          }
        }
      }

      // Phase 2: host.shutdown() gets the remaining budget, in parallel across used hosts.
      // Never start host.shutdown() on the practice host while a late boot cleanup or stop is still running.
      const hosts = [...usedHosts].filter((h) => typeof h?.shutdown === "function");
      if (hosts.length) {
        const pendingPracticeHost = practiceHostAtStart ?? practice.ownedHost;
        await Promise.all(hosts.map(async (h) => {
          const key = `host:${h.targetKey ?? h.kind ?? "device"}`;
          if (h === pendingPracticeHost) {
            while (practice.bootPromise || practice.stopPromise || practiceWait.timedOut) {
              const pending = [practiceWait.timedOut ? practiceP : null, practice.bootPromise, practice.stopPromise].filter(Boolean);
              if (!pending.length) break;
              const remBefore = remaining();
              if (remBefore <= 0) {
                // Intentionally skip host.shutdown() while cleanup is still running so we don't kill adb beneath it;
                // the remote adb server may stay up until cleaned up manually or on the next start.
                recordResult(key, Object.assign(new Error("practice phone cleanup still running at shutdown timeout; host.shutdown() skipped so in-flight cleanup is not disrupted (remote adb server may stay up)"), { code: "SHUTDOWN_UNCONFIRMED" }));
                return;
              }
              const pw = await waitBounded(Promise.allSettled(pending), Math.max(1, remBefore));
              if (pw.timedOut) {
                recordResult(key, Object.assign(new Error("practice phone cleanup still running at shutdown timeout; host.shutdown() skipped so in-flight cleanup is not disrupted (remote adb server may stay up)"), { code: "SHUTDOWN_UNCONFIRMED" }));
                return;
              }
              if (practiceWait.timedOut && !practice.bootPromise && !practice.stopPromise) break;
            }
          }
          const hostBudget = remaining();
          if (hostBudget <= 0) {
            recordResult(key, Object.assign(new Error("no shutdown time remaining for host.shutdown()"), { code: "SHUTDOWN_UNCONFIRMED" }));
            return;
          }
          const hr = await waitBounded(Promise.resolve().then(() => h.shutdown({ timeoutMs: hostBudget })), Math.max(1, hostBudget));
          if (hr.timedOut) {
            recordResult(key, Object.assign(new Error("host shutdown did not finish before shutdown timeout"), { code: "SHUTDOWN_UNCONFIRMED" }));
          } else if (!hr.ok) {
            const e = hr.error;
            const stuck = Array.isArray(e?.stuck) ? e.stuck : null;
            if (!stuck) { recordResult(key, e); }
            else { for (const id of stuck) recordResult(id, e); }
          }
        }));
      }
      return results;
    } finally {
      practice.shutdownDeadline = null;
      practice.closing = false;
    }
  };
  return { handleHttp, handleUpgrade, upgradeListener, sessions, closeAll, pendingTokens: () => tokens.size, deploy };
}

export const DEVICE_SHUTDOWN_TIMEOUT_MS = 10_000; // under restart-runtime's 30 s SIGTERM -> SIGKILL stop timeout
/**
 * Wires `closeAll` into process shutdown (serve.mjs): on SIGTERM / SIGINT / SIGHUP (SIGBREAK too on win32) every device
 * session is torn down, awaited but bounded by `timeoutMs`, then the handlers are removed and the same signal is re-raised,
 * so the process still dies by that signal with its usual exit status. A second signal during cleanup re-raises at once.
 * Without this a restart during a stream (or during start-up) would leave the scrcpy launcher and the adb forward behind.
 * Teardowns that are not confirmed (a stuck lease, SHUTDOWN_UNCONFIRMED) are logged per device id and the signal is STILL
 * re-raised: device cleanup never blocks exit or a restart. Returns uninstall().
 */
export function installDeviceShutdown(closeAll, { timeoutMs = DEVICE_SHUTDOWN_TIMEOUT_MS, proc = process, log = console,
  signals = proc.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP"] } = {}) {
  let running = false;
  const handlers = signals.map((sig) => [sig, () => onSignal(sig)]);
  const uninstall = () => { for (const [sig, h] of handlers) proc.removeListener(sig, h); };
  const reraise = (sig) => { uninstall(); proc.kill(proc.pid, sig); };
  function onSignal(sig) {
    if (running) return reraise(sig);
    running = true;
    let timer;
    const timeout = new Promise((r) => { timer = setTimeout(() => r("timeout"), timeoutMs); }); // ref'd: it must fire
    // Logged per device and never awaited past `timeoutMs`: an unconfirmed teardown must not block exit or a restart (the
    // next start adopts the loopback-verified adb server; see docs/lanes/android-app/DEVICE_HOST.md).
    const unconfirmed = (id, e) => log.error(`[device-routes] shutdown: SHUTDOWN_UNCONFIRMED device ${id} teardown NOT confirmed (${e?.code ? `${e.code}: ` : ""}${e?.message ?? e}); its adb forward or scrcpy server may remain, exiting anyway`);
    const work = Promise.resolve().then(closeAll).then((results) => {
      for (const r of results ?? []) if (!r.ok) unconfirmed(r.id, r.error);
      return "done";
    });
    Promise.race([work, timeout])
      .then((how) => { if (how === "timeout") log.error(`[device-routes] shutdown: device teardown still running after ${timeoutMs} ms; exiting anyway`); })
      .catch((e) => {
        if (Array.isArray(e?.stuck)) for (const id of e.stuck) unconfirmed(id, e);
        else log.error(`[device-routes] shutdown: device teardown failed: ${e?.message ?? e}`);
      })
      .finally(() => { clearTimeout(timer); reraise(sig); });
  }
  for (const [sig, h] of handlers) proc.on(sig, h);
  return uninstall;
}
