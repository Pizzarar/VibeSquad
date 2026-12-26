// A terminal output stream that survives a dropped connection (PLAN_INBOX_1212B T2). The desktop proxy, a proxy or a
// network blip can end the SSE stream while the shell keeps running on the server, so a stream that ends without an
// `exit` event re-subscribes to the same terminal id with capped backoff and `?since=<n>` (the server's output cursor,
// sent with every data event), which replays only the output the pane missed. Only a 404 means the shell is gone (a
// server restart: terminal ids are random per server process), and only then does onGone fire.
// No imports and type-erasable syntax only, so node tests import it directly.

export const RESUME_BACKOFF_MS = [500, 1000, 2000, 4000, 8000];
/** Consecutive failed terminal subscribes before printing a visible reconnecting notice (~7.5 s with RESUME_BACKOFF_MS). */
export const TERMINAL_RETRY_NOTICE_AFTER = 5;
/** Consecutive HTTP 401 subscribes before a stream stops retrying (~1.5 min with RESUME_BACKOFF_MS). */
export const TERMINAL_AUTH_MAX_FAILURES = 12;

/** Notice printed once per outage after repeated failed terminal re-subscribes. */
export const terminalRetryNotice = (status: number | null): string =>
  status == null
    ? "\r\n[connection lost — retrying…]\r\n"
    : status === 401
      ? "\r\n[connection refused (HTTP 401: sign in or re-pair) — retrying…]\r\n"
      : `\r\n[connection refused (HTTP ${status}) — retrying…]\r\n`;

/** Notice printed once a terminal stream stops retrying (e.g. repeated HTTP 401 refusals). */
export const terminalGiveUpNotice = (status: number | null): string =>
  status === 401
    ? "\r\n[connection stopped after repeated HTTP 401 refusals: sign in or re-pair, then reopen this terminal.]\r\n"
    : status == null
      ? "\r\n[connection stopped after repeated drops. Reopen this terminal to try again.]\r\n"
      : `\r\n[connection stopped after repeated refusals (HTTP ${status}). Reopen this terminal to try again.]\r\n`;

/** Notice printed when a terminal stream delivers data or a ping again after `terminalRetryNotice`. */
export const TERMINAL_RECONNECTED_NOTICE = "\r\n[reconnected]\r\n";

export type TerminalStreamHandlers = {
  onData: (d: string) => void;
  onExit: (code: number | null, reason?: string) => void;
  /** The terminal no longer exists on the server (404 on subscribe). */
  onGone: () => void;
  /** The resume cursor had already scrolled out of the server's scrollback: some output was never shown. */
  onGap: () => void;
  /** A subscribe opened (2xx with a body). Fires on every (re)subscribe. */
  onOpen?: () => void;
  /**
   * A subscribe was refused or failed, or an open stream dropped; the next try is in `ms`. `status` is the HTTP status
   * when the server answered (403 over the relay can be its per-session stream cap, idea-2384), null for a network drop.
   */
  onRetry?: (status: number | null, ms: number) => void;
  /** Fired once per outage after `retryNoticeAfter` consecutive failed subscribes (never on a brief single drop). */
  onRetryNotice?: (status: number | null) => void;
  /** Fired once when a stream becomes healthy again (data, event or ping) after `onRetryNotice` fired. */
  onRetryRecovered?: () => void;
  /** `maxFailures` subscribes in a row (or `authMaxFailures` HTTP 401s in a row) failed: no more retries. */
  onGiveUp?: (status: number | null) => void;
};

export type TerminalStreamDeps = {
  fetchImpl?: (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;
  /** Waits ms, resolving early when signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  backoffMs?: number[];
  /** Subscribes in a row that may fail to open before giving up (onGiveUp). Default: never give up on drops/5xx/403 (terminals). */
  maxFailures?: number;
  /** Consecutive failed subscribes before firing onRetryNotice once per outage. Default: TERMINAL_RETRY_NOTICE_AFTER. */
  retryNoticeAfter?: number;
  /** Consecutive HTTP 401 refusals before giving up (onGiveUp). Default: TERMINAL_AUTH_MAX_FAILURES. */
  authMaxFailures?: number;
};

const abortableSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const timer = setTimeout(finish, ms);
    function finish() { clearTimeout(timer); signal.removeEventListener("abort", finish); done(); }
    signal.addEventListener("abort", finish, { once: true });
  });

