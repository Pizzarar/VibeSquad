// usa-82 (r1): behavior tests for the usage dashboard tabs. Pure helpers are imported from the real module; history/URL behavior is driven
// in the real app (Playwright, ?demo, usage API mocked from test/fixtures/usage-tabs.json). The e2e block skips (like the other *-e2e
// tests) when no Playwright/Chromium is available.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, withStepTimeout, closeBrowser, closeServer, LOCK_WAIT_MS, VITE_BUILD_MS, DEFAULT_LAUNCH_TIMEOUT_MS, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";
import { USAGE_TABS, USAGE_TAB_PARAM, resolveUsageTab, usageTabUrl, nextUsageTab, rolesPanelSummary } from "../src/usageHelpers.ts";

const FIXTURE = readFileSync(new URL("./fixtures/usage-tabs.json", import.meta.url), "utf8");

// ---- pure helpers (real module, no regex extraction) ----
test("usa-82: ?usageTab= round-trips, keeps other params, and never touches ?tab=", () => {
  assert.equal(USAGE_TAB_PARAM, "usageTab");
  for (const t of USAGE_TABS) {
    const url = usageTabUrl({ pathname: "/", search: "?usage=1&provider=codex&tab=inbox", hash: "#x" }, t.key);
    const q = new URL(url, "http://x").search;
    const p = new URLSearchParams(q);
    assert.equal(p.get("usage"), "1");
    assert.equal(p.get("provider"), "codex");
    assert.equal(p.get("tab"), "inbox", "the App router's ?tab= is left alone");
    assert.ok(url.endsWith("#x"));
    assert.equal(resolveUsageTab(q, null), t.key);
  }
  assert.equal(usageTabUrl({ pathname: "/", search: "?usageTab=cost", hash: "" }, "overview"), "/");
  assert.equal(resolveUsageTab("?usageTab=bogus", "cost"), "cost", "bad URL value falls back to the stored tab");
  assert.equal(resolveUsageTab("?usageTab=lanes", "cost"), "lanes", "URL beats localStorage");
  assert.equal(resolveUsageTab("?tab=cost", null), "overview", "?tab= is not a usage key");
  assert.equal(resolveUsageTab("", null), "overview");
});

test("usa-82: arrow keys cycle, Home/End jump", () => {
  assert.equal(nextUsageTab("overview", "ArrowRight"), "providers");
  assert.equal(nextUsageTab("lanes", "ArrowRight"), "overview");
  assert.equal(nextUsageTab("overview", "ArrowLeft"), "lanes");
  assert.equal(nextUsageTab("cost", "Home"), "overview");
  assert.equal(nextUsageTab("cost", "End"), "lanes");
  assert.equal(nextUsageTab("cost", "x"), null);
  assert.deepEqual(USAGE_TABS.map((t) => t.key), ["overview", "providers", "routing", "quality", "cost", "lanes"]);
});

test("usa-82: Cost > Roles header names only the split (loops and storms live on Routing)", () => {
  assert.equal(rolesPanelSummary(0.35), "Roles · coord 35% / exec 65%");
  assert.equal(rolesPanelSummary(null), "Roles · coord — / exec —");
});

// ---- real-app e2e ----
let pw, exe, server, baseUrl, browser, unavailable;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
let launched, tearingDown = false;
// Bounded steps (I2b2 r2): every browser-test has a per-test timeout; context/page creation and close are step-bounded, defaults capped.
const T = { timeout: 120_000 };
const newCtx = async (opts) => { const c = await withStepTimeout("browser.newContext", () => browser.newContext(opts), 15_000); c.setDefaultTimeout(30_000); c.setDefaultNavigationTimeout(30_000); return c; };
const newPg = (c) => withStepTimeout("context.newPage", () => c.newPage(), 15_000);
const closeCtx = (c) => withStepTimeout("context.close", () => c.close(), 5_000).catch(() => {});
before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await withStepTimeout("ensureDist", () => ensureDist(), LOCK_WAIT_MS + VITE_BUILD_MS + 5_000);
  const dist = path.join(REPO_ROOT, "dist");
  server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const fp = path.join(dist, pathname === "/" ? "index.html" : pathname);
    if (!existsSync(fp) || statSync(fp).isDirectory()) { res.statusCode = 404; res.end("nf"); return; }
    res.setHeader("content-type", MIME[path.extname(fp).toLowerCase()] ?? "application/octet-stream");
    createReadStream(fp).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const launching = pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: DEFAULT_LAUNCH_TIMEOUT_MS });
  // Whenever the launch settles (even after its step timed out or after() ran) the browser is recorded and, once teardown began, force-closed.
  launching.then((b) => { launched = b; if (tearingDown) void closeBrowser(b, { force: true }); }, () => {});
  browser = await withStepTimeout("chromium.launch", launching, DEFAULT_LAUNCH_TIMEOUT_MS + 5_000);
});
after(async () => {
  tearingDown = true;
  await closeBrowser(browser ?? launched, { force: !browser });
  await closeServer(server);
});

