import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// idea-3567: switching between Cockpit and Navigate → Project overview must keep the right rail and active station mounted
// (hidden only), instead of unmounting them and resetting a tab-clicked station back to Build.
// On desk-one-decide (51586fc67), Needs you / DecisionRow was removed from ShellV2RightStack (decisions live on Decide),
// so this verifies the mounted station panel, tab-clicked non-Build survival, right-rail/composer DOM identity, and draft survival.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const AGENTS = [
  { provider: "claude", cwd: "/workspace/project", id: "rn-overlord", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
];
const TEAMS = [
  { id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "old-done", name: "Finished lane", state: "done" }] },
];

const openOverview = async page => {
  await page.locator(".shell-v2-cockpit-menu > summary").click();
  await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
};

const openMockOverview = async page => {
  await page.getByTestId("shell-v2-mock-more-trigger").click();
  await page.getByTestId("shell-v2-mock-overview").click();
};

const clickStationTab = async (page, id) => {
  const tab = page.locator(`#station-tab-${id}`);
  if (!await tab.isVisible()) await page.getByTestId("shell-v2-mock-more-trigger").click();
  await tab.click();
};

const assertNoStationCurrent = async (page, label) => {
  const state = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll("button[id^='station-tab-']")];
    return {
      pressed: tabs.filter(el => el.getAttribute("aria-pressed") === "true").map(el => el.id),
      current: tabs.filter(el => el.hasAttribute("aria-current")).map(el => el.id),
      selected: tabs.filter(el => el.hasAttribute("aria-selected")).map(el => el.id),
      moreActive: document.querySelector(".shell-v2-station-more")?.hasAttribute("data-active") ?? false,
    };
  });
  assert.deepEqual(state, { pressed: [], current: [], selected: [], moreActive: false }, `${label}: no station marked current`);
};

const assertOnTop = async (locator, what) => {
  const box = await locator.evaluate(node => {
    const r = node.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { width: r.width, height: r.height, top: !!hit && node.contains(hit), hit: hit ? `${hit.tagName}.${hit.className}` : null };
  });
  assert.ok(box.width > 0 && box.height > 0, `${what}: non-zero size (${box.width}x${box.height})`);
  assert.ok(box.top, `${what}: on top at its centre (hit ${box.hit})`);
};

