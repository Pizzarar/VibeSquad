// Shell v2 U3 UI check: drives the real app (?demo) in Classic, flips to Shell v2 and back, places and lifts holds,
// and writes screenshots for the UX review (dark + light at 1280x720, 1440x900, 1920x1080 and 700x844; plus 390x844, where the phone cockpit owns the screen).
// Screenshots: $VS_TEST_SHELL_V2_SCREENSHOTS, else ~/.cache/vs-test-tmp/desk-shell-v2.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const screenshots = process.env.VS_TEST_SHELL_V2_SCREENSHOTS || join(homedir(), ".cache", "vs-test-tmp", "desk-shell-v2");
const pw = resolvePlaywright({ npx: false });
const skip = browserSkipReason({ pw, exe: findBrowser() });

const fixture = () => ({
  projects: { vibesquad: { project: "vibesquad", held: false, spendingLimit: { maxUsd: 600, maxTokens: 2_000_000 } } },
  work: [
    ["w-done-1", "vibesquad", "done", "Station bar"], ["w-done-2", "vibesquad", "done", "Project page"],
    ["w-active", "vibesquad", "active", "Shell v2 frame"], ["w-blocked", "riffbot", "blocked", "Cast drawer"],
    ["w-queued", "vibesquad", "queued", "Phone tabs"],
  ].map(([workId, lane, state, nextAction], i) => ({
    workId, project: "vibesquad", lane, state, nextAction, promiseRef: "proposal:prop-13", spend: { usd: 31.25 * i, tokens: 120_000 * i },
  })),
});

