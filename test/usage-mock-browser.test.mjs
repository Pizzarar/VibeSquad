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
      reviewMatrix: { alpha: { beta: 8, alpha: 1 } },
    },
  };
}

function makeSchedulerFixture() {
  return {
    projects: {
      vibesquad: { project: "vibesquad", held: false, waveNumber: 4, spendingLimit: { maxUsd: 500, maxTokens: 1_000_000, maxTier: "mid" }, spend: { usd: 4.85, tokens: 54_000, units: 4, minutes: 90 } },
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

/** Horizontal gap between the ink of each neighbouring glyph pair in every visible DotGothic16 text. */
async function pixelGlyphGaps(page) {
  return page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d");
    const texts = [];
    const touching = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      const text = walker.currentNode.data.trim();
      const cs = getComputedStyle(el);
      if (!text || !el.getClientRects().length || !/^"?DotGothic16/.test(cs.fontFamily)) continue;
      texts.push(text);
      ctx.font = `${cs.fontWeight} ${cs.fontSize} DotGothic16`;
      const spacing = parseFloat(cs.letterSpacing) || 0;
      const shadow = cs.textShadow === "none" ? 0 : parseFloat(cs.textShadow.replace(/^.*\)\s*/, "")) || 0;
      for (let i = 0; i < text.length - 1; i++) {
        if (/\s/.test(text[i] + text[i + 1])) continue;
        const a = ctx.measureText(text[i]);
        const b = ctx.measureText(text[i + 1]);
        const gap = a.width + spacing - a.actualBoundingBoxRight - shadow - b.actualBoundingBoxLeft;
        if (gap <= 0) touching.push({ text, pair: text[i] + text[i + 1], gap: Number(gap.toFixed(2)) });
      }
    }
    return { texts, touching };
  });
}

