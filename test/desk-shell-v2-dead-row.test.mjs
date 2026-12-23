import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("source: dead Ship wave is gone, Hold stays in the Shell v2 header", () => {
  const bar = readFileSync(new URL("../src/ShellV2TransportBar.tsx", import.meta.url), "utf8");
  const shell = readFileSync(new URL("../src/BoringShellV2.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(bar, /ShipWave|Ship wave|shell-v2-ship/);
  assert.match(shell, /<HoldControls targets=\{targets\}[^>]*placement=\{cockpit \? "transport" : undefined\}/);
});

test("Home header: only live controls, Hold reachable, dead Ship wave removed", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      ],
    });
    const header = page.locator(".shell-v2-header");
    await header.waitFor();
    if (process.env.DEAD_ROW_SHOT) await page.screenshot({ path: process.env.DEAD_ROW_SHOT, clip: { x: 0, y: 0, width: 1920, height: 200 } });
    assert.equal(await header.getByTestId("shell-v2-ship-wave").count(), 0);
    assert.ok(await header.getByRole("button", { name: /^(Card|Lane cards|All|Hold)/ }).count() > 0, "Hold controls present");
    // Live controls stay: Settings, Back to Classic, Revert One Chat all do real work.
    await header.getByTestId("shell-v2-back-classic").waitFor();
  });
});

test("project cockpit transport bar: no Ship wave anywhere, Hold present", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
      ],
    });
    const bar = page.getByTestId("shell-v2-transport-bar");
    await bar.waitFor();
    assert.equal(await page.getByTestId("shell-v2-ship-wave").count(), 0);
    assert.equal(await page.getByText(/ship wave/i).count(), 0);
    assert.ok(await page.getByRole("button", { name: /^(Hold|Card|Lane cards|All)/ }).count() > 0, "Hold controls present");
  });
});
