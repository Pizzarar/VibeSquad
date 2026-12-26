// idea-2923 round 4 M1: the clients re-fetch the seat list while any seat is pending and stop once none is.
import test from "node:test";
import assert from "node:assert/strict";
import { SEAT_FETCH_TIMEOUT_TEXT, anySeatPending, anySeatTransientFailure, isTransientSeatCheckFailure, sharedSeatLoader, watchSeats } from "../src/seatWatch.ts";

const settle = () => new Promise(r => setTimeout(r, 30));
const lists = (...states) => {
  const calls = [];
  const load = signal => { calls.push(signal); const i = Math.min(calls.length - 1, states.length - 1); return Promise.resolve({ seats: states[i] }); };
  return { calls, load };
};
const P = { available: false, pending: true }, OK = { available: true }, OFF = { available: false };

test("anySeatPending reads only pending: true", () => {
  assert.equal(anySeatPending([OK, OFF]), false);
  assert.equal(anySeatPending([OK, P]), true);
  assert.equal(anySeatPending(undefined), false);
  assert.equal(anySeatPending([{ available: false, pending: "true" }]), false);
});

test("re-fetches while a seat is pending and stops at the first list with none", async () => {
  const { calls, load } = lists([OK, P], [OK, P], [OK, OK]);
  const replies = [];
  const cancel = watchSeats(load, { onReply: r => replies.push(r.seats), onError: e => assert.fail(String(e)) }, { delays: [1, 1] });
  await settle();
  assert.equal(calls.length, 3);
  assert.deepEqual(replies.at(-1), [OK, OK]);
  await settle();
  assert.equal(calls.length, 3, "no fetch after the verdict");
  cancel();
});

test("no pending seat: one fetch only", async () => {
  const { calls, load } = lists([OK, OFF]);
  watchSeats(load, { onReply() {}, onError: e => assert.fail(String(e)) }, { delays: [1] });
  await settle();
  assert.equal(calls.length, 1);
});

test("transient app version check failure auto-retries (bounded) and recovers without errors", async () => {
  const UNREADABLE = { available: false, reason: "unavailable: could not read `codex --version` (the tools-off proof covers codex-cli 0.177.3)" };
  const CHANGED = { available: false, reason: "unavailable: `codex` changed while its version was read; retry" };
  const BAD_VER = { available: false, reason: "unavailable: codex-cli 0.178.0 is not the tools-off-probed version (codex-cli 0.177.3)" };
  const MISSING = { available: false, reason: "unavailable: `codex` is not installed (the tools-off proof covers codex-cli 0.177.3)" };
  const CAPPED = { available: false, reason: "capped" };
  assert.equal(isTransientSeatCheckFailure(UNREADABLE), true);
  assert.equal(isTransientSeatCheckFailure(CHANGED), true);
  assert.equal(isTransientSeatCheckFailure(BAD_VER), false);
  assert.equal(isTransientSeatCheckFailure(MISSING), false);
  assert.equal(isTransientSeatCheckFailure(CAPPED), false);
  assert.equal(isTransientSeatCheckFailure(OK), false);
  assert.equal(isTransientSeatCheckFailure({ ...UNREADABLE, pending: true }), false);
  assert.equal(anySeatTransientFailure([OK, BAD_VER, MISSING, CAPPED]), false);
  assert.equal(anySeatTransientFailure([OK, UNREADABLE]), true);

  // Recovers on the second check.
  const r1 = lists([OK, UNREADABLE], [OK, OK]);
  const replies = [];
  watchSeats(r1.load, {
    onReply: r => replies.push(r.seats),
    onError: e => assert.fail(String(e)),
    onGiveUp: () => assert.fail("no give up on transient"),
  }, { transientDelays: [1, 1] });
  await settle();
  assert.equal(r1.calls.length, 2);
  assert.deepEqual(replies.at(-1), [OK, OK]);

  // Bounded: stops after transientDelays are exhausted.
  const r2 = lists([OK, UNREADABLE]);
  watchSeats(r2.load, {
    onReply() {},
    onError: e => assert.fail(String(e)),
    onGiveUp: () => assert.fail("no give up on transient"),
  }, { transientDelays: [1, 1] });
  await settle();
  assert.equal(r2.calls.length, 3, "initial fetch + 2 transient retries");
});

test("cancel stops polling and aborts the in-flight load; a late reply is ignored", async () => {
  let release;
  const signals = [];
  const replies = [];
  const cancel = watchSeats(signal => { signals.push(signal); return new Promise(r => { release = r; }); },
    { onReply: r => replies.push(r), onError: () => assert.fail("no error") }, { delays: [1] });
  cancel();
  assert.equal(signals[0].aborted, true);
  release({ seats: [P] });
  await settle();
  assert.deepEqual(replies, []);
  assert.equal(signals.length, 1);
});

