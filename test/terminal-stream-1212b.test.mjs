// PLAN_INBOX_1212B T2: a terminal stream that drops without `exit` re-subscribes to the same id with ?since=<n> and capped
// backoff; only a 404 (shell gone) prints the lost notice; a gap prints the reconnected notice; exit and stop end it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { mock } from "node:test";
import {
  LOG_STREAM_MAX_FAILURES,
  logStreamRetryNote,
  logStreamStoppedNote,
  RESUME_BACKOFF_MS,
  resumableLogStream,
  resumableTerminalStream,
  TERMINAL_AUTH_MAX_FAILURES,
  TERMINAL_RECONNECTED_NOTICE,
  TERMINAL_RETRY_NOTICE_AFTER,
  terminalGiveUpNotice,
  terminalRetryNotice,
} from "../src/terminalStream.ts";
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

// ---- idea-2406: backoff resets only on a healthy stream; an empty 2xx is not "refused (HTTP 200)" ----------------------

/** A 200 SSE response that opens and closes at once without a byte. */
const openClose = () => new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

test("2406: open-then-close with no data backs off (fake timers) and a terminal never gives up", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  let calls = 0;
  const ev = [];
  const stop = resumableTerminalStream(BASE, {
    onData: () => assert.fail("no data"), onExit: () => assert.fail("no exit"), onGone: () => assert.fail("no gone"), onGap: () => {},
    onOpen: () => ev.push("open"), onRetry: (s, ms) => ev.push(`retry:${s}:${ms}`), onGiveUp: () => assert.fail("terminals never give up"),
  }, { fetchImpl: async () => (calls++, openClose()) });
  const expected = [500, 1000, 2000, 4000, 8000, 8000, 8000];
  for (const [i, ms] of expected.entries()) {
    await flush();
    assert.equal(calls, i + 1, `subscribe ${i + 1} before its wait`);
    mock.timers.tick(ms - 1);
    await flush();
    assert.equal(calls, i + 1, `no resubscribe before ${ms} ms`);
    mock.timers.tick(1);
  }
  await flush();
  stop();
  assert.equal(calls, expected.length + 1);
  assert.deepEqual(ev.filter((e) => e.startsWith("retry")), [...expected, 8000].map((ms) => `retry:null:${ms}`), "backoff climbs and caps; a drop, not a refusal");
});

test("2406: a stream that delivers data (or a ping) resets the backoff", async () => {
  const h = harness([
    openClose(), openClose(), openClose(), // 500, 1000, 2000
    ok(data("$ ", 2)), // healthy: its own drop waits 500 again
    openClose(), openClose(), // 1000, 2000: empty opens keep climbing
    ok(": ping\n\n"), // a ping alone proves the stream healthy: 500
    openClose(), // 1000
  ]);
  await drain(h);
  h.stop();
  assert.deepEqual(h.sleeps, [500, 1000, 2000, 500, 1000, 2000, 500, 1000]);
  assert.equal(h.out.data.join(""), "$ ");
  assert.equal(h.urls.at(-1), `${BASE}?since=2`, "resume cursor kept across empty opens");
});

test("2406: a log pane counts open-then-close toward its give-up; data in between resets the count", async () => {
  let calls = 0;
  const ev = [];
  const fetchImpl = async () => (++calls === 5 ? ok(data("x")) : openClose());
  await new Promise((done) => {
    resumableLogStream("/api/vs/scripts/logs?stream=1", {
      onData: () => ev.push("data"), onStopped: (w, s) => { ev.push(`stopped:${w}:${s}`); done(); },
    }, { fetchImpl, backoffMs: [1] });
  });
  assert.equal(calls, 5 + LOG_STREAM_MAX_FAILURES, "4 empty opens, 1 healthy (reset), then the full give-up run");
  assert.deepEqual(ev, ["data", "stopped:refused:null"]);
});

