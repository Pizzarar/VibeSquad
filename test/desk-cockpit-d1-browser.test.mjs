import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("D-1 uses zoom slots and the existing revision guard, and fits on desktop and phone", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const project = "vibesquad";
    const work = [
      { workId: "a", project, lane: "vibesquad", state: "done", nextAction: "Landed card", spend: { usd: 2 } },
      { workId: "b", project, lane: "vibesquad", state: "active", nextAction: "Active card",
        dispatch: { attempts: [{ profile: "Implement", outcome: "written" }, { profile: "Review", agentId: "reviewer-91" }] } },
    ];
    const item = { laneId: "vibesquad", authorizationState: "none", proposal: {
      id: "prop-91", title: "Proposed card", status: "open", revision: 1,
      promise: { kind: "deliver", direction: "Add the next card", spendingLimit: { maxUsd: 3.5 } },
    } };
    const writes = [];
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { ok: true, work, projects: { vibesquad: {} } } })],
        ["**/__vibesquad/proposals/**", route => {
          const url = new URL(route.request().url());
          if (route.request().method() === "POST") {
            writes.push(route.request().postDataJSON());
            if (writes.length === 1) {
              item.proposal.revision = 2;
              return route.fulfill({ status: 409, json: { ok: false, error: "Revision changed" } });
            }
            item.authorizationState = "authorized";
            return route.fulfill({ json: { ok: true } });
          }
          return route.fulfill({ json: url.searchParams.has("pending") ? { ok: true, items: item.authorizationState === "authorized" ? [] : [item] } : { ok: true, ...item } });
        }],
      ],
    });
    const station = page.getByTestId("boring-station-bar");
    await station.getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator("#station-projects-list").getByRole("button", { name: "VibeSquad", exact: true }).click();
    await page.locator("#station-tab-usage").click();
    const track = page.getByRole("complementary", { name: "Promise track" });
    const active = track.getByRole("button", { name: /^Active card/ });
    await track.locator('[data-open] button[aria-label^="Active card"]').waitFor();
    assert.equal(await active.getAttribute("aria-expanded"), "true");
    assert.equal(await track.getByText("reviewer-91").count(), 1);
    assert.equal(await track.getByText("Wave —").count(), 1);
    assert.equal(await track.getByText("Per-agent spend unavailable").count(), 0);
    const bounds = await track.boundingBox();
    assert.equal(bounds.width, 304);
    assert.ok(bounds.x + bounds.width <= (await page.locator(".shell-v2-cockpit-center").boundingBox()).x);
    const proposed = track.getByRole("button", { name: /^Proposed card/ });
    await proposed.click();
    assert.equal(await active.getAttribute("aria-expanded"), "false");
    assert.equal(await proposed.getAttribute("aria-expanded"), "true");
    await track.getByRole("button", { name: "Approve Promise" }).click();
    const dialog = page.getByRole("dialog", { name: "Approve Promise" });
    const apply = dialog.getByTestId("proposal-apply-btn");
    await apply.waitFor();
    assert.equal(writes.length, 0);
    await page.clock.install();
    await apply.click();
    await dialog.getByTestId("proposal-apply-undo").click();
    await page.clock.runFor(8100);
    assert.equal(writes.length, 0);
    await apply.click();
    await page.clock.runFor(8100);
    await dialog.getByText("Revision changed", { exact: true }).waitFor();
    assert.equal(writes.length, 1);
    await dialog.getByTestId("proposal-apply-review").waitFor();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await track.getByRole("button", { name: "Approve Promise" }).click();
    const retry = dialog.getByRole("button", { name: /Apply · prop-91 r2/ });
    await retry.evaluate(button => { button.click(); button.click(); });
    await page.clock.runFor(8100);
    await dialog.getByRole("status").filter({ hasText: "Authorized r2 ✓" }).waitFor();
    await proposed.waitFor({ state: "detached" });
    assert.equal(writes.length, 2);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.setViewportSize({ width: 320, height: 780 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await track.count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});
