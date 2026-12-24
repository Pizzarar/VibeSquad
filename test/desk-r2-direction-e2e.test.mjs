import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { directionServer, endpoint } from "./helpers/desk-direction.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";
import { readTeamsConfig } from "../server/teams-file.mjs";
import { readInboxCards } from "../server/inbox.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

for (const theme of ["dark", "light"]) {
  test(`Normal Direction and Deferred persist in ${theme}`, { timeout: 240_000 + BROWSER_SLOT_WAIT_MS }, async t => {
    const { home, base } = await directionServer(t);
    writeFileSync(join(home, "inbox.json"), JSON.stringify([
      { id: "idea-12", title: "Add a compact project view", text: "Show the next milestone beside each project.",
        laneId: "design", teamId: "studio", scope: "UI", status: "parked", createdAt: new Date().toISOString() },
    ]));
    const { chromium } = resolvePlaywright({ npx: false });
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      // Exercise the real owner gate, file lock, validation and triage, isolated from the live daemon.
      let readOnly = false;
      const api = async route => {
        const req = route.request();
        const { pathname, search } = new URL(req.url());
        if (pathname === "/__vibesquad/health") {
          return route.fulfill({ json: { localAccess: readOnly ? "read-only" : "owner" } });
        }
        if (!["/api/teams", endpoint, "/__vibesquad/inbox", "/__vibesquad/inbox/triage"].includes(pathname)) {
          return route.fulfill({ status: 404, json: {} });
        }
        const response = await fetch(base + pathname + search, {
          method: req.method(), headers: ownerHeaders({ "content-type": "application/json", ...(
            req.headers()["if-match"] ? { "if-match": req.headers()["if-match"] } : {}
          ) }), body: req.postData(),
        });
        await route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
      };
      const { page } = await openPage({
        url: baseUrl + "/?team=studio", routes: null, routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 8_000,
      });
      const trigger = page.getByTestId("boring-direction-menu-btn");
      const menu = page.getByTestId("boring-direction-popover");
      const chip = page.getByTestId("boring-direction-chip").filter({ hasText: "Polish stopped" });
      const group = page.getByTestId("inbox-deferred");
      const deferredToggle = group.getByRole("button", { name: /Deferred \(1\)$/ });
      const card = group.getByTestId("inbox-card-idea-12");
      await page.getByRole("button", { name: "Projects", exact: true }).click();
      await page.locator("#station-projects-list").getByRole("button", { name: "Studio", exact: true }).click();
      assert.equal(await page.locator('html[data-vibe="boring"]').getAttribute("data-theme"), theme);
      await trigger.click();
      await menu.getByLabel("Stop polish").click();
      await chip.waitFor();
      assert.equal(readTeamsConfig(home).teams[0].direction.polishStopped, true);
      await page.reload();
      await chip.waitFor();
      await page.getByTestId("boring-tab-inbox").click();
      await chip.waitFor();
      await page.getByRole("button", { name: "Defer", exact: true }).click();
      await card.waitFor();
      assert.ok(readInboxCards(home)[0].parkedAt);
      await deferredToggle.click();
      assert.equal(await card.count(), 0);
      await deferredToggle.click();
      await card.waitFor();
      await page.reload();
      assert.equal(await deferredToggle.getAttribute("aria-expanded"), "false");
      assert.equal(await card.count(), 0);
      await deferredToggle.click();
      await card.waitFor();
      await chip.waitFor();
      await page.getByTestId("boring-tab-overview").click();
      await trigger.click();
      await menu.waitFor();
      if (process.env.DIRECTION_SHOTS) {
        mkdirSync(process.env.DIRECTION_SHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.DIRECTION_SHOTS, `direction-${theme}.png`), animations: "disabled" });
      }
      await menu.getByLabel("Commit").fill("a1b2c3d");
      await menu.getByLabel("Release version").fill("0.4.1");
      await menu.getByLabel("Items").fill("idea-12, decision:34\nplan:docs/PLAN.md");
      await menu.getByRole("button", { name: "Freeze release scope" }).click();
      await menu.getByText(/Release scope frozen · 0.4.1/).waitFor();
      await chip.getByText("Frozen 0.4.1 · Polish stopped", { exact: true }).waitFor();
      assert.deepEqual(readTeamsConfig(home).teams[0].direction.releaseFreeze.items, ["idea-12", "decision:34", "plan:docs/PLAN.md"]);
      await menu.getByRole("button", { name: "Unfreeze" }).click();
      await menu.getByLabel("Commit").waitFor();
      assert.deepEqual(readTeamsConfig(home).teams[0].direction, { polishStopped: true });

      readOnly = true;
      await page.reload();
      await trigger.click();
      await menu.getByText("Only the owner can change direction.").waitFor();
      await menu.getByText("Polish stopped", { exact: true }).waitFor();
      await menu.getByText("Release scope open", { exact: true }).waitFor();
      assert.equal(await menu.locator("button, input, textarea").count(), 0);
    });
  });
}
