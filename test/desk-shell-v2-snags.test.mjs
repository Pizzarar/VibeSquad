import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const team = TEAMS_REGISTRY.teams[0];
const realLanes = Array.from({ length: 7 }, (_, i) => ({ id: `feature-${i}`, name: `Feature ${i}` }));
const items = ["First", "Second", "Third"].map((label, index) => ({
  id: `snag-${index}`, squad: "vibesquad", lane: "feature-0", ask: `${label} decision`,
  ts: Date.now() + index, source: "log", structured: true, kind: "answer",
}));
const registry = { ...TEAMS_REGISTRY, teams: [{ ...team, lanes: [
  ...team.lanes,
  { id: "bk-a-t1b", name: "Bake-off candidate" },
  { id: "pins-scratch", name: "Scratch pin" },
  ...realLanes,
] }] };

test("Shell v2 owner snags on Home, Project and Decide", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      ],
    });
    const id = name => page.getByTestId(name);
    const home = id("boring-home-view");
    const card = id("home-project-vibesquad");
    const station = id("boring-station-bar");
    await home.waitFor();
    await t.test("Home and Project keep their Shell frames compact", async () => {
      const checkFrame = async () => {
        const bounds = await id("shell-v2-frame").boundingBox();
        assert.ok(bounds.height <= 120, `Shell frame is ${bounds.height}px tall`);
      };
      const track = id("shell-v2-track");
      await track.locator(".shell-v2-track-heading").getByText("Live", { exact: true }).waitFor();
      await track.getByTestId("shell-v2-live-lane").first().waitFor();
      assert.equal(await track.getByTestId("shell-v2-promise-slot").count(), 0);
      await checkFrame();
      await card.getByRole("button", { name: "VibeSquad", exact: true }).click();
      await id("shell-v2-cockpit-grid").waitFor();
      await id("shell-v2-build-timeline").waitFor();
      assert.equal(await track.count(), 0);
      await checkFrame();
      await page.getByText("Navigate", { exact: true }).click();
      await page.locator(".shell-v2-cockpit-menu").getByRole("button", { name: "Home", exact: true }).click();
    });
    await t.test("project card hides temporary lanes before counting overflow", async () => {
      const overflow = card.getByRole("button", { name: /^▸ \d+ more$/ });
      await overflow.waitFor({ timeout: 2500 });
      const label = await overflow.innerText();
      await overflow.click();
      const lanes = await card.locator(".home-lane-link > span:first-child").allTextContents();
      assert.deepEqual(lanes.filter(lane => lane.startsWith("Feature ")).sort(), realLanes.map(lane => lane.name));
      assert.equal(label, `▸ ${lanes.length - 5} more`);
      assert.doesNotMatch(await card.innerText(), /Bake-off candidate|Scratch pin/);
    });
    await t.test("Needs you count includes decision cards and suppresses the empty state", async () => {
      await station.getByRole("button", { name: /^Decide/ }).click();
      const desk = id("boring-decision-desk");
      await desk.locator('[data-testid^="boring-decision-card-"]').first().waitFor();
      const decisionCount = await desk.locator('[data-testid^="boring-decision-card-"]').count();
      assert.equal(decisionCount, 3);
      const agentCount = await desk.getByTestId("boring-needs-you-item").count();
      assert.equal(await desk.getByTestId("boring-needs-you-empty").count(), 0);
      assert.equal(await desk.getByTestId("boring-needs-you-count").innerText(), String(agentCount + decisionCount));
    });
  });
});

test("Home Try recovers from a stalled request and renders empty and playable results", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    let requests = 0;
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [["**/__vibesquad/return?portfolio=1", route => {
        if (++requests === 1) return; // Leave the first request pending.
        const projects = requests === 2 ? [] : [{
          projectId: "vibesquad", name: "VibeSquad",
          playable: [{ kind: "playtest", label: "Fresh playtest", href: "https://example.test/play" }],
          status: {},
        }];
        return route.fulfill({ json: { projects } });
      }]],
    });
    await page.clock.install();
    await page.goto(baseUrl + "/?demo=1&riff=1", { waitUntil: "domcontentloaded" });
    await page.getByText("Loading playable results…", { exact: true }).waitFor();
    await page.clock.fastForward(30_000);
    await page.getByText("Could not load playable results or project status.", { exact: false }).waitFor({ timeout: 2500 });
    await page.getByTestId("boring-home-view").getByRole("button", { name: "Retry", exact: true }).click();
    await page.getByText("No unopened results", { exact: true }).waitFor();
    assert.equal(requests, 2);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("link", { name: "Fresh playtest" }).waitFor();
    assert.equal(await page.getByText("Loading playable results…", { exact: true }).count(), 0);
  });
});

test("cold focus at 320px uses the phone safe area with Shell v2 selected", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, context } = await openPage({
      url: null,
      contextOptions: { viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 24, bottom: 16, left: 0, right: 0 } });
    await page.goto(baseUrl + "/?demo=1&focus=usage", { waitUntil: "domcontentloaded" });
    const usage = page.getByTestId("phone-usage-view");
    await usage.waitFor();
    await usage.getByRole("button", { name: "Close usage" }).click();
    const phone = page.getByTestId("phone-cockpit");
    assert.ok(await phone.locator(".phone-bar").evaluate(node => parseFloat(getComputedStyle(node).paddingTop) >= 32));
    const cockpitTabs = phone.getByRole("tablist", { name: "Cockpit", exact: true });
    assert.ok(await cockpitTabs.evaluate(node => parseFloat(getComputedStyle(node).paddingBottom) >= 16));
    assert.equal(await page.getByTestId("shell-v2-frame").count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 320));
  });
});
