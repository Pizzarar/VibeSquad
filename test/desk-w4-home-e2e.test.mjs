import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const teams = [
  { id: "studio", name: "Studio", direction: { priority: "push" }, color: "#58a6ff", paths: [], lanes: [{ id: "design", name: "Design" }] },
  { id: "garden", name: "Garden", folder: "Backlog", color: "#3fb950", paths: [], lanes: [{ id: "plants", name: "Plants" }] },
];
const now = Date.now();
const version = (versionId, label, days, noteCount = 0) => ({
  kind: "version", versionId, label, status: "ready", href: "about:blank",
  createdAt: new Date(now - days * 86_400_000).toISOString(), noteCount,
});
const projects = [
  { projectId: "studio", name: "Studio", status: { running: true }, playable: [
    version("pv_menu", "Checkpoint menu", 2, 2), version("pv_controls", "Controller preview", 8),
  ] },
  { projectId: "garden", name: "Garden", status: { held: true }, playable: [
    version("pv_garden", "Garden walkthrough", 1),
  ] },
];
const decisions = [{ id: "ask-studio", squad: "studio", squadName: "Studio", lane: "design",
  ask: "Approve the checkpoint layout?", structured: true, kind: "answer", ts: now, source: "log" }];

for (const theme of ["dark", "light"]) {
  test(`Home opens by default and connects Projects, Decide, Try, Discovery and Watch in ${theme}`, { timeout: 120_000 }, async t => {
    const { chromium } = resolvePlaywright({ npx: false });
    const screenshotDir = join(homedir(), ".cache", "vs-test-tmp", "desk-w4-home");
    mkdirSync(screenshotDir, { recursive: true });
    let registry = structuredClone(teams);
    const folders = [{ name: "Backlog", asleep: true }];
    const api = async route => {
      const url = new URL(route.request().url());
      switch (url.pathname) {
        case "/api/teams": {
          const method = route.request().method();
          if (method === "PATCH") {
            const op = route.request().postDataJSON();
            assert.equal(op.op, "setTeamFolder");
            registry = registry.map(team => team.id === op.teamId ? { ...team, folder: op.folder } : team);
          }
          if (method === "PUT") registry = route.request().postDataJSON().teams;
          return route.fulfill({ json: { ok: true, teams: registry, folders, revision: "test" } });
        }
        case "/__vibesquad/health": return route.fulfill({ json: { localAccess: "owner" } });
        case "/__vibesquad/log": return route.fulfill({ json: [] });
        case "/__vibesquad/decisions": return route.fulfill({ json: { ok: true, items: decisions, agentsOk: true } });
        case "/__vibesquad/return": return route.fulfill({ json: { projects: url.searchParams.get("portfolio") === "1" ? projects : [] } });
        default: return route.fulfill({ status: 404, json: {} });
      }
    };

    await withBrowserSession({ signal: t.signal, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: baseUrl + "/",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 10_000,
      });
      const home = page.getByTestId("boring-home-view");
      const desk = page.getByTestId("boring-decisions-view");
      await home.waitFor();
      await page.getByTestId("boring-sidebar").waitFor();
      await page.waitForURL("**/?view=home");
      for (const name of ["Projects", "Decide", "Try", "Watch"]) await home.getByRole("heading", { name, exact: true }).waitFor();
      assert.equal(await page.locator('html[data-vibe="boring"]').getAttribute("data-theme"), theme);

      const tryColumn = home.getByRole("region", { name: "Try" });
      await tryColumn.getByText("2 notes", { exact: true }).waitFor();
      assert.equal(await home.getByRole("region", { name: "Decide" }).getByText("2 notes").count(), 0);
      assert.equal(await tryColumn.getByRole("link", { name: "Controller preview" }).count(), 0);
      await tryColumn.locator("summary").click();
      await tryColumn.getByText("Controller preview", { exact: true }).waitFor();
      await page.screenshot({ path: join(screenshotDir, `w4-${theme}.png`), animations: "disabled" });
      await tryColumn.getByRole("button", { name: "Restore Controller preview" }).click();
      const restored = tryColumn.getByRole("link", { name: "Controller preview" });
      await restored.waitFor();
      assert.equal(await restored.evaluate(el => el === document.activeElement), true);

      await home.getByRole("button", { name: "Approve the checkpoint layout?" }).click();
      await page.waitForURL("**/?view=decisions&decisionProject=studio");
      await desk.getByText("Approve the checkpoint layout?", { exact: true }).waitFor();
      await page.goBack();
      await tryColumn.getByRole("link", { name: "Controller preview" }).waitFor();
      await home.getByRole("region", { name: "Watch" }).getByRole("button", { name: "Garden Held" }).click();
      await page.waitForURL("**/?team=garden");
      await page.getByTestId("boring-project-view").waitFor();

      await page.getByRole("button", { name: "Home", exact: true }).click();
      await page.goto(baseUrl + "/");
      await home.waitFor();
      await page.waitForURL("**/?view=home");
      const build = tryColumn.getByRole("link", { name: "Checkpoint menu" });
      await build.click();
      await build.waitFor({ state: "detached" });
      await page.reload();
      await tryColumn.getByRole("link", { name: "Controller preview" }).waitFor();
      assert.equal(await build.count(), 0);
      await page.goto(baseUrl + "/?team=garden");
      await page.getByTestId("boring-project-view").waitFor();
      await page.getByRole("button", { name: "Home", exact: true }).click();

      const index = home.getByRole("region", { name: "Projects" });
      const studio = index.getByTestId("home-project-studio");
      const backlog = index.getByRole("region", { name: "Backlog" });
      await studio.getByRole("group", { name: /Priority push/ }).waitFor();
      assert.match(await studio.getByRole("list", { name: "Studio lanes" }).innerText(), /Design\s+Ready to start/);
      await backlog.getByTestId("home-project-garden").waitFor();
      await studio.getByRole("button", { name: "Sleep Studio" }).click();
      await backlog.getByTestId("home-project-studio").waitFor();
      assert.equal(await studio.getByRole("button", { name: "Sleep Studio" }).getAttribute("aria-pressed"), "true");
      await studio.getByRole("button", { name: "Sleep Studio" }).click();
      await backlog.getByTestId("home-project-studio").waitFor({ state: "detached" });
      await studio.getByRole("button", { name: "Studio", exact: true }).click();
      await page.waitForURL("**/?team=studio");
      await page.goBack();
      await studio.waitFor();

      await index.getByRole("button", { name: "+ New project" }).click();
      const create = page.getByRole("dialog", { name: "NEW SQUAD" });
      await create.waitFor();
      await page.keyboard.press("Escape");
      await create.waitFor({ state: "hidden" });

      const actions = studio.getByRole("button", { name: "Studio actions" });
      await actions.click();
      const menu = page.getByRole("menu");
      assert.equal(await menu.getByRole("menuitem", { name: /Stop All Running/ }).isDisabled(), true);
      await menu.getByRole("menuitem", { name: "Remove project…" }).click();
      const remove = page.getByRole("dialog", { name: "Remove Studio?" });
      await remove.getByRole("button", { name: "Cancel" }).click();
      assert.equal(await actions.evaluate(el => el === document.activeElement), true);
      await actions.click();
      await menu.getByRole("menuitem", { name: "Remove project…" }).click();
      await remove.getByRole("button", { name: "Remove project", exact: true }).click();
      await remove.waitFor({ state: "hidden" });
      await studio.waitFor({ state: "detached" });
      assert.deepEqual(registry.map(team => team.id), ["garden"]);
    });
  });
}
