import assert from "node:assert/strict";
import test from "node:test";
import { computeBackstageRuns, formatBackstageSummary } from "../src/oneChatBackstage.ts";
import {
  HANDOFF_PICKUP_LABEL,
  handoffMountKey,
  handoffPredecessorIdOf,
  isConversationBoundary,
  isHandoffBootEntry,
  isHandoffBootPromptText,
  isSameLeadLane,
  joinHandoffSegments,
  segmentHasRealConversation,
  stripHandoffBootEntries,
} from "../src/oneChatHandoff.ts";
import { toTimeline } from "../server/backend/runner-backend.mjs";

const SERVER_BOOT_PROMPT = [
  "You are ★ HUB ord2, the successor lead for lane `vibesquad` (handoff trigger=cap from rn-lead-1).",
  'The previous lead (★ HUB ord1) has already been retired to "(old) Hub1".',
  "",
  "- **Handoff packet:** `~/.vibesquad/teams/vibesquad/packet-vibesquad.md`",
  "",
  "--- BEGIN HANDOFF PACKET (~/.vibesquad/teams/vibesquad/packet-vibesquad.md) ---",
  "# Internal state",
  "Lots of packet content here.",
  "--- END HANDOFF PACKET ---",
].join("\n");

const CLIENT_BOOT_PROMPT =
  'You are the successor lead for the VibeSquad lane (ord2). Read the handoff packet at ~/.vibesquad/teams/vibesquad/packet-vibesquad.md first, then continue the lane. The previous lead is now "(old) Hub1"; its live workers have been re-parented to you. Reply confirming takeover so the previous lead can be retired.';

test("handoffPredecessorIdOf extracts valid vs.handoff-from ids only", () => {
  assert.equal(handoffPredecessorIdOf({ id: "rn-2", labels: { "vs.handoff-from": "rn-1" } }), "rn-1");
  assert.equal(handoffPredecessorIdOf({ id: "rn-2", labels: { "vs.handoff-from": "  rn-1  " } }), "rn-1");
  assert.equal(handoffPredecessorIdOf({ id: "rn-2", labels: { "vs.handoff-from": "" } }), undefined);
  assert.equal(handoffPredecessorIdOf({ id: "rn-2", labels: { "vs.handoff-from": "rn-2" } }), undefined);
  assert.equal(handoffPredecessorIdOf({ id: "rn-2", labels: { "vs.handoff-from": "start-brainstorm" } }), undefined);
  assert.equal(handoffPredecessorIdOf({ id: "rn-2", labels: {} }), undefined);
  assert.equal(handoffPredecessorIdOf(null), undefined);
});

