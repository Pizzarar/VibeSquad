// idea-2856 (1219B-B): a verdict word wrapped in markdown (`**PASS.**`, `__PASS__:`, `` `PASS` ``) or followed by punctuation
// (`PASS.`) is read as that word in the inline done digest, so a writer's "**PASS.** M1 fixed" over a report that mentions a
// failing count is never labelled "FAIL: **PASS.** ...". A writer's leading PASS is a self-report: it stays a display label
// (`PASS: ...` on a `done (impl)` line) and never satisfies the verdict gate. FAIL, **FAIL**, a FAIL anywhere, and a PASS that
// reports crit/high findings never turn into a PASS.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { digestVerdictText, evaluateVerdictGate, GATE_EXIT, parseVerdictLine, reportsFailure, reviewVerdict } = await import("../server/verdict.mjs");
const { formatInlineDigest } = await import("../server/hooks/agent-duties.ts");
const { itemVerdict, verdictBlock } = await import("../server/watch-sets.mjs");

const impl = { id: "w1", title: "Implement - Opus", profile: "Implement", labels: { job: "x", profile: "Implement" } };
const reviewer = { id: "r1", title: "Review - Gemini", profile: "Review - Gemini", labels: { job: "x", profile: "Review - Gemini" } };
const TIP = "0dca218d" + "0".repeat(32);

test("idea-2856: a markdown-wrapped leading PASS from a writer is labelled PASS, never FAIL (the seen cases)", () => {
  // rn-329094b6a09e: the final led with **PASS.** and its report mentioned failing counts from the run before the fix.
  assert.equal(formatInlineDigest("**PASS.** M1 and L1 fixed.\n\nBefore the fix: 2 failing tests; now 40 pass.", impl), "PASS: M1 and L1 fixed.");
  // studio-scheduler: `**PASS** · 0dca218d`.
  assert.equal(formatInlineDigest("**PASS** · 0dca218d\n\n1 failed before the rebase, 0 now.", impl), "PASS: · 0dca218d");
  for (const [last, want] of [
    ["**PASS.** M1 fixed", "PASS: M1 fixed"],
    ["**PASS:** M1 fixed\n3 failing before", "PASS: M1 fixed"],
    ["__PASS__ M1 fixed\n3 failing before", "PASS: M1 fixed"],
    ["*PASS*. M1 fixed\n3 failing before", "PASS: M1 fixed"],
    ["`PASS` M1 fixed\n3 failing before", "PASS: M1 fixed"],
    ["**PASS: M1 fixed**\n3 failing before", "PASS: M1 fixed"],
    ["**PASS**\n3 failing before", "PASS"],
    ["PASS. M1 fixed\n3 failing before", "PASS. M1 fixed"],
    ["PASS! M1 fixed\n3 failing before", "PASS! M1 fixed"],
    ["## Report\n**PASS.** M1 fixed\n3 failing before", "PASS: M1 fixed"],
    ["**NO-VERDICT:** blocked on the base", "NO-VERDICT: blocked on the base"],
  ]) {
    const got = formatInlineDigest(last, impl);
    assert.equal(got, want, last);
    assert.doesNotMatch(got, /^FAIL\b/, last);
  }
});

test("idea-2856: prose that merely starts with a word like PASS is not a verdict word", () => {
  // `**PASSED**` / `**Passing**` are not the PASS word: the old heuristic still applies (unchanged behavior).
  assert.equal(formatInlineDigest("**PASSED** the build\n2 failing", impl), "FAIL: **PASSED** the build");
});

test("idea-2856 invariant: FAIL, **FAIL**, and a FAIL anywhere never render as PASS", () => {
  for (const last of [
    "FAIL: 2 tests red",
    "**FAIL.** 2 tests red",
    "**FAIL** 2 tests red",
    "__FAIL__: 2 tests red",
    "`FAIL` 2 tests red",
    "**PASS.** M1 fixed\nFAIL 1/0/0 abc1234",
    "**PASS.** M1 fixed\n**FAIL** crit=1 major=0 minor=0",
    "**PASS.** M1 fixed\nfail crit=1 major=0 minor=0",
    "**PASS.** M1 fixed\nPASS crit=1 major=0 minor=0 abc1234", // a contradictory key=value PASS (idea-2827)
    "**PASS:** M1 fixed\nVERDICT: FAIL 0/1/0 abc1234",
  ]) {
    const got = formatInlineDigest(last, impl);
    assert.ok(reportsFailure(got), `${last} -> ${got}`);
    assert.doesNotMatch(String(got), /^PASS\b/, last);
  }
  // A markdown FAIL line is evidence: its raw text under a FAIL label (failureDigestLabel), wherever it sits.
  assert.equal(formatInlineDigest("**FAIL.** 2 tests red", impl), "FAIL: **FAIL.** 2 tests red");
  assert.equal(formatInlineDigest("`FAIL` 2 tests red", impl), "FAIL: `FAIL` 2 tests red");
  assert.equal(formatInlineDigest("Summary\n`FAIL` 2 tests red", impl), "FAIL: `FAIL` 2 tests red");
  assert.equal(formatInlineDigest("**PASS.** M1 fixed\n**FAIL:** M2 still red", impl), "FAIL: **FAIL:** M2 still red");
  // Unchanged (idea-2827): a FAIL attempt without punctuation keeps its raw text.
  assert.equal(formatInlineDigest("**FAIL** crit=1 major=0 minor=0", impl), "FAIL: **FAIL** crit=1 major=0 minor=0");
});

