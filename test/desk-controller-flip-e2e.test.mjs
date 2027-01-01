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
      colorScheme,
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
      let onPatch;
      const { page } = await openPage({
        url: baseUrl + "/?demo=1&riff=1&team=vibesquad" + (lane ? "&agent=demo-lead-ui-bois" : (width === 320 || width === 390) ? "&focus=needs-you" : "") + urlExtra,
        defaultTimeout: 10_000,
        contextOptions: {
          viewport: { width, height: height ?? (width === 1920 ? 1080 : width === 1440 ? 900 : 800) },
          isMobile: width === 320 || width === 390,
          hasTouch: width === 320 || width === 390,
          ...(colorScheme ? { colorScheme } : {}),
        },
        initScript: [
          skin !== null ? `localStorage.setItem("vs.skin", ${JSON.stringify(skin)});` : "",
          `localStorage.setItem("vs.vibePicked", "1");`,
          shell !== null ? `localStorage.setItem("vs.shell", ${JSON.stringify(shell)});` : "",
        ].filter(Boolean).join(" "),
        routeHandlers: [
          ["**/__vibesquad/health", route => route.fulfill({ json: { localAccess: readOnly ? "read-only" : "owner" } })],
          ["**/api/teams", async route => {
            if (route.request().method() !== "PATCH") return route.fulfill({ json: registry });
            const op = route.request().postDataJSON();
            patches.push(op);
            if (onPatch && await onPatch(op, route, registry)) return;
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
      if (skin === "off" && width > 390 && !lane && !oneChatTeams.includes("vibesquad")) {
        await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
        await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
      }
      return { page, patches, registry, fail: status => { failure = status; }, setOnPatch: fn => { onPatch = fn; } };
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

async function assertOneProjectFlipControl(page, scope, expectedText, label, { expectLegacy = 0, expectCrunch, expectShellToggle } = {}) {
  const flips = scope.getByTestId("project-controller-flip-btn");
  await flips.filter({ hasText: expectedText }).first().waitFor();
  assert.equal(await flips.count(), 1, `${label}: expected exactly 1 project-controller-flip-btn`);
  assert.equal((await flips.innerText()).trim(), expectedText, `${label}: expected flip label "${expectedText}"`);
  const wrapSel = expectedText === "Try One Chat" ? ".desk-controller-flip-wrap" : ".desk-controller-flip";
  assert.equal(await scope.locator(wrapSel).count(), 1, `${label}: expected exactly 1 ${wrapSel} (no stale duplicate)`);
  assert.equal(await scope.getByTestId("legacy-revert-one-chat-btn").count(), expectLegacy, `${label}: unexpected legacy revert count`);
  assert.equal(await scope.getByTestId("lane-controller-flip-btn").count(), 0, `${label}: no lane-level flip`);
  if (expectCrunch !== undefined) {
    assert.equal(await scope.getByTestId("phone-crunch-btn").count(), expectCrunch, `${label}: unexpected phone-crunch-btn count`);
  }
  if (expectShellToggle !== undefined) {
    const toggle = scope.getByTestId("phone-shell-toggle");
    assert.equal(await toggle.count(), 1, `${label}: expected exactly 1 phone-shell-toggle`);
    assert.equal((await toggle.innerText()).trim(), expectShellToggle, `${label}: expected shell toggle "${expectShellToggle}"`);
    assert.notEqual((await toggle.innerText()).trim(), expectedText, `${label}: shell toggle and controller flip must be distinct`);
  }
}

test("Shell v2 project flip enters single chat with verified recipient, unclipped Navigate menu, Earlier work/Inbox without direction, missing Overlord safety, and full revert-all", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches, registry, fail } = await open({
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
    const note = navMenu.getByTestId("shell-v2-revert-note");
    await note.waitFor();
    assert.match(await note.locator('[role="status"]').innerText(), /back to classic|lane override.*cleared/i);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    await page.keyboard.press("Escape");
    await note.waitFor({ state: "detached" });
    assert.equal(await navMenu.isVisible(), true, "Escape dismisses revert note without closing Navigate menu");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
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
    const { page, patches, registry, fail } = await open({
      width: 1920,
      clearDirection: true,
      laneOverrides: { "vibesquad/old-work": "classic" },
    });
    const overview = page.getByTestId("boring-project-view");
    await assertOneProjectFlipControl(page, overview, "Try One Chat", "desktop overview initial");
    assert.equal(await overview.locator(".boring-direction-menu").count(), 1, "desktop overview direction menu count === 1");
    const overviewFlip = overview.getByTestId("project-controller-flip-btn");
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
    await assertOneProjectFlipControl(page, page.getByTestId("boring-topbar"), "Leave One Chat (back to lanes)", "desktop topbar before rollback");
    await page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn").click();
    const confirm = page.getByTestId("shell-v2-revert-confirm");
    await confirm.waitFor();
    assert.match(await confirm.innerText(), /1 Classic lane override will also be cleared/);
    await snap(page, "classic-1920-revert-confirm.png");
    await page.getByTestId("shell-v2-revert-yes").click();
    await page.getByTestId("boring-topbar").getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
    const revertSuccessNote = page.getByTestId("boring-topbar").getByTestId("shell-v2-revert-note");
    await revertSuccessNote.waitFor();
    assert.match(await revertSuccessNote.locator('[role="status"]').innerText(), /back to classic|lane override.*cleared/i);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    await snap(page, "classic-1920-revert-success.png");
    await page.keyboard.press("Escape");
    await revertSuccessNote.waitFor({ state: "detached" });
    await assertOneProjectFlipControl(page, page.getByTestId("boring-topbar"), "Try One Chat", "desktop topbar after rollback");
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("boring-lane-strip").waitFor();
    await assertOneProjectFlipControl(page, page.getByTestId("boring-project-view"), "Try One Chat", "desktop overview after rollback");
    assert.equal(await page.getByTestId("boring-project-view").locator(".boring-direction-menu").count(), 1, "desktop overview direction menu count === 1 after rollback");
    assert.equal(patches.length, 2);
    assert.equal(patches[1].op, "revertAllControllers");
    assert.equal(registry.teams[0].controller, "classic");
    assert.equal(registry.teams[0].lanes.every(l => l.controller === undefined), true);
  });
});

test("Classic project with legacy lane-level One Chat override offers revert-all without flipping the project", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches, registry, fail } = await open({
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
    const legacyNote = page.getByTestId("boring-project-view").getByTestId("shell-v2-revert-note");
    await legacyNote.waitFor();
    assert.match(await legacyNote.locator('[role="status"]').innerText(), /1 lane back to classic; 1 lane override cleared/);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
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
    await assertPhoneEarlierTranscriptVisibleAndScrollable(page, "phone-320-classic-earlier");
    await page.getByTestId("phone-earlier-back").click();
    await page.getByTestId("phone-earlier-work-sheet").waitFor();
    assert.equal(await page.locator(".modal.phone-earlier-modal").count(), 0, "list view drops phone-earlier-modal height lock");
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

    // Rejected writes keep the Leave One Chat label, report the error, and keep focus off BODY.
    fail(503);
    await flip.click();
    await page.getByTestId("shell-v2-revert-yes").click();
    const errNote503 = page.getByTestId("shell-v2-revert-note");
    await errNote503.waitFor();
    assert.match(await errNote503.locator('[role="alert"]').innerText(), /Revert failed: Registry unavailable/);
    assert.equal(await flip.innerText(), "Leave One Chat (back to lanes)");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    await page.keyboard.press("Escape");
    await errNote503.waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("phone-drawer").isVisible(), true, "Escape dismisses failure note without closing phone drawer");
    fail(409);
    await flip.click();
    await page.getByTestId("shell-v2-revert-yes").click();
    const errNote409 = page.getByTestId("shell-v2-revert-note");
    await errNote409.waitFor();
    assert.match(await errNote409.locator('[role="alert"]').innerText(), /Project settings changed/);
    assert.equal(await flip.innerText(), "Leave One Chat (back to lanes)");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");

    // Full rollback via revertAllControllers restores Classic lanes in the drawer, preserves success feedback and focus, and clears overrides.
    fail(undefined);
    await flip.click();
    await page.getByTestId("shell-v2-revert-yes").click();
    await flip.filter({ hasText: "Try One Chat" }).waitFor();
    await page.getByTestId("phone-lanes").waitFor();
    const phoneSuccess = page.getByTestId("shell-v2-revert-note");
    await phoneSuccess.waitFor();
    assert.match(await phoneSuccess.locator('[role="status"]').innerText(), /back to classic|lane override.*cleared/i);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    await snap(page, "phone-320-revert-success.png");
    await page.keyboard.press("Escape");
    await phoneSuccess.waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("phone-drawer").isVisible(), true, "Escape dismisses success note without closing phone drawer");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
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
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-agent-id"), null, "garden has no Overlord: never keeps previous project recipient");
    {
      const u = new URL(page.url());
      assert.equal(u.searchParams.get("team"), "garden");
      assert.equal(u.searchParams.get("agent"), null);
      assert.equal(u.searchParams.get("focus"), null);
    }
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

test("phone deliberate deep links (?agent= and ?focus=needs-you) are preserved until explicit One Chat entry", { skip }, async t => {
  await desk(t, async open => {
    const { page } = await open({ width: 390, height: 844, shell: "v2", lane: true, clearDirection: true });
    await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "demo-lead-ui-bois");
    assert.equal(await page.getByTestId("phone-cockpit").getAttribute("data-agent-id"), "demo-lead-ui-bois");

    // Deliberate ?focus=needs-you stays intact until explicit flip/entry.
    const { page: p2 } = await open({ width: 390, height: 844, shell: "v2", clearDirection: true });
    await page.waitForTimeout(0);
    assert.equal(new URL(p2.url()).searchParams.get("focus"), "needs-you");
    assert.equal(await p2.getByTestId("phone-cockpit").getAttribute("data-surface"), "decide");
  });
});

test("phone Hub1924 regression at 320px and 390x844: exactly one current project control with zero stale orphans across repeated flips, rollback, switches, rerender, and reload", { skip }, async t => {
  await desk(t, async open => {
    for (const [width, height] of [[320, 800], [390, 844]]) {
      const { page, patches, registry } = await open({ width, height, clearDirection: true });
      const drawer = page.locator(".phone-drawer");
      const openDrawer = async () => {
        if ((await drawer.count()) === 0) await page.getByTestId("phone-more").click();
        await drawer.waitFor();
      };
      const closeDrawer = async () => {
        if ((await drawer.count()) > 0) {
          await page.keyboard.press("Escape");
          if ((await drawer.count()) > 0) await page.getByTestId("phone-more").click();
        }
      };
      const switchProject = async (teamId) => {
        await closeDrawer();
        await page.getByTestId("phone-squad-pill").click();
        await page.getByTestId(`phone-squad-row-${teamId}`).getByRole("option").click();
      };
      const tag = `${width}x${height}`;

      // 1. Initial load: exactly one Try One Chat control, zero stale orphans.
      await openDrawer();
      await assertOneProjectFlipControl(page, drawer, "Try One Chat", `${tag} initial`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });

      // 2. First flip -> One Chat: exactly one Leave One Chat control, stale focus/agent cleared, real Overlord targeted.
      await drawer.getByTestId("project-controller-flip-btn").click();
      await drawer.waitFor({ state: "detached" });
      await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"][data-agent-id="demo-hub-overlord"]').waitFor();
      {
        const u = new URL(page.url());
        assert.equal(u.searchParams.get("team"), "vibesquad", `${tag} after flip 1: team param`);
        assert.equal(u.searchParams.get("agent"), "demo-hub-overlord", `${tag} after flip 1: must target demo-hub-overlord, not demo-bs-vs`);
        assert.equal(u.searchParams.get("focus"), null, `${tag} after flip 1: stale focus=needs-you cleared`);
        assert.equal(u.searchParams.get("view"), null, `${tag} after flip 1: stale view cleared`);
      }
      await openDrawer();
      await assertOneProjectFlipControl(page, drawer, "Leave One Chat (back to lanes)", `${tag} after flip 1`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });
      await drawer.getByTestId("phone-earlier-work-btn").waitFor();
      await drawer.getByTestId("phone-inbox-btn").waitFor();
      if (width === 390) await snap(page, "phone-390-drawer-after-flip.png");

      // 3. Rerender cycle (close/reopen drawer + slight viewport toggle) -> still 1 control, 0 stale.
      await closeDrawer();
      await page.setViewportSize({ width, height: height - 20 });
      await page.setViewportSize({ width, height });
      await openDrawer();
      await assertOneProjectFlipControl(page, drawer, "Leave One Chat (back to lanes)", `${tag} after rerender`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });

      // 4. Project switch away to Classic Garden and back to One Chat VibeSquad.
      await switchProject("garden");
      await page.waitForFunction(() => new URL(location.href).searchParams.get("team") === "garden");
      assert.notEqual(new URL(page.url()).searchParams.get("agent"), "demo-hub-overlord", `${tag} garden must not keep vibesquad Overlord`);
      await openDrawer();
      await assertOneProjectFlipControl(page, drawer, "Try One Chat", `${tag} switched to garden`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });
      await switchProject("vibesquad");
      await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"][data-agent-id="demo-hub-overlord"]').waitFor();
      {
        const u = new URL(page.url());
        assert.equal(u.searchParams.get("team"), "vibesquad");
        assert.equal(u.searchParams.get("agent"), "demo-hub-overlord");
        assert.equal(u.searchParams.get("focus"), null);
      }
      await openDrawer();
      await assertOneProjectFlipControl(page, drawer, "Leave One Chat (back to lanes)", `${tag} switched back to vibesquad`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });

      // 5. Rollback to Classic -> exactly 1 Try One Chat, ZERO stale Leave One Chat orphans (Hub1924).
      await drawer.getByTestId("project-controller-flip-btn").click();
      await page.getByTestId("shell-v2-revert-confirm").waitFor();
      await page.getByTestId("shell-v2-revert-yes").click();
      await drawer.getByTestId("phone-lanes").waitFor();
      await assertOneProjectFlipControl(page, drawer, "Try One Chat", `${tag} after rollback 1`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });
      await drawer.getByTestId("shell-v2-revert-note").locator('[role="status"]').waitFor();
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
      if (width === 390) await snap(page, "phone-390-drawer-after-rollback.png");

      // 6. Repeated flip -> One Chat again, then reload -> still exactly 1 Leave One Chat & demo-hub-overlord.
      await drawer.getByTestId("project-controller-flip-btn").click();
      await drawer.waitFor({ state: "detached" });
      await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"][data-agent-id="demo-hub-overlord"]').waitFor();
      {
        const u = new URL(page.url());
        assert.equal(u.searchParams.get("agent"), "demo-hub-overlord");
        assert.equal(u.searchParams.get("focus"), null);
      }
      await openDrawer();
      await assertOneProjectFlipControl(page, drawer, "Leave One Chat (back to lanes)", `${tag} after flip 2`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });
      await page.reload();
      await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"][data-agent-id="demo-hub-overlord"]').waitFor();
      {
        const u = new URL(page.url());
        assert.equal(u.searchParams.get("team"), "vibesquad");
        assert.equal(u.searchParams.get("focus"), null);
        const reloadAgent = u.searchParams.get("agent");
        assert.ok(reloadAgent === null || reloadAgent === "demo-hub-overlord", `${tag} reload agent must not be stale (got ${reloadAgent})`);
      }
      await openDrawer();
      await assertOneProjectFlipControl(page, drawer, "Leave One Chat (back to lanes)", `${tag} after reload (one-chat)`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });

      // 7. Second rollback + reload -> exactly 1 Try One Chat, zero stale controls.
      await drawer.getByTestId("project-controller-flip-btn").click();
      await page.getByTestId("shell-v2-revert-yes").click();
      await drawer.getByTestId("phone-lanes").waitFor();
      await assertOneProjectFlipControl(page, drawer, "Try One Chat", `${tag} after rollback 2`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });
      await page.reload();
      await openDrawer();
      await assertOneProjectFlipControl(page, drawer, "Try One Chat", `${tag} after reload (classic)`, { expectCrunch: 1, expectShellToggle: "Try Shell v2" });

      assert.deepEqual(patches.map(p => p.op), ["setProjectController", "revertAllControllers", "setProjectController", "revertAllControllers"]);
      assert.equal(registry.teams[0].controller, "classic");
    }
  });
});

