// PLAN_INBOX_1212B T2: a terminal stream that drops without `exit` re-subscribes to the same id with ?since=<n> and capped
// backoff; only a 404 (shell gone) prints the lost notice; a gap prints the reconnected notice; exit and stop end it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RESUME_BACKOFF_MS, resumableTerminalStream } from "../src/terminalStream.ts";
import { LOST_NOTICE, RESUME_GAP_NOTICE } from "../src/terminalIo.ts";

const BASE = "/__vibesquad/terminals/tm-0123456789ab/stream";
const enc = new TextEncoder();
const sse = (...frames) => frames.join("");
const data = (d, n) => `data: ${JSON.stringify(n === undefined ? { d } : { d, n })}\n\n`;
/** A 200 SSE body that sends `text` (split in two chunks to cross a frame boundary) and then ends: a dropped stream. */
const ok = (text) => new Response(new ReadableStream({
  start(c) { const mid = Math.floor(text.length / 2); c.enqueue(enc.encode(text.slice(0, mid))); c.enqueue(enc.encode(text.slice(mid))); c.close(); },
}), { status: 200, headers: { "content-type": "text/event-stream" } });
const status = (s) => new Response(JSON.stringify({ error: "x" }), { status: s });

/** Drives resumableTerminalStream with scripted responses; resolves when `until()` holds or the script runs out. */
function harness(script) {
  const urls = [];
  const sleeps = [];
  const out = { data: [], exits: [], gone: 0, gaps: 0 };
  let idle;
  const drained = new Promise((r) => { idle = r; });
  const fetchImpl = async (url) => {
    urls.push(url);
    const next = script.shift();
    if (!next) { idle(); return new Promise(() => {}); } // hang: nothing more to serve
    if (next instanceof Error) throw next;
    return next;
  };
  const sleep = async (ms) => { sleeps.push(ms); };
  const stop = resumableTerminalStream(BASE, {
    onData: (d) => out.data.push(d),
    onExit: (code, reason) => { out.exits.push({ code, reason }); idle(); },
    onGone: () => { out.gone++; idle(); },
    onGap: () => { out.gaps++; },
  }, { fetchImpl, sleep });
  return { urls, sleeps, out, stop, drained };
}
const settle = () => new Promise((r) => setTimeout(r, 30));
/** Bounded: a handler that never fires fails its assertion instead of leaving the test pending. */
const drain = (h) => Promise.race([h.drained, new Promise((r) => setTimeout(r, 1000))]);

test("1212b: a forced drop re-subscribes the same id with since=<n>, without duplicate output", async () => {
  const h = harness([
    ok(sse(data("$ ", 2), ": ping\n\n", data("ls\r\n", 6))),
    ok(sse(data("a.txt\r\n", 13))),
  ]);
  await drain(h);
  h.stop();
  assert.deepEqual(h.urls, [BASE, `${BASE}?since=6`, `${BASE}?since=13`], "same terminal id, resumed at the last cursor each time");
  assert.equal(h.out.data.join(""), "$ ls\r\na.txt\r\n", "each chunk shown once");
  assert.deepEqual(h.sleeps, [500, 500], "an opened stream resets the backoff");
  assert.equal(h.out.gone, 0, "a drop is not a restart");
  assert.equal(h.out.gaps, 0);
});

test("1212b: a 404 on re-subscribe (server restarted) fires onGone once and stops retrying", async () => {
  const h = harness([ok(data("hi", 2)), status(404)]);
  await drain(h);
  await settle();
  assert.equal(h.out.gone, 1);
  assert.equal(h.urls.length, 2);
  assert.match(LOST_NOTICE, /server restarted/);
});

test("1212b: exit ends the stream with no retry", async () => {
  const h = harness([ok(sse(data("bye", 3), `event: exit\ndata: ${JSON.stringify({ code: 0 })}\n\n`)), ok(data("never", 9))]);
  await drain(h);
  await settle();
  assert.deepEqual(h.out.exits, [{ code: 0, reason: undefined }]);
  assert.equal(h.urls.length, 1);
  assert.deepEqual(h.sleeps, []);
});

test("1212b: a gap event reports lost output; non-404 errors and refused connections retry with capped backoff", async () => {
  const h = harness([
    status(502), // the old !res.ok early return left the pane silent: now it retries
    new TypeError("network down"), new TypeError("network down"), new TypeError("network down"), new TypeError("network down"), new TypeError("network down"),
    ok(sse(`event: gap\ndata: ${JSON.stringify({ from: 0, to: 40 })}\n\n`, data("tail", 44))),
  ]);
  await drain(h);
  h.stop();
  assert.deepEqual(h.sleeps, [...RESUME_BACKOFF_MS, 8000, 500]);
  assert.deepEqual(RESUME_BACKOFF_MS, [500, 1000, 2000, 4000, 8000]);
  assert.equal(h.out.gaps, 1);
  assert.equal(h.out.data.join(""), "tail");
  assert.equal(h.urls.at(-1), `${BASE}?since=44`);
  assert.equal(h.out.gone, 0);
  assert.match(RESUME_GAP_NOTICE, /reconnected: some output was lost/);
});

test("1212b: stop() (unmount / tab close) cancels a pending retry and silences handlers", async () => {
  const urls = [];
  let wake;
  const stop = resumableTerminalStream(BASE, {
    onData: () => assert.fail("no data after stop"), onExit: () => assert.fail("no exit"), onGone: () => assert.fail("no gone"), onGap: () => {},
  }, {
    fetchImpl: async (url) => { urls.push(url); return status(503); },
    sleep: (_ms, signal) => new Promise((r) => { wake = r; signal.addEventListener("abort", r, { once: true }); }),
  });
  await settle();
  assert.equal(urls.length, 1);
  stop();
  wake?.();
  await settle();
  assert.equal(urls.length, 1, "no fetch after stop");
});

test("1212b: TerminalPanel streams terminals through the resumable stream", () => {
  const panel = readFileSync(new URL("../src/TerminalPanel.tsx", import.meta.url), "utf8");
  assert.ok(!/vsStream\(/.test(panel), "no bare vsStream for terminals");
  assert.equal((panel.match(/streamTerminal\(/g) ?? []).length, 2, "both subscribe paths (load + create) resume");
  assert.match(panel, /onGone: \(\) => writeToTerm\(id, LOST_NOTICE\)/);
  assert.match(panel, /onGap: \(\) => writeToTerm\(id, RESUME_GAP_NOTICE\)/);
});
