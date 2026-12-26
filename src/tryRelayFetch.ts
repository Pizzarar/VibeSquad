// Pure Range-sliced streaming fetcher for remote Try builds over the E2EE relay.
// Enforces strict build-relative path confinement, paced pull()-driven slicing (at most 2 in flight per stream),
// optional shared fair request queuing across streams, abort cancellation, and header-based consistency checks
// across slices (rejects if ETag, Last-Modified, or total length changes between slices; cannot detect same-size
// in-place overwrites if those headers do not change).

export const DEFAULT_SLICE_BYTES = 512 * 1024;
export const MAX_SLICE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_RELAY_REQUESTS = 6;
const MAX_IN_FLIGHT = 2;

export type TryRelayFetchMethod = "GET" | "HEAD";
export type TryRelayFetchRange = { start: number; end?: number };

export type TryRelayFetchOptions = {
  method?: TryRelayFetchMethod;
  range?: TryRelayFetchRange;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number | null) => void;
};

export type TryRelayFetchResponse = {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array> | null;
};

export type TryRelayFetchFn = (path: string, opts?: TryRelayFetchOptions) => Promise<TryRelayFetchResponse>;

export type TryRelayRequestQueueStats = {
  active: number;
  queued: number;
  maxConcurrent: number;
  maxObservedActive: number;
};

export type TryRelayRequestQueue = {
  acquire(streamKey: string, signal?: AbortSignal): Promise<() => void>;
  run<T>(streamKey: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T>;
  getStats(): TryRelayRequestQueueStats;
};

export type CreateTryRelayFetchConfig = {
  fetch: typeof globalThis.fetch;
  basePath: string;
  sliceBytes?: number;
  requestQueue?: TryRelayRequestQueue;
};

const TRY_FRAME_BASE_PATH_RE = /^\/__vibesquad\/try-frame\/([A-Za-z0-9_-]{24,64})\/?$/;

const CTRL_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const CONTENT_RANGE_RE = /^bytes (\d+)-(\d+)\/(\d+)$/i;
const UNSATISFIED_RANGE_RE = /^bytes \*\/(\d+)$/i;
const ENCODED_HEX_RE = /%[0-9a-f]{2}/i;

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof DOMException === "function") return new DOMException("The operation was aborted.", "AbortError");
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function normalizeBasePath(raw: string): string {
  if (typeof raw !== "string") {
    throw new TypeError("invalid try relay base path");
  }
  const match = TRY_FRAME_BASE_PATH_RE.exec(raw);
  if (!match) {
    throw new TypeError("invalid try relay base path");
  }
  return `/__vibesquad/try-frame/${match[1]}`;
}

/**
 * Fair round-robin concurrency limiter shared across all streams and Range slices.
 * Ensures at most `maxConcurrent` real relay HTTP requests are in flight at once.
 */
export function createTryRelayRequestQueue(maxConcurrent: number = DEFAULT_MAX_RELAY_REQUESTS): TryRelayRequestQueue {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new TypeError("maxConcurrent must be a positive integer");
  }
  let active = 0;
  let queued = 0;
  let maxObservedActive = 0;
  const streamOrder: string[] = [];
  type Waiter = {
    grant: (release: () => void) => void;
    reject: (err: unknown) => void;
    cleanup: () => void;
    cancelled: boolean;
  };
  const queues = new Map<string, Waiter[]>();

  const makeRelease = (): (() => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
      dispatch();
    };
  };

  const removeStreamKey = (key: string) => {
    const idx = streamOrder.indexOf(key);
    if (idx >= 0) streamOrder.splice(idx, 1);
  };

  const dispatch = () => {
    while (active < maxConcurrent && streamOrder.length > 0) {
      const key = streamOrder.shift()!;
      const list = queues.get(key);
      if (!list || list.length === 0) {
        queues.delete(key);
        continue;
      }
      const waiter = list.shift()!;
      queued = Math.max(0, queued - 1);
      if (list.length > 0) {
        streamOrder.push(key);
      } else {
        queues.delete(key);
      }
      if (waiter.cancelled) continue;
      waiter.cleanup();
      active += 1;
      if (active > maxObservedActive) maxObservedActive = active;
      waiter.grant(makeRelease());
    }
  };

  const acquire = (streamKey: string, signal?: AbortSignal): Promise<() => void> => {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError(signal.reason));
    }
    if (active < maxConcurrent && queued === 0) {
      active += 1;
      if (active > maxObservedActive) maxObservedActive = active;
      return Promise.resolve(makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      let waiter!: Waiter;
      const onAbort = () => {
        if (waiter.cancelled) return;
        waiter.cancelled = true;
        waiter.cleanup();
        const list = queues.get(streamKey);
        if (list) {
          const i = list.indexOf(waiter);
          if (i >= 0) {
            list.splice(i, 1);
            queued = Math.max(0, queued - 1);
          }
          if (list.length === 0) {
            queues.delete(streamKey);
            removeStreamKey(streamKey);
          }
        }
        reject(makeAbortError(signal?.reason));
      };
      waiter = {
        grant: resolve,
        reject,
        cancelled: false,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      let list = queues.get(streamKey);
      if (!list) {
        list = [];
        queues.set(streamKey, list);
        streamOrder.push(streamKey);
      }
      list.push(waiter);
      queued += 1;
    });
  };

  const run = async <T>(streamKey: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> => {
    const release = await acquire(streamKey, signal);
    try {
      return await fn();
    } finally {
      release();
    }
  };

  return {
    acquire,
    run,
    getStats: () => ({ active, queued, maxConcurrent, maxObservedActive }),
  };
}