test("Usage mock view (final-mock dark/light/plain) matches spec, enforces honest fallbacks, contrast >= 4.5:1, and prefills Overlord without sending", { skip }, async t => {
  await ensureDist();
  const nowMs = Date.now();
  const usageFixture = { ...makeUsageFixture(nowMs), merged: { units: [{ implementerModel: "alpha-1", firstReviewVerdict: "PASS", reviewRounds: 1, fixRounds: 0, costUsd: 1 }] } };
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

      // "Set a cap" is offered, closed, and has sent nothing
      assert.equal(await page.getByRole("button", { name: /set a cap/i }).count(), 1);
      assert.equal(await page.getByTestId("usage-mock-cap").count(), 0);

      // Bars fill by what is used (86% of 25 blocks), and say both numbers
      const alphaBar = page.getByRole("progressbar", { name: "Alpha weekly" });
      assert.equal(await alphaBar.getAttribute("aria-valuenow"), "86");
      assert.equal(await alphaBar.getAttribute("aria-valuetext"), "86% used, 14% left");
      assert.equal(await alphaBar.locator(".usage-mock-seg").count(), 25);
      assert.equal(await alphaBar.locator(".usage-mock-seg.is-filled").count(), 22);

      // Fresh limits sorted tightest-first; "No limit data" rows follow at bottom
      const rowProviders = await page.getByTestId("usage-mock-limit-row").evaluateAll(els =>
        els.map(e => ({ provider: e.dataset.provider, hasData: e.dataset.hasData })),
      );
      assert.equal(rowProviders[0].provider, "alpha");
      assert.equal(rowProviders[0].hasData, "true");
      assert.equal(rowProviders[rowProviders.length - 1].hasData, "false");
      assert.equal(rowProviders[rowProviders.length - 2].hasData, "false");

      // Stale (Delta) shows last known numbers with age; unprobed (Epsilon) says "No limit data"
      const deltaRow = page.locator('[data-testid="usage-mock-limit-row"][data-provider="delta"]');
      assert.equal(await deltaRow.getAttribute("data-has-data"), "false");
      assert.equal(await deltaRow.getAttribute("data-stale"), "true");
      assert.match(await deltaRow.innerText(), /50% left.*Last known · read 2d ago/s);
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

      const pctSizes = await page.locator(".usage-mock-limit-pct").evaluateAll(els => els.map(el => getComputedStyle(el).fontSize));
      assert.ok(pctSizes.length > 0 && pctSizes.every(size => size === "24px"), `limit percentages are 24px: ${pctSizes}`);

      // Pixel-font glyphs (ink plus crispness shadow) never touch their neighbours, anywhere on screen
      const glyphs = await pixelGlyphGaps(page);
      for (const text of ["14% left", "$4.85", "Overlord"]) assert.ok(glyphs.texts.includes(text), `pixel text "${text}" was not measured: ${JSON.stringify(glyphs.texts)}`);
      assert.deepEqual(glyphs.touching, [], `Overlapping pixel glyphs: ${JSON.stringify(glyphs.touching)}`);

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
      // Who reviewed what, in plain words
      const reviews = page.getByTestId("usage-routing-matrix");
      const reviewWords = await reviews.innerText();
      assert.match(reviewWords, /9 pieces of work reviewed · 11% reviewed by the same AI family that wrote it/);
      assert.match(await reviews.locator('td[data-self="true"]').innerText(), /^1\s*same AI$/);
      assert.match(reviewWords, /Outlined cell = the same AI family wrote and reviewed the work\. Unknown = no run found for that side\./);
      assert.doesNotMatch(await reviews.evaluate(el => el.textContent), /self-review|\bunits?\b/i);
      await page.getByTestId("usage-tab-quality").click();
      assert.match(await page.getByTestId("usage-quality-note").textContent(), /fewer than \d+ pieces of work reviewed, ranked last/);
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
      await page.getByTestId("usage-mock-set-cap").click();
      await page.getByTestId("usage-mock-cap-input").fill("1");
      await page.getByTestId("usage-mock-cap-review-btn").click();
      await page.getByTestId("usage-mock-cap-confirm").waitFor();
      const lightCapFails = await checkTextContrast(page, ".usage-mock-cap *");
      assert.deepEqual(lightCapFails, [], `Light cap contrast failures: ${JSON.stringify(lightCapFails)}`);

      // Model routing stays readable in light, also while another project's numbers are still loading (never faded out)
      await page.getByTestId("usage-mock-routing").click();
      await page.getByTestId("usage-tab-routing").waitFor();
      await page.locator(".usage-mock-details .squads-dashboard").evaluate(el => el.classList.add("is-stale"));
      const faded = await page.locator(".usage-mock-details .usage-panel").evaluateAll(els => els.map(e => getComputedStyle(e).opacity));
      assert.ok(faded.length > 0 && faded.every(o => o === "1"), `Model routing panels are not faded: ${faded}`);
      const lightRoutingFails = await checkTextContrast(page, ".usage-mock-details .usage-panel *");
      assert.deepEqual(lightRoutingFails, [], `Light Model routing contrast failures: ${JSON.stringify(lightRoutingFails)}`);
    }

    // --- 3. Skin OFF regression ---
    {
      const { page } = await openPage({
        routeHandlers: makeRoutes(usageFixture, schedulerFixture, sentPrompts),
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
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

const DARK_INIT = `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`;

/** A scheduler that keeps caps the way setStudioCaps does: the posted spendingLimit replaces the whole saved one. */
function statefulScheduler(fixture) {
  const state = { posts: [], reads: 0, failRead: false, mode: "ok", gate: null };
  const handler = async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET") {
      state.reads += 1;
      if (state.failRead) return route.fulfill({ status: 503, json: { error: "scheduler is restarting" } });
      return route.fulfill({ json: { ok: true, ...structuredClone(fixture), events: [], pending: {} } });
    }
    if (path.endsWith("/scheduler/caps")) {
      const body = req.postDataJSON();
      state.posts.push(body);
      if (state.gate) await state.gate;
      if (state.mode === "refuse") return route.fulfill({ status: 403, json: { error: "scheduler requires owner" } });
      if (state.mode === "drop") return route.abort();
      fixture.projects[body.project.toLowerCase()].spendingLimit = body.spendingLimit;
      if (state.mode === "saved-then-error") return route.fulfill({ status: 503, json: { error: "effects are pending" } });
    }
    return route.fulfill({ json: { ok: true } });
  };
  return { state, handler };
}

test("Set a cap: explicit confirm, other limits kept, failures shown, removal; This week only covers real weekly figures", { skip }, async t => {
  await ensureDist();
  const scheduler = makeSchedulerFixture();
  const usage = makeUsageFixture(Date.now());
  const { state, handler } = statefulScheduler(scheduler);
  const routes = makeRoutes(usage, scheduler, []).map(([glob, h]) => (glob === "**/__vibesquad/scheduler/**" ? [glob, handler] : [glob, h]));

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: routes,
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: DARK_INIT,
      defaultTimeout: 10_000,
    });
    await openMockUsage(page, baseUrl);
    const id = name => page.getByTestId(`usage-mock-${name}`);
    const text = async name => (await id(name).innerText()).trim();
    const limit = () => scheduler.projects.vibesquad.spendingLimit;

    // Current cap, spend and other limits are shown before anything can change
    await id("set-cap").click();
    await id("cap-input").waitFor();
    assert.match(await text("cap-current"), /Current cap: \$500\..*\$4\.85.*1,000,000 tokens, mid model tier/);

    // Bad input never reaches review
    for (const bad of ["", "abc", "0", "-5", "1e3", "12,34"]) {
      await id("cap-input").fill(bad);
      await id("cap-review-btn").click();
      assert.match(await text("cap-error"), /above zero/, bad);
      assert.equal(await id("cap-review").count(), 0, bad);
    }

    // Reviewing and going back sends nothing; a cap at or below spend warns
    await id("cap-input").fill("4");
    await id("cap-input").press("Enter");
    assert.match(await text("cap-review"), /from \$500 to \$4\?.*running work will stop now/s);
    await id("cap-back").click();
    assert.equal(state.posts.length, 0);

    // Confirm posts once, and keeps the other limits
    await id("cap-input").fill("$1,250.50");
    await id("cap-review-btn").click();
    assert.match(await text("cap-review"), /from \$500 to \$1,250\.50\?/);
    assert.equal(state.posts.length, 0, "review alone must not send");
    const capFails = await checkTextContrast(page, ".usage-mock-cap *");
    assert.deepEqual(capFails, []);
    await page.screenshot({ path: join(shotsDir, "usage-cap-review-1920x1040.png"), animations: "disabled" });
    let open;
    state.gate = new Promise(res => { open = res; });
    await id("cap-confirm").evaluate(b => { b.click(); b.click(); });
    await page.waitForFunction(() => document.querySelector('[data-testid="usage-mock-cap-confirm"]')?.disabled);
    open();
    state.gate = null;
    await page.getByText("VibeSquad is now capped at $1,250.50.").waitFor();
    assert.equal(state.posts.length, 1, "double click sends once");
    assert.deepEqual(state.posts[0].spendingLimit, { maxTokens: 1_000_000, maxTier: "mid", maxUsd: 1250.5 });
    assert.equal(state.posts[0].project, "vibesquad");
    assert.ok(state.posts[0].idempotencyKey);
    assert.match(await text("cap-current"), /Current cap: \$1,250\.50\./);

    // Refused, dropped, and saved-but-errored writes are each reported as what they are
    const attempt = async (amount, mode) => {
      state.mode = mode;
      await id("cap-input").fill(amount);
      await id("cap-review-btn").click();
      await id("cap-confirm").click();
      await id("cap-error").waitFor();
      return text("cap-error");
    };
    assert.match(await attempt("600", "refuse"), /not saved: scheduler requires owner\. It is still \$1,250\.50/);
    await id("cap-back").click();
    assert.match(await attempt("600", "drop"), /not saved: .*It is still \$1,250\.50/);
    await id("cap-back").click();
    assert.equal(limit().maxUsd, 1250.5);
    assert.match(await attempt("700", "saved-then-error"), /It was saved, but.*effects are pending/);
    assert.match(await text("cap-current"), /Current cap: \$700\./);
    state.mode = "ok";

    // An edit made elsewhere, or an unreadable current cap, stops the save before it is sent
    let sent = state.posts.length;
    await id("cap-input").fill("800");
    await id("cap-review-btn").click();
    scheduler.projects.vibesquad.spendingLimit = { maxUsd: 650, maxTokens: 9, maxTier: "mid" };
    await id("cap-confirm").click();
    await id("cap-error").waitFor();
    assert.match(await text("cap-error"), /Nothing was changed.*now \$650/);
    await id("cap-input").fill("800");
    await id("cap-review-btn").click();
    state.failRead = true;
    await id("cap-confirm").click();
    await id("cap-error").waitFor();
    assert.match(await text("cap-error"), /Nothing was changed.*scheduler is restarting/);
    state.failRead = false;
    assert.equal(state.posts.length, sent);
    await id("cap-back").click();

    // Removing drops only the dollar cap, and also needs the confirm
    await id("cap-remove").click();
    assert.match(await text("cap-review"), /Remove the \$650 cap/);
    assert.equal(state.posts.length, sent);
    await id("cap-confirm").click();
    await page.getByText("The dollar cap on VibeSquad is removed.").waitFor();
    assert.deepEqual(limit(), { maxTokens: 9, maxTier: "mid" });
    assert.match(await text("cap-current"), /No dollar cap is set/);
    assert.equal(await id("cap-remove").count(), 0);

    // Escape closes and returns focus to the button
    await id("cap-input").press("Escape");
    assert.equal(await id("cap").count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "usage-mock-set-cap");

    // A failed first read offers a retry, never a form over an unknown cap
    state.failRead = true;
    await id("set-cap").click();
    await id("cap-retry").waitFor();
    assert.match(await text("cap-error"), /Could not read the current cap: scheduler is restarting/);
    assert.equal(await id("cap-input").count(), 0);
    state.failRead = false;
    await id("cap-retry").click();
    await id("cap-input").waitFor();
    await id("cap-close").click();

    // This week swaps in the provider figures; Cost per feature keeps its all-time total and says so
    assert.equal(await text("feature-costs-period"), "All time");
    assert.equal(await text("project-costs-period"), "All time");
    await id("period").selectOption("week");
    assert.equal(await text("week-costs-total"), "$19.60");
    assert.equal(await id("week-costs-row").count(), 4);
    assert.match(await text("week-costs-period"), /Last 7 days, all projects/);
    assert.equal(await id("project-costs").count(), 0);
    assert.equal(await text("feature-costs-period"), "All time");
    assert.equal(await text("feature-costs-total"), "$4.85");
    await page.screenshot({ path: join(shotsDir, "usage-week-1920x1040.png"), animations: "disabled" });

    // 320px: the phone shell's Usage view, cap panel open; nothing is wider than its window
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(`${baseUrl}/?demo=1&riff=1&team=vibesquad&usage=1`, { waitUntil: "domcontentloaded" });
    await id("set-cap").click();
    await id("cap-input").waitFor();
    await page.screenshot({ path: join(shotsDir, "usage-320.png"), animations: "disabled" });
    const wide = await page.locator('[data-view="usage-mock"]').evaluate(el => {
      const right = el.getBoundingClientRect().right + 1;
      return [...el.querySelectorAll("*")].filter(c => c.getBoundingClientRect().right > right).map(c => c.className);
    });
    assert.deepEqual(wide, []);
  });

  // No weekly source in the feed: the choice is not offered at all
  for (const p of usage.providers) delete p.spend7dUsd;
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: routes,
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: DARK_INIT,
      defaultTimeout: 10_000,
    });
    await openMockUsage(page, baseUrl);
    assert.equal(await page.getByTestId("usage-mock-period").count(), 0);
  });
});

