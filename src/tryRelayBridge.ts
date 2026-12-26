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

export interface TryRelayFetchRange {
  start: number;
  end: number;
}

export interface TryRelayFetchOptions {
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
  maxQueuedBytes?: number;
  maxStreamWindowBytes?: number;
  maxChunkBytes?: number;
  maxHeaderValueLength?: number;
}

export interface TryRelayBridgeProgress {
  loadedBytes: number;
  totalBytes: number | null;
  activeRequests: number;
  openStreams: number;
}

export interface TryRelayBridgeStats {
  activeRequests: number;
  openStreams: number;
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
  onProgress?: (progress: TryRelayBridgeProgress) => void;
  limits?: TryRelayBridgeLimits;
  MessageChannelImpl?: new () => MessageChannel;
}

export interface TryRelayBridge {
  destroy(): void;
  getStats(): TryRelayBridgeStats;
}

export const TRY_RELAY_INIT_MESSAGE = "vsTryRelayInit" as const;

export const DEFAULT_BRIDGE_LIMITS = {
  maxPathLength: 1024,
  maxInFlight: 16,
  maxOpenStreams: 12,
  maxQueuedBytes: 2 * 1024 * 1024, // 2 MiB global unacked cap across all open streams
  maxStreamWindowBytes: 512 * 1024, // 512 KiB max credit window per stream
  maxChunkBytes: 256 * 1024, // 256 KiB max transferred chunk per postMessage
  maxHeaderValueLength: 512,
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
  "content-encoding",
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
  reqTotal: number | null;
  progressReported: number;
}

/**
 * Create a parent-side bridge that transfers one MessagePort to `targetWindow` and serves
 * validated asset requests for a single build via `fetcher`.
 */
