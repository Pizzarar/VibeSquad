import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const teams = [
  { id: "studio", name: "Studio", color: "#58a6ff", paths: [], lanes: [{ id: "design", name: "Design" }] },
  { id: "garden", name: "Garden", color: "#3fb950", paths: [], lanes: [{ id: "plants", name: "Plants" }] },
];
const generatedAt = new Date().toISOString();
const since = new Date(Date.parse(generatedAt) - 86_400_000).toISOString();
const status = { budgetTracked: false, budget: "not tracked yet", stoppedAtBudget: null };

const projects = [
  {
    projectId: "studio", name: "Studio",
    status: { ...status, keptBuildingOvernight: true, held: true, blockedCount: 1, budgetTracked: true, budget: "Cap $50.00 · Spent $50.00", stoppedAtBudget: true },
    playable: [{ kind: "version", versionId: "pv_preview1", label: "Level preview", href: "https://example.org/level", status: "ready" }],
    decisions: { openCount: 1, recentCount: 1 },
    changes: [{ plan: "docs/PLAN_LEVEL_PREVIEW.md", entries: [
      { at: generatedAt, kind: "merge", text: "Merged controller support and the checkpoint menu" },
      { at: generatedAt, kind: "pass", text: "Keyboard and controller playtests passed" },
    ] }],
  },
  {
    projectId: "garden", name: "Garden", status,
    playable: [{ kind: "storybook", label: "Storybook", href: "/?sb=garden" }],
    decisions: { openCount: 0, recentCount: 0 },
    changes: [],
  },
];

const items = teams.map(team => ({
  id: `ask-${team.id}`, squad: team.id, squadName: team.name, lane: team.lanes[0].id,
  ask: team.id === "studio" ? "Approve the checkpoint menu?" : "Choose the garden layout?",
  structured: true, kind: "answer", ts: Date.parse(generatedAt), source: "log",
}));

for (const theme of ["dark", "light"]) {
  test(`Normal Return view opens project-filtered decisions in ${theme}`, async t => {
    const { chromium } = resolvePlaywright({ npx: false });
    const screenshotDir = join(homedir(), ".cache", "vs-test-tmp", "desk-w2-return");
    mkdirSync(screenshotDir, { recursive: true });
    const requests = [];
    const api = async route => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === "/api/teams") return route.fulfill({ json: { teams, folders: [] } });
      if (pathname === "/__vibesquad/health") return route.fulfill({ json: { localAccess: "owner" } });
      if (pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
      if (pathname === "/__vibesquad/decisions") return route.fulfill({ json: { ok: true, items, agentsOk: true } });
      if (pathname === "/__vibesquad/return") {
        requests.push(Object.fromEntries(searchParams));
        const project = searchParams.get("project");
        return route.fulfill({
          json: { ok: true, since, generatedAt, studioBudget: "Studio spent $50.00 · Studio cap $100.00", projects: project ? projects.filter(item => item.projectId === project) : projects },
        });
      }
      return route.fulfill({ status: 404, json: {} });
    };

    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: baseUrl + "/?view=return",
        routes: null,
        routeHandlers: [[/\/(api|__vibesquad)\//, api]],
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 10_000,
      });
      await page.getByRole("heading", { name: "While you were away" }).waitFor();
      assert.equal(await page.locator('html[data-vibe="boring"]').getAttribute("data-theme"), theme);
      await page.waitForURL("**/?view=return");
      const studio = page.getByRole("article", { name: "Studio" });
      await studio.locator("summary").click();
      await page.getByRole("article", { name: "Garden" }).locator("summary").click();
      const preview = studio.getByRole("link", { name: "Level preview" });
      await preview.waitFor();
      assert.equal(await preview.getAttribute("href"), "https://example.org/level");
      assert.equal(await preview.getAttribute("target"), "_blank");
      assert.equal(await preview.getAttribute("rel"), "noopener noreferrer");
      assert.equal(await preview.getAttribute("title"), "pv_preview1");
      await studio.getByText("Ready", { exact: true }).waitFor();
      await studio.getByText("1 new decision since last visit").waitFor();
      await studio.getByRole("heading", { name: "Level Preview", exact: true }).waitFor();
      const garden = page.getByRole("article", { name: "Garden" });
      const storybook = garden.getByRole("link", { name: "Storybook" });
      assert.equal(await storybook.getAttribute("href"), "/?sb=garden");
      assert.equal(await storybook.getAttribute("target"), null);
      await garden.getByText("Budget not tracked yet", { exact: true }).waitFor();
      await studio.getByText("Cap $50.00 · Spent $50.00", { exact: true }).waitFor();
      await page.getByText("Studio spent $50.00 · Studio cap $100.00", { exact: true }).waitFor();
      await studio.getByText("Stopped at budget", { exact: true }).waitFor();
      await studio.getByText("Blocked · 1").waitFor();
      await studio.getByText("Kept building overnight", { exact: true }).waitFor();
      await studio.getByText("Held", { exact: true }).waitFor();
      await page.screenshot({ path: join(screenshotDir, `w2-${theme}.png`), animations: "disabled" });

      await page.getByRole("button", { name: "Mark as seen" }).click();
      await page.getByRole("button", { name: "Marked as seen" }).waitFor();
      await studio.getByRole("button", { name: "Decide · 1" }).click();
      await page.waitForURL("**/?view=decisions&decisionProject=studio");
      const desk = page.getByTestId("boring-decisions-view");
      await desk.getByText("Approve the checkpoint menu?", { exact: true }).waitFor();
      assert.equal(await desk.getByText("Choose the garden layout?", { exact: true }).count(), 0);
      assert.equal(await page.getByTestId("boring-decision-pill-studio").getAttribute("aria-pressed"), "true");
      assert.equal(await page.getByTestId("boring-decision-pill-garden").getAttribute("aria-pressed"), "false");

      await page.goBack();
      await studio.locator("summary").click();
      await studio.getByRole("link", { name: "Level preview" }).waitFor();
      assert.deepEqual(requests.filter(request => request.project).sort((a, b) => a.project.localeCompare(b.project)), [
        { project: "garden", since: generatedAt }, { project: "studio", since: generatedAt },
      ]);

      await garden.getByRole("button", { name: "Garden", exact: true }).click();
      await page.getByTestId("boring-project-view").waitFor();
      await page.waitForURL(url => url.searchParams.get("team") === "garden");
    });
  });
}