test("default final-mock desktop Floor exposes One Chat flip at top of More menu with unclipped confirm, Overlord reload persistence, Earlier work/Inbox, and full rollback", { skip }, async t => {
  await desk(t, async open => {
    const { page, patches, registry, fail } = await open({
      width: 1440,
      height: 900,
      skin: null,
      shell: null,
      colorScheme: "dark",
      clearDirection: true,
      laneOverrides: { "vibesquad/old-work": "classic" },
    });
    // Actual defaults: no vs.skin/vs.shell saved; desktop resolves to final-mock Shell v2.
    await page.locator(".shell-v2-mock-topbar").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), "final-mock");
    assert.deepEqual(await page.evaluate(() => [localStorage.getItem("vs.skin"), localStorage.getItem("vs.shell")]), [null, null]);

    // Default project Floor (?team=vibesquad) renders More menu with Try One Chat as the first action.
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    const moreMenu = page.getByTestId("shell-v2-mock-more-menu");
    await moreMenu.waitFor();
    const firstActionHasFlip = await moreMenu.evaluate(menu => {
      const first = menu.querySelector(".shell-v2-mock-more-actions")?.firstElementChild;
      return !!first?.classList.contains("shell-v2-mock-more-flip");
    });
    assert.equal(firstActionHasFlip, true, "project controller flip should be the first action in More menu");
    await assertOneProjectFlipControl(page, moreMenu, "Try One Chat", "final-mock 1440x900 initial");
    await moreMenu.getByTestId("controller-overrides-note").filter({ hasText: "1 lane override pinned Classic" }).waitFor();
    await snap(page, "default-mock-desktop-1440-more-before.png");

    // Flip to One Chat without switching skin; verify Overlord target and single conversation controls.
    await moreMenu.getByTestId("project-controller-flip-btn").click();
    await moreMenu.getByTestId("project-controller-flip-btn").filter({ hasText: "Leave One Chat (back to lanes)" }).waitFor();
    assert.deepEqual(patches[0], { op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision });
    const to = page.getByTestId("shell-v2-right-chat-to");
    await to.waitFor({ state: "attached" });
    assert.equal(await to.getAttribute("data-target-id"), "demo-hub-overlord");
    assert.match((await to.textContent()) ?? "", /Overlord/i);
    await moreMenu.getByTestId("controller-overrides-note").filter({ hasText: "1 lane override kept Classic" }).waitFor();
    await moreMenu.getByTestId("shell-v2-mock-overview").filter({ hasText: "Earlier work" }).waitFor();
    await moreMenu.getByTestId("shell-v2-mock-inbox").waitFor();
    await snap(page, "default-mock-desktop-1440-more-after.png");

    // Earlier work and Inbox are reachable with no lane strip or new-lane control.
    await moreMenu.getByTestId("shell-v2-mock-overview").click();
    await page.getByTestId("boring-earlier-work").waitFor();
    await page.getByTestId("boring-earlier-override-old-work").filter({ hasText: "Classic override" }).waitFor();
    assert.equal(await page.getByTestId("boring-lane-strip").count(), 0);
    assert.equal(await page.getByTestId("boring-overview-new-lane-btn").count(), 0);
    await page.getByTestId("boring-tab-inbox").click();
    await page.getByTestId("boring-tab-inbox").filter({ hasText: "Idea Inbox" }).waitFor();
    await page.getByTestId("boring-back-to-chat-btn").click();
    await page.getByTestId("boring-project-view").waitFor({ state: "detached" });

    // Reload keeps default final-mock skin, One Chat mode, and Overlord recipient.
    await page.reload();
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), "final-mock");
    assert.deepEqual(await page.evaluate(() => [localStorage.getItem("vs.skin"), localStorage.getItem("vs.shell")]), [null, null]);
    assert.equal(await page.getByTestId("shell-v2-right-chat-to").getAttribute("data-target-id"), "demo-hub-overlord");

    // Revert confirm fits unclipped inside More menu at both 1440x900 and 1280x720.
    for (const [vw, vh] of [[1440, 900], [1280, 720]]) {
      await page.setViewportSize({ width: vw, height: vh });
      if (!(await page.locator(".shell-v2-mock-more").evaluate(el => el.open))) {
        await page.getByTestId("shell-v2-mock-more-trigger").click();
      }
      await moreMenu.getByTestId("project-controller-flip-btn").click();
      const confirm = moreMenu.getByTestId("shell-v2-revert-confirm");
      await confirm.waitFor();
      assert.match(await confirm.innerText(), /1 Classic lane override will also be cleared/);
      const fit = await page.evaluate(() => {
        const menu = document.querySelector('[data-testid="shell-v2-mock-more-menu"]');
        const box = document.querySelector('[data-testid="shell-v2-revert-confirm"]');
        const mr = menu?.getBoundingClientRect();
        const br = box?.getBoundingClientRect();
        return {
          menuBottom: mr?.bottom ?? 0,
          confirmBottom: br?.bottom ?? 0,
          viewportH: window.innerHeight,
        };
      });
      assert.ok(fit.confirmBottom <= fit.menuBottom + 1, `${vw}x${vh}: confirm clipped inside menu (${fit.confirmBottom} > ${fit.menuBottom})`);
      assert.ok(fit.confirmBottom <= fit.viewportH, `${vw}x${vh}: confirm clipped by viewport (${fit.confirmBottom} > ${fit.viewportH})`);
      if (vw === 1440) await snap(page, "default-mock-desktop-1440-revert-confirm.png");
      if (vw === 1280) await snap(page, "default-mock-desktop-1280-revert-confirm.png");
      await confirm.getByTestId("shell-v2-revert-no").click();
      await confirm.waitFor({ state: "detached" });
    }

    // Failure on desktop keeps Leave One Chat, shows alert, and restores focus off BODY.
    fail(503);
    await moreMenu.getByTestId("project-controller-flip-btn").click();
    await moreMenu.getByTestId("shell-v2-revert-yes").click();
    const mockErr = moreMenu.getByTestId("shell-v2-revert-note");
    await mockErr.waitFor();
    assert.match(await mockErr.locator('[role="alert"]').innerText(), /Revert failed: Registry unavailable/);
    assert.equal(await moreMenu.getByTestId("project-controller-flip-btn").innerText(), "Leave One Chat (back to lanes)");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    await snap(page, "default-mock-desktop-1280-revert-error.png");
    await page.keyboard.press("Escape");
    await mockErr.waitFor({ state: "detached" });
    assert.equal(await moreMenu.isVisible(), true, "Escape dismisses failure note without closing More menu");

    // Confirm rollback restores Classic, clears the lane override, preserves success note and focus.
    fail(undefined);
    const revision = registry.revision;
    await moreMenu.getByTestId("project-controller-flip-btn").click();
    await moreMenu.getByTestId("shell-v2-revert-yes").click();
    await moreMenu.getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
    const mockSuccess = moreMenu.getByTestId("shell-v2-revert-note");
    await mockSuccess.waitFor();
    assert.match(await mockSuccess.locator('[role="status"]').innerText(), /back to classic|lane override.*cleared/i);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    await snap(page, "default-mock-desktop-1280-revert-success.png");
    await page.keyboard.press("Escape");
    await mockSuccess.waitFor({ state: "detached" });
    assert.equal(await moreMenu.isVisible(), true, "Escape dismisses success note without closing More menu");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    assert.deepEqual(patches[2], { op: "revertAllControllers", teamId: "vibesquad", revision });
    assert.equal(registry.teams[0].controller, "classic");
    assert.equal(registry.teams[0].lanes.every(l => l.controller === undefined), true);
  });
});

