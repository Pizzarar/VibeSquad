// E5-R2 (idea-1460): the browser relay session. Once a pinned, authenticated RelayClient exists (remoteRelayConnect.ts),
// this shim routes the app's same-origin API traffic through the E2EE channel so src/runnerBridge.ts and <App /> run
// unchanged in a browser tab served by the relay host (or in the APK WebView after a relay pairing):
//  - window.fetch: same-origin /api/* and /__vibesquad/* go to client.fetch (an http frame inside the channel) and come
//    back as a standard Response; everything else (static assets, cross-origin) goes to the native fetch untouched.
//  - globalThis.EventSource: the same paths open a relayed stream (client.openWebSocket, which the host bridges to an
//    in-process GET, server/relay-tunnel.mjs createInProcessStreamBridge) and the SSE text is parsed into standard
//    open / message / error events with native readyState semantics.
//  - A dropped session (rekey, relay close, socket error) re-handshakes with bounded backoff. Reconnect goes through
//    resumeRelaySession, i.e. connectWithRelayLink with the STORED pin: the token is only ever sent after a handshake
//    pinned to the stored key for that exact relay id (E5_THREAT_MODEL.md §7 pin-store rule 2). A revoked token, a pin
//    mismatch or a host-key failure ends the session (onFatal) instead of retrying.
// Reversible: uninstall() puts the original fetch / EventSource back and closes the client.
// Kept type-erasable (no enums / parameter properties) so node tests can import it directly.
import { RelayAuthError, RelayPendingError, RelayRekeyError, type RelayClient, type RelayWebSocket } from "./remoteRelayTransport.ts";
import { connectWithRelayLink, relayConnectErrorMessage, type ConnectWithRelayLinkOptions, type RelayConnectResult } from "./remoteRelayConnect.ts";
import { relayPinFor, RelayPinMismatchError } from "./remoteSession.ts";

/** Path prefixes that exist only on the PC: the relay forwards exactly these (server/relay-tunnel.mjs RELAY_ALLOWED_ROOTS). */
export const RELAYED_PREFIXES = ["/api/", "/__vibesquad/"];

/**
 * The path + query to send through the relay for `input`, or null when the request is not ours to relay (cross-origin,
 * a static asset, a non-http URL). `origin` is the page's own origin.
 */
export function relayPathFor(input: string | URL, base: string): string | null {
  let u: URL;
  try {
    u = new URL(String(input), base);
  } catch {
    return null;
  }
  const own = new URL(base);
  if (u.origin !== own.origin) return null;
  if (!RELAYED_PREFIXES.some((p) => u.pathname.startsWith(p))) return null;
  return u.pathname + u.search;
}

// ---- SSE parsing (WHATWG "event stream interpretation") ------------------------------------------------------------------

export type SseEvent = { type: string; data: string; lastEventId: string };

/** Incremental SSE parser: feed text chunks in any split, get complete events. `onRetry` receives a `retry:` value. */
export function createSseParser(onEvent: (e: SseEvent) => void, onRetry?: (ms: number) => void) {
  let buf = "";
  let data: string[] = [];
  let type = "";
  let lastEventId = "";
  let first = true;
  let skipLf = false; // the previous chunk ended in \r: a \n at the start of this one is the rest of that CRLF
  const line = (l: string) => {
    if (l === "") {
      if (data.length) onEvent({ type: type || "message", data: data.join("\n"), lastEventId });
      data = [];
      type = "";
      return;
    }
    if (l.startsWith(":")) return;
    const i = l.indexOf(":");
    const field = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? "" : l.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") type = value;
    else if (field === "id") {
      if (!value.includes("\0")) lastEventId = value;
    } else if (field === "retry" && /^\d+$/.test(value)) onRetry?.(Number(value));
  };
  return {
    push(chunk: string) {
      if (skipLf && chunk) {
        if (chunk.charCodeAt(0) === 0x0a) chunk = chunk.slice(1);
        skipLf = false;
      }
      buf += chunk;
      if (first && buf.length) {
        if (buf.charCodeAt(0) === 0xfeff) buf = buf.slice(1);
        first = false;
      }
      for (;;) {
        const m = /\r\n|\r|\n/.exec(buf);
        if (!m) break;
        // A trailing \r ends its line now (no waiting for the next chunk); a \n opening the next chunk is then skipped.
        if (m[0] === "\r" && m.index === buf.length - 1) skipLf = true;
        line(buf.slice(0, m.index));
        buf = buf.slice(m.index + m[0].length);
      }
    },
  };
}

