// usa-84: Routing tab. Pure helpers from the real module; grid / failover log / review matrix / empty states / usa-83 R2 leftovers
// (n1 focus return, m3 stale age, n4 why line, n3 sparkline caption) driven in the real app (Playwright, ?demo, usage API mocked from
// test/fixtures/usage-providers.json). The e2e block skips when no Chromium is available.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, withStepTimeout, closeBrowser, closeServer, LOCK_WAIT_MS, VITE_BUILD_MS, DEFAULT_LAUNCH_TIMEOUT_MS, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";
import {
  roleProviderGrid, gridCellDetail, failoverLogRows, failoverMoveText, failoverHeaderText, failoverSeams, failoverSummaryText, familyLabel, stormsRecent, reviewMatrixModel, providerLimitText, providerWhyText, spendSparkline,
} from "../src/usageHelpers.ts";

const BASE = JSON.parse(readFileSync(new URL("./fixtures/usage-providers.json", import.meta.url), "utf8"));
const SHOTS = process.env.USA84_SHOTS || "";
const NOW = Date.parse("2026-11-25T22:09:03Z");

// ---- pure helpers ----
test("usa-84: grid columns come from the data (custom provider included), busiest first; empty -> null", () => {
  const g = roleProviderGrid(BASE.routing.roleProvider7d);
  assert.ok(g.providers.includes("qwen-local"), "custom provider has a column");
  assert.equal(g.providers[0], "claude");
  assert.equal(g.rows[0].role, "implement");
  assert.equal(g.rows.find((r) => r.role === "implement").cells.claude.runs, 20);
  assert.equal(g.totalRuns, BASE.routing.roleProvider7d.reduce((s, r) => s + r.runs, 0));
  assert.equal(roleProviderGrid([]), null);
  assert.equal(roleProviderGrid([{ role: "x", provider: "y", runs: 0, costUsd: 0, turns: 0 }]), null, "zero-run rows are not a grid");
  assert.equal(roleProviderGrid(undefined), null);
  assert.equal(gridCellDetail({ costUsd: 0, turns: 1 }), "$0 · 1 turn");
  assert.equal(gridCellDetail({ costUsd: 2.5, turns: 18 }), "$2.50 · 18 turns");
});

test("usa-84: failover log is newest first, collapsed after 20, and says what happened", () => {
  const fo = BASE.routing.failovers;
  const c = failoverLogRows([...fo].reverse(), false);
  assert.equal(c.rows.length, 20);
  assert.equal(c.hidden, fo.length - 20);
  assert.ok(Date.parse(c.rows[0].at) >= Date.parse(c.rows[19].at), "newest first regardless of input order");
  const all = failoverLogRows(fo, true);
  assert.equal(all.rows.length, fo.length);
  assert.equal(all.hidden, 0);
  assert.deepEqual(failoverLogRows(undefined, false), { rows: [], hidden: 0 });
  assert.equal(failoverMoveText({ from: "claude", to: "antigravity-cli", why: "failover" }), "claude → antigravity-cli");
  assert.equal(failoverMoveText({ from: null, to: "codex", why: "soft" }), "unknown → codex");
  assert.equal(failoverMoveText({ from: "claude", to: "claude", why: "all-capped" }), "ran on claude (capped)");
});

test("usa-84: review matrix flags same-family cells and counts self-review share", () => {
  const m = reviewMatrixModel({ claude: { gemini: 12, claude: 3 }, gemini: { claude: 4 }, zed: { zed: 0 } });
  assert.deepEqual(m.writers, ["claude", "gemini"], "all-zero writer dropped");
  assert.equal(m.cell("claude", "claude"), 3);
  assert.equal(m.cell("gemini", "gemini"), 0);
  assert.equal(m.total, 19);
  assert.equal(m.self, 3);
  assert.ok(Math.abs(m.selfPct - 3 / 19) < 1e-9);
  assert.equal(reviewMatrixModel({}), null);
  assert.equal(reviewMatrixModel(undefined), null);
});

