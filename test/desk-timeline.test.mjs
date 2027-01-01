import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { transformSync } from "rolldown/utils";
import { stationTabs } from "../src/stations/catalog.ts";
import {
  browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession,
} from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const browserSkip = browserSkipReason({ pw, exe });
const shotsDir = process.env.TIMELINE_SHOTS_DIR;
const shotsOut = process.env.T2B_SHOTS_DIR;
const mockPath = process.env.TIMELINE_MOCK_PATH;

async function loadTimelineModule() {
  const moduleUrl = code => `data:text/javascript,${encodeURIComponent(code)}`;
  const empty = moduleUrl("export {};");
  const source = readFileSync(new URL("../src/ShellV2Timeline.tsx", import.meta.url), "utf8");
  const { code } = transformSync("ShellV2Timeline.tsx", source, { lang: "tsx", jsx: { runtime: "automatic" } });
  const imports = {
    react: import.meta.resolve("react"),
    "react/jsx-runtime": import.meta.resolve("react/jsx-runtime"),
    "./boringBusts": moduleUrl('export const bustUrl = role => `/ui/busts/${role}.png`;'),
    "./demoFlag": moduleUrl("export const DEMO = false, isDemoFloorSupervision = () => false;"),
    "./floorSupervisionDemo": moduleUrl("export const DEMO_FLOOR_SUPERVISION_PROJECT = 'vibesquad', demoFloorSupervisionData = () => ({ status: null, promises: [], agents: [] });"),
    "./drafts": moduleUrl("export const clearDraft = () => {}, getDraft = () => '', setDraft = () => {};"),
    "./prefillOverlordChat": moduleUrl("export const focusOneChat = () => {}; export const prefillOverlordChat = () => {};"),
    "./panes": moduleUrl('export const openAgent = () => {}, featureTabId = (key) => `feature:${key}`;'),
    "./paseo": moduleUrl("export const sendMessage = async () => {};"),
    "./ShellV2PromiseTrack": moduleUrl("export const ApprovalDialog = () => null, usePendingPromises = () => ({ rows: [] });"),
    "./shellV2BugsHits": moduleUrl("export const fetchBugsHits = async () => ({ hits: [], more: 0 }), subscribeBugsHits = () => () => {};"),
    "./shellV2Stamp": new URL("../src/shellV2Stamp.ts", import.meta.url).href,
    "./ShellV2Weird": moduleUrl("export const StampRow = () => null;"),
    "./shellV2Logic": new URL("../src/shellV2Logic.ts", import.meta.url).href,
    "./useSkin": moduleUrl("export const useSkin = () => false;"), // the old look, which these tests cover
    "./TimelineBoardView": moduleUrl("export const TimelineBoardView = () => null;"),
    "./FeatureTimelineView": moduleUrl("export const FeatureTimelineView = () => null;"),
    "./FeatureGantt": moduleUrl("export const FeatureGantt = () => null;"),
    "./FloorView": moduleUrl("export const FloorView = () => null;"),
    "./TimelinePromiseViews": moduleUrl("export const PromiseViewSwitch = () => null, TimelinePromisePlaceholder = () => null, TimelinePromiseView = () => null;"),
    "./timelinePromiseLogic": new URL("../src/timelinePromiseLogic.ts", import.meta.url).href,
    "./featureTimelineLogic": new URL("../src/featureTimelineLogic.ts", import.meta.url).href,
    "./featureTimelineTiming": new URL("../src/featureTimelineTiming.ts", import.meta.url).href,
    "./IdeaInbox": moduleUrl("export const useInboxCards = () => [];"),
    "./decideLink": moduleUrl("export const openDecideAt = () => {};"),
    "./BoringDecisionDesk": moduleUrl("export const useOpenDecisions = () => [];"),
    "./attentionItems": new URL("../src/attentionItems.ts", import.meta.url).href,
    "./timelineBoardLayout": new URL("../src/timelineBoardLayout.ts", import.meta.url).href,
    "./workingSignalLogic": new URL("../src/workingSignalLogic.ts", import.meta.url).href,
    "./tabReturn": new URL("../src/tabReturn.ts", import.meta.url).href,
    "./timelineBoardLogic": new URL("../src/timelineBoardLogic.ts", import.meta.url).href,
    "./proposalsWaiting": new URL("../src/proposalsWaiting.ts", import.meta.url).href,
    "./skyZonesLogic": moduleUrl("export const skyZonesFor = () => ({ overlord: {} });"),
    "./stations/project": moduleUrl("export const useStationProject = () => undefined;"),
    "./teams": moduleUrl("export const countsAsNeedsYou = member => !!member.attention, isHiddenLane = (_team, lane) => lane.hidden === true;"),
    "./userName": moduleUrl("export const useDeviceRole = () => 'owner', useLocalReadOnly = () => false;"),
    "./shellV2Timeline.css": empty,
    "./WorkingSignal": moduleUrl("export const WorkingSignal = () => null, useRunnerLink = () => 'up', UnknownNote = ({ text }) => text, reportStationSchedulerFresh = () => {}, useStationSchedulerFresh = () => true;"),
  };
  const rewritten = code.replace(/from "([^"]+)"/g, (_match, id) => `from ${JSON.stringify(imports[id] ?? import.meta.resolve(id))}`)
    .replace(/import "([^"]+)";/g, (_match, id) => `import ${JSON.stringify(imports[id] ?? import.meta.resolve(id))};`);
  return import(moduleUrl(rewritten));
}

const work = [
  { workId: "dock", state: "done", waveNumber: 1, nextAction: "Docked panes", lane: "shell" },
  { workId: "rail", state: "done", waveNumber: 2, nextAction: "Project rail", lane: "shell", dependencies: ["dock"] },
  { workId: "timeline", state: "active", waveNumber: 3, nextAction: "Timeline page", lane: "shell", dependencies: ["rail"],
    dispatch: { attempts: [{ agentId: "worker-1", profile: "Implement", outcome: "written" }, { agentId: "worker-1", profile: "Implement" }] },
    spend: { usd: 1.25, tokens: 8200 }, spendingLimit: { maxUsd: 3 } },
  { workId: "links", state: "queued", waveNumber: 4, nextAction: "Dependency links", lane: "track", dependencies: ["timeline"] },
  { workId: "blocked-preview", state: "queued", waveNumber: 3, nextAction: "Preview gate", lane: "try", dependencies: ["timeline"] },
  { workId: "replan", state: "queued", waveNumber: 6, nextAction: "Wave replan", lane: "track" },
  { workId: "finished", state: "done", waveNumber: 1, nextAction: "Finished space card", lane: "complete" },
].map(item => ({ project: "vibesquad", ...item }));
const proposal = {
  laneId: "track", authorizationState: "none", proposal: {
    id: "light-theme", title: "Light theme", status: "open", revision: 1,
    promise: { kind: "deliver", direction: "Apply semantic theme tokens", spendingLimit: { maxUsd: 2 } },
  },
};
const registry = {
  ...TEAMS_REGISTRY,
  teams: TEAMS_REGISTRY.teams.map(team => team.id === "vibesquad" ? {
    ...team,
    lanes: [...team.lanes,
      { id: "shell", name: "Cockpit shell" }, { id: "track", name: "Promise track" },
      { id: "try", name: "Try" }, { id: "complete", name: "Complete space" }],
  } : team),
};
const statusBody = { projects: { vibesquad: { waveNumber: 3, kickoffCount: 3 } }, work };
const timelineRoutes = [
  ["**/api/teams", route => route.fulfill({ json: registry })],
  ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: statusBody })],
  ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: new URL(route.request().url()).searchParams.has("pending")
    ? { ok: true, items: [proposal] } : { ok: true, ...proposal } })],
  ["**/__vibesquad/inbox?teamId=vibesquad", route => route.fulfill({ json: { ok: true, cards: [{
    id: "timeline-hit", teamId: "vibesquad", intent: "apply", source: "owner-playtest",
    text: "[Owner playtest]\nTimeline page drops connector", createdAt: "2026-12-20T20:00:00Z",
    telemetry: { versionId: "timeline-preview" },
  }] } })],
];

async function openTimeline(openPage, baseUrl, options = {}) {
  const { page } = await openPage({
    url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Atimeline",
    contextOptions: { viewport: options.viewport ?? { width: 1920, height: 1080 }, colorScheme: options.theme ?? "dark" },
    initScript: options.initScript ?? 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.view.v1", "waves"); localStorage.setItem("vs.timeline.promiseView.v2", "waves");',
    routeHandlers: options.routes ?? timelineRoutes,
    defaultTimeout: 10_000,
  });
  const station = page.getByTestId("shell-v2-timeline");
  await station.waitFor();
  await station.locator('[data-timeline-card="work:timeline"]').waitFor();
  return { page, station };
}

