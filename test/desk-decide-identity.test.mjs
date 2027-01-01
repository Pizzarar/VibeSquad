import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { transformSync } from "rolldown/utils";
import { matchesChatDecision } from "../src/attentionItems.ts";
import { computeDecideCounts } from "../src/decideCounts.ts";
import {
  clearDecideTarget,
  forgetRememberedChatAsk,
  getDecideTarget,
  getRememberedChatAsks,
  openDecideAt,
  resetRememberedChatAsksForTest,
} from "../src/decideLink.ts";
import {
  clearChatAskDraft,
  getChatAskDraft,
  migrateLegacyChatAskDrafts,
  resetDecisionDraftsForTest,
  setChatAskDraft,
} from "../src/decisionDrafts.ts";
import {
  decisionCardId,
  needsYouMatchesChatOffer,
  parseDecision,
  parseScopedChatAskId,
  scopedChatAskId,
} from "../src/decisionLogic.ts";

const ROOT = resolve(import.meta.dirname, "..");

const makeView = (id, members = [], folder = null) => ({
  team: { id, name: id, folder, color: "#888", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "main", name: "Main" }] },
  lanes: [],
  members,
  running: 0,
  needsYou: 0,
});

function withDomStorage(fn) {
  const map = new Map();
  const prevStorage = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  globalThis.localStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ids: [] }) });
  try {
    return fn(map);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
  }
}

test("H8: scopedChatAskId separates identical choice asks across projects while staying agent-free and idempotent", () => {
  const d = parseDecision("summary: Ship now?\ndo: Ship it\nalt: Hold it");
  const baseA = decisionCardId("rn-alpha-1", d, "message:rn-alpha-1/2026-12-22T10:00:00.000Z");
  const baseA2 = decisionCardId("rn-alpha-2", d, "message:rn-alpha-2/2026-12-22T11:00:00.000Z");
  const baseB = decisionCardId("rn-beta-1", d, "message:rn-beta-1/2026-12-22T10:00:00.000Z");
  assert.equal(baseA, baseB, "legacy decisionCardId stays unchanged and agent-free");
  assert.equal(baseA, baseA2);

  const alpha1 = scopedChatAskId(baseA, "alpha");
  const alpha2 = scopedChatAskId(baseA2, "ALPHA");
  const beta1 = scopedChatAskId(baseB, "beta");

  assert.equal(alpha1, alpha2, "same project + resumed agent share one canonical id");
  assert.notEqual(alpha1, beta1, "identical choice asks in two projects get distinct canonical ids");
  assert.equal(scopedChatAskId(alpha1, "alpha"), alpha1, "idempotent");
  assert.equal(scopedChatAskId("ny-0123456789abcdef0123", "alpha"), "ny-0123456789abcdef0123", "logged ids pass through");
  assert.deepEqual(parseScopedChatAskId(alpha1), { baseId: baseA, scope: "alpha" });
  assert.deepEqual(parseScopedChatAskId(baseA), { baseId: baseA, scope: null });
});

test("H8: matchesChatDecision never cross-matches a project-scoped offer against another project", () => {
  const d = parseDecision("summary: Ship now?\ndo: Ship it\nalt: Hold it");
  const base = decisionCardId("rn-1", d);
  const alphaOffer = { id: scopedChatAskId(base, "alpha") };
  assert.equal(matchesChatDecision({ id: base, squad: "alpha" }, alphaOffer), true);
  assert.equal(matchesChatDecision({ id: base, squad: "beta" }, alphaOffer), false);
});

