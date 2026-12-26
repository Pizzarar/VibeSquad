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

const hs = (globalThis.__hs = { slots: [], i: 0 });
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
export const useRef = (init) => { const h = globalThis.__hs; const k = h.i++; if (!h.slots[k]) h.slots[k] = { current: init }; return h.slots[k]; };
export const useMemo = (fn) => fn();
export const useCallback = (fn) => fn;
export const useId = () => "test-id";
export const useSyncExternalStore = (sub, get) => {
  const h = globalThis.__hs;
  const k = h.i++;
  if (!h.slots[k]) h.slots[k] = { sub };
  return get();
};
export const useEffect = (fn, deps) => {
  const h = globalThis.__hs;
  const k = h.i++;
  const prev = h.slots[k];
  const same = prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, j) => Object.is(d, prev.deps[j]));
  if (same) return;
  if (prev && typeof prev.cleanup === "function") prev.cleanup();
  const cleanup = fn();
  h.slots[k] = { deps, cleanup };
};
export const useLayoutEffect = useEffect;
export const useState = (init) => {
  const h = globalThis.__hs;
  const k = h.i++;
  if (!(k in h.slots)) h.slots[k] = typeof init === "function" ? init() : init;
  return [h.slots[k], (v) => { h.slots[k] = typeof v === "function" ? v(h.slots[k]) : v; }];
};`,
);

stub("ContextChip.mjs", "export const ContextChip = () => null;");
stub("decideLink.mjs", `export const OPEN_DECIDE_EVENT = "vs:open-decide"; export const SHOW_DECIDE_EVENT = "vs:show-decide"; export const openDecideAt = () => {}; export const consumePendingDecideOpen = () => false; export const requestDecideHeadingFocus = () => {}; export const clearDecideTarget = () => {}; export const consumeDecideHeadingFocus = () => false; export const forgetRememberedChatAsk = () => {}; export const useRememberedChatAsks = () => new Map(); export const useDecideTarget = () => ({ askId: null, seq: 0, chatAsk: null, focusHeadingSeq: 0 });`);
stub("decideCounts.mjs", `export const computeDecideCounts = ({ decisions, decisionsKnown }) => ({ total: decisionsKnown ? decisions.length : null, byProject: new Map(), asleepCount: 0, asleepOldestTs: null, awakeDecisions: decisions, asleepDecisions: [], unloggedChatOffersByProject: new Map() });`);
stub("BoringInbox.mjs", `export const InboxChatDecisions = () => null; export const chatAskMembersForView = () => []; export const openNeedsYouRow = () => {}; export const needsYouReason = () => ""; export const RECENT_DONE_VISIBLE = 8; export const recentDone = () => []; export const isDecisionAnswerLog = () => false; export const formatDecisionAnswerText = (s) => String(s ?? "");`);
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
stub("useSkin.mjs", `export const useSkin = () => false;`); // the old look, which these tests cover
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
writeFileSync(join(dir, "proposalApplyLogic.mjs"), transformSync("proposalApplyLogic.ts", readFileSync(join(ROOT, "src", "proposalApplyLogic.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "proposalsWaiting.mjs"), transformSync("proposalsWaiting.ts", readFileSync(join(ROOT, "src", "proposalsWaiting.ts"), "utf8"), { lang: "ts" }).code);
writeFileSync(join(dir, "drafts.mjs"), transformSync("drafts.ts", readFileSync(join(ROOT, "src", "drafts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, 'from "./react-hooks.mjs"'));
writeFileSync(join(dir, "decisionDrafts.mjs"), transformSync("decisionDrafts.ts", readFileSync(join(ROOT, "src", "decisionDrafts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, 'from "./react-hooks.mjs"').replace(/from "\.\/drafts(?:\.ts)?"/, 'from "./drafts.mjs"'));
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

// ---- Minimal hook mount helpers for BoringDecisionDesk ----
function walk(node, pred, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) walk(c, pred, out); return out; }
  if (pred(node)) out.push(node);
  if (node.props?.children) walk(node.props.children, pred, out);
  return out;
}
const byId = (tree, id) => walk(tree, (n) => n.props?.["data-testid"] === id)[0];
const textOf = (n) => (n == null || typeof n === "boolean" ? "" : typeof n === "object" ? (Array.isArray(n) ? n.map(textOf).join("") : textOf(n.props?.children)) : String(n));
const squad = (id, name = id) => ({ team: { id, name, color: "#8b5cf6", lanes: [] }, lanes: [], members: [], zones: [] });

function mountDesk(props) {
  const slots = [];
  const run = (fn) => {
    const prev = globalThis.__hs;
    globalThis.__hs = { slots, i: 0 };
    try { return fn(); } finally { globalThis.__hs = prev; }
  };
  const render = () => run(() => M.BoringDecisionDesk(props));
  render();
  return {
    render,
    unmount: () => { for (const s of slots) if (s && typeof s.cleanup === "function") { s.cleanup(); s.cleanup = undefined; } },
  };
}

test("D (idea-3541): ask leaving the feed during the undo window keeps its wording when pruned later", async () => {
  const prevFetch = globalThis.fetch;
  try {
    M.resetDecisionStoreForTest();
    const item = makeItem("ny-gone-undo", "Deploy widget v2?");
    let open = [item];
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: open }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    M.updateDecisionDrafts(() => ({ [item.id]: { choice: "reply", text: "go ahead" } }));
    assert.equal(M.lockDecisionAsks([item.id], { undo: true }), true);

    // Ask leaves the feed while locked (during the undo window).
    open = [];
    await M.refreshDecisions();
    assert.equal(M.getAnswerNotices().length, 0, "still locked, not pruned yet");

    // Lock ends and the next refresh runs.
    M.unlockDecisionAsks([item.id]);
    await M.refreshDecisions();
    const notices = M.getAnswerNotices();
    assert.equal(notices.length, 1, "gone notice must appear");
    assert.match(notices[0].text, /Deploy widget v2\?/, `expected ask wording, got: ${notices[0].text}`);
    assert.doesNotMatch(notices[0].text, /ny-gone-undo/, `must not show raw id, got: ${notices[0].text}`);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("D (idea-3541): failed send whose ask left the feed emits the gone notice immediately with ask words", async (t) => {
  const prevFetch = globalThis.fetch;
  try {
    M.resetDecisionStoreForTest();
    const item = makeItem("ny-gone-fail", "Ship billing migration?");
    let open = [item];
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: open }) };
      }
      if (String(url) === "/__vibesquad/decisions/answer") {
        // Ask leaves the feed concurrently with the failed send.
        open = [];
        return { ok: true, status: 200, json: async () => ({ ok: false, results: [{ id: item.id, choice: "reply", status: "failed", error: "delivery failed" }] }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    M.updateDecisionDrafts(() => ({ [item.id]: { choice: "reply", text: "yes migrate" } }));
    const views = [squad("vibesquad", "VibeSquad")];
    const d = mountDesk({
      views,
      now: Date.now(),
      scope: { overrides: {}, updateOverrides: () => {}, pills: { all: [], active: [], onHold: [] }, visibleItems: [item], waitingProposals: 0, totalProposals: 0, proposalCounts: {} },
      undoMs: 10_000,
    });
    t.after(() => { d.unmount(); M.resetDecisionStoreForTest(); });

    byId(d.render(), "boring-decision-send-btn").props.onClick();
    await byId(d.render(), "boring-decision-send-now-btn").props.onClick();
    await new Promise((r) => setTimeout(r, 30));

    // Do NOT trigger a second 15s refreshDecisions() poll: the notice must already be there!
    const notices = M.getAnswerNotices();
    assert.ok(notices.some((n) => n.id === `gone:${item.id}`), `expected immediate gone notice after failed send, got: ${JSON.stringify(notices)}`);
    const gone = notices.find((n) => n.id === `gone:${item.id}`);
    assert.match(gone.text, /Ship billing migration\?/, `expected ask wording, got: ${gone.text}`);
    assert.doesNotMatch(gone.text, /ny-gone-fail/, `must not show raw id, got: ${gone.text}`);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("D (idea-3541): already-answered response after ask left the feed during undo keeps ask wording", async (t) => {
  const prevFetch = globalThis.fetch;
  try {
    M.resetDecisionStoreForTest();
    const item = makeItem("ny-gone-already", "Rotate API token?");
    let open = [item];
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: open }) };
      }
      if (String(url) === "/__vibesquad/decisions/answer") {
        return { ok: true, status: 200, json: async () => ({ ok: false, results: [{ id: item.id, choice: "reply", status: "rejected", already: true, error: "already answered" }] }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    M.updateDecisionDrafts(() => ({ [item.id]: { choice: "reply", text: "yes rotate" } }));
    const views = [squad("vibesquad", "VibeSquad")];
    const d = mountDesk({
      views,
      now: Date.now(),
      scope: { overrides: {}, updateOverrides: () => {}, pills: { all: [], active: [], onHold: [] }, visibleItems: [item], waitingProposals: 0, totalProposals: 0, proposalCounts: {} },
      undoMs: 10_000,
    });
    t.after(() => { d.unmount(); M.resetDecisionStoreForTest(); });

    byId(d.render(), "boring-decision-send-btn").props.onClick();
    // Ask disappears from the feed while the undo countdown is active.
    open = [];
    await M.refreshDecisions();
    const sendNow = byId(d.render(), "boring-decision-send-now-btn").props.onClick;
    sendNow();
    await new Promise((r) => setTimeout(r, 30));

    const bannerText = textOf(byId(d.render(), "boring-decision-banner"));
    assert.match(bannerText, /Rotate API token\?/, `expected ask wording in banner, got: ${bannerText}`);
    assert.doesNotMatch(bannerText, /ny-gone-already/, `must not show raw id in banner, got: ${bannerText}`);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("E (idea-3541): a subscriber throwing inside endUndoWindow still unlocks the asks", async (t) => {
  const prevFetch = globalThis.fetch;
  let unsubThrow;
  try {
    M.resetDecisionStoreForTest();
    const item = makeItem("ny-end-undo-throw", "Will lock release?");
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [item] }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    M.updateDecisionDrafts(() => ({ [item.id]: { choice: "reply", text: "yes" } }));
    const views = [squad("vibesquad", "VibeSquad")];
    const slots = [];
    const run = (fn) => {
      const prev = globalThis.__hs;
      globalThis.__hs = { slots, i: 0 };
      try { return fn(); } finally { globalThis.__hs = prev; }
    };
    const render = () => run(() => M.BoringDecisionDesk({
      views,
      now: Date.now(),
      scope: { overrides: {}, updateOverrides: () => {}, pills: { all: [], active: [], onHold: [] }, visibleItems: [item], waitingProposals: 0, totalProposals: 0, proposalCounts: {} },
      undoMs: 10_000,
    }));
    const d = { render, unmount: () => { for (const s of slots) if (s && typeof s.cleanup === "function") { s.cleanup(); s.cleanup = undefined; } } };
    t.after(() => { unsubThrow?.(); d.unmount(); M.resetDecisionStoreForTest(); });

    byId(d.render(), "boring-decision-send-btn").props.onClick();
    const sendNow = byId(d.render(), "boring-decision-send-now-btn").props.onClick;

    // Subscribe a throwing listener to the draft store (the same subscribe fn passed to useSyncExternalStore).
    const draftSub = slots.find((s) => s && typeof s.sub === "function" && s.sub.name === "subscribeDrafts")?.sub;
    assert.ok(draftSub, "expected subscribeDrafts listener slot");
    let threw = false;
    unsubThrow = draftSub(() => {
      if (!threw) { threw = true; throw new Error("boom in subscriber"); }
    });

    const onReject = () => {};
    process.once("unhandledRejection", onReject);
    try {
      sendNow();
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      process.removeListener("unhandledRejection", onReject);
    }
    assert.equal(threw, true, "subscriber should have fired and thrown during endUndoWindow");
    assert.equal(M.getDecisionDrafts().locked.has(item.id), false, "ask must not stay permanently locked when endUndoWindow throws");
  } finally {
    unsubThrow?.();
    globalThis.fetch = prevFetch;
  }
});

test("F (idea-3578): jumpToAnswerColumnCard opens Deferred in React state so next render keeps it open", async (t) => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  try {
    M.resetDecisionStoreForTest();
    const d1 = makeItem("d1", "Older creative d1", { ts: 1000 });
    const d2 = makeItem("d2", "Deferred creative d2", { ts: 2000 });
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [d1, d2] }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    const views = [squad("vibesquad", "VibeSquad")];
    const d = mountDesk({
      views,
      now: Date.now(),
      scope: { overrides: {}, updateOverrides: () => {}, pills: { all: [], active: [], onHold: [] }, visibleItems: [d1, d2], waitingProposals: 0, totalProposals: 0, proposalCounts: {} },
      cardsOnly: true,
    });
    t.after(() => { d.unmount(); M.resetDecisionStoreForTest(); });

    let tree = d.render();
    let foldEl = byId(tree, "boring-decision-deferred");
    assert.ok(foldEl, "expected Deferred fold");
    assert.equal(foldEl.props.open, false, "Deferred starts closed");

    // Fake <details> DOM node wired to the React ref if present.
    const listeners = new Map();
    const fakeFold = {
      open: false,
      addEventListener: (ev, fn) => { const s = listeners.get(ev) ?? new Set(); s.add(fn); listeners.set(ev, s); },
      removeEventListener: (ev, fn) => { listeners.get(ev)?.delete(fn); },
      dispatchEvent: (ev) => { for (const fn of listeners.get(ev.type) ?? []) fn(ev); return true; },
    };
    const refFn = typeof foldEl.props?.ref === "function" ? foldEl.props.ref : typeof foldEl.ref === "function" ? foldEl.ref : null;
    if (refFn) refFn(fakeFold);
    else if (foldEl.ref && typeof foldEl.ref === "object") foldEl.ref.current = fakeFold;

    const fakeCard = {
      closest: (sel) => (sel === "details.boring-decision-deferred" ? fakeFold : null),
      scrollIntoView: () => {},
      focus: () => {},
    };
    globalThis.document = { getElementById: (id) => (id === `boring-decision-card-${d2.id}` ? fakeCard : null) };

    M.jumpToAnswerColumnCard(d2.id);
    assert.equal(fakeFold.open, true, "imperative open happens immediately");

    // Next React render must keep Deferred open instead of snapping shut.
    tree = d.render();
    foldEl = byId(tree, "boring-decision-deferred");
    assert.equal(foldEl.props.open, true, "Deferred fold must stay open on the next render");
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test("G (idea-3580): Grant review override asks never land in Deferred; ordinary asks have no grant button", async (t) => {
  const { splitCreativeQuestions } = await import("../src/decisionLogic.ts");
  const c1 = makeItem("c1", "Creative 1", { squad: "one", kind: "answer", ts: 100 });
  const c2 = makeItem("c2", "Creative 2", { squad: "two", kind: "answer", ts: 200 });
  const c3 = makeItem("c3", "Creative 3", { squad: "three", kind: "answer", ts: 300 });
  const gSameProj = makeItem("g-same", "Override same project?", { squad: "one", kind: "answer", reviewOverrideAsk: true, ts: 400 });
  const gFourthProj = makeItem("g-four", "Override 4th project?", { squad: "four", kind: "", lean: "", reviewOverrideAsk: true, ts: 500 });
  const ordinary = makeItem("ord", "Ordinary deferred ask", { squad: "one", kind: "answer", ts: 600 });

  const split = splitCreativeQuestions([c1, c2, c3, gSameProj, gFourthProj, ordinary]);
  assert.ok(split.prominent.some((i) => i.id === gSameProj.id), "same-project grant ask must stay prominent");
  assert.ok(split.prominent.some((i) => i.id === gFourthProj.id), "4th-project grant ask must stay prominent");
  assert.ok(!split.deferred.some((i) => i.id === gSameProj.id || i.id === gFourthProj.id), "grant asks must never be deferred");
  assert.ok(split.deferred.some((i) => i.id === ordinary.id), "ordinary second creative ask stays deferred");

  const prevFetch = globalThis.fetch;
  try {
    M.resetDecisionStoreForTest();
    globalThis.fetch = async (url) => {
      if (String(url) === "/__vibesquad/decisions") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [c1, gSameProj] }) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await M.refreshDecisions();
    const views = [squad("one", "One")];
    const d = mountDesk({
      views,
      now: Date.now(),
      scope: { overrides: {}, updateOverrides: () => {}, pills: { all: [], active: [], onHold: [] }, visibleItems: [c1, gSameProj], waitingProposals: 0, totalProposals: 0, proposalCounts: {} },
      cardsOnly: true,
    });
    t.after(() => { d.unmount(); M.resetDecisionStoreForTest(); });

    const tree = d.render();
    assert.equal(byId(tree, "boring-decision-deferred"), undefined, "grant ask alone behind c1 must not create a Deferred fold");
    const ordinaryCard = byId(tree, `boring-decision-card-${c1.id}`);
    assert.ok(ordinaryCard, "ordinary card rendered");
    const ordinaryGrant = walk(ordinaryCard, (n) => n.type === M.GrantOverrideButton || n.props?.item?.id === c1.id && n.type?.name === "GrantOverrideButton")[0];
    assert.equal(M.showsGrantOverride(c1), false, "ordinary ask must not show Grant review override");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const React = (await import("react")).default;
    assert.equal(renderToStaticMarkup(React.createElement(M.GrantOverrideButton, { item: c1 })), "", "GrantOverrideButton renders empty for ordinary ask");
    assert.match(renderToStaticMarkup(React.createElement(M.GrantOverrideButton, { item: gSameProj })), />Grant review override</, "GrantOverrideButton renders button for tagged ask");
    assert.ok(ordinaryGrant === undefined || renderToStaticMarkup(React.createElement(M.GrantOverrideButton, { item: ordinaryGrant.props.item })) === "");
  } finally {
    globalThis.fetch = prevFetch;
  }
});
