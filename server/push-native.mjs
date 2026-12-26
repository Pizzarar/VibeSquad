// Native Android push transport (ntfy today behind a small PushTransport interface so FCM can plug in later
// with no card/action/watch changes). Off by default via server/push-flag.mjs (unit-and-native-push / U2).
//
// Security invariants (Addenda A & B):
// - Server does NOT mint topics or read tokens; the Android app registers its UnifiedPush distributor endpoint
//   over paired owner TLS via POST /__vibesquad/push/native/endpoint (cleared on DELETE or device revoke).
// - Endpoint URLs must be https:, exact origin match with configured ntfy base, single `up*` topic path segment
//   matching ^/up[A-Za-z0-9_-]{1,126}$, no query or exact query `?up=1`, no userinfo/fragment, no encodings/
//   dot-segments, raw string must equal canonical form, bounded length. Canonical form (incl. `?up=1`) is
//   stored and published.
// - Server-only publish token and per-device endpoints stored outside git under VIBESQUAD_HOME (mode 0600).
// - Publish tokens and endpoint URLs are NEVER logged and NEVER included in push payloads.
// - Push body is strictly content-free: {"v":1,"type":"ping"}.
// - Single publish attempt per ping with a bounded timeout and redirect: "manual" (no retry storm, no token leak).
// - Unreadable or corrupt push-native.json is never silently overwritten.
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { nativePushEnabled } from "./push-flag.mjs";
import { clearConfigWarning, readJsonFileWithBom, vibesquadHome } from "./user-settings.mjs";

export const NATIVE_PUSH_PING = Object.freeze({ v: 1, type: "ping" });
export const NATIVE_PUSH_PING_BODY = JSON.stringify(NATIVE_PUSH_PING);
export const DEFAULT_NATIVE_PUSH_TIMEOUT_MS = 5_000;
export const MAX_ENDPOINT_LENGTH = 512;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 30_000;
const UP_TOPIC_SEGMENT_RE = /^\/up[A-Za-z0-9_-]{1,126}$/;
const STATE_UNREADABLE_CODE = "PUSH_NATIVE_STATE_UNREADABLE";

export function getPushNativePath() {
  return join(vibesquadHome(), "push-native.json");
}

function isLoopbackHostname(hostname) {
  const h = String(hostname ?? "").toLowerCase();
  if (h === "localhost" || h === "::1" || h === "[::1]") return true;
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(h);
}

function normalizeBaseUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (parsed.protocol === "http:") {
    // L1: refuse cleartext ntfy base URLs except loopback (dev/local tests).
    if (!isLoopbackHostname(parsed.hostname)) return "";
  } else if (parsed.protocol !== "https:") {
    return "";
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
  return trimmed.replace(/\/+$/, "");
}

/**
 * Strictly validates a UnifiedPush distributor endpoint URL against the configured ntfy base URL (Addendum B).
 * Requires: https:, origin === base origin, single `up*` path segment (^/up[A-Za-z0-9_-]{1,126}$),
 * no query or exactly `?up=1`, no userinfo/fragment, no percent-encoding/whitespace/control chars/backslash,
 * raw string strictly equal to its canonical form (incl. `?up=1` when present), length <= MAX_ENDPOINT_LENGTH.
 */
export function validateNativePushEndpoint(raw, { baseUrl } = {}) {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  if (!normalizedBase) return { ok: false, error: "NATIVE_PUSH_UNCONFIGURED" };
  let baseParsed;
  try {
    baseParsed = new URL(normalizedBase);
  } catch {
    return { ok: false, error: "NATIVE_PUSH_UNCONFIGURED" };
  }

  if (typeof raw !== "string") return { ok: false, error: "INVALID_ENDPOINT" };
  if (!raw.length || raw.length > MAX_ENDPOINT_LENGTH) return { ok: false, error: "INVALID_ENDPOINT" };
  if (/[\s\x00-\x1f\x7f\\#%]/.test(raw)) return { ok: false, error: "INVALID_ENDPOINT" };
  if (/^https:\/\/[^/]*@/i.test(raw)) return { ok: false, error: "INVALID_ENDPOINT" };

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, error: "INVALID_ENDPOINT" };
  }
  if (parsed.protocol !== "https:") return { ok: false, error: "INVALID_ENDPOINT" };
  if (parsed.username || parsed.password || parsed.hash) return { ok: false, error: "INVALID_ENDPOINT" };
  if (parsed.search !== "" && parsed.search !== "?up=1") return { ok: false, error: "INVALID_ENDPOINT" };
  if (parsed.origin !== baseParsed.origin) return { ok: false, error: "INVALID_ENDPOINT" };
  if (!UP_TOPIC_SEGMENT_RE.test(parsed.pathname)) return { ok: false, error: "INVALID_ENDPOINT" };

  const endpoint = `${parsed.origin}${parsed.pathname}${parsed.search}`;
  if (raw !== endpoint || endpoint.length > MAX_ENDPOINT_LENGTH) {
    return { ok: false, error: "INVALID_ENDPOINT" };
  }
  return { ok: true, endpoint };
}

function clampTimeoutMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_NATIVE_PUSH_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

function normalizeState(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const ntfyRaw = src.ntfy && typeof src.ntfy === "object" && !Array.isArray(src.ntfy) ? src.ntfy : {};
  const ntfy = {};
  if (typeof ntfyRaw.baseUrl === "string" && ntfyRaw.baseUrl.trim()) ntfy.baseUrl = ntfyRaw.baseUrl.trim();
  if (typeof ntfyRaw.publishToken === "string" && ntfyRaw.publishToken.trim()) ntfy.publishToken = ntfyRaw.publishToken.trim();

  const devices = {};
  if (src.devices && typeof src.devices === "object" && !Array.isArray(src.devices)) {
    for (const [deviceId, entry] of Object.entries(src.devices)) {
      if (!deviceId || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      // Addendum A: store per-device UnifiedPush endpoints only; drop any legacy server-minted topic/readToken entries.
      const endpoint = typeof entry.endpoint === "string" ? entry.endpoint : "";
      if (!endpoint) continue;
      devices[deviceId] = {
        endpoint,
        updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date().toISOString(),
      };
    }
  }
  return { version: 1, ntfy, devices };
}

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function makeUnreadableError() {
  const err = new Error("push-native.json unreadable or corrupt; refusing to overwrite");
  err.code = STATE_UNREADABLE_CODE;
  return err;
}

/**
 * Strict state reader for all mutating paths (L3): throws instead of returning empty state
 * when push-native.json exists but cannot be read or parsed as a JSON object, so callers never
 * silently overwrite existing config or other devices.
 */
function readNativePushStateOrThrow() {
  const file = getPushNativePath();
  if (!existsSync(file)) return { version: 1, ntfy: {}, devices: {} };
  const res = readJsonFileWithBom(file, { fallback: null, label: "push-native.json" });
  if (!res.ok || !isPlainObject(res.value)) {
    console.warn("[vibesquad] push-native.json unreadable or corrupt; refusing to overwrite");
    throw makeUnreadableError();
  }
  return normalizeState(res.value);
}

/** Safe non-mutating reader: warns and returns empty state if push-native.json is unreadable/corrupt. */
export function readNativePushState() {
  const file = getPushNativePath();
  if (!existsSync(file)) return { version: 1, ntfy: {}, devices: {} };
  const res = readJsonFileWithBom(file, { fallback: null, label: "push-native.json" });
  if (!res.ok || !isPlainObject(res.value)) {
    console.warn("[vibesquad] push-native.json unreadable or corrupt");
    return { version: 1, ntfy: {}, devices: {} };
  }
  return normalizeState(res.value);
}

let tmpSeq = 0;

export function writeNativePushState(state) {
  const file = getPushNativePath();
  const clean = normalizeState(state);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
    try {
      chmodSync(file, 0o600);
    } catch {
      // Best-effort on platforms where POSIX mode bits do not apply (e.g. Windows).
    }
    clearConfigWarning(file);
    return clean;
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    throw err;
  }
}

/**
 * Resolves ntfy configuration from env vars (`VS_NTFY_URL`, `VS_NTFY_PUBLISH_TOKEN`, `VS_NTFY_TIMEOUT_MS`)
 * with fallback to the 0600 `push-native.json` state file. Env takes precedence.
 */
export function resolveNtfyConfig({ env = process.env, state = null } = {}) {
  const s = state ?? readNativePushState();
  const baseUrl = normalizeBaseUrl(env.VS_NTFY_URL ?? s.ntfy?.baseUrl ?? "");
  const publishToken = String(env.VS_NTFY_PUBLISH_TOKEN ?? s.ntfy?.publishToken ?? "").trim();
  const timeoutMs = clampTimeoutMs(env.VS_NTFY_TIMEOUT_MS);
  return {
    baseUrl,
    publishToken,
    timeoutMs,
    configured: Boolean(baseUrl && publishToken),
  };
}

/**
 * Stores server-side ntfy config (`baseUrl` and/or `publishToken`) in the 0600 state file outside git.
 * Refuses to overwrite unreadable/corrupt state (L3). Never returns `publishToken`.
 */
