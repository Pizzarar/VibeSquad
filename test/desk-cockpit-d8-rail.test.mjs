import "./setup/hermetic.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

function contrastRatio(a, b) {
  const luminance = color => {
    const [r, g, blue] = color.match(/[\d.]+/g).map(Number).map(value => {
      const channel = value / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
  };
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

test("Normal-mode project creation uses the owner edit guard on both surfaces", () => {
  const source = name => readFileSync(new URL(`../src/${name}.tsx`, import.meta.url), "utf8");
  assert.match(source("App"), /ownerCanEdit=\{deviceRole === "owner" && !localReadOnly\}/);
  const normal = source("BoringAde");
  assert.equal(normal.match(/onNewProject=\{ownerCanEdit \? onNewSquad : undefined\}/g)?.length, 2);
});

test("project creation opens from the cockpit rail and Home for owners", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const openCockpit = localAccess => openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess } })]],
    });
    const { page } = await openCockpit("owner");
    const rail = page.getByRole("navigation", { name: "Projects", exact: true });
    await rail.waitFor();
    // B1: New project lives in the ghost "+" menu; closed, it is not an accessible button.
    assert.equal(await rail.getByRole("button", { name: "New project", exact: true }).count(), 0);
    const plus = rail.locator(".shell-v2-rail-plus summary");
    await plus.click();
    const create = rail.getByRole("button", { name: "New project", exact: true });
    assert.equal(await create.count(), 1);
    assert.equal(await create.getAttribute("data-testid"), "shell-v2-new-project-btn");
    assert.equal(await create.getAttribute("title"), "New project");
    assert.equal(await create.getAttribute("aria-haspopup"), "dialog");
    assert.equal(await create.textContent(), "New project");
    await create.focus();
    await page.keyboard.press("Enter");
    assert.equal(await rail.locator("details.shell-v2-rail-plus").evaluate(el => el.open), false, "choosing New project closes the menu");
    const modal = page.getByTestId("new-squad-name");
    await modal.waitFor();
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    await plus.click();
    await create.click();
    await modal.waitFor();
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    await page.goto(baseUrl + "/?demo=1&view=home");
    await page.getByTestId("boring-home-view").getByRole("button", { name: "New project", exact: true }).click();
    await modal.waitFor();

    const { page: reader } = await openCockpit("read-only");
    await reader.getByTestId("shell-v2-build-timeline").waitFor();
    await reader.getByRole("navigation", { name: "Projects", exact: true }).waitFor();
    assert.equal(await reader.getByTestId("shell-v2-new-project-btn").count(), 0);
  });
});

