import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { addPending, dropMatched, failPending, getPending, markDelivered, noteAgentSeq, reconcile, resetPending } from "../src/pendingSend.ts";
import { maxEntrySeq } from "../src/timelineFilter.ts";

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

test("restart before ack + reconnect clears ghost bubbles by clientMsgId (even with chip-prefixed text and null baselineSeq)", () => {
  resetPending();
  const agent = "rn-hub73";
  // No noteAgentSeq yet (right after handoff): baselineSeq is null, delivered is false (ack lost in server restart).
  const p1 = addPending(agent, "will it need a new install?\n\nAnywy release 0.5", 10_000);
  const p2 = addPending(agent, "yeye", 11_000);
  assert.equal(getPending()[0].baselineSeq, null);
  assert.equal(getPending()[0].delivered, false);

  const chipWrapped = (body, clientMsgId, seqStart) => ({
    seqStart,
    item: {
      type: "user_message",
      owner: true,
      clientMsgId,
      text: `# Context chips (vibesquad, from vs records; capped 6000 chars)\n\n## Active work\n- none\n\n${body}`,
    },
    timestamp: new Date(9_000 + seqStart).toISOString(),
  });
  const divider = { item: { type: "handoff_pickup", label: "Overlord picked up where it left off", agentId: agent }, seqStart: -1, sourceAgentId: agent };
  const entries = [
    divider,
    chipWrapped("will it need a new install?\n\nAnywy release 0.5", p1, 1),
    chipWrapped("yeye", p2, 5),
  ];

  const matches = reconcile(getPending(), entries);
  assert.deepEqual(matches.map((m) => m.id), [p1, p2]);
  dropMatched(matches);
  assert.deepEqual(getPending(), []);
});

test("two identical texts sent on purpose stay distinct by clientMsgId; an undelivered twin stays visible", () => {
  resetPending();
  const agent = "rn-twin";
  noteAgentSeq(agent, 20);
  const first = addPending(agent, "yeye", 10_000);
  const second = addPending(agent, "yeye", 10_500);
  const entryFor = (clientMsgId, seqStart) => ({
    seqStart,
    item: { type: "user_message", owner: true, clientMsgId, text: "yeye" },
    timestamp: new Date(10_000 + seqStart).toISOString(),
  });

  // Only the second message landed: first stays visible as unsent.
  const onlySecond = reconcile(getPending(), [entryFor(second, 21)]);
  assert.deepEqual(onlySecond.map((m) => m.id), [second]);
  dropMatched(onlySecond);
  assert.deepEqual(getPending().map((p) => p.id), [first]);

  // Now simulate both sent and both arriving: both match their own entries (two distinct messages).
  const third = addPending(agent, "yeye", 11_000);
  const both = reconcile(getPending(), [entryFor(first, 22), entryFor(third, 23)]);
  assert.deepEqual(both.map((m) => m.id), [first, third]);
  dropMatched(both);
  assert.deepEqual(getPending(), []);
});

test("truly undelivered message stays visible and cannot be cleared by another message's clientMsgId or agent traffic", () => {
  resetPending();
  const agent = "rn-unsent";
  noteAgentSeq(agent, 30);
  const unsent = addPending(agent, "yeye", 10_000);
  const otherOwnerMsg = {
    seqStart: 31,
    item: { type: "user_message", owner: true, clientMsgId: "other-tab-id", text: "yeye" },
    timestamp: new Date(10_100).toISOString(),
  };
  const collidingAgentMsg = {
    seqStart: 32,
    item: { type: "user_message", owner: false, senderId: "rn-worker", clientMsgId: unsent, text: "yeye" },
    timestamp: new Date(10_200).toISOString(),
  };
  assert.deepEqual(reconcile(getPending(), [otherOwnerMsg, collidingAgentMsg]), []);
  assert.equal(getPending().length, 1);

  // Even a full 60-entry tail scrolled past baseline must not clear an undelivered bubble.
  const tail = Array.from({ length: 60 }, (_, i) => ({ item: { type: "assistant_message", text: "x" }, seqStart: 100 + i }));
  assert.deepEqual(reconcile(getPending(), tail), []);
});

test("legacy # Context chips entry without clientMsgId still matches multi-paragraph owner text", () => {
  resetPending();
  const agent = "rn-legacy";
  const body = "first paragraph\n\nsecond paragraph";
  const id = addPending(agent, body, 10_000);
  const legacyEntry = {
    seqStart: 4,
    item: {
      type: "user_message",
      owner: true,
      text: `# Context chips (vibesquad, from vs records; capped 6000 chars)\n\n## Active work\n- none\n\n${body}`,
    },
    timestamp: new Date(10_200).toISOString(),
  };
  const matches = reconcile(getPending(), [legacyEntry]);
  assert.deepEqual(matches.map((m) => m.id), [id]);
  dropMatched(matches);
  assert.deepEqual(getPending(), []);
});

