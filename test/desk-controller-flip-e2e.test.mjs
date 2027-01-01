import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const exe = findBrowser();
const pw = resolvePlaywright({ npx: false });
const skip = browserSkipReason({ pw, exe });
const startingRevision = "a".repeat(40);
const shotsDir = process.env.VS_TEST_HUB91_SHOTS || "";

async function snap(page, name) {
  if (!shotsDir) return;
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: join(shotsDir, name), animations: "disabled" });
}

async function desk(t, run) {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    await run(async ({
      width,
      height,
      readOnly = false,
      shell = "classic",
      lane = false,
      oneChatTeams = [],
      laneOverrides = {},
      clearDirection = true,
      skin = "off",
      urlExtra = "",
    }) => {
      const registry = structuredClone(TEAMS_REGISTRY);
      registry.revision = startingRevision;
      if (clearDirection) {
        for (const team of registry.teams) delete team.direction;
      }
      registry.teams[0].lanes.push({ id: "ui-bois", name: "UI Bois" });
      if (!registry.teams[0].lanes.some(l => l.id === "old-work")) {
        registry.teams[0].lanes.push({ id: "old-work", name: "Old Work" });
      }
      if (!registry.teams.some(team => team.id === "garden")) {
        registry.teams.push({ id: "garden", name: "Garden", color: "#58b368", lanes: [{ id: "garden", name: "Desk", hub: true }], paths: [] });
      }
      for (const id of oneChatTeams) {
        const team = registry.teams.find(item => item.id === id);
        if (team) team.controller = "one-chat";
      }
      for (const [key, controller] of Object.entries(laneOverrides)) {
        const [teamId, laneId] = key.split("/");
        const team = registry.teams.find(item => item.id === teamId);
        const target = team?.lanes?.find(l => l.id === laneId);
        if (target) target.controller = controller;
      }
      const patches = [];
      let failure;
      const { page } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&team=vibesquad" + (lane ? "&agent=demo-lead-ui-bois" : width === 320 ? "&focus=needs-you" : "") + urlExtra,
        defaultTimeout: 10_000,
        contextOptions: {
          viewport: { width, height: height ?? (width === 1920 ? 1080 : width === 1440 ? 900 : 800) },
          isMobile: width === 320,
          hasTouch: width === 320,
        },
        initScript: `localStorage.setItem("vs.skin", ${JSON.stringify(skin)}); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", ${JSON.stringify(shell)})`,
        routeHandlers: [
          ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: readOnly ? "read-only" : "owner" } })],
          ["**/api/teams", async route => {
            if (route.request().method() !== "PATCH") return route.fulfill({ json: registry });
            const op = route.request().postDataJSON();
            patches.push(op);
            if (failure) return route.fulfill({ status: failure, json: { error: "Registry unavailable" } });
            if (op.revision !== registry.revision) return route.fulfill({ status: 409, json: registry });
            const team = registry.teams.find(t => t.id === op.teamId);
            if (op.op === "revertAllControllers") {
              const reverted = (team.lanes ?? [])
                .filter(l => (l.controller ?? team.controller ?? "classic") === "one-chat")
                .map(l => l.id);
              const cleared = (team.lanes ?? []).filter(l => l.controller !== undefined).map(l => l.id);
              team.controller = "classic";
              for (const l of team.lanes ?? []) delete l.controller;
              registry.revision = patches.length.toString(16).padStart(40, "0");
              return route.fulfill({ json: { ok: true, teamId: team.id, reverted, cleared, revision: registry.revision } });
            }
            const target = op.op === "setLaneController" ? team.lanes.find(l => l.id === op.laneId) : team;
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

async function assertMenuUnclipped(page, menuLocator, viewportHeight, label) {
  const menuBox = await menuLocator.boundingBox();
  assert.ok(menuBox, `${label}: menu visible`);
  assert.ok(menuBox.y + menuBox.height <= viewportHeight + 0.5, `${label}: menu stays inside viewport height (${menuBox.y + menuBox.height} > ${viewportHeight})`);
  const overflowY = await menuLocator.evaluate(el => el.scrollHeight - el.clientHeight);
  assert.ok(overflowY <= 2, `${label}: menu content not clipped vertically (overflowY=${overflowY})`);
  for (const btn of await menuLocator.locator("button:visible").all()) {
    const b = await btn.boundingBox();
    assert.ok(b, `${label}: button box visible`);
    assert.ok(b.y >= menuBox.y - 1 && b.y + b.height <= menuBox.y + menuBox.height + 1, `${label}: button "${await btn.innerText()}" unclipped`);
  }
}

test("Shell v2 project flip enters single chat with verified recipient, unclipped Navigate menu, Earlier work/Inbox without direction, missing Overlord safety, and full revert-all", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches, registry } = await open({
      width: 1920,
      height: 1080,
      shell: "v2",
      lane: true,
      clearDirection: true,
      laneOverrides: { "vibesquad/old-work": "classic" },
    });
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    // Starting on a feature lane (stale selection) and flipping the project enters single project chat directly.
    const flip = page.getByTestId("shell-v2-frame").getByTestId("project-controller-flip-btn");
    await flip.filter({ hasText: "Try One Chat" }).click();
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    assert.deepEqual(patches[0], { op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision });

    // Verified recipient is VibeSquad's Overlord (not the feature lane lead or another project).
    const to = page.getByTestId("shell-v2-right-chat-to");
    await to.waitFor({ state: "attached" });
    assert.equal(await to.getAttribute("data-target-id"), "demo-hub-overlord");
    assert.match((await to.textContent()) ?? "", /Overlord/i);

    // No stale lane wording in Crunch or chat header.
    const navSummary = page.locator(".shell-v2-cockpit-menu > summary");
    const navMenu = page.locator(".shell-v2-cockpit-menu > div");
    await navSummary.click();
    assert.equal(await navMenu.getByTestId("shell-v2-back-classic").innerText(), "Old look");
    assert.equal(await navMenu.getByTestId("project-controller-flip-btn").innerText(), "Leave One Chat (back to lanes)");
    assert.equal(await navMenu.getByTestId("shell-v2-revert-classic").count(), 0, "no duplicate Revert One Chat beside Leave One Chat");
    await navMenu.getByTestId("controller-overrides-note").filter({ hasText: "1 lane override kept Classic" }).waitFor();
    assert.match(await navMenu.getByTestId("crunch-toggle").innerText(), /^Crunch mode /);
    await assertMenuUnclipped(page, navMenu, 1080, "1920x1080 Navigate menu");
    await snap(page, "shell-v2-1920-navigate-menu.png");

    // Earlier work & Inbox are directly reachable even with no direction set.
    await navMenu.getByTestId("shell-v2-menu-inbox").click();
    await page.getByTestId("boring-project-view").waitFor();
    await page.getByTestId("boring-tab-inbox").waitFor();
    await navSummary.click();
    await navMenu.getByRole("button", { name: "Earlier work", exact: true }).click();
    await page.getByTestId("boring-earlier-work").waitFor();
    await page.getByTestId("boring-earlier-override-old-work").filter({ hasText: "Classic override" }).waitFor();
    assert.equal(await page.getByTestId("boring-lane-strip").count(), 0);
    assert.equal(await page.getByTestId("boring-overview-new-lane-btn").count(), 0);
    await page.getByTestId("boring-back-to-chat-btn").click();
    await page.getByTestId("boring-project-view").waitFor({ state: "detached" });

    // Also verify Navigate menu unclipped at 1440x900.
    await page.setViewportSize({ width: 1440, height: 900 });
    await navSummary.click();
    await assertMenuUnclipped(page, navMenu, 900, "1440x900 Navigate menu");
    await page.keyboard.press("Escape");

    // Confirm full rollback via existing revert-all confirmation (discloses Classic override).
    const revision = registry.revision;
    await navSummary.click();
    await navMenu.getByTestId("project-controller-flip-btn").click();
    const confirm = page.getByTestId("shell-v2-revert-confirm");
    await confirm.waitFor();
    assert.match(await confirm.innerText(), /1 Classic lane override will also be cleared/);
    await snap(page, "classic-1920-revert-confirm.png");
    await page.getByTestId("shell-v2-revert-yes").click();
    await navMenu.getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
    assert.deepEqual(patches[1], { op: "revertAllControllers", teamId: "vibesquad", revision });
    assert.equal(registry.teams[0].controller, "classic");
    assert.equal(registry.teams[0].lanes.every(l => l.controller === undefined), true);
    assert.equal(patches.length, 2);
  });
});

