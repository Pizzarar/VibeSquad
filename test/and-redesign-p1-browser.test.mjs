import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36";

function makeAlerts(count) {
  const now = Date.now();
  const quota = [
    { provider: "claude", window: "5h", usedPct: 95, resetsAt: new Date(now + 2 * 3600_000).toISOString() },
    { provider: "claude", window: "weekly", usedPct: 99, resetsAt: new Date(now + 4 * 3600_000).toISOString() },
    { provider: "codex", window: "weekly", usedPct: 98, resetsAt: new Date(now + 26 * 3600_000).toISOString() },
    { provider: "gemini", window: "daily", usedPct: 96, resetsAt: new Date(now + 6 * 3600_000).toISOString() },
  ];
  const trip = [{ key: "wow-1", kind: "wow", text: "Week over week: tokens per merged unit +49%" }];
  if (count === 0) return { quotaAlerts: [], tripwireAlerts: [] };
  if (count === 1) return { quotaAlerts: [quota[0]], tripwireAlerts: [] };
  return { quotaAlerts: quota, tripwireAlerts: trip };
}

function routes(alertCount = 0) {
  const payload = makeAlerts(alertCount);
  return [
    ["**/api/teams", r => r.fulfill({ json: TEAMS_REGISTRY })],
    ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, localAccess: "owner" } })],
    ["**/__vibesquad/providers/quota-alerts", r => r.fulfill({ json: payload })],
    ["**/api/auth/status", r => r.fulfill({ json: { hostLabel: "Home PC", headless: false, restartRequest: null } })],
    ["**/__vibesquad/proposals/find*", r => r.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/scheduler/status*", r => r.fulfill({ json: { projects: {}, work: [] } })],
  ];
}

test("P1 phone defaults: fresh phone opens in new look with simple bottom tabs, Overlord chat, no chat-tab row", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      initScript: 'localStorage.setItem("vs.vibePicked", "1");',
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
      routeHandlers: routes(0),
    });
    const cockpit = page.getByTestId("phone-cockpit");
    await cockpit.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), "final-mock");
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.skin")), null);
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.shell")), null);
    assert.equal(await cockpit.getAttribute("data-surface"), "overlord");
    assert.equal(await page.locator(".shell-v2-phone-chat-tabs").count(), 0);
    const tabs = await cockpit.getByRole("tablist", { name: "Cockpit", exact: true }).getByRole("tab")
      .evaluateAll(els => els.map(el => el.firstChild.textContent));
    assert.deepEqual(tabs, ["Home", "Chat", "Timeline", "Try", "Needs you"]);
  });
});

test("P1 phone Settings: single Look switch sets both vs.skin and vs.shell and survives reload", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      initScript: 'localStorage.setItem("vs.vibePicked", "1");',
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
      routeHandlers: routes(0),
    });
    await page.getByTestId("phone-cockpit").waitFor();
    await page.getByTestId("phone-settings-btn").tap();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.getByTestId("settings-final-mock-skin-toggle").waitFor();
    assert.equal(await dialog.getByTestId("settings-shell-toggle").count(), 0, "phone shows one switch, not two");
    const firstSettingId = await dialog.locator('[data-testid="settings-section-app"] .settings-row[data-setting-id]').first().getAttribute("data-setting-id");
    assert.equal(firstSettingId, "final-mock-skin", "phone puts the Look row first in the App list");
    const lookDesc = await dialog.locator('[data-testid="settings-section-app"] [data-setting-id="final-mock-skin"] .settings-row-text').innerText();
    assert.doesNotMatch(lookDesc, /Psycho mode/i, "phone Look description omits Psycho mode");

    // Switch to Old look -> saves both off + classic, survives reload
    await dialog.getByTestId("settings-final-mock-skin-off").tap();
    await dialog.getByRole("button", { name: "Done", exact: true }).tap();
    await page.getByRole("tablist", { name: "Cockpit surfaces" }).waitFor();
    assert.deepEqual(await page.evaluate(() => [localStorage.getItem("vs.skin"), localStorage.getItem("vs.shell"), document.documentElement.dataset.skin ?? null]), ["off", "classic", null]);

    await page.reload();
    await page.getByRole("tablist", { name: "Cockpit surfaces" }).waitFor();
    assert.deepEqual(await page.evaluate(() => [localStorage.getItem("vs.skin"), localStorage.getItem("vs.shell"), document.documentElement.dataset.skin ?? null]), ["off", "classic", null]);

    // Switch back to New look -> saves both final-mock + v2, survives reload
    await page.getByTestId("phone-settings-btn").tap();
    await dialog.getByTestId("settings-final-mock-skin-on").tap();
    await dialog.getByRole("button", { name: "Done", exact: true }).tap();
    await page.getByRole("tablist", { name: "Cockpit" }).waitFor();
    assert.deepEqual(await page.evaluate(() => [localStorage.getItem("vs.skin"), localStorage.getItem("vs.shell"), document.documentElement.dataset.skin ?? null]), ["final-mock", "v2", "final-mock"]);

    await page.reload();
    await page.getByRole("tablist", { name: "Cockpit" }).waitFor();
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
    assert.equal(await page.locator(".shell-v2-phone-chat-tabs").count(), 0);
  });
});

