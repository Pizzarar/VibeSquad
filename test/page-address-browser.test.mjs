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
    ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, ...SCHEDULER_FIXTURE, events: [], pending: {} } })],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    ["**/__vibesquad/conference/**", route => route.fulfill({ json: { ok: true, rooms: [] } })],
    ["**/__vibesquad/decisions", route => route.fulfill({
      json: {
        ok: true,
        items: [
          { id: "ny-1", squad: "vibesquad", lane: "vibesquad", kind: "yesno", ask: "Ship address fix?", decides: "Navigates", lean: "Yes", alts: ["No"], ts: iso(-10) },
        ],
      },
    })],
    [/\/__vibesquad\/inbox(?:\?|$)/, route => route.fulfill({ json: { ok: true, cards: [] } })],
    [/\/__vibesquad\/return(?:\?|$)/, route => route.fulfill({ json: { ok: true, projects: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
  ];
}

const SKIN_INIT = `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`;

const STATION_PAGES = [
  "timeline",
  "try",
  "storybook",
  "blueprint",
  "darkroom",
  "gallery",
  "wireframe",
  "conference",
  "usage",
  "release",
  "inbox",
  "squad",
];

async function clickStationTab(page, id) {
  const tab = page.locator(`#station-tab-${id}`);
  if (!(await tab.isVisible().catch(() => false))) {
    await page.getByTestId("shell-v2-mock-more-trigger").click();
  }
  await tab.click();
}

async function assertStationOnScreen(page, id, label) {
  const panel = page.getByTestId("shell-v2-station-panel");
  await panel.waitFor({ state: "visible", timeout: 8_000 });
  const labelledBy = await panel.getAttribute("aria-labelledby");
  assert.equal(labelledBy, `station-tab-${id}`, `${label}: expected station panel for ${id}, got ${labelledBy}`);
  const agent = new URL(page.url()).searchParams.get("agent");
  assert.equal(agent, `station:${id}`, `${label}: URL agent param should be station:${id}, got ${agent}`);
}

test("all 15 pages of the new look update the address and survive reload", { skip, timeout: 180_000 }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?demo=1&riff=1&view=home",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: SKIN_INIT,
      defaultTimeout: 10_000,
    });

    // 1. Home
    await page.getByTestId("boring-home-view").first().waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).searchParams.get("view"), "home", "Home URL");
    await page.reload();
    await page.getByTestId("boring-home-view").first().waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).searchParams.get("view"), "home", "Home survives reload");

    // 2. Open Usage directly from Home -> keeps All projects (view=home), updates agent=, and survives reload.
    await clickStationTab(page, "usage");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:usage");
    await assertStationOnScreen(page, "usage", "Usage from Home");
    assert.equal(new URL(page.url()).searchParams.get("view"), "home", "Usage from Home keeps view=home");
    assert.equal(new URL(page.url()).searchParams.get("team"), null, "Usage from Home has no team=");
    assert.equal((await page.getByTestId("shell-v2-project").textContent())?.trim(), "All projects", "Usage from Home keeps All projects");
    await page.reload();
    await assertStationOnScreen(page, "usage", "Usage from Home after reload");
    assert.equal(new URL(page.url()).searchParams.get("view"), "home", "Usage from Home keeps view=home after reload");
    assert.equal((await page.getByTestId("shell-v2-project").textContent())?.trim(), "All projects", "Usage from Home keeps All projects after reload");

    // 2b. Open Gallery from Home/All projects -> keeps All projects (view=home), survives reload, Back returns to Usage (All projects).
    await clickStationTab(page, "gallery");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:gallery");
    await assertStationOnScreen(page, "gallery", "Gallery from Home");
    assert.equal(new URL(page.url()).searchParams.get("view"), "home", "Gallery from Home keeps view=home");
    assert.equal(new URL(page.url()).searchParams.get("team"), null, "Gallery from Home has no team=");
    assert.equal((await page.getByTestId("shell-v2-project").textContent())?.trim(), "All projects", "Gallery from Home keeps All projects");
    await page.reload();
    await assertStationOnScreen(page, "gallery", "Gallery from Home after reload");
    assert.equal(new URL(page.url()).searchParams.get("view"), "home", "Gallery from Home keeps view=home after reload");
    assert.equal((await page.getByTestId("shell-v2-project").textContent())?.trim(), "All projects", "Gallery from Home keeps All projects after reload");
    await page.goBack();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:usage");
    await assertStationOnScreen(page, "usage", "Back from Gallery to Usage");
    assert.equal(new URL(page.url()).searchParams.get("view"), "home", "Back from Gallery keeps view=home");
    assert.equal((await page.getByTestId("shell-v2-project").textContent())?.trim(), "All projects", "Back from Gallery keeps All projects");

    // 3. Every live station tab updates the address and survives reload.
    for (const id of STATION_PAGES) {
      await clickStationTab(page, id);
      await page.waitForFunction(want => new URL(location.href).searchParams.get("agent") === want, `station:${id}`);
      await assertStationOnScreen(page, id, `Station ${id}`);
      await page.reload();
      await assertStationOnScreen(page, id, `Station ${id} after reload`);
    }

    // 4. Decide updates address and survives reload.
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor({ state: "visible" });
    await page.waitForFunction(() => new URL(location.href).searchParams.get("view") === "decisions");
    await page.reload();
    await page.getByTestId("boring-decisions-view").waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).searchParams.get("view"), "decisions", "Decide survives reload");

    // 5. Feature page updates address and survives reload; opening Usage from it updates address and survives reload.
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=feature:w-active-1");
    await page.getByTestId("feature-detail-frame").waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).searchParams.get("agent"), "feature:w-active-1");
    await page.reload();
    await page.getByTestId("feature-detail-frame").waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).searchParams.get("agent"), "feature:w-active-1", "Feature survives reload");

    await clickStationTab(page, "usage");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:usage");
    await assertStationOnScreen(page, "usage", "Usage from Feature");
    await page.reload();
    await assertStationOnScreen(page, "usage", "Usage from Feature after reload");
  });
});

