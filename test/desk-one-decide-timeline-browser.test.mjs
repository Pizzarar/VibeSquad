import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { CALM_TIMELINE_KEY, CALM_TIMELINE_OFF } from "../src/timelineCalmSwitch.ts";
import { PROMISE_VIEW_KEY_V2 } from "../src/timelinePromiseLogic.ts";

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
        { id: "build", name: "Build" },
      ],
    },
  ],
};

const ask = (id, squad, extra = {}) => ({
  id,
  squad,
  lane: squad === "beta" ? "build" : "main",
  ask: `Ask ${id}?`,
  kind: "yesno",
  decides: `What ${id} decides`,
  lean: `Yes for ${id}`,
  alts: [`Yes for ${id}`, `No for ${id}`],
  ts: NOW - 60_000,
  ...extra,
});

const lead = (team) => ({
  id: `lead-${team}`,
  title: `${team} Lead`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  labels: { team, lane: "hub", role: "lead" },
});

const waitingWorker = (id, team, lane, reason, extraLabels = {}) => ({
  id,
  title: `${team} · ${lane} · ${id}`,
  status: "idle",
  provider: "codex",
  cwd: `/workspace/${team}`,
  updatedAt: iso(NOW - 5 * 60_000),
  labels: { team, lane, role: "worker", "needs-you": "pick", "needs-you-reason": reason, ...extraLabels },
});

const proposalRow = (teamId, laneId, id, title) => ({
  teamId,
  laneId,
  authorizationState: "none",
  proposal: {
    id,
    teamId,
    laneId,
    title,
    status: "open",
    revision: 1,
    createdAt: iso(NOW - 30 * 60_000),
    promise: { kind: "feature", spendingLimit: { maxUsd: 5 } },
  },
});

async function assertInViewAndTargeted(page, askId) {
  const el = page.locator(`[data-ask-id="${askId}"]`);
  await el.waitFor({ timeout: 10_000 });
  assert.equal(await el.getAttribute("data-targeted"), "true", `${askId} should be highlighted with data-targeted="true"`);
  await page.waitForFunction((id) => {
    const node = document.querySelector(`[data-ask-id="${CSS.escape(id)}"]`);
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    return rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight;
  }, askId, { timeout: 5_000 });
  return el;
}

async function openTimelinePage(t, {
  items = [],
  agents = [],
  work = [],
  proposals = [],
  finalMock = true,
  calm = true,
  width = 1440,
  height = 900,
  getItems,
}, body) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const skinInit = finalMock ? `localStorage.setItem("vs.skin","final-mock");` : `localStorage.setItem("vs.skin", "off");`;
    const calmInit = calm ? "" : `localStorage.setItem(${JSON.stringify(CALM_TIMELINE_KEY)}, ${JSON.stringify(CALM_TIMELINE_OFF)});`;
    const { page } = await openPage({
      url: `${baseUrl}/?riff=1&calm=1&team=alpha`,
      contextOptions: { viewport: { width, height } },
      initScript: `localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)},"timeline");${skinInit}${calmInit}localStorage.setItem("vs.prefs.v1",JSON.stringify({"app.theme":"dark"}));localStorage.setItem("vs.firstRunDone","1");
        window.EventSource = class { constructor(){ setTimeout(()=>{ this.onopen?.(); this.onmessage?.({data: JSON.stringify({kind:"connected"})}); this.onmessage?.({data: JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); },0);} close(){} };`,
      routeHandlers: [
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
            projects: {
              alpha: { currentWave: 1, kickoffCount: 0, held: false },
              beta: { currentWave: 1, kickoffCount: 0, held: false },
            },
            work,
            promises: [],
          },
        })],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: proposals, proposals } })],
        ["**/__vibesquad/proposals/find*", (r) => {
          const url = new URL(r.request().url());
          const teamId = (url.searchParams.get("teamId") ?? "").toLowerCase();
          const proposalId = url.searchParams.get("proposalId");
          const filtered = proposals.filter((p) =>
            (!teamId || p.teamId.toLowerCase() === teamId)
            && (!proposalId || p.proposal.id === proposalId));
          if (proposalId) {
            const match = filtered[0];
            return match
              ? r.fulfill({ json: { ok: true, laneId: match.laneId, proposal: match.proposal, authorizationState: match.authorizationState } })
              : r.fulfill({ status: 404, json: { ok: false, error: "not found" } });
          }
          return r.fulfill({ json: { ok: true, items: filtered } });
        }],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: getItems ? getItems() : items } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/runner\/agents\/[^/]+\/input$/, (r) => r.fulfill({ json: { ok: true } })],
      ],
    });
    const timelineBtn = page.locator(".shell-v2-station-strip").getByRole("button", { name: /Timeline/ });
    await timelineBtn.waitFor({ timeout: 10_000 });
    await timelineBtn.click();
    await page.getByTestId("shell-v2-timeline").waitFor({ timeout: 10_000 });
    await body(page);
  });
}

