import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { plainSeatReason, readableMarkdown, roomTranscript, seatProblems, slatePoints, topicTitle, transcriptFileName } from "../src/conferenceRoomLogic.ts";
import { resolveConferenceSeats } from "../src/conferenceLaunch.ts";

test("slatePoints reads only the Slate's own agree/disagree sections and never guesses", () => {
  assert.deepEqual(slatePoints([
    "# Plan", "intro", "## Where the seats agree", "- Keep the loop short", "  even on day one", "- Cut debt",
    "## Where the seats disagree", "1. Alpha wants rivals; Beta does not", "## Open questions", "- Cost?",
  ].join("\n")), { agree: ["Keep the loop short even on day one", "Cut debt"], disagree: ["Alpha wants rivals; Beta does not"] });
  assert.deepEqual(slatePoints("**Where the seats agree:**\n- None\n\n## Where the seats disagree\n- None."), { agree: [], disagree: [] });
  assert.equal(slatePoints("## Decisions\n- We all agree on this"), null);
  assert.equal(slatePoints("```\n## Where the seats agree\n- no\n```"), null);
  assert.equal(slatePoints(""), null);
});

test("seatProblems names seats that can't answer; an unloaded list and a pending check report nothing", () => {
  const seat = (model, extra) => ({ provider: "p", model, family: "f", label: model.toUpperCase(), ...extra });
  const lineup = [seat("a"), seat("b"), seat("c"), seat("gone")];
  assert.deepEqual(seatProblems(lineup, []), []);
  const live = [seat("a", { available: true }), seat("b", { available: false, reason: "capped" }), seat("c", { available: false, pending: true })];
  assert.deepEqual(seatProblems(lineup, live).map(p => [p.index, p.label, p.reason]), [[1, "B", "usage limit reached"], [3, "GONE", "no longer offered"]]);
  assert.equal(plainSeatReason("unavailable: no tools-off mode"), "not set up for conferences");
  assert.equal(plainSeatReason(undefined), "unavailable right now");
  assert.equal(plainSeatReason("something new"), "something new");
});

test("topicTitle, transcript and file name", () => {
  assert.equal(topicTitle("\n## **Should** we ship?\nmore"), "Should we ship?");
  assert.equal(topicTitle("  "), "Conference");
  assert.ok(topicTitle("word ".repeat(60)).length <= 80);
  const s = { label: "Alpha" };
  const text = roomTranscript({ title: "T", slate: "Final", rounds: [{ owner: "Go", status: "stopped", replies: [
    { seat: s, status: "ok", text: "Yes" }, { seat: { label: "Beta" }, status: "error", text: "", error: "quota" }] }] });
  assert.equal(text, "# T\n\n## Round 1\n\n### Owner\n\nGo\n\n### Alpha\n\nYes\n\n### Beta\n\n_No answer: quota_\n\n_Round stopped._\n\n## Slate\n\nFinal\n");
  assert.equal(transcriptFileName("Été: plan / v2"), "ete-plan-v2.md");
  assert.equal(transcriptFileName("???"), "conference.md");
});

test("readableMarkdown turns headings and bullets into plain marks, never inside code", () => {
  assert.equal(readableMarkdown("## A **b**\n- one\n  * two\n```\n# x\n- y\n```\n**bold** line"), "**A b**\n• one\n  • two\n```\n# x\n- y\n```\n**bold** line");
});

test("a launch card finds a model by the last part of its id", () => {
  const grok = { label: "Grok", model: "grok-sub/grok-4.7", available: true };
  assert.deepEqual(resolveConferenceSeats(["grok-4.7", "4.7"], [grok]), { resolved: [grok], unknown: ["4.7"], unavailable: [], pending: [] });
});
