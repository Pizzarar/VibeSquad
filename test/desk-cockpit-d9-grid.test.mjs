import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("Inspector supports lane selection beside scheduled work and shows lane activity with an empty track", { skip, timeout: 35_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const project = "inspector-test";
    const exploringLanes = [
      { id: "first-look", name: "First look" },
      { id: "second-look", name: "Second look", state: "done" },
      ...Array.from({ length: 14 }, (_, index) => ({ id: `explore-${index}`, name: `Explore ${index}` })),
    ];
    // The shot keeps the demo Overlord composer and counts its live lanes among the sixteen cards.
    const shotLaneIds = ["ui-bois", "riffbot", "vibesquad", "bug-chaser", ...exploringLanes.slice(0, 12).map(lane => lane.id)];
    let lanes = exploringLanes;
    let showSecond = true;
    const { page } = await openPage({
      defaultTimeout: 5000,
      url: baseUrl + "/?demo=1&riff=1&team=" + project + "&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: { ...TEAMS_REGISTRY, teams: [
          ...TEAMS_REGISTRY.teams.map(team => ({ ...team, lanes: [...team.lanes, ...exploringLanes] })),
          { id: project, name: "Inspector test", color: "#b07cf5", lanes },
        ] } })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: {
          work: [{ workId: "inspector-job", project, lane: "first-look", state: "queued", nextAction: "Review the preview" }],
          projects: {},
        } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { stages: {
          vibesquad: Object.fromEntries(shotLaneIds.map(id => [id, { stage: "exploring" }])),
          [project]: Object.fromEntries(lanes.filter(({ id }) => showSecond || id !== "second-look")
            .map(({ id }) => [id, { stage: "exploring" }])),
        } } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/inbox?*", route => route.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: {
          stale: { built: "80de7725", head: "ac123456", behind: 2 },
        } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
      ],
    });
    const inspector = page.getByTestId("shell-v2-inspector");
    await inspector.getByRole("heading", { name: "First look" }).waitFor({ timeout: 5000 });
    await inspector.getByRole("heading", { name: "Lane activity" }).waitFor();
    await inspector.getByText("No lead assigned").waitFor();
    await inspector.getByText("No activity yet").waitFor();
    await inspector.getByText("No non-metric events for this lane yet.").or(inspector.getByTestId("boring-ctx-feed")).waitFor();
    assert.equal(await inspector.locator("dt", { hasText: "In flight" }).locator("+ dd").innerText(), "0");
    await inspector.getByRole("button", { name: "Open lane" }).waitFor();
    assert.equal(await inspector.getByTestId("shell-v2-selected-card").count(), 0);
    const grid = page.getByTestId("shell-v2-cockpit-grid");
    const exploring = grid.getByRole("region", { name: "Exploring" });
    const second = exploring.getByRole("button", { name: /Second look/ });
    await exploring.getByText("+8 more", { exact: true }).waitFor();
    await second.click();
    await inspector.getByRole("heading", { name: "Second look" }).waitFor({ timeout: 5000 });
    assert.equal(await second.getAttribute("aria-pressed"), "true");
    assert.equal(await inspector.getByTestId("shell-v2-inspector-lane").getAttribute("data-lane-id"), "second-look");
    await second.click();
    await inspector.getByRole("heading", { name: "First look" }).waitFor();
    assert.equal(await second.getAttribute("aria-pressed"), "false");

    await second.click();
    showSecond = false;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await second.waitFor({ state: "detached" });
    await inspector.getByRole("heading", { name: "First look" }).waitFor();
    showSecond = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await second.waitFor();
    assert.equal(await second.getAttribute("aria-pressed"), "false");

    lanes = [];
    await page.route("**/__vibesquad/scheduler/status", route => route.fulfill({ status: 503 }));
    await page.reload();
    await inspector.getByRole("heading", { name: "No lanes to inspect yet" }).waitFor();
    const emptyGrid = page.getByTestId("shell-v2-cockpit-grid");
    const emptyTrack = emptyGrid.getByTestId("shell-v2-track");
    await emptyTrack.locator(":scope[data-empty]").waitFor();
    const [trackBox, centerBox] = await Promise.all([
      emptyTrack.boundingBox(), emptyGrid.locator(".shell-v2-cockpit-center").boundingBox(),
    ]);
    assert.ok(Math.abs(trackBox.height - centerBox.height) <= 1, "A track with no lanes still fills its column");
    await inspector.getByText(/Details appear here/).waitFor();
    await emptyTrack.getByText("Could not load Promise progress.").waitFor();
    await page.route("**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } }));
    await emptyTrack.getByRole("button", { name: "Retry", exact: true }).click();
    await emptyTrack.getByRole("heading", { name: "Concept: coming later" }).waitFor();
    assert.equal(await emptyTrack.getByTestId("shell-v2-live-lane").count(), 0);


    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1");
    await grid.getByTestId("shell-v2-track").getByText("Live", { exact: true }).waitFor();
    assert.equal(await exploring.count(), 0);
    await inspector.getByRole("heading", { name: "Lane activity" }).waitFor();
    const stage = grid.getByText("No registered web preview for this project.");
    await stage.waitFor();
    await grid.getByText("No recent merges in the project log.").waitFor();
    assert.equal(await grid.locator("iframe").count(), 0);
    const notice = page.getByTestId("stale-build-banner");
    const composer = grid.getByRole("textbox", { name: "Message Overlord" });
    const shots = process.env.VS_TEST_D9_SHOTS;
    for (const [width, height] of [[1600, 900], [1920, 1080], [2560, 1369]]) {
      await page.setViewportSize({ width, height });
      const toastBox = await notice.boundingBox();
      const composerBox = await composer.boundingBox();
      assert.ok(toastBox && composerBox && toastBox.y + toastBox.height <= composerBox.y,
        `${width}px: build notice clears the composer`);
      assert.ok(await stage.isVisible() && await inspector.getByRole("heading", { name: "Lane activity" }).isVisible());
      if (shots) await page.screenshot({ path: join(shots, `cockpit-empty-${width}.png`), animations: "disabled" });
    }
  });
});

