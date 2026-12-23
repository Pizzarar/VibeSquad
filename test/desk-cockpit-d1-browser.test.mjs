import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("D-1 cockpit has no Promise track column and fits on desktop and phone (Approve, undo and the revision guard: desk-promise-track-removal-browser)", { skip }, async t => {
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
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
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
    await page.getByTestId("shell-v2-station-panel").waitFor();
    assert.equal(await track.count(), 0, "no Promise track column (removed 12-22)");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 320, height: 780 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await track.count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});
