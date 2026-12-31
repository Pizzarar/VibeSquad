import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { conferenceChatPointer, hasConferenceChatPointer, modelName, plainReplyError, plainRoomError, plainTimeoutText, replyPreview, withModelNames, plainSeatReason, unavailableGroups, unavailableLine, visibleUnavailableSeats, readableMarkdown, roomTranscript, roundFinalizerNotice, seatProblems, shouldShowConferenceComposer, slatePoints, topicTitle, transcriptFileName } from "../src/conferenceRoomLogic.ts";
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
  assert.equal(text, "# T\n\n## Round 1\n\n### Owner\n\nGo\n\n### Alpha\n\nYes\n\n### Beta\n\n_No answer: quota_\n\n_Stopped._\n\n## Outcome\n\nFinal\n");
  assert.equal(transcriptFileName("Été: plan / v2"), "ete-plan-v2.md");
  assert.equal(transcriptFileName("???"), "conference.md");
});

test("room transcript describes a failed Slate and includes finalizer notices for both outcomes", () => {
  const failed = "Finalizer (Seat 1) timed out. The retry did not write a Slate.";
  const recovered = "Finalizer (Seat 1) timed out. The retry wrote the Slate.";
  const text = roomTranscript({
    title: "Review",
    slate: "Agreed plan",
    rounds: [
      { owner: "First pitch", status: "error", replies: [], finalizerNotice: failed },
      { owner: "Second pitch", status: "done", replies: [], finalizerNotice: recovered },
    ],
  });
  assert.equal(text, `# Review\n\n## Round 1\n\n### Owner\n\nFirst pitch\n\n_No new Slate._\n\n${failed}\n\n## Round 2\n\n### Owner\n\nSecond pitch\n\n${recovered}\n\n## Outcome\n\nAgreed plan\n`);
});

test("readableMarkdown turns headings and bullets into plain marks, never inside code", () => {
  assert.equal(readableMarkdown("## A **b**\n- one\n  * two\n```\n# x\n- y\n```\n**bold** line"), "**A b**\n• one\n  • two\n```\n# x\n- y\n```\n**bold** line");
});

test("a launch card finds a model by the last part of its id", () => {
  const grok = { label: "Grok", model: "grok-sub/grok-4.7", available: true };
  assert.deepEqual(resolveConferenceSeats(["grok-4.7", "4.7"], [grok]), { resolved: [grok], unknown: ["4.7"], unavailable: [], pending: [] });
});

test("model names read as names, and a label that is already one stays", () => {
  const names = { "gpt-6.2-sol": "GPT 6.2 Sol", "opencode-go/deepseek-v4.1-flash": "DeepSeek V4.1 Flash", "ollama/qwen3-coder:30b": "Qwen3 Coder 30B",
    "grok-sub/grok-4.7": "Grok 4.7", "gemini-4-carbon": "Gemini 4 Carbon", "claude-opus-5-5-high": "Claude Opus 5.5 High", "Fable 5.2": "Fable 5.2", "": "", "x/": "x/" };
  for (const [label, name] of Object.entries(names)) assert.equal(modelName({ label }), name);
});

test("models that can't join fold into one line, grouped by reason", () => {
  const off = (label, reason) => ({ provider: "p", model: label, family: "f", label, available: false, reason });
  const seats = [off("gpt-6-sol", "capped"), off("glm-5.3", "unavailable: no tools-off mode"), off("gpt-5.4", "unavailable: no tools-off mode")];
  assert.equal(unavailableLine(seats), "3 models can’t join: mostly not set up for conferences");
  assert.equal(unavailableLine(seats.slice(0, 1)), "1 model can’t join: usage limit reached");
  assert.equal(unavailableLine([]), "0 models can’t join");
  assert.deepEqual(unavailableGroups(seats), [
    { reason: "not set up for conferences", names: ["GLM 5.3", "GPT 5.4"] }, { reason: "usage limit reached", names: ["GPT 6 Sol"] }]);
});