test("hub234: Set a cap stays off until a project is picked by filter or URL", { skip }, async t => {
  await ensureDist();
  const scheduler = makeSchedulerFixture();
  const routes = makeRoutes(makeUsageFixture(Date.now()), scheduler, []);
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: routes,
      url: `${baseUrl}/?demo=1&riff=1&usage=1`,
      contextOptions: { viewport: { width: 320, height: 800 }, colorScheme: "dark" },
      initScript: DARK_INIT,
      defaultTimeout: 10_000,
    });
    const id = name => page.getByTestId(`usage-mock-${name}`);
    await id("set-cap").waitFor();
    // The phone shell may add ?team= itself; the page under test is one without it.
    await page.evaluate(() => { const u = new URL(location.href); u.searchParams.delete("team"); history.replaceState(history.state, "", u); });
    await id("squad-select").selectOption("pixelforge");
    await id("set-cap").click();
    await id("cap").waitFor();
    assert.match(await id("cap").innerText(), /Spending cap for Pixel ?forge/i);
    await id("squad-select").selectOption("");
    await id("cap").waitFor({ state: "detached" });
    assert.equal(await id("set-cap").isDisabled(), true, "All squads and no ?team= must not guess a project");
    assert.equal(await id("set-cap").getAttribute("aria-expanded"), "false");
    assert.equal((await id("cap-hint").innerText()).trim(), "Pick a project first");
    const wide = await page.locator('[data-view="usage-mock"]').evaluate(el => {
      const right = el.getBoundingClientRect().right + 1;
      return [...el.querySelectorAll("*")].filter(c => c.getBoundingClientRect().right > right).map(c => c.className);
    });
    assert.deepEqual(wide, []);
    assert.deepEqual(await checkTextContrast(page, '[data-testid="usage-mock-cap-hint"], [data-testid="usage-mock-set-cap"]'), []);
    await page.screenshot({ path: join(shotsDir, "usage-cap-off-320.png"), animations: "disabled" });

    // A project in the URL is a choice too.
    await page.goto(`${baseUrl}/?demo=1&riff=1&team=vibesquad&usage=1`, { waitUntil: "domcontentloaded" });
    await id("set-cap").waitFor();
    assert.equal(await id("set-cap").isDisabled(), false);
    assert.equal(await id("cap-hint").count(), 0);
    await id("set-cap").click();
    assert.match(await id("cap").innerText(), /Spending cap for VibeSquad/i);
  });
});

