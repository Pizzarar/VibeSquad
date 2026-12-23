import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeChatTransfer, encodeChatTransfer, findContextEntry, contextDirectionParts, formatContextBuild, latestContextBuild, messageSource, messageSourceRef,
} from "../src/contextChipLogic.ts";
import { decisionFromEntries, parseDecision } from "../src/decisionLogic.ts";
import { cardId } from "../server/pin-ideas.mjs";

const agentId = "rn-fixture";
const ask = "Which fixture should we use?";
const timestamp = "2026-12-15T14:00:00Z";
const sourceRef = `message:${agentId}/${timestamp}`;
const entry = (text, time = timestamp, seqStart = 1) => ({ item: { type: "assistant_message", text }, timestamp: time, seqStart });

test("context gives Hold priority and describes the latest build with a label or age", () => {
  const build = latestContextBuild([{ versionId: "pv_123456789abcdef0123456789abcdef", label: "Nightly preview" }, { versionId: "pv_old" }]);
  assert.deepEqual(formatContextBuild(build), { label: "Nightly preview", shortId: "pv_123456789…" });
  assert.deepEqual(formatContextBuild({ versionId: "pv_old", createdAt: timestamp }, Date.parse(timestamp) + 7_200_000),
    { label: "Build from 2h ago", shortId: "pv_old" });
  assert.equal(contextDirectionParts({ priority: "push", autonomy: "build", hold: { at: timestamp } }), "Hold · push · build");
  assert.equal(contextDirectionParts(), "");
});

test("send-to keeps its message source through the same text channel as the transferred body", () => {
  const text = 'First line\nSecond line with "quotes" and [brackets]';
  const transfer = encodeChatTransfer(text, sourceRef, 'UI "lead"');
  assert.deepEqual(decodeChatTransfer(transfer), { sourceRef, chat: 'UI "lead"', body: text });
  assert.equal(decodeChatTransfer("Ordinary chat"), null);
  assert.equal(decodeChatTransfer("Text\n[vs:transfer null]"), null);
  assert.equal(encodeChatTransfer(text, "proposal:fixture"), text);
  assert.deepEqual(messageSource(sourceRef), { agentId, timestamp });
});

test("the message reference selects the exact chat entry, even when the question repeats", () => {
  const first = entry(ask);
  const second = entry(ask, "2026-12-15T14:30:00Z", 2);
  const sameTimestampFromAnotherChat = { ...first, sourceAgentId: "rn-other", seqStart: 0 };
  const entries = [sameTimestampFromAnotherChat, first, second];
  assert.equal(messageSourceRef(agentId, first), sourceRef);
  assert.equal(findContextEntry(entries, agentId, { sourceRef, question: ask }), first);
  assert.equal(findContextEntry(entries, agentId, { question: ask, askedAt: Date.parse(timestamp) }), first);
});

test("an unanswered decision survives newer messages and retains its origin", () => {
  const question = entry(`\`\`\`vs:decision\nkind: answer\nsummary: ${ask}\n\`\`\``);
  const entries = [question, entry("I can keep working on the layout.", "2026-12-15T14:30:00Z")];
  const offer = decisionFromEntries(agentId, entries);
  assert.equal(offer.kind, "answer");
  assert.equal(offer.summary, ask);
  assert.equal(offer.sourceRef, sourceRef);
  assert.equal(offer.id, cardId("decision", agentId, "-", `${ask} ${sourceRef}`));
  const repeated = { ...question, timestamp: "2026-12-15T14:15:00Z" };
  assert.notEqual(decisionFromEntries(agentId, [question, repeated]).id, offer.id);
  assert.equal(decisionFromEntries(agentId, entries, id => id === offer.id), null);
  assert.equal(parseDecision(`summary: ${ask}`), null);
});

test("a legacy logged question can jump to its tool call in the originating chat", () => {
  const prior = entry(ask, "2026-12-15T13:00:00Z");
  const logged = {
    timestamp,
    seqStart: 2,
    item: { type: "tool_call", detail: { input: { command: `vs log needs-you "${ask}" --kind answer` } } },
  };
  assert.equal(findContextEntry([prior, logged], agentId, { question: ask, askedAt: Date.parse(timestamp) }), logged);
});

test("an explicit transfer reply clears an answer pin in its chat only", () => {
  const question = entry(`\`\`\`vs:decision\nkind: answer\nsummary: ${ask}\n\`\`\``);
  const plain = { item: { type: "user_message", text: "Keep 14 days." } };
  const reply = { item: { type: "user_message", text: encodeChatTransfer("Keep 14 days.", sourceRef) } };
  assert.ok(decisionFromEntries(agentId, [question, plain]));
  assert.equal(decisionFromEntries(agentId, [question, reply]), null);
  assert.ok(decisionFromEntries(agentId, [question, { ...reply, sourceAgentId: "rn-other" }]));
  assert.equal(decisionFromEntries(agentId, [question, reply, entry("Done.")]), null);
  assert.ok(decisionFromEntries(agentId, [reply, question]));
});
