import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_HUB130_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub130", "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.now();
const SCHEDULER_FIXTURE = () => ({
  projects: {
    vibesquad: { project: "vibesquad", held: false, waveNumber: 4, spendingLimit: { maxUsd: 600, maxTokens: 2_000_000 } },
  },
  work: [
    ...Array.from({ length: 5 }, (_, i) => ({
      workId: `w-done-${i + 1}`,
      project: "vibesquad",
      lane: "vibesquad",
      state: "done",
      kind: "feature",
      nextAction: i === 0 ? "Project rail folder grouping" : `Finished feature ${i + 1}`,
      dispatch: { attempts: [{ ts: new Date(NOW - (140 + i * 30) * 60_000).toISOString() }] },
      retired: { outcome: "merged", ts: new Date(NOW - (120 + i * 30) * 60_000).toISOString() },
      ...(i === 0 ? { spend: { usd: 1.25, tokens: 12000 } } : {}),
    })),
    {
      workId: "w-active",
      project: "vibesquad",
      lane: "vibesquad",
      state: "active",
      kind: "feature",
      nextAction: "Neon-noir sprites",
      dispatch: { attempts: [{ agentId: "demo-art-o", ts: new Date(NOW - 94 * 60_000).toISOString() }] },
      spend: { usd: 4.16, tokens: 45000 },
    },
  ],
});

function cloneTeams(vibeMode = false) {
  const base = structuredClone(TEAMS_REGISTRY);
  base.teams = base.teams.map(t => (t.id === "vibesquad" ? { ...t, vibeMode } : t));
  return base;
}

function makeRoutes(state, writes) {
  return [
    ["**/api/teams", async route => {
      const req = route.request();
      if (req.method() === "GET") {
        return route.fulfill({ json: { ...state.teams, revision: state.revision } });
      }
      if (state.saveDelayMs > 0) await new Promise(r => setTimeout(r, state.saveDelayMs));
      if (state.failSaves) {
        writes.push(["PUT /api/teams", "FAILED"]);
        return route.fulfill({ status: 500, json: { error: "disk full" } });
      }
      const body = req.postDataJSON();
      if (Array.isArray(body?.teams)) {
        state.teams = { ...state.teams, teams: body.teams };
        state.revision = `rev-${Number(state.revision.split("-")[1] || 1) + 1}`;
        writes.push(["PUT /api/teams", body.teams.find(t => t.id === "vibesquad")?.vibeMode]);
      }
      return route.fulfill({ json: { ok: true, revision: state.revision } });
    }],
    ["**/__vibesquad/teams", async route => {
      if (state.saveDelayMs > 0) await new Promise(r => setTimeout(r, state.saveDelayMs));
      if (state.failSaves) {
        writes.push(["POST /__vibesquad/teams", "FAILED"]);
        return route.fulfill({ status: 500, json: { error: "disk full" } });
      }
      const body = route.request().postDataJSON();
      if (Array.isArray(body?.teams)) {
        state.teams = { ...state.teams, teams: body.teams };
        state.revision = `rev-${Number(state.revision.split("-")[1] || 1) + 1}`;
        writes.push(["POST /__vibesquad/teams", body.teams.find(t => t.id === "vibesquad")?.vibeMode]);
      }
      return route.fulfill({ json: { ok: true, revision: state.revision } });
    }],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", localAccess: "owner", lanEnabled: false, exposedIps: [] } })],
    ["**/__vibesquad/scheduler/**", async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname.replace("/__vibesquad/scheduler", "");
      if (req.method() === "GET") {
        return route.fulfill({ json: { ok: true, ...state.scheduler, events: [], pending: {} } });
      }
      const body = req.postDataJSON();
      writes.push([path, body.workId ?? body.project]);
      if (path === "/hold" && body.project) state.scheduler.projects[body.project].held = true;
      if (path === "/unhold" && body.project) state.scheduler.projects[body.project].held = false;
      return route.fulfill({ json: { ok: true } });
    }],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    ["**/__vibesquad/decisions", route => route.fulfill({
      json: {
        ok: true,
        items: [
          { id: "ny-test-1", squad: "vibesquad", lane: "vibesquad", kind: "yesno", ask: "Keep one top bar?", decides: "Removes second row", lean: "Yes", alts: ["No"], ts: new Date().toISOString() },
        ],
      },
    })],
  ];
}

function parseRgb(str) {
  const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}
