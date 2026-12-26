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
import { isTokenInvalid, RelayAuthError, RelayPendingError, RelayRekeyError, type RelayClient, type RelayWebSocket } from "./remoteRelayTransport.ts";
import { connectWithRelayLink, dropRefusedCredentials, foldOverChannel, relayConnectErrorMessage, type ConnectWithRelayLinkOptions, type RelayConnectResult } from "./remoteRelayConnect.ts";
import { relayHostFor, relayPinFor, RelayPinMismatchError, sameRelayKey, saveRelayPin } from "./remoteSession.ts";

/** Path prefixes that exist only on the PC: the relay forwards exactly these (server/relay-tunnel.mjs RELAY_ALLOWED_ROOTS). */
export const RELAYED_PREFIXES = ["/api/", "/__vibesquad/"];
const TRY_FRAME_PATH_RE = /^\/(?:__vibesquad\/)?try-frame(?:\/|$)/i;

/**
 * True when `input` targets a same-origin try-frame URL (carrying a preview token in its path).
 * These URLs must never fall back to native fetch/EventSource on the relay origin.
 */
export function isTryFrameUrl(input: string | URL, base: string): boolean {
  let u: URL;
  try {
    u = new URL(String(input), base);
  } catch {
    return false;
  }
  const own = new URL(base);
  if (u.origin !== own.origin) return false;
  const rawPath = u.pathname.replace(/\/+/g, "/");
  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(u.pathname).replace(/\/+/g, "/");
  } catch {
    // Keep raw pathname when percent-encoding is malformed.
  }
  return TRY_FRAME_PATH_RE.test(rawPath) || TRY_FRAME_PATH_RE.test(decodedPath);
}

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

/**
 * idea-2375: true when a relayed fetch() must STREAM over the SSE bridge (client.openWebSocket → the host's
 * createInProcessStreamBridge) instead of the buffering http frame (createInProcessDispatcher, which holds the whole body
 * and answers 504 at 60 s). The rule is an explicit opt-in by the caller: a GET whose Accept names text/event-stream
 * (src/terminalStream.ts and vsShells.ts vsStream send it). Nothing else streams: plain JSON fetches, any other method
 * and a GET without that Accept keep the buffered path and its 60 s cap. The bridge itself only ever runs a body-less
 * GET, so a request with a method or body it cannot carry never gets here.
 */
