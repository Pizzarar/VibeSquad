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

    // 4. Tap Ask a second model -> council modal opens without leaving Overlord.
    await page.getByTestId("phone-more").tap();
    await askBtn.scrollIntoViewIfNeeded();
    await askBtn.tap();
    const modal = page.getByTestId("council-ask-modal");
    await modal.waitFor();
    await modal.getByTestId("council-seat").first().waitFor();
    await modal.getByTestId("council-question").waitFor();
    await page.waitForFunction(() => Array.isArray(history.state?.__vsPhoneLayers) && history.state.__vsPhoneLayers.length === 1);
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
    await page.screenshot({ path: path.join(SHOTS, "phone-ask-second-model-360x640.png") });
    await modal.getByTestId("council-cancel").tap();
    await modal.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");

    assert.deepEqual(errors, [], `unexpected pageerrors: ${errors}`);
  } finally {
    await context.close();
  }
});

const AND624_SHOTS = process.env.VS_TEST_AND624_SHOTS || "";
const activeQuotaPayload = () => ({
  quotaAlerts: [
    { provider: "claude", window: "5h", usedPct: 100, resetsAt: new Date(Date.now() + 2 * 3600_000).toISOString() },
  ],
  tripwireAlerts: [],
});

async function setupMenuPage(browser, { theme, width, height, withStrip, dynamicStrip = false }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: theme, hasTouch: true, isMobile: true });
  await context.addInitScript(`try{
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.vibePicked", "1");
    const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.theme": ${JSON.stringify(theme)}, "app.vibe": "boring" }));
  }catch{}`);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  if (dynamicStrip) await page.clock.install();
  const state = { showStrip: withStrip };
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
  await page.route("**/__vibesquad/providers/quota-alerts", (r) => r.fulfill({
    json: state.showStrip ? activeQuotaPayload() : { quotaAlerts: [], tripwireAlerts: [] },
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
      ],
    },
  }));
  await page.route("**/__vibesquad/council/asks*", (r) => r.fulfill({ json: { ok: true, asks: [] } }));
  await page.goto(`${baseUrl}/?demo=&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("phone-cockpit").waitFor();
  return { context, page, state };
}

async function measureDrawerBottom(page) {
  return page.evaluate(() => {
    const drawer = document.querySelector('[data-testid="phone-drawer"]');
    if (!drawer) return null;
    drawer.scrollTop = drawer.scrollHeight;
    const dr = drawer.getBoundingClientRect();
    const candidates = [...drawer.querySelectorAll("button, a, [role='button'], .phone-lane-row, .phone-lanes > *, .phone-drawer > *")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && el.children.length === 0 || el.matches("button, .phone-lane-row");
      });
    const last = candidates[candidates.length - 1] ?? drawer.lastElementChild;
    const lr = last ? last.getBoundingClientRect() : dr;
    const strip = document.querySelector('[data-testid="phone-quota-strip"]');
    return {
      vh: window.innerHeight,
      stripHeight: strip ? strip.getBoundingClientRect().height : 0,
      drawerBottom: dr.bottom,
      drawerTop: dr.top,
      lastTag: last ? `${last.tagName}:${(last.textContent || "").trim().slice(0, 40)}` : "none",
      lastTop: lr.top,
      lastBottom: lr.bottom,
    };
  });
}

for (const cfg of [
  { theme: "dark", width: 360, height: 640 },
  { theme: "light", width: 360, height: 640 },
  { theme: "dark", width: 390, height: 844 },
  { theme: "light", width: 390, height: 844 },
]) {
  const tag = `${cfg.theme}-${cfg.width}x${cfg.height}`;
  test(`phone ⋯ menu keeps last item fully on screen with and without limits strip ${tag}`, { timeout: 120_000 }, async (t) => {
    if (unavailable) return t.skip(unavailable);
    // Without strip
    {
      const { context, page } = await setupMenuPage(browser, { ...cfg, withStrip: false });
      try {
        await page.getByTestId("phone-more").tap();
        await page.getByTestId("phone-drawer").waitFor();
        const m = await measureDrawerBottom(page);
        assert.equal(m.stripHeight, 0, "strip should be absent");
        assert.ok(m.drawerBottom <= m.vh + 0.5, `drawer bottom ${m.drawerBottom} <= vh ${m.vh}`);
        assert.ok(m.lastBottom <= m.vh + 0.5, `last item (${m.lastTag}) bottom ${m.lastBottom} <= vh ${m.vh}`);
        assert.ok(m.lastBottom <= m.drawerBottom + 1.5, `last item bottom ${m.lastBottom} <= drawer bottom ${m.drawerBottom}`);
      } finally { await context.close(); }
    }
    // With strip + live toggle while menu is open
    {
      const { context, page, state } = await setupMenuPage(browser, { ...cfg, withStrip: true, dynamicStrip: cfg.width === 360 && cfg.theme === "dark" });
      try {
        await page.getByTestId("phone-quota-strip").waitFor();
        await page.getByTestId("phone-more").tap();
        await page.getByTestId("phone-drawer").waitFor();
        const withStrip = await measureDrawerBottom(page);
        assert.ok(withStrip.stripHeight > 0, "strip should be visible");
        assert.ok(withStrip.drawerBottom <= withStrip.vh + 0.5, `with strip: drawer bottom ${withStrip.drawerBottom} <= vh ${withStrip.vh}`);
        assert.ok(withStrip.lastBottom <= withStrip.vh + 0.5, `with strip: last item (${withStrip.lastTag}) bottom ${withStrip.lastBottom} <= vh ${withStrip.vh}`);
        assert.ok(withStrip.lastBottom <= withStrip.drawerBottom + 1.5, `with strip: last item bottom ${withStrip.lastBottom} <= drawer bottom ${withStrip.drawerBottom}`);
        if (AND624_SHOTS) {
          mkdirSync(AND624_SHOTS, { recursive: true });
          await page.screenshot({ path: path.join(AND624_SHOTS, `menu-bottom-${tag}.png`) });
        }
        if (cfg.width === 360 && cfg.theme === "dark") {
          // Dismiss the strip while the menu is open, then show it again.
          state.showStrip = false;
          await page.clock.runFor(61_000);
          await page.getByTestId("phone-quota-strip").waitFor({ state: "detached" });
          const afterHide = await measureDrawerBottom(page);
          assert.equal(afterHide.stripHeight, 0);
          assert.ok(afterHide.drawerBottom <= afterHide.vh + 0.5, `after dismiss: drawer bottom ${afterHide.drawerBottom} <= vh ${afterHide.vh}`);
          assert.ok(afterHide.lastBottom <= afterHide.vh + 0.5, `after dismiss: last item bottom ${afterHide.lastBottom} <= vh ${afterHide.vh}`);

          state.showStrip = true;
          await page.clock.runFor(61_000);
          await page.getByTestId("phone-quota-strip").waitFor();
          const afterShow = await measureDrawerBottom(page);
          assert.ok(afterShow.stripHeight > 0);
          assert.ok(afterShow.drawerBottom <= afterShow.vh + 0.5, `after reappear: drawer bottom ${afterShow.drawerBottom} <= vh ${afterShow.vh}`);
          assert.ok(afterShow.lastBottom <= afterShow.vh + 0.5, `after reappear: last item bottom ${afterShow.lastBottom} <= vh ${afterShow.vh}`);
        }
      } finally { await context.close(); }
    }
  });
}

test("phone ⋯ menu closes on outside tap (without pressing underneath) and Escape with no leftover Back presses", { timeout: 120_000 }, async (t) => {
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
  await page.route("**/__vibesquad/providers/quota-alerts", (r) => r.fulfill({ json: activeQuotaPayload() }));
  await page.route("**/__vibesquad/decisions", (r) => r.fulfill({ json: { ok: true, items: [], count: 0, agentsOk: true, generatedAt: new Date().toISOString() } }));
  await page.route("**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } }));
  await page.route("**/__vibesquad/conference/rooms*", (r) => r.fulfill({ json: { ok: true, rooms: [] } }));
  await page.route("**/__vibesquad/council/seats*", (r) => r.fulfill({ json: { ok: true, preamble: "", limits: { maxPacketChars: 16000, maxOutputChars: 2500, maxQuestionChars: 2000 }, seats: [] } }));
  await page.route("**/__vibesquad/council/asks*", (r) => r.fulfill({ json: { ok: true, asks: [] } }));
  try {
    // Start from about:blank so a single Back with no leftover entries leaves the app page.
    await page.goto("about:blank");
    await page.goto(`${baseUrl}/?demo=&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.getByTestId("phone-quota-strip").waitFor();
    const surfaceBefore = await page.getByTestId("phone-cockpit").getAttribute("data-surface");
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();

    // Tap directly over the squad pill (outside the drawer); it must close the menu and NOT open the squad menu.
    const pillBox = await page.getByTestId("phone-squad-pill").boundingBox();
    await page.touchscreen.tap(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height / 2);
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await page.getByTestId("phone-squad-menu").count(), 0, "tap closing menu must not open squad menu underneath");
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), surfaceBefore, "surface unchanged");

    // Also verify tapping over the limits strip above the cockpit closes the menu without opening Usage.
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();
    const stripBox = await page.getByTestId("phone-quota-trigger").boundingBox();
    const drawerBox = await page.getByTestId("phone-drawer").boundingBox();
    assert.ok(stripBox.y + stripBox.height <= drawerBox.y, "limits strip tap point is outside the drawer");
    await page.touchscreen.tap(stripBox.x + stripBox.width / 2, stripBox.y + stripBox.height / 2);
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await page.locator(".phone-usage-view").count(), 0, "tap closing menu must not open Usage underneath");
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), surfaceBefore, "surface unchanged");

    // Escape closes the menu, returns focus to ⋯, and leaves no leftover Back entry.
    await page.getByTestId("phone-more").tap();
    await page.getByTestId("phone-drawer").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("phone-drawer").waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "phone-more", "focus returns to ⋯ after Escape");

    // Note: pushState+history.back() leaves a forward slot in history.length, so measure real Back behavior instead:
    // one Back must immediately leave the app page back to about:blank.
    await page.goBack();
    assert.equal(page.url(), "about:blank", "single Back after Escape/outside-tap must leave the page with no dead Back press");
  } finally { await context.close(); }
});

