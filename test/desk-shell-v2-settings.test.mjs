import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const initScript = 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");';

function routes(localAccess) {
  return [
    ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess } })],
  ];
}

async function checkSettings(page, entry, width, touch = false) {
  await entry.waitFor();
  const box = await entry.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= width, "Settings fits in the viewport");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await (touch ? entry.tap() : entry.click());
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByTestId("ui-scale-slider").waitFor();
  await dialog.getByRole("navigation", { name: "Settings sections" }).getByTestId("settings-nav-runner").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  return dialog;
}

test("desktop Settings opens from the cockpit rail and Home and updates scale live in owner and read-only sessions", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const localAccess of ["owner", "read-only"]) {
      const { page } = await openPage({
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad&focus=1`,
        contextOptions: { viewport: { width: 1920, height: 1080 } },
        initScript,
        routeHandlers: routes(localAccess),
      });
      const rail = page.getByRole("navigation", { name: "Projects", exact: true });
      const entry = rail.getByRole("button", { name: "Settings", exact: true });
      await rail.waitFor();
      const before = await rail.boundingBox();
      const dialog = await checkSettings(page, entry, 1920);
      await dialog.getByTestId("ui-scale-slider").press("ArrowRight");
      await page.waitForFunction(() => document.documentElement.dataset.uiScale === "105");
      assert.ok((await rail.boundingBox()).width > before.width, "Shell v2 rail scales live");
      await dialog.getByTestId("ui-scale-reset").click();
      await dialog.getByRole("button", { name: "Done", exact: true }).click();
      if (localAccess === "owner") {
        await page.getByText("Navigate", { exact: true }).click();
        await page.getByRole("button", { name: "Home", exact: true }).click();
        const frame = page.getByTestId("shell-v2-frame");
        await frame.getByText("All projects", { exact: true }).waitFor();
        await checkSettings(page, frame.getByRole("button", { name: "Settings", exact: true }), 1920);
      }
      await page.close();
    }
  });
});

test("Settings stays reachable across the cockpit rail breakpoint", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad&focus=1`,
      contextOptions: { viewport: { width: 768, height: 800 } },
      initScript,
      routeHandlers: routes("read-only"),
    });
    const menu = page.locator(".shell-v2-cockpit-menu");
    const rail = page.getByRole("navigation", { name: "Projects", exact: true });
    await rail.getByRole("button", { name: "Settings", exact: true }).waitFor();
    await menu.getByText("Navigate", { exact: true }).click();
    const settings = menu.getByRole("button", { name: "Settings", exact: true });
    assert.equal(await settings.isVisible(), false, "the rail provides Settings at 768px");

    for (const width of [767, 601]) {
      await page.setViewportSize({ width, height: 800 });
      assert.equal(await rail.isVisible(), false);
      assert.equal(await settings.isVisible(), true, `Navigate provides Settings at ${width}px`);
      const dialog = await checkSettings(page, settings, width);
      await dialog.getByRole("button", { name: "Done", exact: true }).click();
      await menu.getByText("Navigate", { exact: true }).click();
    }
  });
});

for (const width of [320, 390]) {
  test(`Android Settings is one tap from the header at ${width}px`, { skip }, async t => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        url: `${baseUrl}/?demo=1&focus=1`,
        contextOptions: {
          viewport: { width, height: 800 }, isMobile: true, hasTouch: true,
          userAgent: "Mozilla/5.0 (Linux; Android 15) Chrome/131.0 Mobile Safari/537.36",
        },
        initScript,
        routeHandlers: routes("read-only"),
      });
      const cockpit = page.getByTestId("phone-cockpit");
      const bar = cockpit.locator(".phone-bar");
      await bar.waitFor();
      assert.ok(await bar.evaluate(el => parseFloat(getComputedStyle(el).paddingTop) >= 32));
      assert.deepEqual(await cockpit.getByRole("tablist", { name: "Cockpit", exact: true }).getByRole("tab")
        .evaluateAll(tabs => tabs.map(tab => tab.firstChild.textContent)),
        ["Home", "Chat", "Timeline", "Try", "Needs you"]);
      const dialog = await checkSettings(page, bar.getByRole("button", { name: "Settings", exact: true }), width, true);
      assert.equal(await dialog.getByTestId("settings-search").evaluate(el => el === document.activeElement), false);
      assert.ok(await dialog.getByTestId("ui-scale-slider").isVisible());

      // UX M2: touch target >= 44px and right-edge fade active while more items exist to the right.
      const navBefore = await dialog.evaluate(root => {
        const items = root.querySelector(".settings-nav-items");
        const firstBtn = root.querySelector(".settings-nav-item");
        return {
          overflows: Boolean(items && items.scrollWidth > items.clientWidth + 1),
          isEnd: Boolean(items?.classList.contains("is-end")),
          afterContent: items ? getComputedStyle(items).maskImage : "none",
          btnHeight: firstBtn ? Math.round(firstBtn.getBoundingClientRect().height) : 0,
        };
      });
      assert.ok(navBefore.btnHeight >= 44, `at ${width}px: expected >=44px nav item height, got ${navBefore.btnHeight}`);
      assert.equal(navBefore.overflows, true, `at ${width}px: expected nav row to scroll sideways`);
      assert.equal(navBefore.isEnd, false, `at ${width}px: expected right-edge fade while scrolled to start`);
      assert.notEqual(navBefore.afterContent, "none", `at ${width}px: expected mask-image right-edge fade`);

      // UX M1: jumping to About via search scrolls the active nav item into view and clears the end fade.
      await dialog.getByTestId("settings-search").fill("update channel");
      await dialog.getByTestId("settings-search-hit").getByRole("button").first().click();
      await page.waitForTimeout(100);
      const navAfter = await dialog.evaluate(root => {
        const items = root.querySelector(".settings-nav-items");
        const about = root.querySelector('[data-testid="settings-nav-about"]');
        const ir = items?.getBoundingClientRect();
        const ar = about?.getBoundingClientRect();
        return {
          scrollLeft: items ? Math.round(items.scrollLeft) : 0,
          aboutVisible: Boolean(ir && ar && ar.left >= ir.left - 1 && ar.right <= ir.right + 1),
          isEnd: Boolean(items?.classList.contains("is-end")),
        };
      });
      assert.ok(navAfter.scrollLeft > 0, `at ${width}px: expected nav row to scroll after search jump`);
      assert.equal(navAfter.aboutVisible, true, `at ${width}px: expected active About nav item visible after search jump`);
      assert.equal(navAfter.isEnd, true, `at ${width}px: expected end fade hidden once scrolled to About`);
    });
  });
}