test("legacy # Context chips entry compares only the full owner body, not a trailing paragraph", () => {
  resetPending();
  const agent = "rn-chips-suffix";
  noteAgentSeq(agent, 10);
  const undelivered = addPending(agent, "yeye", 10_000);
  const olderWrapped = {
    seqStart: 11,
    item: {
      type: "user_message",
      owner: true,
      text: "# Context chips (onechat, from vs records; capped 6000 chars)\n\n## Latest owner reply (quoted context)\n- \"earlier\"\n\n## Active work\n- none\n\nhello\n\nyeye",
    },
    timestamp: new Date(10_100).toISOString(),
  };
  // Undelivered "yeye" must not be claimed by the older "hello\n\nyeye" row.
  assert.deepEqual(reconcile(getPending(), [olderWrapped]), []);
  assert.deepEqual(getPending().map((p) => p.id), [undelivered]);

  // The full owner body still matches.
  resetPending();
  noteAgentSeq(agent, 10);
  const full = addPending(agent, "hello\n\nyeye", 10_000);
  assert.deepEqual(reconcile(getPending(), [olderWrapped]).map((m) => m.id), [full]);

  // A user-authored markdown heading after the chips preamble is kept as part of the body.
  resetPending();
  noteAgentSeq(agent, 10);
  const afterHeading = addPending(agent, "yeye", 10_000);
  const userHeadingWrapped = {
    seqStart: 12,
    item: {
      type: "user_message",
      owner: true,
      text: "# Context chips (onechat, from vs records; capped 6000 chars)\n\n## Active work\n- none\n\n## Notes\n\nyeye",
    },
    timestamp: new Date(10_200).toISOString(),
  };
  assert.deepEqual(reconcile(getPending(), [userHeadingWrapped]), []);
  assert.deepEqual(getPending().map((p) => p.id), [afterHeading]);
});

test("Hub73 incident: exact owner text without chips or clientMsgId is blocked by poisoned Hub72 baselineSeq and clears with Hub73 seq", () => {
  resetPending();
  const seq36Text = "will it need a new install? got a new phone. if so, can we try and simply the phone too while were at it. having to download that cert or wahtever is kinda annoying when paseo doesnt require it.\n\nAnywy id like to try and get a .5 release done today now that the imporrtant part of the revamp is done. once phone is ready wew probably throw that together, update the wiwki, yatta yatta";
  const seq62Text = "yeye";
  const entries = [
    { seqStart: 36, item: { type: "user_message", owner: true, text: seq36Text }, timestamp: new Date(1798207815428).toISOString() },
    { seqStart: 62, item: { type: "user_message", owner: true, text: seq62Text }, timestamp: new Date(1798207890698).toISOString() },
  ];

  // Poisoned baselineSeq from predecessor Hub72 (rn-7b87c454809d, last seq 2836) rejects both visible rows.
  const poisonedAgent = "rn-acb96018d468-poisoned";
  noteAgentSeq(poisonedAgent, 2836);
  addPending(poisonedAgent, seq36Text, 1798207815000);
  addPending(poisonedAgent, seq62Text, 1798207890000);
  assert.deepEqual(reconcile(getPending(), entries), []);

  // With Hub73's own seq as baseline (before seq 36), both exact-text rows clear without chips or clientMsgId even while delivered=false.
  resetPending();
  const cleanAgent = "rn-acb96018d468-clean";
  noteAgentSeq(cleanAgent, 23);
  const p1 = addPending(cleanAgent, seq36Text, 1798207815000);
  const p2 = addPending(cleanAgent, seq62Text, 1798207890000);
  const matches = reconcile(getPending(), entries);
  assert.deepEqual(matches.map((m) => m.id), [p1, p2]);
  dropMatched(matches);
  assert.deepEqual(getPending(), []);
});