for (const theme of ["dark", "light"]) {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }, { width: 700, height: 844 }]) {
    const tag = `${viewport.width}x${viewport.height}-${theme}`;
    test(`Shell v2 frame, Promise track, spend pill and Hold at ${tag}`, { skip }, async t => {
      mkdirSync(screenshots, { recursive: true });
      await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
        let status = fixture();
        const writes = [];
        let statusReads = 0;
        const scheduler = async route => {
          const request = route.request();
          const path = new URL(request.url()).pathname.replace("/__vibesquad/scheduler", "");
          if (request.method() === "GET") {
            statusReads += 1;
            return route.fulfill({ json: { ok: true, ...status, events: [], pending: {} } });
          }
          const body = request.postDataJSON();
          writes.push([path, body.workId ?? body.project]);
          const held = path === "/hold";
          if (body.workId) {
            const item = status.work.find(w => w.workId === body.workId);
            if (held) Object.assign(item, { beforeHold: item.state, state: "held" });
            else item.state = item.beforeHold === "blocked" ? "blocked" : "queued";
          } else status.projects[body.project].held = held;
          return route.fulfill({ json: { ok: true } });
        };
        const { page } = await openPage({
          routeHandlers: [
            ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
            ["**/__vibesquad/scheduler/**", scheduler],
            ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
            ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: { vibesquad: {
              vibesquad: { stage: "authorized", authorizationStates: ["authorized"], hasAuthorizedPromise: true },
              riffbot: { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false },
            } } } })],
          ],
          url: baseUrl + "/?demo=1&riff=1",
          contextOptions: { viewport, colorScheme: theme },
          initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
          defaultTimeout: 8_000,
        });
        // Every request that can change something. GET and HEAD are reads (the app probes /api/storybook/<project> with HEAD).
        const sentWrites = [];
        page.on("request", request => { if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) sentWrites.push(`${request.method()} ${new URL(request.url()).pathname}`); });
        const station = page.getByTestId("boring-station-bar");
        const frame = page.getByTestId("shell-v2-frame");
        const id = name => page.getByTestId(name);
        const shot = name => page.screenshot({ path: join(screenshots, `${name}-${tag}.png`), animations: "disabled" });
        const stored = key => page.evaluate(k => localStorage.getItem(k), key);
        // At 87rem and below, secondary actions live behind "More stations".
        const enterV2 = async () => {
          const more = station.getByRole("button", { name: "More stations", exact: true });
          if (await more.isVisible()) await more.click();
          await id("boring-shell-v2-btn").click();
        };
        const box = async locator => { const b = await locator.boundingBox(); return [Math.round(b.width), Math.round(b.height)]; };

        // Classic is the default: no frame, no pill, no scheduler read.
        await station.waitFor();
        await station.getByRole("button", { name: "Projects", exact: true }).click();
        await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
        await id("boring-crumb-project").waitFor();
        assert.equal(await frame.count(), 0);
        assert.equal(await id("boring-spend-pill").count(), 0);
        assert.equal(await page.getByTestId("boring-app").getAttribute("data-shell"), null);
        assert.equal(statusReads, 0);
        const classicUrl = page.url();
        const classicMain = await page.getByTestId("boring-main").boundingBox();
        await shot("classic");

        // One tap in, same screen underneath.
        await enterV2();
        await frame.waitFor();
        assert.equal(await stored("vs.shell"), "v2");
        assert.equal(page.url(), classicUrl);
        assert.equal(await id("boring-shell-v2-btn").count(), 0);
        assert.equal(await id("shell-v2-project").innerText(), "VibeSquad");
        await id("shell-v2-build-timeline").waitFor();
        const stationsMenu = frame.locator(".shell-v2-cockpit-stations > summary");
        if (await stationsMenu.isVisible()) await stationsMenu.click();
        await page.locator("#station-tab-usage").click();
        await id("shell-v2-promise-slot").first().waitFor();
        assert.equal(await page.locator('[data-metric="Cards"] b').innerText(), "2/5");
        assert.equal(await id("shell-v2-promise-slot").count(), 5);
        if (viewport.width === 1440) {
          const tiles = id("shell-v2-track").locator(".shell-v2-tile");
          const heights = await tiles.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
          assert.equal(heights.length, 4, "Today tiles are hidden while the feed has no Today numbers");
          assert.ok(heights.every(height => height <= 46), `Track tiles should fit two lines at 1440px: ${heights}`);
        }
        async function checkSpend(label) {
          const metrics = frame.getByText("Metrics", { exact: true });
          if (await metrics.isVisible()) await metrics.click();
          // No recorded spend is no data: the readout is hidden, not shown as zero or a dash.
          if (label === null) await frame.locator(".shell-v2-transport-spend").waitFor({ state: "detached" });
          else await frame.locator(".shell-v2-transport-spend").getByText(label, { exact: true }).waitFor();
          if (await metrics.isVisible()) await metrics.click();
        }
        await checkSpend("$313 / $600");
        assert.equal(await id("boring-station-bar").count(), 0);
        // The frame and the bar fit the window: nothing scrolls sideways or is clipped.
        const fits = await page.evaluate(() => [...document.querySelectorAll(".shell-v2-frame button:not(.shell-v2-station-strip button), .station-spend, .shell-v2-frame [data-weird-slot]")]
          .filter(node => { const r = node.getBoundingClientRect(); return r.width > 0 && (r.left < 0 || r.right > innerWidth + 0.5); }).length);
        assert.equal(fits, 0);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        // Weird-layer slots: one chrome strip on the frame, one mascot in the station header, and no stamp for a card without a stamp fact.
        const slot = name => page.locator(`[data-weird-slot="${name}"]`);
        assert.deepEqual(await box(slot("chrome")), [viewport.width, 6]);
        assert.deepEqual(await box(slot("mascot")), [40, 40]);
        assert.equal(await slot("mascot").getAttribute("data-role"), "implementer");
        assert.equal(await slot("stamp").count(), 0);
        await shot("v2-track");

        // The Promise track auto-selects an active card. Hold Card is in the Navigate menu.
        const navigation = page.locator(".shell-v2-cockpit-menu > summary");
        await navigation.click();
        const navigationPanel = page.locator(".shell-v2-cockpit-menu > div");
        assert.equal(await navigationPanel.locator(":scope > div").first().evaluate(node => getComputedStyle(node).display), "grid");
        assert.equal(await navigationPanel.locator(".shell-v2-hold").evaluate(node => getComputedStyle(node).flexWrap), "wrap");
        assert.equal(await id("shell-v2-hold-card").isEnabled(), true);
        assert.match(await id("shell-v2-selection").innerText(), /^Card: Shell v2 frame · .* · active$/);
        await id("shell-v2-hold-card").click();
        await page.getByRole("button", { name: "Lift hold: Card (Shell v2 frame)" }).waitFor();
        // The held card gets its stamp, in flow beside the same words.
        assert.equal(await slot("stamp").getAttribute("data-stamp"), "HELD");
        assert.deepEqual(await box(slot("stamp")), [72, 20]);
        assert.equal(await id("shell-v2-stamp-row").innerText(), "On hold.");
        if (viewport.width === 1920) {
          const holdCard = id("shell-v2-hold-card");
          await page.mouse.move(0, 0);
          await page.keyboard.press("Tab");
          await holdCard.focus();
          const styles = await holdCard.evaluate(button => {
            const style = getComputedStyle(button);
            const swatch = document.createElement("span");
            swatch.style.color = "var(--st-attn)";
            button.append(swatch);
            const accent = getComputedStyle(swatch).color;
            swatch.remove();
            return { border: style.borderTopColor, outline: style.outlineWidth, accent };
          });
          assert.equal(styles.border, styles.accent, "Held menu button uses the amber border");
          assert.equal(styles.outline, "2px", "Keyboard focus is visible on menu buttons");
          await navigationPanel.screenshot({
            path: join(screenshots, `v2-navigation-${tag}.png`), animations: "disabled",
          });
        }
        assert.deepEqual(writes, [["/hold", "w-active"]]);
        assert.equal(await id("shell-v2-lift-confirm").count(), 0);
        // Lifting asks first; Keep held sends nothing.
        await id("shell-v2-hold-card").click();
        assert.equal(await id("shell-v2-lift-confirm").evaluate(node => getComputedStyle(node).position), "static");
        assert.equal(await id("shell-v2-lift-no").evaluate(node => node === document.activeElement), true);
        await shot("v2-lift-confirm");
        await id("shell-v2-lift-no").click();
        assert.equal(await id("shell-v2-lift-confirm").count(), 0);
        assert.equal(writes.length, 1);
        await id("shell-v2-hold-card").click();
        await page.keyboard.press("Escape");
        assert.equal(await id("shell-v2-lift-confirm").count(), 0);
        assert.equal(writes.length, 1);
        await id("shell-v2-hold-card").click();
        await id("shell-v2-lift-yes").click();
        await page.getByRole("button", { name: "Hold Card (Shell v2 frame)" }).waitFor();
        assert.deepEqual(writes.at(-1), ["/unhold", "w-active"]);

        // Hold Lane holds every holdable card in the card's lane; Hold All is the project hold.
        writes.length = 0;
        await id("shell-v2-hold-lane").click();
        await page.locator('[data-testid="shell-v2-hold-lane"][aria-pressed="true"]').waitFor();
        assert.deepEqual(writes, [["/hold", "w-active"], ["/hold", "w-queued"]]);
        await navigation.click();
        await id("shell-v2-hold-all").click();
        await page.locator('[data-testid="shell-v2-hold-all"][aria-pressed="true"]').waitFor();
        assert.deepEqual(writes.at(-1), ["/hold", "vibesquad"]);
        assert.equal(await id("shell-v2-track").getByText("All held", { exact: true }).count(), 1);
        assert.equal(await page.locator('.shell-v2-track-row[data-state="held"]').count(), 2);
        await shot("v2-held");

        // With no scheduled cards the track shows the existing project lanes.
        status = { projects: {}, work: [] };
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        const emptyTrack = id("shell-v2-track");
        await emptyTrack.getByTestId("shell-v2-live-lane").first().waitFor();
        await emptyTrack.locator(".shell-v2-track-heading").getByText("Live", { exact: true }).waitFor();
        assert.equal(await emptyTrack.getByRole("region", { name: "Exploring" }).count(), 0);
        assert.equal(await emptyTrack.getByTestId("shell-v2-promise-slot").count(), 0);
        assert.equal(await emptyTrack.locator(".shell-v2-track-spend").count(), 0);
        assert.equal(await emptyTrack.getByText("Per-agent spend unavailable").count(), 0);
        const idleLane = emptyTrack.locator('[data-testid="shell-v2-live-lane"][data-state="Idle"]')
          .filter({ has: page.locator('.shell-v2-slot-toggle[title="wiki"]') });
        const idleLaneName = await idleLane.getByRole("button").getAttribute("title");
        await idleLane.getByRole("button").click();
        await idleLane.getByTestId("shell-v2-live-lane-inspector").waitFor();
        await idleLane.getByTestId("shell-v2-live-lane-open").waitFor();
        await checkSpend(null);
        await shot("v2-empty");
        await idleLane.getByTestId("shell-v2-live-lane-open").click();
        await page.locator('#station-tab-usage[aria-pressed="true"]').waitFor({ state: "detached" });
        await id("boring-crumb-lane").waitFor();
        assert.equal(await id("boring-crumb-lane").innerText(), idleLaneName);
        await station.getByRole("button", { name: "Projects", exact: true }).click();
        await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();

        // Back to Classic via the footer. Every write above is a hold or a lift.
        if (await stationsMenu.isVisible()) await stationsMenu.click();
        await page.locator("#station-tab-try").click();
        await id("shell-v2-build-timeline").waitFor();
        const sent = sentWrites.length;
        const reads = statusReads;
        await navigation.click();
        await id("shell-v2-back-classic").click();
        await frame.waitFor({ state: "detached" });
        assert.equal(await stored("vs.shell"), null);
        assert.equal(await id("boring-spend-pill").count(), 0);
        assert.equal(page.url(), classicUrl);
        assert.deepEqual(await page.getByTestId("boring-main").boundingBox(), classicMain);
        await enterV2();
        await frame.waitFor();
        await navigation.click();
        await id("shell-v2-back-classic").click();
        await frame.waitFor({ state: "detached" });
        assert.equal(sentWrites.length, sent);
        assert.deepEqual(sentWrites.filter(write => !/^POST \/__vibesquad\/scheduler\/(hold|unhold)$/.test(write)), []);
        assert.equal(statusReads, reads + 1); // one read for the second v2 visit, none in Classic
      });
    });
  }
}

