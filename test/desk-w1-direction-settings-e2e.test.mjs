import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { readTeamsConfig } from "../server/teams-file.mjs";
import { directionServer, endpoint, team } from "./helpers/desk-direction.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const autonomyCopy = {
  Explore: "Authorized Explore only.",
  Build: "Allows authorized Explore and Deliver work.",
  Health: "Maintenance only. Explore is blocked.",
  Leave: "No new workers (including Review) or idle kicks.",
};

for (const theme of ["dark", "light"]) {
  test(`Normal Direction settings persist in ${theme} and navigation never writes teams`, { timeout: 120_000 + BROWSER_SLOT_WAIT_MS }, async t => {
    const { home, file, base } = await directionServer(t);
    const other = { id: "garden", name: "Garden", paths: [], lanes: [{ id: "garden", name: "Garden hub", hub: true }], direction: { priority: "park" } };
    writeFileSync(file, JSON.stringify({ teams: [team, other], folders: [] }));
    const { chromium } = resolvePlaywright({ npx: false });
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      let readOnly = false;
      const writes = [];
      const proposalReads = [];
      const choices = (...records) => [{ id: "p1", choices: records.map(([summary, day], i) => ({
        id: "c" + i, summary, createdAt: `2026-12-${day}T10:00:00Z`,
      })) }];
      let delayGarden = false;
      let releaseGarden;
      let gardenPending;
      const gardenStarted = new Promise(resolve => { gardenPending = resolve; });
      const api = async route => {
        const req = route.request();
        const { pathname, searchParams } = new URL(req.url());
        if (pathname === "/__vibesquad/health") {
          return route.fulfill({ json: { localAccess: readOnly ? "read-only" : "owner" } });
        }
        if (pathname === "/__vibesquad/proposals") {
          const project = searchParams.get("team");
          const laneId = searchParams.get("lane");
          proposalReads.push([project, laneId, req.method()]);
          if (project === "garden" && laneId === "garden") {
            if (!delayGarden) return route.fulfill({ json: { ok: true, laneId, proposals: [] } });
            await new Promise(resolve => {
              releaseGarden = resolve;
              gardenPending();
            });
            return route.fulfill({ json: { ok: true, laneId, proposals: choices(["Garden choice", 15]) } }).catch(() => {});
          }
          if (project === "studio" && laneId === "studio") {
            return route.fulfill({ json: { ok: true, laneId, proposals: choices(
              ["Newest studio choice", 16], ["Old studio choice", 11], ["Oldest studio choice", 10],
            ) } });
          }
          if (project === "studio" && laneId === "design") {
            if (theme === "light") return route.fulfill({ status: 409, json: { ok: false } });
            return route.fulfill({ json: { ok: true, laneId, proposals: choices(["Design choice", 15]) } });
          }
          return route.fulfill({ status: 400, json: { ok: false } });
        }
        if (/^\/(api|__vibesquad)\/teams(\/|$)/.test(pathname) && req.method() !== "GET") writes.push(pathname);
        if (!["/api/teams", endpoint].includes(pathname)) return route.fulfill({ status: 404, json: {} });
        const revision = req.headers()["if-match"];
        const headers = { "content-type": "application/json", ...(revision && { "if-match": revision }) };
        const res = await fetch(base + pathname, {
          method: req.method(), headers: readOnly ? headers : ownerHeaders(headers), body: req.postData(),
        });
        await route.fulfill({ status: res.status, contentType: "application/json", body: await res.text() });
      };
      const { page } = await openPage({
        url: baseUrl + "/?team=studio", routes: null, routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: theme === "light" ? { width: 1280, height: 720 } : { width: 1920, height: 1080 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 8_000,
      });
      const trigger = page.getByTestId("boring-direction-menu-btn");
      const menu = page.getByTestId("boring-direction-popover");
      const button = name => menu.getByRole("button", { name, exact: true });
      const directionChip = page.getByTestId("boring-direction-chip");
      const held = directionChip.filter({ hasText: /\bHeld\b/ });
      const current = () => readTeamsConfig(home).teams[0].direction;
      const inbox = page.getByTestId("boring-tab-inbox");
      await page.getByRole("button", { name: "Projects", exact: true }).click();
      await page.locator("#station-projects-list").getByRole("button", { name: "Garden", exact: true }).click();
      await directionChip.filter({ hasText: "Priority park" }).waitFor();
      await inbox.click();
      await directionChip.filter({ hasText: "Priority park" }).waitFor();
      await page.getByTestId("boring-tab-overview").click();
      assert.deepEqual(proposalReads, []);
      await trigger.click();
      await menu.getByText("No choices recorded.", { exact: true }).waitFor();
      assert.deepEqual(proposalReads, [["garden", "garden", "GET"]]);
      assert.equal(await button("Park").getAttribute("aria-pressed"), "true");
      await trigger.click();
      delayGarden = true;
      await trigger.click();
      await gardenStarted;
      await page.getByRole("button", { name: "Projects", exact: true }).click();
      await page.locator("#station-projects-list").getByRole("button", { name: "Studio", exact: true }).click();
      releaseGarden();
      await directionChip.waitFor({ state: "detached" });
      await inbox.click();
      await directionChip.waitFor({ state: "detached" });
      await page.getByTestId("boring-tab-overview").click();
      await trigger.click();
      await menu.waitFor();
      const recent = menu.getByRole("region", { name: "Recent choices" });
      await recent.getByText("Newest studio choice", { exact: true }).waitFor();
      assert.deepEqual(await recent.locator("li > span").allTextContents(), theme === "light"
        ? ["Newest studio choice", "Old studio choice", "Oldest studio choice"]
        : ["Newest studio choice", "Design choice", "Old studio choice"]);
      assert.deepEqual(await recent.locator("li > small").allTextContents(), theme === "light"
        ? ["Desk · Dec 16", "Desk · Dec 11", "Desk · Dec 10"]
        : ["Desk · Dec 16", "Design · Dec 15", "Desk · Dec 11"]);
      assert.equal(await recent.locator("time").first().getAttribute("datetime"), "2026-12-16T10:00:00Z");
      assert.equal(await recent.getByText("Some lanes couldn't be read.", { exact: true }).count(), theme === "light" ? 1 : 0);
      assert.ok(await menu.evaluate(dialog => {
        const title = dialog.querySelector(".boring-direction-choices h3");
        const releaseForm = dialog.querySelector("form");
        return title.getBoundingClientRect().bottom <= dialog.getBoundingClientRect().bottom &&
          !!(title.compareDocumentPosition(releaseForm) & Node.DOCUMENT_POSITION_FOLLOWING);
      }), "Recent choices heading should be visible on open and precede the release form");
      await menu.getByRole("group", { name: "Autonomy · Not set", exact: true }).waitFor();
      assert.equal(await button("Not set").count(), 0);
      await button("Hold here").waitFor();
      assert.equal(current(), undefined);
      assert.deepEqual(proposalReads.slice(2).sort(), [["studio", "design", "GET"], ["studio", "studio", "GET"]]);
      for (const [mode, expected] of Object.entries(autonomyCopy)) {
        const descriptionId = await button(mode).getAttribute("aria-describedby");
        const description = menu.locator(`[id="${descriptionId}"]`);
        assert.equal(await description.textContent(), expected);
        assert.equal(await description.evaluate(el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return range.getClientRects().length;
        }), 1, mode + " explanation wraps");
      }
      for (const note of [
        "These modes apply whether you’re here or away.",
        "Direction Hold and Park pause work whether or not an autonomy mode is set. Scheduler holds, sleep, parked posture, spend caps, and quiet hours apply separately.",
        "Health allows work on bug, health, or maintenance lanes, or work the owner marks as maintenance. A deadline alone does not qualify.",
        "Release controls are separate from autonomy.",
      ]) await menu.getByText(note, { exact: true }).waitFor();
      assert.equal(await page.locator('html[data-vibe="boring"]').getAttribute("data-theme"), theme);
      assert.equal(await menu.locator('[aria-pressed="true"]').count(), 0);
      assert.deepEqual(writes, []);

      await button("Hold here").click();
      await held.waitFor();
      const { hold } = current();
      assert.equal(hold.by, "owner");
      assert.equal(new Date(hold.at).toISOString(), hold.at);
      await button("Push").click();
      await button("Build").click();
      await menu.getByRole("button", { name: "Build", pressed: true }).waitFor();
      await menu.getByRole("group", { name: "Autonomy", exact: true }).waitFor();
      assert.equal(await menu.getByText("Not set").count(), 0);
      assert.deepEqual(current(), { hold, priority: "push", autonomy: "build" });
      await page.reload();
      await held.waitFor();
      await trigger.click();
      await button("Release hold").waitFor();
      for (const name of ["Push", "Build", "Release hold"]) {
        assert.equal(await button(name).getAttribute("aria-pressed"), "true");
      }
      assert.deepEqual(writes, [endpoint, endpoint, endpoint]);
      if (process.env.DIRECTION_SHOTS) {
        mkdirSync(process.env.DIRECTION_SHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.DIRECTION_SHOTS, `w1-${theme}.png`), animations: "disabled" });
      }
      await button("Release hold").click();
      await held.waitFor({ state: "hidden" });
      assert.deepEqual(current(), { hold: null, priority: "push", autonomy: "build" });
      const readCount = proposalReads.length;
      readOnly = true;
      await page.reload();
      await trigger.click();
      await menu.getByText("Only the owner can change direction.").waitFor();
      assert.deepEqual(await menu.locator(".boring-direction-current").allTextContents(), ["Push", "Build"]);
      assert.equal(await button("Park").count(), 0);
      await menu.getByText("No hold", { exact: true }).waitFor();
      assert.equal(await button("Hold here").count(), 0);
      for (const description of Object.values(autonomyCopy)) {
        await menu.getByText(description, { exact: true }).waitFor();
      }
      assert.equal(await recent.count(), 0);
      assert.equal(proposalReads.length, readCount);
      assert.deepEqual(writes, [endpoint, endpoint, endpoint, endpoint]);
    });
  });
}
