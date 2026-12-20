import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { Children } from "react";
import { transformSync } from "rolldown/utils";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("the Promise track shows one concept card with no scheduled cards on cold focus load", { skip, timeout: 60_000 }, async t => {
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
    await track.getByRole("heading", { name: "Concept: coming later" }).waitFor();
    await track.getByText("Concept", { exact: true }).waitFor();
    assert.equal(await track.getByTestId("station-concept").count(), 1);
    assert.equal(await track.getByRole("region", { name: "Exploring" }).count(), 0);
    assert.equal(await track.getByTestId("shell-v2-promise-slot").count(), 0);
    assert.ok(await track.evaluate(node => node.scrollWidth <= node.clientWidth));
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.route("**/__vibesquad/scheduler/status", route => route.fulfill({ status: 503 }));
    await page.reload();
    await track.getByText("Could not load Promise progress.").waitFor();
    await track.getByRole("button", { name: "Retry", exact: true }).waitFor();
    assert.equal(await track.getByTestId("station-concept").count(), 0);
  });
});

test("clicking an exploring card toggles aria-pressed with a controlled selection", async () => {
  const moduleUrl = code => `data:text/javascript,${encodeURIComponent(code)}`;
  const src = readFileSync(new URL("../src/ShellV2PromiseTrack.tsx", import.meta.url), "utf8");
  const { code } = transformSync("ShellV2PromiseTrack.tsx", src, { lang: "tsx", jsx: { runtime: "automatic" } });
  const imports = {
    react: moduleUrl(`
      export { Fragment } from ${JSON.stringify(import.meta.resolve("react"))};
      export const useEffect = () => {}, useId = () => "id", useRef = () => ({}),
        useState = value => [value, () => {}], useSyncExternalStore = () => [];
    `),
    "./ProposalApplyCard": moduleUrl("export const ProposalApplyCard = () => null;"),
    "./proposalApplyLogic": moduleUrl("export const capsText = () => '';"),
    "./shellV2Logic": new URL("../src/shellV2Logic.ts", import.meta.url).href,
    "./stations/StationConceptCard": moduleUrl("export const StationConceptCard = () => null;"),
    "./teams": moduleUrl("export const countsAsNeedsYou = () => false, isHiddenLane = () => false;"),
    "./ui": moduleUrl("export const derived = () => ({ views: [] }), subscribeTree = () => {};"),
  };
  const { ShellV2PromiseTrack } = await import(moduleUrl(code.replace(/from "([^"]+)"/g,
    (_match, id) => `from ${JSON.stringify(imports[id] ?? import.meta.resolve(id))}`)));

  let selected = null;
  const renderCard = () => {
    const track = ShellV2PromiseTrack({
      owner: true, project: null, pending: { rows: [] }, feed: { status: { work: [{ workId: "job", project: "studio", lane: "build", state: "queued" }], projects: {} } },
      stages: { studio: { art: { stage: "exploring" } } }, laneLabel: () => "Art",
      selected, setSelected: id => { selected = id; },
    });
    const region = Children.toArray(track.props.children).find(child => child.type === "section");
    return region.props.children[1].props.children[0][0].props.children;
  };

  const card = renderCard();
  assert.equal(card.props["aria-pressed"], false);
  card.props.onClick();
  const pressed = renderCard();
  assert.equal(pressed.props["aria-pressed"], true);
  pressed.props.onClick();
  assert.equal(renderCard().props["aria-pressed"], false);
});