/**
 * Sent with every subscribe. Over the relay (src/relayFetchShim.ts isRelayStreamRequest, idea-2375) this Accept is what
 * routes the fetch to the streaming bridge instead of the buffered http frame that 504s at 60 s; elsewhere it is inert.
 */
export const STREAM_ACCEPT = { accept: "text/event-stream" };

export const terminalStreamUrl = (baseUrl: string, since: number | null) => (since == null ? baseUrl : `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}since=${since}`);

/**
 * Reads `baseUrl` (…/terminals/<id>/stream) as server-sent events, resuming after drops. Returns a stop function: after
 * it, no handler fires and no retry is scheduled.
 */
export function resumableTerminalStream(baseUrl: string, h: TerminalStreamHandlers, deps: TerminalStreamDeps = {}): () => void {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const sleep = deps.sleep ?? abortableSleep;
  const backoff = deps.backoffMs ?? RESUME_BACKOFF_MS;
  const maxFailures = deps.maxFailures ?? Infinity;
  const retryNoticeAfter = Math.max(1, deps.retryNoticeAfter ?? TERMINAL_RETRY_NOTICE_AFTER);
  const authMaxFailures = deps.authMaxFailures ?? TERMINAL_AUTH_MAX_FAILURES;
  const ctl = new AbortController();
  const live = () => !ctl.signal.aborted;
  let cursor: number | null = null;

  /**
   * Reads one connection's events. Returns true when the shell exited (no resume). `onBytes` fires on the first chunk
   * that carries anything (a `: ping` comment counts: the server pings every 20 s, so an idle but healthy stream proves
   * itself too).
   */
  async function readEvents(body: NonNullable<Response["body"]>, onBytes: () => void): Promise<boolean> {
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    let seen = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || !live()) return false;
        if (!seen && value) { seen = true; onBytes(); }
        buf += value;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (!data || !live()) continue; // `: ping` comments carry no data
          let parsed: { d?: string; n?: number; code?: number | null; reason?: string };
          try { parsed = JSON.parse(data); } catch { continue; }
          if (event === "exit") { h.onExit(parsed.code ?? null, parsed.reason); return true; }
          if (event === "gap") { h.onGap(); continue; }
          if (typeof parsed.d === "string") {
            h.onData(parsed.d);
            if (typeof parsed.n === "number") cursor = parsed.n;
          }
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  void (async () => {
    let attempt = 0;
    let failures = 0; // subscribes in a row that did not open, or opened and closed before sending a byte
    let authFailures = 0; // subscribes in a row refused with HTTP 401
    let notified = false; // true once onRetryNotice fired for this outage; reset only when healthy()
    // Healthy = the stream delivered its first chunk (data, an event or a ping). Only that resets the backoff and the
    // give-up count: a server that opens and closes with nothing in between must not drive a 0.5 s resubscribe loop.
    const healthy = () => {
      attempt = 0;
      failures = 0;
      authFailures = 0;
      if (notified) { notified = false; h.onRetryRecovered?.(); }
    };
    while (live()) {
      let res: Response | null = null;
      try { res = await fetchImpl(terminalStreamUrl(baseUrl, cursor), { signal: ctl.signal, headers: STREAM_ACCEPT }); } catch { res = null; }
      if (!live()) return void res?.body?.cancel().catch(() => {});
      if (res?.status === 404) { res.body?.cancel().catch(() => {}); h.onGone(); return; }
      // A 2xx with no body is not a refusal: report it like a drop (null), never as "refused (HTTP 200)".
      const status: number | null = res && !res.ok ? res.status : null;
      if (res?.ok && res.body) {
        h.onOpen?.();
        let gotBytes = false;
        try { if (await readEvents(res.body, () => { gotBytes = true; healthy(); })) return; } catch { /* dropped mid-read */ }
        // Opened then closed without a byte: a failure for the backoff. It also counts toward maxFailures (log panes give
        // up after LOG_STREAM_MAX_FAILURES such loops; terminals keep maxFailures=Infinity and never give up on drops/5xx/403).
        if (!gotBytes) {
          authFailures = 0;
          if (++failures >= maxFailures) { if (live()) h.onGiveUp?.(status); return; }
        }
      } else {
        res?.body?.cancel().catch(() => {});
        if (status === 401) authFailures++; else authFailures = 0;
        if (++failures >= maxFailures || authFailures >= authMaxFailures) { if (live()) h.onGiveUp?.(status); return; }
      }
      if (!live()) return;
      if (failures >= retryNoticeAfter && !notified) {
        notified = true;
        h.onRetryNotice?.(status);
        if (!live()) return;
      }
      const ms = backoff[Math.min(attempt, backoff.length - 1)];
      h.onRetry?.(status, ms);
      await sleep(ms, ctl.signal);
      attempt++;
    }
  })();
  return () => ctl.abort();
}