test("Timeline derives waves, dependencies, lenses and empty/error-safe storage from live shapes", async () => {
  const {
    buildTimelineModel, readTimelineWaveOverrides, timelineLiveAgents, timelineDependencies, timelineLensMatch,
    timelineSpaceActivity, timelineUnblocks,
  } = await loadTimelineModule();
  const model = buildTimelineModel({ status: statusBody, projectId: "vibesquad", pending: [{ ...proposal, teamId: "vibesquad" }], views: [], hits: [{
    id: "h1", title: "Timeline page drops connector", buildTag: "preview", createdAt: "2026-12-20T20:00:00Z",
  }] });
  const timeline = model.cards.find(card => card.id === "work:timeline");
  const links = model.cards.find(card => card.id === "work:links");
  const blocked = model.cards.find(card => card.id === "work:blocked-preview");
  const later = model.cards.find(card => card.id === "work:replan");
  assert.equal(timeline.wave, "now");
  assert.equal(timeline.progress, 73);
  assert.equal(timeline.hits.length, 1);
  assert.equal(links.wave, "next");
  assert.equal(later.wave, "later");
  assert.equal(blocked.blocked, true, "Now work with an unfinished prerequisite is blocked");
  assert.deepEqual(timelineDependencies(links, model.cards).map(card => card.id), ["work:timeline"]);
  assert.ok(timelineUnblocks(timeline, model.cards).some(card => card.id === "work:links"));
  assert.equal(timelineLensMatch("issues", timeline), true);
  assert.equal(timelineLensMatch("blocked", blocked), true);
  assert.equal(timelineLensMatch("planned", links), true);
  assert.equal(timelineLensMatch("needs", model.cards.find(card => card.slot.state === "proposed")), true);
  // worker-1 has an open dispatch attempt but no roster (this model has no views): nobody is confirmed running, so the lane is not building.
  assert.equal(timelineSpaceActivity(model.spaces.find(space => space.id === "shell")).label, "Idle");
  assert.equal(timelineSpaceActivity(model.spaces.find(space => space.id === "track")).state, "needs");
  assert.equal(timelineSpaceActivity(model.spaces.find(space => space.id === "try")).state, "blocked");

  const quiet = buildTimelineModel({
    status: { ...statusBody, work: work.map(item => item.workId === "timeline" ? {
      ...item, dispatch: { attempts: [{ agentId: "worker-1", profile: "Implement", outcome: "passed" }] },
    } : item) },
    projectId: "vibesquad", pending: [], views: [],
  });
  assert.equal(quiet.cards.find(card => card.id === "work:timeline").status, "queued", "A scheduler-only active row (no running agent) is queued for build, never building");
  assert.equal(quiet.pulse.building, 0, "No live dispatch means no active building pulse");
  assert.equal(timelineSpaceActivity(quiet.spaces.find(space => space.id === "shell")).state, "idle");

  // Pulse counts distinct agent ids by role: workers build, a running lead or Buddy is only "working" (idea-3147).
  const sp = (id, over = {}) => ({ id, name: id, cards: [], needsYou: [], needsCount: 0, lead: null, ...over });
  const cardless = { pulse: { building: 2, working: 1 }, spaces: [sp("desk", { buildingAgents: ["w1", "w2"] }),
    sp("lead-only", { workingAgents: ["l1"] }), sp("idle")] };
  assert.equal(timelineSpaceActivity(cardless.spaces[0]).state, "building");
  assert.equal(timelineSpaceActivity(cardless.spaces[0]).label, "2 building");
  assert.deepEqual([timelineSpaceActivity(cardless.spaces[1]).state, timelineSpaceActivity(cardless.spaces[1]).label], ["working", "Working"]);
  assert.equal(timelineSpaceActivity(cardless.spaces[1]).building, 0);
  assert.equal(timelineSpaceActivity(cardless.spaces[2]).state, "idle");
  assert.equal(timelineLiveAgents(cardless), 2);

  // From a roster: lead-only lane is working, a worker lane builds, one agent named by a card and listed in the roster counts once.
  const ag = (id, over = {}) => ({ id, status: "running", title: id, labels: {}, ...over });
  const mem = (a, over = {}) => ({ agent: a, kind: "worker", agentType: "implement", attention: null, ...over });
  const rosterView = { team: { id: "vibesquad", lanes: [{ id: "a" }, { id: "b" }, { id: "c" }] }, lanes: [
    { lane: { id: "a", name: "a" }, members: [mem(ag("lead-a"), { kind: "lead", agentType: "lead" })] },
    { lane: { id: "b", name: "b" }, members: [mem(ag("w-b")), mem(ag("buddy-b"), { kind: "brainstorm" })] },
    { lane: { id: "c", name: "c" }, members: [mem(ag("w-c"))] }] };
  const rosterStatus = { projects: {}, work: [
    { workId: "k1", project: "vibesquad", lane: "b", state: "active", nextAction: "K1", dispatch: { attempts: [{ agentId: "w-b", profile: "Implement" }] } },
    { workId: "k2", project: "vibesquad", lane: "c", state: "active", nextAction: "K2", dispatch: { attempts: [{ agentId: "w-b", profile: "Implement" }] } },
    { workId: "k3", project: "vibesquad", lane: "c", state: "active", nextAction: "K3", dispatch: { attempts: [{ agentId: "ghost", profile: "Implement" }] } }] };
  const live = buildTimelineModel({ status: rosterStatus, projectId: "vibesquad", pending: [], views: [rosterView] });
  const act = id => timelineSpaceActivity(live.spaces.find(space => space.id === id));
  assert.deepEqual([act("a").state, act("a").label], ["working", "Working"], "a running lead alone is not building");
  assert.equal(live.pulse.building, 2, "roster w-b (named by two cards) and w-c; the card-named ghost is not in the roster, so not counted");
  assert.equal(live.pulse.working, 2, "lead and Buddy are working, not building");
  assert.equal(timelineLiveAgents(live), 2);
  // A card that names one agent while the roster shows another in that lane: both count.
  const split = buildTimelineModel({ status: { projects: {}, work: [{ workId: "k9", project: "vibesquad", lane: "c", state: "active", nextAction: "K9",
    dispatch: { attempts: [{ agentId: "elsewhere", profile: "Implement" }] } }] }, projectId: "vibesquad", pending: [], views: [rosterView] });
  assert.equal(split.pulse.building, 2, "roster w-b and w-c; the agent only named by a card is not counted");

  const replanned = buildTimelineModel({ status: statusBody, projectId: "vibesquad", pending: [], views: [], overrides: { "work:links": "now", "work:timeline": "later" } });
  assert.equal(replanned.cards.find(card => card.id === "work:links").wave, "now");
  assert.equal(replanned.cards.find(card => card.id === "work:timeline").wave, "now", "Active work cannot be replanned away from Now");
  assert.equal(replanned.cards.find(card => card.id === "work:links").blocked, true);

  const empty = buildTimelineModel({ status: null, projectId: "vibesquad", pending: [], views: [] });
  assert.deepEqual(empty.cards, []);
  assert.deepEqual(empty.spaces, []);
  assert.deepEqual(readTimelineWaveOverrides({ getItem: () => "not json" }, "vibesquad"), {});
  assert.deepEqual(readTimelineWaveOverrides({ getItem: () => JSON.stringify({ "work:a": "next", "work:b": "shipped", "work:c": 4 }) }, "VibeSquad"), { "work:a": "next" });
});

test("Timeline registration is a scoped station with no shell/track/rail overlap", () => {
  assert.deepEqual(stationTabs.slice(0, 4).map(tab => tab.id), ["try", "timeline", "storybook", "blueprint"]);
  assert.equal(stationTabs.find(tab => tab.id === "timeline").n, 16);
  const descriptor = readFileSync(new URL("../src/stations/timeline.ts", import.meta.url), "utf8");
  const builtins = readFileSync(new URL("../src/stations/builtins.ts", import.meta.url), "utf8");
  const source = readFileSync(new URL("../src/ShellV2Timeline.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/shellV2Timeline.css", import.meta.url), "utf8");
  assert.match(descriptor, /export const timelineStation: StationDescriptor/);
  assert.match(builtins, /timelineStation/);
  assert.doesNotMatch(source, /boring\.css|ShellV2ProjectRail|BoringShellV2|ShellV2TransportBar/);
  assert.doesNotMatch(source, /Fake data|seedCards|Docked panes|Timeline page drops connector/);
  assert.match(css, /\.tl-links \{[^}]*pointer-events: none/);
  assert.match(css, /grid-template-columns: minmax\(0, 1fr\) 318px/);
  assert.match(css, /\.tl-top \{[^}]*min-height: 52px/);
  assert.match(css, /--tl-sky: #6cc4ff/);
  assert.match(css, /html\[data-theme="light"\] \.shell-v2-timeline \{[^}]*--tl-sky: #0b6aa8/);
});

test("Timeline Go to Decide routes through openDecideAt and resolves the matching ask", async () => {
  const { resolveTimelineDecideTarget } = await loadTimelineModule();
  const source = readFileSync(new URL("../src/ShellV2Timeline.tsx", import.meta.url), "utf8");
  assert.match(source, /import \{ openDecideAt \} from "\.\/decideLink";/);
  assert.doesNotMatch(source, /NEEDS_CHIP_OPEN_EVENT|shellV2NeedsChip/);
  const base = {
    project: "vibesquad",
    openDecisions: [
      { id: "dec-1", squad: "VibeSquad", asker: { id: "agent-a", title: "Lead", live: true } },
      { id: "dec-other", squad: "other-proj", askerId: "agent-b" },
    ],
    pending: [{ teamId: "VibeSquad", laneId: "track", proposal: { id: "light-theme" } }],
    work: [
      { workId: "w-blocked", project: "vibesquad", state: "blocked" },
      { workId: "w-held", project: "vibesquad", state: "held" },
    ],
    view: {
      team: { id: "vibesquad" },
      members: [
        { agent: { id: "agent-perm", status: "running", labels: {}, pendingPermissions: [{ id: "p1" }] }, attention: { tone: "permission", reason: "Approve" } },
        { agent: { id: "agent-err", status: "error", labels: {} }, attention: { tone: "error", reason: "Crashed" } },
      ],
    },
    now: 1000,
  };
  assert.equal(resolveTimelineDecideTarget({ key: "proposal:vibesquad:track:light-theme" }, base), "proposal:vibesquad:track:light-theme");
  assert.equal(resolveTimelineDecideTarget({ key: "proposal:vibesquad:track:missing" }, base), undefined);
  assert.equal(resolveTimelineDecideTarget({ askId: "agent-a", key: "work:w1", agentIds: ["agent-a"] }, base), "dec-1");
  assert.equal(resolveTimelineDecideTarget({ askId: "agent-b", key: "work:w2", agentIds: ["agent-b"] }, base), undefined, "other-project decision is ignored");
  assert.equal(resolveTimelineDecideTarget({ askId: "agent-perm", key: "work:w3", agentIds: ["agent-perm"] }, base), "attention:agent-perm");
  assert.equal(resolveTimelineDecideTarget({ askId: "agent-err", key: "work:w4", agentIds: ["agent-err"] }, base), undefined, "error attention items are not Waiting in chat");
  assert.equal(resolveTimelineDecideTarget({ key: "work:w-blocked" }, base), "blocked:w-blocked");
  assert.equal(resolveTimelineDecideTarget({ key: "work:w-held" }, base), "held:w-held");
  assert.equal(resolveTimelineDecideTarget(undefined, base), undefined);
});

test("Timeline lenses, elastic focus, inspector selection, local replan and Undo work live", { skip: browserSkip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, station } = await openTimeline(openPage, baseUrl);
    assert.equal(await station.locator(".tl-lens").count(), 7);
    // Demo roster: 10 running workers (9 in vibesquad + 1 in ui-bois). worker-1 is only in the dispatch fixture with no running roster entry, so it is not counted.
    assert.equal(await station.locator(".tl-build-pulse").innerText(), "10 agents building");
    assert.equal(await station.locator(".tl-build-pulse").getAttribute("data-active"), "true");
    assert.equal(await station.locator('[data-space-row="shell"] .tl-space-activity').innerText(), "Idle", "worker-1 is only named by an open attempt, not running in the roster");
    // riffbot has only a running Buddy and lead: working, not building.
    assert.equal(await station.locator('[data-space-row="riffbot"] .tl-space-activity').innerText(), "Working");
    assert.equal(await station.locator('[data-space-row="riffbot"] .tl-space-activity').getAttribute("data-activity"), "working");
    assert.equal(await station.locator('[data-space-row="ui-bois"] .tl-space-activity').innerText(), "1 building");
    for (const idle of ["art-direction", "runner-pilot", "wiki"]) assert.equal(await station.locator(`[data-space-row="${idle}"] .tl-space-activity`).innerText(), "Idle", idle);
    assert.equal(await station.locator('[data-space-row="track"] .tl-space-activity').innerText(), "Needs you");
    assert.equal(await station.locator('[data-space-row="try"] .tl-space-activity').innerText(), "Blocked");
    assert.equal(await station.locator(".tl-project-summary > strong").innerText(), "10 agents building · 5 idle spaces · 4 blocked/needs-you");
    assert.equal(await page.getByText("Fake data", { exact: true }).count(), 0);
    assert.equal(await station.locator('.tl-lens[data-lens="building"] span').innerText(), "Building cards", "filter counts cards, pulse counts agents");
    await station.locator('.tl-lens[data-lens="building"]').click();
    assert.deepEqual(await station.locator('.tl-card[data-lens-match="true"]').evaluateAll(nodes => nodes.map(node => node.dataset.timelineCard)), ["work:timeline"]);
    await station.locator('.tl-lens[data-lens="issues"]').click();
    assert.deepEqual(await station.locator('.tl-card[data-lens-match="true"]').evaluateAll(nodes => nodes.map(node => node.dataset.timelineCard)), ["work:timeline"]);
    await station.locator('.tl-lens[data-lens="all"]').click();

    const before = await station.evaluate(node => node.style.getPropertyValue("--cols"));
    await station.locator(".tl-column-head").nth(2).click();
    assert.notEqual(await station.evaluate(node => node.style.getPropertyValue("--cols")), before);
    assert.equal(await station.locator('[data-timeline-card="work:links"]').getAttribute("data-density"), "block");
    assert.equal(await station.locator('[data-timeline-card="work:timeline"]').getAttribute("data-density"), "chip");

    await station.locator('[data-space-row="shell"] .tl-space').click();
    assert.equal(await station.locator(".tl-inspector-head strong").innerText(), "Cockpit shell");
    await station.locator('[data-timeline-card="work:links"]').click();
    assert.equal(await station.locator(".tl-inspector-head strong").innerText(), "Dependency links");
    assert.equal(await station.locator(".tl-fact").count(), 4);
    assert.equal(await station.locator(".tl-related").filter({ hasText: "Waits on · 1" }).getByText("Timeline page", { exact: true }).count(), 1);

    await station.getByRole("button", { name: "◂ Pull earlier" }).click();
    assert.equal(await station.locator('[data-timeline-card="work:links"]').evaluate(node => node.closest(".tl-cell").dataset.column), "now");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("vs.timeline.waves.v1:vibesquad"))["work:links"]), "now");
    await station.getByRole("button", { name: "Undo", exact: true }).waitFor();
    await station.getByRole("button", { name: "Undo", exact: true }).click();
    assert.equal(await station.locator('[data-timeline-card="work:links"]').evaluate(node => node.closest(".tl-cell").dataset.column), "next");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("vs.timeline.waves.v1:vibesquad"))["work:links"]), undefined);

    await station.getByRole("button", { name: "Push later ▸" }).click();
    assert.equal(await station.locator('[data-timeline-card="work:links"]').evaluate(node => node.closest(".tl-cell").dataset.column), "later");
    await station.getByRole("button", { name: "Undo", exact: true }).click();
    await station.getByRole("button", { name: "Open in Try" }).click();
    await page.getByTestId("shell-v2-station-panel").waitFor({ state: "detached" });
    assert.equal(await page.getByTestId("shell-v2-station-strip").getByRole("button", { name: "Try", exact: true }).getAttribute("aria-pressed"), "true");
    await page.getByTestId("shell-v2-station-strip").getByRole("button", { name: "Timeline", exact: true }).click();
    await page.getByTestId("shell-v2-timeline").waitFor();

    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});