test("default final-mock phone at 390x844 and 320x800 keeps One Chat entry, Overlord reload persistence, history, and rollback without switching skin", { skip }, async t => {
  await desk(t, async open => {
    for (const [width, height] of [[390, 844], [320, 800]]) {
      const { page, patches, registry } = await open({
        width,
        height,
        skin: null,
        shell: null,
        colorScheme: "dark",
        clearDirection: true,
        laneOverrides: { "vibesquad/old-work": "classic" },
      });
      await page.getByTestId("phone-cockpit").waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), "final-mock");
      assert.deepEqual(await page.evaluate(() => [localStorage.getItem("vs.skin"), localStorage.getItem("vs.shell")]), [null, null]);

      await page.getByTestId("phone-more").click();
      const drawer = page.getByTestId("phone-drawer");
      await drawer.waitFor();
      await assertOneProjectFlipControl(page, drawer, "Try One Chat", `default-mock phone ${width}x${height} initial`);
      const flipBox = await drawer.getByTestId("project-controller-flip-btn").boundingBox();
      assert.ok(flipBox && flipBox.x >= 0 && flipBox.x + flipBox.width <= width, `phone ${width}x${height}: flip fits horizontally`);
      if (width === 390) await snap(page, "default-mock-phone-390-drawer-before.png");

      await drawer.getByTestId("project-controller-flip-btn").click();
      await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"][data-agent-id="demo-hub-overlord"]').waitFor();
      assert.deepEqual(patches[0], { op: "setProjectController", teamId: "vibesquad", controller: "one-chat", revision: startingRevision });

      // Reload persists default skin and Overlord recipient.
      await page.reload();
      await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"][data-agent-id="demo-hub-overlord"]').waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), "final-mock");

      await page.getByTestId("phone-more").click();
      await assertOneProjectFlipControl(page, drawer, "Leave One Chat (back to lanes)", `default-mock phone ${width}x${height} after reload`);
      await drawer.getByTestId("controller-overrides-note").filter({ hasText: "1 lane override kept Classic" }).waitFor();
      assert.equal(await drawer.getByTestId("phone-lanes").count(), 0);
      if (width === 390) await snap(page, "default-mock-phone-390-drawer-after-reload.png");
      await drawer.getByTestId("phone-earlier-work-btn").click();
      await page.getByTestId("phone-earlier-work-sheet").waitFor();
      assert.match(await page.getByTestId("phone-earlier-lane-old-work").innerText(), /Classic override/);
      await page.getByRole("button", { name: "✕", exact: true }).click();

      await page.getByTestId("phone-more").click();
      const revision = registry.revision;
      await drawer.getByTestId("project-controller-flip-btn").click();
      await page.getByTestId("shell-v2-revert-confirm").waitFor();
      await page.getByTestId("shell-v2-revert-yes").click();
      await drawer.getByTestId("phone-lanes").waitFor();
      await assertOneProjectFlipControl(page, drawer, "Try One Chat", `default-mock phone ${width}x${height} after rollback`);
      assert.deepEqual(patches[1], { op: "revertAllControllers", teamId: "vibesquad", revision });
      assert.equal(registry.teams[0].controller, "classic");
      assert.equal(registry.teams[0].lanes.every(l => l.controller === undefined), true);
    }
  });
});