test("Shell v2 switching to a One Chat project with no Overlord never silently keeps previous project recipient", { skip }, async t => {
  await desk(t, async open => {
    const { page } = await open({
      width: 1920,
      height: 1080,
      shell: "v2",
      oneChatTeams: ["vibesquad", "garden"],
      clearDirection: true,
    });
    const to = page.getByTestId("shell-v2-right-chat-to");
    await to.waitFor({ state: "attached" });
    assert.equal(await to.getAttribute("data-target-id"), "demo-hub-overlord");
    assert.equal(((await to.textContent()) ?? "").includes("this project has none"), false);

    // Switch to Garden (One Chat, no Overlord agent in fixture).
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Garden", exact: true }).click();
    await page.getByTestId("shell-v2-project").filter({ hasText: "Garden" }).waitFor();
    // Explicit disclosure: either NoOverlordYet (no recipient target) OR hub fallback clearly marked "this project has none".
    const hasTo = await page.getByTestId("shell-v2-right-chat-to").count();
    if (hasTo > 0) {
      const text = (await page.getByTestId("shell-v2-right-chat-to").textContent()) ?? "";
      assert.match(text, /this project has none|hub chat/i, `missing Overlord must be explicitly disclosed, got: ${text}`);
    } else {
      await page.getByTestId("shell-v2-right-chat-none").or(page.getByText(/no Overlord/i).first()).waitFor();
    }
    await snap(page, "shell-v2-garden-no-overlord.png");
  });
});

