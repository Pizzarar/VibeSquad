import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
const iso = (offsetMin) => new Date(NOW + offsetMin * 60_000).toISOString();

const TEAMS_MULTI = {
  ...TEAMS_REGISTRY,
  teams: [
    ...TEAMS_REGISTRY.teams,
    { id: "pixelforge", name: "PixelForge", color: "#4fd6cf", members: [], lanes: [] },
  ],
  folders: [],
};

const SCHEDULER_FIXTURE = {
  projects: {
    vibesquad: { project: "vibesquad", held: false, waveNumber: 4, spendingLimit: { maxUsd: 600, maxTokens: 2_000_000 } },
    pixelforge: { project: "pixelforge", held: false, waveNumber: 2, spendingLimit: { maxUsd: 200, maxTokens: 500_000 } },
  },
  work: [
    { workId: "w-active-1", project: "vibesquad", lane: "vibesquad", state: "active", nextAction: "Shared window frame", startedAt: iso(-55), updatedAt: iso(-1), spend: { usd: 4.16, tokens: 45000 } },
    { workId: "w-active-2", project: "pixelforge", lane: "pixelforge", state: "active", nextAction: "Audio loop", startedAt: iso(-30), updatedAt: iso(-2), spend: { usd: 1.12, tokens: 10000 } },
  ],
};

function makeRoutes() {
  return [
    ["**/api/teams", route => route.fulfill({ json: TEAMS_MULTI })],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } })],
    ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, ...SCHEDULER_FIXTURE, events: [], pending: {} } })],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    ["**/__vibesquad/conference/**", route => route.fulfill({ json: { ok: true, rooms: [] } })],
    ["**/__vibesquad/decisions", route => route.fulfill({
      json: {
        ok: true,
        items: [
          { id: "ny-1", squad: "vibesquad", lane: "vibesquad", kind: "yesno", ask: "Ship wordmark home fix?", decides: "Navigates Home", lean: "Yes", alts: ["No"], ts: iso(-10) },
        ],
      },
    })],
  ];
}

const SKIN_INIT = `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`;

async function assertHomeVisibleNoStation(page, label) {
  const home = page.getByTestId("boring-home-view").first();
  await home.waitFor({ state: "visible", timeout: 5_000 });
  assert.equal(await home.isVisible(), true, `${label}: Home must be visible`);
  const visiblePanels = await page.locator('[data-testid="shell-v2-station-panel"]:not([hidden])').evaluateAll(
    els => els.filter(el => getComputedStyle(el).display !== "none").length,
  );
  assert.equal(visiblePanels, 0, `${label}: no station panel may be visible when Home is shown`);
  const featurePanels = await page.locator('[data-testid="feature-detail-frame"]:not([hidden])').evaluateAll(
    els => els.filter(el => getComputedStyle(el).display !== "none").length,
  );
  assert.equal(featurePanels, 0, `${label}: no feature detail panel may be visible when Home is shown`);
  assert.equal(await page.getByTestId("boring-decisions-view").count(), 0, `${label}: Decide view must not be visible`);
}

test("final-mock wordmark shows Home from Timeline, Conference, Try, Decide, and feature routes", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=station:timeline",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: SKIN_INIT,
      defaultTimeout: 10_000,
    });

    // 1. Direct ?agent=station:timeline -> click wordmark -> Home is visible, station panel is not.
    const timelinePanel = page.getByTestId("shell-v2-station-panel");
    await timelinePanel.waitFor({ state: "visible" });
    await page.getByTestId("shell-v2-wordmark").click();
    await assertHomeVisibleNoStation(page, "from station:timeline");
    assert.match(page.url(), /[?&]view=home\b/, "URL reflects Home after clicking wordmark from Timeline");

    // 2. Reopen Timeline from Home via the tab strip, then click wordmark again.
    await page.locator("#station-tab-timeline").click();
    await timelinePanel.waitFor({ state: "visible" });
    assert.equal(await page.getByTestId("boring-home-view").first().isVisible().catch(() => false), false, "Home hidden while Timeline is open");
    await page.getByTestId("shell-v2-wordmark").click();
    await assertHomeVisibleNoStation(page, "after reopening Timeline from Home");

    // 3. Direct ?agent=station:conference -> click wordmark -> Home is visible.
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=station:conference");
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible" });
    await page.getByTestId("shell-v2-wordmark").click();
    await assertHomeVisibleNoStation(page, "from station:conference");

    // 4. Direct ?agent=station:try -> click wordmark -> Home is visible.
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=station:try");
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible" });
    await page.getByTestId("shell-v2-wordmark").click();
    await assertHomeVisibleNoStation(page, "from station:try");

    // 5. Open Decide from a Timeline route -> click wordmark -> Home is visible.
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=station:timeline");
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible" });
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor({ state: "visible" });
    await page.getByTestId("shell-v2-wordmark").click();
    await assertHomeVisibleNoStation(page, "from Decide opened over station:timeline");

    // 6. Direct ?agent=feature:w-active-1 -> click wordmark -> Home is visible.
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=feature:w-active-1");
    await page.getByTestId("feature-detail-frame").waitFor({ state: "visible" });
    await page.getByTestId("shell-v2-wordmark").click();
    await assertHomeVisibleNoStation(page, "from feature:w-active-1");

    // 7. Switching project while on a station keeps station visible on the new project.
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=station:timeline");
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible" });
    await page.getByTestId("shell-v2-project-switcher").click();
    await page.locator("#shell-v2-mock-project-list").getByRole("button", { name: "PixelForge", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-project"]')?.textContent?.trim() === "PixelForge");
    assert.equal(await page.getByTestId("shell-v2-station-panel").isVisible(), true, "switching project while on Timeline keeps station panel visible");
  });
});

test("final-mock browser Back after going Home from Timeline returns to Timeline", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=station:timeline",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: SKIN_INIT,
      defaultTimeout: 10_000,
    });

    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible" });
    await page.getByTestId("shell-v2-wordmark").click();
    await assertHomeVisibleNoStation(page, "before Back");
    assert.match(page.url(), /[?&]view=home\b/);

    await page.goBack();
    await page.waitForFunction(() => location.search.includes("agent=station:timeline"));
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible", timeout: 5_000 });
    assert.equal(await page.getByTestId("boring-home-view").first().isVisible().catch(() => false), false, "Home hidden after Back to Timeline");
  });
});

test("fresh load of ?view=home ignores saved station:timeline in vs.panes.v1 while non-home load restores it", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const savedPanes = JSON.stringify({
      leftTabs: ["station:timeline"],
      rightTabs: [],
      leftActiveId: "station:timeline",
      rightActiveId: null,
      split: false,
      activePane: "left",
    });
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?demo=1&riff=1&view=home",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `${SKIN_INIT} localStorage.setItem("vs.panes.v1", ${JSON.stringify(savedPanes)});`,
      defaultTimeout: 10_000,
    });

    await assertHomeVisibleNoStation(page, "fresh load ?view=home with saved station:timeline");

    // Reloading on ?view=home after using Timeline keeps Home visible.
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible" });
    await page.getByTestId("shell-v2-wordmark").click();
    await assertHomeVisibleNoStation(page, "after returning Home from Timeline before reload");
    await page.reload();
    await assertHomeVisibleNoStation(page, "reload on ?view=home after using Timeline");

    // Fresh load without view=home still restores saved station:timeline.
    await page.goto(baseUrl + "/?demo=1&riff=1");
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible", timeout: 5_000 });
    assert.equal(await page.getByTestId("boring-home-view").first().isVisible().catch(() => false), false, "non-home fresh load restores saved station:timeline");
  });
});
