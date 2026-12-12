// usa-83: provider overview UI. Pure helpers from the real module; strip / table / detail / URL state driven in the real app
// (Playwright, ?demo, usage API mocked from test/fixtures/usage-providers.json). The e2e block skips when no Chromium is available.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";
import {
  providerRoles7dText, spendSparkline, sortProviderLimits, nearestLimit, providerLimitText, providerLabel, sortProviders, providerModels, providerRolesText,
  USAGE_PROVIDER_PARAM, resolveUsageProvider, usageProviderUrl,
} from "../src/usageHelpers.ts";

const BASE = JSON.parse(readFileSync(new URL("./fixtures/usage-providers.json", import.meta.url), "utf8"));
const SHOTS = process.env.USA83_SHOTS || "";

// ---- pure helpers ----
test("usa-83: limits sort nearest-to-cap first with pool rows after, with no provider named", () => {
  const out = sortProviderLimits([
    { provider: "claude", window: "weekly", usedPct: 41 },
    { provider: "a/pool", window: "weekly", usedPct: 99, pool: "pool" },
    { provider: "zed", window: "5h", usedPct: 88 },
    { provider: "agy", window: "5h", usedPct: 100 },
  ]);
  assert.deepEqual(out.map((l) => l.provider), ["agy", "zed", "claude", "a/pool"]);
});

test("usa-83: no limit rows reads 'no limit data yet', never 0%; pool rows never count as the provider's own", () => {
  assert.equal(providerLimitText({ limits: [] }), "no limit data yet");
  assert.equal(nearestLimit({ limits: [{ provider: "a/p", pool: "p", window: "weekly", usedPct: 90 }] }), null);
  assert.equal(providerLimitText({ limits: [{ provider: "a/p", pool: "p", window: "weekly", usedPct: 90 }, { provider: "a", window: "5h", usedPct: 7.4 }] }), "7% · 5h");
});

test("usa-83: labels come from the registry rows; the built-in map is only a fallback", () => {
  const rows = [{ id: "qwen-local", label: "Qwen Local" }, { id: "claude", label: "Claude (registry)" }];
  assert.equal(providerLabel("qwen-local", rows), "Qwen Local");
  assert.equal(providerLabel("claude", rows), "Claude (registry)");
  assert.equal(providerLabel("codex", rows), "Codex", "fallback map");
  assert.equal(providerLabel("unknown-x", rows), "unknown-x");
});

test("usa-83: capped rows sort first, server order kept inside a status; models + roles text", () => {
  const s = sortProviders(BASE.providers).map((r) => r.id);
  assert.equal(s[0], "antigravity-cli");
  assert.deepEqual(s.slice(1, 4), ["claude", "codex", "qwen-local"]);
  assert.deepEqual(providerModels([{ provider: "qwen-local", model: "m1", runs: 2 }, { provider: "qwen-local", model: "m2", runs: 5 }, { provider: "x", model: "m3", runs: 9 }], { id: "qwen-local" }), [{ model: "m2", runs: 5 }, { model: "m1", runs: 2 }]);
  assert.equal(providerRolesText({ review: 1, implement: 2 }), "2 implement · 1 review");
  assert.equal(providerRolesText({}), "none live");
});

test("usa-83 r1: roles (7d) text per provider, sparkline geometry, providerModels family guard", () => {
  const rp = [{ role: "review", provider: "x", runs: 80 }, { role: "implement", provider: "x", runs: 120 }, { role: "implement", provider: "y", runs: 5 }];
  assert.equal(providerRoles7dText(rp, "x"), "implement 120 · review 80");
  assert.equal(providerRoles7dText(rp, "z"), "none in 7d");
  const sp = spendSparkline([{ day: "2026-12-11", costUsd: 0 }, { day: "2026-12-12", costUsd: 4 }]);
  assert.deepEqual(sp.bars.map((b) => b.pct), [0, 100]);
  assert.match(sp.label, /total \$4/);
  assert.equal(spendSparkline([]), null);
  const profs = [{ provider: "claude", model: "opus", runs: 3 }, { provider: "q", model: "m", runs: 1 }];
  assert.deepEqual(providerModels(profs, { id: "custom-c", family: "claude" }, ["claude", "custom-c"]), [], "family that is itself a provider id is not borrowed");
  assert.deepEqual(providerModels(profs, { id: "custom-c", family: "q" }, ["claude", "custom-c"]), [{ model: "m", runs: 1 }]);
});

