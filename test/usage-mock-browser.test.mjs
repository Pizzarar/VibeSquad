import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { browserSkipReason, ensureDist, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const distFontsDir = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "fonts");

const shotsDir = process.env.VS_TEST_USAGE_MOCK_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-mock-usage");
mkdirSync(shotsDir, { recursive: true });

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

function makeUsageFixture(nowMs) {
  const fresh = new Date(nowMs - 5 * 60_000).toISOString();
  const stale = new Date(nowMs - 48 * 3600_000).toISOString();
  const reset2h = new Date(nowMs + 2 * 3600_000 + 15 * 60_000).toISOString();
  const reset2d = new Date(nowMs + 2 * 24 * 3600_000).toISOString();
  const reset4d = new Date(nowMs + 4 * 24 * 3600_000).toISOString();
  const reset12d = new Date(nowMs + 12 * 24 * 3600_000).toISOString();

  return {
    squad: null,
    squads: ["vibesquad", "pixelforge"],
    creditThresholdUsd: 10,
    limits: [],
    lanes: [],
    byRole: [],
    providers: [
      {
        id: "alpha",
        label: "Alpha",
        status: "ok",
        limits: [
          { provider: "alpha", window: "weekly", usedPct: 86, resetsAt: reset4d, checkedAt: fresh },
          { provider: "alpha", window: "5h", usedPct: 41, resetsAt: reset2h, checkedAt: fresh },
        ],
        agents: { live: 2, byRole: { worker: 2 } },
        spendTodayUsd: 2.1,
        spend7dUsd: 11.4,
        spendUsd: 11.4,
        costPerUnit: null,
        firstTryPassRate: null,
      },
      {
        id: "beta",
        label: "Beta",
        status: "ok",
        limits: [
          { provider: "beta", window: "weekly", usedPct: 63, resetsAt: reset2d, checkedAt: fresh },
        ],
        agents: { live: 1, byRole: { worker: 1 } },
        spendTodayUsd: 1.2,
        spend7dUsd: 5.5,
        spendUsd: 5.5,
        costPerUnit: null,
        firstTryPassRate: null,
      },
      {
        id: "gamma",
        label: "Gamma",
        status: "ok",
        limits: [
          { provider: "gamma", window: "monthly", usedPct: 9, resetsAt: reset12d, checkedAt: fresh },
        ],
        agents: { live: 0, byRole: {} },
        spendTodayUsd: 0.4,
        spend7dUsd: 2.2,
        spendUsd: 2.2,
        costPerUnit: null,
        firstTryPassRate: null,
      },
      {
        id: "delta",
        label: "Delta",
        status: "stale",
        limits: [
          { provider: "delta", window: "weekly", usedPct: 50, resetsAt: new Date(nowMs - 6 * 3600_000).toISOString(), checkedAt: stale },
        ],
        agents: { live: 0, byRole: {} },
        spendTodayUsd: 0,
        spend7dUsd: 0.5,
        spendUsd: 0.5,
        costPerUnit: null,
        firstTryPassRate: null,
      },
      {
        id: "epsilon",
        label: "Epsilon",
        status: "ok",
        limits: [],
        agents: { live: 0, byRole: {} },
        spendTodayUsd: 0,
        spend7dUsd: 0,
        spendUsd: 0,
        costPerUnit: null,
        firstTryPassRate: null,
      },
    ],
    routing: {
      routeChangedAt: null,
      roleProvider7d: [
        { role: "worker", provider: "alpha", runs: 5, costUsd: 2.1, turns: 18 },
      ],
      failovers: [],
    },
  };
}

