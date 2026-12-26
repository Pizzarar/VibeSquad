/**
 * Parent-side MessageChannel bridge for /try-sandbox.
 *
 * Security model:
 * - The sandboxed iframe never receives the try-frame token, base path, relay keys, or any VibeSquad API.
 * - It only receives a single MessagePort tied to one iframe window and one build fetcher.
 * - Every message arriving on port1 is treated as hostile and strictly validated.
 * - Streaming uses a pull/ack byte-credit protocol with transferable ArrayBuffers so large files
 *   (e.g. 86 MB+ game packs) are never buffered whole in the parent.
 */

import {
  DEFAULT_MAX_RELAY_REQUESTS,
  type TryRelayFetchMethod,
} from "./tryRelayFetch.ts";

export interface TryRelayFetchRange {
  start: number;
  end: number;
}

export interface TryRelayFetchOptions {
  method?: TryRelayFetchMethod;
  range?: TryRelayFetchRange;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number | null) => void;
}

export interface TryRelayFetchResponse {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array> | null;
}

export type TryRelayAssetFetcher = (
  path: string,
  opts?: TryRelayFetchOptions,
) => Promise<TryRelayFetchResponse>;

export interface TryRelayBridgeLimits {
  maxPathLength?: number;
  maxInFlight?: number;
  maxOpenStreams?: number;
  maxPendingRequests?: number;
  maxQueuedBytes?: number;
  maxStreamWindowBytes?: number;
  maxChunkBytes?: number;
  maxHeaderValueLength?: number;
  idleStreamTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxSessionBytes?: number;
  maxRequestsPerMinute?: number;
  rateWindowMs?: number;
  maxLargeAssetRepeats?: number;
  largeAssetThresholdBytes?: number;
}

export interface TryRelayBridgeProgress {
  loadedBytes: number;
  totalBytes: number | null;
  activeRequests: number;
  openStreams: number;
  pendingRequests?: number;
}

export interface TryRelayBridgeError {
  id: number;
  path: string;
  status: number;
  kind: "fetch" | "stream" | "timeout" | "limit";
  message: string;
}

export interface TryRelayBridgeStats {
  activeRequests: number;
  openStreams: number;
  pendingRequests: number;
  queuedBytes: number;
  loadedBytes: number;
  totalBytes: number | null;
  destroyed: boolean;
}

export interface TryRelayTargetWindow {
  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
}

export interface TryRelayBridgeOptions {
  targetWindow: TryRelayTargetWindow;
  fetcher: TryRelayAssetFetcher;
  buildSizeBytes?: number | null;
  onProgress?: (progress: TryRelayBridgeProgress) => void;
  onError?: (error: TryRelayBridgeError) => void;
  limits?: TryRelayBridgeLimits;
  MessageChannelImpl?: new () => MessageChannel;
}

export interface TryRelayBridge {
  destroy(): void;
  getStats(): TryRelayBridgeStats;
}

export const TRY_RELAY_INIT_MESSAGE = "vsTryRelayInit" as const;

export const MIN_SESSION_BYTES_CAP = 512 * 1024 * 1024; // 512 MiB floor
export const MAX_SESSION_BYTES_CAP = 4 * 1024 * 1024 * 1024; // 4 GiB ceiling
export const SESSION_BYTES_BUILD_MULTIPLIER = 4; // allow 4x the known build size

/** Scale the per-mount session byte cap to build size, clamped to [512 MiB, 4 GiB]. */
export function computeMaxSessionBytes(buildSizeBytes: number | null | undefined): number {
  if (typeof buildSizeBytes !== "number" || !Number.isFinite(buildSizeBytes) || buildSizeBytes <= 0) {
    return MIN_SESSION_BYTES_CAP;
  }
  const scaled = Math.ceil(buildSizeBytes * SESSION_BYTES_BUILD_MULTIPLIER);
  return Math.max(MIN_SESSION_BYTES_CAP, Math.min(MAX_SESSION_BYTES_CAP, scaled));
}

/** Normalize a build asset path for per-file repeat caps, stripping query/fragment (including encoded %3f/%23). */
export function relayAssetRepeatKey(path: string): string {
  let normalized = path === "" ? "index.html" : path;
  for (let i = 0; i < 8 && normalized.includes("%"); i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(normalized);
    } catch {
      break;
    }
    if (next === normalized) break;
    normalized = next;
  }
  const qIdx = normalized.indexOf("?");
  if (qIdx >= 0) normalized = normalized.slice(0, qIdx);
  const hIdx = normalized.indexOf("#");
  if (hIdx >= 0) normalized = normalized.slice(0, hIdx);
  return normalized === "" ? "index.html" : normalized;
}

