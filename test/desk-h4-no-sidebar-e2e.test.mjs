import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

for (const theme of ["dark", "light"]) {
  test(`H4 sidebar jobs, selection and attention in ${theme}`, async t => {
    const { chromium } = resolvePlaywright({ npx: false });
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      const registry = structuredClone(TEAMS_REGISTRY);
      registry.teams[0].quickLanes = { bugs: "bug-chaser" };
      registry.teams[0].lanes.push({ id: "bug-chaser", name: "Bugs", paths: ["VibeSquad"] });
      const olderDecision = "Review the old save format";
      const newerDecision = "Review the new save format";
      const items = [newerDecision, olderDecision].map((ask, index) => ({
        id: `h4-ask-${index}`, squad: "efi", lane: "main-game", ask, ts: index === 0 ? Date.now() : Date.now() - 86_400_000,
        source: "log", structured: true, kind: "answer",
      }));
      const { page } = await openPage({
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: registry })],
          ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
          ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })], // A4: Decide checks pending proposals
        ],
        url: baseUrl + "/?demo=1&riff=1&crowd=1&lanes=24",
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 8_000,
      });
      const station = page.getByTestId("boring-station-bar");
      const home = page.getByTestId("boring-home-view");
      await home.waitFor();
      await page.waitForURL(url => url.searchParams.get("view") === "home");
      const button = (scope, name) => scope.getByRole("button", { name, exact: true });
      assert.equal(await page.locator(".boring-sidebar").count(), 0);
      assert.equal(await home.getByRole("heading", { name: "Watch" }).count(), 0);
      const checklist = {
        search: button(station, "Search (Ctrl+K)"),
        home: button(station, "Home"),
        try: button(station, "Try"),
        conference: button(station, "Conference"),
        return: station.getByTestId("boring-topbar-return-btn"),
        usage: station.getByTestId("boring-usage-btn"),
        settings: station.getByTestId("boring-settings-btn"),
        projects: button(station, "Projects"),
        folderCreation: button(home, "+ New folder"),
        newProject: button(home, "New project"),
      };
      for (const [job, target] of Object.entries(checklist)) assert.ok(await target.isVisible(), job);
      assert.equal(await station.getByTestId("boring-station-relay").count(), 1);
      const projectCard = home.getByTestId("home-project-vibesquad");
      const lanes = projectCard.locator(".home-lane-link");
      assert.equal(await lanes.count(), 5);
      const priorities = await lanes.locator("[data-status]").evaluateAll(badges => badges.map(badge => ({ error: 0, "needs you": 0, running: 1 })[badge.dataset.status] ?? 2));
      assert.deepEqual(priorities, [...priorities].sort((a, b) => a - b));
      const moreLanes = projectCard.getByRole("button", { name: /^▸ \d+ more$/ });
      const hidden = parseInt((await moreLanes.innerText()).replace("▸ ", ""), 10);
      await moreLanes.click();
      assert.equal(await lanes.count(), 5 + hidden);
      await button(projectCard, "▾ Show fewer").click();
      assert.equal(await lanes.count(), 5);
      await button(projectCard, "VibeSquad actions").click();
      const menu = page.getByRole("menu");
      await menu.getByRole("menuitem", { name: /Stop All Running/ }).waitFor();
      await menu.getByRole("menuitem", { name: "Remove project…" }).waitFor();
      await page.keyboard.press("Escape");

      const homeDecide = home.getByRole("region", { name: "Decide" });
      const preview = homeDecide.locator(".home-list > li");
      const homeTotal = homeDecide.getByTitle("Open items");
      const badge = station.getByTestId("boring-decisions-nav-count");
      await button(homeDecide, olderDecision).waitFor();
      const homeCount = Number(await homeTotal.innerText());
      assert.equal(await preview.count(), 5);
      const previewTitles = await preview.locator(".home-row-link").allTextContents();
      assert.deepEqual(new Set(previewTitles.slice(0, 2)), new Set(["Review · retry", "Audit - token scout"]));
      assert.equal(previewTitles[2], olderDecision);
      assert.equal(previewTitles.includes(newerDecision), false);
      assert.equal(await badge.innerText(), `· ${homeCount}`);
      const projectCounts = await home.getByRole("button", { name: /^\d+ need you in / }).allTextContents();
      const decide = station.getByTestId("boring-decisions-nav");
      await button(homeDecide, `▸ ${homeCount - 5} more in Decide`).click();
      const queue = page.getByTestId("boring-needs-you");
      await queue.waitFor();
      const rows = queue.getByTestId("boring-needs-you-item");
      const count = await rows.count();
      assert.ok(count > 5, "fixture exceeds the retired five-row limit");
      const decisionSummary = await page.getByTestId("boring-decision-summary").innerText();
      const decisions = parseInt(decisionSummary, 10) || 0;
      assert.equal(decisions, items.length);
      assert.equal(await station.getByTestId("boring-decisions-nav-count").innerText(), `· ${count + decisions}`);
      assert.equal(projectCounts.reduce((sum, badge) => sum + parseInt(badge, 10), 0), count);
      const dismissible = rows.filter({ has: page.getByTestId("boring-needs-dismiss") }).first();
      await dismissible.hover();
      await dismissible.getByRole("button", { name: /More actions/ }).focus();
      await dismissible.getByTestId("boring-needs-snooze").waitFor();
      await dismissible.getByTestId("boring-needs-dismiss").waitFor();
      await station.getByTestId("boring-decisions-nav").focus();
      await page.mouse.move(0, 0);

      const screenshots = process.env.VS_TEST_H4_SCREENSHOTS;
      if (screenshots) {
        for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }, ...(theme === "dark" ? [{ width: 600, height: 900 }] : [])]) {
          // Keep the desktop shell mounted while exercising its 600px CSS breakpoint.
          if (viewport.width === 600) await page.evaluate(() => Object.defineProperty(window, "innerWidth", {
            get: () => Math.max(601, window.visualViewport.width), configurable: true,
          }));
          await page.setViewportSize(viewport);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
          if (viewport.width === 600) assert.ok(await button(station, "More stations").isVisible());
          await page.screenshot({ path: join(screenshots, `decide-${viewport.width}x${viewport.height}-${theme}.png`), animations: "disabled" });
        }
        await page.setViewportSize({ width: 1440, height: 900 });
        if (theme === "dark") await page.evaluate(() => { delete window.innerWidth; });
      }

      await button(station, "Home").click();
      await decide.click();
      const pill = page.getByTestId("boring-decision-pill-vibesquad");
      await pill.click();
      assert.equal(await pill.getAttribute("aria-pressed"), "false");
      const assertGlobalAttention = async () => {
        assert.equal(await rows.count(), count);
        assert.equal(await badge.innerText(), `· ${homeCount}`);
        assert.equal(await badge.getAttribute("data-tone"), "error");
      };
      await assertGlobalAttention();
      await page.reload();
      await page.waitForFunction(total => document.querySelector('[data-testid="boring-decisions-nav-count"]')?.textContent === `· ${total}`, homeCount);
      assert.equal(await pill.getAttribute("aria-pressed"), "false");
      await assertGlobalAttention();
      await button(station, "Home").click();
      assert.equal(await homeTotal.innerText(), String(homeCount));
      assert.deepEqual(await preview.locator(".home-row-link").allTextContents(), previewTitles);

      const scopedUrl = new URL(page.url());
      scopedUrl.searchParams.set("view", "decisions");
      scopedUrl.searchParams.set("decisionProject", "vibesquad");
      await page.goto(scopedUrl.href);
      await page.getByText("0 open in selected projects", { exact: true }).waitFor();
      await assertGlobalAttention();
      await button(station, "Home").click();
      assert.equal(await homeTotal.innerText(), String(homeCount));
      for (const projectLink of await home.locator(".home-project-card .home-row-link").allTextContents()) {
        await home.locator(".home-project-card").getByRole("button", { name: projectLink, exact: true }).click();
        const trinity = page.getByTestId("boring-project-trinity");
        for (const role of ["overlord", "riffbot", "bugs"]) await trinity.getByTestId(`boring-project-core-${role}`).waitFor();
        if (projectLink === "VibeSquad") {
          const bugs = trinity.getByTestId("boring-project-core-bugs");
          const bugsActions = trinity.getByTestId("boring-lane-menu-_bugs");
          for (const open of [() => bugsActions.click(), () => bugs.click({ button: "right" })]) {
            await open();
            await menu.getByRole("menuitem", { name: /Stop All Running/ }).waitFor();
            await menu.getByRole("menuitem", { name: /^Crunch:/ }).waitFor();
            assert.equal(await menu.getByRole("menuitem", { name: /Remove/ }).count(), 0);
            await page.keyboard.press("Escape");
          }
        }
        await page.getByTestId("boring-overview-new-lane-btn").waitFor();
        await button(station, "Home").click();
      }
      const lane = projectCard.locator(".home-lane-link")
        .filter({ hasNot: page.getByText(/^(Desk|Bugs)$/) }).first();
      const laneName = await lane.locator("span").first().innerText();
      await lane.click();
      const laneCrumb = station.getByTestId("boring-crumb-lane");
      await laneCrumb.waitFor();
      assert.equal(await laneCrumb.innerText(), laneName);
      assert.equal(await station.locator('[aria-current="page"]').count(), 1);
      assert.equal(await station.getByTestId("boring-breadcrumb").locator('[aria-current="page"]').count(), 1);
      assert.ok(await button(station.getByTestId("boring-breadcrumb"), "Go to Home").isVisible());
      assert.equal(await station.getByTestId("boring-crumb-project").innerText(), "VibeSquad");
    });
  });
}