// ---- log streams (vsShells.ts vsStream, idea-2384) ----------------------------------------------------------------------

/** The log pane note while a log stream retries: an HTTP status only when the server refused (null: dropped / empty). */
export const logStreamRetryNote = (status: number | null) =>
  status == null ? "Log stream dropped. Reconnecting…" : `Log stream refused (HTTP ${status}). Retrying…`;

/** The log pane note once a log stream gives up (idea-2460): 404 = never ran, null = repeated drops / empty opens, else refusals. */
export const logStreamStoppedNote = (why: "gone" | "refused", status: number | null) =>
  why === "gone"
    ? "No logs: this script hasn't run since the server started."
    : status == null
      ? "Log stream stopped after repeated drops. Close and reopen Logs to try again."
      : `Log stream stopped after repeated refusals (HTTP ${status}). Close and reopen Logs to try again.`;

/**
 * Subscribes in a row that may fail before a log stream gives up: ~1.5 min with RESUME_BACKOFF_MS (0.5+1+2+4+8×7 s), long
 * enough for another pane to free a relay stream slot, short enough that a permanent refusal does not poll forever.
 */
export const LOG_STREAM_MAX_FAILURES = 12;

export type LogStreamHandlers = {
  onData: (d: string) => void;
  onExit?: (code: number | null, reason?: string) => void;
  /** A (re)subscribe opened. The script-logs route replays its whole log on every subscribe: replace, don't append. */
  onOpen?: () => void;
  /** Refused / failed / dropped; retrying. 403 over the relay is usually its per-session stream cap. */
  onRetry?: (status: number | null) => void;
  /** No more retries: "gone" = 404 (never started here, or the server restarted); "refused" = LOG_STREAM_MAX_FAILURES in a row. */
  onStopped?: (why: "gone" | "refused", status: number | null) => void;
};

/**
 * A script-log (or any SSE `{d}` / `exit`) stream that recovers like a terminal pane: a refused subscribe (the relay's
 * per-session stream cap answers 403), a 5xx or a dropped stream retries with capped backoff; a 404 stops it (gone,
 * never a loop), and so do LOG_STREAM_MAX_FAILURES refused subscribes in a row. Returns a stop function.
 */
export function resumableLogStream(url: string, h: LogStreamHandlers, deps: TerminalStreamDeps = {}): () => void {
  return resumableTerminalStream(
    url,
    {
      onData: h.onData,
      onExit: (code, reason) => h.onExit?.(code, reason),
      onGone: () => h.onStopped?.("gone", 404),
      onGap: () => {},
      onOpen: h.onOpen,
      onRetry: (status) => h.onRetry?.(status),
      onGiveUp: (status) => h.onStopped?.("refused", status),
    },
    { maxFailures: LOG_STREAM_MAX_FAILURES, ...deps },
  );
}
