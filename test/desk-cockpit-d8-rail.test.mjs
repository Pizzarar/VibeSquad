import "./setup/hermetic.mjs";
import { join } from "node:path";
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
        ...TEAMS_REGISTRY.teams.map(team => ({ ...team, color: "#8f7bff" })),
        { id: "slimedrift", name: "SlimeDrift (Godot)", color: "#7be06a", lanes: [], paths: [] },
        { id: "studiosite", name: "Studio site", color: "#6cc4ff", folder: "Backlog", lanes: [], paths: [] },
      ],
    };
    const items = ["slimedrift", "slimedrift"].map((squad, n) => ({
      id: `ny-rail-${n}`, squad, lane: squad, source: "log",
      ask: `Decide item ${n}`, kind: "answer", ts: new Date().toISOString(),
    }));
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad",
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
      ],
    });
    const grid = page.getByTestId("shell-v2-cockpit-grid");
    const rail = grid.locator(".shell-v2-rail-slot").getByRole("navigation", { name: "Projects", exact: true });
    const slime = rail.getByRole("button", { name: /^SlimeDrift \(Godot\), 2 need you/ });
    const site = rail.getByRole("button", { name: /^Studio site, 0 need you, asleep$/ });
    await slime.waitFor();
    await site.waitFor();
    assert.equal(await slime.locator(".shell-v2-rail-badge").textContent(), "2");
    assert.equal(await site.locator(".shell-v2-rail-badge").count(), 0);
    assert.equal(await site.locator(".shell-v2-rail-icon").evaluate(el => getComputedStyle(el).filter), "saturate(0.25)");

    const shots = process.env.VS_TEST_RAIL_SHOTS;
    if (shots) {
      const dismissLan = page.getByTestId("dismiss-lan-banner-btn");
      if (await dismissLan.isVisible()) await dismissLan.click();
      await page.screenshot({ path: join(shots, "cockpit-1920.png"), animations: "disabled" });
    }

    assert.deepEqual(await slime.locator(".shell-v2-rail-icon, .shell-v2-rail-dot, .shell-v2-rail-badge")
      .evaluateAll(nodes => nodes.map(node => {
        const { width, height, borderRadius } = getComputedStyle(node);
        return [width, height, borderRadius];
      })), [["36px", "36px", "7px"], ["11px", "11px", "50%"], ["17px", "17px", "9px"]]);
    assert.equal(await slime.evaluate(el => getComputedStyle(el).borderRadius), "6px");
    assert.equal(await slime.locator(".shell-v2-rail-name").textContent(), "SlimeDrift");
    assert.match(await slime.getAttribute("title"), /^SlimeDrift \(Godot\): .+, 2 need you$/);
    assert.equal(await site.getAttribute("title"), "Studio site: Asleep");
    assert.ok(await rail.locator(".shell-v2-rail-name").evaluateAll(labels =>
      labels.every(label => label.scrollWidth <= label.clientWidth)));
    await slime.hover();
    assert.equal(await slime.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(30, 34, 57)");
    const light = rail.getByRole("button", { name: "Light", exact: true });
    const dark = rail.getByRole("button", { name: "Dark", exact: true });
    await light.click();
    await dark.waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
    await dark.click();
    await light.waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");

    const list = rail.locator(".shell-v2-rail-projects");
    await list.evaluate(el => { el.style.maxHeight = "100px"; });
    await rail.locator("button[aria-current=true]").focus();
    await page.keyboard.press("End");
    assert.equal(await site.evaluate(el => el === document.activeElement), true);
    assert.ok(await list.evaluate(el => el.scrollTop > 0));
    assert.ok(await light.isVisible());
    await list.evaluate(el => { el.style.removeProperty("max-height"); });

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