test("a failed reply and a refused start say why in plain words", () => {
  assert.equal(plainReplyError("error: Individual quota reached. Please upgrade your subscription.\nAGY_ERROR"), "usage limit reached");
  assert.equal(plainReplyError("error: socket closed\nstack"), "socket closed");
  assert.equal(plainReplyError("429 Too Many Requests", false), "busy, try again");
  assert.equal(plainReplyError("rate limit exceeded", false), "busy, try again");
  assert.equal(plainReplyError("429 RESOURCE_EXHAUSTED: Quota exceeded", false), "busy, try again");
  assert.equal(plainReplyError("429 Too Many Requests"), "busy, try again");
  assert.equal(plainReplyError("rate limit exceeded"), "busy, try again");
  assert.equal(plainReplyError("provider stopped", true), "usage limit reached");
  assert.equal(plainReplyError("guest CLI exited with code 1", false), "guest CLI exited with code 1");
  assert.equal(plainReplyError(undefined), "");
  assert.equal(plainRoomError("seat unavailable (capped)"), "one of the models can’t answer right now (usage limit reached).");
  assert.equal(plainRoomError("anything else"), "anything else");
});

test("a closed reply shows plain text and more than a one-word sentence", () => {
  assert.equal(replyPreview("## Premise\n**The town remembers what you built.** Every shortcut comes back."), "Premise The town remembers what you built. Every shortcut comes back.");
  assert.equal(replyPreview("Agreed. One dense town is the right call for this game, and I would drop the crane. More."), "Agreed. One dense town is the right call for this game, and I would drop the crane.");
  assert.equal(replyPreview("```\n```"), "");
  assert.equal(replyPreview(""), "");
});

test("raw model labels in the outcome read as names, whole labels only", () => {
  const lineup = [{ label: "gpt-6.3-astra" }, { label: "grok-sub/grok-4.7" }, { label: "Fable 5.2" }];
  assert.equal(withModelNames("gpt-6.3-astra and grok-sub/grok-4.7. Not gpt-6.3-astra-mini; Fable 5.2 agrees with gpt-6.3-astra.", lineup),
    "GPT 6.3 Astra and Grok 4.7. Not gpt-6.3-astra-mini; Fable 5.2 agrees with GPT 6.3 Astra.");
  assert.equal(withModelNames("same", []), "same");
});

test("visibleUnavailableSeats hides unprobed models when same family can join, keeps changeable reasons and lineup seats", () => {
  const unprobed = "unavailable: this model was not covered by the tools-off probe (re-probe to add it)";
  const mk = (model, extra = {}) => ({ provider: "codex", model, family: "codex", label: model, available: false, ...extra });

  // 1) Another model of the same family is available -> unprobed models omitted.
  const withAvail = [
    mk("gpt-6.2-sol", { available: true }),
    mk("gpt-5.4", { reason: unprobed }),
    mk("gpt-6.1-sol", { reason: unprobed }),
    mk("gpt-6.3-astra", { reason: "capped" }),
    mk("gpt-6-astra", { reason: "disabled" }),
    mk("gpt-6-sol", { reason: "unavailable: could not read `codex --version` (the tools-off proof covers codex-cli 0.177.3)" }),
  ];
  assert.deepEqual(
    visibleUnavailableSeats(withAvail).map(s => s.model),
    ["gpt-6.3-astra", "gpt-6-astra", "gpt-6-sol"],
  );

  // 2) Pending sibling also counts as able to join.
  const withPending = [
    mk("gpt-6.2-sol", { pending: true, reason: "unavailable: checking" }),
    mk("gpt-5.4", { reason: unprobed }),
  ];
  assert.deepEqual(visibleUnavailableSeats(withPending), []);

  // 3) No model of the family can join and only unprobed exist -> one line for that family with its reason.
  const onlyUnprobed = [mk("gpt-5.4", { reason: unprobed }), mk("gpt-6.1-sol", { reason: unprobed })];
  const one = visibleUnavailableSeats(onlyUnprobed);
  assert.equal(one.length, 1);
  assert.equal(one[0].label, "GPT");
  assert.equal(plainSeatReason(one[0].reason), "not set up for conferences");

  // 4) No model of the family can join, changeable reason + unprobed -> keep changeable, omit unprobed.
  const mixedDown = [
    mk("gpt-6.2-sol", { reason: "unavailable: could not read `codex --version`" }),
    mk("gpt-5.4", { reason: unprobed }),
  ];
  assert.deepEqual(visibleUnavailableSeats(mixedDown).map(s => s.model), ["gpt-6.2-sol"]);

  // 5) Seat already in lineup never disappears, even when unprobed and sibling is available.
  const kept = visibleUnavailableSeats(withAvail, [{ provider: "codex", model: "gpt-5.4" }]);
  assert.ok(kept.some(s => s.model === "gpt-5.4"), "lineup seat must remain visible");
});

