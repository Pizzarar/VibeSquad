// usa-83: provider overview UI. Pure helpers from the real module; strip / table / detail / URL state driven in the real app
// (Playwright, ?demo, usage API mocked from test/fixtures/usage-providers.json). The e2e block skips when no Chromium is available.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, ensureDist, withStepTimeout, closeBrowser, closeServer, LOCK_WAIT_MS, VITE_BUILD_MS, DEFAULT_LAUNCH_TIMEOUT_MS, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";
import {
  providerRoles7dText, spendSparkline, sortProviderLimits, nearestLimit, providerLimitText, providerLabel, sortProviders, providerModels, providerRolesText,
  USAGE_PROVIDER_PARAM, resolveUsageProvider, usageProviderUrl,
} from "../src/usageHelpers.ts";

import { inspectFirstRunStatus } from "../server/first-run.mjs";
import { coordinatorProviders } from "../server/coordinator-profiles.mjs";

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
  assert.equal(providerLimitText({ limits: [{ provider: "a/p", pool: "p", window: "weekly", usedPct: 90 }, { provider: "a", window: "5h", usedPct: 7.4 }] }), "93% left · 5h");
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
test("U5 e2e: Codex setup and registry provider choices", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ scheme: "light" });
  const providers = [
    ...coordinatorProviders().reverse(),
    { id: "watch-provider", label: "Watch provider", status: "watch" },
    { id: "off-provider", label: "Off provider", status: "off" },
    { id: "disabled-provider", label: "Disabled provider", status: "active", disabled: true },
  ];
  await context.addInitScript(() => {
    localStorage.setItem("vs.vibeMigratedNormal", "1");
    localStorage.setItem("vs.sidebarSignalsOpen", "1");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "fun", "app.theme": "light" }));
  });
  await page.route("**/__vibesquad/log**", (route) => route.fulfill({ json: [] }));
  await page.route("**/__vibesquad/profiles", (route) => route.fulfill({ json: { providers } }));
  const setup = await inspectFirstRunStatus({
    env: { PATH: "/agent-bin" }, platform: "linux", augmentPath: async () => [],
    exists: (file) => file === "/agent-bin/codex-acp", probeVersions: false,
  });
  let setupResponse = {
    ...setup,
    ready: false,
    providers: setup.providers.map((p) => ({ ...p, installed: false })),
  };
  await page.route("**/__vibesquad/first-run/status", (route) => route.fulfill({ json: setupResponse }));
  await page.route("**/__vibesquad/roles", (route) => route.fulfill({ json: {
    roles: { implement: { name: "Implement", prompt: "", tier: "mid", providers: ["claude", "disabled-provider"], modes: {} } },
  } }));
  try {
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    page.setDefaultTimeout(5000);
    assert.match(await page.getByTestId("provider-signal-codex").innerText(), /Codex/);
    assert.match(await page.getByTestId("provider-signal-opencode").innerText(), /OpenCode\s*$/);
    await t.test("light-mode legend and toggle colors follow provider IDs", async () => {
      assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
      for (const [id, token] of Object.entries({ claude: "--coral-t", codex: "--text", "antigravity-cli": "--cyan-t", opencode: "--violet-t" })) {
        const glyphs = page.locator(`:is(.sidebar-signals-dots, .legend-row) > [data-provider="${id}"]`);
        const colors = await glyphs.evaluateAll((elements, variable) => {
          const probe = document.createElement("span");
          probe.style.color = `var(${variable})`;
          document.body.append(probe);
          const expected = getComputedStyle(probe).color;
          probe.remove();
          return elements.map((element) => [getComputedStyle(element).color, expected]);
        }, token);
        assert.equal(colors.length, 2, id);
        for (const [actual, expected] of colors) assert.equal(actual, expected, id);
      }
    });
    await page.getByTestId("sidebar-settings-btn").click();
    await page.getByTestId("settings-nav-about").click();
    await page.getByRole("button", { name: "Setup Checklist", exact: true }).click();
    const modal = page.getByTestId("first-run-checklist-modal");
    const installPrompt = modal.getByText(/^Install .+ to continue\.$/);
    assert.equal(await page.getByTestId("first-run-continue-btn").isDisabled(), true);
    const prompt = await installPrompt.innerText();
    for (const provider of providers.filter((p) => p.status === "active" && !p.disabled)) {
      assert.ok(prompt.includes(provider.label), prompt);
    }
    assert.doesNotMatch(prompt, /Watch provider|Off provider|Disabled provider/);
    const linkColors = await modal.getByRole("link", { name: /Install Codex/ }).evaluate((link) => {
      const actual = getComputedStyle(link).color;
      link.style.color = "var(--accent)";
      return [actual, getComputedStyle(link).color];
    });
    assert.equal(...linkColors);
    setupResponse = setup;
    await page.getByTestId("first-run-check-again-btn").click();
    assert.match(await page.getByTestId("checklist-row-codex").getByText(/Installed/).innerText(), /Installed/);
    assert.equal(await installPrompt.count(), 0);
    await page.getByTestId("first-run-continue-btn").click();
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.firstRunDone")), "1");
    await page.getByTestId("sidebar-settings-btn").click();
    await page.getByTestId("settings-nav-profiles").click();
    await t.test("disabled provider already in a role has a dimmed off tag and tooltip", async () => {
      const row = page.getByTestId("role-mode-row-disabled-provider");
      assert.equal(await row.getByText("off", { exact: true }).isVisible(), true);
      assert.match(await row.getAttribute("title"), /Settings → Models & Providers and skipped on spawn/);
      assert.equal(await row.evaluate((element) => getComputedStyle(element).filter), "grayscale(1)");
    });
    assert.match(await page.getByTestId("role-add-provider-codex").innerText(), /Codex/);
    assert.match(await page.getByTestId("role-add-provider-opencode").innerText(), /OpenCode\s*$/);
    for (const id of ["watch-provider", "off-provider", "disabled-provider"]) {
      assert.equal(await page.getByTestId(`provider-signal-${id}`).count(), 0);
      assert.equal(await page.getByTestId(`role-add-provider-${id}`).count(), 0);
    }
    await page.getByTestId("role-add-provider-codex").click();
    assert.match(await page.getByTestId("role-mode-row-codex").innerText(), /Codex/);
  } catch (error) {
    const state = await page.evaluate(() => ({ vibe: document.documentElement.dataset.vibe, text: document.body.innerText.slice(0, 1800) }));
    throw new Error(`${error.message} ${JSON.stringify({ state, errs })}`, { cause: error });
  } finally {
    await closeCtx(context);
  }
});

async function openDesktopUsage(page, url = `${baseUrl}/?demo=&team=vibesquad`) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const stations = page.getByRole("navigation", { name: "Stations", exact: true });
  await stations.waitFor({ timeout: 20000 });
  const more = stations.getByRole("button", { name: "More stations" });
  if (await more.isVisible()) await more.click();
  await stations.getByRole("button", { name: "Usage & workflows" }).click();
  await page.waitForSelector('[data-testid="usage-tabs"]', { timeout: 10000 });
}
const rowStatus = (page, tid = "usage-provider-box") => page.locator(`[data-testid="${tid}"]`).evaluateAll((els) => Object.fromEntries(els.map((e) => [e.getAttribute("data-provider"), e.getAttribute("data-status")])));
const provParam = (page) => page.evaluate(() => new URLSearchParams(location.search).get("usageProvider"));