test("Shell v2 Open lane resolves a completed lane with no live agent", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    const completedLane = { id: "completed-lane", name: "Completed Lane", state: "done", doneAt: "2026-12-20T00:00:00.000Z" };
    const registry = { ...TEAMS_REGISTRY, teams: TEAMS_REGISTRY.teams.map(team => team.id === "vibesquad"
      ? { ...team, lanes: [...team.lanes, completedLane] } : team) };
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1");',
      defaultTimeout: 8_000,
    });
    const station = page.getByTestId("boring-station-bar");
    await station.waitFor();
    await station.getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    const more = station.getByRole("button", { name: "More stations", exact: true });
    if (await more.isVisible()) await more.click();
    await page.getByTestId("boring-shell-v2-btn").click();
    const frame = page.getByTestId("shell-v2-frame");
    await frame.waitFor();
    const stationsMenu = frame.locator(".shell-v2-cockpit-stations > summary");
    if (await stationsMenu.isVisible()) await stationsMenu.click();
    await page.locator("#station-tab-usage").click();
    const track = page.getByTestId("shell-v2-track");
    const completed = track.getByTestId("shell-v2-live-lane")
      .filter({ has: page.locator('.shell-v2-slot-toggle[title="Completed Lane"]') });
    await completed.getByRole("button").click();
    await completed.getByTestId("shell-v2-live-lane-open").click();
    await page.locator('#station-tab-usage[aria-pressed="true"]').waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("boring-crumb-lane").innerText(), "Completed Lane");
    assert.match(await page.getByTestId("boring-lane-no-agent-head").innerText(), /Completed Lane · no Lead or Brainstorm running/);
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&lane=completed-lane");
    await page.getByTestId("boring-crumb-lane").waitFor();
    assert.equal(await page.getByTestId("boring-crumb-lane").innerText(), "Completed Lane");
    assert.match(await page.getByTestId("boring-lane-no-agent-head").innerText(), /Completed Lane · no Lead or Brainstorm running/);
  });
});