test("H8: saved legacy dismissals keep hiding dismissed asks; new scoped dismissals hide only their project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-pin-dismiss-"));
  const reactUrl = import.meta.resolve("react");
  const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  try {
    stub("paseo.mjs", "export const archiveAgent = async () => {}; export const archiveWorkspace = async () => {}; export const detachAgent = async () => {}; export const getPaseoState = () => ({ agents: new Map() }); export const retireAgent = async () => {}; export const sendMessage = async () => {}; export const updateAgent = async () => {}; export const upsertLocalAgent = () => {};");
    stub("teams.mjs", "export const findCrossTeamBrainstorm = () => null; export const getTeams = () => []; export const resolve = (x) => x; export const saveTeams = async () => {}; export const titleFor = () => '';");
    stub("pins.mjs", "export const allLaneIds = () => []; export const appendBriefLine = () => ''; export const bestOverlap = () => null; export const isContentLine = () => false; export const keepBuddy = (x) => x; export const briefStamp = () => ''; export const DEFAULT_PIN_PROFILE = 'default'; export const newPinBrief = () => ''; export const patchLane = (c) => c; export const resolvePin = () => null; export const runSpinOffOnce = async () => null; export const beginSpinOffStart = () => true; export const endSpinOffStart = () => {}; export const slugLaneId = (s) => s; export const uniqueLaneId = (s) => s;");
    stub("IdeaInbox.mjs", "export const parkIdeasInInbox = async () => {};");
    stub("remoteSession.mjs", "export const isRemote = () => false;");
    stub("identity.mjs", "export const freezeLaneCodes = (l) => l; export const laneCodesForTeam = () => new Map();");
    stub("pinComplete.mjs", "export const runMarkComplete = async () => {};");
    stub("pinRemoveLogic.mjs", "export const runRemoveTeam = async () => ({});");
    stub("demoFlag.mjs", "export const DEMO = true;");
    stub("useSkin.mjs", `export const useSkin = () => false;`); // the old look, which these tests cover
    stub("coordinator-profiles.mjs", "export const inheritedCoordinatorProfile = () => null;");
    writeFileSync(join(dir, "decisionLogic.mjs"), transformSync("decisionLogic.ts", readFileSync(join(ROOT, "src", "decisionLogic.ts"), "utf8"), { lang: "ts" }).code.replace("./contextChipLogic.ts", "./contextChipLogic.mjs"));
    stub("contextChipLogic.mjs", "export const decodeChatTransfer = () => null; export const encodeChatTransfer = (t) => t; export const messageSource = () => null; export const messageSourceRef = () => undefined;");
    writeFileSync(
      join(dir, "pin-ideas.mjs"),
      readFileSync(join(ROOT, "server", "pin-ideas.mjs"), "utf8"),
    );
    const pinSrc = readFileSync(join(ROOT, "src", "pinActions.ts"), "utf8");
    const pinCode = transformSync("pinActions.ts", pinSrc, { lang: "ts" }).code
      .replace(/from "\.\.\/server\/([^"]+)\.mjs"/g, 'from "./$1.mjs"')
      .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"');
    writeFileSync(join(dir, "pinActions.mjs"), pinCode);
    const pinActions = await import(pathToFileURL(join(dir, "pinActions.mjs")).href);

    const d = parseDecision("summary: Ship now?\ndo: Ship it\nalt: Hold it");
    const base = decisionCardId("rn-1", d);
    const alphaId = scopedChatAskId(base, "alpha");
    const betaId = scopedChatAskId(base, "beta");

    // 1. Legacy saved dismissal keeps hiding the ask (never reappears).
    withDomStorage((store) => {
      store.set("vibesquad.decisionDismissed", JSON.stringify([base]));
      pinActions.resetDismissedCards();
      assert.equal(pinActions.isDecisionDismissed(alphaId), true, "legacy dismissal hides alpha");
      assert.equal(pinActions.isDecisionDismissed(betaId), true, "legacy dismissal hides beta");
    });

    // 2. New scoped dismissal hides only Alpha, never Beta, and survives agent resume.
    withDomStorage(() => {
      pinActions.resetDismissedCards();
      pinActions.dismissDecision(alphaId);
      assert.equal(pinActions.isDecisionDismissed(alphaId), true);
      assert.equal(pinActions.isDecisionDismissed(betaId), false, "dismissing alpha must not dismiss beta");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H8: legacy drafts migrate only when unambiguous; ambiguous drafts stay untouched and never move", () => {
  resetDecisionDraftsForTest();
  const base = "decision:*:-:same123";
  const alphaId = scopedChatAskId(base, "alpha");
  const betaId = scopedChatAskId(base, "beta");

  // Unambiguous: exactly 1 open ask matches base -> migrates to canonical id.
  setChatAskDraft(base, "keep this draft");
  migrateLegacyChatAskDrafts([{ id: alphaId, legacyId: base }]);
  assert.equal(getChatAskDraft(alphaId), "keep this draft");
  assert.equal(getChatAskDraft(base), "");

  // Ambiguous: 2 open asks share base -> draft stays on base, never moves to alpha or beta.
  resetDecisionDraftsForTest();
  setChatAskDraft(base, "ambiguous draft");
  migrateLegacyChatAskDrafts([
    { id: alphaId, legacyId: base },
    { id: betaId, legacyId: base },
  ]);
  assert.equal(getChatAskDraft(base), "ambiguous draft");
  assert.equal(getChatAskDraft(alphaId), "");
  assert.equal(getChatAskDraft(betaId), "");

  // Scoped drafts stay completely separate.
  setChatAskDraft(alphaId, "alpha only");
  setChatAskDraft(betaId, "beta only");
  assert.equal(getChatAskDraft(alphaId), "alpha only");
  assert.equal(getChatAskDraft(betaId), "beta only");
  clearChatAskDraft(alphaId);
  assert.equal(getChatAskDraft(alphaId), "");
  assert.equal(getChatAskDraft(betaId), "beta only");
  resetDecisionDraftsForTest();
});

test("H6: needsYouMatchesChatOffer clears only an exact matching ask, never a different needs-you label", () => {
  assert.equal(needsYouMatchesChatOffer({ reason: "Ship  now?" }, { summary: "ship now?" }), true);
  assert.equal(needsYouMatchesChatOffer({ reason: "Pick A or B" }, { summary: "Ship now?" }), false);
  assert.equal(needsYouMatchesChatOffer({ reason: "" }, { summary: "Ship now?" }), false);
  assert.equal(needsYouMatchesChatOffer(null, { summary: "Ship now?" }), false);
});