test("Timeline dependency overlay, completed-space fold, approval control and Overlord prefill stay live", { skip: browserSkip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, station } = await openTimeline(openPage, baseUrl);
    assert.equal(await station.locator(".tl-links > path").count(), 0);
    await station.locator('[data-timeline-card="work:timeline"]').click();
    await station.locator(".tl-links > path").first().waitFor({ state: "attached" });
    assert.ok(await station.locator(".tl-links > path").count() > 0);
    assert.equal(await station.locator(".tl-links").evaluate(node => getComputedStyle(node).pointerEvents), "none");
    const selectedCount = await station.locator(".tl-links > path").count();
    await station.locator(".tl-link-toggle").getByRole("button", { name: "All", exact: true }).click();
    assert.ok(await station.locator(".tl-links > path").count() >= selectedCount);

    assert.equal(await station.locator('[data-timeline-card="work:finished"]').count(), 0);
    const complete = station.locator(".tl-complete-band").getByRole("button", { name: /Complete · 1 space/ });
    await complete.click();
    assert.equal(await complete.getAttribute("aria-expanded"), "true");
    await station.locator('[data-timeline-card="work:finished"]').waitFor();
    assert.equal(await station.locator('[data-space-row="complete"] .tl-space-activity').innerText(), "Idle");

    await station.locator('[data-timeline-card="proposal:vibesquad:track:light-theme"]').click();
    const approve = station.getByRole("button", { name: "Approve Promise", exact: true });
    await approve.waitFor();
    assert.equal(await approve.isDisabled(), false);
    let authorizations = 0;
    await page.route("**/__vibesquad/proposals/authorize", route => {
      authorizations += 1;
      return route.fulfill({ json: { ok: true } });
    });
    await approve.click();
    const dialog = page.getByRole("dialog", { name: "Approve Promise" });
    const apply = dialog.getByTestId("proposal-apply-btn");
    await apply.waitFor();
    await page.clock.install();
    await apply.click();
    await dialog.getByTestId("proposal-apply-undo").click();
    await page.clock.runFor(8100);
    assert.equal(authorizations, 0, "Undo cancels the reversible approval before it posts");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await station.getByRole("button", { name: "Ask about this", exact: true }).click();
    await station.getByText("Added to the Overlord chat draft. Nothing was sent.").waitFor();
    const draft = page.getByPlaceholder("Steer Overlord");
    await draft.waitFor();
    assert.match(await draft.inputValue(), /Timeline context: Light theme/);
  });
});

test("Timeline handles no cards, malformed local plans and refresh failure without fake content", { skip: browserSkip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const routes = [
      ["**/api/teams", route => route.fulfill({ json: registry })],
      ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { projects: {}, work: [] } })],
      ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      ["**/__vibesquad/inbox?teamId=vibesquad", route => route.fulfill({ json: { ok: true, cards: [] } })],
    ];
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Atimeline",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.view.v1", "waves"); localStorage.setItem("vs.timeline.promiseView.v2", "waves"); localStorage.setItem("vs.timeline.waves.v1:vibesquad", "broken");',
      routeHandlers: routes,
    });
    const station = page.getByTestId("shell-v2-timeline");
    await station.getByText("No Promise cards yet. Active, blocked and coming work is on the Board view.").waitFor();
    assert.equal(await station.locator(".tl-card").count(), 0);
    assert.equal(await station.locator(".tl-links > path").count(), 0);
    assert.equal(await station.locator(".tl-inspector-head strong").innerText(), "Whole project");
    // No cards, but the demo roster's 10 running workers still pulse the header.
    assert.equal(await station.locator(".tl-build-pulse").innerText(), "10 agents building");
    assert.equal(await station.locator(".tl-build-pulse").getAttribute("data-active"), "true");
    assert.equal(await station.locator(".tl-project-summary > strong").innerText(), "13 active · 4 blocked · 0 coming");
    const spaceRows = station.locator("[data-space-row]");
    assert.equal(await station.locator("[data-space-row] .tl-space-activity").count(), await spaceRows.count(), "Every visible Space row has an activity badge");
    assert.equal(await station.locator('[data-space-row="shell"] .tl-space-activity').innerText(), "Idle");
    assert.equal(await station.locator('[data-space-row="shell"] .tl-space-activity').getAttribute("data-activity"), "idle");
    assert.equal(await station.locator('[data-space-row="riffbot"] .tl-space-activity').innerText(), "Working");
    await page.route("**/__vibesquad/scheduler/status", route => route.fulfill({ status: 503 }));
    await page.reload();
    await station.getByText("Promise progress could not refresh.").waitFor();
    await station.getByRole("button", { name: "Retry", exact: true }).waitFor();
  });
});

test("Timeline header reads quiet when the whole roster is idle and there are no cards", { skip: browserSkip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: baseUrl + "/?demo=1&riff=1&idle=1&team=vibesquad&focus=1&agent=station%3Atimeline",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.view.v1", "waves"); localStorage.setItem("vs.timeline.promiseView.v2", "waves");',
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: registry })],
        ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { projects: {}, work: [] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        ["**/__vibesquad/inbox?teamId=vibesquad", route => route.fulfill({ json: { ok: true, cards: [] } })],
      ],
    });
    const station = page.getByTestId("shell-v2-timeline");
    await station.getByText("No Promise cards yet. Active, blocked and coming work is on the Board view.").waitFor();
    const pulse = station.locator(".tl-build-pulse");
    assert.equal(await pulse.innerText(), "0 agents building · quiet");
    assert.equal(await pulse.getAttribute("data-active"), "false");
    assert.equal(await pulse.getAttribute("aria-label"), "Nothing building · lanes idle");
    assert.equal(await station.locator('[data-space-row="riffbot"] .tl-space-activity').innerText(), "Idle");
    assert.equal(await station.locator('[data-space-row="shell"] .tl-space-activity').innerText(), "Idle");
    assert.equal(await station.locator(".tl-space-activity[data-activity='building'], .tl-space-activity[data-activity='working']").count(), 0);
  });
});

test("Capture 2560px Timeline dark/light and side-by-side mock comparisons", {
  skip: browserSkip || (!shotsDir || !mockPath ? "set TIMELINE_SHOTS_DIR and TIMELINE_MOCK_PATH to capture comparisons" : false),
}, async t => {
  mkdirSync(shotsDir, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      const { page, station } = await openTimeline(openPage, baseUrl, {
        viewport: { width: 2560, height: 1369 }, theme,
      });
      await station.locator(".tl-project-summary > strong").waitFor();
      await station.locator(".tl-link-toggle").getByRole("button", { name: "All", exact: true }).click();
      await station.locator(".tl-links > path").first().waitFor({ state: "attached" });
      const livePath = join(shotsDir, `timeline-live-${theme}-2560x1369.png`);
      await page.screenshot({ path: livePath, animations: "disabled" });

      const { page: mock } = await openPage({
        url: `${baseUrl}/timeline-mock.html`,
        routes: null,
        routeHandlers: [["**/timeline-mock.html", route => route.fulfill({ contentType: "text/html", body: readFileSync(mockPath, "utf8") })]],
        contextOptions: { viewport: { width: 2560, height: 1369 }, reducedMotion: "reduce" },
        defaultTimeout: 10_000,
      });
      await mock.locator("#rows .row").first().waitFor();
      if (theme === "light") await mock.getByRole("button", { name: "Light", exact: true }).click();
      const mockShot = join(shotsDir, `timeline-mock-${theme}-2560x1369.png`);
      await mock.screenshot({ path: mockShot, animations: "disabled" });
      const livePng = PNG.sync.read(readFileSync(livePath));
      const mockPng = PNG.sync.read(readFileSync(mockShot));
      assert.deepEqual([livePng.width, livePng.height], [2560, 1369]);
      assert.deepEqual([mockPng.width, mockPng.height], [2560, 1369]);
      const comparison = new PNG({ width: 5120, height: 1369 });
      PNG.bitblt(livePng, comparison, 0, 0, 2560, 1369, 0, 0);
      PNG.bitblt(mockPng, comparison, 0, 0, 2560, 1369, 2560, 0);
      const comparisonPath = join(shotsDir, `timeline-compare-${theme}-5120x1369.png`);
      await new Promise((resolve, reject) => {
        const output = createWriteStream(comparisonPath);
        output.on("finish", resolve);
        output.on("error", reject);
        comparison.pack().pipe(output);
      });
      t.diagnostic(`${theme}: ${livePath}; ${mockShot}; ${comparisonPath}`);
    }
  });
});

test("Authorized Promises with no live row become a queued Authorized slot (idea-3147 T2)", async () => {
  const { cockpitTrack, holdTargets, parseSchedulerStatus } = await import("../src/shellV2Logic.ts");
  const { buildTimelineModel } = await loadTimelineModule();
  const entry = { project: "Studio", lane: "art", proposalId: "p1", title: "Ship the logo", workIds: [] };
  const base = { projects: {}, work: [] };
  // Absent-safe: no promises -> no change.
  assert.equal(cockpitTrack(base, "studio", []).slots.length, 0);
  assert.equal(parseSchedulerStatus({ work: [], promises: "bad" }).promises, undefined);
  const parsed = parseSchedulerStatus({ work: [], promises: [entry, { nope: 1 }] });
  assert.equal(parsed.promises.length, 1);
  const slots = cockpitTrack(parsed, "studio", []).slots;
  assert.equal(slots.length, 1);
  assert.equal(slots[0].state, "queued");
  assert.equal(slots[0].label, "Authorized");
  assert.equal(slots[0].title, "Ship the logo");
  assert.equal(slots[0].work.promiseRef, "proposal:p1");
  assert.equal(cockpitTrack(parsed, "other", []).slots.length, 0, "other project unaffected");
  const hold = holdTargets(parsed, { projectId: "studio", laneId: "art", workId: slots[0].work.workId }).card;
  assert.equal(hold.disabled, "No work started yet");
  assert.deepEqual(hold.place, []);
  // A live row for the same promiseRef replaces the Authorized slot when the server sends no workIds (older servers).
  const legacy = parseSchedulerStatus({ work: [], promises: [{ ...entry, workIds: undefined }] });
  assert.equal(legacy.promises[0].workIds, undefined);
  for (const state of ["queued", "active", "blocked", "held", "parked"]) {
    const real = { ...legacy, work: [{ workId: "w1", project: "Studio", lane: "art", state, promiseRef: "proposal:p1" }] };
    const track = cockpitTrack(real, "studio", []);
    assert.deepEqual(track.slots.map(slot => slot.key), ["work:w1"], state);
  }
  // A finished row must not hide a newly authorized revision (same proposal, new authorization).
  const finished = { ...legacy, work: [{ workId: "w1", project: "Studio", lane: "art", state: "done", promiseRef: "proposal:p1" }] };
  assert.deepEqual(cockpitTrack(finished, "studio", []).slots.map(slot => slot.key), ["work:w1", "work:promise:p1"]);
  const finishedModel = buildTimelineModel({ status: finished, projectId: "studio", pending: [], views: [] });
  assert.deepEqual(finishedModel.cards.map(card => card.statusLabel).sort(), ["Authorized", "Shipped"]);
  const { buildTimelineBoard } = await import("../src/timelineBoardLogic.ts");
  const board = buildTimelineBoard({ status: finished, projectId: "studio", pending: [], views: [] });
  assert.equal(board.lanes.find(l => l.laneId === "art").coming.length, 1, "board shows the new revision as Coming");
  assert.equal(board.lanes.find(l => l.laneId === "art").recentlyFinished.length, 1);
  // Duplicate entries collapse to one card.
  assert.equal(cockpitTrack({ ...parsed, promises: [entry, entry] }, "studio", []).slots.length, 1);
  // Shows on the Timeline model in its lane, queued, not building.
  const model = buildTimelineModel({ status: parsed, projectId: "studio", pending: [], views: [] });
  assert.equal(model.cards.length, 1);
  assert.equal(model.cards[0].statusLabel, "Authorized");
  assert.equal(model.cards[0].spaceId, "art");
});