test("hub234: Escape while a cap is saving closes nothing; the result still shows, then Escape closes the panel", { skip }, async t => {
  await ensureDist();
  const scheduler = makeSchedulerFixture();
  const { state, handler } = statefulScheduler(scheduler);
  const routes = makeRoutes(makeUsageFixture(Date.now()), scheduler, []).map(([glob, h]) => (glob === "**/__vibesquad/scheduler/**" ? [glob, handler] : [glob, h]));
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    // The phone's Usage page is the parent that closes on Escape.
    const { page } = await openPage({
      routeHandlers: routes,
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad&usage=1`,
      contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: "dark" },
      initScript: DARK_INIT,
      defaultTimeout: 10_000,
    });
    const id = name => page.getByTestId(`usage-mock-${name}`);
    await id("set-cap").click();
    for (const [amount, mode, result] of [["600", "refuse", /not saved: scheduler requires owner/], ["700", "ok", /now capped at \$700/]]) {
      state.mode = mode;
      await id("cap-input").fill(amount);
      await id("cap-review-btn").click();
      let open;
      state.gate = new Promise(res => { open = res; });
      const sent = state.posts.length;
      await id("cap-confirm").focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector('[data-testid="usage-mock-cap-confirm"]')?.disabled);
      await page.waitForTimeout(100); // the browser drops focus from a disabled button a frame later
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      assert.equal(await page.getByTestId("phone-usage-view").count(), 1, "the parent stays open during the save");
      assert.equal(await id("cap").count(), 1, "the panel stays open during the save");
      open();
      state.gate = null;
      await page.waitForFunction(() => document.querySelector('[data-testid="usage-mock-cap"]')?.getAttribute("aria-busy") === "false");
      assert.match(await id("cap").innerText(), result);
      assert.equal(state.posts.length, sent + 1);
      if (mode === "refuse") await id("cap-back").click();
    }
    await page.keyboard.press("Escape");
    await id("cap").waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("phone-usage-view").count(), 1, "that Escape belonged to the panel alone");
    // The phone shows the same review table and keeps its words, also with the new look on
    await id("routing").click();
    const reviews = page.getByTestId("usage-routing-matrix");
    await reviews.waitFor();
    assert.match(await reviews.innerText(), /9 reviewed units · 11% self-review/);
    assert.match(await reviews.locator('td[data-self="true"]').textContent(), /^1\s*self-review$/); // CSS hides the word at this width
  });
});

/** The new look with two projects in the registry, so a switch has somewhere to go. */
function twoProjectRoutes() {
  const registry = structuredClone(TEAMS_REGISTRY);
  registry.teams.push({ ...structuredClone(registry.teams[0]), id: "pixelforge", name: "PixelForge", paths: ["PixelForge"], lanes: [{ id: "main", name: "Main", paths: ["PixelForge"] }] });
  return makeRoutes(makeUsageFixture(Date.now()), makeSchedulerFixture(), [])
    .map(([glob, h]) => (glob === "**/api/teams" ? [glob, route => route.fulfill({ json: registry })] : [glob, h]));
}

const headerProject = async page => (await page.getByTestId("shell-v2-project").innerText()).trim();
const openUsageTab = async page => {
  await page.getByTestId("shell-v2-station-strip").locator('[data-station-id="usage"] button').click();
  await page.locator('[data-view="usage-mock"]').waitFor();
  await page.getByTestId("usage-mock-set-cap").waitFor();
};
const pickHeaderProject = async (page, name) => {
  await page.getByTestId("shell-v2-project-switcher").click();
  await page.locator("#shell-v2-mock-project-list").getByRole("button", { name, exact: true }).click();
  await page.waitForFunction(want => document.querySelector('[data-testid="shell-v2-project"]')?.textContent?.trim() === want, name);
};
/** "Set a cap" is on, and its panel names this project. Leaves the panel closed. */
async function assertCapFor(page, name) {
  const cap = page.getByTestId("usage-mock-set-cap");
  assert.equal(await cap.isDisabled(), false, `Set a cap is on for ${name}`);
  assert.equal(await page.getByTestId("usage-mock-cap-hint").count(), 0);
  await cap.click();
  assert.equal((await page.getByTestId("usage-mock-cap").getByRole("heading").innerText()).trim().toLowerCase(), `spending cap for ${name}`.toLowerCase());
  await cap.click();
  await page.getByTestId("usage-mock-cap").waitFor({ state: "detached" });
}
async function assertCapOff(page) {
  assert.equal(await page.getByTestId("usage-mock-set-cap").isDisabled(), true);
  assert.equal((await page.getByTestId("usage-mock-cap-hint").innerText()).trim(), "Pick a project first");
}
/** One line, inside its 34px bar, under the title bar and above the banner; nothing in it overlaps or is cut off. */
async function assertToolbarOneLine(page, label) {
  await page.evaluate(() => document.fonts.ready);
  const got = await page.evaluate(() => {
    const visible = [...document.querySelectorAll('[data-testid="shell-v2-station-subbar"]')].find(el => el.getClientRects().length);
    const box = el => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; };
    const controls = [...visible.querySelectorAll("button, select, .usage-mock-toolbar-note")].filter(el => el.getClientRects().length)
      .map(el => ({ text: el.tagName === "SELECT" ? el.getAttribute("aria-label") : el.textContent.trim(), cut: el.tagName !== "SELECT" && el.scrollWidth > el.clientWidth + 1, ...box(el) }));
    return {
      bar: box(visible), controls,
      ramp: box(visible.parentElement.querySelector('[data-testid="shell-v2-station-ramp"]')),
      banner: box(document.querySelector('[data-testid="usage-mock-banner"]')),
    };
  });
  const { bar, ramp, banner, controls } = got;
  const problems = [];
  if (bar.b - bar.t > 35) problems.push(`bar is ${bar.b - bar.t}px tall`);
  if (ramp.b > bar.t + 0.5) problems.push("title bar overlaps the toolbar");
  if (banner.t < bar.b - 0.5) problems.push("banner overlaps the toolbar");
  controls.sort((a, b) => a.l - b.l).forEach((c, i) => {
    if (c.t < bar.t - 0.5 || c.b > bar.b + 0.5 || c.l < bar.l - 0.5 || c.r > bar.r + 0.5) problems.push(`"${c.text}" leaves the bar`);
    if (c.cut) problems.push(`"${c.text}" is cut off`);
    if (i && c.l < controls[i - 1].r - 0.5) problems.push(`"${c.text}" overlaps "${controls[i - 1].text}"`);
  });
  assert.deepEqual(problems, [], `${label}: ${JSON.stringify(got)}`);
}

for (const [width, height] of [[1440, 900], [1920, 1080]]) {
  test(`hub240: Set a cap follows the header's project from Decide and Home, on a one-line toolbar (${width}x${height})`, { skip }, async t => {
    await ensureDist();
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        routeHandlers: twoProjectRoutes(),
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
        contextOptions: { viewport: { width, height }, colorScheme: "dark" },
        initScript: DARK_INIT,
        defaultTimeout: 10_000,
      });
      const shot = name => page.screenshot({ path: join(shotsDir, `hub240-${name}-${width}x${height}.png`), animations: "disabled" });
      const urlTeam = () => new URL(page.url()).searchParams.get("team");
      await page.getByTestId("shell-v2-station-strip").waitFor({ timeout: 20_000 });

      // Decide drops ?team= while the header still names the project
      await page.locator(".shell-v2-mock-decide button").first().click();
      await page.waitForFunction(() => !new URLSearchParams(location.search).get("team"));
      assert.equal(await headerProject(page), "VibeSquad");
      await openUsageTab(page);
      assert.equal(urlTeam(), "vibesquad");
      await assertCapFor(page, "VibeSquad");
      await assertToolbarOneLine(page, "enabled");
      await shot("decide-usage");

      // Another project in the header moves the cap with it
      await pickHeaderProject(page, "PixelForge");
      await openUsageTab(page);
      await assertCapFor(page, "PixelForge");

      // Home is every project: nothing is guessed, and the page's own filter is a choice
      await page.getByTestId("shell-v2-wordmark").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-project"]')?.textContent?.trim() === "All projects");
      await openUsageTab(page);
      assert.equal(await headerProject(page), "All projects");
      await assertCapOff(page);
      await assertToolbarOneLine(page, "disabled");
      await shot("home-usage-no-project");
      await page.getByTestId("usage-mock-squad-select").selectOption("pixelforge");
      await assertCapFor(page, "PixelForge");
      await assertToolbarOneLine(page, "filter picked");

      // Home, then a project in the header: the header's project wins over a filter left from before
      await pickHeaderProject(page, "VibeSquad");
      await openUsageTab(page);
      await assertCapFor(page, "VibeSquad");
      await assertToolbarOneLine(page, "from Home");
      await shot("home-usage");
    });
  });
}

