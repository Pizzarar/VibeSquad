// E2: parser + dismiss-id behaviour of the Overlord decision card (src/decisionLogic.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  alternativeText, approvalText, chatDecisionStates, decisionCardId, decisionFromEntries, decisionFromText, parseDecision, parseRiffLane,
} from "../src/decisionLogic.ts";
import { matchesChatDecision, withoutChatDecisionMirrors } from "../src/attentionItems.ts";
import { encodeChatTransfer, messageSourceRef } from "../src/contextChipLogic.ts";
import { SOFT_FLAG_REASON, ownerNeedsYouOf } from "../server/token-flag-text.mjs";
import { LEGACY_NEEDS_LABEL } from "../server/user-settings.mjs";

const FENCE = (body) => "Blocked.\n\n```vs:decision\n" + body + "\n```\n";
const GOOD = "summary: Merge blocked, 2 tests fail.\ndo: Rebase and rerun the suite\nalt: Merge anyway\nalt: Hold the merge\nvs:riff @and";

test("well-formed fence parses every field", () => {
  const d = parseDecision(GOOD);
  assert.deepEqual(d, { summary: "Merge blocked, 2 tests fail.", action: "Rebase and rerun the suite", alternatives: ["Merge anyway", "Hold the merge"], riffLane: "and" });
});

test("parseDecision accepts optional decides: line, clips it, and folds it into the dismiss id", () => {
  const withDecides = parseDecision("summary: Default landing page?\ndecides:   Whether Normal mode opens on Decisions or Overview  \ndecides: ignored second\ndo: Make Decisions default\nalt: Sidebar only");
  assert.deepEqual(withDecides, {
    summary: "Default landing page?",
    decides: "Whether Normal mode opens on Decisions or Overview",
    action: "Make Decisions default",
    alternatives: ["Sidebar only"],
    riffLane: null,
  });
  const withoutDecides = parseDecision("summary: Default landing page?\ndo: Make Decisions default\nalt: Sidebar only");
  assert.equal("decides" in withoutDecides, false);
  assert.notEqual(decisionCardId("a", withDecides), decisionCardId("a", withoutDecides));
  const clipped = parseDecision(`summary: s\ndecides: ${"x".repeat(300)}\ndo: d`);
  assert.equal(clipped.decides.length, 240);
  assert.match(readFileSync("src/DecisionCard.tsx", "utf8"), /decision-decides/);
});

test("missing summary or do rejects the card", () => {
  assert.equal(parseDecision("do: x\nalt: y"), null);
  assert.equal(parseDecision("summary: x\nalt: y"), null);
  assert.equal(parseDecision("summary:   \ndo: x"), null);
  assert.equal(parseDecision(""), null);
  assert.equal(parseDecision(undefined), null);
});

test("malformed lines are skipped, first summary/do wins, whitespace collapses", () => {
  const d = parseDecision("garbage line\nsummary:  a   b \nsummary: later\ndo: first\ndo: second\nnonsense: z\n- bullet");
  assert.equal(d.summary, "a b");
  assert.equal(d.action, "first");
  assert.deepEqual(d.alternatives, []);
  assert.equal(d.riffLane, null);
});

test("alternatives: several, capped, duplicates of the action dropped, CRLF ok", () => {
  const body = ["summary: s", "do: Fix it", ...Array.from({ length: 9 }, (_, i) => `alt: option ${i}`), "alt: fix it"].join("\r\n");
  const d = parseDecision(body);
  assert.equal(d.alternatives.length, 6);
  assert.ok(!d.alternatives.includes("fix it"));
});

test("riff lane must be a lane slug", () => {
  for (const ok of ["@and", "and", "`@ade`", "@bug-chaser", "@art_2"]) assert.ok(parseRiffLane(ok), ok);
  for (const bad of ["@", "../etc", "@a/b", "@a b", "@<script>", "@-x", "@" + "a".repeat(33), "http://x", ""]) assert.equal(parseRiffLane(bad), null, bad);
  const d = parseDecision("summary: s\ndo: d\nvs:riff @../evil");
  assert.ok(d, "a bad lane drops the riff button, not the card");
  assert.equal(d.riffLane, null);
  assert.equal(parseDecision("summary: s\ndo: d\nriff: @and").riffLane, "and");
});