export function saveNtfyConfig({ baseUrl, publishToken } = {}) {
  const state = readNativePushStateOrThrow();
  const nextNtfy = { ...state.ntfy };
  if (baseUrl !== undefined) {
    const normalized = normalizeBaseUrl(baseUrl);
    if (!normalized) {
      throw new Error("ntfy baseUrl must be a valid https URL (or http loopback) without credentials, query, or fragment");
    }
    nextNtfy.baseUrl = normalized;
  }
  if (publishToken !== undefined) {
    const tok = String(publishToken ?? "").trim();
    if (tok) nextNtfy.publishToken = tok;
    else delete nextNtfy.publishToken;
  }
  writeNativePushState({ ...state, ntfy: nextNtfy });
  return {
    ok: true,
    baseUrlConfigured: Boolean(nextNtfy.baseUrl),
    publishTokenConfigured: Boolean(nextNtfy.publishToken),
  };
}

/**
 * Creates the ntfy implementation of `PushTransport`:
 *   { name: string, configured(): boolean, publish(target: { endpoint: string }, payload?: object): Promise<{ ok: boolean, status?: number, skipped?: boolean, reason?: string }> }
 */
export function createNtfyTransport({
  baseUrl,
  publishToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_NATIVE_PUSH_TIMEOUT_MS,
} = {}) {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const token = String(publishToken ?? "").trim();
  const boundedTimeout = clampTimeoutMs(timeoutMs);

  return {
    name: "ntfy",
    configured() {
      return Boolean(normalizedBase && token && typeof fetchImpl === "function");
    },
    async publish(target, _payload = NATIVE_PUSH_PING) {
      if (!this.configured()) {
        return { ok: false, skipped: true, reason: "unconfigured" };
      }
      const check = validateNativePushEndpoint(target?.endpoint, { baseUrl: normalizedBase });
      if (!check.ok) {
        return { ok: false, skipped: true, reason: "invalid_endpoint" };
      }
      // Strictly content-free ping body; ignore any extra fields a caller might pass.
      const body = NATIVE_PUSH_PING_BODY;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), boundedTimeout);
      try {
        const res = await fetchImpl(check.endpoint, {
          method: "POST",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "text/plain; charset=utf-8",
          },
          body,
        });
        if (!res?.ok) {
          const status = Number(res?.status);
          const statusLabel = Number.isFinite(status) && status > 0 ? `HTTP ${status}` : "non-ok response";
          console.warn(`[vibesquad] native push publish failed: ${statusLabel}`);
          return { ok: false, ...(Number.isFinite(status) && status > 0 ? { status } : {}), reason: statusLabel };
        }
        return { ok: true, status: res.status };
      } catch (err) {
        const aborted = err?.name === "AbortError" || controller.signal.aborted;
        const reason = aborted ? "timeout" : "network_error";
        console.warn(`[vibesquad] native push publish failed: ${reason}`);
        return { ok: false, reason };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

let customTransport = null;

/** Registers a pluggable PushTransport (e.g. FCM later or test stub) without changing card/action logic. */
export function setPushTransport(transport) {
  customTransport = transport ?? null;
}

export function resetPushTransport() {
  customTransport = null;
}

export function getPushTransport({ env = process.env, state = null, fetchImpl, timeoutMs } = {}) {
  if (customTransport) return customTransport;
  const cfg = resolveNtfyConfig({ env, state });
  return createNtfyTransport({
    baseUrl: cfg.baseUrl,
    publishToken: cfg.publishToken,
    fetchImpl: fetchImpl ?? globalThis.fetch,
    timeoutMs: timeoutMs ?? cfg.timeoutMs,
  });
}

/**
 * Returns `{ enabled: true, configured: true, ntfyBase }` when enabled and configured (Addendum A).
 * Never mints topics or read tokens, never writes to disk, and never returns the server publish token.
 */
export function getNativePushConfig({ env = process.env } = {}) {
  if (!nativePushEnabled(env)) {
    return { enabled: false, configured: false, error: "NATIVE_PUSH_OFF" };
  }
  const cfg = resolveNtfyConfig({ env });
  if (!cfg.baseUrl) {
    return { enabled: true, configured: false, error: "NATIVE_PUSH_UNCONFIGURED" };
  }
  return {
    enabled: true,
    configured: true,
    ntfyBase: cfg.baseUrl,
  };
}

/**
 * Stores a validated UnifiedPush distributor endpoint for the calling paired owner device.
 * Passing `null` clears the device's endpoint. Refuses to overwrite unreadable/corrupt state (L3).
 * Never logs or returns the endpoint URL.
 */
export function setNativePushEndpoint(deviceId, rawEndpoint, { env = process.env } = {}) {
  if (!nativePushEnabled(env)) {
    return { ok: false, status: 404, error: "NATIVE_PUSH_OFF" };
  }
  const id = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!id) throw new Error("deviceId is required");
  if (rawEndpoint === null) {
    return clearNativePushEndpoint(id, { env });
  }
  const state = readNativePushStateOrThrow();
  const cfg = resolveNtfyConfig({ env, state });
  if (!cfg.baseUrl) {
    return { ok: false, status: 503, error: "NATIVE_PUSH_UNCONFIGURED" };
  }
  const check = validateNativePushEndpoint(rawEndpoint, { baseUrl: cfg.baseUrl });
  if (!check.ok) {
    return { ok: false, status: 400, error: check.error };
  }
  state.devices[id] = {
    endpoint: check.endpoint,
    updatedAt: new Date().toISOString(),
  };
  writeNativePushState(state);
  return { ok: true, status: 200 };
}

