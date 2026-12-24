import assert from "node:assert/strict";
import test from "node:test";
import { computeBackstageRuns, findLatestFinishedReply, hasOwnerReadableMessage } from "../src/oneChatBackstage.ts";
import { mergeTailPage } from "../src/timelineFilter.ts";

const hasVsFence = (text) => /```[ \t]*vs:/i.test(text);
const isFailedTool = (item) => item?.type === "tool_call" && (item?.status === "failed" || item?.status === "error" || !!item?.error);

// ── 1. Backstage fold rule (Requirement 3 + Requirement 2 predicate) ────────

test("compactOverlordChat keeps newest finished reply readable even when started by an agent or server, while folding older replies and incoming messages", () => {
  const agentMsg1 = { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Lane 1 ping" } };
  const agentTool1 = { seqStart: 1, turnOwner: "rn-lane-1", item: { type: "tool_call", name: "Bash", status: "completed" } };
  const agentReply1 = { seqStart: 2, turnOwner: "rn-lane-1", turnEnd: true, item: { type: "assistant_message", text: "Older agent reply" } };

  const serverMsg2 = { seqStart: 3, turnOwner: "server", item: { type: "user_message", serverPing: true, text: "Watch fired" } };
  const serverTool2 = { seqStart: 4, turnOwner: "server", item: { type: "tool_call", name: "Bash", status: "completed" } };
  const serverReply2 = { seqStart: 5, turnOwner: "server", turnEnd: true, item: { type: "assistant_message", text: "Newest finished Overlord reply" } };

  const entries = [agentMsg1, agentTool1, agentReply1, serverMsg2, serverTool2, serverReply2];
  assert.equal(findLatestFinishedReply(entries), serverReply2);

  const runs = computeBackstageRuns(entries, true, { hasVsFence, isFailedTool });
  assert.equal(runs.has(agentMsg1), true, "older agent incoming message stays folded");
  assert.equal(runs.has(agentTool1), true, "older agent tool stays folded");
  assert.equal(runs.has(agentReply1), true, "older agent reply stays folded");
  assert.equal(runs.has(serverMsg2), true, "newest server incoming message stays folded");
  assert.equal(runs.has(serverTool2), true, "newest server tool stays folded");
  assert.equal(runs.has(serverReply2), false, "newest finished reply stays readable");
});

test("while a new agent turn runs (open tool or partial streaming reply), the last finished reply stays visible", () => {
  const msg1 = { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Check-in 1" } };
  const reply1 = { seqStart: 1, turnOwner: "rn-lane-1", turnEnd: true, item: { type: "assistant_message", text: "Last finished reply" } };
  const msg2 = { seqStart: 2, turnOwner: "rn-lane-2", item: { type: "user_message", senderId: "rn-lane-2", text: "Check-in 2" } };
  const openTool = { seqStart: 3, turnOwner: "rn-lane-2", item: { type: "tool_call", name: "Bash", status: "running" } };

  const withOpenTool = [msg1, reply1, msg2, openTool];
  const runs1 = computeBackstageRuns(withOpenTool, true, {
    hasVsFence,
    isFailedTool,
    isOpenTool: (e) => e === openTool,
  });
  assert.equal(runs1.has(msg1), true, "previous incoming agent msg stays folded");
  assert.equal(runs1.has(reply1), false, "last finished reply stays visible while next turn runs");
  assert.equal(runs1.has(msg2), true, "running turn incoming agent msg stays folded");
  assert.equal(runs1.has(openTool), false, "open tool stays out of fold");

  // Even once the new turn emits an unfinished streaming chunk (no turnEnd yet), the last finished reply stays visible.
  const partialReply = { seqStart: 4, turnOwner: "rn-lane-2", item: { type: "assistant_message", text: "Half-written..." } };
  const withStreaming = [msg1, reply1, msg2, openTool, partialReply];
  const runs2 = computeBackstageRuns(withStreaming, true, {
    hasVsFence,
    isFailedTool,
    isOpenTool: (e) => e === openTool,
  });
  assert.equal(findLatestFinishedReply(withStreaming), reply1);
  assert.equal(runs2.has(reply1), false, "last finished reply stays visible during partial stream");
  assert.equal(runs2.has(partialReply), true, "unfinished non-owner streaming reply stays folded until done");
});

test("findLatestFinishedReply ignores empty replies and recognizes turnEnd on a trailing reasoning row", () => {
  const msg1 = { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Ping" } };
  const reply1 = { seqStart: 1, seqEnd: 3, turnOwner: "rn-lane-1", item: { type: "assistant_message", text: "Real finished reply" } };
  const trailingThought = { seqStart: 2, turnOwner: "rn-lane-1", turnEnd: true, item: { type: "reasoning", text: "done" } };
  const msg2 = { seqStart: 4, turnOwner: "rn-lane-2", item: { type: "user_message", senderId: "rn-lane-2", text: "Ping 2" } };
  const emptyReply = { seqStart: 5, turnOwner: "rn-lane-2", turnEnd: true, item: { type: "assistant_message", text: "   " } };

  assert.equal(findLatestFinishedReply([msg1, reply1, trailingThought, msg2, emptyReply]), reply1);
});

test("hasOwnerReadableMessage detects owner messages and ignores agent traffic, server pings, and boot prompts", () => {
  const boot = {
    seqStart: 0,
    item: {
      type: "user_message",
      text: "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-1).",
    },
  };
  const agentMsg = { seqStart: 1, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Ping" } };
  const serverPing = { seqStart: 2, item: { type: "user_message", serverPing: true, text: "Timer" } };
  const agentReply = { seqStart: 3, turnOwner: "rn-lane-1", turnEnd: true, item: { type: "assistant_message", text: "Ack" } };
  assert.equal(hasOwnerReadableMessage([boot, agentMsg, serverPing, agentReply]), false);

  const ownerMsg = { seqStart: 4, turnOwner: "owner", item: { type: "user_message", owner: true, text: "How is it going?" } };
  assert.equal(hasOwnerReadableMessage([agentMsg, agentReply, ownerMsg]), true);

  const legacyOwnerMsg = { seqStart: 5, item: { type: "user_message", text: "Quick question" } };
  assert.equal(hasOwnerReadableMessage([agentMsg, legacyOwnerMsg]), true);
});

test("Normal mode (compactOverlordChat=false) keeps existing backstage folding behavior", () => {
  const agentMsg = { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Ping" } };
  const agentReply = { seqStart: 1, turnOwner: "rn-lane-1", turnEnd: true, item: { type: "assistant_message", text: "Reply" } };
  const runs = computeBackstageRuns([agentMsg, agentReply], false, { hasVsFence, isFailedTool });
  assert.equal(runs.has(agentReply), true, "Normal mode still folds the reply when compactOverlordChat is false");
});

// ── 2. Tail merge rule (Requirement 1) ──────────────────────────────────────

const row = (seq, type, text, extra = {}) => ({
  seqStart: seq,
  seqEnd: extra.seqEnd ?? seq,
  timestamp: extra.timestamp ?? new Date(Date.parse("2026-12-24T20:00:00Z") + seq * 1000).toISOString(),
  item: { type, text, ...(extra.item ?? {}) },
  ...extra.entry,
});

test("mergeTailPage keeps loaded older pages, cursor, and hasMore when an overlapping tail arrives", () => {
  const prev = Array.from({ length: 120 }, (_, i) => row(i, i % 2 === 0 ? "user_message" : "assistant_message", `m${i}`));
  const next = Array.from({ length: 60 }, (_, i) => row(65 + i, (65 + i) % 2 === 0 ? "user_message" : "assistant_message", `m${65 + i}`));

  const res = mergeTailPage(prev, next, {
    prevCursor: { epoch: "runner", seq: 0 },
    prevEpoch: "runner",
    prevHasMore: false,
    nextCursor: { epoch: "runner", seq: 65 },
    nextEpoch: "runner",
    nextHasMore: true,
  });

  assert.equal(res.kind, "merge");
  assert.equal(res.entries.length, 125);
  assert.equal(res.entries[0].seqStart, 0);
  assert.equal(res.entries.at(-1).seqStart, 124);
  assert.deepEqual(res.earliestCursor, { epoch: "runner", seq: 0 });
  assert.equal(res.earliestEpoch, "runner");
  assert.equal(res.hasMore, false, "must preserve hasMore=false once start of transcript is loaded");
});

test("mergeTailPage handles a coalesced boundary entry without duplicating absorbed rows", () => {
  const prev = [
    row(0, "user_message", "older"),
    row(1, "assistant_message", "AB", { seqEnd: 3 }),
    row(2, "reasoning", "thought"),
    row(4, "user_message", "tail start"),
  ];
  const next = [
    row(2, "reasoning", "thought"),
    row(3, "assistant_message", "B"),
    row(4, "user_message", "tail start"),
    row(5, "assistant_message", "new"),
  ];

  const res = mergeTailPage(prev, next, {
    prevCursor: { epoch: "runner", seq: 0 },
    prevEpoch: "runner",
    prevHasMore: false,
    nextCursor: { epoch: "runner", seq: 2 },
    nextEpoch: "runner",
    nextHasMore: true,
  });

  assert.equal(res.kind, "merge");
  assert.deepEqual(res.entries.map((e) => `${e.seqStart}:${e.item.type}:${e.item.text}`), [
    "0:user_message:older",
    "1:assistant_message:AB",
    "2:reasoning:thought",
    "4:user_message:tail start",
    "5:assistant_message:new",
  ]);
});

test("mergeTailPage detects a non-overlapping gap instead of leaving a silent hole", () => {
  const prev = Array.from({ length: 20 }, (_, i) => row(i, "assistant_message", `old${i}`));
  const next = Array.from({ length: 60 }, (_, i) => row(50 + i, "assistant_message", `new${50 + i}`));

  const res = mergeTailPage(prev, next, {
    prevCursor: { epoch: "runner", seq: 0 },
    prevEpoch: "runner",
    prevHasMore: false,
    nextCursor: { epoch: "runner", seq: 50 },
    nextEpoch: "runner",
    nextHasMore: true,
  });

  assert.equal(res.kind, "gap");
});

test("mergeTailPage keeps unconfirmed live SSE items and does not misread refetch lag as a rewind", () => {
  const prev = [
    row(0, "user_message", "hi"),
    row(1, "assistant_message", "hello"),
    { item: { type: "assistant_message", text: "streaming..." }, liveSeqs: [2] },
  ];
  const next = [
    row(0, "user_message", "hi"),
    row(1, "assistant_message", "hello"),
  ];

  const res = mergeTailPage(prev, next, {
    prevCursor: { epoch: "runner", seq: 0 },
    prevEpoch: "runner",
    prevHasMore: false,
    nextCursor: { epoch: "runner", seq: 0 },
    nextEpoch: "runner",
    nextHasMore: false,
  });

  assert.equal(res.kind, "merge");
  assert.equal(res.entries.length, 3);
  assert.equal(res.entries[2].item.text, "streaming...");
});

test("mergeTailPage replaces on real resets: new epoch, rewind, empty clear, and diverged overlapping seqStart", () => {
  const prev = Array.from({ length: 50 }, (_, i) => row(i, i % 2 === 0 ? "user_message" : "assistant_message", `m${i}`));

  // 1. New epoch
  const epochRes = mergeTailPage(prev, [row(0, "user_message", "fresh")], {
    prevCursor: { epoch: "epoch-1", seq: 0 },
    prevEpoch: "epoch-1",
    prevHasMore: true,
    nextCursor: { epoch: "epoch-2", seq: 0 },
    nextEpoch: "epoch-2",
    nextHasMore: false,
  });
  assert.equal(epochRes.kind, "replace");
  assert.equal(epochRes.earliestEpoch, "epoch-2");

  // 2. Rewind (server tail seq dropped below loaded server max seq)
  const rewindRes = mergeTailPage(prev, prev.slice(0, 20), {
    prevCursor: { epoch: "runner", seq: 0 },
    prevEpoch: "runner",
    prevHasMore: false,
    nextCursor: { epoch: "runner", seq: 0 },
    nextEpoch: "runner",
    nextHasMore: false,
  });
  assert.equal(rewindRes.kind, "replace");
  assert.equal(rewindRes.entries.length, 20);

  // 3. Empty clear
  const emptyRes = mergeTailPage(prev, [], {
    prevCursor: { epoch: "runner", seq: 0 },
    prevEpoch: "runner",
    prevHasMore: false,
    nextCursor: null,
    nextEpoch: "runner",
    nextHasMore: false,
  });
  assert.equal(emptyRes.kind, "replace");
  assert.equal(emptyRes.entries.length, 0);

  // 4. Diverged user_message at same seqStart
  const nextDiverged = [row(40, "user_message", "REWIND REPLACEMENT"), row(41, "assistant_message", "new"), row(55, "assistant_message", "newer")];
  const divRes = mergeTailPage(prev, nextDiverged, {
    prevCursor: { epoch: "runner", seq: 0 },
    prevEpoch: "runner",
    prevHasMore: false,
    nextCursor: { epoch: "runner", seq: 40 },
    nextEpoch: "runner",
    nextHasMore: true,
  });
  assert.equal(divRes.kind, "replace");
  assert.equal(divRes.entries[0].item.text, "REWIND REPLACEMENT");
});

test("mergeTailPage does not falsely reset when server omits startCursor epoch", () => {
  const prev = Array.from({ length: 80 }, (_, i) => row(i, "assistant_message", `m${i}`));
  const next = Array.from({ length: 60 }, (_, i) => row(20 + i, "assistant_message", `m${20 + i}`));

  const res = mergeTailPage(prev, next, {
    prevCursor: { epoch: prev[0].timestamp, seq: 0 },
    prevEpoch: null,
    prevHasMore: false,
    nextCursor: { epoch: next[0].timestamp, seq: 20 },
    nextEpoch: null,
    nextHasMore: true,
  });

  assert.equal(res.kind, "merge");
  assert.equal(res.entries.length, 80);
  assert.equal(res.hasMore, false);
});