async function newPage({ phone = false } = {}) {
  const context = await newCtx({ viewport: phone ? { width: 390, height: 844 } : { width: 1920, height: 1080 }, isMobile: phone, hasTouch: phone });
  await context.route("**/__vibesquad/**", (r) => {
    const u = r.request().url();
    if (u.includes("/providers/usage") && !u.includes("review") && !u.includes("export")) return r.fulfill({ contentType: "application/json", body: FIXTURE });
    return r.fulfill({ contentType: "application/json", body: "{}" });
  });
  await context.addInitScript(`try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`);
  const page = await newPg(context);
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  return { context, page, errs };
}
const selTab = (page) => page.locator('[data-testid="usage-tabs"] [role=tab][aria-selected=true]').evaluateAll((els) => els.map((e) => e.getAttribute("data-tab")));
const usageParam = (page) => page.evaluate(() => new URLSearchParams(location.search).get("usageTab"));
async function openDesktopUsage(page, url = `${baseUrl}/?demo=&team=vibesquad`) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".boring-station-bar", { timeout: 20000 });
  await page.getByRole("button", { name: "Usage & workflows" }).first().click();
  await page.waitForSelector('[data-testid="usage-tabs"]', { timeout: 10000 });
}

// Section testids per tab (plan docs/PLAN_USAGE_TABS_AND_PROVIDERS.md). A tab must render all of its ids and none of the others'.
const MAP = {
  overview: ["usage-review", "usage-limits"],
  providers: ["usage-providers-table-wrap"],
  routing: ["usage-ready-time", "usage-loops-collapse"],
  quality: ["usage-quality-panel", "usage-plans", "usage-plan-rows-panel"],
  cost: ["usage-efficiency-collapse", "usage-workflows-collapse", "usage-profile-collapse", "usage-roles-collapse"],
  lanes: ["usage-lane-collapse", "usage-lane-role-panel", "usage-autonomy-collapse"],
};

test("usa-82 e2e: every section renders under exactly one tab, with ARIA tablist semantics and a sticky bar", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage();
  try {
    await openDesktopUsage(page);
    assert.equal(await page.locator('[data-testid="usage-tabs"] [role=tab]').count(), 6);
    for (const tab of USAGE_TABS) {
      await page.locator(`[data-testid="usage-tab-${tab.key}"]`).click();
      assert.deepEqual(await selTab(page), [tab.key], "exactly one selected tab");
      assert.equal(await page.locator('[data-testid="usage-tabs"] [role=tab][tabindex="0"]').count(), 1, "roving tabindex");
      const panelId = await page.locator('[role=tabpanel]').getAttribute("id");
      assert.equal(panelId, `usage-tabpanel-${tab.key}`);
      assert.equal(await page.locator(`#usage-tab-${tab.key}`).getAttribute("aria-controls"), panelId);
      for (const [other, ids] of Object.entries(MAP)) {
        for (const id of ids) {
          const n = await page.locator(`[data-testid="${id}"]`).count();
          if (other === tab.key) assert.ok(n >= 1, `${id} missing on ${tab.key}`);
          else assert.equal(n, 0, `${id} (${other}) leaked onto ${tab.key}`);
        }
      }
    }
    // Panel ids are real DOM ids (r1: Panel used to drop its id prop).
    await page.locator('[data-testid="usage-tab-quality"]').click();
    assert.equal(await page.locator("section#quality").count(), 1);
    // Sticky: scroll the Lanes tab deep; the tab bar stays pinned inside the scroller.
    await page.locator('[data-testid="usage-tab-lanes"]').click();
    await page.evaluate(() => { const w = document.querySelector(".boring-dashboard-wrap"); w.scrollTop = w.scrollHeight; });
    await page.waitForTimeout(150);
    const tabsTop = await page.locator('[data-testid="usage-tabs"]').evaluate((e) => Math.round(e.getBoundingClientRect().top));
    const wrapTop = await page.locator(".boring-dashboard-wrap").evaluate((e) => Math.round(e.getBoundingClientRect().top));
    assert.ok(Math.abs(tabsTop - wrapTop) <= 2, `tab bar pinned at the top of the scroller (tabs ${tabsTop}, scroller ${wrapTop})`);
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-82 e2e: arrow keys move + select, Home/End jump, focus follows", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage();
  try {
    await openDesktopUsage(page);
    await page.locator('[data-testid="usage-tab-overview"]').focus();
    await page.keyboard.press("ArrowRight");
    assert.deepEqual(await selTab(page), ["providers"]);
    await page.waitForTimeout(80);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "usage-tab-providers");
    await page.keyboard.press("End");
    assert.deepEqual(await selTab(page), ["lanes"]);
    await page.keyboard.press("Home");
    assert.deepEqual(await selTab(page), ["overview"]);
  } finally { await closeCtx(context); }
});