test("Timeline Go to Decide: decision row opens Decide with that ask in view and highlighted", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    lead("alpha"),
    lead("beta"),
    waitingWorker("rn-dec-alpha", "alpha", "main", "Pick layout option", { feature: "Layout choice" }),
  ];
  const items = [
    ask("dec-alpha-0", "alpha", { ts: NOW - 300_000 }),
    ask("dec-alpha-1", "alpha", { ts: NOW - 120_000, asker: { id: "rn-dec-alpha", title: "Layout worker", live: true } }),
    ask("dec-beta-1", "beta", { ts: NOW - 60_000, askerId: "rn-dec-alpha" }),
  ];
  await openTimelinePage(t, { items, agents }, async (page) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    const row = gantt.getByTestId("fg-row").filter({ hasText: "Layout choice" });
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    const goBtn = gantt.getByTestId("fg-selected").getByRole("button", { name: "Go to Decide" });
    await goBtn.waitFor({ timeout: 5_000 });
    await goBtn.click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await assertInViewAndTargeted(page, "dec-alpha-1");
    assert.equal(await page.locator('[data-ask-id="dec-beta-1"][data-targeted="true"]').count(), 0);
    assert.equal(await page.locator('[data-ask-id="dec-alpha-0"][data-targeted="true"]').count(), 0);
  });
});

test("Timeline Go to Decide: proposal row opens Decide with that proposal in view and highlighted", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  const items = [ask("dec-alpha-top", "alpha", { ts: NOW - 300_000 })];
  const proposals = [
    proposalRow("alpha", "main", "prop-alpha-1", "Ship Compact Cards"),
    proposalRow("beta", "build", "prop-beta-1", "Beta Proposal"),
  ];
  await openTimelinePage(t, { items, agents, proposals }, async (page) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    const row = gantt.locator(`.fg-row[data-rows*='"proposal:alpha:main:prop-alpha-1"']`);
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    const goBtn = gantt.getByTestId("fg-selected").getByRole("button", { name: "Go to Decide" });
    await goBtn.waitFor({ timeout: 5_000 });
    await goBtn.click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await assertInViewAndTargeted(page, "proposal:alpha:main:prop-alpha-1");
    assert.equal(await page.locator('[data-ask-id="proposal:beta:build:prop-beta-1"][data-targeted="true"]').count(), 0);
  });
});

test("Timeline Go to Decide: worker waiting in chat row opens Decide at Waiting in chat row", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    lead("alpha"),
    waitingWorker("rn-chat-alpha", "alpha", "main", "Need chat pick A or B", { feature: "Chat wait feature" }),
  ];
  const items = [ask("dec-alpha-top", "alpha", { ts: NOW - 300_000 })];
  await openTimelinePage(t, { items, agents }, async (page) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    const row = gantt.getByTestId("fg-row").filter({ hasText: "Chat wait feature" });
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    const goBtn = gantt.getByTestId("fg-selected").getByRole("button", { name: "Go to Decide" });
    await goBtn.waitFor({ timeout: 5_000 });
    await goBtn.click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await assertInViewAndTargeted(page, "attention:rn-chat-alpha");
  });
});

test("Timeline blocked work row renders Ask what happened (not Go to Decide)", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha")];
  const work = [
    {
      workId: "w-blocked-only",
      project: "alpha",
      lane: "main",
      state: "blocked",
      wave: 1,
      nextAction: "Wait on upstream API",
      blockReason: "Upstream down",
      updatedAt: iso(NOW - 20 * 60_000),
    },
  ];
  await openTimelinePage(t, { agents, work, calm: false }, async (page) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    const row = gantt.locator(`.fg-row[data-rows*='"work:w-blocked-only"']`);
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    const sel = gantt.getByTestId("fg-selected");
    assert.equal(await sel.getByRole("button", { name: "Go to Decide" }).count(), 0);
    assert.equal(await sel.getByRole("button", { name: "Ask what happened" }).count(), 1);
  });
});