test("usa-83: ?usageProvider= is its own key, keeps other params, and round-trips", () => {
  assert.equal(USAGE_PROVIDER_PARAM, "usageProvider");
  const u = usageProviderUrl({ pathname: "/", search: "?usage=1&provider=x&usageTab=providers", hash: "#h" }, "codex");
  const p = new URLSearchParams(new URL(u, "http://x").search);
  assert.equal(p.get("usageProvider"), "codex");
  assert.equal(p.get("provider"), "x", "?provider= left alone");
  assert.equal(p.get("usageTab"), "providers");
  assert.ok(u.endsWith("#h"));
  assert.equal(usageProviderUrl({ pathname: "/", search: "?usageProvider=codex", hash: "" }, null), "/");
  assert.equal(resolveUsageProvider("?usageProvider=codex", "claude"), "codex", "URL beats storage");
  assert.equal(resolveUsageProvider("", "claude"), "claude");
  assert.equal(resolveUsageProvider("?usageProvider=%3Cscript%3E", null), null, "junk is dropped");
  assert.equal(resolveUsageProvider("?provider=codex", null), null);
});

// ---- real-app e2e ----
let pw, exe, server, baseUrl, browser, unavailable;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  await ensureDist();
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
  browser = await pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] });
});
after(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r()));
});

async function newPage({ phone = false, mutate, scheme = "dark" } = {}) {
  const data = structuredClone(BASE);
  mutate?.(data);
  const body = JSON.stringify(data);
  const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1920, height: 1080 }, isMobile: phone, hasTouch: phone, colorScheme: scheme });
  await context.route("**/__vibesquad/**", (r) => {
    const u = r.request().url();
    if (u.includes("/providers/usage") && !u.includes("review") && !u.includes("export")) return r.fulfill({ contentType: "application/json", body });
    return r.fulfill({ contentType: "application/json", body: "{}" });
  });
  await context.addInitScript(`try{ localStorage.setItem("vs.vibePicked","1"); }catch{}`);
  const page = await context.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  return { context, page, errs };
}
async function openDesktopUsage(page, url = `${baseUrl}/?demo=&team=vibesquad`) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".boring-sidebar", { timeout: 20000 });
  await page.getByRole("button", { name: "Usage & workflows" }).first().click();
  await page.waitForSelector('[data-testid="usage-tabs"]', { timeout: 10000 });
}
const rowStatus = (page, tid = "usage-provider-strip-row") => page.locator(`[data-testid="${tid}"]`).evaluateAll((els) => Object.fromEntries(els.map((e) => [e.getAttribute("data-provider"), e.getAttribute("data-status")])));
const provParam = (page) => page.evaluate(() => new URLSearchParams(location.search).get("usageProvider"));

test("usa-83 e2e: Overview strip is data-driven: custom provider, off, capped, stale, codex 'no limit data yet'", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ mutate: (d) => { d.providers.push({ ...structuredClone(d.providers[0]), id: "brand-new", label: "Brand New", custom: true, status: "stale", limits: [], spendTodayUsd: 0 }); } });
  try {
    await openDesktopUsage(page);
    const st = await rowStatus(page);
    assert.equal(st["qwen-local"], "ok", "custom provider from the fixture has a row with no code change");
    assert.equal(st["brand-new"], "stale", "an id the code has never seen still renders");
    assert.equal(st.deepseek, "off");
    assert.equal(st["antigravity-cli"], "capped");
    assert.equal(st.opencode, "not installed");
    const label = await page.locator('[data-testid="usage-provider-strip-row"][data-provider="brand-new"] .usage-prov-name').innerText();
    assert.equal(label, "Brand New");
    const codex = page.locator('[data-testid="usage-provider-strip-row"][data-provider="codex"]');
    assert.equal(await codex.locator('[data-testid="usage-provider-limit"]').innerText(), "no limit data yet");
    assert.doesNotMatch(await codex.innerText(), /\b0%/, "never 0%");
    assert.match(await codex.locator('[data-testid="usage-provider-spend"]').innerText(), /\$0\.9/);
    // limit cards: nearest to cap first by usedPct (no hard-coded rank), pool rows after the provider rows.
    const order = await page.locator('[data-testid="usage-limit-card"]').evaluateAll((els) => els.map((e) => `${e.getAttribute("data-provider")}|${e.getAttribute("data-window")}`));
    assert.deepEqual(order, ["claude|5h", "claude|weekly", "antigravity-cli|weekly", "antigravity-cli|5h", "antigravity-cli/claude-gpt|5h", "antigravity-cli/claude-gpt|weekly"]);
    assert.deepEqual(errs, []);
  } finally { await context.close(); }
});