function makeSchedulerFixture() {
  return {
    projects: {
      vibesquad: { project: "vibesquad", held: false, waveNumber: 4, spendingLimit: { maxUsd: 500, maxTokens: 1_000_000 } },
      pixelforge: { project: "pixelforge", held: false, waveNumber: 2 },
      starlight: { project: "starlight", held: false, waveNumber: 1 },
    },
    work: [
      { workId: "w-1", project: "vibesquad", lane: "ui", state: "active", nextAction: "Usage overview layout", spend: { usd: 2.15, tokens: 24000 } },
      { workId: "w-2", project: "vibesquad", lane: "api", state: "active", nextAction: "Provider probe retries", spend: { usd: 1.4, tokens: 16000 } },
      { workId: "w-3", project: "vibesquad", lane: "bug", state: "done", nextAction: "Modal focus fix", spend: { usd: 0.85, tokens: 9000 } },
      { workId: "w-4", project: "vibesquad", lane: "rail", state: "done", nextAction: "Folder collapse state", spend: { usd: 0.45, tokens: 5000 } },
      { workId: "w-5", project: "pixelforge", lane: "main", state: "active", nextAction: "Sprite sheet export", spend: { usd: 1.25, tokens: 12000 } },
      { workId: "w-6", project: "starlight", lane: "main", state: "done", nextAction: "Lighting pass", spend: { usd: 0.65, tokens: 7000 } },
    ],
  };
}

