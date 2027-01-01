// Reproduction and regression tests for hub-join-timeline-decide-bar review items (A, B1-B4).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

import { buildFeatureTimeline } from "../src/featureTimelineLogic.ts";
import { buildFeatureTimelineTiming, STALL_THRESHOLD_MS } from "../src/featureTimelineTiming.ts";

const ROOT = resolve(import.meta.dirname, "..");
const reactUrl = import.meta.resolve("react");
const reactDomServerUrl = import.meta.resolve("react-dom/server");

function makeDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function loadFeatureGanttModule() {
  const dir = makeDir("vs-hub141-gantt-");
  const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  const transpileTs = (name, outName = name.replace(/\.tsx?$/, ".mjs"), xform = (s) => s) => {
    const src = readFileSync(join(ROOT, "src", name), "utf8");
    const isTsx = name.endsWith(".tsx");
    const code = transformSync(name, src, { lang: isTsx ? "tsx" : "ts", ...(isTsx ? { jsx: { runtime: "classic" } } : {}) }).code;
    writeFileSync(join(dir, outName), (isTsx ? `import React from ${JSON.stringify(reactUrl)};\n` : "") + xform(code));
  };
  stub("react-hooks.mjs", `
    export * from ${JSON.stringify(reactUrl)};
    export const useMemo = (fn) => fn();
    export const useRef = (init) => ({ current: init });
    export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];
    export const useEffect = () => {};
    export const useLayoutEffect = () => {};
  `);
  stub("etTime.mjs", `export const etClock = () => ""; export const etDateTime = () => "";`);
  stub("demoFlag.mjs", `export const DEMO = false;`);
  stub("useSkin.mjs", `export const useSkin = () => false;`); // the old look, which these tests cover
  stub("userName.mjs", `export const getDeviceRole = () => "owner"; export const getLocalReadOnly = () => false;`);
  transpileTs("featureTimelineTiming.ts", "featureTimelineTiming.mjs", (c) =>
    c.replace(/from "\.\/([A-Za-z0-9_-]+)(?:\.ts)?"/g, 'from "./$1.mjs"')
     .replace(/from "\.\.\/server\/([A-Za-z0-9_.-]+)"/g, (_, m) => `from ${JSON.stringify(pathToFileURL(join(ROOT, "server", m)).href)}`),
  );
  transpileTs("featureTimelineLogic.ts", "featureTimelineLogic.mjs", (c) =>
    c.replace(/from "\.\/([A-Za-z0-9_-]+)(?:\.ts)?"/g, 'from "./$1.mjs"'),
  );
  transpileTs("FeatureGantt.tsx", "FeatureGantt.mjs", (c) =>
    c.replace(/from "react"/g, 'from "./react-hooks.mjs"')
     .replace(/from "\.\.\/server\/([A-Za-z0-9_.-]+)"/g, (_, m) => `from ${JSON.stringify(pathToFileURL(join(ROOT, "server", m)).href)}`)
     .replace(/from "\.\/([A-Za-z0-9_-]+)(?:\.ts)?"/g, 'from "./$1.mjs"'),
  );
  // Minimal stubs for anything imported transitively by FeatureGantt/featureTimelineLogic/Timing.
  for (const [f, body] of [
    ["shellV2Logic.mjs", "export const cockpitTrack = () => ({ slots: [] }); export const workWaitsOnOwner = () => false;"],
    ["timelineBoardLogic.mjs", "export const buildTimelineBoard = () => ({ lanes: [] }); export const NO_LANE_ID = '_nolane'; export const plainOwnerReason = (r) => r; export const reasonCodeOf = () => null;"],
    ["timelineBoardLayout.mjs", "export const foldQuiet = (rows) => ({ shown: rows, quiet: [] });"],
    ["attentionItems.mjs", "export const stalledReason = () => null; export const isCountedAttention = () => false; export const attentionItems = () => [];"],
    ["contextChipLogic.mjs", "export const messageSource = () => null;"],
    ["plainStatus.mjs", "export const plainReason = (r) => r;"],
  ]) {
    if (!(() => { try { readFileSync(join(dir, f)); return true; } catch { return false; } })()) {
      stub(f, body);
    }
  }
  return { dir, url: pathToFileURL(join(dir, "FeatureGantt.mjs")).href };
}