async function visit(t, body, { skin = "off" } = {}) {
  const skinInit = skin === "off" ? `localStorage.setItem("vs.skin","off");` : "";
  // withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522).
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      defaultTimeout: 8000,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `${skinInit}localStorage.setItem("vs.vibePicked","1");localStorage.setItem("vs.shell","v2");localStorage.setItem("vs.firstRunDone","1");localStorage.setItem("vs.theme","dark");
        window.EventSource = class { constructor(){ setTimeout(()=>{this.onopen&&this.onopen(); this.onmessage({data:JSON.stringify({kind:"connected"})}); this.onmessage({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(AGENTS)}})});},50);} close(){} addEventListener(){} };`,
      routeHandlers: [
        ["**/__vibesquad/**", r => r.request().method() === "GET" ? r.fallback() : r.fulfill({ status: 403, json: { ok: false } })],
        ["**/api/teams", r => r.fulfill({ json: { teams: TEAMS, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/settings", r => r.request().method() === "POST" ? r.fulfill({ json: { ok: true } }) : r.fallback()],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/scheduler/status", r => r.fulfill({ json: { projects: { vibesquad: { waveNumber: 1 } }, work: [], laneNext: {}, promises: [] } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: true }] } })],
        [/\/__vibesquad\/return(?:\?|$)/, r => r.fulfill({ json: { projects: [] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [{ id: "ny-3567", ask: "Release name?", kind: "answer", decides: "Name", squad: "vibesquad", lane: "hub", ts: 1, source: "log", structured: true }] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
        [/\/__vibesquad\/proposals(?:\/|\?|$)/, r => r.fulfill({ json: { ok: true, items: [], proposals: [], stages: {} } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1",
    });
    await body(page);
  });
}

test("idea-3567: tab-clicked station and right rail stay mounted across Project overview and back", { skip }, async t => {
  await visit(t, async page => {
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    // Open a non-Build station by tab-click (not via URL query).
    await page.locator("#station-tab-usage").click();
    const panel = page.getByTestId("shell-v2-station-panel");
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage");
    // On desk-one-decide, Needs you / DecisionRow is no longer rendered in the right rail.
    const rail = page.getByTestId("shell-v2-right-stack");
    assert.equal(await rail.locator('section[aria-label="Needs you"]').count(), 0, "Needs you removed from right rail on desk-one-decide");
    const area = page.locator("#shell-v2-overlord-chat .composer textarea").first();
    await area.waitFor();
    await area.fill("Draft surviving Project overview");
    await page.evaluate(() => {
      window.__bug3567 = {
        panel: document.querySelector('[data-testid="shell-v2-station-panel"]'),
        rail: document.querySelector('[data-testid="shell-v2-right-stack"]'),
        area: document.querySelector("#shell-v2-overlord-chat .composer textarea"),
      };
    });

    await openOverview(page);
    const toggle = page.getByTestId("boring-done-lanes-toggle");
    await toggle.waitFor();
    await assertOnTop(toggle, "Done fold over hidden station");
    assert.equal(await panel.count(), 1);
    assert.equal(await panel.getAttribute("hidden"), "");
    assert.equal(await area.inputValue(), "Draft surviving Project overview");
    assert.deepEqual(await page.evaluate(() => ({
      samePanel: document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__bug3567.panel,
      sameRail: document.querySelector('[data-testid="shell-v2-right-stack"]') === window.__bug3567.rail,
      sameArea: document.querySelector("#shell-v2-overlord-chat .composer textarea") === window.__bug3567.area,
    })), { samePanel: true, sameRail: true, sameArea: true }, "exact same DOM nodes while overview shows");

    await page.getByRole("button", { name: "Back to Cockpit", exact: true }).click();
    await panel.waitFor();
    await assertOnTop(panel, "Usage station after Back to Cockpit");
    assert.equal(await page.locator("#station-tab-usage").getAttribute("aria-pressed"), "true", "tab-clicked station did not drop back to Build");
    assert.equal(await area.inputValue(), "Draft surviving Project overview");
    assert.deepEqual(await page.evaluate(() => ({
      samePanel: document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__bug3567.panel,
      sameRail: document.querySelector('[data-testid="shell-v2-right-stack"]') === window.__bug3567.rail,
      sameArea: document.querySelector("#shell-v2-overlord-chat .composer textarea") === window.__bug3567.area,
    })), { samePanel: true, sameRail: true, sameArea: true }, "exact same DOM nodes after Back to Cockpit");

    // Clicking the station button from overview also reveals the same mounted station over the overview.
    await openOverview(page);
    await toggle.waitFor();
    await page.locator("#station-tab-usage").click();
    await panel.waitFor();
    await assertOnTop(panel, "Usage station from tab click over overview");
    assert.equal(await toggle.isVisible(), false);
    assert.equal(await page.evaluate(() => document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__bug3567.panel), true);
  });
});

test("idea-3567: Escape while Project overview hides a station keeps selection and focus intact", { skip }, async t => {
  await visit(t, async page => {
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    await page.locator("#station-tab-usage").click();
    const panel = page.getByTestId("shell-v2-station-panel");
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage");
    const tryTab = page.locator("#station-tab-try");
    const usageTab = page.locator("#station-tab-usage");
    const toggle = page.getByTestId("boring-done-lanes-toggle");
    const area = page.locator("#shell-v2-overlord-chat .composer textarea").first();
    await area.waitFor();
    await area.fill("Composer draft across Esc");

    // Case 1: Esc from overview outside the composer.
    await openOverview(page);
    await toggle.waitFor();
    assert.equal(await panel.count(), 1);
    assert.equal(await panel.getAttribute("hidden"), "");
    await page.keyboard.press("Escape");
    assert.equal(await toggle.isVisible(), true, "overview remains open on Esc");
    assert.equal(await panel.count(), 1, "Usage panel stays mounted on Esc");
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-usage", "Usage stays selected on Esc");
    assert.equal(await panel.getAttribute("hidden"), "", "Usage panel stays hidden under overview");
    assert.equal(await tryTab.getAttribute("aria-pressed"), "false", "Try does not look pressed while overview shows");
    assert.notEqual(await page.evaluate(() => document.activeElement?.id ?? ""), "station-tab-try", "focus does not jump to Try tab");

    await page.getByRole("button", { name: "Back to Cockpit", exact: true }).click();
    await panel.waitFor();
    await assertOnTop(panel, "Usage station after Esc and Back to Cockpit");
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-usage");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true", "Back to Cockpit returns to Usage, not Build");
    assert.equal(await tryTab.getAttribute("aria-pressed"), "false");

    // Case 2: Esc from overview with focus in the Overlord composer (no armed reply chip).
    await openOverview(page);
    await toggle.waitFor();
    await area.focus();
    assert.equal(await page.locator("#shell-v2-overlord-chat .composer .one-chat-armed").count(), 0);
    await page.keyboard.press("Escape");
    assert.equal(await toggle.isVisible(), true, "overview remains open on Esc from composer");
    assert.equal(await panel.count(), 1, "Usage panel stays mounted on Esc from composer");
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-usage", "Usage stays selected on Esc from composer");
    assert.equal(await panel.getAttribute("hidden"), "", "Usage panel stays hidden under overview after Esc from composer");
    assert.equal(await tryTab.getAttribute("aria-pressed"), "false", "Try does not look pressed after Esc from composer");
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector("#shell-v2-overlord-chat .composer textarea")), true, "focus stays in composer");
    assert.equal(await area.inputValue(), "Composer draft across Esc", "composer draft intact");

    await page.getByRole("button", { name: "Back to Cockpit", exact: true }).click();
    await panel.waitFor();
    await assertOnTop(panel, "Usage station after composer Esc and Back to Cockpit");
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-usage");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true", "Back to Cockpit returns to Usage after composer Esc");
    assert.equal(await tryTab.getAttribute("aria-pressed"), "false");
  });
});

