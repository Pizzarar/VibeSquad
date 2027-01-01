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
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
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
      const decide = station.getByTestId("boring-decisions-nav");
      await button(homeDecide, olderDecision).waitFor();
      // Classic Home mounts the shared proposal poll, so the count settles from in-flight "N+" to exact "N".
      await homeDecide.getByText(String(items.length), { exact: true }).waitFor();
      const homeCount = Number(await homeTotal.innerText());
      assert.equal(await preview.count(), items.length);
      const previewTitles = await preview.locator(".home-row-link").allTextContents();
      assert.deepEqual(previewTitles, [olderDecision, newerDecision]);
      assert.equal(await homeDecide.getByRole("button", { name: /^▸ \d+ more in Decide$/ }).count(), 0);
      assert.equal(await badge.innerText(), `· ${homeCount}`);
      assert.equal(await decide.getAttribute("aria-label"), `Decide, ${homeCount} open`);
      assert.equal(homeCount, items.length, "Home Decide badge counts open asks only");
      await decide.click();
      const view = page.getByTestId("boring-decisions-view");
      await view.waitFor();
      await view.getByTestId("one-decide-count").getByText(`${items.length} asks need you`, { exact: true }).waitFor();
      const deferredSummary = view.locator("summary.boring-decision-deferred-summary");
      if (await deferredSummary.count()) await deferredSummary.click();
      for (const item of items) {
        await view.getByTestId(`boring-decision-card-${item.id}`).waitFor();
      }
      assert.equal(await station.getByTestId("boring-decisions-nav-count").innerText(), `· ${items.length}`);
      assert.equal(await decide.getAttribute("aria-label"), `Decide, ${items.length} open`);
      await view.getByTestId("decide-stopped-agents").waitFor();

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
        assert.equal(await badge.innerText(), `· ${homeCount}`);
        assert.equal(await badge.getAttribute("data-tone"), "error");
        assert.equal(await view.getByTestId("one-decide-count").innerText(), `${homeCount} asks need you`);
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
      await page.getByTestId("boring-decision-empty").filter({ hasText: /2 items hidden by the filter/ }).waitFor();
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
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1")',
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
    const drag = async (from, to, mode = "commit") => {
      const grip = card(from).locator(".home-drag-grip");
      await grip.scrollIntoViewIfNeeded();
      // Keep both the target's top drop zone and the source grip inside the visible scroller bounds (headers occupy y < 89).
      await page.evaluate(([fromId, toId]) => {
        const scroller = document.querySelector(".boring-dashboard-wrap");
        const fromGrip = document.querySelector(`[data-testid="home-project-${fromId}"] .home-drag-grip`);
        const toCard = document.querySelector(`[data-testid="home-project-${toId}"]`);
        if (!scroller || !fromGrip || !toCard) return;
        const sr = scroller.getBoundingClientRect();
        const tr = toCard.getBoundingClientRect();
        const fr = fromGrip.getBoundingClientRect();
        if (tr.top < sr.top) scroller.scrollTop -= (sr.top - tr.top) + 12;
        else if (fr.bottom > sr.bottom) scroller.scrollTop += (fr.bottom - sr.bottom) + 12;
      }, [from, to]);
      const source = await grip.boundingBox();
      const target = await card(to).boundingBox();
      const dropX = target.x + target.width / 2;
      const dropY = target.y + 8;
      assert.ok(source.y >= 0 && source.y + source.height <= 900, `source grip out of viewport: ${JSON.stringify(source)}`);
      assert.ok(dropY >= 89 && dropY <= 900, `target drop point out of visible scroller: ${dropY}`);
      await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
      await page.mouse.down();
      await page.mouse.move(dropX, dropY, { steps: 8 });
      const hitTestId = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("[data-testid]")?.getAttribute("data-testid") ?? null, [dropX, dropY]);
      assert.equal(hitTestId, `home-project-${to}`, `pointer must land on target card ${to}`);
      if (mode === "cancel") {
        assert.equal(await card(to).getAttribute("data-drop"), "before");
        await page.keyboard.press("Escape");
        await page.locator(`[data-testid="home-project-${to}"][data-drop]`).waitFor({ state: "detached" });
      } else if (mode === "reject") {
        assert.equal(await card(to).getAttribute("data-drop"), null);
      }
      await page.mouse.up();
    };
    await card("Gamma").waitFor();
    assert.deepEqual(await order(), ["Main", "Alpha", "Beta", "Gamma"]);
    assert.equal(await card("Beta").locator(".home-lane-link").count(), 6);
    assert.equal(await card("Beta").getByRole("button", { name: /^▸ \d+ more$/ }).count(), 0);
    await card("Main").getByRole("button", { name: "Open Main Buddy chat" }).waitFor();
    assert.equal(await card("Main").locator(".home-drag-grip").count(), 0);
    await drag("Beta", "Alpha", "cancel");
    await drag("Gamma", "Alpha", "reject");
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
