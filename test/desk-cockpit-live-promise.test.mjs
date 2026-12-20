import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("the Promise track shows real exploring lanes with no scheduled cards on cold focus load", { skip, timeout: 60_000 }, async t => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const lanes = Array.from({ length: 16 }, (_, index) => ({ id: `explore-${index}`, name: `Explore lane ${index}` }));
    const registry = { ...TEAMS_REGISTRY, teams: TEAMS_REGISTRY.teams.map(team => team.id === "vibesquad"
      ? { ...team, lanes: [...team.lanes, ...lanes] } : team) };
    const stages = Object.fromEntries(lanes.map(lane => [lane.id,
      { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false }]));
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");',
      defaultTimeout: 5000,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { projects: {}, work: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { stages: { vibesquad: stages } } })],
        ["**/__vibesquad/return?*", route => route.fulfill({ json: { projects: [] } })],
      ],
    });

    const track = page.getByTestId("shell-v2-track");
    const group = track.getByRole("region", { name: "Exploring" });
    await group.getByRole("button", { name: /@explore-0/ }).waitFor();
    const cards = group.getByRole("button");
    assert.equal(await cards.count(), 8);
    const overflow = group.getByText(/^\+\d+ more$/);
    assert.ok(Number((await overflow.innerText()).match(/\d+/)[0]) >= 8);
    const card = group.getByRole("button", { name: /Explore lane 0.*@explore-0.*Exploring/ });
    await card.waitFor();
    await card.focus();
    assert.equal(await card.evaluate(node => node === document.activeElement), true);
    assert.ok(await track.evaluate(node => node.scrollWidth <= node.clientWidth));
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
});
