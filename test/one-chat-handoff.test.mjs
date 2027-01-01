import assert from "node:assert/strict";
import test from "node:test";
import { computeBackstageRuns, formatBackstageSummary } from "../src/oneChatBackstage.ts";
import {
  cleanupLegacyPredMarker,
  extractTimelinePageEntries,
  HANDOFF_PICKUP_LABEL,
  handoffMountKey,
  handoffPredecessorIdOf,
  isAuthoritativeLoadMoreResponse,
  isAuthoritativeTailResponse,
  isConversationBoundary,
  isHandoffBootEntry,
  isHandoffBootPromptText,
  isLeadAgentRole,
  isSameLeadLane,
  joinHandoffSegments,
  leadPredecessorLinkOf,
  providerSwitchLabels,
  sameTimelineCursor,
  segmentHasRealConversation,
  shouldFetchPredecessor,
  shouldShowPredecessorSegments,
  stripHandoffBootEntries,
  timelinePageError,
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
    assert.equal(formatBackstageSummary(run, false), "1 agent update · Show");
    return run;
  });

  const keys = new Set(pingRuns.map((r) => r.key));
  assert.equal(keys.size, 3, `expected 3 distinct backstage run keys, got ${[...keys].join(", ")}`);
  assert.ok(pingRuns[0].key.startsWith("previous:rn-lead-0:"), pingRuns[0].key);
  assert.ok(pingRuns[1].key.startsWith("previous:rn-lead-1:"), pingRuns[1].key);
  assert.ok(pingRuns[2].key.startsWith("current:rn-lead-2:"), pingRuns[2].key);
});

test("leadPredecessorLinkOf handles restarted-from, handoff-from, and stale inherited handoff-from on provider switch", () => {
  // No predecessor labels -> undefined (behaves like pre-branch chat).
  assert.equal(leadPredecessorLinkOf({ id: "rn-0", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } }), undefined);
  assert.equal(isLeadAgentRole("lead"), true);
  assert.equal(isLeadAgentRole("former-lead"), true);
  assert.equal(isLeadAgentRole("brainstorm"), false);

  // Lead with vs.restarted-from only (no vs.handoff-from).
  assert.deepEqual(
    leadPredecessorLinkOf({ id: "rn-1", labels: { role: "lead", "vs.restarted-from": "rn-0" } }),
    { id: "rn-0", kind: "provider_switch" },
  );

  // Lead with vs.handoff-from only.
  assert.deepEqual(
    leadPredecessorLinkOf({ id: "rn-1", labels: { role: "lead", "vs.handoff-from": "rn-0" } }),
    { id: "rn-0", kind: "handoff" },
  );

  // Existing persisted provider-switch lead carrying stale inherited vs.handoff-from MUST follow vs.restarted-from.
  assert.deepEqual(
    leadPredecessorLinkOf({
      id: "rn-2",
      labels: {
        role: "lead",
        "vs.handoff-from": "rn-0",
        "vs.restarted-from": "rn-1",
        "vs.restart-reason": "provider-switch",
      },
    }),
    { id: "rn-1", kind: "provider_switch" },
  );
});

test("providerSwitchLabels drops stale vs.handoff-from and stamps vs.restarted-from on the new agent", () => {
  const next = providerSwitchLabels(
    {
      team: "vibesquad",
      lane: "vibesquad",
      role: "lead",
      profile: "Lead - Codex",
      "vs.handoff-from": "rn-lead-0",
      "vs.restarted-from": "rn-lead-old",
    },
    "rn-lead-1",
  );
  assert.equal("vs.handoff-from" in next, false);
  assert.equal(next["vs.restarted-from"], "rn-lead-1");
  assert.equal(next["vs.restart-reason"], "provider-switch");
  assert.equal(next["profile-override"], "1");
  assert.equal(next.profile, "Lead - Codex");
  assert.equal(next.team, "vibesquad");
  assert.equal(next.lane, "vibesquad");
  assert.equal(next["vs.profile-derived"], undefined);
  // The freshly spawned provider-switch lead resolves cleanly to rn-lead-1.
  assert.deepEqual(leadPredecessorLinkOf({ id: "rn-lead-2", labels: next }), { id: "rn-lead-1", kind: "provider_switch" });

  // idea-3122: stale vs.profile-derived is cleared unless modelDerived is true.
  const derived = providerSwitchLabels({ profile: "Lead - Codex" }, "rn-lead-1", { modelDerived: true });
  assert.equal(derived["vs.profile-derived"], "model");
  const picked = providerSwitchLabels({ profile: "Lead - Codex", "vs.profile-derived": "model" }, "rn-lead-1", { modelDerived: false });
  assert.equal("vs.profile-derived" in picked, false);
});