test("revert 409 or failed write with concurrent refresh to Classic preserves alert feedback and focus, and mouse dismiss works on desktop and phone", { skip }, async t => {
  await desk(t, async open => {
    // 1. Desktop (final-mock): 409 while another device already reverted the project to Classic.
    {
      const { page, setOnPatch } = await open({
        width: 1440,
        height: 900,
        skin: null,
        shell: null,
        colorScheme: "dark",
        oneChatTeams: ["vibesquad"],
        clearDirection: true,
        laneOverrides: { "vibesquad/old-work": "classic" },
      });
      await page.getByTestId("shell-v2-cockpit-grid").waitFor();
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      const moreMenu = page.getByTestId("shell-v2-mock-more-menu");
      await moreMenu.waitFor();
      setOnPatch(async (op, route, reg) => {
        if (op.op !== "revertAllControllers") return false;
        reg.teams[0].controller = "classic";
        for (const l of reg.teams[0].lanes ?? []) delete l.controller;
        reg.revision = "b".repeat(40);
        await route.fulfill({ status: 409, json: reg });
        return true;
      });
      await moreMenu.getByTestId("project-controller-flip-btn").click();
      await moreMenu.getByTestId("shell-v2-revert-yes").click();
      await moreMenu.getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
      const note = moreMenu.getByTestId("shell-v2-revert-note");
      await note.waitFor();
      assert.match(await note.getAttribute("class") ?? "", /shell-v2-revert-error/);
      const alertText = await note.locator('[role="alert"]').innerText();
      assert.match(alertText, /Revert failed: Project settings changed/i);
      assert.match(alertText, /current view now shows Classic/i);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
      await note.getByTestId("shell-v2-revert-dismiss").click();
      await note.waitFor({ state: "detached" });
      assert.equal(await moreMenu.isVisible(), true, "mouse dismiss keeps desktop More menu open");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    }

    // 2. Desktop (final-mock): success note stays readable until mouse-dismissed and recovers focus (idea-4707).
    {
      const { page } = await open({
        width: 1440,
        height: 900,
        skin: null,
        shell: null,
        colorScheme: "dark",
        oneChatTeams: ["vibesquad"],
        clearDirection: true,
        laneOverrides: { "vibesquad/old-work": "classic" },
      });
      await page.getByTestId("shell-v2-cockpit-grid").waitFor();
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      const moreMenu = page.getByTestId("shell-v2-mock-more-menu");
      await moreMenu.waitFor();
      await moreMenu.getByTestId("project-controller-flip-btn").click();
      await moreMenu.getByTestId("shell-v2-revert-yes").click();
      await moreMenu.getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
      const note = moreMenu.getByTestId("shell-v2-revert-note");
      await note.waitFor();
      assert.match(await note.locator('[role="status"]').innerText(), /back to classic|lane override.*cleared/i);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
      // Still visible before explicit dismiss.
      assert.equal(await note.isVisible(), true);
      await note.getByTestId("shell-v2-revert-dismiss").click();
      await note.waitFor({ state: "detached" });
      assert.equal(await moreMenu.isVisible(), true, "mouse dismiss keeps desktop More menu open");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    }

    // 3. Phone (320x800): 503 failure while another device already reverted the project to Classic.
    {
      const { page, setOnPatch } = await open({
        width: 320,
        height: 800,
        skin: null,
        shell: null,
        colorScheme: "dark",
        oneChatTeams: ["vibesquad"],
        clearDirection: true,
        laneOverrides: { "vibesquad/old-work": "classic" },
      });
      await page.getByTestId("phone-more").click();
      const drawer = page.getByTestId("phone-drawer");
      await drawer.waitFor();
      setOnPatch(async (op, route, reg) => {
        if (op.op !== "revertAllControllers") return false;
        reg.teams[0].controller = "classic";
        for (const l of reg.teams[0].lanes ?? []) delete l.controller;
        reg.revision = "c".repeat(40);
        await route.fulfill({ status: 503, json: { error: "Registry unavailable" } });
        return true;
      });
      await drawer.getByTestId("project-controller-flip-btn").click();
      await drawer.getByTestId("shell-v2-revert-yes").click();
      await drawer.getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
      await drawer.getByTestId("phone-lanes").waitFor();
      const note = drawer.getByTestId("shell-v2-revert-note");
      await note.waitFor();
      assert.match(await note.getAttribute("class") ?? "", /shell-v2-revert-error/);
      const alertText = await note.locator('[role="alert"]').innerText();
      assert.match(alertText, /Revert failed: Registry unavailable/i);
      assert.match(alertText, /current view now shows Classic/i);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
      await note.getByTestId("shell-v2-revert-dismiss").click();
      await note.waitFor({ state: "detached" });
      assert.equal(await drawer.isVisible(), true, "mouse dismiss keeps phone drawer open");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    }

    // 4. Phone (320x800): success note stays readable until mouse-dismissed and recovers focus (idea-4707).
    {
      const { page } = await open({
        width: 320,
        height: 800,
        skin: null,
        shell: null,
        colorScheme: "dark",
        oneChatTeams: ["vibesquad"],
        clearDirection: true,
        laneOverrides: { "vibesquad/old-work": "classic" },
      });
      await page.getByTestId("phone-more").click();
      const drawer = page.getByTestId("phone-drawer");
      await drawer.waitFor();
      await drawer.getByTestId("project-controller-flip-btn").click();
      await drawer.getByTestId("shell-v2-revert-yes").click();
      await drawer.getByTestId("project-controller-flip-btn").filter({ hasText: "Try One Chat" }).waitFor();
      await drawer.getByTestId("phone-lanes").waitFor();
      const note = drawer.getByTestId("shell-v2-revert-note");
      await note.waitFor();
      assert.match(await note.locator('[role="status"]').innerText(), /back to classic|lane override.*cleared/i);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
      assert.equal(await note.isVisible(), true);
      await note.getByTestId("shell-v2-revert-dismiss").click();
      await note.waitFor({ state: "detached" });
      assert.equal(await drawer.isVisible(), true, "mouse dismiss keeps phone drawer open");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "project-controller-flip-btn");
    }
  });
});

