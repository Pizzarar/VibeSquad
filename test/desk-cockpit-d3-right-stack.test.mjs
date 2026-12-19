import assert from "node:assert/strict";
import test from "node:test";
import { rightStackAnswerError, rightStackDecisions } from "../src/shellV2RightStackLogic.ts";

test("right stack rows and their count use the same case-insensitive project scope", () => {
  const items = [{ id: "1", squad: "Studio" }, { id: "2", squad: "Other" }];
  assert.deepEqual(rightStackDecisions(items, "studio"), [items[0]]);
  assert.deepEqual(rightStackDecisions(items, "unknown"), []);
  assert.equal(rightStackDecisions(items, null), items);
});

test("one-tap results require an acknowledgement for the selected decision", () => {
  assert.equal(rightStackAnswerError("1", { results: [{ id: "1", status: "delivered" }] }), null);
  assert.equal(rightStackAnswerError("1", { results: [{ id: "1", already: true }] }), null);
  assert.equal(rightStackAnswerError("1", { results: [{ id: "2", status: "delivered" }] }), "Could not send the decision.");
  assert.equal(rightStackAnswerError("1", { results: [{ id: "1", status: "failed", error: "Recipient offline" }] }), "Recipient offline");
  assert.equal(rightStackAnswerError("1", { results: [], error: "Service offline" }), "Service offline");
});
