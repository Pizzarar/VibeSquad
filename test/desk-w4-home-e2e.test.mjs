import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const teams = [
  { id: "studio", name: "Studio", direction: { priority: "push" }, color: "#58a6ff", paths: [], lanes: [{ id: "design", name: "Design" }] },
  { id: "garden", name: "Garden", folder: "Backlog", color: "#3fb950", paths: [], lanes: [] },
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
  test(`Home opens by default and connects Projects, Decide, Try and Discovery in ${theme}`, async t => {
    const { chromium } = resolvePlaywright({ npx: false });
    const screenshotDir = join(homedir(), ".cache", "vs-test-tmp", "desk-w4-home");
    mkdirSync(screenshotDir, { recursive: true });
    let registry = structuredClone(teams);
    let activeDecisions = decisions;
    const folders = [{ name: "Backlog", asleep: true }];
    let digestError = true;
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
        case "/__vibesquad/runner/status": return route.fulfill({ json: { enabled: true } });
        case "/__vibesquad/log": return route.fulfill({ json: [] });
        case "/__vibesquad/decisions": return route.fulfill({ json: { ok: true, items: activeDecisions, agentsOk: true } });
        case "/__vibesquad/proposals/find": return route.fulfill({ json: { ok: true, items: [], complete: true } });
        case "/__vibesquad/return":
          if (url.searchParams.get("portfolio") !== "1") return route.fulfill({ json: { projects: [] } });
          if (digestError) return route.fulfill({ status: 503, json: {} });
          return route.fulfill({ json: { projects } });
        default: return route.fulfill({ status: 404, json: {} });
      }
    };

    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: baseUrl + "/",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"})); window.EventSource = class { constructor() { this.readyState = 1; setTimeout(() => { if (this.readyState === 2) return; this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ kind: "connected" }) }); }, 0); } close() { this.readyState = 2; } };`,
        defaultTimeout: 10_000,
      });
      const home = page.getByTestId("boring-home-view");
      const desk = page.getByTestId("boring-decisions-view");
      await home.waitFor();
      assert.equal(await page.getByTestId("boring-sidebar").count(), 0);
      await page.waitForURL("**/?view=home");
      assert.deepEqual(await home.getByRole("heading", { level: 2 }).allTextContents(), ["Decide", "Try", "Projects"]);
      const loadError = home.getByRole("alert");
      await loadError.waitFor();
      assert.ok((await loadError.boundingBox()).y < (await home.getByRole("heading", { name: "Decide" }).boundingBox()).y);
      digestError = false;
      await loadError.getByRole("button", { name: "Retry" }).click();
      await loadError.waitFor({ state: "detached" });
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
      // One Decide routes individual ask clicks through openDecideAt(id) to the unified Decide page.
      await page.waitForURL("**/?view=decisions");
      await desk.getByText("Approve the checkpoint layout?", { exact: true }).waitFor();
      await page.goBack();
      await tryColumn.getByRole("link", { name: "Controller preview" }).waitFor();
      await home.getByTestId("home-project-garden").waitFor({ state: "hidden" });
      await home.getByRole("region", { name: "Backlog" }).locator("summary").click();
      await home.getByTestId("home-project-garden").getByRole("button", { name: "Garden", exact: true }).click();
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
      await studio.getByText("Running", { exact: true }).waitFor();
      await studio.getByRole("button", { name: "Design Ready to start" }).click();
      await page.waitForURL("**/?team=studio&lane=design");
      await page.goBack();
      const garden = backlog.getByTestId("home-project-garden");
      await garden.waitFor({ state: "visible" });
      assert.equal(await backlog.locator("details").getAttribute("open"), "", "Home remembers opening Backlog across navigation and reload");
      await garden.getByText("Held", { exact: true }).waitFor();
      await garden.getByRole("button", { name: "Desk Ready to start" }).waitFor();
      await studio.getByRole("button", { name: "Sleep Studio" }).click();
      await backlog.getByTestId("home-project-studio").waitFor();
      await studio.getByRole("button", { name: "Wake Studio" }).click();
      await backlog.getByTestId("home-project-studio").waitFor({ state: "detached" });
      await studio.getByRole("button", { name: "Studio actions" }).click();
      await page.getByRole("menuitem", { name: "Back to Backlog" }).click();
      await backlog.getByTestId("home-project-studio").getByRole("button", { name: "Wake Studio" }).click();
      await backlog.getByTestId("home-project-studio").waitFor({ state: "detached" });
      await studio.getByRole("button", { name: "Studio", exact: true }).click();
      await page.waitForURL("**/?team=studio");
      await page.goBack();
      await studio.waitFor();

      await index.getByRole("button", { name: "New project" }).click();
      const create = page.getByRole("dialog", { name: "New project" });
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

      registry = [
        { id: "vibesquad", name: "VibeSquad", color: "#58a6ff", paths: [], lanes: [{ id: "riffbot", name: "RiffBot", hub: true }, { id: "vibesquad", name: "VibeSquad" }] },
        { id: "efi", name: "EFI", color: "#3fb950", paths: [], lanes: [{ id: "main-game", name: "Main Game" }] },
      ];
      activeDecisions = [{ id: "ask-vibesquad", squad: "vibesquad", squadName: "VibeSquad", lane: "vibesquad",
        ask: "Approve the VibeSquad handoff?", structured: true, kind: "answer", ts: now, source: "log" }];
      await page.goto(baseUrl + "/?demo=1");
      const vibe = home.getByTestId("home-project-vibesquad");
      const deskLane = vibe.getByRole("button", { name: /^Desk (Error|Needs you)$/ });
      await vibe.waitFor();
      assert.match(await vibe.innerText(), /Desk\s+(Error|Needs you)/);
      const mainLane = home.getByTestId("home-project-efi").getByRole("button", { name: "Main Game Needs you" });
      await mainLane.waitFor();
      // Classic Home fetches proposals via the shared poll, so settled counts are exact without "N+".
      const attention = vibe.getByRole("button", { name: /\b\d+ needs? you in VibeSquad$/ });
      await attention.waitFor();
      assert.notEqual(await attention.getAttribute("data-status"), "unknown");
      await attention.click();
      await page.waitForURL(url => url.searchParams.get("view") === "decisions");
      await desk.locator('[data-testid="boring-decision-feed"] article.boring-decision-card').first().waitFor();
      await page.goBack();
      await deskLane.click();
      await page.waitForURL(url => url.searchParams.get("agent")?.startsWith("demo-"));
      await page.goBack();

      await page.setViewportSize({ width: 620, height: 900 });
      await home.waitFor();
      const crumb = page.getByRole("navigation", { name: "Breadcrumb" });
      assert.equal(await crumb.innerText(), "Home");
      const widths = await crumb.evaluate(el => ({ actual: el.clientWidth, content: el.scrollWidth }));
      assert.ok(widths.actual >= widths.content && widths.actual > 20, JSON.stringify(widths));
      await page.setViewportSize({ width: 600, height: 900 });
      await page.getByTestId("phone-cockpit").waitFor();
      await home.waitFor({ state: "detached" });
    });
  });
}