test("Home project drag persists order, keeps Main pinned and rejects cross-folder drops", async t => {
  const { chromium } = resolvePlaywright({ npx: false });
  const project = (id, extra = {}) => ({ id, name: id, color: "#789", paths: [], lanes: [], ...extra });
  const sixLanes = Array.from({ length: 6 }, (_, index) => ({ id: `lane-${index}`, name: `Lane ${index + 1}` }));
  let teams = [project("Alpha"), project("Beta", { lanes: sixLanes }), project("Main", { main: true }), project("Gamma", { folder: "Later" })];
  let saves = 0;
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1")',
      defaultTimeout: 8_000,
      routes: context => context.route("**/api/teams", route => {
        if (route.request().method() === "PUT") {
          teams = route.request().postDataJSON().teams;
          saves += 1;
        }
        return route.fulfill({ json: { teams, folders: [{ name: "Later" }], revision: String(saves) } });
      }),
    });
    const cards = page.locator(".home-project-card");
    const card = name => page.getByTestId(`home-project-${name}`);
    const order = () => cards.locator(".home-row-link").allTextContents();
    const drag = async (from, to, cancel = false) => {
      const grip = card(from).locator(".home-drag-grip");
      await grip.scrollIntoViewIfNeeded();
      const source = await grip.boundingBox();
      const target = await card(to).boundingBox();
      await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
      await page.mouse.down();
      await page.mouse.move(target.x + target.width / 2, target.y + 8, { steps: 8 });
      if (cancel) {
        assert.equal(await card(to).getAttribute("data-drop"), "before");
        await page.keyboard.press("Escape");
        await page.locator(`[data-testid="home-project-${to}"][data-drop]`).waitFor({ state: "detached" });
      }
      await page.mouse.up();
    };
    await card("Gamma").waitFor();
    assert.deepEqual(await order(), ["Main", "Alpha", "Beta", "Gamma"]);
    assert.equal(await card("Beta").locator(".home-lane-link").count(), 6);
    assert.equal(await card("Beta").getByRole("button", { name: /^▸ \d+ more$/ }).count(), 0);
    await card("Main").getByRole("button", { name: "Open Main Buddy chat" }).waitFor();
    assert.equal(await card("Main").locator(".home-drag-grip").count(), 0);
    await drag("Beta", "Alpha", true);
    await drag("Gamma", "Alpha");
    assert.deepEqual(await order(), ["Main", "Alpha", "Beta", "Gamma"]);
    assert.equal(saves, 0);
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/teams") && r.request().method() === "PUT" && r.ok()),
      drag("Beta", "Alpha"),
    ]);
    assert.equal(saves, 1);
    assert.deepEqual(teams.map(team => team.id), ["Beta", "Alpha", "Main", "Gamma"]);
    await page.reload();
    await card("Gamma").waitFor();
    assert.deepEqual(await order(), ["Main", "Beta", "Alpha", "Gamma"]);
  });
});
