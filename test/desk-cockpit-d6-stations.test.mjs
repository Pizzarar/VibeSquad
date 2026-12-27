import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { activeTabId, getPanes, openAgent, resolveTabKind } from "../src/panes.ts";
import { stationTabs } from "../src/stations/catalog.ts";
import { getStations, registerStation } from "../src/stations/index.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

test("station catalog and body registry keep the mock order and support replacing a descriptor by id", () => {
  // Direction queue (n: 15) was removed in One Decide (cd0d8d5cc): Decide is the one place for asks.
  assert.deepEqual(stationTabs.map(tab => tab.n).sort((a, b) => a - b), [...Array(15).keys(), 16]);
  assert.equal(new Set(stationTabs.map(tab => tab.id)).size, 16);
  assert.deepEqual(stationTabs.slice(0, 4).map(tab => tab.id), ["try", "timeline", "storybook", "blueprint"]);
  const descriptor = { ...stationTabs.find(tab => tab.id === "wireframe"), Body: () => null };
  registerStation({ ...stationTabs.find(tab => tab.id === "usage"), Body: () => null });
  registerStation(descriptor);
  registerStation({ ...descriptor, label: "Updated Wireframe" });
  assert.deepEqual(getStations().map(station => station.label), ["Updated Wireframe", "Usage"]);
});