test("Board and Timeline building counts share one roster source; no active work is lost (review fb06af1b M1, M2a, M2b)", async () => {
  const { buildTimelineBoard } = await import("../src/timelineBoardLogic.ts");
  const { buildTimelineModel, timelineSpaceActivity } = await loadTimelineModule();
  const ag = (id, over = {}) => ({ id, status: "running", title: id, labels: {}, ...over });
  const mem = (a, over = {}) => ({ agent: a, kind: "worker", agentType: "implement", attention: null, ...over });
  const view = { team: { id: "vibesquad", lanes: [{ id: "a" }, { id: "gone", state: "removed" }] }, lanes: [
    { lane: { id: "a", name: "a" }, members: [mem(ag("w1")), mem(ag("w2", { status: "idle" }), { attention: { reason: "Pick one", tone: "permission" } })] },
    { lane: { id: "gone", name: "gone", state: "removed" }, members: [] }] };
  const row = (workId, lane, agentId) => ({ workId, project: "vibesquad", lane, state: "active", nextAction: workId.toUpperCase(),
    dispatch: { attempts: [{ agentId, profile: "Implement", ts: "2026-12-21T10:00:00Z" }] } });
  const status = { projects: {}, work: [row("k1", "a", "w1"), row("k2", "a", "w1"), row("k3", "a", "w2"), row("k4", "gone", "ghost")] };
  const board = buildTimelineBoard({ status, projectId: "vibesquad", pending: [], views: [view] });
  const a = board.lanes.find(l => l.laneId === "a");
  // M2a: both rows naming w1 survive; w1 counts once.
  assert.deepEqual(a.active.map(i => i.title).sort(), ["K1", "K2", "K3"]);
  assert.equal(a.active.filter(i => i.agentId === "w1" && !i.sameAgentRow).length, 1);
  // M2b: idle w2 with a Needs-you flag stays Blocked, and its row keeps its own Active entry with no confirmed agent.
  assert.equal(a.blocked.filter(i => i.agentId === "w2").length, 1);
  assert.equal(a.active.find(i => i.title === "K3").noConfirmedAgent, true);
  assert.equal(a.active.find(i => i.title === "K1").noConfirmedAgent, undefined);
  // M1: active work in a removed lane stays visible, and every building count agrees (roster only).
  const gone = board.lanes.find(l => l.laneId === "gone");
  assert.equal(gone?.active.length, 1);
  assert.equal(gone.active[0].noConfirmedAgent, true);
  const model = buildTimelineModel({ status, projectId: "vibesquad", pending: [], views: [view] });
  assert.equal(model.pulse.building, 1);
  assert.equal(timelineSpaceActivity(model.spaces.find(sp => sp.id === "gone")).label, "Idle");
  assert.equal(timelineSpaceActivity(model.spaces.find(sp => sp.id === "gone")).building, 0);
  assert.equal(timelineSpaceActivity(model.spaces.find(sp => sp.id === "a")).label, "Needs you");
  assert.equal(timelineSpaceActivity(model.spaces.find(sp => sp.id === "a")).building, 1);
});

// ---- T2b data-in, screen-rules-out tests (pure) ----
const emptyLane = (laneId, over = {}) => ({ laneId, name: laneId, inRoster: true, active: [], blocked: [], coming: [], recentlyFinished: [], blockedMore: 0, quiet: true, ...over });
const item = (key, bucket, over = {}) => ({ key, bucket, source: "work", lane: "x", title: key, ...over });

test("dispatch attempt ts survives parseSchedulerStatus and reaches the board", async () => {
  const { parseSchedulerStatus } = await import("../src/shellV2Logic.ts");
  const { buildTimelineBoard } = await import("../src/timelineBoardLogic.ts");
  const body = { projects: {}, work: [{ workId: "w", project: "vibesquad", lane: "a", state: "active", nextAction: "W",
    dispatch: { attempts: [{ agentId: "ag", profile: "Implement", ts: "2026-12-21T10:00:00Z" }] } }] };
  const parsed = parseSchedulerStatus(body);
  assert.equal(parsed.work[0].dispatch.attempts[0].ts, "2026-12-21T10:00:00Z");
  const board = buildTimelineBoard({ status: parsed, projectId: "vibesquad", pending: [], views: [] });
  assert.equal(board.lanes.find(l => l.laneId === "a").active[0].dispatchedAt, "2026-12-21T10:00:00Z");
  // No ts: no time is invented.
  const noTs = parseSchedulerStatus({ ...body, work: [{ ...body.work[0], dispatch: { attempts: [{ agentId: "ag" }] } }] });
  assert.equal(buildTimelineBoard({ status: noTs, projectId: "vibesquad", pending: [], views: [] }).lanes[0].active[0].dispatchedAt, undefined);
});

test("agoText: minutes, hours, days, and nothing for missing or bad input", async () => {
  const { agoText } = await import("../src/timelineBoardLayout.ts");
  const now = Date.parse("2026-12-21T12:00:00Z");
  assert.equal(agoText(undefined, now), null);
  assert.equal(agoText("", now), null);
  assert.equal(agoText("not a date", now), null);
  assert.equal(agoText("2026-12-21T11:59:40Z", now), "just now");
  assert.equal(agoText("2026-12-21T12:30:00Z", now), "just now", "a future time never goes negative");
  assert.equal(agoText("2026-12-21T11:54:00Z", now), "6m ago");
  assert.equal(agoText("2026-12-21T09:00:00Z", now), "3h ago");
  assert.equal(agoText("2026-12-21T07:13:00Z", now), "4h 47m ago");
  assert.equal(agoText("2026-12-18T12:00:00Z", now), "3d ago");
});

test("layoutBoard: owner-waiting lanes first (running ones leading), then running lanes, ties by name, quiet folded, filter drops lanes with no match", async () => {
  const { layoutBoard } = await import("../src/timelineBoardLayout.ts");
  const lanes = [
    emptyLane("quiet-b"), emptyLane("coming-only", { coming: [item("c", "coming")] }),
    emptyLane("blocked-other", { blocked: [item("b1", "blocked", { waitsOn: "other" })] }),
    emptyLane("blocked-owner", { blocked: [item("b2", "blocked", { waitsOn: "owner" })] }),
    emptyLane("run-b", { active: [item("r1", "active")] }), emptyLane("run-a", { active: [item("r2", "active")] }),
    emptyLane("run-owner", { active: [item("r3", "active")], blocked: [item("b3", "blocked", { waitsOn: "owner" })] }),
    emptyLane("more-only", { blockedMore: 3 }), emptyLane("quiet-a"),
  ].map(l => ({ ...l, quiet: !l.active.length && !l.blocked.length && !l.coming.length && !l.blockedMore }));
  const board = { lanes, totals: { active: 3, blocked: 3, coming: 1 } };
  const all = layoutBoard(board, null);
  assert.deepEqual(all.lanes.map(l => l.laneId), ["run-owner", "blocked-owner", "run-a", "run-b", "blocked-other", "more-only", "coming-only"]);
  assert.deepEqual(all.quiet.map(l => l.laneId), ["quiet-a", "quiet-b"]);
  const again = layoutBoard({ ...board, lanes: [...lanes].reverse() }, null);
  assert.deepEqual(again.lanes.map(l => l.laneId), all.lanes.map(l => l.laneId), "input order never changes the layout");
  const blocked = layoutBoard(board, "blocked");
  assert.deepEqual(blocked.lanes.map(l => l.laneId), ["run-owner", "blocked-owner", "blocked-other", "more-only"], "a lane with only unlisted blocked units still matches");
  assert.equal(blocked.quiet.length, 0);
  assert.equal(blocked.hiddenByFilter, lanes.length - 4);
  assert.deepEqual(layoutBoard(board, "coming").lanes.map(l => l.laneId), ["coming-only"]);
  assert.deepEqual(layoutBoard({ lanes: [], totals: { active: 0, blocked: 0, coming: 0 } }, null), { lanes: [], quiet: [], hiddenByFilter: 0 });
});

test("foldSide: up to 3 show, more folds, owner items are never folded and keep their order, expanded shows all", async () => {
  const { foldSide, FOLD_LIMIT } = await import("../src/timelineBoardLayout.ts");
  const mk = (n, owner = []) => Array.from({ length: n }, (_, i) => item(`i${i}`, "blocked", { waitsOn: owner.includes(i) ? "owner" : "other" }));
  assert.equal(FOLD_LIMIT, 3);
  assert.deepEqual(foldSide(mk(3), false).hidden, 0, "3 fit: nothing folds, no control");
  const ten = foldSide(mk(10), false);
  assert.deepEqual([ten.shown.length, ten.hidden], [3, 7]);
  assert.equal(foldSide(mk(10), true).shown.length, 10, "expanded shows everything");
  const late = foldSide(mk(10, [8]), false);
  assert.deepEqual(late.shown.map(i => i.key), ["i0", "i1", "i8"], "an owner item deep in the list stays on screen");
  assert.equal(late.hidden, 7);
  const many = foldSide(mk(8, [4, 5, 6, 7]), false);
  assert.deepEqual(many.shown.map(i => i.key), ["i4", "i5", "i6", "i7"], "owner items beyond the limit all stay; nothing else shows");
  assert.equal(many.hidden, 4);
  const ok = foldSide([...mk(5), item("ok", "coming", { awaitingOwnerOk: true })], false);
  assert.ok(ok.shown.some(i => i.key === "ok"), "a proposal awaiting the owner's OK is never folded");
  assert.equal(ok.shown.length + ok.hidden, 6, "shown + hidden is always the true count");
});

test("fold button names what it hides: building, no agent running, or both counts when mixed; Active tile counts only confirmed agents", async () => {
  const { foldSide, foldLabel, countNotes } = await import("../src/timelineBoardLayout.ts");
  const mk = (n, noAgent) => Array.from({ length: n }, (_, i) => item(`a${i}`, "active", { noConfirmedAgent: i >= n - noAgent }));
  const lab = (n, na) => { const f = foldSide(mk(n, na), false); return foldLabel(f.hidden, f.hiddenNoAgent, "building"); };
  assert.equal(lab(10, 0), "+7 more building rows");
  assert.equal(lab(10, 7), "+7 more rows, no agent running", "all hidden jobs have no agent");
  assert.equal(lab(7, 4), "+4 more rows, no agent running", "the 4 hidden are exactly the no-agent ones");
  assert.equal(lab(7, 0), "+4 more building rows");
  assert.equal(lab(10, 4), "+7 more rows: 3 building, 4 no agent running", "mixed fold gives both counts");
  const board = { lanes: [{ blockedMore: 0, active: mk(5, 2), blocked: [], coming: [] }], totals: { active: 5, blocked: 0, coming: 0 },
    agents: { total: 3, building: 3, review: 0, working: 0, visibleLanes: 3, hiddenLanes: 0 }, agentRoles: {} };
  const n = countNotes(board);
  assert.equal(n.agents, 3, "the big number is the distinct confirmed-agent count");
  assert.equal(n.noAgent, 2);
});

