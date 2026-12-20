import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { addPending, dropMatched, failPending, getPending, noteAgentSeq, reconcile, resetPending } from "../src/pendingSend.ts";

test("a late timeline echo removes a failed optimistic bubble", () => {
  resetPending();
  const id = addPending("late-echo", "  send this  ", 10_000);
  failPending(id, "VibeSquad server unreachable");
  const entry = (text, time) => ({
    item: { type: "user_message", text },
    timestamp: new Date(time).toISOString(),
  });

  assert.deepEqual(reconcile(getPending(), [entry("send this", 4_999), entry("other", 10_500)]), []);
  const matches = reconcile(getPending(), [entry("send this", 9_000)]);
  assert.deepEqual(matches.map((match) => match.id), [id]);
  dropMatched(matches);
  assert.deepEqual(getPending(), []);
});

test("a live send claims an identical echo before an older failed send", () => {
  resetPending();
  const agent = "identical-echo";
  noteAgentSeq(agent, 10);
  const failedId = addPending(agent, "same text", 10_000);
  failPending(failedId, "Failed to fetch");
  const pendingId = addPending(agent, "same text", 11_000);
  const echo = { item: { type: "user_message", text: "same text" }, seqStart: 11 };

  const matches = reconcile(getPending(), [echo]);
  assert.deepEqual(matches.map((match) => match.id), [pendingId]);
  dropMatched(matches);
  assert.deepEqual(getPending().map(({ id, state }) => ({ id, state })), [
    { id: failedId, state: "failed" },
  ]);
  assert.deepEqual(reconcile(getPending(), [echo]), []);

  const lateMatches = reconcile(getPending(), [echo, { ...echo, seqStart: 12 }]);
  assert.deepEqual(lateMatches.map((match) => match.id), [failedId]);
  dropMatched(lateMatches);
  assert.deepEqual(getPending(), []);
});

const src = new URL("../src/", import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(src.href) && /^\.\/[\w-]+$/.test(specifier)) {
      if (specifier === "./demo") {
        return { url: "data:text/javascript,export let demoAgents,demoArchived,demoProviderUsage,demoWorkspaces", shortCircuit: true };
      }
      return nextResolve(new URL(`${specifier}.ts`, context.parentURL).href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { sendMessage, retrySend } = await import("../src/paseo.ts");
hooks.deregister();

test("a restart gets one automatic retry after two seconds with the original body", async (t) => {
  resetPending();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    assert.equal(url, "/__vibesquad/runner/agents/rn-restart/input");
    bodies.push(JSON.parse(body));
    return bodies.length === 1
      ? Response.json({ error: "VibeSquad server unreachable" }, { status: 502 })
      : Response.json({});
  });
  const images = [{ data: "aW1hZ2U=", mimeType: "image/png" }];
  const sending = sendMessage("rn-restart", "send this", images, { activeTurnBehavior: "interrupt" });
  await setImmediate();
  const [pending] = getPending();
  assert.equal(pending.state, "pending");
  assert.ok(pending.clientMsgId);
  t.mock.timers.tick(1999);
  assert.equal(bodies.length, 1);
  t.mock.timers.tick(1);
  await sending;
  assert.deepEqual(bodies, Array.from({ length: 2 }, () => ({
    text: "send this", images, activeTurnBehavior: "interrupt", clientMsgId: pending.clientMsgId,
  })));
  assert.equal(getPending()[0].delivered, true);
});

test("a second transport failure surfaces and manual Retry reuses the id", async (t) => {
  resetPending();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (_url, { body }) => {
    bodies.push(JSON.parse(body));
    if (bodies.length <= 2) throw new TypeError("Failed to fetch");
    return Response.json({});
  });
  const rejected = assert.rejects(sendMessage("rn-offline", "hello"), /Failed to fetch/);
  await setImmediate();
  t.mock.timers.tick(2000);
  await rejected;
  assert.equal(bodies.length, 2);
  const [failed] = getPending();
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "Failed to fetch");
  await Promise.all([retrySend(failed.id), retrySend(failed.id)]);
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies.map((body) => body.clientMsgId), Array(3).fill(failed.clientMsgId));
});

test("an ordinary send rejection fails immediately and a separate send gets its own id", async (t) => {
  resetPending();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Agent closed" }, { status: 409 }));
  await assert.rejects(sendMessage("rn-closed", "same text"), /Agent closed/);
  await assert.rejects(sendMessage("rn-closed", "same text"), /Agent closed/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.notEqual(getPending()[0].clientMsgId, getPending()[1].clientMsgId);
});

test("an identical echo already in the send baseline cannot hide a failed bubble", () => {
  resetPending();
  noteAgentSeq("already-visible", 10);
  const id = addPending("already-visible", "same text", 10_000);
  failPending(id, "Agent closed");
  const entry = { item: { type: "user_message", text: "same text" }, seqStart: 10 };
  assert.deepEqual(reconcile(getPending(), [entry]), []);
  assert.deepEqual(reconcile(getPending(), [{ ...entry, seqStart: 11 }]).map((match) => match.id), [id]);
});

test("fallback ids distinguish sends created at the same time", (t) => {
  resetPending();
  t.mock.getter(globalThis, "crypto", () => undefined);
  const first = addPending("fallback", "same text", 10_000);
  const second = addPending("fallback", "same text", 10_000);
  assert.notEqual(first, second);
  assert.deepEqual(getPending().map((pending) => pending.clientMsgId), [first, second]);
});
