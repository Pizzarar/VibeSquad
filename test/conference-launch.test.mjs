import test from "node:test";
import assert from "node:assert/strict";
import { parseConferenceLaunch, resolveConferenceSeats } from "../src/conferenceLaunch.ts";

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
