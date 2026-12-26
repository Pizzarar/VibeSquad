import test from "node:test";
import assert from "node:assert/strict";
import {
  canSendConferenceReply,
  checkConferenceRoomSquad,
  conferenceCardStatusLine,
  conferenceIgnoredFenceFields,
  conferenceOutcomePreview,
  conferenceStagedImagesNote,
  formatConferenceRoomDate,
  formatUnavailableSeat,
  isLatestRoomRef,
  isSafeRoomId,
  parseConferenceLaunch,
  pickRecentConferenceRooms,
  resolveConferenceSeats,
  resolveLatestConferenceRoom,
  shouldPollConferenceCard,
} from "../src/conferenceLaunch.ts";
import { persistentValues } from "../src/conferenceRoomClient.ts";
import { clearDraftTouched, getDraft, isDraftTouched, markDraftTouched, onBeforeUnload, retainDraftTouched, setCardDraftTouchedLimitForTest, setDraft } from "../src/drafts.ts";

test("launch fence preserves seat order, repeated docs and literal pitch lines", () => {
  const raw = [
    "```vs:conference",
    "title:  Architecture sync  ",
    "seats: Fable -> Carbon → Astra, , Fable",
    "docs: docs/one.md, two.markdown",
    "  three.txt",
    "doc: four.md",
    "pitch: |",
    "  What next?",
    "    Keep this indentation.",
    "",
    "  title: still part of the pitch",
    "```",
  ].join("\r\n");
  assert.deepEqual(parseConferenceLaunch(raw), {
    title: "Architecture sync", seats: ["Fable", "Carbon", "Astra", "Fable"],
    docs: ["docs/one.md", "two.markdown", "three.txt", "four.md"],
    pitch: "What next?\n  Keep this indentation.\n\ntitle: still part of the pitch",
  });
});

test("raw launch body accepts aliases, optional fields, and plain or scalar pitches", () => {
  assert.deepEqual(parseConferenceLaunch("lineup: B, A\ndoc: plan.md"), {
    title: "Conference", seats: ["B", "A"], docs: ["plan.md"],
  });
  assert.equal(parseConferenceLaunch("title: " + "a".repeat(140)).title, "a".repeat(128));
  assert.deepEqual(parseConferenceLaunch("docs:\n - a.md\n - b.txt").docs, ["a.md", "b.txt"]);
  assert.equal(parseConferenceLaunch("pitch: Discuss").pitch, "Discuss");
  for (const pitch of ["Discuss\nthis", "|-\nDiscuss\nthis", "|\nDiscuss\nthis", "\n  Discuss\n  this"]) {
    assert.equal(parseConferenceLaunch("pitch: " + pitch).pitch, "Discuss\nthis");
  }
});

test("empty, unrecognized and incomplete launch blocks are inert", () => {
  for (const raw of ["", "  ", "garbage\nother: nope", "title: \nseats: , -> →\ndocs: ,\npitch: |",
    "```md\ntitle: example\n```", "```vs:conference\ntitle: incomplete"]) assert.equal(parseConferenceLaunch(raw), null);
});

test("seat matching keeps live objects and repeats, flags unavailable and unknown names separately", () => {
  const a = { label: "Fable", model: "f-1", available: true, provider: "one" };
  const b = { label: "Carbon", model: "c-2", available: false };
  const c = { label: "Astra", model: "a-3", available: true };
  const match = resolveConferenceSeats(["a-3", "CARBON", " fAbLe ", "Ghost", "Astra"], [a, b, c]);
  assert.deepEqual(match, { resolved: [c, a, c], unknown: ["Ghost"], unavailable: ["CARBON"], pending: [] });
  assert.equal(match.resolved[1], a);
});

test("idea-2923 round 4 M1: a pending seat is held apart from resolved and unavailable seats", () => {
  const a = { label: "Fable", model: "f-1", available: true };
  const codex = { label: "GPT-6.2 Sol", model: "gpt-6.2-sol", available: false, pending: true, reason: "unavailable: checking" };
  const off = { label: "Carbon", model: "c-2", available: false };
  assert.deepEqual(resolveConferenceSeats(["Fable", "gpt-6.2-sol", "Carbon"], [a, codex, off]),
    { resolved: [a], unknown: [], unavailable: ["Carbon"], pending: ["gpt-6.2-sol"] });
  // Once the probe answers, the same request resolves the seat in order.
  const ready = { ...codex, available: true, pending: undefined };
  assert.deepEqual(resolveConferenceSeats(["Fable", "gpt-6.2-sol"], [a, ready]).resolved, [a, ready]);
});