test("Usage on a mixed night (1440x900): used-up plans fold, room to use is named, long cost lists open, Escape leaves details", { skip }, async t => {
  await ensureDist();
  const now = Date.now();
  const checkedAt = new Date(now - 5 * 60_000).toISOString();
  const inH = h => new Date(now + h * 3600_000).toISOString();
  const usage = makeUsageFixture(now);
  const provider = (id, label, limits) => ({ ...usage.providers[0], id, label, limits: limits.map(([window, usedPct, h]) => ({ provider: id, window, usedPct, resetsAt: inH(h), checkedAt })) });
  usage.providers = [
    provider("alpha", "Alpha", [["weekly", 31, 4.2]]),
    provider("beta", "Beta", [["weekly", 97, 67]]),
    provider("gamma", "Gamma", [["5h", 0, 4.6], ["monthly", 97, 500], ["weekly", 100, 93]]),
    provider("delta", "Delta", [["5h", 2, 3.9], ["weekly", 11, 142]]),
  ];
  usage.merged = { units: Array.from({ length: 12 }, (_, i) => ({ squad: "vibesquad", unit: `u-${i}`, subject: `Merge u-${i}: finished feature number ${i + 1} (@usa)`, costUsd: 12 - i, mergedAtMs: now - (i < 3 ? 1 : 20) * 86400_000 })) };
  const scheduler = makeSchedulerFixture();
  scheduler.work = scheduler.work.map(({ spend: _spend, ...w }) => w);
  let schedulerDown = true;
  let usageDown = true;
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ...makeRoutes(usage, scheduler, []),
        ["**/__vibesquad/providers/usage*", route => usageDown ? route.fulfill({ status: 500, json: { error: "ledger busy" } }) : route.fulfill({ json: usage })],
        ["**/__vibesquad/scheduler/status*", route => schedulerDown ? route.fulfill({ status: 503, json: { error: "scheduler is starting" } }) : route.fulfill({ json: { ok: true, ...scheduler } })],
      ],
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });
    const id = name => page.getByTestId(`usage-mock-${name}`);
    await page.getByTestId("shell-v2-station-strip").locator('[data-station-id="usage"]').click();
    await id("retry").waitFor();
    assert.match(await page.locator('[data-view="usage-mock-empty"]').innerText(), /Usage could not be read/);
    usageDown = false;
    await id("retry").click();
    await id("banner-title").waitFor();
    assert.equal(await id("banner-title").innerText(), "Beta runs out first");
    assert.match(await id("banner").innerText(), /Used up: Gamma \(back /);
    assert.match(await id("banner-tip").innerText(), /^Use Alpha now: 69% left, and it resets in 4h \d+m \(/);
    const gamma = page.locator('[data-testid="usage-mock-limit-row"][data-provider="gamma"]');
    assert.equal(await gamma.count(), 1);
    assert.match(await gamma.innerText(), /0% left[\s\S]*Also waiting on this: monthly 3% left, 5-hour 100% left/);

    // Feature costs come from the finished-work records while the project's own records carry none.
    assert.match(await id("feature-costs-period").innerText(), /^Finished work$/);
    assert.equal(await id("feature-costs-row").count(), 7);
    await id("feature-costs-toggle").click();
    assert.equal(await id("feature-costs-row").count(), 12);
    await id("feature-costs-toggle").click();
    assert.match(await id("project-costs").innerText(), /Could not read project costs: scheduler is starting/);
    schedulerDown = false;
    await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
    await page.screenshot({ path: join(shotsDir, "usage-tonight-1440x900.png"), animations: "disabled" });
    assert.deepEqual(await checkTextContrast(page, ".usage-mock-banner *, .usage-mock-limit-sub, .usage-mock-more-rows"), []);
    await id("period").selectOption("week");
    assert.equal(await id("feature-costs-row").count(), 3);
    assert.equal(await id("feature-costs-total").innerText(), "$33.00");

    await id("more").click();
    await id("details").waitFor();
    await page.keyboard.press("Escape");
    await id("banner").waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "usage-mock-more");
    const over = await page.locator(".usage-mock").evaluate(el => el.scrollWidth - el.clientWidth);
    assert.ok(over <= 0, `sideways overflow ${over}`);
  });
});