function validateAndEncodeRelPath(raw: string): string {
  if (typeof raw !== "string") throw new TypeError("invalid try relay path");
  if (raw === "") return "index.html";
  if (raw.startsWith("/") || raw.includes("//") || raw.includes("\\") || raw.includes("?") || raw.includes("#")) {
    throw new TypeError("invalid try relay path");
  }
  if (CTRL_RE.test(raw) || SCHEME_RE.test(raw)) {
    throw new TypeError("invalid try relay path");
  }
  const segs = raw.split("/");
  const encoded: string[] = [];
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") throw new TypeError("invalid try relay path");
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      throw new TypeError("invalid try relay path");
    }
    if (!decoded || decoded === "." || decoded === ".." || CTRL_RE.test(decoded) || decoded.includes("/") || decoded.includes("\\")) {
      throw new TypeError("invalid try relay path");
    }
    if (decoded !== seg && ENCODED_HEX_RE.test(decoded)) {
      throw new TypeError("invalid try relay path");
    }
    encoded.push(encodeURIComponent(decoded));
  }
  return encoded.join("/");
}

function validateRange(range: TryRelayFetchRange | undefined): { start: number; end?: number } | null {
  if (range === undefined) return null;
  if (!range || typeof range !== "object") throw new TypeError("invalid range option");
  const { start, end } = range;
  if (!Number.isSafeInteger(start) || start < 0) throw new TypeError("invalid range start");
  if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) throw new TypeError("invalid range end");
  return { start, end };
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    // fetch() already transparently decodes compressed bodies; forwarding content-encoding corrupts consumers.
    if (lower === "content-encoding") return;
    out[lower] = value;
  });
  return out;
}