function makeRoutes(usageFixture, schedulerFixture, sentPrompts) {
  return [
    ["**/fonts/*.woff2", route => {
      const fpath = join(distFontsDir, basename(new URL(route.request().url()).pathname));
      if (existsSync(fpath)) return route.fulfill({ status: 200, contentType: "font/woff2", body: readFileSync(fpath) });
      return route.continue();
    }],
    ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false } })],
    ["**/__vibesquad/providers/usage*", route => {
      const u = route.request().url();
      if (u.includes("review") || u.includes("export")) return route.fulfill({ json: { ok: true } });
      return route.fulfill({ json: usageFixture });
    }],
    ["**/__vibesquad/scheduler/**", route => {
      const req = route.request();
      if (req.method() === "GET") {
        return route.fulfill({ json: { ok: true, ...schedulerFixture, events: [], pending: {} } });
      }
      return route.fulfill({ json: { ok: true } });
    }],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/api/agents/*/prompt*", route => {
      sentPrompts.push(route.request().url());
      return route.fulfill({ json: { ok: true } });
    }],
  ];
}

async function openMockUsage(page, baseUrl) {
  await page.goto(`${baseUrl}/?demo=1&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("shell-v2-station-strip").waitFor({ timeout: 20_000 });
  const usageTab = page.getByTestId("shell-v2-station-strip").locator('[data-station-id="usage"]');
  await usageTab.click();
  await page.locator('[data-view="usage-mock"]').waitFor({ timeout: 15_000 });
  await page.getByTestId("usage-mock-feature-costs-total").waitFor({ timeout: 10_000 });
  // Wait for scheduler fetch to settle into Cost per feature rows
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="usage-mock-feature-costs-row"]').length >= 1, null, { timeout: 10_000 });
}

async function checkTextContrast(page, selector) {
  return page.evaluate(async (sel) => {
    const parseRgb = (str) => {
      const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const lum = ({ r, g, b }) => {
      const c = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
    };
    const contrast = (fg, bg) => {
      const l1 = lum(fg);
      const l2 = lum(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const sampleBorderImageFill = async (el) => {
      const bis = getComputedStyle(el).borderImageSource;
      const m = bis && bis.match(/url\(["']?([^"')]+)["']?\)/);
      if (!m) return null;
      const img = new Image();
      img.src = m[1];
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; }).catch(() => {});
      if (!img.naturalWidth || !img.naturalHeight) return null;
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(Math.floor(img.naturalWidth / 2), Math.floor(img.naturalHeight / 2), 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    };
    const effectiveBg = async (el) => {
      let cur = el;
      while (cur) {
        const cs = getComputedStyle(cur);
        const bg = parseRgb(cs.backgroundColor);
        if (bg && bg.a > 0.9) return bg;
        if (cs.borderImageSource && cs.borderImageSource !== "none" && cs.borderImageSlice.includes("fill")) {
          const sampled = await sampleBorderImageFill(cur);
          if (sampled && sampled.a > 0.9) return sampled;
        }
        cur = cur.parentElement;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    };
    const failures = [];
    for (const el of document.querySelectorAll(sel)) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const text = (el.textContent || "").trim();
      if (!text) continue;
      const fg = parseRgb(getComputedStyle(el).color);
      const bg = await effectiveBg(el);
      if (!fg || !bg) continue;
      const ratio = contrast(fg, bg);
      if (ratio < 4.5) {
        failures.push({ tag: el.tagName, cls: el.className, text: text.slice(0, 40), ratio: Number(ratio.toFixed(2)), fg: getComputedStyle(el).color, bg: `rgb(${bg.r},${bg.g},${bg.b})` });
      }
    }
    return failures;
  }, selector);
}

test("Usage mock view (final-mock dark/light/plain) matches spec, enforces honest fallbacks, contrast >= 4.5:1, and prefills Overlord without sending", { skip }, async t => {
  await ensureDist();
  const nowMs = Date.now();
  const usageFixture = makeUsageFixture(nowMs);
  const schedulerFixture = makeSchedulerFixture();
  const sentPrompts = [];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // --- 1. Dark mode (1920x1040) ---
    {
      const { page } = await openPage({
        routeHandlers: makeRoutes(usageFixture, schedulerFixture, sentPrompts),
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
        contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
        defaultTimeout: 10_000,
      });
      await openMockUsage(page, baseUrl);

      // Banner shows tightest fresh provider (Alpha weekly 14% left)
      const bannerTitle = await page.getByTestId("usage-mock-banner-title").innerText();
      assert.equal(bannerTitle.trim(), "Alpha runs out first");

      // No "Set a cap" button (no existing cap control)
      assert.equal(await page.getByRole("button", { name: /set a cap/i }).count(), 0);

      // Fresh limits sorted tightest-first; "No limit data" rows follow at bottom
      const rowProviders = await page.getByTestId("usage-mock-limit-row").evaluateAll(els =>
        els.map(e => ({ provider: e.dataset.provider, hasData: e.dataset.hasData })),
      );
      assert.equal(rowProviders[0].provider, "alpha");
      assert.equal(rowProviders[0].hasData, "true");
      assert.equal(rowProviders[rowProviders.length - 1].hasData, "false");
      assert.equal(rowProviders[rowProviders.length - 2].hasData, "false");

      // Stale (Delta) and unprobed (Epsilon) say "No limit data"
      const deltaRow = page.locator('[data-testid="usage-mock-limit-row"][data-provider="delta"]');
      assert.equal(await deltaRow.getAttribute("data-has-data"), "false");
      assert.match(await deltaRow.innerText(), /No limit data/);
      const epsRow = page.locator('[data-testid="usage-mock-limit-row"][data-provider="epsilon"]');
      assert.equal(await epsRow.getAttribute("data-has-data"), "false");
      assert.match(await epsRow.innerText(), /No limit data/);

      // Cost per feature groups SchedulerWork.spend.usd
      assert.equal((await page.getByTestId("usage-mock-feature-costs-total").innerText()).trim(), "$4.85");
      assert.equal(await page.getByTestId("usage-mock-feature-costs-row").count(), 4);

      // All projects groups across projects
      assert.equal((await page.getByTestId("usage-mock-project-costs-total").innerText()).trim(), "$6.75");
      assert.equal(await page.getByTestId("usage-mock-project-costs-row").count(), 3);

      // Wait for real local mock fonts (DotGothic16 + Plus Jakarta Sans)
      const loadedFonts = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...new Set([...document.fonts].filter(f => f.status === "loaded").map(f => f.family.replace(/"/g, "")))];
      });
      assert.ok(loadedFonts.includes("DotGothic16"), `expected DotGothic16 loaded, got ${JSON.stringify(loadedFonts)}`);
      assert.ok(loadedFonts.includes("Plus Jakarta Sans"), `expected Plus Jakarta Sans loaded, got ${JSON.stringify(loadedFonts)}`);

      // Dark contrast check
      const darkFails = await checkTextContrast(page, '.usage-mock-toolbar *, .usage-mock-banner *, .usage-mock-grid h2, .usage-mock-limit-head *, .usage-mock-limit-sub, .usage-mock-cost-label, .usage-mock-cost-value, .usage-mock-sec-total');
      assert.deepEqual(darkFails, [], `Dark contrast failures: ${JSON.stringify(darkFails)}`);

      // Screenshot dark 1920x1040
      await page.screenshot({ path: join(shotsDir, "usage-dark-1920x1040.png"), animations: "disabled" });

      // "Ask Overlord to shift work" prefills chat without sending
      const shiftBtn = page.getByTestId("usage-mock-shift-btn");
      if (await shiftBtn.isEnabled()) {
        await shiftBtn.click();
        const box = page.locator("#shell-v2-overlord-chat .composer textarea");
        await box.waitFor({ timeout: 5_000 });
        const draft = await box.inputValue();
        assert.match(draft, /Alpha/);
        assert.match(draft, /14% left/);
        assert.equal(sentPrompts.length, 0, "must never send automatically");
      }

      // Existing Usage tabs stay reachable via Model routing & More
      await page.getByTestId("usage-mock-routing").click();
      await page.getByTestId("usage-tabs").waitFor({ timeout: 10_000 });
      assert.equal(await page.getByTestId("usage-tab-routing").getAttribute("aria-selected"), "true");
      await page.getByTestId("usage-mock-more").click();
      assert.equal(await page.getByTestId("usage-tab-overview").getAttribute("aria-selected"), "true");
      await page.getByTestId("usage-mock-back").click();
      await page.getByTestId("usage-mock-banner").waitFor({ timeout: 5_000 });

      // Plain mode fallback
      await page.evaluate(() => { document.documentElement.dataset.plain = "1"; });
      await page.waitForTimeout(100);
      const plainBorder = await page.getByTestId("usage-mock-banner").evaluate(el => getComputedStyle(el).borderBottomWidth);
      assert.equal(plainBorder, "1px");
      await page.screenshot({ path: join(shotsDir, "usage-plain-1920x1040.png"), animations: "disabled" });
    }

    // --- 2. Light mode (1920x1040) ---
    {
      const { page } = await openPage({
        routeHandlers: makeRoutes(usageFixture, schedulerFixture, sentPrompts),
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
        contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "light" },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"light"}));`,
        defaultTimeout: 10_000,
      });
      await openMockUsage(page, baseUrl);
      const lightFails = await checkTextContrast(page, '.usage-mock-toolbar *, .usage-mock-banner *, .usage-mock-grid h2, .usage-mock-limit-head *, .usage-mock-limit-sub, .usage-mock-cost-label, .usage-mock-cost-value, .usage-mock-sec-total');
      assert.deepEqual(lightFails, [], `Light contrast failures: ${JSON.stringify(lightFails)}`);
      await page.screenshot({ path: join(shotsDir, "usage-light-1920x1040.png"), animations: "disabled" });
    }

    // --- 3. Skin OFF regression ---
    {
      const { page } = await openPage({
        routeHandlers: makeRoutes(usageFixture, schedulerFixture, sentPrompts),
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.removeItem("vs.skin"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
        defaultTimeout: 10_000,
      });
      await page.goto(`${baseUrl}/?demo=1&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("shell-v2-station-strip").waitFor({ timeout: 20_000 });
      await page.getByTestId("shell-v2-station-strip").locator('[data-station-id="usage"]').click();
      await page.getByTestId("usage-tabs").waitFor({ timeout: 15_000 });
      assert.equal(await page.locator('[data-view="usage-mock"]').count(), 0);
    }
  });
});