test("Timeline noteAgentSeq/noteTimelineOffers effect skips stale predecessor entries until loadedAgentId === agentId", () => {
  const timelineSrc = readFileSync(new URL("../src/Timeline.tsx", import.meta.url), "utf8");
  const idx = timelineSrc.indexOf("noteAgentSeq(agentId,");
  assert.ok(idx >= 0, "could not locate noteAgentSeq(agentId, ...) in src/Timeline.tsx");
  const start = timelineSrc.lastIndexOf("useEffect(() => {", idx);
  const end = timelineSrc.indexOf("]);", idx);
  assert.ok(start >= 0 && end > idx, "could not locate enclosing useEffect");
  const effectMatch = timelineSrc.slice(start, end + 3).match(/^useEffect\(\(\)\s*=>\s*\{([\s\S]*)\},\s*\[([^\]]+)\]\);$/);
  assert.ok(effectMatch, "could not parse noteAgentSeq useEffect in src/Timeline.tsx");
  const [, body, depsRaw] = effectMatch;
  const deps = depsRaw.split(",").map((d) => d.trim()).filter(Boolean);
  assert.ok(deps.includes("loadedAgentId"), `expected loadedAgentId in effect deps, got [${deps.join(", ")}]`);

  const runEffect = new Function(
    "agentId",
    "loadedAgentId",
    "entries",
    "gap",
    "noteTimelineOffers",
    "noteAgentSeq",
    "maxEntrySeq",
    body,
  );

  resetPending();
  const oldLead = "rn-7b87c454809d-effect";
  const newLead = "rn-acb96018d468-effect";
  const oldEntries = [{ seqStart: 2836, item: { type: "assistant_message", text: "old lead tail" } }];
  const newEntries = [{ seqStart: 23, item: { type: "assistant_message", text: "new lead boot" } }];
  const newOwnerMsg = { seqStart: 36, item: { type: "user_message", owner: true, text: "yeye" }, timestamp: new Date(1798207890698).toISOString() };
  const offers = [];
  const spyOffers = (id, list) => offers.push([id, list]);

  // While switching leads (loadedAgentId is still the old lead or null), neither offer nor seq is recorded for the new lead.
  runEffect(newLead, oldLead, oldEntries, null, spyOffers, noteAgentSeq, maxEntrySeq);
  runEffect(newLead, null, oldEntries, null, spyOffers, noteAgentSeq, maxEntrySeq);
  runEffect(newLead, oldLead, [], { entries: oldEntries }, spyOffers, noteAgentSeq, maxEntrySeq);
  assert.deepEqual(offers, []);

  const beforeLoad = addPending(newLead, "yeye", 1798207890000);
  assert.equal(getPending()[0].baselineSeq, null, "old lead's seq 2836 must not poison the new lead's baselineSeq");
  assert.deepEqual(reconcile(getPending(), [newOwnerMsg]).map((m) => m.id), [beforeLoad]);

  // Once loadedAgentId matches agentId, both noteTimelineOffers and noteAgentSeq run for the new lead.
  resetPending();
  runEffect(newLead, newLead, newEntries, null, spyOffers, noteAgentSeq, maxEntrySeq);
  assert.deepEqual(offers, [[newLead, newEntries]]);
  const afterLoad = addPending(newLead, "yeye", 1798207890000);
  assert.equal(getPending()[0].baselineSeq, 23);
  assert.deepEqual(reconcile(getPending(), [newOwnerMsg]).map((m) => m.id), [afterLoad]);
});

test("clock skew alone does not keep an undelivered exact-text ghost past baselineSeq, while older entries cannot claim it", () => {
  resetPending();
  const agent = "rn-skew";
  noteAgentSeq(agent, 50);
  // Device clock is 10 minutes ahead of server; ack lost (delivered=false); no clientMsgId.
  const id = addPending(agent, "hello", 1_000_000);
  const olderSameSeq = { seqStart: 50, item: { type: "user_message", owner: true, text: "hello" }, timestamp: new Date(1_000_000).toISOString() };
  assert.deepEqual(reconcile(getPending(), [olderSameSeq]), []);

  const landedSkewed = { seqStart: 51, item: { type: "user_message", owner: true, text: "hello" }, timestamp: new Date(1_000_000 - 600_000).toISOString() };
  const matches = reconcile(getPending(), [olderSameSeq, landedSkewed]);
  assert.deepEqual(matches.map((m) => m.id), [id]);
  dropMatched(matches);
  assert.deepEqual(getPending(), []);
});

test("handoff_pickup divider (seqStart: -1) does not disable Pass 2 tail scroll-out clearing", () => {
  resetPending();
  const agent = "rn-handoff-tail";
  noteAgentSeq(agent, 50);
  const id = addPending(agent, "original", 10_000);
  const divider = { item: { type: "handoff_pickup", label: "Overlord picked up where it left off", agentId: agent }, seqStart: -1, sourceAgentId: agent };
  const tail = Array.from({ length: 60 }, (_, i) => ({ item: { type: "assistant_message", text: "x" }, seqStart: 100 + i }));
  // Undelivered stays visible.
  assert.deepEqual(reconcile(getPending(), [divider, ...tail]), []);
  // Delivered clears even with the synthetic divider present.
  markDelivered(id);
  assert.deepEqual(reconcile(getPending(), [divider, ...tail]).map((m) => m.id), [id]);
});