export const DEFAULT_BRIDGE_LIMITS = {
  maxPathLength: 1024,
  maxInFlight: DEFAULT_MAX_RELAY_REQUESTS, // 6 — leave headroom under relay's 16/session cap for VS calls
  maxOpenStreams: 12,
  maxPendingRequests: 256,
  maxQueuedBytes: 2 * 1024 * 1024, // 2 MiB global unacked cap across all open streams
  maxStreamWindowBytes: 512 * 1024, // 512 KiB max credit window per stream
  maxChunkBytes: 256 * 1024, // 256 KiB max transferred chunk per postMessage
  maxHeaderValueLength: 512,
  idleStreamTimeoutMs: 30_000,
  requestTimeoutMs: 30_000,
  maxSessionBytes: MIN_SESSION_BYTES_CAP, // 512 MiB floor per mount — scales up to build size (max 4 GiB)
  maxRequestsPerMinute: 600, // 600 asset requests per rolling window per mount (queued past limit)
  rateWindowMs: 60_000,
  maxLargeAssetRepeats: 4, // max cumulative download multiple for a single file >= largeAssetThresholdBytes
  largeAssetThresholdBytes: 1024 * 1024, // 1 MiB threshold for per-path repeat caps
} as const;

const MAX_REQUEST_ID = 0x7fffffff;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const UNSAFE_PERCENT_ESCAPE_RE = /%(?:2f|5c|2e|0[0-9a-f]|1[0-9a-f]|7f)/i;
const SENSITIVE_HEADER_VALUE_RE = /\/__vibesquad\/|\/try-frame\/|authorization|bearer\s+/i;

const ALLOWED_RESPONSE_HEADERS = new Set([
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
  "cache-control",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidRequestId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id >= 1 && id <= MAX_REQUEST_ID;
}

function hasUnsafePathSegments(s: string): boolean {
  if (CONTROL_CHAR_RE.test(s) || s.includes("\\") || s.includes("//")) return true;
  if (s === "") return false;
  const parts = s.split("/");
  return parts.some((seg) => seg === "." || seg === "..");
}

/** Validate a relative build asset path sent by the sandboxed iframe. "" means index.html. */
export function isValidRelayAssetPath(path: unknown, maxLen: number = DEFAULT_BRIDGE_LIMITS.maxPathLength): path is string {
  if (typeof path !== "string" || path.length > maxLen) return false;
  if (path === "") return true;
  if (path.startsWith("/") || path.includes("?") || path.includes("#")) return false;
  if (SCHEME_RE.test(path)) return false;
  if (hasUnsafePathSegments(path) || /%(?:2f|5c)/i.test(path)) return false;
  const lower = path.toLowerCase();
  if (
    lower === "api" || lower.startsWith("api/")
    || lower === "__vibesquad" || lower.startsWith("__vibesquad/")
  ) {
    return false;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  if (hasUnsafePathSegments(decoded) || decoded.split("/").length !== path.split("/").length) return false;

  let cur = decoded;
  for (let i = 0; i < 8 && cur.includes("%"); i += 1) {
    if (UNSAFE_PERCENT_ESCAPE_RE.test(cur)) return false;
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return false;
    }
    if (next === cur) break;
    if (hasUnsafePathSegments(next) || next.split("/").length !== cur.split("/").length) return false;
    cur = next;
  }
  return !cur.includes("%") || !UNSAFE_PERCENT_ESCAPE_RE.test(cur);
}

function parseValidRange(raw: unknown): TryRelayFetchRange | null | "invalid" {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) return "invalid";
  const { start, end } = raw;
  if (typeof start !== "number" || typeof end !== "number") return "invalid";
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return "invalid";
  if (start < 0 || end < start) return "invalid";
  return { start, end };
}

function sanitizeResponseHeaders(
  raw: Record<string, string> | undefined,
  maxValueLen: number,
): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = k.toLowerCase();
    if (!ALLOWED_RESPONSE_HEADERS.has(key)) continue;
    if (typeof v !== "string") continue;
    if (v.length > maxValueLen || CONTROL_CHAR_RE.test(v)) continue;
    if (SENSITIVE_HEADER_VALUE_RE.test(v)) continue;
    out[key] = v;
  }
  return out;
}

function safeStatusErrorMessage(status: number): string {
  if (status === 400) return "Bad request";
  if (status === 403) return "Forbidden";
  if (status === 404) return "Not found";
  if (status === 405) return "Method not allowed";
  if (status === 416) return "Range not satisfiable";
  if (status === 429) return "Too many requests";
  return "Asset fetch failed";
}

function toTightArrayBuffer(chunk: Uint8Array): ArrayBuffer {
  if (chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength && chunk.buffer instanceof ArrayBuffer) {
    return chunk.buffer;
  }
  const copy = new Uint8Array(chunk.byteLength);
  copy.set(chunk);
  return copy.buffer;
}