test("usa-84 r1: matrix labels map families, rows and columns share one order (diagonal)", () => {
  assert.deepEqual(["gemini", "dsp", "codex", "claude", "unknown"].map((k) => familyLabel(k)), ["Gemini", "DeepSeek", "GPT", "Claude", "Unknown"]);
  assert.equal(familyLabel("qwen-local", [{ id: "qwen-local", label: "Qwen Local" }]), "Qwen Local");
  assert.equal(familyLabel("opencode-qwen"), "Qwen");
  assert.equal(familyLabel("opencode-go"), "OpenCode Go");
  assert.equal(familyLabel("qwen-local"), "qwen-local");
  const m = reviewMatrixModel({ claude: { gemini: 12, claude: 3 }, gemini: { claude: 4 }, dsp: { gemini: 1 } });
  assert.deepEqual(m.writers.filter((f) => m.reviewers.includes(f)), m.reviewers.filter((f) => m.writers.includes(f)), "shared order");
  assert.deepEqual(m.reviewers, ["claude", "gemini"]);
  assert.deepEqual(m.writers, ["claude", "gemini", "dsp"]);
});

test("usa-86 r1 M1: unknown x unknown is not self-review; unknown reviewer count is reported", () => {
  const m = reviewMatrixModel({ claude: { claude: 100, unknown: 46, gemini: 40 }, unknown: { unknown: 17, claude: 7, gemini: 3 }, gemini: { claude: 19, unknown: 1, gemini: 3 } });
  assert.equal(m.total, 236);
  assert.equal(m.self, 103, "claude x claude + gemini x gemini only");
  assert.equal(m.unknownReviewer, 64);
  assert.equal(reviewMatrixModel({ unknown: { unknown: 5 } }).self, 0);
  assert.equal(reviewMatrixModel({ claude: { claude: 1 } }).unknownReviewer, 0);
});

test("usa-84 r1 M1: failover header never presents the list length as the total; summary groups by move", () => {
  const totals = BASE.routing.failoverTotals;
  assert.equal(failoverHeaderText(26, totals), "Showing 26 of 140 (7d) · 8 all capped");
  assert.equal(failoverHeaderText(26, totals, 20), "Showing 20 of 140 (7d) · 26 in this list · 8 all capped", "collapsed: says what is visible");
  assert.equal(failoverHeaderText(26, totals, 26), "Showing 26 of 140 (7d) · 8 all capped", "expanded: unchanged");
  assert.equal(failoverHeaderText(3, { total7d: 3, byWhy: { failover: 3 }, byMove: [] }), "Showing 3 of 3 (7d)");
  assert.equal(failoverHeaderText(5, undefined), "Showing 5 of 5 (7d)", "older server: falls back to the list length, labelled the same way");
  assert.equal(failoverSummaryText(totals, (x) => x), "claude → antigravity-cli 120 · claude → antigravity-cli 12 (soft) · ran on claude (capped) 8");
});

test("usa-84 r1 M2: storms newest first; only the last 7d count as recent", () => {
  const mk = (lastAt) => ({ lane: "l", role: "r", count: 3, windowMs: 1, firstAt: lastAt, lastAt, zeroTurnExits: 0 });
  const now = Date.parse("2026-12-12T12:00:00Z");
  const v = stormsRecent([mk("2026-11-06T00:00:00Z"), mk("2026-12-11T00:00:00Z"), mk("2026-11-23T00:00:00Z")], now);
  assert.deepEqual(v.sorted.map((s) => s.lastAt.slice(0, 10)), ["2026-12-11", "2026-11-23", "2026-11-06"]);
  assert.equal(v.recent, 1);
  assert.equal(v.older, 2);
  assert.deepEqual(stormsRecent([mk("2026-11-06T00:00:00Z")], now), { sorted: [mk("2026-11-06T00:00:00Z")], recent: 0, older: 1 });
});

