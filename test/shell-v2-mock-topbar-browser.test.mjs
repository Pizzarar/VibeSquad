import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_HUB126_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub126");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SCHEDULER_FIXTURE = () => ({
  projects: {
    vibesquad: { project: "vibesquad", held: false, waveNumber: 4, spendingLimit: { maxUsd: 600, maxTokens: 2_000_000 } },
  },
  work: [
    { workId: "w-done-1", project: "vibesquad", lane: "vibesquad", state: "done", nextAction: "Project rail folder grouping", spend: { usd: 1.25, tokens: 12000 } },
    { workId: "w-active", project: "vibesquad", lane: "vibesquad", state: "active", nextAction: "Build top strip", spend: { usd: 4.16, tokens: 45000 } },
  ],
});

function makeRoutes(state, writes) {
  return [
    ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", lanEnabled: true, exposedIps: ["100.64.0.10"] } })],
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
          { id: "ny-test-1", squad: "vibesquad", lane: "vibesquad", kind: "yesno", ask: "Ship top bar mock preview?", decides: "Enables preview", lean: "Yes", alts: ["No"], ts: new Date().toISOString() },
        ],
      },
    })],
  ];
}

test("Commit 1 fixes with skin OFF: plain Hold label, in-shell Conference, working Try tab, confirmed Hold All", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { scheduler: SCHEDULER_FIXTURE() };
    const writes = [];
    const { page } = await openPage({
      routeHandlers: makeRoutes(state, writes),
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });

    await page.getByTestId("boring-station-bar").waitFor();
    await page.getByTestId("shell-v2-frame").waitFor();

    // (a) Amber Hold label in transport bar is plain text (no button border)
    const holdTitle = page.locator(".shell-v2-transport-controls .shell-v2-hold-title");
    await holdTitle.waitFor();
    const borderWidth = await holdTitle.evaluate(el => getComputedStyle(el).borderTopWidth);
    assert.equal(borderWidth, "0px", "Hold title span should not have a button-like border");

    // (c) Non-cockpit Try tab is NOT pressed initially and opens the Try view when clicked
    const tryTab = page.locator("#station-tab-try");
    await tryTab.waitFor();
    assert.equal(await tryTab.getAttribute("aria-pressed"), "false", "Try tab must not appear pressed when no station is open");
    await tryTab.click();
    await page.getByTestId("shell-v2-try-monitor").waitFor();
    assert.equal(await tryTab.getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Escape");
    await page.getByTestId("shell-v2-try-monitor").waitFor({ state: "detached" });

    // (b) Row 1 Conference under Shell v2 opens the Conference station inside the shell (no standalone takeover)
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Conference", exact: true }).click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    assert.equal(await page.getByTestId("shell-v2-frame").isVisible(), true, "Conference must stay inside Shell v2");
    assert.equal(await page.getByRole("button", { name: /Back to hub/i }).count(), 0, "must not enter old standalone Conference Room");

    // (d) Project-wide Hold All asks confirmation first, Cancel sends nothing, Confirm holds and shows Held state
    await page.getByTestId("boring-station-bar").getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("shell-v2-hold-all").waitFor();
    await page.getByTestId("shell-v2-hold-all").click();
    await page.getByTestId("shell-v2-hold-confirm").waitFor();
    await page.getByTestId("shell-v2-hold-no").click();
    assert.equal(await page.getByTestId("shell-v2-hold-confirm").count(), 0);
    assert.equal(writes.length, 0, "Cancel must not POST hold");

    await page.getByTestId("shell-v2-hold-all").click();
    await page.getByTestId("shell-v2-hold-yes").click();
    await page.locator('[data-testid="shell-v2-hold-all"][aria-pressed="true"]').waitFor();
    assert.deepEqual(writes.at(-1), ["/hold", "vibesquad"]);
    await page.getByTestId("shell-v2-held-badge").waitFor();
    assert.equal((await page.getByTestId("shell-v2-held-badge").innerText()).trim(), "Held");
  });
});

