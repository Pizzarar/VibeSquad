import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { negatedApplyIds, negatedProseApplyIds, decisionApplyProposal, applyProposalIn, parsePromiseFence, proposalIdsIn } from "../src/proposalChatLogic.ts";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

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

test("the docked pin reopens a Not-now Apply slot after its host unmounts and returns (idea-3257)", { timeout: 45_000 + BROWSER_SLOT_WAIT_MS }, async t => {
  const entry = fileURLToPath(new URL("./decision-reopen-harness.jsx", import.meta.url));
  const stubs = {
    "./paseo": 'export const getPaseoState = () => ({ agents: new Map() }); export const sendMessage = async () => { globalThis.sent++; }; export const clearNeedsYou = async () => {};',
    "./pinActions": 'export const dismissDecision = () => {}; export const dismissedVersion = () => 0; export const isDecisionDismissed = () => false; export const subscribeDismissed = () => () => {};',
    "./ContextChip": "export const AgentContextChip = () => null;",
    "./ui": "export const cleanTitle = s => s;",
    "./decideLink": "export const openDecideAt = id => { globalThis.jumpedTo = id; };",
    "./chatContext": "export const openContextAnswer = () => {};",
    "./phoneCockpitLogic": "export const openBuddy = () => {};",
    "./PinIdeas": 'export const findPinForAgent = () => ({ squad: { id: "fixture" } });',
    "./shellV2CockpitNeeds": "export const openRailNeed = () => {};",
    "./userName": 'export const getDeviceRole = () => "owner"; export const useDeviceRole = getDeviceRole; export const getLocalReadOnly = () => false; export const useLocalReadOnly = getLocalReadOnly;',
    "./ProposalApplyCard": `import { createElement as h } from "react";
      export const ProposalApplyCard = ({ proposalId, onDismiss }) => h("div", { "data-testid": "proposal-apply-card", "data-proposal-id": proposalId },
        h("button", { "data-testid": "proposal-apply-btn" }, "Apply"), h("button", { "data-testid": "not-now", onClick: onDismiss }, "Not now"));`,
  };
  const bundle = await rolldown({
    input: entry,
    platform: "browser",
    transform: { define: { "process.env.NODE_ENV": '"development"' } },
    plugins: [{
      name: "decision-reopen-fixture",
      resolveId(source) {
        if (source === entry) return entry;
        if (Object.hasOwn(stubs, source)) return `\0stub:${source}`;
      },
      load(id) {
        if (id.startsWith("\0stub:")) return stubs[id.slice(6)];
        if (id !== entry) return;
        return `
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { ChatDecisionContext, DecisionCard } from "../src/DecisionCard.tsx";
          import { focusApplyControl } from "../src/ChatProposalApplyCard.tsx";
          const root = createRoot(document.body.appendChild(document.createElement("div")));
          const offer = { id: "d1", summary: "Apply it?", action: "Apply prop-a3000001", alternatives: [] };
          const context = { hasHeader: true, sticky: true, decisionStates: new Map([["d1", false]]) };
          globalThis.sent = 0;
          globalThis.jumpedTo = null;
          globalThis.reopenApply = id => focusApplyControl(id, document);
          globalThis.renderChat = props => flushSync(() => root.render(<ChatDecisionContext.Provider value={context}>
            <DecisionCard agentId="a1" offer={offer} variant="inline" {...props} />
            <DecisionCard agentId="a1" offer={offer} variant="pin" />
          </ChatDecisionContext.Provider>));
        `;
      },
    }],
  });
  try {
    const { output } = await bundle.generate({ format: "iife" });
    const { chromium } = resolvePlaywright({ npx: false });
    await withBrowserSession({ chromium, exe: findBrowser(), signal: t.signal, workTimeoutMs: 45_000, ensure: null, serve: null }, async ({ openPage }) => {
      const { page } = await openPage({ routes: null });
      await page.addScriptTag({ content: output[0].code });
      const render = props => page.evaluate(props => globalThis.renderChat(props), props);
      const host = page.locator("[data-reopen-apply]");
      const card = page.getByTestId("proposal-apply-card");
      await render({});
      for (const [name, gone] of [["no unmount", null], ["applyId falsy then back", { applyCard: false }], ["answered then back", { answered: true }]]) {
        await page.getByTestId("not-now").click();
        assert.equal(await card.count(), 0, `${name}: Not now hides the card`);
        if (gone) {
          await render(gone);
          assert.equal(await host.count(), 0, `${name}: the reopen host unmounted`);
          await render({});
        }
        assert.equal(await host.count(), 1, `${name}: still dismissed`);
        assert.equal(await page.getByTestId("decision-do").count(), 0, `${name}: no decision-do outside Decide`);
        await page.evaluate(() => globalThis.reopenApply("prop-a3000001"));
        await card.waitFor({ timeout: 3_000 }).catch(() => assert.fail(`${name}: vs:reopen-apply did not reopen the card`));
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "proposal-apply-btn", `${name}: Apply has focus`);
      }
      await page.getByTestId("decision-jump-d1").click();
      assert.equal(await page.evaluate(() => globalThis.jumpedTo), "d1", "pin jump button opens Decide at d1");
      assert.equal(await page.evaluate(() => globalThis.sent), 0, "reopening and jumping send no reply");
    });
  } finally {
    await bundle.close();
  }
});