export function isRelayStreamRequest(method: string, headers: Headers): boolean {
  if (method.toUpperCase() !== "GET") return false;
  return (headers.get("accept") ?? "").split(",").some((t) => t.split(";")[0].trim().toLowerCase() === "text/event-stream");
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

/** The browser says "this browser"; the APK WebView says "this device" (never "this phone" in a browser, UX R1 #3). */
export const thisDevice = (): string => ((globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ ? "this device" : "this browser");

/** True for the PC's plain refusal of a stored token or ticket (revoked, forgotten, an approval that ran out). */
export const isTokenRejected = (e: unknown): boolean => e instanceof RelayAuthError && !(e instanceof RelayPendingError) && /token rejected/i.test(String(e.message));

/** idea-1659: the PC itself said the stored token is no longer valid; the token is gone, the pin stays. Back to pairing. */
export const tokenInvalidMessage = (pcLabel = ""): string => `${pcLabel || "This PC"} no longer accepts ${thisDevice()}. Pair again with a new link.`;

/** Plain words for a session that ended; the pair screen shows this. `pcLabel` names the PC when the caller knows it. */
export function relaySessionErrorMessage(e: unknown, pcLabel = "", relayEndpoint = ""): string {
  const pc = pcLabel || "your PC";
  if (e instanceof RelaySessionEndedError) return e.message;
  if (e instanceof RelayPendingError) return `${cap(thisDevice())} is still waiting for approval on the phone that made the code. Approve it there, then press Connect to ${pc} again.`;
  if (isTokenInvalid(e)) return tokenInvalidMessage(pcLabel);
  // UX R1 #8 (lead decision): a refusal that is not the PC's definitive "invalid" (its auth throttle, a host fault, an
  // older host with no reason) keeps the token, and the user gets both ways out: Forget or Connect again.
  if (isTokenRejected(e))
    return `${pcLabel || "Your PC"} didn't accept ${thisDevice()}. If you removed it there, press Forget${pcLabel ? ` ${pcLabel}` : ""}, then make a new code on your phone and open its link. Otherwise press Connect again in a minute.`;
  return relayConnectErrorMessage(e, pcLabel, relayHostOf(relayEndpoint));
}

/** The host part of a relay endpoint for plain-words errors ("" when it is not a URL). */
const relayHostOf = (endpoint: string): string => {
  try {
    return endpoint ? new URL(endpoint).host : "";
  } catch {
    return "";
  }
};

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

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
  let r: RelayConnectResult;
  try {
    r = await connectWithRelayLink({ hostId: pin.hostId, pub: pin.pubKey, relay: pin.endpoint, code: null }, { ...opts, store });
  } catch (e) {
    // Lead decision (UX R1 #8, security over UX): a refusal clears the stored token ONLY when the PC said "invalid"
    // (idea-1659; connectWithRelayLink already dropped it, the pin stays). The host's auth throttle, a host fault or an
    // older host with no reason keep it, so anyone flooding bad tokens still cannot force a valid device to re-pair.
    if (isTokenInvalid(e) && pin.token) {
      // Re-read: "invalid" may be the TICKET's answer while the token itself was only throttled and is still stored.
      // Say "no longer accepts" only when the token really went; otherwise it is a plain refusal (Connect again / Forget).
      if (relayPinFor(relayId, store)?.token !== pin.token) throw new RelaySessionEndedError(tokenInvalidMessage(relayHostFor(relayId, store)?.label ?? ""));
      throw new RelayAuthError("token rejected");
    }
    // Only a ticket was ever held: the approval was declined or ran out, the PC never accepted this device.
    if (isTokenRejected(e) && !pin.token) throw new RelaySessionEndedError(`The approval for ${thisDevice()} ran out or was declined. Make a new code on your phone and open the new link.`);
    throw e;
  }
  if (r.pending) {
    r.client.close();
    throw new RelayPendingError();
  }
  return r;
}

// ---- E4b approval wait (UX R1 #3, lead decision 2026-12-06) ---------------------------------------------------------------

/** server/auth.mjs PENDING_TTL_MS: how long a device-minted ticket waits for the minting phone's Approve. */
export const PENDING_APPROVAL_TTL_MS = 60_000;
/** Re-send `authenticate` with the ticket on the open, still-unauthenticated client this often (costs no new connection). */
export const APPROVAL_POLL_MS = 3_000;
/**
 * Never open a new relay connection more often than this while waiting. The relay allows 30 new connections per IP per
 * minute; a 60 s wait opens at most ~3 (the pairing one, then one each time the host's 30 s auth timer closes a session).
 */
export const APPROVAL_RECONNECT_MIN_MS = 10_000;

/** The approval window ran out with no Approve; the ticket is left as stored (a late Approve still lets Connect work). */
export class RelayApprovalTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayApprovalTimeoutError";
  }
}

export type AwaitApprovalOptions = ResumeOptions & {
  /** When the ticket was minted (default: now). The wait ends at startedAt + ttlMs. */
  startedAt?: number;
  ttlMs?: number;
  pollMs?: number;
  reconnectMinMs?: number;
  signal?: AbortSignal;
  /** Test seams. */
  clock?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(done, Math.max(0, ms));
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * Waits for the minting phone's Approve of a pending relay pairing and resolves with an AUTHENTICATED session (the
 * caller owns it), or throws: RelayApprovalTimeoutError at the ticket TTL, RelaySessionEndedError when the PC refused
 * the ticket / the pin is gone, RelayPinMismatchError when the stored key changed under it, the abort reason on abort.
 * The pending client from the pairing is reused first: `authenticate(ticket)` every `pollMs` inside the host's 30 s
 * unauthenticated-session window (a pending answer costs the session no attempt). When that session closes, it
 * reconnects at most every `reconnectMinMs`, and ONLY through the STORED pin, and only while the stored key is still the
 * key the pending session was proven against (E5_THREAT_MODEL.md §7 pin-store rule): the ticket never crosses a
 * handshake pinned to anything else.
 */