function lum([r, g, b]) {
  const ch = [r, g, b].map(v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
function contrastRatio(a, b) {
  const x = lum(a);
  const y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test("Skin ON: one top bar across Timeline -> Decide -> Timeline, More actions & Crunch states, Hold mutual exclusion, chat mode, light pill contrast", { skip }, async t => {
  mkdirSync(shotsDir, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { scheduler: SCHEDULER_FIXTURE(), teams: cloneTeams(false), revision: "rev-1", saveDelayMs: 0, failSaves: false };
    const writes = [];
    const { page } = await openPage({
      routeHandlers: makeRoutes(state, writes),
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.timeline.calm", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });

    const assertOneBar = async (label) => {
      const bar = page.getByTestId("shell-v2-frame");
      await bar.waitFor();
      const box = await bar.boundingBox();
      assert.equal(Math.round(box.height), 50, `${label}: top bar must be 50px high (got ${box.height})`);
      assert.equal(Math.round(box.y), 0, `${label}: top bar must sit at y=0`);
      assert.equal(await page.getByTestId("boring-topbar").count(), 0, `${label}: second .boring-topbar row must not render`);
    };

    // 1. Timeline initial load
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("feature-gantt").waitFor();
    await assertOneBar("Timeline initial");

    // Dark theme pill check (keep dark pixels unchanged)
    const darkPillEl = page.locator(".fg-seg-label:visible").first();
    await darkPillEl.waitFor({ timeout: 5000 });
    const darkPill = await darkPillEl.evaluate(el => {
      const cs = getComputedStyle(el);
      return { fg: cs.color, bg: cs.backgroundColor };
    });
    assert.equal(darkPill.fg, "rgb(7, 4, 15)", "dark theme .fg-seg-label text must remain --mock-ink");
    assert.equal(darkPill.bg, "rgb(255, 196, 108)", "dark theme .fg-seg-label of a waiting piece must sit on --amber");

    // Cockpit More menu exposes Project overview and project controller flip (restored from navigate menu)
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    const cockpitMore = page.getByTestId("shell-v2-mock-more-menu");
    await cockpitMore.waitFor();
    assert.equal(await cockpitMore.getByTestId("shell-v2-mock-overview").isVisible(), true);
    assert.equal(await cockpitMore.getByTestId("project-controller-flip-btn").isVisible(), true);
    await page.keyboard.press("Escape");
    await cockpitMore.waitFor({ state: "hidden" });

    // 2. Timeline -> Decide
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await assertOneBar("Decide");
    await page.screenshot({ path: join(shotsDir, "decide-1920x1040.png"), animations: "disabled" });

    // 3. Decide -> Timeline (the regression!)
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("feature-gantt").waitFor();
    await page.waitForTimeout(250);
    await assertOneBar("Timeline after Decide");
    await page.screenshot({ path: join(shotsDir, "timeline-after-decide-1920x1040.png"), animations: "disabled" });

    // Check back/forward & reload
    await page.goBack();
    await page.waitForTimeout(250);
    await assertOneBar("After back");
    await page.goForward();
    await page.waitForTimeout(250);
    await assertOneBar("After forward");
    await page.reload();
    await page.getByTestId("shell-v2-frame").waitFor();
    await page.waitForTimeout(250);
    await assertOneBar("After reload");

    // Re-open Timeline for interactive checks
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("feature-gantt").waitFor();

    // 4. Moved items inside More menu
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    const moreMenu = page.getByTestId("shell-v2-mock-more-menu");
    await moreMenu.waitFor();
    assert.equal(await moreMenu.getByTestId("shell-v2-mock-search-chats").isVisible(), true);
    assert.equal(await moreMenu.getByTestId("shell-v2-mock-shortcuts").isVisible(), true);
    assert.equal(await moreMenu.getByTestId("crunch-toggle").isVisible(), true);
    assert.equal(await page.getByTestId("crunch-toggle").count(), 1, "exactly one crunch-toggle in DOM");
    await page.screenshot({ path: join(shotsDir, "more-1920x1040.png"), animations: "disabled" });

    // Search chats opens search overlay
    await moreMenu.getByTestId("shell-v2-mock-search-chats").click();
    await page.getByTestId("transcript-search").waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.getByTestId("transcript-search").waitFor({ state: "detached" });

    // Keyboard shortcuts button opens cheat sheet
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await moreMenu.getByTestId("shell-v2-mock-shortcuts").click();
    await page.getByTestId("shortcut-cheat-sheet").waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.getByTestId("shortcut-cheat-sheet").waitFor({ state: "detached" });

    // Existing '?' keyboard shortcut still works with topbar hidden
    await page.keyboard.press("?");
    await page.getByTestId("shortcut-cheat-sheet").waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");

    // Crunch toggle: busy, failed, and success states inside More
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    const crunchBtn = moreMenu.getByTestId("crunch-toggle");
    await crunchBtn.waitFor();
    assert.equal(await crunchBtn.getAttribute("aria-pressed"), "false");

    state.saveDelayMs = 250;
    state.failSaves = true;
    await crunchBtn.click();
    await page.locator('[data-testid="crunch-toggle"][aria-busy="true"]').waitFor({ timeout: 3000 });
    await page.locator('[data-testid="crunch-toggle"][data-failed="true"]').waitFor({ timeout: 5000 });
    assert.match(await crunchBtn.innerText(), /Save failed/);
    assert.equal(await moreMenu.isVisible(), true, "More stays open so failed state is visible");

    state.saveDelayMs = 0;
    state.failSaves = false;
    await crunchBtn.click();
    await page.locator('[data-testid="crunch-toggle"][aria-pressed="true"]').waitFor({ timeout: 5000 });
    assert.match(await crunchBtn.innerText(), /Crunch mode on/);

    // 5. Mutual exclusion: More <-> Hold popover & confirm dialogs
    // Open Hold popover while More is open -> More closes
    await page.getByTestId("shell-v2-hold-all").click();
    await page.getByTestId("shell-v2-hold-menu").waitFor();
    assert.equal(await moreMenu.isVisible(), false, "Opening Hold popover must close More");

    // Choose whole project -> Hold confirm opens; open More -> Hold confirm & menu close
    await page.getByTestId("shell-v2-hold-all-choice").click();
    await page.getByTestId("shell-v2-hold-confirm").waitFor();
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await moreMenu.waitFor();
    await page.getByTestId("shell-v2-hold-confirm").waitFor({ state: "detached", timeout: 2000 });
    assert.equal(await page.getByTestId("shell-v2-hold-confirm").count(), 0, "Opening More must close Hold popover");
    assert.equal(await page.getByTestId("shell-v2-hold-menu").count(), 0, "Opening More must close Hold menu");

    // Keyboard open Hold while More is open -> More closes
    await page.getByTestId("shell-v2-hold-all").focus();
    await page.keyboard.press("Enter");
    await page.getByTestId("shell-v2-hold-menu").waitFor();
    assert.equal(await moreMenu.isVisible(), false, "Keyboard-opening Hold must close More");

    // Confirm Hold, then test Lift hold mutual exclusion
    await page.getByTestId("shell-v2-hold-all-choice").click();
    await page.getByTestId("shell-v2-hold-confirm").waitFor();
    await page.getByTestId("shell-v2-hold-yes").click();
    await page.locator('[data-testid="shell-v2-hold-all"][aria-pressed="true"]').waitFor();
    await page.getByTestId("shell-v2-hold-all").click();
    await page.getByTestId("shell-v2-hold-all-choice").click();
    await page.getByTestId("shell-v2-lift-confirm").waitFor();
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await moreMenu.waitFor();
    await page.getByTestId("shell-v2-lift-confirm").waitFor({ state: "detached", timeout: 2000 });
    assert.equal(await page.getByTestId("shell-v2-lift-confirm").count(), 0, "Opening More must close Lift hold popover");
    // Lift hold so screenshots are unheld
    await page.getByTestId("shell-v2-hold-all").click();
    await page.getByTestId("shell-v2-hold-all-choice").click();
    await page.getByTestId("shell-v2-lift-yes").click();
    await page.locator('[data-testid="shell-v2-hold-all"][aria-pressed="false"]').waitFor();

    // 6. Light theme .fg-seg-label contrast >= 4.5:1 + screenshot
    await page.evaluate(() => {
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "light" }));
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(250);
    const lightPillEl = page.locator(".fg-seg-label:visible").first();
    await lightPillEl.waitFor({ timeout: 5000 });
    const lightPill = await lightPillEl.evaluate(el => {
      const cs = getComputedStyle(el);
      return { fg: cs.color, bg: cs.backgroundColor, text: el.textContent?.trim() };
    });
    assert.ok(lightPill.text, "light theme working pill must render non-empty text");
    const fgRgb = parseRgb(lightPill.fg);
    const bgRgb = parseRgb(lightPill.bg);
    assert.ok(fgRgb && bgRgb, `could not parse pill colors: ${JSON.stringify(lightPill)}`);
    const ratio = contrastRatio(fgRgb, bgRgb);
    assert.ok(ratio >= 4.5, `light theme .fg-seg-label (${lightPill.text}) contrast must be >= 4.5:1, got ${ratio.toFixed(2)} (${lightPill.fg} on ${lightPill.bg})`);
    await page.screenshot({ path: join(shotsDir, "timeline-light-1920x1040.png"), animations: "disabled" });

    // 7. 1280x720 screenshots (Timeline light, Timeline dark after Decide, Decide, More)
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(shotsDir, "timeline-light-1280x720.png"), animations: "disabled" });

    await page.evaluate(() => {
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "dark" }));
      document.documentElement.setAttribute("data-theme", "dark");
    });
    await page.waitForTimeout(250);
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await assertOneBar("Decide 1280");
    await page.screenshot({ path: join(shotsDir, "decide-1280x720.png"), animations: "disabled" });

    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("feature-gantt").waitFor();
    await page.waitForTimeout(250);
    await assertOneBar("Timeline after Decide 1280");
    await page.screenshot({ path: join(shotsDir, "timeline-after-decide-1280x720.png"), animations: "disabled" });

    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await moreMenu.waitFor();
    await page.screenshot({ path: join(shotsDir, "more-1280x720.png"), animations: "disabled" });
    await page.keyboard.press("Escape");

    // 8. Chat mode keeps chat-only controls and does NOT duplicate the 3 moved items
    await page.setViewportSize({ width: 1920, height: 1040 });
    await page.getByTestId("shell-v2-project-switcher").click();
    await page.locator("#shell-v2-mock-project-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    // Open a lane chat via URL
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&lane=ui-bois&agent=demo-lead-ui-bois");
    await page.getByTestId("boring-topbar").waitFor({ timeout: 10_000 });
    const topbar = page.getByTestId("boring-topbar");
    assert.equal(await topbar.getByTestId("boring-top-brainstorm").count(), 1, "chat mode keeps Brainstorm switch");
    assert.equal(await topbar.getByTestId("boring-top-lead").count(), 1, "chat mode keeps Lead switch");
    assert.equal(await topbar.getByTestId("boring-checkin-btn").count(), 1, "chat mode keeps Check in");
    assert.equal(await topbar.getByTestId("boring-split-toggle").count(), 1, "chat mode keeps Split");
    assert.equal(await topbar.getByTestId("boring-details-toggle").count(), 1, "chat mode keeps Details");
    assert.equal(await topbar.getByTestId("boring-global-search-btn").count(), 0, "chat mode must not duplicate Search chats");
    assert.equal(await topbar.getByTestId("boring-shortcuts-btn").count(), 0, "chat mode must not duplicate Shortcuts");
    assert.equal(await topbar.getByTestId("crunch-toggle").count(), 0, "chat mode must not duplicate Crunch toggle");
    assert.equal(await page.getByTestId("crunch-toggle").count(), 1, "exactly one Crunch toggle (in More)");

    // Opening Timeline while in chat mode hides the chat header above Timeline
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("feature-gantt").waitFor();
    assert.equal(await topbar.isVisible(), false, "chat header must not show above open Timeline station panel");
  });
});

test("Skin OFF: .boring-topbar remains present on Decide with all three controls", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { scheduler: SCHEDULER_FIXTURE(), teams: cloneTeams(false), revision: "rev-1", saveDelayMs: 0, failSaves: false };
    const writes = [];
    const { page } = await openPage({
      routeHandlers: makeRoutes(state, writes),
      url: baseUrl + "/?demo=1&riff=1&view=decisions",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });

    const topbar = page.getByTestId("boring-topbar");
    await topbar.waitFor();
    assert.equal(await topbar.isVisible(), true, "skin off must keep .boring-topbar on Decide");
    assert.equal(await topbar.getByTestId("boring-global-search-btn").isVisible(), true);
    assert.equal(await topbar.getByTestId("boring-shortcuts-btn").isVisible(), true);
    assert.equal(await topbar.getByTestId("crunch-toggle").isVisible(), true);
  });
});