test("Ask a second model Cancel and Ask guest buttons are >= 44px on phone width", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const cfg of [{ width: 360, height: 640 }, { width: 390, height: 844 }]) {
    const { context, page } = await setupMenuPage(browser, { theme: "dark", ...cfg, withStrip: false });
    try {
      await page.getByTestId("phone-more").tap();
      const askBtn = page.getByTestId("phone-ask-second-model-btn");
      await askBtn.scrollIntoViewIfNeeded();
      await askBtn.tap();
      const modal = page.getByTestId("council-ask-modal");
      await modal.waitFor();
      const cancelBox = await modal.getByTestId("council-cancel").boundingBox();
      const sendBox = await modal.getByTestId("council-send").boundingBox();
      assert.ok(cancelBox && cancelBox.height >= 44, `${cfg.width}x${cfg.height} Cancel button height ${cancelBox?.height} must be >= 44px`);
      assert.ok(sendBox && sendBox.height >= 44, `${cfg.width}x${cfg.height} Ask guest button height ${sendBox?.height} must be >= 44px`);
    } finally { await context.close(); }
  }
});

test("Ask a second model keeps Overlord, Needs you, and Home with a single Back layer (idea-3749a)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await setupMenuPage(browser, { theme: "dark", width: 360, height: 640, withStrip: false });
  try {
    // Re-enter from about:blank so a final Back proves no dead layer remains on history.
    await page.goto("about:blank");
    await page.goto(`${baseUrl}/?demo=&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");

    const askBtn = page.getByTestId("phone-ask-second-model-btn");
    const modal = page.getByTestId("council-ask-modal");

    // Overlord -> open modal -> Back closes modal and stays on Overlord, next Back leaves page.
    await page.getByTestId("phone-more").tap();
    await askBtn.scrollIntoViewIfNeeded();
    await askBtn.tap();
    await modal.waitFor();
    await page.waitForFunction(() => Array.isArray(history.state?.__vsPhoneLayers) && history.state.__vsPhoneLayers.length === 1);
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
    await page.goBack();
    await modal.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
    await page.goBack();
    assert.equal(page.url(), "about:blank", "single Back after closing Ask a second model on Overlord must leave the page");

    // Re-enter app -> Home -> open modal -> Cancel closes modal and stays on Home, next Back leaves page.
    await page.goto(`${baseUrl}/?demo=&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.locator("#shell-v2-phone-tab-home").tap();
    await page.getByTestId("phone-home").waitFor();
    await page.getByTestId("phone-more").tap();
    await askBtn.scrollIntoViewIfNeeded();
    await askBtn.tap();
    await modal.waitFor();
    await page.waitForFunction(() => Array.isArray(history.state?.__vsPhoneLayers) && history.state.__vsPhoneLayers.length === 1);
    assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "true");
    await modal.getByTestId("council-cancel").tap();
    await modal.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "true");
    await page.goBack();
    assert.equal(page.url(), "about:blank", "single Back after closing Ask a second model on Home must leave the page");

    // Re-enter app -> Needs you (BoringDecisionDesk pushes ?view=decisions) -> open modal -> Back closes modal only -> next Back pops to ?team= and clears Needs you.
    await page.goto(`${baseUrl}/?demo=&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.locator("#shell-v2-phone-tab-needs").tap();
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");
    await page.getByTestId("phone-more").tap();
    await askBtn.scrollIntoViewIfNeeded();
    await askBtn.tap();
    await modal.waitFor();
    await page.waitForFunction(() => Array.isArray(history.state?.__vsPhoneLayers) && history.state.__vsPhoneLayers.length === 1);
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "decide");
    await page.goBack();
    await modal.waitFor({ state: "detached" });
    await page.waitForFunction(() => !history.state?.__vsPhoneLayers);
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "decide");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");
    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("team") === "vibesquad");
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "overlord");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "false");
    assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "true");
  } finally { await context.close(); }
});

test("Ask a second model submit from Home prefills question and routes to RiffBot guest card (idea-3749a)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await setupMenuPage(browser, { theme: "dark", width: 360, height: 640, withStrip: false });
  const stored = [];
  let posts = 0;
  await page.route("**/__vibesquad/council/asks*", (r) => r.fulfill({ json: { ok: true, asks: stored } }));
  await page.route("**/__vibesquad/council/ask", async (r) => {
    const body = JSON.parse(r.request().postData() ?? "{}");
    posts++;
    const ask = {
      askId: "ask-submit-route-1",
      agentId: body.agentId,
      guest: { provider: "claude", model: "claude-sonnet-5-5", family: "claude", label: "Claude Sonnet 5.5" },
      question: body.question,
      lane: body.lane,
      status: "ok",
      text: "Guest answer for phone submit route.",
      ts: new Date().toISOString(),
    };
    stored.push(ask);
    await r.fulfill({ json: { ok: true, ask } });
  });
  try {
    await page.getByTestId("phone-home").waitFor();
    assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "true");
    await page.getByTestId("phone-more").tap();
    const askBtn = page.getByTestId("phone-ask-second-model-btn");
    await askBtn.scrollIntoViewIfNeeded();
    await askBtn.tap();
    const modal = page.getByTestId("council-ask-modal");
    await modal.waitFor();
    await modal.locator('[data-testid="council-seat"]').first().waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="council-question"]');
      return el && el.value && el.value.length > 0;
    });
    assert.ok((await modal.locator('[data-testid="council-msg-check"]').count()) >= 2, "RiffBot thread messages loaded into modal");
    await modal.locator('[data-testid="council-send"]').tap();
    await modal.waitFor({ state: "detached" });
    assert.equal(posts, 1);
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "riffbot");
    const card = page.getByTestId("tl-guest-card");
    await card.waitFor();
    assert.equal(await card.locator('[data-testid="tl-guest-label"]').innerText(), "Claude Sonnet 5.5 · guest");
  } finally { await context.close(); }
});

test("popstate restores surface matching URL: Back to ?team= clears Needs you, Forward restores it (idea-3749b)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await setupMenuPage(browser, { theme: "dark", width: 360, height: 640, withStrip: false });
  try {
    await page.goto(`${baseUrl}/?demo=&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.locator("#shell-v2-phone-tab-chat").tap();
    assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");

    // Push ?view=decisions and open Decide, matching a link/notification transition to Needs you.
    await page.evaluate(() => {
      const p = new URLSearchParams(location.search);
      p.delete("team");
      p.set("view", "decisions");
      history.pushState(null, "", `${location.pathname}?${p.toString()}${location.hash}`);
      window.dispatchEvent(new CustomEvent("vs:open-decide", { detail: { askId: null } }));
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");

    // Back pops to ?team=vibesquad -> Needs you must clear and Chat/Overlord must show.
    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("team") === "vibesquad");
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "overlord");
    assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "false");

    // Forward returns to ?view=decisions -> Needs you must restore.
    await page.goForward();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");

    // Back again clears Needs you back to Overlord.
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "overlord");
    assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
  } finally { await context.close(); }
});

