// Focused regression tests for Decide send truthfulness & state (C–G).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { transformSync } from "rolldown/utils";

const ROOT = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "vs-desk-decide-sends-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");
const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);

globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  setInterval: () => 0,
  clearInterval() {},
  setTimeout: (fn) => setTimeout(fn, 0),
  clearTimeout,
};

writeFileSync(
  join(dir, "react-hooks.mjs"),
  `export * from ${JSON.stringify(reactUrl)};
export const useRef = (init) => ({ current: init });
export const useMemo = (fn) => fn();
export const useCallback = (fn) => fn;
export const useId = () => "test-id";
export const useSyncExternalStore = (_sub, get) => get();
export const useEffect = () => {};
export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];`,
);

stub("ContextChip.mjs", "export const ContextChip = () => null;");
stub("decideLink.mjs", `export const OPEN_DECIDE_EVENT = "vs:open-decide"; export const SHOW_DECIDE_EVENT = "vs:show-decide"; export const openDecideAt = () => {}; export const consumePendingDecideOpen = () => false; export const requestDecideHeadingFocus = () => {}; export const clearDecideTarget = () => {}; export const consumeDecideHeadingFocus = () => false; export const forgetRememberedChatAsk = () => {}; export const useRememberedChatAsks = () => new Map(); export const useDecideTarget = () => ({ askId: null, seq: 0, chatAsk: null, focusHeadingSeq: 0 });`);
stub("decideCounts.mjs", `export const computeDecideCounts = ({ decisions, decisionsKnown }) => ({ total: decisionsKnown ? decisions.length : null, byProject: new Map(), asleepCount: 0, asleepOldestTs: null, awakeDecisions: decisions, asleepDecisions: [], unloggedChatOffersByProject: new Map() });`);
stub("BoringInbox.mjs", `export const InboxChatDecisions = () => null; export const chatAskMembersForView = () => []; export const openNeedsYouRow = () => {}; export const needsYouReason = () => "";`);
stub("DecisionCard.mjs", `export const DecisionCard = () => null;`);
stub("pinActions.mjs", `export const dismissDecision = () => {}; export const dismissedVersion = () => 0; export const isDecisionDismissed = () => false; export const setAmbiguousChatAskBases = () => {}; export const subscribeDismissed = () => () => {};`);
stub("paseo.mjs", `export const clearNeedsYou = () => {}; export const forgetAskSend = () => {}; export const getAskSendIds = () => []; export const getAskSendState = () => null; export const getPaseoState = () => ({ agents: new Map() }); export const sendMessage = async () => ({}); export const sendAskMessage = async () => {}; export const retryAskSend = async () => {}; export const useAskSendState = () => null;`);
stub("userName.mjs", `export const getDeviceRole = () => "owner"; export const getLocalReadOnly = () => false;`);
stub("BoringProposalsWaiting.mjs", "export const BoringProposalsWaiting = () => null;");
stub("PhoneActionConfirmation.mjs", "export const PhoneActionConfirmation = () => null;");
stub("proposalCounts.mjs", "export const useProposalCounts = () => ({}); export const setProposalCounts = () => {}; export const useProposalStatus = () => 'ready'; export const setProposalStatus = () => {};");
stub("chatContext.mjs", "export const openContextAnswer = () => {};");
stub("contextChipLogic.mjs", "export const messageSource = () => null; export const messageSourceRef = () => undefined; export const decodeChatTransfer = () => null; export const encodeChatTransfer = () => '';");
stub("demoFlag.mjs", "export const DEMO = false;");
stub("demo.mjs", "export const demoLog = () => [];");
stub("attentionItems.mjs", `export const formatAge = () => "1m"; export const isCountedAttention = () => true; export const matchesChatDecision = () => false; export const withoutChatDecisionMirrors = (rows) => rows;`);
stub("shellV2RightStackLogic.mjs", "export const rightStackDecisions = () => [];");
stub("etTime.mjs", "export const etDateTime = () => ''; export const etClock = () => '';");
writeFileSync(join(dir, "teams.mjs"), `export const isHubLane = () => false; export const isTeamAsleep = (t, cfg) => Boolean((cfg.folders || []).find((f) => f.name === t.folder)?.asleep); export const refreshTeams = async () => true;`);
writeFileSync(join(dir, "boringLocation.mjs"), transformSync("boringLocation.ts", readFileSync(join(ROOT, "src", "boringLocation.ts"), "utf8"), { lang: "ts" }).code.replace("./teams.ts", "./teams.mjs"));
stub("pins.mjs", `export const isHubPin = () => false; export const pinsForSquad = () => ({ pinned: [], done: [] }); export const isLive = () => false; export const liveBuddyId = () => null; export const quickBugsChipState = () => ({ pin: null, leadRunning: false, needsYou: 0 });`);
stub("skyZonesLogic.mjs", "export const skyZonesFor = (v) => v.zones;");
stub("ui.mjs", `export const cleanTitle = (t) => String(t ?? "").trim();`);
writeFileSync(join(dir, "boringFolders.mjs"), transformSync("boringFolders.ts", readFileSync(join(ROOT, "src", "boringFolders.ts"), "utf8"), { lang: "ts" }).code.replace("./teams.ts", "./teams.mjs"));
writeFileSync(join(dir, "decisionFilter.mjs"), transformSync("decisionFilter.ts", readFileSync(join(ROOT, "src", "decisionFilter.ts"), "utf8"), { lang: "ts" }).code.replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));
writeFileSync(join(dir, "shellV2CockpitNeeds.mjs"), transformSync("shellV2CockpitNeeds.ts", readFileSync(join(ROOT, "src", "shellV2CockpitNeeds.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`).replace(/from "\.\/(\w+)\.ts"/g, (_m, n) => `from "./${n}.mjs"`));
writeFileSync(join(dir, "decisionLogic.mjs"), transformSync("decisionLogic.ts", readFileSync(join(ROOT, "src", "decisionLogic.ts"), "utf8"), { lang: "ts" }).code.replace("./contextChipLogic.ts", "./contextChipLogic.mjs"));
writeFileSync(join(dir, "CardPayloadLine.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + transformSync("CardPayloadLine.tsx", readFileSync(join(ROOT, "src", "CardPayloadLine.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));
writeFileSync(join(dir, "inboxCardType.mjs"), transformSync("inboxCardType.ts", readFileSync(join(ROOT, "src", "inboxCardType.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "decisionDrafts.mjs"), transformSync("decisionDrafts.ts", readFileSync(join(ROOT, "src", "decisionDrafts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, 'from "./react-hooks.mjs"'));
writeFileSync(join(dir, "closedMirrors.mjs"), transformSync("closedMirrors.ts", readFileSync(join(ROOT, "src", "closedMirrors.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, 'from "./react-hooks.mjs"'));

const ddSrc = readFileSync(join(ROOT, "src", "BoringDecisionDesk.tsx"), "utf8");
const ddCode = transformSync("BoringDecisionDesk.tsx", ddSrc, { lang: "tsx", jsx: { runtime: "classic" } })
  .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
  .replace(/from "react"/, `from "./react-hooks.mjs"`)
  .replace(/from "\.\.\/server\/token-flag-text\.mjs"/, `from ${JSON.stringify(pathToFileURL(join(ROOT, "server", "token-flag-text.mjs")).href)}`)
  .replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`)
  + `\nexport function __getStoreItemsForTest() { return storeState.items; }\n`;
writeFileSync(join(dir, "BoringDecisionDesk.mjs"), ddCode);

const M = await import(pathToFileURL(join(dir, "BoringDecisionDesk.mjs")).href);

function makeItem(id, ask = `Question ${id}`, extra = {}) {
  return {
    id,
    squad: "vibesquad",
    squadName: "VibeSquad",
    lane: "desk-redesign",
    askerId: "rn-lead",
    asker: { id: "rn-lead", title: "Lead", live: true },
    ask,
    decides: "",
    lean: "",
    alts: [],
    kind: "answer",
    ts: 1000,
    ...extra,
  };
}

test("C (idea-3559): HTTP 409 already answered closes the ask and returns already:true in dispatchAnswerBatch", async () => {
  const prevFetch = globalThis.fetch;
  try {
    M.resetDecisionStoreForTest();
    const item = makeItem("ny-409-single", "Ship release candidate?");
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [item] }) };
      }
      if (String(url) === "/__vibesquad/decisions/answer") {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: "already answered" }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    M.updateDecisionDrafts(() => ({ [item.id]: { choice: "reply", text: "yes ship" } }));
    assert.equal(M.__getStoreItemsForTest().length, 1);

    const res = await M.dispatchAnswerBatch([{ id: item.id, choice: "reply", text: "yes ship" }]);
    assert.equal(res.results.length, 1, "409 already answered must report a per-item already result, not empty results");
    assert.equal(res.results[0].id, item.id);
    assert.equal(res.results[0].already, true);
    assert.equal(M.__getStoreItemsForTest().length, 0, "409 already answered must close the ask from the store");
    assert.equal(M.getDecisionDrafts().drafts[item.id], undefined, "409 already answered must clear the draft");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("C (idea-3559): HTTP 409 being sent keeps the ask open and draft intact", async () => {
  const prevFetch = globalThis.fetch;
  try {
    M.resetDecisionStoreForTest();
    const item = makeItem("ny-409-inflight", "Still sending elsewhere?");
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [item] }) };
      }
      if (String(url) === "/__vibesquad/decisions/answer") {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: "an answer for this item is being sent" }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    M.updateDecisionDrafts(() => ({ [item.id]: { choice: "reply", text: "keep me" } }));

    const res = await M.dispatchAnswerBatch([{ id: item.id, choice: "reply", text: "keep me" }]);
    assert.equal(res.ok, false);
    assert.equal(res.results.length, 0);
    assert.equal(M.__getStoreItemsForTest().length, 1, "in-flight 409 must keep the ask open");
    assert.equal(M.getDecisionDrafts().drafts[item.id]?.text, "keep me", "in-flight 409 must keep the draft");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("C (idea-3559): multi-item HTTP 409 without per-item results does not close unanswered asks", async () => {
  const prevFetch = globalThis.fetch;
  try {
    M.resetDecisionStoreForTest();
    const a = makeItem("ny-409-a", "Ask A");
    const b = makeItem("ny-409-b", "Ask B");
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [a, b] }) };
      }
      if (String(url) === "/__vibesquad/decisions/answer") {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: "already answered" }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    M.updateDecisionDrafts(() => ({
      [a.id]: { choice: "reply", text: "ans a" },
      [b.id]: { choice: "reply", text: "ans b" },
    }));

    const res = await M.dispatchAnswerBatch([
      { id: a.id, choice: "reply", text: "ans a" },
      { id: b.id, choice: "reply", text: "ans b" },
    ]);
    assert.equal(res.ok, false);
    assert.equal(M.__getStoreItemsForTest().length, 2, "ambiguous multi-item 409 must not close either ask");
    assert.equal(M.getDecisionDrafts().drafts[a.id]?.text, "ans a");
    assert.equal(M.getDecisionDrafts().drafts[b.id]?.text, "ans b");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("C (idea-3559): requestOverrideGrant HTTP 409 already answered closes the ask", async () => {
  const prevFetch = globalThis.fetch;
  try {
    M.resetDecisionStoreForTest();
    const item = makeItem("ny-409-grant", "Allow review round 3?", { reviewOverrideAsk: true });
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [item] }) };
      }
      if (String(url) === "/__vibesquad/decisions/grant-override") {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: "this card is already answered; no grant was issued" }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    M.updateDecisionDrafts(() => ({ [item.id]: { choice: "reply", text: "note" } }));

    const r = await M.requestOverrideGrant(item);
    assert.equal(r.ok, false);
    assert.equal(M.__getStoreItemsForTest().length, 0, "409 already answered on grant-override must close the ask");
    assert.equal(M.getDecisionDrafts().drafts[item.id], undefined, "409 already answered on grant-override must clear its draft");
  } finally {
    globalThis.fetch = prevFetch;
  }
});