test("usa-84 n4/m3: why line skipped when it restates the limit; stale reading carries its age", () => {
  const cap = { status: "capped", statusDetail: "weekly window at 100%", limits: [{ provider: "x", window: "weekly", usedPct: 100, checkedAt: "2026-11-25T05:00:00Z" }] };
  assert.equal(providerWhyText(cap), "");
  assert.equal(providerWhyText({ ...cap, statusDetail: "cli cap" }), "cli cap");
  assert.equal(providerWhyText({ ...cap, status: "ok", statusDetail: "x" }), "");
  assert.equal(providerWhyText({ status: "capped", statusDetail: "weekly window at 100%", limits: [] }), "weekly window at 100%", "no limit shown, so the why still helps");
  assert.equal(providerLimitText(cap), "0% left · weekly", "no clock, no age");
  assert.match(providerLimitText(cap, NOW), /^0% left · weekly · sampled 1[67]h/);
  assert.equal(providerLimitText({ limits: [{ provider: "x", window: "5h", usedPct: 5, checkedAt: "2026-11-25T22:00:00Z" }] }, NOW), "95% left · 5h", "fresh reading has no age");
});

test("usa-84 n3/n5: sparkline caption shows total + peak without hover; fixture days sum to the 7d spend", () => {
  const sp = spendSparkline([{ day: "2026-12-10", costUsd: 1 }, { day: "2026-12-11", costUsd: 3 }, { day: "2026-12-12", costUsd: 0 }]);
  assert.equal(sp.caption, "total $4.00 · peak $3.00 (12-11)");
  assert.equal(spendSparkline([{ day: "2026-12-12", costUsd: 0 }]).caption, "no spend in 7d");
  for (const p of BASE.providers) {
    if (!p.spendByDay) continue;
    const sum = p.spendByDay.reduce((s, d) => s + d.costUsd, 0);
    assert.ok(Math.abs(sum - p.spend7dUsd) < 0.011, `${p.id}: ${sum} vs ${p.spend7dUsd}`);
  }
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

async function newPage({ phone = false, mutate, scheme = "dark" } = {}) {
  const data = structuredClone(BASE);
  mutate?.(data);
  const body = JSON.stringify(data);
  const context = await newCtx({ viewport: phone ? { width: 390, height: 844 } : { width: 1920, height: 1080 }, isMobile: phone, hasTouch: phone, colorScheme: scheme });
  await context.route("**/__vibesquad/**", (r) => {
    const u = r.request().url();
    if (u.includes("/providers/usage") && !u.includes("review") && !u.includes("export")) return r.fulfill({ contentType: "application/json", body });
    return r.fulfill({ contentType: "application/json", body: "{}" });
  });
  await context.addInitScript(`try{ localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked","1"); }catch{}`);
  const page = await newPg(context);
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  return { context, page, errs };
}
async function openDesktopUsage(page, url = `${baseUrl}/?demo=&team=vibesquad`) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".boring-station-bar", { timeout: 20000 });
  await page.getByRole("button", { name: "Usage & workflows" }).first().click();
  await page.waitForSelector('[data-testid="usage-tabs"]', { timeout: 10000 });
}
const rowStatus = (page, tid = "usage-provider-box") => page.locator(`[data-testid="${tid}"]`).evaluateAll((els) => Object.fromEntries(els.map((e) => [e.getAttribute("data-provider"), e.getAttribute("data-status")])));
const routingTab = async (page) => { await page.locator('[data-testid="usage-tab-routing"]').click(); await page.waitForSelector('[data-testid="usage-routing-grid"]'); };