test("From Home (?team=), tapping Needs you then Back restores Home (idea-3749b UX)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await setupMenuPage(browser, { theme: "dark", width: 360, height: 640, withStrip: false });
  try {
    await page.getByTestId("phone-home").waitFor();
    assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "true");

    // Tap Needs you -> pushes ?view=decisions.
    await page.locator("#shell-v2-phone-tab-needs").tap();
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");

    // Back pops to ?team=vibesquad -> restores Home, not Chat.
    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("team") === "vibesquad");
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-home")?.getAttribute("aria-selected") === "true");
    await page.getByTestId("phone-home").waitFor();
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "false");
    assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "false");

    // Forward returns to Needs you; Back restores Home again.
    await page.goForward();
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");
    await page.goBack();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-home")?.getAttribute("aria-selected") === "true");
    await page.getByTestId("phone-home").waitFor();
  } finally { await context.close(); }
});

test("Home -> Needs you -> Timeline -> Needs you restores Timeline then Home on Back (idea-3808 M2)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await setupMenuPage(browser, { theme: "dark", width: 360, height: 640, withStrip: false });
  try {
    await page.getByTestId("phone-home").waitFor();
    assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "true");

    // 1. Home -> Needs you.
    await page.locator("#shell-v2-phone-tab-needs").tap();
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");

    // 2. Needs you -> Timeline.
    await page.locator("#shell-v2-phone-tab-timeline").tap();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-timeline")?.getAttribute("aria-selected") === "true");
    await page.waitForFunction(() => !new URLSearchParams(location.search).has("view"));

    // 3. Timeline -> Needs you.
    await page.locator("#shell-v2-phone-tab-needs").tap();
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");

    // 4. Back -> Timeline (entry 2), Back -> Needs you (entry 1), Back -> Home (entry 0).
    await page.goBack();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-timeline")?.getAttribute("aria-selected") === "true");
    assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "false");

    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");

    await page.goBack();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-home")?.getAttribute("aria-selected") === "true");
    await page.getByTestId("phone-home").waitFor();
    assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "false");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "false");

    // 5. Forward replays Needs you -> Timeline -> Needs you cleanly.
    await page.goForward();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-needs")?.getAttribute("aria-selected") === "true");
    await page.goForward();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-timeline")?.getAttribute("aria-selected") === "true");
    await page.goForward();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-needs")?.getAttribute("aria-selected") === "true");
  } finally { await context.close(); }
});

