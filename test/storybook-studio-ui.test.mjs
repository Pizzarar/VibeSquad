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
  await ctx.addInitScript(() => localStorage.setItem("vs.skin", "off"));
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
  // B9 UX M1: count-only 44px pill inside the viewport (the text label is hidden like the EFI desk); the name stays in aria-label.
  if (await needs.count()) {
    assert.match(await needs.getAttribute("aria-label"), /need/);
    const box = await needs.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.width >= 44 && box.height >= 44, JSON.stringify(box));
  }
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

test("a registry that stays down never traps the user: Esc and Back leave the Loading takeover", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440, { cached: false });
  const page = await ctx.newPage();
  await page.route((url) => url.pathname === "/api/teams", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 503, body: "down" }) : route.fallback());
  for (const leave of ["Escape", "Back"]) {
    await page.goto(origin + "/?demo=1&sb=coast");
    await page.getByText("Loading Storybook…", { exact: true }).waitFor();
    if (leave === "Escape") await page.keyboard.press("Escape");
    else await page.getByTestId("sb-back").click();
    await page.getByTestId("storybook-view").waitFor({ state: "detached", timeout: 5_000 });
    assert.equal(new URL(page.url()).searchParams.get("sb"), null, leave);
  }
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
  await page.getByTestId("settings-nav-projects").click();
  const settings = page.getByTestId("settings-section-projects");
  await settings.getByRole("button", { name: "Suggested Story" }).click();
  const toggle = settings.getByRole("checkbox", { name: "Enable Storybook Studio for Suggested Story" });
  await toggle.locator("..").getByText("Recommended because this project has a studio/ folder.", { exact: false }).waitFor();
  assert.equal(await toggle.isChecked(), false);
  const saved = settings.getByText("Saved", { exact: true });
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

test("round 3: dialogue text titles, outline filters, deep link round trip and clipboard fallback", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440);
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const page = await ctx.newPage();
  await page.goto(origin + "/?demo=1&sb=coast");
  const outline = page.locator(".studio-outline");
  await outline.getByRole("heading", { name: "Outline" }).waitFor();

  // Delta L1: outline search matches a dialogue's child-node speakers (dlg.log is ada's; only its start node speaks as npc.keeper).
  const topRows = () => outline.locator(".studio-outline-list > section > ul > li > .studio-outline-button").allInnerTexts();
  const searchBox = page.getByRole("searchbox", { name: "Search outline" });
  await searchBox.fill("npc.keeper");
  assert.deepEqual(await topRows(), ["dlg.log"]);
  await searchBox.fill("npc.nobody");
  assert.deepEqual(await topRows(), []);
  await searchBox.fill("");

  // A dialogue node with only `text` is titled by its text, not its key ("start").
  await outline.getByRole("button", { name: "dlg.log", exact: true }).click();
  const line = outline.getByRole("button", { name: "The last keeper logged the tides here.", exact: true });
  await line.click();
  await page.locator(".studio-card-title").filter({ hasText: "The last keeper logged the tides here." }).waitFor();
  assert.equal(await outline.getByRole("button", { name: "start", exact: true }).count(), 0);

  // Act / faction / area / speaker filters start collapsed on desktop (idea-3023); opening reveals the 4 facet selects.
  const filters = outline.locator("details.studio-filters");
  assert.equal(await filters.evaluate((el) => el.open), false, "filters start collapsed on desktop");
  await filters.locator("summary").click();
  assert.equal(await filters.evaluate((el) => el.open), true);
  for (const name of ["Act", "Faction", "Area", "Speaker"]) assert.equal(await outline.getByRole("combobox", { name, exact: true }).count(), 1, name);
  await outline.getByRole("combobox", { name: "Speaker" }).selectOption("npc.keeper");
  const rows = () => outline.locator(".studio-outline-list > section > ul > li > .studio-outline-button").allInnerTexts();
  assert.deepEqual(await rows(), ["dlg.log"]);
  // Quests name their NPC as `giver` (giver: npc.ada); Speaker npc.ada keeps them, the giver-less quest drops.
  await outline.getByRole("combobox", { name: "Speaker" }).selectOption("npc.ada");
  const adaRows = await rows();
  for (const quest of ["Light the Beacon", "Calibrate the Lens", "Repair the Lens"]) assert.ok(adaRows.includes(quest), adaRows.join());
  assert.ok(!adaRows.includes("Collect Sea Glass"), adaRows.join());
  await outline.getByRole("combobox", { name: "Speaker" }).selectOption("");
  const all = await rows();
  await outline.getByRole("combobox", { name: "Speaker" }).selectOption("npc.keeper");
  await outline.getByRole("combobox", { name: "Speaker" }).selectOption("");
  await outline.getByRole("combobox", { name: "Area" }).selectOption("loc.beacon");
  // B6: the open card's row (dlg.log) stays listed even when a facet would hide it.
  const areaRows = await rows();
  assert.ok(areaRows.length < all.length && areaRows.some((row) => row !== "dlg.log"), areaRows.join());
  await outline.getByRole("combobox", { name: "Area" }).selectOption("");

  // Copy deep link → the link reopens Studio with that item selected (B6 link form ?squad=&ws=storybook&node=, kept in the URL).
  await page.locator(".studio-card").getByRole("button", { name: "Copy deep link" }).click();
  await page.locator(".studio-card").getByRole("status").filter({ hasText: "Copied" }).waitFor();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  const params = new URL(link).searchParams;
  assert.deepEqual([params.get("squad"), params.get("ws"), params.get("node")], ["coast", "storybook", "dlg.log#start"], link);
  assert.equal(link, page.url());
  const other = await ctx.newPage();
  await other.goto(link);
  await other.locator(".studio-card-title").filter({ hasText: "The last keeper logged the tides here." }).waitFor();
  await other.waitForFunction(() => new URLSearchParams(location.search).get("node") === "dlg.log#start");
  await other.close();

  // Without a clipboard (plain-http LAN page) the link is shown for manual copy.
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true }));
  await page.locator(".studio-card").getByRole("button", { name: "Copy deep link" }).click();
  const field = page.locator(".studio-link input");
  await field.waitFor();
  assert.equal(await field.inputValue(), link);
  await noOverflow(page, 1440);
  await ctx.close();
});