test("idea-3567: overview shows its title and clears active state on all station tabs (including Build/Try)", { skip }, async t => {
  await visit(t, async page => {
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    const tryTab = page.locator("#station-tab-try");
    const usageTab = page.locator("#station-tab-usage");
    const title = page.getByTestId("boring-overview-title");
    assert.equal(await tryTab.getAttribute("aria-pressed"), "true", "Build/Try starts pressed");

    // Case 1: open overview from Build (try).
    await openOverview(page);
    await title.waitFor();
    assert.equal((await title.textContent())?.trim(), "Project overview");
    await assertOnTop(title, "Project overview title from Build");
    await assertNoStationCurrent(page, "overview from Build");

    await page.getByRole("button", { name: "Back to Cockpit", exact: true }).click();
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    assert.equal(await tryTab.getAttribute("aria-pressed"), "true", "Back to Cockpit restores Build/Try");

    // Case 2: open overview from Usage (non-Build station).
    await usageTab.click();
    const panel = page.getByTestId("shell-v2-station-panel");
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage");
    await openOverview(page);
    await title.waitFor();
    await assertOnTop(title, "Project overview title from Usage");
    await assertNoStationCurrent(page, "overview from Usage");

    await page.getByRole("button", { name: "Back to Cockpit", exact: true }).click();
    await panel.waitFor();
    await assertOnTop(panel, "Usage station after Back to Cockpit");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true", "Back to Cockpit restores Usage");
    assert.equal(await tryTab.getAttribute("aria-pressed"), "false");
  });
});