test("Timeline (calm view): blocked work row under other jobs and frozen count render Ask what happened (not Go to Decide)", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    lead("alpha"),
    {
      id: "rn-fz-named",
      title: "Frozen nav worker",
      status: "error",
      lastError: "Timed out",
      provider: "codex",
      cwd: "/workspace/alpha",
      updatedAt: iso(NOW - 30 * 60_000),
      labels: { team: "alpha", lane: "main", role: "worker", profile: "Implement", feature: "Frozen nav" },
    },
  ];
  const work = [
    {
      workId: "w-blocked-only",
      project: "alpha",
      lane: "main",
      state: "blocked",
      wave: 1,
      nextAction: "Wait on upstream API",
      blockReason: "Upstream down",
      updatedAt: iso(NOW - 20 * 60_000),
    },
    {
      workId: "w-frozen-nav",
      project: "alpha",
      lane: "main",
      state: "blocked",
      wave: 1,
      nextAction: "Frozen nav",
      blockReason: "Timed out",
      dispatch: { attempts: [{ agentId: "rn-fz-named" }] },
      updatedAt: iso(NOW - 30 * 60_000),
    },
  ];
  await openTimelinePage(t, { agents, work, width: 1280, height: 800 }, async (page) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    assert.equal(await gantt.getAttribute("data-calm"), "true");

    // Both unnamed blocked job (w-blocked-only) and named blocked feature (Frozen nav) sit under "2 frozen".
    assert.equal(await gantt.getByTestId("fg-kpi-unmatched").count(), 0);
    await gantt.getByTestId("fg-kpi-frozen").click();
    const row = gantt.locator(`.fg-row[data-rows*='"work:w-blocked-only"']`);
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    const sel = gantt.getByTestId("fg-selected");
    assert.equal(await sel.getByRole("button", { name: "Go to Decide" }).count(), 0);
    assert.equal(await sel.getByRole("button", { name: "Ask what happened" }).count(), 1);

    // Named blocked feature in the same frozen list, plus wrapped action left-text alignment check.
    const fzRow = gantt.locator(".fg-row", { hasText: "Frozen nav" });
    await fzRow.waitFor({ timeout: 10_000 });
    await fzRow.click();
    assert.equal(await sel.getByRole("button", { name: "Go to Decide" }).count(), 0);
    assert.equal(await sel.getByRole("button", { name: "Ask what happened" }).count(), 1);

    await page.setViewportSize({ width: 1100, height: 800 });
    await page.waitForTimeout(100);
    const align = await page.evaluate(() => {
      const s = document.querySelector('[data-testid="fg-selected"]');
      const h2 = s?.querySelector("h2");
      const btns = [...(s?.querySelectorAll(".fg-sel-actions button") ?? [])].map((b) => {
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return { text: b.textContent?.trim(), top: Math.round(r.top), textLeft: Math.round(r.left + parseFloat(cs.paddingLeft)) };
      });
      return { h2Left: h2 ? Math.round(h2.getBoundingClientRect().left) : null, btns };
    });
    assert.equal(align.btns.length, 2);
    assert.notEqual(align.btns[0].top, align.btns[1].top, "expected Ask what happened and Open feature to wrap onto two lines at 1100px");
    assert.ok(Math.abs(align.btns[0].textLeft - align.h2Left) <= 1, `expected line 1 text aligned with h2: ${JSON.stringify(align)}`);
    assert.ok(Math.abs(align.btns[1].textLeft - align.btns[0].textLeft) <= 1, `expected wrapped Open feature text aligned with Ask what happened: ${JSON.stringify(align)}`);
  });
});

test("Timeline Go to Decide: row whose ask is gone opens Decide cleanly with no wrong project targeted", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  const work = [
    {
      workId: "w-held-no-ask",
      project: "alpha",
      lane: "main",
      state: "held",
      wave: 1,
      nextAction: "Held without decision card",
      heldAt: iso(NOW - 10 * 60_000),
      updatedAt: iso(NOW - 10 * 60_000),
    },
  ];
  const items = [ask("dec-beta-only", "beta", { ts: NOW - 60_000 })];
  await openTimelinePage(t, { items, agents, work }, async (page) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    const row = gantt.locator(`.fg-row[data-rows*='"work:w-held-no-ask"']`);
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    const goBtn = gantt.getByTestId("fg-selected").getByRole("button", { name: "Go to Decide" });
    await goBtn.waitFor({ timeout: 5_000 });
    await goBtn.click();
    const desk = page.getByTestId("boring-decision-desk");
    await desk.waitFor({ timeout: 10_000 });
    await page.getByTestId("decide-held-work").waitFor({ timeout: 10_000 });
    assert.equal(await page.getByTestId("decide-held-work-count").innerText(), "1");
    await assertInViewAndTargeted(page, "held:w-held-no-ask");
    assert.equal(await page.getByTestId("one-decide-count").innerText(), "Decide: 1 waiting");
    assert.equal(await page.locator('[data-ask-id="dec-beta-only"][data-targeted="true"]').count(), 0);
    await page.getByTestId("decide-mock-q-dec-beta-only").waitFor({ timeout: 5_000 });
  });

  // Decision present when Timeline loads, removed before Decide refreshes -> gone notice shown.
  let feedItems = [
    ask("dec-alpha-gone", "alpha", { ts: NOW - 120_000, asker: { id: "rn-gone", title: "Gone worker", live: true } }),
    ask("dec-beta-safe", "beta", { ts: NOW - 60_000 }),
  ];
  const goneAgents = [
    lead("alpha"),
    lead("beta"),
    waitingWorker("rn-gone", "alpha", "main", "Disappearing ask", { feature: "Vanishing feature" }),
  ];
  await openTimelinePage(t, { getItems: () => feedItems, agents: goneAgents }, async (page) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    const row = gantt.getByTestId("fg-row").filter({ hasText: "Vanishing feature" });
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    // Wait until Timeline's decision store has fetched dec-alpha-gone, then drop it server-side before clicking Go to Decide.
    await page.waitForTimeout(300);
    feedItems = [ask("dec-beta-safe", "beta", { ts: NOW - 60_000 })];
    await gantt.getByTestId("fg-selected").getByRole("button", { name: "Go to Decide" }).click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.getByTestId("boring-decision-refresh").click();
    await page.getByTestId("decide-ask-gone-notice").waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('[data-ask-id="dec-beta-safe"][data-targeted="true"]').count(), 0);
  });
});

