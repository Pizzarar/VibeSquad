import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const exe = findBrowser();
const pw = resolvePlaywright({ npx: false });
const skip = browserSkipReason({ pw, exe });
const startingRevision = "a".repeat(40);

async function desk(t, run) {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    await run(async ({ width, readOnly = false, shell = "classic", lane = false, oneChatTeams = [] }) => {
      const registry = structuredClone(TEAMS_REGISTRY);
      registry.revision = startingRevision;
      registry.teams[0].lanes.push({ id: "ui-bois", name: "UI Bois" });
      if (!registry.teams.some(team => team.id === "garden")) {
        registry.teams.push({ id: "garden", name: "Garden", color: "#58b368", lanes: [{ id: "garden", name: "Desk", hub: true }], paths: [] });
      }
      for (const id of oneChatTeams) {
        const team = registry.teams.find(item => item.id === id);
        if (team) team.controller = "one-chat";
      }
      const patches = [];
      let failure;
      const { page } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&team=vibesquad" + (lane ? "&agent=demo-lead-ui-bois" : width === 320 ? "&focus=needs-you" : ""),
        defaultTimeout: 10_000,
        contextOptions: { viewport: { width, height: width === 1920 ? 1080 : 800 }, isMobile: width === 320, hasTouch: width === 320 },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", ${JSON.stringify(shell)})`,
        routeHandlers: [
          ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: readOnly ? "read-only" : "owner" } })],
          ["**/api/teams", async route => {
            if (route.request().method() !== "PATCH") return route.fulfill({ json: registry });
            const op = route.request().postDataJSON();
            patches.push(op);
            if (failure) return route.fulfill({ status: failure, json: { error: "Registry unavailable" } });
            if (op.revision !== registry.revision) return route.fulfill({ status: 409, json: registry });
            const team = registry.teams.find(team => team.id === op.teamId);
            const target = op.op === "setLaneController" ? team.lanes.find(lane => lane.id === op.laneId) : team;
            target.controller = op.controller;
            registry.revision = patches.length.toString(16).padStart(40, "0");
            return route.fulfill({ json: { ok: true, ...registry } });
          }],
        ],
      });
      if (width > 320 && !lane && !oneChatTeams.includes("vibesquad")) {
        await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
        await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
      }
      return { page, patches, registry, fail: status => { failure = status; } };
    });
  });
}

test("owner flips the project in the Shell v2 header without per-lane conversion, using the refreshed revision for rollback", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches, registry } = await open({ width: 1920, shell: "v2", lane: true });
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    const flip = page.getByTestId("shell-v2-frame").getByTestId("project-controller-flip-btn");
    await flip.filter({ hasText: "Try One Chat" }).click();
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    assert.deepEqual(patches[0], { op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision });
    const revision = registry.revision;
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    const rollback = page.locator(".shell-v2-cockpit-menu").getByTestId("project-controller-flip-btn");
    await rollback.filter({ hasText: "Back to Classic" }).waitFor();
    await rollback.evaluate(button => { button.click(); button.click(); });
    await rollback.filter({ hasText: "Try One Chat" }).waitFor();
    assert.deepEqual(patches[1], { ...patches[0], controller: "classic", revision });
    assert.equal(patches.length, 2);
  });
});