interface ActiveStream {
  id: number;
  path: string;
  abortController: AbortController;
  aborted: boolean;
  fetchingHeaders: boolean;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
  pending: Uint8Array | null;
  creditBytes: number;
  unackedBytes: number;
  reading: boolean;
  done: boolean;
  reqLoaded: number;
  chunkBytes: number;
  budgetedBytes: number;
  reqTotal: number | null;
  progressReported: number;
  lastActivityAt: number;
}

interface PendingReq {
  id: number;
  method: TryRelayFetchMethod;
  path: string;
  range: TryRelayFetchRange | null;
}

/**
 * Create a parent-side bridge that transfers one MessagePort to `targetWindow` and serves
 * validated asset requests for a single build via `fetcher`.
 */
export function createTryRelayBridge(options: TryRelayBridgeOptions): TryRelayBridge {
  const {
    targetWindow,
    fetcher,
    buildSizeBytes,
    onProgress,
    onError,
    limits: rawLimits,
    MessageChannelImpl = MessageChannel,
  } = options;

  const hasExplicitSessionCap = rawLimits?.maxSessionBytes !== undefined;
  const initialBuildSize =
    typeof buildSizeBytes === "number" && Number.isFinite(buildSizeBytes) && buildSizeBytes > 0
      ? buildSizeBytes
      : 0;

  const limits = {
    maxPathLength: rawLimits?.maxPathLength ?? DEFAULT_BRIDGE_LIMITS.maxPathLength,
    maxInFlight: rawLimits?.maxInFlight ?? DEFAULT_BRIDGE_LIMITS.maxInFlight,
    maxOpenStreams: rawLimits?.maxOpenStreams ?? DEFAULT_BRIDGE_LIMITS.maxOpenStreams,
    maxPendingRequests: rawLimits?.maxPendingRequests ?? DEFAULT_BRIDGE_LIMITS.maxPendingRequests,
    maxQueuedBytes: rawLimits?.maxQueuedBytes ?? DEFAULT_BRIDGE_LIMITS.maxQueuedBytes,
    maxStreamWindowBytes: rawLimits?.maxStreamWindowBytes ?? DEFAULT_BRIDGE_LIMITS.maxStreamWindowBytes,
    maxChunkBytes: rawLimits?.maxChunkBytes ?? DEFAULT_BRIDGE_LIMITS.maxChunkBytes,
    maxHeaderValueLength: rawLimits?.maxHeaderValueLength ?? DEFAULT_BRIDGE_LIMITS.maxHeaderValueLength,
    idleStreamTimeoutMs: rawLimits?.idleStreamTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.idleStreamTimeoutMs,
    requestTimeoutMs: rawLimits?.requestTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.requestTimeoutMs,
    maxSessionBytes: hasExplicitSessionCap ? rawLimits!.maxSessionBytes! : computeMaxSessionBytes(initialBuildSize),
    maxRequestsPerMinute: rawLimits?.maxRequestsPerMinute ?? DEFAULT_BRIDGE_LIMITS.maxRequestsPerMinute,
    rateWindowMs: rawLimits?.rateWindowMs ?? DEFAULT_BRIDGE_LIMITS.rateWindowMs,
    maxLargeAssetRepeats: rawLimits?.maxLargeAssetRepeats ?? DEFAULT_BRIDGE_LIMITS.maxLargeAssetRepeats,
    largeAssetThresholdBytes: rawLimits?.largeAssetThresholdBytes ?? DEFAULT_BRIDGE_LIMITS.largeAssetThresholdBytes,
  };

  const channel = new MessageChannelImpl();
  const port = channel.port1;
  const streams = new Map<number, ActiveStream>();
  const pendingReqs: PendingReq[] = [];
  const pendingReqIds = new Set<number>();
  const pathStats = new Map<string, { maxKnownSize: number; bytes: number }>();
  const blockedPaths = new Set<string>();
  const requestTimestamps: number[] = [];

  let destroyed = false;
  let sessionLimitExceeded = false;
  let activeInFlight = 0;
  let queuedBytes = 0;
  let totalLoadedBytes = 0;
  let sessionBudgetBytes = 0;
  let discoveredBuildSize = 0;
  let totalKnownBytes = 0;
  let hasUnknownTotal = false;
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;
  let rateLimitTimer: ReturnType<typeof setTimeout> | null = null;
  let lastDequeuedPathKey: string | null = null;

  const pathKeyFor = (path: string): string => relayAssetRepeatKey(path);

  const effectiveMaxSessionBytes = (): number => {
    if (hasExplicitSessionCap) return limits.maxSessionBytes;
    return computeMaxSessionBytes(Math.max(initialBuildSize, discoveredBuildSize));
  };

  const clearRateLimitTimer = () => {
    if (rateLimitTimer !== null) {
      clearTimeout(rateLimitTimer);
      rateLimitTimer = null;
    }
  };

  const getPathStat = (pathKey: string) => {
    let stat = pathStats.get(pathKey);
    if (!stat) {
      stat = { maxKnownSize: 0, bytes: 0 };
      pathStats.set(pathKey, stat);
    }
    return stat;
  };

  const tripSessionLimit = (triggerStream?: ActiveStream) => {
    if (destroyed || sessionLimitExceeded) return;
    sessionLimitExceeded = true;
    clearRateLimitTimer();
    const abortedIds: number[] = [];
    for (const s of [...streams.values()]) {
      if (s.aborted) continue;
      s.aborted = true;
      s.abortController.abort();
      abortedIds.push(s.id);
      releaseStream(s);
    }
    for (const pending of pendingReqs.splice(0)) {
      pendingReqIds.delete(pending.id);
      abortedIds.push(pending.id);
    }
    if (triggerStream) {
      emitError(triggerStream, 429, "limit", "Download limit reached");
    }
    for (const sid of abortedIds) {
      sendError(sid, 429, "Download limit reached");
    }
  };

  const tripPathLimit = (stream: ActiveStream) => {
    if (destroyed || stream.aborted) return;
    const pathKey = pathKeyFor(stream.path);
    blockedPaths.add(pathKey);
    stream.aborted = true;
    stream.abortController.abort();
    const sid = stream.id;
    emitError(stream, 429, "limit", "Download limit reached");
    releaseStream(stream);
    sendError(sid, 429, "Download limit reached");
    for (let i = pendingReqs.length - 1; i >= 0; i -= 1) {
      const pending = pendingReqs[i];
      if (pathKeyFor(pending.path) === pathKey) {
        pendingReqs.splice(i, 1);
        pendingReqIds.delete(pending.id);
        sendError(pending.id, 429, "Download limit reached");
      }
    }
    drainPendingReqs();
    pumpAll();
    scheduleSweep();
  };

  const checkPathRepeatLimit = (stream: ActiveStream): boolean => {
    if (!Number.isFinite(limits.maxLargeAssetRepeats) || limits.maxLargeAssetRepeats <= 0) return true;
    const pathKey = pathKeyFor(stream.path);
    const stat = pathStats.get(pathKey);
    if (!stat) return true;
    if (stat.maxKnownSize < limits.largeAssetThresholdBytes) return true;
    if (stat.bytes > stat.maxKnownSize * limits.maxLargeAssetRepeats) {
      tripPathLimit(stream);
      return false;
    }
    return true;
  };

  const accountStreamBytes = (stream: ActiveStream): boolean => {
    if (destroyed || stream.aborted || sessionLimitExceeded) return false;
    const target = Math.max(stream.reqLoaded, stream.chunkBytes);
    const delta = target - stream.budgetedBytes;
    if (delta > 0) {
      stream.budgetedBytes = target;
      sessionBudgetBytes += delta;
      getPathStat(pathKeyFor(stream.path)).bytes += delta;
    }
    const maxCap = effectiveMaxSessionBytes();
    if (Number.isFinite(maxCap) && sessionBudgetBytes > maxCap) {
      tripSessionLimit(stream);
      return false;
    }
    return checkPathRepeatLimit(stream);
  };

  const rateLimitDelayMs = (now: number): number => {
    if (!Number.isFinite(limits.maxRequestsPerMinute) || limits.maxRequestsPerMinute <= 0) return 0;
    const windowMs = Number.isFinite(limits.rateWindowMs) && limits.rateWindowMs > 0 ? limits.rateWindowMs : 60_000;
    const cutoff = now - windowMs;
    while (requestTimestamps.length > 0 && requestTimestamps[0] <= cutoff) {
      requestTimestamps.shift();
    }
    if (requestTimestamps.length < limits.maxRequestsPerMinute) {
      return 0;
    }
    return Math.max(1, requestTimestamps[0] + windowMs - now);
  };

  const scheduleRateLimitDrain = (delayMs: number) => {
    if (destroyed || sessionLimitExceeded || rateLimitTimer !== null) return;
    rateLimitTimer = setTimeout(() => {
      rateLimitTimer = null;
      drainPendingReqs();
      pumpAll();
      scheduleSweep();
    }, Math.max(1, Math.min(delayMs, 60_000)));
  };

  const postSafe = (msg: unknown, transfer?: Transferable[]) => {
    if (destroyed) return;
    try {
      if (transfer && transfer.length > 0) port.postMessage(msg, transfer);
      else port.postMessage(msg);
    } catch {
      // Port closed or detached.
    }
  };

  const emitProgress = () => {
    if (destroyed || !onProgress) return;
    onProgress({
      loadedBytes: totalLoadedBytes,
      totalBytes: hasUnknownTotal || totalKnownBytes === 0 ? null : totalKnownBytes,
      activeRequests: activeInFlight,
      openStreams: streams.size,
      pendingRequests: pendingReqs.length,
    });
  };

  const emitError = (stream: ActiveStream, status: number, kind: TryRelayBridgeError["kind"], message: string) => {
    if (destroyed || !onError) return;
    try {
      onError({ id: stream.id, path: stream.path, status, kind, message });
    } catch {
      // Never let error listeners break stream cleanup.
    }
  };

  const sendError = (id: number, status: number, message: string) => {
    postSafe({ op: "err", id, status, message });
  };

  const clearSweepTimer = () => {
    if (sweepTimer !== null) {
      clearTimeout(sweepTimer);
      sweepTimer = null;
    }
  };

  const scheduleSweep = () => {
    clearSweepTimer();
    if (destroyed || streams.size === 0) return;
    const now = Date.now();
    let earliestRemaining = Infinity;
    for (const stream of streams.values()) {
      const limit = stream.fetchingHeaders ? limits.requestTimeoutMs : limits.idleStreamTimeoutMs;
      if (!Number.isFinite(limit) || limit <= 0) continue;
      const remaining = limit - (now - stream.lastActivityAt);
      if (remaining < earliestRemaining) earliestRemaining = remaining;
    }
    if (!Number.isFinite(earliestRemaining)) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      sweepIdleStreams();
    }, Math.max(10, Math.min(earliestRemaining, 60_000)));
  };

  const releaseStream = (stream: ActiveStream) => {
    if (stream.fetchingHeaders) {
      stream.fetchingHeaders = false;
      activeInFlight = Math.max(0, activeInFlight - 1);
    }
    if (stream.unackedBytes > 0) {
      queuedBytes = Math.max(0, queuedBytes - stream.unackedBytes);
      stream.unackedBytes = 0;
    }
    if (stream.reader) {
      const r = stream.reader;
      stream.reader = null;
      void r.cancel().catch(() => {});
    }
    stream.pending = null;
    streams.delete(stream.id);
    if (streams.size === 0) clearSweepTimer();
    emitProgress();
  };

  const sweepIdleStreams = () => {
    if (destroyed || streams.size === 0) return;
    const now = Date.now();
    const expired: Array<{ id: number; message: string }> = [];
    for (const stream of streams.values()) {
      const limit = stream.fetchingHeaders ? limits.requestTimeoutMs : limits.idleStreamTimeoutMs;
      if (!Number.isFinite(limit) || limit <= 0) continue;
      if (now - stream.lastActivityAt >= limit) {
        expired.push({
          id: stream.id,
          message: stream.fetchingHeaders ? "Request timeout" : "Stream idle timeout",
        });
      }
    }
    for (const item of expired) {
      const stream = streams.get(item.id);
      if (!stream || stream.aborted) continue;
      stream.aborted = true;
      stream.abortController.abort();
      emitError(stream, 504, "timeout", item.message);
      releaseStream(stream);
      sendError(item.id, 504, item.message);
    }
    drainPendingReqs();
    pumpAll();
    scheduleSweep();
  };

  const abortStream = (id: number) => {
    if (pendingReqIds.has(id)) {
      pendingReqIds.delete(id);
      const idx = pendingReqs.findIndex((item) => item.id === id);
      if (idx >= 0) pendingReqs.splice(idx, 1);
      return;
    }
    const stream = streams.get(id);
    if (!stream || stream.aborted) return;
    stream.aborted = true;
    stream.abortController.abort();
    if (stream.reqTotal !== null) {
      const remaining = Math.max(0, stream.reqTotal - stream.reqLoaded);
      totalKnownBytes = Math.max(0, totalKnownBytes - remaining);
      stream.reqTotal = stream.reqLoaded;
    }
    releaseStream(stream);
    drainPendingReqs();
    pumpAll();
    scheduleSweep();
  };

  const sendChunkSlice = (stream: ActiveStream, data: Uint8Array, availableGlobal: number): boolean => {
    const sendLen = Math.min(data.byteLength, stream.creditBytes, limits.maxChunkBytes, availableGlobal);
    if (sendLen <= 0) return false;

    let toSend: Uint8Array;
    if (sendLen === data.byteLength) {
      toSend = data;
      stream.pending = null;
    } else {
      toSend = data.slice(0, sendLen);
      stream.pending = data.slice(sendLen);
    }

    const buf = toTightArrayBuffer(toSend);
    stream.creditBytes -= sendLen;
    stream.unackedBytes += sendLen;
    stream.lastActivityAt = Date.now();
    queuedBytes += sendLen;
    postSafe({ op: "chunk", id: stream.id, buf }, [buf]);
    return true;
  };

  const pumpStream = (stream: ActiveStream) => {
    if (destroyed || stream.aborted || stream.done || !stream.reader) return;
    if (stream.reading) return;

    while (!destroyed && !stream.aborted && !stream.done && stream.reader) {
      const availableGlobal = limits.maxQueuedBytes - queuedBytes;
      if (stream.creditBytes <= 0 || availableGlobal <= 0) return;

      if (stream.pending && stream.pending.byteLength > 0) {
        if (!sendChunkSlice(stream, stream.pending, availableGlobal)) return;
        continue;
      }

      const reader = stream.reader;
      stream.reading = true;
      void reader.read().then(
        (res) => {
          stream.reading = false;
          if (destroyed || stream.aborted || stream.reader !== reader) return;
          stream.lastActivityAt = Date.now();
          if (res.done) {
            stream.done = true;
            const sid = stream.id;
            releaseStream(stream);
            postSafe({ op: "end", id: sid });
            drainPendingReqs();
            pumpAll();
            scheduleSweep();
            return;
          }
          const value = res.value;
          if (!(value instanceof Uint8Array) || value.byteLength === 0) {
            pumpStream(stream);
            return;
          }
          stream.chunkBytes += value.byteLength;
          if (!accountStreamBytes(stream)) return;
          const avail = limits.maxQueuedBytes - queuedBytes;
          if (stream.creditBytes <= 0 || avail <= 0) {
            stream.pending = value;
            return;
          }
          if (!sendChunkSlice(stream, value, avail)) {
            stream.pending = value;
            return;
          }
          pumpStream(stream);
        },
        () => {
          stream.reading = false;
          if (destroyed || stream.aborted || stream.reader !== reader) return;
          const sid = stream.id;
          emitError(stream, 502, "stream", "Stream error");
          releaseStream(stream);
          sendError(sid, 502, "Stream error");
          drainPendingReqs();
          pumpAll();
          scheduleSweep();
        },
      );
      return;
    }
  };

  const pumpAll = () => {
    if (destroyed) return;
    for (const stream of streams.values()) {
      pumpStream(stream);
    }
  };

  const startReq = (req: PendingReq) => {
    if (destroyed || sessionLimitExceeded) return;
    const { id, method, path, range: parsedRange } = req;
    const abortController = new AbortController();
    const now = Date.now();
    const stream: ActiveStream = {
      id,
      path,
      abortController,
      aborted: false,
      fetchingHeaders: true,
      reader: null,
      pending: null,
      creditBytes: 0,
      unackedBytes: 0,
      reading: false,
      done: false,
      reqLoaded: 0,
      chunkBytes: 0,
      budgetedBytes: 0,
      reqTotal: null,
      progressReported: 0,
      lastActivityAt: now,
    };
    streams.set(id, stream);
    activeInFlight += 1;
    emitProgress();
    scheduleSweep();

    const fetchOpts: TryRelayFetchOptions = {
      ...(method === "HEAD" ? { method: "HEAD" } : {}),
      signal: abortController.signal,
      onProgress: (loaded, total) => {
        if (destroyed || stream.aborted || sessionLimitExceeded) return;
        stream.lastActivityAt = Date.now();
        const delta = Math.max(0, loaded - stream.reqLoaded);
        stream.reqLoaded = Math.max(stream.reqLoaded, loaded);
        totalLoadedBytes += delta;
        if (total !== null && Number.isFinite(total) && total >= 0 && stream.reqTotal === null) {
          stream.reqTotal = total;
          totalKnownBytes += total;
        }
        stream.progressReported = loaded;
        if (!accountStreamBytes(stream)) return;
        emitProgress();
      },
    };
    if (parsedRange) fetchOpts.range = parsedRange;

    let promise: Promise<TryRelayFetchResponse>;
    try {
      promise = Promise.resolve(fetcher(path, fetchOpts));
    } catch {
      emitError(stream, 502, "fetch", "Asset fetch failed");
      releaseStream(stream);
      sendError(id, 502, "Asset fetch failed");
      drainPendingReqs();
      return;
    }

    void promise.then(
      (res) => {
        if (destroyed || stream.aborted) {
          void res?.body?.cancel().catch(() => {});
          return;
        }
        stream.lastActivityAt = Date.now();
        if (stream.fetchingHeaders) {
          stream.fetchingHeaders = false;
          activeInFlight = Math.max(0, activeInFlight - 1);
        }
        if (!res || typeof res.status !== "number" || !Number.isInteger(res.status) || res.status < 100 || res.status > 599) {
          void res?.body?.cancel().catch(() => {});
          emitError(stream, 502, "fetch", "Asset fetch failed");
          releaseStream(stream);
          sendError(id, 502, "Asset fetch failed");
          drainPendingReqs();
          return;
        }

        const headers = sanitizeResponseHeaders(res.headers, limits.maxHeaderValueLength);
        if (method === "GET" && (res.status === 200 || res.status === 206)) {
          let knownAssetSize = 0;
          if (res.status === 206) {
            const cr = headers["content-range"];
            const crMatch = cr ? /^bytes\s+\d+-\d+\/(\d+)$/i.exec(cr.trim()) : null;
            if (crMatch) {
              const parsed = Number(crMatch[1]);
              if (Number.isSafeInteger(parsed) && parsed > 0) knownAssetSize = parsed;
            }
          } else {
            const cl = headers["content-length"];
            if (cl && /^\d+$/.test(cl)) {
              const parsed = Number(cl);
              if (Number.isSafeInteger(parsed) && parsed > 0) knownAssetSize = parsed;
            }
          }
          if (knownAssetSize > 0) {
            const stat = getPathStat(pathKeyFor(path));
            if (knownAssetSize > stat.maxKnownSize) {
              discoveredBuildSize += knownAssetSize - stat.maxKnownSize;
              stat.maxKnownSize = knownAssetSize;
            }
            if (!checkPathRepeatLimit(stream)) {
              void res.body?.cancel().catch(() => {});
              return;
            }
          }
        }
        if (stream.reqTotal === null && method === "GET" && (res.status === 200 || res.status === 206)) {
          const cl = headers["content-length"];
          if (cl && /^\d+$/.test(cl)) {
            const parsed = Number(cl);
            if (Number.isSafeInteger(parsed) && parsed >= 0) {
              stream.reqTotal = parsed;
              totalKnownBytes += parsed;
            }
          } else if (res.status === 200) {
            hasUnknownTotal = true;
          }
        }

        const canHaveBody = method === "GET" && res.status !== 204 && res.status !== 304 && res.body !== null;
        if (!canHaveBody) {
          if (res.body) void res.body.cancel().catch(() => {});
          releaseStream(stream);
          postSafe({ op: "res", id, status: res.status, headers, hasBody: false });
          drainPendingReqs();
          return;
        }

        try {
          stream.reader = res.body!.getReader();
        } catch {
          void res.body?.cancel().catch(() => {});
          emitError(stream, 502, "fetch", safeStatusErrorMessage(502));
          releaseStream(stream);
          sendError(id, 502, safeStatusErrorMessage(502));
          drainPendingReqs();
          return;
        }

        postSafe({ op: "res", id, status: res.status, headers, hasBody: true });
        emitProgress();
        drainPendingReqs();
        scheduleSweep();
      },
      () => {
        if (destroyed || stream.aborted) return;
        emitError(stream, 502, "fetch", "Asset fetch failed");
        releaseStream(stream);
        sendError(id, 502, "Asset fetch failed");
        drainPendingReqs();
      },
    );
  };

  const drainPendingReqs = () => {
    if (destroyed || sessionLimitExceeded) return;
    while (
      pendingReqs.length > 0 &&
      activeInFlight < limits.maxInFlight &&
      streams.size < limits.maxOpenStreams
    ) {
      // Remove any queued requests whose path was blocked before checking rate budget.
      let blockedIdx = -1;
      for (let i = 0; i < pendingReqs.length; i += 1) {
        if (blockedPaths.has(pathKeyFor(pendingReqs[i].path))) {
          blockedIdx = i;
          break;
        }
      }
      if (blockedIdx >= 0) {
        const [blocked] = pendingReqs.splice(blockedIdx, 1);
        pendingReqIds.delete(blocked.id);
        sendError(blocked.id, 429, "Download limit reached");
        continue;
      }

      const now = Date.now();
      const delayMs = rateLimitDelayMs(now);
      if (delayMs > 0) {
        scheduleRateLimitDrain(delayMs);
        break;
      }

      // Fair dequeue: keep distinct paths FIFO, avoid back-to-back starvation from one repeated path.
      let pickIdx = 0;
      if (lastDequeuedPathKey !== null && pendingReqs.length > 1 && pathKeyFor(pendingReqs[0].path) === lastDequeuedPathKey) {
        const alt = pendingReqs.findIndex((item) => pathKeyFor(item.path) !== lastDequeuedPathKey);
        if (alt > 0) pickIdx = alt;
      }
      const [next] = pendingReqs.splice(pickIdx, 1);
      pendingReqIds.delete(next.id);
      lastDequeuedPathKey = pathKeyFor(next.path);
      requestTimestamps.push(now);
      startReq(next);
    }
    if (pendingReqs.length === 0) clearRateLimitTimer();
  };

  const handleReq = (msg: Record<string, unknown>, id: number) => {
    if (streams.has(id) || pendingReqIds.has(id)) {
      sendError(id, 400, "Duplicate request id");
      return;
    }
    const method = msg.method;
    if (method !== "GET" && method !== "HEAD") {
      sendError(id, 405, "Method not allowed");
      return;
    }
    const path = msg.path;
    if (!isValidRelayAssetPath(path, limits.maxPathLength)) {
      sendError(id, 400, "Invalid path");
      return;
    }
    const parsedRange = parseValidRange(msg.range);
    if (parsedRange === "invalid") {
      sendError(id, 400, "Invalid range");
      return;
    }
    if (sessionLimitExceeded || blockedPaths.has(pathKeyFor(path))) {
      sendError(id, 429, "Download limit reached");
      return;
    }

    const req: PendingReq = { id, method, path, range: parsedRange };
    const now = Date.now();
    const rateDelay = rateLimitDelayMs(now);
    if (
      pendingReqs.length > 0 ||
      activeInFlight >= limits.maxInFlight ||
      streams.size >= limits.maxOpenStreams ||
      rateDelay > 0
    ) {
      if (pendingReqs.length >= limits.maxPendingRequests) {
        sendError(id, 429, "Too many requests");
        return;
      }
      pendingReqs.push(req);
      pendingReqIds.add(id);
      if (rateDelay > 0) scheduleRateLimitDrain(rateDelay);
      drainPendingReqs();
      emitProgress();
      scheduleSweep();
      return;
    }

    lastDequeuedPathKey = pathKeyFor(req.path);
    requestTimestamps.push(now);
    startReq(req);
  };

  const handlePull = (msg: Record<string, unknown>, id: number) => {
    const stream = streams.get(id);
    if (!stream || stream.aborted || stream.done) return;
    const bytes = msg.bytes;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) return;
    stream.lastActivityAt = Date.now();
    const grant = Math.min(bytes, limits.maxStreamWindowBytes);
    stream.creditBytes = Math.min(limits.maxStreamWindowBytes, stream.creditBytes + grant);
    pumpStream(stream);
    scheduleSweep();
  };

  const handleAck = (msg: Record<string, unknown>, id: number) => {
    const stream = streams.get(id);
    if (!stream || stream.aborted) return;
    const bytes = msg.bytes;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) return;
    stream.lastActivityAt = Date.now();
    const release = Math.min(bytes, stream.unackedBytes);
    if (release <= 0) return;
    stream.unackedBytes -= release;
    queuedBytes = Math.max(0, queuedBytes - release);
    pumpAll();
    scheduleSweep();
  };

  port.onmessage = (ev: MessageEvent) => {
    if (destroyed) return;
    const data: unknown = ev?.data;
    if (!isPlainObject(data)) return;
    const op = data.op;
    if (op !== "req" && op !== "pull" && op !== "ack" && op !== "abort") return;
    const id = data.id;
    if (!isValidRequestId(id)) return;

    if (op === "req") handleReq(data, id);
    else if (op === "pull") handlePull(data, id);
    else if (op === "ack") handleAck(data, id);
    else if (op === "abort") abortStream(id);
  };

  if (typeof port.start === "function") port.start();

  // Single init: transfer port2 strictly once to the bound iframe window.
  // Opaque-origin sandboxed iframes have no origin string, so targetOrigin must be "*".
  targetWindow.postMessage({ [TRY_RELAY_INIT_MESSAGE]: 1 }, "*", [channel.port2]);

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    clearSweepTimer();
    clearRateLimitTimer();
    port.onmessage = null;
    pendingReqs.length = 0;
    pendingReqIds.clear();
    for (const stream of [...streams.values()]) {
      stream.aborted = true;
      stream.abortController.abort();
      if (stream.reader) {
        const r = stream.reader;
        stream.reader = null;
        void r.cancel().catch(() => {});
      }
      stream.pending = null;
    }
    streams.clear();
    activeInFlight = 0;
    queuedBytes = 0;
    try {
      port.close();
    } catch {
      // Ignore already-closed port.
    }
  };

  const getStats = (): TryRelayBridgeStats => ({
    activeRequests: activeInFlight,
    openStreams: streams.size,
    pendingRequests: pendingReqs.length,
    queuedBytes,
    loadedBytes: totalLoadedBytes,
    totalBytes: hasUnknownTotal || totalKnownBytes === 0 ? null : totalKnownBytes,
    destroyed,
  });

  return { destroy, getStats };
}
