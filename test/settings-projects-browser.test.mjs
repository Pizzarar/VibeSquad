import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const NOW = Date.now();

const skinInit = (theme) =>
  `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.removeItem("vs.plain"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}));`;

const seedRegistry = () => ({
  revision: "rev-1",
  teams: [
    {
      id: "alpha",
      name: "AlphaApp",
      color: "#4fd6cf",
      paths: ["alpha-app", "alpha-"],
      lanes: [
        { id: "core", name: "Core", aliases: ["main", "base"], state: "pinned", hiddenLaneKey: "keep-lane" },
      ],
      controller: "one-chat",
      direction: { priority: "high", polishStopped: false },
      quickLanes: { bugs: "bug-desk" },
      folder: "Active",
      main: true,
      unknownExtra: { preserved: true },
    },
    {
      id: "beta",
      name: "BetaTool",
      color: "#ff66cc",
      paths: ["beta-tool"],
      lanes: [],
      brainstormWarnTokens: 123456,
    },
  ],
});

function routes(teamsHandler) {
  return [
    ["**/api/teams", teamsHandler],
    ["**/__vibesquad/teams", route => route.fulfill({ status: 404, json: { error: "not found" } })],
    ["**/__vibesquad/studio/*/status", route => route.fulfill({ json: { present: false } })],
    ["**/__vibesquad/events*", route => route.fulfill({ status: 200, contentType: "text/event-stream", body: ": ok\n\n" })],
    ["**/__vibesquad/agents*", route => route.fulfill({ json: [] })],
    ["**/__vibesquad/settings*", route => route.fulfill({ json: { ok: true, userName: "Owner", lanEnabled: false, remote: { enabled: false }, exposedIps: [], updateChannel: "stable", desktopStatus: { loaded: true, serverMode: "host", currentVersion: "0.5.0", channel: "stable" } } })],
    ["**/__vibesquad/log*", route => route.fulfill({ json: [] })],
    ["**/__vibesquad/decisions*", route => route.fulfill({ json: { ok: true, items: [], agentsOk: true } })],
    ["**/__vibesquad/proposals/**", route => route.fulfill({ json: { ok: true, stages: {}, items: [] } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [] } })],
    ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, projects: {}, work: [], promises: [], events: [], pending: {} } })],
    ["**/__vibesquad/return*", route => route.fulfill({ json: { since: new Date(NOW - 3600_000).toISOString(), generatedAt: new Date(NOW).toISOString(), studioBudget: null, projects: [] } })],
    ["**/__vibesquad/providers/**", route => route.fulfill({ json: { providers: [], files: 0, totals: { turns: 0, costUsd: 0 }, byModel: [], byLane: [] } })],
    ["**/__vibesquad/runner/status*", route => route.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/roles*", route => route.fulfill({ json: { schemaVersion: 2, source: "v2", providers: ["claude"], installedProviders: ["claude"], capped: [], ladderDefaults: { claude: { top: { model: "claude-opus", effort: "high" }, mid: { model: "claude-sonnet", effort: "medium" }, cheap: { model: "claude-haiku", effort: "low" } } }, ladder: { claude: { top: { model: "claude-opus", effort: "high" }, mid: { model: "claude-sonnet", effort: "medium" }, cheap: { model: "claude-haiku", effort: "low" } } }, roles: { lead: { name: "Lead", tier: "top", providers: ["claude"], prompt: "Plan and delegate.", modes: { claude: { modeId: "accept-edits", effort: "high" } } }, brainstorm: { name: "Brainstorm", tier: "top", providers: ["claude"], prompt: "Brainstorm only.", modes: { claude: { modeId: "plan", effort: "high" } } } } } })],
    ["**/__vibesquad/profiles*", route => route.fulfill({ json: { ok: true, schemaVersion: 2, providers: ["claude"], installedProviders: ["claude"], profiles: [] } })],
    ["**/__vibesquad/devices*", route => route.fulfill({ json: { ok: true, devices: [], meshnetHost: null, meshnetIp: null, lanIp: "192.168.1.5", port: 4180 } })],
    ["**/__vibesquad/conference*", route => route.fulfill({ json: { ok: true, rooms: [] } })],
  ];
}

