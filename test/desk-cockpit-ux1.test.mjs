import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const teams = ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })];
const live = 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");';

async function queueSummaryCount(panel) {
  const summary = panel.getByText(/^\d+ chat-only items?$/);
  return await summary.count() ? Number((await summary.first().textContent()).match(/^\d+/)[0]) : 0;
}

test("an existing project opens without a Setup Checklist in a fresh browser", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    let statusRequests = 0;
    const { page } = await openPage({
      url: baseUrl + "/?team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      routeHandlers: [
        teams,
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/runner/events", route => route.fulfill({
          contentType: "text/event-stream", body: 'data: {"kind":"roster","agents":[]}\n\n',
        })],
        ["**/__vibesquad/first-run/status", route => {
          statusRequests++;
          return route.fulfill({ json: { ready: false, providers: [] } });
        }],
      ],
    });
    await page.waitForFunction(() => localStorage.getItem("vibesquad.teams")?.includes("ui-overlap-guard"));
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.firstRunDone")), null);
    assert.equal(await page.getByTestId("first-run-checklist-modal").count(), 0);
    assert.equal(statusRequests, 0);
  });
});

test("the setup checklist tolerates missing and malformed Git results", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    let git;
    const { page } = await openPage({
      url: baseUrl + "/",
      initScript: () => {
        localStorage.setItem("vs.vibeMigratedNormal", "1");
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "fun" }));
      },
      routeHandlers: [teams, ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git } })]],
    });
    await page.getByTestId("sidebar-settings-btn").click({ timeout: 5000 });
    await page.getByTestId("settings-nav-about").click();
    await page.getByRole("button", { name: "Setup Checklist", exact: true }).click();
    const row = page.getByTestId("checklist-row-git");
    await row.getByText("Status unavailable").waitFor({ timeout: 5000 });
    git = { installed: "yes", version: { invalid: true } };
    const checkAgain = page.getByTestId("first-run-check-again-btn");
    const malformed = page.waitForResponse(response => response.url().endsWith("/first-run/status"));
    await checkAgain.click();
    await malformed;
    await row.getByText("Status unavailable").waitFor();
    git = { installed: true, version: "2.47" };
    await checkAgain.click();
    await row.getByText("Installed (2.47)", { exact: false }).waitFor();
    assert.equal(await page.getByTestId("first-run-continue-btn").isEnabled(), true);
  });
});

test("Done recently ignores malformed log payloads and renders valid entries", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const entry = { type: "done", text: "UX audit verified", ts: "2026-12-19T22:00:00Z", agent: "worker" };
    const { page } = await openPage({
      url: baseUrl + "/?view=decisions&focus=1", // Done recently lives on the Decision Desk page only (one-needs-you)
      initScript: live + 'localStorage.setItem("vs.firstRunDone", "1");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: { ...TEAMS_REGISTRY, teams: [
          ...TEAMS_REGISTRY.teams, { ...TEAMS_REGISTRY.teams[0], id: "other", name: "Other", lanes: [] },
        ] } })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/log?*", route => route.fulfill({ json: new URL(route.request().url()).searchParams.get("team") === "vibesquad" ? [entry] : { ok: false } })],
      ],
    });
    // Done recently lives directly inside the One Decide More fold (no second closed fold).
    const moreFold = page.getByTestId("decide-more-fold");
    await moreFold.locator(":scope > summary").click();
    await page.getByTestId("boring-recent-done-head").waitFor({ state: "attached" });
    await page.getByText(entry.text, { exact: true }).waitFor({ state: "attached" });
    assert.equal(await page.getByTestId("root-error").count(), 0);
  });
});

test("station strip offers scroll controls at 1280 and 700px", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&focus=1",
      initScript: live,
      routeHandlers: [teams],
      contextOptions: { viewport: { width: 1280, height: 800 } },
    });
    const strip = page.getByTestId("shell-v2-station-strip");
    const next = page.getByRole("button", { name: "Scroll stations right" });
    const previous = page.getByRole("button", { name: "Scroll stations left" });
    for (const width of [1280, 700]) {
      await page.setViewportSize({ width, height: 800 });
      await strip.evaluate(node => { node.scrollLeft = 0; });
      await next.click({ timeout: 5000 });
      assert.ok(await strip.evaluate(node => node.scrollLeft > 0 && node.getBoundingClientRect().right <= innerWidth));
      await previous.click();
      assert.equal(await strip.evaluate(node => node.scrollLeft), 0);
      await strip.getByRole("button").first().focus();
      await page.keyboard.press("End");
      const last = strip.getByRole("button").last();
      assert.equal(await last.evaluate(node => document.activeElement === node), true);
      assert.ok(await strip.evaluate(node => node.scrollLeft > 0));
    }
  });
});