test("laneBlocked and laneBlockedTotal: listed once, unlisted part as blockedMore, other projects ignored, laneNext running stays Coming", async () => {
  const { buildTimelineBoard } = await import("../src/timelineBoardLogic.ts");
  const status = { projects: {}, work: [],
    laneBlocked: {
      "vibesquad/usage": [{ id: "u1", goal: "Ledger repair", reason: "waiting on X", needsOwner: true }, { id: "u2", goal: "Burn accuracy" }],
      "VibeSquad/Desk": [{ id: "d1", goal: "Case test" }], "other/usage": [{ id: "o1", goal: "Not mine" }], usage: [{ id: "bare", goal: "Bare key" }] },
    laneBlockedTotal: { "vibesquad/usage": 5, "vibesquad/desk": 1, "vibesquad/ghost": 2, "other/usage": 9 },
    laneNext: { "vibesquad/runner-pilot": [{ id: "unit-run-agy", goal: "Agy split reply", status: "running" }, { id: "u2", goal: "dup of a blocked unit", status: "todo" }] } };
  const board = buildTimelineBoard({ status, projectId: "vibesquad", pending: [], views: [] });
  const usage = board.lanes.find(l => l.laneId === "usage");
  assert.deepEqual(usage.blocked.map(i => i.title), ["Ledger repair", "usage on hold"]);
  assert.equal(usage.blocked[0].waitsOn, "owner");
  assert.equal(usage.blocked[1].hold, true);
  assert.equal(usage.blocked[1].state, "waiting");
  assert.equal(usage.blocked[1].reason, "usage on hold");
  assert.equal(usage.blocked[1].fullGoal, "Burn accuracy");
  assert.equal(usage.blockedMore, 3, "5 counted, 2 listed");
  assert.equal(board.lanes.find(l => l.laneId === "Desk").blockedMore, 0, "1 counted, 1 listed: nothing more");
  assert.equal(board.lanes.find(l => l.laneId === "ghost")?.blockedMore, 2, "a lane known only by its total still shows the count");
  assert.equal(board.lanes.some(l => l.items?.length || l.laneId === "bare" || l.laneId === "o1"), false);
  assert.equal(board.totals.blocked, 1 + 3 + 2, "real blocked items plus unlisted rest; planned holds do not raise blocked count");
  const runner = board.lanes.find(l => l.laneId === "runner-pilot");
  assert.equal(runner.active.length, 0, "marked running in a task file is not Active");
  assert.equal(runner.coming.find(i => i.title === "Agy split reply").state, "running");
  assert.equal(board.totals.active, 0);
});

// ---- T2b board, in a real browser ----
const boardInit = (extra = "") => `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); if (!localStorage.getItem("vs.timeline.view.v2")) localStorage.setItem("vs.timeline.view.v2", "board"); if (!localStorage.getItem("vs.timeline.promiseView.v2")) localStorage.setItem("vs.timeline.promiseView.v2", "board");${extra}`;
const boardStatus = {
  projects: { vibesquad: { waveNumber: 3, kickoffCount: 3 } },
  work: [
    ...work.filter(w => w.workId !== "timeline"),
    { project: "vibesquad", workId: "ghost-run", state: "active", lane: "track", nextAction: "Open attempt only",
      dispatch: { attempts: [{ agentId: "nobody", profile: "Implement", ts: new Date(Date.now() - 6 * 60_000).toISOString() }] } },
  ],
  promises: [{ project: "vibesquad", lane: "vibesquad", proposalId: "prop-a906b5d9", title: "Honor manual model picks with quota left", revision: 2,
    authorizedAt: "2026-12-17T11:49:51.915Z", kind: "deliver", spendingLimit: { maxUnits: 2 }, deadlineAt: null, state: "awaiting-start", workIds: [] }],
  laneNext: {
    "vibesquad/own-daemon": [{ id: "own-1-seam", goal: "AgentBackend seam + PaseoBackend, no behaviour change", status: "todo" }],
    "vibesquad/runner-pilot": [{ id: "unit-run-agy-split-reply", goal: "Agy split reply", status: "running" }],
  },
  laneBlocked: { "vibesquad/shell": [{ id: "sh1", goal: "Dock rework", reason: "waits on owner budget", needsOwner: true }, { id: "sh2", goal: "Splitters" }] },
  laneBlockedTotal: { "vibesquad/shell": 6 },
};
const boardRoutes = (status = boardStatus) => [
  ["**/api/teams", route => route.fulfill({ json: registry })],
  ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: status })],
  ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
  ["**/__vibesquad/inbox?teamId=vibesquad", route => route.fulfill({ json: { ok: true, cards: [] } })],
];
async function openBoard(openPage, baseUrl, { status, viewport = { width: 1920, height: 1080 }, theme = "dark", init = "", routes } = {}) {
  const { page } = await openPage({
    url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Atimeline",
    contextOptions: { viewport, colorScheme: theme }, initScript: boardInit(init), routeHandlers: routes ?? boardRoutes(status), defaultTimeout: 10_000,
  });
  const board = page.getByTestId("timeline-board");
  await board.waitFor();
  return { page, board };
}
const inView = async (page, locator) => locator.evaluate(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; });

test("Board shows Active, Blocked and Coming from live shapes; filter, toggle, quiet fold, Ask about this", { skip: browserSkip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, board } = await openBoard(openPage, baseUrl);
    const tile = name => board.locator(`.tb-tile[data-bucket="${name}"]`);
    // Roster running agents count as Active; the open dispatch attempt with nobody running is shown as such and never makes an agent.
    assert.ok(Number(await tile("active").locator("b").innerText()) >= 1);
    const warn = tile("active").getByTestId("tb-active-noagent");
    assert.match(await warn.innerText(), /^\d+ started, no agent running$/, "no-agent jobs have their own visible line in the tile");
    assert.ok(await warn.isVisible());
    const withAgent = await tile("active").locator("b").innerText(), noAgentN = Number((await warn.innerText()).match(/^\d+/)[0]);
    await tile("active").click();
    assert.equal(await board.locator('.tb-it[data-kind="noagent"]').count() >= 1, true, "the Active filter still shows the no-agent jobs");
    await tile("active").click();
    assert.ok(Number(withAgent) >= 0 && noAgentN >= 1);
    const ghost = board.locator('[data-item^="work:"]', { hasText: "Open attempt only" });
    assert.match(await ghost.innerText(), /no agent running/);
    assert.equal(await ghost.getAttribute("data-kind"), "noagent");
    assert.match(await ghost.textContent(), /^(BUILD|REVIEW)/, "role tag is still in the row (hidden visually at narrow widths)");
    // Coming comes from promises and laneNext, and a unit marked running stays there.
    assert.ok(await board.getByText("Honor manual model picks with quota left").first().isVisible());
    const marked = board.locator(".tb-it", { hasText: "Agy split reply" });
    assert.equal(await marked.getAttribute("data-bucket"), "coming");
    assert.match(await marked.innerText(), /marked running, no agent(?! confirmed)/);
    assert.equal(await board.getByTestId("timeline-coming-empty").count(), 0);
    // Blocked: reason in words, needs-you tag, and "+N more blocked" is on screen.
    assert.match(await board.locator(".tb-it", { hasText: "Dock rework" }).innerText(), /needs you[\s\S]*waits on owner budget/);
    const more = board.locator(".tb-plain", { hasText: "4 blocked items without details" });
    await more.scrollIntoViewIfNeeded();
    assert.ok(await inView(page, more), "the without-details line is visible on screen");
    assert.match(await tile("blocked").innerText(), /4 without details/);
    // B2: one row of tiles with the Board/Waves toggle in it, no board "Timeline" heading, inspector absent until a chip is clicked.
    const rowBoxes = await Promise.all(["active", "blocked", "coming"].map(b => tile(b).boundingBox()));
    const toggleBox = await page.getByTestId("shell-v2-timeline").locator(".tb-counts .tb-viewtoggle").boundingBox();
    assert.ok(rowBoxes.every(b => Math.abs(b.y - rowBoxes[0].y) < 8) && Math.abs(toggleBox.y - rowBoxes[0].y) < 24, "tiles and the view toggle share one row");
    assert.equal(await page.getByTestId("shell-v2-timeline").locator(".tb-head, header strong", { hasText: /^Timeline$/ }).count(), 0, "no Timeline heading text inside the board");
    assert.equal(await board.locator(".tb-detail").count(), 0, "inspector is absent until a row is selected");
    await board.locator("button.tb-it").first().click();
    assert.equal(await board.locator(".tb-detail").count(), 1, "inspector opens on row select");
    assert.equal(await board.locator(".tb-detail").getByRole("button", { name: "Open in Try" }).count(), 1);
    await board.getByRole("button", { name: "Close details" }).click();
    assert.equal(await board.locator(".tb-detail").count(), 0);
    // Count tile filter on, then off.
    const lanesBefore = await board.locator(".tb-lane").count();
    await tile("blocked").click();
    assert.equal(await tile("blocked").getAttribute("aria-pressed"), "true");
    assert.equal(await board.locator('.tb-it[data-bucket="active"], .tb-it[data-bucket="coming"]').count(), 0);
    assert.ok(await board.locator(".tb-lane").count() < lanesBefore);
    await tile("blocked").click();
    assert.equal(await tile("blocked").getAttribute("aria-pressed"), "false");
    assert.equal(await board.locator(".tb-lane").count(), lanesBefore);
    // Quiet fold: closed by default, remembered after a reload.
    const fold = board.locator(".tb-quiet > button");
    assert.equal(await fold.getAttribute("aria-expanded"), "false");
    await fold.click();
    assert.equal(await board.locator(".tb-quiet-list").isVisible(), true);
    assert.match(await board.locator(".tb-quiet").innerText(), /^\d+ idle lanes? hidden/, "the line reads 'N idle lanes hidden · show/hide'");
    await page.reload();
    await board.waitFor();
    assert.equal(await board.locator(".tb-quiet > button").getAttribute("aria-expanded"), "true");
    // Board / Waves toggle is remembered.
    const station = page.getByTestId("shell-v2-timeline");
    await station.getByTestId("pv-other-views-btn").click();
    await station.getByTestId("pv-switch-waves").click();
    await station.locator(".tl-top").waitFor();
    assert.equal(await board.count(), 0);
    await page.reload();
    await station.locator(".tl-top").waitFor();
    await station.getByTestId("pv-other-views-btn").click();
    await station.getByTestId("pv-switch-board").click();
    await board.waitFor();
    await page.reload();
    await board.waitFor();
    // Ask about this prefills the Overlord draft, focuses it, and never sends.
    await board.locator(".tb-it", { hasText: "Dock rework" }).click();
    let sent = 0;
    page.on("websocket", ws => ws.on("framesent", f => { if (/send_agent_message|sendMessage/i.test(String(f.payload))) sent++; }));
    await board.getByRole("button", { name: "Ask about this", exact: true }).click();
    await page.getByText("Added to the Overlord chat draft. Nothing was sent.").waitFor();
    const draft = page.getByPlaceholder("Steer Overlord");
    assert.match(await draft.inputValue(), /Dock rework \(lane .*Blocked · reason: waits on owner budget/);
    assert.equal(await draft.evaluate(el => el === document.activeElement), true, "cursor is in the draft");
    assert.equal(sent, 0, "nothing was sent");
  });
});