test("usa-83 e2e: Overview strip is data-driven: custom provider, off, capped, stale, codex 'no limit data yet'", T, async (t) => {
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
    const label = await page.locator('[data-testid="usage-provider-box"][data-provider="brand-new"] .usage-pbox-name').innerText();
    assert.equal(label, "Brand New");
    const codex = page.locator('[data-testid="usage-provider-box"][data-provider="codex"]');
    assert.equal(await codex.locator('[data-testid="usage-provider-limit"]').innerText(), "no limit data yet");
    assert.doesNotMatch(await codex.innerText(), /\b0%/, "never 0%");
    assert.match(await codex.locator('[data-testid="usage-provider-spend"]').innerText(), /\$0\.9/);
    // usa-87: one box per provider, worst status first (capped > near cap > stale > ok, off / not installed last); each window is a bar inside its box.
    const order = await page.locator('[data-testid="usage-provider-box"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-provider")));
    assert.deepEqual(order.slice(0, 1), ["antigravity-cli"], "capped first");
    assert.deepEqual(order.slice(-2), ["deepseek", "opencode"], "off, then not installed, last");
    const agy = page.locator('[data-testid="usage-provider-box"][data-provider="antigravity-cli"]');
    assert.deepEqual(await agy.locator('[data-testid="usage-pbar"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-window"))).then((w) => w.slice(0, 2)), ["5h", "weekly"], "both Gemini windows in one box, 5h first");
    assert.match(await agy.locator('.usage-pbox-body [data-window="weekly"]').innerText(), /% used/);
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-83 e2e: Overview fits 1920x1080 with no vertical scroll in the dashboard", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage();
  try {
    await openDesktopUsage(page);
    await page.waitForSelector('[data-testid="usage-limits"]');
    await page.waitForTimeout(300);
    const m = await page.evaluate(() => {
      let e = document.querySelector('[data-testid="usage-tabs"]').parentElement;
      while (e && !/(auto|scroll)/.test(getComputedStyle(e).overflowY)) e = e.parentElement;
      return { sh: e.scrollHeight, ch: e.clientHeight, doc: document.documentElement.scrollHeight, win: window.innerHeight };
    });
    assert.ok(m.sh <= m.ch + 1, `Overview scroll container fits (scrollHeight ${m.sh} vs ${m.ch})`);
    assert.ok(m.doc <= m.win + 1, `page itself does not scroll (${m.doc} vs ${m.win})`);
  } finally { await closeCtx(context); }
});

test("usa-83 e2e: Providers table, row click opens detail + sets ?usageProvider=, reload restores, close clears", T, async (t) => {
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
    assert.match(lim[0], /5h.*0% left/, "nearest-to-cap window first");
    assert.doesNotMatch(await d.innerText(), /% used/, "Providers detail uses '% left' only");
    assert.match(lim.at(-1), /pool/, "3rd-party pool row labelled as a pool");
    assert.match(await d.locator('[data-testid="usage-provider-facts"]').innerText(), /Reviews\s+3 given · 2 received/);
    // reload: URL + storage restore the same detail
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".boring-station-bar", { timeout: 20000 });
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
  } finally { await closeCtx(context); }
});

test("usa-83 r1 e2e: detail shows Roles (7d) for a provider with zero live agents, a spend sparkline, and Escape closes it", T, async (t) => {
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
  } finally { await closeCtx(context); }
});

test("usa-83 e2e: a strip row jumps to the Providers tab with that provider's detail open", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage();
  try {
    await openDesktopUsage(page);
    await page.locator('[data-testid="usage-provider-box"][data-provider="qwen-local"] [data-testid="usage-provider-open"]').click();
    await page.waitForSelector('[data-testid="usage-provider-detail"]');
    assert.equal(await page.locator('[data-testid="usage-tab-providers"]').getAttribute("aria-selected"), "true");
    assert.equal(await provParam(page), "qwen-local");
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get("usageTab")), "providers");
  } finally { await closeCtx(context); }
});

test("usa-83 e2e (phone): strip + table + detail fit 390px with no sideways page scroll", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page } = await newPage({ phone: true });
  try {
    await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="usage-limits"]', { timeout: 15000 });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(await fits(), true, "Overview");
    await page.locator('[data-testid="usage-provider-box"][data-provider="claude"] [data-testid="usage-provider-open"]').tap();
    await page.waitForSelector('[data-testid="usage-provider-detail"]');
    assert.equal(await fits(), true, "Providers + detail");
    assert.equal(await provParam(page), "claude");
  } finally { await closeCtx(context); }
});

test("usa-83 shots: Overview / Providers / detail, 1080p + 390px, dark + light (USA83_SHOTS=<existing dir>)", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  if (!SHOTS) return t.skip("set USA83_SHOTS to an existing directory to write screenshots");
  for (const scheme of ["dark", "light"]) {
    for (const phone of [false, true]) {
      const { context, page } = await newPage({ phone, scheme });
      try {
        const tag = `${phone ? "phone390" : "desk1080"}-${scheme}`;
        if (phone) await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
        else await openDesktopUsage(page);
        await page.waitForSelector('[data-testid="usage-limits"]', { timeout: 15000 });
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
      } finally { await closeCtx(context); }
    }
  }
});

// ---- usa-87: one box per provider ----
const NOW87 = () => Date.now();
const lim87 = (provider, window, usedPct, over = {}) => ({ provider, window, usedPct, resetsAt: new Date(NOW87() + 3 * 3600_000).toISOString(), burnPctPerHour: 0, etaToCap: null, checkedAt: new Date(NOW87() - 60_000).toISOString(), ...over });
/** Every registry provider (claude, codex, antigravity-cli, opencode) plus a custom one and a disabled one, shaped like the live API. */
function allProviders87(d) {
  const t = d.providers[0];
  const mk = (id, label, over) => ({ ...structuredClone(t), id, label, custom: false, status: "ok", statusDetail: "", limits: [], credits: [], agents: { live: 0, byRole: {} }, spendTodayUsd: 0, spend7dUsd: 0, ...over });
  d.providers = [
    mk("claude", "Claude", { limits: [lim87("claude", "weekly", 66, { resetsAt: new Date(NOW87() + 4 * 86400_000).toISOString(), burnPctPerHour: 1.76, etaToCap: new Date(NOW87() + 20 * 3600_000).toISOString() })], agents: { live: 4, byRole: { lead: 3, worker: 1 } }, spendTodayUsd: 256.87, spend7dUsd: 3163.6 }),
    mk("codex", "Codex", { spendTodayUsd: 0.9, spend7dUsd: 4.2 }),
    mk("antigravity-cli", "Antigravity (Gemini)", { limits: [lim87("antigravity-cli", "5h", 92), lim87("antigravity-cli", "weekly", 92), lim87("antigravity-cli/claude-gpt", "5h", 75, { pool: "claude-gpt", resetsAt: null }), lim87("antigravity-cli/claude-gpt", "weekly", 87, { pool: "claude-gpt", resetsAt: new Date(NOW87() + 5 * 86400_000).toISOString() })], spendTodayUsd: 0.47, spend7dUsd: 376.8 }),
    mk("opencode", "OpenCode", { status: "capped", statusDetail: "cli cap · DeepSeek credit −$0.06", credits: [{ provider: "deepseek", balance: -0.06, currency: "USD", checkedAt: new Date(NOW87() - 60_000).toISOString(), status: "ok", capped: true }] }),
    mk("qwen-local", "Qwen Local", { custom: true, limits: [lim87("qwen-local", "daily", 12)], spendTodayUsd: 0.2, spend7dUsd: 1.1 }),
    mk("old-cli", "Old CLI", { status: "off", statusDetail: "disabled in profiles.json" }),
  ];
  for (const provider of d.providers) {
    const previous = (provider.spend7dUsd - provider.spendTodayUsd) / 21;
    provider.spendByDay = [3, 5, 2, 4, 1, 6, 0].map((weight, i) => ({
      day: new Date(NOW87() - (6 - i) * 86400_000).toISOString().slice(0, 10),
      costUsd: i === 6 ? provider.spendTodayUsd : previous * weight,
    }));
  }
  d.credits = [];
}
const boxOrder87 = (page) => page.locator('[data-testid="usage-provider-box"]').evaluateAll((els) => els.map((e) => `${e.getAttribute("data-provider")}:${e.getAttribute("data-status")}`));

