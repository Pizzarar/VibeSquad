import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { buildGraph } from "../server/blueprint/schema.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const project = { id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"], lanes: [] };
const home = { id: "home", kind: "screen", label: "Home", status: "ok", adapter: "react", file: "src/home/Home.tsx", line: 1 };
const settings = { ...home, id: "settings", label: "Settings", file: "src/settings/Settings.tsx" };
const control = { ...home, id: "settings-button", kind: "control", label: "Open Settings", status: "unwired", parentId: "home" };
const graph = buildGraph({
  root: process.cwd(), scannedAt: new Date().toISOString(), limits: {}, truncated: false,
  results: [{ adapter: "react", nodes: [home, settings, control], edges: [], issues: [] }],
});

test("Blueprint reports active and empty filters across List and Map and recovers on clear", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, workTimeoutMs: 90_000 }, async ({ baseUrl, openPage }) => {
    for (const [width, height] of [[1920, 1080], [1440, 900], [412, 844], [320, 700]]) {
      const { page } = await openPage({
        label: `blueprint-filter-${width}`,
        initScript: () => {
          localStorage.setItem("vs.vibeMigratedNormal", "1");
          localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.skin", "final-mock");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
        },
        contextOptions: { viewport: { width, height }, isMobile: width <= 412, hasTouch: width <= 412 },
        routes: (context) => context.route("**/*", async (route) => {
          const { pathname } = new URL(route.request().url());
          if (pathname === "/api/teams") return route.fulfill({ json: { teams: [project], revision: "bp-filter" } });
          if (pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
          if (pathname === "/__vibesquad/runner/events") {
            return route.fulfill({ contentType: "text/event-stream", body: 'data: {"kind":"roster","agents":[]}\n\n' });
          }
          if (pathname === "/__vibesquad/files") return route.fulfill({ json: { cwd: process.cwd(), files: [], truncated: false } });
          if (pathname === "/__vibesquad/blueprint/graph") return route.fulfill({ json: graph });
          if (pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
          if (pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
          return route.continue();
        }),
        url: null,
        defaultTimeout: 4_000,
      });
      await page.goto(`${baseUrl}/?team=${project.id}&bp=${project.id}`);
      const root = page.getByTestId("blueprint-view");
      const list = root.getByRole("region", { name: "Blueprint list view" });
      const inspector = root.getByRole("complementary", { name: "Inspector" });
      const menu = page.locator(".bp-mock-tools");
      const summary = menu.locator("summary");
      const options = menu.getByRole("group", { name: "Health filters" });
      const escapeOwner = page.locator(".bp-mock-toolbar[data-owns-escape]");
      const phone = width <= 412;
      const item = phone ? list.locator(".bp-list-item", { hasText: "Home" }) : root.locator(".bp-node", { hasText: "Home" });
      const emptyPrompt = inspector.getByText("No matches. Try changing the search or filters.", { exact: true });
      const chooseFilter = async (label) => {
        if (!(await menu.evaluate((el) => el.open))) await summary.press("Enter");
        await escapeOwner.waitFor({ state: "attached" });
        await options.getByRole("button", { name: label }).press("Enter");
        await options.getByRole("button", { name: label, pressed: true }).waitFor();
        await page.keyboard.press("Escape");
        await options.waitFor({ state: "hidden" });
      };

      await item.click();
      await inspector.getByRole("heading", { name: "Home" }).waitFor();
      assert.equal(await summary.innerText(), "Filters ▾");
      await chooseFilter(/Buttons to check/);
      assert.equal(await summary.innerText(), "Filters (1) ▾");
      await inspector.getByRole("heading", { name: "Home" }).waitFor();

      await chooseFilter(/Duplicates/);
      await item.waitFor({ state: "hidden" });
      await emptyPrompt.waitFor();
      assert.equal(await inspector.getByRole("heading", { name: "Home" }).count(), 0);
      assert.equal(await summary.innerText(), "Filters (1) ▾");
      if (process.env.BP_FILTER_SHOTS && [1440, 412].includes(width)) {
        await page.screenshot({ path: join(process.env.BP_FILTER_SHOTS, `blueprint-empty-${phone ? "list" : "map"}-${width}.png`) });
      }
      if (phone) {
        await page.getByRole("button", { name: "Map", exact: true }).click();
        await list.waitFor({ state: "hidden" });
        await emptyPrompt.waitFor();
        if (process.env.BP_FILTER_SHOTS && width === 412) {
          await page.screenshot({ path: join(process.env.BP_FILTER_SHOTS, "blueprint-empty-map-412.png") });
        }
        await page.getByRole("button", { name: "List", exact: true }).click();
        await list.waitFor();
      }

      await chooseFilter("Everything");
      await item.waitFor();
      await emptyPrompt.waitFor({ state: "hidden" });
      assert.equal(await summary.innerText(), "Filters ▾");
      if (process.env.BP_FILTER_SHOTS && [1440, 412].includes(width)) {
        await page.screenshot({ path: join(process.env.BP_FILTER_SHOTS, `blueprint-cleared-${phone ? "list" : "map"}-${width}.png`) });
      }
      if (phone) {
        await page.getByRole("button", { name: "Map", exact: true }).click();
        await root.locator(".bp-node", { hasText: "Home" }).waitFor();
      }
      await page.close();
    }
  });
});