test("usa-84 e2e: Routing tab grid, failover log (collapsed after 20), matrix with self-review cells", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage();
  try {
    await openDesktopUsage(page);
    await routingTab(page);
    // grid: data-driven columns incl. the custom provider, runs primary, cost + turns secondary
    const heads = await page.locator('[data-testid="usage-routing-grid-table"] thead th[data-provider]').evaluateAll((e) => e.map((x) => x.getAttribute("data-provider")));
    assert.ok(heads.includes("qwen-local") && heads.includes("claude") && heads.includes("codex"), `columns ${heads}`);
    const cell = page.locator('[data-testid="usage-routing-grid-row"][data-role="implement"] td[data-provider="claude"]');
    assert.equal(await cell.getAttribute("data-runs"), "20");
    assert.match(await cell.innerText(), /20\s+\$1\.00 · 5 turns/);
    assert.match(await page.locator('[data-testid="usage-routing-grid-row"][data-role="review"] td[data-provider="qwen-local"]').innerText(), /–/, "no runs reads as a dash, not 0");
    // log
    assert.equal(await page.locator('[data-testid="usage-routing-failover-row"]').count(), 20, "collapsed after 20");
    const first = await page.locator('[data-testid="usage-routing-failover-row"]').first().innerText();
    assert.match(first, /implement|review/);
    assert.match(first, /Claude → (Antigravity|Gemini)|ran on Claude/);
    const times = await page.locator('[data-testid="usage-routing-failover-row"] time').evaluateAll((e) => e.map((x) => Date.parse(x.getAttribute("datetime"))));
    assert.deepEqual([...times].sort((a, b) => b - a), times, "newest first");
    await page.locator('[data-testid="usage-routing-failover-more"]').click();
    assert.equal(await page.locator('[data-testid="usage-routing-failover-row"]').count(), BASE.routing.failovers.length);
    assert.ok(await page.locator('[data-testid="usage-routing-failover-row"][data-why="all-capped"]').count() >= 1, "expanded log renders the fixture's all-capped rows");
    await page.locator('[data-testid="usage-routing-failover-more"]').click();
    assert.equal(await page.locator('[data-testid="usage-routing-failover-row"]').count(), 20);
    // r1 M1: header says newest N of TOTAL (7d), summary line groups by move, all-capped row is kept
    assert.match(await page.locator('[data-testid="usage-routing-failover-head"]').innerText(), /Showing 20 of 140 \(7d\) · 26 in this list · 8 all capped/);
    assert.match(await page.locator('[data-testid="usage-routing-failover-summary"]').innerText(), /120/);
    // r1 m1/m2: family labels (not raw ids), shared order, window stated and 7d by default
    const heads2 = await page.locator('[data-testid="usage-routing-matrix-table"] thead th[data-family]').evaluateAll((e) => e.map((x) => x.textContent));
    assert.deepEqual(heads2, ["Claude", "Gemini"], "family labels, columns in the rows' order");
    const rowHeads = await page.locator('[data-testid="usage-routing-matrix-table"] tbody th[scope="row"]').evaluateAll((e) => e.map((x) => x.textContent));
    assert.deepEqual(rowHeads, ["Claude", "Gemini", "DeepSeek"]);
    assert.match(await page.locator('[data-testid="usage-routing-matrix-window"]').innerText(), /last 7 days/);
    // matrix
    const self = await page.locator('[data-testid="usage-routing-matrix-table"] td[data-self="true"]').evaluateAll((e) => e.map((x) => `${x.getAttribute("data-writer")}>${x.getAttribute("data-reviewer")}`));
    assert.deepEqual(self, ["claude>claude"], "only a same-family cell that has units is flagged");
    assert.match(await page.locator('[data-testid="usage-routing-matrix-table"] td[data-writer="claude"][data-reviewer="claude"]').innerText(), /1\s*self-review/);
    assert.match(await page.locator('[data-testid="usage-routing-matrix"] .usage-panel-head').innerText(), /9 reviewed units · 11% self-review/);
    await page.locator('[data-testid="usage-routing-matrix-window-toggle"]').click();
    assert.match(await page.locator('[data-testid="usage-routing-matrix-window"]').innerText(), /all time/);
    assert.match(await page.locator('[data-testid="usage-routing-matrix-table"] td[data-writer="claude"][data-reviewer="claude"]').innerText(), /3\s*self-review/);
    assert.match(await page.locator('[data-testid="usage-routing-matrix"] .usage-panel-head').innerText(), /15% self-review/);
    // r1 M2: storms newest first with a date on each row; badge counts last 7d only (fixture storms are ~2 weeks before the real clock)
    const stormWhen = await page.locator('[data-testid="usage-storm-when"]').evaluateAll((e) => e.map((x) => x.textContent));
    assert.ok(stormWhen.length === 0 || /\d{4}-\d{2}-\d{2}/.test(stormWhen[0]), `storm rows carry a date: ${stormWhen}`);
    assert.equal(await page.locator('[data-testid="usage-storms-badge"]').count(), 0, "no amber alarm when nothing is recent");
    assert.match(await page.locator('[data-testid="usage-storms-none"]').innerText(), /none in 7d \(\d+ older/);
    // storms + ready time sit here too, exactly once, and not on other tabs
    assert.equal(await page.locator('[data-testid="usage-storms"]').count(), 1);
    assert.equal(await page.locator('[data-testid="usage-ready-time"]').count(), 1);
    await page.locator('[data-testid="usage-tab-overview"]').click();
    assert.equal(await page.locator('[data-testid="usage-storms"], [data-testid="usage-ready-time"], [data-testid="usage-routing-grid"]').count(), 0);
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-84 e2e: every Routing section has an empty state that says why", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ mutate: (d) => { d.routing = { ...d.routing, roleProvider7d: [], failovers: [], reviewMatrix: {}, reviewMatrix7d: {} }; } });
  try {
    await openDesktopUsage(page);
    await routingTab(page);
    assert.match(await page.locator('[data-testid="usage-routing-grid-empty"]').innerText(), /No agent runs started in the last 7 days/);
    assert.match(await page.locator('[data-testid="usage-routing-failovers-empty"]').innerText(), /first-choice provider/);
    assert.match(await page.locator('[data-testid="usage-routing-matrix-empty"]').innerText(), /Nothing reviewed and finished/);
    assert.equal(await page.locator('[data-testid="usage-routing-grid-table"], [data-testid="usage-routing-failover-row"], [data-testid="usage-routing-matrix-table"]').count(), 0, "no empty grid");
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
  // older server: routing keys missing entirely reads differently from "nothing happened"
  const old = await newPage({ mutate: (d) => { d.routing = { routeChangedAt: d.routing.routeChangedAt }; } });
  try {
    await openDesktopUsage(old.page);
    await routingTab(old.page);
    assert.match(await old.page.locator('[data-testid="usage-routing-grid-empty"]').innerText(), /did not send routing data/);
    assert.match(await old.page.locator('[data-testid="usage-routing-failovers-empty"]').innerText(), /did not send the list of switches/);
    assert.match(await old.page.locator('[data-testid="usage-routing-matrix-empty"]').innerText(), /did not send who reviewed what/);
  } finally { await closeCtx(old.context); }
});

test("usa-84 e2e (phone 390): Routing tab fits, tables scroll inside their box, nothing overflows the page", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage({ phone: true });
  try {
    await page.goto(`${baseUrl}/?demo=&usage=1&usageTab=routing`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="usage-routing-grid"]', { timeout: 15000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "page does not scroll sideways");
    const w = await page.locator('[data-testid="usage-routing-grid"] .usage-table-wrap').evaluate((e) => ({ sw: e.scrollWidth, cw: e.clientWidth, ox: getComputedStyle(e).overflowX }));
    assert.equal(w.ox, "auto");
    // log rows stack: no row is wider than the screen
    const widest = await page.locator('[data-testid="usage-routing-failover-row"]').evaluateAll((e) => Math.max(...e.map((x) => x.scrollWidth - x.clientWidth)));
    assert.ok(widest <= 1, `failover rows do not overflow (${widest})`);
    // usa-86 r3 M1: grid role labels stay on one line (no mid-word break)
    // Measure the label's own text lines, not the th box: the row grows with its tallest cell (cost/turns sub-line wraps), so th height is not a line count.
    const lh = await page.locator('[data-testid="usage-routing-grid-table"] tbody th[scope="row"]').evaluateAll((e) => e.map((x) => {
      const r = document.createRange(); r.selectNodeContents(x);
      const tops = new Set([...r.getClientRects()].map((q) => Math.round(q.top)));
      return { t: x.textContent, lines: tops.size };
    }));
    assert.ok(lh.length > 0);
    for (const l of lh) assert.equal(l.lines, 1, `grid label "${l.t}" stays on one line (${l.lines} lines)`);
  } finally { await closeCtx(context); }
});

test("usa-84 e2e: usa-83 R2 leftovers: n1 focus return, m3 stale age, n4 why line, n3 caption", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage();
  try {
    await openDesktopUsage(page);
    // m3: antigravity's reading is old in the fixture -> strip + table say so
    const ag = page.locator('[data-testid="usage-provider-box"][data-provider="antigravity-cli"]');
    assert.match(await ag.locator(".usage-pbar-reset").first().innerText(), /stale/);
    // n4: "weekly window at 100%" restating "100% · weekly" is not shown twice
    const caps = BASE.providers.find((p) => p.id === "antigravity-cli");
    const strip = await ag.innerText();
    if (/^(weekly|5h) window at/.test(caps.statusDetail ?? "")) assert.doesNotMatch(strip, /window at/);
    // n1: Escape / Close returns focus to the table row's name button
    await page.locator('[data-testid="usage-tab-providers"]').click();
    await page.locator('[data-testid="usage-provider-row"][data-provider="claude"] .usage-prov-pick').click();
    await page.waitForSelector('[data-testid="usage-provider-detail"]');
    // n3: caption visible without hover
    assert.match(await page.locator('[data-testid="usage-provider-spark-caption"]').innerText(), /total \$80\.00 · peak \$/);
    await page.locator(".usage-prov-close").click();
    await page.waitForFunction(() => document.activeElement?.classList.contains("usage-prov-pick"));
    assert.equal(await page.evaluate(() => document.activeElement.closest("[data-provider]").getAttribute("data-provider")), "claude");
    await page.locator('[data-testid="usage-provider-row"][data-provider="codex"] .usage-prov-pick').click();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.classList.contains("usage-prov-pick"));
    assert.equal(await page.evaluate(() => document.activeElement.closest("[data-provider]").getAttribute("data-provider")), "codex");
  } finally { await closeCtx(context); }
});

