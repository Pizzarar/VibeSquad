// Native Android push transport (ntfy today behind a small PushTransport interface so FCM can plug in later
// with no card/action/watch changes). Off by default via server/push-flag.mjs (unit-and-native-push / U2).
//
// Security invariants:
// - Random 128-bit CSPRNG topic per paired device (never derived from deviceId or hostId).
// - Per-device read token + server-only publish token stored outside git under VIBESQUAD_HOME (mode 0600).
// - Tokens, topics, and topic URLs are NEVER logged and NEVER included in push payloads.
// - Push body is strictly content-free: {"v":1,"type":"ping"}.
// - Single publish attempt per ping with a bounded timeout and redirect: "manual" (no retry storm, no token leak).
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { nativePushEnabled } from "./push-flag.mjs";
import { clearConfigWarning, readJsonFileWithBom, vibesquadHome } from "./user-settings.mjs";

export const NATIVE_PUSH_PING = Object.freeze({ v: 1, type: "ping" });
export const NATIVE_PUSH_PING_BODY = JSON.stringify(NATIVE_PUSH_PING);
export const DEFAULT_NATIVE_PUSH_TIMEOUT_MS = 5_000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 30_000;

export function getPushNativePath() {
  return join(vibesquadHome(), "push-native.json");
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
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
  return trimmed.replace(/\/+$/, "");
}

function clampTimeoutMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_NATIVE_PUSH_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

function mintTopic() {
  // 128-bit CSPRNG hex topic (32 chars), never derived from device or host ids.
  return crypto.randomBytes(16).toString("hex");
}

function mintReadToken() {
  // 256-bit CSPRNG base64url read token, never derived from device or host ids.
  return crypto.randomBytes(32).toString("base64url");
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
      const topic = typeof entry.topic === "string" ? entry.topic.trim() : "";
      const readToken = typeof entry.readToken === "string" ? entry.readToken.trim() : "";
      if (!topic || !readToken) continue;
      devices[deviceId] = {
        topic,
        readToken,
        createdAt: typeof entry.createdAt === "string" ? entry.createdAt : new Date().toISOString(),
        ...(typeof entry.rotatedAt === "string" ? { rotatedAt: entry.rotatedAt } : {}),
      };
    }
  }
  return { version: 1, ntfy, devices };
}

export function readNativePushState() {
  const file = getPushNativePath();
  if (!existsSync(file)) return { version: 1, ntfy: {}, devices: {} };
  const { value } = readJsonFileWithBom(file, { fallback: null, label: "push-native.json" });
  return normalizeState(value);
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
 * Never returns `publishToken`.
 */
export function saveNtfyConfig({ baseUrl, publishToken } = {}) {
  const state = readNativePushState();
  const nextNtfy = { ...state.ntfy };
  if (baseUrl !== undefined) {
    const normalized = normalizeBaseUrl(baseUrl);
    if (!normalized) throw new Error("ntfy baseUrl must be a valid http(s) URL without credentials, query, or fragment");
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
 *   { name: string, configured(): boolean, publish(target: { topic: string }, payload?: object): Promise<{ ok: boolean, status?: number, skipped?: boolean, reason?: string }> }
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
      const topic = typeof target?.topic === "string" ? target.topic.trim() : "";
      if (!topic || !/^[A-Za-z0-9_-]+$/.test(topic)) {
        return { ok: false, skipped: true, reason: "invalid_topic" };
      }
      // Strictly content-free ping body; ignore any extra fields a caller might pass.
      const body = NATIVE_PUSH_PING_BODY;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), boundedTimeout);
      try {
        const res = await fetchImpl(`${normalizedBase}/${topic}`, {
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
 * Returns `{ enabled: true, configured: true, topicUrl, readToken }` for a paired owner device,
 * minting a random 128-bit CSPRNG topic and 256-bit CSPRNG read token on first call (stored outside git, mode 0600).
 * Never returns the server-only publish token.
 */
export function getOrCreateNativePushDeviceConfig(deviceId, { env = process.env } = {}) {
  if (!nativePushEnabled(env)) {
    return { enabled: false, configured: false, error: "NATIVE_PUSH_OFF" };
  }
  const id = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!id) {
    throw new Error("deviceId is required");
  }
  const state = readNativePushState();
  const cfg = resolveNtfyConfig({ env, state });
  if (!cfg.baseUrl) {
    return { enabled: true, configured: false, error: "NATIVE_PUSH_UNCONFIGURED" };
  }

  let entry = state.devices[id];
  if (!entry) {
    entry = {
      topic: mintTopic(),
      readToken: mintReadToken(),
      createdAt: new Date().toISOString(),
    };
    state.devices[id] = entry;
    writeNativePushState(state);
  }
  return {
    enabled: true,
    configured: true,
    topicUrl: `${cfg.baseUrl}/${entry.topic}`,
    readToken: entry.readToken,
  };
}

/** Rotates a paired device's topic and read token with fresh CSPRNG values. Returns null when the device has no entry. */
export function rotateNativePushDevice(deviceId) {
  const id = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!id) return null;
  const file = getPushNativePath();
  if (!existsSync(file)) return null;
  const state = readNativePushState();
  const prev = state.devices[id];
  if (!prev) return null;
  const next = {
    topic: mintTopic(),
    readToken: mintReadToken(),
    createdAt: prev.createdAt,
    rotatedAt: new Date().toISOString(),
  };
  state.devices[id] = next;
  writeNativePushState(state);
  return { rotated: true };
}

/** Removes a revoked/unpaired device's topic and read token. No-op (zero writes) if the state file or device is absent. */
export function revokeNativePushDevice(deviceId) {
  const id = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!id) return false;
  const file = getPushNativePath();
  if (!existsSync(file)) return false;
  const state = readNativePushState();
  if (!Object.prototype.hasOwnProperty.call(state.devices, id)) return false;
  delete state.devices[id];
  writeNativePushState(state);
  return true;
}

/** Removes every device's native push topic and read token (e.g. `revokeAllDevices`). No-op if none exist. */
export function revokeAllNativePushDevices() {
  const file = getPushNativePath();
  if (!existsSync(file)) return 0;
  const state = readNativePushState();
  const count = Object.keys(state.devices).length;
  if (!count) return 0;
  state.devices = {};
  writeNativePushState(state);
  return count;
}

/**
 * Publishes the content-free `{"v":1,"type":"ping"}` to every paired device's topic via the active PushTransport.
 * Zero disk reads and zero network calls when `VS_NATIVE_PUSH` is off.
 * Single attempt per device (no retry storm). Never throws for transport/HTTP errors.
 */
export async function publishNativePushPing({ env = process.env, transport = null, fetchImpl, timeoutMs } = {}) {
  if (!nativePushEnabled(env)) {
    return { ok: true, skipped: true, reason: "NATIVE_PUSH_OFF", sent: 0, failed: 0, total: 0 };
  }
  const state = readNativePushState();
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
        const res = await tx.publish({ topic: entry.topic }, NATIVE_PUSH_PING);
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