// One very busy lane (10 running, 6 blocked, the owner's call last in the feed) next to several ordinary lanes that wait on the owner.
function busyStatus() {
  const ago = new Date(Date.now() - 5 * 60_000).toISOString();
  const run = (lane, i, label) => ({ project: "vibesquad", workId: `${lane}-${i}`, state: "active", lane, nextAction: `${label} job ${i}`, dispatch: { attempts: [{ agentId: `nobody-${lane}-${i}`, profile: "Implement", ts: ago }] } });
  const extra = ["alpha", "beta", "gamma", "delta", "epsilon"];
  return { ...boardStatus,
    work: [...boardStatus.work, ...Array.from({ length: 10 }, (_, i) => run("crowd", i, "Crowd")), ...extra.flatMap(l => [run(l, 0, l), run(l, 1, l)])],
    laneBlocked: { ...boardStatus.laneBlocked,
      "vibesquad/crowd": [...Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, goal: `Crowd wait ${i}`, reason: `Waits on something ${i}` })),
        { id: "c5", goal: "Crowd owner call", reason: "Needs your decision on the budget before anything else can move.", needsOwner: true }],
      ...Object.fromEntries(extra.map(l => [`vibesquad/${l}`, [{ id: `${l}-b`, goal: `${l} approval`, reason: `Waits on you to approve the ${l} plan before work resumes.`, needsOwner: true }]])) } };
}
test("Board at 1440x900: a busy lane folds to 3 rows with a working +N control, owner items never fold, filter still works, the blocked reason is on screen", { skip: browserSkip }, async t => {
  const status = busyStatus();
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, board } = await openBoard(openPage, baseUrl, { status, viewport: { width: 1440, height: 900 } });
    const lane = board.locator('.tb-lane[data-lane="crowd"]');
    await lane.waitFor();
    const running = lane.locator('.tb-it[data-bucket="active"]'), waits = lane.locator('.tb-it[data-bucket="blocked"]');
    const tile = name => board.locator(`.tb-tile[data-bucket="${name}"]`);
    const activeTotal = await tile("active").locator("b").innerText(), blockedTotal = await tile("blocked").locator("b").innerText();
    // Folded: 3 of 10 running, 3 of 6 blocked, owner item is among them.
    assert.equal(await running.count(), 3);
    assert.equal(await waits.count(), 3);
    assert.ok(await lane.locator(".tb-it", { hasText: "Crowd owner call" }).isVisible(), "owner item stays visible although it is last in the feed");
    const moreRun = lane.getByRole("button", { name: "+7 more rows, no agent running" }), moreBlk = lane.getByRole("button", { name: "+3 more blocked rows" });
    assert.equal(await moreRun.getAttribute("aria-expanded"), "false");
    // Tile counts are the true totals, whatever is folded.
    assert.ok(Number(activeTotal) >= 10 && Number(blockedTotal) >= 6);
    // Keyboard: focus and Enter open the lane in place; the other side stays folded.
    await moreRun.focus();
    await page.keyboard.press("Enter");
    assert.equal(await running.count(), 10);
    assert.equal(await waits.count(), 3);
    const fewer = lane.getByRole("button", { name: "Show fewer" }).first();
    assert.equal(await fewer.getAttribute("aria-expanded"), "true");
    assert.equal(await tile("active").locator("b").innerText(), activeTotal, "totals unchanged by expanding");
    await fewer.focus();
    await page.keyboard.press("Space");
    assert.equal(await running.count(), 3);
    // Filter still works with folds: Blocked only keeps the blocked fold and removes running rows.
    await tile("blocked").click();
    assert.equal(await running.count(), 0);
    assert.equal(await lane.locator('.tb-it[data-bucket="blocked"]').count(), 3);
    await lane.getByRole("button", { name: "+3 more blocked rows" }).click();
    assert.equal(await lane.locator('.tb-it[data-bucket="blocked"]').count(), 6);
    await tile("blocked").click();
    // The reason is on screen at 1440: on its own line under the title, not cut to a few letters.
    const reasonOf = title => lane.locator(".tb-it", { hasText: title }).locator("small");
    const owner = reasonOf("Crowd owner call");
    await owner.scrollIntoViewIfNeeded();
    assert.ok(await inView(page, owner), "reason is inside the window");
    const geo = await owner.evaluate(el => { const b = el.parentElement.querySelector("b").getBoundingClientRect(), r = el.getBoundingClientRect();
      return { sameLine: r.top < b.bottom - 1, clipped: el.scrollHeight > el.clientHeight + 1, width: r.width, text: el.textContent }; });
    assert.equal(geo.sameLine, false, "reason sits under the title");
    assert.equal(geo.clipped, false, "a one-sentence reason is shown whole");
    assert.ok(geo.width > 150, `reason has room (${geo.width}px)`);
    assert.match(geo.text, /Needs your decision on the budget before anything else can move\./);
    // Several lanes with work fit in the 900px window without scrolling the board.
    await page.evaluate(() => document.querySelector(".tb").scrollTo(0, 0));
    const seen = await page.evaluate(() => [...document.querySelectorAll(".tb-lane")].filter(l => !l.querySelector(".tb-name")?.textContent?.includes("quiet") && (l.querySelector(".tb-it[data-bucket]"))).filter(l => { const r = l.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }).length);
    assert.ok(seen >= 4, `lanes with work fully on screen at 1440x900: ${seen}`);
  });
});

test("Board: empty feed, failed feed keeping the last good data, no data yet, Coming with no data says so", { skip: browserSkip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    // Empty feed: roster work only, and Coming says plainly why it is empty.
    const empty = await openBoard(openPage, baseUrl, { status: { projects: {}, work: [] } });
    await empty.board.getByTestId("timeline-coming-empty").waitFor();
    assert.match(await empty.board.getByTestId("timeline-coming-empty").innerText(), /feed lists no promises/);
    assert.match(await empty.board.locator('.tb-tile[data-bucket="coming"]').innerText(), /none queued yet/);
    assert.equal(await empty.board.locator(".tb-notice").count(), 0);
    await empty.board.locator('.tb-tile[data-bucket="coming"]').click();
    assert.match(await empty.board.locator(".tb-empty").innerText(), /Nothing is listed as coming yet/);
    // Failed first load: the roster's rows still show, the Active count says "Status unknown", and the notice says what is missing.
    const down = await openBoard(openPage, baseUrl, { routes: boardRoutes().map(r => r[0].includes("scheduler/status") ? [r[0], route => route.fulfill({ status: 503 })] : r) });
    await down.board.locator(".tb-notice").waitFor();
    assert.match(await down.board.locator(".tb-notice").innerText(), /Some work couldn't load\. Active and Blocked counts may be incomplete, and upcoming work may be missing\./);
    assert.match(await down.board.locator(".tb-tile[data-bucket=\"active\"]").innerText(), /Status unknown/);
    assert.equal(await down.board.locator('.tb-tile[data-bucket="coming"] b').innerText(), "—", "Coming has nothing to show and its feed is down: a dash, not 0");
    assert.ok(await down.board.locator(".tb-lane").count() > 0, "the roster's rows still show");
    assert.equal(await down.board.getByTestId("timeline-coming-empty").count(), 0);
    // Failed refresh after a good load: the last good data stays, with a notice and Retry.
    let fail = false;
    const flaky = boardRoutes().map(r => r[0].includes("scheduler/status") ? [r[0], route => fail ? route.fulfill({ status: 503 }) : route.fulfill({ json: boardStatus })] : r);
    const good = await openBoard(openPage, baseUrl, { routes: flaky });
    await good.board.getByText("Dock rework").waitFor();
    fail = true;
    await good.page.waitForTimeout(1200); // past the focus de-dupe gap
    await good.page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await good.board.locator(".tb-notice").waitFor();
    assert.match(await good.board.locator(".tb-notice").innerText(), /^Couldn't refresh\. Showing the last available work data\./);
    assert.ok(await good.board.getByText("Dock rework").isVisible(), "last good data stays on screen");
    assert.equal(await good.board.locator('.tb-tile[data-bucket="blocked"] b').innerText(), "—", "stale snapshot (refresh failed): no blocked count claim, the last good rows stay listed (desk99 unknown gate)");
    fail = false;
    await good.board.locator(".tb-notice").getByRole("button", { name: "Retry" }).click();
    await good.board.locator(".tb-notice").waitFor({ state: "detached" });
  });
});

test("Board: 40 lanes with very long names stay inside the page at 1440 and 840 wide (the shell hides the station below that; 320 is checked on the bare component), light and dark", { skip: browserSkip }, async t => {
  const longName = n => `Lane ${n} with an extremely long name that keeps going ${"and going ".repeat(6)}`;
  const lanes = Array.from({ length: 40 }, (_, i) => ({ id: `l${i}`, name: longName(i) }));
  const reg = { ...registry, teams: registry.teams.map(tm => tm.id === "vibesquad" ? { ...tm, lanes: [...tm.lanes, ...lanes] } : tm) };
  const status = { projects: {}, work: lanes.map((l, i) => ({ project: "vibesquad", workId: `w${i}`, lane: l.id, state: i % 3 ? "queued" : "blocked", waveNumber: 1,
    nextAction: `A very long unit title ${i} ${"that must clip with an ellipsis ".repeat(4)}`, blockReason: i % 3 ? undefined : "x".repeat(300) })) };
  const routes = boardRoutes(status).map(r => r[0].endsWith("/api/teams") ? [r[0], route => route.fulfill({ json: reg })] : r);
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 150_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const [width, height, theme] of [[1440, 900, "dark"], [840, 900, "light"]]) {
      const { page, board } = await openBoard(openPage, baseUrl, { routes, viewport: { width, height }, theme });
      await board.locator(".tb-lane").first().waitFor();
      assert.ok(await board.locator(".tb-lane").count() >= 40, `${width}: every lane is listed`);
      const over = await page.evaluate(() => {
        const bad = [];
        for (const el of document.querySelectorAll(".tb-lane, .tb-it, .tb-tile, .tb-name")) {
          const r = el.getBoundingClientRect(), p = el.closest(".tb").getBoundingClientRect();
          if (r.right > p.right + 1 || r.left < p.left - 1) bad.push(`${el.className}:${Math.round(r.left)}-${Math.round(r.right)} vs ${Math.round(p.left)}-${Math.round(p.right)}`);
        }
        return bad.slice(0, 5);
      });
      assert.deepEqual(over, [], `${width}px ${theme}: nothing leaves the board`);
      const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert.ok(docOverflow <= 1, `${width}px: no sideways page scroll (${docOverflow})`);
      if (shotsOut) await page.screenshot({ path: join(shotsOut, `board-40lanes-${width}-${theme}.png`) });
    }
  });
});