test("round 3: outline filters fit at 390 px", { ...T, skip: unavailable }, async () => {
  const ctx = await context(390);
  const page = await ctx.newPage();
  await page.goto(origin + "/?demo=1&sb=coast");
  // B6: phone starts with the Filters disclosure closed; open it and check the selects fit.
  const filters = page.locator(".studio-filters");
  await filters.locator("summary").click();
  await page.locator(".studio-filters select").first().waitFor();
  await noOverflow(page, 390);
  await ctx.close();
});

test("round 3: keyboard Retry leaves a visible focus ring on the workspace", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440);
  const page = await ctx.newPage();
  await page.route((url) => /^\/api\/storybook\/coast\/index\/?$/.test(url.pathname), (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "studio unavailable" }) }));
  await page.goto(origin + "/?demo=1&sb=coast");
  const retry = page.getByRole("alert").filter({ hasText: "studio unavailable" }).getByRole("button", { name: "Retry" });
  await retry.waitFor();
  await retry.focus();
  await page.keyboard.press("Enter");
  const ring = () => page.getByTestId("studio-workspace").evaluate((el) =>
    ({ active: el === document.activeElement, outline: getComputedStyle(el).outlineStyle }));
  assert.deepEqual(await ring(), { active: true, outline: "solid" });
  // Outside the boring vibe too.
  await page.evaluate(() => document.documentElement.removeAttribute("data-vibe"));
  assert.deepEqual(await ring(), { active: true, outline: "solid" });
  await ctx.close();
});

test("round 3: the settings search jump focuses the Studio checkbox", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440);
  const page = await ctx.newPage();
  await page.goto(origin + "/?demo=1");
  await page.getByTestId("boring-settings-btn").click();
  await page.getByTestId("settings-search").fill("Storybook Studio");
  await page.getByTestId("settings-search-hit").filter({ hasText: "Storybook Studio" }).getByRole("button", { name: /Open/ }).click();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label")?.startsWith("Enable Storybook Studio for "));
  await ctx.close();
});

test("round 3: Storybook probes wait for the registry to settle", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440, { cached: false });
  const page = await ctx.newPage();
  let settled = false;
  let failed = 0;
  const early = [];
  const heads = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() !== "HEAD" || !/^\/api\/storybook\/[^/]+$/.test(url.pathname)) return;
    heads.push(url.pathname);
    if (!settled) early.push(url.pathname);
  });
  await page.route((url) => url.pathname === "/api/teams", async (route) => {
    if (route.request().method() === "GET" && failed < 2) { failed++; return route.fulfill({ status: 503, body: "down" }); }
    const response = await route.fetch();
    if (route.request().method() === "GET" && response.ok()) settled = true;
    return route.fulfill({ response });
  });
  await page.goto(origin + "/?demo=1");
  await page.waitForFunction(() => document.body.innerText.includes("Coastline"), null, { timeout: 20_000 });
  await page.waitForTimeout(500);
  assert.ok(failed >= 1, "the registry read failed at least once");
  assert.deepEqual(early, []);
  assert.ok(!heads.includes("/api/storybook/coast"), heads.join());
  await ctx.close();
});

test("round 3: index backoff does not pile abort listeners on the poll signal", { ...T, skip: unavailable }, async () => {
  const ctx = await context(1440);
  await ctx.addInitScript(() => {
    const live = new Map();
    const add = AbortSignal.prototype.addEventListener;
    const remove = AbortSignal.prototype.removeEventListener;
    AbortSignal.prototype.addEventListener = function (type, fn, opts) {
      if (type === "abort") live.set(fn, this);
      return add.call(this, type, fn, opts);
    };
    AbortSignal.prototype.removeEventListener = function (type, fn, opts) {
      if (type === "abort") live.delete(fn);
      return remove.call(this, type, fn, opts);
    };
    window.__abortListeners = () => [...live.values()].filter((signal) => !signal.aborted).length;
  });
  const page = await ctx.newPage();
  let failures = 0;
  await page.route((url) => /^\/api\/storybook\/coast\/index\/?$/.test(url.pathname), (route) => {
    failures++;
    return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "studio unavailable" }) });
  });
  await page.goto(origin + "/?demo=1&sb=coast");
  // Backoff 2 s then 4 s: the third failure means two pauses have resolved normally.
  await page.waitForFunction(() => document.body.innerText.includes("studio unavailable"));
  while (failures < 3) await page.waitForTimeout(250);
  await page.waitForTimeout(100);
  assert.ok(await page.evaluate(() => window.__abortListeners()) <= 1, "only the pending pause holds an abort listener");
  await ctx.close();
});