async function openPaletteSetting(page, query, hitLabel) {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: "palette" })));
  const input = page.getByTestId("command-palette").locator("input");
  await input.fill(query);
  await page.getByTestId("command-palette").getByText(hitLabel, { exact: false }).first().click();
  await page.locator(".settings-home").waitFor();
}

test("Settings Projects: compact rows, add project, save round trip preserving hidden fields, deep links, plain words", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let reg = seedRegistry();
    const putBodies = [];
    const { page } = await openPage({
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 1280, height: 800 } },
      initScript: skinInit("dark"),
      routeHandlers: routes(async (route) => {
        if (route.request().method() === "PUT") {
          const body = JSON.parse(route.request().postData() || "{}");
          putBodies.push(body);
          reg = { ...reg, revision: `rev-${putBodies.length + 1}`, teams: body.teams };
          return route.fulfill({ json: reg });
        }
        return route.fulfill({ json: reg });
      }),
      defaultTimeout: 10_000,
    });

    // Open Settings via palette directly to Projects.
    await openPaletteSetting(page, "Settings: Projects", "Settings: Projects");
    const section = page.getByTestId("settings-section-projects");
    await section.waitFor();
    assert.equal(await page.getByTestId("settings-nav-team").count(), 0, "Team nav tab is gone");
    assert.equal(await page.getByTestId("settings-nav-projects").innerText(), "Projects");
    assert.equal(await page.getByTestId("settings-nav-profiles").innerText(), "Specialists");

    // Closed state: compact rows only, no Cast reference, no token inputs, no "lane"/"squad"/"team".
    assert.equal(await page.getByTestId("project-body-0").count(), 0, "row 0 starts closed");
    assert.equal(await page.getByTestId("project-body-1").count(), 0, "row 1 starts closed");
    const closedText = await section.innerText();
    assert.match(closedText, /AlphaApp/);
    assert.match(closedText, /BetaTool/);
    assert.doesNotMatch(closedText, /Cast reference/i);
    assert.doesNotMatch(closedText, /\b(lane|lanes|squad|squads|team|teams)\b/i);

    // Open row 0, verify Advanced starts closed, no "lane"/"squad"/"team".
    await page.getByTestId("project-toggle-0").click();
    await page.getByTestId("project-body-0").waitFor();
    assert.equal(await page.getByTestId("project-advanced-0").getAttribute("open"), null);
    const openText = await section.innerText();
    assert.doesNotMatch(openText, /\b(lane|lanes|squad|squads|team|teams)\b/i);

    // Open Advanced and verify note + 4 token limits + areas of work.
    await page.locator('[data-testid="project-advanced-0"] > summary').click();
    await page.getByTestId("project-advanced-0").locator('[data-setting-id="token-thresholds"]').waitFor({ state: "visible" });
    const advText = await page.getByTestId("project-advanced-0").innerText();
    assert.match(advText, /VibeSquad looks after these by itself\./);
    assert.match(advText, /Buddy \(planning chat\)/i);
    assert.match(advText, /Lead \(work coordinator\)/i);
    assert.match(advText, /AREAS OF WORK/i);
    assert.doesNotMatch(advText, /short id|hand-over|fresh agent/i);
    assert.doesNotMatch(advText, /\b(lane|lanes|squad|squads|team|teams)\b/i);

    // Add a project asking only for name + folder -> derives slug id.
    await page.getByTestId("add-project-btn").click();
    await page.getByTestId("add-project-name").fill("Gamma Studio!");
    await page.getByTestId("add-project-folder").fill("gamma-");
    await page.getByTestId("add-project-submit").click();
    await page.getByTestId("project-body-2").waitFor();

    // Save and confirm unchanged projects stay byte-for-byte equal with all hidden fields intact.
    const expectedAlphaRaw = JSON.stringify(seedRegistry().teams[0]);
    const expectedBetaRaw = JSON.stringify(seedRegistry().teams[1]);
    await page.getByTestId("team-save-btn").click();
    await page.getByTestId("team-save-msg").getByText("Saved", { exact: true }).waitFor();
    assert.equal(putBodies.length, 1);
    assert.equal(JSON.stringify(putBodies[0].teams[0]), expectedAlphaRaw, "unchanged alpha is byte-for-byte equal");
    assert.equal(JSON.stringify(putBodies[0].teams[1]), expectedBetaRaw, "unchanged beta is byte-for-byte equal");
    assert.deepEqual(putBodies[0].teams[2], { id: "gamma-studio", name: "Gamma Studio!", color: "#00f0ff", lanes: [], paths: ["gamma-"] });

    // Edit alpha name only -> preserves hidden fields, lanes, aliases, and absent token fields.
    await page.getByTestId("project-body-0").locator('input[aria-label="Project name"]').fill("AlphaRenamed");
    await page.getByTestId("team-save-btn").click();
    await page.getByTestId("team-save-msg").getByText("Saved", { exact: true }).waitFor();
    assert.equal(putBodies.length, 2);
    const savedAlpha = putBodies[1].teams[0];
    assert.equal(savedAlpha.id, "alpha");
    assert.equal(savedAlpha.name, "AlphaRenamed");
    assert.equal(savedAlpha.controller, "one-chat");
    assert.deepEqual(savedAlpha.direction, { priority: "high", polishStopped: false });
    assert.deepEqual(savedAlpha.quickLanes, { bugs: "bug-desk" });
    assert.equal(savedAlpha.folder, "Active");
    assert.equal(savedAlpha.main, true);
    assert.deepEqual(savedAlpha.unknownExtra, { preserved: true });
    assert.deepEqual(savedAlpha.lanes, seedRegistry().teams[0].lanes);
    assert.equal("brainstormWarnTokens" in savedAlpha, false);

    // Search deep links from closed Settings open the right section/row/Advanced.
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page.locator(".settings-home").waitFor({ state: "detached" });

    await openPaletteSetting(page, "Settings: Chat size limits", "Settings: Chat size limits");
    await page.getByTestId("settings-section-projects").waitFor();
    await page.locator('[data-setting-id="token-thresholds"]').waitFor({ state: "visible" });
    assert.equal(await page.getByTestId("project-toggle-0").getAttribute("aria-expanded"), "true");
    assert.notEqual(await page.getByTestId("project-advanced-0").getAttribute("open"), null);

    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page.locator(".settings-home").waitFor({ state: "detached" });

    await openPaletteSetting(page, "Settings: Your name", "Settings: Your name");
    await page.getByTestId("settings-section-app").waitFor();
    await page.locator('[data-setting-id="user-name"]').waitFor({ state: "visible" });

    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page.locator(".settings-home").waitFor({ state: "detached" });

    await openPaletteSetting(page, "Settings: Allow other devices", "Settings: Allow other devices");
    await page.getByTestId("settings-section-remote").waitFor();
    await page.locator('[data-setting-id="lan"]').waitFor({ state: "visible" });
    await page.getByTestId("settings-remote-pair-card").waitFor({ state: "visible" });

    // Specialists tab lead line.
    await page.getByTestId("settings-nav-profiles").click();
    await page.getByTestId("specialists-lead").waitFor({ state: "visible" });
    assert.equal((await page.getByTestId("specialists-lead").innerText()).trim(), "Who does what, and which model does it.");
  });
});