test("D-8 rail follows project selection, Decide counts, sleep state and the phone breakpoint", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const registry = {
      ...TEAMS_REGISTRY,
      folders: [{ name: "Backlog", asleep: true }],
      teams: [
        ...TEAMS_REGISTRY.teams.map(team => ({ ...team, color: "#8f7bff" })),
        { id: "escape", name: "Escape From The Workshop", color: "#645fce", lanes: [], paths: [] },
        ...Array.from({ length: 12 }, (_, n) => ({
          id: `overflow-${n}`, name: `Project ${n + 1}`, color: "", lanes: [], paths: [],
        })),
        { id: "slimedrift", name: "SlimeDrift (Godot)", color: "#7be06a", lanes: [], paths: [] },
        { id: "studiosite", name: "Studio site", color: "#6cc4ff", folder: "Backlog", lanes: [], paths: [] },
      ],
    };
    const items = ["slimedrift", "slimedrift"].map((squad, n) => ({
      id: `ny-rail-${n}`, squad, lane: squad, source: "log",
      ask: `Decide item ${n}`, kind: "answer", ts: new Date().toISOString(),
    }));
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
      ],
    });
    const grid = page.getByTestId("shell-v2-cockpit-grid");
    const rail = grid.locator(".shell-v2-rail-slot").getByRole("navigation", { name: "Projects", exact: true });
    const slime = rail.getByRole("button", { name: /^SlimeDrift \(Godot\), 2 need you/ });
    const site = rail.getByRole("button", { name: /^Studio site, 0 need you, asleep$/ });
    await slime.waitFor();
    await site.waitFor();
    assert.equal(await slime.locator(".shell-v2-rail-badge").textContent(), "2");
    assert.equal(await site.locator(".shell-v2-rail-badge").count(), 0);
    assert.equal(await site.locator(".shell-v2-rail-icon").evaluate(el => getComputedStyle(el).filter), "saturate(0.25)");

    const fallback = rail.getByRole("button", { name: /^Escape From The Workshop/ }).locator(".shell-v2-rail-icon").getByText("EF", { exact: true });
    assert.ok(await fallback.isVisible(), "an unmarked project must paint its fallback initial");
    assert.equal(await fallback.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(100, 95, 206)");
    const missingColor = rail.getByRole("button", { name: /^Project 1,/ }).getByText("P1", { exact: true });
    assert.equal(await missingColor.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(185, 162, 255)");

    // One Decide: cockpit rail has a Decide link and cockpit header has a Decide button, both carrying the awake portfolio total.
    const railDecide = rail.getByTestId("shell-v2-rail-decide");
    const headerDecide = page.getByTestId("shell-v2-decide-open");
    assert.equal(await railDecide.count(), 1, "Decide link in the cockpit rail");
    assert.equal(await headerDecide.count(), 1, "cockpit header has Decide button");
    assert.equal(await rail.getByRole("group", { name: "Cockpit utilities" }).count(), 0);
    // One Decide: stopped/errored agents are never counted, so vibesquad has 0 badge and only slimedrift's 2 asks count.
    const mainBadge = rail.locator('[data-rail-project="vibesquad"] .shell-v2-rail-badge');
    assert.equal(await mainBadge.count(), 0, "vibesquad has no open asks so no rail badge");
    const projectBadges = rail.locator(".shell-v2-rail-project .shell-v2-rail-badge");
    const badgeTotal = (await projectBadges.allInnerTexts()).reduce((sum, text) => sum + Number(text), 0);
    assert.equal(badgeTotal, 2, "per-project rail badges sum to the whole awake Needs-you count");
    assert.equal((await railDecide.locator(".shell-v2-rail-badge").innerText()).trim(), String(badgeTotal), "rail Decide badge matches project badges");
    assert.equal((await headerDecide.locator(".shell-v2-decide-count").innerText()).trim(), String(badgeTotal), "header Decide button matches project badges");
    // Compact round badges carry two-letter initials; the project name stays in the accessible name.
    const vsBadge = rail.locator('[data-rail-project="vibesquad"] [data-testid="rail-initials"]');
    assert.equal((await vsBadge.textContent())?.trim(), "VS");
    assert.equal(await vsBadge.evaluate(el => getComputedStyle(el.closest("button")).borderRadius), "50%");
    assert.equal(await rail.locator(".shell-v2-rail-logo").count(), 0, "no VibeSquad logo tile in the cockpit rail");
    assert.equal(await page.getByRole("button", { name: "Settings", exact: true }).count(), 1, "exactly one Settings in the cockpit DOM");
    const gear = rail.getByRole("button", { name: "Settings", exact: true });
    assert.equal(await gear.count(), 1, "exactly one Settings control in the rail");
    assert.equal(await gear.getAttribute("title"), "Settings");
    assert.equal(await gear.evaluate(el => {
      const rail = el.closest("nav");
      const controls = [...rail.querySelectorAll("button, summary, a[href], [tabindex]")].filter(c => c.offsetParent !== null || c === el);
      return controls.at(-1) === el;
    }), true, "the gear is the last control in the rail");
    assert.equal(await gear.evaluate(el => {
      const rail = el.closest("nav").getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return rail.bottom - box.bottom <= 16;
    }), true, "the gear is pinned at the bottom of the rail");
    const plus = rail.locator(".shell-v2-rail-plus summary");
    assert.equal(await rail.locator(".shell-v2-rail-plus").count(), 1, "exactly one + menu");
    assert.equal(await rail.getByRole("button", { name: "New folder", exact: true }).count(), 0, "menu closed: items hidden");
    await plus.press("Enter");
    const menuItems = await rail.getByRole("group", { name: "Project actions" }).getByRole("button").allTextContents();
    assert.deepEqual([menuItems[0], menuItems[1], menuItems.at(-1)], ["New project", "New folder", "Light"]);
    assert.ok(menuItems.slice(2, -1).every(text => /^Sleep .+…$/.test(text)), "only Sleep entries sit between New folder and the theme toggle");
    assert.ok(await rail.getByRole("button", { name: "New project", exact: true }).isVisible());
    assert.ok(await rail.getByRole("button", { name: "New folder", exact: true }).isVisible());
    const hint = rail.getByText("Phone: open a playable build in Try and choose Phone under Preview size.");
    assert.ok(await hint.isVisible());
    await rail.evaluate(el => {
      document.addEventListener("keydown", event => {
        if (event.key === "Escape") el.dataset.escapeBubbled = "true";
      }, { once: true });
    });
    await plus.press("Escape");
    assert.equal(await hint.isVisible(), false);
    assert.equal(await rail.getAttribute("data-escape-bubbled"), null);
    await plus.press("Enter");
    await hint.dispatchEvent("pointerdown");
    assert.ok(await hint.isVisible(), "pressing inside the menu keeps it open");
    await page.locator("body").dispatchEvent("pointerdown");
    assert.equal(await hint.isVisible(), false);

    const shots = process.env.VS_TEST_RAIL_SHOTS;
    if (shots) {
      const dismissLan = page.getByTestId("dismiss-lan-banner-btn");
      if (await dismissLan.isVisible()) await dismissLan.click();
      await page.screenshot({ path: join(shots, "cockpit-1920.png"), animations: "disabled" });
      await page.setViewportSize({ width: 2560, height: 1369 });
      await page.screenshot({ path: join(shots, "cockpit-2560.png"), animations: "disabled" });
      await page.setViewportSize({ width: 1920, height: 1080 });
    }

    assert.deepEqual(await slime.locator(".shell-v2-rail-icon, .shell-v2-rail-dot, .shell-v2-rail-badge")
      .evaluateAll(nodes => nodes.map(node => {
        const { width, height, borderRadius } = getComputedStyle(node);
        return [width, height, borderRadius];
      })), [["44px", "44px", "50%"], ["10px", "10px", "50%"], ["17px", "17px", "9px"]]);
    assert.equal(await slime.evaluate(el => getComputedStyle(el).borderRadius), "50%");
    assert.equal(await slime.locator(".shell-v2-rail-name").textContent(), "SlimeDrift");
    assert.match(await slime.getAttribute("title"), /^SlimeDrift \(Godot\): .+, 2 need you$/);
    assert.equal(await site.getAttribute("title"), "Studio site: Asleep");
    const longName = rail.getByRole("button", { name: /^Escape From The Workshop/ });
    assert.match(await longName.getAttribute("title"), /^Escape From The Workshop:/);
    assert.equal(await longName.locator(".shell-v2-rail-name").evaluate(el => getComputedStyle(el).webkitLineClamp), "2");
    assert.equal(await longName.locator(".shell-v2-rail-name").evaluate(el => getComputedStyle(el).display), "none", "cockpit badges carry no text label; the name is in title/aria-label");
    assert.deepEqual(await rail.locator(".shell-v2-rail-name").evaluateAll(labels =>
      labels.filter(label => getComputedStyle(label).display !== "none").filter(label => {
        const box = label.getBoundingClientRect();
        const button = label.closest("button").getBoundingClientRect();
        return box.left < button.left || box.right > button.right || getComputedStyle(label).overflow !== "hidden";
      }).map(label => label.textContent)), []);
    await slime.hover();
    assert.equal(await slime.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(30, 34, 57)");
    await plus.press("Enter");
    const light = rail.getByRole("button", { name: "Light", exact: true });
    const dark = rail.getByRole("button", { name: "Dark", exact: true });
    await light.click();
    await dark.waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
    await dark.click();
    await light.waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");

    const list = rail.locator(".shell-v2-rail-projects");
    const fading = rail.locator(".shell-v2-rail-scroll[data-more-below]");
    await list.evaluate(el => { el.style.maxHeight = "100px"; });
    await rail.locator("button[aria-current=true]").focus();
    await fading.waitFor();
    const controlsBeforeScroll = await plus.boundingBox();
    await page.keyboard.press("End");
    assert.equal(await site.evaluate(el => el === document.activeElement), true);
    assert.ok(await list.evaluate(el => el.scrollTop > 0));
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await fading.waitFor({ state: "detached" });
    assert.deepEqual(await plus.boundingBox(), controlsBeforeScroll);
    await plus.press("Enter");
    for (const control of [plus, gear, light]) {
      const { width, height } = await control.boundingBox();
      assert.ok(width >= 24 && height >= 24);
      assert.ok(await control.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
      }));
    }
    assert.ok(await light.isVisible());
    await list.evaluate(el => { el.style.removeProperty("max-height"); });

    // Use the real project route and keep the roving focus independent from selection.
    await slime.click();
    await page.waitForFunction(() => document.querySelector(".shell-v2-project-rail button[aria-current=true]")?.getAttribute("aria-label")?.startsWith("SlimeDrift"));
    assert.equal(await slime.evaluate(el => el === document.activeElement), true);
    await slime.press("ArrowDown");
    assert.equal(await site.evaluate(el => el === document.activeElement), true);
    assert.equal(await site.getAttribute("tabindex"), "0");
    assert.equal(await slime.getAttribute("tabindex"), "-1");
    assert.equal(await slime.getAttribute("aria-current"), "true");
    await site.press("ArrowUp");
    assert.equal(await slime.evaluate(el => el === document.activeElement), true);
    await site.click();
    await page.waitForFunction(() => document.querySelector(".shell-v2-project-rail button[aria-current=true]")?.getAttribute("aria-label")?.startsWith("Studio site"));
    assert.equal(await slime.getAttribute("aria-current"), null);
    assert.equal(await page.getByTestId("shell-v2-project").textContent(), "Studio site");
    await page.getByTestId("boring-asleep-bar").waitFor();

    await plus.evaluate(el => { el.parentElement.open = false; });
    const safeArea = await page.context().newCDPSession(page);
    await safeArea.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 17, right: 23, bottom: 31 } });
    for (const [width, height] of [[3840, 2160], [2560, 1369], [1920, 1080], [1280, 800]]) {
      await page.setViewportSize({ width, height });
      const railBounds = await rail.boundingBox();
      const timeline = await grid.getByTestId("shell-v2-build-timeline").boundingBox();
      assert.ok(railBounds.x + railBounds.width <= timeline.x);
      const bounds = await plus.boundingBox();
      const next = await gear.boundingBox();
      const list = await rail.locator(".shell-v2-rail-scroll").boundingBox();
      assert.ok(bounds.x >= railBounds.x && bounds.x + bounds.width <= railBounds.x + railBounds.width, `${width}px rail fit`);
      assert.ok(list.y + list.height <= bounds.y && bounds.y + bounds.height <= next.y, `${width}px rail controls do not overlap`);
      await plus.click({ trial: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.match(await rail.evaluate(el => getComputedStyle(el).paddingBottom), /^8px$/);
    }
    await safeArea.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
    await safeArea.detach();
    await page.setViewportSize({ width: 700, height: 844 });
    assert.equal(await rail.isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await page.locator(".shell-v2-project-rail").count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await page.setViewportSize({ width: 1920, height: 1080 });
    const jump = rail.getByRole("button", { name: "Open in Decide (SlimeDrift (Godot))" });
    await jump.waitFor();
    await jump.click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await page.waitForFunction(() => document.activeElement?.id === "boring-decision-card-ny-rail-0");
    await page.goBack();
    await rail.locator('[data-rail-project="slimedrift"]').waitFor();

    items.length = 0;
    await page.reload();
    await rail.locator('[data-rail-project="slimedrift"]').waitFor();
    assert.equal(await rail.locator('[data-rail-project="slimedrift"] .shell-v2-rail-badge').count(), 0, "decisions cleared: project badge gone");
    assert.equal(await rail.locator('[data-rail-project="vibesquad"] .shell-v2-rail-badge').count(), 0,
      "One Decide: stopped/errored agents never show a badge");
  });
});

