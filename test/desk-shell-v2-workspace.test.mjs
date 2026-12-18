import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const screenshots = process.env.VS_TEST_SHELL_V2_SCREENSHOTS;
const work = [
  { workId: "alpha", project: "vibesquad", lane: "_desk", state: "active", nextAction: "Verify workspace layout", promiseRef: "proposal:prop-13" },
  { workId: "beta", project: "vibesquad", lane: "_desk", state: "blocked", nextAction: "Review the first pass", promiseRef: "proposal:prop-14" },
];

test("Shell v2 shares its Promise selection with the desktop workspace and fits narrow viewports", { timeout: 120_000, skip }, async t => {
  if (screenshots) mkdirSync(screenshots, { recursive: true });
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const [width, height, colorScheme] of [
      [1440, 900, "dark"], [1440, 900, "light"], [1280, 720, "dark"], [1280, 720, "light"], [700, 844, "dark"], [600, 844, "dark"],
    ]) {
      const writes = [];
      const { page, context } = await openPage({
        routeHandlers: [["**/__vibesquad/scheduler/status", route => route.fulfill({
          json: { ok: true, work, projects: { vibesquad: { project: "vibesquad", held: false } } },
        })], ["**/__vibesquad/judgments", route => {
          writes.push(route.request().method());
          return route.fulfill({ json: { ok: true } });
        }]],
        url: baseUrl + "/?demo=1&riff=1",
        contextOptions: { viewport: { width, height }, colorScheme },
        initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      });
      const id = name => page.getByTestId(name);
      const workspace = id("shell-v2-workspace");
      if (width <= 600) {
        await id("phone-cockpit").waitFor();
        assert.equal(await workspace.count(), 0);
      } else {
        await id("shell-v2-track-summary").waitFor();
        const alpha = page.getByRole("button", { name: /^Verify workspace layout · / });
        await alpha.click();
        assert.match(await id("shell-v2-selection").innerText(), /Verify workspace layout/);
        if (width < 768) {
          assert.equal(await workspace.count(), 0);
        } else {
          const selected = id("shell-v2-selected-card");
          await selected.waitFor();
          assert.equal(await selected.getAttribute("data-work-id"), "alpha");
          assert.equal(await workspace.locator('[data-weird-slot="chrome"]').count(), 3);
          assert.equal(await selected.locator('[data-weird-slot="stamp"]').count(), 1);
          assert.equal(await selected.getByRole("button", { name: "Keep", exact: true }).isDisabled(), true);
          assert.equal(await selected.getByRole("button", { name: "Reject", exact: true }).isDisabled(), true);
          await id("shell-v2-picker-toggle").click();
          await id("shell-v2-picker-item").filter({ hasText: "Review the first pass" }).click();
          assert.equal(await selected.getAttribute("data-work-id"), "beta");
          await selected.getByRole("button", { name: "Open lane" }).click();
          await id("boring-chat-column").waitFor();
          await workspace.getByTestId("boring-decision-desk").waitFor();
          assert.equal(await selected.getAttribute("data-work-id"), "beta");
          const bounds = await workspace.locator(":scope > *").evaluateAll(columns =>
            columns.map(column => ({ left: column.getBoundingClientRect().left, right: column.getBoundingClientRect().right })));
          assert.equal(bounds.length, 3);
          assert.ok(bounds[0].right < bounds[1].left && bounds[1].right < bounds[2].left && bounds[2].right <= width);
        }
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      if (screenshots) await page.screenshot({ path: join(screenshots, `workspace-${width}x${height}-${colorScheme}.png`), animations: "disabled" });
      if (width >= 768) {
        await id("boring-station-bar").getByRole("button", { name: /^Decide/ }).click();
        await workspace.getByTestId("boring-decision-desk").waitFor();
        assert.match(await workspace.getByRole("region", { name: "Chat", exact: true }).innerText(), /Open a lane to chat/);
        assert.equal(await id("shell-v2-selected-card").getAttribute("data-work-id"), "beta");
        await id("shell-v2-back-classic").click();
        assert.equal(await workspace.count(), 0);
        await id("boring-decisions-view").waitFor();
      }
      assert.deepEqual(writes, []);
      await context.close();
    }
  });
});