test("wireframe mock and screen tabs route to different payloads without changing agent tabs", () => {
  openAgent("agent-123");
  assert.equal(resolveTabKind(activeTabId(getPanes())), null);
  openAgent("wireframe:settings", "other");
  assert.deepEqual(resolveTabKind(activeTabId(getPanes())), { kind: "wireframe", screenId: "settings" });
  assert.deepEqual(resolveTabKind("wireframe:mock:artifact-1"), { kind: "wireframe", artifactId: "artifact-1" });
  assert.deepEqual(resolveTabKind("station:blueprint"), { kind: "station", stationId: "blueprint" });
  for (const empty of ["wireframe:", "wireframe:mock:", "station:", null]) assert.equal(resolveTabKind(empty), null);
  assert.equal(getPanes().leftActiveId, "agent-123");
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("station takeover keeps attention (no Promise track column), labels concepts, pins a hit, and Esc returns focus to Try", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })]],
      defaultTimeout: 8_000,
    });
    const strip = page.getByTestId("shell-v2-station-strip");
    await strip.waitFor();
    const insets = await strip.locator("..").evaluate(node => {
      const style = getComputedStyle(node);
      return [parseFloat(style.paddingInlineStart), parseFloat(style.paddingInlineEnd)];
    });
    assert.ok(insets.every(inset => inset >= 4), "The station strip keeps its minimum safe-area padding");
    assert.equal(await strip.getByRole("button").count(), 16);
    assert.equal(await strip.getByRole("button", { name: /, Next$/ }).count(), 0);
    const panel = page.getByTestId("shell-v2-station-panel");
    const decideBtn = page.getByTestId("shell-v2-decide-open"); // One Decide: header Decide button replaces the rail's Needs you
    const monitor = page.locator(".shell-v2-center");
    const usage = strip.getByRole("button", { name: "Usage", exact: true });
    await usage.click();
    await panel.getByText("Live", { exact: true }).waitFor();
    assert.equal(await page.getByTestId("shell-v2-track").count(), 0, "no Promise track column (removed 12-22; its list is Timeline's Coming)");
    assert.equal(await decideBtn.isVisible(), true);
    assert.equal(await page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" }).count(), 0);
    assert.equal(await monitor.isVisible(), false);
    for (const name of ["Playtest", "Dial Room", "Soundboard"]) {
      await strip.getByRole("button", { name, exact: true }).click();
      const body = panel.locator(".shell-v2-station-body");
      const card = body.getByTestId("station-concept");
      await card.getByRole("heading", { name: "Concept: coming later" }).waitFor();
      await panel.locator("header").getByText("Concept", { exact: true }).waitFor();
      assert.equal(await panel.getByText("Live", { exact: true }).count(), 0);
      assert.equal(await body.locator(":scope > *").count(), 1);
      assert.equal(await body.locator("button, input, li, tr, [role=listitem]").count(), 0);
      assert.doesNotMatch(await body.innerText(), /\d/);
    }
    await panel.getByRole("button", { name: "Pin a hit" }).click();
    await panel.getByRole("heading", { name: "Concept: coming later" }).click();
    // The station hit bar is gone: the only chat is the right-side One Chat.
    assert.equal(await panel.getByRole("textbox").count(), 0);
    // The pinned spot is the context that Ask Overlord drops into the One Chat draft.
    assert.equal(await panel.getAttribute("data-looking-at"), "Concept: coming later");
    assert.equal(await panel.getByRole("button", { name: /Send hit|Looks wrong|Tell Bugs/ }).count(), 0);
    const ask = panel.getByRole("button", { name: "Ask Overlord", exact: true });
    await ask.click();
    const draft = page.locator("#shell-v2-overlord-chat .composer textarea");
    await draft.waitFor();
    const text = await draft.inputValue();
    assert.match(text, /Station: .+/);
    assert.match(text, /Looking at: Concept: coming later/);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });
    // df03b2ba3 made Try a panel-opening tab off-cockpit (tryOpensPanel = !cockpit || skinOn): Escape leaves no tab pressed
    // and returns focus to the station tab that was open (Soundboard).
    const tryTab = strip.getByRole("button", { name: "Try", exact: true });
    const soundTab = strip.getByRole("button", { name: "Soundboard", exact: true });
    assert.equal(await tryTab.getAttribute("aria-pressed"), "false");
    assert.equal(await soundTab.getAttribute("aria-pressed"), "false");
    // The restored tab must get focus and then HOLD it past focusOneChat's 1.5s window, so a late tick that steals it back is caught.
    await soundTab.evaluate(node => new Promise(resolve => {
      const start = Date.now();
      let since = 0;
      const check = () => {
        const now = Date.now();
        if (document.activeElement === node) since = since || now; else since = 0;
        if ((since && now - since >= 1600) || now - start > 3500) resolve();
        else setTimeout(check, 25);
      };
      check();
    }));
    assert.equal(await soundTab.evaluate(node => document.activeElement === node), true);

    // Resize the strip itself to the narrowest desktop fallback. A real phone uses PhoneCockpit.
    await strip.evaluate(node => { node.style.width = "320px"; node.style.boxSizing = "border-box"; });
    const squad = strip.getByRole("button", { name: "Squad", exact: true });
    await squad.click();
    await panel.getByText("Live", { exact: true }).waitFor();
    assert.equal(await strip.evaluate(node => node.scrollWidth > node.clientWidth && node.scrollLeft > 0), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.goto(baseUrl + "/?demo=1&riff=1&focus=1&agent=wireframe%3Amock%3Aartifact-1");
    try {
      await panel.waitFor();
      assert.equal(await panel.getAttribute("data-looking-at"), "Mock artifact-1");
      assert.equal(new URL(page.url()).searchParams.get("agent"), "wireframe:mock:artifact-1");
      // idea-3219 M1: the cold-load spot reaches the Ask Overlord draft too, not just the data attribute.
      await panel.getByRole("button", { name: "Ask Overlord", exact: true }).click();
      const coldDraft = page.locator("#shell-v2-overlord-chat .composer textarea");
      await coldDraft.waitFor();
      assert.match(await coldDraft.inputValue(), /Looking at: Mock artifact-1/);
    } catch (error) {
      t.diagnostic(JSON.stringify({ url: page.url(), selected: await strip.locator("[aria-pressed=true]").allTextContents(),
        panel: (await panel.allTextContents()).map(text => text.slice(0, 300)) }));
      throw error;
    }
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached" });

    await page.setViewportSize({ width: 320, height: 780 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await strip.count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});

test("project cockpit stations replace the Build workspace beneath the station strip", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })]],
      defaultTimeout: 8_000,
    });
    const strip = page.getByTestId("shell-v2-station-strip");
    const center = page.locator(".shell-v2-cockpit-center");
    const overview = center.getByTestId("shell-v2-build-overview");
    const timeline = page.getByTestId("shell-v2-build-timeline");
    const panel = center.getByTestId("shell-v2-station-panel");
    const tryTab = strip.getByRole("button", { name: "Try", exact: true });
    await overview.waitFor();
    await timeline.waitFor();
    assert.equal(await tryTab.getAttribute("aria-pressed"), "true");
    assert.ok((await strip.boundingBox()).y < (await center.boundingBox()).y, "Station tabs appear above the workspace");

    const moreMenu = page.locator("details.shell-v2-station-more");
    for (const name of ["Storybook", "Blueprint", "Darkroom", "Wireframe", "Conference", "Inbox", "Gallery", "Squad"]) {
      // Inbox and Squad live behind More; open it, and choosing a station closes it again.
      const behindMore = name === "Inbox" || name === "Squad";
      if (behindMore) await moreMenu.locator("summary").click();
      const tab = (behindMore ? moreMenu : strip).getByRole("button", { name, exact: true });
      await tab.click();
      if (behindMore) assert.equal(await moreMenu.evaluate(node => node.open), false);
      const pressed = behindMore ? moreMenu.locator("button[id^='station-tab-']", { hasText: name }) : tab;
      await panel.locator(".shell-v2-station-header").getByText("Live", { exact: true }).waitFor();
      assert.equal(await pressed.getAttribute("aria-pressed"), "true");
      assert.equal(await overview.count(), 0);
      assert.equal(await timeline.count(), 0);
      assert.deepEqual(await panel.boundingBox(), await center.boundingBox(), name + " fills the center column");
      assert.equal(await page.getByTestId("shell-v2-track").count(), 0, name + ": no Promise track column");
      assert.equal(await page.locator(".shell-v2-right-stack").isVisible(), true);
    }

    await tryTab.click();
    await panel.waitFor({ state: "detached" });
    await overview.waitFor();
    await timeline.waitFor();
  });
});

