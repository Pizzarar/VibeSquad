import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36";

function futureIso(hours) {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

function baseRoutes(getPayload) {
  return [
    ["**/api/teams", (r) => r.fulfill({ json: TEAMS_REGISTRY })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, localAccess: "owner" } })],
    ["**/__vibesquad/providers/quota-alerts", (r) => r.fulfill({ json: getPayload() })],
    ["**/__vibesquad/providers/usage-limits*", (r) => r.fulfill({ json: { ok: true, providers: [], limits: [] } })],
    ["**/__vibesquad/providers/usage*", (r) => r.fulfill({ json: { ok: true, providers: [], limits: [], lanes: [], byRole: [], quotaAlerts: getPayload().quotaAlerts } })],
    ["**/api/auth/status", (r) => r.fulfill({ json: { hostLabel: "Home PC", headless: false, restartRequest: null } })],
    ["**/__vibesquad/proposals/find*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: { projects: {}, work: [] } })],
    ["**/__vibesquad/decisions*", (r) => r.fulfill({ json: { ok: true, items: [], count: 0, agentsOk: true } })],
  ];
}

for (const vp of [{ width: 320, height: 640 }, { width: 360, height: 640 }, { width: 390, height: 844 }]) {
  const tag = `${vp.width}x${vp.height}`;

  test(`phone ${tag}: early warnings show no top row, badge on ⋯ and Usage item, open full Usage list`, { skip, timeout: 120_000 }, async (t) => {
    const resetsAt = futureIso(10);
    const payload = {
      quotaAlerts: [
        { provider: "claude", window: "5h", usedPct: 95, resetsAt },
      ],
      tripwireAlerts: [
        { key: `gemini|weekly|${resetsAt}|burn`, kind: "burn", text: "Gemini weekly burning fast: 7.7%/hr avg · 45% used" },
        { key: "wow|2026-W52|tokensPerUnit", kind: "wow", text: "Week over week: tokens per merged unit +49%" },
      ],
    };
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
        initScript: 'localStorage.setItem("vs.vibePicked", "1");',
        contextOptions: { viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
        routeHandlers: baseRoutes(() => payload),
      });
      await page.getByTestId("phone-cockpit").waitFor();
      const badge = page.getByTestId("phone-more-warn-badge");
      await badge.waitFor();
      assert.equal(await page.getByTestId("phone-quota-strip").count(), 0, "no permanent top row for early warnings");
      assert.equal(await badge.innerText(), "⚠3");
      const badgeMetrics = await badge.evaluate((el) => {
        const fs = parseFloat(getComputedStyle(el).fontSize);
        const r = el.getBoundingClientRect();
        return { fontSize: fs, left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: window.innerWidth };
      });
      assert.ok(badgeMetrics.fontSize >= 11, `expected phone-more-warn-badge font-size >= 11px, got ${badgeMetrics.fontSize}`);
      assert.ok(badgeMetrics.right <= vp.width, `expected phone-more-warn-badge right (${badgeMetrics.right}) <= viewport width (${vp.width})`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.equal(overflow, 0, `no horizontal overflow at ${tag}`);

      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-drawer").waitFor();
      const usageBtn = page.getByTestId("phone-usage-btn");
      const usageBadge = page.getByTestId("phone-usage-warn-badge");
      assert.equal(await usageBadge.innerText(), "⚠ 3");
      const usageBadgeMetrics = await usageBadge.evaluate((el) => {
        const fs = parseFloat(getComputedStyle(el).fontSize);
        const r = el.getBoundingClientRect();
        return { fontSize: fs, right: r.right };
      });
      assert.ok(usageBadgeMetrics.fontSize >= 11, `expected phone-usage-warn-badge font-size >= 11px, got ${usageBadgeMetrics.fontSize}`);
      assert.ok(usageBadgeMetrics.right <= vp.width, `expected phone-usage-warn-badge right (${usageBadgeMetrics.right}) <= viewport width (${vp.width})`);
      await usageBtn.tap();

      const usage = page.getByTestId("phone-usage-view");
      await usage.waitFor();
      const items = usage.locator('[data-testid="quota-alert"], [data-testid="tripwire-alert"]');
      await items.first().waitFor();
      assert.equal(await items.count(), 3);
      assert.match(await usage.innerText(), /Gemini weekly burning fast/);
    });
  });

  test(`phone ${tag}: stopped row has >=44px X, dismiss persists across % change & reload, escalation re-shows`, { skip, timeout: 120_000 }, async (t) => {
    const resetsAt = futureIso(6);
    let payload = {
      quotaAlerts: [
        { provider: "claude", window: "5h", usedPct: 100, resetsAt },
        { provider: "gemini", window: "weekly", usedPct: 95, resetsAt },
      ],
      tripwireAlerts: [],
    };
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
        initScript: 'localStorage.setItem("vs.vibePicked", "1");',
        contextOptions: { viewport: vp, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
        routeHandlers: baseRoutes(() => payload),
      });
      await page.getByTestId("phone-cockpit").waitFor();
      await page.getByTestId("phone-quota-strip").waitFor();
      // Stopped shows in strip (1 stopped); warning shows in ⋯ badge (1 warning).
      assert.equal(await page.getByTestId("phone-quota-more").count(), 0);
      assert.equal(await page.getByTestId("phone-more-warn-badge").innerText(), "⚠1");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);

      const dismissBtn = page.getByTestId("phone-quota-dismiss");
      const box = await dismissBtn.boundingBox();
      assert.ok(box && box.width >= 44 && box.height >= 44, `dismiss X must be >=44x44, got ${JSON.stringify(box)}`);

      // Dismiss the stopped Claude row; warning badge on ⋯ stays intact.
      await dismissBtn.tap();
      await page.getByTestId("phone-quota-strip").waitFor({ state: "detached" });
      assert.equal(await page.getByTestId("phone-more-warn-badge").innerText(), "⚠1");

      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("vs.phoneQuotaAlert.dismissed") || "{}"));
      assert.ok(typeof stored["claude|5h|stopped"] === "number" && stored["claude|5h|stopped"] > Date.now(), `expected provider|window|level expiry key, got ${JSON.stringify(stored)}`);

      // Change the percentage (and shift resetsAt slightly) + reload: dismissal must survive.
      payload = {
        quotaAlerts: [
          { provider: "claude", window: "5h", usedPct: 102, resetsAt: futureIso(7) },
          { provider: "gemini", window: "weekly", usedPct: 97, resetsAt },
        ],
        tripwireAlerts: [],
      };
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor();
      await page.getByTestId("phone-more-warn-badge").waitFor();
      assert.equal(await page.getByTestId("phone-quota-strip").count(), 0, "dismissed stopped alert stays hidden after % change and reload");

      // Dismiss the Gemini warning inside Usage, change % -> stays dismissed; escalate Gemini warning -> stopped -> row shows!
      await page.getByTestId("phone-more").tap();
      await page.getByTestId("phone-usage-btn").tap();
      const usage = page.getByTestId("phone-usage-view");
      await usage.waitFor();
      await usage.getByTestId("quota-alert-dismiss").click();
      await usage.getByTestId("phone-usage-back").click();
      await page.waitForTimeout(100);
      assert.equal(await page.getByTestId("phone-more-warn-badge").count(), 0, "dismissed warning removed from ⋯ badge");

      payload = {
        quotaAlerts: [
          { provider: "claude", window: "5h", usedPct: 102, resetsAt: futureIso(7) },
          { provider: "gemini", window: "weekly", usedPct: 99, resetsAt },
        ],
        tripwireAlerts: [],
      };
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-cockpit").waitFor();
      await page.waitForTimeout(250);
      assert.equal(await page.getByTestId("phone-more-warn-badge").count(), 0, "warning stays dismissed after % change");
      assert.equal(await page.getByTestId("phone-quota-strip").count(), 0);

      // Escalate gemini weekly warning -> stopped (100%): must re-appear as top row!
      payload = {
        quotaAlerts: [
          { provider: "claude", window: "5h", usedPct: 102, resetsAt: futureIso(7) },
          { provider: "gemini", window: "weekly", usedPct: 100, resetsAt },
        ],
        tripwireAlerts: [],
      };
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("phone-quota-strip").waitFor();
      assert.match(await page.getByTestId("phone-quota-trigger").innerText(), /Gemini weekly: 0% left/);
    });
  });
}

