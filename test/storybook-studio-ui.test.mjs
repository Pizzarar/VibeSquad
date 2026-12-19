// B5 Studio workspace in a real browser: real mount (index poll, outline, card), the team-settings toggle, the
// studioEnabled round trip through teams.json, and the B5 UX findings at 1440 and 390 px.
// Skips loudly (like desk-nav-history-e2e) when no Playwright/Chromium is available.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, withStepTimeout, closeBrowser, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";

const fromRepo = (mod) => import(pathToFileURL(path.join(REPO_ROOT, mod)).href);
const T = { timeout: 180_000 };
const STUDIO_ACTION = /^\/api\/storybook\/[^/]+\/(index|node|findings|path|dismiss|status|init)\/?$/;
let pw, exe, unavailable, vite, browser, origin, temp, teamsFile, teams, cacheDir;

const repoOf = (id) => teams.find((team) => team.id === id).paths[0];
const BROKEN = "studio/narrative/quests/repair_lens.yaml";

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  unavailable = browserSkipReason({ pw, exe });
  if (unavailable) return;
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-ui-"));
  teams = ["coast", "fresh", "suggested", "locked"].map((id, i) => {
    const repo = path.join(temp, id);
    execFileSync("git", ["init", "-q", repo]);
    if (id === "coast" || id === "suggested") fs.cpSync(path.join(REPO_ROOT, "test/fixtures/story/studio"), path.join(repo, "studio"), { recursive: true });
    return { id, name: ["Coastline", "Fresh Story", "Suggested Story", "Locked Story"][i], color: "#67a5f8", studioEnabled: id !== "suggested", lanes: [], paths: [repo] };
  });
  teamsFile = path.join(temp, "teams.json");
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  fs.writeFileSync(teamsFile, JSON.stringify({ teams }));
  const { createVibesquadMiddleware } = await fromRepo("server/vibesquad-api.mjs");
  const read = createRequire(path.join(REPO_ROOT, "package.json"));
  const { createServer } = await import(pathToFileURL(read.resolve("vite")).href);
  const mw = createVibesquadMiddleware(REPO_ROOT, { storybook: { resolvePath: (p) => p } });
  cacheDir = path.join(temp, "vite-cache");
  vite = await createServer({
    configFile: false, root: REPO_ROOT, cacheDir, logLevel: "silent",
    define: { __VS_APP_VERSION__: JSON.stringify("studio-ui") },
    server: { host: "127.0.0.1", port: 0, fs: { allow: [REPO_ROOT, fs.realpathSync(path.join(REPO_ROOT, "node_modules"))] } },
    plugins: [{ name: "studio-ui-api", configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!/^\/(api\/|__vibesquad\/)/.test(req.url)) return next();
        return mw(req, res, () => { res.writeHead(404); res.end(); });
      });
    } }],
  });
  await vite.listen();
  origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await withStepTimeout("chromium.launch", pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] }), 50_000);
});

after(async () => {
  await closeBrowser(browser, { force: true });
  if (vite) { vite.httpServer?.closeAllConnections(); await vite.close(); }
  if (temp) { try { fs.chmodSync(repoOf("locked"), 0o755); } catch {} fs.rmSync(temp, { recursive: true, force: true }); }
});

async function context(width, { cached = true } = {}) {
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  const ctx = await browser.newContext({ extraHTTPHeaders: { "x-vibesquad-token": getLocalToken() }, viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme: "dark" });
  if (cached) await ctx.addInitScript((value) => localStorage.setItem("vibesquad.teams", JSON.stringify({ teams: value, revision: "qa" })), teams);
  ctx.setDefaultTimeout(15_000);
  return ctx;
}
const noOverflow = (page, width) => page.locator(".sb-root").evaluate((el) => el.scrollWidth).then((w) => assert.equal(w, width));
const ranks = { error: 0, warn: 1, info: 2 };