async function assertPhoneEarlierTranscriptVisibleAndScrollable(page, label) {
  const wrap = page.getByTestId("phone-earlier-transcript");
  await wrap.waitFor();
  const timeline = wrap.locator(".timeline");
  await timeline.waitFor();
  await page.waitForFunction(() => {
    const tl = document.querySelector('[data-testid="phone-earlier-transcript"] .timeline');
    return Boolean(tl && (tl.innerText || "").trim().length > 40);
  });
  const m = await page.evaluate(() => {
    const modal = document.querySelector(".modal");
    const modalBody = document.querySelector(".modal .modal-body");
    const wrapEl = document.querySelector('[data-testid="phone-earlier-transcript"]');
    const drawer = wrapEl?.querySelector(".drawer");
    const drawerShell = wrapEl?.querySelector(".drawer-shell");
    const tlCol = wrapEl?.querySelector(".timeline-col");
    const tl = wrapEl?.querySelector(".timeline");
    const box = el => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, scrollH: el.scrollHeight, clientH: el.clientHeight, scrollW: el.scrollWidth, clientW: el.clientWidth };
    };
    const tlRect = tl?.getBoundingClientRect();
    const visibleText = tlRect
      ? Array.from(tl.querySelectorAll("*")).some(node => {
          if (node.children.length > 0) return false;
          const text = (node.textContent || "").trim();
          if (text.length < 12) return false;
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.bottom > tlRect.top + 4 && r.top < tlRect.bottom - 4;
        })
      : false;
    return {
      hasModalClass: Boolean(modal?.classList.contains("phone-earlier-modal")),
      vw: window.innerWidth,
      vh: window.innerHeight,
      modal: box(modal),
      modalBody: box(modalBody),
      wrap: box(wrapEl),
      drawer: box(drawer),
      drawerShell: box(drawerShell),
      tlCol: box(tlCol),
      tl: box(tl),
      tlText: (tl?.innerText || "").trim().slice(0, 200),
      visibleText,
    };
  });
  assert.equal(m.hasModalClass, true, `${label}: transcript modal carries phone-earlier-modal`);
  assert.ok(m.modal && m.modal.y >= 0 && m.modal.y + m.modal.h <= m.vh + 1, `${label}: modal fits viewport height (${JSON.stringify(m.modal)} vh=${m.vh})`);
  assert.ok(m.modal.x >= 0 && m.modal.x + m.modal.w <= m.vw + 1, `${label}: modal fits viewport width (${JSON.stringify(m.modal)} vw=${m.vw})`);
  assert.ok(m.drawer && m.drawer.h >= 250, `${label}: drawer is not collapsed (h=${m.drawer?.h})`);
  assert.ok(m.drawerShell && m.drawerShell.h >= 180, `${label}: drawer-shell is not collapsed (h=${m.drawerShell?.h})`);
  assert.ok(m.tlCol && m.tlCol.h >= 180, `${label}: timeline-col is not collapsed (h=${m.tlCol?.h})`);
  assert.ok(m.tl && m.tl.h >= 160, `${label}: timeline has readable height (h=${m.tl?.h})`);
  assert.equal(m.visibleText, true, `${label}: real earlier transcript text is visibly rendered inside timeline bounds (sample=${JSON.stringify(m.tlText)})`);
  assert.match(m.tlText, /\S{4,}/, `${label}: timeline contains real message text`);
  assert.ok(m.modal.scrollW <= m.modal.clientW + 2, `${label}: no horizontal overflow in modal (${m.modal.scrollW} > ${m.modal.clientW})`);
  assert.ok(m.wrap.scrollW <= m.wrap.clientW + 2, `${label}: no horizontal overflow in transcript wrapper (${m.wrap.scrollW} > ${m.wrap.clientW})`);
  assert.ok(m.tl.scrollH > m.tl.clientH + 10, `${label}: timeline is vertically scrollable (${m.tl.scrollH} <= ${m.tl.clientH})`);
  const scrollCheck = await timeline.evaluate(el => {
    const start = el.scrollTop;
    const target = Math.max(0, Math.min(200, el.scrollHeight - el.clientHeight));
    el.scrollTop = start > 0 ? 0 : target;
    const moved = el.scrollTop;
    el.scrollTop = start;
    return { start, moved, max: el.scrollHeight - el.clientHeight };
  });
  assert.notEqual(scrollCheck.moved, scrollCheck.start, `${label}: timeline scrollTop actually changes (${JSON.stringify(scrollCheck)})`);
}

