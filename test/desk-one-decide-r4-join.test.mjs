import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { transformSync } from "rolldown/utils";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import {
  ambiguousChatAskBases,
  approvalText,
  chatAskDismissKey,
  chatDecisionStates,
  decisionCardId,
  parseDecision,
  scopedChatAskId,
} from "../src/decisionLogic.ts";
import {
  forgetRememberedChatAsk,
  getRememberedChatAsks,
  rememberChatAsk,
  resetRememberedChatAsksForTest,
} from "../src/decideLink.ts";

const ROOT = process.cwd();
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

const REGISTRY = {
  folders: [],
  teams: [
    {
      id: "alpha",
      name: "Alpha",
      color: "#8b5cf6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "main", name: "Main", code: "mn" },
      ],
    },
    {
      id: "beta",
      name: "Beta",
      color: "#3b82f6",
      paths: [],
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "build", name: "Build", code: "bd" },
      ],
    },
  ],
};

const FENCE_BODY = "summary: Ship shared cache?\ndecides: Whether both teams enable cache\ndo: Ship it\nalt: Hold";
const FENCE = "```vs:decision\n" + FENCE_BODY + "\n```";
const BASE_ID = decisionCardId("rn-any", parseDecision(FENCE_BODY));
const ALPHA_ASK_ID = scopedChatAskId(BASE_ID, "alpha");
const BETA_ASK_ID = scopedChatAskId(BASE_ID, "beta");