test("2406: an empty 2xx (no body) retries as a drop, and the log note never reads 'refused (HTTP 200)'", async () => {
  const statuses = [];
  let calls = 0;
  const stop = resumableTerminalStream(BASE, { onData() {}, onExit() {}, onGone() {}, onGap() {}, onRetry: (s) => statuses.push(s) }, {
    fetchImpl: async () => (++calls === 1 ? new Response(null, { status: 200 }) : new Promise(() => {})),
    sleep: async () => {},
  });
  await settle();
  stop();
  assert.deepEqual(statuses, [null]);
  assert.equal(logStreamRetryNote(null), "Log stream dropped. Reconnecting…");
  assert.equal(logStreamRetryNote(403), "Log stream refused (HTTP 403). Retrying…");
  assert.doesNotMatch(logStreamRetryNote(null), /HTTP 200|refused/);
  const panel = readFileSync(new URL("../src/ScriptsPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /note: logStreamRetryNote\(status\)/, "ScriptsPanel uses the shared note");
  assert.equal(logStreamStoppedNote("refused", null), "Log stream stopped after repeated drops. Close and reopen Logs to try again.");
  assert.equal(logStreamStoppedNote("refused", 403), "Log stream stopped after repeated refusals (HTTP 403). Close and reopen Logs to try again.");
  assert.match(panel, /note: logStreamStoppedNote\(why, status\)/, "ScriptsPanel passes the stop status (idea-2460)");
});

// ---- idea-2379 L1: visible retry notice after repeated failures; stop on repeated HTTP 401 ----------------------------

test("2379: onRetryNotice fires once per outage after TERMINAL_RETRY_NOTICE_AFTER failures and resets only on healthy data/ping", async () => {
  const ev = [];
  let calls = 0;
  let idle;
  const done = new Promise((r) => { idle = r; });
  const script = [
    // Outage 1: 4 failures stay silent, 5th notifies once, 6th and 7th (incl. empty 200) do not spam.
    status(403), status(403), status(403), status(403), status(403), status(403), openClose(),
    // Healthy data resets the outage flag and fires onRetryRecovered before onData.
    ok(data("$ ", 2)),
    // Outage 2: 4 drops stay silent, 5th notifies once for null (network drop), then a ping recovers it.
    new TypeError("offline"), status(502), openClose(), new TypeError("offline"), new TypeError("offline"),
    ok(": ping\n\n"),
    // A brief 4-failure blip after recovery stays quiet.
    status(503), status(503), status(503), status(503),
  ];
  const stop = resumableTerminalStream(BASE, {
    onData: (d) => ev.push(`data:${d}`),
    onExit: () => assert.fail("no exit"),
    onGone: () => assert.fail("no gone"),
    onGap: () => {},
    onRetryNotice: (s) => ev.push(`notice:${s}`),
    onRetryRecovered: () => ev.push("recovered"),
    onGiveUp: () => assert.fail("403/5xx/drops never give up on terminals"),
  }, {
    fetchImpl: async () => {
      calls++;
      const next = script.shift();
      if (!next) { idle(); return new Promise(() => {}); }
      if (next instanceof Error) throw next;
      return next;
    },
    sleep: async () => {},
  });
  await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]);
  stop();
  assert.equal(TERMINAL_RETRY_NOTICE_AFTER, 5);
  assert.deepEqual(ev, ["notice:403", "recovered", "data:$ ", "notice:null", "recovered"]);
  assert.equal(calls, 19);
  assert.match(terminalRetryNotice(null), /connection lost.*retrying/);
  assert.match(terminalRetryNotice(401), /HTTP 401.*sign in or re-pair/);
  assert.match(terminalRetryNotice(403), /HTTP 403.*retrying/);
  assert.equal(TERMINAL_RECONNECTED_NOTICE, "\r\n[reconnected]\r\n");
});

test("2379: repeated HTTP 401 notifies once after 5 failures and stops after TERMINAL_AUTH_MAX_FAILURES", async () => {
  const ev = [];
  let calls = 0;
  let stopped;
  const done = new Promise((r) => { stopped = r; });
  resumableTerminalStream(BASE, {
    onData: () => assert.fail("no data"),
    onExit: () => assert.fail("no exit"),
    onGone: () => assert.fail("no gone"),
    onGap: () => {},
    onRetryNotice: (s) => ev.push(`notice:${s}`),
    onGiveUp: (s) => { ev.push(`giveup:${s}`); stopped(); },
  }, {
    fetchImpl: async () => { calls++; return status(401); },
    sleep: async () => {},
  });
  await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]);
  assert.equal(TERMINAL_AUTH_MAX_FAILURES, 12);
  assert.equal(calls, TERMINAL_AUTH_MAX_FAILURES);
  assert.deepEqual(ev, ["notice:401", "giveup:401"]);
  assert.match(terminalGiveUpNotice(401), /HTTP 401.*reopen this terminal/);
});

test("2379: a non-401 refusal resets the consecutive 401 counter (never stops on intermittent auth)", async () => {
  let calls = 0;
  const ev = [];
  let idle;
  const done = new Promise((r) => { idle = r; });
  const script = [
    ...Array.from({ length: TERMINAL_AUTH_MAX_FAILURES - 1 }, () => status(401)),
    status(503), // breaks the 401 streak
    ...Array.from({ length: TERMINAL_AUTH_MAX_FAILURES - 1 }, () => status(401)),
    ok(data("ok", 2)),
  ];
  const stop = resumableTerminalStream(BASE, {
    onData: (d) => ev.push(`data:${d}`),
    onExit: () => assert.fail("no exit"),
    onGone: () => assert.fail("no gone"),
    onGap: () => {},
    onRetryNotice: (s) => ev.push(`notice:${s}`),
    onRetryRecovered: () => ev.push("recovered"),
    onGiveUp: () => assert.fail("streak was broken before TERMINAL_AUTH_MAX_FAILURES"),
  }, {
    fetchImpl: async () => {
      calls++;
      const next = script.shift();
      if (!next) { idle(); return new Promise(() => {}); }
      return next;
    },
    sleep: async () => {},
  });
  await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]);
  stop();
  assert.deepEqual(ev, ["notice:401", "recovered", "data:ok"]);
  assert.equal(calls, (TERMINAL_AUTH_MAX_FAILURES - 1) * 2 + 3);
});

test("2379: TerminalPanel wires retry notice, recovery notice and give-up notice", () => {
  const panel = readFileSync(new URL("../src/TerminalPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /onRetryNotice: \(status\) => writeToTerm\(id, terminalRetryNotice\(status\)\)/);
  assert.match(panel, /onRetryRecovered: \(\) => writeToTerm\(id, TERMINAL_RECONNECTED_NOTICE\)/);
  assert.match(panel, /onGiveUp: \(status\) => writeToTerm\(id, terminalGiveUpNotice\(status\)\)/);
});