test("Home -> Needs you -> Timeline -> Back -> Forward restores Timeline and preserves history.state fields (idea-3808 M1)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await setupMenuPage(browser, { theme: "dark", width: 360, height: 640, withStrip: false });
  try {
    await page.getByTestId("phone-home").waitFor();
    assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "true");

    // Seed an unrelated history.state field on Home and confirm it survives tab stamping.
    await page.evaluate(() => {
      history.replaceState({ ...(history.state ?? {}), keepMe: "home-entry" }, "", location.href);
    });

    // 1. Home -> Needs you.
    await page.locator("#shell-v2-phone-tab-needs").tap();
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");

    // 2. Needs you -> Timeline (plain tab switch leaving Decide).
    await page.locator("#shell-v2-phone-tab-timeline").tap();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-timeline")?.getAttribute("aria-selected") === "true");
    await page.waitForFunction(() => !new URLSearchParams(location.search).has("view"));
    const timelineState = await page.evaluate(() => history.state);
    assert.equal(timelineState?.phoneTab?.utility, "Timeline");

    // 3. Back -> Needs you.
    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions");
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-cockpit"]')?.getAttribute("data-surface") === "decide");
    assert.equal(await page.locator("#shell-v2-phone-tab-needs").getAttribute("aria-selected"), "true");

    // 4. Forward -> Timeline (must NOT fall back to Chat).
    await page.goForward();
    await page.waitForFunction(() => !new URLSearchParams(location.search).has("view"));
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-timeline")?.getAttribute("aria-selected") === "true");
    assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "false");
    assert.equal(await page.locator("#shell-v2-phone-tab-home").getAttribute("aria-selected"), "false");

    // 5. Back -> Needs you -> Back -> Home, keeping seeded history.state field.
    await page.goBack();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-needs")?.getAttribute("aria-selected") === "true");
    await page.goBack();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-home")?.getAttribute("aria-selected") === "true");
    await page.getByTestId("phone-home").waitFor();
    const homeState = await page.evaluate(() => history.state);
    assert.equal(homeState?.keepMe, "home-entry");
    assert.equal(homeState?.phoneTab?.utility, "Home");

    // 6. Plain tab switch on Home -> Try preserves existing history.state fields.
    await page.locator("#shell-v2-phone-tab-try").tap();
    await page.waitForFunction(() => document.querySelector("#shell-v2-phone-tab-try")?.getAttribute("aria-selected") === "true");
    const tryState = await page.evaluate(() => history.state);
    assert.equal(tryState?.keepMe, "home-entry");
    assert.equal(tryState?.phoneTab?.utility, "Try");
  } finally { await context.close(); }
});