function withDomStorage(fn) {
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  try {
    return fn(store);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
}

const commonRoutes = (agents, timelines, extra = []) => [
  ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
  ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
  ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
  ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
  ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
  [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
  [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
  ["**/__vibesquad/bugs/hits*", (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
  ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({
    json: {
      ok: true,
      projects: { alpha: { currentWave: 1, kickoffCount: 0, held: false }, beta: { currentWave: 1, kickoffCount: 0, held: false } },
      work: [],
    },
  })],
  ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
  ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
  ...extra,
  [/\/__vibesquad\/runner\/agents\/([^/]+)\/timeline\?/, (r) => {
    const id = decodeURIComponent(r.request().url().match(/\/agents\/([^/]+)\/timeline/)?.[1] ?? "");
    const list = typeof timelines === "function" ? timelines(id) : (timelines[id] ?? []);
    return r.fulfill({ json: { entries: list, hasOlder: false } });
  }],
];

// ─── (a) Phone: Open in Decide with project-scoped ask id ────────────────────
test("r4 (a) phone: Open in Decide from beta worker chat lands on beta ask only and answering leaves alpha open", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    { id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "hub", role: "lead" } },
    { id: "lead-beta", title: "Beta Lead", status: "idle", provider: "codex", cwd: "/workspace/beta", labels: { team: "beta", lane: "hub", role: "lead" } },
    { id: "rn-worker-alpha", title: "Alpha Worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
    { id: "rn-worker-beta", title: "Beta Worker", status: "idle", provider: "codex", cwd: "/workspace/beta", labels: { team: "beta", lane: "build", role: "worker" } },
  ];
  const timelines = {
    "rn-worker-alpha": [{ item: { type: "assistant_message", text: FENCE }, timestamp: "2026-12-23T10:00:00.000Z", seqStart: 1 }],
    "rn-worker-beta": [{ item: { type: "assistant_message", text: FENCE }, timestamp: "2026-12-23T10:01:00.000Z", seqStart: 1 }],
  };
  const sends = [];

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?riff=1&calm=1&team=beta&agent=rn-worker-beta`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: commonRoutes(agents, timelines, [
        [/\/__vibesquad\/runner\/agents\/([^/]+)\/input/, async (r) => {
          const id = decodeURIComponent(r.request().url().match(/\/agents\/([^/]+)\/input/)?.[1] ?? "");
          const body = r.request().postDataJSON();
          sends.push({ id, body });
          return r.fulfill({ json: { ok: true } });
        }],
      ]),
    });

    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    const card = page.getByTestId("decision-card-inline").filter({ hasText: "Ship shared cache?" });
    await card.waitFor({ timeout: 10_000 });
    assert.equal(await card.getAttribute("data-ask-id"), BETA_ASK_ID);

    await card.getByTestId(`decision-jump-${BETA_ASK_ID}`).click();

    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("phone-worker-head").isVisible(), false);

    const betaCard = page.locator(`[data-ask-id="${BETA_ASK_ID}"][data-targeted="true"]`);
    await betaCard.waitFor({ timeout: 10_000 });
    const alphaCard = page.locator(`[data-ask-id="${ALPHA_ASK_ID}"]`);
    await alphaCard.waitFor({ timeout: 10_000 });
    assert.equal(await alphaCard.getAttribute("data-targeted"), null, "alpha ask must not be targeted");

    // Answer beta's ask only.
    await betaCard.getByTestId(`decide-chat-lean-${BETA_ASK_ID}`).click();
    await betaCard.waitFor({ state: "detached", timeout: 10_000 });

    assert.equal(sends.length, 1, "only one send issued");
    assert.equal(sends[0].id, "rn-worker-beta", "only beta worker received the answer");
    assert.equal(await alphaCard.isVisible(), true, "alpha identical ask stays open");
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "1 ask needs you");
  });
});

// ─── (b) Lost response -> Retry on Timeline.tsx failed bubble -> Send again ──
test("r4 (b) browser: lost response -> Retry on Timeline.tsx failed bubble -> Send again on Decide shares one clientMsgId and answers once", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    { id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "hub", role: "lead" } },
    { id: "rn-worker-b", title: "Alpha Worker B", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
  ];
  const timelines = {
    "rn-worker-b": [{ item: { type: "assistant_message", text: FENCE }, timestamp: "2026-12-23T10:05:00.000Z", seqStart: 1 }],
  };
  const attempts = [];
  let failUntil = 2; // attempts 1 & 2 lose their response; attempt 3 succeeds.
  // Note: HTTP 502 triggers runnerSend's built-in 2s transport retry with the same clientMsgId;
  // HTTP 500 returns immediately to the UI so Decide -> Timeline Retry -> Decide "Send again" each trigger 1 POST.

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?riff=1&calm=1&team=alpha&agent=rn-worker-b`,
      contextOptions: { viewport: { width: 390, height: 844 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: commonRoutes(agents, timelines, [
        [/\/__vibesquad\/runner\/agents\/([^/]+)\/input/, async (r) => {
          const id = decodeURIComponent(r.request().url().match(/\/agents\/([^/]+)\/input/)?.[1] ?? "");
          const body = r.request().postDataJSON();
          attempts.push({ id, clientMsgId: body?.clientMsgId, text: body?.text });
          if (attempts.length <= failUntil) {
            return r.fulfill({ status: 500, json: { error: "response lost" } });
          }
          return r.fulfill({ json: { ok: true } });
        }],
      ]),
    });

    // Jump from worker chat to Decide (keeps SPA state alive so Timeline.tsx and Decide share in-memory pending/askSends).
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    const inlineCard = page.getByTestId("decision-card-inline").filter({ hasText: "Ship shared cache?" });
    await inlineCard.waitFor({ timeout: 10_000 });
    await inlineCard.getByTestId(`decision-jump-${ALPHA_ASK_ID}`).click();

    // Attempt 1: send from Decide -> loses response -> "Send again" appears.
    const askCard = page.getByTestId(`decide-chat-ask-${ALPHA_ASK_ID}`);
    await askCard.waitFor({ timeout: 10_000 });
    await askCard.getByTestId(`decide-chat-lean-${ALPHA_ASK_ID}`).click();
    await askCard.getByTestId(`decide-chat-retry-${ALPHA_ASK_ID}`).waitFor({ timeout: 10_000 });
    assert.equal(attempts.length, 1);

    // Go back to worker chat where Timeline.tsx renders the real failed bubble, and press Retry!
    await page.goBack();
    await page.getByTestId("phone-worker-head").waitFor({ timeout: 10_000 });
    const failedBubble = page.getByTestId("tl-pending-failed");
    await failedBubble.waitFor({ timeout: 10_000 });
    await failedBubble.getByRole("button", { name: "Retry" }).click();
    // Wait for attempt 2 to reject and return to failed state.
    await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="tl-pending-failed"]')), null, { timeout: 10_000 });
    await page.waitForTimeout(150);
    assert.equal(attempts.length, 2, "Timeline Retry triggered attempt 2");

    // Go forward to Decide and press "Send again" for attempt 3 (succeeds).
    await page.goForward();
    await askCard.waitFor({ timeout: 10_000 });
    await askCard.getByTestId(`decide-chat-retry-${ALPHA_ASK_ID}`).click();
    await askCard.waitFor({ state: "detached", timeout: 10_000 });

    assert.equal(attempts.length, 3, "exactly 3 runner attempts");
    const ids = new Set(attempts.map((a) => a.clientMsgId));
    assert.equal(ids.size, 1, `expected one shared clientMsgId across all attempts, got ${JSON.stringify(attempts.map((a) => a.clientMsgId))}`);
    assert.ok(attempts[0].clientMsgId, "clientMsgId must be non-empty");
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "0 asks need you");
  });
});