export async function awaitRelayApproval(first: RelayConnectResult, opts: AwaitApprovalOptions = {}): Promise<RelayConnectResult> {
  const store = opts.store === undefined ? ((globalThis as { localStorage?: Storage }).localStorage ?? null) : opts.store;
  const clock = opts.clock ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const pollMs = opts.pollMs ?? APPROVAL_POLL_MS;
  const reconnectMinMs = opts.reconnectMinMs ?? APPROVAL_RECONNECT_MIN_MS;
  const started = opts.startedAt ?? clock();
  const deadline = started + (opts.ttlMs ?? PENDING_APPROVAL_TTL_MS);
  const relayId = first.relayId;
  const signal = opts.signal;
  // The key the pending session was proven against: the stored pin as it is now (connectWithRelayLink wrote it).
  const proven = relayPinFor(relayId, store);
  let client: RelayClient | null = first.client;
  let closed = false;
  const watchClose = (c: RelayClient) => {
    c.onclose = () => {
      if (client === c) closed = true;
    };
  };
  const drop = () => {
    const c = client;
    client = null;
    if (c) {
      c.onclose = null;
      c.close();
    }
  };
  if (!proven?.pendingToken) {
    drop();
    throw new RelaySessionEndedError(`${cap(thisDevice())} has no approval waiting for that PC. Pair with a new link.`);
  }
  watchClose(first.client);
  let lastConnect = started;
  const stillPinned = () => {
    // Re-read every round: Forget in another tab, or any change of the stored key, ends the wait before a token is sent.
    const pin = relayPinFor(relayId, store);
    if (!pin) throw new RelaySessionEndedError(`${cap(thisDevice())} no longer has a saved pairing for that PC. Pair with a new link.`);
    if (!sameRelayKey(pin.pubKey, proven.pubKey)) throw new RelayPinMismatchError(relayId);
    return pin;
  };
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
      const open = client !== null && !closed;
      if (!open) drop();
      const at = open ? clock() + pollMs : Math.max(clock() + pollMs, lastConnect + reconnectMinMs);
      if (at > deadline) throw new RelayApprovalTimeoutError(`No approval arrived within ${Math.round((deadline - started) / 1000)} s, so ${thisDevice()} stopped checking.`);
      await sleep(at - clock(), signal);
      if (signal?.aborted) continue;
      const pin = stillPinned();
      const ticket = pin.pendingToken;
      if (!ticket) {
        // Something else (another tab, a Connect press) already turned the ticket into the token: resume with it.
        if (pin.token) {
          drop();
          lastConnect = clock();
          return await resumeRelaySession(relayId, opts);
        }
        throw new RelaySessionEndedError(`${cap(thisDevice())} has no approval waiting for that PC. Pair with a new link.`);
      }
      if (client && !closed) {
        const c = client;
        try {
          const { deviceId } = await c.authenticate(ticket);
          // Approved: the ticket is now the working token (X1 R1 L1), then the same fold a fresh pairing gets.
          saveRelayPin(relayId, { endpoint: pin.endpoint, pubKey: pin.pubKey }, store!, new Date(), "", { token: ticket, pendingToken: null });
          const hostId = await foldOverChannel(c, relayId, pin.pubKey, store!);
          c.onclose = null;
          client = null; // handed over: `finally` must not close it
          return { ...first, client: c, hostId, deviceId, pending: false };
        } catch (e) {
          if (e instanceof RelayPendingError) continue;
          if (isTokenRejected(e) && !closed) {
            // Only the TICKET was refused. A working token this device already held stays (X1 R1 L1) and is used instead.
            // The ticket is dropped only when the PC said "invalid" (idea-1659: declined, expired, unknown). Any other
            // refusal KEEPS it (lead decision, same as resumeRelaySession and the reconnect below): it can be the host's
            // auth throttle or a host fault, so the user can still press Connect within the ticket's minute.
            if (isTokenInvalid(e)) dropRefusedCredentials(relayId, proven.pubKey, store, { ticket });
            if (pin.token) {
              drop();
              return await resumeRelaySession(relayId, opts);
            }
            throw new RelaySessionEndedError(`The PC turned down ${thisDevice()}, or the approval ran out. Make a new code on your phone and open the new link.`);
          }
          closed = true; // the host's auth timer (or the network) closed the pending session: reconnect below
          continue;
        }
      }
      // Reconnect: a code-less fragment from the STORED pin (same checks a link gets, stored key wins).
      lastConnect = clock();
      try {
        const r = await connectWithRelayLink({ hostId: pin.hostId, pub: pin.pubKey, relay: pin.endpoint, code: null }, { connect: opts.connect, store, now: opts.now });
        if (!r.pending) return r; // approved meanwhile: connectWithRelayLink already promoted the ticket and folded
        if (signal?.aborted) {
          r.client.close();
          continue;
        }
        client = r.client;
        closed = false;
        watchClose(r.client);
      } catch (e) {
        if (isTokenRejected(e)) {
          // A reconnect here only ever offers the stored token / ticket; connectWithRelayLink dropped whichever the PC
          // called "invalid" (idea-1659), any other refusal keeps both (see resumeRelaySession).
          throw new RelaySessionEndedError(`The PC turned down ${thisDevice()}, or the approval ran out. Make a new code on your phone and open the new link.`);
        }
        if (isFatalRelayError(e) && !(e instanceof RelayPendingError)) throw e;
        // transport trouble: try again no sooner than reconnectMinMs after this attempt
      }
    }
  } finally {
    drop();
  }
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
  /** Unread bytes a relayed fetch() stream may queue before it is errored (default RELAY_STREAM_MAX_BUFFERED_BYTES). */
  maxStreamBufferedBytes?: number;
}