test("plainTimeoutText and transcript format timed-out seats in plain words", () => {
  assert.equal(plainTimeoutText({ error: "Ran out of time after 20 minutes", timeoutMs: 1_200_000 }), "Ran out of time after 20 minutes");
  assert.equal(plainTimeoutText({ timeoutMs: 600_000 }), "Ran out of time after 10 minutes");
  assert.equal(plainTimeoutText({ timeoutMs: 60_000 }), "Ran out of time after 1 minute");
  assert.equal(plainTimeoutText({ timeoutMs: 5_000 }), "Ran out of time after 5 seconds");
  assert.equal(plainTimeoutText({}), "Ran out of time");
  const md = roomTranscript({
    title: "T",
    slate: "",
    rounds: [{
      owner: "Go",
      status: "done",
      replies: [{ seat: { label: "Gemini 4 Carbon" }, status: "timeout", text: "", timeoutMs: 1_200_000, error: "Ran out of time after 20 minutes" }],
    }],
  });
  assert.match(md, /_No answer: Ran out of time after 20 minutes_/);
});

test("shouldShowConferenceComposer collapses to chat row only when rounds exist, nothing unsent, and project chat is available", () => {
  const base = { roundCount: 1, hasUnsentText: false, hasStagedImages: false, hasProjectChat: true, expanded: false };
  assert.equal(shouldShowConferenceComposer(base), false);
  assert.equal(shouldShowConferenceComposer({ ...base, expanded: true }), true);
  assert.equal(shouldShowConferenceComposer({ ...base, roundCount: 0 }), true);
  assert.equal(shouldShowConferenceComposer({ ...base, hasUnsentText: true }), true);
  assert.equal(shouldShowConferenceComposer({ ...base, hasStagedImages: true }), true);
  assert.equal(shouldShowConferenceComposer({ ...base, hasProjectChat: false }), true);
});

test("conferenceChatPointer writes a short readable pointer with room title and id", () => {
  assert.equal(
    conferenceChatPointer({ id: "room-abc_123", title: "  Premise\n  Review  " }),
    "Conference: Premise Review\nroom: room-abc_123\n",
  );
  assert.equal(conferenceChatPointer({ id: "r1", title: "   " }), "Conference: Conference\nroom: r1\n");
});

test("L5: hasConferenceChatPointer matches room pointer as a whole line, not a substring", () => {
  assert.equal(hasConferenceChatPointer("Conference: Demo\nroom: abc\n", "abc"), true);
  assert.equal(hasConferenceChatPointer("room: abc", "abc"), true);
  assert.equal(hasConferenceChatPointer("  room:\tabc  \r\n", "abc"), true);
  assert.equal(hasConferenceChatPointer("Conference: Demo\nroom: abcd\n", "abc"), false);
  assert.equal(hasConferenceChatPointer("Conference: Demo\nroom: abc-2\n", "abc"), false);
  assert.equal(hasConferenceChatPointer("my room: abc\n", "abc"), false);
  assert.equal(hasConferenceChatPointer("room: abc extra\n", "abc"), false);
  assert.equal(hasConferenceChatPointer("room: abc", ""), false);
  assert.equal(hasConferenceChatPointer("", "abc"), false);
});