test("desktop project flip enters single conversation directly, removes lane controls, preserves on reload, and rolls back cleanly", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches } = await open({ width: 1920 });
    const overviewFlip = page.getByTestId("boring-project-view").getByTestId("project-controller-flip-btn");
    await overviewFlip.filter({ hasText: "Flip project to One Chat" }).click();
    assert.deepEqual(patches, [{ op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision }]);

    // Enters single project conversation directly without lane controls or per-lane conversion.
    await page.getByTestId("boring-chat-column").waitFor();
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    assert.equal(await page.getByTestId("boring-lane-strip").count(), 0);
    assert.equal(await page.getByTestId("boring-overview-new-lane-btn").count(), 0);
    const topbarFlip = page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn");
    await topbarFlip.filter({ hasText: "Back to Classic" }).waitFor();

    // Reload preserves the project and single conversation directly.
    await page.reload();
    await page.getByTestId("boring-chat-column").waitFor();
    await page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn").filter({ hasText: "Back to Classic" }).waitFor();

    // Switching away to a Classic project and back to the One Chat project lands directly in single conversation.
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "Garden", exact: true }).click();
    await page.getByTestId("boring-project-view").waitFor();
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("boring-chat-column").waitFor();

    // Project rollback restores Classic overview and lanes.
    await page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn").filter({ hasText: "Back to Classic" }).click();
    await page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("boring-lane-strip").waitFor();
    assert.equal(patches.length, 2);
    assert.equal(patches[1].op, "setProjectController");
    assert.equal(patches[1].controller, "classic");
  });
});

test("phone project flip at 320px shows single conversation without lane controls, survives reload, handles rejected writes, and rolls back", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches, fail } = await open({ width: 320 });
    await page.getByTestId("phone-cockpit").evaluate(node => node.style.setProperty("--phone-safe-top", "28px"));
    await page.getByTestId("phone-more").click();
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    const flip = page.getByTestId("project-controller-flip-btn");
    await flip.filter({ hasText: "Flip project to One Chat" }).click();
    assert.deepEqual(patches[0], { op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision });

    // Lands directly on the single Overlord conversation and hides lane controls.
    await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"]').waitFor();
    await page.getByTestId("phone-more").click();
    await flip.filter({ hasText: "Back to Classic" }).waitFor();
    assert.equal(await page.getByTestId("phone-lanes").count(), 0);
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    const bounds = await flip.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.y >= 28);

    // Reload preserves the single conversation and One Chat state.
    await page.reload();
    await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"]').waitFor();
    await page.getByTestId("phone-more").click();
    await flip.filter({ hasText: "Back to Classic" }).waitFor();
    assert.equal(await page.getByTestId("phone-lanes").count(), 0);

    // Rejected writes keep the Back to Classic label and report the error.
    fail(503);
    await flip.click();
    await page.getByText("Registry unavailable", { exact: true }).waitFor();
    assert.equal(await flip.innerText(), "Back to Classic");
    fail(409);
    await flip.click();
    await page.getByText("Project settings changed. Check the latest settings and try again.", { exact: true }).waitFor();
    assert.equal(await flip.innerText(), "Back to Classic");

    // Rollback restores Classic lanes in the drawer.
    fail(undefined);
    await flip.click();
    await flip.filter({ hasText: "Flip project to One Chat" }).waitFor();
    await page.getByTestId("phone-lanes").waitFor();
  });
});

test("phone project switch to a One Chat project shows single conversation directly without lane navigation", { skip }, async t => {
  await desk(t, async open => {
    const { page } = await open({ width: 320, shell: "v2", oneChatTeams: ["garden"] });
    await page.getByTestId("phone-squad-pill").click();
    await page.getByTestId("phone-squad-row-garden").getByRole("option").click();
    await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"]').waitFor();
    await page.getByTestId("phone-more").click();
    assert.equal(await page.getByTestId("phone-lanes").count(), 0);
    assert.equal(await page.getByTestId("phone-open-riffbot-btn").count(), 0);
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    await page.getByTestId("project-controller-flip-btn").filter({ hasText: "Back to Classic" }).waitFor();
  });
});

test("read-only views hide the project flip and render no lane flip", { skip }, async t => {
  await desk(t, async open => {
    for (const lane of [false, true]) {
      const { page, patches } = await open({ width: 1920, readOnly: true, lane });
      await page.getByTestId("read-only-banner").waitFor();
      if (lane) await page.getByTestId("boring-top-lead").waitFor();
      else await page.getByTestId("boring-project-view").waitFor();
      assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
      assert.equal(await page.getByTestId("project-controller-flip-btn").count(), 0);
      assert.deepEqual(patches, []);
    }
  });
});