test("isSameLeadLane strictly isolates projects, lanes, and non-lead roles", () => {
  const cur = { id: "rn-2", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } };
  assert.equal(isSameLeadLane(cur, { id: "rn-1", labels: { team: "VibeSquad", lane: "vibesquad", role: "former-lead" } }), true);
  assert.equal(isSameLeadLane(cur, { id: "rn-0", labels: { team: "vibesquad", lead: "vibesquad", role: "old-lead" } }), true);
  assert.equal(isSameLeadLane(cur, { id: "rn-x", labels: { team: "otherproj", lane: "vibesquad", role: "former-lead" } }), false);
  assert.equal(isSameLeadLane(cur, { id: "rn-y", labels: { team: "vibesquad", lane: "bugs", role: "former-lead" } }), false);
  assert.equal(isSameLeadLane(cur, { id: "rn-z", labels: { team: "vibesquad", lane: "vibesquad", role: "worker" } }), false);
  assert.equal(isSameLeadLane(cur, { id: "rn-b", labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" } }), false);
});

test("handoffMountKey stays stable across handoffs in one lane and differs across projects", () => {
  const l1 = { id: "rn-1", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } };
  const l2 = { id: "rn-2", labels: { team: "vibesquad", lane: "vibesquad", role: "lead", "vs.handoff-from": "rn-1" } };
  const other = { id: "rn-3", labels: { team: "otherproj", lane: "otherproj", role: "lead" } };
  const worker = { id: "rn-w1", labels: { team: "vibesquad", lane: "vibesquad", role: "worker" } };

  assert.equal(handoffMountKey(l1), handoffMountKey(l2));
  assert.notEqual(handoffMountKey(l1), handoffMountKey(other));
  assert.equal(handoffMountKey(worker), "rn-w1");
});

test("isHandoffBootPromptText matches server and client boot prompts narrowly", () => {
  assert.equal(isHandoffBootPromptText(SERVER_BOOT_PROMPT), true);
  assert.equal(isHandoffBootPromptText(CLIENT_BOOT_PROMPT), true);

  // Ordinary owner messages mentioning handoffs or packets must NEVER match.
  assert.equal(isHandoffBootPromptText("Why does the handoff keep dropping my conference answer?"), false);
  assert.equal(isHandoffBootPromptText("Please check the handoff packet for vibesquad."), false);
  assert.equal(
    isHandoffBootPromptText("I saw this line in logs: --- BEGIN HANDOFF PACKET (x) --- and --- END HANDOFF PACKET ---"),
    false,
  );
  assert.equal(isHandoffBootPromptText(""), false);
});

test("isHandoffBootEntry prefers structured metadata and never hides owner:true messages", () => {
  // Explicit owner message is NEVER hidden even if it contains the literal packet text.
  assert.equal(
    isHandoffBootEntry(
      { item: { type: "user_message", owner: true, text: SERVER_BOOT_PROMPT } },
      { agentIsHandoffSuccessor: true, isFirstUserMessage: true },
    ),
    false,
  );

  // Structured fact: first plain prompt on a handoff successor is hidden even without magic text.
  assert.equal(
    isHandoffBootEntry(
      { item: { type: "user_message", text: "Custom spawn steer prompt for successor" } },
      { agentIsHandoffSuccessor: true, isFirstUserMessage: true },
    ),
    true,
  );

  // Second plain prompt on a handoff successor is NOT hidden (legacy owner reply without owner:true).
  assert.equal(
    isHandoffBootEntry(
      { item: { type: "user_message", text: "Follow-up message mentioning handoff" } },
      { agentIsHandoffSuccessor: true, isFirstUserMessage: false },
    ),
    false,
  );

  // Agent traffic stays for backstage folding, not treated as a handoff boot prompt.
  assert.equal(
    isHandoffBootEntry(
      { item: { type: "user_message", senderId: "rn-bug-1", text: "Watch ping" } },
      { agentIsHandoffSuccessor: true, isFirstUserMessage: true },
    ),
    false,
  );

  // Non-handoff agent first message is NOT hidden unless it narrowly matches a legacy boot prompt.
  assert.equal(
    isHandoffBootEntry(
      { item: { type: "user_message", text: "How is the handoff feature going?" } },
      { agentIsHandoffSuccessor: false, isFirstUserMessage: true },
    ),
    false,
  );
  assert.equal(
    isHandoffBootEntry(
      { item: { type: "user_message", text: SERVER_BOOT_PROMPT } },
      { agentIsHandoffSuccessor: false, isFirstUserMessage: true },
    ),
    true,
  );
});

test("stripHandoffBootEntries removes boot prompt and preserves timestamp", () => {
  const ts = "2026-12-24T19:10:00.000Z";
  const res = stripHandoffBootEntries(
    [
      { item: { type: "user_message", text: SERVER_BOOT_PROMPT }, timestamp: ts, seqStart: 0 },
      { item: { type: "assistant_message", text: "Taken over." }, timestamp: "2026-12-24T19:10:05.000Z", seqStart: 1 },
      { item: { type: "user_message", owner: true, text: "Did the conference answer land?" }, timestamp: "2026-12-24T19:11:00.000Z", seqStart: 2 },
    ],
    { agentId: "rn-lead-2", agentIsHandoffSuccessor: true },
  );
  assert.equal(res.pickupTimestamp, ts);
  assert.equal(res.entries.length, 2);
  assert.equal(res.entries[0].item.text, "Taken over.");
  assert.equal(res.entries[0].sourceAgentId, "rn-lead-2");
  assert.equal(res.entries[1].item.text, "Did the conference answer land?");
  assert.equal(res.entries[1].sourceAgentId, "rn-lead-2");
});

test("joinHandoffSegments joins a 3-lead chain, skips empty gone predecessors, and inserts one quiet divider per hop", () => {
  const joined = joinHandoffSegments([
    {
      agentId: "rn-lead-0",
      isHandoffSuccessor: false,
      entries: [
        { item: { type: "user_message", owner: true, text: "First question" }, timestamp: "2026-12-24T18:00:00.000Z", seqStart: 0 },
        { item: { type: "assistant_message", text: "First answer" }, timestamp: "2026-12-24T18:00:10.000Z", seqStart: 1 },
      ],
    },
    {
      // Gone/empty predecessor: must be skipped quietly with no extra divider.
      agentId: "rn-lead-gone",
      isHandoffSuccessor: true,
      entries: [],
    },
    {
      agentId: "rn-lead-1",
      isHandoffSuccessor: true,
      entries: [
        { item: { type: "user_message", text: SERVER_BOOT_PROMPT }, timestamp: "2026-12-24T18:30:00.000Z", seqStart: 0 },
        { item: { type: "user_message", owner: true, text: "Conference question?" }, timestamp: "2026-12-24T18:31:00.000Z", seqStart: 1 },
        { item: { type: "assistant_message", text: "Conference answer." }, timestamp: "2026-12-24T18:31:15.000Z", seqStart: 2 },
      ],
    },
    {
      agentId: "rn-lead-2",
      isHandoffSuccessor: true,
      entries: [
        { item: { type: "user_message", text: CLIENT_BOOT_PROMPT }, timestamp: "2026-12-24T19:10:00.000Z", seqStart: 0 },
        { item: { type: "assistant_message", text: "Picking up." }, timestamp: "2026-12-24T19:10:05.000Z", seqStart: 1 },
      ],
    },
  ]);

  const summary = joined.map((e) => (e.item.type === "handoff_pickup" ? `DIVIDER:${e.sourceAgentId}:${e.timestamp}` : `${e.sourceAgentId}:${e.item.text}`));
  assert.deepEqual(summary, [
    "rn-lead-0:First question",
    "rn-lead-0:First answer",
    "DIVIDER:rn-lead-1:2026-12-24T18:30:00.000Z",
    "rn-lead-1:Conference question?",
    "rn-lead-1:Conference answer.",
    "DIVIDER:rn-lead-2:2026-12-24T19:10:00.000Z",
    "rn-lead-2:Picking up.",
  ]);
  assert.equal(joined[2].item.label, HANDOFF_PICKUP_LABEL);
  assert.equal(isConversationBoundary(joined[2]), true);
});

test("segmentHasRealConversation ignores boot prompts and backstage traffic", () => {
  assert.equal(
    segmentHasRealConversation(
      [
        { item: { type: "user_message", text: SERVER_BOOT_PROMPT } },
        { item: { type: "user_message", senderId: "rn-w-1", text: "Ping" }, turnOwner: "rn-w-1" },
        { item: { type: "assistant_message", text: "Acked ping" }, turnOwner: "rn-w-1" },
      ],
      true,
    ),
    false,
  );
  assert.equal(
    segmentHasRealConversation(
      [
        { item: { type: "user_message", text: SERVER_BOOT_PROMPT } },
        { item: { type: "user_message", owner: true, text: "Real owner ask" }, turnOwner: "owner" },
      ],
      true,
    ),
    true,
  );
});

test("backstage folding works independently per lead across a 3-lead chain with unique keys and visible owner turns", () => {
  const makeLead = (id, events) =>
    toTimeline(events.map((ev, seq) => ({ ...ev, seq, ts: Date.parse("2026-12-24T18:00:00Z") + seq * 1000 }))).map((e) => ({
      ...e,
      sourceAgentId: id,
    }));

  const lead0 = makeLead("rn-lead-0", [
    { type: "input", owner: true, text: "Owner 0" },
    { type: "output", text: "Reply 0" },
    { type: "turn_done" },
    { type: "input", senderId: "rn-bug-0", text: "Ping 0" },
    { type: "output", text: "Ping reply 0" },
    { type: "turn_done" },
  ]);
  const lead1 = makeLead("rn-lead-1", [
    { type: "input", text: SERVER_BOOT_PROMPT },
    { type: "turn_done" },
    { type: "input", senderId: "rn-bug-1", text: "Ping 1" },
    { type: "output", text: "Ping reply 1" },
    { type: "turn_done" },
    { type: "input", owner: true, text: "Owner 1" },
    { type: "output", text: "Reply 1" },
    { type: "turn_done" },
  ]);
  const lead2 = makeLead("rn-lead-2", [
    { type: "input", text: CLIENT_BOOT_PROMPT },
    { type: "turn_done" },
    { type: "input", senderId: "rn-bug-2", text: "Ping 2" },
    { type: "output", text: "Ping reply 2" },
    { type: "turn_done" },
  ]);

  const joined = joinHandoffSegments([
    { agentId: "rn-lead-0", entries: lead0, isHandoffSuccessor: false },
    { agentId: "rn-lead-1", entries: lead1, isHandoffSuccessor: true },
    { agentId: "rn-lead-2", entries: lead2, isHandoffSuccessor: true },
  ]);

  const runs = computeBackstageRuns(joined, true, {
    hasVsFence: () => false,
    isFailedTool: () => false,
  });

  // Every real owner message and Overlord reply stays visible (never folded).
  for (const text of ["Owner 0", "Reply 0", "Owner 1", "Reply 1"]) {
    const entry = joined.find((e) => e.item?.text === text);
    assert.ok(entry, `missing ${text}`);
    assert.equal(runs.has(entry), false, `${text} must never be folded`);
  }

  // Each lead's ping turn folds into its own distinct backstage run with a unique key.
  const pingRuns = ["Ping 0", "Ping 1", "Ping 2"].map((text) => {
    const entry = joined.find((e) => e.item?.text === text);
    assert.ok(entry, `missing ${text}`);
    const run = runs.get(entry);
    assert.ok(run, `${text} must fold into backstage`);
    assert.equal(formatBackstageSummary(run, false), "⚙ 1 backstage check-in handled · Expand");
    return run;
  });

  const keys = new Set(pingRuns.map((r) => r.key));
  assert.equal(keys.size, 3, `expected 3 distinct backstage run keys, got ${[...keys].join(", ")}`);
  assert.ok(pingRuns[0].key.startsWith("previous:rn-lead-0:"), pingRuns[0].key);
  assert.ok(pingRuns[1].key.startsWith("previous:rn-lead-1:"), pingRuns[1].key);
  assert.ok(pingRuns[2].key.startsWith("current:rn-lead-2:"), pingRuns[2].key);
});