test("idea-3075: context alias and docs/context in any field order including after multiline pitch", () => {
  const afterBlockPitch = [
    "```vs:conference",
    "title: One Chat — riff, report, build",
    "seats: Grok → Fable → Sol",
    "pitch: |",
    "  First paragraph.",
    "",
    "  Second paragraph.",
    "    Indented detail.",
    "  context: still literal inside pitch",
    "docs:",
    "  - docs/plan.md",
    "  - docs/notes.txt",
    "context: docs/extra.md, README.md",
    "```",
  ].join("\n");
  assert.deepEqual(parseConferenceLaunch(afterBlockPitch), {
    title: "One Chat — riff, report, build",
    seats: ["Grok", "Fable", "Sol"],
    docs: ["docs/plan.md", "docs/notes.txt", "docs/extra.md", "README.md"],
    pitch: "First paragraph.\n\nSecond paragraph.\n  Indented detail.\ncontext: still literal inside pitch",
  });

  const pitchFirst = [
    "pitch: First line",
    "  Second line",
    "context: docs/brief.md",
    "seats: Fable, Carbon",
    "title: Pitch first room",
  ].join("\n");
  assert.deepEqual(parseConferenceLaunch(pitchFirst), {
    title: "Pitch first room",
    seats: ["Fable", "Carbon"],
    docs: ["docs/brief.md"],
    pitch: "First line\nSecond line",
  });

  // M1: once a pitch body starts unindented at column 0, keep the rest literal (old rule).
  const unindentedProse = [
    "title: Queue discussion",
    "seats: Fable",
    "pitch: |",
    "Discuss",
    "Context: the queue stalls",
    "Title: should not replace room title",
  ].join("\n");
  assert.deepEqual(parseConferenceLaunch(unindentedProse), {
    title: "Queue discussion",
    seats: ["Fable"],
    docs: [],
    pitch: "Discuss\nContext: the queue stalls\nTitle: should not replace room title",
  });

  assert.deepEqual(parseConferenceLaunch("context: docs/a.md, docs/b.md\ntitle: Context only"), {
    title: "Context only",
    seats: [],
    docs: ["docs/a.md", "docs/b.md"],
  });
});

test("idea-3075: emitted One Chat vs:conference fence structure parses multiline pitch cleanly", () => {
  const emittedFence = [
    "```vs:conference",
    "title: One Chat — riff, report, build",
    "seats: Grok → Fable → Sol",
    "pitch: |",
    "  Design the one ongoing conversation Pat uses to build the app. Pat should be able to riff, report a bug, say what feels off, and ask for work in the same breath. The chat should stay available while work happens, remember the thread and its commitments, and bring back results and decisions worth Pat’s attention.",
    "",
    "  CURRENT UI",
    "  Pat’s screenshot shows a timeline with a collapsed “2 backstage check-ins handled” row and an “Agent traffic (4)” control. Above the composer, “Queued (1)” shows a preview of Pat’s message, “Send this now,” and a cancel control. Below it are Status, Cut scope, What’s blocked?, and Focus on hits, then the “Steer Overlord” input, model picker, and Send. The queued row gives no visible reason for the wait. The current tooltip says “Send this now” steers the active turn immediately, and cancel restores the queued message to the draft. Treat the layout and the coordinator architecture as open design choices.",
    "",
    "  WALK THROUGH THESE CASES",
    "  1. Pat says, “This layout feels cramped, Reorder didn’t work, and what if Timeline lived beside Build?” Show the immediate reply, what becomes work, what stays open for riffing, and what comes back later.",
    "  2. Pat sends a follow-up during backstage work. Show how the conversation can keep going. Then show a case where delivery genuinely must wait, including the actual reason beside the message, what happens next, and what any immediate action would do.",
    "  3. A handoff or routine restart happens, then a build is ready to try. Show what Pat sees by default and what’s available if they open the activity view.",
    "",
    "  RETURN",
    "  Pick one design. Include a small chat-and-composer sketch, the sample conversations, and clear rules for acknowledging messages, showing queue reasons, and deciding when chat should speak up.",
    "```",
  ].join("\n");
  const parsed = parseConferenceLaunch(emittedFence);
  assert.ok(parsed);
  assert.equal(parsed.title, "One Chat — riff, report, build");
  assert.deepEqual(parsed.seats, ["Grok", "Fable", "Sol"]);
  assert.deepEqual(parsed.docs, []);
  assert.match(parsed.pitch, /^Design the one ongoing conversation Pat uses to build the app\./);
  assert.match(parsed.pitch, /\n\nCURRENT UI\nPat’s screenshot/);
  assert.match(parsed.pitch, /\n\nWALK THROUGH THESE CASES\n1\. Pat says/);
  assert.match(parsed.pitch, /\n\nRETURN\nPick one design\./);
});