test("gives up after max re-fetches with a seat still pending; an error stops polling", async () => {
  const { calls, load } = lists([P]);
  let gaveUp = 0;
  watchSeats(load, { onReply() {}, onError: () => assert.fail("no error"), onGiveUp: () => gaveUp++ }, { delays: [1], max: 3 });
  await settle(); await settle();
  assert.equal(calls.length, 4, "the first load plus 3 re-fetches");
  assert.equal(gaveUp, 1);
  const errors = [];
  let n = 0;
  watchSeats(() => (++n === 1 ? Promise.resolve({ seats: [P] }) : Promise.reject(new Error("offline"))),
    { onReply() {}, onError: e => errors.push(e.message) }, { delays: [1] });
  await settle(); await settle();
  assert.deepEqual(errors, ["offline"]);
  assert.equal(n, 2);
});

// idea-2923 round 5 M2: a stalled seat refresh must not leave the launch card checking forever, and a shared GET that hung
// must not be joined again by a retry or a remount.
const hungFetch = () => {
  const calls = [];
  const fetchSeats = signal => { calls.push(signal); return new Promise(() => {}); }; // never settles, ignores its signal
  return { calls, fetchSeats };
};

test("round 5 M2: a hung load times out with onError (the retry trigger), and its signal is aborted", async () => {
  const { calls, fetchSeats } = hungFetch();
  const errors = [];
  watchSeats(fetchSeats, { onReply: () => assert.fail("no reply"), onError: e => errors.push(e.message) }, { timeoutMs: 20 });
  await settle();
  assert.deepEqual(errors, [SEAT_FETCH_TIMEOUT_TEXT]);
  assert.equal(calls[0].aborted, true);
  // A timeout stops polling: no further load until the caller retries.
  await settle();
  assert.equal(calls.length, 1);
});

test("round 5 M2: shared GET: hung => timeout => retry (and remount) issue a fresh request, not the hung one", async () => {
  const calls = [];
  let answer;
  const fetchSeats = signal => {
    calls.push(signal);
    // The first GET hangs; later ones answer.
    return calls.length === 1 ? new Promise(() => {}) : Promise.resolve(answer);
  };
  const live = sharedSeatLoader(fetchSeats);
  // Two cards share the first (hung) GET.
  const errors = [];
  const cancelA = watchSeats(s => live(s), { onReply: () => assert.fail("no reply"), onError: e => errors.push(e.message) }, { timeoutMs: 20 });
  const cancelB = watchSeats(s => live(s), { onReply: () => assert.fail("no reply"), onError: e => errors.push(e.message) }, { timeoutMs: 20 });
  await settle();
  assert.equal(calls.length, 1, "the cards shared one GET");
  assert.deepEqual(errors, [SEAT_FETCH_TIMEOUT_TEXT, SEAT_FETCH_TIMEOUT_TEXT], "both cards left checking (Retry seats shows)");
  assert.equal(calls[0].aborted, true, "the hung GET was aborted once no card waited on it");
  cancelA(); cancelB();
  // Retry seats: a fresh GET that answers.
  answer = { seats: [{ available: true }] };
  const replies = [];
  watchSeats(s => live(s), { onReply: r => replies.push(r.seats), onError: e => assert.fail(String(e)) }, { timeoutMs: 1000 });
  await settle();
  assert.equal(calls.length, 2, "retry issued a fresh request");
  assert.deepEqual(replies, [[{ available: true }]]);
});

test("round 5 M2: shared GET: unmount before the deadline drops it, so a remount does not reuse it", async () => {
  const { calls, fetchSeats } = hungFetch();
  const live = sharedSeatLoader(fetchSeats);
  const unmount = watchSeats(s => live(s), { onReply() {}, onError: () => assert.fail("no error after cancel") }, { timeoutMs: 1000 });
  await settle();
  unmount();
  assert.equal(calls[0].aborted, true, "the last waiter leaving aborts the shared GET");
  const remount = watchSeats(s => live(s), { onReply() {}, onError() {} }, { timeoutMs: 1000 });
  await settle();
  assert.equal(calls.length, 2, "the remount issued a fresh request");
  assert.equal(calls[1].aborted, false);
  remount();
});

test("round 5 M2: shared GET: one card leaving keeps it for the other; a rejection is not retried by sharing", async () => {
  let release;
  const calls = [];
  const live = sharedSeatLoader(signal => { calls.push(signal); return new Promise(r => { release = r; }); });
  const a = new AbortController();
  const first = live(a.signal);
  const second = live();
  a.abort(new Error("left"));
  await assert.rejects(first, /left/);
  assert.equal(calls[0].aborted, false, "another caller still waits");
  release({ seats: [] });
  assert.deepEqual(await second, { seats: [] });
  // Settled: the next call is a new request. A failing request rejects every waiter, then is dropped.
  const failing = sharedSeatLoader(() => Promise.reject(new Error("offline")));
  await assert.rejects(failing(), /offline/);
  const pre = new AbortController(); pre.abort(new Error("already"));
  await assert.rejects(live(pre.signal), /already/);
  assert.equal(calls.length, 1, "an already-aborted caller never starts a request");
});
