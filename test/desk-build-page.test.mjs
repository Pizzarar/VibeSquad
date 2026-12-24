import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const registry = {
  ...TEAMS_REGISTRY,
  teams: TEAMS_REGISTRY.teams.map(team => ({ ...team, lanes: [...team.lanes,
    { id: "desk", name: "Desk" },
    { id: "art", name: "Art direction" },
    { id: "release", name: "Release" },
  ] })),
};
const work = [
  { workId: "build-layout", project: "vibesquad", lane: "desk", state: "active", nextAction: "Build page layout" },
  { workId: "station-polish", project: "vibesquad", lane: "art", state: "queued", nextAction: "Station icon polish" },
  { workId: "owner-gate", project: "vibesquad", lane: "release", state: "blocked", nextAction: "Approve the release gate", promiseRef: "Release only after the owner chooses a channel" },
  { workId: "phone-proof", project: "vibesquad", lane: "desk", state: "evidence-ready", nextAction: "Phone smoke evidence" },
  { workId: "project-rail", project: "vibesquad", lane: "desk", state: "done", nextAction: "Project rail" },
];
const decision = {
  id: "build-direction", squad: "vibesquad", lane: "desk", kind: "yesno",
  ask: "Keep the two-column Build page?", decides: "Locks the Build body layout", alts: ["Keep it", "Revise it"], lean: "Keep it", ts: Date.now(),
};

async function selectTheme(page, theme) {
  await page.evaluate(theme => {
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": theme }));
  }, theme);
  await page.reload();
  await page.locator(`html[data-theme="${theme}"]`).waitFor();
  await page.getByTestId("shell-v2-build-timeline").waitFor();
}

async function textContrast(page, foreground, background) {
  return page.evaluate(({ foreground, background }) => {
    const fg = document.querySelector(foreground);
    const bg = document.querySelector(background);
    if (!fg || !bg) throw new Error(`Missing contrast elements: ${foreground} / ${background}`);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const rgba = css => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = css;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(channel => channel / 255);
    };
    const luminance = css => {
      const [r, g, b] = rgba(css).map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4);
      return .2126 * r + .7152 * g + .0722 * b;
    };
    const one = luminance(getComputedStyle(fg).color);
    const two = luminance(getComputedStyle(bg).backgroundColor);
    return (Math.max(one, two) + .05) / (Math.min(one, two) + .05);
  }, { foreground, background });
}