test("usa-83 e2e: Overview fits 1920x1080 with no vertical scroll in the dashboard", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage();
  try {
    await openDesktopUsage(page);
    await page.waitForSelector('[data-testid="usage-providers-strip"]');
    await page.waitForTimeout(300);
    const m = await page.evaluate(() => {
      let e = document.querySelector('[data-testid="usage-tabs"]').parentElement;
      while (e && !/(auto|scroll)/.test(getComputedStyle(e).overflowY)) e = e.parentElement;
      return { sh: e.scrollHeight, ch: e.clientHeight, doc: document.documentElement.scrollHeight, win: window.innerHeight };
    });
    assert.ok(m.sh <= m.ch + 1, `Overview scroll container fits (scrollHeight ${m.sh} vs ${m.ch})`);
    assert.ok(m.doc <= m.win + 1, `page itself does not scroll (${m.doc} vs ${m.win})`);
  } finally { await context.close(); }
});

test("usa-83 e2e: Providers table, row click opens detail + sets ?usageProvider=, reload restores, close clears", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage();
  try {
    await openDesktopUsage(page);
    await page.locator('[data-testid="usage-tab-providers"]').click();
    const st = await rowStatus(page, "usage-provider-row");
    assert.equal(Object.keys(st).length, BASE.providers.length, "one table row per provider");
    assert.equal(await page.locator('[data-testid="usage-provider-detail"]').count(), 0, "no detail until a row is picked");
    await page.locator('[data-testid="usage-provider-row"][data-provider="antigravity-cli"] .usage-prov-pick').click();
    const d = page.locator('[data-testid="usage-provider-detail"]');
    assert.equal(await d.getAttribute("data-provider"), "antigravity-cli");
    assert.equal(await provParam(page), "antigravity-cli");
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get("provider")), null, "never the bare ?provider= key");
    await page.waitForTimeout(400); // App's URL sync must not strip it
    assert.equal(await provParam(page), "antigravity-cli");
    const lim = await d.locator('[data-testid="usage-provider-detail-limits"] li').allInnerTexts();
    assert.match(lim[0], /5h.*100% used/, "nearest-to-cap window first");
    assert.match(lim.at(-1), /pool/, "3rd-party pool row labelled as a pool");
    assert.match(await d.locator('[data-testid="usage-provider-facts"]').innerText(), /Reviews\s+3 given · 2 received/);
    // reload: URL + storage restore the same detail
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".boring-sidebar", { timeout: 20000 });
    await page.getByRole("button", { name: "Usage & workflows" }).first().click(); // desktop Usage is not a routed screen: re-enter it
    await page.waitForSelector('[data-testid="usage-provider-detail"]', { timeout: 15000 });
    assert.equal(await page.locator('[data-testid="usage-provider-detail"]').getAttribute("data-provider"), "antigravity-cli");
    // codex detail: no limit windows
    await page.locator('[data-testid="usage-provider-row"][data-provider="codex"] .usage-prov-pick').click();
    assert.equal(await page.locator('[data-testid="usage-provider-no-limits"]').innerText(), "no limit data yet");
    assert.equal(await provParam(page), "codex");
    await page.locator(".usage-prov-close").click();
    assert.equal(await page.locator('[data-testid="usage-provider-detail"]').count(), 0);
    assert.equal(await provParam(page), null);
    assert.deepEqual(errs, []);
  } finally { await context.close(); }
});