test("usa-84 shots: Routing tab, 1080p + 390px, dark + light (USA84_SHOTS=<existing dir>)", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  if (!SHOTS) return t.skip("set USA84_SHOTS to an existing directory to write screenshots");
  for (const scheme of ["dark", "light"]) {
    for (const phone of [false, true]) {
      for (const variant of ["full", "empty"]) {
        const { context, page } = await newPage({ phone, scheme, mutate: variant === "empty" ? (d) => { d.routing = { ...d.routing, roleProvider7d: [], failovers: [], reviewMatrix: {} }; } : undefined });
        try {
          const tag = `${phone ? "phone390" : "desk1080"}-${scheme}-${variant}`;
          if (phone) await page.goto(`${baseUrl}/?demo=&usage=1&usageTab=routing`, { waitUntil: "domcontentloaded" });
          else { await openDesktopUsage(page); await page.locator('[data-testid="usage-tab-routing"]').click(); }
          await page.waitForSelector('[data-testid="usage-routing-grid"]', { timeout: 15000 });
          await page.waitForTimeout(400);
          await page.screenshot({ path: path.join(SHOTS, `${tag}-routing.png`) });
          await page.screenshot({ path: path.join(SHOTS, `${tag}-routing-full.png`), fullPage: !phone });
          if (variant === "full") {
            const mx = page.locator('[data-testid="usage-routing-matrix"]');
            await mx.scrollIntoViewIfNeeded();
            await mx.screenshot({ path: path.join(SHOTS, `${tag}-matrix.png`) });
            const m = await page.evaluate(() => { const w = document.querySelector('[data-testid="usage-routing-matrix-table"]')?.closest(".usage-table-wrap"); return w ? { sw: w.scrollWidth, cw: w.clientWidth } : null; });
            if (phone) assert.ok(m && m.sw <= m.cw, `usa-86 r1 m2: phone matrix fits (${JSON.stringify(m)})`);
          }
        } finally { await closeCtx(context); }
      }
    }
  }
});