test("joinHandoffSegments preserves order and dividers across mixed handoff -> provider switch -> handoff chain", () => {
  const joined = joinHandoffSegments([
    {
      agentId: "rn-lead-0",
      isHandoffSuccessor: false,
      startsAtBeginning: true,
      divider: "handoff",
      entries: [
        { item: { type: "user_message", owner: true, text: "Msg 0" }, timestamp: "2026-12-24T18:00:00.000Z", seqStart: 0 },
      ],
    },
    {
      agentId: "rn-lead-1",
      isHandoffSuccessor: true,
      startsAtBeginning: true,
      divider: "handoff",
      entries: [
        { item: { type: "user_message", text: "Custom handoff boot prompt" }, timestamp: "2026-12-24T18:10:00.000Z", seqStart: 0 },
        { item: { type: "assistant_message", text: "Reply 1" }, timestamp: "2026-12-24T18:10:05.000Z", seqStart: 1 },
      ],
    },
    {
      agentId: "rn-lead-2",
      isHandoffSuccessor: false,
      startsAtBeginning: true,
      divider: "provider_switch",
      switchLabel: "Codex (gpt-5.4)",
      entries: [
        { item: { type: "user_message", text: "After switch question" }, timestamp: "2026-12-24T18:20:00.000Z", seqStart: 0 },
        { item: { type: "assistant_message", text: "Reply 2" }, timestamp: "2026-12-24T18:20:05.000Z", seqStart: 1 },
      ],
    },
    {
      agentId: "rn-lead-3",
      isHandoffSuccessor: true,
      startsAtBeginning: true,
      divider: "handoff",
      entries: [
        { item: { type: "user_message", text: "Custom handoff boot 3" }, timestamp: "2026-12-24T18:30:00.000Z", seqStart: 0 },
        { item: { type: "assistant_message", text: "Reply 3" }, timestamp: "2026-12-24T18:30:05.000Z", seqStart: 1 },
      ],
    },
  ]);

  assert.deepEqual(
    joined.map((e) => (e.item.type === "handoff_pickup" ? `HANDOFF:${e.sourceAgentId}` : e.item.type === "provider_switch" ? `SWITCH:${e.sourceAgentId}:${e.item.label}` : `${e.sourceAgentId}:${e.item.text}`)),
    [
      "rn-lead-0:Msg 0",
      "HANDOFF:rn-lead-1",
      "rn-lead-1:Reply 1",
      "SWITCH:rn-lead-2:Codex (gpt-5.4)",
      "rn-lead-2:After switch question",
      "rn-lead-2:Reply 2",
      "HANDOFF:rn-lead-3",
      "rn-lead-3:Reply 3",
    ],
  );
});

test("first-user-message boot hiding never runs on a tail page (startsAtBeginning false or unknown)", () => {
  const realOlderMsg = { item: { type: "user_message", text: "Real older question on a tail page" }, timestamp: "2026-12-24T18:05:00.000Z", seqStart: 40 };
  const reply = { item: { type: "assistant_message", text: "Answer to older question" }, timestamp: "2026-12-24T18:05:05.000Z", seqStart: 41 };

  // Direct isHandoffBootEntry with startsAtBeginning: false never hides a plain message.
  assert.equal(
    isHandoffBootEntry(realOlderMsg, { agentIsHandoffSuccessor: true, isFirstUserMessage: true, startsAtBeginning: false }),
    false,
  );
  // Explicit legacy boot packet text still hides even on a tail page.
  assert.equal(
    isHandoffBootEntry({ item: { type: "user_message", text: SERVER_BOOT_PROMPT } }, { agentIsHandoffSuccessor: true, isFirstUserMessage: true, startsAtBeginning: false }),
    true,
  );

  // stripHandoffBootEntries: false and omitted both keep the real older message.
  assert.equal(stripHandoffBootEntries([realOlderMsg, reply], { agentId: "rn-2", agentIsHandoffSuccessor: true, startsAtBeginning: false }).entries.length, 2);
  assert.equal(stripHandoffBootEntries([realOlderMsg, reply], { agentId: "rn-2", agentIsHandoffSuccessor: true }).entries.length, 2);
  // When known to start at beginning, the first plain message on a handoff successor IS hidden.
  const full = stripHandoffBootEntries([realOlderMsg, reply], { agentId: "rn-2", agentIsHandoffSuccessor: true, startsAtBeginning: true });
  assert.equal(full.entries.length, 1);
  assert.equal(full.entries[0].item.text, "Answer to older question");
  assert.equal(full.pickupTimestamp, realOlderMsg.timestamp);

  // segmentHasRealConversation: tail page with plain user message counts as real conversation.
  assert.equal(segmentHasRealConversation([realOlderMsg], true, false), true);
  assert.equal(segmentHasRealConversation([realOlderMsg], true, true), false);

  // joinHandoffSegments: tail page keeps the first plain user message visible.
  const joined = joinHandoffSegments([
    { agentId: "rn-2", isHandoffSuccessor: true, startsAtBeginning: false, entries: [realOlderMsg, reply] },
  ]);
  assert.deepEqual(joined.map((e) => e.item.text), ["Real older question on a tail page", "Answer to older question"]);
});

