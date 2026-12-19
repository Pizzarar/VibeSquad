import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("D-8 rail follows project selection, Decide counts, sleep state and the phone breakpoint", { timeout: 90_000, skip }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const registry = {
      ...TEAMS_REGISTRY,
      folders: [{ name: "Backlog", asleep: true }],
      teams: [
        ...TEAMS_REGISTRY.teams,
        { id: "slimedrift", name: "SlimeDrift", color: "#7be06a", lanes: [], paths: [] },
        { id: "studiosite", name: "Studio site", color: "#6cc4ff", folder: "Backlog", lanes: [], paths: [] },
      ],
    };
    const items = [1, 2].map(n => ({
      id: `ny-rail-${n}`, squad: "slimedrift", lane: "slimedrift", source: "log",
      ask: `Decide item ${n}`, kind: "answer", ts: new Date().toISOString(),
    }));
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
      ],
    });
    const grid = page.getByTestId("shell-v2-cockpit-grid");
    const rail = grid.locator(".shell-v2-rail-slot").getByRole("navigation", { name: "Projects", exact: true });
    const slime = rail.getByRole("button", { name: /^SlimeDrift, 2 need you/ });
    const site = rail.getByRole("button", { name: /^Studio site, 0 need you, asleep$/ });
    await slime.waitFor();
    await site.waitFor();
    assert.equal(await slime.locator(".shell-v2-rail-badge").textContent(), "2");
    assert.equal(await site.locator(".shell-v2-rail-badge").count(), 0);
    assert.equal(await site.locator(".shell-v2-rail-icon").evaluate(el => getComputedStyle(el).filter), "saturate(0.25)");

    // Use the real project route and keep the roving focus independent from selection.
    await slime.click();
    await page.waitForFunction(() => document.querySelector(".shell-v2-project-rail button[aria-current=true]")?.getAttribute("aria-label")?.startsWith("SlimeDrift"));
    assert.equal(await slime.evaluate(el => el === document.activeElement), true);
    await slime.press("ArrowDown");
    assert.equal(await site.evaluate(el => el === document.activeElement), true);
    assert.equal(await site.getAttribute("tabindex"), "0");
    assert.equal(await slime.getAttribute("tabindex"), "-1");
    assert.equal(await slime.getAttribute("aria-current"), "true");
    await site.press("ArrowUp");
    assert.equal(await slime.evaluate(el => el === document.activeElement), true);
    await site.click();
    await page.waitForFunction(() => document.querySelector(".shell-v2-project-rail button[aria-current=true]")?.getAttribute("aria-label")?.startsWith("Studio site"));
    assert.equal(await slime.getAttribute("aria-current"), null);
    assert.equal(await page.getByTestId("shell-v2-project").textContent(), "Studio site");
    await page.getByTestId("boring-asleep-bar").waitFor();

    for (const viewport of [{ width: 1920, height: 1080 }, { width: 1280, height: 800 }]) {
      await page.setViewportSize(viewport);
      const railBounds = await rail.boundingBox();
      const track = await grid.locator(":scope > .shell-v2-track").boundingBox();
      assert.ok(railBounds.x + railBounds.width <= track.x);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.match(await rail.evaluate(el => getComputedStyle(el).paddingBottom), /^8px$/);
    }
    await page.setViewportSize({ width: 700, height: 844 });
    assert.equal(await rail.isVisible(), false);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await page.locator(".shell-v2-project-rail").count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});