test("usa-92 e2e: Overview rows share status order, with fill and drain meters, nested sub-accounts and spend", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ mutate: allProviders87 });
  try {
    await openDesktopUsage(page);
    await page.waitForSelector('[data-testid="usage-provider-box"]');
    assert.deepEqual(await boxOrder87(page), ["opencode:capped", "antigravity-cli:near cap", "claude:near cap", "qwen-local:ok", "codex:no data", "old-cli:off"]);
    assert.equal(await page.locator('[data-testid="usage-limit-card"], [data-testid="usage-credit-card"], [data-testid="usage-provider-strip-row"]').count(), 0, "the old cards and strip are gone");
    const agy = page.locator('[data-testid="usage-provider-box"][data-provider="antigravity-cli"]');
    const assertMeter = async (meter, mode, tone, amount, label) => {
      assert.equal(await meter.getAttribute("data-mode"), mode);
      assert.equal(await meter.getAttribute("data-tone"), tone);
      const progress = meter.getByRole("progressbar");
      assert.equal(await progress.getAttribute("aria-valuenow"), String(amount));
      assert.equal(await progress.getAttribute("aria-valuetext"), label);
      assert.equal(await progress.locator(".usage-bar-fill").evaluate((e) => e.style.width), `${amount}%`);
    };
    await assertMeter(agy.locator('.usage-pbox-body [data-window="weekly"]'), "fill", "red", 92, "92% used");
    const agy5h = agy.locator('.usage-pbox-body [data-window="5h"]');
    await assertMeter(agy5h, "drain", "red", 8, "8% left");
    assert.match(await agy5h.innerText(), /8% left\s·\sresets in /);
    const pool = agy.locator('[data-testid="usage-pbox-sub"]');
    await assertMeter(pool.locator('[data-window="5h"]'), "drain", "gray", 25, "25% left");
    assert.match(await pool.innerText(), /3rd-party pool \(Claude\/GPT\)/);
    const oc = page.locator('[data-testid="usage-provider-box"][data-provider="opencode"]');
    const credit = oc.locator('[data-window="credit"]');
    await assertMeter(credit, "drain", "red", 0, "exhausted");
    assert.equal(await credit.getByTestId("usage-pbar-value").innerText(), "exhausted");
    assert.match(await oc.locator('[data-testid="usage-pbox-sub"]').innerText(), /DeepSeek credit[\s\S]*exhausted/);
    assert.equal((await oc.innerText()).match(/\$0\.06/g)?.length, 1, "the DeepSeek amount is stated once");
    assert.equal(await page.locator('[data-testid="usage-provider-box"][data-provider="claude"] [data-mode="drain"]').count(), 0);
    assert.equal(await agy.locator('[data-testid="usage-overview-spark"] [data-day]').count(), 7);
    const boxes = await boxOrder87(page);
    await page.locator('[data-testid="usage-tab-providers"]').click();
    const rows = await page.locator('[data-testid="usage-provider-row"]').evaluateAll((els) => els.map((e) => `${e.getAttribute("data-provider")}:${e.getAttribute("data-status")}`));
    assert.deepEqual(rows, boxes, "Providers table rows: same status words, same order as the boxes");
    const agyRow = page.locator('[data-testid="usage-provider-row"][data-provider="antigravity-cli"]');
    assert.match(await agyRow.innerText(), /near cap[\s\S]*8% left · 5h/);
    assert.doesNotMatch(await page.locator('[data-testid="usage-providers-table-wrap"]').innerText(), /% used/);
    await agyRow.locator(".usage-prov-pick").click();
    assert.match(await page.locator(".usage-prov-detail-head").innerText(), /near cap/);
    assert.doesNotMatch(await page.locator('[data-testid="usage-provider-detail"]').innerText(), /% used/);
    await page.locator('[data-testid="usage-tab-overview"]').click();
    const claude = page.locator('[data-testid="usage-provider-box"][data-provider="claude"]');
    assert.match(await claude.locator('[data-testid="usage-provider-spend"]').innerText(), /today \$257/);
    assert.doesNotMatch(await claude.locator('[data-testid="usage-provider-spend"]').innerText(), /squad/, "no Squad filter: no tag");
    assert.match(await claude.locator('[data-testid="usage-provider-agents"]').innerText(), /3 lead · 1 worker/);
    assert.equal(await page.locator('[data-testid="usage-provider-box"][data-provider="codex"] [data-testid="usage-provider-limit"]').innerText(), "no limit data yet");
    const dim = await page.locator('[data-testid="usage-provider-box"][data-provider="old-cli"]').evaluate((e) => getComputedStyle(e).opacity);
    assert.ok(Number(dim) < 1, `disabled box is dimmed (opacity ${dim})`);
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-88 e2e: with a Squad filter the Overview identifies the Squad filter once, not in every box", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ mutate: (d) => { d.squad = "vibesquad"; d.squads = ["vibesquad"]; allProviders87(d); } });
  try {
    await context.addInitScript(`try{ localStorage.setItem("vs.usage.squad","vibesquad"); }catch{}`);
    await openDesktopUsage(page);
    await page.waitForSelector('[data-testid="usage-provider-box"]');
    assert.equal(await page.locator('[data-testid="usage-limits-squad"]').count(), 1);
    assert.match(await page.locator('[data-testid="usage-limits-squad"]').innerText(), /usage for squad Vibesquad/);
    assert.doesNotMatch(await page.locator('[data-testid="usage-provider-spend"]').first().innerText(), /squad/);
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

/** usa-88: OpenCode with a capped DeepSeek credit, Qwen / Llama sub-caps, and a failed + a positive credit check in other boxes. */
function opencode88(d) {
  allProviders87(d);
  const agy = d.providers.find((p) => p.id === "antigravity-cli");
  agy.limits[0].etaToCap = new Date(NOW87() + 60 * 60_000).toISOString();
  const oc = d.providers.find((p) => p.id === "opencode");
  oc.statusDetail = "cli cap · DeepSeek credit \u2212$0.06";
  oc.subCaps = [{ id: "qwen", sub: "qwen", reason: "plan cap" }, { id: "opencode-llama", sub: "llama", reason: "daily request cap reached" }];
  const codex = d.providers.find((p) => p.id === "codex");
  codex.credits = [{ provider: "kimi", balance: 12.34, currency: "USD", checkedAt: new Date(NOW87() - 60_000).toISOString(), status: "ok" }, { provider: "mistral", balance: null, currency: "USD", checkedAt: new Date(NOW87() - 60_000).toISOString(), status: "error" }];
}

test("usa-88 e2e: OpenCode detail uses the box wording (why, credit, sub-caps), the row shows the sub-caps, no 'cli cap' anywhere", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ mutate: opencode88 });
  try {
    await openDesktopUsage(page);
    await page.waitForSelector('[data-testid="usage-provider-box"]');
    const box = await page.locator('[data-testid="usage-provider-box"][data-provider="opencode"]').innerText();
    assert.match(box, /DeepSeek credit[\s\S]*exhausted\s+balance -\$0\.06 · alerts paused/);
    assert.equal(box.match(/exhausted/g)?.length, 1);
    assert.match(box, /no spend in 7d/);
    const agy = page.locator('[data-provider="antigravity-cli"]');
    assert.match(await agy.locator('.usage-pbox-body [data-window="5h"]').innerText(), /hits cap in 1h/);
    assert.equal(await agy.locator('[data-testid="usage-overview-spark"] [data-today]').count(), 1);
    assert.match(await agy.locator(".usage-pbox-spend").innerText(), /peak \$/);
    const cap = page.locator('[data-sub="cap|qwen"]');
    const meter = cap.getByRole("progressbar");
    assert.equal(await meter.getAttribute("aria-valuenow"), "0");
    assert.equal(await meter.getAttribute("aria-valuetext"), "capped");
    assert.equal(await cap.locator(".usage-pbar").getAttribute("data-tone"), "red");
    assert.equal(await cap.getByTestId("usage-pbar-value").innerText(), "capped");
    assert.equal(await cap.getByTestId("usage-pbox-sub-cap").innerText(), "plan cap");
    await page.locator('[data-testid="usage-tab-providers"]').click();
    const row = await page.locator('[data-testid="usage-provider-row"][data-provider="opencode"]').innerText();
    assert.match(row, /DeepSeek credit exhausted/);
    assert.match(row, /Qwen · capped: plan cap/);
    assert.match(row, /Llama · capped: daily request cap reached/);
    await page.locator('[data-testid="usage-provider-row"][data-provider="opencode"] .usage-prov-pick').click();
    const det = await page.locator('[data-testid="usage-provider-detail"]').innerText();
    assert.match(det, /DeepSeek credit exhausted/);
    assert.match(det, /exhausted · balance -\$0\.06 · alerts paused/);
    assert.match(det, /Qwen · capped: plan cap/);
    assert.match(det, /Llama · capped: daily request cap reached/);
    for (const txt of [box, row, det]) assert.doesNotMatch(txt, /cli cap|\u2212/);
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-88 e2e: long credit text ('$12.34 left', 'balance check failed') stays inside its box and a failed check has no meter", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const phone of [false, true]) {
    const { context, page, errs } = await newPage({ phone, mutate: opencode88 });
    try {
      if (phone) await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" }); else await openDesktopUsage(page);
      await page.waitForSelector('[data-testid="usage-provider-box"][data-provider="codex"]');
      const m = await page.locator('[data-testid="usage-provider-box"][data-provider="codex"]').evaluate((box) => {
        const bx = box.getBoundingClientRect();
        const rows = [...box.querySelectorAll('[data-testid="usage-pbar"]')];
        return { texts: rows.map((r) => r.innerText), spill: rows.flatMap((r) => [...r.children].map((c) => c.getBoundingClientRect().right - bx.right)).filter((x) => x > 0.5), meters: box.querySelectorAll("[role=progressbar]").length };
      });
      assert.ok(m.texts.some((x) => /\$12\.34 left/.test(x)) && m.texts.some((x) => /balance check failed/.test(x)), `both texts shown (${phone ? "phone" : "desktop"}): ${JSON.stringify(m.texts)}`);
      assert.ok(m.texts.some((x) => /\$12\.34 left\s+alert at \$10/.test(x)), "balance leads the credit reading");
      assert.deepEqual(m.spill, [], "nothing spills past the box");
      assert.equal(m.meters, 1, "only the successful balance check has a meter");
      const meter = page.locator('[data-provider="codex"] [data-kind="credit"][data-mode="drain"]').getByRole("progressbar");
      assert.equal(await meter.getAttribute("aria-valuenow"), "100");
      assert.equal(await meter.getAttribute("aria-valuetext"), "$12.34 left");
      assert.deepEqual(errs, []);
    } finally { await closeCtx(context); }
  }
});

