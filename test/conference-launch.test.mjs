import test from "node:test";
import assert from "node:assert/strict";
import { formatUnavailableSeat, parseConferenceLaunch, resolveConferenceSeats } from "../src/conferenceLaunch.ts";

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

test("idea-3075: real emitted Hub46 One Chat vs:conference fence parses multiline pitch cleanly", () => {
  const emittedFence = [
    "```vs:conference",
    "title: One Chat — riff, report, build",
    "seats: Grok → Fable → Sol",
    "pitch: |",
    "  Design the one ongoing conversation Aub uses to build VibeSquad. Aub should be able to riff, report a bug, say what feels off, and ask for work in the same breath. The chat should stay available while work happens, remember the thread and its commitments, and bring back results and decisions worth Aub’s attention.",
    "",
    "  CURRENT UI",
    "  Aub’s screenshot shows a timeline with a collapsed “2 backstage check-ins handled” row and an “Agent traffic (4)” control. Above the composer, “Queued (1)” shows a preview of Aub’s message, “Send this now,” and a cancel control. Below it are Status, Cut scope, What’s blocked?, and Focus on hits, then the “Steer Overlord” input, model picker, and Send. The queued row gives no visible reason for the wait. The current tooltip says “Send this now” steers the active turn immediately, and cancel restores the queued message to the draft. Treat the layout and the coordinator architecture as open design choices.",
    "",
    "  WALK THROUGH THESE CASES",
    "  1. Aub says, “This layout feels cramped, Reorder didn’t work, and what if Timeline lived beside Build?” Show the immediate reply, what becomes work, what stays open for riffing, and what comes back later.",
    "  2. Aub sends a follow-up during backstage work. Show how the conversation can keep going. Then show a case where delivery genuinely must wait, including the actual reason beside the message, what happens next, and what any immediate action would do.",
    "  3. A handoff or routine restart happens, then a build is ready to try. Show what Aub sees by default and what’s available if they open the activity view.",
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
  assert.match(parsed.pitch, /^Design the one ongoing conversation Aub uses to build VibeSquad\./);
  assert.match(parsed.pitch, /\n\nCURRENT UI\nAub’s screenshot/);
  assert.match(parsed.pitch, /\n\nWALK THROUGH THESE CASES\n1\. Aub says/);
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