test("H6 + H9: computeDecideCounts keeps open logged decisions over unanswered mirrors and shares one collection with the list", () => {
  const views = [makeView("alpha"), makeView("beta")];
  const d = parseDecision("summary: Ship?\ndo: Yes\nalt: No");
  const base = decisionCardId("rn-ov", d, "message:rn-ov/2026-12-22T10:00:00.000Z");

  const mirrored = computeDecideCounts({
    decisions: [{
      id: "ny-1", squad: "alpha", lane: "hub", ask: "Ship?", kind: "yesno",
      sourceRef: "message:rn-ov/2026-12-22T10:00:00.000Z", ts: 1000,
    }],
    views,
    folders: [],
    chatOffersByProject: new Map([
      ["alpha", [{ ...d, id: base, sourceRef: "message:rn-ov/2026-12-22T10:00:00.000Z", answered: false }]],
      ["beta", [{ ...d, id: base, sourceRef: "message:rn-beta/2026-12-22T10:00:00.000Z", answered: false }]],
    ]),
    decisionsKnown: true,
  });

  assert.deepEqual(mirrored.awakeDecisions.map((x) => x.id), ["ny-1"], "logged decision stays canonical on alpha");
  assert.equal(mirrored.unloggedChatOffersByProject.get("alpha"), undefined, "alpha mirror suppressed");
  assert.equal(mirrored.unloggedChatOffersByProject.get("beta")?.length, 1, "beta unlogged ask listed");
  assert.equal(mirrored.byProject.get("alpha"), 1);
  assert.equal(mirrored.byProject.get("beta"), 1);
  assert.equal(mirrored.total, 2);

  // Answered chat ask still suppresses its matching logged mirror.
  const answered = computeDecideCounts({
    decisions: [{
      id: "ny-1", squad: "alpha", lane: "hub", ask: "Ship?", kind: "yesno",
      sourceRef: "message:rn-ov/2026-12-22T10:00:00.000Z", ts: 1000,
    }],
    views,
    folders: [],
    chatOffersByProject: new Map([
      ["alpha", [{ ...d, id: base, sourceRef: "message:rn-ov/2026-12-22T10:00:00.000Z", answered: true }]],
    ]),
    decisionsKnown: true,
  });
  assert.equal(answered.awakeDecisions.length, 0);
  assert.equal(answered.total, 0);
});

test("H9: openDecideAt remembers unlogged chat ask across plain reopen; opaque unknown id stays intact", () => {
  resetRememberedChatAsksForTest();
  clearDecideTarget();
  const d = parseDecision("summary: Worker ask?\ndo: Proceed\nalt: Pause");
  const base = decisionCardId("rn-worker", d);
  openDecideAt(base, {
    agentId: "rn-worker",
    agentTitle: "Worker",
    projectId: "alpha",
    projectName: "Alpha",
    laneLabel: "main",
    offer: { ...d, id: base },
  });
  const canonical = scopedChatAskId(base, "alpha");
  assert.equal(getDecideTarget().askId, canonical);

  // Plain reopen clears the active jump target, but the remembered unlogged ask remains available.
  clearDecideTarget();
  openDecideAt();
  assert.equal(getDecideTarget().askId, null);
  assert.ok(getRememberedChatAsks().has(canonical), "remembered ask survives plain reopen");

  // Opaque unknown ask id is preserved untouched.
  openDecideAt("ny-missing-000000000000000");
  assert.equal(getDecideTarget().askId, "ny-missing-000000000000000");

  forgetRememberedChatAsk(canonical);
  assert.equal(getRememberedChatAsks().has(canonical), false);
});