test("usa-88 e2e: a light-theme amber / red bar fill is a flat colour at least 3:1 against its track, with a 2px floor", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ scheme: "light", mutate: allProviders87 });
  try {
    await openDesktopUsage(page);
    await page.waitForSelector('[data-testid="usage-provider-box"]');
    const r = await page.evaluate(() => {
      const lum = (c) => { const [R, G, B] = c.match(/[\d.]+/g).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * R + 0.7152 * G + 0.0722 * B; };
      const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const out = {};
      for (const k of ["amber", "red", "gray", "teal"]) {
        const li = [...document.querySelectorAll(`[data-tone="${k}"]`)].find((x) => Number(x.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")) > 0);
        if (!li) { out[k] = null; continue; }
        const f = li.querySelector(".usage-bar-fill"), tr = li.querySelector(".usage-bar"); const cs = getComputedStyle(f);
        const prev = f.style.width; f.style.width = "0.3%"; // far below 2px: only the component's own minWidth can hold it open
        out[k] = { img: cs.backgroundImage, ratio: ratio(cs.backgroundColor, getComputedStyle(tr).backgroundColor), w: f.getBoundingClientRect().width, inlineMin: f.style.minWidth };
        f.style.width = prev;
      }
      return out;
    });
    for (const k of ["amber", "red", "gray", "teal"]) { assert.ok(r[k], `${k}: a real ${k} bar exists in the fixture`); assert.equal(r[k].inlineMin, "2px", `${k}: component sets minWidth`); assert.equal(r[k].img, "none", `${k}: no sprite in light`); assert.ok(r[k].ratio >= 3, `${k} contrast ${r[k].ratio}`); assert.ok(r[k].w >= 2, `${k} width ${r[k].w}`); }
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-92 e2e: providers occupy full-width rows, with aligned desktop columns and stacked phone content", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const phone of [false, true]) {
    const { context, page, errs } = await newPage({ phone, mutate: opencode88 });
    try {
      if (phone) await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" }); else await openDesktopUsage(page);
      await page.waitForSelector('[data-testid="usage-provider-box"]');
      if (!phone) {
        const section = page.getByTestId("usage-limits");
        const ends = await section.locator(".usage-pbar .usage-bar").evaluateAll((bars) =>
          bars.map((bar) => bar.getBoundingClientRect().right));
        assert.ok(ends.length > 5, "own windows and sub-accounts have tracks");
        assert.ok(Math.max(...ends) - Math.min(...ends) <= 1, 'track right edges at 1920×1080: ' + ends.join(", "));
      }
      const rows = await page.locator('[data-testid="usage-provider-box"]').evaluateAll((boxes) => boxes.map((box) => {
        const rect = box.getBoundingClientRect();
        const children = [".usage-pbox-identity", ".usage-pbox-body", ".usage-pbox-spend"].map((sel) => box.querySelector(sel).getBoundingClientRect().toJSON());
        return { left: rect.left, width: rect.width, top: rect.top, bottom: rect.bottom, children };
      }));
      for (const [i, row] of rows.entries()) {
        assert.equal(row.left, rows[0].left);
        assert.equal(row.width, rows[0].width);
        if (i > 0) assert.ok(row.top >= rows[i - 1].bottom);
        const [identity, bars, spend] = row.children;
        if (phone) {
          assert.equal(identity.left, spend.left);
          assert.ok(spend.top >= identity.bottom);
          if (bars.height > 0) assert.ok(bars.top >= identity.bottom && spend.top >= bars.bottom);
        } else {
          assert.ok(identity.right <= bars.left && bars.right <= spend.left);
          assert.equal(bars.left, rows[0].children[1].left);
          assert.equal(spend.left, rows[0].children[2].left);
        }
      }
      assert.deepEqual(errs, []);
    } finally { await closeCtx(context); }
  }
});