// idea-2838 (in the Hub stack a8c09d0d, not on this base): a numeric PASS reporting crit/high is not a verdict. Self-activates
// once the rebase brings it in.
const HAS_2838 = parseVerdictLine("PASS 1/0/0 abc1234") === null;
test("idea-2856 invariant: a contradictory numeric PASS under a markdown PASS lead never renders as PASS", { skip: !HAS_2838 && "needs idea-2838 (1219A C2)" }, () => {
  for (const last of ["**PASS.** M1 fixed\nPASS 1/0/0 abc1234", "**PASS.** M1 fixed\n**PASS 0/1/0/0 abc1234**", "**PASS 1/0/0**"]) {
    const got = formatInlineDigest(last, impl);
    assert.ok(reportsFailure(got), `${last} -> ${got}`);
  }
});

test("idea-2856 invariant: a writer's leading PASS (any markdown) never satisfies the verdict gate", () => {
  for (const lastMessage of ["**PASS.** M1 and L1 fixed", "PASS: M1 fixed", `**PASS.** M1 fixed\nPASS 0/0/0 ${TIP.slice(0, 8)}`]) {
    // A writer is not a reviewer: refused before any line is read.
    assert.equal(evaluateVerdictGate({ agent: impl, lastMessage, tip: TIP }).code, GATE_EXIT.notReviewer, lastMessage);
  }
  // Even a reviewer's untyped markdown PASS is no verdict; only a typed PASS for the tip is.
  for (const lastMessage of ["**PASS.** looks good", "**PASS** · 0dca218d", "`PASS 0/0/0 0dca218d`"]) {
    assert.equal(reviewVerdict(lastMessage), null, lastMessage);
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip: TIP }).code, GATE_EXIT.noVerdict, lastMessage);
  }
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage: "**PASS.** ok\nFAIL 1/0/0 0dca218d", tip: TIP }).code, GATE_EXIT.fail);
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage: "**PASS.** ok\n**FAIL**", tip: TIP }).code, GATE_EXIT.noVerdict);
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage: "**PASS.** ok\nPASS 0/0/1 0dca218d", tip: TIP }).code, GATE_EXIT.pass);
});

test("idea-2856: a writer's PASS label shows as done (impl) in the watch summary, never as a counted verdict", () => {
  const report = formatInlineDigest("**PASS.** M1 and L1 fixed.\n2 failing before the fix", impl);
  const item = { kind: "agent", ref: "w1", state: "done", agentRole: "impl", report, final: "**PASS.** M1 and L1 fixed.\n2 failing before the fix" };
  assert.equal(itemVerdict(item), null);
  assert.equal(verdictBlock({ items: [item] }), [
    "Verdicts (read in code from each agent's own `PASS|FAIL H/M/L <hash>` line; a FAIL anywhere wins; merge gate: vs verdict):",
    "- agent w1: done (impl)",
  ].join("\n"));
});

test("idea-2856: digestVerdictText reads a markdown-wrapped digest lead word, and a FAIL line still wins", () => {
  const line = "PASS 0/0/1 0dca218d";
  // The digest's `**FAIL.**` lead is its word (mismatch), and the lead is not repeated in the summary.
  assert.equal(digestVerdictText({ workerText: line, digestText: "**FAIL.** two nits", reviewer: true }).text,
    `${line} — VERDICT-MISMATCH: digest said FAIL, the reviewer's line wins; two nits`);
  assert.equal(digestVerdictText({ workerText: line, digestText: "**PASS.** two nits", reviewer: true }).text, `${line} — two nits`);
  // A non-reviewer's FAIL attempt beats a markdown PASS digest.
  assert.equal(digestVerdictText({ workerText: "**PASS.** done\n**FAIL** crit=1 major=0 minor=0", digestText: "**PASS.** done", reviewer: false }).text,
    "FAIL: **FAIL** crit=1 major=0 minor=0 — VERDICT-MISMATCH: digest said PASS, the worker's FAIL line wins; done");
  // A reviewer without a typed line: NO-VERDICT, never PASS.
  assert.equal(digestVerdictText({ workerText: "**PASS.** looks good", digestText: "**PASS.** looks good", reviewer: true }).text, "NO-VERDICT: looks good");
});
