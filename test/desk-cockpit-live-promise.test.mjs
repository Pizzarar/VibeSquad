import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { Children } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("the Promise track shows live lanes with no scheduled cards on cold focus load", { skip, timeout: 60_000 }, async t => {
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
    await track.getByText("Live", { exact: true }).waitFor();
    assert.equal(await track.getByTestId("station-concept").count(), 0);
    const rows = track.getByTestId("shell-v2-live-lane");
    const states = await rows.evaluateAll(nodes => nodes.map(node => node.dataset.state));
    const urgency = ["Needs you", "Running", "Error", "Idle"];
    assert.ok(states.includes("Needs you") && states.includes("Running") && states.includes("Idle"));
    assert.deepEqual(states, [...states].sort((a, b) => urgency.indexOf(a) - urgency.indexOf(b)));
    const build = rows.filter({ hasText: /ui.bo/i }).first();
    await build.getByText(/ord9/i).waitFor();
    await build.getByText(/workers? in flight/).waitFor();
    await track.getByText(/PASS step4 team actions/).waitFor();
    const first = rows.first().getByRole("button");
    const last = rows.last().getByRole("button");
    await first.focus();
    await first.press("End");
    assert.ok(await last.evaluate(node => node === document.activeElement));
    await last.press("Home");
    await first.press("ArrowDown");
    const second = rows.nth(1).getByRole("button");
    assert.ok(await second.evaluate(node => node === document.activeElement));
    await second.press("ArrowUp");
    assert.ok(await first.evaluate(node => node === document.activeElement));
    await build.getByRole("button").click();
    await build.getByText(/overlap guard/).waitFor();
    assert.equal(await build.getByRole("button").getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByTestId("shell-v2-inspector-lane").getAttribute("data-lane-id"), "ui-bois");
    await build.getByRole("button").click();
    assert.equal(await build.getByRole("button").getAttribute("aria-pressed"), "false");
    assert.equal(await track.getByRole("region", { name: "Exploring" }).count(), 0);
    assert.equal(await track.getByTestId("shell-v2-promise-slot").count(), 0);
    assert.ok(await track.evaluate(node => node.scrollWidth <= node.clientWidth));
    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.route("**/__vibesquad/scheduler/status", route => route.fulfill({ status: 503 }));
    await page.reload();
    await track.getByText("Live", { exact: true }).waitFor();
    assert.equal(await track.getByTestId("station-concept").count(), 0);

  });
});

async function loadPromiseTrack() {
  const moduleUrl = code => `data:text/javascript,${encodeURIComponent(code)}`;
  const src = readFileSync(new URL("../src/ShellV2PromiseTrack.tsx", import.meta.url), "utf8");
  const { code } = transformSync("ShellV2PromiseTrack.tsx", src, { lang: "tsx", jsx: { runtime: "automatic" } });
  const imports = {
    react: moduleUrl(`
      export { Fragment } from ${JSON.stringify(import.meta.resolve("react"))};
      export const useEffect = () => {}, useId = () => "id", useRef = () => ({}),
        useState = value => [value, () => {}], useSyncExternalStore = () => [];
    `),
    "./identity": moduleUrl("export const agentDisplayName = agent => agent.title;"),
    "./ProposalApplyCard": moduleUrl("export const ProposalApplyCard = () => null;"),
    "./proposalApplyLogic": moduleUrl("export const capsText = () => '';"),
    "./shellV2Logic": new URL("../src/shellV2Logic.ts", import.meta.url).href,
    "./stations/StationConceptCard": moduleUrl("export const StationConceptCard = () => null;"),
    "./teams": moduleUrl("export const countsAsNeedsYou = () => false, isHiddenLane = (_team, lane) => lane.hidden === true, isHubLane = () => false, UNASSIGNED = { id: \"_unassigned\" };"),
    "./ui": moduleUrl("export const derived = () => ({ views: [] }), subscribeTree = () => {};"),
  };
  const { ShellV2PromiseTrack } = await import(moduleUrl(code.replace(/from "([^"]+)"/g,
    (_match, id) => `from ${JSON.stringify(imports[id] ?? import.meta.resolve(id))}`)));
  return ShellV2PromiseTrack;
}