test("usa-92 e2e: phone provider bars and sub-accounts come before spend", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ phone: true, mutate: opencode88 });
  try {
    await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
    for (const id of ["opencode", "antigravity-cli"]) {
      const box = page.locator(`[data-testid="usage-provider-box"][data-provider="${id}"]`);
      await box.waitFor();
      const { identity, spend, bars, ownBars, subs } = await box.evaluate((el) => {
        const bounds = (child) => child.getBoundingClientRect().toJSON();
        return {
          identity: bounds(el.querySelector(".usage-pbox-identity")),
          spend: bounds(el.querySelector(".usage-pbox-spend")),
          bars: [...el.querySelectorAll(".usage-bar")].map(bounds),
          ownBars: el.querySelectorAll(".usage-pbox-body .usage-bar").length,
          subs: [...el.querySelectorAll(".usage-pbox-sub")].map(bounds),
        };
      });
      assert.ok(subs.length > 0 && bars.length > ownBars, `${id} has sub-account bars`);
      if (id === "antigravity-cli") assert.ok(ownBars > 0);
      for (const row of [...bars, ...subs]) {
        assert.ok(row.height > 0 && row.top >= identity.bottom && row.bottom <= spend.top, `${id}: name, bars, then spend`);
      }
    }
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-89 f1 e2e: the sub-account rule, label spacing and toned value contrast hold, Boring/Fun x light/dark x 1080/390", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const vibe of ["boring", "fun"]) for (const scheme of ["dark", "light"]) for (const phone of [false, true]) {
    const { context, page, errs } = await newPage({ phone, scheme, mutate: allProviders87 });
    const name = `${vibe}-${scheme}-${phone ? "390" : "1080"}`;
    try {
      if (phone) await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" }); else await openDesktopUsage(page);
      await page.waitForSelector('[data-testid="usage-pbox-sub"]', { timeout: 15000 });
      await page.evaluate((v) => { if (v === "boring") document.documentElement.setAttribute("data-vibe", "boring"); else document.documentElement.removeAttribute("data-vibe"); }, vibe);
      await page.waitForTimeout(300);
      const r = await page.evaluate(() => {
        const cx = document.createElement("canvas").getContext("2d", { willReadFrequently: true }); // normalises color(srgb ...) / color-mix results to 8-bit rgb
        const rgb = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = "#000"; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); return [...cx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        const lum = (c) => { const [R, G, B] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * R + 0.7152 * G + 0.0722 * B; };
        const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
        const out = [];
        for (const sub of document.querySelectorAll('[data-testid="usage-pbox-sub"]')) {
          const box = sub.closest('[data-testid="usage-provider-box"]'); const bg = getComputedStyle(box).backgroundColor;
          const shadow = getComputedStyle(sub).boxShadow; const rule = shadow.replace(/\s+(-?[\d.]+px\s*){2,4}(inset)?\s*$/, "").replace(/^inset\s+/, "").replace(/\s+(-?[\d.]+px\s*){2,4}$/, "");
          const ownWin = box.querySelector(':scope > .usage-pbox-body > .usage-pbars > .usage-pbar > .usage-pbar-win'); const gaps = [];
          for (const li of sub.querySelectorAll(".usage-pbar")) {
            const w = li.querySelector(".usage-pbar-win"); const rng = document.createRange(); rng.selectNodeContents(w);
            const text = rng.getBoundingClientRect(); const bar = li.querySelector(".usage-bar").getBoundingClientRect(); gaps.push(+(matchMedia("(max-width: 680px)").matches ? bar.top - text.bottom : bar.left - text.right).toFixed(1));
          }
          out.push({ id: box.dataset.provider, rule: ratio(rule, bg), gaps, subLum: lum(getComputedStyle(sub.querySelector(".usage-pbar-win")).color), subContrast: Math.min(...[...sub.querySelectorAll(".usage-pbar-win, .usage-pbox-sub-name")].map((e) => ratio(getComputedStyle(e).color, bg))), hasOwnBars: !!box.querySelector(":scope > .usage-pbox-body > .usage-pbars > .usage-pbar"), ownLum: ownWin ? lum(getComputedStyle(ownWin).color) : null });
        }
        const toned = [...document.querySelectorAll('.usage-pbar:is([data-tone="red"], [data-tone="amber"]):not([data-stale]) .usage-pbar-value')].map((value) => ({
          tone: value.closest(".usage-pbar").dataset.tone,
          contrast: ratio(getComputedStyle(value).color, getComputedStyle(value.closest(".usage-pbox")).backgroundColor),
        }));
        return { subs: out, toned };
      });
      assert.deepEqual([...new Set(r.toned.map(({ tone }) => tone))].sort(), ["amber", "red"], name);
      for (const { tone, contrast } of r.toned) {
        assert.ok(contrast >= 4.5, name + " " + tone + " value contrast " + contrast.toFixed(2));
      }
      assert.ok(r.subs.length > 0, `${name}: a sub-account block exists`);
      for (const x of r.subs) {
        t.diagnostic(`${name} ${x.id}: sub text ${x.subContrast.toFixed(2)}:1`);
        assert.ok(x.subContrast >= 4.5, `${name} ${x.id}: sub-account text contrast ${x.subContrast.toFixed(2)}`);
        assert.ok(x.rule >= 3, `${name} ${x.id}: rule contrast ${x.rule.toFixed(2)}`);
        for (const g of x.gaps) assert.ok(g >= (phone ? 3 : 7.5), `${name} ${x.id}: label-to-bar gap ${g}px`);
        if (x.hasOwnBars) assert.ok(x.ownLum != null, `${name} ${x.id}: box has own bars but own label not found (selector stale)`);
        if (scheme === "dark" && x.ownLum != null) assert.ok(x.subLum <= x.ownLum + 0.001, `${name} ${x.id}: sub label ${x.subLum.toFixed(3)} brighter than own ${x.ownLum.toFixed(3)}`);
      }
      assert.deepEqual(errs, []);
    } finally { await closeCtx(context); }
  }
});