test("decisionFromText finds the last real fence and ignores nested examples", () => {
  const o = decisionFromText("a", FENCE(GOOD));
  assert.equal(o.action, "Rebase and rerun the suite");
  assert.match(o.id, /^decision:\*:and:/);
  const nested = "Example:\n````md\n```vs:decision\nsummary: s\ndo: d\n```\n````\n";
  assert.equal(decisionFromText("a", nested), null);
  const two = FENCE("summary: one\ndo: a") + FENCE("summary: two\ndo: b");
  assert.equal(decisionFromText("a", two).summary, "two");
  assert.equal(decisionFromText("a", "```vs:decision\nsummary: cut\ndo: off").summary, "cut");
  assert.equal(decisionFromText("a", "no fence here"), null);
});

test("dismiss id: agent-independent, content-stable, changes with content", () => {
  const d = parseDecision(GOOD);
  assert.equal(decisionCardId("agent-1", d), decisionCardId("agent-2", d));
  assert.equal(decisionCardId("a", d), decisionFromText("b", FENCE(GOOD)).id, "inline (parsed body) and pinned (parsed message) share one id");
  assert.notEqual(decisionCardId("a", d), decisionCardId("a", { ...d, action: "Something else" }));
  assert.notEqual(decisionCardId("a", d), decisionCardId("a", { ...d, riffLane: null }));
});

test("decisionFromEntries uses only the newest assistant message", () => {
  const msg = (text) => ({ item: { type: "assistant_message", text } });
  assert.ok(decisionFromEntries("a", [msg(FENCE(GOOD)), { item: { type: "user_message", text: "ok" } }]));
  assert.equal(decisionFromEntries("a", [msg(FENCE(GOOD)), msg("Done, thanks.")]), null);
  assert.equal(decisionFromEntries("a", []), null);
});

test("reply texts are plain sentences carrying the chosen action", () => {
  assert.match(approvalText({ action: "Rebase" }), /^Approved: Rebase/);
  assert.match(alternativeText("Hold"), /Hold$/);
});