test("Shell v2 Open lane opens a registered feature lane with id 'desk' instead of the hub", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
    const deskFeatureLane = { id: "desk", name: "Desk Feature", state: "done", doneAt: "2026-12-20T00:00:00.000Z" };
    const registry = { ...TEAMS_REGISTRY, teams: TEAMS_REGISTRY.teams.map(team => team.id === "vibesquad"
      ? { ...team, lanes: [...team.lanes, deskFeatureLane] } : team) };
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
      ],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1");',
      defaultTimeout: 8_000,
    });
    const station = page.getByTestId("boring-station-bar");
    await station.waitFor();
    await station.getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    const more = station.getByRole("button", { name: "More stations", exact: true });
    if (await more.isVisible()) await more.click();
    await page.getByTestId("boring-shell-v2-btn").click();
    const frame = page.getByTestId("shell-v2-frame");
    await frame.waitFor();
    const stationsMenu = frame.locator(".shell-v2-cockpit-stations > summary");
    if (await stationsMenu.isVisible()) await stationsMenu.click();
    await page.locator("#station-tab-usage").click();
    const track = page.getByTestId("shell-v2-track");
    const deskRow = track.getByTestId("shell-v2-live-lane")
      .filter({ has: page.locator('.shell-v2-slot-toggle[title="Desk Feature"]') });
    await deskRow.getByRole("button").click();
    await deskRow.getByTestId("shell-v2-live-lane-open").click();
    await page.locator('#station-tab-usage[aria-pressed="true"]').waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("boring-crumb-lane").innerText(), "Desk Feature");
    assert.match(await page.getByTestId("boring-lane-no-agent-head").innerText(), /Desk Feature · no Lead or Brainstorm running/);
  });
});