test("usa-92 e2e: Boring with its station bar keeps bars visible and readings intact at 1920×1080 and 1024×768", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const now = NOW87();
  const { context, page, errs } = await newPage({ scheme: "light", mutate: (data) => {
    opencode88(data);
    const [ , weekly ] = data.providers.find((p) => p.id === "antigravity-cli").limits;
    weekly.resetsAt = new Date(now - 54 * 60_000).toISOString();
    weekly.checkedAt = new Date(now - 6 * 3600_000).toISOString();
  } });
  try {
    await page.clock.setFixedTime(now);
    for (const viewport of [{ width: 1920, height: 1080 }, { width: 1024, height: 768 }]) {
      await page.setViewportSize(viewport);
      await openDesktopUsage(page);
      await page.getByTestId("boring-station-bar").waitFor({ state: "visible" });
      const section = page.getByTestId("usage-limits");
      await section.getByTestId("usage-provider-box").last().waitFor();
      await page.evaluate(() => document.fonts.ready);
      const readings = await section.locator(".usage-pbar-reading").evaluateAll((elements) => elements.map((reading) => {
        const box = reading.closest(".usage-pbox");
        const spend = box.querySelector(".usage-pbox-spend").getBoundingClientRect();
        const boxRight = box.getBoundingClientRect().right;
        const bar = reading.parentElement.querySelector(".usage-bar");
        const walker = document.createTreeWalker(reading, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        const lines = new Map();
        let overlapsSpend = false;
        let spillsPastBox = false;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (let i = 0; i < node.length; i++) {
            range.setStart(node, i);
            range.setEnd(node, i + 1);
            const rect = range.getBoundingClientRect();
            if (!rect.width) continue;
            // Align the value and the smaller reset text by their shared baseline.
            const y = [...lines.keys()].find((bottom) => Math.abs(bottom - rect.bottom) <= 2) ?? rect.bottom;
            lines.set(y, (lines.get(y) ?? "") + node.data[i]);
            overlapsSpend ||= rect.right > spend.left && rect.top < spend.bottom && rect.bottom > spend.top;
            spillsPastBox ||= rect.right > boxRight;
          }
        }
        return {
          width: bar?.getBoundingClientRect().width,
          overlapsSpend, spillsPastBox,
          resets: reading.textContent.match(/resets in \d+[hdm](?: \d+m)?/g) ?? [],
          lines: [...lines.values()].map((line) => line.trim()),
        };
      }));
      const bars = readings.flatMap(({ width }) => width === undefined ? [] : [width]);
      const size = `${viewport.width}×${viewport.height}`;
      assert.ok(bars.length > 5);
      assert.ok(Math.min(...bars) >= 96, `${size} bar widths: ${bars.join(", ")}`);
      assert.ok(readings.every((r) => !r.overlapsSpend && !r.spillsPastBox), `${size}: ${JSON.stringify(readings)}`);
      const lines = readings.flatMap((r) => r.lines);
      assert.ok(readings.some((r) => r.resets.includes("resets in 3h")));
      for (const reading of readings) {
        for (const reset of reading.resets) {
          assert.ok(reading.lines.some((line) => line.includes(reset)), `${size}: ${reading.lines.join(" / ")}`);
        }
      }
      assert.ok(lines.includes("resets 54m ago\u00a0(stale)"), `${size}: ${lines.join(" / ")}`);
      assert.ok(lines.every((line) => !/^·|·$/.test(line)), `${size}: ${lines.join(" / ")}`);
    }
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-92 shots: provider rows at 1920x1080, 1024x768, and 390px (USA92_SHOTS=<existing dir>)", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const dir = process.env.USA92_SHOTS;
  if (!dir) return t.skip("set USA92_SHOTS to an existing directory to write screenshots");
  for (const [vibe, scheme, width] of [
    ["boring", "dark", 1920], ["boring", "dark", 390],
    ["fun", "light", 1920], ["fun", "light", 390],
    ["boring", "light", 1024],
  ]) {
    const phone = width === 390;
    const { context, page } = await newPage({ phone, scheme, mutate: (data) => {
      allProviders87(data);
      const [fiveHour, , poolFiveHour] = data.providers.find((p) => p.id === "antigravity-cli").limits;
      poolFiveHour.usedPct = 100;
      fiveHour.etaToCap = new Date(NOW87() + 3600_000).toISOString();
      data.providers.find((p) => p.id === "opencode").subCaps = [
        { id: "qwen", sub: "qwen", reason: "plan cap" },
        { id: "opencode-llama", sub: "llama", reason: "daily request cap reached" },
      ];
    } });
    try {
      await context.addInitScript(({ vibe, scheme }) => {
        localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": vibe, "app.theme": scheme }));
      }, { vibe, scheme });
      if (width === 1024) await page.setViewportSize({ width, height: 768 });
      if (phone) await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
      else if (vibe === "fun") {
        await page.goto(`${baseUrl}/?demo=`, { waitUntil: "domcontentloaded" });
        await page.locator("nav, header").getByText("Squads", { exact: true }).first().click();
      } else await openDesktopUsage(page);
      const section = page.getByTestId("usage-limits");
      await section.getByTestId("usage-provider-box").last().waitFor();
      await page.evaluate(() => document.fonts.ready);
      const name = `${vibe}-${scheme}-${width === 1920 ? "1080" : width}.png`;
      const ids = await section.getByTestId("usage-provider-box").evaluateAll((rows) => rows.map((row) => row.dataset.provider));
      for (const id of ["claude", "codex", "antigravity-cli", "opencode"]) assert.ok(ids.includes(id), `${id} is visible in ${name}`);
      if (width !== 1920) {
        // Keep the requested width while fitting all provider rows inside the scroll pane.
        const bounds = await section.boundingBox();
        const height = Math.max(page.viewportSize().height, Math.ceil(bounds.y + bounds.height + 24));
        await page.setViewportSize({ width, height });
      }
      await section.screenshot({ path: path.join(dir, name), animations: "disabled" });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name} no sideways scroll`);
    } finally { await closeCtx(context); }
  }
});

// usa-93: the OpenCode row's billing sub-accounts (DeepSeek API vs OpenCode Go), each with its own chip, bars and spend.
function opencode93(d) {
  allProviders87(d);
  const oc = d.providers.find((p) => p.id === "opencode");
  const days = oc.spendByDay.map((x) => x.day);
  const credit = { provider: "deepseek", balance: 18.4, currency: "USD", checkedAt: new Date(NOW87() - 60_000).toISOString(), status: "ok" };
  const goLim = (window, usedPct, hours) => lim87("opencode-go", window, usedPct, { pool: "opencode-go", resetsAt: new Date(NOW87() + hours * 3600_000).toISOString() });
  const goLimits = [goLim("5h", 22, 3.3), goLim("weekly", 41, 28), goLim("monthly", 73, 731)];
  Object.assign(oc, {
    status: "ok", statusDetail: "", subCaps: [], credits: [credit], limits: goLimits,
    spendTodayUsd: 1.5, spend7dUsd: 9.25, agents: { live: 2, byRole: { worker: 1, review: 1 } },
    spendByDay: days.map((day, i) => ({ day, costUsd: [0.8, 1.2, 2, 1.25, 0.5, 2, 1.5][i] })),
    subAccounts: [
      { id: "deepseek", prefix: "deepseek/", label: "DeepSeek API", billing: "api", status: "ok", statusDetail: "", limits: [], credits: [credit], limitStatus: null, limitCheckedAt: null, agents: { live: 1, byRole: { worker: 1 } }, spendTodayUsd: 1.5, spend7dUsd: 9.25, spendUsd: 9.25, spendByDay: [] },
      { id: "opencode-go", prefix: "opencode-go/", label: "OpenCode Go", billing: "plan", status: "ok", statusDetail: "", limits: goLimits, credits: [], limitStatus: "ok", limitCheckedAt: new Date(NOW87() - 60_000).toISOString(), agents: { live: 1, byRole: { review: 1 } }, spendTodayUsd: 3.1, spend7dUsd: 14.62, spendUsd: 14.62, spendByDay: [] },
    ],
  });
}

test("usa-93 e2e: OpenCode row shows DeepSeek API and OpenCode Go sub-rows with own chips; Go 5h drains, weekly/monthly fill; plan $ is API-equivalent", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ mutate: opencode93 });
  try {
    await openDesktopUsage(page);
    const row = page.locator('[data-testid="usage-provider-box"][data-provider="opencode"]');
    await row.waitFor();
    const subs = row.getByTestId("usage-pbox-sub");
    assert.deepEqual(await subs.evaluateAll((els) => els.map((e) => `${e.dataset.sub}:${e.dataset.status}`)), ["account|deepseek:ok", "account|opencode-go:ok"]);
    const go = row.locator('[data-sub="account|opencode-go"]');
    assert.deepEqual(await go.getByTestId("usage-pbar").evaluateAll((els) => els.map((e) => `${e.dataset.window}:${e.dataset.mode}`)), ["5h:drain", "weekly:fill", "monthly:fill"]);
    assert.equal(await go.getByTestId("usage-pbox-sub-plan").innerText(), "plan · API-equivalent", "r1: the $ is not repeated under the name");
    assert.match(await go.getByTestId("usage-pbox-sub-spend").innerText(), /~\$14\.62/);
    assert.equal((await go.innerText()).match(/14\.62/g)?.length, 1, "the Go 7d $ is shown once");
    // r1 n1: the plan note is no bolder than the account name it sits under
    const weights = await go.evaluate((el) => [el.querySelector(".usage-pbox-head > span").parentElement.parentElement, el.querySelector('[data-testid="usage-pbox-sub-plan"]')].map((n) => Number(getComputedStyle(n).fontWeight)));
    assert.ok(weights[1] < weights[0], `plan note weight ${weights[1]} < name ${weights[0]}`);
    // r1 m2: the parent's $ is labelled as real API spend; no Go suffix while Go is ok
    assert.equal(await row.getByTestId("usage-provider-spend-label").innerText(), "API spend");
    assert.equal(await row.getByTestId("usage-provider-subnote").count(), 0);
    const ds = row.locator('[data-sub="account|deepseek"]');
    assert.deepEqual(await ds.getByTestId("usage-pbar").evaluateAll((els) => els.map((e) => e.dataset.kind)), ["credit"]);
    assert.equal(await ds.getByTestId("usage-pbox-sub-plan").count(), 0);
    const text = await row.innerText();
    assert.equal(text.match(/DeepSeek credit/g)?.length ?? 0, 0, "the credit is shown once, on the DeepSeek API sub-row");
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

// usa-93 r1: Go has no limit data (no stored key): the reason is visible on the row, not only in a hover.
function opencode93NoData(d) {
  opencode93(d);
  const oc = d.providers.find((p) => p.id === "opencode");
  oc.limits = [];
  const go = oc.subAccounts.find((s) => s.id === "opencode-go");
  Object.assign(go, { status: "no data", limits: [], limitStatus: "no-key", limitCheckedAt: new Date(NOW87() - 60_000).toISOString() });
}
// usa-93 r1 owner lean: Go rate-limited: Go chip capped, parent chip stays ok with a "Go capped" suffix.
function opencode93GoCapped(d) {
  opencode93(d);
  const oc = d.providers.find((p) => p.id === "opencode");
  Object.assign(oc.subAccounts.find((s) => s.id === "opencode-go"), { status: "capped", statusDetail: "rate-limited (5h)", limitStatus: "rate-limited" });
}

test("usa-93 r1 e2e: no-data Go shows its reason inline; a capped Go adds a 'Go capped' suffix to the ok parent chip", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  for (const [mutate, check] of [
    [opencode93NoData, async (row, go) => {
      assert.equal(await go.getByTestId("usage-pbox-sub-nolimit").innerText(), "no limit data yet · no key");
      assert.match(await go.getByTestId("usage-pbox-sub-nolimit").getAttribute("title"), /no stored OpenCode Go auth/);
      assert.equal(await go.getAttribute("data-status"), "no data");
    }],
    [opencode93GoCapped, async (row, go) => {
      assert.equal(await go.getAttribute("data-status"), "capped");
      assert.equal(await row.getByTestId("usage-provider-status").innerText(), "ok");
      const note = row.getByTestId("usage-provider-subnote");
      assert.equal(await note.innerText(), "Go capped");
      assert.equal(await note.getAttribute("data-status"), "capped");
      assert.match(await note.getAttribute("title"), /rate-limited \(5h\)/);
    }],
  ]) {
    const { context, page, errs } = await newPage({ mutate });
    try {
      await openDesktopUsage(page);
      const row = page.locator('[data-testid="usage-provider-box"][data-provider="opencode"]');
      await row.waitFor();
      await check(row, row.locator('[data-sub="account|opencode-go"]'));
      assert.deepEqual(errs, []);
    } finally { await closeCtx(context); }
  }
});

test("zero-spend tokens and an independent Go status are visible in Usage", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ mutate: (d) => {
    opencode93(d);
    const codex = d.providers.find((p) => p.id === "codex");
    Object.assign(codex, { spendTodayUsd: 0, spend7dUsd: 0, spendUsd: 0, tokensToday: 22_460_000, tokens7d: 22_460_000, tokens: 22_460_000 });
    codex.spendByDay = (codex.spendByDay ?? []).map(({ day }) => ({ day, costUsd: 0 }));
    const oc = d.providers.find((p) => p.id === "opencode");
    oc.status = "capped";
    oc.subAccounts[0].status = "capped";
    Object.assign(oc.subAccounts[1], { spendTodayUsd: 0, spend7dUsd: 0, tokensToday: 31_452, tokens7d: 31_452 });
    oc.limits.forEach((limit) => { limit.usedPct = 0; });
  } });
  try {
    await openDesktopUsage(page);
    const codex = page.locator('[data-testid="usage-provider-box"][data-provider="codex"]');
    assert.match(await codex.getByTestId("usage-provider-spend").innerText(), /\$0 · 22\.5M tok/);
    assert.doesNotMatch(await codex.innerText(), /no spend in 7d/);
    const oc = page.locator('[data-testid="usage-provider-box"][data-provider="opencode"]');
    assert.equal(await oc.getByTestId("usage-provider-status").innerText(), "DeepSeek API capped");
    const go = oc.locator('[data-sub="account|opencode-go"]');
    assert.equal(await go.getByTestId("usage-pbox-sub-status").innerText(), "ok");
    assert.match(await go.getByTestId("usage-pbox-sub-spend").innerText(), /\$0 · 31\.5k tok/);
    await oc.getByTestId("usage-provider-open").click();
    const row = page.locator('[data-testid="usage-provider-row"][data-provider="opencode"]');
    assert.equal(await row.getByTestId("usage-provider-row-plan-status").innerText(), "OpenCode Go · ok");
    const detail = page.getByTestId("usage-provider-detail");
    assert.match(await detail.innerText(), /OpenCode Go · ok/);
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-93 shots: OpenCode row sub-accounts, Boring dark at 1080 and 390 (USA93_SHOTS=<existing dir>)", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const dir = process.env.USA93_SHOTS;
  if (!dir) return t.skip("set USA93_SHOTS to an existing directory to write screenshots");
  for (const [width, mutate, suffix] of [[1920, opencode93, ""], [390, opencode93, ""], [390, opencode93NoData, "-nodata"]]) {
    const phone = width === 390;
    const { context, page } = await newPage({ phone, scheme: "dark", mutate });
    try {
      await context.addInitScript(() => {
        localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
      });
      if (phone) await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
      else await openDesktopUsage(page);
      const row = page.locator('[data-testid="usage-provider-box"][data-provider="opencode"]');
      await row.getByTestId("usage-pbox-sub").last().waitFor();
      await page.evaluate(() => document.fonts.ready);
      await row.scrollIntoViewIfNeeded();
      const name = `boring-dark-opencode${suffix}-${phone ? 390 : 1080}.png`;
      await row.screenshot({ path: path.join(dir, name), animations: "disabled" });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name} no sideways scroll`);
    } finally { await closeCtx(context); }
  }
});