test("CouncilAskModal late prefill does not overwrite a cleared question field (idea-3808 L1)", { timeout: 120_000 }, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const context = await browser.newContext({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 2, colorScheme: "dark", hasTouch: true, isMobile: true });
  await context.addInitScript(`try{
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.firstRunDone", "1");
    const p = JSON.parse(localStorage.getItem("vs.prefs.v1") || "{}");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ ...p, "app.theme": "dark", "app.vibe": "boring" }));
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: [{ id: "rn-riff-l1", title: "RiffBot", lane: "riffbot", role: "brainstorm", status: "idle", cwd: "/workspace/VibeSquad", provider: "claude", model: "claude-sonnet-5-5", labels: { team: "vibesquad", lane: "riffbot", role: "brainstorm" } }] }) });
        }, 15);
      }
      close() {}
    };
  }catch{}`);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  let releaseTimeline;
  let markRequested;
  const timelineGate = new Promise((r) => { releaseTimeline = r; });
  const timelineRequested = new Promise((r) => { markRequested = r; });
  await page.route("**/api/teams*", (r) => r.fulfill({ json: { revision: "l1", teams: [{ id: "vibesquad", name: "VibeSquad", color: "#b07cf5", lanes: [{ id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] } }));
  await page.route("**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner", role: "owner", lanEnabled: false, exposedIps: [] } }));
  await page.route("**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } }));
  await page.route("**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } }));
  await page.route("**/__vibesquad/profiles", (r) => r.fulfill({ json: { profiles: [], providers: [] } }));
  await page.route("**/__vibesquad/decisions", (r) => r.fulfill({ json: { ok: true, items: [], count: 0, agentsOk: true, generatedAt: new Date().toISOString() } }));
  await page.route("**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } }));
  await page.route("**/__vibesquad/proposals/stages", (r) => r.fulfill({ json: { ok: true, stages: {} } }));
  await page.route("**/__vibesquad/providers/quota-alerts", (r) => r.fulfill({ json: { quotaAlerts: [], tripwireAlerts: [] } }));
  await page.route("**/__vibesquad/council/seats*", (r) => r.fulfill({
    json: {
      ok: true,
      preamble: "You are a guest reviewer.",
      limits: { maxPacketChars: 16000, maxOutputChars: 2500, maxQuestionChars: 2000 },
      seats: [{ provider: "claude", model: "claude-sonnet-5-5", family: "claude", label: "Claude Sonnet 5.5", available: true, toolsAllowed: [] }],
    },
  }));
  await page.route("**/__vibesquad/council/asks*", (r) => r.fulfill({ json: { ok: true, asks: [] } }));
  await page.route("**/__vibesquad/runner/agents/rn-riff-l1/timeline*", async (r) => {
    markRequested();
    await timelineGate;
    await r.fulfill({ json: { entries: [{ seqStart: 1, timestamp: new Date().toISOString(), item: { type: "user_message", text: "Late prefill message from owner" } }], hasOlder: false } });
  });
  try {
    await page.goto(`${baseUrl}/?team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.getByTestId("phone-more").tap();
    const askBtn = page.getByTestId("phone-ask-second-model-btn");
    await askBtn.scrollIntoViewIfNeeded();
    await askBtn.tap();
    const modal = page.getByTestId("council-ask-modal");
    await modal.waitFor();
    await timelineRequested;
    const q = modal.getByTestId("council-question");
    await q.waitFor();
    // Owner types and then deliberately clears the question while RiffBot messages are still loading.
    await q.fill("draft");
    await q.fill("");
    assert.equal(await q.inputValue(), "");
    // Messages finish loading now; the cleared question must stay empty.
    releaseTimeline();
    await modal.getByTestId("council-msg-check").first().waitFor();
    assert.equal(await q.inputValue(), "", "late prefill must not overwrite a cleared question field");
  } finally {
    releaseTimeline?.();
    await context.close();
  }
});
