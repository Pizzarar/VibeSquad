import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { recordWorkSpend, setStudioCaps } from "../server/studio-allocator.mjs";
import { createWork, holdHere } from "../server/studio-scheduler.mjs";
import { readTeamsConfig } from "../server/teams-file.mjs";
import { directionServer, endpoint, team } from "./helpers/desk-direction.mjs";
import { lead, seedLeave, seedLeavePromise } from "./helpers/desk-leave.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const keepBuilding = "/__vibesquad/teams/studio/keep-building";

for (const theme of ["dark", "light"]) {
  test("Before you leave in Normal mode (" + theme + ")", { timeout: 60_000 + BROWSER_SLOT_WAIT_MS }, async t => {
    const gardenLead = { ...lead, id: "rn-garden", title: "Garden lead", labels: { ...lead.labels, team: "garden", lane: "landscape" } };
    const { home, base, file } = await directionServer(t, { backend: { listAgents: async () => [lead, gardenLead] } });
    writeFileSync(file, JSON.stringify({ teams: [
      team,
      { ...team, id: "garden", name: "Garden", lanes: [{ id: "landscape", name: "Landscape" }] },
      { id: "archive", name: "Archive", lanes: [] },
    ] }));
    seedLeave(home);
    seedLeavePromise(home);
    const { chromium } = resolvePlaywright({ npx: false });
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      const writes = [];
      const api = async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "owner" } });
        const body = req.postData();
        if (req.method() !== "GET" && /^\/(?:api|__vibesquad)\/teams(?:\/|$)/.test(url.pathname)) writes.push({ path: url.pathname, body });
        if (!["/api/teams", endpoint, keepBuilding, "/__vibesquad/leave"].includes(url.pathname)) return route.fulfill({ status: 404, json: {} });
        const revision = req.headers()["if-match"];
        const headers = ownerHeaders({ "content-type": "application/json", ...(revision && { "if-match": revision }) });
        const response = await fetch(base + url.pathname + url.search, { method: req.method(), headers, body });
        await route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
      };
      const { page } = await openPage({
        url: baseUrl + "/?team=studio", routes: null, routeHandlers: [[/\/(?:api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme, timezoneId: "America/New_York" },
        initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":' + JSON.stringify(theme) + '}))',
        defaultTimeout: 8_000,
      });
      const trigger = page.getByRole("button", { name: "Before you leave" });
      const sheet = page.getByRole("dialog", { name: "Before you leave" });
      await trigger.click();
      const studio = sheet.getByRole("article", { name: "Studio" });
      const garden = sheet.getByRole("article", { name: "Garden" });
      const archive = sheet.getByRole("article", { name: "Archive" });
      const summary = studio.locator("summary");
      await summary.waitFor();
      await garden.locator("summary").getByText("1 lane · 0 remaining blocks", { exact: true }).waitFor();
      await archive.locator("summary").getByText("No live leads or authorized proposals.", { exact: true }).waitFor();
      assert.deepEqual(await sheet.locator("details").evaluateAll(cards => cards.map(card => card.open)), [false, false, false]);
      assert.equal(await sheet.getByRole("heading", { name: "Authorized work" }).count(), 0);
      assert.match(await summary.innerText(), /1 lane · 1 authorized proposal · 2 remaining blocks · Max spend: 1 proposal cap/);
      for (const card of [studio, garden, archive]) {
        for (const control of [
          card.getByLabel("Priority"), card.getByLabel("Autonomy"),
          card.getByRole("button", { name: "Hold here" }), card.getByRole("checkbox", { name: "Keep building while I'm away" }),
        ]) {
          assert.equal(await control.isVisible(), true);
          assert.equal(await control.isEnabled(), true);
        }
      }

      // Tab through the visible departure controls to the native summary.
      for (let i = 0; i < 5; i++) await page.keyboard.press("Tab");
      assert.equal(await summary.evaluate(el => el === document.activeElement && el.matches(":focus-visible")), true);
      await page.keyboard.press("Enter");
      for (const label of ["Authorized work", "Likely stopping points", "Max spend"]) await studio.getByRole("heading", { name: label }).waitFor();
      for (const text of ["Design lead", "Studio lighting", "B2 Set the lighting", "B3 Verify the scenes", "UX", "Suite",
        "12 USD · 30 minutes", "Acceptance · Open the studio and inspect the lighting.", "Completion · All three preview scenes load."]) {
        await studio.getByText(text, { exact: text !== "Design lead" }).first().waitFor();
      }
      assert.deepEqual(await sheet.locator("details").evaluateAll(cards => cards.map(card => card.open)), [true, false, false]);
      await page.keyboard.press("Space");
      await studio.getByRole("heading", { name: "Authorized work" }).waitFor({ state: "hidden" });
      assert.equal(await page.locator('html[data-vibe="boring"]').getAttribute("data-theme"), theme);
      assert.equal(await studio.getByLabel("Priority").inputValue(), "");
      assert.equal(readTeamsConfig(home).teams[0].direction, undefined);
      assert.deepEqual(writes, []);
      await studio.getByLabel("Priority").selectOption("push");
      await page.waitForFunction(() => {
        const select = document.querySelector(".leave-settings select");
        return select?.value === "push" && !select.matches(":disabled");
      });
      assert.deepEqual(readTeamsConfig(home).teams[0].direction, { priority: "push" });
      assert.deepEqual(writes, [{ path: endpoint, body: '{"priority":"push"}' }]);
      await sheet.getByText(/Quiet hours.*(EST|EDT)/).waitFor();
      await sheet.getByText(/^Autonomy (live|not live)/).waitFor();
      const toggle = studio.getByRole("checkbox", { name: "Keep building while I'm away" });
      assert.equal(await toggle.isChecked(), false);
      await toggle.click();
      await studio.locator(".leave-overnight input:checked:enabled").waitFor();
      assert.equal(await studio.getByLabel("Autonomy").inputValue(), "build");
      assert.deepEqual(writes.at(-1), { path: keepBuilding, body: '{"enabled":true}' });
      await sheet.getByRole("button", { name: "Close" }).click();
      const opts = { homeDir: home };
      await setStudioCaps({ project: "studio", spendingLimit: { maxUsd: 50 } }, opts);
      await setStudioCaps({ spendCapUsd: 100 }, opts);
      const item = await createWork({ project: "studio", lane: "design", kind: "deliver", promiseRef: "proposal:lighting" }, opts);
      await holdHere({ workId: item.workId }, opts);
      await recordWorkSpend(item.workId, { usd: 12.5 }, opts);
      await page.reload();
      await trigger.click();
      await summary.waitFor();
      assert.equal(await summary.evaluate(el => el.parentElement.open), false);
      assert.equal(await studio.getByLabel("Priority").inputValue(), "push");
      assert.equal(writes.length, 2);
      assert.equal(await toggle.isChecked(), true);
      await toggle.click();
      await studio.locator(".leave-overnight input:not(:checked):enabled").waitFor();
      assert.equal(await studio.getByLabel("Autonomy").inputValue(), "build");
      assert.deepEqual(writes.at(-1), { path: keepBuilding, body: '{"enabled":false}' });
      await summary.getByText(/Max spend: Cap \$50.00 · Spent \$12.50/).waitFor();
      await sheet.getByText("Studio spent $12.50 · Studio cap $100.00", { exact: true }).waitFor();
      const folder = join(homedir(), ".cache", "vs-test-tmp", "desk-w3b-spend");
      mkdirSync(folder, { recursive: true });
      await sheet.screenshot({ path: join(folder, "leave-compact-" + theme + ".png"), animations: "disabled" });
      await summary.click();
      await studio.getByText("Cap $50.00", { exact: true }).waitFor();
      await studio.getByText("Spent $12.50", { exact: true }).waitFor();
      await studio.locator(".leave-proposal").getByText("Held", { exact: true }).waitFor();
      await sheet.screenshot({ path: join(folder, "leave-expanded-" + theme + ".png"), animations: "disabled" });
      await sheet.getByRole("button", { name: "Close" }).click();
      await trigger.click();
      await summary.waitFor();
      assert.deepEqual(await sheet.locator("details").evaluateAll(cards => cards.map(card => card.open)), [false, false, false]);
    });
  });
}
