import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { negatedApplyIds, negatedProseApplyIds, decisionApplyProposal, applyProposalIn, parsePromiseFence, proposalIdsIn } from "../src/proposalChatLogic.ts";

test("vs:promise body needs a well-formed proposal id; lane is optional and validated", () => {
  assert.deepEqual(parsePromiseFence("proposal: prop-83bab5ab"), { proposalId: "prop-83bab5ab" });
  assert.deepEqual(parsePromiseFence("proposal: prop-83bab5ab\nlane: studio-scheduler"), { proposalId: "prop-83bab5ab", laneId: "studio-scheduler" });
  assert.deepEqual(parsePromiseFence("proposal: `prop-83bab5ab`\nlane: ../etc"), { proposalId: "prop-83bab5ab" });
  assert.equal(parsePromiseFence("proposal: prop-83BAB5AB"), null);
  assert.equal(parsePromiseFence("proposal: prop-83bab5a"), null);
  assert.equal(parsePromiseFence("lane: x"), null);
});

test("ids in prose are unique, ordered and skip already-fenced ids", () => {
  const text = "Approve prop-83bab5ab and prop-0bd2f3ac; prop-83bab5ab again. prop-83bab5abc is not an id.";
  assert.deepEqual(proposalIdsIn(text), ["prop-0bd2f3ac", "prop-83bab5ab"].sort((a, b) => text.indexOf(a) - text.indexOf(b)));
  assert.deepEqual(proposalIdsIn(text, new Set(["prop-83bab5ab"])), ["prop-0bd2f3ac"]);
});

test("a decision option offers Apply only when it says Apply and names a prop id (idea-2697)", () => {
  assert.equal(applyProposalIn("Apply prop-83bab5ab now"), "prop-83bab5ab");
  assert.equal(applyProposalIn("Hold prop-83bab5ab"), null);
  assert.equal(applyProposalIn("Apply the change"), null);
  assert.equal(decisionApplyProposal({ action: "Merge A1", alternatives: ["Apply prop-0bd2f3ac"] }), "prop-0bd2f3ac");
  assert.equal(decisionApplyProposal({ action: "Merge A1", alternatives: [] }), null);
});

test("only a negation directly governing apply cancels it (L1)", () => {
  assert.equal(applyProposalIn("Apply prop-83bab5ab and stop the old lane"), "prop-83bab5ab");
  assert.equal(applyProposalIn("Apply prop-83bab5ab, no more waiting"), "prop-83bab5ab");
  assert.equal(applyProposalIn("Skip the review, apply prop-83bab5ab"), "prop-83bab5ab");
  assert.equal(applyProposalIn("Please do not really apply prop-83bab5ab"), null);
});

test("negated options never offer Apply (m3)", () => {
  assert.equal(applyProposalIn("Don't apply prop-83bab5ab yet"), null);
  assert.equal(applyProposalIn("Do not apply prop-83bab5ab"), null);
  assert.equal(applyProposalIn("Never apply prop-83bab5ab"), null);
  assert.equal(decisionApplyProposal({ action: "Don't apply prop-83bab5ab yet", alternatives: [] }), null);
  assert.equal(applyProposalIn("Apply prop-83bab5ab"), "prop-83bab5ab");
});

test("negated Apply options report their ids so no chip is built (UX R6 M2)", () => {
  assert.deepEqual(negatedApplyIds({ action: "Hold the merge", alternatives: ["Apply prop-83bab5ab", "Don't apply prop-0bd2f3ac yet"] }), ["prop-0bd2f3ac"]);
  assert.deepEqual(negatedApplyIds({ action: "Merge A1", alternatives: [] }), []);
});

test("curly and modifier apostrophes negate like a straight one (rework 3 M1)", () => {
  for (const q of ["\u2019", "\u2018", "\u02BC", "'"]) {
    assert.equal(applyProposalIn(`Don${q}t apply prop-83bab5ab yet`), null, `Don${q}t`);
    assert.equal(applyProposalIn(`Won${q}t apply prop-83bab5ab`), null, `Won${q}t`);
  }
  assert.deepEqual(negatedApplyIds({ action: "Hold", alternatives: ["Don\u2019t apply prop-83bab5ab yet"] }), ["prop-83bab5ab"]);
  assert.equal(decisionApplyProposal({ action: "Hold", alternatives: ["Don\u2019t apply prop-83bab5ab yet"] }), null);
  assert.equal(applyProposalIn("Apply prop-83bab5ab, it\u2019s ready"), "prop-83bab5ab");
});