test("real mount at 1440: outline, card findings, step title, labels, severity order, header count, focus, live edit, dismissal", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/?demo=1&sb=coast");
  await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor();
  await noOverflow(page, 1440);

  // Step card title reuses the outline's text, not an ID fragment.
  await page.getByRole("button", { name: "Collect Sea Glass", exact: true }).click();
  await page.getByRole("button", { name: "Search the beach." }).click();
  await page.locator(".studio-card-title").filter({ hasText: "Search the beach." }).waitFor();

  // Findings drawer: sorted by severity, header count follows the scope.
  await page.getByRole("button", { name: /^Findings/ }).click();
  const severities = await page.locator(".studio-finding strong").evaluateAll((els) => els.map((el) => el.textContent.split(" · ")[0].toLowerCase()));
  assert.ok(severities.length > 1);
  for (let i = 1; i < severities.length; i++) assert.ok((ranks[severities[i - 1]] ?? 3) <= (ranks[severities[i]] ?? 3), severities.join());
  const total = await page.locator(".studio-drawer-toggle .sb-count").innerText();
  assert.equal(Number(total), severities.length);
  await page.locator(".studio-findings select").selectOption("selection");
  assert.equal(Number(await page.locator(".studio-drawer-toggle .sb-count").innerText()), await page.locator(".studio-finding").count());

  // Opening a card from a finding keeps that finding visible in the card.
  await page.locator(".studio-findings select").selectOption("project");
  await page.locator(".studio-finding").getByRole("button", { name: "Open card" }).first().click();
  await page.locator(".studio-card-findings li").first().waitFor();

  // "With findings" keeps the open card's row.
  await page.getByRole("button", { name: "Collect Sea Glass", exact: true }).click();
  await page.getByRole("checkbox", { name: "With findings" }).check();
  await page.locator('.studio-outline-button[aria-current="true"]').waitFor();
  await page.getByRole("checkbox", { name: "With findings" }).uncheck();

  // Labels: no raw identifiers, no second "References".
  const labels = await page.locator(".studio-fields dt").allInnerTexts();
  assert.ok(labels.every((text) => !text.includes("_")), labels.join());
  assert.ok(labels.every((text) => text.toLowerCase() !== "references"), labels.join());

  // Live edit reaches the card within three seconds.
  await page.getByRole("button", { name: "Search the beach." }).click();
  const file = path.join(repoOf("coast"), "studio/narrative/quests/collect_shells.yaml");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Search the beach.", "Search by the tide."));
  await page.getByRole("blockquote").getByText("Search by the tide.").waitFor({ timeout: 3000 });

  // Dismissal returns focus to the Findings toggle.
  const count = await page.locator(".studio-finding").count();
  const first = page.locator(".studio-finding").first();
  await first.getByRole("button", { name: "Dismiss", exact: true }).click();
  await first.getByRole("textbox", { name: "Reason for dismissal" }).fill("Intentional in this scene");
  await first.getByRole("button", { name: "Confirm dismissal" }).click();
  await page.waitForFunction((n) => document.querySelectorAll(".studio-finding").length === n - 1, count);
  assert.ok(await page.locator(".studio-drawer-toggle").evaluate((el) => el === document.activeElement));

  // A file the loader cannot parse stays visible in the outline.
  fs.writeFileSync(path.join(repoOf("coast"), BROKEN), "id: [unterminated\n  : :\n");
  await page.getByRole("heading", { name: "Unreadable files" }).waitFor({ timeout: 3000 });
  await page.getByRole("button", { name: new RegExp(BROKEN.replaceAll("/", "\\/")) }).waitFor();
  fs.writeFileSync(path.join(repoOf("coast"), BROKEN), fs.readFileSync(path.join(REPO_ROOT, "test/fixtures/story", BROKEN), "utf8"));

  // Truncation banner states its reason once.
  fs.writeFileSync(file, "#".repeat(256 * 1024 + 1));
  const banner = page.getByRole("alert").filter({ hasText: "Studio index truncated" });
  await banner.waitFor({ timeout: 3000 });
  assert.equal((await banner.innerText()).match(/Studio index truncated/g).length, 1);
  assert.deepEqual(errors, []);
  fs.copyFileSync(path.join(REPO_ROOT, "test/fixtures/story/studio/narrative/quests/collect_shells.yaml"), file);
  await ctx.close();
});

test("390 px: no overflow, outline not height-capped or clipping, card brought into view, header keeps name and needs-you text", { ...T, skip: unavailable }, async () => {
  const ctx = await context(390);
  const page = await ctx.newPage();
  await page.goto(origin + "/?demo=1&sb=suggested");
  // suggested is not opted in yet; opt in via the cached registry for this page only.
  await page.evaluate((value) => localStorage.setItem("vibesquad.teams", JSON.stringify({ teams: value.map((t) => ({ ...t, studioEnabled: true })), revision: "qa2" })), teams);
  await page.goto(origin + "/?demo=1&sb=coast");
  await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor();
  await noOverflow(page, 390);
  assert.equal(await page.locator(".studio-outline-list").evaluate((el) => getComputedStyle(el).maxHeight), "none");
  await page.getByRole("button", { name: "Collect Sea Glass", exact: true }).click();
  await page.getByRole("button", { name: "Search the beach." }).click();
  // B5: no nested scroll box can hide the active row (the page scrolls). B6: the tap brings the card into view instead.
  const row = page.locator('.studio-outline-button[aria-current="true"]');
  await row.waitFor();
  assert.ok(await row.evaluate((el) => { const list = el.closest(".studio-outline-list"); return list.scrollHeight <= list.clientHeight; }), "outline list does not clip");
  const card = await page.locator("#studio-card-title").boundingBox();
  assert.ok(card.y >= 0 && card.y + card.height <= 844, JSON.stringify(card));
  const title = await page.locator(".sb-title h2").evaluate((el) => ({ full: el.scrollWidth <= el.clientWidth, text: el.textContent }));
  assert.ok(title.full && title.text.includes("Coastline"), JSON.stringify(title));
  const needs = page.locator(".sb-needs");
  if (await needs.count()) assert.match(await needs.innerText(), /need/);
  await noOverflow(page, 390);
  await ctx.close();
});

