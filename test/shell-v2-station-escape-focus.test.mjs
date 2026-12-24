import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SCHEDULER_FIXTURE = {
  projects: {
    vibesquad: { project: "vibesquad", held: false, waveNumber: 4, spendingLimit: { maxUsd: 600, maxTokens: 2_000_000 } },
  },
  work: [
    { workId: "w-active", project: "vibesquad", lane: "vibesquad", state: "active", nextAction: "Build top strip", spend: { usd: 4.16, tokens: 45000 } },
  ],
};

function makeRoutes() {
  return [
    ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } })],
    ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, ...SCHEDULER_FIXTURE, events: [], pending: {} } })],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: [] } })],
  ];
}

async function openCockpit(openPage, baseUrl, { skin, width = 1280, height = 800 }) {
  const skinInit = skin ? `localStorage.setItem("vs.skin", ${JSON.stringify(skin)});` : `localStorage.setItem("vs.skin", "off");`;
  const { page } = await openPage({
    routeHandlers: makeRoutes(),
    url: baseUrl + "/?demo=1&riff=1",
    contextOptions: { viewport: { width, height }, colorScheme: "dark" },
    initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); ${skinInit} localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
    defaultTimeout: 10_000,
  });
  if (skin === "final-mock") {
    await page.getByTestId("shell-v2-project-switcher").click();
    await page.locator("#shell-v2-mock-project-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
  } else {
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
  }
  await page.getByTestId("shell-v2-cockpit-grid").waitFor();
  return page;
}

const activeInfo = page => page.evaluate(() => {
  const el = document.activeElement;
  if (!el) return { tag: null, id: "", className: "", isBody: true, connected: false, visible: false };
  return {
    tag: el.tagName,
    id: el.id || "",
    className: typeof el.className === "string" ? el.className : "",
    text: (el.textContent || "").trim().slice(0, 40),
    isBody: el === document.body || el === document.documentElement,
    connected: el.isConnected,
    visible: el.getClientRects().length > 0,
  };
});

test("idea-3432 skin OFF: Escape closing station while widening past 1399px lands focus on a live tab, never body", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const page = await openCockpit(openPage, baseUrl, { skin: null, width: 1280, height: 800 });

    // 1. Narrow layout shows the "Stations" disclosure button.
    const stationsSummary = page.locator(".shell-v2-cockpit-stations > summary");
    await stationsSummary.waitFor({ state: "visible" });

    // Open a primary station (Blueprint) via Stations menu.
    await stationsSummary.click();
    await page.locator("#station-tab-blueprint").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();

    // Press Escape AND widen past 1399px together (no wait between them).
    const escapePromise = page.keyboard.press("Escape");
    const resizePromise = page.setViewportSize({ width: 1440, height: 900 });
    await Promise.all([escapePromise, resizePromise]);
    await stationsSummary.waitFor({ state: "detached" });
    await page.waitForTimeout(100);

    const after1 = await activeInfo(page);
    assert.equal(after1.isBody, false, `Escape + widen past 1399px must not drop focus to body (got ${JSON.stringify(after1)})`);
    assert.equal(after1.connected && after1.visible, true, `focused element must be connected and visible (got ${JSON.stringify(after1)})`);
    // Skin OFF cockpit Escape closes the station back to Try, so focus lands on #station-tab-try (never body).
    assert.equal(after1.id, "station-tab-try", `focus should land on #station-tab-try (got ${JSON.stringify(after1)})`);

    // 2. Reverse race: start wide transition and fire Escape right as the layout flips past 1399px.
    await page.setViewportSize({ width: 1280, height: 800 });
    await stationsSummary.waitFor({ state: "visible" });
    await stationsSummary.click();
    await page.locator("#station-tab-blueprint").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();

    const resizeFirst = page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await resizeFirst;
    await stationsSummary.waitFor({ state: "detached" });
    await page.waitForTimeout(100);

    const after2 = await activeInfo(page);
    assert.equal(after2.isBody, false, `widen + immediate Escape must not drop focus to body (got ${JSON.stringify(after2)})`);
    assert.equal(after2.id, "station-tab-try", `focus should land on #station-tab-try (got ${JSON.stringify(after2)})`);

    // 2b. Stations menu OPEN with Blueprint active: Escape closes menu (keeping Blueprint open) + widen lands on #station-tab-blueprint.
    await page.setViewportSize({ width: 1280, height: 800 });
    await stationsSummary.waitFor({ state: "visible" });
    await stationsSummary.click();
    await page.locator("#station-tab-blueprint").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    await stationsSummary.click();
    await page.locator("#station-tab-blueprint").waitFor({ state: "visible" });
    await Promise.all([
      page.keyboard.press("Escape"),
      page.setViewportSize({ width: 1440, height: 900 }),
    ]);
    await stationsSummary.waitFor({ state: "detached" });
    await page.waitForTimeout(100);

    const after2b = await activeInfo(page);
    assert.equal(after2b.isBody, false, `Escape on open Stations menu + widen must not drop focus to body (got ${JSON.stringify(after2b)})`);
    assert.equal(after2b.id, "station-tab-blueprint", `focus should land on #station-tab-blueprint (got ${JSON.stringify(after2b)})`);

    // 3. Station inside More (Release) with Stations menu open while widening past 1399px: focus must land on More summary.
    await page.setViewportSize({ width: 1280, height: 800 });
    await stationsSummary.waitFor({ state: "visible" });
    await stationsSummary.click();
    await page.locator(".shell-v2-station-more-summary").click();
    await page.locator("#station-tab-release").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    await stationsSummary.click();
    await page.locator(".shell-v2-station-more-summary").waitFor({ state: "visible" });

    await Promise.all([
      page.keyboard.press("Escape"),
      page.setViewportSize({ width: 1440, height: 900 }),
    ]);
    await stationsSummary.waitFor({ state: "detached" });
    await page.waitForTimeout(100);

    const after3 = await activeInfo(page);
    assert.equal(after3.isBody, false, `Escape + widen from More station must not drop focus to body (got ${JSON.stringify(after3)})`);
    assert.match(after3.className, /shell-v2-station-more-summary/, `focus should land on More summary when station is in More (got ${JSON.stringify(after3)})`);
    assert.equal(after3.connected && after3.visible, true);

    // 4. Never steal focus the user put elsewhere when widening past 1399px.
    await page.setViewportSize({ width: 1280, height: 800 });
    await stationsSummary.waitFor({ state: "visible" });
    await stationsSummary.click();
    await page.locator("#station-tab-blueprint").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    const decideBtn = page.getByTestId("shell-v2-decide-open");
    await decideBtn.focus();
    await page.setViewportSize({ width: 1440, height: 900 });
    await stationsSummary.waitFor({ state: "detached" });
    await page.waitForTimeout(100);

    const after4 = await activeInfo(page);
    assert.equal(after4.text, (await decideBtn.innerText()).trim(), `widen must not steal focus user put on Decide (got ${JSON.stringify(after4)})`);
  });
});

