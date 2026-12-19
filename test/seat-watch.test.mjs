// idea-2923 round 4 M1: the clients re-fetch the seat list while any seat is pending and stop once none is.
import test from "node:test";
import assert from "node:assert/strict";
import { anySeatPending, watchSeats } from "../src/seatWatch.ts";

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