test("shouldFetchPredecessor and shouldShowPredecessorSegments block splicing stale predecessors into incomplete or failed tails", () => {
  // Initial mount (loading)
  assert.equal(shouldFetchPredecessor({ currentLoaded: false, currentLoadedMatchesAgent: false, currentHasMore: false, hasError: false }), false);
  assert.equal(shouldShowPredecessorSegments({ currentLoaded: false, currentLoadedMatchesAgent: false, currentHasMore: false, currentEntryCount: 0, hasError: false }), false);

  // Failed initial load (e.g. mobile 502): loaded=true, loadedAgentId=null, hasMore=false, hasError=true
  assert.equal(shouldFetchPredecessor({ currentLoaded: true, currentLoadedMatchesAgent: false, currentHasMore: false, hasError: true }), false);
  assert.equal(shouldShowPredecessorSegments({ currentLoaded: true, currentLoadedMatchesAgent: false, currentHasMore: false, currentEntryCount: 0, hasError: true }), false);

  // Superseded initial load (loaded=true, loadedAgentId=null, hasMore=false, hasError=false)
  assert.equal(shouldFetchPredecessor({ currentLoaded: true, currentLoadedMatchesAgent: false, currentHasMore: false, hasError: false }), false);

  // Incomplete current tail (hasMore=true, whether after reconnect, live handoff, or MAX_TIMELINE_ENTRIES trimming)
  assert.equal(shouldFetchPredecessor({ currentLoaded: true, currentLoadedMatchesAgent: true, currentHasMore: true, hasError: false }), false);
  assert.equal(shouldShowPredecessorSegments({ currentLoaded: true, currentLoadedMatchesAgent: true, currentHasMore: true, currentEntryCount: 60, hasError: false }), false);

  // Live handoff in-flight (keeps carried outgoing lead visible to prevent blank flash)
  assert.equal(shouldShowPredecessorSegments({ currentLoaded: true, currentLoadedMatchesAgent: false, currentHasMore: false, currentEntryCount: 0, hasError: false }), true);

  // Live handoff landed on brand-new successor (entries=[], hasMore=false)
  assert.equal(shouldFetchPredecessor({ currentLoaded: true, currentLoadedMatchesAgent: true, currentHasMore: false, hasError: false }), true);
  assert.equal(shouldShowPredecessorSegments({ currentLoaded: true, currentLoadedMatchesAgent: true, currentHasMore: false, currentEntryCount: 0, hasError: false }), true);

  // Reached start of current lead cleanly (hasMore=false)
  assert.equal(shouldFetchPredecessor({ currentLoaded: true, currentLoadedMatchesAgent: true, currentHasMore: false, hasError: false }), true);
  assert.equal(shouldShowPredecessorSegments({ currentLoaded: true, currentLoadedMatchesAgent: true, currentHasMore: false, currentEntryCount: 120, hasError: false }), true);

  // Current lead trimmed by MAX_TIMELINE_ENTRIES (hasMore flipped false -> true)
  assert.equal(shouldShowPredecessorSegments({ currentLoaded: true, currentLoadedMatchesAgent: true, currentHasMore: true, currentEntryCount: 1200, hasError: false }), false);
});