test("rail marks, badges, sleep treatment and new project action stay legible in both themes", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const registry = {
      ...TEAMS_REGISTRY,
      folders: [{ name: "Sleep", asleep: true }],
      teams: [
        ...TEAMS_REGISTRY.teams,
        { id: "slimedrift", name: "SlimeDrift (Godot)", color: "#7be06a", lanes: [], paths: [] },
        { id: "escape", name: "Escape From The Workshop", color: "#645fce", lanes: [], paths: [] },
        { id: "studiosite", name: "Studio site", color: "#6cc4ff", folder: "Sleep", lanes: [], paths: [] },
      ],
    };
    const items = [
      ["vibesquad", 1],
      ["slimedrift", 2],
      ["studiosite", 1],
    ].flatMap(([squad, count]) => Array.from({ length: count }, (_, n) => ({
      id: `ny-polish-${squad}-${n}`, squad, lane: squad, source: "log",
      ask: `Polish item ${squad} ${n}`, kind: "answer", ts: new Date().toISOString(),
    })));
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 2560, height: 1369 }, colorScheme: "dark" },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items } })],
      ],
    });
    const rail = page.getByRole("navigation", { name: "Projects", exact: true });
    const active = rail.locator('[data-rail-project="vibesquad"][aria-current="true"]');
    await active.waitFor();
    const sleep = rail.getByRole("button", { name: /^Sleep folder/ });
    await sleep.click();
    // One Decide: asleep project asks are uncounted on the project pill (shown in Decide's asleep fold instead).
    const site = rail.getByRole("button", { name: /^Studio site, 0 need you, asleep$/ });
    await site.waitFor();
    const initial = rail.locator('[data-rail-project="escape"] .shell-v2-rail-initial');
    assert.equal(await initial.textContent(), "EF");
    assert.match(await initial.evaluate(el => getComputedStyle(el).boxShadow), /inset/);
    assert.match(await active.evaluate(el => getComputedStyle(el).boxShadow), /rgb\(95, 255, 208\) 0px 0px 0px 2px/);
    assert.notEqual(await active.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(42, 47, 78)");
    const activeIcon = active.locator(".shell-v2-rail-icon");
    assert.equal(await activeIcon.evaluate(el => getComputedStyle(el).borderTopColor), "rgb(176, 124, 245)");
    assert.equal(await rail.locator('[data-rail-project="slimedrift"] .shell-v2-rail-icon').evaluate(el => getComputedStyle(el).borderTopColor), "rgb(123, 224, 106)");
    assert.equal(await site.locator(".shell-v2-rail-icon").evaluate(el => getComputedStyle(el).filter), "saturate(0.25)");
    assert.equal(await site.locator(".shell-v2-rail-icon").evaluate(el => getComputedStyle(el).opacity), "1");
    assert.equal(await rail.locator(".shell-v2-rail-folder[data-asleep]").evaluate(el => getComputedStyle(el).borderTopStyle), "dashed");

    const create = rail.getByTestId("shell-v2-new-project-btn");
    const plus = rail.locator(".shell-v2-rail-plus summary");
    assert.equal(await create.textContent(), "New project");
    assert.equal(await create.getAttribute("aria-haspopup"), "dialog");
    const badge = active.locator(".shell-v2-rail-badge");
    assert.ok(Number(await badge.textContent()) >= 1);
    const darkBadge = await badge.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.backgroundColor, style.color, style.borderTopColor, style.borderTopWidth];
    });
    assert.deepEqual(darkBadge, ["rgb(251, 191, 36)", "rgb(33, 21, 0)", "rgb(14, 15, 29)", "2px"]);
    assert.ok(contrastRatio(darkBadge[0], darkBadge[1]) >= 4.5);
    assert.deepEqual(await plus.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.borderTopStyle, style.borderTopColor, style.color, style.width];
    }), ["dashed", "rgb(46, 52, 84)", "rgb(166, 173, 210)", "40px"]);
    assert.equal(await rail.locator(".shell-v2-rail-logo").count(), 0, "cockpit rail has no logo tile");

    const shots = process.env.VS_TEST_RAIL_SHOTS;
    if (shots) {
      const dismissLan = page.getByTestId("dismiss-lan-banner-btn");
      if (await dismissLan.isVisible()) await dismissLan.click();
      await page.screenshot({ path: join(shots, "cockpit-dark-2560x1369.png"), animations: "disabled" });
      await rail.screenshot({ path: join(shots, "rail-dark.png"), animations: "disabled" });
    }

    await plus.press("Enter");
    await rail.getByRole("button", { name: "Light", exact: true }).click();
    await rail.getByRole("button", { name: "Dark", exact: true }).waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
    const lightBadge = await badge.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.backgroundColor, style.color, style.borderTopColor, style.borderTopWidth];
    });
    assert.deepEqual(lightBadge, ["rgb(180, 83, 9)", "rgb(255, 255, 255)", "rgb(228, 225, 241)", "2px"]);
    assert.ok(contrastRatio(lightBadge[0], lightBadge[1]) >= 4.5);
    await plus.evaluate(el => { el.parentElement.open = false; });
    assert.deepEqual(await plus.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.borderTopStyle, style.borderTopColor, style.color, style.width];
    }), ["dashed", "rgb(189, 184, 214)", "rgb(87, 84, 124)", "40px"]);
    assert.match(await active.evaluate(el => getComputedStyle(el).boxShadow), /rgb\(0, 138, 104\)/);
    assert.notEqual(await active.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(227, 223, 244)");
    assert.equal(await activeIcon.evaluate(el => getComputedStyle(el).borderTopColor), "rgb(176, 124, 245)");
    assert.equal(await site.locator(".shell-v2-rail-icon").evaluate(el => getComputedStyle(el).opacity), "1");
    if (shots) {
      await page.screenshot({ path: join(shots, "cockpit-light-2560x1369.png"), animations: "disabled" });
      await rail.screenshot({ path: join(shots, "rail-light.png"), animations: "disabled" });
    }
  });
});