test("phone Needs you matches desktop and Try retries into an empty state", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    let digestFails = true;
    let useDemoDecisions = true;
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&focus=1&squad=vibesquad",
      initScript: live,
      routeHandlers: [
        teams,
        ["**/__vibesquad/decisions", route => useDemoDecisions
          ? route.fulfill({ status: 503 })
          : route.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/return?*", route => digestFails
          ? route.fulfill({ status: 503 })
          : route.fulfill({ json: { projects: [] } })],
      ],
      defaultTimeout: 8_000,
      contextOptions: { viewport: { width: 1920, height: 1080 } },
    });
    const desktop = page.getByTestId("shell-v2-frame").locator(".shell-v2-decide-count");
    await desktop.waitFor();
    // Wait for the mocked complete empty proposal feed to settle so desktop leaves its in-flight "N+" lower bound.
    await page.waitForFunction(() => /^\d+$/.test(document.querySelector('[data-testid="shell-v2-frame"] .shell-v2-decide-count')?.textContent?.trim() ?? ""));
    const count = await desktop.textContent();
    await page.setViewportSize({ width: 320, height: 780 });
    const phone = page.getByTestId("phone-cockpit");
    const decide = phone.getByRole("tab", { name: /Needs you/ });
    assert.equal(await decide.locator(".shell-v2-decide-count").textContent(), count);
    await decide.click();
    const panel = phone.getByRole("tabpanel", { name: /Needs you/ });
    for (const [kind, ask] of [
      ["yesno", "Make Decision Desk the default Normal landing page?"],
      ["answer", "Which default timeout (ms) should idle worker health checks use?"],
      ["offscreen", "Sign and publish v1.14.2 beta to the desktop updater"],
    ]) {
      await panel.locator(`[data-row-type="${kind}"]`).getByText(ask, { exact: true }).waitFor();
    }
    // One Decide: phone Needs you opens the same One Decide page with the full awake portfolio total and rows.
    const askRows = panel.locator('[data-row-type]:not([data-row-type="waiting-in-chat"]):not([data-row-type="blocked"])');
    const vsPill = page.getByTestId("boring-decision-pill-vibesquad");
    await vsPill.waitFor();
    assert.equal(await askRows.count(), Number(count), "All shows every row matching the Decide count");
    // Toggling the Vibesquad pill off hides its 5 rows; clicking All restores all rows.
    await vsPill.click();
    assert.equal(await askRows.count(), Number(count) - 5, "toggling vibesquad pill off hides its 5 demo rows");
    await page.getByTestId("boring-decision-preset-all").click();
    assert.equal(await askRows.count(), Number(count), "All restores every row matching the Decide count");
    await phone.getByRole("tab", { name: "Try", exact: true }).click();
    await phone.getByText("Playable results are unavailable.", { exact: false }).waitFor();
    digestFails = false;
    await phone.getByRole("button", { name: "Retry", exact: true }).click();
    await phone.getByText("No playable results yet.").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    useDemoDecisions = false;
    const loaded = page.waitForResponse(response => response.url().endsWith("/__vibesquad/decisions"));
    await page.goto(baseUrl + "/?demo=1&riff=1&focus=1&squad=vibesquad");
    await loaded;
    await decide.click();
    // One Decide: with no open logged decisions or chat asks, demo stopped/errored agents are not counted.
    await page.getByTestId("one-decide-count").waitFor();
    assert.equal(await askRows.count(), 0);
    assert.match(await page.getByTestId("one-decide-count").innerText(), /^0 asks need you$/);
    assert.equal(await decide.locator(".shell-v2-decide-count").count(), 0);
  });
});

test("phone Needs you badge counts open asks and project pill counts asks plus waiting proposals", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const project = "vibesquad";
    const decisions = [
      { id: "ny-00000000000000000901", kind: "action", ask: "Review the scratch sweep",
        action: { verb: "sweep-apply", args: { project: "VibeSquad" } } },
      { id: "ny-00000000000000000902", kind: "yesno", ask: "Keep the preview open?" },
    ].map(item => ({ ...item, squad: project, lane: "desk", source: "log", structured: true, ts: Date.now() }));
    const pending = { laneId: "desk", authorizationState: "none", proposal: {
      id: "prop-ux1a0001", title: "Preview build", status: "open", revision: 1,
      promise: { kind: "deliver", direction: "Deploy to Preview", spendingLimit: { maxUsd: 12 } },
    } };
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&focus=1",
      initScript: live,
      contextOptions: { viewport: { width: 320, height: 780 }, isMobile: true, hasTouch: true },
      routeHandlers: [
        teams,
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: decisions } })],
        ["**/__vibesquad/proposals/find?*", route => {
          const query = new URL(route.request().url()).searchParams;
          const items = query.get("teamId") === project ? [pending] : [];
          return route.fulfill({ json: { ok: true, ...(query.has("pending") ? { items } : pending) } });
        }],
      ],
    });
    const phone = page.getByTestId("phone-cockpit");
    const decide = phone.getByRole("tab", { name: /Needs you/ });
    await decide.click();
    const panel = phone.getByRole("tabpanel", { name: /Needs you/ });
    await panel.locator('[data-row-type="action"]').getByText(decisions[0].ask, { exact: true }).waitFor();
    await panel.locator('[data-row-type="yesno"]').getByText(decisions[1].ask, { exact: true }).waitFor();
    const proposals = panel.getByTestId("boring-proposals-waiting-row");
    await proposals.getByText(pending.proposal.title, { exact: true }).waitFor();
    // One Decide R2: badge and project pill share one unified count (2 decisions + 1 waiting proposal = 3); Waiting in chat/Blocked work stay outside.
    const askRows = panel.locator('[data-row-type]:not([data-row-type="waiting-in-chat"]):not([data-row-type="blocked"])');
    const rendered = await askRows.or(proposals).count();
    assert.equal(rendered, 3);
    assert.equal(await decide.locator(".shell-v2-decide-count").textContent(), "3");
    assert.equal(await panel.getByTestId("boring-decision-pill-vibesquad").locator(".boring-decision-pill-count").innerText(), "3");
  });
});