test("a joining word ends the negation scope; a direct negation still cancels (rework 4 m3)", () => {
  for (const option of [
    "Skip review and apply prop-83bab5ab",
    "Don't wait and apply prop-83bab5ab",
    "Don\u2019t wait and apply prop-83bab5ab",
    "Skip the review then apply prop-83bab5ab",
    "No more waiting, apply prop-83bab5ab",
    "Do not wait but apply prop-83bab5ab now",
  ]) assert.equal(applyProposalIn(option), "prop-83bab5ab", option);
  for (const option of [
    "Don't apply prop-83bab5ab",
    "Don\u2019t apply prop-83bab5ab",
    "Don't just apply prop-83bab5ab",
    "Do not really apply prop-83bab5ab",
    "Skip applying prop-83bab5ab",
    "Wait and don't apply prop-83bab5ab",
    "Skip review and do not apply prop-83bab5ab",
    "Merge A1 and never apply prop-83bab5ab",
    "Don't merge or apply prop-83bab5ab",
  ]) assert.equal(applyProposalIn(option), null, option);
  // An un-negated Apply option gets its card; it is not reported as negated, so it keeps no-chip handling out of it.
  assert.deepEqual(negatedApplyIds({ action: "Hold", alternatives: ["Skip review and apply prop-83bab5ab"] }), []);
  assert.equal(decisionApplyProposal({ action: "Hold", alternatives: ["Skip review and apply prop-83bab5ab"] }), "prop-83bab5ab");
});

const focusSrc = readFileSync(new URL("../src/ChatProposalApplyCard.tsx", import.meta.url), "utf8");
const decisionCardSrc = readFileSync(new URL("../src/DecisionCard.tsx", import.meta.url), "utf8");

test("DecisionCard calls no hook after an early return (rework 3 C1, React #300)", () => {
  const start = decisionCardSrc.indexOf("export function DecisionCard(");
  assert.ok(start >= 0);
  const body = decisionCardSrc.slice(start, decisionCardSrc.indexOf("\n}\n", start));
  // The first `return` anywhere in the component, so a return inside a helper declared too early also fails this.
  const firstReturn = body.search(/\breturn\b/);
  assert.ok(firstReturn > 0, "component has a return");
  const hooks = [...body.matchAll(/\buse[A-Z]\w*\s*(?:<[^>()]*>)?\(/g)];
  assert.ok(hooks.length >= 8, `found the hook calls (${hooks.length})`);
  const late = hooks.filter(m => m.index > firstReturn).map(m => `${m[0]} at line ${decisionCardSrc.slice(0, start + m.index).split("\n").length}`);
  assert.deepEqual(late, [], "hooks below a return");
});

test("an Apply option reveals only the slot of the proposal it names (rework 3 m1)", () => {
  const cardLookup = focusSrc.split("\n").find(line => line.includes("const cardSelector"));
  assert.match(cardLookup, /\[data-proposal-id="\$\{id\}"\]/);
  assert.match(focusSrc, /chipSelector = .*tl-proposal-chip-\$\{id\}/);
  assert.match(decisionCardSrc, /data-testid="decision-apply-slot" data-proposal-id=\{applyId\}/);
  // No match is never silent: the card says so.
  assert.match(decisionCardSrc, /setMissing\(stop \? "" : id\)/);
  assert.match(decisionCardSrc, /\{missing && <div[^>]*role="status"[^>]*data-testid="decision-apply-missing"/);
  // The fixture shape: the card holds the first Apply id; the other option names a different one.
  const d = { action: "Keep waiting", alternatives: ["Apply prop-a3000007", "Apply prop-a3000008 instead"] };
  assert.equal(decisionApplyProposal(d), "prop-a3000007");
  assert.equal(applyProposalIn(d.alternatives[1]), "prop-a3000008");
});

test("A3 locates its fence while the shared Apply card loads", () => {
  const timeline = readFileSync(new URL("../src/Timeline.tsx", import.meta.url), "utf8");
  assert.match(timeline, /data-testid="tl-promise-block" data-proposal-id=\{proposal.proposalId\}/);
  const lookup = focusSrc.split("\n").find(line => line.includes("querySelector") && line.includes("data-reopen-apply"));
  assert.match(lookup, /\[data-proposal-id="\$\{id\}"\]/);
  assert.match(focusSrc, /control\.scrollIntoView\?\.\(\{ block: "center" \}\)/);
  assert.match(focusSrc, /new MutationObserver\(\(\) => \{ if \(focus\(\)\) stop\(\); \}\)/);
  assert.match(decisionCardSrc, /useEffect\(\(\) => \(\) => pendingFocus\.current\?\.\(\), \[\]\)/);
});

test("negated prose suppresses only the proposals governed by the negated Apply", () => {
  const first = "prop-83bab5ab";
  const second = "prop-a3000002";
  for (const text of [
    `Don't apply \`${first}\`. Please review ${second}.`,
    `Don’t apply ${first}, but please apply ${second}.`,
    `Never apply ${first} and ${second}.`,
  ]) {
    assert.deepEqual(negatedProseApplyIds(text), text.startsWith("Never") ? [first, second] : [first]);
  }
  assert.deepEqual(negatedProseApplyIds(`Skip review and apply ${first}.`), []);
});