test("clicking an exploring card toggles aria-pressed with a controlled selection", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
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

test("live activity is project-scoped and yields to scheduled or pending slots", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const lead = { kind: "lead", agent: { title: "Lead 9", labels: { job: "Ship preview" }, status: "running" } };
  const archived = { kind: "worker", agent: { status: "running", archivedAt: "2026-12-20" } };
  const retired = { kind: "old-lead", agent: { status: "running" } };
  const lanes = [
    { lane: { id: "build" }, lead, members: [lead, archived, retired] },
    { lane: { id: "broken" }, members: [{ kind: "worker", agent: { status: "error" } }] },
    { lane: { id: "secret", hidden: true }, members: [] },
    { lane: { id: "removed", state: "removed" }, members: [] },
  ];
  const props = {
    owner: true, project: null, pending: { rows: [] }, projectLabel: id => id,
    feed: { status: { projects: {}, work: [] } }, laneLabel: (_project, lane) => lane,
    awakeViews: [{ team: { id: "studio", lanes: lanes.map(({ lane }) => lane) }, lanes }],
    projectLogs: {
      studio: [
        { lane: "build", ts: "2026-12-20T17:12:00Z", type: "metric", text: "Telemetry" },
        { lane: "build", ts: "2026-12-20T17:11:00Z", type: "needs-you", text: "Push approval needed" },
        { lane: "build", ts: "2026-12-20T17:10:00Z", type: "done", text: "Old activity" },
      ],
      elsewhere: [{ lane: "build", ts: "2026-12-20T17:13:00Z", text: "Other project activity" }],
    },
  };
  const render = overrides => renderToStaticMarkup(ShellV2PromiseTrack({ ...props, ...overrides }));
  const live = render();
  assert.match(live, /Lead 9 · Ship preview/);
  assert.match(live, /Push approval needed/);
  assert.match(live, /data-state="Error"/);
  assert.doesNotMatch(live, /Telemetry|Old activity|Other project activity|secret|removed|workers? in flight/);

  const scheduled = render({ feed: { status: { projects: {}, work: [
    { project: "studio", lane: "build", workId: "scheduled-preview", state: "queued", nextAction: "Scheduled preview" },
  ] } } });
  assert.match(scheduled, /shell-v2-promise-slot.*Scheduled preview/);
  assert.doesNotMatch(scheduled, /shell-v2-live-lane/);
  const pending = render({ pending: { rows: [
    { teamId: "studio", laneId: "build", proposal: { id: "p1", status: "open", promise: {}, title: "Pending preview" } },
  ] } });
  assert.match(pending, /shell-v2-promise-slot.*Pending preview/);
  assert.doesNotMatch(pending, /shell-v2-live-lane/);

  const readOnly = render({ owner: false, feed: { error: true } });
  assert.match(readOnly, /Promise progress is shown to the owner\./);
  assert.doesNotMatch(readOnly, /Retry|Push approval|shell-v2-live-lane/);
});

test("live activity matches the latest lane log under its registered @code", async () => {
  const ShellV2PromiseTrack = await loadPromiseTrack();
  const lane = { id: "build", aliases: ["builder"], code: "@bld" };
  const markup = renderToStaticMarkup(ShellV2PromiseTrack({
    owner: true, project: null, pending: { rows: [] }, feed: {}, laneLabel: () => "Build",
    awakeViews: [{ team: { id: "studio", lanes: [lane] }, lanes: [{ lane: { id: lane.id }, members: [] }] }],
    projectLogs: { studio: [
      { lane: "@BLD", ts: "2026-12-20T17:12:00Z", text: "Latest handle activity" },
      { lane: "build", ts: "2026-12-20T17:11:00Z", text: "Older id activity" },
      { lane: "builder", ts: "2026-12-20T17:10:00Z", text: "Older alias activity" },
    ] },
  }));
  assert.match(markup, /Latest handle activity/);
  assert.doesNotMatch(markup, /Older (id|alias) activity/);
});