test("usa-103 r1 e2e: an unpriced Codex row charts seven token days at 1080px", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { context, page, errs } = await newPage({ mutate: (data) => {
    const codex = data.providers.find((row) => row.id === "codex");
    Object.assign(codex, { spendTodayUsd: 0, spend7dUsd: 0, tokensToday: 2_450_000, tokens7d: 22_460_000 });
    codex.spendByDay = Array.from({ length: 7 }, (_, i) => ({
      day: `2026-12-${i + 7}`, costUsd: 0, tokens: i === 5 ? 20_010_000 : i === 6 ? 2_450_000 : 0,
    }));
    codex.limits = [{ provider: "codex", window: "weekly", usedPct: 28 }];
  } });
  try {
    await page.setViewportSize({ width: 1080, height: 900 });
    await openDesktopUsage(page);
    const row = page.locator('[data-testid="usage-provider-box"][data-provider="codex"]');
    await row.waitFor();
    const layout = await row.evaluate((el) => {
      const [identity, bars, spend] = [".usage-pbox-identity", ".usage-pbox-body", ".usage-pbox-spend"]
        .map((selector) => el.querySelector(selector).getBoundingClientRect());
      return { width: el.clientWidth, aligned: identity.right <= bars.left && bars.right <= spend.left };
    });
    assert.ok(layout.aligned, `three columns at 1080px, row width ${layout.width}px`);
    assert.equal(await row.getByTestId("usage-overview-spark").locator("[data-day]").count(), 7);
    assert.match(await row.locator(".usage-pbox-spend").innerText(), /peak 20\.0M tok \(12-12\)/);
    await row.getByTestId("usage-provider-open").click();
    assert.match(await page.getByTestId("usage-provider-spark-caption").innerText(), /total 22\.5M tok · peak/);
    assert.deepEqual(errs, []);
  } finally { await closeCtx(context); }
});