export interface RelayShim {
  uninstall(): void;
  readonly state: RelayShimState;
}

/**
 * idea-2384: the most bytes a relayed fetch() stream may hold queued but unread on the client. The relay protocol has no
 * flow control, so a reader that stops reading would otherwise buffer up to the host's 32 MiB per stream
 * (createInProcessStreamBridge), times 8 streams per session. 4 MiB is 4 full relay records (MAX_RECORD_BYTES 1 MiB) and
 * ~7x the largest legitimate burst, a full replay of a terminal's or script's 200 000-char scrollback (<= 600 KB UTF-8);
 * a reader that keeps reading never gets near it. Past it the stream errors and the relayed ws closes, so the reader
 * fails and a terminal pane resumes with ?since=<n>.
 */
export const RELAY_STREAM_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

const ES_CONNECTING = 0;
const ES_OPEN = 1;
const ES_CLOSED = 2;
const DEFAULT_SSE_RETRY_MS = 3000;

const netError = (why: string) => new TypeError(`Failed to fetch (relay: ${why})`);

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

const activeRelayWindows = new WeakMap<object, number>();
const relaySessionSeenWindows = new WeakSet<object>();

/** True while a browser relay fetch shim is active on `win` (API calls go over E2EE; host-only routes like try-frame 404 on the relay host). */
export function isRelaySessionActive(win: object | undefined = globalThis): boolean {
  return Boolean(win && (activeRelayWindows.get(win) ?? 0) > 0);
}

/** True if `win` has ever installed a relay fetch shim (remains true after uninstall so callers fail closed). */
export function hadRelaySession(win: object | undefined = globalThis): boolean {
  return Boolean(win && relaySessionSeenWindows.has(win));
}