// ─── (c) Remembered asks & prepared sends dropped; repeat wording sendable ───
test("r4 (c) unit: forgetAskSend drops prepared send, forgetRememberedChatAsk respects sourceRef, chatDecisionStates keeps new repeat ask open", async () => {
  resetRememberedChatAsksForTest();
  const ref1 = "message:rn-alpha/2026-12-23T10:00:00.000Z";
  const ref2 = "message:rn-alpha/2026-12-23T10:10:00.000Z";
  const d = parseDecision(FENCE_BODY);
  const base = decisionCardId("rn-alpha", d);
  const canonical = scopedChatAskId(base, "alpha");

  // 1. chatDecisionStates must NOT carry answered:true from t1 onto a new choice ask t2 with identical wording.
  const states = chatDecisionStates("rn-alpha", [
    { timestamp: "2026-12-23T10:00:00.000Z", item: { type: "assistant_message", text: FENCE } },
    { timestamp: "2026-12-23T10:02:00.000Z", item: { type: "user_message", text: approvalText(d) } },
    { timestamp: "2026-12-23T10:10:00.000Z", item: { type: "assistant_message", text: FENCE } },
  ]);
  const newest = states.find((s) => s.sourceRef === ref2);
  const oldest = states.find((s) => s.sourceRef === ref1);
  assert.equal(oldest?.answered, true, "first occurrence answered");
  assert.equal(newest?.answered, false, "new occurrence with same wording must be unanswered");

  // 2. forgetRememberedChatAsk with sourceRef never drops a newer remembered ask.
  rememberChatAsk({
    agentId: "rn-alpha", agentTitle: "Alpha", projectId: "alpha", projectName: "Alpha",
    offer: { ...d, id: canonical, sourceRef: ref2 },
  });
  forgetRememberedChatAsk(canonical, ref1);
  assert.equal(getRememberedChatAsks().has(canonical), true, "older ref must not drop newer remembered ask");
  forgetRememberedChatAsk(canonical, ref2);
  assert.equal(getRememberedChatAsks().has(canonical), false, "matching ref drops remembered ask");

  // 3. forgetAskSend removes failed prepared send from askSends & retryableSends so it can never be resent.
  const dir = mkdtempSync(join(tmpdir(), "vs-paseo-r4c-"));
  const reactUrl = import.meta.resolve("react");
  const stub = (name, body) => writeFileSync(join(dir, name), `import React from ${JSON.stringify(reactUrl)};\n${body}\n`);
  try {
    const sent = [];
    globalThis.__r4cRunnerSend = async (agentId, text, opts) => {
      sent.push({ agentId, text, clientMsgId: opts?.clientMsgId });
      throw new Error("boom");
    };
    stub("attentionItems.mjs", "export const applyLabelsOptimistic = async () => {};");
    stub("attentionLocal.mjs", "export const clearUnreadLocal = () => {}; export const dismissLocal = () => {}; export const markUnreadLocal = () => {}; export const subscribeAttentionLocal = () => () => {};");
    stub("spawn-env.mjs", "export const runnerSpawnRequest = (r) => r;");
    stub("runnerBridge.mjs", "export const isRunnerDefinitelyRejected = (err) => Boolean(err?.definitelyRejected); export const isRunnerId = (id) => String(id).startsWith('rn-'); export const runnerArchive = async () => ({ archivedAt: '' }); export const runnerCancel = async () => {}; export const runnerFetchAgent = async () => null; export const runnerListArchived = async () => []; export const runnerQueryArchived = async () => ({ agents: [], total: 0, hasMore: false }); export const runnerSend = (...a) => globalThis.__r4cRunnerSend(...a); export const runnerSpawn = async () => ({}); export const runnerUpdate = async () => {}; export const runnerStatusLoaded = Promise.resolve(); export const startRunnerBridge = () => {}; export const onRunnerStatusChange = () => {}; export const noteLocalUpsert = () => {}; export const noteLocalRemove = () => {}; export const setOptimisticConfig = () => {}; export const clearOptimisticConfig = () => {};");
    stub("teams.mjs", "export const refreshTeams = async () => {}; export const retiredLeadTitle = () => '';");
    stub("antigravity.mjs", "export const normalizeProviderUsage = (x) => x; export const runnerUsageToQuota = (x) => x;");
    stub("paseoProviders.mjs", "export const loadRunnerUsage = async () => [];");
    stub("userName.mjs", "export const LEGACY_NEEDS_LABEL = 'needs-you-legacy'; export const LEGACY_NEEDS_UNTIL = 'needs-you-until-legacy'; export const LEGACY_NEEDS_REASON = 'needs-you-reason-legacy';");
    stub("token-flag-text.mjs", "export const ownerNeedsYouOf = () => null;");
    stub("demoFlag.mjs", "export const DEMO = false; export const isDemoFailSend = () => false;");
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
    paseo.resetAskSendsForTest();

    const key1 = chatAskDismissKey(canonical, ref1);
    const key2 = chatAskDismissKey(canonical, ref2);
    await assert.rejects(paseo.sendAskMessage(key1, "rn-alpha", "Approved: Ship it. Go ahead."), /boom/);
    const oldId = paseo.getAskSendState(key1)?.clientMsgId;
    assert.ok(oldId);
    assert.deepEqual(paseo.getAskSendIds(), [key1]);

    // Closing/dismissing drops prepared send and disables retrySend on the old bubble.
    paseo.forgetAskSend(key1);
    assert.equal(paseo.getAskSendState(key1), null);
    assert.deepEqual(paseo.getAskSendIds(), []);
    await paseo.retrySend(oldId);
    await paseo.retryAskSend(key1);
    assert.equal(sent.length, 1, "forgotten prepared send cannot be resent");

    // A new ask with the same wording gets a brand-new clientMsgId.
    await assert.rejects(paseo.sendAskMessage(key2, "rn-alpha", "Approved: Ship it. Go ahead."), /boom/);
    const newId = paseo.getAskSendState(key2)?.clientMsgId;
    assert.ok(newId);
    assert.notEqual(newId, oldId, "new ask gets a new clientMsgId");
  } finally {
    delete globalThis.__r4cRunnerSend;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("r4 (c) browser: after answering first chat ask, a new ask with same wording from same project is listed and sendable with a new clientMsgId", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    { id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "hub", role: "lead" } },
    { id: "rn-worker-a", title: "Alpha Worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
  ];
  let timelineEntries = [
    { item: { type: "assistant_message", text: FENCE }, timestamp: "2026-12-23T11:00:00.000Z", seqStart: 1 },
  ];
  const sends = [];

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?riff=1&calm=1&team=alpha&view=decisions`,
      contextOptions: { viewport: { width: 1280, height: 800 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.__vsEmit = null;
        window.EventSource = class { constructor(){ window.__vsEmit = (d) => this.onmessage?.({ data: JSON.stringify(d) }); setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: commonRoutes(agents, (id) => (id === "rn-worker-a" ? timelineEntries : []), [
        [/\/__vibesquad\/runner\/agents\/([^/]+)\/input/, async (r) => {
          const body = r.request().postDataJSON();
          sends.push({ clientMsgId: body?.clientMsgId, text: body?.text });
          return r.fulfill({ json: { ok: true } });
        }],
      ]),
    });

    const card = page.getByTestId(`decide-chat-ask-${ALPHA_ASK_ID}`);
    await card.waitFor({ timeout: 10_000 });
    await card.getByTestId(`decide-chat-lean-${ALPHA_ASK_ID}`).click();
    await card.waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(sends.length, 1);

    // Worker echoes reply to ask 1 and posts a brand-new ask 2 with the EXACT SAME wording!
    timelineEntries = [
      { item: { type: "assistant_message", text: FENCE }, timestamp: "2026-12-23T11:00:00.000Z", seqStart: 1 },
      { item: { type: "user_message", text: approvalText(parseDecision(FENCE_BODY)) }, timestamp: "2026-12-23T11:01:00.000Z", seqStart: 2 },
      { item: { type: "assistant_message", text: FENCE }, timestamp: "2026-12-23T11:05:00.000Z", seqStart: 3 },
    ];
    await page.evaluate(() => window.__vsEmit?.({ kind: "timeline", agentId: "rn-worker-a", seq: 3, type: "assistant_message" }));

    await card.waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "1 ask needs you");
    await card.getByTestId(`decide-chat-lean-${ALPHA_ASK_ID}`).click();
    await card.waitFor({ state: "detached", timeout: 10_000 });

    assert.equal(sends.length, 2, "second identical ask sent cleanly");
    assert.notEqual(sends[1].clientMsgId, sends[0].clientMsgId, "second ask must use a new clientMsgId");
  });
});

// ─── (d) Legacy unscoped dismissal when two projects share the same ask ──────
test("r4 (d) unit + browser: legacy unscoped dismissal hides neither ask when two projects share it; scoped dismiss hides only one", { skip, timeout: 120_000 }, async (t) => {
  // Unit check of ambiguousChatAskBases + isDecisionDismissed.
  assert.deepEqual([...ambiguousChatAskBases([{ baseId: BASE_ID, scope: "alpha" }])], []);
  assert.deepEqual([...ambiguousChatAskBases([{ baseId: BASE_ID, scope: "alpha" }, { baseId: BASE_ID, scope: "beta" }])], [BASE_ID]);

  const dir = mkdtempSync(join(tmpdir(), "vs-pin-r4d-"));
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
    stub("coordinator-profiles.mjs", "export const inheritedCoordinatorProfile = () => null;");
    writeFileSync(join(dir, "decisionLogic.mjs"), transformSync("decisionLogic.ts", readFileSync(join(ROOT, "src", "decisionLogic.ts"), "utf8"), { lang: "ts" }).code.replace("./contextChipLogic.ts", "./contextChipLogic.mjs"));
    stub("contextChipLogic.mjs", "export const decodeChatTransfer = () => null; export const encodeChatTransfer = (t) => t; export const messageSource = () => null; export const messageSourceRef = () => undefined;");
    writeFileSync(join(dir, "pin-ideas.mjs"), readFileSync(join(ROOT, "server", "pin-ideas.mjs"), "utf8"));
    writeFileSync(join(dir, "pinActions.mjs"), transformSync("pinActions.ts", readFileSync(join(ROOT, "src", "pinActions.ts"), "utf8"), { lang: "ts" }).code.replace(/from "\.\.\/server\/([^"]+)\.mjs"/g, 'from "./$1.mjs"').replace(/from "\.\/([A-Za-z0-9_-]+)"/g, 'from "./$1.mjs"'));
    const pinActions = await import(pathToFileURL(join(dir, "pinActions.mjs")).href);

    withDomStorage((store) => {
      store.set("vibesquad.decisionDismissed", JSON.stringify([BASE_ID]));
      pinActions.resetDismissedCards();
      pinActions.setAmbiguousChatAskBases([BASE_ID]);
      assert.equal(pinActions.isDecisionDismissed(ALPHA_ASK_ID), false, "ambiguous legacy dismissal must show alpha");
      assert.equal(pinActions.isDecisionDismissed(BETA_ASK_ID), false, "ambiguous legacy dismissal must show beta");
      pinActions.dismissDecision(ALPHA_ASK_ID);
      assert.equal(pinActions.isDecisionDismissed(ALPHA_ASK_ID), true, "explicit scoped dismissal hides alpha");
      assert.equal(pinActions.isDecisionDismissed(BETA_ASK_ID), false, "beta stays visible");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Browser check: legacy unscoped dismissal in localStorage while both alpha & beta have that exact ask.
  const agents = [
    { id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "hub", role: "lead" } },
    { id: "lead-beta", title: "Beta Lead", status: "idle", provider: "codex", cwd: "/workspace/beta", labels: { team: "beta", lane: "hub", role: "lead" } },
    { id: "rn-worker-alpha", title: "Alpha Worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
    { id: "rn-worker-beta", title: "Beta Worker", status: "idle", provider: "codex", cwd: "/workspace/beta", labels: { team: "beta", lane: "build", role: "worker" } },
  ];
  const timelines = {
    "rn-worker-alpha": [{ item: { type: "assistant_message", text: FENCE }, timestamp: "2026-12-23T12:00:00.000Z", seqStart: 1 }],
    "rn-worker-beta": [{ item: { type: "assistant_message", text: FENCE }, timestamp: "2026-12-23T12:00:00.000Z", seqStart: 1 }],
  };

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?riff=1&calm=1&team=alpha&view=decisions`,
      contextOptions: { viewport: { width: 1280, height: 800 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        localStorage.setItem("vibesquad.decisionDismissed", JSON.stringify([${JSON.stringify(BASE_ID)}]));
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: commonRoutes(agents, timelines),
    });

    await page.getByTestId(`decide-chat-ask-${ALPHA_ASK_ID}`).waitFor({ timeout: 10_000 });
    await page.getByTestId(`decide-chat-ask-${BETA_ASK_ID}`).waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "2 asks need you");

    // Dismissing Alpha hides only Alpha; Beta remains visible and counted.
    await page.getByTestId(`decide-chat-dismiss-${ALPHA_ASK_ID}`).click();
    await page.getByTestId(`decide-chat-ask-${ALPHA_ASK_ID}`).waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(await page.getByTestId(`decide-chat-ask-${BETA_ASK_ID}`).isVisible(), true);
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "1 ask needs you");
  });
});

