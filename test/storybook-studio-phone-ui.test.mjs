// B9 Studio on the phone shell (PhoneCockpit / PWA / Android UA) in a real Chromium + Vite + the real Studio API:
// Open Storybook from the phone menu lands on the Studio outline, story card and findings with no graph, simulator
// or ledger, no nested scroll boxes, no horizontal overflow at 390 px; Back returns to the cockpit; 1440 still shows
// graph + simulator + ledger. Set STUDIO_UI_SHOTS=<dir> to save screenshots. Skips loudly without Playwright/Chromium.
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
const SHOTS = process.env.STUDIO_UI_SHOTS || "";
// Resolved at load time so `skip` really skips (and says why) when no browser is available.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const unavailable = browserSkipReason({ pw, exe });
let vite, browser, origin, temp, teams;
const repos = {};

before(async () => {
  if (unavailable) return;
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-phone-ui-"));
  teams = ["coast"].map((id) => {
    const repo = path.join(temp, id);
    execFileSync("git", ["init", "-q", repo]);
    fs.cpSync(path.join(REPO_ROOT, "test/fixtures/story/studio"), path.join(repo, "studio"), { recursive: true });
    repos[id] = repo;
    return { id, name: id === "coast" ? "Coastline" : "Fork", color: "#67a5f8", studioEnabled: true, lanes: [], paths: [repo] };
  });
  const teamsFile = path.join(temp, "teams.json");
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  fs.writeFileSync(teamsFile, JSON.stringify({ teams }));
  const { createVibesquadMiddleware } = await fromRepo("server/vibesquad-api.mjs");
  const read = createRequire(path.join(REPO_ROOT, "package.json"));
  const { createServer } = await import(pathToFileURL(read.resolve("vite")).href);
  const mw = createVibesquadMiddleware(REPO_ROOT, { storybook: { resolvePath: (p) => p } });
  vite = await createServer({
    configFile: false, root: REPO_ROOT, cacheDir: path.join(temp, "vite-cache"), logLevel: "silent",
    define: { __VS_APP_VERSION__: JSON.stringify("studio-phone-ui") },
    server: { host: "127.0.0.1", port: 0, fs: { allow: [REPO_ROOT, fs.realpathSync(path.join(REPO_ROOT, "node_modules"))] } },
    plugins: [{ name: "studio-phone-ui-api", configureServer(server) {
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
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
});


const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";
async function openPhone(width, height, ua) {
  const { getLocalToken } = await fromRepo("server/auth.mjs");
  const ctx = await browser.newContext({ extraHTTPHeaders: { "x-vibesquad-token": getLocalToken() }, viewport: { width, height }, colorScheme: "dark", ...(ua ? { userAgent: ua, isMobile: true, hasTouch: true } : {}) });
  await ctx.addInitScript(() => localStorage.setItem("vs.skin", "off"));
  await ctx.addInitScript((value) => localStorage.setItem("vibesquad.teams", JSON.stringify({ teams: value, revision: "qa" })), teams);
  ctx.setDefaultTimeout(15_000);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin + "/?demo=1");
  return { ctx, page, errors };
}
async function shot(page, name) { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name) }); } }

// UX L1: after a jump the page has scrolled, yet Back is still on screen and the target clears the sticky header.
async function assertBackInView(page) {
  // The page (window or a scrolling ancestor of Back's target) has moved, yet Back is still on screen.
  assert.ok(await page.evaluate(() => window.scrollY > 0 || [...document.querySelectorAll("*")].some((el) => el.scrollTop > 0)));
  const back = await page.getByTestId("sb-back").boundingBox();
  assert.ok(back && back.y >= 0 && back.y + back.height <= 844, JSON.stringify(back));
}

