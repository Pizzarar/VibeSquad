import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { recordWorkSpend, setStudioCaps } from "../server/studio-allocator.mjs";
import { createWork, holdHere } from "../server/studio-scheduler.mjs";
import { readTeamsConfig } from "../server/teams-file.mjs";
import { directionServer, endpoint } from "./helpers/desk-direction.mjs";
import { lead, seedLeave, seedLeavePromise } from "./helpers/desk-leave.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const keepBuilding = "/__vibesquad/teams/studio/keep-building";

for (const theme of ["dark", "light"]) {
  test("Before you leave in Normal mode (" + theme + ")", { timeout: 60_000 }, async t => {
    const { home, base } = await directionServer(t, { backend: { listAgents: async () => [lead] } });
    seedLeave(home);
    seedLeavePromise(home);
    const { chromium } = resolvePlaywright({ npx: false });
    await withBrowserSession({ signal: t.signal, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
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
        initScript: 'localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":' + JSON.stringify(theme) + '}))',
        defaultTimeout: 8_000,
      });
      const trigger = page.getByRole("button", { name: "Before you leave" });
      const sheet = page.getByRole("dialog", { name: "Before you leave" });
      await trigger.click();
      for (const label of ["Authorized work", "Likely stopping points", "Max spend"]) await sheet.getByRole("heading", { name: label }).waitFor();
      for (const text of ["Design lead", "Studio lighting", "B2 Set the lighting", "B3 Verify the scenes", "UX", "Suite", "12 USD · 30 minutes"]) {
        await sheet.getByText(text, { exact: text !== "Design lead" }).first().waitFor();
      }
      assert.equal(await page.locator('html[data-vibe="boring"]').getAttribute("data-theme"), theme);
      assert.equal(await sheet.getByLabel("Priority").inputValue(), "");
      assert.equal(readTeamsConfig(home).teams[0].direction, undefined);
      assert.deepEqual(writes, []);
      await sheet.getByLabel("Priority").selectOption("push");
      await page.waitForFunction(() => {
        const select = document.querySelector(".leave-settings select");
        return select?.value === "push" && !select.matches(":disabled");
      });
      assert.deepEqual(readTeamsConfig(home).teams[0].direction, { priority: "push" });
      assert.deepEqual(writes, [{ path: endpoint, body: '{"priority":"push"}' }]);
      await sheet.getByText(/Quiet hours.*(EST|EDT)/).waitFor();
      await sheet.getByText(/^Autonomy (live|not live)/).waitFor();
      const toggle = sheet.getByRole("checkbox", { name: "Keep building while I'm away" });
      assert.equal(await toggle.isChecked(), false);
      await toggle.click();
      await sheet.locator(".leave-overnight input:checked:enabled").waitFor();
      assert.equal(await sheet.getByLabel("Autonomy").inputValue(), "build");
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
      await sheet.getByText("Studio lighting").waitFor();
      assert.equal(await sheet.getByLabel("Priority").inputValue(), "push");
      assert.equal(writes.length, 2);
      assert.equal(await toggle.isChecked(), true);
      await toggle.click();
      await sheet.locator(".leave-overnight input:not(:checked):enabled").waitFor();
      assert.equal(await sheet.getByLabel("Autonomy").inputValue(), "build");
      assert.deepEqual(writes.at(-1), { path: keepBuilding, body: '{"enabled":false}' });
      await sheet.getByText("Cap $50.00", { exact: true }).waitFor();
      await sheet.getByText("Spent $12.50", { exact: true }).waitFor();
      await sheet.getByText("Studio spent $12.50 · Studio cap $100.00", { exact: true }).waitFor();
      await sheet.locator(".leave-proposal").getByText("Held", { exact: true }).waitFor();
      const folder = join(homedir(), ".cache", "vs-test-tmp", "desk-w3b-spend");
      mkdirSync(folder, { recursive: true });
      await page.screenshot({ path: join(folder, "w3b-" + theme + ".png"), animations: "disabled" });
    });
  });
}