// ─── (e) Cost with ~60 agents ────────────────────────────────────────────────
test("r4 (e) browser: with 60 agents, opening Decide adds 0 extra timeline fetches, bounds concurrency <= 6, and does not poll", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    { id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "hub", role: "lead" } },
    { id: "lead-beta", title: "Beta Lead", status: "idle", provider: "codex", cwd: "/workspace/beta", labels: { team: "beta", lane: "hub", role: "lead" } },
    ...Array.from({ length: 29 }, (_, i) => ({
      id: `rn-alpha-w${i}`, title: `Alpha W${i}`, status: "idle", provider: "codex", cwd: "/workspace/alpha",
      labels: { team: "alpha", lane: "main", role: "worker" },
    })),
    ...Array.from({ length: 29 }, (_, i) => ({
      id: `rn-beta-w${i}`, title: `Beta W${i}`, status: "idle", provider: "codex", cwd: "/workspace/beta",
      labels: { team: "beta", lane: "build", role: "worker" },
    })),
  ];
  assert.equal(agents.length, 60);

  let totalFetches = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchesByAgent = new Map();

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?riff=1&calm=1&team=alpha`,
      contextOptions: { viewport: { width: 1280, height: 800 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: [
        ...commonRoutes(agents, {}, []).slice(0, -1),
        [/\/__vibesquad\/runner\/agents\/([^/]+)\/timeline\?/, async (r) => {
          const id = decodeURIComponent(r.request().url().match(/\/agents\/([^/]+)\/timeline/)?.[1] ?? "");
          totalFetches++;
          fetchesByAgent.set(id, (fetchesByAgent.get(id) ?? 0) + 1);
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise((res) => setTimeout(res, 15));
          inFlight--;
          return r.fulfill({ json: { entries: [], hasOlder: false } });
        }],
      ],
    });

    // Wait until initial background fetch pass completes across all 60 agents.
    await page.waitForFunction(() => Boolean(document.querySelector('[data-testid="shell-v2-rail-decide"]')), null, { timeout: 10_000 });
    await new Promise((res) => setTimeout(res, 800));
    const beforeOpen = totalFetches;
    const dupesBefore = [...fetchesByAgent.entries()].filter(([id, n]) => id !== "lead-alpha" && n > 1);
    assert.equal(dupesBefore.length, 0, `expected <=1 fetch per background agent before opening Decide, duplicates: ${JSON.stringify(dupesBefore)}`);
    assert.ok((fetchesByAgent.get("lead-alpha") ?? 0) <= 2, `expected <=2 fetches for open chat lead-alpha (active chat + shared observer), got ${fetchesByAgent.get("lead-alpha")}`);
    assert.ok(maxInFlight <= 7, `expected bounded concurrency (<=6 shared + 1 open chat), saw ${maxInFlight}`);

    // Open Decide: shared ref-counted feed must add 0 extra fetches for already-watched agents.
    const countsBefore = new Map(fetchesByAgent);
    await page.getByTestId("shell-v2-rail-decide").click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await new Promise((res) => setTimeout(res, 1200));

    const addedByAgent = [...fetchesByAgent.entries()]
      .map(([id, n]) => [id, n - (countsBefore.get(id) ?? 0)])
      .filter(([, d]) => d > 0);
    const addedBackground = addedByAgent.filter(([id]) => id !== "lead-alpha");
    const addedLeadAlpha = addedByAgent.find(([id]) => id === "lead-alpha")?.[1] ?? 0;
    assert.equal(addedBackground.length, 0, `expected 0 extra timeline fetches on opening Decide + idle wait for all 59 background agents, got ${JSON.stringify(addedBackground)}`);
    assert.ok(addedLeadAlpha <= 1, `expected <= 1 fetch for active open chat lead-alpha remounting on shell switch, got ${addedLeadAlpha}`);
    assert.ok(totalFetches <= 62, `expected <= 62 total fetches across 60 agents (down from 240 unshared), got ${totalFetches}`);
  });
});
