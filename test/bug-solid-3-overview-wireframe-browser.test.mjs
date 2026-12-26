// idea-3570: opening Project overview must keep the Wireframe station mounted in one tree
// (same DOM node, active view preserved), and verify whether remountCache is still needed
// for tab switches or view switches (Home / Decisions).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const AGENTS = [
  { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
];
const TEAMS = [
  { id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "old-done", name: "Finished lane", state: "done" }] },
];

const openMockOverview = async (page) => {
  await page.getByTestId("shell-v2-mock-more-trigger").click();
  await page.getByTestId("shell-v2-mock-overview").click();
};

const openClassicOverview = async (page) => {
  await page.locator(".shell-v2-cockpit-menu > summary").click();
  await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
};

const clickStationTab = async (page, id) => {
  const tab = page.locator(`#station-tab-${id}`);
  if (!await tab.isVisible()) await page.getByTestId("shell-v2-mock-more-trigger").click();
  await tab.click();
};

async function visit(t, body, { skin = "on" } = {}) {
  const skinInit = skin === "off" ? `localStorage.setItem("vs.skin","off");` : "";
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      defaultTimeout: 10000,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `${skinInit}localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.theme","dark");
        window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen&&this.onopen(); this.onmessage({data:JSON.stringify({kind:"connected"})}); this.onmessage({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(AGENTS)}})});},50);} close(){} addEventListener(){} };`,
      routeHandlers: [
        ["**/__vibesquad/**", r => r.request().method() === "GET" ? r.fallback() : r.fulfill({ status: 403, json: { ok: false } })],
        ["**/api/teams", r => r.fulfill({ json: { teams: TEAMS, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/settings", r => r.request().method() === "POST" ? r.fulfill({ json: { ok: true } }) : r.fallback()],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/scheduler/status", r => r.fulfill({ json: { projects: { vibesquad: { waveNumber: 1 } }, work: [], laneNext: {}, promises: [] } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: true }] } })],
        [/\/__vibesquad\/return(?:\?|$)/, r => r.fulfill({ json: { projects: [] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        [/\/__vibesquad\/ui-pack/, r => r.fulfill({ json: { ok: true, screens: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/__vibesquad\/proposals(?:\/|\?|$)/, r => r.fulfill({ json: { ok: true, items: [], proposals: [], stages: {} } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1",
    });
    await body(page);
  });
}

for (const skin of ["off", "on"]) {
  test(`idea-3570 (skin=${skin}): Wireframe station stays mounted across Project overview`, { skip, timeout: 90_000 }, async (t) => {
    await visit(t, async (page) => {
      if (skin === "on") await page.getByTestId("shell-v2-mock-more-trigger").waitFor();
      else await page.getByTestId("shell-v2-build-timeline").waitFor();
      await clickStationTab(page, "wireframe");
      const panel = page.getByTestId("shell-v2-station-panel");
      await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-wireframe");
      // Switch to Boxes view so we can check in-page state survival too.
      const boxesBtn = panel.getByRole("tab", { name: "Boxes" });
      await boxesBtn.waitFor({ timeout: 5000 }).catch(() => {});
      const hasBoxes = (await boxesBtn.count()) > 0;
      if (hasBoxes) await boxesBtn.click();
      const boxesBefore = hasBoxes ? await boxesBtn.getAttribute("aria-selected") : null;
      const ariaBefore = hasBoxes ? await panel.getByRole("tab").evaluateAll(els => els.map(e => [e.textContent?.trim(), e.getAttribute("aria-selected")])) : [];
      console.log(`skin=${skin} boxesBefore=${boxesBefore} tabsBefore=${JSON.stringify(ariaBefore)}`);

      await page.evaluate(() => {
        const p = document.querySelector('[data-testid="shell-v2-station-panel"]');
        const child = p?.querySelector(".wf-body, .wireframe-body, .wireframe-station, .wf-shell, .wf-station") ?? p?.firstElementChild;
        window.__idea3570 = { panel: p, child };
      });

      const urlBefore = page.url();
      if (skin === "on") await openMockOverview(page);
      else await openClassicOverview(page);
      const toggle = page.getByTestId("boring-done-lanes-toggle");
      await toggle.waitFor();
      const urlDuring = page.url();

      assert.equal(await panel.getAttribute("hidden"), "", "station panel must stay mounted and hidden while Project overview is open");
      const during = await page.evaluate(() => ({
        samePanel: document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__idea3570.panel,
        sameChild: (document.querySelector('[data-testid="shell-v2-station-panel"]')?.querySelector(".wf-body, .wireframe-body, .wireframe-station, .wf-shell, .wf-station") ?? document.querySelector('[data-testid="shell-v2-station-panel"]')?.firstElementChild) === window.__idea3570.child,
      }));
      assert.equal(during.samePanel, true, "station panel DOM node must not remount during overview");
      assert.equal(during.sameChild, true, "WireframeBody DOM node must not remount during overview");

      await clickStationTab(page, "wireframe");
      await page.waitForFunction(() => !document.querySelector('[data-testid="shell-v2-station-panel"]')?.hasAttribute("hidden"));
      assert.equal(await toggle.isVisible(), false, "Project overview must close when returning to Wireframe");
      const urlAfter = page.url();
      console.log(`skin=${skin} urls: before=${urlBefore} during=${urlDuring} after=${urlAfter}`);
      const after = await page.evaluate(() => ({
        samePanel: document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__idea3570.panel,
        sameChild: (document.querySelector('[data-testid="shell-v2-station-panel"]')?.querySelector(".wf-body, .wireframe-body, .wireframe-station, .wf-shell, .wf-station") ?? document.querySelector('[data-testid="shell-v2-station-panel"]')?.firstElementChild) === window.__idea3570.child,
      }));
      assert.equal(after.samePanel, true, "station panel DOM node must remain identical after returning from overview");
      assert.equal(after.sameChild, true, "WireframeBody DOM node must remain identical after returning from overview");
      if (hasBoxes) {
        const ariaAfter = await panel.getByRole("tab").evaluateAll(els => els.map(e => [e.textContent?.trim(), e.getAttribute("aria-selected")]));
        console.log(`skin=${skin} tabsAfter=${JSON.stringify(ariaAfter)}`);
        assert.equal(await boxesBtn.getAttribute("aria-selected"), "true", "Boxes tab must stay selected after returning from overview");
      }

      // Also verify whether switching to another station tab (Usage -> Wireframe) unmounts WireframeBody.
      await clickStationTab(page, "usage");
      await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage");
      await clickStationTab(page, "wireframe");
      await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-wireframe");
      const afterTabSwitch = await page.evaluate(() => ({
        sameChild: (document.querySelector('[data-testid="shell-v2-station-panel"]')?.querySelector(".wf-body, .wireframe-body, .wireframe-station, .wf-shell, .wf-station") ?? document.querySelector('[data-testid="shell-v2-station-panel"]')?.firstElementChild) === window.__idea3570.child,
      }));
      console.log(`skin=${skin} hasBoxes=${hasBoxes} afterTabSwitch.sameChild=${afterTabSwitch.sameChild}`);

      // Opening Project overview and clicking a different station must close overview and switch to that station.
      if (skin === "on") await openMockOverview(page);
      else await openClassicOverview(page);
      await toggle.waitFor({ state: "visible" });
      await clickStationTab(page, "usage");
      await page.waitForFunction(() => !document.querySelector('[data-testid="shell-v2-station-panel"]')?.hasAttribute("hidden") && document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage");
      assert.equal(await toggle.isVisible(), false, "Project overview must close when switching to another station");
    }, { skin });
  });
}
