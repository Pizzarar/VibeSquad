import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("Build uses the new grid while station takeovers preserve the track and chat splitter", { skip, timeout: 45_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      defaultTimeout: 6000,
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [
          { workId: "layout", project: "vibesquad", lane: "vibesquad", state: "active", nextAction: "Build page layout" },
        ], projects: {} } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
      ],
    });
    const grid = page.getByTestId("shell-v2-cockpit-grid");
    const timeline = page.getByTestId("shell-v2-build-timeline");
    const center = grid.locator(".shell-v2-cockpit-center");
    const track = grid.getByTestId("shell-v2-track");
    const right = grid.getByTestId("shell-v2-right-stack");
    const splitter = page.getByRole("separator", { name: "Overlord chat width" });
    await timeline.waitFor();
    assert.equal(await grid.getAttribute("data-build"), "true");
    assert.equal(await track.count(), 0);
    assert.equal(await splitter.count(), 0);
    assert.deepEqual(await grid.locator(":scope > *").evaluateAll(nodes => nodes.map(node => node.className)), [
      "shell-v2-rail-slot", "shell-v2-build-timeline", "shell-v2-cockpit-center", "shell-v2-right-stack",
    ]);

    const safeArea = await page.context().newCDPSession(page);
    await safeArea.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 17, right: 23, bottom: 31 } });
    assert.deepEqual(await grid.evaluate(node => {
      const style = getComputedStyle(node);
      return [style.paddingLeft, style.paddingRight, style.paddingBottom];
    }), ["17px", "23px", "31px"]);
    await safeArea.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
    await safeArea.detach();

    await page.locator("#station-tab-usage").click();
    const panel = page.getByTestId("shell-v2-station-panel");
    await panel.waitFor();
    assert.equal(await timeline.count(), 0);
    assert.equal(await track.isVisible(), true);
    assert.equal(await right.isVisible(), true);
    assert.equal(await splitter.isVisible(), true);
    assert.equal(await grid.getAttribute("data-build"), null);
    assert.deepEqual(await panel.boundingBox(), await center.boundingBox(), "station fills the center column");

    await page.keyboard.press("Escape");
    await timeline.waitFor();
    assert.equal(await page.locator("#station-tab-try").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#station-tab-try").evaluate(node => document.activeElement === node), true);

    for (const [width, height] of [[2560, 1369], [1920, 1080], [1280, 800], [700, 844]]) {
      await page.setViewportSize({ width, height });
      assert.ok(await grid.evaluate(node => node.scrollWidth <= node.clientWidth + 1), `${width}px grid overflow`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px page overflow`);
    }
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
});