test("usa-86 r3 m3: failoverSeams marks where a truncated kind runs out of rows in the merged log", () => {
  const rows = [
    { at: "2026-12-12T10:00:00Z", why: "failover" }, { at: "2026-12-12T09:00:00Z", why: "soft" },
    { at: "2026-12-12T08:00:00Z", why: "failover" }, { at: "2026-12-12T07:00:00Z", why: "soft" },
  ];
  const seams = failoverSeams(rows, { total7d: 9, byWhy: { failover: 7, soft: 2 }, byMove: [] });
  assert.deepEqual(seams, [{ index: 3, why: "failover", missing: 5 }], "failover stops at 08:00; first older row is index 3");
  assert.deepEqual(failoverSeams(rows, { total7d: 4, byWhy: { failover: 2, soft: 2 }, byMove: [] }), [], "nothing truncated, no seam");
  assert.deepEqual(failoverSeams(rows, undefined), []);
});

// ---- usa-86 r2: default-suite browser checks (no env gate) ----
const withUnknownReviewer = (d) => { d.routing.reviewMatrix7d.claude.unknown = 2; d.routing.reviewMatrix.claude.unknown = 3; };

test("usa-86 r2 m3/m2: unknown reviewer family shows the 'N reviewer unknown' header, an Unknown column and the legend text (7d and all time)", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage({ mutate: withUnknownReviewer });
  try {
    await openDesktopUsage(page);
    await routingTab(page);
    const head = () => page.locator('[data-testid="usage-routing-matrix"] .usage-panel-head').innerText();
    assert.match(await head(), /2 reviewer unknown/);
    assert.ok((await page.locator('[data-testid="usage-routing-matrix-table"] thead th[data-family="unknown"]').innerText()).includes("Unknown"));
    assert.match(await page.locator('[data-testid="usage-routing-matrix-legend"]').innerText(), /Unknown = no run found for that side/);
    assert.equal(await page.locator('[data-testid="usage-routing-matrix-table"] td[data-self="true"]').count(), 1, "unknown is never flagged self-review");
    await page.locator('[data-testid="usage-routing-matrix-window-toggle"]').click();
    assert.match(await head(), /3 reviewer unknown/);
  } finally { await closeCtx(context); }
});