// ---- session reconnect ---------------------------------------------------------------------------------------------------

/** The session cannot continue (revoked, pin mismatch, host key failure, nothing stored): back to the pair screen. */
export class RelaySessionEndedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelaySessionEndedError";
  }
}

/** True for failures a retry cannot fix: crypto / pin / auth refusals. Transport errors and handshake timeouts are retryable. */
export function isFatalRelayError(e: unknown): boolean {
  if (e instanceof RelaySessionEndedError || e instanceof RelayPinMismatchError || e instanceof RelayPendingError) return true;
  if (e instanceof RelayAuthError) return !/did not answer|timed? ?out/i.test(String(e.message));
  return false;
}

/** Plain words for a session that ended; the pair screen shows this. */
export function relaySessionErrorMessage(e: unknown): string {
  if (e instanceof RelaySessionEndedError) return e.message;
  if (e instanceof RelayPendingError) return "This browser is still waiting for approval on the phone that made the code. Approve it there, then press Connect again.";
  if (e instanceof RelayAuthError && /token rejected/i.test(String(e.message))) {
    return "Your PC no longer accepts this browser (it was revoked or forgotten). Pair again with a new link from the PC or your phone.";
  }
  return relayConnectErrorMessage(e);
}

export type ResumeOptions = Pick<ConnectWithRelayLinkOptions, "connect" | "store" | "now">;

/**
 * Reconnects to relay host `relayId` with what this device stored for it: the STORED pin (key + endpoint) and the
 * stored token. Never reads a link. Resolves only with an authenticated, live session; a session that is still pending
 * approval is closed and reported as RelayPendingError.
 */
export async function resumeRelaySession(relayId: string, opts: ResumeOptions = {}): Promise<RelayConnectResult> {
  const store = opts.store === undefined ? ((globalThis as { localStorage?: Storage }).localStorage ?? null) : opts.store;
  const pin = relayPinFor(relayId, store);
  if (!pin) throw new RelaySessionEndedError("This browser has no saved pairing for that PC. Pair with a new link.");
  if (!pin.token && !pin.pendingToken) throw new RelaySessionEndedError("This browser is not paired with that PC yet. Pair with a new link.");
  // A code-less fragment built from the stored pin: connectWithRelayLink then runs the same checks a link gets (self-
  // certifying id, stored key wins) and authenticates with the stored token only after the pinned handshake.
  const r = await connectWithRelayLink({ hostId: pin.hostId, pub: pin.pubKey, relay: pin.endpoint, code: null }, { ...opts, store });
  if (r.pending) {
    r.client.close();
    throw new RelayPendingError();
  }
  return r;
}

// ---- the shim ------------------------------------------------------------------------------------------------------------

export type RelayShimState = "live" | "reconnecting";

export interface RelayShimOptions {
  client: RelayClient;
  /** Fresh authenticated client against the stored pin (resumeRelaySession). Throw a fatal error to end the session. */
  reconnect: () => Promise<RelayClient>;
  /** The session is over (fatal error or retries exhausted). The shim is already uninstalled when this runs. */
  onFatal?: (err: unknown) => void;
  onState?: (s: RelayShimState) => void;
  /** Defaults to globalThis. */
  win?: { fetch: typeof fetch; EventSource?: unknown; location: { href: string } };
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** Reconnect attempts before giving up (onFatal). */
  maxAttempts?: number;
  /** How long a request waits for a reconnect in progress before failing like a network error. */
  waitMs?: number;
}

export interface RelayShim {
  uninstall(): void;
  readonly state: RelayShimState;
}

const ES_CONNECTING = 0;
const ES_OPEN = 1;
const ES_CLOSED = 2;
const DEFAULT_SSE_RETRY_MS = 3000;