export function createTryRelayBridge(options: TryRelayBridgeOptions): TryRelayBridge {
  const {
    targetWindow,
    fetcher,
    onProgress,
    limits: rawLimits,
    MessageChannelImpl = MessageChannel,
  } = options;

  const limits = {
    maxPathLength: rawLimits?.maxPathLength ?? DEFAULT_BRIDGE_LIMITS.maxPathLength,
    maxInFlight: rawLimits?.maxInFlight ?? DEFAULT_BRIDGE_LIMITS.maxInFlight,
    maxOpenStreams: rawLimits?.maxOpenStreams ?? DEFAULT_BRIDGE_LIMITS.maxOpenStreams,
    maxQueuedBytes: rawLimits?.maxQueuedBytes ?? DEFAULT_BRIDGE_LIMITS.maxQueuedBytes,
    maxStreamWindowBytes: rawLimits?.maxStreamWindowBytes ?? DEFAULT_BRIDGE_LIMITS.maxStreamWindowBytes,
    maxChunkBytes: rawLimits?.maxChunkBytes ?? DEFAULT_BRIDGE_LIMITS.maxChunkBytes,
    maxHeaderValueLength: rawLimits?.maxHeaderValueLength ?? DEFAULT_BRIDGE_LIMITS.maxHeaderValueLength,
  };

  const channel = new MessageChannelImpl();
  const port = channel.port1;
  const streams = new Map<number, ActiveStream>();

  let destroyed = false;
  let activeInFlight = 0;
  let queuedBytes = 0;
  let totalLoadedBytes = 0;
  let totalKnownBytes = 0;
  let hasUnknownTotal = false;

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
    });
  };

  const sendError = (id: number, status: number, message: string) => {
    postSafe({ op: "err", id, status, message });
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
    emitProgress();
  };

  const abortStream = (id: number) => {
    const stream = streams.get(id);
    if (!stream || stream.aborted) return;
    stream.aborted = true;
    stream.abortController.abort();
    releaseStream(stream);
    pumpAll();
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
          if (res.done) {
            stream.done = true;
            const sid = stream.id;
            releaseStream(stream);
            postSafe({ op: "end", id: sid });
            pumpAll();
            return;
          }
          const value = res.value;
          if (!(value instanceof Uint8Array) || value.byteLength === 0) {
            pumpStream(stream);
            return;
          }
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
          releaseStream(stream);
          sendError(sid, 502, "Stream error");
          pumpAll();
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

  const handleReq = (msg: Record<string, unknown>, id: number) => {
    if (streams.has(id)) {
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
    if (activeInFlight >= limits.maxInFlight || streams.size >= limits.maxOpenStreams) {
      sendError(id, 429, "Too many requests");
      return;
    }

    const abortController = new AbortController();
    const stream: ActiveStream = {
      id,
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
      reqTotal: null,
      progressReported: 0,
    };
    streams.set(id, stream);
    activeInFlight += 1;
    emitProgress();

    const fetchOpts: TryRelayFetchOptions = {
      signal: abortController.signal,
      onProgress: (loaded, total) => {
        if (destroyed || stream.aborted) return;
        const delta = Math.max(0, loaded - stream.reqLoaded);
        stream.reqLoaded = Math.max(stream.reqLoaded, loaded);
        totalLoadedBytes += delta;
        if (total !== null && Number.isFinite(total) && total >= 0 && stream.reqTotal === null) {
          stream.reqTotal = total;
          totalKnownBytes += total;
        }
        stream.progressReported = loaded;
        emitProgress();
      },
    };
    if (parsedRange) fetchOpts.range = parsedRange;

    let promise: Promise<TryRelayFetchResponse>;
    try {
      promise = Promise.resolve(fetcher(path, fetchOpts));
    } catch {
      releaseStream(stream);
      sendError(id, 502, "Asset fetch failed");
      return;
    }

    void promise.then(
      (res) => {
        if (destroyed || stream.aborted) {
          void res?.body?.cancel().catch(() => {});
          return;
        }
        if (stream.fetchingHeaders) {
          stream.fetchingHeaders = false;
          activeInFlight = Math.max(0, activeInFlight - 1);
        }
        if (!res || typeof res.status !== "number" || !Number.isInteger(res.status) || res.status < 100 || res.status > 599) {
          void res?.body?.cancel().catch(() => {});
          releaseStream(stream);
          sendError(id, 502, "Asset fetch failed");
          return;
        }

        const headers = sanitizeResponseHeaders(res.headers, limits.maxHeaderValueLength);
        if (stream.reqTotal === null) {
          const cl = headers["content-length"];
          if (cl && /^\d+$/.test(cl)) {
            const parsed = Number(cl);
            if (Number.isSafeInteger(parsed) && parsed >= 0) {
              stream.reqTotal = parsed;
              totalKnownBytes += parsed;
            }
          } else if (method === "GET" && res.status === 200) {
            hasUnknownTotal = true;
          }
        }

        const canHaveBody = method === "GET" && res.status !== 204 && res.status !== 304 && res.body !== null;
        if (!canHaveBody) {
          if (res.body) void res.body.cancel().catch(() => {});
          releaseStream(stream);
          postSafe({ op: "res", id, status: res.status, headers, hasBody: false });
          return;
        }

        try {
          stream.reader = res.body!.getReader();
        } catch {
          void res.body?.cancel().catch(() => {});
          releaseStream(stream);
          sendError(id, 502, safeStatusErrorMessage(502));
          return;
        }

        postSafe({ op: "res", id, status: res.status, headers, hasBody: true });
        emitProgress();
      },
      () => {
        if (destroyed || stream.aborted) return;
        releaseStream(stream);
        sendError(id, 502, "Asset fetch failed");
      },
    );
  };

  const handlePull = (msg: Record<string, unknown>, id: number) => {
    const stream = streams.get(id);
    if (!stream || stream.aborted || stream.done) return;
    const bytes = msg.bytes;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) return;
    const grant = Math.min(bytes, limits.maxStreamWindowBytes);
    stream.creditBytes = Math.min(limits.maxStreamWindowBytes, stream.creditBytes + grant);
    pumpStream(stream);
  };

  const handleAck = (msg: Record<string, unknown>, id: number) => {
    const stream = streams.get(id);
    if (!stream || stream.aborted) return;
    const bytes = msg.bytes;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) return;
    const release = Math.min(bytes, stream.unackedBytes);
    if (release <= 0) return;
    stream.unackedBytes -= release;
    queuedBytes = Math.max(0, queuedBytes - release);
    pumpAll();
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
    port.onmessage = null;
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
    queuedBytes,
    loadedBytes: totalLoadedBytes,
    totalBytes: hasUnknownTotal || totalKnownBytes === 0 ? null : totalKnownBytes,
    destroyed,
  });

  return { destroy, getStats };
}
