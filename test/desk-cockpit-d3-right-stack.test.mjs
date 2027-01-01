import assert from "node:assert/strict";
import test from "node:test";
import { rightStackAnswerError, rightStackDecisions } from "../src/shellV2RightStackLogic.ts";

test("right stack rows and their count use the same case-insensitive project scope", () => {
  const items = [{ id: "1", squad: "Studio" }, { id: "2", squad: "Other" }];
  assert.deepEqual(rightStackDecisions(items, "studio"), [items[0]]);
  assert.deepEqual(rightStackDecisions(items, "unknown"), []);
  assert.deepEqual(rightStackDecisions(items, null), items);
});

test("right stack excludes daemon alerts while retaining owner requests and legacy agent asks", () => {
  const items = [
    { squad: "Studio", askerId: "vibesquad-server", ask: "Scratch budget exceeded (Studio)" },
    { squad: "Studio", askerId: "vibesquad-server", ask: "Disk low on C" },
    { squad: "Studio", askerId: "plugin", ask: "No eligible pool for Review" },
    { squad: "Studio", askerId: "", asker: { id: "vibesquad-server" }, ask: "Daemon status" },
    { squad: "Studio", askerId: "vibesquad-server", structured: false, inferred: true,
      kind: "yesno", ask: "Disk low on C", lean: "Inspect disk usage" },
    { squad: "Studio", askerId: "vibesquad-server", structured: true, kind: "yesno", ask: "Top up credit?",
      decides: "Whether to top up", lean: "Top it up", alts: ["Keep paused"] },
    { squad: "Studio", askerId: "vibesquad-server", lane: "security", ask: "New device paired" },
    { squad: "Studio", askerId: "plugin", kind: "answer", ask: "What cap should we use?", decides: "Sets the cap" },
    { squad: "Studio", askerId: "vibesquad-server", kind: "offscreen", ask: "Check billing", lean: "Check the dashboard" },
    { squad: "Studio", askerId: "vibesquad-server", cardType: "permission", ask: "Allow this operation?" },
    { squad: "Studio", askerId: "plugin", cardType: "proposal", ask: "Apply this proposal?" },
    { squad: "Studio", askerId: "rn-lead", kind: "yesno", ask: "Ship the fix?" },
    { squad: "Studio", askerId: "rn-old", ask: "What cap should we use?" },
  ];
  assert.deepEqual(rightStackDecisions(items, "studio"), items.slice(5));
  assert.deepEqual(rightStackDecisions(items, null), items.slice(5));
});

test("raw health notices stay out even when attributed to an agent or rewritten", () => {
  const scratch = { squad: "Studio", askerId: "rn-lead", ask: "Scratch budget exceeded (Studio): old builds" };
  const items = [
    scratch,
    { ...scratch, askerId: "vs-cli", lane: "usage", ask: "Claude 5h 4% left, resets 2026-12-20T08:00:00Z" },
    { ...scratch, askerId: "plugin", lane: "security", ask: "No eligible pool for Review" },
    { ...scratch, inferred: true, rawText: "Disk low on C: 2.0 GB free (4%).", ask: "Clear old builds?", kind: "yesno", lean: "Clear builds" },
    { ...scratch, askerId: "vibesquad-server", action: { verb: "sweep-apply", args: { project: "Studio" } } },
    { ...scratch, kind: "answer", ask: "Disk low on C: which builds should I keep?", decides: "Which builds to preserve" },
  ];
  // idea-3134: the old daemon Scratch budget sweep-apply card (items[4]) is hidden; an agent's structured question stays.
  assert.deepEqual(rightStackDecisions(items, "studio"), items.slice(5));
});

test("idea-3134: only vibesquad-server Scratch budget / Disk low sweep-apply cards are hidden; an agent's lookalike shows", () => {
  const action = { verb: "sweep-apply", args: { project: "Studio" } };
  const items = [
    { squad: "Studio", askerId: "vibesquad-server", ask: "Scratch budget exceeded (Studio): a 9G", action },
    { squad: "Studio", askerId: "rn-lead", rawText: "Disk low on C: 2 GB free (4%).", ask: "x", action },
    { squad: "Studio", askerId: "rn-lead", ask: "Sweep old scratch?", action },
  ];
  assert.deepEqual(rightStackDecisions(items, "studio"), [items[1], items[2]]);
});

test("idea-4642 M1: vibesquad-server money-gate cards show in the right stack without un-hiding other server notices", () => {
  const items = [
    { squad: "Studio", askerId: "vibesquad-server", gate: "money", structured: false, ask: "SPAWN HOLD lane feat: Insufficient credits" },
    { squad: "Studio", askerId: "vibesquad-server", gate: "none", structured: false, ask: "Daemon status" },
    { squad: "Studio", askerId: "vibesquad-server", structured: false, ask: "Disk low on C: 2.0 GB free" },
    { squad: "Studio", askerId: "vibesquad-server", gate: "money", structured: false, ask: "Scratch budget exceeded (Studio): old builds" },
    { squad: "Studio", askerId: "plugin", gate: "money", structured: false, ask: "No eligible pool for Review" },
  ];
  assert.deepEqual(rightStackDecisions(items, "studio"), [items[0]]);
});

test("one-tap results require an acknowledgement for the selected decision", () => {
  assert.equal(rightStackAnswerError("1", { results: [{ id: "1", status: "delivered" }] }), null);
  assert.equal(rightStackAnswerError("1", { results: [{ id: "1", already: true }] }), null);
  assert.equal(rightStackAnswerError("1", { results: [{ id: "2", status: "delivered" }] }), "Could not send the decision.");
  assert.equal(rightStackAnswerError("1", { results: [{ id: "1", status: "failed", error: "Recipient offline" }] }), "Recipient offline");
  assert.equal(rightStackAnswerError("1", { results: [], error: "Service offline" }), "Service offline");
});