test("H7: sendAskMessage, retryAskSend, and Timeline retrySend share one clientMsgId and delivered state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-paseo-h7-"));
  const reactUrl = import.meta.resolve("react");
  const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  try {
    const sent = [];
    let shouldFail = true;
    globalThis.__h7RunnerSend = async (agentId, text, opts) => {
      sent.push({ agentId, text, clientMsgId: opts?.clientMsgId });
      if (shouldFail) throw new Error("response lost");
    };
    stub("attentionItems.mjs", "export const applyLabelsOptimistic = async () => {};");
    stub("attentionLocal.mjs", "export const clearUnreadLocal = () => {}; export const dismissLocal = () => {}; export const markUnreadLocal = () => {}; export const subscribeAttentionLocal = () => () => {};");
    stub("spawn-env.mjs", "export const runnerSpawnRequest = (r) => r;");
    stub("runnerBridge.mjs", `
      export const isRunnerId = (id) => String(id).startsWith("rn-");
      export const isRunnerDefinitelyRejected = (err) => Boolean(err?.definitelyRejected);
      export const runnerArchive = async () => ({ archivedAt: "" });
      export const runnerCancel = async () => {};
      export const runnerFetchAgent = async () => null;
      export const runnerListArchived = async () => [];
      export const runnerQueryArchived = async () => ({ agents: [], total: 0, hasMore: false });
      export const runnerSend = (...args) => globalThis.__h7RunnerSend(...args);
      export const runnerSpawn = async () => ({});
      export const runnerUpdate = async () => {};
      export const runnerStatusLoaded = Promise.resolve();
      export const startRunnerBridge = () => {};
      export const onRunnerStatusChange = () => {};
      export const noteLocalUpsert = () => {};
      export const noteLocalRemove = () => {};
      export const setOptimisticConfig = () => {};
      export const clearOptimisticConfig = () => {};
    `);
    stub("teams.mjs", "export const refreshTeams = async () => {}; export const retiredLeadTitle = () => '';");
    stub("antigravity.mjs", "export const normalizeProviderUsage = (x) => x; export const runnerUsageToQuota = (x) => x;");
    stub("paseoProviders.mjs", "export const loadRunnerUsage = async () => [];");
    stub("userName.mjs", "export const LEGACY_NEEDS_LABEL = 'needs-you-legacy'; export const LEGACY_NEEDS_UNTIL = 'needs-you-until-legacy'; export const LEGACY_NEEDS_REASON = 'needs-you-reason-legacy';");
    stub("token-flag-text.mjs", "export const ownerNeedsYouOf = () => null;");
    stub("demoFlag.mjs", "export const DEMO = false; export const isDemoFailSend = () => false;");
    stub("useSkin.mjs", `export const useSkin = () => false;`); // the old look, which these tests cover
    stub("demo.mjs", "export const demoAgents = () => new Map(); export const demoArchived = () => new Map(); export const demoProviderUsage = () => []; export const demoWorkspaces = () => new Map();");
    stub("perf.mjs", "export const perfRecord = () => {}; export const perfSendBegin = () => {}; export const perfSendResolved = () => {};");
    writeFileSync(join(dir, "pendingSend.mjs"), transformSync("pendingSend.ts", readFileSync(join(ROOT, "src", "pendingSend.ts"), "utf8"), { lang: "ts" }).code);
    stub("fileLinks.mjs", "export const invalidateBareNameMisses = () => {};");
    stub("attachments.mjs", "export const clearAgentCwd = () => {};");

    const paseoCode = transformSync("paseo.ts", readFileSync(join(ROOT, "src", "paseo.ts"), "utf8"), { lang: "ts" }).code
      .replace(/from "react"/g, `from ${JSON.stringify(reactUrl)}`)
      .replace(/from "\.\.\/server\/token-flag-text\.mjs"/g, 'from "./token-flag-text.mjs"')
      .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"');
    writeFileSync(join(dir, "paseo.mjs"), paseoCode);
    const paseo = await import(pathToFileURL(join(dir, "paseo.mjs")).href);
    const pending = await import(pathToFileURL(join(dir, "pendingSend.mjs")).href);

    paseo.resetAskSendsForTest();
    pending.resetPending();

    let deliveredCalls = 0;
    const askId = "decision-p:alpha:*:-:h7test";

    // Attempt 1 loses its response.
    await assert.rejects(
      paseo.sendAskMessage(askId, "rn-worker", "Approved: Ship. Go ahead.", { onDelivered: () => { deliveredCalls++; } }),
      /response lost/,
    );
    const st1 = paseo.getAskSendState(askId);
    assert.equal(st1?.status, "failed");
    assert.ok(st1?.clientMsgId);
    const msgId = st1.clientMsgId;
    assert.equal(sent.length, 1);

    // Attempt 2 via retryAskSend ("Send again") reuses the exact same clientMsgId.
    await assert.rejects(paseo.retryAskSend(askId), /response lost/);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].clientMsgId, msgId);

    // Attempt 3 via sendAskMessage (even if another mount calls it with new text) reuses the exact same prepared send.
    await assert.rejects(paseo.sendAskMessage(askId, "rn-worker", "Different text"), /response lost/);
    assert.equal(sent.length, 3);
    assert.equal(sent[2].clientMsgId, msgId);
    assert.equal(sent[2].text, "Approved: Ship. Go ahead.");

    // Attempt 4 via Timeline's failed chat bubble retrySend(clientMsgId) succeeds, shares state, and fires onDelivered once.
    shouldFail = false;
    await paseo.retrySend(msgId);
    assert.equal(sent.length, 4);
    assert.equal(sent[3].clientMsgId, msgId);
    assert.equal(paseo.getAskSendState(askId)?.status, "delivered");
    assert.equal(deliveredCalls, 1);

    // Attempt 5 after delivery is a no-op (never sends twice).
    await paseo.sendAskMessage(askId, "rn-worker", "Approved: Ship. Go ahead.");
    assert.equal(sent.length, 4);
  } finally {
    delete globalThis.__h7RunnerSend;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H11: decisionCoversHeldWork requires exact work reference and same resume/unhold action", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-desk-h11-"));
  const reactUrl = import.meta.resolve("react");
  const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  try {
    stub("ContextChip.mjs", "export const ContextChip = () => null;");
    stub("contextChipLogic.mjs", "export const decodeChatTransfer = () => null; export const encodeChatTransfer = (t) => t; export const messageSource = () => null; export const messageSourceRef = () => undefined;");
    stub("demoFlag.mjs", "export const DEMO = false;");
    stub("useSkin.mjs", `export const useSkin = () => false;`); // the old look, which these tests cover
    stub("demo.mjs", "export const demoLog = () => [];");
    stub("inboxCardType.mjs", "export const cardTypeLabel = () => '';");
    stub("CardPayloadLine.mjs", "export const CardPayloadLine = () => null;");
    stub("attentionItems.mjs", "export const formatAge = () => ''; export const matchesChatDecision = () => false;");
    stub("etTime.mjs", "export const etClock = () => ''; export const etDateTime = () => '';");
    stub("decideLink.mjs", "export const clearDecideTarget = () => {}; export const consumeDecideHeadingFocus = () => false; export const forgetRememberedChatAsk = () => {}; export const useDecideTarget = () => ({ askId: null, seq: 0, chatAsk: null, focusHeadingSeq: 0 }); export const useRememberedChatAsks = () => new Map();");
    stub("decideCounts.mjs", "export const computeDecideCounts = () => ({ proposalTotal: 0, total: 0, unreadableCount: 0, byProject: new Map(), asleepCount: 0, asleepOldestTs: null, awakeDecisions: [], asleepDecisions: [], unloggedChatOffersByProject: new Map() }); export const decideHeadingLabel = (t) => t + ' asks need you'; export const isDecideCountDash = (c, u = 0) => c === null || (u > 0 && c === 0); export const formatDecideCount = (c, u = 0) => c === null ? '—' : u > 0 ? (c > 0 ? c + '+' : '—') : String(c); export const unreadableChatsCopy = (n) => n + ' chat' + (n === 1 ? '' : 's') + ' could not be read, so there may be more.';");
    stub("BoringInbox.mjs", "export const chatAskMembersForView = () => []; export const InboxChatDecisions = () => null; export const needsYouReason = () => ''; export const openNeedsYouRow = () => {}; export const RECENT_DONE_VISIBLE = 8; export const recentDone = () => []; export const isDecisionAnswerLog = () => false; export const formatDecisionAnswerText = (s) => String(s ?? '');");
    stub("pinActions.mjs", "export const dismissDecision = () => {}; export const dismissedVersion = () => 0; export const isDecisionDismissed = () => false; export const setAmbiguousChatAskBases = () => {}; export const subscribeDismissed = () => () => {};");
    stub("paseo.mjs", "export const clearNeedsYou = async () => {}; export const forgetAskSend = () => {}; export const getAskSendIds = () => []; export const getAskSendState = () => null; export const getPaseoState = () => ({ agents: new Map() }); export const retryAskSend = async () => {}; export const sendAskMessage = async () => {}; export const useAskSendState = () => null;");
    stub("token-flag-text.mjs", "export const ownerNeedsYouOf = () => null;");
    stub("userName.mjs", "export const getDeviceRole = () => 'owner'; export const getLocalReadOnly = () => false;");
    writeFileSync(join(dir, "decisionLogic.mjs"), transformSync("decisionLogic.ts", readFileSync(join(ROOT, "src", "decisionLogic.ts"), "utf8"), { lang: "ts" }).code.replace("./contextChipLogic.ts", "./contextChipLogic.mjs"));
    stub("boringLocation.mjs", "export const laneCode = () => ''; export const laneDisplayName = (_t, id) => id;");
    stub("pins.mjs", "export const isHubPin = () => false; export const isLive = () => true; export const liveBuddyId = () => null; export const pinsForSquad = () => ({ pinned: [] }); export const quickBugsChipState = () => ({});");
    stub("skyZonesLogic.mjs", "export const skyZonesFor = () => ({ overlord: { member: null } });");
    stub("ui.mjs", "export const cleanTitle = (s) => String(s ?? '');");
    stub("PhoneActionConfirmation.mjs", "export const PhoneActionConfirmation = () => null; export const useGrantKeyGuard = () => ({});");
    stub("BoringProposalsWaiting.mjs", "export const BoringProposalsWaiting = () => null;");
    stub("proposalCounts.mjs", "export const useProposalCounts = () => ({}); export const useProposalStatus = () => 'ready'; export const useProposalIncomplete = () => null; export const setProposalIncomplete = () => {}; export const recordProposalComplete = () => {}; export const getProposalLastCompleteAt = () => null; export const useProposalLastCompleteAt = () => null; export const mergeProposalIncompleteForTeams = () => {}; export const useProposalUnreadyKey = () => ''; export const buildIncompleteProjectSet = () => new Set();");
    stub("chatAskStore.mjs", "export const buildLocalChatOffersByProject = () => new Map(); export const useOpenChatAsks = () => []; export const useChatAsksAuthoritative = () => false; export const useChatAsksOk = () => false; export const useChatAsksUnreadable = () => 0; export const setServerChatAsks = () => {}; export const resetServerChatAsksForTest = () => {};");
    stub("boringFolders.mjs", "export const isViewAsleep = () => false;");
    stub("decisionFilter.mjs", "export const applyActivePreset = () => ({}); export const applyAllPreset = () => ({}); export const buildDecisionPills = () => ({ awake: [], onHold: [], all: [] }); export const decisionFilterPresetState = () => ({ isActivePreset: true, isAllPreset: false }); export const filterDecisionItems = (i) => i; export const formatHiddenStagedLabel = () => ({ suffix: '', title: '' }); export const isSquadVisible = () => true; export const readDecisionFilterOverrides = () => ({}); export const summarizeHiddenStaged = () => ({ total: 0, projects: [], bySquad: {} }); export const toggleDecisionPill = () => ({}); export const visibleSquadIds = () => new Set(); export const writeDecisionFilterOverrides = () => {};");
    writeFileSync(join(dir, "drafts.mjs"), transformSync("drafts.ts", readFileSync(join(ROOT, "src", "drafts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`));
    writeFileSync(join(dir, "decisionDrafts.mjs"), transformSync("decisionDrafts.ts", readFileSync(join(ROOT, "src", "decisionDrafts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`).replace(/from "\.\/drafts(?:\.ts)?"/, 'from "./drafts.mjs"'));
    writeFileSync(join(dir, "proposalApplyLogic.mjs"), transformSync("proposalApplyLogic.ts", readFileSync(join(ROOT, "src", "proposalApplyLogic.ts"), "utf8"), { lang: "ts" }).code);
    writeFileSync(join(dir, "proposalsWaiting.mjs"), transformSync("proposalsWaiting.ts", readFileSync(join(ROOT, "src", "proposalsWaiting.ts"), "utf8"), { lang: "ts" }).code);
    writeFileSync(join(dir, "closedMirrors.mjs"), transformSync("closedMirrors.ts", readFileSync(join(ROOT, "src", "closedMirrors.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`));
    const ddCode = transformSync("BoringDecisionDesk.tsx", readFileSync(join(ROOT, "src", "BoringDecisionDesk.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code
      .replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
      .replace(/from "react"/g, `from ${JSON.stringify(reactUrl)}`)
      .replace(/from "\.\.\/server\/token-flag-text\.mjs"/g, 'from "./token-flag-text.mjs"')
      .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"');
    writeFileSync(join(dir, "BoringDecisionDesk.mjs"), ddCode);

    const { decisionCoversHeldWork } = await import(pathToFileURL(join(dir, "BoringDecisionDesk.mjs")).href);
    const held = { id: "held:w-1", projectId: "alpha", workId: "w-1" };

    // Unrelated ask from same worker/project must NOT hide held work.
    assert.equal(decisionCoversHeldWork({ id: "ny-1", squad: "alpha", kind: "yesno" }, held), false);
    // Reference to w-1 without resume/unhold action must NOT hide held work.
    assert.equal(decisionCoversHeldWork({ id: "ny-2", squad: "alpha", kind: "yesno", payload: { workId: "w-1" } }, held), false);
    // Action referencing a different work item must NOT hide held work.
    assert.equal(decisionCoversHeldWork({ id: "ny-3", squad: "alpha", kind: "action", action: { verb: "unhold", args: { workId: "w-2" } } }, held), false);
    // Action in a different project must NOT hide held work.
    assert.equal(decisionCoversHeldWork({ id: "ny-4", squad: "beta", kind: "action", action: { verb: "unhold", args: { workId: "w-1" } } }, held), false);
    // Non-resume action verb on same workId must NOT hide held work.
    assert.equal(decisionCoversHeldWork({ id: "ny-5", squad: "alpha", kind: "action", action: { verb: "sweep-apply", args: { workId: "w-1" } } }, held), false);
    // Exact workId + resume/unhold action in same project hides the duplicate.
    assert.equal(decisionCoversHeldWork({ id: "ny-6", squad: "alpha", kind: "action", action: { verb: "unhold", args: { workId: "w-1" } } }, held), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A (hub141): rejected vs uncertain failed chat ask — edited retry gets new id only on definite rejection; uncertain locks editing, reuses id, never claims unsent edit delivered; double Enter sends once", async () => {
  // 1. UI check: OneDecideChatAskCard locks editing/options and warns on uncertain failure, unlocks on definite rejection, keeps Not now, guards double Enter.
  const deskSrc = readFileSync(join(ROOT, "src", "BoringDecisionDesk.tsx"), "utf8");
  const cardStart = deskSrc.indexOf("function OneDecideChatAskCard(");
  const cardEnd = deskSrc.indexOf("\nexport function BoringDecisionDesk(", cardStart);
  assert.ok(cardStart >= 0 && cardEnd > cardStart, "found OneDecideChatAskCard");
  const cardSrc = deskSrc.slice(cardStart, cardEnd);
  assert.match(cardSrc, /const uncertainFail\s*=\s*failed\s*&&\s*sendState\?\.failureKind\s*!==\s*"rejected"/, "missing/unknown failureKind must fail safe to uncertain");
  assert.match(cardSrc, /const inputsLocked\s*=\s*controlsLocked\s*\|\|\s*uncertainFail/, "uncertain failure must lock input and options");
  assert.match(cardSrc, /may have arrived/i, "uncertain failure must warn in plain words that the first try may have arrived");
  assert.doesNotMatch(cardSrc, /if\s*\(!canAnswer\s*\|\|\s*sending\s*\|\|\s*failed\)\s*return/, "dismiss handler must allow dismissing after failure");
  assert.doesNotMatch(cardSrc, /disabled=\{sending\s*\|\|\s*failed\}/, "Not now button must stay enabled after failure");
  assert.match(cardSrc, /if\s*\(e\.key\s*===\s*"Enter"\s*&&\s*!inputsLocked\s*&&\s*reply\.trim\(\)\)/, "Enter handler must honor inputsLocked");
  assert.match(cardSrc, /\{!\(uncertainFail\s*&&\s*canAnswer\)\s*&&\s*shownErr\s*&&\s*<div className="boring-decision-row-err" role="alert">\{shownErr\}<\/div>\}/, "uncertain failure must not render a second alert alongside the uncertain warning");
  assert.match(cardSrc, /data-testid=\{`decide-chat-uncertain-\$\{offer\.id\}`\}[\s\S]*?errDetail/, "uncertain alert includes the failure detail");

  // 2. runnerBridge status classification check (real module).
  const rbDir = mkdtempSync(join(tmpdir(), "vs-rb-hub141-"));
  const prevFetch = globalThis.fetch;
  try {
    writeFileSync(join(rbDir, "runnerBridge.mjs"), transformSync("runnerBridge.ts", readFileSync(join(ROOT, "src", "runnerBridge.ts"), "utf8"), { lang: "ts" }).code);
    const rb = await import(pathToFileURL(join(rbDir, "runnerBridge.mjs")).href);
    for (const status of [401, 403, 404, 409, 413, 422, 429]) {
      globalThis.fetch = async () => Response.json({ error: `err ${status}` }, { status });
      await assert.rejects(rb.runnerSend("rn-w", "hi", { clientMsgId: "m1" }), (err) => rb.isRunnerDefinitelyRejected(err) === true, `HTTP ${status} must be classified as definitely rejected`);
    }
    for (const status of [400, 408, 500, 503]) {
      globalThis.fetch = async () => Response.json({ error: `err ${status}` }, { status });
      await assert.rejects(rb.runnerSend("rn-w", "hi", { clientMsgId: "m1" }), (err) => rb.isRunnerDefinitelyRejected(err) === false, `HTTP ${status} must be classified as uncertain`);
    }
  } finally {
    globalThis.fetch = prevFetch;
    rmSync(rbDir, { recursive: true, force: true });
  }

  // 3. Send-layer checks via real paseo.ts + pendingSend.ts.
  const dir = mkdtempSync(join(tmpdir(), "vs-paseo-hub141-"));
  const reactUrl = import.meta.resolve("react");
  const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  try {
    const sent = [];
    let nextErr = null;
    let gate = null;
    globalThis.__item3RunnerSend = async (agentId, text, opts) => {
      sent.push({ agentId, text, clientMsgId: opts?.clientMsgId });
      if (gate) await gate;
      if (nextErr) throw nextErr;
    };
    const rejectedErr = (msg) => Object.assign(new Error(msg), { definitelyRejected: true });
    stub("attentionItems.mjs", "export const applyLabelsOptimistic = async () => {};");
    stub("attentionLocal.mjs", "export const clearUnreadLocal = () => {}; export const dismissLocal = () => {}; export const markUnreadLocal = () => {}; export const subscribeAttentionLocal = () => () => {};");
    stub("spawn-env.mjs", "export const runnerSpawnRequest = (r) => r;");
    stub("runnerBridge.mjs", "export const isRunnerId = (id) => String(id).startsWith('rn-'); export const isRunnerDefinitelyRejected = (err) => Boolean(err?.definitelyRejected); export const runnerArchive = async () => ({ archivedAt: '' }); export const runnerCancel = async () => {}; export const runnerFetchAgent = async () => null; export const runnerListArchived = async () => []; export const runnerQueryArchived = async () => ({ agents: [], total: 0, hasMore: false }); export const runnerSend = (...a) => globalThis.__item3RunnerSend(...a); export const runnerSpawn = async () => ({}); export const runnerUpdate = async () => {}; export const runnerStatusLoaded = Promise.resolve(); export const startRunnerBridge = () => {}; export const onRunnerStatusChange = () => {}; export const noteLocalUpsert = () => {}; export const noteLocalRemove = () => {}; export const setOptimisticConfig = () => {}; export const clearOptimisticConfig = () => {};");
    stub("teams.mjs", "export const refreshTeams = async () => {}; export const retiredLeadTitle = () => '';");
    stub("antigravity.mjs", "export const normalizeProviderUsage = (x) => x; export const runnerUsageToQuota = (x) => x;");
    stub("paseoProviders.mjs", "export const loadRunnerUsage = async () => [];");
    stub("userName.mjs", "export const LEGACY_NEEDS_LABEL = 'needs-you-legacy'; export const LEGACY_NEEDS_UNTIL = 'needs-you-until-legacy'; export const LEGACY_NEEDS_REASON = 'needs-you-reason-legacy';");
    stub("token-flag-text.mjs", "export const ownerNeedsYouOf = () => null;");
    stub("demoFlag.mjs", "export const DEMO = false; export const isDemoFailSend = () => false;");
    stub("useSkin.mjs", `export const useSkin = () => false;`); // the old look, which these tests cover
    stub("demo.mjs", "export const demoAgents = () => new Map(); export const demoArchived = () => new Map(); export const demoProviderUsage = () => []; export const demoWorkspaces = () => new Map();");
    stub("perf.mjs", "export const perfRecord = () => {}; export const perfSendBegin = () => {}; export const perfSendResolved = () => {};");
    writeFileSync(join(dir, "pendingSend.mjs"), transformSync("pendingSend.ts", readFileSync(join(ROOT, "src", "pendingSend.ts"), "utf8"), { lang: "ts" }).code);
    stub("fileLinks.mjs", "export const invalidateBareNameMisses = () => {};");
    stub("attachments.mjs", "export const clearAgentCwd = () => {};");
    const paseoCode = transformSync("paseo.ts", readFileSync(join(ROOT, "src", "paseo.ts"), "utf8"), { lang: "ts" }).code
      .replace(/from "react"/g, `from ${JSON.stringify(reactUrl)}`)
      .replace(/from "\.\.\/server\/token-flag-text\.mjs"/g, 'from "./token-flag-text.mjs"')
      .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"');
    writeFileSync(join(dir, "paseo.mjs"), paseoCode);
    const paseo = await import(pathToFileURL(join(dir, "paseo.mjs")).href);
    const pending = await import(pathToFileURL(join(dir, "pendingSend.mjs")).href);

    // 3a. Definitely rejected -> edited retry delivers edited text once under a NEW clientMsgId.
    paseo.resetAskSendsForTest();
    pending.resetPending();
    sent.length = 0;
    let delivered = 0;
    const askRej = "decision-p:alpha:*:-:rej";
    nextErr = rejectedErr("forbidden");
    await assert.rejects(paseo.sendAskMessage(askRej, "rn-worker", "Original reply", { onDelivered: () => { delivered++; } }), /forbidden/);
    const rejState = paseo.getAskSendState(askRej);
    assert.equal(rejState?.failureKind, "rejected");
    const firstId = rejState?.clientMsgId;
    assert.ok(firstId);

    nextErr = null;
    await paseo.retryAskSend(askRej, "Edited reply");
    assert.equal(sent.length, 2);
    assert.notEqual(sent[1].clientMsgId, firstId, "edited retry after definite rejection must use a NEW clientMsgId");
    assert.equal(sent[1].text, "Edited reply");
    assert.equal(paseo.getAskSendState(askRej)?.status, "delivered");
    assert.equal(delivered, 1);

    // 3b. Uncertain failure -> edited retry is refused and never sends or claims sent; unchanged retry reuses same clientMsgId and delivers once.
    paseo.resetAskSendsForTest();
    pending.resetPending();
    sent.length = 0;
    delivered = 0;
    const askUnc = "decision-p:alpha:*:-:unc";
    nextErr = new Error("response lost");
    await assert.rejects(paseo.sendAskMessage(askUnc, "rn-worker", "Original reply", { onDelivered: () => { delivered++; } }), /response lost/);
    const uncState = paseo.getAskSendState(askUnc);
    assert.equal(uncState?.failureKind, "uncertain");
    const uncId = uncState?.clientMsgId;
    assert.ok(uncId);

    // Attempting to send an edit on uncertain failure must reject without sending or marking delivered.
    nextErr = null;
    await assert.rejects(paseo.retryAskSend(askUnc, "Edited reply"), /may have arrived/i);
    assert.equal(sent.length, 1, "uncertain edit must not send");
    assert.equal(paseo.getAskSendState(askUnc)?.status, "failed");
    assert.equal(paseo.getAskSendState(askUnc)?.text, "Original reply");
    assert.equal(paseo.getAskSendState(askUnc)?.clientMsgId, uncId);
    assert.equal(delivered, 0, "must never claim edited text was delivered");

    // A later definite rejection on the same uncertain clientMsgId keeps it uncertain.
    nextErr = rejectedErr("no such agent");
    await assert.rejects(paseo.retryAskSend(askUnc), /no such agent/);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].clientMsgId, uncId);
    assert.equal(paseo.getAskSendState(askUnc)?.failureKind, "uncertain", "same clientMsgId must never downgrade from uncertain to rejected");

    // Unchanged retry reuses exact same clientMsgId and delivers once.
    nextErr = null;
    await paseo.retryAskSend(askUnc);
    assert.equal(sent.length, 3);
    assert.equal(sent[2].clientMsgId, uncId);
    assert.equal(sent[2].text, "Original reply");
    assert.equal(paseo.getAskSendState(askUnc)?.status, "delivered");
    assert.equal(delivered, 1);

    // 3c. Double Enter (concurrent sendAskMessage calls) sends once.
    paseo.resetAskSendsForTest();
    pending.resetPending();
    sent.length = 0;
    delivered = 0;
    let release;
    gate = new Promise((r) => { release = r; });
    const askDbl = "decision-p:alpha:*:-:dbl";
    const p1 = paseo.sendAskMessage(askDbl, "rn-worker", "Send once", { onDelivered: () => { delivered++; } });
    const p2 = paseo.sendAskMessage(askDbl, "rn-worker", "Send once", { onDelivered: () => { delivered++; } });
    release();
    await Promise.all([p1, p2]);
    gate = null;
    assert.equal(sent.length, 1, "double Enter must send only once");
    assert.equal(delivered, 1);
  } finally {
    delete globalThis.__item3RunnerSend;
    rmSync(dir, { recursive: true, force: true });
  }
});