test("Settings Projects: search Open jumps reveal and focus all 5 project targets, including delayed /api/teams", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const cases = [
      { query: "Projects", hitText: "Projects", check: () => document.activeElement?.getAttribute("data-testid") === "project-toggle-0" },
      { query: "Project folders", hitText: "Project folders", check: () => document.activeElement?.getAttribute("aria-label") === "Folder 1" },
      { query: "Crunch mode", hitText: "Crunch mode (per project)", check: () => document.activeElement?.getAttribute("aria-label") === "Crunch mode" },
      { query: "Storybook Studio", hitText: "Storybook Studio (per project)", check: () => document.activeElement?.getAttribute("aria-label")?.startsWith("Enable Storybook Studio for ") },
      { query: "Chat size limits", hitText: "Chat size limits (tokens)", check: () => document.activeElement?.getAttribute("aria-label") === "Buddy (planning chat): restart at (tokens)" },
    ];
    for (const c of cases) {
      const { page } = await openPage({
        url: baseUrl + "/",
        contextOptions: { viewport: { width: 1280, height: 800 } },
        initScript: skinInit("dark"),
        routeHandlers: routes(route => route.fulfill({ json: seedRegistry() })),
        defaultTimeout: 10_000,
      });
      await openPaletteSetting(page, "Settings: Your name", "Settings: Your name");
      assert.equal(await page.getByTestId("settings-section-projects").count(), 0, `${c.query}: Projects tab starts unmounted`);
      await page.getByTestId("settings-search").fill(c.query);
      await page.getByTestId("settings-search-hit").filter({ hasText: c.hitText }).first().getByRole("button", { name: /Open/ }).click();
      await page.waitForFunction(c.check, undefined, { timeout: 5_000 });
      await page.close();
    }

    // Cold load: /api/teams arrives after clicking Open on Storybook Studio.
    let releaseTeams;
    const gate = new Promise((resolve) => { releaseTeams = resolve; });
    const { page } = await openPage({
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 1280, height: 800 } },
      initScript: skinInit("dark"),
      routeHandlers: routes(async (route) => {
        await gate;
        return route.fulfill({ json: seedRegistry() });
      }),
      defaultTimeout: 10_000,
    });
    await openPaletteSetting(page, "Settings: Your name", "Settings: Your name");
    await page.getByTestId("settings-search").fill("Storybook Studio");
    await page.getByTestId("settings-search-hit").filter({ hasText: "Storybook Studio (per project)" }).first().getByRole("button", { name: /Open/ }).click();
    await page.getByTestId("settings-section-projects").waitFor({ state: "visible" });
    releaseTeams();
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label")?.startsWith("Enable Storybook Studio for "), undefined, { timeout: 5_000 });
    await page.close();

    // Missing non-project target (start-at-login is hidden outside desktop) clears jumpingRef so next section switch resets scroll.
    {
      const { page: missPage } = await openPage({
        url: baseUrl + "/",
        contextOptions: { viewport: { width: 1280, height: 800 } },
        initScript: skinInit("dark"),
        routeHandlers: routes(route => route.fulfill({ json: seedRegistry() })),
        defaultTimeout: 10_000,
      });
      await openPaletteSetting(missPage, "Settings: Your name", "Settings: Your name");
      await missPage.getByTestId("settings-search").fill("Start at login");
      await missPage.getByTestId("settings-search-hit").filter({ hasText: "Start at login" }).first().getByRole("button", { name: /Open/ }).click();
      await missPage.getByTestId("settings-section-about").waitFor({ state: "visible" });
      await missPage.getByTestId("settings-pane").evaluate((el) => { el.scrollTop = 120; });
      await missPage.getByTestId("settings-nav-app").click();
      await missPage.getByTestId("settings-section-app").waitFor({ state: "visible" });
      const scrolled = await missPage.getByTestId("settings-pane").evaluate((el) => el.scrollTop);
      assert.equal(scrolled, 0, "missed jump target does not leave jumpingRef stuck");
      await missPage.close();
    }

    // Empty /api/teams clears jumpingRef when jumping to a Projects target so future jumps/switches are not stuck.
    {
      const { page: emptyPage } = await openPage({
        url: baseUrl + "/",
        contextOptions: { viewport: { width: 1280, height: 800 } },
        initScript: skinInit("dark"),
        routeHandlers: routes(route => route.fulfill({ json: { revision: "rev-empty", teams: [] } })),
        defaultTimeout: 10_000,
      });
      await openPaletteSetting(emptyPage, "Settings: Your name", "Settings: Your name");
      await emptyPage.getByTestId("settings-search").fill("Storybook Studio");
      await emptyPage.getByTestId("settings-search-hit").filter({ hasText: "Storybook Studio (per project)" }).first().getByRole("button", { name: /Open/ }).click();
      await emptyPage.getByTestId("settings-section-projects").waitFor({ state: "visible" });
      await emptyPage.getByTestId("settings-search").fill("Your name");
      await emptyPage.getByTestId("settings-search-hit").filter({ hasText: "Your name" }).first().getByRole("button", { name: /Open/ }).click();
      await emptyPage.waitForFunction(() => document.querySelector('[data-setting-id="user-name"]')?.hasAttribute("data-flash"), undefined, { timeout: 5_000 });
      await emptyPage.close();
    }
  });
});