test("Build page has a 140px flow, focused left rail and spacious chat in dark and light themes", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      defaultTimeout: 6000,
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 2560, height: 1369 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work, projects: {} } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [decision] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      ],
    });
    const grid = page.getByTestId("shell-v2-cockpit-grid");
    const timeline = page.getByTestId("shell-v2-build-timeline");
    const overview = page.getByTestId("shell-v2-build-overview");
    const chat = page.getByTestId("shell-v2-right-stack");
    await timeline.waitFor();
    await overview.getByRole("heading", { name: "Active / Ready" }).waitFor();
    await page.getByRole("region", { name: "Overlord chat" }).waitFor();

    assert.equal(await grid.getAttribute("data-build"), "true");
    assert.equal(await grid.getByTestId("shell-v2-track").count(), 0);
    assert.equal(await grid.getByTestId("shell-v2-inspector").count(), 0);
    assert.equal(await grid.getByTestId("shell-v2-try-monitor").count(), 0);
    assert.equal(await chat.getByRole("region", { name: "Needs you" }).count(), 0, "One Decide: no Needs you region in the rail");
    assert.equal(await chat.locator('section[aria-label="Bugs hits"]').isVisible(), false);
    assert.doesNotMatch(await overview.innerText(), /Backlog|Usage|Settings|raw log/i);

    await timeline.getByTestId("shell-v2-build-node-active").first().waitFor();
    await timeline.getByTestId("shell-v2-build-node-queued").first().waitFor();
    const gated = timeline.getByTestId("shell-v2-build-node-gated").first();
    await gated.waitFor();
    assert.match(await gated.getByRole("button").getAttribute("aria-label"), /Gated — Open in Decide/);
    assert.ok(await timeline.getByTestId("shell-v2-build-node-active").count() >= 1);
    assert.ok(await overview.locator(".shell-v2-build-slices li").count() >= 3);
    assert.equal(await page.getByTestId("shell-v2-build-presence").getAttribute("data-quiet"), null);
    // Intent: never "0 building" while agents run. Copy is "N agents running · M lanes building" (or either half alone).
    const presenceText = await page.getByTestId("shell-v2-build-presence").innerText();
    assert.match(presenceText, /[1-9]\d* (?:agents? running|lanes? building)/);
    assert.doesNotMatch(presenceText, /\b0 building|lanes idle/);

    assert.equal(await page.getByTestId("shell-v2-build-needs").count(), 0, "no second gates bar: Decide is the one Needs you");
    assert.equal(await page.getByTestId("shell-v2-decide-open").innerText(), "Decide1");
    const brokenIcon = gated.locator("img.shell-v2-build-icon-dark");
    assert.equal(await brokenIcon.getAttribute("src"), "/ui/station-icons-b/broken-link-20-dark.png");
    assert.match(await brokenIcon.getAttribute("srcset"), /broken-link-20-dark@2x\.png 2x/);

    const shipped = page.getByTestId("shell-v2-build-shipped");
    assert.equal(await shipped.evaluate(node => node.open), false);
    assert.equal(await shipped.locator("summary .shell-v2-build-count").innerText(), "1");
    await shipped.locator("summary").click();
    await shipped.getByText("Project rail", { exact: true }).waitFor();
    await shipped.locator("summary").click();
    assert.equal(await shipped.evaluate(node => node.open), false);

    const [timelineBox, overviewBox, chatBox, centerBox] = await Promise.all([timeline.boundingBox(), overview.boundingBox(), chat.boundingBox(), grid.locator(".shell-v2-cockpit-center").boundingBox()]);
    assert.equal(Math.round(timelineBox.height), 140);
    assert.ok(Math.abs(overviewBox.y - (timelineBox.y + timelineBox.height + 6)) <= 1);
    const chatShare = chatBox.width / (chatBox.width + centerBox.width + 6);
    t.diagnostic(`2560px: ${Math.round(overviewBox.width)}px overview / ${Math.round(centerBox.width)}px center / ${Math.round(chatBox.width)}px chat (${(chatShare * 100).toFixed(1)}%); ${await grid.evaluate(node => getComputedStyle(node).gridTemplateColumns)}`);
    // Chat default is 25% of the cockpit grid (owner 12-22: about 1/4 to 1/5 wide), so about 26% of chat + center here.
    assert.ok(chatShare >= .20 && chatShare <= .27, `chat share ${chatShare}`);
    assert.ok(centerBox.width > chatBox.width * 2, "center is the widest column");
    assert.ok(chatBox.x > centerBox.x + centerBox.width);

    for (const [state, selector] of [["active", "active"], ["queued", "queued"], ["gated", "gated"]]) {
      const ratio = await textContrast(page,
        `.shell-v2-build-flow > li[data-state="${selector}"] .shell-v2-build-node-lane`,
        `.shell-v2-build-flow > li[data-state="${selector}"] button`);
      assert.ok(ratio >= 4.5, `${state} text contrast ${ratio}`);
    }
    const mintRatio = await textContrast(page, ".shell-v2-build-shipped > summary", ".shell-v2-build-shipped");
    assert.ok(mintRatio >= 4.5, `shipped text contrast ${mintRatio}`);

    assert.equal(await timeline.locator("header").getByRole("button", { name: /gated.*Needs you/i }).count(), 0, "no gated pill in the flow header");
    assert.equal(await page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" }).count(), 0, "One Decide: no Needs you in rail");

    const shots = process.env.VS_TEST_BUILD_SHOTS;
    if (shots) await page.screenshot({ path: join(shots, "build-active-dark-2560x1369.png"), animations: "disabled" });
    await selectTheme(page, "light");
    for (const state of ["active", "queued", "gated"]) {
      const ratio = await textContrast(page,
        `.shell-v2-build-flow > li[data-state="${state}"] .shell-v2-build-node-lane`,
        `.shell-v2-build-flow > li[data-state="${state}"] button`);
      assert.ok(ratio >= 4.5, `light ${state} text contrast ${ratio}`);
    }
    const lightMintRatio = await textContrast(page, ".shell-v2-build-shipped > summary", ".shell-v2-build-shipped");
    assert.ok(lightMintRatio >= 4.5, `light shipped text contrast ${lightMintRatio}`);
    if (shots) await page.screenshot({ path: join(shots, "build-active-light-2560x1369.png"), animations: "disabled" });

    for (const [width, height] of [[1920, 1080], [700, 844]]) {
      await page.setViewportSize({ width, height });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px horizontal overflow`);
    }
    const chatToggle = chat.getByRole("button", { name: "Needs you and Overlord chat", exact: true });
    await chatToggle.waitFor();
    assert.equal(await chatToggle.evaluate(node => getComputedStyle(node, "::after").content), '"Needs you and Overlord chat"');
    await chatToggle.click();
    await chat.getByRole("region", { name: "Overlord chat" }).waitFor();

    // Clicking a gated Build tile jumps to the Decide page and focuses that blocked row.
    await gated.getByRole("button").click();
    await page.getByTestId("boring-decisions-view").waitFor();
    const blockedRow = page.getByTestId("decide-blocked-blocked:owner-gate");
    await blockedRow.waitFor();
    assert.equal(await page.getByTestId("decide-blocked-work-count").innerText(), "1");
    assert.match(await page.getByTestId("shell-v2-decide-open").innerText(), /^Decide\s*1$/, "blocked work stays outside the Decide total");
    assert.match(await blockedRow.innerText(), /Approve the release gate/);
    assert.match(await blockedRow.innerText(), /Release only after the owner chooses a channel/);
    assert.equal(await blockedRow.getByRole("button", { name: "Open Approve the release gate" }).count(), 1);
    assert.equal(await blockedRow.getAttribute("data-targeted"), "true");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-need-id")), "blocked:owner-gate");
  });
});

test("Build keeps gates in view during flow overflow and caps the Needs you rail", { skip }, async t => {
  const busyWork = [
    ...work,
    ...Array.from({ length: 12 }, (_, index) => ({
      workId: `busy-${index}`, project: "vibesquad", lane: "desk",
      state: index % 2 ? "active" : "queued",
    })),
    ...Array.from({ length: 4 }, (_, index) => ({
      workId: `blocked-${index}`, project: "vibesquad", lane: "release",
      state: "blocked", nextAction: `Build gate ${index + 1}`,
    })),
  ];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 45_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const buildUrl = baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1";
    const { page } = await openPage({
      defaultTimeout: 6000,
      url: buildUrl,
      contextOptions: { viewport: { width: 1280, height: 800 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: busyWork, projects: {} } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      ],
    });
    const timeline = page.getByTestId("shell-v2-build-timeline");
    const flow = timeline.getByRole("list");
    const gated = flow.getByTestId("shell-v2-build-node-gated").first();
    const activeReady = page.getByRole("heading", { name: "Active / Ready" });
    await flow.getByTestId("shell-v2-build-node-gated").first().waitFor();
    const gatedCount = await flow.getByTestId("shell-v2-build-node-gated").count();
    assert.ok(gatedCount >= 5);
    assert.equal(await timeline.locator("header").getByRole("button", { name: /gated.*Needs you/i }).count(), 0, "no gated pill");
    assert.equal(await page.getByTestId("shell-v2-build-needs").count(), 0, "no gates bar");
    const blockedCount = busyWork.filter(item => item.state === "blocked").length;
    assert.ok(blockedCount >= 5);
    assert.equal(await flow.getByRole("listitem").first().getAttribute("data-state"), "gated");

    for (const [width, height] of [[1280, 800], [1440, 900], [2560, 1440], [1920, 1080]]) {
      await page.setViewportSize({ width, height });
      const bounds = await flow.boundingBox();
      const gate = await gated.boundingBox();
      assert.ok(await flow.evaluate(node => node.scrollWidth > node.clientWidth), `${width}px scrolls`);
      assert.ok(gate.x >= bounds.x - 1 && gate.x + gate.width <= bounds.x + bounds.width + 1, `${width}px shows the first gate`);
      const ready = await activeReady.boundingBox();
      assert.ok(ready.y + ready.height <= height, `${width}px shows Active / Ready above the fold`);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await page.getByTestId("shell-v2-needs-chip").count(), 0, "One Decide: Decide button replaces needs chip");
    assert.equal(await page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Needs you" }).count(), 0, "One Decide: no Needs you in rail");
    await timeline.locator(".shell-v2-build-flow[data-more-after]").waitFor();
    await flow.evaluate(node => { node.scrollLeft = node.scrollWidth; });
    await timeline.locator(".shell-v2-build-flow[data-more-before]:not([data-more-after])").waitFor();
    assert.ok(await page.getByTestId("shell-v2-decide-open").isVisible());
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor();
    // Every blocked row the Build page counts can be reached in Decide's Blocked work section (scrolling if needed).
    // (The extra demo=1 gated tiles are live lane attention gates `gate:*`, not `blocked:*` scheduler items.)
    const blockedSection = page.getByTestId("decide-blocked-work");
    await blockedSection.waitFor();
    assert.equal(await blockedSection.getByTestId("decide-blocked-work-count").innerText(), String(blockedCount));
    const reached = await blockedSection.locator("[data-need-id]").evaluateAll(rows => rows.map(row => row.getAttribute("data-need-id")));
    assert.equal(reached.length, blockedCount, `Decide lists all ${blockedCount} blocked rows: ${reached}`);
    assert.equal(new Set(reached).size, reached.length, "each row once");
    for (const id of busyWork.filter(item => item.state === "blocked").map(item => `blocked:${item.workId}`)) {
      assert.ok(reached.includes(id), `Decide lists ${id}`);
    }
    for (let index = 0; index < reached.length; index++) {
      const row = blockedSection.locator("[data-need-id]").nth(index);
      await row.scrollIntoViewIfNeeded();
      assert.ok(await row.isVisible(), `blocked row ${index} is reachable`);
    }
    assert.equal(await page.getByTestId("boring-decision-empty-blocked").count(), 1);
    assert.doesNotMatch(await page.getByTestId("boring-decision-empty").innerText(), /Lanes are running|nothing needs you/i);
    await page.goto(buildUrl);
    await flow.getByTestId("shell-v2-build-node-gated").first().waitFor();

    await page.setViewportSize({ width: 320, height: 800 });
    await page.reload();
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
});

test("Build quiet state is loud, needs-you auto-hides, and a failed status never claims idle", { skip }, async () => {
  await withBrowserSession({ workTimeoutMs: 45_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    let failStatus = false;
    let decisions = [];
    const { page } = await openPage({
      defaultTimeout: 6000,
      url: baseUrl + "/?team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 2560, height: 1369 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill(failStatus ? { status: 503 } : { json: { work: [], projects: {} } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: decisions } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      ],
    });
    const presence = page.getByTestId("shell-v2-build-presence");
    // No runner link is confirmed here, so the gated copy (liveness gate, idea-3221) replaces the old "0 building · lanes idle" claim:
    // a quiet scheduler must be loud about being unconfirmed, never calm-idle.
    await presence.getByText("Runner status unknown", { exact: true }).waitFor();
    assert.equal(await presence.getAttribute("data-offline"), "true");
    assert.equal(await presence.getAttribute("data-quiet"), null);
    assert.equal(await presence.getByText("0 building · lanes idle", { exact: true }).count(), 0);
    assert.equal(await page.getByTestId("shell-v2-build-needs").count(), 0);
    assert.equal(await page.getByTestId("shell-v2-build-timeline").getByTestId("shell-v2-build-node-active").count(), 0);
    assert.equal(await page.getByTestId("shell-v2-build-timeline").getByTestId("shell-v2-build-node-gated").count(), 0);
    assert.equal(await page.getByTestId("shell-v2-build-timeline").getByRole("button", { name: /gated.*Needs you/i }).count(), 0);
    const quietRatio = await textContrast(page, ".shell-v2-build-presence > strong", ".shell-v2-build-presence");
    assert.ok(quietRatio >= 4.5, `quiet text contrast ${quietRatio}`);
    const shots = process.env.VS_TEST_BUILD_SHOTS;
    if (shots) await page.screenshot({ path: join(shots, "build-quiet-dark-2560x1369.png"), animations: "disabled" });

    await selectTheme(page, "light");
    await presence.getByText("Runner status unknown", { exact: true }).waitFor();
    const lightRatio = await textContrast(page, ".shell-v2-build-presence > strong", ".shell-v2-build-presence");
    assert.ok(lightRatio >= 4.5, `light quiet text contrast ${lightRatio}`);
    if (shots) await page.screenshot({ path: join(shots, "build-quiet-light-2560x1369.png"), animations: "disabled" });

    failStatus = true;
    await page.reload();
    await presence.getByText("Status unknown", { exact: true }).waitFor();
    assert.equal(await presence.getAttribute("data-quiet"), null);
    assert.equal(await presence.getByText("0 building · lanes idle", { exact: true }).count(), 0);
    // One Retry only (the header's): the Build flow card has none.
    assert.equal(await page.getByTestId("shell-v2-build-timeline").getByRole("button", { name: "Retry", exact: true }).count(), 0);

    // A decision can still populate the flow when the scheduler is unavailable.
    decisions = [decision];
    await page.reload();
    const timeline = page.getByTestId("shell-v2-build-timeline");
    await timeline.getByTestId("shell-v2-build-node-gated").waitFor();
    await presence.getByText("Status unknown", { exact: true }).waitFor();
    assert.equal(await timeline.getByRole("button", { name: "Retry", exact: true }).count(), 0);
    // On Decide, unknown scheduler state never claims zero blocked items.
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("decide-blocked-work-unknown").waitFor();
    assert.equal(await page.getByTestId("decide-blocked-work-count").innerText(), "— unknown");
    await page.goto(baseUrl + "/?team=vibesquad&focus=1");
    failStatus = false;
    await page.reload();
    await presence.getByText("Runner status unknown", { exact: true }).waitFor();
  });
});