test("Board rework: blocked and needs-you cards wrap whole, long lane names stop at 3 lines, a hiding filter clears the selection, Close returns focus (UX 2, 3, 9)", { skip: browserSkip }, async t => {
  const longName = "Lane with an extremely long name that keeps going and going and going and going and going and going and going and going";
  const reg = { ...registry, teams: registry.teams.map(tm => tm.id === "vibesquad" ? { ...tm, lanes: [...tm.lanes, { id: "longone", name: longName }] } : tm) };
  const goal = `Rollout of the long-named thing ${"with a title that needs to wrap ".repeat(6)}`, reason = `Waits on the owner to approve ${"the full condition ".repeat(8)}end.`;
  const status = { ...boardStatus, laneBlocked: { ...boardStatus.laneBlocked, "vibesquad/longone": [{ id: "lo1", goal, reason, needsOwner: true }] } };
  const routes = boardRoutes(status).map(r => r[0].endsWith("/api/teams") ? [r[0], route => route.fulfill({ json: reg })] : r);
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 150_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const [width, height] of [[1440, 900], [840, 900]]) {
      const { page, board } = await openBoard(openPage, baseUrl, { routes, viewport: { width, height } });
      const card = board.locator(".tb-it", { hasText: "Rollout of the long-named thing" });
      await card.scrollIntoViewIfNeeded();
      const geo = await card.evaluate((el, width) => { const b = el.querySelector("b"), sm = el.querySelector("small"), u = el.querySelector("u");
        return { titleCut: b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1, reasonCut: sm.scrollHeight > sm.clientHeight + 1,
          badgeBelow: width < 900 ? u.getBoundingClientRect().top >= b.getBoundingClientRect().bottom - 1 : true, reasonText: sm.textContent }; }, width);
      assert.equal(geo.titleCut, false, `${width}: the whole title is on the card`);
      assert.equal(geo.reasonCut, false, `${width}: the whole reason is on the card`);
      assert.equal(geo.badgeBelow, true, `${width}: the needs-you badge sits below the title at narrow widths`);
      assert.equal(geo.reasonText, reason);
      const name = board.locator('.tb-lane[data-lane="longone"] .tb-name');
      const lines = await name.locator("b").evaluate(el => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
      assert.ok(lines <= 3, `${width}: lane name takes ${lines} lines`);
      assert.match(await name.getAttribute("title"), new RegExp(longName));
      // Selecting a card, then a filter that hides it: details close and nothing else opens.
      const dock = board.locator(".tb-it", { hasText: "Dock rework" });
      await dock.click();
      await board.locator(".tb-detail").waitFor();
      await board.locator('.tb-tile[data-bucket="active"]').click();
      assert.equal(await board.locator(".tb-detail").count(), 0, `${width}: the hidden card's details are gone`);
      await board.locator('.tb-tile[data-bucket="active"]').click();
      // Close by keyboard returns focus to the card.
      await dock.click();
      const close = board.getByRole("button", { name: "Close details" });
      await close.focus();
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-item")?.includes("sh1"));
      assert.equal(await board.locator(".tb-detail").count(), 0);
    }
  });
});

// ---- T2b round 3: tab return, cold stall, selection by key, Exploring order, Coming wrap ----
// A page clock the test can move: Date.now() = real time + window.__skew (ms).
const skewInit = "const __now = Date.now.bind(Date); window.__skew = 0; Date.now = () => __now() + window.__skew;";
const swapRoute = (routes, part, fn) => routes.map(r => r[0].includes(part) ? [r[0], fn] : r);

test("R4: returning to the tab refreshes BOTH feeds and the clock, one request each even when focus and visibilitychange fire together", { skip: browserSkip }, async t => {
  const hits = { scheduler: 0, proposals: 0 };
  // The page clock starts at a fixed instant and runs in real time from there, so "6m ago" does not depend on when this module loaded.
  const FIXED = Date.parse("2026-12-20T12:00:00Z");
  const fixedClock = `const __now = Date.now.bind(Date); const __t0 = __now(); window.__skew = 0; Date.now = () => ${FIXED} + (__now() - __t0) + window.__skew;`;
  const fixedStatus = { ...boardStatus, work: boardStatus.work.map(w => w.workId === "ghost-run"
    ? { ...w, dispatch: { attempts: [{ ...w.dispatch.attempts[0], ts: new Date(FIXED - 6 * 60_000).toISOString() }] } } : w) };
  let routes = swapRoute(boardRoutes(), "proposals/find", route => { hits.proposals++; return route.fulfill({ json: { ok: true, items: [] } }); });
  routes = swapRoute(routes, "scheduler/status", route => route.fulfill({ json: fixedStatus }));
  // The shell has its own scheduler-status consumer; count only the board's request (fetch with cache: "no-store").
  const countInit = `${fixedClock} const __f = window.fetch.bind(window); window.__boardSched = 0; window.fetch = (i, o) => { if (String(i).includes("scheduler/status") && o && o.cache === "no-store") window.__boardSched++; return __f(i, o); };`;
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, board } = await openBoard(openPage, baseUrl, { routes, init: countInit });
    await board.getByText("Open attempt only").waitFor();
    await page.waitForTimeout(1300); // past the de-dupe gap after the first load
    const sched = () => page.evaluate(() => window.__boardSched);
    const before = { ...hits, scheduler: await sched() };
    const ghost = board.locator('[data-item^="work:"]', { hasText: "Open attempt only" });
    await ghost.click(); // its details carry the clock-based "Dispatched 6m ago"
    const detail = board.getByLabel("Selected item");
    assert.match(await detail.innerText(), /Dispatched 6m ago/);
    // Baseline: one plain focus. The shell's cockpit has its own proposals hook, so two requests can be two hooks; what must hold is that
    // focus + visibilitychange together cost no more than focus alone, and that the board's scheduler request is exactly one.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(600);
    const one = { scheduler: await sched() - before.scheduler, proposals: hits.proposals - before.proposals };
    assert.equal(one.scheduler, 1, "one board scheduler request per return");
    assert.ok(one.proposals >= 1, "a return refreshes the proposals feed, not only the scheduler");
    await page.waitForTimeout(1300);
    const mid = { scheduler: await sched(), proposals: hits.proposals };
    // The tab was in the background for 10 minutes: the interval did not run. Returning fires focus and visibilitychange together.
    await page.evaluate(() => { window.__skew = 10 * 60_000; window.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange")); });
    await page.waitForFunction(() => /Dispatched 16m ago/.test(document.querySelector('[aria-label="Selected item"]')?.textContent ?? ""), null, { timeout: 5000 });
    await page.waitForTimeout(500);
    assert.equal(await sched() - mid.scheduler, 1, "focus + visibilitychange: still one scheduler request");
    assert.equal(hits.proposals - mid.proposals, one.proposals, "focus + visibilitychange: no more proposal requests than focus alone");
    // The clock caught up from the same return event (16m = the 6m ago row plus 10 minutes), without waiting for the 30 s interval.
  });
});

test("R4: a first load that never answers reaches the partial board with Retry instead of loading forever", { skip: browserSkip }, async t => {
  let hang = true;
  const routes = swapRoute(boardRoutes(), "scheduler/status", route => hang ? new Promise(() => {}) : route.fulfill({ json: boardStatus }));
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({ url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Atimeline",
      contextOptions: { viewport: { width: 1920, height: 1080 } }, initScript: boardInit(skewInit), routeHandlers: routes, defaultTimeout: 10_000 });
    const board = page.getByTestId("timeline-board");
    await board.getByText("Loading the board…").waitFor();
    await page.evaluate(() => { window.__skew = 25_000; window.dispatchEvent(new Event("focus")); });
    const notice = board.locator(".tb-notice");
    await notice.waitFor();
    assert.match(await notice.innerText(), /Some work couldn't load\. Active and Blocked counts may be incomplete, and upcoming work may be missing\./);
    assert.ok(await board.locator(".tb-lane").count() > 0, "the roster's rows are on the partial board");
    hang = false;
    await notice.getByRole("button", { name: "Retry" }).click();
    await board.getByText("Dock rework").waitFor();
    await notice.waitFor({ state: "detached" });
  });
});

test("B: the first load stalls at 20 s, and a late first response completes the board by itself", { skip: browserSkip }, async t => {
  let release = null;
  const held = new Promise(resolve => { release = resolve; });
  const routes = swapRoute(boardRoutes(), "scheduler/status", async route => { await held; return route.fulfill({ json: boardStatus }).catch(() => {}); });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({ url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Atimeline",
      contextOptions: { viewport: { width: 1920, height: 1080 } }, initScript: boardInit(skewInit), routeHandlers: routes, defaultTimeout: 10_000 });
    const board = page.getByTestId("timeline-board");
    await board.getByText("Loading the board…").waitFor();
    await page.evaluate(() => { window.__skew = 15_000; window.dispatchEvent(new Event("focus")); });
    await page.waitForTimeout(1500);
    assert.equal(await board.locator(".tb-notice").count(), 0, "15 s: still loading, no partial board");
    await page.evaluate(() => { window.__skew = 25_000; window.dispatchEvent(new Event("focus")); });
    await board.locator(".tb-notice").waitFor();
    release();
    await board.getByText("Dock rework").waitFor();
    await board.locator(".tb-notice").waitFor({ state: "detached" });
  });
});

test("M2: a held first load shows the stall and Retry by 21 s of page time with no focus event (one-shot cold timer, not the 30 s tick)", { skip: browserSkip }, async t => {
  const routes = swapRoute(boardRoutes(), "scheduler/status", () => new Promise(() => {}));
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({ url: null, contextOptions: { viewport: { width: 1920, height: 1080 } }, initScript: boardInit(), routeHandlers: routes, defaultTimeout: 10_000 });
    await page.clock.install();
    await page.goto(baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=1&agent=station%3Atimeline", { waitUntil: "domcontentloaded" });
    const board = page.getByTestId("timeline-board");
    await board.getByText("Loading the board…").waitFor();
    await page.clock.runFor(15_000);
    assert.equal(await board.locator(".tb-notice").count(), 0, "15 s: still loading");
    await page.clock.runFor(6_000); // 21 s in all; the 30 s interval has not fired and no focus event was sent
    await board.locator(".tb-notice").getByRole("button", { name: "Retry" }).waitFor();
  });
});

test("A: the Active tile says how many agents run in visible and in hidden lanes, and no line when none is hidden", { skip: browserSkip }, async t => {
  const hiddenReg = { ...registry, teams: registry.teams.map(tm => tm.id === "vibesquad" ? { ...tm, lanes: tm.lanes.map(l => l.id === "riffbot" ? { ...l, hidden: true } : l) } : tm) };
  const routes = swapRoute(boardRoutes(), "/api/teams", r => r.fulfill({ json: hiddenReg }));
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const plain = await openBoard(openPage, baseUrl, { status: boardStatus });
    await plain.board.locator(".tb-lane").first().waitFor();
    const tile = b => b.locator('.tb-tile[data-bucket="active"] i');
    assert.doesNotMatch(await tile(plain.board).innerText(), /visible lanes|hidden lanes/, "no agent in a hidden lane: no line");
    const hid = await openBoard(openPage, baseUrl, { routes });
    await hid.board.locator(".tb-lane").first().waitFor();
    assert.match(await tile(hid.board).innerText(), /\d+ in visible lanes · [1-9]\d* in hidden lanes/);
  });
});

test("R5: details follow the current board: a refreshed reason shows in Selected and in Ask about this; a vanished card closes the details", { skip: browserSkip }, async t => {
  let status = boardStatus;
  const routes = swapRoute(boardRoutes(), "scheduler/status", route => route.fulfill({ json: status }));
  const withReason = reason => ({ ...boardStatus, laneBlocked: { "vibesquad/shell": [{ id: "sh1", goal: "Dock rework", reason, needsOwner: true }, { id: "sh2", goal: "Splitters" }] } });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page, board } = await openBoard(openPage, baseUrl, { routes });
    const card = board.locator('[data-item="blocked:shell:sh1"]');
    await card.click();
    const detail = board.getByLabel("Selected item");
    assert.match(await detail.innerText(), /waits on owner budget/);
    status = withReason("first changed reason");
    await page.waitForTimeout(1300);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await board.locator('[data-item="blocked:shell:sh1"]', { hasText: "first changed reason" }).waitFor();
    assert.match(await detail.innerText(), /first changed reason/, "Selected shows the refreshed reason");
    assert.doesNotMatch(await detail.innerText(), /waits on owner budget/);
    await board.getByRole("button", { name: "Ask about this", exact: true }).click();
    assert.match(await page.getByPlaceholder("Steer Overlord").inputValue(), /reason: first changed reason/, "Ask uses the resolved item, not a saved copy");
    // The card disappears: details close, nothing else opens.
    status = { ...boardStatus, laneBlocked: { "vibesquad/shell": [{ id: "sh2", goal: "Splitters" }] }, laneBlockedTotal: {} };
    await page.waitForTimeout(1300);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await detail.waitFor({ state: "detached" });
    assert.equal(await board.locator('[data-item="blocked:shell:sh1"]').count(), 0);
  });
});