test("usa-83 r1 e2e: detail shows Roles (7d) for a provider with zero live agents, a spend sparkline, and Escape closes it", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ mutate: (d) => { d.providers.find((p) => p.id === "codex").agents = { live: 0, byRole: {} }; } });
  try {
    await openDesktopUsage(page);
    await page.locator('[data-testid="usage-tab-providers"]').click();
    // clicking the row's number cell (not the name button) opens the detail
    await page.locator('[data-testid="usage-provider-row"][data-provider="codex"] td').nth(2).click();
    const d = page.locator('[data-testid="usage-provider-detail"]');
    assert.equal(await d.getAttribute("data-provider"), "codex");
    assert.equal((await d.locator('[data-testid="usage-provider-roles7d"]').innerText()).trim(), "implement 9 · review 4");
    await page.locator('[data-testid="usage-provider-row"][data-provider="claude"] .usage-prov-pick').click();
    const sp = d.locator('[data-testid="usage-provider-spark"]');
    assert.equal(await sp.locator(".usage-prov-spend-bar, .usage-prov-spark-bar").count(), 7);
    assert.match(await sp.getAttribute("aria-label"), /last 7 days.*total \$/);
    await page.locator('[data-testid="usage-provider-row"][data-provider="claude"] .usage-prov-pick').focus();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator('[data-testid="usage-provider-detail"]').count(), 0, "Escape closes the detail");
    assert.deepEqual(errs, []);
  } finally { await context.close(); }
});

test("usa-83 e2e: a strip row jumps to the Providers tab with that provider's detail open", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage();
  try {
    await openDesktopUsage(page);
    await page.locator('[data-testid="usage-provider-strip-row"][data-provider="qwen-local"]').click();
    await page.waitForSelector('[data-testid="usage-provider-detail"]');
    assert.equal(await page.locator('[data-testid="usage-tab-providers"]').getAttribute("aria-selected"), "true");
    assert.equal(await provParam(page), "qwen-local");
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get("usageTab")), "providers");
  } finally { await context.close(); }
});

test("usa-83 e2e (phone): strip + table + detail fit 390px with no sideways page scroll", async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage({ phone: true });
  try {
    await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="usage-providers-strip"]', { timeout: 15000 });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(await fits(), true, "Overview");
    await page.locator('[data-testid="usage-provider-strip-row"][data-provider="claude"]').tap();
    await page.waitForSelector('[data-testid="usage-provider-detail"]');
    assert.equal(await fits(), true, "Providers + detail");
    assert.equal(await provParam(page), "claude");
  } finally { await context.close(); }
});

test("usa-83 shots: Overview / Providers / detail, 1080p + 390px, dark + light (USA83_SHOTS=<existing dir>)", async (t) => {
  if (unavailable) return t.skip(unavailable);
  if (!SHOTS) return t.skip("set USA83_SHOTS to an existing directory to write screenshots");
  for (const scheme of ["dark", "light"]) {
    for (const phone of [false, true]) {
      const { context, page } = await newPage({ phone, scheme });
      try {
        const tag = `${phone ? "phone390" : "desk1080"}-${scheme}`;
        if (phone) await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
        else await openDesktopUsage(page);
        await page.waitForSelector('[data-testid="usage-providers-strip"]', { timeout: 15000 });
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(SHOTS, `${tag}-overview.png`) });
        await page.locator('[data-testid="usage-tab-providers"]').click();
        await page.waitForTimeout(250);
        await page.screenshot({ path: path.join(SHOTS, `${tag}-providers.png`) });
        if (phone) {
          await page.evaluate(() => { const w = document.querySelector('[data-testid="usage-providers-table"]')?.closest(".usage-table-wrap"); if (w) w.scrollLeft = 60; });
          await page.waitForTimeout(150);
          await page.screenshot({ path: path.join(SHOTS, `${tag}-providers-mid.png`) });
          await page.evaluate(() => { const w = document.querySelector('[data-testid="usage-providers-table"]')?.closest(".usage-table-wrap"); if (w) w.scrollLeft = 0; });
        }
        await page.locator('[data-testid="usage-provider-row"][data-provider="antigravity-cli"] .usage-prov-pick').click();
        await page.waitForSelector('[data-testid="usage-provider-detail"]');
        await page.waitForTimeout(250);
        await page.screenshot({ path: path.join(SHOTS, `${tag}-detail.png`) });
      } finally { await context.close(); }
    }
  }
});
