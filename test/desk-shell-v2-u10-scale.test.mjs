import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

// Supply the basic browser globals read by the UI modules at import time.
globalThis.document = { addEventListener() {}, documentElement: { dataset: {}, style: { setProperty() {} } } };
globalThis.localStorage = { getItem: () => null };
after(() => { delete globalThis.document; delete globalThis.localStorage; });

const vite = await createServer({
  configFile: false,
  cacheDir: process.env.TMPDIR,
  plugins: [react(), {
    name: "stub-browser-terminal",
    transform(_source, id) {
      if (id.endsWith("/src/TerminalPanel.tsx")) return "export const TerminalPanel = () => null;";
    },
  }],
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
after(() => vite.close());
const { BoringHome } = await vite.ssrLoadModule("/src/BoringHome.tsx");
const { BoringInbox, needsYouRows } = await vite.ssrLoadModule("/src/BoringInbox.tsx");
const { BoringStationBar } = await vite.ssrLoadModule("/src/BoringStationBar.tsx");
const { boringActiveSelection, boringSidebarModel } = await vite.ssrLoadModule("/src/BoringAde.tsx");
const { isCountedAttention, needsYouTotal } = await vite.ssrLoadModule("/src/attentionItems.ts");
const { groupFeedBySquad } = await vite.ssrLoadModule("/src/BoringDecisionDesk.tsx");
const { computeDecideCounts } = await vite.ssrLoadModule("/src/decideCounts.ts");
const { buildDecisionPills, filterDecisionItems, visibleSquadIds } = await vite.ssrLoadModule("/src/decisionFilter.ts");

const now = Date.parse("2026-12-19T00:00:00Z");
const render = (Component, props) => renderToStaticMarkup(createElement(Component, props));
const matches = (html, pattern) => [...html.matchAll(pattern)].length;

function fixture() {
  const decisions = [];
  const views = Array.from({ length: 5 }, (_, project) => {
    const team = { id: `project-${project}`, name: `Project ${project}`, paths: [], lanes: [] };
    const lanes = Array.from({ length: 20 }, (_, index) => {
      const id = `unit-${project}-${index}`;
      const lane = { id, name: `Unit ${project}/${index}`, code: id };
      team.lanes.push(lane);
      const updatedAt = new Date(now - (index + 1) * 60_000).toISOString();
      const tone = index < 2 ? "permission" : index < 4 && project === 4 ? "error" :
        index < 16 ? "needs-you" : index < 18 ? "finished" : null;
      const member = {
        agent: { id: `worker-${id}`, title: lane.name, status: "idle", updatedAt, labels: {} },
        kind: "worker", laneId: id, attention: tone && { tone, reason: `${tone} for ${id}` },
      };
      if (!tone) decisions.push({
        id: `decision-${id}`, squad: team.id, squadName: team.name, lane: id,
        kind: "yesno", ask: `Approve ${id}?`, ts: Date.parse(updatedAt),
      });
      return { lane, members: [member] };
    });
    return { team, lanes, members: lanes.flatMap(lane => lane.members), running: 0 };
  });
  return { views, decisions };
}

function shell(views, decisions) {
  const rows = needsYouRows(views, now);
  const pending = rows.filter(({ item }) => isCountedAttention(item));
  const projects = views.map(({ team }) => team);
  const models = views.map(view => boringSidebarModel(view, now));
  const pills = buildDecisionPills(views, [], decisions, {});
  const feed = groupFeedBySquad(filterDecisionItems(decisions, visibleSquadIds(pills.all)));
  const selectionInput = { views, teamId: null, agentId: null, laneId: null, role: "lead", workerId: null };
  const selection = boringActiveSelection({ ...selectionInput, mode: "decisions" });
  const focused = boringActiveSelection({ ...selectionInput, mode: "chat", agentId: "worker-unit-4-19" });
  const inbox = { views, rows, now, logs: [] };
  const decideCounts = computeDecideCounts({ decisions, views, folders: [], chatOffersByProject: new Map(), decisionsKnown: true });
  return {
    rows, pending, models, pills, feed, focused,
    home: render(BoringHome, { owner: "Owner", views, folders: [], attention: pending, decisions, decideCount: decideCounts.total, now, projectModel: boringSidebarModel, renderDirection: () => null }),
    collapsed: render(BoringInbox, inbox),
    expanded: render(BoringInbox, { ...inbox, showEveryRow: true }),
    station: render(BoringStationBar, {
      selection, crumbs: [], projects, attentionCount: decideCounts.total,
      attentionError: pending.some(({ item }) => item.kind === "error"),
    }),
  };
}

test("100 units keep Home, Decide, Needs you and project badges in agreement", () => {
  const { views, decisions } = fixture();
  const result = shell(views, decisions);
  assert.equal(views.flatMap(view => view.lanes).length, 100);
  assert.equal(new Set(result.rows.map(({ item }) => item.id)).size, 90);
  assert.equal(needsYouTotal(views, now), 80);
  assert.equal(result.pending.length, 80);
  assert.deepEqual(result.models.map(model => model.totalNeedsYou), [16, 16, 16, 16, 16]);
  assert.deepEqual(result.models.map(model => model.projectErr), [false, false, false, false, true]);
  for (const model of result.models) {
    assert.deepEqual(model.conversations.map(lane => lane.needsYou), [...Array(16).fill(1), 0, 0, 0, 0]);
  }
  assert.deepEqual(result.pills.all.map(pill => pill.openCount), [2, 2, 2, 2, 2]);
  assert.deepEqual(result.feed.map(group => group.items.length), [2, 2, 2, 2, 2]);
  assert.deepEqual(new Set(result.feed.flatMap(group => group.items.map(item => item.id))), new Set(decisions.map(item => item.id)));
  assert.equal(result.focused.rowKey, "project-4|worker:worker-unit-4-19");
  assert.equal(result.focused.laneId, "unit-4-19");

  assert.match(result.collapsed, /data-testid="boring-needs-you-count">80</);
  assert.equal(matches(result.collapsed, /data-testid="boring-needs-you-item"/g), 5);
  assert.match(result.collapsed, /75 more/);
  assert.equal(matches(result.expanded, /data-testid="boring-needs-you-item"/g), 80);
  assert.doesNotMatch(result.expanded, /data-kind="finished"|data-testid="boring-needs-you-more"/);
  assert.match(result.collapsed, /Done recently · 8/);
  const [homeDecide] = result.home.match(/<section[^>]+aria-labelledby="home-decide"[\s\S]*?<\/section>/) ?? [];
  assert.ok(homeDecide, "Home shows a Decide section");
  assert.match(homeDecide, /title="Open items">10</);
  assert.equal(matches(homeDecide, /class="home-row-link"/g), 5);
  assert.match(homeDecide, /5 more in Decide/);
  assert.match(result.station, /aria-label="Decide, 10 open" aria-current="page"/);
  assert.match(result.station, /data-testid="boring-decisions-nav-count"[^>]+data-tone="error">· 10</);

  const withoutError = shell(views.slice(0, 4), decisions.filter(item => item.squad !== "project-4"));
  assert.match(withoutError.station, /data-testid="boring-decisions-nav-count"[^>]+data-tone="attention">· 8</);
});

test("ten warm 100-unit derivation and SSR passes fit a generous 2s budget", (t) => {
  const { views, decisions } = fixture();
  shell(views, decisions);
  // Measure this process's CPU time, not wall time: a starved CPU (parallel browser groups) must not
  // count as slow code. The 2000 ms budget itself is unchanged.
  const start = process.cpuUsage();
  const wallStart = performance.now();
  for (let pass = 0; pass < 10; pass++) shell(views, decisions);
  const used = process.cpuUsage(start);
  const elapsed = (used.user + used.system) / 1000;
  t.diagnostic(`10 passes: ${elapsed.toFixed(1)} ms CPU (${(performance.now() - wallStart).toFixed(1)} ms wall)`);
  assert.ok(elapsed < 2000, `100-unit shell exceeded the 2000 ms budget (${elapsed.toFixed(1)} ms)`);
});

const errorAttention = { tone: "error", reason: "Insufficient Balance" };
const previousError = { lastError: errorAttention.reason, attentionTimestamp: "2026-12-17T00:00:00Z" };

for (const [label, status, fields, attention, active] of [
  ["archived timestamp", "error", { archivedAt: "2026-12-18T00:00:00Z" }, errorAttention, false],
  ["archived flag", "idle", { archived: true }, errorAttention, false],
  ["idle with an older error", "idle", previousError, errorAttention, false],
  ["idle with an inactive prior error", "idle", previousError, null, false],
  ["error cleared from attention", "error", previousError, null, false],
  ["live error status", "error", previousError, errorAttention, true],
  ["current idle error attention", "idle", { attentionTimestamp: new Date(now).toISOString() }, errorAttention, true],
]) {
  test(`Home lane, Bugs, Desk and project badges agree for ${label}`, () => {
    const team = { id: "project", name: "Project", paths: [], quickLanes: { bugs: "bugs" }, lanes: [
      { id: "feature", name: "Feature" },
      { id: "bugs", name: "Bugs", kind: "bug" },
      { id: "project", name: "RiffBot", hub: true },
    ] };
    const lanes = team.lanes.map(lane => {
      const agent = { id: lane.id, status, updatedAt: new Date(now).toISOString(), labels: {}, ...fields };
      const member = { agent, kind: lane.hub ? "lead" : "worker", laneId: lane.id, attention };
      return { lane, members: [member], lead: lane.hub ? member : null };
    });
    const view = { team, lanes, members: lanes.flatMap(lane => lane.members), running: 0 };
    const result = shell([view], []);
    const [model] = result.models;
    assert.equal(model.core.bugs.pin?.lane.id, "bugs");
    assert.equal(model.conversations[0].err, active);
    assert.equal(model.core.bugs.err, active);
    assert.equal(model.core.overlord.err, active);
    assert.equal(model.deskErr, active);
    assert.equal(model.projectErr, active);
    assert.equal(result.pending.length, active ? 3 : 0);
    assert.equal(matches(result.home, /data-status="error">Error</g), active ? 3 : 0);
    // One Decide R2: Home project card "need you" badge matches Decide counts (0 when no decisions/proposals), not errored agents.
    assert.equal(matches(result.home, /home-attention/g), 0);
  });
}