test("M3(a): roundFinalizerNotice surfaces finalizationNotice and finalizerNotice and hides stale in-flight notices", () => {
  const asking = "The finalizer timed out. Asking Seat 2 to finalize.";
  const retrying = "Finalizer (Seat 1) answered without a Slate. Started one retry of this seat.";
  const failed = "The finalizer answered without a Slate. Asking Seat 2 failed.";
  assert.equal(roundFinalizerNotice({ status: "running", finalizationNotice: asking }), asking);
  assert.equal(roundFinalizerNotice({ status: "error", finalizationNotice: failed }), failed);
  assert.equal(roundFinalizerNotice({ status: "running", finalizerNotice: retrying }), retrying);
  assert.equal(roundFinalizerNotice({ status: "stopped", finalizationNotice: asking }), undefined);
  assert.equal(roundFinalizerNotice({ status: "stopped", finalizerNotice: retrying }), undefined);
  assert.equal(roundFinalizerNotice({ status: "interrupted", finalizationNotice: asking }), undefined);
  assert.equal(roundFinalizerNotice({ status: "running", finalizationNotice: asking }, true), undefined);
  assert.match(roomTranscript({
    title: "T",
    slate: "",
    rounds: [
      { owner: "Go", status: "error", replies: [], finalizationNotice: failed },
      { owner: "Stop", status: "stopped", replies: [], finalizationNotice: asking },
    ],
  }), /Asking Seat 2 failed\./);
  assert.doesNotMatch(roomTranscript({
    title: "T",
    slate: "",
    rounds: [{ owner: "Stop", status: "stopped", replies: [], finalizationNotice: asking }],
  }), /Asking Seat 2 to finalize/);
});

test("M3(b): plainTimeoutText strips trailing outcome clause, recovery notice, and punctuation", () => {
  assert.equal(
    plainTimeoutText({ error: "Ran out of time after 20 minutes, so no new outcome was written." }),
    "Ran out of time after 20 minutes",
  );
  assert.equal(
    plainTimeoutText({ error: "Ran out of time after 20 minutes, so no outcome was written." }),
    "Ran out of time after 20 minutes",
  );
  assert.equal(
    plainTimeoutText({ error: "Ran out of time after 20 minutes." }),
    "Ran out of time after 20 minutes",
  );
  assert.equal(
    plainTimeoutText({ error: "Ran out of time after 20 minutes. The finalizer timed out. Asking Seat 2 to finalize." }),
    "Ran out of time after 20 minutes",
  );
});

test("M3(c): plainReplyError does not collapse a non-quota error when a fallback notice mentions usage limit", () => {
  assert.equal(
    plainReplyError("socket closed. The fallback seat hit its usage limit."),
    "socket closed",
  );
  assert.equal(
    plainReplyError("guest CLI exited with code 1. The finalizer failed. Asking Seat 2 to finalize. Seat 2 hit its usage limit."),
    "guest CLI exited with code 1",
  );
  assert.equal(
    plainReplyError("provider crashed\nFallback hit its usage limit."),
    "provider crashed",
  );
  assert.equal(
    plainReplyError("error: Individual quota reached. Please upgrade your subscription.\nAGY_ERROR"),
    "usage limit reached",
  );
});

test("idea-4515 L1: plainReplyError strips parenthesized seat labels from Finalizer notices", () => {
  assert.equal(
    plainReplyError("socket closed. Finalizer (Seat 2) hit its usage limit."),
    "socket closed",
  );
  assert.equal(
    plainReplyError("socket closed. Finalizer (Seat 2) timed out. Seat 2 hit its usage limit."),
    "socket closed",
  );
  assert.equal(
    plainReplyError("socket closed\nFinalizer (Seat 1) failed to answer. Quota reached."),
    "socket closed",
  );
  assert.equal(
    plainReplyError("socket closed. Finalizer (Seat 2) answered without a Slate."),
    "socket closed",
  );
  assert.equal(
    plainReplyError("Finalizer (Seat 2) hit its usage limit."),
    "usage limit reached",
  );
});