const netError = (why: string) => new TypeError(`Failed to fetch (relay: ${why})`);

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export function installRelayFetchShim(opts: RelayShimOptions): RelayShim {
  const win = (opts.win ?? globalThis) as { fetch: typeof fetch; EventSource?: unknown; location: { href: string } };
  const nativeFetch = win.fetch;
  const hadEventSource = Object.prototype.hasOwnProperty.call(win, "EventSource");
  const NativeEventSource = win.EventSource as (new (url: string | URL, init?: EventSourceInit) => EventSource) | undefined;
  const minBackoff = opts.minBackoffMs ?? 500;
  const maxBackoff = opts.maxBackoffMs ?? 15_000;
  const maxAttempts = opts.maxAttempts ?? 8;
  const waitMs = opts.waitMs ?? 30_000;

  let client: RelayClient | null = opts.client;
  let state: RelayShimState = "live";
  let ended = false;
  let reconnecting: Promise<RelayClient> | null = null;
  const sources = new Set<RelayEventSource>();

  const setState = (s: RelayShimState) => {
    if (state === s) return;
    state = s;
    opts.onState?.(s);
  };

  const end = (err: unknown) => {
    if (ended) return;
    shim.uninstall();
    opts.onFatal?.(err);
  };

  const watch = (c: RelayClient) => {
    c.onclose = (reason) => {
      if (ended || client !== c) return;
      client = null;
      recover(reason).catch(() => {}); // the outcome reaches the app through onState / onFatal
    };
  };

  async function recover(reason: unknown): Promise<RelayClient> {
    if (reconnecting) return reconnecting;
    setState("reconnecting");
    reconnecting = (async () => {
      let delay = reason instanceof RelayRekeyError ? 0 : minBackoff; // a rekey is routine: reconnect at once
      let last: unknown = reason;
      for (let attempt = 0; attempt < maxAttempts && !ended; attempt++) {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        if (ended) break;
        try {
          const c = await opts.reconnect();
          if (ended) {
            c.close();
            break;
          }
          client = c;
          watch(c);
          setState("live");
          return c;
        } catch (e) {
          last = e;
          if (isFatalRelayError(e)) {
            end(e);
            throw e;
          }
        }
        delay = Math.min(Math.max(delay * 2, minBackoff), maxBackoff);
      }
      const err = ended ? new RelaySessionEndedError("relay session closed") : last ?? new Error("relay unreachable");
      end(err);
      throw err;
    })();
    reconnecting.then(
      () => (reconnecting = null),
      () => (reconnecting = null),
    );
    return reconnecting;
  }

  /** The live client, waiting (bounded) for a reconnect in progress. Rejects like a network error. */
  async function live(): Promise<RelayClient> {
    if (ended) throw netError("session ended");
    if (client) return client;
    const p = reconnecting ?? recover(new Error("relay not connected"));
    let t: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, rej) => {
          t = setTimeout(() => rej(netError("reconnect timed out")), waitMs);
        }),
      ]);
    } catch (e) {
      throw e instanceof TypeError ? e : netError(String((e as Error)?.message ?? e));
    } finally {
      clearTimeout(t);
    }
  }

  const relayFetch = async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = typeof input === "string" || input instanceof URL ? String(input) : (input as Request).url;
    const path = relayPathFor(url, win.location.href);
    if (!path || ended) return nativeFetch.call(win, input as RequestInfo, init);
    // Normalize through Request so FormData / URLSearchParams / Blob bodies get their content-type, as native fetch does.
    const req = new Request(new URL(path, "http://relay.invalid"), {
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      headers: init?.headers ?? (input instanceof Request ? input.headers : undefined),
      body: init?.body ?? (input instanceof Request && !["GET", "HEAD"].includes(input.method.toUpperCase()) ? await input.clone().arrayBuffer() : undefined),
    });
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) throw abortError(signal);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await req.arrayBuffer());
    const work = (async () => {
      const c = await live();
      try {
        return await c.fetch(path, { method: req.method, headers: req.headers, body: body && body.length ? body : undefined });
      } catch (e) {
        throw e instanceof TypeError ? e : netError(String((e as Error)?.message ?? e));
      }
    })();
    if (!signal) return work;
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(abortError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  } as typeof fetch;

  class RelayEventSource extends EventTarget {
    readonly CONNECTING = ES_CONNECTING;
    readonly OPEN = ES_OPEN;
    readonly CLOSED = ES_CLOSED;
    readonly url: string;
    readonly withCredentials: boolean;
    readyState = ES_CONNECTING;
    onopen: ((this: EventSource, ev: Event) => unknown) | null = null;
    onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null;
    onerror: ((this: EventSource, ev: Event) => unknown) | null = null;
    private path: string;
    private ws: RelayWebSocket | null = null;
    private retryMs = DEFAULT_SSE_RETRY_MS;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private lastEventId = "";

    constructor(url: string | URL, path: string, init?: EventSourceInit) {
      super();
      this.url = new URL(String(url), win.location.href).href;
      this.withCredentials = Boolean(init?.withCredentials);
      this.path = path;
      sources.add(this);
      queueMicrotask(() => void this.connect());
    }

    private fire(type: string, ev: Event) {
      this.dispatchEvent(ev);
      const h = type === "open" ? this.onopen : type === "error" ? this.onerror : type === "message" ? this.onmessage : null;
      if (h) {
        try {
          (h as (ev: Event) => unknown).call(this, ev);
        } catch (e) {
          queueMicrotask(() => {
            throw e;
          });
        }
      }
    }

    private async connect() {
      if (this.readyState === ES_CLOSED) return;
      let ws: RelayWebSocket;
      try {
        const c = await live();
        ws = await c.openWebSocket(this.path);
      } catch (e) {
        if (this.readyState === ES_CLOSED) return;
        // "ws denied" = the host refused the path (allowlist / auth): like a non-200 answer, fatal for this source.
        return this.fail(/denied/i.test(String((e as Error)?.message)) || ended);
      }
      if (this.readyState === ES_CLOSED) return void ws.close();
      this.ws = ws;
      const dec = new TextDecoder();
      const parser = createSseParser(
        (e) => {
          if (this.readyState !== ES_OPEN) return;
          this.lastEventId = e.lastEventId;
          this.fire(e.type, new MessageEvent(e.type, { data: e.data, lastEventId: e.lastEventId, origin: new URL(this.url).origin }));
        },
        (ms) => (this.retryMs = ms),
      );
      ws.onmessage = (ev) => parser.push(typeof ev.data === "string" ? ev.data : dec.decode(ev.data, { stream: true }));
      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        // 4000 + HTTP status = the handler answered non-2xx: a native EventSource fails the connection for good.
        this.fail(ev.code >= 4000 && ev.code < 5000);
      };
      this.readyState = ES_OPEN;
      this.fire("open", new Event("open"));
    }

    /** Native semantics: a dropped stream goes back to CONNECTING and retries; a refused one is CLOSED. Both fire error. */
    private fail(permanent: boolean) {
      if (this.readyState === ES_CLOSED) return;
      if (permanent) {
        this.readyState = ES_CLOSED;
        sources.delete(this);
      } else {
        this.readyState = ES_CONNECTING;
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.connect();
        }, this.retryMs);
      }
      this.fire("error", new Event("error"));
    }

    close() {
      if (this.readyState === ES_CLOSED) return;
      this.readyState = ES_CLOSED;
      sources.delete(this);
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      const ws = this.ws;
      this.ws = null;
      ws?.close();
    }
  }

  // What the app constructs as `new EventSource(url)`: a relayed source for our paths, the real one for anything else.
  function ShimEventSource(url: string | URL, init?: EventSourceInit): EventSource {
    const path = relayPathFor(url, win.location.href);
    if (!path || ended) {
      if (!NativeEventSource) throw new TypeError("EventSource is not available");
      return new NativeEventSource(url, init);
    }
    return new RelayEventSource(url, path, init) as unknown as EventSource;
  }
  Object.assign(ShimEventSource, { CONNECTING: ES_CONNECTING, OPEN: ES_OPEN, CLOSED: ES_CLOSED });
  if (NativeEventSource) ShimEventSource.prototype = NativeEventSource.prototype; // `instanceof EventSource` for native ones

  const shim: RelayShim = {
    get state() {
      return state;
    },
    uninstall() {
      if (ended) return;
      ended = true;
      if (win.fetch === relayFetch) win.fetch = nativeFetch;
      if ((win as { EventSource?: unknown }).EventSource === ShimEventSource) {
        if (hadEventSource) (win as { EventSource?: unknown }).EventSource = NativeEventSource;
        else delete (win as { EventSource?: unknown }).EventSource;
      }
      for (const s of [...sources]) {
        s.close();
      }
      sources.clear();
      const c = client;
      client = null;
      if (c) {
        c.onclose = null;
        c.close();
      }
    },
  };

  watch(opts.client);
  win.fetch = relayFetch;
  (win as { EventSource?: unknown }).EventSource = ShimEventSource;
  return shim;
}
