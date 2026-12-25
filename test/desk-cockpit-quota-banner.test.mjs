import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("cockpit quota strip preserves details, actions and focus while Classic keeps the banners", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    const { page, context } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad",
      contextOptions: { viewport: { width: 1600, height: 900 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/health", route => route.fulfill({ json: {
          localAccess: "read-only", lanEnabled: true, exposedIps: ["192.168.1.20"],
          stale: { behind: 2, built: "abc123", head: "def456" },
        } })],
        ["**/__vibesquad/providers/quota-alerts", route => route.fulfill({ json: {
          quotaAlerts: ["claude", "codex", "gemini"].map(provider => ({ provider, window: "weekly", usedPct: 98, resetsAt })),
          tripwireAlerts: [{ key: "wow", kind: "wow", text: "Week over week: tokens per merged unit +49%" }],
        } })],
      ],
    });
    const grid = page.getByTestId("shell-v2-cockpit-grid");
    await grid.waitFor();
    const exposure = page.locator(".shell-v2-exposure").getByTestId("exposed-network-banner");
    await exposure.waitFor();
    assert.match(await exposure.innerText(), /192\.168\.1\.20.*LAN\/meshnet access enabled/);
    assert.equal(await page.getByTestId("exposed-network-banner").count(), 1);
    const staleBuild = page.getByTestId("stale-build-banner");
    await staleBuild.waitFor();
    assert.match(await staleBuild.innerText(), /2 commits behind \(abc123 → def456\)/);
    const strip = page.getByTestId("cockpit-alert-strip");
    const trigger = strip.getByRole("button", { name: "4 quota alerts · Read-only tab", exact: true });
    await trigger.waitFor({ timeout: 5000 });
    assert.ok((await strip.boundingBox()).height <= 32);
    assert.ok((await trigger.boundingBox()).height >= 24);
    assert.equal(await page.getByTestId("quota-alert").first().isVisible(), false);
    const shots = process.env.VS_TEST_BANNER_SHOTS;
    if (shots) await page.screenshot({ path: join(shots, "after.png"), animations: "disabled" });

    await page.setViewportSize({ width: 1920, height: 1080 });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const panel = page.getByTestId("cockpit-alert-details");
    await panel.waitFor();
    assert.equal(await panel.getByRole("alert").count(), 5);
    assert.equal(await panel.getByTestId("quota-alert").count(), 3);
    assert.match(await panel.getByTestId("tripwire-alert").innerText(), /tokens per merged unit \+49%/);
    assert.match(await panel.getByTestId("read-only-banner").innerText(), /no VibeSquad local token/);
    const close = panel.getByRole("button", { name: "Close alert details" });
    await page.keyboard.press("Tab");
    assert.equal(await close.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.equal(await trigger.evaluate(node => node === document.activeElement), true);

    // Check the overlay just above the phone-shell breakpoint.
    await page.setViewportSize({ width: 640, height: 700 });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 24, bottom: 16, left: 12, right: 16 } });
    await trigger.click();
    const bounds = await panel.boundingBox();
    assert.ok(bounds.x >= 12 && bounds.x + bounds.width <= 624);
    for (const button of await panel.getByRole("button").all()) {
      const target = await button.boundingBox();
      assert.ok(target.width >= 24 && target.height >= 24);
      assert.ok(await button.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }));
    }
    await page.setViewportSize({ width: 1920, height: 1080 });

    await page.evaluate(() => window.addEventListener("vs:open-usage", () => { document.body.dataset.usageRequested = "yes"; }, { once: true }));
    await panel.getByRole("button", { name: "Open Usage" }).first().click();
    await panel.waitFor({ state: "hidden" });
    assert.equal(await page.locator("body").getAttribute("data-usage-requested"), "yes");

    // Reload the cockpit because Open Usage selects a different surface.
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad", { waitUntil: "domcontentloaded" });
    await trigger.click();
    const dismissals = panel.locator(".quota-alert-dismiss");
    for (let remaining = 4; remaining > 0; remaining--) {
      assert.equal(await dismissals.count(), remaining);
      await dismissals.last().click();
    }
    const readOnly = strip.getByRole("button", { name: "Read-only tab", exact: true });
    await readOnly.waitFor();
    assert.equal(await strip.getByRole("status").textContent(), "Read-only tab");
    await page.reload({ waitUntil: "domcontentloaded" });
    await readOnly.waitFor();
    assert.equal(await page.getByTestId("quota-alert").count(), 0);

    await page.evaluate(() => localStorage.removeItem("vs.quotaAlert.dismissed"));
    const navigation = page.locator(".shell-v2-cockpit-menu");
    await navigation.locator("summary").click();
    await navigation.getByTestId("shell-v2-back-classic").click();
    await page.getByTestId("exposed-network-banner").waitFor();
    assert.equal(await exposure.count(), 0);
    await staleBuild.waitFor();
    await page.getByTestId("read-only-banner").waitFor();
    await page.getByTestId("tripwire-alert").waitFor();
    assert.equal(await page.getByTestId("quota-alert").count(), 3);
    assert.equal(await strip.count(), 0);

    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(baseUrl + "/?demo=1&focus=usage", { waitUntil: "domcontentloaded" });
    const phoneUsage = page.getByTestId("phone-usage-view");
    await phoneUsage.waitFor();
    await phoneUsage.getByRole("button", { name: "Close usage" }).click();
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await page.getByTestId("phone-quota-strip").count(), 0);
    await page.getByTestId("phone-more-warn-badge").waitFor();
    assert.equal(await page.getByTestId("phone-more-warn-badge").innerText(), "⚠4");
    assert.equal(await page.getByTestId("tripwire-alert").count(), 0);
    assert.equal(await strip.count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320));
    await page.getByTestId("phone-more").click();
    await page.getByTestId("phone-usage-btn").click();
    await phoneUsage.waitFor();
    await phoneUsage.getByTestId("tripwire-alert").waitFor();
  });
});