test("B1: feature with open ask and quiet/stalled worker stays waiting on owner (Go to Decide, not frozen/Ask what happened)", async (t) => {
  const now = Date.parse("2026-12-23T17:00:00Z");
  const quietTs = now - STALL_THRESHOLD_MS - 5 * 60_000;
  const iso = (ms) => new Date(ms).toISOString();
  const worker = {
    id: "rn-w1",
    status: "running",
    title: "Worker",
    createdAt: iso(now - 60 * 60_000),
    updatedAt: iso(quietTs),
    lastProgressAt: iso(quietTs),
    lastPromptAt: iso(quietTs - 60_000),
    labels: { team: "alpha", lane: "core", role: "worker", unit: "u1" },
    cwd: "/x",
  };
  const view = {
    team: { id: "alpha", name: "Alpha", lanes: [{ id: "core", name: "Core" }] },
    lanes: [{ lane: { id: "core", name: "Core" }, members: [{ agent: worker, kind: "worker", agentType: "implement", attention: null }] }],
    members: [{ agent: worker, kind: "worker", agentType: "implement", attention: null }],
  };
  const work = {
    workId: "w1",
    project: "alpha",
    lane: "core",
    state: "held",
    nextAction: "Ship auth flow",
    heldAt: iso(quietTs),
    dispatch: { attempts: [{ ts: iso(now - 50 * 60_000), outcome: "written", agentId: "rn-w1" }] },
  };
  const status = { projects: { alpha: { waveNumber: 1, kickoffCount: 1 } }, work: [work] };
  const timeline = buildFeatureTimeline({ status, projectId: "alpha", pending: [], views: [view], now });
  const row = timeline.shown.find((r) => r.key === "work:w1");
  assert.ok(row, "expected row work:w1 in timeline.shown");
  assert.equal(row.state, "needs-owner");

  const timing = buildFeatureTimelineTiming({
    timeline,
    status,
    projectId: "alpha",
    views: [view],
    now,
    history: null,
    workLog: [],
    lanes: [],
    pending: [],
  });
  const rowTiming = timing.rows["work:w1"];
  assert.ok(rowTiming, "expected timing entry for work:w1");
  // When an ask is open and the worker has gone quiet, rowTiming must NOT mark it frozen.
  assert.equal(rowTiming.frozenMs, null, `expected frozenMs=null for waiting-on-owner row, got ${rowTiming.frozenMs}`);
  // FeatureGantt must classify needs-owner as waiting even if a caller passes a non-null frozenMs.
  const ganttSrc = readFileSync(join(ROOT, "src", "FeatureGantt.tsx"), "utf8");
  const fnMatch = ganttSrc.match(/function categoryOfFeature\([\s\S]*?\n\}/);
  assert.ok(fnMatch, "found categoryOfFeature");
  const fnJs = transformSync("cat.ts", fnMatch[0], { lang: "ts" }).code;
  const categoryOfFeature = new Function("row", "t", `${fnJs}\nreturn categoryOfFeature(row, t);`);
  assert.equal(categoryOfFeature({ state: "needs-owner", stopped: false }, { frozenMs: 900_000 }), "waiting");
  assert.equal(categoryOfFeature({ state: "errored", stopped: false }, { frozenMs: 900_000 }), "frozen");
});

