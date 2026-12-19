// idea-2923 round 4 M1: a guest seat whose CLI version check is still running comes back `pending: true` from
// GET /__vibesquad/council/seats (server/council-ask.mjs). That is not a verdict: the launch card, the room's Seat Tray and
// Council Ask re-fetch the list with backoff while any seat is pending, and stop as soon as none is.

export type MaybePendingSeat = { available?: boolean; pending?: boolean };

/** Backoff between re-fetches while a seat is pending (the last delay repeats). */
export const SEAT_POLL_DELAYS_MS = [400, 800, 1600, 3200, 5000] as const;
/** Re-fetches before giving up (~2 min); the caller then offers a manual retry. */
export const SEAT_POLL_MAX = 30;

export const anySeatPending = (seats: readonly MaybePendingSeat[] | undefined) => !!seats?.some(s => s.pending === true);

/**
 * Load the seat list now and re-load it while any seat is pending. Calls onReply for every list, onError when a load fails
 * (polling stops), and onGiveUp when SEAT_POLL_MAX re-fetches still left a seat pending. Returns a cancel function.
 */
export function watchSeats<R extends { seats: readonly MaybePendingSeat[] }>(
  load: (signal: AbortSignal) => Promise<R>,
  handlers: { onReply: (reply: R) => void; onError: (error: unknown) => void; onGiveUp?: () => void },
  { delays = SEAT_POLL_DELAYS_MS as readonly number[], max = SEAT_POLL_MAX } = {},
): () => void {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polls = 0;
  const run = () => {
    load(abort.signal).then(reply => {
      if (abort.signal.aborted) return;
      handlers.onReply(reply);
      if (!anySeatPending(reply.seats)) return;
      if (polls >= max) return handlers.onGiveUp?.();
      timer = setTimeout(run, delays[Math.min(polls++, delays.length - 1)]);
    }, error => { if (!abort.signal.aborted) handlers.onError(error); });
  };
  run();
  return () => { abort.abort(); clearTimeout(timer); };
}