test("idea-3567: all classic chrome controls are reachable from Project overview", { skip }, async t => {
  await visit(t, async page => {
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    await openOverview(page);
    await page.getByTestId("boring-overview-title").waitFor();

    // Always-visible controls from overview: Projects rail, Settings gear, Hold All in transport bar.
    const assertReachable = async (locator, what) => {
      await locator.scrollIntoViewIfNeeded();
      await assertOnTop(locator, what);
    };
    await assertReachable(page.locator('.shell-v2-project-rail[data-variant="cockpit"]'), "Projects rail");
    await assertReachable(page.locator(".shell-v2-rail-gear"), "Settings gear on rail");
    await assertReachable(page.getByTestId("shell-v2-hold-all"), "Hold All in header transport bar");

    // Navigate menu controls: Home, Search, Back to Classic, Plain, Revert One Chat, Crunch all lanes, Hold Card, Hold Lane cards.
    // (At 1440px, Settings is the rail gear; .shell-v2-cockpit-menu-settings is display:none until narrow viewports.)
    const navSummary = page.locator(".shell-v2-cockpit-menu > summary");
    const navMenu = page.locator(".shell-v2-cockpit-menu > div");
    await navSummary.click();
    await assertReachable(navMenu.getByRole("button", { name: "Home", exact: true }), "Home in Navigate");
    await assertReachable(navMenu.getByRole("button", { name: "Search", exact: true }), "Search in Navigate");
    assert.equal(await navMenu.locator(".shell-v2-cockpit-menu-settings").count(), 1, "Settings fallback exists in Navigate");
    await assertReachable(navMenu.getByTestId("shell-v2-back-classic"), "Back to Classic in Navigate");
    await assertReachable(navMenu.getByTestId("shell-v2-plain-toggle"), "Plain in Navigate");
    await assertReachable(navMenu.getByTestId("shell-v2-revert-classic"), "Revert One Chat in Navigate");
    await assertReachable(navMenu.getByTestId("crunch-toggle"), "Crunch all lanes in Navigate");
    await assertReachable(navMenu.getByTestId("shell-v2-hold-card"), "Hold Card in Navigate");
    await assertReachable(navMenu.getByTestId("shell-v2-hold-lane"), "Hold Lane cards in Navigate");

    // Verify Plain actually toggles from Navigate while overview stays open.
    const plain = navMenu.getByTestId("shell-v2-plain-toggle");
    await plain.scrollIntoViewIfNeeded();
    assert.equal(await plain.getAttribute("aria-pressed"), "false");
    await plain.click();
    assert.equal(await plain.getAttribute("aria-pressed"), "true");
    await plain.click();
    assert.equal(await plain.getAttribute("aria-pressed"), "false");
    await page.keyboard.press("Escape");

    // Project rail + menu controls: New project, New folder, Sleep, Light/Dark, Phone hint.
    await page.locator(".shell-v2-rail-plus > summary").click();
    const plusMenu = page.locator(".shell-v2-rail-plus-menu");
    const newProjectBtn = plusMenu.getByRole("button", { name: "New project", exact: true });
    const newFolderBtn = plusMenu.getByRole("button", { name: "New folder", exact: true });
    await assertReachable(newProjectBtn, "New project in rail + menu");
    await assertReachable(newFolderBtn, "New folder in rail + menu");
    // Verify real pointer actionability over .boring-overview-bar (hub91-rail-2373: z-index 30 tie).
    await newProjectBtn.click({ trial: true });
    await newFolderBtn.click({ trial: true });
    await assertReachable(plusMenu.getByRole("button", { name: /^Sleep .+…$/ }), "Sleep in rail + menu");
    await assertReachable(plusMenu.getByRole("button", { name: /^(Light|Dark)$/, exact: true }), "Light/Dark in rail + menu");
    await assertReachable(plusMenu.locator(".shell-v2-rail-plus-foot p"), "Phone hint in rail + menu");
    assert.match((await plusMenu.locator(".shell-v2-rail-plus-foot p").textContent()) ?? "", /Phone:/);
    // Toggle Light/Dark and back.
    const themeBtn = plusMenu.getByRole("button", { name: /^(Light|Dark)$/, exact: true });
    assert.equal((await themeBtn.textContent())?.trim(), "Light");
    await themeBtn.click();
    await page.getByRole("button", { name: "Dark", exact: true }).waitFor();
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    await page.getByRole("button", { name: "Light", exact: true }).waitFor();
  });
});