test("Timeline Go to Decide: row with several asks opens Decide on this project's ask, never another project's", { skip, timeout: 120_000 }, async (t) => {
  const agents = [
    lead("alpha"),
    lead("beta"),
    waitingWorker("rn-multi-a", "alpha", "main", "First multi ask", { feature: "Multi ask feature" }),
    waitingWorker("rn-multi-b", "alpha", "main", "Second multi ask", { feature: "Multi ask feature" }),
  ];
  const items = [
    ask("dec-beta-dup", "beta", { ts: NOW - 400_000, askerId: "rn-multi-a" }),
    ask("dec-multi-1", "alpha", { ts: NOW - 200_000, asker: { id: "rn-multi-a", title: "Worker A", live: true } }),
    ask("dec-multi-2", "alpha", { ts: NOW - 100_000, asker: { id: "rn-multi-b", title: "Worker B", live: true } }),
  ];
  await openTimelinePage(t, { items, agents }, async (page) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 10_000 });
    const row = gantt.getByTestId("fg-row").filter({ hasText: "Multi ask feature" });
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    const sel = gantt.getByTestId("fg-selected");
    assert.equal(await sel.getByRole("button", { name: "Go to Decide", exact: true }).count(), 0, "multi-ask row must never offer one silent Go to Decide button");
    const firstChoice = sel.getByRole("button", { name: /Go to Decide: First multi ask/ });
    await firstChoice.waitFor({ timeout: 5_000 });
    await sel.getByRole("button", { name: /Go to Decide: Second multi ask/ }).waitFor({ timeout: 5_000 });
    await firstChoice.click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await assertInViewAndTargeted(page, "dec-multi-1");
    assert.equal(await page.locator('[data-ask-id="dec-beta-dup"][data-targeted="true"]').count(), 0);
    // The final-mock Decide page opens one question at a time; the others wait in its queue, one click away.
    assert.equal(await page.getByTestId("decide-mock-q-dec-multi-1").getAttribute("aria-current"), "true");
    await page.getByTestId("decide-mock-q-dec-multi-2").click();
    await page.locator('[data-ask-id="dec-multi-2"]').waitFor({ timeout: 5_000 });
  });
});

test("Timeline NeedsCaption Open in Decide (non-final-mock Features view) opens Decide", { skip, timeout: 120_000 }, async (t) => {
  const agents = [lead("alpha"), lead("beta")];
  const items = [ask("dec-alpha-1", "alpha"), ask("dec-beta-1", "beta")];
  await openTimelinePage(t, { items, agents, finalMock: false }, async (page) => {
    const fx = page.getByTestId("feature-timeline");
    await fx.waitFor({ timeout: 10_000 });
    const cap = fx.getByTestId("fx-needs-caption");
    await cap.waitFor({ timeout: 10_000 });
    assert.match(await cap.innerText(), /^Features only\. .*Decide/);
    const btn = cap.getByRole("button", { name: "Open in Decide" });
    await btn.waitFor({ timeout: 5_000 });
    await btn.click();
    await page.getByTestId("boring-decision-desk").waitFor({ timeout: 10_000 });
    await page.locator('[data-ask-id="dec-alpha-1"]').waitFor({ timeout: 5_000 });
  });
});