test("idea-3075: unavailable seat formatting includes live reason (e.g. capped) when present", () => {
  const seats = [
    { label: "Grok", model: "grok-sub/grok-4.7", available: false, reason: "capped" },
    { label: "Carbon", model: "c-2", available: false },
  ];
  assert.equal(formatUnavailableSeat("Grok", seats), "Grok (capped)");
  assert.equal(formatUnavailableSeat("grok-sub/grok-4.7", seats), "grok-sub/grok-4.7 (capped)");
  assert.equal(formatUnavailableSeat("Carbon", seats), "Carbon");
});

test("second-pass: optional room: field parses cleanly without changing fences that omit it", () => {
  const withRoom = [
    "```vs:conference",
    "title: Second pass",
    "room: room-abc_123",
    "pitch: |",
    "  Follow up on the tradeoff.",
    "  room: still literal inside pitch",
    "```",
  ].join("\n");
  assert.deepEqual(parseConferenceLaunch(withRoom), {
    title: "Second pass",
    seats: [],
    docs: [],
    room: "room-abc_123",
    pitch: "Follow up on the tradeoff.\nroom: still literal inside pitch",
  });

  // Room-only fence is valid (points at an existing room).
  assert.deepEqual(parseConferenceLaunch("room: room-only"), {
    title: "Conference",
    seats: [],
    docs: [],
    room: "room-only",
  });

  // Without room:, the parsed object has no room property.
  const withoutRoom = parseConferenceLaunch("title: Fresh\nseats: Fable");
  assert.equal(Object.hasOwn(withoutRoom, "room"), false);

  // Invalid room ids are preserved so the card rejects them plainly instead of launching a new room.
  const badRoom = parseConferenceLaunch("room: ../other\npitch: hi");
  assert.equal(badRoom.room, "../other");
  assert.equal(isSafeRoomId(badRoom.room), false);
  assert.equal(isSafeRoomId("room-abc_123"), true);
  assert.equal(isSafeRoomId(""), false);

  // Unindented prose keeps "room:" literal in the pitch body.
  const prose = parseConferenceLaunch("title: T\npitch: |\nFirst line\nroom: not-a-room");
  assert.equal(Object.hasOwn(prose, "room"), false);
  assert.equal(prose.pitch, "First line\nroom: not-a-room");
});

test("second-pass: squad guard rejects rooms outside this squad", () => {
  assert.equal(checkConferenceRoomSquad({ squad: "alpha" }, "alpha", true), null);
  assert.match(checkConferenceRoomSquad({ squad: "beta" }, "alpha", true), /not in this squad/i);
  assert.match(checkConferenceRoomSquad({}, "alpha", true), /not in this squad/i);
  assert.match(checkConferenceRoomSquad(null, "alpha", true), /not found/i);
  assert.equal(checkConferenceRoomSquad({}, "alpha", false), null);
  assert.match(checkConferenceRoomSquad({ squad: "beta" }, "alpha", false), /not in this squad/i);
});