test("Back/Forward, pasted addresses, and dead addresses open the right page with a plain message", { skip, timeout: 120_000 }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?demo=1&riff=1&view=home",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: SKIN_INIT,
      defaultTimeout: 10_000,
    });

    // Back/Forward chain: Home -> Usage -> Timeline -> Try -> Gallery
    await page.getByTestId("boring-home-view").first().waitFor({ state: "visible" });
    await clickStationTab(page, "usage");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:usage");
    await assertStationOnScreen(page, "usage", "chain Usage");

    await clickStationTab(page, "timeline");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:timeline");
    await assertStationOnScreen(page, "timeline", "chain Timeline");

    await clickStationTab(page, "try");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:try");
    await assertStationOnScreen(page, "try", "chain Try");

    await clickStationTab(page, "gallery");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:gallery");
    await assertStationOnScreen(page, "gallery", "chain Gallery");

    // Back through all 4 steps
    await page.goBack();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:try");
    await assertStationOnScreen(page, "try", "Back to Try");

    await page.goBack();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:timeline");
    await assertStationOnScreen(page, "timeline", "Back to Timeline");

    await page.goBack();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:usage");
    await assertStationOnScreen(page, "usage", "Back to Usage");
    assert.equal(new URL(page.url()).searchParams.get("view"), "home", "Back to Usage keeps view=home");
    assert.equal((await page.getByTestId("shell-v2-project").textContent())?.trim(), "All projects", "Back to Usage keeps All projects");

    await page.goBack();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("view") === "home" && !new URL(location.href).searchParams.has("agent"));
    await page.getByTestId("boring-home-view").first().waitFor({ state: "visible" });

    // Forward back through all 4 steps
    await page.goForward();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:usage");
    await assertStationOnScreen(page, "usage", "Forward to Usage");
    assert.equal(new URL(page.url()).searchParams.get("view"), "home", "Forward to Usage keeps view=home");
    assert.equal((await page.getByTestId("shell-v2-project").textContent())?.trim(), "All projects", "Forward to Usage keeps All projects");

    await page.goForward();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:timeline");
    await assertStationOnScreen(page, "timeline", "Forward to Timeline");

    await page.goForward();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:try");
    await assertStationOnScreen(page, "try", "Forward to Try");

    await page.goForward();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:gallery");
    await assertStationOnScreen(page, "gallery", "Forward to Gallery");

    // Pasted address with non-default project
    await page.goto(baseUrl + "/?demo=1&riff=1&team=pixelforge&agent=station:usage");
    await assertStationOnScreen(page, "usage", "pasted pixelforge Usage");
    assert.equal(new URL(page.url()).searchParams.get("team"), "pixelforge", "pasted team kept");
    assert.equal((await page.getByTestId("shell-v2-project").textContent())?.trim(), "PixelForge");

    // Pasted Wireframe screen address
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=wireframe:cockpit");
    const wfPanel = page.getByTestId("shell-v2-station-panel");
    await wfPanel.waitFor({ state: "visible" });
    assert.equal(await wfPanel.getAttribute("aria-labelledby"), "station-tab-wireframe");
    assert.equal(new URL(page.url()).searchParams.get("agent"), "wireframe:cockpit");

    // Dead station address -> Timeline + plain message (never blank)
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=station:does-not-exist");
    const deadPanel = page.getByTestId("shell-v2-station-panel");
    await deadPanel.waitFor({ state: "visible" });
    assert.equal(await deadPanel.getAttribute("aria-labelledby"), "station-tab-timeline");
    const stationNotice = page.getByTestId("station-missing-notice");
    await stationNotice.waitFor({ state: "visible" });
    assert.match((await stationNotice.textContent()) ?? "", /does-not-exist.*Timeline/i);

    // Dead feature address -> plain message (never blank)
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=feature:does-not-exist");
    const featNotFound = page.getByTestId("fd-not-found");
    await featNotFound.waitFor({ state: "visible" });
    assert.match((await featNotFound.textContent()) ?? "", /no longer in the timeline/i);

    // Dead project address -> fallback project's Usage + plain message (never blank)
    await page.goto(baseUrl + "/?demo=1&riff=1&team=no-such-project&agent=station:usage");
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "visible" });
    assert.equal(await page.getByTestId("shell-v2-station-panel").getAttribute("aria-labelledby"), "station-tab-usage");
    const projNotice = page.getByTestId("project-missing-notice");
    await projNotice.waitFor({ state: "visible" });
    assert.match((await projNotice.textContent()) ?? "", /no-such-project/i);
  });
});