test("Classic desktop project flip without direction gives direct Earlier work/Inbox access, removes lane wording, preserves overrides until confirmed revert-all", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches, registry } = await open({
      width: 1920,
      clearDirection: true,
      laneOverrides: { "vibesquad/old-work": "classic" },
    });
    const overviewFlip = page.getByTestId("boring-project-view").getByTestId("project-controller-flip-btn");
    await overviewFlip.filter({ hasText: "Try One Chat" }).click();
    assert.deepEqual(patches, [{ op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision }]);

    // Enters single project conversation directly without lane controls or per-lane conversion.
    await page.getByTestId("boring-chat-column").waitFor();
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    assert.equal(await page.getByTestId("boring-lane-strip").count(), 0);
    assert.equal(await page.getByTestId("boring-overview-new-lane-btn").count(), 0);
    assert.match(page.url(), /agent=demo-hub-overlord/);
    assert.equal(await page.getByTestId("boring-station-bar").innerText().then(t => t.includes("Desk")), false, "breadcrumb omits Desk in One Chat");
    const topbarFlip = page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn");
    await topbarFlip.filter({ hasText: "Leave One Chat (back to lanes)" }).waitFor();
    await page.getByTestId("boring-topbar").getByTestId("controller-overrides-note").filter({ hasText: "1 lane override kept Classic" }).waitFor();
    const workersEmpty = page.getByTestId("boring-ctx-workers-empty");
    if (await workersEmpty.count() > 0) {
      assert.match(await workersEmpty.innerText(), /in this project\.$/);
    }
    await snap(page, "classic-1920-one-chat.png");

    // Direct access to Earlier work & Inbox even with NO direction set.
    await page.getByTestId("boring-earlier-work-btn").click();
    await page.getByTestId("boring-earlier-work").waitFor();
    await page.getByTestId("boring-earlier-override-old-work").filter({ hasText: "Classic override" }).waitFor();
    assert.equal(await page.getByTestId("boring-lane-strip").count(), 0);
    assert.equal(await page.getByTestId("boring-overview-new-lane-btn").count(), 0);
    await snap(page, "classic-1920-earlier-work.png");
    await page.getByTestId("boring-tab-inbox").click();
    await page.getByTestId("boring-tab-inbox").filter({ hasText: "Idea Inbox" }).waitFor();
    await page.getByTestId("boring-back-to-chat-btn").click();
    await page.getByTestId("boring-chat-column").waitFor();

    // Direct Inbox button from topbar.
    await page.getByTestId("boring-inbox-btn").click();
    await page.getByTestId("boring-project-view").waitFor();
    await page.getByTestId("boring-back-to-chat-btn").click();
    await page.getByTestId("boring-chat-column").waitFor();

    // Reload preserves the project, recipient, and single conversation directly.
    await page.reload();
    await page.getByTestId("boring-chat-column").waitFor();
    assert.match(page.url(), /team=vibesquad/);
    assert.match(page.url(), /agent=demo-hub-overlord/);
    await page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn").filter({ hasText: "Leave One Chat (back to lanes)" }).waitFor();

    // Switching away to a Classic project and back to the One Chat project lands directly in single conversation.
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "Garden", exact: true }).click();
    await page.getByTestId("boring-project-view").waitFor();
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("boring-chat-column").waitFor();
    assert.match(page.url(), /agent=demo-hub-overlord/);

    // Confirmed rollback via revertAllControllers clears default AND Classic override.
    await page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn").click();
    const confirm = page.getByTestId("shell-v2-revert-confirm");
    await confirm.waitFor();
    assert.match(await confirm.innerText(), /1 Classic lane override will also be cleared/);
    await snap(page, "classic-1920-revert-confirm.png");
    await page.getByTestId("shell-v2-revert-yes").click();
    await page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("boring-lane-strip").waitFor();
    assert.equal(patches.length, 2);
    assert.equal(patches[1].op, "revertAllControllers");
    assert.equal(registry.teams[0].controller, "classic");
    assert.equal(registry.teams[0].lanes.every(l => l.controller === undefined), true);
  });
});