for (const [label, ua] of [["390 narrow viewport", undefined], ["390 Android UA (PWA/APK shell)", ANDROID]]) {
  test(`${label}: phone menu opens Studio outline, card and findings; no graph/simulator/ledger; Back returns`, { ...T, skip: unavailable }, async () => {
    const { ctx, page, errors } = await openPhone(390, 844, ua);
    await page.getByTestId("phone-cockpit").waitFor();
    // Pick the Studio squad, then open Storybook from the phone menu.
    const pill = page.getByTestId("phone-squad-pill");
    if (!/Coastline/.test(await pill.innerText())) {
      await pill.click();
      await page.getByTestId("phone-squad-menu").getByText("Coastline").first().click();
    }
    await page.getByTestId("phone-more").click();
    await shot(page, "phone-menu.png");
    await page.getByTestId("phone-storybook-btn").click();
    await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor();
    await page.getByRole("heading", { name: "Story card" }).waitFor();
    await page.getByRole("button", { name: /^Findings/ }).waitFor();
    for (const id of ["studio-simulator", "studio-ledger", "studio-graph-panel"]) assert.equal(await page.getByTestId(id).count(), 0, id);
    assert.equal(await page.locator(".react-flow").count(), 0);
    assert.equal(await page.locator(".sb-root").evaluate((el) => el.scrollWidth), 390);
    // B5: no in-page scroll box on phone.
    const boxes = await page.locator(".studio-workspace *").evaluateAll((els) => els.filter((el) => {
      const s = getComputedStyle(el);
      return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 1;
    }).map((el) => el.className));
    assert.deepEqual(boxes, []);
    // UX M1: the needs-you pill (count only, 44px) sits inside the viewport; L2 placeholder; L3 44px targets.
    const pillBox = await page.locator(".studio-head .sb-needs").boundingBox();
    if (pillBox) { assert.ok(pillBox.x >= 0 && pillBox.x + pillBox.width <= 390, JSON.stringify(pillBox)); assert.ok(pillBox.width >= 44 && pillBox.height >= 44, JSON.stringify(pillBox)); }
    assert.equal(await page.locator(".studio-head .sb-needs-txt").evaluate((el) => getComputedStyle(el).display), "none");
    assert.equal(await page.getByLabel("Search outline").getAttribute("placeholder"), "Search outline");
    for (const loc of [page.locator(".studio-head .project-tabs .boring-switch-pill").first(), page.locator(".studio-filters > summary")]) {
      const lb = await loc.boundingBox(); assert.ok(lb.height >= 43.5, await loc.evaluate((el) => el.className + " " + el.tagName) + " " + JSON.stringify(lb));
    }
    await shot(page, "phone-studio-outline.png");
    // B7 jump bar still works; findings render.
    const jump = page.getByTestId("studio-phone-jump");
    await jump.getByRole("button", { name: /^Go to findings \(\d+\)$/ }).click();
    await page.locator(".studio-finding").first().waitFor();
    await assertBackInView(page);
    await shot(page, "phone-studio-findings.png");
    await jump.getByRole("button", { name: "Go to story card" }).click();
    await page.waitForFunction(() => { const box = document.querySelector("#studio-card-title").getBoundingClientRect(); return box.top >= 0 && box.bottom <= 844; });
    await assertBackInView(page);
    const headBottom = (await page.locator(".studio-head").boundingBox()).y + (await page.locator(".studio-head").boundingBox()).height;
    assert.ok((await page.locator("#studio-card-title").boundingBox()).y >= headBottom - 1, "card heading hidden under the sticky header");
    await shot(page, "phone-studio-card.png");
    // Back returns to the phone cockpit.
    await page.getByTestId("sb-back").click();
    await page.getByTestId("phone-cockpit").waitFor();
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test("1440 regression: desktop Studio keeps graph, simulator and ledger", { ...T, skip: unavailable }, async () => {
  const { ctx, page, errors } = await openPhone(1440, 900);
  await page.goto(origin + "/?demo=1&sb=coast");
  await page.getByTestId("studio-workspace").getByRole("heading", { name: "Outline" }).waitFor();
  await page.getByTestId("studio-simulator").waitFor();
  await page.getByTestId("studio-ledger").waitFor();
  await page.locator(".react-flow").first().waitFor();
  assert.equal(await page.getByTestId("phone-cockpit").count(), 0);
  await shot(page, "desktop-1440-studio.png");
  assert.deepEqual(errors, []);
  await ctx.close();
});
