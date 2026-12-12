// A terminal output stream that survives a dropped connection (PLAN_INBOX_1212B T2). The desktop proxy, a proxy or a
// network blip can end the SSE stream while the shell keeps running on the server, so a stream that ends without an
// `exit` event re-subscribes to the same terminal id with capped backoff and `?since=<n>` (the server's output cursor,
// sent with every data event), which replays only the output the pane missed. Only a 404 means the shell is gone (a
// server restart: terminal ids are random per server process), and only then does onGone fire.
// No imports and type-erasable syntax only, so node tests import it directly.

export const RESUME_BACKOFF_MS = [500, 1000, 2000, 4000, 8000];

export type TerminalStreamHandlers = {
  onData: (d: string) => void;
  onExit: (code: number | null, reason?: string) => void;
  /** The terminal no longer exists on the server (404 on subscribe). */
  onGone: () => void;
  /** The resume cursor had already scrolled out of the server's scrollback: some output was never shown. */
  onGap: () => void;
};

export type TerminalStreamDeps = {
  fetchImpl?: (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;
  /** Waits ms, resolving early when signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  backoffMs?: number[];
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

export const terminalStreamUrl = (baseUrl: string, since: number | null) => (since == null ? baseUrl : `${baseUrl}?since=${since}`);

/**
 * Reads `baseUrl` (…/terminals/<id>/stream) as server-sent events, resuming after drops. Returns a stop function: after
 * it, no handler fires and no retry is scheduled.
 */
export function resumableTerminalStream(baseUrl: string, h: TerminalStreamHandlers, deps: TerminalStreamDeps = {}): () => void {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const sleep = deps.sleep ?? abortableSleep;
  const backoff = deps.backoffMs ?? RESUME_BACKOFF_MS;
  const ctl = new AbortController();
  const live = () => !ctl.signal.aborted;
  let cursor: number | null = null;

  /** Reads one connection's events. Returns true when the shell exited (no resume). */
  async function readEvents(body: NonNullable<Response["body"]>): Promise<boolean> {
    const reader = body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || !live()) return false;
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
    while (live()) {
      let res: Response | null = null;
      try { res = await fetchImpl(terminalStreamUrl(baseUrl, cursor), { signal: ctl.signal, headers: STREAM_ACCEPT }); } catch { res = null; }
      if (!live()) return;
      if (res?.status === 404) { h.onGone(); return; }
      if (res?.ok && res.body) {
        attempt = 0; // a stream that opened resets the backoff
        try { if (await readEvents(res.body)) return; } catch { /* dropped mid-read */ }
      }
      if (!live()) return;
      await sleep(backoff[Math.min(attempt, backoff.length - 1)], ctl.signal);
      attempt++;
    }
  })();
  return () => ctl.abort();
}