test("Inspector hides metrics by default and can show and hide them again", { skip, timeout: 35_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const lane = { id: "desk", name: "Desk" };
    const entries = [
      { type: "decision", text: "Keep the activity feed compact" },
      { type: "done", text: "Verified the activity feed" },
      { type: "metric", text: "Worker timing sample" },
    ].map(entry => ({ ...entry, lane: lane.id, agent: "worker", ts: "2026-12-19T22:00:00Z" }));
    const requests = [];
    let metricOnly = false;
    const { page } = await openPage({
      url: baseUrl + "/?team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: { ...TEAMS_REGISTRY, teams: [
          { ...TEAMS_REGISTRY.teams[0], lanes: [lane] },
        ] } })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
        ["**/__vibesquad/log?*", route => {
          const query = new URL(route.request().url()).searchParams;
          if (query.get("lane") !== lane.id) return route.fulfill({ json: [] });
          requests.push(query.get("excludeMetrics"));
          // Simulate a cached response from an older server to exercise the defensive filter.
          return route.fulfill({ json: metricOnly ? entries.slice(-1) : entries });
        }],
      ],
    });
    const inspector = page.getByTestId("shell-v2-inspector");
    const toggle = inspector.getByTestId("shell-v2-inspector-metrics-toggle");
    const decision = inspector.getByText(entries[0].text);
    const metric = inspector.getByText(entries[2].text);
    await decision.waitFor({ timeout: 5000 });
    await inspector.getByText(entries[1].text).waitFor();
    assert.equal(await metric.count(), 0);
    assert.equal(requests[0], "1");
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");

    const waitForLog = exclude => page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/__vibesquad/log" && url.searchParams.get("lane") === lane.id
        && url.searchParams.get("excludeMetrics") === exclude;
    });
    let loaded = waitForLog(null);
    await toggle.click();
    await loaded;
    await metric.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");

    loaded = waitForLog("1");
    await toggle.press("Space");
    await loaded;
    await metric.waitFor({ state: "detached" });
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    assert.ok(await decision.isVisible());

    metricOnly = true;
    loaded = waitForLog("1");
    await page.reload();
    await loaded;
    await inspector.getByText("No non-metric events for this lane yet.").waitFor();
    await toggle.click();
    await metric.waitFor();
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
});

test("Overlord chat splitter clamps, persists and resets its width", { skip, timeout: 35_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
    });
    const splitter = page.getByRole("separator", { name: "Overlord chat width" });
    const stack = page.getByTestId("shell-v2-right-stack");
    await splitter.waitFor({ timeout: 5000 });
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

