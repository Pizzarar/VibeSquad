import assert from "node:assert/strict";
import test from "node:test";
import { encodeChatTransfer, messageSourceRef } from "../src/contextChipLogic.ts";
import {
  alternativeText,
  approvalText,
  chatDecisionStates,
  decisionFromEntries,
} from "../src/decisionLogic.ts";

const agentId = "rn-overlord";
const fence = (body) => `Need input.\n\n\`\`\`vs:decision\n${body}\n\`\`\`\n`;

const askEntry = (body, timestamp = "2026-12-22T20:07:00.000Z", extra = {}) => ({
  timestamp,
  ...extra,
  item: { type: "assistant_message", text: fence(body) },
});

const userMsg = (text, extra = {}) => ({
  item: { type: "user_message", text, ...extra },
});

test("chatDecisionStates: open ask stays open after unrelated owner message or mismatched transfer", () => {
  const timestamp = "2026-12-22T20:07:00.000Z";
  const sourceRef = messageSourceRef(agentId, { timestamp });
  const otherRef = messageSourceRef(agentId, { timestamp: "2026-12-22T19:00:00.000Z" });

  const answerAsk = askEntry("summary: Run goal test?\nkind: answer", timestamp);
  const choiceAsk = askEntry("summary: Auto cleanup?\ndo: Enable cleanup\nalt: Keep manual", "2026-12-22T20:08:00.000Z");

  // Unrelated owner messages must not close either ask.
  const afterUnrelated = chatDecisionStates(agentId, [
    answerAsk,
    choiceAsk,
    userMsg("Wait, checking something else first"),
    userMsg("Also check the logs"),
  ]);
  assert.deepEqual(
    afterUnrelated.map(({ summary, answered }) => [summary, answered]),
    [["Auto cleanup?", false], ["Run goal test?", false]],
  );

  // Transfer with a different sourceRef must not close the ask.
  const afterWrongTransfer = chatDecisionStates(agentId, [
    answerAsk,
    userMsg(encodeChatTransfer("Reply to older thread", otherRef)),
  ]);
  assert.equal(afterWrongTransfer[0].answered, false);

  // Matching transfer closes the answer ask.
  const afterMatchingTransfer = chatDecisionStates(agentId, [
    answerAsk,
    userMsg(encodeChatTransfer("Yes, run it", sourceRef)),
  ]);
  assert.equal(afterMatchingTransfer[0].answered, true);

  // Pick (approval or alternative) closes the choice ask.
  const afterApproval = chatDecisionStates(agentId, [
    choiceAsk,
    userMsg(approvalText({ action: "Enable cleanup" })),
  ]);
  assert.equal(afterApproval[0].answered, true);

  const afterAlt = chatDecisionStates(agentId, [
    choiceAsk,
    userMsg(alternativeText("Keep manual")),
  ]);
  assert.equal(afterAlt[0].answered, true);

  // Dismiss closes the ask.
  const afterDismiss = chatDecisionStates(agentId, [answerAsk], (id) => id === afterUnrelated[1].id);
  assert.equal(afterDismiss[0].answered, true);
});

test("decisionFromEntries: kind answer stays open after unrelated owner message or mismatched transfer", () => {
  const timestamp = "2026-12-22T20:07:00.000Z";
  const sourceRef = messageSourceRef(agentId, { timestamp });
  const otherRef = messageSourceRef(agentId, { timestamp: "2026-12-22T19:00:00.000Z" });
  const question = askEntry("summary: Run goal test?\nkind: answer\ndo: Run it\nalt: Skip it", timestamp);

  // Unrelated owner message leaves kind: answer open.
  assert.equal(decisionFromEntries(agentId, [question, userMsg("Unrelated chat message")])?.summary, "Run goal test?");

  // Transfer with a different sourceRef leaves kind: answer open.
  assert.equal(
    decisionFromEntries(agentId, [question, userMsg(encodeChatTransfer("Other reply", otherRef))])?.summary,
    "Run goal test?",
  );

  // Matching transfer closes it.
  assert.equal(
    decisionFromEntries(agentId, [question, userMsg(encodeChatTransfer("Yes", sourceRef))]),
    null,
  );

  // Pick (approval or alternative) closes it.
  assert.equal(
    decisionFromEntries(agentId, [question, userMsg(approvalText({ action: "Run it" }))]),
    null,
  );
  assert.equal(
    decisionFromEntries(agentId, [question, userMsg(alternativeText("Skip it"))]),
    null,
  );

  // Dismiss closes it.
  const offer = decisionFromEntries(agentId, [question]);
  assert.ok(offer);
  assert.equal(decisionFromEntries(agentId, [question], (id) => id === offer.id), null);
});