test("Init: focus lands on the card heading; an unwritable checkout explains itself", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440);
  const page = await ctx.newPage();
  await page.goto(origin + "/?demo=1&sb=fresh");
  await page.getByRole("heading", { name: "Set up Storybook Studio" }).waitFor();
  await page.getByRole("button", { name: "Init", exact: true }).click();
  await page.getByText("No story content yet.", { exact: false }).waitFor();
  assert.ok(fs.existsSync(path.join(repoOf("fresh"), "studio/studio.yaml")));
  assert.ok(await page.locator("#studio-card-title").evaluate((el) => el === document.activeElement));
  if (process.getuid?.() !== 0) {
    fs.chmodSync(repoOf("locked"), 0o555);
    await page.goto(origin + "/?demo=1&sb=locked");
    await page.getByRole("button", { name: "Init", exact: true }).click();
    const alert = page.getByRole("alert").filter({ hasText: "Could not create studio/" });
    await alert.waitFor();
    assert.match(await alert.innerText(), /retry/i);
  }
  await ctx.close();
});

test("cold load with no cached registry mounts Studio without EFI requests", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440, { cached: false });
  const page = await ctx.newPage();
  const efi = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/storybook/coast") && !STUDIO_ACTION.test(url.pathname)) efi.push(request.method() + " " + url.pathname);
  });
  await page.goto(origin + "/?demo=1&sb=coast");
  await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor();
  assert.deepEqual(efi, []);
  await ctx.close();
});

test("a failed first registry read keeps the loading gate (no EFI requests) and retries into Studio", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440, { cached: false });
  const page = await ctx.newPage();
  const efi = [];
  let failed = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/storybook/coast") && !STUDIO_ACTION.test(url.pathname)) efi.push(request.method() + " " + url.pathname);
  });
  await page.route((url) => url.pathname === "/api/teams", (route) => {
    if (route.request().method() === "GET" && failed < 2) { failed++; return route.fulfill({ status: 503, body: "down" }); }
    return route.fallback();
  });
  await page.goto(origin + "/?demo=1&sb=coast");
  await page.getByText("Loading Storybook…", { exact: true }).waitFor();
  await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor({ timeout: 20_000 });
  assert.ok(failed >= 1, "the registry read failed at least once");
  assert.deepEqual(efi, []);
  await ctx.close();
});

test("the index poll resumes after a transient error without a manual Retry", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440);
  const page = await ctx.newPage();
  let failing = true;
  await page.route((url) => /^\/api\/storybook\/coast\/index\/?$/.test(url.pathname), (route) =>
    failing ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "studio unavailable" }) }) : route.fallback());
  await page.goto(origin + "/?demo=1&sb=coast");
  const alert = page.getByRole("alert").filter({ hasText: "studio unavailable" });
  await alert.waitFor();
  failing = false;
  await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor({ timeout: 20_000 });
  await alert.waitFor({ state: "detached" });
  await ctx.close();
});

test("settings toggle persists studioEnabled to teams.json and reopens as Studio", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440);
  const page = await ctx.newPage();
  await page.goto(origin + "/?demo=1");
  await page.getByTestId("boring-settings-btn").click();
  await page.getByTestId("settings-nav-team").click();
  const settings = page.getByTestId("settings-section-team");
  const toggle = settings.getByRole("checkbox", { name: "Enable Storybook Studio for Suggested Story" });
  await toggle.locator("..").getByText("Recommended because this Squad has a studio/ folder.", { exact: false }).waitFor();
  assert.equal(await toggle.isChecked(), false);
  const saved = settings.getByText("Saved to browser and teams.json", { exact: true });
  const studioOnDisk = () => JSON.parse(fs.readFileSync(teamsFile, "utf8")).teams.find((team) => team.id === "suggested").studioEnabled;
  // Save swaps the notice to "Saving…" first, so each wait sees this save's notice, not the previous one.
  const saveAndWait = async () => {
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await saved.waitFor();
  };
  await toggle.check();
  await saveAndWait();
  assert.equal(studioOnDisk(), true);
  await toggle.uncheck();
  await saveAndWait();
  assert.equal(studioOnDisk(), false);
  await toggle.check();
  await saveAndWait();
  assert.equal(studioOnDisk(), true);
  await page.goto(origin + "/?demo=1&sb=suggested");
  await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor();
  await ctx.close();
});
