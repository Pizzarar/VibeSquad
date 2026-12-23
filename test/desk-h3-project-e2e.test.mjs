import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

for (const theme of ["dark", "light"]) {
  test(`H3 project stations, lane workers and Apply in ${theme}`, async t => {
    const { chromium } = resolvePlaywright({ npx: false });
    const screenshots = process.env.VS_H3_SCREENSHOTS || join(homedir(), ".cache", "vs-test-tmp", "desk-h3-project");
    mkdirSync(screenshots, { recursive: true });
    const captured = [];
    const authorizationRequests = [];
    let sourceAgentId;
    const timestamp = "2026-12-15T18:00:00.000Z";
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&crowd=1&team=vibesquad",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, route => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "owner" } });
          if (path === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items: [], agentsOk: true } });
          if (path === "/__vibesquad/proposals") return route.fulfill({ json: { ok: true, proposals: [] } });
          if (path.startsWith("/__vibesquad/proposals/") && path.endsWith("/authorize")) authorizationRequests.push(path);
          if (path === "/__vibesquad/proposals/apply") {
            captured.push(route.request().postDataJSON());
            return route.fulfill({ json: { ok: true, proposalId: "prop-test", stage: "captured" } });
          }
          if (/\/runner\/agents\/demo-(hub-overlord|lead-vs)\/timeline$/.test(path)) {
            sourceAgentId = path.split("/").at(-2);
            return route.fulfill({ json: { entries: [{ timestamp, item: { type: "assistant_message", text: "Explore a smaller project header" } }] } });
          }
          return route.fulfill({ status: 404, json: {} });
        }]],
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 8_000,
      });

      const project = page.getByTestId("boring-project-view");
      const trinity = project.getByTestId("boring-project-trinity");
      const strip = project.getByTestId("boring-lane-strip");
      for (const role of ["overlord", "riffbot", "bugs"]) await trinity.getByTestId(`boring-project-core-${role}`).waitFor();
      await project.getByTestId("context-chip").waitFor();
      assert.equal(await trinity.getByText("Chat · view promises", { exact: true }).count(), 1);
      assert.equal(await strip.getByText("RiffBot", { exact: true }).count(), 0);
      const actions = trinity.getByRole("button", { name: /actions$/ });
      await actions.first().waitFor();
      assert.equal(await actions.count(), 2);
      const workers = trinity.getByTestId("boring-project-desk-workers");
      const attentionRows = workers.getByTestId(/^boring-project-worker-/);
      const deskBadge = trinity.getByTestId("boring-project-desk-attention").locator(".boring-badge");
      await attentionRows.first().waitFor();
      const shown = Number(await deskBadge.innerText());
      assert.ok(shown > 0);
      assert.equal(await attentionRows.count(), shown);
      assert.equal(await attentionRows.filter({ visible: true }).count(), shown);
      await workers.getByTestId("boring-project-worker-demo-aud").waitFor();
      const viewports = [{ width: 1440, height: 900 }, { width: 1280, height: 720 }];
      if (theme === "dark") viewports.push({ width: 600, height: 900 });
      for (const viewport of viewports) {
        // Keep the desktop shell mounted for its 600px layout check. The normal phone route has its own cockpit.
        if (viewport.width === 600) await page.evaluate(() => Object.defineProperty(window, "innerWidth", { get: () => Math.max(601, window.visualViewport.width), configurable: true }));
        await page.setViewportSize(viewport);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
        assert.ok((await trinity.boundingBox()).y < (await strip.boundingBox()).y);
        if (viewport.width <= 720) {
          assert.equal(await page.getByTestId("boring-main").evaluate(el => getComputedStyle(el).gridColumnStart), "1");
          assert.equal(await page.getByTestId("boring-sidebar").count(), 0);
        }
        await page.screenshot({ path: join(screenshots, `project-${viewport.width}x${viewport.height}-${theme}.png`), animations: "disabled" });
      }
      await page.setViewportSize({ width: 1280, height: 720 });

      await trinity.getByRole("button", { name: "★ Overlord actions" }).click();
      const apply = page.getByRole("menuitem", { name: "Apply to Promise" });
      await apply.click();
      const dialog = page.getByRole("dialog", { name: "Apply to Promise" });
      const preview = dialog.locator('blockquote[aria-label="Source excerpt"]');
      assert.equal(await preview.textContent(), "Explore a smaller project header");
      assert.equal(await dialog.getByRole("button", { name: /authorize/i }).count(), 0);
      assert.equal(captured.length, 0);
      await dialog.getByLabel("Lane", { exact: true }).selectOption("ui-bois");
      await dialog.getByRole("button", { name: "Capture promise" }).click();
      await dialog.waitFor({ state: "hidden" });
      assert.deepEqual(captured, [{
        teamId: "vibesquad", laneId: "ui-bois", sourceRef: `message:${sourceAgentId}/${timestamp}`,
        text: "Explore a smaller project header", title: "Explore a smaller project header", kind: "explore",
      }]);

      assert.deepEqual(authorizationRequests, []);

      await trinity.getByRole("button", { name: "RiffBot actions" }).click();
      await apply.click();
      await dialog.getByRole("alert").filter({ hasText: "Could not load the conversation" }).waitFor();
      const note = dialog.getByRole("textbox", { name: "Note from RiffBot" });
      assert.equal(await note.evaluate(el => document.activeElement === el), true);
      await dialog.getByRole("button", { name: "Cancel" }).click();

      const lane = strip.getByTestId("boring-lane-row-ui-bois");
      await lane.getByTestId("boring-project-lead-ui-bois").waitFor();
      await lane.getByTestId("boring-project-brainstorm-ui-bois").waitFor();
      await lane.getByTestId("boring-project-worker-demo-crowd-ui-bois-3").waitFor();
      await lane.getByRole("button", { name: /project lane actions/ }).click();
      await page.getByRole("menuitem", { name: "Apply to Promise" }).click();
      const laneNote = dialog.getByRole("textbox", { name: /Note from/ });
      await laneNote.waitFor();
      assert.equal(await laneNote.evaluate(el => document.activeElement === el), true);
      assert.equal(captured.length, 1);
      await dialog.getByRole("button", { name: "Cancel" }).click();

      const fold = lane.getByTestId("boring-project-workers-fold-ui-bois");
      assert.match(await fold.innerText(), /\d+ (running|quiet|idle)/);
      await fold.click();
      await page.getByTestId("boring-context-panel").getByRole("tab", { name: "Workers", selected: true }).waitFor();

      await page.getByRole("button", { name: "Projects", exact: true }).click();
      await page.locator("#station-projects-list").getByRole("button", { name: "Main Game Project", exact: true }).click();
      await trinity.getByRole("button", { name: "★ Overlord no agent" }).waitFor();
      assert.equal(await actions.count(), 0);
    });
  });
}