test("B2: planned row needing owner OK sends row.key that resolveTimelineDecideTarget resolves", async (t) => {
  const { resolveTimelineDecideTarget } = await (async () => {
    const dir = makeDir("vs-hub141-b2-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
    stub("react-hooks.mjs", `export * from ${JSON.stringify(reactUrl)};`);
    const src = readFileSync(join(ROOT, "src", "ShellV2Timeline.tsx"), "utf8");
    const code = transformSync("ShellV2Timeline.tsx", src, { lang: "tsx", jsx: { runtime: "classic" } }).code;
    // Extract only resolveTimelineDecideTarget to avoid stubbing the entire UI graph.
    const fnStart = code.indexOf("export function resolveTimelineDecideTarget(");
    const fnEnd = code.indexOf("\nexport ", fnStart + 10);
    assert.ok(fnStart >= 0 && fnEnd > fnStart, "found resolveTimelineDecideTarget");
    writeFileSync(join(dir, "resolve.mjs"), `
      const same = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
      const workWaitsOnOwner = (w) => w.state === "held";
      const attentionItems = () => [];
      const isCountedAttention = () => false;
      ${code.slice(fnStart, fnEnd)}
    `);
    return import(pathToFileURL(join(dir, "resolve.mjs")).href);
  })();

  const pending = [{ teamId: "Alpha", laneId: "Core", proposal: { id: "prop-1", status: "open", title: "Dark mode", promise: { spendingLimit: null } }, authorizationState: "none" }];
  const timeline = buildFeatureTimeline({
    status: { projects: { alpha: { waveNumber: 1, kickoffCount: 0 } }, work: [] },
    projectId: "alpha",
    pending,
    views: [{ team: { id: "Alpha", name: "Alpha", lanes: [{ id: "Core", name: "Core" }] }, members: [] }],
    now: Date.parse("2026-12-23T17:00:00Z"),
  });
  const planned = timeline.coming.find((c) => c.awaitingOwnerOk);
  assert.ok(planned, "expected a planned row awaiting owner OK");
  const resolved = resolveTimelineDecideTarget(
    { kind: "proposal", askId: planned.key, key: planned.key },
    { project: "alpha", openDecisions: [], pending, work: [], view: undefined, now: 1000 },
  );
  assert.equal(resolved, `proposal:alpha:Core:prop-1`, `planned.key=${planned.key} did not resolve`);
});

test("B3: ShellV2DirectionQueue proposal poll drops projects leaving views and clears/marks unknown on failed fetch", async (t) => {
  const src = readFileSync(join(ROOT, "src", "ShellV2DirectionQueue.tsx"), "utf8");
  // Load real useCockpitAttention with minimal stubs and execute the poll effect.
  const dir = makeDir("vs-hub141-b3-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  writeFileSync(join(dir, "react-hooks.mjs"), `
    export * from ${JSON.stringify(reactUrl)};
    let effects = [];
    export const __reset = () => { effects = []; };
    export const __flush = async () => { const list = effects; effects = []; for (const fn of list) fn(); await new Promise((r) => setTimeout(r, 10)); };
    export const useRef = (init) => ({ current: init });
    export const useMemo = (fn) => fn();
    export const useCallback = (fn) => fn;
    export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];
    export const useSyncExternalStore = (_sub, get) => get();
    export const useEffect = (fn) => { effects.push(fn); };
  `);
  const countsStore = `
    let counts = {};
    let status = "loading";
    let incomplete = null;
    let lastComplete = {};
    let readiness = {};
    export const getProposalCounts = () => counts;
    export const getProposalStatus = () => status;
    export const getProposalReadiness = () => readiness;
    export const setProposalCounts = (next) => { counts = next; };
    export const useProposalCounts = () => counts;
    export const setProposalStatus = (next) => { status = next; };
    export const useProposalStatus = () => status;
    export const registerProposalFetcher = () => () => {};
    export const useProposalLoadingActive = () => true;
    export const getUnreadyTeamIds = (ids) => ids.map((id) => id.toLowerCase()).filter((k) => readiness[k] !== "ready");
    export const useProposalUnreadyKey = (ids) => getUnreadyTeamIds(ids).join("|");
    export const buildIncompleteProjectSet = (proposalStatus, teamIds, unreadyKey) => {
      const out = new Set();
      if (proposalStatus === "error") for (const id of teamIds) { const k = id.toLowerCase(); if (k) out.add(k); }
      else if ((proposalStatus === "incomplete" || proposalStatus === "loading") && unreadyKey) for (const id of unreadyKey.split("|")) if (id) out.add(id);
      return out;
    };
    export const setProposalIncomplete = (next) => { incomplete = next; };
    export const useProposalIncomplete = () => incomplete;
    export const recordProposalComplete = (id, at = Date.now()) => { const k = id.toLowerCase(); if (!lastComplete[k] || at > lastComplete[k]) lastComplete[k] = at; };
    export const getProposalLastCompleteAt = (ids) => { let min = null; for (const id of ids) { const ts = lastComplete[id.toLowerCase()]; if (typeof ts !== "number") return null; min = min === null ? ts : Math.min(min, ts); } return min; };
    export const useProposalLastCompleteAt = (ids) => getProposalLastCompleteAt(ids);
    export const pruneProposalReadiness = (activeTeamIds) => {
      const keep = new Set(activeTeamIds.map((id) => id.toLowerCase()));
      for (const k of Object.keys(readiness)) if (!keep.has(k)) delete readiness[k];
      if (Object.keys(readiness).length === 0) status = "loading";
    };
    export const mergeProposalIncompleteForTeams = (ids, skippedByTeam, hasError, errorTeamIds = []) => {
      if (!ids.length) return;
      const errSet = new Set(errorTeamIds.map((t) => t.toLowerCase()));
      for (const id of ids) {
        const k = id.toLowerCase();
        readiness[k] = errSet.has(k) ? "error" : (skippedByTeam?.[id]?.length ? "incomplete" : "ready");
      }
      const hasAnyError = hasError || errSet.size > 0;
      const skippedLanes = Object.values(skippedByTeam ?? {}).flat();
      incomplete = skippedLanes.length > 0 ? { skippedLanes, skippedByTeam, lastCompleteAt: null } : null;
      status = hasAnyError ? "error" : skippedLanes.length > 0 ? "incomplete" : "ready";
    };
    export const __resetCounts = () => { counts = {}; status = "loading"; incomplete = null; lastComplete = {}; readiness = {}; };
  `;
  writeFileSync(join(dir, "proposalCounts.mjs"), countsStore);
  stub("shellV2AttentionCounts.mjs", "export const publishAttention = () => {};");
  stub("attentionItems.mjs", "export const isCountedAttention = () => true; export const matchesChatDecision = () => false; export const withoutChatDecisionMirrors = (x) => x;");
  stub("shellV2CockpitNeeds.mjs", "export const cockpitNeeds = () => []; export const cockpitNeedKinds = () => ({ offer: 0, attention: 0 }); export const usePublishedExtras = () => null;");
  stub("closedMirrors.mjs", "export const isClosedMirrorRef = () => false; export const offerSourceRefAmbiguity = () => ({ shared: new Set(), duplicateSummary: new Set() }); export const useClosedMirrorRefs = () => new Map(); export const useTeamLogs = () => new Map();");
  stub("chatAskStore.mjs", "export const buildLocalChatOffersByProject = () => new Map(); export const useOpenChatAsks = () => []; export const useChatAsksAuthoritative = () => false; export const useChatAsksOk = () => false; export const useChatAsksUnreadable = () => 0; export const useChatAsksUnreadableByProject = () => new Map(); export const setServerChatAsks = () => {}; export const resetServerChatAsksForTest = () => {};");
  writeFileSync(join(dir, "decideCounts.mjs"), transformSync("decideCounts.ts", readFileSync(join(ROOT, "src", "decideCounts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "\.\/([A-Za-z0-9_-]+)(?:\.ts)?"/g, 'from "./$1.mjs"'));
  stub("demoFlag.mjs", "export const DEMO = false;");
  stub("useSkin.mjs", `export const useSkin = () => false;`); // the old look, which these tests cover
  stub("demo.mjs", "export const demoLog = () => [];");
  stub("decideLink.mjs", "export const forgetRememberedChatAsk = () => {}; export const useRememberedChatAsks = () => new Map();");
  stub("decisionLogic.mjs", "export const ambiguousChatAskBases = () => new Set(); export const chatAskDismissKey = (id) => id; export const parseScopedChatAskId = (id) => ({ baseId: id }); export const scopedChatAskId = (id) => id;");
  stub("pinActions.mjs", "export const dismissedVersion = () => 0; export const isDecisionDismissed = () => false; export const setAmbiguousChatAskBases = () => {}; export const subscribeDismissed = () => () => {};");
  stub("paseo.mjs", "export const forgetAskSend = () => {};");
  stub("BoringDecisionDesk.mjs", "export const BoringDecisionDesk = () => null; export const useDecisionKnown = () => true; export const useDecisionScope = () => ({}); export const useOpenDecisions = () => [];");
  stub("BoringInbox.mjs", "export const BoringInbox = () => null; export const chatAskMembersForView = () => []; export const InboxChatDecisions = () => null; export const needsYouRows = () => [];");
  stub("DecisionCard.mjs", "export const DecisionCard = () => null;");
  stub("BoringProposalsWaiting.mjs", "export const hasWaitingProposalsOwner = () => false;");
  stub("proposalsWaiting.mjs", "export const isWaiting = () => true; export const parsePendingProposalsReply = (b) => ({ items: b?.items ?? [], complete: b?.complete !== false, skippedLanes: b?.skippedLanes ?? [] });");
  stub("skyZonesLogic.mjs", "export const skyZonesFor = () => ({ overlord: { member: null } });");
  stub("userName.mjs", "export const useDeviceRole = () => 'owner'; export const useLocalReadOnly = () => false;");
  stub("boringFolders.mjs", "export const isViewAsleep = () => false;");
  stub("contextChipLogic.mjs", "export const messageSource = () => null;");
  const qCode = transformSync("ShellV2DirectionQueue.tsx", src, { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
    .replace(/from "react"/g, 'from "./react-hooks.mjs"')
    .replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"');
  writeFileSync(join(dir, "ShellV2DirectionQueue.mjs"), qCode);

  const hooks = await import(pathToFileURL(join(dir, "react-hooks.mjs")).href);
  const pc = await import(pathToFileURL(join(dir, "proposalCounts.mjs")).href);
  const { useCockpitAttention } = await import(pathToFileURL(join(dir, "ShellV2DirectionQueue.mjs")).href);

  const prevFetch = globalThis.fetch;
  const prevWin = globalThis.window;
  globalThis.window = { setInterval: () => 0, clearInterval: () => {} };
  try {
    pc.__resetCounts();
    let failAlpha = false;
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes("teamId=alpha") && failAlpha) throw new Error("network down");
      return { ok: true, json: async () => ({ ok: true, items: [{ id: 1 }, { id: 2 }] }) };
    };
    const v = (id) => ({ team: { id, name: id, lanes: [] }, members: [] });

    // Step 1: alpha and beta both succeed -> 2 each.
    hooks.__reset();
    useCockpitAttention([v("alpha"), v("beta")], true, []);
    await hooks.__flush();
    assert.deepEqual(pc.getProposalCounts(), { alpha: 2, beta: 2 });

    // Step 2: beta leaves views -> beta must be dropped from counts AND readiness.
    hooks.__reset();
    useCockpitAttention([v("alpha")], true, []);
    await hooks.__flush();
    assert.deepEqual(pc.getProposalCounts(), { alpha: 2 }, "project leaving views must be dropped from proposalCounts");
    assert.deepEqual(pc.getProposalReadiness(), { alpha: "ready" }, "project leaving views must be dropped from readiness");

    // Step 3: alpha fetch fails -> must not keep stale count as current; status becomes error; incomplete=true formats 0 known as "—" (lower-bound contract).
    failAlpha = true;
    hooks.__reset();
    useCockpitAttention([v("alpha")], true, []);
    await hooks.__flush();
    assert.equal(pc.getProposalCounts().alpha, undefined, "failed fetch must not present stale proposal count as current");
    assert.equal(pc.getProposalStatus(), "error");
    hooks.__reset();
    const res = useCockpitAttention([v("alpha")], true, []);
    assert.equal(res.incomplete, true, "error proposal status must set incomplete=true");
    assert.equal(res.total, 0, "0 known items when proposals failed");
    const dc = await import(pathToFileURL(join(dir, "decideCounts.mjs")).href);
    assert.equal(dc.formatDecideCount(res.total, res.unreadable, res.incomplete), "—", "0 known + incomplete must format as em-dash (—)");
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.window = prevWin;
  }
});

test("B4: read-only device gets no answer controls on BoringDecisionDesk", async (t) => {
  const dir = makeDir("vs-hub141-b4-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  globalThis.__b4Role = "owner";
  globalThis.__b4ReadOnly = true;
  stub("ContextChip.mjs", "export const ContextChip = () => null;");
  stub("decideLink.mjs", `export const OPEN_DECIDE_EVENT = "vs:open-decide"; export const SHOW_DECIDE_EVENT = "vs:show-decide"; export const openDecideAt = () => {}; export const consumePendingDecideOpen = () => false; export const requestDecideHeadingFocus = () => {}; export const clearDecideTarget = () => {}; export const consumeDecideHeadingFocus = () => false; export const forgetRememberedChatAsk = () => {}; export const useRememberedChatAsks = () => new Map(); export const useDecideTarget = () => ({ askId: null, seq: 0, chatAsk: null, focusHeadingSeq: 0 });`);
  stub("decideCounts.mjs", `export const computeDecideCounts = ({ decisions, decisionsKnown }) => ({ proposalTotal: 0, total: decisionsKnown ? decisions.length : null, unreadableCount: 0, byProject: new Map(), asleepCount: 0, asleepOldestTs: null, awakeDecisions: decisions, asleepDecisions: [], unloggedChatOffersByProject: new Map() }); export const decideHeadingLabel = (t) => t + " asks need you"; export const isDecideCountDash = (c, u = 0) => c === null || (u > 0 && c === 0); export const formatDecideCount = (c, u = 0) => c === null ? "—" : u > 0 ? (c > 0 ? c + "+" : "—") : String(c); export const unreadableChatsCopy = (n) => n + " chat" + (n === 1 ? "" : "s") + " could not be read, so there may be more.";`);
  stub("BoringInbox.mjs", `export const InboxChatDecisions = () => null; export const chatAskMembersForView = () => []; export const openNeedsYouRow = () => {}; export const needsYouReason = () => ""; export const RECENT_DONE_VISIBLE = 8; export const recentDone = () => []; export const isDecisionAnswerLog = () => false; export const formatDecisionAnswerText = (s) => String(s ?? "");`);
  stub("DecisionCard.mjs", `export const DecisionCard = () => null;`);
  stub("pinActions.mjs", `export const dismissDecision = () => {}; export const dismissedVersion = () => 0; export const isDecisionDismissed = () => false; export const setAmbiguousChatAskBases = () => {}; export const subscribeDismissed = () => () => {};`);
  stub("paseo.mjs", `export const clearNeedsYou = () => {}; export const forgetAskSend = () => {}; export const getAskSendIds = () => []; export const getAskSendState = () => null; export const getPaseoState = () => ({ agents: new Map() }); export const sendMessage = async () => ({}); export const sendAskMessage = async () => {}; export const retryAskSend = async () => {}; export const useAskSendState = () => null;`);
  stub("userName.mjs", `export const getDeviceRole = () => globalThis.__b4Role; export const getLocalReadOnly = () => globalThis.__b4ReadOnly;`);
  stub("BoringProposalsWaiting.mjs", "export const BoringProposalsWaiting = () => null;");
  stub("PhoneActionConfirmation.mjs", "export const PhoneActionConfirmation = () => null; export const useGrantKeyGuard = () => ({});");
  stub("proposalCounts.mjs", "export const useProposalCounts = () => ({}); export const setProposalCounts = () => {}; export const useProposalStatus = () => 'ready'; export const setProposalStatus = () => {}; export const useProposalIncomplete = () => null; export const setProposalIncomplete = () => {}; export const recordProposalComplete = () => {}; export const getProposalLastCompleteAt = () => null; export const useProposalLastCompleteAt = () => null; export const mergeProposalIncompleteForTeams = () => {}; export const useProposalUnreadyKey = () => ''; export const buildIncompleteProjectSet = () => new Set();");
  stub("chatAskStore.mjs", "export const buildLocalChatOffersByProject = () => new Map(); export const useOpenChatAsks = () => []; export const useChatAsksAuthoritative = () => false; export const useChatAsksOk = () => false; export const useChatAsksUnreadable = () => 0; export const useChatAsksUnreadableByProject = () => new Map(); export const setServerChatAsks = () => {}; export const resetServerChatAsksForTest = () => {};");
  stub("chatContext.mjs", "export const openContextAnswer = () => {};");
  stub("contextChipLogic.mjs", "export const messageSource = () => null; export const messageSourceRef = () => undefined; export const decodeChatTransfer = () => null; export const encodeChatTransfer = (x) => x;");
  stub("demoFlag.mjs", "export const DEMO = false;");
  stub("useSkin.mjs", `export const useSkin = () => false;`); // the old look, which these tests cover
  stub("demo.mjs", "export const demoLog = () => [];");
  stub("attentionItems.mjs", `export const formatAge = () => "1m"; export const isCountedAttention = () => true; export const matchesChatDecision = () => false; export const withoutChatDecisionMirrors = (rows) => rows;`);
  stub("shellV2RightStackLogic.mjs", "export const rightStackDecisions = () => [];");
  stub("etTime.mjs", "export const etDateTime = () => ''; export const etClock = () => '';");
  stub("teams.mjs", `export const isHubLane = () => false; export const isTeamAsleep = () => false; export const refreshTeams = async () => true;`);
  stub("boringLocation.mjs", `export const laneCode = () => ''; export const laneDisplayName = (_t, id) => id;`);
  stub("pins.mjs", `export const isHubPin = () => false; export const pinsForSquad = () => ({ pinned: [], done: [] }); export const isLive = () => false; export const liveBuddyId = () => null; export const quickBugsChipState = () => ({ pin: null, leadRunning: false, needsYou: 0 });`);
  stub("skyZonesLogic.mjs", "export const skyZonesFor = () => ({ overlord: { member: null } });");
  stub("ui.mjs", `export const cleanTitle = (t) => String(t ?? "").trim();`);
  stub("boringFolders.mjs", "export const isViewAsleep = () => false;");
  writeFileSync(join(dir, "decisionFilter.mjs"), transformSync("decisionFilter.ts", readFileSync(join(ROOT, "src", "decisionFilter.ts"), "utf8"), { lang: "ts" }).code.replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));
  writeFileSync(join(dir, "shellV2CockpitNeeds.mjs"), transformSync("shellV2CockpitNeeds.ts", readFileSync(join(ROOT, "src", "shellV2CockpitNeeds.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`).replace(/from "\.\/(\w+)\.ts"/g, (_m, n) => `from "./${n}.mjs"`));
  writeFileSync(join(dir, "decisionLogic.mjs"), transformSync("decisionLogic.ts", readFileSync(join(ROOT, "src", "decisionLogic.ts"), "utf8"), { lang: "ts" }).code.replace("./contextChipLogic.ts", "./contextChipLogic.mjs"));
  writeFileSync(join(dir, "CardPayloadLine.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + transformSync("CardPayloadLine.tsx", readFileSync(join(ROOT, "src", "CardPayloadLine.tsx"), "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`));
  writeFileSync(join(dir, "inboxCardType.mjs"), transformSync("inboxCardType.ts", readFileSync(join(ROOT, "src", "inboxCardType.ts"), "utf8"), { lang: "ts" }).code);
  writeFileSync(join(dir, "proposalApplyLogic.mjs"), transformSync("proposalApplyLogic.ts", readFileSync(join(ROOT, "src", "proposalApplyLogic.ts"), "utf8"), { lang: "ts" }).code);
  writeFileSync(join(dir, "proposalsWaiting.mjs"), transformSync("proposalsWaiting.ts", readFileSync(join(ROOT, "src", "proposalsWaiting.ts"), "utf8"), { lang: "ts" }).code);
  writeFileSync(join(dir, "drafts.mjs"), transformSync("drafts.ts", readFileSync(join(ROOT, "src", "drafts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`));
  writeFileSync(join(dir, "decisionDrafts.mjs"), transformSync("decisionDrafts.ts", readFileSync(join(ROOT, "src", "decisionDrafts.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`).replace(/from "\.\/drafts(?:\.ts)?"/, 'from "./drafts.mjs"'));
  writeFileSync(join(dir, "closedMirrors.mjs"), transformSync("closedMirrors.ts", readFileSync(join(ROOT, "src", "closedMirrors.ts"), "utf8"), { lang: "ts" }).code.replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`));
  const ddSrc = readFileSync(join(ROOT, "src", "BoringDecisionDesk.tsx"), "utf8");
  const ddCode = transformSync("BoringDecisionDesk.tsx", ddSrc, { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
    .replace(/from "react"/g, `from ${JSON.stringify(reactUrl)}`)
    .replace(/from "\.\.\/server\/token-flag-text\.mjs"/, `from ${JSON.stringify(pathToFileURL(join(ROOT, "server", "token-flag-text.mjs")).href)}`)
    .replace(/from "\.\/(\w+)"/g, (_m, n) => `from "./${n}.mjs"`);
  writeFileSync(join(dir, "BoringDecisionDesk.mjs"), ddCode);

  const { BoringDecisionDesk, refreshDecisions, resetDecisionStoreForTest } = await import(pathToFileURL(join(dir, "BoringDecisionDesk.mjs")).href);
  const React = (await import("react")).default;
  const item = {
    id: "ny-ro-1",
    squad: "alpha",
    squadName: "Alpha",
    lane: "core",
    askerId: "rn-lead",
    asker: { id: "rn-lead", title: "Lead", live: true },
    ask: "Ship v2?",
    decides: "Release timing",
    lean: "Ship now",
    alts: ["Wait"],
    kind: "yesno",
    ts: 1000,
  };
  const offscreen = { ...item, id: "ny-ro-off", kind: "offscreen" };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === "/__vibesquad/decisions") {
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [item, offscreen] }) };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    resetDecisionStoreForTest();
    await refreshDecisions();
    const views = [{ team: { id: "alpha", name: "Alpha", lanes: [] }, lanes: [], members: [] }];
    const html = renderToStaticMarkup(React.createElement(BoringDecisionDesk, {
      views,
      now: 2000,
      scope: { overrides: {}, updateOverrides: () => {}, pills: { all: [], active: [], onHold: [] }, visibleItems: [item, offscreen], waitingProposals: 0, totalProposals: 0, proposalCounts: {} },
    }));
    assert.match(html, /Ship v2\?/, "read-only device still sees the question");
    assert.doesNotMatch(html, /data-testid="boring-decision-lean-ny-ro-1"/, "read-only device must not get Lean button");
    assert.doesNotMatch(html, /data-testid="boring-decision-alt-ny-ro-1-0"/, "read-only device must not get Alt button");
    assert.doesNotMatch(html, /data-testid="boring-decision-not-ny-ro-1"/, "read-only device must not get Not button");
    assert.doesNotMatch(html, /data-testid="boring-decision-input-ny-ro-1"/, "read-only device must not get reply input");
    assert.doesNotMatch(html, /data-testid="boring-decision-done-ny-ro-off"/, "read-only device must not get Mark done button");
    assert.doesNotMatch(html, /data-testid="boring-decision-dismiss-ny-ro-off"/, "read-only device must not get Dismiss button");
    assert.doesNotMatch(html, /boring-waiver-new/, "read-only device must not get New waiver button");
    assert.doesNotMatch(html, /data-testid="boring-decision-bar"/, "read-only device must not get sticky Send bar");
  } finally {
    globalThis.fetch = prevFetch;
    resetDecisionStoreForTest();
    delete globalThis.__b4Role;
    delete globalThis.__b4ReadOnly;
  }
});