test("phone: blocked/capped level field also shows top row even below 100%", { skip, timeout: 120_000 }, async (t) => {
  const payload = {
    quotaAlerts: [{ provider: "codex", window: "5h", usedPct: 99, resetsAt: futureIso(2), level: "blocked" }],
    tripwireAlerts: [],
  };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      initScript: 'localStorage.setItem("vs.vibePicked", "1");',
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
      routeHandlers: baseRoutes(() => payload),
    });
    await page.getByTestId("phone-quota-strip").waitFor();
    assert.match(await page.getByTestId("phone-quota-trigger").innerText(), /Codex 5h:/);
    assert.equal(await page.getByTestId("phone-more-warn-badge").count(), 0);
  });
});

test("desktop 1280x800: unchanged (warnings and stopped still appear in desktop banner)", { skip, timeout: 120_000 }, async (t) => {
  const resetsAt = futureIso(3);
  const payload = {
    quotaAlerts: [
      { provider: "claude", window: "5h", usedPct: 95, resetsAt },
      { provider: "codex", window: "weekly", usedPct: 100, resetsAt },
    ],
    tripwireAlerts: [
      { key: `gemini|weekly|${resetsAt}|burn`, kind: "burn", text: "Gemini weekly burning fast: 7.7%/hr avg · 45% used" },
    ],
  };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      routeHandlers: baseRoutes(() => payload),
    });
    const strip = page.getByTestId("cockpit-alert-strip");
    await strip.waitFor();
    assert.equal(await page.getByTestId("phone-quota-strip").count(), 0);
    assert.equal(await page.getByTestId("phone-more-warn-badge").count(), 0);
    await strip.getByRole("button", { name: "3 quota alerts", exact: true }).click();
    const panel = page.getByTestId("cockpit-alert-details");
    await panel.waitFor();
    assert.equal(await panel.getByTestId("quota-alert").count(), 2);
    assert.equal(await panel.getByTestId("tripwire-alert").count(), 1);
  });
});
