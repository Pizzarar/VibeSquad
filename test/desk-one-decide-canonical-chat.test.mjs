import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { chatAskDismissKey, decisionCardId, parseDecision, scopedChatAskId } from "../src/decisionLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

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

const ANSWER_FENCE = "```vs:decision\nkind: answer\nsummary: Name the release?\ndecides: Sets release codename\n```";
const PROPOSAL_FENCE = "```vs:decision\nsummary: Ship proposal?\ndecides: Applies the staged change\ndo: Apply prop-a3000001\nalt: Hold it\n```";

const T1 = "2026-12-22T20:00:00.000Z";
const T2 = "2026-12-22T20:05:00.000Z";

async function openMockPage(t, {
  agents = [],
  timelines = {},
  path = "/?riff=1&calm=1&team=alpha&agent=rn-worker-alpha",
  width = 390,
  height = 844,
  dismissedCards = [],
  proposal = null,
}, body) {
  let savedDismissed = [...dismissedCards];
  const inputs = [];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + path,
      contextOptions: { viewport: { width, height } },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.skin","final-mock");localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        ${savedDismissed.length ? `localStorage.setItem("vibesquad.decisionDismissed", ${JSON.stringify(JSON.stringify(savedDismissed))});` : ""}
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: REGISTRY })],
        ["**/api/auth/status", (r) => r.fulfill({ json: { localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner" } })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/settings(?:\?|$)/, async (r) => {
          if (r.request().method() === "POST") {
            const payload = JSON.parse(r.request().postData() || "{}");
            if (Array.isArray(payload.dismissedCards)) {
              savedDismissed = [...new Set([...savedDismissed, ...payload.dismissedCards])];
            }
          }
          await r.fulfill({ json: { dismissedCards: savedDismissed } });
        }],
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
        ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: proposal ? [proposal] : [] } })],
        ["**/__vibesquad/proposals/*", (r) => r.fulfill({ json: proposal ? { ok: true, proposal } : { ok: false, error: "not found" } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        [/\/runner\/agents\/([^/]+)\/timeline\?/, (r) => {
          const match = /\/runner\/agents\/([^/]+)\/timeline\?/.exec(r.request().url());
          const id = match?.[1] ?? "";
          const entries = timelines[id] ?? [];
          return r.fulfill({ json: { entries, hasOlder: false } });
        }],
        [/\/runner\/agents\/([^/]+)\/input$/, async (r) => {
          const match = /\/runner\/agents\/([^/]+)\/input$/.exec(r.request().url());
          const body = JSON.parse(r.request().postData() || "{}");
          inputs.push({ agentId: match?.[1] ?? "", ...body });
          await r.fulfill({ json: { ok: true } });
        }],
      ],
    });
    await body(page, { getSavedDismissed: () => [...savedDismissed], inputs });
  });
}

test("AgentDrawer: typing an answer in chat closes that ask on Decide and leaves same-worded ask in another project open", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    { id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "hub", role: "lead" } },
    { id: "lead-beta", title: "Beta Lead", status: "idle", provider: "codex", cwd: "/workspace/beta", labels: { team: "beta", lane: "hub", role: "lead" } },
    { id: "rn-worker-alpha", title: "Alpha Worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
    { id: "rn-worker-beta", title: "Beta Worker", status: "idle", provider: "codex", cwd: "/workspace/beta", labels: { team: "beta", lane: "build", role: "worker" } },
  ];
  // No timestamp -> both projects produce the exact same bare decisionCardId (ambiguous across projects).
  const timelines = {
    "rn-worker-alpha": [{ seqStart: 1, item: { type: "assistant_message", text: ANSWER_FENCE } }],
    "rn-worker-beta": [{ seqStart: 1, item: { type: "assistant_message", text: ANSWER_FENCE } }],
  };
  const d = parseDecision(ANSWER_FENCE.replace(/^```vs:decision\n|\n```$/g, ""));
  const baseId = decisionCardId("rn-worker-alpha", d);
  const alphaId = scopedChatAskId(baseId, "alpha");
  const betaId = scopedChatAskId(baseId, "beta");

  await openMockPage(t, { agents, timelines }, async (page, { inputs }) => {
    const pin = page.getByTestId("decision-card-pin");
    await pin.waitFor({ timeout: 10_000 });
    assert.equal(await pin.getAttribute("data-ask-id"), alphaId);

    const input = page.locator("textarea").first();
    await input.fill("Comet");
    await page.getByTestId("boring-composer-send-btn").click();
    await pin.waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(inputs.length, 1);

    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("vibesquad.decisionDismissed") || "[]"));
    assert.ok(stored.includes(alphaId), `expected scoped alpha key ${alphaId} in ${JSON.stringify(stored)}`);
    assert.ok(!stored.includes(baseId), `must not store bare key ${baseId} in ${JSON.stringify(stored)}`);

    await page.locator("#shell-v2-phone-tab-needs").click();
    const betaCard = page.locator(`[data-testid^="decide-chat-ask-"][data-ask-id="${betaId}"]`);
    await betaCard.waitFor({ timeout: 10_000 });
    assert.equal(await page.locator(`[data-testid^="decide-chat-ask-"][data-ask-id="${alphaId}"]`).count(), 0, "alpha ask must be closed on Decide");
    assert.equal(await betaCard.count(), 1, "beta same-worded ask must stay open on Decide");
  });
});