test("P1 quota banner at 390x844 (0, 1, 5 warnings) stays one line, opens full Usage list, and keeps tabs in view", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const count of [0, 1, 5]) {
      const { page } = await openPage({
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
        initScript: 'localStorage.setItem("vs.vibePicked", "1");',
        contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
        routeHandlers: routes(count),
      });
      await page.getByTestId("phone-cockpit").waitFor();
      if (count === 0) {
        await page.waitForTimeout(250);
        assert.equal(await page.getByTestId("phone-quota-strip").count(), 0);
      } else {
        const strip = page.getByTestId("phone-quota-strip");
        await strip.waitFor();
        const trigger = page.getByTestId("phone-quota-trigger");
        const box = await strip.boundingBox();
        const btnBox = await trigger.boundingBox();
        assert.ok(box.height <= 48, `count=${count}: strip height ${box.height}px must be <= 48px`);
        assert.ok(btnBox.height >= 44, `count=${count}: tap target ${btnBox.height}px must be >= 44px`);
        if (count === 1) {
          assert.equal(await page.getByTestId("phone-quota-more").count(), 0);
          assert.match(await trigger.innerText(), /Claude 5h: 5% left · resets \d+[dhm]/);
        } else {
          assert.match(await trigger.innerText(), /Claude weekly: 1% left · resets \d+[dhm]/, "most urgent (99% used) leads");
          assert.equal(await page.getByTestId("phone-quota-more").innerText(), "+4 more");
        }
        // Bottom tabs stay fully inside 844px viewport
        const tabBox = await page.getByRole("tablist", { name: "Cockpit" }).boundingBox();
        assert.ok(tabBox.y + tabBox.height <= 845, `count=${count}: tabs bottom ${tabBox.y + tabBox.height} > 844`);

        // Tapping opens PhoneUsageView with every warning in full
        await trigger.tap();
        const usage = page.getByTestId("phone-usage-view");
        await usage.waitFor();
        const fullAlerts = usage.locator('[data-testid="quota-alert"], [data-testid="tripwire-alert"]');
        await fullAlerts.first().waitFor();
        assert.equal(await fullAlerts.count(), count);
      }
      await page.close();
    }
  });
});

test("P1 phone 360x640 with 5 warnings: zero overflow, tabs visible, tap targets >= 44px", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      initScript: 'localStorage.setItem("vs.vibePicked", "1");',
      contextOptions: { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
      routeHandlers: routes(5),
    });
    await page.getByTestId("phone-quota-strip").waitFor();
    const result = await page.evaluate(() => {
      const tabs = document.querySelector(".shell-v2-phone-tabs").getBoundingClientRect();
      const quotaText = document.querySelector(".phone-quota-text");
      const targets = [...document.querySelectorAll(".phone-bar button, .shell-v2-phone-tabs button, .phone-quota-trigger")]
        .map(el => ({ text: el.textContent?.trim(), h: el.getBoundingClientRect().height, w: el.getBoundingClientRect().width }));
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        tabsBottom: tabs.bottom,
        targets,
        quotaTextValue: quotaText?.textContent ?? "",
        quotaClipped: quotaText ? quotaText.scrollWidth > quotaText.clientWidth + 1 : true,
      };
    });
    assert.equal(result.overflow, 0, "no horizontal overflow at 360x640");
    assert.match(result.quotaTextValue, /Claude weekly: 1% left · resets \d+[dhm]/);
    assert.equal(result.quotaClipped, false, `quota text clipped at 360px: "${result.quotaTextValue}"`);
    assert.ok(result.tabsBottom <= 641, `bottom tabs clipped at ${result.tabsBottom} > 640`);
    for (const target of result.targets) {
      assert.ok(target.h >= 44 && target.w >= 44, `target "${target.text}" too small: ${target.w}x${target.h}`);
    }
  });
});

test("P1 deep link to a thread and back to Overlord works without chat tabs", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad&agent=demo-aud`,
      initScript: 'localStorage.setItem("vs.vibePicked", "1");',
      contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", userAgent: ANDROID_UA },
      routeHandlers: routes(0),
    });
    await page.getByTestId("phone-worker-head").waitFor();
    assert.equal(await page.locator(".shell-v2-phone-chat-tabs").count(), 0);
    await page.getByTestId("phone-back-decide").tap();
    await page.waitForFunction(() => document.querySelector('[data-testid="phone-worker-head"]') === null);
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");

    // Drawer lane link (e.g. Buddy / Bugs) also lands with a clear Back to Overlord pill
    await page.getByTestId("phone-more").tap();
    const laneBtn = page.locator('[data-testid^="phone-lane-"]').first();
    if (await laneBtn.count()) {
      await laneBtn.tap();
      await page.getByTestId("phone-back-overlord").waitFor();
      await page.getByTestId("phone-back-overlord").tap();
      assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-surface"), "overlord");
    }
  });
});

test("P1 desktop 1440x900 keeps both Look and Shell frame settings and classic unset shell", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      initScript: 'localStorage.setItem("vs.vibePicked", "1");',
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      routeHandlers: routes(0),
    });
    await page.locator(".shell-v2-mock-topbar").waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.shell")), null);
    await page.getByRole("button", { name: "Settings" }).last().click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await dialog.getByTestId("settings-final-mock-skin-toggle").waitFor();
    await dialog.getByTestId("settings-shell-toggle").waitFor();
    const firstSettingId = await dialog.locator('[data-testid="settings-section-app"] .settings-row[data-setting-id]').first().getAttribute("data-setting-id");
    assert.notEqual(firstSettingId, "final-mock-skin", "desktop keeps existing App list order");
    const lookDesc = await dialog.locator('[data-testid="settings-section-app"] [data-setting-id="final-mock-skin"] .settings-row-text').innerText();
    assert.match(lookDesc, /Psycho mode/, "desktop keeps the Psycho mode sentence");
  });
});