test("registered Release station renders display-only: no send/ask/hit controls one GET to the log endpoint and zero writes (non-demo mocked feed)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/log**", route => route.fulfill({ json: [{ ts: "2026-12-21T01:00:00Z", agent: "x", lane: "", type: "done", text: "release FAIL 3/3/0 abc1234" }, { ts: "2026-12-21T00:00:00Z", agent: "x", lane: "", type: "done", text: "release malformed ???" }] })],
      ],
      defaultTimeout: 8_000,
    });
    const writes = [];
    const logGets = [];
    page.on("request", request => { if (request.url().includes("/__vibesquad/log") && request.method() === "GET") logGets.push(request.url()); });
    page.on("request", request => { if (request.method() !== "GET" && request.method() !== "HEAD") writes.push(request.method() + " " + request.url()); });
    const strip = page.getByTestId("shell-v2-station-strip");
    await strip.waitFor();
    await page.waitForLoadState("networkidle");
    const before = logGets.length; // the shell itself may read the feed; the station must add exactly one GET
    await page.locator("details.shell-v2-station-more > summary").click();
    await page.locator("details.shell-v2-station-more").getByRole("button", { name: "Release", exact: true }).click();
    const panel = page.getByTestId("shell-v2-station-panel");
    await panel.getByTestId("release-station").waitFor();
    for (const name of ["Ask Overlord", "Send to lane", "Send hit", "Pin a hit"]) {
      assert.equal(await panel.getByRole("button", { name: new RegExp(name) }).count(), 0, name);
    }
    assert.equal(await panel.getByRole("textbox").count(), 0);
    assert.equal(await panel.locator("form, button").count(), 0);
    await panel.getByTestId("release-lines").getByText(/release FAIL 3\/3\/0 abc1234/).waitFor();
    assert.equal(logGets.length - before, 1, logGets.join(" "));
    assert.deepEqual(writes, []);
    assert.doesNotMatch(await panel.getByTestId("release-station").innerText(), /Ready|Not ready|Handed off/);
  });
});