test("second-pass: status line, outcome preview, send gating, and poll gating", () => {
  assert.equal(conferenceCardStatusLine({ rounds: [] }), "Ready · no rounds yet");
  assert.equal(
    conferenceCardStatusLine({ lineup: [{}, {}, {}], rounds: [{ status: "running", replies: [{ status: "ok" }] }] }),
    "Round 1 · Running (1/3 answered)",
  );
  assert.equal(
    conferenceCardStatusLine({ lineup: [{}, {}], relayActive: false, rounds: [{ status: "running", replies: [] }] }),
    "Round 1 · Interrupted by restart",
  );
  assert.equal(
    conferenceCardStatusLine({ rounds: [{ status: "done", replies: [{ status: "ok" }, { status: "error" }] }] }),
    "Round 1 · Complete, 1 gave no answer",
  );
  assert.equal(
    conferenceCardStatusLine({ rounds: [{ status: "stopped", replies: [{ status: "ok" }] }] }),
    "Round 1 · Stopped (1 answered)",
  );
  assert.equal(
    conferenceCardStatusLine({ rounds: [{ status: "interrupted", replies: [] }] }),
    "Round 1 · Interrupted by restart",
  );

  // Outcome preview.
  assert.equal(conferenceOutcomePreview({ slate: "Old", rounds: [{ status: "running", replies: [] }] }), "");
  assert.equal(
    conferenceOutcomePreview({ slate: "## Summary\n- **Pick A** over `B`", rounds: [{ status: "done", replies: [] }] }),
    "Summary Pick A over B",
  );
  assert.equal(
    conferenceOutcomePreview({ slate: "word ".repeat(80), rounds: [{ status: "done", replies: [] }] }, 30).endsWith("…"),
    true,
  );
  assert.equal(
    conferenceOutcomePreview({ slate: "", rounds: [{ status: "stopped", replies: [{ status: "ok", text: "partial" }] }] }),
    "Stopped early · 1 answered.",
  );
  assert.equal(
    conferenceOutcomePreview({ slate: "", slateFlagged: true, rounds: [{ status: "done", replies: [{ status: "error" }] }] }),
    "No outcome written yet.",
  );
  assert.equal(
    conferenceOutcomePreview({ slate: "", rounds: [{ status: "done", replies: [{ status: "ok", text: "Fallback answer." }] }] }),
    "Fallback answer.",
  );

  // Send button gating.
  assert.equal(canSendConferenceReply("running", "draft next pass", false), false);
  assert.equal(canSendConferenceReply("done", "   ", false), false);
  assert.equal(canSendConferenceReply("done", "next", true), false);
  assert.equal(canSendConferenceReply("done", "next", false), true);
  assert.equal(canSendConferenceReply("stopped", "retry", false), true);
  assert.equal(canSendConferenceReply(undefined, "first", false), true);

  // Poll gating.
  assert.equal(shouldPollConferenceCard({ status: "running", visible: true, tabVisible: true, rejected: false }), true);
  assert.equal(shouldPollConferenceCard({ status: "running", relayActive: true, visible: true, tabVisible: true, rejected: false }), true);
  assert.equal(shouldPollConferenceCard({ status: "running", relayActive: false, visible: true, tabVisible: true, rejected: false }), false);
  assert.equal(shouldPollConferenceCard({ status: "running", visible: false, tabVisible: true, rejected: false }), false);
  assert.equal(shouldPollConferenceCard({ status: "running", visible: true, tabVisible: false, rejected: false }), false);
  assert.equal(shouldPollConferenceCard({ status: "running", visible: true, tabVisible: true, rejected: true }), false);
  assert.equal(shouldPollConferenceCard({ status: "done", visible: true, tabVisible: true, rejected: false }), false);
  assert.equal(shouldPollConferenceCard({ status: undefined, visible: true, tabVisible: true, rejected: false }), false);
});