test("usa-86 r2 m2: phone 390 matrix (7d and all time, with an Unknown column) fits without scrolling", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage({ phone: true, mutate: withUnknownReviewer });
  try {
    await page.goto(`${baseUrl}/?demo=&usage=1&usageTab=routing`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="usage-routing-matrix-table"]', { timeout: 15000 });
    const fit = () => page.evaluate(() => { const w = document.querySelector('[data-testid="usage-routing-matrix-table"]')?.closest(".usage-table-wrap"); return w ? { sw: w.scrollWidth, cw: w.clientWidth } : null; });
    for (const win of ["7d", "all"]) {
      if (win === "all") await page.locator('[data-testid="usage-routing-matrix-window-toggle"]').click();
      const m = await fit();
      assert.ok(m && m.sw <= m.cw, `${win} matrix fits at 390 (${JSON.stringify(m)})`);
    }
  } finally { await closeCtx(context); }
});

test("usa-86 r2 M1: phone sticky cells are painted the colour of the surface behind them (Boring + Fun, light + dark)", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const scheme of ["light", "dark"]) {
    const { context, page } = await newPage({ phone: true, scheme });
    try {
      for (const tab of ["routing", "providers"]) {
        await page.goto(`${baseUrl}/?demo=&usage=1&usageTab=${tab}`, { waitUntil: "domcontentloaded" });
        const sel = tab === "routing" ? '[data-testid="usage-routing-matrix-table"] tbody th[scope="row"]' : ".usage-prov-table tbody .usage-prov-name-cell";
        const extra = tab === "routing" ? ['[data-testid="usage-routing-grid-table"] tbody th[scope="row"]', '[data-testid="usage-routing-grid-table"] th.usage-routing-corner'] : [];
        await page.waitForSelector(sel, { timeout: 15000 });
        await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; animation: none !important; }" }); // read settled colours, not a mid-fade value
        for (const vibe of ["boring", "fun"]) {
          const r = await page.evaluate(([sel, vibe, extra]) => {
            const h = document.documentElement;
            if (vibe === "boring") h.setAttribute("data-vibe", "boring"); else h.removeAttribute("data-vibe");
            const th = document.querySelector(sel);
            let a = th.closest(".usage-table-wrap"); let behind = null;
            while (a) { const b = getComputedStyle(a).backgroundColor; if (b && b !== "rgba(0, 0, 0, 0)") { behind = b; break; } a = a.parentElement; }
            const wrap = th.closest(".usage-table-wrap");
            const paint = (el) => { const c = getComputedStyle(el), a = getComputedStyle(el, "::after"); return { sticky: c.backgroundColor, content: a.content, w: parseFloat(a.width), bg: a.backgroundImage, bl: a.borderLeftWidth }; };
            const others = extra.map((x) => { const e = document.querySelector(x); const w2 = e.closest(".usage-table-wrap"); let b2 = w2; let beh = null; while (b2) { const b = getComputedStyle(b2).backgroundColor; if (b && b !== "rgba(0, 0, 0, 0)") { beh = b; break; } b2 = b2.parentElement; } return { sel: x, behind: beh, ...paint(e) }; });
            return { sticky: getComputedStyle(th).backgroundColor, behind, fade: getComputedStyle(wrap).getPropertyValue("--usage-tbl-bg").trim(), after: getComputedStyle(th, "::after").content, edge: paint(th), others };
          }, [sel, vibe, extra]);
          assert.ok(r.behind, `${scheme} ${vibe} ${tab}: a surface exists behind the table`);
          assert.equal(r.sticky, r.behind, `${scheme} ${vibe} ${tab}: sticky cell matches its surface`);
          assert.notEqual(r.after, "none", `${scheme} ${vibe} ${tab}: the sticky edge pseudo-element is drawn`);
          for (const e of [r.edge, ...r.others]) {
            assert.ok(e.w >= 7 && e.bg !== "none" && parseFloat(e.bl) >= 1, `${scheme} ${vibe} ${tab}: sticky edge is painted (${JSON.stringify(e)})`);
          }
          for (const o of r.others) assert.equal(o.sticky, o.behind, `${scheme} ${vibe} ${tab}: ${o.sel} matches its surface`);
        }
      }
    } finally { await closeCtx(context); }
  }
});