test("needs-you is active on the current or legacy label, not once cleared, never a token flag (DecisionCard's ownerNeedsYouOf)", () => {
  assert.ok(ownerNeedsYouOf({ "needs-you": "x" }));
  assert.ok(ownerNeedsYouOf({ [LEGACY_NEEDS_LABEL]: "x" }));
  assert.equal(ownerNeedsYouOf({ "needs-you": "cleared", [LEGACY_NEEDS_LABEL]: "cleared" }), null);
  assert.equal(ownerNeedsYouOf(undefined), null);
  assert.equal(ownerNeedsYouOf({ "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON }), null);
  assert.match(readFileSync(new URL("../src/BoringDecisionDesk.tsx", import.meta.url), "utf8"), /ownerNeedsYouOf\(agent\)[\s\S]{0,120}needsYouMatchesChatOffer\(ny, offer\)[\s\S]{0,80}clearNeedsYou/);
});

test("double-tap: the second synchronous acquire is refused until released", async () => {
  const { createSendLock, tryAcquire } = await import("../src/sendGuard.ts");
  const lock = createSendLock();
  assert.equal(tryAcquire(lock), true);
  assert.equal(tryAcquire(lock), false);
  lock.held = false;
  assert.equal(tryAcquire(lock), true);
});

test("wiring: pinned in the Overlord chat, inline in Timeline, bug pill in the cockpit slot, duties teach the fence", () => {
  assert.match(readFileSync("src/PhoneCockpit.tsx", "utf8"), /chatOnly phoneChat pinDecisions/);
  assert.match(readFileSync("src/Timeline.tsx", "utf8"), /vs:decision/);
  assert.match(readFileSync("src/App.tsx", "utf8"), /bugSlot=\{view \? <PhoneBugPill view=\{view\} \/> : undefined\}/);
  assert.match(readFileSync("server/hooks/agent-duties.ts", "utf8"), /```vs:decision/);
});

test("chat decisions include every valid fence newest first and preserve answered history", () => {
  const assistant = text => ({ item: { type: "assistant_message", text } });
  const user = (text, extra = {}) => ({ item: { type: "user_message", text, ...extra } });
  const thirdTs = "2026-12-20T14:30:00.000Z";
  const thirdRef = messageSourceRef("rn-overlord", { timestamp: thirdTs });
  const history = [
    assistant(FENCE("summary: First\ndo: Do first\nalt: Hold first") +
      FENCE("summary: Second\ndo: Do second") + FENCE("summary: Invalid")),
    assistant("Still waiting for direction."),
    { timestamp: thirdTs, item: { type: "assistant_message", text: FENCE("summary: Third\nkind: answer") } },
    user("Automated reply", { serverPing: true }),
    user("Lane update", { senderId: "rn-feature" }),
  ];
  const states = (...extra) => chatDecisionStates("rn-overlord", [...history, ...extra])
    .map(({ summary, answered }) => [summary, answered]);
  assert.deepEqual(states(), [["Third", false], ["Second", false], ["First", false]]);
  assert.deepEqual(states(user(alternativeText("Hold first")), user("My answer")),
    [["Third", false], ["Second", false], ["First", true]]);
  assert.deepEqual(states(user(alternativeText("Hold first")), user(encodeChatTransfer("My answer", thirdRef))),
    [["Third", true], ["Second", false], ["First", true]]);
  assert.deepEqual(states(user(approvalText({ action: "Do second" }))),
    [["Third", false], ["Second", true], ["First", false]]);
  assert.deepEqual(states({ ...user("Answer in another conversation"), sourceAgentId: "rn-predecessor" }), states());
  assert.deepEqual(chatDecisionStates("rn-overlord", [], () => true), []);
  assert.ok(chatDecisionStates("rn-overlord", history, id => id === chatDecisionStates("rn-overlord", history)[0].id)[0].answered);
});

test("identical explicit replies resolve the newest unanswered offer each time", () => {
  const agentId = "rn-overlord";
  const timestamp = "2026-12-20T14:31:00.000Z";
  for (const [body, reply] of [
    ["do: Continue\nalt: Hold", approvalText({ action: "Continue" })],
    ["do: Continue\nalt: Hold", alternativeText("Hold")],
    ["kind: answer", encodeChatTransfer("My answer", messageSourceRef(agentId, { timestamp }))],
  ]) {
    const offer = { timestamp, item: { type: "assistant_message", text: FENCE(`summary: Older\n${body}`) + FENCE(`summary: Newer\n${body}`) } };
    const answer = { item: { type: "user_message", text: reply } };
    const states = (...entries) => chatDecisionStates(agentId, [offer, ...entries]).map(({ summary, answered }) => [summary, answered]);
    assert.deepEqual(states(answer), [["Newer", true], ["Older", false]]);
    assert.deepEqual(states(answer, answer), [["Newer", true], ["Older", true]], reply);
  }
});

test("explicit replies in the current chat resolve predecessor offers", () => {
  const agentId = "rn-overlord";
  const sourceAgentId = "rn-predecessor";
  const timestamp = "2026-12-20T14:31:00.000Z";
  for (const [body, reply] of [
    ["do: Continue", approvalText({ action: "Continue" })],
    ["kind: answer", encodeChatTransfer("My answer", messageSourceRef(agentId, { timestamp, sourceAgentId }))],
  ]) {
    const offer = { timestamp, sourceAgentId, item: { type: "assistant_message", text: FENCE(`summary: Carried over\n${body}`) } };
    const answeredBy = (text, replyAgentId = agentId) => chatDecisionStates(agentId, [
      offer, { sourceAgentId: replyAgentId, item: { type: "user_message", text } },
    ])[0].answered;
    assert.equal(answeredBy("My answer"), false);
    assert.equal(answeredBy(reply, "rn-unrelated"), false);
    assert.equal(answeredBy(reply), true, reply);
  }
});

test("a plain reply answers nothing by itself, but keeps a dismissed offer closed (idea-3535)", () => {
  const agentId = "rn-overlord";
  const entries = [
    { timestamp: "2026-12-20T14:31:00.000Z", item: { type: "assistant_message", text: FENCE("summary: Name it?\nkind: answer") } },
    { item: { type: "user_message", text: "Call it Oak" } },
  ];
  const [open] = chatDecisionStates(agentId, entries);
  assert.equal(open.answered, false);
  assert.equal(decisionFromEntries(agentId, entries)?.id, open.id);
  const dismissed = (id, sourceRef) => id === open.id && sourceRef === open.sourceRef;
  assert.equal(chatDecisionStates(agentId, entries, dismissed)[0].answered, true);
  assert.equal(decisionFromEntries(agentId, entries, dismissed), null);
});

test("a reply in another chat does not answer this chat's offer, even with its sourceRef (idea-3535)", () => {
  const agentId = "rn-overlord";
  const timestamp = "2026-12-20T14:31:00.000Z";
  const offer = { timestamp, item: { type: "assistant_message", text: FENCE("summary: Name it?\nkind: answer") } };
  const item = { type: "user_message", text: encodeChatTransfer("Call it Oak", messageSourceRef(agentId, { timestamp })) };
  const elsewhere = [offer, { sourceAgentId: "rn-other", item }];
  assert.equal(chatDecisionStates(agentId, elsewhere)[0].answered, false);
  assert.ok(decisionFromEntries(agentId, elsewhere));
  assert.equal(chatDecisionStates(agentId, [offer, { item }])[0].answered, true);
  assert.equal(decisionFromEntries(agentId, [offer, { item }]), null);
});

test("Needs-you correlates chat offers with Decision Desk IDs and message refs", () => {
  const offer = { id: "decision:*:-:abc", sourceRef: "message:rn-overlord/2026-12-20T14:31:00.000Z" };
  assert.ok(matchesChatDecision({ id: offer.id }, offer));
  assert.ok(matchesChatDecision({ id: "ny-log", decisionId: offer.id }, offer));
  assert.ok(matchesChatDecision({ id: "ny-log", sourceIds: [offer.id] }, offer));
  assert.ok(matchesChatDecision({ id: "ny-log", sourceRef: offer.sourceRef }, offer));
  assert.ok(!matchesChatDecision({ id: "ny-unrelated" }, offer));
  assert.ok(!matchesChatDecision({ id: "ny-unrelated" }, { id: offer.id }));
});


test("Direction queue keeps unrelated log decisions and suppresses a chat mirror after the answer", () => {
  const entries = [{ item: { type: "assistant_message", text: FENCE(GOOD) }, timestamp: "2026-12-20T14:31:00Z" }];
  const [offer] = chatDecisionStates("overlord", entries);
  const mirror = { id: "ny-mirror", squad: "desk", sourceRef: offer.sourceRef };
  const other = { ...mirror, id: "ny-other", squad: "other" };
  const independent = { id: "ny-independent", squad: "desk" };
  const log = [mirror, other, independent];

  assert.deepEqual(withoutChatDecisionMirrors(log, "Desk", [offer]), [other, independent]);
  assert.deepEqual(withoutChatDecisionMirrors(log, "desk", chatDecisionStates("overlord", entries, () => true)), [other, independent]);
  assert.deepEqual(withoutChatDecisionMirrors(log, "desk", []), log);
});

test("typed reply carrying sourceRef marks only the older of two open asks answered", () => {
  const agentId = "rn-overlord";
  const olderTs = "2026-12-20T14:30:00.000Z";
  const newerTs = "2026-12-20T14:35:00.000Z";
  const olderRef = messageSourceRef(agentId, { timestamp: olderTs });
  const entries = [
    { timestamp: olderTs, item: { type: "assistant_message", text: FENCE("summary: Older ask\ndo: Ship A\nalt: Ship B") } },
    { timestamp: newerTs, item: { type: "assistant_message", text: FENCE("summary: Newer ask\ndo: Ship C\nalt: Ship D") } },
  ];
  const encoded = encodeChatTransfer("Go with option B after tests", olderRef, "Overlord");
  assert.match(encoded, /\[vs:transfer /);
  const states = chatDecisionStates(agentId, [
    ...entries,
    { item: { type: "user_message", text: encoded } },
  ], () => false);
  assert.deepEqual(
    states.map(({ summary, answered }) => [summary, answered]),
    [["Newer ask", false], ["Older ask", true]],
  );
  // OneDecideChatAskCard encodes typed replies with offer.sourceRef and leaves choice sends unwrapped.
  const deskSrc = readFileSync("src/BoringDecisionDesk.tsx", "utf8");
  assert.match(deskSrc, /encodeChatTransfer\(reply\.trim\(\), offer\.sourceRef, agentTitle\)/);
  assert.match(deskSrc, /void send\(approvalText\(offer\)\)/);
  assert.match(deskSrc, /void send\(alternativeText\(alt\)\)/);
});

test("Answer-in-context reply carries sourceRef and chatDecisionStates marks it answered with isDismissed false", () => {
  const agentId = "rn-overlord";
  const ts = "2026-12-20T14:40:00.000Z";
  const ref = messageSourceRef(agentId, { timestamp: ts });
  const entries = [
    { timestamp: ts, item: { type: "assistant_message", text: FENCE("summary: Name the release?\nkind: answer") } },
  ];
  const replyText = encodeChatTransfer("Call it v2.4", ref, "Overlord");
  assert.ok(replyText.includes(ref), "encoded reply carries sourceRef");
  const states = chatDecisionStates(agentId, [
    ...entries,
    { item: { type: "user_message", text: replyText } },
  ], () => false);
  assert.equal(states.length, 1);
  assert.equal(states[0].answered, true);
  // DecisionCard jumps to One Decide instead of answering in context; OneDecideChatAskCard encodes typed replies with offer.sourceRef.
  const cardSrc = readFileSync("src/DecisionCard.tsx", "utf8");
  assert.match(cardSrc, /openDecideAt\(canonicalId\b/);
  assert.doesNotMatch(cardSrc, /openContextAnswer|decision-do|decision-more/);
});