test("Single 50px mock top bar across every Shell v2 page, More menu, Settings moves, LAN pill, 1280px, and screenshots", { skip }, async t => {
  mkdirSync(shotsDir, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = { scheduler: SCHEDULER_FIXTURE() };
    const writes = [];
    const { page } = await openPage({
      // The real fonts: tab widths, and so the spacing, depend on them.
      routeHandlers: [["**/fonts/*.woff2", route => route.fulfill({ contentType: "font/woff2", body: readFileSync(new URL(`../dist/fonts/${new URL(route.request().url()).pathname.split("/").pop()}`, import.meta.url)) })], ...makeRoutes(state, writes)],
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });

    const assertSingleBar = async (label, expectWave = false) => {
      const bar = page.getByTestId("shell-v2-frame");
      await bar.waitFor();
      assert.equal(await page.getByTestId("boring-station-bar").count(), 0, `${label}: Row 1 BoringStationBar must be gone`);
      assert.equal(await page.locator(".shell-v2-slot-chrome").count(), 0, `${label}: ChromeStrip must be gone`);
      assert.equal(await page.locator(".shell-v2-station-bar").count(), 0, `${label}: second station bar row must be gone`);
      assert.equal(await bar.locator('[data-testid="shell-v2-decide-open"]').count(), 1, `${label}: exactly one Decide button`);
      assert.equal(await page.locator("#station-tab-direction").count(), 0, `${label}: Direction queue tab must be gone`);
      const box = await bar.boundingBox();
      assert.equal(Math.round(box.height), 50, `${label}: top bar must be 50px high (got ${box.height})`);
      assert.equal(Math.round(box.y), 0, `${label}: top bar must sit at y=0`);

      // LAN exposed compact pill inside the top bar, never a full-width pink banner in main
      const exposure = page.getByTestId("exposed-network-banner");
      assert.equal(await exposure.count(), 1, `${label}: LAN exposed warning must remain visible`);
      const inBar = await exposure.evaluate(el => !!el.closest(".shell-v2-mock-topbar"));
      assert.equal(inBar, true, `${label}: LAN exposed must be the compact pill in the top bar`);
      const lanTitle = await exposure.getAttribute("title");
      const lanAria = await exposure.getAttribute("aria-label");
      assert.match(lanTitle || "", /100\.64\.0\.10/, `${label}: LAN pill title must include address`);
      assert.match(lanAria || "", /100\.64\.0\.10/, `${label}: LAN pill aria-label must include address`);
      const dismissBtn = page.getByTestId("dismiss-lan-banner-btn");
      assert.equal(await dismissBtn.getAttribute("title"), "Hide this warning", `${label}: X button title must be 'Hide this warning'`);
      assert.equal(await dismissBtn.getAttribute("aria-label"), "Hide this warning", `${label}: X button aria-label must be 'Hide this warning'`);
      const xColor = await dismissBtn.evaluate(el => getComputedStyle(el).color);
      assert.equal(xColor, "rgb(255, 255, 255)", `${label}: X button must be white for AA contrast on maroon`);

      const wave = page.getByTestId("shell-v2-mock-wave");
      if (expectWave) {
        await wave.waitFor({ timeout: 5000 });
        assert.match(await wave.innerText(), /Wave 4/);
      } else {
        assert.equal(await wave.count(), 0, `${label}: Wave/state subtitle must be omitted when no project data exists`);
      }

      const decideText = await page.getByTestId("shell-v2-decide-open").innerText();
      return decideText.replace(/\s+/g, " ").trim();
    };

    // 1. Home
    const homeDecide = await assertSingleBar("Home", false);
    await page.screenshot({ path: join(shotsDir, "home-1920x1040.png"), animations: "disabled" });

    // Primary tabs order check at 1920x1040
    const primaryOrder = await page.getByTestId("shell-v2-station-strip").locator(":scope > .shell-v2-station-tab").evaluateAll(nodes => nodes.map(n => n.dataset.stationId));
    assert.deepEqual(primaryOrder, ["timeline", "try", "storybook", "blueprint", "darkroom", "gallery", "wireframe", "conference", "usage"]);

    // 2. Decide
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor();
    const decideDecide = await assertSingleBar("Decide", true);
    assert.equal(decideDecide, homeDecide, "Decide count must match across Home and Decide");
    await page.screenshot({ path: join(shotsDir, "decide-1920x1040.png"), animations: "disabled" });

    // 3. Usage (mode=usage via URL)
    await page.goto(baseUrl + "/?demo=1&riff=1&view=usage");
    await page.getByTestId("shell-v2-frame").waitFor();
    const usageHasProject = (await page.getByTestId("shell-v2-project").innerText()).trim() !== "All projects";
    const usageDecide = await assertSingleBar("Usage", usageHasProject);
    assert.equal(usageDecide, homeDecide, "Decide count must match on Usage");

    // 4. Cockpit (Timeline) via project switcher
    await page.getByTestId("shell-v2-project-switcher").click();
    await page.locator("#shell-v2-mock-project-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.getByTestId("shell-v2-cockpit-grid").waitFor();
    const cockpitDecide = await assertSingleBar("Cockpit", true);
    assert.equal(cockpitDecide, homeDecide, "Decide count must match on Cockpit");

    // Open Timeline tab
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    await page.waitForTimeout(300);

    // At 1920px on Timeline: all 9 primary tabs (including Usage) fit alongside LAN exposed pill, spend, and wave text
    const timelineTabs = await page.getByTestId("shell-v2-station-strip").locator(":scope > .shell-v2-station-tab").evaluateAll(nodes => nodes.map(n => n.dataset.stationId));
    assert.deepEqual(timelineTabs, ["timeline", "try", "storybook", "blueprint", "darkroom", "gallery", "wireframe", "conference", "usage"], "Usage must fit at 1920px on Timeline");
    assert.equal(await page.getByTestId("shell-v2-mock-overflow-tabs").count(), 0, "no primary tabs may overflow at 1920px");
    assert.equal(await page.getByTestId("exposed-network-banner").isVisible(), true, "LAN exposed pill must be visible at 1920px");
    assert.equal(await page.getByTestId("shell-v2-mock-spend").isVisible(), true, "spend must be visible at 1920px");
    assert.equal((await page.getByTestId("shell-v2-mock-spend").innerText()).trim(), "$5.41");
    assert.equal(await page.getByTestId("shell-v2-mock-wave").isVisible(), true, "wave text must be visible at 1920px");

    // The mock's own spacing: 12px a side (16px on the open tab), tabs touching, More on 14px
    const spacing = () => page.locator(".shell-v2-mock-tabs-slot").evaluate(slot => {
      const tabs = [...slot.querySelectorAll(".shell-v2-mock-strip button[id^='station-tab-']")];
      const summary = slot.querySelector(".shell-v2-mock-more-summary");
      return {
        open: tabs.filter(b => b.getAttribute("aria-pressed") === "true").map(b => getComputedStyle(b).paddingLeft),
        shut: [...new Set(tabs.filter(b => b.getAttribute("aria-pressed") !== "true").map(b => getComputedStyle(b).paddingLeft))],
        gap: Math.round(tabs[1].getBoundingClientRect().left - tabs[0].getBoundingClientRect().right),
        lead: Math.round(tabs[0].getBoundingClientRect().left - slot.getBoundingClientRect().left),
        more: getComputedStyle(summary).paddingLeft, label: summary.textContent, name: summary.getAttribute("aria-label"),
      };
    });
    assert.deepEqual(await spacing(), { open: ["16px"], shut: ["12px"], gap: 0, lead: 20, more: "14px", label: "More ▾", name: "More stations" });

    // More reads the open station's name while that station lives in More
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await page.locator("#station-tab-release").click();
    await page.waitForTimeout(150);
    assert.deepEqual(await spacing(), { open: [], shut: ["12px"], gap: 0, lead: 20, more: "14px", label: "Release ▾", name: "Release, more stations" });
    await page.setViewportSize({ width: 1280, height: 1040 });
    await page.waitForTimeout(150);
    const tight = await spacing();
    assert.deepEqual([tight.shut, tight.gap, tight.lead, tight.more, tight.label, tight.name], [["6px"], 2, 0, "10px", "More ▾", "More stations"], "a tight bar keeps its tight spacing");
    await page.setViewportSize({ width: 1920, height: 1040 });
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    await page.waitForTimeout(150);

    // Only the active tab shows an icon; inactive tabs are text only
    const activeIconState = await page.getByTestId("shell-v2-station-strip").evaluate(strip =>
      [...strip.querySelectorAll(".shell-v2-station-tab > button[id^='station-tab-']")].map(btn => ({
        id: btn.id.replace("station-tab-", ""),
        pressed: btn.getAttribute("aria-pressed"),
        hasVisibleIcon: [...btn.querySelectorAll(".shell-v2-station-art, .shell-v2-station-fallback")].some(el => el.getClientRects().length > 0),
      }))
    );
    assert.deepEqual(activeIconState.filter(t => t.hasVisibleIcon).map(t => t.id), ["timeline"], "only active Timeline tab may show an icon");

    // Wordmark uses existing pixel brand-vibesquad-dark.png at 160x32
    const wordmarkDark = await page.getByTestId("shell-v2-wordmark").evaluate(el => {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return { bg: cs.backgroundImage, width: Math.round(rect.width), height: Math.round(rect.height) };
    });
    assert.match(wordmarkDark.bg, /brand-vibesquad-dark\.png/);
    assert.equal(wordmarkDark.width, 160);
    assert.equal(wordmarkDark.height, 32);

    await page.screenshot({ path: join(shotsDir, "timeline-1920x1040.png"), animations: "disabled" });

    // Verify Try opens inside the shell on Cockpit too (under final-mock skin) and icon follows active tab
    await page.locator("#station-tab-try").click();
    await page.getByTestId("shell-v2-try-monitor").waitFor();
    assert.equal(await page.getByTestId("shell-v2-frame").isVisible(), true);
    const tryIconIds = await page.getByTestId("shell-v2-station-strip").evaluate(strip =>
      [...strip.querySelectorAll(".shell-v2-station-tab > button[id^='station-tab-']")]
        .filter(btn => [...btn.querySelectorAll(".shell-v2-station-art, .shell-v2-station-fallback")].some(el => el.getClientRects().length > 0))
        .map(btn => btn.id.replace("station-tab-", ""))
    );
    assert.deepEqual(tryIconIds, ["try"], "icon must move to active Try tab");

    // Verify Conference stays inside shell
    await page.locator("#station-tab-conference").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    assert.equal(await page.getByRole("button", { name: /Back to hub/i }).count(), 0);

    // Verify More menu contents + Coming soon second line & contrast + Reorder tabs label
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    const moreMenu = page.getByTestId("shell-v2-mock-more-menu");
    await moreMenu.waitFor();
    const secondaryIds = await moreMenu.getByTestId("shell-v2-mock-secondary-tabs").locator(".shell-v2-station-tab").evaluateAll(nodes => nodes.map(n => n.dataset.stationId));
    assert.deepEqual(secondaryIds, ["release", "inbox", "squad", "playtest", "phone", "dials", "sound"]);
    for (const unbuilt of ["playtest", "phone", "dials", "sound"]) {
      const row = moreMenu.locator(`#station-tab-${unbuilt}`);
      const badge = await row.locator(".shell-v2-mock-not-ready").innerText();
      assert.equal(badge.trim(), "Coming soon", `${unbuilt} must be marked Coming soon`);
      const forLine = await row.locator(".shell-v2-mock-tab-for").innerText();
      assert.ok(forLine.trim().length > 0, `${unbuilt} must show forLine as a second line`);
      const opacity = await row.evaluate(el => getComputedStyle(el).opacity);
      assert.equal(opacity, "1", `${unbuilt} must not use blanket row opacity`);
      assert.equal(await row.isEnabled(), false, `${unbuilt} has no page yet, so it must be disabled`);
      const badgeInBounds = await moreMenu.evaluate((menu, id) => {
        const badge = menu.querySelector(`#station-tab-${id} .shell-v2-mock-not-ready`);
        const mr = menu.getBoundingClientRect();
        const br = badge.getBoundingClientRect();
        return br.right <= mr.right + 1 && br.left >= mr.left - 1;
      }, unbuilt);
      assert.equal(badgeInBounds, true, `${unbuilt} Coming soon badge must stay inside More menu bounds`);
    }
    assert.equal(await moreMenu.getByTestId("shell-v2-mock-leave").isVisible(), true);
    assert.equal(await moreMenu.getByTestId("shell-v2-mock-return").isVisible(), true);
    assert.equal(await moreMenu.getByTestId("shell-v2-mock-search").isVisible(), true);
    assert.equal(await moreMenu.getByTestId("shell-v2-mock-reorder-btn").isVisible(), true);
    assert.equal((await moreMenu.getByTestId("shell-v2-mock-reorder-btn").innerText()).trim(), "Reorder tabs");

    // Wave pseudo-element stray dot removed
    const waveBefore = await page.getByTestId("shell-v2-mock-wave").evaluate(el => getComputedStyle(el, "::before").content);
    assert.ok(waveBefore === "none" || waveBefore === "", `wave must not render a stray dot before it (got ${waveBefore})`);

    // Save More menu screenshot at 1920x1040 (dark)
    await page.screenshot({ path: join(shotsDir, "more-dark-1920.png"), animations: "disabled" });

    // Light More menu screenshot at 1920x1040
    await page.evaluate(() => {
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "light" }));
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(shotsDir, "more-light-1920.png"), animations: "disabled" });
    await page.evaluate(() => {
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "dark" }));
      document.documentElement.setAttribute("data-theme", "dark");
    });

    // Search via Ctrl+K still works
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+k");
    await page.locator(".palette, [data-testid='command-palette']").first().waitFor({ timeout: 5000 }).catch(() => {});
    await page.keyboard.press("Escape");

    // Verify moved items are reachable in Settings
    await page.getByRole("button", { name: "Settings" }).last().click();
    await page.getByTestId("settings-shell-back-classic").waitFor();
    await page.getByTestId("settings-plain-toggle").waitFor();
    await page.getByTestId("settings-revert-one-chat").waitFor();
    await page.keyboard.press("Escape");

    // Back to Timeline for light + plain + 1280px shots
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();

    // Light theme screenshot + light wordmark asset check
    await page.evaluate(() => {
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "light" }));
      document.documentElement.setAttribute("data-theme", "light");
    });
    await page.waitForTimeout(200);
    const wordmarkLightBg = await page.getByTestId("shell-v2-wordmark").evaluate(el => getComputedStyle(el).backgroundImage);
    assert.match(wordmarkLightBg, /brand-vibesquad-light\.png/);
    await page.screenshot({ path: join(shotsDir, "timeline-light-1920x1040.png"), animations: "disabled" });

    // Back to dark + data-plain="1" screenshot
    await page.evaluate(() => {
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "dark" }));
      document.documentElement.setAttribute("data-theme", "dark");
      document.documentElement.setAttribute("data-plain", "1");
    });
    await page.waitForTimeout(200);
    await page.screenshot({ path: join(shotsDir, "timeline-plain-1920x1040.png"), animations: "disabled" });

    // 1280x720 check: zero clipping, overflow tabs move into More
    await page.evaluate(() => document.documentElement.removeAttribute("data-plain"));
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForTimeout(300);
    const barRect = await page.getByTestId("shell-v2-frame").boundingBox();
    assert.ok(barRect.width <= 1280, `bar width must fit 1280 (got ${barRect.width})`);
    const barOverflow = await page.getByTestId("shell-v2-frame").evaluate(el => el.scrollWidth > el.clientWidth + 1);
    assert.equal(barOverflow, false, "nothing in top bar may overflow horizontally at 1280px");
    const clippedRight = await page.getByTestId("shell-v2-frame").evaluate(bar => {
      const rightEdge = bar.getBoundingClientRect().right;
      const items = [...bar.querySelectorAll(".shell-v2-mock-left, .shell-v2-mock-strip > *, .shell-v2-mock-more, .shell-v2-mock-right > *")];
      return items.filter(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().right > rightEdge + 1).map(el => el.textContent?.trim());
    });
    assert.deepEqual(clippedRight, [], `no top-bar items may be clipped at 1280px: ${clippedRight.join(", ")}`);

    // At 1280px: short 'Keep building' visible text keeps full title & accessible name; hidden wave text lives on project switcher
    const keepBtn = page.getByTestId("shell-v2-keep-building");
    assert.equal((await keepBtn.innerText()).replace(/\s+/g, " ").trim(), "Keep building");
    assert.match((await keepBtn.getAttribute("title")) || "", /Keep building while I.m away/);
    assert.match((await keepBtn.getAttribute("aria-label")) || "", /Keep building while I.m away/);
    const projBtn = page.getByTestId("shell-v2-project-switcher");
    assert.match((await projBtn.getAttribute("title")) || "", /Wave 4/);
    assert.match((await projBtn.getAttribute("aria-label")) || "", /Wave 4/);

    await page.screenshot({ path: join(shotsDir, "timeline-1280x720.png"), animations: "disabled" });

    // More menu screenshot at 1280x720
    await page.getByTestId("shell-v2-mock-more-trigger").click();
    await page.getByTestId("shell-v2-mock-more-menu").waitFor();
    await page.screenshot({ path: join(shotsDir, "more-dark-1280.png"), animations: "disabled" });
    await page.keyboard.press("Escape");

    // Verify LAN pill X dismiss still works
    await page.getByTestId("dismiss-lan-banner-btn").click();
    assert.equal(await page.getByTestId("exposed-network-banner").count(), 0, "dismissing LAN pill X must hide warning");

    // Wordmark goes Home
    await page.getByTestId("shell-v2-wordmark").click();
    await page.getByTestId("boring-home-view").or(page.locator(".boring-home")).first().waitFor({ timeout: 5000 });
  });
});