test("Settings Projects: 390px narrow layout has no sideways scroll in dark and light", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      const { page } = await openPage({
        url: baseUrl + "/",
        contextOptions: { viewport: { width: 390, height: 844 } },
        initScript: skinInit(theme),
        routeHandlers: routes(route => route.fulfill({ json: seedRegistry() })),
        defaultTimeout: 10_000,
      });
      await openPaletteSetting(page, "Settings: Projects", "Settings: Projects");
      const checkNoOverflow = async (label) => {
        const metrics = await page.getByTestId("settings-pane").evaluate(el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
        assert.ok(metrics.scrollWidth <= metrics.clientWidth + 1, `${theme} ${label}: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`);
      };
      await checkNoOverflow("projects-closed");
      await page.getByTestId("project-toggle-0").click();
      await page.getByTestId("project-body-0").waitFor();
      await checkNoOverflow("projects-open");
      const footerMetrics = await page.evaluate(() => {
        const foot = document.querySelector(".settings-embedded .modal-foot");
        const outer = document.querySelector(".settings-home > .modal-foot");
        if (!foot || !outer) return null;
        const fr = foot.getBoundingClientRect();
        const or = outer.getBoundingClientRect();
        const btnHeights = [...foot.querySelectorAll("button")].map(b => Math.round(b.getBoundingClientRect().height));
        const outerBtnHeights = [...outer.querySelectorAll("button")].map(b => Math.round(b.getBoundingClientRect().height));
        const btnTops = [...foot.querySelectorAll("button")].map(b => Math.round(b.getBoundingClientRect().top));
        return {
          h: Math.round(fr.height),
          bottom: Math.round(fr.bottom),
          outerTop: Math.round(or.top),
          outerH: Math.round(or.height),
          btnHeights,
          outerBtnHeights,
          sameRow: new Set(btnTops).size === 1,
        };
      });
      assert.ok(footerMetrics, `${theme}: sticky projects footer present`);
      assert.ok(footerMetrics.sameRow, `${theme}: sticky projects footer buttons stay on one row (${JSON.stringify(footerMetrics)})`);
      assert.ok(footerMetrics.h <= 64, `${theme}: sticky projects footer height ${footerMetrics.h}px <= 64px`);
      assert.ok(footerMetrics.bottom <= footerMetrics.outerTop + 1, `${theme}: sticky projects footer (${footerMetrics.bottom}) does not overlap outer footer (${footerMetrics.outerTop})`);
      assert.ok(footerMetrics.btnHeights.every(h => h >= 44), `${theme}: sticky footer buttons >= 44px (${footerMetrics.btnHeights.join(",")})`);
      assert.ok(footerMetrics.outerBtnHeights.every(h => h >= 44), `${theme}: outer footer buttons >= 44px (${footerMetrics.outerBtnHeights.join(",")})`);
      await page.locator('[data-testid="project-advanced-0"] > summary').click();
      await checkNoOverflow("projects-advanced");
      await page.getByTestId("settings-nav-app").click();
      await checkNoOverflow("app");
      await page.getByTestId("settings-nav-remote").click();
      await checkNoOverflow("remote");
      await page.getByTestId("settings-nav-profiles").click();
      await checkNoOverflow("specialists");
    }
  });
});