test("second-pass: latest resolution, date format, staged images note, and ignored fence fields", () => {
  assert.equal(isLatestRoomRef("latest"), true);
  assert.equal(isLatestRoomRef("  LATEST "), true);
  assert.equal(isLatestRoomRef("room-1"), false);
  assert.equal(isLatestRoomRef(undefined), false);

  const parsed = parseConferenceLaunch("```vs:conference\ntitle: Another pass\nroom: latest\nseats: Alpha -> Beta\ndocs: docs/a.md\npitch: Go deeper\n```");
  assert.equal(parsed?.room, "latest");
  assert.equal(conferenceIgnoredFenceFields(parsed), "Existing room: ignoring seats and docs from this card.");
  assert.equal(conferenceIgnoredFenceFields({ seats: ["Alpha"], docs: [] }), "Existing room: ignoring seats from this card.");
  assert.equal(conferenceIgnoredFenceFields({ seats: [], docs: ["docs/a.md"] }), "Existing room: ignoring docs from this card.");
  assert.equal(conferenceIgnoredFenceFields({ seats: [], docs: [] }), "");

  assert.equal(conferenceStagedImagesNote(0), "");
  assert.equal(conferenceStagedImagesNote(1), "1 staged image goes with this");
  assert.equal(conferenceStagedImagesNote(3), "3 staged images go with this");

  const rooms = [
    { id: "old", title: "Old", squad: "alpha", archived: false, roundCount: 2, updatedAt: "2026-12-20T15:00:00.000Z" },
    { id: "arch", title: "Archived", squad: "alpha", archived: true, roundCount: 3, updatedAt: "2026-12-26T19:00:00.000Z" },
    { id: "other", title: "Other squad", squad: "beta", archived: false, roundCount: 3, updatedAt: "2026-12-26T19:00:00.000Z" },
    { id: "nosquad", title: "No squad", archived: false, roundCount: 3, updatedAt: "2026-12-26T19:00:00.000Z" },
    { id: "empty", title: "No rounds", squad: "alpha", archived: false, roundCount: 0, updatedAt: "2026-12-26T19:00:00.000Z" },
    { id: "../bad", title: "Unsafe id", squad: "alpha", archived: false, roundCount: 1, updatedAt: "2026-12-26T19:00:00.000Z" },
    { id: "mid", title: "Mid", squad: "alpha", archived: false, roundCount: 1, createdAt: "2026-12-24T15:00:00.000Z" },
    { id: "newest", title: "Newest", squad: "alpha", archived: false, roundCount: 1, updatedAt: "2026-12-26T18:00:00.000Z" },
  ];
  assert.deepEqual(pickRecentConferenceRooms(rooms, "alpha", 2).map(r => r.id), ["newest", "mid"]);
  assert.deepEqual(pickRecentConferenceRooms(rooms, "alpha", 5).map(r => r.id), ["newest", "mid", "old"]);

  const formatted = formatConferenceRoomDate("2026-12-26T18:30:00.000Z", Date.parse("2026-12-26T19:00:00.000Z"));
  assert.match(formatted, /Dec 26.*1:30 PM EST/);
  assert.equal(formatConferenceRoomDate(undefined), "");
  assert.equal(formatConferenceRoomDate("not-a-date"), "");
});