test("phone Earlier work transcript renders visible, scrollable text at 320/390 without stale project data (idea-4718 / rn-cd58da71d470)", { skip }, async t => {
  await desk(t, async open => {
    for (const vp of [
      { width: 320, height: 800, colorScheme: "dark", label: "phone-earlier-320-dark" },
      { width: 390, height: 844, colorScheme: "light", label: "phone-earlier-390-light" },
    ]) {
      const { page } = await open({
        width: vp.width,
        height: vp.height,
        skin: null,
        shell: null,
        colorScheme: vp.colorScheme,
        oneChatTeams: ["vibesquad", "garden"],
        clearDirection: true,
        laneOverrides: { "vibesquad/old-work": "classic" },
      });
      await page.getByTestId("phone-more").click();
      await page.getByTestId("phone-earlier-work-btn").click();
      await page.getByTestId("phone-earlier-work-sheet").waitFor();
      await page.getByTestId("phone-earlier-lane-ui-bois").click();
      await assertPhoneEarlierTranscriptVisibleAndScrollable(page, vp.label);
      await snap(page, `${vp.label}.png`);

      await page.getByTestId("phone-earlier-back").click();
      await page.getByTestId("phone-earlier-work-sheet").waitFor();
      assert.equal(await page.locator(".modal.phone-earlier-modal").count(), 0, `${vp.label}: back to list removes phone-earlier-modal`);
      await page.getByRole("button", { name: "✕", exact: true }).click();
      await page.getByTestId("phone-earlier-work-sheet").waitFor({ state: "detached" });

      // Switching projects clears Earlier work and shows no stale VibeSquad rows or transcript.
      await page.getByTestId("phone-squad-pill").click();
      await page.getByTestId("phone-squad-row-garden").getByRole("option").click();
      await page.locator('[data-testid="phone-cockpit"][data-surface="overlord"]').waitFor();
      await page.getByTestId("phone-more").click();
      await page.getByTestId("phone-earlier-work-btn").click();
      const gardenSheet = page.getByTestId("phone-earlier-work-sheet");
      await gardenSheet.waitFor();
      assert.match(await gardenSheet.innerText(), /No earlier work recorded for this project yet/i);
      assert.equal(await gardenSheet.getByTestId("phone-earlier-lane-ui-bois").count(), 0, `${vp.label}: no stale vibesquad lane in garden`);
      assert.equal(await page.getByTestId("phone-earlier-transcript").count(), 0, `${vp.label}: no stale transcript in garden`);
      await page.getByRole("button", { name: "✕", exact: true }).click();
    }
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