test("Escape closes open stations and keeps the address, reload, Back and Forward in sync", { skip, timeout: 120_000 }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: SKIN_INIT,
      defaultTimeout: 10_000,
    });

    const panel = page.getByTestId("shell-v2-station-panel");
    await panel.waitFor({ state: "visible" });
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-timeline");

    // 1. Usage -> Escape -> Timeline, address clears agent=, reload stays on Timeline.
    await clickStationTab(page, "usage");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:usage");
    await assertStationOnScreen(page, "usage", "open Usage");

    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !new URL(location.href).searchParams.has("agent"));
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-timeline", "Escape closes Usage to Timeline");
    assert.equal(new URL(page.url()).searchParams.get("team"), "vibesquad", "team kept after Escape");

    await page.reload();
    await panel.waitFor({ state: "visible" });
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-timeline", "Reload stays on Timeline after Escape");
    assert.equal(new URL(page.url()).searchParams.has("agent"), false, "Reload keeps agent= cleared");

    // 2. Blueprint -> Escape -> Back reopens Blueprint -> Forward returns to Timeline.
    await clickStationTab(page, "blueprint");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:blueprint");
    await assertStationOnScreen(page, "blueprint", "open Blueprint");

    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !new URL(location.href).searchParams.has("agent"));
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-timeline", "Escape closes Blueprint to Timeline");

    await page.goBack();
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:blueprint");
    await assertStationOnScreen(page, "blueprint", "Back reopens Blueprint");

    await page.goForward();
    await page.waitForFunction(() => !new URL(location.href).searchParams.has("agent"));
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-timeline", "Forward returns to Timeline");

    // 3. Reopening the same station via its tab works after Escape.
    await clickStationTab(page, "blueprint");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:blueprint");
    await assertStationOnScreen(page, "blueprint", "reopen Blueprint after Escape");

    // 4. Pasted Wireframe screen -> Escape closes to Timeline and clears agent=.
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&agent=wireframe:cockpit");
    await panel.waitFor({ state: "visible" });
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-wireframe");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !new URL(location.href).searchParams.has("agent"));
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-timeline", "Escape closes Wireframe to Timeline");

    // 5. Escape on Timeline itself is a no-op (keeps Timeline and its address).
    await clickStationTab(page, "timeline");
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "station:timeline");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    assert.equal(new URL(page.url()).searchParams.get("agent"), "station:timeline", "Escape on Timeline keeps address");
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-timeline", "Escape on Timeline keeps Timeline open");
  });
});