// Phone widths (600px and under) mount the phone cockpit, not the desktop shell. Shell v2 does not draw there
// (the phone layout is U6), and a stored vs.shell=v2 must not break it or send a scheduler request.
for (const theme of ["dark", "light"]) {
  test(`Shell v2 stays out of the phone cockpit at 390x844-${theme}`, { skip }, async t => {
    mkdirSync(screenshots, { recursive: true });
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe: findBrowser(), serve: serveDist }, async ({ openPage, baseUrl }) => {
      let schedulerRequests = 0;
      const { page } = await openPage({
        routeHandlers: [
          ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
          ["**/__vibesquad/scheduler/**", route => { schedulerRequests += 1; return route.fulfill({ json: { ok: true, ...fixture(), events: [], pending: {} } }); }],
        ],
        url: baseUrl + "/?demo=1&riff=1",
        contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}))`,
        defaultTimeout: 8_000,
      });
      await page.locator(".phone-cockpit").first().waitFor();
      assert.equal(await page.getByTestId("shell-v2-frame").count(), 0);
      assert.equal(await page.getByTestId("boring-station-bar").count(), 0);
      assert.equal(await page.getByTestId("boring-spend-pill").count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(schedulerRequests, 0);
      await page.screenshot({ path: join(screenshots, `phone-cockpit-390x844-${theme}.png`), animations: "disabled" });
    });
  });
}