test("usa-86 r3 shots: phone 390 Routing grid + both matrices, Boring/Fun x light/dark (USA84_SHOTS=<existing dir>)", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  if (!SHOTS) return t.skip("set USA84_SHOTS to an existing directory to write screenshots");
  for (const [vibe, scheme] of [["boring", "light"], ["fun", "dark"]]) {
    const { context, page } = await newPage({ phone: true, scheme, mutate: withUnknownReviewer });
    try {
      await page.goto(`${baseUrl}/?demo=&usage=1&usageTab=routing`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="usage-routing-matrix-table"]', { timeout: 15000 });
      await page.evaluate((v) => { if (v === "boring") document.documentElement.setAttribute("data-vibe", "boring"); else document.documentElement.removeAttribute("data-vibe"); }, vibe);
      await page.waitForTimeout(400);
      const g = page.locator('[data-testid="usage-routing-grid"]'); await g.scrollIntoViewIfNeeded();
      await g.screenshot({ path: path.join(SHOTS, `r3-${vibe}-${scheme}-grid.png`) });
      const mx = page.locator('[data-testid="usage-routing-matrix"]'); await mx.scrollIntoViewIfNeeded();
      await mx.screenshot({ path: path.join(SHOTS, `r3-${vibe}-${scheme}-matrix-7d.png`) });
      await page.locator('[data-testid="usage-routing-matrix-window-toggle"]').click();
      await mx.screenshot({ path: path.join(SHOTS, `r3-${vibe}-${scheme}-matrix-all.png`) });
    } finally { await closeCtx(context); }
  }
});