test("idea-3567: Decide buttons show the waiting ask count while Project overview is open", { skip }, async t => {
  await visit(t, async page => {
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    const headerDecide = page.getByTestId("shell-v2-decide-open");
    const railDecide = page.getByTestId("shell-v2-rail-decide");
    await headerDecide.locator(".shell-v2-decide-count").waitFor();
    assert.equal((await headerDecide.locator(".shell-v2-decide-count").textContent())?.trim(), "1", "header Decide shows 1 before overview");
    assert.equal((await railDecide.locator(".shell-v2-rail-badge").textContent())?.trim(), "1", "rail Decide shows 1 before overview");

    await openOverview(page);
    await page.getByTestId("boring-overview-title").waitFor();
    await assertOnTop(headerDecide, "header Decide button from overview");
    await assertOnTop(railDecide, "rail Decide link from overview");
    assert.equal((await headerDecide.locator(".shell-v2-decide-count").textContent())?.trim(), "1", "header Decide shows 1 while overview is open");
    assert.equal((await railDecide.locator(".shell-v2-rail-badge").textContent())?.trim(), "1", "rail Decide shows 1 while overview is open");
  });
});

test("idea-3567: second Project overview click re-shows overview after station tab click (classic vs.skin=off)", { skip }, async t => {
  await visit(t, async page => {
    await page.getByTestId("shell-v2-build-timeline").waitFor();
    const toggle = page.getByTestId("boring-done-lanes-toggle");
    const panel = page.getByTestId("shell-v2-station-panel");
    const usageTab = page.locator("#station-tab-usage");
    const area = page.locator("#shell-v2-overlord-chat .composer textarea").first();
    await area.waitFor();
    await area.fill("Draft surviving second overview click");

    await openOverview(page);
    await toggle.waitFor();
    await assertOnTop(toggle, "classic overview first open");

    await usageTab.click();
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage");
    await assertOnTop(panel, "classic Usage station over overview");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true");
    assert.equal(await toggle.isVisible(), false);
    await page.evaluate(() => {
      window.__bug282Classic = {
        panel: document.querySelector('[data-testid="shell-v2-station-panel"]'),
        area: document.querySelector("#shell-v2-overlord-chat .composer textarea"),
      };
    });

    await openOverview(page);
    await toggle.waitFor();
    await assertOnTop(toggle, "classic overview second open");
    assert.equal(await panel.count(), 1);
    assert.equal(await panel.getAttribute("hidden"), "");
    await assertNoStationCurrent(page, "classic overview second open");
    assert.equal(await area.inputValue(), "Draft surviving second overview click");
    assert.deepEqual(await page.evaluate(() => ({
      samePanel: document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__bug282Classic.panel,
      sameArea: document.querySelector("#shell-v2-overlord-chat .composer textarea") === window.__bug282Classic.area,
    })), { samePanel: true, sameArea: true }, "station and composer stay mounted across second overview click");

    // Re-opening Usage reveals the same mounted station panel again.
    await usageTab.click();
    await assertOnTop(panel, "classic Usage station reopened");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__bug282Classic.panel), true);
  }, { skin: "off" });
});

test("idea-3567: second Project overview click re-shows overview after station tab click (default final-mock)", { skip }, async t => {
  await visit(t, async page => {
    await page.getByTestId("shell-v2-mock-more-trigger").waitFor();
    const toggle = page.getByTestId("boring-done-lanes-toggle");
    const panel = page.getByTestId("shell-v2-station-panel");
    const usageTab = page.locator("#station-tab-usage");
    const area = page.locator("#shell-v2-overlord-chat .composer textarea").first();
    await area.waitFor();
    await area.fill("Mock draft surviving second overview click");

    await openMockOverview(page);
    await toggle.waitFor();
    await assertOnTop(toggle, "final-mock overview first open");
    await assertNoStationCurrent(page, "final-mock overview first open");

    await clickStationTab(page, "usage");
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage");
    await assertOnTop(panel, "final-mock Usage station over overview");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true");
    assert.equal(await toggle.isVisible(), false);
    await page.evaluate(() => {
      window.__bug282Mock = {
        panel: document.querySelector('[data-testid="shell-v2-station-panel"]'),
        area: document.querySelector("#shell-v2-overlord-chat .composer textarea"),
      };
    });

    await openMockOverview(page);
    await toggle.waitFor();
    await assertOnTop(toggle, "final-mock overview second open");
    assert.equal(await panel.count(), 1);
    assert.equal(await panel.getAttribute("hidden"), "");
    await assertNoStationCurrent(page, "final-mock overview second open");
    assert.equal(await area.inputValue(), "Mock draft surviving second overview click");
    assert.deepEqual(await page.evaluate(() => ({
      samePanel: document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__bug282Mock.panel,
      sameArea: document.querySelector("#shell-v2-overlord-chat .composer textarea") === window.__bug282Mock.area,
    })), { samePanel: true, sameArea: true }, "station and composer stay mounted across second mock overview click");

    // Re-opening Usage reveals the same mounted station panel again.
    await clickStationTab(page, "usage");
    await assertOnTop(panel, "final-mock Usage station reopened");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => document.querySelector('[data-testid="shell-v2-station-panel"]') === window.__bug282Mock.panel), true);
  }, { skin: "default" });
});

