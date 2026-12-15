import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { readTeamsConfig } from "../server/teams-file.mjs";
import { directionServer, endpoint } from "./helpers/desk-direction.mjs";
import { lead, seedLeave, seedLeavePromise } from "./helpers/desk-leave.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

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
        if (!["/api/teams", endpoint, "/__vibesquad/leave"].includes(url.pathname)) return route.fulfill({ status: 404, json: {} });
        const revision = req.headers()["if-match"];
        const headers = ownerHeaders({ "content-type": "application/json", ...(revision && { "if-match": revision }) });
        const response = await fetch(base + url.pathname + url.search, { method: req.method(), headers, body });
        await route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
      };
      const { page } = await openPage({
        url: baseUrl + "/?team=studio", routes: null, routeHandlers: [[/\/(?:api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme },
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
      await sheet.getByRole("button", { name: "Close" }).click();
      await page.reload();
      await trigger.click();
      await sheet.getByText("Studio lighting").waitFor();
      assert.equal(await sheet.getByLabel("Priority").inputValue(), "push");
      assert.equal(writes.length, 1);
      const folder = join(homedir(), ".cache", "vs-test-tmp", "desk-w3-leave");
      mkdirSync(folder, { recursive: true });
      await page.screenshot({ path: join(folder, "w3-" + theme + ".png"), animations: "disabled" });
    });
  });
}
