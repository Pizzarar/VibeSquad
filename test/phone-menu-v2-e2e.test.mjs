// Phone ⋯ menu reachability in the new look (shell v2 + final-mock) at 360x640.
// Proves by tapping that Conference, RiffBot and Ask a second model all open, and that the menu scrolls when taller than the screen.
import "./setup/hermetic.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason, shotsDir, cleanupShotsDir, withStepTimeout, closeBrowser, closeServer } from "../scripts/ui-overlap/env.mjs";

const KEEP_SHOTS = Boolean(process.env.VS_TEST_PHONE_MENU_SHOTS);
const SHOTS = process.env.VS_TEST_PHONE_MENU_SHOTS || shotsDir("phone-menu-v2");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
let pw, exe, server, baseUrl, browser, unavailable;

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await withStepTimeout("ensureDist", () => ensureDist(), 330_000);
  mkdirSync(SHOTS, { recursive: true });
  const dist = path.join(REPO_ROOT, "dist");
  server = createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const fp = path.join(dist, p === "/" ? "index.html" : p);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  browser = await withStepTimeout("chromium.launch", () => pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: 45_000 }), 47_000);
});

after(async () => {
  if (!KEEP_SHOTS) cleanupShotsDir(SHOTS);
  await Promise.all([closeBrowser(browser, { force: true }), closeServer(server)]);
});

test("new phone look at 360x640: menu scrolls and taps open Conference, RiffBot, and Ask a second model", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const context = await browser.newContext({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, colorScheme: "dark", hasTouch: true, isMobile: true });
  await context.addInitScript(`try{
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.vibePicked", "1");
    const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.theme": "dark", "app.vibe": "boring" }));
  }catch{}`);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.route("**/api/teams*", (r) => r.fulfill({
    json: {
      revision: "phone-menu-v2",
      teams: [{
        id: "vibesquad",
        name: "VibeSquad",
        color: "#b07cf5",
        lanes: [
          { id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] },
          { id: "vibesquad", name: "VibeSquad", paths: ["VibeSquad"] },
        ],
        paths: ["VibeSquad"],
      }],
    },
  }));
  await page.route("**/__vibesquad/decisions", (r) => r.fulfill({ json: { ok: true, items: [], count: 0, agentsOk: true, generatedAt: new Date().toISOString() } }));
  await page.route("**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } }));
  await page.route("**/__vibesquad/conference/rooms*", (r) => r.fulfill({ json: { ok: true, rooms: [] } }));
  await page.route("**/__vibesquad/council/seats*", (r) => r.fulfill({
    json: {
      ok: true,
      preamble: "You are a guest reviewer.",
      limits: { maxPacketChars: 16000, maxOutputChars: 2500, maxQuestionChars: 2000 },
      seats: [
        { provider: "claude", model: "claude-sonnet-5-5", family: "claude", label: "Claude Sonnet 5.5", available: true, toolsAllowed: [] },
        { provider: "gemini", model: "gemini-3-pro", family: "gemini", label: "Gemini 3 Pro", available: false, reason: "unavailable: no tools-off mode" },
      ],
    },
  }));
  await page.route("**/__vibesquad/council/asks*", (r) => r.fulfill({ json: { ok: true, asks: [] } }));

  try {
    await page.goto(`${baseUrl}/?demo=&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");

    // 1. Open ⋯ menu, verify scrollability when taller than 640px, and check all three buttons >= 44px.
    await page.getByTestId("phone-more").tap();
    const drawer = page.getByTestId("phone-drawer");
    await drawer.waitFor();
    const scrollInfo = await drawer.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      overflowY: getComputedStyle(el).overflowY,
    }));
    assert.ok(scrollInfo.scrollHeight > scrollInfo.clientHeight, `drawer must overflow at 360x640 (${JSON.stringify(scrollInfo)})`);
    assert.match(scrollInfo.overflowY, /auto|scroll/, `drawer must be scrollable (${scrollInfo.overflowY})`);
    await page.screenshot({ path: path.join(SHOTS, "phone-menu-360x640-top.png") });

    const confBtn = drawer.getByRole("button", { name: "Conference", exact: true });
    const riffBtn = page.getByTestId("phone-open-riffbot-btn");
    const askBtn = page.getByTestId("phone-ask-second-model-btn");
    for (const [name, btn] of [["Conference", confBtn], ["RiffBot", riffBtn], ["Ask a second model", askBtn]]) {
      await btn.scrollIntoViewIfNeeded();
      const box = await btn.boundingBox();
      assert.ok(box && box.height >= 44, `${name} button must be >=44px tall (${JSON.stringify(box)})`);
    }

    const scrolledTop = await drawer.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    assert.ok(scrolledTop > 0, `drawer must actually scroll (${scrolledTop})`);
    await page.screenshot({ path: path.join(SHOTS, "phone-menu-360x640-scrolled.png") });

    // 2. Tap Conference -> Conference Room opens, then return to cockpit.
    await confBtn.scrollIntoViewIfNeeded();
    await confBtn.tap();
    await page.getByTestId("conference-room").waitFor();
    await page.screenshot({ path: path.join(SHOTS, "phone-conference-360x640.png") });
    await page.getByRole("button", { name: /Back to hub/ }).tap();
    await page.getByTestId("phone-cockpit").waitFor();

    // 3. Tap RiffBot -> RiffBot surface opens, then return to Overlord.
    await page.getByTestId("phone-more").tap();
    await riffBtn.scrollIntoViewIfNeeded();
    await riffBtn.tap();
    await page.getByTestId("phone-back-overlord").waitFor();
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "riffbot");
    await page.screenshot({ path: path.join(SHOTS, "phone-riffbot-360x640.png") });
    await page.getByTestId("phone-back-overlord").tap();
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");

    // 4. Tap Ask a second model -> council modal opens on RiffBot.
    await page.getByTestId("phone-more").tap();
    await askBtn.scrollIntoViewIfNeeded();
    await askBtn.tap();
    const modal = page.getByTestId("council-ask-modal");
    await modal.waitFor();
    await modal.getByTestId("council-seat").first().waitFor();
    await modal.getByTestId("council-question").waitFor();
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "riffbot");
    await page.screenshot({ path: path.join(SHOTS, "phone-ask-second-model-360x640.png") });

    assert.deepEqual(errors, [], `unexpected pageerrors: ${errors}`);
  } finally {
    await context.close();
  }
});
