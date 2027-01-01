import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// The harness adds --disable-gpu. These DOM/layout checks also need no software GL fallback.
const browserArgs = ["--no-sandbox", "--disable-software-rasterizer"];

const generatedAt = new Date().toISOString();
const since = new Date(Date.parse(generatedAt) - 86_400_000).toISOString();
const status = { budgetTracked: false, budget: "not tracked yet", stoppedAtBudget: null };
const names = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel"];
const teams = names.map((name, i) => ({ id: name.toLowerCase(), name, color: "#58a6ff", paths: [], lanes: [{ id: "main", name: "Main" }], order: i }));
const entries = n => Array.from({ length: n }, (_, i) => ({ at: generatedAt, kind: i % 2 ? "pass" : "merge", text: `Change number ${i + 1}` }));
const projects = names.map((name, i) => ({
  projectId: name.toLowerCase(), name, status,
  playable: Array.from({ length: i === 0 ? 7 : 1 }, (_, k) => k === 0
    ? { kind: "storybook", label: `${name} result 1`, href: `/?sb=${name}` }
    : { kind: "version", versionId: `pv_${name.toLowerCase()}_${k}`, label: `${name} result ${k + 1}`, status: "ready", href: `/?v=${name}${k}`, createdAt: generatedAt }),
  decisions: { openCount: 0, recentCount: 0 },
  changes: i === 0 ? [{ plan: "docs/PLAN_ALPHA.md", entries: entries(6) }, { plan: "docs/PLAN_BETA.md", entries: entries(3) }] : [],
}));
const decisions = Array.from({ length: 8 }, (_, i) => ({
  id: `ask-${i}`, squad: "alpha", squadName: "Alpha", lane: "main", ask: `Decision number ${i + 1}?`,
  structured: true, kind: "answer", ts: Date.parse(generatedAt) + i, source: "log",
}));

const restoreTeams = [{ id: "relic", name: "Relic", color: "#58a6ff", paths: [], lanes: [] }];
const day = 86_400_000;
const restoreProject = { projectId: "relic", name: "Relic", status, decisions: { openCount: 0, recentCount: 0 }, changes: [],
  playable: [...Array.from({ length: 5 }, (_, k) => ({ kind: "version", versionId: `pv_new${k}`, label: `Fresh build ${k}`, status: "ready", href: `/?n=${k}`, createdAt: new Date(Date.now() - k * 60_000).toISOString() })),
    { kind: "version", versionId: "pv_old", label: "Ancient build", status: "ready", href: "/?old", createdAt: new Date(Date.now() - 30 * day).toISOString() }] };