test("Usage right after a restart: real limits show while the costs are still being added up", { skip }, async t => {
  await ensureDist();
  const usage = makeUsageFixture(Date.now());
  let answer;
  const held = new Promise(res => { answer = res; });
  let limitsDown = true;
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const open = viewport => openPage({
      routeHandlers: [
        ...makeRoutes(usage, makeSchedulerFixture(), []),
        ["**/__vibesquad/providers/usage", async route => { const reply = await held; await route.fulfill(reply); }],
        ["**/__vibesquad/providers/usage-limits", route => limitsDown ? route.fulfill({ status: 500, json: { error: "busy" } }) : route.fulfill({ json: { costsPending: true, providers: usage.providers, creditThresholdUsd: 10 } })],
      ],
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      contextOptions: { viewport, colorScheme: "dark" },
      initScript: DARK_INIT,
      defaultTimeout: 10_000,
    });
    const tab = page => page.getByTestId("shell-v2-station-strip").locator('[data-station-id="usage"] button').click();

    // No limits either: the page keeps saying it is reading
    const { page: bare } = await open({ width: 1440, height: 900 });
    await tab(bare);
    await bare.locator('[data-view="usage-mock-empty"]').getByText("Reading usage…").waitFor();
    await bare.close();

    limitsDown = false;
    const { page } = await open({ width: 1440, height: 900 });
    await tab(page);
    const quick = page.locator('[data-view="usage-mock-limits-only"]');
    await quick.waitFor();
    assert.match(await quick.innerText(), /Still adding up the costs/i);
    const rows = () => page.getByTestId("usage-mock-limit-row").allInnerTexts();
    const early = await rows();
    assert.ok(early.some(r => /Alpha[\s\S]*14% left/.test(r)), early.join(" | "));
    assert.doesNotMatch(await quick.innerText(), /\$/, "no made-up spending");
    await page.screenshot({ path: join(shotsDir, "usage-limits-first.png"), animations: "disabled" });

    answer({ json: usage });
    await page.locator('[data-view="usage-mock"]').waitFor();
    assert.deepEqual(await rows(), early, "the full answer shows the same limits");
    assert.equal(await quick.count(), 0);
  });
});