test("idea-3432 skin ON (final-mock): Escape on overflowed/More tab and shrinking over a focused tab land focus on More", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const page = await openCockpit(openPage, baseUrl, { skin: "final-mock", width: 1920, height: 1040 });

    // 1. Focus a primary tab near the right edge (Conference), then shrink to 1280px so it overflows into More.
    const confTab = page.locator("#station-tab-conference");
    await confTab.waitFor({ state: "visible" });
    await confTab.focus();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForTimeout(250);

    // Confirm Conference actually moved into More at 1280px; if it did, focus must move to More summary, not body.
    const confInMore = await page.locator(".shell-v2-mock-more-menu #station-tab-conference").count();
    if (confInMore > 0) {
      const afterShrink = await activeInfo(page);
      assert.equal(afterShrink.isBody, false, `shrinking over a focused tab must not drop focus to body (got ${JSON.stringify(afterShrink)})`);
      assert.match(afterShrink.className, /shell-v2-mock-more-summary/, `focus should move to More summary when tab overflows (got ${JSON.stringify(afterShrink)})`);
    }

    // 2. Open Usage from More at 1280px, then press Escape: focus must land on More summary (not body).
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await page.locator(".shell-v2-mock-more-menu #station-tab-usage").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    await page.keyboard.press("Escape");
    // The new look has no Build page behind the stations: Escape goes back to the project's Timeline.
    await page.locator('#station-tab-usage[aria-pressed="false"]').waitFor({ state: "attached" });
    assert.equal(await page.locator("#station-tab-timeline").getAttribute("aria-pressed"), "true", "Escape returns to the Timeline");
    await page.waitForTimeout(100);

    const afterEsc = await activeInfo(page);
    assert.equal(afterEsc.isBody, false, `Escape on overflowed Usage tab must not drop focus to body (got ${JSON.stringify(afterEsc)})`);
    assert.match(afterEsc.className, /shell-v2-mock-more-summary/, `focus should land on More summary (got ${JSON.stringify(afterEsc)})`);
  });
});