test("AgentDrawer: answering a timestamped pinned ask stores per-occurrence key so a later same-worded ask from the same project still shows", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    { id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "hub", role: "lead" } },
    { id: "rn-worker-alpha", title: "Alpha Worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
  ];
  const timelines = {
    "rn-worker-alpha": [{ timestamp: T1, seqStart: 1, item: { type: "assistant_message", text: ANSWER_FENCE } }],
  };
  const d = parseDecision(ANSWER_FENCE.replace(/^```vs:decision\n|\n```$/g, ""));
  const ref1 = `message:rn-worker-alpha/${T1}`;
  const base1 = decisionCardId("rn-worker-alpha", d, ref1);
  const canonical1 = scopedChatAskId(base1, "alpha");
  const expectedKey1 = chatAskDismissKey(canonical1, ref1);

  await openMockPage(t, { agents, timelines }, async (page) => {
    const pin = page.getByTestId("decision-card-pin");
    await pin.waitFor({ timeout: 10_000 });
    assert.equal(await pin.getAttribute("data-ask-id"), canonical1);

    const input = page.locator("textarea").first();
    await input.fill("Comet");
    await page.getByTestId("boring-composer-send-btn").click();
    await pin.waitFor({ state: "detached", timeout: 10_000 });

    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("vibesquad.decisionDismissed") || "[]"));
    assert.ok(stored.includes(expectedKey1), `expected per-occurrence key ${expectedKey1} in ${JSON.stringify(stored)}`);
    assert.ok(!stored.includes(base1), `must not store bare key ${base1} in ${JSON.stringify(stored)}`);

    // Append a later same-worded ask in the same project and reload the chat.
    timelines["rn-worker-alpha"].push(
      { timestamp: "2026-12-22T20:01:00.000Z", seqStart: 2, item: { type: "user_message", text: "Comet" } },
      { timestamp: T2, seqStart: 3, item: { type: "assistant_message", text: ANSWER_FENCE } },
    );
    const ref2 = `message:rn-worker-alpha/${T2}`;
    const canonical2 = scopedChatAskId(decisionCardId("rn-worker-alpha", d, ref2), "alpha");
    await page.reload();
    const pin2 = page.getByTestId("decision-card-pin");
    await pin2.waitFor({ timeout: 10_000 });
    assert.equal(await pin2.getAttribute("data-ask-id"), canonical2, "later same-worded ask must still show");
  });
});

test("Timeline proposalSlots: an ask dismissed on Decide is no longer open in chat and does not steal the Apply slot from a later same-worded ask", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    { id: "lead-alpha", title: "Alpha Lead", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "hub", role: "lead" } },
    { id: "rn-worker-alpha", title: "Alpha Worker", status: "idle", provider: "codex", cwd: "/workspace/alpha", labels: { team: "alpha", lane: "main", role: "worker" } },
  ];
  const ref1 = `message:rn-worker-alpha/${T1}`;
  const d = parseDecision(PROPOSAL_FENCE.replace(/^```vs:decision\n|\n```$/g, ""));
  const baseId = decisionCardId("rn-worker-alpha", d, ref1);
  const canonicalId = scopedChatAskId(baseId, "alpha");
  const dismissedKey1 = chatAskDismissKey(canonicalId, ref1);

  const timelines = {
    "rn-worker-alpha": [
      { timestamp: T1, seqStart: 1, item: { type: "assistant_message", text: PROPOSAL_FENCE } },
      { timestamp: T2, seqStart: 2, item: { type: "assistant_message", text: PROPOSAL_FENCE } },
    ],
  };
  const proposal = {
    id: "prop-a3000001",
    teamId: "alpha",
    laneId: "main",
    title: "Ship staged change",
    state: "open",
    createdAt: T1,
    updatedAt: T1,
    files: [],
  };

  await openMockPage(t, { agents, timelines, dismissedCards: [dismissedKey1], proposal }, async (page) => {
    // First occurrence was dismissed on Decide -> history row (not open).
    await page.getByTestId("decision-card-history").first().waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decision-card-history").count(), 1, "only the dismissed ask renders as history");
    // Second same-worded occurrence is still open -> exactly 1 inline open card AND its Apply slot must NOT be stolen by the dismissed first card.
    const openInline = page.getByTestId("decision-card-inline");
    assert.equal(await openInline.count(), 1, "only the undismissed ask is open in chat");
    const applySlot = openInline.getByTestId("decision-apply-slot");
    await applySlot.waitFor({ timeout: 10_000 });
    assert.equal(await applySlot.getAttribute("data-proposal-id"), "prop-a3000001");
  });
});