test("Usage for a view-only visitor: spending says it is the owner's, never token instructions", { skip }, async t => {
  await ensureDist();
  const refusal = { status: 403, json: { readOnly: true, error: "read-only: this loopback request has no VibeSquad local token. Send the x-vibesquad-token header from ~/.vibesquad/local-token." } };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [...makeRoutes(makeUsageFixture(Date.now()), makeSchedulerFixture(), []), ["**/__vibesquad/scheduler/**", route => route.fulfill(refusal)]],
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: DARK_INIT,
      defaultTimeout: 10_000,
    });
    await openUsageTab(page);
    const view = page.locator('[data-view="usage-mock"]');
    await view.getByText("Only the owner can see this.").nth(1).waitFor(); // cost per feature, all projects
    await page.getByTestId("usage-mock-set-cap").click();
    await page.getByTestId("usage-mock-cap").getByText("Only the owner can see this.").waitFor();
    assert.doesNotMatch(await view.innerText(), /token|loopback|Could not read|\.\./i);
    await page.screenshot({ path: join(shotsDir, "usage-view-only.png"), animations: "disabled" });
  });
});

test("idea-2651: Savings cards keep subgrid value alignment and keep '100 LOC' together across themes and 150px/240px tracks", { skip }, async t => {
  await ensureDist();
  const usage = {
    ...makeUsageFixture(Date.now()),
    savings: {
      routingSavingsUsd: 12.34,
      soloOpusBaselineUsd: 40.5,
      actualCostUsd: 28.16,
      routingSavingsPct: 0.305,
      contextSavingsTokens: 120_000,
      monolithicBaselineTokens: 300_000,
      parallelSpeedup: 2.4,
      totalLocChanged: 4200,
      costPer100Loc: 0.67,
      costPerMergedUnit: 3.12,
    },
    merged: { units: [], perLane: [], totalUnits: 9, fixedAfterMerge: 1, firstTryPassRate: 0.78, knownReviewUnits: 9 },
  };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const cases = [
      { label: "boring-dark-240", vibe: "boring", theme: "dark", width: 1440, force150: false },
      { label: "boring-dark-150", vibe: "boring", theme: "dark", width: 1440, force150: true },
      { label: "boring-light-240", vibe: "boring", theme: "light", width: 1440, force150: false },
      { label: "classic-light-150", vibe: "", theme: "light", width: 900, force150: false },
    ];
    const { page } = await openPage({
      routeHandlers: makeRoutes(usage, makeSchedulerFixture(), []),
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });
    await page.goto(`${baseUrl}/?demo=1&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("shell-v2-station-strip").waitFor({ timeout: 20_000 });
    await page.getByTestId("shell-v2-station-strip").locator('[data-station-id="usage"]').click();
    await page.getByTestId("usage-tab-cost").click();
    const collapse = page.getByTestId("usage-workflows-collapse");
    await collapse.waitFor({ timeout: 15_000 });
    const isOpen = await collapse.evaluate(el => el.tagName !== "DETAILS" || el.open);
    if (!isOpen) await collapse.locator("summary").first().click();
    const grid = page.locator(".usage-saving-cards");
    await grid.waitFor({ timeout: 10_000 });
    for (const c of cases) {
      await page.setViewportSize({ width: c.width, height: 900 });
      await page.evaluate(({ vibe, theme, force150 }) => {
        if (vibe) document.documentElement.dataset.vibe = vibe;
        else delete document.documentElement.dataset.vibe;
        document.documentElement.dataset.theme = theme;
        const el = document.querySelector(".usage-saving-cards");
        if (el) el.style.gridTemplateColumns = force150 ? "repeat(auto-fit, minmax(150px, 1fr))" : "";
      }, c);
      await page.waitForTimeout(50);
      const metrics = await grid.evaluate(el => {
        const cards = [...el.querySelectorAll(".usage-saving-card")];
        const rows = new Map();
        for (const card of cards) {
          const rect = card.getBoundingClientRect();
          const valRect = card.querySelector(".usage-cohort-value").getBoundingClientRect();
          const rowKey = Math.round(rect.top);
          if (!rows.has(rowKey)) rows.set(rowKey, []);
          rows.get(rowKey).push({ testid: card.dataset.testid, top: Math.round(rect.top), valTop: Math.round(valRect.top), width: Math.round(rect.width) });
        }
        const locLabel = el.querySelector('[data-testid="usage-saving-loc"] .usage-cohort-label');
        const txt = locLabel.textContent || "";
        const idx = txt.indexOf("100");
        const range = document.createRange();
        let lineCount = 0;
        let sameLine = false;
        if (idx >= 0 && locLabel.firstChild) {
          range.setStart(locLabel.firstChild, idx);
          range.setEnd(locLabel.firstChild, idx + 7); // "100\u00a0LOC"
          const rects = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
          lineCount = rects.length;
          sameLine = rects.length === 1 || rects.every(r => Math.abs(r.top - rects[0].top) <= 2);
        }
        const templateRows = getComputedStyle(cards[0]).gridTemplateRows;
        return { rows: [...rows.values()], lineCount, sameLine, templateRows, count: cards.length };
      });
      assert.equal(metrics.count, 5, `${c.label}: expected 5 savings cards`);
      assert.equal(metrics.sameLine, true, `${c.label}: "100 LOC" split across lines (${metrics.lineCount} rects)`);
      for (const row of metrics.rows) {
        if (row.length < 2) continue;
        const tops = row.map(r => r.valTop);
        const spread = Math.max(...tops) - Math.min(...tops);
        assert.ok(spread <= 1, `${c.label}: subgrid value top misalignment ${spread}px: ${JSON.stringify(row)}`);
      }
    }
    await page.close();
  });
});