test("isAuthoritativeTailResponse admits only live matching-agent latest-req responses", () => {
  const base = {
    alive: true,
    targetAgentId: "rn-lead-2",
    currentAgentId: "rn-lead-2",
    gen: 3,
    currentGen: 3,
    reqId: 5,
    latestReqId: 5,
  };
  // Winning current-agent response (e.g. status refetch superseding initial load)
  assert.equal(isAuthoritativeTailResponse(base), true);
  // Superseded initial load (older reqId)
  assert.equal(isAuthoritativeTailResponse({ ...base, reqId: 4 }), false);
  // Wrong-agent response after agent change
  assert.equal(isAuthoritativeTailResponse({ ...base, targetAgentId: "rn-lead-1" }), false);
  // Stale generation after conversation reset
  assert.equal(isAuthoritativeTailResponse({ ...base, gen: 2 }), false);
  // Unmounted / cleaned-up effect
  assert.equal(isAuthoritativeTailResponse({ ...base, alive: false }), false);
});

test("cleanupLegacyPredMarker clears cancelled in-flight fetches for retry but preserves committed markers", () => {
  // Cancelled before settling: marker clears so retry is not blocked.
  assert.equal(cleanupLegacyPredMarker("rn-b2:rn-b1", "rn-b2:rn-b1", false), null);
  // Committed before cleanup: marker stays set so subsequent renders do not duplicate-fetch.
  assert.equal(cleanupLegacyPredMarker("rn-b2:rn-b1", "rn-b2:rn-b1", true), "rn-b2:rn-b1");
  // Different fetchKey already active: cleanup for old key must not clobber newer key.
  assert.equal(cleanupLegacyPredMarker("rn-b3:rn-b2", "rn-b2:rn-b1", false), "rn-b3:rn-b2");
  // Already cleared: stays null.
  assert.equal(cleanupLegacyPredMarker(null, "rn-b2:rn-b1", false), null);
});

test("extractTimelinePageEntries and timelinePageError never misread error objects or missing entries as end of history", () => {
  assert.equal(timelinePageError({ error: "Temporary timeout" }), "Temporary timeout");
  assert.equal(timelinePageError({ payload: { error: "Nested error" } }), "Nested error");
  assert.equal(timelinePageError({ entries: [] }), null);
  assert.equal(timelinePageError(null), "Invalid timeline response");

  assert.deepEqual(extractTimelinePageEntries({ error: "502 upstream" }), { ok: false, error: "502 upstream" });
  assert.deepEqual(extractTimelinePageEntries({ payload: { error: "503 busy" } }), { ok: false, error: "503 busy" });
  assert.deepEqual(extractTimelinePageEntries({}), { ok: false, error: "the server's reply had no chat history in it" });
  assert.deepEqual(extractTimelinePageEntries({ entries: [] }), { ok: true, entries: [] });
  assert.deepEqual(extractTimelinePageEntries({ payload: { entries: [{ seqStart: 1 }] } }), { ok: true, entries: [{ seqStart: 1 }] });
});

test("isAuthoritativeLoadMoreResponse and sameTimelineCursor guard request ownership, identity, generation, and cursor", () => {
  assert.equal(sameTimelineCursor({ epoch: "e1", seq: 40 }, { epoch: "e1", seq: 40 }), true);
  assert.equal(sameTimelineCursor({ epoch: "e1", seq: 40 }, { epoch: "e1", seq: 20 }), false);
  assert.equal(sameTimelineCursor({ epoch: "e1", seq: 40 }, { epoch: "e2", seq: 40 }), false);
  assert.equal(sameTimelineCursor(null, null), true);
  assert.equal(sameTimelineCursor({ epoch: "e1", seq: 40 }, null), false);

  const base = {
    reqId: 4,
    latestReqId: 4,
    gen: 2,
    currentGen: 2,
    predGen: 3,
    currentPredGen: 3,
    targetAgentId: "rn-lead-2",
    currentAgentId: "rn-lead-2",
    loadedAgentId: "rn-lead-2",
    expectedCursor: { epoch: "runner", seq: 40 },
    currentCursor: { epoch: "runner", seq: 40 },
    checkCursor: true,
  };
  assert.equal(isAuthoritativeLoadMoreResponse(base), true);
  assert.equal(isAuthoritativeLoadMoreResponse({ ...base, reqId: 3 }), false);
  assert.equal(isAuthoritativeLoadMoreResponse({ ...base, gen: 1 }), false);
  assert.equal(isAuthoritativeLoadMoreResponse({ ...base, predGen: 2 }), false);
  assert.equal(isAuthoritativeLoadMoreResponse({ ...base, currentAgentId: "rn-lead-3" }), false);
  assert.equal(isAuthoritativeLoadMoreResponse({ ...base, loadedAgentId: null }), false);
  assert.equal(isAuthoritativeLoadMoreResponse({ ...base, currentCursor: { epoch: "epoch-2", seq: 0 } }), false);
});