test("sticky phone inline proposal keeps its reopen target for View after Not now (idea-3808 M1)", { timeout: 45_000 + BROWSER_SLOT_WAIT_MS }, async t => {
  const entry = fileURLToPath(new URL("./decision-phone-reopen-harness.jsx", import.meta.url));
  const stubs = {
    "./paseo": 'export const getPaseoState = () => ({ agents: new Map() }); export const sendMessage = async () => {}; export const clearNeedsYou = async () => {};',
    "./pinActions": 'export const dismissDecision = () => {}; export const dismissedVersion = () => 0; export const isDecisionDismissed = () => false; export const subscribeDismissed = () => () => {};',
    "./ContextChip": "export const AgentContextChip = () => null;",
    "./ui": "export const cleanTitle = s => s;",
    "./decideLink": "export const openDecideAt = () => {};",
    "./chatContext": "export const openContextAnswer = () => {};",
    "./phoneCockpitLogic": "export const openBuddy = () => {};",
    "./PinIdeas": 'export const findPinForAgent = () => ({ squad: { id: "fixture" } });',
    "./shellV2CockpitNeeds": "export const openRailNeed = () => {};",
    "./userName": 'export const getDeviceRole = () => "owner"; export const useDeviceRole = getDeviceRole; export const getLocalReadOnly = () => false; export const useLocalReadOnly = getLocalReadOnly;',
    "./ProposalApplyCard": `import { createElement as h } from "react";
      export const ProposalApplyCard = ({ proposalId, onDismiss }) => h("div", { "data-testid": "proposal-apply-card", "data-proposal-id": proposalId },
        h("button", { "data-testid": "proposal-apply-btn" }, "Apply"), h("button", { "data-testid": "not-now", onClick: onDismiss }, "Not now"));`,
  };
  const bundle = await rolldown({
    input: entry,
    platform: "browser",
    transform: { define: { "process.env.NODE_ENV": '"development"' } },
    plugins: [{
      name: "decision-phone-reopen-fixture",
      resolveId(source) {
        if (source === entry) return entry;
        if (Object.hasOwn(stubs, source)) return `\0stub:${source}`;
      },
      load(id) {
        if (id.startsWith("\0stub:")) return stubs[id.slice(6)];
        if (id !== entry) return;
        return `
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { ChatDecisionContext, DecisionCard } from "../src/DecisionCard.tsx";
          import { focusApplyControl } from "../src/ChatProposalApplyCard.tsx";
          const root = createRoot(document.body.appendChild(document.createElement("div")));
          const offer = { id: "d1", summary: "Apply it?", action: "Apply prop-a3000001", alternatives: [] };
          const context = { hasHeader: true, sticky: true, decisionStates: new Map([["d1", false]]), stickyOfferKeys: new Set() };
          globalThis.reopenFromView = id => Boolean(focusApplyControl(id));
          flushSync(() => root.render(<ChatDecisionContext.Provider value={context}>
            <DecisionCard agentId="a1" offer={offer} variant="inline" />
          </ChatDecisionContext.Provider>));
        `;
      },
    }],
  });
  try {
    const { output } = await bundle.generate({ format: "iife" });
    const { chromium } = resolvePlaywright({ npx: false });
    await withBrowserSession({ chromium, exe: findBrowser(), signal: t.signal, workTimeoutMs: 45_000, ensure: null, serve: null }, async ({ openPage }) => {
      const { page } = await openPage({ routes: null });
      await page.addScriptTag({ content: output[0].code });
      const inline = page.getByTestId("decision-card-inline");
      const card = inline.getByTestId("proposal-apply-card");
      await card.waitFor();
      await inline.getByTestId("not-now").click();
      assert.equal(await card.count(), 0, "Not now hides the inline Apply card");
      assert.equal(await inline.locator('[data-reopen-apply][data-proposal-id="prop-a3000001"]').count(), 1, "inline card keeps reopen target");
      const found = await page.evaluate(() => globalThis.reopenFromView("prop-a3000001"));
      assert.equal(found, true, "Timeline View focusApplyControl finds the reopen target without chipScope");
      await card.waitFor({ timeout: 3_000 }).catch(() => assert.fail("View button did not reopen inline proposal card"));
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "proposal-apply-btn", "reopened Apply button receives focus");
    });
  } finally {
    await bundle.close();
  }
});