test("R7: the Coming filter wraps titles and lane names in full at 840, 1440 and 2560", { skip: browserSkip }, async t => {
  const lanes = Array.from({ length: 4 }, (_, i) => ({ id: `rl${i}`, name: `Regional rollout group ${i} for the new desktop project picker with a very long lane name` }));
  const reg = { ...registry, teams: registry.teams.map(tm => tm.id === "vibesquad" ? { ...tm, lanes: [...tm.lanes, ...lanes] } : tm) };
  const status = { ...boardStatus, work: lanes.map((l, i) => ({ project: "vibesquad", workId: `rw${i}`, lane: l.id, state: "queued", waveNumber: 1,
    nextAction: `Verify the desktop project picker after restarting with the old workspace configuration, regional rollout group ${i}` })) };
  const routes = swapRoute(boardRoutes(status), "/api/teams", r => r.fulfill({ json: reg }));
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 150_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const [width, height] of [[840, 900], [1440, 900], [2560, 1440]]) {
      const { page, board } = await openBoard(openPage, baseUrl, { routes, viewport: { width, height }, theme: "light" });
      await board.locator('.tb-lane[data-lane="rl0"]').waitFor();
      await board.locator('.tb-tile[data-bucket="coming"]').click();
      const clipped = await board.evaluate(root => {
        const bad = [];
        for (const el of root.querySelectorAll('.tb-lane .tb-it[data-bucket="coming"] b, .tb-lane .tb-name b, .tb-lane .tb-name code')) {
          const cs = getComputedStyle(el);
          if (cs.textOverflow === "ellipsis" || el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) bad.push(`${el.tagName} ${el.textContent.slice(0, 40)} ${cs.textOverflow} ${el.scrollWidth}/${el.clientWidth} ${el.scrollHeight}/${el.clientHeight}`);
        }
        return bad;
      });
      assert.deepEqual(clipped, [], `${width}: nothing is cut`);
      await page.context().close();
    }
  });
});

test("Capture T2b board shots (set T2B_SHOTS_DIR)", { skip: browserSkip || (!shotsOut ? "set T2B_SHOTS_DIR to capture board shots" : false) }, async t => {
  mkdirSync(shotsOut, { recursive: true });
  const swap = (routes, fn) => routes.map(r => r[0].includes("scheduler/status") ? [r[0], fn] : r);
  const down = swap(boardRoutes(), route => route.fulfill({ status: 503 }));
  let fail = false;
  const flaky = swap(boardRoutes(), route => fail ? route.fulfill({ status: 503 }) : route.fulfill({ json: boardStatus }));
  const busy = boardRoutes(busyStatus());
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 600_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      for (const [w, h] of [[1440, 900], [2560, 1440], [840, 900]]) {
        const viewport = { width: w, height: h };
        const shot = async (name, page) => page.screenshot({ path: join(shotsOut, `${name}-${w}-${theme}.png`), animations: "disabled" });
        const n = await openBoard(openPage, baseUrl, { status: boardStatus, viewport, theme });
        await n.board.locator(".tb-lane").first().waitFor();
        await shot("normal", n.page);
        const b = await openBoard(openPage, baseUrl, { routes: busy, viewport, theme });
        await b.board.locator('.tb-lane[data-lane="crowd"]').waitFor();
        await shot("busy", b.page);
        const f = await openBoard(openPage, baseUrl, { routes: down, viewport, theme });
        await f.board.locator(".tb-notice").waitFor();
        await shot("failed-first-load", f.page);
        fail = false;
        const s = await openBoard(openPage, baseUrl, { routes: flaky, viewport, theme });
        await s.board.getByText("Dock rework").waitFor();
        fail = true;
        await s.page.waitForTimeout(1300);
        await s.page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await s.board.locator(".tb-notice").waitFor();
        await shot("stale-refresh", s.page);
      }
    }
    const longName = n => `Lane ${n} with an extremely long name that keeps going ${"and going ".repeat(6)}`;
    const lanes = Array.from({ length: 6 }, (_, i) => ({ id: `l${i}`, name: longName(i) }));
    const reg = { ...registry, teams: registry.teams.map(tm => tm.id === "vibesquad" ? { ...tm, lanes: [...tm.lanes, ...lanes] } : tm) };
    const longStatus = { ...boardStatus, laneBlocked: { ...boardStatus.laneBlocked,
      "vibesquad/l0": [{ id: "lo1", goal: `Rollout of the long-named thing ${"with a title that needs to wrap ".repeat(6)}`, reason: `Waits on the owner to approve ${"the full condition ".repeat(8)}end.`, needsOwner: true },
        { id: "lo2", goal: "Review retry", reason: "Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}} https://api.example.test/v1/messages" }] },
      work: [...boardStatus.work, ...lanes.map((l, i) => ({ project: "vibesquad", workId: `lw${i}`, lane: l.id, state: "active", nextAction: `Long lane job ${i}` }))] };
    const routes = boardRoutes(longStatus).map(r => r[0].endsWith("/api/teams") ? [r[0], route => route.fulfill({ json: reg })] : r);
    const l = await openBoard(openPage, baseUrl, { routes, viewport: { width: 1440, height: 900 }, theme: "light" });
    await l.board.locator('.tb-lane[data-lane="l0"]').waitFor();
    await l.page.screenshot({ path: join(shotsOut, "long-names-1440-light.png"), animations: "disabled" });
  });
});

test("Capture T2b round 3 shots (set T2B_SHOTS_DIR)", { skip: browserSkip || (!shotsOut ? "set T2B_SHOTS_DIR to capture board shots" : false) }, async t => {
  mkdirSync(shotsOut, { recursive: true });
  const out = name => join(shotsOut, name);
  const hiddenReg = { ...registry, teams: registry.teams.map(tm => tm.id === "vibesquad" ? { ...tm, lanes: [...tm.lanes.map(l => l.id === "riffbot" ? { ...l, hidden: true } : l), { id: "sec-audit", name: "Security audit", hidden: true }] } : tm) };
  const hiddenStatus = { ...boardStatus, work: [...boardStatus.work,
    { project: "vibesquad", workId: "sec-run", lane: "sec-audit", state: "active", nextAction: "Audit token handling", dispatch: { attempts: [{ agentId: "nobody-sec", profile: "Implement", ts: new Date(Date.now() - 4 * 60_000).toISOString() }] } },
    { project: "vibesquad", workId: "sec-next", lane: "sec-audit", state: "queued", nextAction: "Review key rotation" }] };
  const hiddenRoutes = swapRoute(boardRoutes(hiddenStatus), "/api/teams", r => r.fulfill({ json: hiddenReg }));
  const down = swapRoute(boardRoutes(), "scheduler/status", route => route.fulfill({ status: 503 }));
  const many = Array.from({ length: 12 }, (_, i) => ({ id: `qa-${i}`, name: `Passive exploration ${i}` }));
  const expReg = { ...registry, teams: registry.teams.map(tm => tm.id === "vibesquad" ? { ...tm, lanes: [...tm.lanes, ...many] } : tm) };
  const expRoutes = [...swapRoute(boardRoutes(), "/api/teams", r => r.fulfill({ json: expReg })),
    ["**/__vibesquad/proposals/stages", r => r.fulfill({ json: { stages: { vibesquad: Object.fromEntries(many.map(l => [l.id, { stage: "exploring" }])) } } })]];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 600_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const [w, h, theme, name] of [[1440, 900, "dark", "normal-1440-dark"], [1440, 900, "light", "normal-1440-light"], [2560, 1440, "dark", "normal-2560-dark"]]) {
      const n = await openBoard(openPage, baseUrl, { status: boardStatus, viewport: { width: w, height: h }, theme });
      await n.board.locator(".tb-lane").first().waitFor();
      await n.page.screenshot({ path: out(`${name}.png`), animations: "disabled" });
    }
    const hid = await openBoard(openPage, baseUrl, { routes: hiddenRoutes, viewport: { width: 1440, height: 900 }, theme: "dark" });
    assert.match(await hid.board.locator('.tb-tile[data-bucket="active"] i').innerText(), /\d+ in visible lanes · \d+ in hidden lanes/, "A: the Active tile splits visible and hidden lanes");
    await hid.page.screenshot({ path: out("hidden-lane-active-1440-dark.png"), animations: "disabled" });
    await hid.board.locator('.tb-lane[data-lane="sec-audit"]').scrollIntoViewIfNeeded();
    await hid.page.screenshot({ path: out("hidden-lane-active-1440-dark-scrolled.png"), animations: "disabled" });
    const com = await openBoard(openPage, baseUrl, { status: boardStatus, viewport: { width: 840, height: 900 }, theme: "light" });
    await com.board.locator(".tb-lane").first().waitFor();
    await com.board.locator('.tb-tile[data-bucket="coming"]').click();
    await com.page.screenshot({ path: out("coming-filter-840-light.png"), animations: "disabled" });
    const ex = await openBoard(openPage, baseUrl, { routes: expRoutes, viewport: { width: 1440, height: 900 }, theme: "dark" });
    await ex.board.locator(".tb-quiet > button").click();
    await ex.board.locator(".tb-quiet-list").waitFor();
    await ex.board.locator(".tb-quiet-list li", { hasText: "Passive exploration 0" }).waitFor();
    await ex.page.screenshot({ path: out("exploring-overflow-1440-dark.png"), animations: "disabled" });
    const f = await openBoard(openPage, baseUrl, { routes: down, viewport: { width: 1440, height: 900 }, theme: "dark" });
    await f.board.locator(".tb-notice").waitFor();
    await f.page.screenshot({ path: out("first-load-failure-1440-dark.png"), animations: "disabled" });
    const wv = await openTimeline(openPage, baseUrl, { viewport: { width: 1440, height: 900 }, theme: "dark" });
    await (wv.page ?? wv).screenshot({ path: out("waves-1440-dark.png"), animations: "disabled" });
  });
});

test("R4: axis heading names live and finished work; Promise tiles show in full at 1440 and 840; Coming titles wrap on the Board", { skip: browserSkip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 150_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) for (const width of [1440, 840]) {
      const { page, board } = await openBoard(openPage, baseUrl, { status: boardStatus, viewport: { width, height: 900 }, theme });
      await board.locator(".tb-lane").first().waitFor();
      if (width === 1440) {
        assert.equal(await board.locator(".tb-axis span").first().innerText().then(s => s.toLowerCase()), "active · recently finished");
        assert.equal(await board.locator(".tb-axis span").first().evaluate(el => el.getClientRects()[0].height < 2 * parseFloat(getComputedStyle(el).lineHeight || "16")), true, "axis heading does not wrap");
        const clippedTitles = await board.evaluate(root => [...root.querySelectorAll(".tb-coming .tb-it b")].filter(el => /quota left/.test(el.textContent) && (el.scrollHeight > el.clientHeight + 1 || getComputedStyle(el).textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1)).map(el => el.textContent));
        assert.deepEqual(clippedTitles, [], "the Honor-manual-picks Coming title shows its condition (wraps to two lines)");
        assert.ok(await board.locator(".tb-coming .tb-it b", { hasText: "quota left" }).count() > 0, "that Coming card is on the Board (picked; Features is the default since idea-3140)");
      }
      const tiles = page.locator(".shell-v2-tile");
      if (await tiles.count()) {
        const cut = await tiles.evaluateAll(nodes => nodes.flatMap(n => [...n.children].filter(c => c.scrollWidth > c.clientWidth + 1).map(c => c.textContent)));
        assert.deepEqual(cut, [], `${theme} ${width}: tile labels and values are not cut`);
      }
      await page.context().close();
    }
  });
});