test("idea-3567: final-mock clears station aria-pressed and preserves state on Escape while overview shows (Bug280 L2)", { skip }, async t => {
  await visit(t, async page => {
    await page.getByTestId("shell-v2-mock-more-trigger").waitFor();
    await clickStationTab(page, "usage");
    const panel = page.getByTestId("shell-v2-station-panel");
    await page.waitForFunction(() => document.querySelector('[data-testid="shell-v2-station-panel"]')?.getAttribute("aria-labelledby") === "station-tab-usage");
    const usageTab = page.locator("#station-tab-usage");
    const toggle = page.getByTestId("boring-done-lanes-toggle");
    const area = page.locator("#shell-v2-overlord-chat .composer textarea").first();
    await area.waitFor();
    await area.fill("Mock draft across Esc");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true");

    // Case 1: Esc from overview outside the composer.
    await openMockOverview(page);
    await toggle.waitFor();
    await assertOnTop(toggle, "final-mock overview open over Usage");
    assert.equal(await panel.count(), 1);
    assert.equal(await panel.getAttribute("hidden"), "");
    await assertNoStationCurrent(page, "final-mock overview before Esc");
    await page.keyboard.press("Escape");
    assert.equal(await toggle.isVisible(), true, "overview remains open on Esc");
    assert.equal(await panel.count(), 1, "Usage panel stays mounted on Esc");
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-usage", "Usage stays selected on Esc");
    assert.equal(await panel.getAttribute("hidden"), "", "Usage panel stays hidden under overview");
    await assertNoStationCurrent(page, "final-mock overview after Esc");
    assert.notEqual(await page.evaluate(() => document.activeElement?.id ?? ""), "station-tab-try", "focus does not jump to Try tab");
    assert.notEqual(await page.evaluate(() => document.activeElement?.id ?? ""), "station-tab-timeline", "focus does not jump to Timeline tab");

    // Case 2: Esc from overview with focus in composer (no armed reply chip).
    await area.focus();
    assert.equal(await page.locator("#shell-v2-overlord-chat .composer .one-chat-armed").count(), 0);
    await page.keyboard.press("Escape");
    assert.equal(await toggle.isVisible(), true, "overview remains open on Esc from composer");
    assert.equal(await panel.count(), 1, "Usage panel stays mounted on Esc from composer");
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-usage", "Usage stays selected on Esc from composer");
    assert.equal(await panel.getAttribute("hidden"), "", "Usage panel stays hidden under overview after Esc from composer");
    await assertNoStationCurrent(page, "final-mock overview after composer Esc");
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector("#shell-v2-overlord-chat .composer textarea")), true, "focus stays in composer");
    assert.equal(await area.inputValue(), "Mock draft across Esc", "composer draft intact");

    // Re-opening Usage reveals the same mounted station with pressed state restored.
    await clickStationTab(page, "usage");
    await assertOnTop(panel, "final-mock Usage station after Esc");
    assert.equal(await panel.getAttribute("aria-labelledby"), "station-tab-usage");
    assert.equal(await usageTab.getAttribute("aria-pressed"), "true");
    assert.equal(await area.inputValue(), "Mock draft across Esc");
  }, { skin: "default" });
});
