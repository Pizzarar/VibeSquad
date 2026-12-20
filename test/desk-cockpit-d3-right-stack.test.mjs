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

test("one-tap results require an acknowledgement for the selected decision", () => {
  assert.equal(rightStackAnswerError("1", { results: [{ id: "1", status: "delivered" }] }), null);
  assert.equal(rightStackAnswerError("1", { results: [{ id: "1", already: true }] }), null);
  assert.equal(rightStackAnswerError("1", { results: [{ id: "2", status: "delivered" }] }), "Could not send the decision.");
  assert.equal(rightStackAnswerError("1", { results: [{ id: "1", status: "failed", error: "Recipient offline" }] }), "Recipient offline");
  assert.equal(rightStackAnswerError("1", { results: [], error: "Service offline" }), "Service offline");
});