test("usa-82 e2e (desktop): tab clicks never add history entries or dead Back presses; ?usageTab= survives App's URL sync and reload restores the tab", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage();
  try {
    await page.goto(`${baseUrl}/?demo=&team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".boring-station-bar", { timeout: 20000 });
    await page.waitForTimeout(900);
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "Main Game Project", exact: true }).click(); // a real entry to come back to
    await page.waitForTimeout(700);
    await page.getByRole("button", { name: "Usage & workflows" }).first().click();
    await page.waitForSelector('[data-testid="usage-tabs"]', { timeout: 10000 });
    const len0 = await page.evaluate(() => history.length);
    await page.locator('[data-testid="usage-tab-cost"]').click();
    await page.locator('[data-testid="usage-tab-routing"]').click();
    await page.locator('[data-testid="usage-tab-quality"]').click();
    await page.waitForTimeout(400); // let App's URL-sync effects run
    assert.equal(await usageParam(page), "quality", "App's URL sync did not strip ?usageTab=");
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get("tab")), null, "never uses the router's ?tab=");
    assert.equal(await page.evaluate(() => history.length), len0, "desktop tab clicks replace in place (desktop Usage is not a routed screen)");
    // Back leaves Usage in ONE step (no dead presses) and lands on the project page.
    await page.goBack();
    await page.waitForTimeout(700);
    assert.equal(await page.locator('[data-testid="usage-tabs"]').count(), 0, "one Back leaves Usage");
    assert.equal(await page.locator('[data-testid="boring-project-view"]').count(), 1);
    assert.equal(await usageParam(page), null, "no stray ?usageTab= on the project page");
    // Re-entering Usage restores the last tab (localStorage), and a reload keeps ?usageTab= in the URL until the user leaves.
    await page.getByRole("button", { name: "Usage & workflows" }).first().click();
    await page.waitForSelector('[data-testid="usage-tabs"]');
    assert.deepEqual(await selTab(page), ["quality"]);
    assert.equal(await usageParam(page), "quality", "restored tab is written into the entry");
  } finally { await closeCtx(context); }
});

test("usa-82 e2e (desktop): a cold link with ?usageTab= opens that tab once Usage is shown", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage();
  try {
    await openDesktopUsage(page, `${baseUrl}/?demo=&team=vibesquad&usageTab=cost`);
    assert.deepEqual(await selTab(page), ["cost"]);
  } finally { await closeCtx(context); }
});

test("usa-82 e2e (phone): tabs push entries Back steps through, then out; closing from a deep tab leaves nothing behind", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage({ phone: true });
  try {
    await page.goto(`${baseUrl}/?demo=`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="phone-more"]', { timeout: 20000 });
    const home = await page.evaluate(() => ({ url: location.search, len: history.length }));
    const openUsage = async () => {
      await page.locator('[data-testid="phone-more"]').tap();
      await page.locator('[data-testid="phone-usage-btn"]').tap();
      await page.waitForSelector('[data-testid="usage-tabs"]', { timeout: 10000 });
    };
    await openUsage();
    await page.locator('[data-testid="usage-tab-cost"]').tap();
    await page.locator('[data-testid="usage-tab-lanes"]').tap();
    assert.equal(await usageParam(page), "lanes");
    assert.equal(await page.evaluate(() => history.length), home.len + 3, "open + 2 tab switches = 3 entries");
    await page.goBack();
    await page.waitForTimeout(300);
    assert.deepEqual(await selTab(page), ["cost"], "Back steps to the previous tab");
    await page.goBack();
    await page.waitForTimeout(300);
    assert.deepEqual(await selTab(page), ["overview"], "Back steps to Overview");
    await page.goBack();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('[data-testid="usage-tabs"]').count(), 0, "the next Back leaves Usage");
    assert.equal(await page.evaluate(() => location.search), home.url);
    // Close button from a deep tab: one tap returns to where we were, and Back from there does not reopen Usage.
    await openUsage();
    await page.locator('[data-testid="usage-tab-routing"]').tap();
    await page.locator('[data-testid="usage-tab-quality"]').tap();
    await page.locator('[data-testid="phone-usage-back"]').tap();
    await page.waitForTimeout(500);
    assert.equal(await page.locator('[data-testid="usage-tabs"]').count(), 0, "close leaves Usage");
    assert.equal(await page.evaluate(() => location.search), home.url, "URL is the pre-Usage URL (no ?usage= / ?usageTab=)");
    assert.equal(await page.evaluate(() => history.state?.usage ?? null), null, "current entry is the pre-Usage one");
    await page.goBack();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('[data-testid="usage-tabs"]').count(), 0, "Back after closing does not reopen Usage");
  } finally { await closeCtx(context); }
});

for (const phone of [false, true]) {
  test(`usa-91 e2e (${phone ? "phone" : "desktop"}): Overview DOM order is provider boxes, then the angel bezel, then the usage review`, T, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const { context, page } = await newPage({ phone });
    try {
      if (phone) await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
      else await openDesktopUsage(page);
      await page.waitForSelector('[data-testid="usage-limits"]', { timeout: 15000 });
      const r = await page.evaluate(() => {
        const q = (s) => document.querySelector(s);
        const before = (a, b) => !!(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
        const L = q('[data-testid="usage-limits"]'), A = q(".angel-bezel, [data-testid='angel-bezel']"), R = q('[data-testid="usage-review"]');
        return { L: !!L, R: !!R, A: !!A, limitsFirst: before(L, R) && (!A || before(L, A)), bezelBeforeReview: !A || before(A, R) };
      });
      assert.ok(r.L && r.R, "limits and review render on Overview");
      assert.ok(r.limitsFirst, "usage-limits precedes the angel bezel and usage-review");
      assert.ok(r.bezelBeforeReview, "angel bezel precedes usage-review");
    } finally { await closeCtx(context); }
  });
}

test("usa-82 e2e (phone): limit cards come before the Perfection bar; tab bar is sticky and scrolls sideways", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage({ phone: true });
  try {
    await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="usage-tabs"]', { timeout: 15000 });
    const tops = await page.evaluate(() => {
      const y = (sel) => document.querySelector(sel)?.getBoundingClientRect().top ?? null;
      return { tabs: y('[data-testid="usage-tabs"]'), limits: y('[data-testid="usage-limits"]'), bezel: y(".angel-bezel, [data-testid='angel-bezel']") };
    });
    assert.ok(tops.limits !== null && tops.limits > tops.tabs, "limits sit under the tab bar");
    if (tops.bezel !== null) assert.ok(tops.limits < tops.bezel, "limits before the Perfection bar");
    const bar = await page.locator('[data-testid="usage-tabs"]').evaluate((e) => ({ sw: e.scrollWidth, cw: e.clientWidth, ox: getComputedStyle(e).overflowX, pos: getComputedStyle(e).position }));
    assert.ok(bar.sw > bar.cw, "bar overflows sideways on a phone");
    assert.equal(bar.ox, "auto");
    assert.equal(bar.pos, "sticky");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "page itself never scrolls sideways");
  } finally { await closeCtx(context); }
});

// usa-82 r2 (UX M1): the sticky bar makes "scroll, then switch tab" the normal path; the new tab must open at its top under the bar.
for (const phone of [false, true]) {
  test(`usa-82 e2e (${phone ? "phone" : "desktop"}): switching tabs from a scrolled position opens the new tab at its top under the bar`, T, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const { context, page } = await newPage({ phone });
    try {
      if (phone) await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
      else await openDesktopUsage(page);
      await page.waitForSelector('[data-testid="usage-tabs"]', { timeout: 15000 });
      await page.locator('[data-testid="usage-tab-lanes"]').click();
      const sc = () => page.evaluate(() => { let e = document.querySelector('[data-testid="usage-tabs"]').parentElement; while (e && !/(auto|scroll)/.test(getComputedStyle(e).overflowY)) e = e.parentElement; e.dataset.usaSc = "1"; return e.scrollHeight - e.clientHeight; });
      const room = await sc(); // the fixture is short on desktop: scroll to the very bottom
      assert.ok(room > 150, `Lanes is scrollable (${room})`);
      await page.evaluate(() => { const e = document.querySelector("[data-usa-sc]"); e.scrollTop = 1e6; });
      assert.ok(await page.evaluate(() => document.querySelector("[data-usa-sc]").scrollTop) >= 150, "scrolled down");
      await page.locator('[data-testid="usage-tab-cost"]').click();
      await page.waitForTimeout(200);
      const m = await page.evaluate(() => {
        const bar = document.querySelector('[data-testid="usage-tabs"]').getBoundingClientRect();
        const panel = document.querySelector(".usage-tabpanel").getBoundingClientRect();
        return { barBottom: bar.bottom, panelTop: panel.top, scrollTop: document.querySelector("[data-usa-sc]").scrollTop };
      });
      assert.ok(m.panelTop >= m.barBottom - 1, `panel top ${m.panelTop} sits at or below the bar bottom ${m.barBottom}`);
      assert.ok(m.panelTop - m.barBottom < 40, `panel starts right under the bar, not far below (${m.panelTop - m.barBottom})`);
    } finally { await closeCtx(context); }
  });
}