test("usa-103 r1 shots: priced Codex with Claude and Gemini at 1080 and 390", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const dir = process.env.USA103_SHOTS;
  if (!dir) return t.skip("set USA103_SHOTS to an existing directory to write screenshots");
  for (const [vibe, scheme] of [["boring", "dark"], ["fun", "light"]]) {
    for (const phone of [false, true]) {
      const { context, page, errs } = await newPage({ phone, scheme, mutate: (data) => {
        allProviders87(data);
        const [claude, codex, gemini] = data.providers;
        gemini.label = "Gemini";
        gemini.limits = [lim87(gemini.id, "5h", 92)];
        Object.assign(codex, {
          planType: "prolite", spendTodayUsd: 3.25, spend7dUsd: 3.25,
          tokensToday: 2_450_000, tokens7d: 22_460_000,
          limits: [
            lim87("codex", "weekly", 28, { resetsAt: new Date(NOW87() + 5 * 86400_000).toISOString() }),
            lim87("codex", "5h", 75, { checkedAt: new Date(NOW87() - 6 * 3600_000).toISOString(), resetsAt: null }),
          ],
          spendByDay: codex.spendByDay.map(({ day }, i) => ({
            day, costUsd: i === 6 ? 3.25 : 0, tokens: i === 5 ? 20_010_000 : i === 6 ? 2_450_000 : 0,
          })),
        });
        data.providers = [claude, gemini, codex];
      } });
      try {
        await context.addInitScript(({ vibe, scheme }) => {
          localStorage.setItem("vs.vibeMigratedNormal", "1");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": vibe, "app.theme": scheme }));
        }, { vibe, scheme });
        if (phone) {
          await page.goto(`${baseUrl}/?demo=&usage=1`, { waitUntil: "domcontentloaded" });
        } else {
          await page.setViewportSize({ width: 1080, height: 900 });
          if (vibe === "boring") await openDesktopUsage(page);
          else {
            await page.goto(`${baseUrl}/?demo=`, { waitUntil: "domcontentloaded" });
            await page.locator("nav, header").getByText("Squads", { exact: true }).first().click();
          }
        }
        const section = page.getByTestId("usage-limits");
        const row = section.locator('[data-provider="codex"]');
        await row.waitFor();
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await row.getByTestId("usage-provider-spend").innerText(), "today $3.25 · 2.5M tok");
        assert.match(await row.locator(".usage-pbox-spend").innerText(), /7d \$3\.25 · 22\.5M tok[\s\S]*peak \$3\.25/);
        assert.equal(await row.getByTestId("usage-overview-spark").locator("[data-day]").count(), 7);
        const name = `${vibe}-${scheme}-codex-${phone ? 390 : 1080}.png`;
        const shot = { path: path.join(dir, name), animations: "disabled" };
        const target = phone ? row : section;
        await target.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
        if (!phone) {
          const rows = await section.getByTestId("usage-provider-box").evaluateAll((boxes) => boxes.map((box) => {
            const [identity, bars, spend] = [".usage-pbox-identity", ".usage-pbox-body", ".usage-pbox-spend"]
              .map((selector) => box.querySelector(selector).getBoundingClientRect());
            const totalsFit = [...box.querySelectorAll(".usage-pbox-spend-totals > span")].every((total) => {
              const text = total.getBoundingClientRect();
              return text.left >= spend.left && text.right <= spend.right;
            });
            return { id: box.dataset.provider, x: [identity.left, bars.left, spend.left],
              aligned: identity.right <= bars.left && bars.right <= spend.left, totalsFit };
          }));
          assert.deepEqual(rows.map((r) => r.id).sort(), ["antigravity-cli", "claude", "codex"]);
          assert.equal(rows.at(-1).id, "codex");
          for (const r of rows) {
            assert.ok(r.aligned, `${r.id} uses three columns in ${name}`);
            assert.deepEqual(r.x, rows[0].x);
            assert.ok(r.totalsFit, `${r.id} totals fit the spend column in ${name}`);
          }
        }
        const bounds = await target.boundingBox();
        const { width, height } = page.viewportSize();
        assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= height, `${name}: rows at ${bounds.y}..${bounds.y + bounds.height} fit within ${height}`);
        if (!phone && vibe === "boring") await page.screenshot(shot);
        else {
          const y = Math.floor(bounds.y);
          await page.screenshot({ ...shot, clip: { x: 0, y, width, height: Math.ceil(bounds.y + bounds.height) - y } });
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
        assert.deepEqual(errs, []);
      } finally { await closeCtx(context); }
    }
  }
});