test("M1: resolveLatestConferenceRoom pins by latest round start at or before message time", () => {
  const rooms = [
    {
      id: "room-a", title: "Room A", squad: "alpha", archived: false, roundCount: 2,
      createdAt: "2026-12-21T15:00:00.000Z", // Monday
      roundTimes: ["2026-12-21T16:00:00.000Z", "2026-12-23T18:00:00.000Z"], // Mon + Wed
      updatedAt: "2026-12-23T18:05:00.000Z",
    },
    {
      id: "room-c", title: "Room C", squad: "alpha", archived: false, roundCount: 1,
      createdAt: "2026-12-22T15:00:00.000Z", // Tuesday
      roundTimes: ["2026-12-22T16:00:00.000Z"], // Tue
      updatedAt: "2026-12-22T16:05:00.000Z",
    },
    {
      id: "room-arch", title: "Archived", squad: "alpha", archived: true, roundCount: 1,
      createdAt: "2026-12-23T18:30:00.000Z", roundTimes: ["2026-12-23T18:30:00.000Z"], updatedAt: "2026-12-23T18:30:00.000Z",
    },
    {
      id: "room-other", title: "Other", squad: "beta", archived: false, roundCount: 1,
      createdAt: "2026-12-23T18:35:00.000Z", roundTimes: ["2026-12-23T18:35:00.000Z"], updatedAt: "2026-12-23T18:35:00.000Z",
    },
    {
      id: "room-empty", title: "Empty", squad: "alpha", archived: false, roundCount: 0,
      createdAt: "2026-12-23T18:40:00.000Z", roundTimes: [], updatedAt: "2026-12-23T18:40:00.000Z",
    },
  ];
  // Message written Wednesday after A's pass picks A (not C, even though C was created later).
  const msgWed = "2026-12-23T19:00:00.000Z";
  assert.equal(resolveLatestConferenceRoom(rooms, "alpha", msgWed)?.id, "room-a");
  // Message written Tuesday after C's pass (before A's Wednesday pass) picks C.
  assert.equal(resolveLatestConferenceRoom(rooms, "alpha", "2026-12-22T17:00:00.000Z")?.id, "room-c");
  // A later pass in C on Thursday must NOT change what Wednesday's message resolves to.
  const roomsAfterThu = rooms.map(r => r.id === "room-c"
    ? { ...r, roundCount: 2, roundTimes: [...r.roundTimes, "2026-12-24T15:00:00.000Z"], updatedAt: "2026-12-24T15:05:00.000Z" }
    : r);
  assert.equal(resolveLatestConferenceRoom(roomsAfterThu, "alpha", msgWed)?.id, "room-a");
  // Room with no round times falls back to createdAt.
  const legacyRoom = {
    id: "room-legacy", title: "Legacy", squad: "alpha", archived: false, roundCount: 1,
    createdAt: "2026-12-23T18:50:00.000Z", updatedAt: "2026-12-24T20:00:00.000Z",
  };
  assert.equal(resolveLatestConferenceRoom([...roomsAfterThu, legacyRoom], "alpha", msgWed)?.id, "room-legacy");
  // Unknown, invalid, or pre-history message time falls back to newest room overall (by updatedAt).
  assert.equal(resolveLatestConferenceRoom(roomsAfterThu, "alpha", undefined)?.id, "room-c");
  assert.equal(resolveLatestConferenceRoom(roomsAfterThu, "alpha", "not-a-date")?.id, "room-c");
  assert.equal(resolveLatestConferenceRoom(roomsAfterThu, "alpha", "2026-12-20T12:00:00.000Z")?.id, "room-c");
  assert.equal(resolveLatestConferenceRoom(roomsAfterThu, "missing", msgWed), undefined);
});