test("Classic project with legacy lane-level One Chat override offers revert-all without flipping the project", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches, registry } = await open({
      width: 1920,
      clearDirection: true,
      laneOverrides: { "vibesquad/ui-bois": "one-chat" },
    });
    const legacy = page.getByTestId("boring-project-view").getByTestId("legacy-revert-one-chat-btn");
    await legacy.filter({ hasText: "Revert One Chat (1)" }).waitFor();
    await legacy.click();
    await page.getByTestId("shell-v2-revert-confirm").waitFor();
    await page.getByTestId("shell-v2-revert-yes").click();
    await legacy.waitFor({ state: "detached" });
    assert.equal(patches.length, 1);
    assert.equal(patches[0].op, "revertAllControllers");
    assert.equal(registry.teams[0].lanes.every(l => l.controller === undefined), true);
  });
});

test("phone project flip at 320px keeps single chat, distinct labels, Earlier work & Inbox without direction, override disclosure, rejected writes, and revert-all", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches, fail, registry } = await open({
      width: 320,
      clearDirection: true,
      laneOverrides: { "vibesquad/old-work": "classic" },
    });
    await page.getByTestId("phone-cockpit").evaluate(node => node.style.setProperty("--phone-safe-top", "28px"));
    await page.getByTestId("phone-more").click();
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    const flip = page.getByTestId("project-controller-flip-btn");
    await flip.filter({ hasText: "Try One Chat" }).click();
    assert.deepEqual(patches[0], { op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision });

    // Lands directly on the single Overlord conversation and hides lane controls.
    await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"]').waitFor();
    await page.getByTestId("phone-more").click();
    await flip.filter({ hasText: "Leave One Chat (back to lanes)" }).waitFor();
    await page.getByTestId("controller-overrides-note").filter({ hasText: "1 lane override kept Classic" }).waitFor();
    assert.equal(await page.getByTestId("phone-shell-toggle").innerText(), "Try Shell v2");
    assert.equal(await page.getByTestId("phone-lanes").count(), 0);
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    const bounds = await flip.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.y >= 28);
    await snap(page, "phone-320-one-chat-menu.png");

    // Earlier work and Inbox are reachable from the phone drawer even without direction.
    await page.getByTestId("phone-earlier-work-btn").click();
    await page.getByTestId("phone-earlier-work-sheet").waitFor();
    assert.match(await page.getByTestId("phone-earlier-lane-old-work").innerText(), /Classic override/);
    await page.getByTestId("phone-earlier-lane-ui-bois").click();
    await page.getByTestId("phone-earlier-transcript").waitFor();
    await page.getByTestId("phone-earlier-back").click();
    await page.getByTestId("phone-earlier-work-sheet").waitFor();
    await page.getByRole("button", { name: "✕", exact: true }).click();
    await page.getByTestId("phone-more").click();
    await page.getByTestId("phone-inbox-btn").click();
    await page.getByTestId("phone-inbox-sheet").waitFor();
    await page.getByRole("button", { name: "✕", exact: true }).click();

    // Reload preserves the single conversation and One Chat state.
    await page.reload();
    await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"]').waitFor();
    await page.getByTestId("phone-more").click();
    await flip.filter({ hasText: "Leave One Chat (back to lanes)" }).waitFor();
    assert.equal(await page.getByTestId("phone-lanes").count(), 0);

    // Rejected writes keep the Leave One Chat label and report the error.
    fail(503);
    await flip.click();
    await page.getByTestId("shell-v2-revert-yes").click();
    await page.getByText(/Revert failed: Registry unavailable/).waitFor();
    assert.equal(await flip.innerText(), "Leave One Chat (back to lanes)");
    fail(409);
    await flip.click();
    await page.getByTestId("shell-v2-revert-yes").click();
    await page.getByText(/Project settings changed/).waitFor();
    assert.equal(await flip.innerText(), "Leave One Chat (back to lanes)");

    // Full rollback via revertAllControllers restores Classic lanes in the drawer and clears overrides.
    fail(undefined);
    await flip.click();
    await page.getByTestId("shell-v2-revert-yes").click();
    await flip.filter({ hasText: "Try One Chat" }).waitFor();
    await page.getByTestId("phone-lanes").waitFor();
    assert.equal(registry.teams[0].controller, "classic");
    assert.equal(registry.teams[0].lanes.every(l => l.controller === undefined), true);
  });
});

