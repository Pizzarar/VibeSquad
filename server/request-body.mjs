// Over-cap request bodies (idea-2700 I1 review). A refused body is discarded, never buffered, and a refused
// request reads at most 2x its cap (at least cap + 1 MiB) in total: a client that sent a little too much still
// reads its 413 on a clean connection, while one that keeps streaming (or declares gigabytes) is destroyed.
export const OVERSIZE_DRAIN_BYTES = 1024 * 1024;
const slack = limit => Math.max(limit, OVERSIZE_DRAIN_BYTES);

/** Discard the rest of `req` without buffering it; destroy the request once more than `budget` bytes arrive. */
export function discardBody(req, budget) {
  if (req.readableEnded || req.destroyed) return;
  if (budget < 0) return void req.destroy();
  let seen = 0;
  const onData = chunk => {
    seen += chunk.length;
    if (seen > budget) {
      req.removeListener("data", onData);
      req.destroy();
    }
  };
  req.on("data", onData);
  req.on("error", () => {}); // a destroyed or reset request must not crash the server
  req.resume();
}

/** A body refused before any of it was read (declared Content-Length over `limit`). */
export const refuseBody = (req, limit) => discardBody(req, limit + slack(limit));

/**
 * Raw body as a Buffer, at most `limit` bytes. Past the cap it rejects (status 413, the caller's `tooLarge` message or a
 * generic one) and discards with a bounded budget.
 */
export function readRawBody(req, limit, tooLarge = "payload too large") {
  return new Promise((ok, fail) => {
    const chunks = [];
    let size = 0;
    const onData = c => {
      size += c.length;
      if (size <= limit) return void chunks.push(c);
      req.removeListener("data", onData);
      chunks.length = 0;
      fail(Object.assign(new Error(tooLarge), { status: 413 }));
      discardBody(req, limit + slack(limit) - size);
    };
    req.on("data", onData);
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });
}