function parseContentLength(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

type ContentRangeInfo = { start: number; end: number; total: number };

function parseContentRange(raw: string | null): ContentRangeInfo | null {
  if (typeof raw !== "string") return null;
  const m = CONTENT_RANGE_RE.exec(raw.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null;
  if (total <= 0 || start < 0 || end < start || end >= total) return null;
  return { start, end, total };
}

function parseUnsatisfiedTotal(raw: string | null): number | null {
  if (typeof raw !== "string") return null;
  const m = UNSATISFIED_RANGE_RE.exec(raw.trim());
  if (!m) return null;
  const total = Number(m[1]);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

function cancelBodyQuietly(body: ReadableStream<Uint8Array> | null): void {
  if (!body) return;
  try {
    void body.cancel().catch(() => {});
  } catch {
    // body may already be locked or disturbed
  }
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

async function readExactSlice(
  body: ReadableStream<Uint8Array> | null,
  expectedLen: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (signal.aborted) {
    cancelBodyQuietly(body);
    throw makeAbortError(signal.reason);
  }
  if (!body) {
    throw new Error("try relay slice body missing");
  }
  const reader = body.getReader();
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let got = 0;
  try {
    for (;;) {
      if (signal.aborted) throw makeAbortError(signal.reason);
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      got += value.byteLength;
      if (got > expectedLen) {
        void reader.cancel().catch(() => {});
        throw new Error("try relay slice exceeded Content-Range length");
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore if already cancelled/closed
    }
  }
  if (signal.aborted) throw makeAbortError(signal.reason);
  if (got !== expectedLen) {
    throw new Error(`try relay slice truncated (expected ${expectedLen} bytes, got ${got})`);
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(expectedLen);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function safeNotify(onProgress: TryRelayFetchOptions["onProgress"], loaded: number, total: number | null): void {
  if (!onProgress) return;
  try {
    onProgress(loaded, total);
  } catch {
    // never let progress callbacks break stream cleanup
  }
}

function linkAbortController(parent?: AbortSignal): { controller: AbortController; detach: () => void } {
  const controller = new AbortController();
  if (!parent) return { controller, detach: () => {} };
  if (parent.aborted) {
    controller.abort(makeAbortError(parent.reason));
    return { controller, detach: () => {} };
  }
  const onAbort = () => controller.abort(makeAbortError(parent.reason));
  parent.addEventListener("abort", onAbort, { once: true });
  return { controller, detach: () => parent.removeEventListener("abort", onAbort) };
}

function trackFullBody(
  res: Response,
  expectedLength: number | null,
  signal: AbortSignal | undefined,
  onProgress: TryRelayFetchOptions["onProgress"],
  onRelease?: () => void,
): ReadableStream<Uint8Array> {
  const { controller: streamAbort, detach } = linkAbortController(signal);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let loaded = 0;
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    detach();
    try {
      reader?.releaseLock();
    } catch {
      // ignore
    }
    reader = null;
    onRelease?.();
  };
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      if (streamAbort.signal.aborted) {
        cancelBodyQuietly(res.body);
        finish();
        ctrl.error(makeAbortError(streamAbort.signal.reason));
        return;
      }
      streamAbort.signal.addEventListener(
        "abort",
        () => {
          if (closed) return;
          void reader?.cancel(streamAbort.signal.reason).catch(() => {});
          if (!reader) cancelBodyQuietly(res.body);
          finish();
          try {
            ctrl.error(makeAbortError(streamAbort.signal.reason));
          } catch {
            // already errored/closed
          }
        },
        { once: true },
      );
      if (!res.body) {
        if (expectedLength !== null && expectedLength > 0) {
          finish();
          ctrl.error(new Error("try relay response body missing"));
          return;
        }
        safeNotify(onProgress, 0, expectedLength ?? 0);
        finish();
        ctrl.close();
        return;
      }
      reader = res.body.getReader();
    },
    async pull(ctrl) {
      if (closed || !reader) return;
      try {
        const { value, done } = await reader.read();
        if (closed) return;
        if (done) {
          if (expectedLength !== null && loaded !== expectedLength) {
            const err = new Error(`try relay response length mismatch (expected ${expectedLength} bytes, got ${loaded})`);
            finish();
            ctrl.error(err);
            return;
          }
          if (loaded === 0) safeNotify(onProgress, 0, expectedLength ?? 0);
          finish();
          ctrl.close();
          return;
        }
        if (value && value.byteLength > 0) {
          loaded += value.byteLength;
          if (expectedLength !== null && loaded > expectedLength) {
            void reader.cancel().catch(() => {});
            const err = new Error("try relay response exceeded Content-Length");
            finish();
            ctrl.error(err);
            return;
          }
          ctrl.enqueue(value);
          safeNotify(onProgress, loaded, expectedLength);
        }
      } catch (err) {
        if (closed) return;
        finish();
        ctrl.error(err);
      }
    },
    cancel(reason) {
      const r = reader;
      streamAbort.abort(makeAbortError(reason));
      if (r) return r.cancel(reason).catch(() => {});
      cancelBodyQuietly(res.body);
    },
  });
}

type SliceJob = {
  meta: Promise<ContentRangeInfo>;
  bytes: Promise<Uint8Array>;
};

export function createTryRelayFetch({
  fetch: fetchImpl,
  basePath,
  sliceBytes = DEFAULT_SLICE_BYTES,
  requestQueue,
}: CreateTryRelayFetchConfig): TryRelayFetchFn {
  if (typeof fetchImpl !== "function") throw new TypeError("createTryRelayFetch requires a fetch function");
  const normalizedBase = normalizeBasePath(basePath);
  if (!Number.isSafeInteger(sliceBytes) || sliceBytes < 1 || sliceBytes > MAX_SLICE_BYTES) {
    throw new TypeError(`sliceBytes must be an integer between 1 and ${MAX_SLICE_BYTES}`);
  }
  let nextStreamSeq = 1;

  return async function tryRelayFetch(path: string, opts?: TryRelayFetchOptions): Promise<TryRelayFetchResponse> {
    const encodedPath = validateAndEncodeRelPath(path);
    const method: TryRelayFetchMethod = opts?.method === "HEAD" ? "HEAD" : "GET";
    const requestedRange = method === "HEAD" ? null : validateRange(opts?.range);
    const signal = opts?.signal;
    const onProgress = opts?.onProgress;
    const streamKey = `s${nextStreamSeq++}:${encodedPath}`;

    if (signal?.aborted) {
      throw makeAbortError(signal.reason);
    }

    const url = `${normalizedBase}/${encodedPath}`;
    if (!url.startsWith(`${normalizedBase}/`)) {
      throw new TypeError("invalid try relay path");
    }

    const { controller: streamAbort, detach } = linkAbortController(signal);
    const detachOnFailure = (err: unknown): never => {
      detach();
      throw err;
    };

    const acquireSlot = async (): Promise<() => void> => {
      if (!requestQueue) return () => {};
      return requestQueue.acquire(streamKey, streamAbort.signal);
    };

    // Pass HEAD through directly instead of issuing a 512 KiB Range GET.
    if (method === "HEAD") {
      let releaseSlot = () => {};
      try {
        releaseSlot = await acquireSlot();
        const headRes = await fetchImpl(url, {
          method: "HEAD",
          signal: streamAbort.signal,
        });
        const headers = headersToRecord(headRes.headers);
        cancelBodyQuietly(headRes.body);
        detach();
        return { status: headRes.status, headers, body: null };
      } catch (err) {
        return detachOnFailure(err);
      } finally {
        releaseSlot();
      }
    }

    const isFullRequest = requestedRange === null;
    const reqStart = requestedRange ? requestedRange.start : 0;
    const reqEnd = requestedRange?.end;
    const firstSliceEnd = reqEnd !== undefined ? Math.min(reqEnd, reqStart + sliceBytes - 1) : reqStart + sliceBytes - 1;

    let firstSlotRelease = () => {};
    let firstRes: Response;
    try {
      firstSlotRelease = await acquireSlot();
      firstRes = await fetchImpl(url, {
        method: "GET",
        headers: { range: `bytes=${reqStart}-${firstSliceEnd}` },
        signal: streamAbort.signal,
      });
    } catch (err) {
      firstSlotRelease();
      return detachOnFailure(err);
    }

    // Empty file handling: server/try-frame.mjs answers Range on a 0-byte file with 416 bytes */0.
    if (firstRes.status === 416 && isFullRequest && parseUnsatisfiedTotal(firstRes.headers.get("content-range")) === 0) {
      cancelBodyQuietly(firstRes.body);
      firstSlotRelease();
      let plainRelease = () => {};
      let plainRes: Response;
      try {
        plainRelease = await acquireSlot();
        plainRes = await fetchImpl(url, { method: "GET", signal: streamAbort.signal });
      } catch (err) {
        plainRelease();
        return detachOnFailure(err);
      }
      const plainHeaders = headersToRecord(plainRes.headers);
      if (plainRes.status !== 200) {
        plainRelease();
        detach();
        return { status: plainRes.status, headers: plainHeaders, body: plainRes.body };
      }
      const expectedLength = parseContentLength(plainRes.headers.get("content-length"));
      if (expectedLength === 0 && !plainRes.body) {
        plainRelease();
        safeNotify(onProgress, 0, 0);
        detach();
        return { status: 200, headers: plainHeaders, body: emptyStream() };
      }
      detach();
      return {
        status: 200,
        headers: plainHeaders,
        body: trackFullBody(plainRes, expectedLength, signal, onProgress, plainRelease),
      };
    }

    // Non-206 responses (e.g. server ignored Range with 200, or 204/304/403/404/416/500).
    if (firstRes.status !== 206) {
      const headers = headersToRecord(firstRes.headers);
      if (firstRes.status === 200) {
        const expectedLength = parseContentLength(firstRes.headers.get("content-length"));
        detach();
        return {
          status: 200,
          headers,
          body: trackFullBody(firstRes, expectedLength, signal, onProgress, firstSlotRelease),
        };
      }
      firstSlotRelease();
      detach();
      if (firstRes.status === 204 || firstRes.status === 304) {
        cancelBodyQuietly(firstRes.body);
        return { status: firstRes.status, headers, body: null };
      }
      return { status: firstRes.status, headers, body: firstRes.body };
    }

    // Validate the initial 206 Partial Content response.
    const firstRange = parseContentRange(firstRes.headers.get("content-range"));
    if (!firstRange) {
      cancelBodyQuietly(firstRes.body);
      firstSlotRelease();
      return detachOnFailure(new Error("try relay received invalid Content-Range header"));
    }
    if (firstRange.start !== reqStart) {
      cancelBodyQuietly(firstRes.body);
      firstSlotRelease();
      return detachOnFailure(new Error("try relay received mismatched Content-Range start"));
    }
    const maxAllowedEnd = reqEnd !== undefined ? Math.min(reqEnd, firstRange.total - 1) : firstRange.total - 1;
    if (firstRange.end > firstSliceEnd || firstRange.end > maxAllowedEnd) {
      cancelBodyQuietly(firstRes.body);
      firstSlotRelease();
      return detachOnFailure(new Error("try relay received mismatched Content-Range end"));
    }
    const firstContentLen = parseContentLength(firstRes.headers.get("content-length"));
    const firstExpectedLen = firstRange.end - firstRange.start + 1;
    if (firstContentLen !== null && firstContentLen !== firstExpectedLen) {
      cancelBodyQuietly(firstRes.body);
      firstSlotRelease();
      return detachOnFailure(new Error("try relay received mismatched Content-Length on 206 slice"));
    }

    const expectedTotal = firstRange.total;
    const expectedEtag = firstRes.headers.get("etag");
    const expectedLastModified = firstRes.headers.get("last-modified");
    const targetEnd = maxAllowedEnd;
    const expectedOutLength = targetEnd - reqStart + 1;

    const outHeaders = headersToRecord(firstRes.headers);
    if (isFullRequest) {
      delete outHeaders["content-range"];
      outHeaders["content-length"] = String(expectedOutLength);
    } else {
      outHeaders["content-range"] = `bytes ${reqStart}-${targetEnd}/${expectedTotal}`;
      outHeaders["content-length"] = String(expectedOutLength);
    }

    let inFlight = 0;
    const startSlice = (start: number): SliceJob => {
      const end = Math.min(targetEnd, start + sliceBytes - 1);
      inFlight++;
      let resolveMeta!: (m: ContentRangeInfo) => void;
      let rejectMeta!: (err: unknown) => void;
      const meta = new Promise<ContentRangeInfo>((res, rej) => {
        resolveMeta = res;
        rejectMeta = rej;
      });
      const bytes = (async () => {
        let sliceRelease = () => {};
        try {
          sliceRelease = await acquireSlot();
          const res = await fetchImpl(url, {
            method: "GET",
            headers: { range: `bytes=${start}-${end}` },
            signal: streamAbort.signal,
          });
          if (res.status !== 206) {
            cancelBodyQuietly(res.body);
            throw new Error(`try relay slice failed (expected 206, got ${res.status})`);
          }
          if (res.headers.get("etag") !== expectedEtag) {
            cancelBodyQuietly(res.body);
            throw new Error("try relay file changed between slices (etag mismatch)");
          }
          if (res.headers.get("last-modified") !== expectedLastModified) {
            cancelBodyQuietly(res.body);
            throw new Error("try relay file changed between slices (last-modified mismatch)");
          }
          const range = parseContentRange(res.headers.get("content-range"));
          if (!range) {
            cancelBodyQuietly(res.body);
            throw new Error("try relay received invalid Content-Range header");
          }
          if (range.total !== expectedTotal) {
            cancelBodyQuietly(res.body);
            throw new Error("try relay file changed between slices (length mismatch)");
          }
          if (range.start !== start) {
            cancelBodyQuietly(res.body);
            throw new Error("try relay received mismatched Content-Range start");
          }
          if (range.end > end) {
            cancelBodyQuietly(res.body);
            throw new Error("try relay received mismatched Content-Range end");
          }
          const cl = parseContentLength(res.headers.get("content-length"));
          const sliceLen = range.end - range.start + 1;
          if (cl !== null && cl !== sliceLen) {
            cancelBodyQuietly(res.body);
            throw new Error("try relay received mismatched Content-Length on 206 slice");
          }
          resolveMeta(range);
          return await readExactSlice(res.body, sliceLen, streamAbort.signal);
        } catch (err) {
          rejectMeta(err);
          throw err;
        } finally {
          sliceRelease();
          inFlight--;
        }
      })();
      // Prevent unhandled rejections if the stream aborts/errors while this slice is prefetched.
      meta.catch(() => {});
      bytes.catch(() => {});
      return { meta, bytes };
    };

    let current: SliceJob | null = null;
    let next: SliceJob | null = null;
    let loaded = 0;
    let closed = false;
    let firstConsumed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      detach();
    };

    const failStream = (ctrl: ReadableStreamDefaultController<Uint8Array>, err: unknown) => {
      if (closed) return;
      cleanup();
      if (!streamAbort.signal.aborted) streamAbort.abort(makeAbortError(err));
      try {
        ctrl.error(err);
      } catch {
        // already errored/closed
      }
    };

    const body = new ReadableStream<Uint8Array>(
      {
        start(ctrl) {
          if (streamAbort.signal.aborted) {
            cancelBodyQuietly(firstRes.body);
            firstSlotRelease();
            cleanup();
            ctrl.error(makeAbortError(streamAbort.signal.reason));
            return;
          }
          streamAbort.signal.addEventListener(
            "abort",
            () => {
              if (!firstConsumed) {
                cancelBodyQuietly(firstRes.body);
                firstSlotRelease();
              }
              if (closed) return;
              cleanup();
              try {
                ctrl.error(makeAbortError(streamAbort.signal.reason));
              } catch {
                // already errored/closed
              }
            },
            { once: true },
          );
        },
        async pull(ctrl) {
          if (closed) return;
          try {
            if (!firstConsumed) {
              firstConsumed = true;
              inFlight++;
              const firstBytesPromise = readExactSlice(firstRes.body, firstExpectedLen, streamAbort.signal).finally(() => {
                firstSlotRelease();
                inFlight--;
              });
              firstBytesPromise.catch(() => {});
              const nextOffset = firstRange.end + 1;
              if (nextOffset <= targetEnd && inFlight < MAX_IN_FLIGHT) {
                next = startSlice(nextOffset);
              }
              const chunk = await firstBytesPromise;
              if (closed) return;
              loaded += chunk.byteLength;
              ctrl.enqueue(chunk);
              safeNotify(onProgress, loaded, expectedOutLength);
              current = next;
              next = null;
              if (!current) {
                cleanup();
                ctrl.close();
              }
              return;
            }

            if (!current) {
              cleanup();
              ctrl.close();
              return;
            }

            const active = current;
            const activeMeta = await active.meta;
            if (closed) return;
            const nextOffset = activeMeta.end + 1;
            if (nextOffset <= targetEnd && !next && inFlight < MAX_IN_FLIGHT) {
              next = startSlice(nextOffset);
            }
            const chunk = await active.bytes;
            if (closed) return;
            loaded += chunk.byteLength;
            ctrl.enqueue(chunk);
            safeNotify(onProgress, loaded, expectedOutLength);
            current = next;
            next = null;
            if (!current) {
              cleanup();
              ctrl.close();
            }
          } catch (err) {
            failStream(ctrl, err);
          }
        },
        cancel(reason) {
          if (!firstConsumed) {
            cancelBodyQuietly(firstRes.body);
            firstSlotRelease();
          }
          cleanup();
          streamAbort.abort(makeAbortError(reason));
        },
      },
      { highWaterMark: 0 },
    );

    return {
      status: isFullRequest ? 200 : 206,
      headers: outHeaders,
      body,
    };
  };
}
