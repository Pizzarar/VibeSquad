import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("older-build notice sits above the cockpit and leaves Overlord chat clear", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, context } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad",
      contextOptions: { viewport: { width: 1600, height: 900 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/health", route => route.fulfill({ json: {
          localAccess: "owner", lanEnabled: true, exposedIps: ["192.168.1.20"],
          stale: { behind: 2, built: "abc123", head: "def456" },
        } })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
      ],
    });

    const grid = page.getByTestId("shell-v2-cockpit-grid");
    const notice = page.getByTestId("stale-build-banner");
    const chat = grid.getByRole("region", { name: "Overlord chat" });
    const composer = chat.getByRole("textbox", { name: "Message Overlord" });
    const send = chat.getByRole("button", { name: "Send", exact: true });
    const lan = page.getByTestId("exposed-network-banner");
    await composer.waitFor();
    await send.waitFor();
    await lan.waitFor();
    await notice.waitFor();
    assert.equal(await notice.getAttribute("role"), "status");
    assert.match(await notice.innerText(), /2 commits behind \(abc123 → def456\)/);

    for (const [width, height] of [[1600, 900], [1920, 1080], [2560, 1440], [3840, 2160]]) {
      await page.setViewportSize({ width, height });
      const bounds = await notice.boundingBox();
      for (const [label, region] of [["cockpit grid", grid], ["composer", composer], ["Send", send]]) {
        assert.ok(bounds.y + bounds.height <= (await region.boundingBox()).y,
          `${width}px: older-build notice must sit above ${label}`);
      }
      const header = await lan.boundingBox();
      assert.ok(header.y + header.height <= bounds.y, `${width}px: LAN pill must remain clear`);
    }

    // L1 cockpit layout (f4fa0a4c) replaced the Promise/Try empty-state panels in the grid with Build flow.
    await grid.getByText("Build flow").waitFor();

    await page.setViewportSize({ width: 640, height: 700 });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 24, bottom: 16, left: 12, right: 16 } });
    const insetBounds = await notice.boundingBox();
    assert.ok(insetBounds.x >= 12 && insetBounds.x + insetBounds.width <= 624);
    assert.ok(insetBounds.y >= 24 && insetBounds.y + insetBounds.height <= (await grid.boundingBox()).y);
    await page.setViewportSize({ width: 1920, height: 1080 });

    await notice.getByRole("button", { name: "Diagnostics", exact: true }).click();
    await page.getByTestId("diagnostics-modal").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("diagnostics-modal").waitFor({ state: "hidden" });
    await notice.getByRole("button", { name: "Dismiss older build notice" }).click();
    await notice.waitFor({ state: "detached" });
    await page.reload({ waitUntil: "domcontentloaded" });
    await lan.waitFor();
    assert.equal(await notice.count(), 0);

    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(baseUrl + "/?demo=1&focus=usage", { waitUntil: "domcontentloaded" });
    await page.getByTestId("phone-usage-view").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320));
  });
});