const sizes = [[1440, 900], [1280, 720], [601, 900]];
for (const theme of ["dark", "light"]) for (const [width, height] of sizes) {
  test(`Compact Return and Home at ${width}x${height} in ${theme}`, async t => {
    const { chromium } = resolvePlaywright({ npx: false });
    const dir = join(homedir(), ".cache", "vs-test-tmp", "desk-compact-return-home");
    mkdirSync(dir, { recursive: true });
    const api = async route => {
      const url = new URL(route.request().url());
      switch (url.pathname) {
        case "/api/teams": return route.fulfill({ json: { ok: true, teams, folders: [], revision: "t" } });
        case "/__vibesquad/health": return route.fulfill({ json: { localAccess: "owner" } });
        case "/__vibesquad/log": return route.fulfill({ json: [] });
        case "/__vibesquad/decisions": return route.fulfill({ json: { ok: true, items: decisions, agentsOk: true } });
        case "/__vibesquad/proposals/find": return route.fulfill({ json: { ok: true, items: [], complete: true } });
        case "/__vibesquad/return": return route.fulfill({ json: { ok: true, since, generatedAt, studioBudget: null, projects } });
        default: return route.fulfill({ status: 404, json: {} });
      }
    };
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium, exe: findBrowser(), args: browserArgs, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const open = async path => (await openPage({
        url: baseUrl + path, routes: null, routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width, height }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 10_000,
      })).page;

      // Return view: collapsed summaries, limited rows with counts.
      let page = await open("/?view=return");
      await page.getByRole("heading", { name: "While you were away" }).waitFor();
      const alpha = page.getByRole("article", { name: "Alpha" });
      await alpha.locator("summary").getByText("7 playable results · 9 changes", { exact: true }).waitFor();
      await page.getByRole("article", { name: "Bravo" }).locator("summary").getByText("1 playable result · No changes", { exact: true }).waitFor();
      assert.deepEqual(await page.locator("details.return-details").evaluateAll(d => d.map(x => x.open)), names.map(() => false));
      assert.equal(await page.getByRole("link", { name: /result/ }).filter({ visible: true }).count(), 0);
      await page.screenshot({ path: join(dir, `return-collapsed-${width}-${theme}.png`), animations: "disabled" });
      await alpha.locator("summary").click();
      assert.equal(await alpha.getByRole("link", { name: /Alpha result/ }).count(), 3);
      assert.equal(await alpha.locator(".return-plan li").count(), 4);
      await alpha.getByRole("button", { name: "▸ +4 more results" }).waitFor();
      await alpha.getByRole("button", { name: "▸ +5 more changes" }).click();
      assert.equal(await alpha.locator(".return-plan li").count(), 9);
      await alpha.getByRole("button", { name: "▸ +4 more results" }).click();
      assert.equal(await alpha.getByRole("link", { name: /Alpha result/ }).count(), 7);
      await alpha.getByRole("button", { name: "▾ Show fewer results" }).waitFor();
      await alpha.getByRole("button", { name: "▾ Show fewer changes" }).waitFor();
      await page.screenshot({ path: join(dir, `return-open-${width}-${theme}.png`), animations: "disabled" });
      await page.context().close();

      // Home: Decide limited with count, Try limited with count, project cards limited with count.
      page = await open("/");
      const home = page.getByTestId("boring-home-view");
      await home.waitFor();
      const decide = home.getByRole("region", { name: "Decide" });
      await decide.getByText("8", { exact: true }).first().waitFor();
      assert.equal(await decide.getByRole("button", { name: /Decision number/ }).count(), 5);
      await decide.getByRole("button", { name: "▸ 3 more in Decide" }).waitFor();
      const tryColumn = home.getByRole("region", { name: "Try" });
      await tryColumn.getByRole("link", { name: /result/ }).first().waitFor();
      assert.equal(await tryColumn.getByRole("link").count(), 5);
      await tryColumn.getByRole("button", { name: "▸ +9 more results" }).waitFor();
      assert.equal(await home.locator('[data-testid^="home-project-"]').count(), 6);
      await home.getByRole("button", { name: "▸ +2 more projects" }).waitFor();
      await page.screenshot({ path: join(dir, `home-compact-${width}-${theme}.png`), animations: "disabled" });
      await tryColumn.getByRole("button", { name: "▸ +9 more results" }).click();
      assert.equal(await tryColumn.getByRole("link").count(), 14);
      await home.getByRole("button", { name: "▸ +2 more projects" }).click();
      assert.equal(await home.locator('[data-testid^="home-project-"]').count(), 8);
      await page.screenshot({ path: join(dir, `home-expanded-${width}-${theme}.png`), animations: "disabled" });
    });
  });
}

test("Restoring a Discovery result beyond the Try cap expands Try and focuses its link", async t => {
  const { chromium } = resolvePlaywright({ npx: false });
  const api = async route => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case "/api/teams": return route.fulfill({ json: { ok: true, teams: restoreTeams, folders: [], revision: "t" } });
      case "/__vibesquad/health": return route.fulfill({ json: { localAccess: "owner" } });
      case "/__vibesquad/log": return route.fulfill({ json: [] });
      case "/__vibesquad/decisions": return route.fulfill({ json: { ok: true, items: [], agentsOk: true } });
      case "/__vibesquad/proposals/find": return route.fulfill({ json: { ok: true, items: [], complete: true } });
      case "/__vibesquad/return": return route.fulfill({ json: { ok: true, since, generatedAt, studioBudget: null, projects: [restoreProject] } });
      default: return route.fulfill({ status: 404, json: {} });
    }
  };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium, exe: findBrowser(), args: browserArgs, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const page = (await openPage({
      url: baseUrl + "/", routes: null, routeHandlers: [[/\/(api|__vibesquad)\//, api]],
      contextOptions: { viewport: { width: 1280, height: 720 } },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1")`, defaultTimeout: 10_000,
    })).page;
    const tryColumn = page.getByTestId("boring-home-view").getByRole("region", { name: "Try" });
    await tryColumn.getByRole("link", { name: "Fresh build 4" }).waitFor();
    assert.equal(await tryColumn.getByRole("link").count(), 5);
    await tryColumn.locator("summary").click();
    await tryColumn.getByRole("button", { name: "Restore Ancient build" }).click();
    const restored = tryColumn.getByRole("link", { name: "Ancient build" });
    await restored.waitFor();
    assert.equal(await restored.evaluate(el => el === document.activeElement), true);
    assert.equal(await tryColumn.getByRole("link").count(), 6);
  });
});