test("L3/L5: persistentValues, debounced merged card touched order, draft text survives eviction and full storage", () => {
  const ORDER_KEY = "vs.draft-touched-order:conference:card";
  const map = new Map();
  let orderWrites = 0;
  let throwOnSet = false;
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) {
      if (throwOnSet) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      if (k === ORDER_KEY) orderWrites += 1;
      map.set(k, String(v));
    },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
  const flushNow = () => onBeforeUnload({ preventDefault() {} });
  try {
    // Seed a legacy key written before the order index existed.
    map.set("vs.test.card.legacy", "r0");
    const store = persistentValues("vs.test.card.", { maxEntries: 3 });
    const releaseLegacy = store.retain("legacy");
    store.set("c1", "r1");
    store.set("c2", "r2");
    // Adding c3 hits cap (4 > 3); legacy is retained so c1 (oldest unretained) is evicted instead.
    store.set("c3", "r3");
    assert.equal(store.get("legacy"), "r0");
    assert.equal(store.get("c1"), undefined);
    assert.equal(store.get("c2"), "r2");
    assert.equal(store.get("c3"), "r3");
    // Releasing legacy lets the next write evict it as the oldest entry.
    releaseLegacy();
    store.set("c4", "r4");
    assert.equal(store.get("legacy"), undefined);
    assert.equal(store.get("c2"), "r2");
    assert.equal(store.get("c3"), "r3");
    assert.equal(store.get("c4"), "r4");
    // If every entry is retained, nothing is dropped.
    const r2 = store.retain("c2");
    const r3 = store.retain("c3");
    const r4 = store.retain("c4");
    store.set("c5", "r5");
    assert.equal(store.get("c2"), "r2");
    assert.equal(store.get("c3"), "r3");
    assert.equal(store.get("c4"), "r4");
    assert.equal(store.get("c5"), "r5");
    r2(); r3(); r4();

    // Draft-touched cap applies only to conference:card:* keys, respects retainDraftTouched,
    // debounces order-index writes, and merges with another tab's stored order on flush.
    setCardDraftTouchedLimitForTest(2);
    markDraftTouched("room:keep-me");
    const k1 = "conference:card:one:draft";
    const k2 = "conference:card:two:draft";
    const k3 = "conference:card:three:draft";
    const k4 = "conference:card:four:draft";
    const kTab2 = "conference:card:tab2:draft";
    const draftTexts = new Map([
      [k1, "draft one text"],
      [k2, "draft two text"],
      [k3, "draft three text"],
      [k4, "draft four text"],
      [kTab2, "draft tab2 text"],
      ["room:keep-me", "room draft text"],
    ]);
    for (const [k, text] of draftTexts) setDraft(k, text);
    flushNow();

    const releaseK1 = retainDraftTouched(k1);
    orderWrites = 0;
    markDraftTouched(k1);
    markDraftTouched(k1);
    markDraftTouched(k1);
    assert.equal(orderWrites, 0, "order index must not be written synchronously on each keystroke");
    flushNow();
    assert.equal(orderWrites, 1, "order index writes once on flush");

    markDraftTouched(k2);
    markDraftTouched(k3);
    assert.equal(orderWrites, 1, "subsequent marker updates wait for flush");
    flushNow();
    assert.equal(orderWrites, 2);
    assert.equal(isDraftTouched(k1), true, "retained card touched marker stays");
    assert.equal(isDraftTouched(k2), false, "oldest unretained card touched marker evicted");
    assert.equal(isDraftTouched(k3), true);
    assert.equal(isDraftTouched("room:keep-me"), true, "non-card touched marker is untouched");
    // L5: draft text survives eviction of its touched marker.
    assert.equal(getDraft(k2), "draft two text");
    assert.equal(map.get("vs.draft:" + k2), "draft two text");

    // Evict k1 after releasing it; its draft text still survives.
    releaseK1();
    markDraftTouched(k4);
    flushNow();
    assert.equal(isDraftTouched(k1), false, "unretained oldest marker evicted after release");
    assert.equal(isDraftTouched("room:keep-me"), true);
    assert.equal(getDraft(k1), "draft one text");
    assert.equal(map.get("vs.draft:" + k1), "draft one text");

    // Simulate another tab writing its own marker and order index before this tab flushes.
    setCardDraftTouchedLimitForTest(4);
    markDraftTouched(k1);
    map.set("vs.draft-touched:" + kTab2, "1");
    map.set(ORDER_KEY, JSON.stringify([k3, k4, kTab2]));
    flushNow();
    const mergedOrder = JSON.parse(map.get(ORDER_KEY));
    assert.ok(mergedOrder.includes(kTab2), "merge keeps the other tab's marker order entry");
    assert.ok(mergedOrder.includes(k1), "merge keeps this tab's pending bump");
    assert.equal(mergedOrder.at(-1), k1, "this tab's latest bump is most recent");

    // L5: full/throwing localStorage loses no draft text (existing or newly typed).
    const kFull = "conference:card:full:draft";
    throwOnSet = true;
    assert.doesNotThrow(() => {
      markDraftTouched(kFull);
      setDraft(kFull, "typed while storage is full");
      setDraft(k2, "edited while storage is full");
      flushNow();
    });
    assert.equal(getDraft(kFull), "typed while storage is full");
    assert.equal(getDraft(k2), "edited while storage is full");
    assert.equal(map.get("vs.draft:" + k1), "draft one text");
    assert.equal(map.get("vs.draft:" + k3), "draft three text");
    assert.equal(map.get("vs.draft:" + k4), "draft four text");
    assert.equal(map.get("vs.draft:room:keep-me"), "room draft text");

    throwOnSet = false;
    clearDraftTouched("room:keep-me");
    clearDraftTouched(k3);
    clearDraftTouched(k4);
    clearDraftTouched(kTab2);
    clearDraftTouched(kFull);
    flushNow();
  } finally {
    setCardDraftTouchedLimitForTest(undefined);
    globalThis.localStorage = prevStorage;
  }
});