export function installRelayFetchShim(opts: RelayShimOptions): RelayShim {
  const win = (opts.win ?? globalThis) as { fetch: typeof fetch; EventSource?: unknown; location: { href: string } };
  activeRelayWindows.set(win, (activeRelayWindows.get(win) ?? 0) + 1);
  relaySessionSeenWindows.add(win);
  const nativeFetch = win.fetch;
  const hadEventSource = Object.prototype.hasOwnProperty.call(win, "EventSource");
  const NativeEventSource = win.EventSource as (new (url: string | URL, init?: EventSourceInit) => EventSource) | undefined;
  const minBackoff = opts.minBackoffMs ?? 500;
  const maxBackoff = opts.maxBackoffMs ?? 15_000;
  const maxAttempts = opts.maxAttempts ?? 8;
  const waitMs = opts.waitMs ?? 30_000;
  const maxBuffered = opts.maxStreamBufferedBytes ?? RELAY_STREAM_MAX_BUFFERED_BYTES;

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

  /**
   * idea-2375: a streaming GET over the relay (see isRelayStreamRequest). Opens a relayed stream on `path` (the host runs
   * it through the SAME allowlist, device auth and revoke check as an http frame, then the stream bridge) and resolves a
   * Response whose body yields each chunk as the host writes it, with no overall timeout. The Response resolves on the
   * first chunk, or on a close before any: 4000+status → that status with no body (a 404 still means "gone"), 1000 → an
   * empty 200, a host refusal of the open ("ws denied": allowlist, auth or the per-session stream cap) → 403, like the
   * http frame's 403. After that: a host end (1000) closes the body; a session drop or rekey (1006), an oversize stream
   * (1009) or a handler fault (1011) ERRORS the body, so a reader's read() rejects and the caller's resume logic runs.
   * The body counts queued bytes (highWaterMark = maxBuffered): a chunk that leaves more than that unread errors the body
   * and closes the relayed stream on the host (idea-2384; the relay has no flow control to slow the host instead).
   * Text frames only: the bridge sends binary frames for non-text content types, and a binary frame errors the stream.
   * Aborting the signal, or cancelling the body (reader.cancel()), closes the relayed stream on the host too (ws-close,
   * which destroys the in-process request so the handler's close listeners run).
   */
  function relayStream(path: string, signal: AbortSignal | undefined): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      let ws: RelayWebSocket | null = null;
      let head = false; // the Response promise has settled
      let over = false; // this stream is finished, from either end
      let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>(
        {
          start: (c) => void (ctrl = c),
          cancel: () => finish(null), // the reader gave up: tell the host
        },
        new ByteLengthQueuingStrategy({ highWaterMark: maxBuffered }), // desiredSize = maxBuffered - unread bytes
      );
      const respond = (status: number) => {
        head = true;
        try {
          resolve(new Response(status === 200 ? body : null, { status }));
        } catch {
          reject(netError(`stream answered ${status}`)); // a status a Response cannot carry (1xx)
        }
      };
      /** The one exit: settles the Response or ends its body, then closes the relayed stream (a no-op if the host already did). */
      function finish(err: unknown, status = 200) {
        if (over) return;
        over = true;
        signal?.removeEventListener("abort", onAbort);
        const w = ws;
        ws = null;
        if (w) {
          w.onmessage = null;
          w.onclose = null;
          w.close(); // sends ws-close unless the host closed first
        }
        if (!head) {
          if (err) {
            head = true;
            reject(err);
          } else respond(status);
        }
        try {
          if (err) ctrl?.error(err);
          else ctrl?.close();
        } catch {}
      }
      const onAbort = () => finish(abortError(signal!));
      if (signal?.aborted) return reject(abortError(signal));
      signal?.addEventListener("abort", onAbort, { once: true });
      void (async () => {
        let w: RelayWebSocket;
        try {
          const c = await live();
          if (over) return;
          w = await c.openWebSocket(path);
        } catch (e) {
          if (/denied/i.test(String((e as Error)?.message))) return finish(null, 403);
          return finish(e instanceof TypeError ? e : netError(String((e as Error)?.message ?? e)));
        }
        if (over) return void w.close(); // aborted while opening
        ws = w;
        w.onmessage = (ev) => {
          if (typeof ev.data !== "string") return finish(netError("binary frame on a text stream"));
          if (!head) respond(200);
          if (!ev.data || !ctrl) return;
          ctrl.enqueue(enc.encode(ev.data));
          if ((ctrl.desiredSize ?? 0) < 0) finish(netError(`stream reader fell more than ${maxBuffered} bytes behind`));
        };
        w.onclose = (ev) => {
          ws = null; // already closed on the host side
          if (ev.code === 1000) return finish(null);
          if (!head && ev.code >= 4000 && ev.code < 5000) return finish(null, ev.code - 4000);
          finish(netError(`stream closed (${ev.code})`));
        };
      })();
    });
  }

  const relayFetch = async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = typeof input === "string" || input instanceof URL ? String(input) : (input as Request).url;
    const isTryFrame = isTryFrameUrl(url, win.location.href);
    const path = relayPathFor(url, win.location.href);
    if (isTryFrame && (ended || !path)) {
      throw netError(ended ? "session ended" : "try-frame URL blocked");
    }
    if (!path || ended) return nativeFetch.call(win, input as RequestInfo, init);
    // Normalize through Request so FormData / URLSearchParams / Blob bodies get their content-type, as native fetch does.
    // The EFFECTIVE method decides whether the Request's body is copied: fetch(new Request(u, { method: "POST", body }),
    // { method: "GET" }) is a GET, and a GET/HEAD Request with a body throws.
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const req = new Request(new URL(path, "http://relay.invalid"), {
      method,
      headers: init?.headers ?? (input instanceof Request ? input.headers : undefined),
      body: init?.body ?? (input instanceof Request && !["GET", "HEAD"].includes(method.toUpperCase()) ? await input.clone().arrayBuffer() : undefined),
    });
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) throw abortError(signal);
    if (isRelayStreamRequest(req.method, req.headers)) return relayStream(path, signal ?? undefined);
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
    const isTryFrame = isTryFrameUrl(url, win.location.href);
    const path = relayPathFor(url, win.location.href);
    if (isTryFrame && (ended || !path)) {
      throw netError(ended ? "session ended" : "try-frame URL blocked");
    }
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
      const count = (activeRelayWindows.get(win) ?? 1) - 1;
      if (count > 0) activeRelayWindows.set(win, count);
      else activeRelayWindows.delete(win);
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