test("phone project switch in Shell v2 shows distinct Old look vs Leave One Chat labels and no lane navigation", { skip }, async t => {
  await desk(t, async open => {
    const { page } = await open({ width: 320, shell: "v2", oneChatTeams: ["garden"], clearDirection: true });
    await page.getByTestId("phone-squad-pill").click();
    await page.getByTestId("phone-squad-row-garden").getByRole("option").click();
    await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"]').waitFor();
    await page.getByTestId("phone-more").click();
    assert.equal(await page.getByTestId("phone-lanes").count(), 0);
    assert.equal(await page.getByTestId("phone-open-riffbot-btn").count(), 0);
    assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
    assert.equal(await page.getByTestId("phone-shell-toggle").innerText(), "Old look");
    assert.equal(await page.getByTestId("project-controller-flip-btn").innerText(), "Leave One Chat (back to lanes)");
    await page.getByTestId("phone-earlier-work-btn").waitFor();
    await page.getByTestId("phone-inbox-btn").waitFor();
    await snap(page, "phone-320-v2-distinct-labels.png");
  });
});

test("read-only views hide the project flip and legacy revert, and render no lane flip", { skip }, async t => {
  await desk(t, async open => {
    for (const lane of [false, true]) {
      const { page, patches } = await open({ width: 1920, readOnly: true, lane, laneOverrides: { "vibesquad/ui-bois": "one-chat" } });
      await page.getByTestId("read-only-banner").waitFor();
      if (lane) await page.getByTestId("boring-top-lead").waitFor();
      else await page.getByTestId("boring-project-view").waitFor();
      assert.equal(await page.getByTestId("lane-controller-flip-btn").count(), 0);
      assert.equal(await page.getByTestId("project-controller-flip-btn").count(), 0);
      assert.equal(await page.getByTestId("legacy-revert-one-chat-btn").count(), 0);
      assert.deepEqual(patches, []);
    }
  });
});
