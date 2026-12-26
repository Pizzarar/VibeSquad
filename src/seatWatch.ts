// idea-2923 round 4 M1: a guest seat whose CLI version check is still running comes back `pending: true` from
// GET /__vibesquad/council/seats (server/council-ask.mjs). That is not a verdict: the launch card, the room's Seat Tray and
// Council Ask re-fetch the list with backoff while any seat is pending, and stop as soon as none is.

export type MaybePendingSeat = { available?: boolean; pending?: boolean; reason?: string };

/** Backoff between re-fetches while a seat is pending (the last delay repeats). */
export const SEAT_POLL_DELAYS_MS = [400, 800, 1600, 3200, 5000] as const;
/** Re-fetches before giving up (~2 min); the caller then offers a manual retry. */
export const SEAT_POLL_MAX = 30;
/**
 * Bounded automatic re-checks when a seat hit a transient CLI version-check failure (cached for 30s server-side by
 * GUEST_CLI_VERSION_RETRY_MS in server/council-ask.mjs, e.g. a startup timeout under load). The delays cross that 30s
 * window so the seat recovers on its own without polling forever if the CLI is genuinely missing.
 */
export const SEAT_TRANSIENT_RETRY_DELAYS_MS = [16_000, 35_000] as const;

export const anySeatPending = (seats: readonly MaybePendingSeat[] | undefined) => !!seats?.some(s => s.pending === true);
const TRANSIENT_CHECK_FAILURE_RE = /could not read|changed while/i;
export const isTransientSeatCheckFailure = (seat: MaybePendingSeat) =>
  !seat.available && !seat.pending && typeof seat.reason === "string" && TRANSIENT_CHECK_FAILURE_RE.test(seat.reason);
export const anySeatTransientFailure = (seats: readonly MaybePendingSeat[] | undefined) =>
  !!seats?.some(isTransientSeatCheckFailure);

/** How long one seat-list GET may take before the watcher gives up on it (the server itself waits at most ~1.5s). */
export const SEAT_FETCH_TIMEOUT_MS = 8000;
export const SEAT_FETCH_TIMEOUT_TEXT = "Seat check timed out";

/**
 * Load the seat list now and re-load it while any seat is pending. Calls onReply for every list, onError when a load fails
 * or passes `timeoutMs` (polling stops; the caller offers a retry), and onGiveUp when SEAT_POLL_MAX re-fetches still left a
 * seat pending. Every load gets its own signal, aborted at its deadline or on cancel. Returns a cancel function.
 */
export function watchSeats<R extends { seats: readonly MaybePendingSeat[] }>(
  load: (signal: AbortSignal) => Promise<R>,
  handlers: { onReply: (reply: R) => void; onError: (error: unknown) => void; onGiveUp?: () => void },
  {
    delays = SEAT_POLL_DELAYS_MS as readonly number[],
    max = SEAT_POLL_MAX,
    timeoutMs = SEAT_FETCH_TIMEOUT_MS,
    transientDelays = SEAT_TRANSIENT_RETRY_DELAYS_MS as readonly number[],
  } = {},
): () => void {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polls = 0;
  let transientPolls = 0;
  const run = () => {
    const attempt = new AbortController();
    const onCancel = () => attempt.abort(abort.signal.reason);
    abort.signal.addEventListener("abort", onCancel, { once: true });
    let timedOut = false;
    const deadline = setTimeout(() => { timedOut = true; attempt.abort(new Error(SEAT_FETCH_TIMEOUT_TEXT)); }, timeoutMs);
    // idea-2923 round 5 M2: settle at the deadline even if the load ignores its signal.
    const aborted = new Promise<never>((_, reject) => {
      attempt.signal.addEventListener("abort", () => reject(attempt.signal.reason), { once: true });
    });
    let loading: Promise<R>;
    try { loading = load(attempt.signal); } catch (error) { loading = Promise.reject(error); }
    Promise.race([loading, aborted]).finally(() => {
      clearTimeout(deadline);
      abort.signal.removeEventListener("abort", onCancel);
    }).then(reply => {
      if (abort.signal.aborted) return;
      handlers.onReply(reply);
      if (anySeatPending(reply.seats)) {
        if (polls >= max) return handlers.onGiveUp?.();
        timer = setTimeout(run, delays[Math.min(polls++, delays.length - 1)]);
        return;
      }
      if (anySeatTransientFailure(reply.seats) && transientPolls < transientDelays.length) {
        timer = setTimeout(run, transientDelays[transientPolls++]);
      }
    }, error => {
      if (abort.signal.aborted) return;
      handlers.onError(timedOut ? new Error(SEAT_FETCH_TIMEOUT_TEXT) : error);
    });
  };
  run();
  return () => { abort.abort(); clearTimeout(timer); };
}

/**
 * Share one in-flight seat-list request across callers (cards, StrictMode mounts). Each caller passes its own signal;
 * when every caller of the in-flight request has aborted (deadline or unmount) the request itself is aborted and dropped,
 * so the next caller (a retry or a remount) issues a fresh one instead of joining a hung request.
 */
export function sharedSeatLoader<R>(fetchSeats: (signal: AbortSignal) => Promise<R>): (signal?: AbortSignal) => Promise<R> {
  let shared: { promise: Promise<R>; abort: AbortController; waiters: number } | undefined;
  return signal => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!shared) {
      const abort = new AbortController();
      const entry = { abort, waiters: 0, promise: Promise.resolve().then(() => fetchSeats(abort.signal)) };
      shared = entry;
      const drop = () => { if (shared === entry) shared = undefined; };
      entry.promise.then(drop, drop);
    }
    const entry = shared;
    entry.waiters++;
    return new Promise<R>((resolve, reject) => {
      let left = false;
      const leave = () => {
        if (left) return;
        left = true;
        signal?.removeEventListener("abort", onAbort);
        entry.waiters--;
      };
      const onAbort = () => {
        leave();
        reject(signal!.reason);
        if (entry.waiters === 0) {
          if (shared === entry) shared = undefined;
          entry.abort.abort(signal!.reason);
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(reply => { leave(); resolve(reply); }, error => { leave(); reject(error); });
    });
  };
}
