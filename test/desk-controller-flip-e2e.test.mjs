import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const exe = findBrowser();
const pw = resolvePlaywright({ npx: false });
const skip = browserSkipReason({ pw, exe });
const startingRevision = "a".repeat(40);

async function desk(t, run) {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    await run(async ({ width, readOnly = false, shell = "classic", lane = false }) => {
      const registry = structuredClone(TEAMS_REGISTRY);
      registry.revision = startingRevision;
      registry.teams[0].lanes.push({ id: "ui-bois", name: "UI Bois" });
      const patches = [];
      let failure;
      const { page } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&team=vibesquad" + (lane ? "&agent=demo-lead-ui-bois" : width === 320 ? "&focus=needs-you" : ""),
        defaultTimeout: 10_000,
        contextOptions: { viewport: { width, height: width === 1920 ? 1080 : 800 }, isMobile: width === 320, hasTouch: width === 320 },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", ${JSON.stringify(shell)})`,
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
      if (width > 320 && !lane) {
        await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
        await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
      }
      return { page, patches, registry, fail: status => { failure = status; } };
    });
  });
}

test("owner flips the lane in the Shell v2 header, using the refreshed revision for the reverse flip", { skip, timeout: 180_000 }, async t => {
  await desk(t, async open => {
    const { page, patches, registry } = await open({ width: 1920, shell: "v2", lane: true });
    const flip = page.getByTestId("shell-v2-frame").getByTestId("lane-controller-flip-btn");
    await flip.filter({ hasText: "Flip to One Chat" }).click();
    await flip.filter({ hasText: "Back to Classic" }).waitFor();
    assert.deepEqual(patches[0], { op: "setLaneController", teamId: "vibesquad", laneId: "ui-bois", controller: "one-chat", revision: startingRevision });
    const revision = registry.revision;
    await flip.evaluate(button => { button.click(); button.click(); });
    await flip.filter({ hasText: "Flip to One Chat" }).waitFor();
    assert.deepEqual(patches[1], { ...patches[0], controller: "classic", revision });
    assert.equal(patches.length, 2);
  });
});

test("owner flips the desktop project default from Overview", { skip, timeout: 180_000 }, async t => {
  await desk(t, async open => {
    const { page, patches } = await open({ width: 1920 });
    const flip = page.getByTestId("boring-project-view").getByTestId("project-controller-flip-btn");
    await flip.filter({ hasText: "Flip project to One Chat" }).click();
    await flip.filter({ hasText: "Back to Classic" }).waitFor();
    assert.deepEqual(patches, [{ op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision }]);
  });
});

test("project flip at 320px survives remount and keeps its label after a rejected write", { skip, timeout: 180_000 }, async t => {
  await desk(t, async open => {
    const { page, patches, fail } = await open({ width: 320 });
    await page.getByTestId("phone-cockpit").evaluate(node => node.style.setProperty("--phone-safe-top", "28px"));
    await page.getByTestId("phone-more").click();
    const flip = page.getByTestId("project-controller-flip-btn");
    await flip.filter({ hasText: "Flip project to One Chat" }).click();
    await flip.filter({ hasText: "Back to Classic" }).waitFor();
    const bounds = await flip.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.y >= 28);
    assert.deepEqual(patches[0], { op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision });
    await page.reload();
    await page.getByTestId("phone-more").click();
    await flip.filter({ hasText: "Back to Classic" }).waitFor();
    fail(503);
    await flip.click();
    await page.getByText("Registry unavailable", { exact: true }).waitFor();
    assert.equal(await flip.innerText(), "Back to Classic");
    fail(409);
    await flip.click();
    await page.getByText("Project settings changed. Check the latest settings and try again.", { exact: true }).waitFor();
    assert.equal(await flip.innerText(), "Back to Classic");
  });
});

test("phone lane flip names the lane in both directions beside the project action", { skip, timeout: 180_000 }, async t => {
  await desk(t, async open => {
    const { page, patches } = await open({ width: 320, lane: true });
    const more = page.getByTestId("phone-more");
    await more.click();
    await page.getByTestId("phone-lane-ui-bois").click();
    await more.click();
    const flip = page.getByTestId("lane-controller-flip-btn");
    const project = page.getByTestId("project-controller-flip-btn");
    assert.equal(await project.innerText(), "Flip project to One Chat");
    await flip.filter({ hasText: /^Flip UI Bois to One Chat$/ }).click({ timeout: 3_000 });
    await flip.filter({ hasText: /^Back to Classic · UI Bois$/ }).click();
    await flip.filter({ hasText: /^Flip UI Bois to One Chat$/ }).waitFor();
    assert.deepEqual(patches.map(({ op, laneId, controller }) => [op, laneId, controller]), [
      ["setLaneController", "ui-bois", "one-chat"],
      ["setLaneController", "ui-bois", "classic"],
    ]);
  });
});

test("read-only views hide the lane and project flips", { skip, timeout: 180_000 }, async t => {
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
