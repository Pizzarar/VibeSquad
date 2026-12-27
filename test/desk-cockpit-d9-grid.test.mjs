import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("Build uses the new grid while station takeovers keep the chat splitter and have no Promise track column", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 75_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const deadlineAt = new Date(Date.now() + 192 * 60_000).toISOString();
    const { page } = await openPage({
      defaultTimeout: 15_000,
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [
          { workId: "layout", project: "vibesquad", lane: "vibesquad", state: "active", nextAction: "Build page layout",
            deadlineAt },
        ], projects: { vibesquad: { waveNumber: 3, kickoffCount: 3 } } } })],
        ["**/__vibesquad/leave?*", route => route.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: true }] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
      ],
    });
    const grid = page.getByTestId("shell-v2-cockpit-grid");
    const header = page.locator(".shell-v2-header");
    assert.equal(await header.getByTestId("shell-v2-ship-wave").count(), 0);
    assert.equal(await header.getByText(/^(Stations|Navigate|Back to Classic|Revert One Chat.*)$/).count(), 0);
    await header.getByText("Wave 3", { exact: true }).waitFor();
    await header.getByRole("switch", { checked: true }).waitFor();
    await header.getByText(/^3h 1[12]m left$/).waitFor();
    const exposure = header.getByTestId("exposed-network-banner");
    await exposure.waitFor();
    assert.match(await exposure.innerText(), /LAN\/meshnet access enabled/);
    assert.ok((await exposure.boundingBox()).width < 160);
    assert.equal(await page.getByTestId("boring-main").getByTestId("exposed-network-banner").count(), 0);
    await header.getByTestId("dismiss-lan-banner-btn").click();
    await exposure.waitFor({ state: "detached" });
    const timeline = page.getByTestId("shell-v2-build-timeline");
    const center = grid.locator(".shell-v2-cockpit-center");
    const track = grid.getByTestId("shell-v2-track");
    const right = grid.getByTestId("shell-v2-right-stack");
    const splitter = page.getByRole("separator", { name: "Overlord chat width" });
    await timeline.waitFor();
    assert.equal(await grid.getAttribute("data-build"), "true");
    assert.equal(await track.count(), 0);
    assert.equal(await splitter.count(), 1, "Build has the chat divider too");
    assert.deepEqual(await grid.locator(":scope > *").evaluateAll(nodes => nodes.map(node => node.className)), [
      "shell-v2-rail-slot", "shell-v2-build-timeline", "shell-v2-cockpit-center", "shell-v2-splitter shell-v2-chat-splitter", "shell-v2-right-stack",
    ]);

    const stationBar = page.locator(".shell-v2-station-bar");
    assert.equal(await header.locator(".shell-v2-cockpit-menu, .shell-v2-cockpit-stations").count(), 0);
    const desktopStrip = stationBar.getByTestId("shell-v2-station-strip");
    assert.equal(await desktopStrip.getByRole("button").count(), 9); // nine primary stations (Direction tab removed in B6); the rest sit behind More
    for (const width of [1440, 1920, 2560, 3840]) {
      await page.setViewportSize({ width, height: 1080 });
      const [transport, tabs, workspace] = await Promise.all([header.boundingBox(), stationBar.boundingBox(), grid.boundingBox()]);
      assert.ok(transport.y + transport.height <= tabs.y && tabs.y + tabs.height <= workspace.y,
        `${width}px: station bar fits between transport and workspace`);
      assert.ok(await desktopStrip.evaluate(strip => strip.scrollWidth <= strip.clientWidth + 1),
        `${width}px: all station tabs fit`);
    }
    await page.setViewportSize({ width: 1920, height: 1080 });

    const safeArea = await page.context().newCDPSession(page);
    await safeArea.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 17, right: 23, bottom: 31 } });
    assert.deepEqual(await grid.evaluate(node => {
      const style = getComputedStyle(node);
      return [style.paddingLeft, style.paddingRight, style.paddingBottom];
    }), ["17px", "23px", "31px"]);
    await safeArea.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
    await safeArea.detach();

    async function checkComposer(viewportWidth, build) {
      const toggle = right.locator(".shell-v2-right-toggle");
      const chat = right.getByRole("region", { name: "Overlord chat" });
      const draft = chat.getByPlaceholder("Steer Overlord");
      await draft.waitFor();
      const textarea = await draft.boundingBox();
      const bounds = await right.boundingBox();
      const send = await chat.getByRole("button", { name: "Send", exact: true }).boundingBox();
      const picker = chat.getByRole("button", { name: /Model:.*Thinking:/ });
      await picker.waitFor({ timeout: 15_000 });
      const pickerBox = await picker.boundingBox();
      assert.ok(pickerBox.width >= 24 && pickerBox.height >= 24);
      assert.ok(pickerBox.y >= textarea.y + textarea.height);
      assert.ok(textarea.width >= 98, `${viewportWidth}px viewport: ${textarea.width}px draft in ${bounds.width}px stack`);
      assert.ok(send.x >= bounds.x && send.x + send.width <= bounds.x + bounds.width);
      assert.ok(Math.abs(send.y + send.height / 2 - (pickerBox.y + pickerBox.height / 2)) <= 1);
      const messages = await chat.locator(".timeline").boundingBox();
      const chatBounds = await chat.boundingBox();
      assert.ok(messages.height >= 180, `${viewportWidth}px viewport: ${messages.height}px available for chat messages`);
      assert.ok(send.y + send.height <= chatBounds.y + chatBounds.height);
      assert.ok(chatBounds.y + chatBounds.height <= bounds.y + bounds.height);
      assert.ok(await right.evaluate(node => node.scrollWidth <= node.clientWidth));
      if (!build) {
        // One Decide removes the "Needs you" section from the right stack (moved to the header Decide button);
        // Bugs hits and Overlord chat remain stacked with chat taller than Bugs.
        assert.equal(await right.locator('section[aria-label="Needs you"]').count(), 0);
        assert.equal(await header.getByTestId("shell-v2-decide-open").isVisible(), true);
        assert.ok(await right.evaluate(node => {
          const panels = Array.from(node.querySelectorAll(".shell-v2-right-panels > section"), panel => panel.getBoundingClientRect());
          return panels.length === 2 && panels[1].top >= panels[0].bottom
            && panels[1].height > panels[0].height;
        }));
      }
      assert.equal(await toggle.isVisible(), false);
      t.diagnostic(`${viewportWidth}px viewport: ${Math.round(textarea.width)}px draft / ${Math.round(bounds.width)}px right column`);
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    await checkComposer(1280, true);
    const stationsToggle = stationBar.locator(".shell-v2-cockpit-stations > summary");
    await stationsToggle.click();
    await desktopStrip.getByRole("button", { name: "Try", exact: true }).focus();
    await page.keyboard.press("Escape");
    assert.equal(await desktopStrip.isVisible(), false);
    assert.equal(await stationsToggle.evaluate(node => document.activeElement === node), true);
    await page.setViewportSize({ width: 1920, height: 1080 });

    await page.locator("#station-tab-usage").click();
    const panel = page.getByTestId("shell-v2-station-panel");
    await panel.waitFor();
    assert.equal(await timeline.count(), 0);
    assert.equal(await track.count(), 0, "no Promise track column on a station (removed 12-22, its list is Timeline's Coming)");
    assert.equal(await page.getByRole("separator", { name: "Track width" }).count(), 0);
    assert.equal(await right.isVisible(), true);
    assert.equal(await splitter.isVisible(), true);
    assert.equal(await grid.getAttribute("data-build"), null);
    assert.deepEqual(await panel.boundingBox(), await center.boundingBox(), "station fills the center column");
    const columns = await grid.locator(":scope > *").evaluateAll(nodes =>
      nodes.map(node => [node.className, node.getBoundingClientRect().left, node.getBoundingClientRect().right]));
    assert.deepEqual(columns.map(([name]) => name), [
      "shell-v2-rail-slot", "shell-v2-cockpit-center", "shell-v2-splitter shell-v2-chat-splitter", "shell-v2-right-stack",
    ]);
    for (let i = 1; i < columns.length; i++) assert.ok(columns[i - 1][2] <= columns[i][1]);

    await page.setViewportSize({ width: 1280, height: 800 });
    await checkComposer(1280, false);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await stationBar.locator(".shell-v2-cockpit-stations").waitFor({ state: "detached" });
    await page.locator("#station-tab-try").waitFor();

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

test("Overlord chat splitter clamps, persists and resets its width", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Ausage",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
    });
    const splitter = page.getByRole("separator", { name: "Overlord chat width" });
    const stack = page.getByTestId("shell-v2-right-stack");
    await splitter.waitFor({ timeout: 15_000 });
    const value = async (name = "now") => Number(await splitter.getAttribute(`aria-value${name}`));
    const defaultWidth = await value();
    assert.equal(Math.round((await stack.boundingBox()).width), defaultWidth);
    const handle = await splitter.boundingBox();
    const x = handle.x + handle.width / 2;
    const y = handle.y + handle.height / 2;

    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 96, y, { steps: 4 });
    await page.mouse.up();
    assert.equal(await value(), defaultWidth + 96);
    assert.equal(Math.round((await stack.boundingBox()).width), defaultWidth + 96);
    await page.reload();
    await splitter.waitFor();
    assert.equal(await value(), defaultWidth + 96);

    await splitter.press("ArrowRight");
    const narrower = await value();
    assert.ok(narrower < defaultWidth + 96);
    await splitter.press("ArrowLeft");
    assert.equal(await value(), defaultWidth + 96);

    await splitter.press("End");
    const wideMaximum = await value("max");
    assert.equal(await value(), wideMaximum);
    await splitter.press("ArrowLeft");
    assert.equal(await value(), wideMaximum);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForFunction(() => {
      const splitter = document.querySelector('[aria-label="Overlord chat width"]');
      return Number(splitter?.getAttribute("aria-valuemax")) < 700
        && splitter?.getAttribute("aria-valuenow") === splitter?.getAttribute("aria-valuemax");
    });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.waitForFunction(width =>
      Number(document.querySelector('[aria-label="Overlord chat width"]')?.getAttribute("aria-valuenow")) === width,
    wideMaximum);

    await splitter.press("Home");
    const minimum = await value("min");
    assert.equal(await value(), minimum);
    await splitter.press("ArrowRight");
    assert.equal(await value(), minimum);
    assert.ok((await stack.getByRole("textbox", { name: "Message Overlord" }).boundingBox()).width >= 98);
    await splitter.dblclick();
    assert.equal(await value(), defaultWidth);
    await page.reload();
    await splitter.waitFor();
    assert.equal(await value(), defaultWidth);

    await splitter.press("ArrowLeft");
    await splitter.press("Enter");
    assert.equal(await value(), defaultWidth);
    await page.setViewportSize({ width: 700, height: 844 });
    assert.equal(await splitter.isVisible(), false);
  });
});