/**
 * Clears a paired owner device's stored UnifiedPush endpoint. No-op if the state file or device is absent.
 * Refuses to overwrite unreadable/corrupt state (L3).
 */
export function clearNativePushEndpoint(deviceId, { env = process.env } = {}) {
  if (!nativePushEnabled(env)) {
    return { ok: false, status: 404, error: "NATIVE_PUSH_OFF" };
  }
  const id = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!id) throw new Error("deviceId is required");
  const file = getPushNativePath();
  if (!existsSync(file)) return { ok: true, cleared: false, status: 200 };
  const state = readNativePushStateOrThrow();
  if (!Object.prototype.hasOwnProperty.call(state.devices, id)) {
    return { ok: true, cleared: false, status: 200 };
  }
  delete state.devices[id];
  writeNativePushState(state);
  return { ok: true, cleared: true, status: 200 };
}

/** Removes a revoked/unpaired device's stored endpoint. No-op if file or device absent. Throws on corrupt state (L3). */
export function revokeNativePushDevice(deviceId) {
  const id = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!id) return false;
  const file = getPushNativePath();
  if (!existsSync(file)) return false;
  const state = readNativePushStateOrThrow();
  if (!Object.prototype.hasOwnProperty.call(state.devices, id)) return false;
  delete state.devices[id];
  writeNativePushState(state);
  return true;
}

/** Removes every device's stored endpoint (e.g. `revokeAllDevices`). No-op if none exist. Throws on corrupt state (L3). */
export function revokeAllNativePushDevices() {
  const file = getPushNativePath();
  if (!existsSync(file)) return 0;
  const state = readNativePushStateOrThrow();
  const count = Object.keys(state.devices).length;
  if (!count) return 0;
  state.devices = {};
  writeNativePushState(state);
  return count;
}

/**
 * Publishes the content-free `{"v":1,"type":"ping"}` to every stored device endpoint via the active PushTransport.
 * Zero disk reads and zero network calls when `VS_NATIVE_PUSH` is off.
 * Single attempt per device (no retry storm). Never throws for transport/HTTP/state errors.
 */
export async function publishNativePushPing({ env = process.env, transport = null, fetchImpl, timeoutMs } = {}) {
  if (!nativePushEnabled(env)) {
    return { ok: true, skipped: true, reason: "NATIVE_PUSH_OFF", sent: 0, failed: 0, total: 0 };
  }
  let state;
  try {
    state = readNativePushStateOrThrow();
  } catch {
    return { ok: true, skipped: true, reason: "state_unreadable", sent: 0, failed: 0, total: 0 };
  }
  const tx = transport ?? getPushTransport({ env, state, fetchImpl, timeoutMs });
  if (!tx || typeof tx.configured !== "function" || typeof tx.publish !== "function" || !tx.configured()) {
    return { ok: true, skipped: true, reason: "unconfigured", sent: 0, failed: 0, total: 0 };
  }
  const targets = Object.values(state.devices);
  if (!targets.length) {
    return { ok: true, skipped: true, reason: "no_devices", sent: 0, failed: 0, total: 0 };
  }

  let sent = 0;
  let failed = 0;
  await Promise.all(
    targets.map(async (entry) => {
      try {
        const res = await tx.publish({ endpoint: entry.endpoint }, NATIVE_PUSH_PING);
        if (res?.ok) sent += 1;
        else failed += 1;
      } catch {
        failed += 1;
        console.warn("[vibesquad] native push publish failed: transport_error");
      }
    }),
  );

  return { ok: true, sent, failed, total: targets.length, transport: tx.name };
}