test("D-9 project cockpit embeds Try above the Inspector and fits desktop, tablet, and phone", { skip, timeout: 90_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const project = "vibesquad";
    const registry = { ...TEAMS_REGISTRY, teams: TEAMS_REGISTRY.teams.map(team => ({
      ...team, lanes: [...team.lanes,
        ...Array.from({ length: 50 }, (_, index) => ({ id: `idle-${index}`, name: `Idle lane ${index}` })),
        { id: "active-lane", name: "Active lane" },
        { id: "swarm-opus", name: "Hidden swarm", hidden: true },
        { id: "swarm-astra", name: "Archived swarm", state: "done" },
        { id: "removed", name: "Removed lane", state: "removed" },
      ],
    })) };
    const work = [
      { workId: "preview", state: "done", nextAction: "Preview port" },
      { workId: "track", state: "done", nextAction: "Promise cards" },
      { workId: "undo", state: "blocked", nextAction: "Undo toast", spend: { usd: 1.9, tokens: 9600 },
        spendingLimit: { maxUsd: 3 }, deadlineAt: new Date(Date.now() + (3 * 60 + 12) * 60_000).toISOString(), promiseRef: "Undo after marking a preview good" },
      { workId: "phone", state: "active", nextAction: "Phone layout" },
    ].map(item => ({ ...item, project, lane: item.workId === "phone" ? "active-lane" : "vibesquad" }));
    const proposal = { laneId: "vibesquad", authorizationState: "none", proposal: {
      id: "d9-proposal", title: "Auto-rollback guard", status: "open", revision: 1,
      promise: { kind: "deliver", direction: "Check rollback after marking a preview good", spendingLimit: { maxUsd: 3.5 } },
    } };
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad",
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/__vibesquad/leave?*", route => route.fulfill({ json: { projects: [{ id: project, keepBuilding: true }] } })],
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work, projects: {
          [project]: { waveNumber: 3, kickoffCount: 3, today: { landed: 14, hitsFixed: 2, decided: 4 },
            spendingLimit: { maxUsd: 25 }, agentSpend: [{ agent: "Preview worker", usd: 1.9 }] },
        } } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [proposal], ...proposal } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [{ projectId: project,
          playable: [{ kind: "version", versionId: "pv_d9fixture", status: "ready", label: "Wave 3 preview", href: baseUrl + "/d9-preview" }],
        }] } })],
        ["**/d9-preview", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
          <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
          <style>body{font:16px system-ui;background:#f3f0fb;color:#211938;margin:24px} article{background:white;padding:20px;border-radius:8px;border:1px solid #d8d1e9} button{padding:8px 16px}</style>
          <h1>Wave 3 · Try-first loop</h1><article><h2>Undo after marking a preview good</h2>
          <p>Mark the preview good, then use Undo to restore its prior state.</p>
          <button onclick="this.textContent=this.textContent==='Mark good'?'Undo':'Mark good'">Mark good</button></article>` })],
        ["**/__vibesquad/inbox?teamId=vibesquad", route => route.fulfill({ json: { ok: true, cards: [{
          id: "d9-hit", teamId: project, intent: "apply", source: "owner-playtest", text: "[Owner playtest]\nUndo timer jumps",
          createdAt: "2026-12-19T22:00:00Z", telemetry: { versionId: "pv_d9fixture" },
        }] } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [{
          id: "d9-decision", squad: project, lane: "desk", kind: "yesno", ask: "Ship wave 3 after the phone smoke check?",
          decides: "Sets when wave 3 ships.", alts: ["Yes, ship", "No, wait"], lean: "Yes, ship", ts: Date.now(),
        }] } })],
      ],
    });
    const grid = page.getByTestId("shell-v2-cockpit-grid");
    const header = page.locator(".shell-v2-header");
    await header.getByTestId("shell-v2-ship-wave").waitFor();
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
    const inspector = grid.getByTestId("shell-v2-inspector");
    const stack = grid.getByTestId("shell-v2-right-stack");
    async function checkComposer(viewportWidth) {
      const toggle = stack.getByRole("button", { name: "Needs you, Bugs and Overlord" });
      if (await toggle.isVisible() && await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
      const chat = stack.getByRole("region", { name: "Overlord chat" });
      const draft = chat.getByPlaceholder("Steer Overlord");
      await draft.waitFor();
      const textarea = await draft.boundingBox();
      const bounds = await stack.boundingBox();
      const send = await chat.getByRole("button", { name: "Send", exact: true }).boundingBox();
      const picker = chat.getByRole("button", { name: /Model:.*Thinking:/ });
      await picker.waitFor({ timeout: 5000 });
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
      assert.ok(await stack.evaluate(node => node.scrollWidth <= node.clientWidth));
      assert.ok(await stack.evaluate(node => {
        const panels = Array.from(node.querySelectorAll(".shell-v2-right-panels > section"), panel => panel.getBoundingClientRect());
        return panels.length === 3 && panels.every((panel, index) => !index || panel.top >= panels[index - 1].bottom)
          && panels[2].height > Math.max(panels[0].height, panels[1].height);
      }));
      assert.equal(await toggle.isVisible(), false);
      t.diagnostic(`${viewportWidth}px viewport: ${Math.round(textarea.width)}px draft / ${Math.round(bounds.width)}px right column`);
    }
    const stage = grid.getByTestId("shell-v2-try-monitor");
    const selected = inspector.getByTestId("shell-v2-selected-card");
    await selected.waitFor();
    assert.equal(await selected.getAttribute("data-work-id"), "undo");
    const columns = await grid.locator(":scope > *").evaluateAll(nodes =>
      nodes.map(node => [node.className, node.getBoundingClientRect().left, node.getBoundingClientRect().right]));
    assert.deepEqual(columns.map(([name]) => name), ["shell-v2-rail-slot", "shell-v2-track", "shell-v2-cockpit-center", "shell-v2-chat-splitter", "shell-v2-right-stack"]);
    for (let i = 1; i < columns.length; i++) assert.ok(columns[i - 1][2] <= columns[i][1]);
    assert.equal(await page.locator(".boring-station-bar:visible").count(), 0);
    assert.equal(await stage.locator("xpath=ancestor::dialog").count(), 0);
    assert.ok((await inspector.boundingBox()).y > (await stage.boundingBox()).y);
    await stage.frameLocator("iframe").getByRole("button", { name: "Mark good" }).click();
    await stage.frameLocator("iframe").getByRole("button", { name: "Undo" }).waitFor();
    await stage.getByRole("button", { name: "Approve", exact: true }).waitFor();
    await stage.getByText("Your hits (1)").waitFor();
    const needs = stack.getByRole("region", { name: "Needs you" });
    const needsToggle = needs.getByRole("button", { name: /^Needs you/ });
    const yes = needs.getByRole("button", { name: "Yes, ship", exact: true });
    await yes.waitFor();
    assert.equal(await needsToggle.getAttribute("aria-expanded"), "true");
    const hits = stack.getByRole("region", { name: "Bugs hits" });
    const hitsToggle = hits.getByRole("button", { name: "Bugs hits", exact: true });
    await hits.getByText("Undo timer jumps").waitFor();
    assert.equal(await hitsToggle.getAttribute("aria-expanded"), "true");
    await needsToggle.click();
    await yes.waitFor({ state: "hidden" });
    assert.equal(await hitsToggle.getAttribute("aria-expanded"), "true");
    await needsToggle.click();
    await yes.waitFor();
    await checkComposer(1920);
    const log = stack.getByRole("region", { name: "Overlord chat" }).locator(".timeline");
    const tools = log.locator(".shell-v2-chat-tool > summary, .tl-tool[aria-expanded]");
    await tools.first().waitFor();
    const targets = stack.locator(".shell-v2-right-disclosure, .shell-v2-chat-tool > summary, .tl-tool[aria-expanded]");
    const targetHeights = await targets.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
    assert.ok(targetHeights.length > 2 && targetHeights.every(height => height >= 24),
      `disclosure targets must be at least 24px high: ${targetHeights.join(", ")}`);
    assert.equal(await log.getAttribute("role"), "log");
    assert.equal(await log.getAttribute("aria-live"), "polite");
    assert.equal(await log.getAttribute("aria-relevant"), "additions");
    const stationBar = page.locator(".shell-v2-station-bar");
    assert.equal(await header.locator(".shell-v2-cockpit-menu, .shell-v2-cockpit-stations").count(), 0);
    const desktopStrip = stationBar.getByTestId("shell-v2-station-strip");
    assert.equal(await desktopStrip.getByRole("button").count(), 16);
    for (const width of [1440, 1920, 2560, 3840]) {
      await page.setViewportSize({ width, height: 1080 });
      const [transport, tabs, workspace] = await Promise.all([header.boundingBox(), stationBar.boundingBox(), grid.boundingBox()]);
      assert.ok(transport.y + transport.height <= tabs.y && tabs.y + tabs.height <= workspace.y,
        `${width}px: station bar fits between transport and workspace`);
      assert.ok(await desktopStrip.evaluate(strip => strip.scrollWidth <= strip.clientWidth + 1),
        `${width}px: all station tabs fit`);
    }
    await page.setViewportSize({ width: 1920, height: 1080 });

    const chat = stack.getByRole("region", { name: "Overlord chat" });
    const draft = chat.getByPlaceholder("Steer Overlord");
    await draft.fill("Keep this draft.");
    await chat.getByRole("button", { name: "Focus on hits", exact: true }).click();
    assert.equal(await draft.inputValue(), "Keep this draft.\nFocus on the preview hits.");
    await draft.clear();
    const chatShots = process.env.VS_TEST_CHAT_SHOTS;
    for (const [width, height] of [[2560, 1369], [1920, 1080], [1600, 900]]) {
      await page.setViewportSize({ width, height });
      await checkComposer(width);
      const bugsBounds = await hits.boundingBox();
      const chatHeader = await chat.locator(":scope > header").boundingBox();
      const gap = chatHeader.y - bugsBounds.y - bugsBounds.height;
      t.diagnostic(`${width}x${height}: ${gap}px from Bugs hits to Overlord header`);
      assert.ok(gap >= 0 && gap <= 8, `Overlord header should follow Bugs hits: ${gap}px gap`);
      const layouts = await log.evaluate(node => {
        const composer = node.closest(".drawer").querySelector(".composer");
        const column = node.closest(".shell-v2-right-stack");
        function measure() {
          const viewport = node.getBoundingClientRect();
          const rows = [...node.children].filter(row => row.textContent.trim() && !row.matches(".tl-jump-bottom"))
            .map(row => row.getBoundingClientRect());
          const firstVisible = rows.find(row => row.bottom > viewport.top && row.top < viewport.bottom);
          return {
            below: Math.round(column.getBoundingClientRect().bottom - composer.getBoundingClientRect().bottom),
            above: firstVisible ? Math.round(Math.max(0, firstVisible.top - viewport.top)) : Infinity,
            trailing: Math.round(viewport.bottom - rows.at(-1).bottom),
            height: Math.round(viewport.height),
            scrollRange: node.scrollHeight - node.clientHeight,
          };
        }
        const demo = measure();
        const rows = [...node.childNodes];
        const scrollTop = node.scrollTop;
        function message(index) {
          const row = document.createElement("div");
          row.className = "tl tl-assistant";
          row.textContent = `Overlord reply ${index}`;
          return row;
        }
        const notice = document.createElement("div");
        notice.className = "tl tl-note muted";
        notice.textContent = "No messages in this session yet. Send a message below to start.";
        try {
          node.replaceChildren(notice);
          const empty = measure();
          node.replaceChildren(message(1));
          const short = measure();
          node.replaceChildren(...Array.from({ length: 80 }, (_, index) => message(index)));
          const scrollRange = node.scrollHeight - node.clientHeight;
          node.scrollTop = scrollRange;
          const long = measure();
          node.scrollTop = 0;
          const longTop = measure();
          return { demo, empty, short, long, longTop };
        } finally {
          node.replaceChildren(...rows);
          node.scrollTop = scrollTop;
        }
      });
      for (const [thread, { below, above, scrollRange }] of Object.entries(layouts)) {
        t.diagnostic(`${width}x${height} ${thread}: ${below}px below composer, ${above}px above first visible row`);
        assert.ok(below >= 0 && below <= 2, `${width}x${height} ${thread}: ${below}px below composer`);
        if (scrollRange > 0) {
          assert.ok(above <= 16, `${width}x${height} ${thread}: ${above}px above first visible row`);
        }
      }
      for (const thread of [layouts.empty, layouts.short]) {
        assert.ok(Math.abs(thread.height - layouts.demo.height) <= 1);
        assert.equal(thread.scrollRange, 0);
        assert.ok(thread.trailing >= 0 && thread.trailing <= 24);
      }
      assert.ok(Math.abs(layouts.long.height - layouts.demo.height) <= 1);
      assert.ok(layouts.long.scrollRange > 0);
      assert.ok(layouts.long.trailing >= 0 && layouts.long.trailing <= 24);
      if (width === 1600) {
        assert.ok(await desktopStrip.evaluate(strip => {
          const squad = strip.querySelector("#station-tab-squad")?.getBoundingClientRect();
          return squad && squad.right <= strip.getBoundingClientRect().right;
        }), "Squad fits in the desktop station strip at 1600px");
      }
      if (chatShots) {
        await chat.locator(".composer-row").screenshot({ path: join(chatShots, `chat-${width}x${height}.png`), animations: "disabled" });
      }
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    const picker = chat.getByRole("button", { name: /Model:.*Thinking:/ });
    await draft.focus();
    await page.keyboard.press("Tab");
    assert.ok(await picker.evaluate(button => document.activeElement === button));
    await page.keyboard.press("Enter");
    const config = page.getByRole("dialog", { name: "Composer controls" });
    const model = config.getByRole("combobox", { name: "Model" });
    const effort = config.getByRole("combobox", { name: "Thinking" });
    assert.ok(await model.evaluate(select => document.activeElement === select));
    for (const control of [model, effort]) {
      const { width, height } = await control.boundingBox();
      assert.ok(width >= 24 && height >= 24);
    }
    const newModel = "gemini-4-carbon";
    assert.notEqual(await model.inputValue(), newModel);
    await model.selectOption(newModel);
    assert.equal(await config.getByText("Think", { exact: true }).count(), 1);
    assert.equal(await effort.count(), 1);
    assert.equal(await config.getByRole("combobox").count(), 2);
    assert.equal(await effort.locator("option[value='high']").count(), 1);
    await effort.selectOption("high");
    assert.ok((await picker.getAttribute("aria-label")).includes(newModel));
    assert.match(await picker.getAttribute("aria-label"), /Thinking: high$/);
    await page.keyboard.press("Escape");
    assert.equal(await config.count(), 0);
    assert.ok(await picker.evaluate(button => document.activeElement === button));
    await picker.click();
    assert.equal(await model.inputValue(), newModel);
    assert.equal(await effort.inputValue(), "high");
    await model.selectOption("__custom__");
    await config.getByTestId("drawer-model-input").fill("discard-this-model");
    await page.keyboard.press("Escape");
    await model.waitFor();
    assert.ok((await picker.getAttribute("aria-label")).includes(newModel));
    await model.focus();
    await page.keyboard.press("Escape");
    await chat.getByRole("button", { name: "Hide chat" }).click();
    await chat.getByRole("button", { name: "Open chat" }).click();
    assert.ok((await picker.getAttribute("aria-label")).includes(newModel));
    assert.match(await picker.getAttribute("aria-label"), /Thinking: high$/);
    const shots = process.env.VS_TEST_TRANSPORT_SHOTS;
    const gridShots = process.env.VS_TEST_D9_SHOTS;
    const lanes = grid.getByRole("navigation", { name: "Project lanes" });
    await lanes.getByText("3 active", { exact: true }).waitFor({ timeout: 3000 });
    const active = lanes.getByRole("button");
    assert.equal(await active.first().getAttribute("aria-label"), "VibeSquad · Needs you");
    assert.equal(await active.last().getAttribute("aria-label"), "Active lane · Building");
    const more = lanes.getByText("+50 more", { exact: true });
    await more.focus();
    await page.keyboard.press("Enter");
    const idle = lanes.getByRole("button", { name: "Idle lane 49" });
    await idle.waitFor();
    assert.equal(await lanes.getByText(/Hidden swarm|Archived swarm|Removed lane/).count(), 0);
    await idle.focus();
    await page.keyboard.press("Escape");
    assert.equal(await idle.isVisible(), false);
    assert.ok(await more.evaluate(control => control === document.activeElement));
    if (shots || gridShots) {
      const dismissLan = page.getByTestId("dismiss-lan-banner-btn");
      if (await dismissLan.isVisible()) await dismissLan.click();
    }
    for (const [width, height] of [[1600, 900], [1920, 1080], [2560, 1369]]) {
      await page.setViewportSize({ width, height });
      const bounds = await lanes.boundingBox();
      const centers = await lanes.locator("button:visible, summary:visible").evaluateAll(controls =>
        controls.map(control => {
          const rect = control.getBoundingClientRect();
          return { width: rect.width, height: rect.height, y: rect.y + rect.height / 2 };
        }));
      assert.ok(centers.length >= 3 && centers.every(rect => rect.width >= 24 && rect.height >= 24));
      assert.ok(centers.every(rect => Math.abs(rect.y - centers[0].y) <= 1));
      assert.ok(Math.abs((await stack.boundingBox()).width - Math.round(width * 0.34 - 120)) <= 1);
      const selectedPanel = await inspector.boundingBox();
      assert.ok(selectedPanel.y + selectedPanel.height <= bounds.y);
      const center = grid.locator(".shell-v2-cockpit-center");
      const centerBox = await center.boundingBox();
      const tryBox = await stage.boundingBox();
      const previewBox = await stage.locator("iframe").boundingBox();
      const tryShare = 100 * tryBox.height / centerBox.height;
      const inspectorShare = 100 * selectedPanel.height / centerBox.height;
      t.diagnostic(`${width}x${height} center: Try ${tryShare.toFixed(1)}%, Inspector ${inspectorShare.toFixed(1)}%, iframe ${Math.round(previewBox.height)}px`);
      assert.ok(tryShare >= 56 && tryShare <= 61, `${width}px: Try takes ${tryShare.toFixed(1)}% of the center`);
      assert.ok(inspectorShare >= 37 && inspectorShare <= 39, `${width}px: Inspector takes ${inspectorShare.toFixed(1)}% of the center`);
      assert.ok(previewBox.height >= tryBox.height * 0.68, `${width}px: the preview fills the available Try space`);
      assert.ok(await center.evaluate(node => node.scrollHeight <= node.clientHeight + 1));
      if (width === 1600) {
        const scrollTop = await selected.evaluate(body => {
          const details = body.firstElementChild;
          details.scrollTop = details.scrollHeight;
          const position = details.scrollTop;
          details.scrollTop = 0;
          return position;
        });
        assert.ok(scrollTop > 0, "the overflowing card body scrolls inside the Inspector");
      }
      const frame = await grid.boundingBox();
      assert.ok(Math.abs(frame.y + frame.height - bounds.y - bounds.height - 6) <= 1);
      if (gridShots) await page.screenshot({ path: join(gridShots, `cockpit-${width}.png`), animations: "disabled" });
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.setViewportSize({ width: 1280, height: 800 });
    if (shots) await page.screenshot({ path: join(shots, "cockpit-1280.png"), animations: "disabled" });
    const stations = page.locator("details.shell-v2-cockpit-stations");
    const stationsToggle = stations.locator("summary");
    await stationsToggle.click();
    const rightArrow = stations.getByRole("button", { name: "Scroll stations right" });
    const strip = stations.getByTestId("shell-v2-station-strip");
    // Exercise the scroll controls with the same top popover in a constrained viewport.
    await stations.locator(".shell-v2-station-scroll").evaluate(node => { node.style.maxWidth = "480px"; });
    const [stripBounds, arrowBounds] = await Promise.all([strip.boundingBox(), rightArrow.boundingBox()]);
    assert.ok(stripBounds.x + stripBounds.width <= arrowBounds.x + 1);
    await rightArrow.click();
    assert.ok(await strip.evaluate(node => node.scrollLeft > 0));
    const leftArrow = stations.getByRole("button", { name: "Scroll stations left" });
    const leftBounds = await leftArrow.boundingBox();
    assert.ok(leftBounds.x + leftBounds.width <= stripBounds.x + 1);
    if (shots) await page.screenshot({ path: join(shots, "stations-1280.png"), animations: "disabled" });
    await stations.getByRole("button", { name: "Try", exact: true }).focus();
    await page.keyboard.press("Escape");
    assert.equal(await stations.evaluate(node => node.open), false);
    assert.equal(await stationsToggle.evaluate(node => document.activeElement === node), true);
    for (const [width, height] of [[2560, 1369], [1920, 1080], [1600, 900], [1440, 1080], [1280, 1080]]) {
      await page.setViewportSize({ width, height });
      if (shots) {
        await page.getByTestId("shell-v2-frame").screenshot({
          path: join(shots, `cockpit-header-${width}.png`), animations: "disabled",
        });
      }
      await header.getByRole("group", { name: "Run metrics" }).waitFor();
      assert.equal(await header.getByText("Metrics", { exact: true }).count(), 0);
      const geometry = await page.getByTestId("shell-v2-frame").evaluate(frame =>
        [...frame.querySelectorAll(".shell-v2-header button, .shell-v2-header summary")]
          .filter(control => control.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true }) && !control.closest("details:not([open]) :not(summary)"))
          .map(control => {
            const { x, y, width, height, right } = control.getBoundingClientRect();
            const hit = document.elementFromPoint(x + width / 2, y + height / 2);
            return { label: control.textContent, centerY: y + height / 2, width, height,
              reachable: x >= 0 && right <= innerWidth && control.contains(hit) };
          }));
      for (const { label, width: targetWidth, height, reachable } of geometry) {
        assert.ok(targetWidth >= 24 && height >= 24 && reachable, `${width}px: ${label} target ${targetWidth}×${height}, reachable=${reachable}`);
      }
      assert.ok(Math.max(...geometry.map(item => item.centerY)) - Math.min(...geometry.map(item => item.centerY)) <= 2,
        `${width}px: the header controls must share a row`);
    }
    await page.setViewportSize({ width: 900, height: 900 });
    const metrics = header.getByText("Metrics", { exact: true });
    await metrics.click();
    await header.getByText("$1.90 / $25", { exact: true }).filter({ visible: true }).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await metrics.evaluate(summary => document.activeElement === summary), true);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await stage.getByText("Your hits (1)").click();
    await stage.getByText("Undo timer jumps").waitFor();
    await stage.getByRole("button", { name: "Not now" }).click();
    assert.equal(await stage.getByRole("button", { name: "Approve", exact: true }).count(), 0);
    await grid.getByRole("button", { name: /^Undo toast ·/ }).click();
    await inspector.getByRole("heading", { name: "Active lane", exact: true }).waitFor();
    assert.equal(await selected.count(), 0);
    await page.setViewportSize({ width: 2560, height: 1369 });
    await page.waitForFunction(() => document.querySelector(".shell-v2-try iframe")?.getBoundingClientRect().height > 600);
    if (gridShots) await page.screenshot({ path: join(gridShots, "cockpit-2560-lane-inspector.png"), animations: "disabled" });
    for (const [width, height] of [[1440, 900], [1280, 800], [700, 844]]) {
      await page.setViewportSize({ width, height });
      await page.addStyleTag({ content: ".shell-v2-cockpit-grid { padding-inline: 12px; }" });
      await stage.frameLocator("iframe").getByRole("button", { name: "Undo" }).waitFor();
      if (width > 1090) {
        await checkComposer(width);
        if (shots) await page.screenshot({ path: join(shots, `cockpit-${width}.png`), animations: "disabled" });
      }
      assert.ok(await grid.evaluate(node => node.scrollWidth <= node.clientWidth));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await page.getByText("Navigate", { exact: true }).click();
    const revert = page.getByTestId("shell-v2-revert-classic");
    assert.match(await revert.innerText(), /^Revert One Chat \(\d+\)$/);
    assert.ok(await revert.evaluate(button => {
      const text = document.createRange();
      text.selectNodeContents(button);
      const bounds = button.getBoundingClientRect();
      return text.getClientRects().length === 1 && text.getBoundingClientRect().right <= bounds.right;
    }));
    await page.getByRole("button", { name: "Usage", exact: true }).click();
    await page.getByTestId("boring-station-bar").waitFor();
    assert.equal(await grid.count(), 0);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await page.route("**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } }));
    await page.route("**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } }));
    const exploring = ["riffbot", "vibesquad", "ui-bois", "art-direction", "runner-pilot", "wiki", "bug-chaser",
      ...Array.from({ length: 9 }, (_, index) => `idle-${index}`)];
    await page.route("**/__vibesquad/proposals/stages", route => route.fulfill({ json: {
      stages: { [project]: Object.fromEntries(exploring.map(lane => [lane, { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false }])) },
    } }));
    await page.route("**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } }));
    await page.route("**/__vibesquad/inbox?teamId=vibesquad", route => route.fulfill({ json: { ok: true, cards: [] } }));
    await page.route("**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } }));
    await page.setViewportSize({ width: 2560, height: 1369 });
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1");
    await stage.getByText("No registered web preview for this project.").waitFor();
    await inspector.getByTestId("shell-v2-inspector-lane").getByRole("heading", { name: "Lane activity" }).waitFor();
    assert.equal(await selected.count(), 0);
    assert.equal(await stage.locator("iframe").count(), 0);
    await stage.getByText("No recent merges in the project log.").waitFor({ timeout: 4000 });
    assert.ok((await stage.boundingBox()).height > 500);
    const track = grid.getByTestId("shell-v2-track");
    await track.getByText("Live", { exact: true }).waitFor();
    assert.equal(await track.getByTestId("shell-v2-promise-slot").count(), 0);
    assert.equal(await track.getByRole("region", { name: "Exploring" }).count(), 0);
    const history = [
      ["user", "Can you summarize what is ready to try and what is still waiting on a decision?"],
      ["assistant", "The cockpit layout is ready for a look. The build lane is working through the tablet smoke check and will share a preview when it lands. The activity panel still has one open question about how to show lanes with no recent updates."],
      ["user", "Keep the layout work moving. I want to see the same screen with the real project before we schedule anything."],
      ["assistant", "I’ll keep the current lanes in exploration. The next screenshot should show the Promise track, Try and Inspector with no registered preview or scheduled work, while leaving plenty of room to read this thread."],
    ];
    await page.addStyleTag({ content: ".timeline:has([data-d9-history]) > :not([data-d9-history]) { display: none; }" });
    const emptyLayouts = [];
    for (const [width, height] of [[1600, 900], [1920, 1080], [2560, 1369], [3840, 2160]]) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(() => {
        const cockpit = document.querySelector(".shell-v2-cockpit-grid");
        const splitter = cockpit?.querySelector(".shell-v2-chat-splitter");
        return splitter && Number(splitter.getAttribute("aria-valuenow")) === Math.round(cockpit.clientWidth * 0.34 - 120);
      });
      const layout = await grid.evaluate((node, history) => {
        // Exercise the same rendered timeline geometry as the short/long thread checks above.
        const timeline = node.querySelector(".shell-v2-right-chat .timeline");
        const rows = Array.from({ length: 12 }, () => history.map(([role, message]) => {
          const row = document.createElement("div");
          row.className = `tl tl-${role}`;
          row.setAttribute("data-d9-history", "");
          row.textContent = message;
          return row;
        })).flat();
        timeline.querySelectorAll("[data-d9-history]").forEach(row => row.remove());
        timeline.append(...rows);
        timeline.scrollTop = timeline.scrollHeight;
        const box = selector => node.querySelector(selector).getBoundingClientRect();
        const center = box(".shell-v2-cockpit-center");
        const tryPanel = box(".shell-v2-try");
        const inspector = box(".shell-v2-inspector");
        const lanes = box(".shell-v2-lanes");
        const track = box(".shell-v2-track");
        const chat = box(".shell-v2-right-chat-panel");
        return {
          chatWidth: chat.width,
          centerWidth: center.width,
          tryShare: tryPanel.height / center.height,
          inspectorShare: inspector.height / center.height,
          font: parseFloat(getComputedStyle(rows.at(-1)).fontSize),
          chatScroll: timeline.scrollHeight - timeline.clientHeight,
          voidPx: Math.max(0, inspector.top - tryPanel.bottom - 6, lanes.top - inspector.bottom - 6,
            center.bottom - track.bottom),
        };
      }, history);
      t.diagnostic(`${width}x${height} empty: ${Math.round(layout.chatWidth)}px chat (${(100 * layout.chatWidth / width).toFixed(1)}%), ${Math.round(layout.centerWidth)}px center, ${layout.font}px type, ${layout.voidPx.toFixed(1)}px void`);
      if (gridShots) await page.screenshot({ path: join(gridShots, `cockpit-layout-empty-${width}.png`), animations: "disabled" });
      emptyLayouts.push({ width, ...layout });
    }
    for (const [index, layout] of emptyLayouts.entries()) {
      assert.ok(layout.chatWidth / layout.width >= 0.25 && layout.chatWidth / layout.width <= 0.35,
        `${layout.width}px: chat width is ${layout.chatWidth}px`);
      assert.ok(layout.font >= 15, `${layout.width}px: chat type is at least 15px`);
      assert.ok(layout.voidPx <= 1, `${layout.width}px: ${layout.voidPx}px of unused space between panels`);
      assert.ok(layout.tryShare >= 0.5 && layout.inspectorShare >= 0.32, `${layout.width}px: Try and Inspector fill the center`);
      assert.ok(layout.chatScroll > 0, `${layout.width}px: long chat history scrolls inside its timeline`);
      if (index > 0) assert.ok(layout.font > emptyLayouts[index - 1].font, `${layout.width}px: chat type scales up`);
    }
    await log.locator("[data-d9-history]").evaluateAll(rows => rows.forEach(row => row.remove()));
    await page.setViewportSize({ width: 1920, height: 1080 });
    const safeArea = await page.context().newCDPSession(page);
    await safeArea.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 17, right: 23, bottom: 31 } });
    assert.deepEqual(await grid.evaluate(node => {
      const style = getComputedStyle(node);
      return [style.paddingLeft, style.paddingRight, style.paddingBottom];
    }), ["17px", "23px", "31px"]);
    assert.deepEqual(await stationBar.evaluate(node => {
      const style = getComputedStyle(node);
      return [style.paddingLeft, style.paddingRight];
    }), ["17px", "23px"]);
    await safeArea.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
    await safeArea.detach();
    await page.setViewportSize({ width: 2560, height: 1369 });
    if (gridShots) await page.screenshot({ path: join(gridShots, "cockpit-2560-no-preview.png"), animations: "disabled" });

    let readOnly = false;
    await page.route("**/__vibesquad/health", route => route.fulfill({ json: {
      ok: true, localAccess: readOnly ? "read-only" : "owner", stale: { built: "80de7725", head: "ac123456", behind: 2 },
    } }));
    await page.route("**/__vibesquad/brainstorm-summary?*", route => route.fulfill({ json: { cwd: "/projects/VibeSquad" } }));
    await page.route("**/__vibesquad/git/status?*", route => {
      assert.equal(new URL(route.request().url()).searchParams.get("cwd"), "/projects/VibeSquad");
      return route.fulfill({ json: { isGit: true, currentBranch: "master" } });
    });
    await page.route("**/__vibesquad/git/commits?*", route => route.fulfill({ json: { commits: [{
      sha: "ac12345612345678901234567890123456789012", shortSha: "ac123456", subject: "Land the cockpit shell",
    }] } }));
    await page.route("**/__vibesquad/return?*", route => route.fulfill({ json: {
      projects: [{ projectId: project, playable: [], changes: [
        { plan: null, entries: [
          { kind: "merge", at: "2026-12-19T19:00:00Z", text: "Merged the project rail" },
          { kind: "pass", at: "2026-12-19T22:01:00Z", text: "Preview review passed" },
        ] },
        { plan: "docs/PLAN_COCKPIT.md", entries: [
          { kind: "merge", at: "2026-12-19T22:00:00Z", text: "Merged the cockpit shell" },
        ] },
      ] }],
    } }));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.reload();
    await stage.getByText("master", { exact: true }).waitFor();
    await stage.getByText("Land the cockpit shell", { exact: false }).waitFor();
    await stage.getByText(/2 commits behind/).waitFor();
    assert.deepEqual(await stage.getByRole("listitem").allTextContents(), ["Merged the cockpit shell", "Merged the project rail"]);
    if (gridShots) await page.screenshot({ path: join(gridShots, "cockpit-1920-checkout.png"), animations: "disabled" });
    await stage.getByText("Register a preview", { exact: true }).click();
    await stage.getByText(/vs version register --project vibesquad/).waitFor();
    await stage.getByText(/vs evidence register --project vibesquad/).waitFor();
    await stage.getByRole("button", { name: "Open diagnostics" }).click();
    await page.getByTestId("diagnostics-modal").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("diagnostics-modal").waitFor({ state: "detached" });
    assert.equal(await stage.getByRole("button", { name: "Open diagnostics" }).evaluate(node => node === document.activeElement), true);

    readOnly = true;
    await page.unroute("**/__vibesquad/return?*");
    let finishCheck;
    const pendingCheck = new Promise(resolve => { finishCheck = resolve; });
    await page.route("**/__vibesquad/return?*", async route => {
      await pendingCheck;
      await route.fulfill({ status: 503 });
    });
    const measureReader = async (state, tryBody) => {
      const layouts = [];
      for (const [width, height] of [[1920, 1080], [2560, 1369], [3840, 2160]]) {
        await page.setViewportSize({ width, height });
        const layout = await grid.evaluate((node, tryBody) => {
          const box = selector => node.querySelector(selector)?.getBoundingClientRect();
          const panels = [
            [box(".shell-v2-try"), box(tryBody)],
            [box(".shell-v2-inspector"), box(".shell-v2-inspector-body")],
            [box(".shell-v2-track")],
          ];
          const [[tryPanel], [inspector], [trackPanel]] = panels;
          const center = box(".shell-v2-cockpit-center");
          const lanes = box(".shell-v2-lanes");
          const gap = parseFloat(getComputedStyle(node.querySelector(".shell-v2-cockpit-center")).rowGap);
          const voidPx = Math.max(0, inspector.top - tryPanel.bottom - gap)
            + Math.max(0, lanes.top - inspector.bottom - gap)
            + Math.max(0, center.bottom - lanes.bottom)
            + Math.max(0, center.bottom - trackPanel.bottom);
          return {
            voidPx,
            gridHeight: node.getBoundingClientRect().height,
            tryShare: tryPanel.height / center.height,
            inspectorShare: inspector.height / center.height,
            fill: panels.slice(0, 2).map(([panel, body]) => body ? body.height / panel.height : 0),
          };
        }, tryBody);
        const percent = 100 * layout.voidPx / layout.gridHeight;
        t.diagnostic(`${width}x${height} read-only ${state}: ${layout.voidPx.toFixed(1)}px void (${percent.toFixed(1)}%), body fill ${layout.fill.map(value => (100 * value).toFixed(0)).join("/")}%`);
        if (gridShots) await page.screenshot({ path: join(gridShots, `cockpit-read-only-${state}-${width}.png`), animations: "disabled" });
        layouts.push({ width, percent, ...layout });
      }
      for (const { width, percent, fill, tryShare, inspectorShare } of layouts) {
        assert.ok(tryShare >= 0.50 && inspectorShare >= 0.32, `${width}px ${state}: Try and Inspector fill the center`);
        assert.ok(fill.every(value => value >= 0.30), `${width}px ${state}: Try/Inspector body fill ${fill.join("/")}`);
        assert.ok(percent < 12, `${width}px ${state}: ${percent.toFixed(1)}% unused grid height`);
      }
    };
    await page.reload();
    await track.getByText("Promise progress is shown to the owner.").waitFor();
    await stage.getByText("Checking for a playable build…").waitFor();
    try {
      await measureReader("loading", ".shell-v2-try-skeleton");
    } finally {
      finishCheck();
    }
    await stage.getByText("Could not check for a playable build.").waitFor();
    await measureReader("error", ".shell-v2-try-fallback");
    await stage.getByText("Land the cockpit shell", { exact: false }).waitFor();
    await stage.getByRole("heading", { name: "Recently landed" }).waitFor();
    assert.equal(await track.getByRole("region", { name: "Exploring" }).count(), 0);
    assert.equal(await track.getByTestId("shell-v2-promise-slot").count(), 0);
    const feed = inspector.getByTestId("boring-ctx-feed");
    await feed.waitFor();
    await page.setViewportSize({ width: 1920, height: 1080 });
    assert.ok(await feed.evaluate(list => {
      // Use rendered event rows to exercise overflow even when the demo lane has a short log.
      const body = list.closest(".shell-v2-inspector-body");
      const header = body.previousElementSibling;
      const top = header.getBoundingClientRect().top;
      const copies = Array.from({ length: 40 }, () => list.firstElementChild.cloneNode(true));
      list.append(...copies);
      list.scrollTop = list.scrollHeight;
      const scrolledInside = list.scrollTop > 0 && header.getBoundingClientRect().top === top;
      copies.forEach(row => row.remove());
      return scrolledInside;
    }));
    await page.unroute("**/__vibesquad/return?*");
    await page.route("**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [{ projectId: project,
      playable: [{ kind: "version", versionId: "pv_d9fixture", status: "ready", label: "Wave 3 preview", href: baseUrl + "/d9-preview" }],
    }] } }));
    await stage.getByRole("button", { name: "Retry" }).click();
    await stage.frameLocator("iframe").getByText("Wave 3 · Try-first loop").waitFor();
    assert.equal(await stage.getByRole("button", { name: "Send hit" }).count(), 0);
    await page.unroute("**/__vibesquad/return?*");
    await page.route("**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } }));
    await stage.getByRole("button", { name: "Refresh", exact: true }).click();
    await stage.getByText("No registered web preview for this project.").waitFor();
    await measureReader("no-preview", ".shell-v2-try-fallback");
  });
});