test("Settings Projects: Buddy restart legacy 150000 note shows only for exactly 150000", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const reg = seedRegistry();
    reg.teams[0].brainstormRestartTokens = 150_000;
    const { page } = await openPage({
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 1280, height: 800 } },
      initScript: skinInit("dark"),
      routeHandlers: routes(route => route.fulfill({ json: reg })),
      defaultTimeout: 10_000,
    });
    await openPaletteSetting(page, "Settings: Chat size limits", "Settings: Chat size limits");
    const adv = page.getByTestId("project-advanced-0");
    const input = adv.getByLabel("Buddy (planning chat): restart at (tokens)");
    await input.waitFor({ state: "visible" });
    assert.equal(await input.inputValue(), "150000");
    assert.equal(
      (await adv.getByTestId("buddy-restart-legacy-note").innerText()).trim(),
      "150000 is the old default, so VibeSquad uses 250000.",
    );
    await input.fill("200000");
    assert.equal(await adv.getByTestId("buddy-restart-legacy-note").count(), 0, "custom value shows no legacy note");
    await input.fill("250000");
    assert.equal(await adv.getByTestId("buddy-restart-legacy-note").count(), 0, "default 250000 shows no legacy note");
    await input.fill("150000");
    assert.equal(
      (await adv.getByTestId("buddy-restart-legacy-note").innerText()).trim(),
      "150000 is the old default, so VibeSquad uses 250000.",
    );
  });
});
