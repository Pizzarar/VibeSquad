import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const screenshots = process.env.VS_TEST_CLASSIC_FLIP_SCREENSHOTS;

test("Back to Classic keeps the loaded chat and hands off keyboard focus", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const [width, height] of [[1440, 900], [1280, 720], [1920, 1080]]) {
      const { page, context } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&agent=demo-aud",
        contextOptions: { viewport: { width, height }, colorScheme: "light" },
        initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      });
      const id = name => page.getByTestId(name);
      await id("shell-v2-workspace").waitFor();
      const chat = id("boring-chat-column");
      const timeline = chat.locator(".timeline");
      await timeline.waitFor();
      const original = await timeline.elementHandle();
      const draft = chat.locator(".composer textarea");
      await draft.fill("Unsent draft through the frame switch");
      await timeline.evaluate(node => { node.scrollTop = 0; });
      assert.ok(await timeline.evaluate(node => node.scrollHeight - node.clientHeight > 60));
      const crumb = await id("boring-breadcrumb").innerText();
      const back = id("shell-v2-back-classic");
      await back.focus();
      if (screenshots && width !== 1920) await page.screenshot({ path: join(screenshots, `v2-${width}x${height}.png`) });
      await page.keyboard.press("Enter");
      await id("shell-v2-frame").waitFor({ state: "detached" });
      if (screenshots && width !== 1920) await page.screenshot({ path: join(screenshots, `classic-${width}x${height}.png`) });

      const main = id("boring-main");
      const bounds = await main.boundingBox();
      assert.equal(bounds.x, 0);
      assert.equal(bounds.width, width);
      assert.equal(Math.round(bounds.y), Math.round((await id("boring-station-bar").boundingBox()).height));
      assert.equal(await id("boring-breadcrumb").innerText(), crumb);
      assert.equal(await original.evaluate(node => node.isConnected), true, "transcript stays mounted");
      assert.equal(await main.evaluate(node => node === document.activeElement), true);
      assert.equal(await page.evaluate(() => localStorage.getItem("vs.shell")), "classic");
      assert.equal(await draft.inputValue(), "Unsent draft through the frame switch");
      assert.equal(await timeline.evaluate(node => node.scrollTop), 0);
      const station = id("boring-station-bar");
      const more = station.getByRole("button", { name: "More stations", exact: true });
      if (width === 1280) {
        await more.click();
        const shellButton = id("boring-shell-v2-btn");
        assert.equal(await shellButton.evaluate(node => node.scrollWidth <= node.clientWidth), true);
        await page.keyboard.press("Escape");
      }
      const projects = station.getByRole("button", { name: "Projects", exact: true });
      await projects.click();
      await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
      await id("boring-project-view").locator('[data-testid^="boring-lane-row-"]').first().getByRole("button").first().click();
      await id("boring-crumb-lane").waitFor();
      await context.close();
    }
  });
});
