import "./setup/hermetic.mjs";
import { applyFolderOp } from "../server/teams-file.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildProjectFeatureRows,
  computePortfolioSpend,
  computePromisedProgress,
  formatWaitingDuration,
  HOME_FEATURES_VISIBLE,
  homeLimitsRows,
  recentAwayEntries,
  plainMergeText,
  onlyOldCrashes,
  buildHomePortfolio,
  homeTryLabel,
  resolveProjectStatusLine,
} from "../src/homePortfolio.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const NOW_FIXED = Date.parse("2026-12-23T18:00:00.000Z");
const distFontsDir = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "fonts");
const shotsDir = process.env.VS_TEST_HOME_MOCK_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-mock-home");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

// --- Unit tests for new pure helpers ---

test("computePromisedProgress computes percentage from real promises and falls back to null when absent", () => {
  assert.deepEqual(computePromisedProgress(null), { pct: null, done: 0, total: 0 });
  assert.deepEqual(computePromisedProgress({ projects: {}, work: [] }), { pct: null, done: 0, total: 0 });
  const result = computePromisedProgress({
    projects: {},
    work: [
      { workId: "w1", project: "alpha", lane: "core", state: "done" },
      { workId: "w2", project: "alpha", lane: "core", state: "active" },
    ],
    promises: [
      { project: "alpha", lane: "core", proposalId: "p1", landing: "landed" },
      { project: "alpha", lane: "core", proposalId: "p2", workIds: ["w1"] },
      { project: "alpha", lane: "core", proposalId: "p3", workIds: ["w2"] },
      { project: "alpha", lane: "core", proposalId: "p4", state: "planned" },
    ],
  });
  assert.deepEqual(result, { pct: 50, done: 2, total: 4 });
});

test("computePromisedProgress counts a promise whose recorded work went live, not one with work still open", () => {
  const status = { projects: {}, work: [], promises: [
    { project: "alpha", lane: "a", proposalId: "prop-1", title: "One Decide page", state: "awaiting-start" },
    { project: "alpha", lane: "a", proposalId: "prop-2", title: "Clean chat", state: "awaiting-start" },
    { project: "alpha", lane: "a", proposalId: "prop-3", title: "Usage page", state: "awaiting-start" },
    { project: "beta", lane: "a", proposalId: "prop-1", title: "One Decide page", state: "awaiting-start" },
  ] };
  const units = new Map([["alpha", [
    { unit: "u1", feature: "Other name", landedAt: 1, promiseId: "prop-1" },
    { unit: "u2", feature: "Clean chat", landedAt: 1 },
    { unit: "u3", feature: "Usage page", landedAt: 1 }, { unit: "u4", feature: "Usage page", landedAt: null },
  ]]]);
  assert.deepEqual(computePromisedProgress(status, units), { pct: 50, done: 2, total: 4 });
});

test("computePromisedProgress never counts a part-built promise as built", () => {
  const doneOf = (promise, units, work = []) => computePromisedProgress(
    { projects: {}, work, promises: [{ project: "Alpha", lane: "a", proposalId: "prop-1", state: "awaiting-start", ...promise }] },
    new Map([["alpha", units]]),
  ).done;
  const live = { unit: "u1", feature: "Usage page", landedAt: 1, promiseId: "prop-1" };
  assert.equal(doneOf({ title: "Usage page" }, [live]), 1);
  assert.equal(doneOf({ title: "Usage page" }, [live, { unit: "u2", feature: "Usage page polish", landedAt: null, promiseId: "prop-1" }]), 0, "open work under the same promise, other title");
  assert.equal(doneOf({ title: "Usage page" }, [{ ...live, feature: "Other" }, { unit: "u2", feature: "Usage page", landedAt: null }]), 0, "open work under the title, no promise id");
  const work = (state) => [{ workId: "w1", project: "alpha", lane: "a", state: "done" }, { workId: "w2", project: "alpha", lane: "a", state }];
  assert.equal(doneOf({ title: "Usage page", workIds: ["w1", "w2"] }, [live], work("in-progress")), 0, "linked work unfinished");
  assert.equal(doneOf({ title: "Usage page", workIds: ["w1", "w2"] }, [live], work("done")), 1);
  assert.equal(doneOf({ title: "?!" }, [{ unit: "u3", feature: null, landedAt: 1 }]), 0, "a title of only punctuation matches nothing");
  assert.equal(doneOf({ title: "?!" }, [live, { unit: "u3", feature: null, landedAt: null }]), 1, "nor does it match open unnamed work");
});

test("computePortfolioSpend sums recorded work spend and falls back to agentSpend or null", () => {
  assert.equal(computePortfolioSpend(null), null);
  assert.equal(computePortfolioSpend({ projects: {}, work: [{ workId: "w1", project: "a", lane: "a", state: "active" }] }), null);
  assert.equal(
    computePortfolioSpend({
      projects: {},
      work: [
        { workId: "w1", project: "a", lane: "a", state: "done", spend: { usd: 1.5 } },
        { workId: "w2", project: "b", lane: "b", state: "active", spend: { usd: 2.25 } },
      ],
    }),
    3.75,
  );
  assert.equal(
    computePortfolioSpend({
      projects: { a: { agentSpend: [{ agent: "x", usd: 4.2 }] } },
      work: [],
    }),
    4.2,
  );
});

test("recentAwayEntries flattens and sorts digest changes newest first", () => {
  assert.deepEqual(recentAwayEntries(null), []);
  const digest = {
    since: "2026-12-22T00:00:00.000Z",
    generatedAt: "2026-12-23T00:00:00.000Z",
    studioBudget: null,
    projects: [
      {
        projectId: "alpha",
        name: "Alpha",
        playable: [],
        decisions: { openCount: 0, recentCount: 0 },
        status: { posture: null, asleep: false, held: false, blockedCount: 0, budgetTracked: false, budget: "", stoppedAtBudget: null },
        changes: [
          {
            plan: null,
            entries: [
              { kind: "pass", at: "2026-12-22T10:00:00.000Z", text: "Older check passed" },
              { kind: "merge", at: "2026-12-22T12:00:00.000Z", text: "Newer change merged" },
            ],
          },
        ],
      },
    ],
  };
  const rows = recentAwayEntries(digest, 5);
  assert.deepEqual(rows.map(r => r.text), ["Newer change merged"], "an agent's own check report is not news");
});

test("Home names builds and merges in plain words, never by branch, commit or reviewer id", () => {
  const units = [{ unit: "hub-fin-try", feature: "Try page finished", landedAt: Date.parse("2026-12-22T11:00:00Z") },
    { unit: "hub-old", feature: "Old thing", landedAt: Date.parse("2026-12-01T11:00:00Z") }];
  assert.equal(plainMergeText("Merge hub-fin-join2: page update 2, steady chat (@vibesquad hub-fin-join2)"), "Page update 2, steady chat");
  assert.equal(plainMergeText("Merge hub-fin-try: x (@vibesquad)", units), "Try page finished");
  assert.equal(plainMergeText("Merged fix 6efa61cd7 reviewer rn-7f81ab22 idea-3586"), "Merged fix");
  assert.equal(plainMergeText(""), "");
  const v = (label, id = label, createdAt = "2026-12-22T10:00:00Z") => ({ kind: "version", versionId: id, label, status: "ready", createdAt, href: "http://x/", contextRefs: [], evidence: [], verdicts: [] });
  assert.equal(homeTryLabel(v("hub-fin-try @ 46a6b12f7"), units), "Try page finished");
  assert.equal(homeTryLabel(v("preview hub-newlook-join3@5ef55b7f")), "Newlook join3");
  assert.equal(homeTryLabel(v("pv_my0vyx75_35d0dd")), "New build");
  assert.equal(homeTryLabel(v("120ms parry buffer")), "120ms parry buffer");
  const digest = { since: "2026-12-22T00:00:00Z", projects: [{ projectId: "alpha", name: "Alpha", status: {}, playable: [v("hub-fin-try @ 46a6b12f7", "a"), v("hub-fin-try @ 56a6b12f7", "b", "2026-12-22T12:00:00Z")],
    changes: [{ plan: null, entries: [{ kind: "merge", at: "2026-12-22T11:00:05Z", text: "Merge hub-fin-try: x (@v)" }] }] }] };
  const byProject = new Map([["alpha", units]]);
  assert.deepEqual(recentAwayEntries(digest, 5, byProject).map(r => `${r.text} ${r.what}`), ["Try page finished went live"], "one row per feature, nothing older than the visit");
  const { active } = buildHomePortfolio(digest, [], {}, Date.parse("2026-12-22T13:00:00Z"), undefined, byProject);
  assert.equal(active.length, 1);
  assert.match(active[0].id, /"b"/, "the newest build of a feature is the one to try");
  const otherCase = new Map([["Alpha", units]]);
  assert.equal(recentAwayEntries(digest, 5, otherCase)[0].text, "Try page finished", "project ids match in any letter case");
  assert.equal(buildHomePortfolio(digest, [], {}, Date.parse("2026-12-22T13:00:00Z"), undefined, otherCase).active[0].label, "Try page finished");
});

test("two builds without a name of their own both stay in Ready to try", () => {
  const v = (label, createdAt) => ({ kind: "version", versionId: label, label, status: "ready", createdAt, href: `http://x/${label}`, contextRefs: [], evidence: [], verdicts: [] });
  const digest = { since: "2026-12-22T00:00:00Z", projects: [{ projectId: "alpha", name: "Alpha", status: {}, changes: [],
    playable: [v("pv_aaa111", "2026-12-22T10:00:00Z"), v("pv_bbb222", "2026-12-22T12:00:00Z"), v("5ef55b7f", "2026-12-22T11:00:00Z")] }] };
  const { active } = buildHomePortfolio(digest, [], {}, Date.parse("2026-12-22T13:00:00Z"));
  assert.deepEqual(active.map(row => [row.label, row.href]), [["New build", "http://x/pv_aaa111"], ["New build", "http://x/pv_bbb222"], ["New build", "http://x/5ef55b7f"]]);
});

test("formatWaitingDuration formats valid elapsed waits and returns null for invalid input", () => {
  const now = Date.parse("2026-12-23T18:00:00.000Z");
  assert.equal(formatWaitingDuration(null, now), null);
  assert.equal(formatWaitingDuration(now + 1000, now), null);
  assert.equal(formatWaitingDuration(now - 20_000, now), "just now");
  assert.equal(formatWaitingDuration(now - 45 * 60_000, now), "45m");
  assert.equal(formatWaitingDuration(now - 125 * 60_000, now), "2h 5m");
  assert.equal(formatWaitingDuration(now - 2 * 86_400_000, now), "2d");
});

test("homeLimitsRows picks tightest active limit bar per provider and skips off/uninstalled", () => {
  const rows = homeLimitsRows([
    {
      id: "alpha",
      label: "Provider A",
      status: "near cap",
      bars: [
        { kind: "limit", window: "weekly", leftPct: 65, leftText: "65% left", resetText: "resets 3d", stale: false },
        { kind: "limit", window: "5h", leftPct: 14, leftText: "14% left", resetText: "resets 2h", stale: false },
      ],
    },
    {
      id: "beta",
      label: "Provider B",
      status: "ok",
      bars: [{ kind: "limit", window: "weekly", leftPct: 38, leftText: "38% left", resetText: "resets 5d", stale: false }],
    },
    {
      id: "gamma",
      label: "Provider C",
      status: "ok",
      bars: [{ kind: "limit", window: "weekly", leftPct: 82, leftText: "82% left", resetText: "resets 6d", stale: false }],
    },
    {
      id: "off",
      label: "Disabled",
      status: "off",
      bars: [{ kind: "limit", window: "5h", leftPct: 5, leftText: "5% left", resetText: "", stale: false }],
    },
  ]);
  assert.deepEqual(
    rows.map(r => [r.id, r.leftPct, r.tone]),
    [["alpha", 14, "pink"], ["beta", 38, "amber"], ["gamma", 82, "mint"]],
  );
  assert.deepEqual(rows.map(r => r.usedPct), [86, 62, 18], "the bar fills by the share already used");
});

test("buildProjectFeatureRows orders blocked/needs-you/try-it/checking/building/ready-to-start and never lists bare lanes", () => {
  const now = Date.parse("2026-12-23T18:00:00.000Z");
  const scheduler = {
    projects: { alpha: { project: "alpha", held: false } },
    work: [
      { workId: "w-ready", project: "alpha", lane: "core", state: "queued", nextAction: "Queued docs refresh" },
      { workId: "w-build", project: "alpha", lane: "core", state: "active", nextAction: "Build parser upgrade", dispatch: { attempts: [{ agentId: "a-w1" }] } },
      { workId: "w-check", project: "alpha", lane: "ui", state: "evidence-ready", nextAction: "Verify drawer focus" },
      { workId: "w-held", project: "alpha", lane: "core", state: "held", nextAction: "Confirm cache retention", holdReason: "Needs owner call" },
      { workId: "w-stop", project: "alpha", lane: "core", state: "blocked", nextAction: "Release signing gate", reason: "Blocked on key" },
    ],
    promises: [
      { project: "alpha", lane: "docs", proposalId: "pr-plan", state: "awaiting-start", title: "Export bundle schema" },
    ],
  };
  const view = {
    team: { id: "alpha", name: "AlphaApp", paths: [], lanes: [{ id: "core", name: "Core engine" }, { id: "ui", name: "Layout pass" }, { id: "docs", name: "Guide draft" }] },
    lanes: [{
      lane: { id: "core", name: "Core engine" },
      members: [{ kind: "worker", agentType: "code", agent: { id: "a-w1", status: "running", title: "Builder", labels: {} } }],
      lead: null,
      brainstorm: null,
    }],
    members: [{ kind: "worker", agentType: "code", agent: { id: "a-w1", status: "running", title: "Builder", labels: {} } }],
    running: 1,
  };
  const tryRows = [
    { id: "try-1", projectId: "alpha", projectName: "AlphaApp", label: "Preview build A", href: "about:blank", noteCount: 1 },
  ];
  const rows = buildProjectFeatureRows({ projectId: "alpha", scheduler, view, activeTryRows: tryRows, now });
  assert.deepEqual(
    rows.map(r => [r.name, r.state]),
    [
      ["Release signing gate", "blocked"],
      ["Confirm cache retention", "needs you"],
      ["Preview build A", "try it"],
      ["Verify drawer focus", "checking"],
      ["Build parser upgrade", "building"],
      ["Export bundle schema", "ready to start"],
      ["Queued docs refresh", "ready to start"],
    ],
  );
  // Empty project with only lanes shows zero feature rows (never lists lanes)
  const emptyView = {
    team: { id: "gamma", name: "GammaSite", paths: [], lanes: [{ id: "site", name: "Landing page" }] },
    lanes: [{ lane: { id: "site", name: "Landing page" }, members: [], lead: null, brainstorm: null }],
    members: [],
    running: 0,
  };
  assert.deepEqual(buildProjectFeatureRows({ projectId: "gamma", scheduler, view: emptyView, activeTryRows: tryRows, now }), []);
});

const okProposal = (teamId, id, title, extra = {}) => ({
  teamId, laneId: "core",
  proposal: { id, status: "open", title, summary: "One line about the plan.", revision: 1, promise: { kind: "build" } },
  authorizationState: "none", ...extra,
});

test("buildProjectFeatureRows lists a waiting plan as needs your ok, with the id its Decide card carries", () => {
  const now = Date.parse("2026-12-23T18:00:00.000Z");
  const scheduler = {
    projects: { alpha: { project: "alpha", held: false } },
    work: [
      { workId: "w-held", project: "alpha", lane: "core", state: "held", nextAction: "Confirm cache retention", holdReason: "Needs owner call" },
      { workId: "w-check", project: "alpha", lane: "core", state: "evidence-ready", nextAction: "Verify drawer focus" },
    ],
  };
  const view = { team: { id: "Alpha", name: "AlphaApp", paths: [], lanes: [{ id: "core", name: "Core engine" }] }, lanes: [], members: [], running: 0 };
  const pending = [
    okProposal("Alpha", "prop-1", "Denser result cards"),
    okProposal("Alpha", "prop-2", "Already approved plan", { authorizationState: "authorized" }),
    okProposal("beta", "prop-3", "Another project's plan"),
  ];
  const rows = buildProjectFeatureRows({ projectId: "Alpha", scheduler, view, pending, now });
  assert.deepEqual(rows.map(r => [r.name, r.state, r.dotTone, r.decideId]), [
    ["Confirm cache retention", "needs you", "amber", undefined],
    ["Denser result cards", "needs your ok", "amber", "proposal:alpha:core:prop-1"],
    ["Verify drawer focus", "checking", "mint", undefined],
  ]);
  assert.ok(buildProjectFeatureRows({ projectId: "Alpha", scheduler, view, now }).every(r => r.state !== "needs your ok" && !r.decideId));
});

test("an old crash does not make a project need attention, and running work comes before a crash", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const crash = ago => ({ agent: { status: "error", updatedAt: new Date(now - ago).toISOString() } });
  assert.equal(onlyOldCrashes({ members: [crash(3 * 86_400_000)] }, now), true);
  assert.equal(onlyOldCrashes({ members: [crash(3 * 86_400_000), crash(60_000)] }, now), false);
  assert.equal(onlyOldCrashes({ members: [{ agent: { status: "error" } }] }, now), false, "an unknown time is not hidden");
  const base = { projectErr: true, isHeld: false, hasBuildingWork: true, decideCount: 2 };
  assert.equal(resolveProjectStatusLine({ ...base, runningAgents: 3 }).lead, "Building");
  assert.equal(resolveProjectStatusLine({ ...base, runningAgents: 0 }).lead, "Needs attention");
});

test("resolveProjectStatusLine never says Building when 0 agents are working", () => {
  assert.deepEqual(
    resolveProjectStatusLine({ projectErr: false, isHeld: false, runningAgents: 0, hasBuildingWork: true, decideCount: 1, asleep: false }),
    { state: "idle", lead: "Idle", needComma: false, needCount: 1 },
  );
  assert.deepEqual(
    resolveProjectStatusLine({ projectErr: false, isHeld: false, runningAgents: 2, hasBuildingWork: true, decideCount: 3, asleep: false }),
    { state: "running", lead: "Building", needComma: true, needCount: 3 },
  );
  assert.deepEqual(
    resolveProjectStatusLine({ projectErr: false, isHeld: false, runningAgents: 1, hasBuildingWork: false, decideCount: 0, asleep: false }),
    { state: "running", lead: "1 agent working", needComma: false, needCount: 0 },
  );
  assert.deepEqual(
    resolveProjectStatusLine({ projectErr: false, isHeld: false, runningAgents: 2, hasBuildingWork: false, decideCount: 1, asleep: false }),
    { state: "running", lead: "2 agents working", needComma: false, needCount: 1 },
  );
  assert.deepEqual(
    resolveProjectStatusLine({ projectErr: false, isHeld: true, runningAgents: 2, hasBuildingWork: true, decideCount: 0, asleep: false }),
    { state: "held", lead: "On hold", needComma: false, needCount: 0 },
  );
});

// --- Home and the Timeline read one truth ---

const MIN = 60_000;
const wtAgent = (unit, over = {}) => ({
  id: `a-${unit}`, status: "running", title: "Builder", createdAt: new Date(NOW_FIXED - 200 * MIN).toISOString(), updatedAt: new Date(NOW_FIXED - MIN).toISOString(),
  labels: { role: "worker", profile: "Implement" }, cwd: `/home/x/.vibesquad/worktrees/alpha/${unit}`, ...over,
});
function agreementCase(agents, units, laneId = "core") {
  const lane = { id: laneId, name: laneId };
  const members = agents.map(agent => ({ agent, kind: "worker", agentType: "implement", attention: agent.status === "error" ? { tone: "error", reason: "error" } : null }));
  const view = { team: { id: "alpha", name: "AlphaApp", paths: [], lanes: [lane] }, lanes: [{ lane, members }], members, running: 1 };
  const scheduler = { projects: {}, work: [], history: { generatedAt: NOW_FIXED, units } };
  return {
    home: buildProjectFeatureRows({ projectId: "alpha", scheduler, view, now: NOW_FIXED }),
    timeline: buildFeatureTimelineTiming({ status: scheduler, projectId: "alpha", pending: [], views: [view], now: NOW_FIXED, history: scheduler.history }),
  };
}

test("Home and the Timeline agree: merged work with a crashed agent is finished, an unmerged crash is frozen", () => {
  const key = "wt:alpha/card-grid";
  const crashed = wtAgent("card-grid", { status: "error", updatedAt: new Date(NOW_FIXED - 90 * MIN).toISOString() });
  const landed = { unit: "card-grid", feature: null, kind: null, writerStartAt: NOW_FIXED - 200 * MIN, lastEventAt: NOW_FIXED - 90 * MIN, landedAt: NOW_FIXED - 60 * MIN, landedSha: "abc1234" };
  const done = agreementCase([crashed], [landed]);
  assert.ok(done.timeline.finishedRows.some(r => r.key === key));
  assert.deepEqual(done.home, [], "finished work is not listed as open on Home");
  const open = agreementCase([crashed], []);
  assert.ok(open.timeline.rows[key].frozenMs > 0);
  assert.deepEqual(open.home.map(r => [r.featureKey, r.state, r.dotTone]), [[key, "frozen", "pink"]]);
});

test("Home and the Timeline agree: a worker that went quiet is frozen, not building, until it moves again", () => {
  const quiet = agreementCase([wtAgent("export", { updatedAt: new Date(NOW_FIXED - 180 * MIN).toISOString() })], []);
  assert.ok(quiet.timeline.rows["wt:alpha/export"].frozenMs > 0);
  assert.deepEqual(quiet.home.map(r => r.state), ["frozen"]);
  const moving = agreementCase([wtAgent("export")], []);
  assert.equal(moving.timeline.rows["wt:alpha/export"].frozenMs, null);
  assert.deepEqual(moving.home.map(r => r.state), ["building"]);
});

// --- Contrast helper ---

async function resolveRgba(locator, prop) {
  return locator.evaluate((el, cssProp) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d");
    const sample = color => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0, 0, 0, 0)";
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return { r, g, b, a: a / 255 };
    };
    if (cssProp === "color") return sample(getComputedStyle(el).color);
    let cur = el;
    while (cur) {
      const bg = getComputedStyle(cur).backgroundColor;
      if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
        const parsed = sample(bg);
        if (parsed.a > 0) return parsed;
      }
      cur = cur.parentElement;
    }
    return { r: 0, g: 0, b: 0, a: 1 };
  }, prop);
}

// --- Synthetic fixtures (no mock sample names/numbers/times) ---

const NOW = Date.now();
const SYNTHETIC_TEAMS = {
  ok: true,
  revision: "home-mock-test",
  folders: [],
  teams: [
    {
      id: "alpha",
      name: "AlphaApp",
      color: "#9b72e8",
      paths: [],
      lanes: [
        { id: "core", name: "Core engine" },
        { id: "ui", name: "Layout pass" },
        { id: "docs", name: "Guide draft" },
      ],
    },
    {
      id: "beta",
      name: "BetaTool",
      color: "#4fd6cf",
      paths: [],
      lanes: [
        { id: "sync", name: "Sync worker" },
        { id: "cli", name: "CLI flags" },
      ],
    },
    {
      id: "gamma",
      name: "GammaSite",
      color: "#ffc46c",
      paths: [],
      lanes: [{ id: "site", name: "Landing page" }],
    },
  ],
};

function makeRoutes({ empty = false, chatAsks, proposals = () => ({ json: { ok: true, items: [] } }) } = {}) {
  const decisions = empty ? [] : [
    {
      id: "dec-alpha-1",
      squad: "alpha",
      squadName: "AlphaApp",
      lane: "core",
      kind: "yesno",
      ask: "Enable background indexing for the next preview build?",
      decides: "Changes tonight's preview build.",
      lean: "Yes",
      alts: ["No"],
      ts: NOW - 35 * 60_000,
      source: "log",
    },
    {
      id: "dec-beta-1",
      squad: "beta",
      squadName: "BetaTool",
      lane: "sync",
      kind: "answer",
      ask: "Retry interval for offline sync?",
      decides: "Sets backoff timing.",
      lean: "30s",
      alts: ["60s"],
      ts: NOW - 10 * 60_000,
      source: "log",
    },
  ];
  const scheduler = empty
    ? { projects: {}, work: [], promises: [] }
    : {
        projects: {
          alpha: { project: "alpha", held: false, waveNumber: 3 },
          beta: { project: "beta", held: false, waveNumber: 1 },
        },
        work: [
          { workId: "w-1", project: "alpha", lane: "core", state: "done", spend: { usd: 2.4 } },
          { workId: "w-2", project: "alpha", lane: "ui", state: "active", nextAction: "Build card grid layout", spend: { usd: 3.15 } },
          { workId: "w-a-block", project: "alpha", lane: "core", state: "blocked", nextAction: "Background indexing gate", reason: "Waiting on quota check" },
          { workId: "w-a-hold", project: "alpha", lane: "core", state: "held", nextAction: "Enable search cache", holdReason: "Owner choice needed" },
          { workId: "w-a-check", project: "alpha", lane: "ui", state: "evidence-ready", nextAction: "Verify keyboard focus ring" },
          { workId: "w-a-queue", project: "alpha", lane: "docs", state: "queued", nextAction: "Write quickstart notes" },
          { workId: "w-3", project: "beta", lane: "sync", state: "active", nextAction: "Offline retry queue", spend: { usd: 1.25 } },
        ],
        promises: [
          { project: "alpha", lane: "core", proposalId: "pr-1", landing: "landed" },
          { project: "alpha", lane: "ui", proposalId: "pr-2", workIds: ["w-2"], title: "Card grid layout" },
          { project: "alpha", lane: "docs", proposalId: "pr-5", state: "awaiting-start", title: "Export diagnostic bundle" },
          { project: "alpha", lane: "core", proposalId: "pr-6", state: "awaiting-start", title: "Archive stale snapshots" },
          { project: "alpha", lane: "ui", proposalId: "pr-7", landing: "landed" },
          { project: "beta", lane: "sync", proposalId: "pr-3", workIds: ["w-3"], title: "Offline retry queue" },
        ],
      };
  const digest = empty
    ? { since: new Date(NOW - 3600_000).toISOString(), generatedAt: new Date(NOW).toISOString(), studioBudget: null, projects: [] }
    : {
        since: new Date(NOW - 3600_000).toISOString(),
        generatedAt: new Date(NOW).toISOString(),
        studioBudget: null,
        projects: [
          {
            projectId: "alpha",
            name: "AlphaApp",
            status: { posture: "push", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: true, budget: "$5.55", stoppedAtBudget: false },
            playable: [
              { kind: "version", versionId: "v-a1", label: "Preview build A", status: "ready", createdAt: new Date(NOW - 3600_000).toISOString(), href: "about:blank", reviewPosition: null, contextRefs: [], evidence: [], verdicts: [], rejectHistory: [], noteCount: 1 },
            ],
            changes: [{ plan: null, entries: [
              { kind: "merge", at: new Date(NOW - 1800_000).toISOString(), text: "Folder grouping landed" },
              { kind: "pass", at: new Date(NOW - 3600_000).toISOString(), text: "Layout check passed" },
            ] }],
            decisions: { openCount: 1, recentCount: 0 },
          },
          {
            projectId: "beta",
            name: "BetaTool",
            status: { posture: "maintain", asleep: false, held: false, blockedCount: 1, running: true, budgetTracked: true, budget: "$1.25", stoppedAtBudget: false },
            playable: [
              { kind: "version", versionId: "v-b1", label: "Sync test build", status: "ready", createdAt: new Date(NOW - 7200_000).toISOString(), href: "about:blank", reviewPosition: null, contextRefs: [], evidence: [], verdicts: [], rejectHistory: [], noteCount: 0 },
            ],
            changes: [{ plan: null, entries: [
              { kind: "pass", at: new Date(NOW - 900_000).toISOString(), text: "Retry loop blocked on decision" },
            ] }],
            decisions: { openCount: 1, recentCount: 0 },
          },
        ],
      };
  const usage = empty
    ? { providers: [] }
    : {
        providers: [
          { id: "prov-a", agents: { live: 0, running: 0, total: 0 }, label: "AlphaAI", status: "near cap", limits: [{ provider: "prov-a", window: "5h", usedPct: 86, resetsAt: new Date(NOW + 2 * 3600_000).toISOString(), checkedAt: new Date(NOW).toISOString() }] },
          { id: "prov-b", agents: { live: 0, running: 0, total: 0 }, label: "BetaLLM", status: "ok", limits: [{ provider: "prov-b", window: "weekly", usedPct: 62, resetsAt: new Date(NOW + 4 * 86_400_000).toISOString(), checkedAt: new Date(NOW).toISOString() }] },
          { id: "prov-c", agents: { live: 0, running: 0, total: 0 }, label: "GammaGPT", status: "ok", limits: [{ provider: "prov-c", window: "weekly", usedPct: 24, resetsAt: new Date(NOW + 6 * 86_400_000).toISOString(), checkedAt: new Date(NOW).toISOString() }] },
        ],
      };

  return [
    ["**/fonts/*.woff2", route => {
      const fpath = join(distFontsDir, basename(new URL(route.request().url()).pathname));
      if (existsSync(fpath)) return route.fulfill({ status: 200, contentType: "font/woff2", body: readFileSync(fpath) });
      return route.continue();
    }],
    ["**/api/teams", route => route.fulfill({ json: SYNTHETIC_TEAMS })],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", localAccess: "owner" } })],
    ["**/__vibesquad/log", route => route.fulfill({ json: [] })],
    ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: decisions, agentsOk: true, chatAsks } })],
    ["**/__vibesquad/proposals/find?*", route => {
      const query = new URL(route.request().url()).searchParams;
      return route.fulfill(proposals(query.get("teamId"), query.get("proposalId")));
    }],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [] } })],
    ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, ...scheduler, events: [], pending: {} } })],
    ["**/__vibesquad/return*", route => route.fulfill({ json: digest })],
    ["**/__vibesquad/providers/usage*", route => route.fulfill({ json: usage })],
  ];
}

// --- Browser tests ---

for (const theme of ["dark", "light"]) {
  test(`Home final-mock renders KPI strip, Start here, 3-col grid, Limits, and meets 4.5:1 contrast (${theme}, 1920x1040)`, { skip }, async t => {
    mkdirSync(shotsDir, { recursive: true });
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        routeHandlers: makeRoutes(),
        url: baseUrl + "/?view=home",
        contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: theme },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.removeItem("vs.plain"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}));`,
        defaultTimeout: 10_000,
      });

      const home = page.getByTestId("boring-home-view");
      await home.waitFor();
      await page.getByTestId("home-mock-spend").waitFor();
      await home.locator(".home-mock-limit-row").first().waitFor();

      // KPI strip
      assert.equal(await page.getByTestId("home-kpi-decide").locator(".home-mock-kpi-num").innerText(), "2");
      assert.equal(await page.getByTestId("home-kpi-try").locator(".home-mock-kpi-num").innerText(), "2");
      assert.equal(await page.getByTestId("home-kpi-promised").locator(".home-mock-kpi-num").innerText(), "33%");
      assert.equal(await page.getByTestId("home-mock-spend").innerText(), "$6.80 spent");

      // Start here links to Decide only — zero answer buttons on Home
      const start = page.getByTestId("home-start-here");
      assert.equal(await start.locator("button").count(), 1);
      assert.equal(await start.getByRole("button", { name: "Decide", exact: true }).count(), 1);
      assert.equal(await start.getByRole("button", { name: /^(Yes|No|Allow|Deny|Approve)$/i }).count(), 0);

      // 3-column project grid
      const cols = await home.locator(".home-mock-projects-grid").first().evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      assert.equal(cols, 3, "project grid should be 3 columns at 1920x1040");

      // Item 4: outer "Home" header bar is visually hidden when skin is on
      const outerHeader = page.locator(".shell-v2-center > .shell-v2-column-header");
      const outerBox = await outerHeader.boundingBox();
      assert.ok(!outerBox || outerBox.height <= 1, `outer Home header bar should be hidden with skin on (got ${JSON.stringify(outerBox)})`);

      // Shared mock frame contract: one ramp (28px), one subbar (34px), no nested .mock-win/.mock-ramp, aligned with chat window
      assert.equal(await home.locator('[data-testid="shell-v2-station-ramp"]').count(), 1, "exactly one shared ramp");
      assert.equal((await home.getByTestId("shell-v2-station-ramp").innerText()).trim(), "Home: all projects");
      assert.equal(await home.getByTestId("shell-v2-station-ramp").evaluate(el => Math.round(el.getBoundingClientRect().height)), 28);
      assert.equal(await home.locator('[data-testid="shell-v2-station-subbar"]').count(), 1, "exactly one shared subbar");
      const subbar = home.getByTestId("shell-v2-station-subbar");
      assert.equal(await subbar.evaluate(el => Math.round(el.getBoundingClientRect().height)), 34);
      assert.equal(await subbar.getByRole("button", { name: "New project", exact: true }).count(), 1);
      assert.equal(await subbar.getByRole("button", { name: "New folder", exact: true }).count(), 1);
      assert.equal(await subbar.getByRole("button", { name: /Projects/ }).count(), 1);
      assert.equal(await home.locator(".mock-win").count(), 0, "no nested .mock-win inside Home frame");
      assert.equal(await home.locator(".home-mock-ramp").count(), 0, "no duplicate .home-mock-ramp inside Home frame");
      const homeBox = await home.boundingBox();
      const chatBox = await page.locator(".shell-v2-right-stack").boundingBox();
      assert.ok(homeBox && chatBox, "both Home and Overlord chat windows have boxes");
      assert.ok(Math.abs(homeBox.y - chatBox.y) <= 1, `Home top (${homeBox.y}) should align with Overlord chat top (${chatBox.y})`);
      assert.ok(Math.abs((homeBox.y + homeBox.height) - (chatBox.y + chatBox.height)) <= 1, `Home bottom (${homeBox.y + homeBox.height}) should align with Overlord chat bottom (${chatBox.y + chatBox.height})`);

      // Real local mock fonts loaded
      const loadedFonts = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...new Set([...document.fonts].filter(f => f.status === "loaded").map(f => f.family.replace(/"/g, "")))];
      });
      assert.ok(loadedFonts.includes("DotGothic16"), `expected DotGothic16 loaded, got ${JSON.stringify(loadedFonts)}`);
      assert.ok(loadedFonts.includes("Plus Jakarta Sans"), `expected Plus Jakarta Sans loaded, got ${JSON.stringify(loadedFonts)}`);

      // Item 3: 56px project tiles, DotGothic16 heading font on project names & Start here, dithered KPI strip
      const tileBox = await home.locator(".home-mock-tile").first().boundingBox();
      assert.equal(Math.round(tileBox.width), 56, "project tile width should be 56px");
      assert.equal(Math.round(tileBox.height), 56, "project tile height should be 56px");
      const startFont = await start.locator(".home-mock-start-eyebrow").evaluate(el => getComputedStyle(el).fontFamily);
      const projFont = await home.locator(".home-mock-project-name").first().evaluate(el => getComputedStyle(el).fontFamily);
      assert.match(startFont, /DotGothic16/i, "Start here label should use DotGothic16");
      assert.match(projFont, /DotGothic16/i, "Project names should use DotGothic16");
      const kpiBgImg = await home.locator(".home-mock-kpi-strip").evaluate(el => getComputedStyle(el).backgroundImage);
      assert.notEqual(kpiBgImg, "none", "KPI strip should have dithered background image");

      // Item 1: Project cards list features (capped at 6 with "N more features"), never bare lanes
      const alphaCard = page.getByTestId("home-project-alpha");
      assert.equal(await alphaCard.locator(".home-mock-lane-list li").count(), HOME_FEATURES_VISIBLE, "AlphaApp should cap visible features at 6");
      const alphaStates = await alphaCard.locator(".home-mock-lane-state").allInnerTexts();
      assert.deepEqual(alphaStates, ["blocked", "needs you", "try it", "checking", "idle", "ready to start"]);
      assert.equal(await alphaCard.getByText("Core engine").count(), 0, "lane name must not appear as a feature");
      await alphaCard.getByRole("button", { name: "2 more features" }).waitFor();

      const gammaCard = page.getByTestId("home-project-gamma");
      await gammaCard.getByText("Nothing in progress or planned.").waitFor();
      assert.equal(await gammaCard.getByText("Landing page").count(), 0, "empty project must not fall back to lane names");

      // Item 2: Status line agrees with no confirmed agents (never says "Building")
      assert.equal(await page.getByTestId("home-kpi-working").locator(".home-mock-kpi-num").innerText(), "—", "no runner answered, so no count is claimed");
      for (const id of ["alpha", "beta", "gamma"]) {
        const subText = await page.getByTestId(`home-project-${id}`).locator(".home-mock-project-sub").innerText();
        assert.doesNotMatch(subText, /\bBuilding\b/, `${id} status line must not say Building when 0 agents are working`);
      }

      // Ready to try, While you were away, Limits populated from real feeds
      assert.equal(await home.getByRole("region", { name: "Ready to try" }).getByRole("link", { name: "Try it" }).count(), 2);
      assert.equal(await home.getByRole("region", { name: "While you were away" }).locator("li").count(), 1);
      assert.equal(await page.getByTestId("home-limits-panel").locator(".home-mock-limit-row").count(), 3);

      const firstLimit = page.getByTestId("home-limits-panel").locator(".home-mock-limit-row").first();
      assert.equal((await firstLimit.locator(".home-mock-limit-pct").innerText()).trim(), "14% left");
      const fillShare = await firstLimit.locator(".home-mock-limit-fill").evaluate(el => el.getBoundingClientRect().width / el.parentElement.clientWidth);
      assert.ok(Math.abs(fillShare - 0.86) < 0.02, `limit bar should fill 86%, got ${(fillShare * 100).toFixed(1)}%`);
      // No plans waiting: no "needs your ok" row and no feed warning
      assert.equal(await home.getByText("needs your ok").count(), 0);
      assert.equal(await page.getByTestId("home-ok-feed-error").count(), 0);
      // Start here is pinned above the scroll area
      assert.equal(await start.evaluate(el => Boolean(el.closest(".home-mock-body"))), false);

      // Contrast >= 4.5:1 on key text elements
      const checks = [
        ["kpi decide num", page.getByTestId("home-kpi-decide").locator(".home-mock-kpi-num")],
        ["kpi try num", page.getByTestId("home-kpi-try").locator(".home-mock-kpi-num")],
        ["kpi working num", page.getByTestId("home-kpi-working").locator(".home-mock-kpi-num")],
        ["kpi promised num", page.getByTestId("home-kpi-promised").locator(".home-mock-kpi-num")],
        ["start eyebrow", start.locator(".home-mock-start-eyebrow")],
        ["start title", start.locator(".home-mock-start-title")],
        ["start meta", start.locator(".home-mock-start-meta")],
        ["project name", alphaCard.locator(".home-mock-project-name")],
        ["project status", alphaCard.locator(".home-mock-project-sub")],
        ["feature name", alphaCard.locator(".home-mock-lane-name").first()],
        ["feature state", alphaCard.locator(".home-mock-lane-state").first()],
        ["limit pct pink", page.getByTestId("home-limits-panel").locator('[data-tone="pink"] .home-mock-limit-pct')],
        ["limit pct amber", page.getByTestId("home-limits-panel").locator('[data-tone="amber"] .home-mock-limit-pct')],
        ["limit pct mint", page.getByTestId("home-limits-panel").locator('[data-tone="mint"] .home-mock-limit-pct')],
      ];
      for (const [name, locator] of checks) {
        const fg = await resolveRgba(locator, "color");
        const bg = await resolveRgba(locator, "background");
        assert.ok(fg && bg, `colors readable for ${name}`);
        const l1 = (() => {
          const ch = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * ch(fg.r) + 0.7152 * ch(fg.g) + 0.0722 * ch(fg.b);
        })();
        const l2 = (() => {
          const ch = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * ch(bg.r) + 0.7152 * ch(bg.g) + 0.0722 * ch(bg.b);
        })();
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        assert.ok(ratio >= 4.5, `${theme} ${name} contrast ${ratio.toFixed(2)} < 4.5 (fg=${JSON.stringify(fg)}, bg=${JSON.stringify(bg)})`);
      }

      await page.screenshot({ path: join(shotsDir, `home-mock-${theme}-1920x1040.png`), animations: "disabled" });

      if (theme === "dark") {
        // Also capture plain mode fallback
        await page.evaluate(() => { document.documentElement.dataset.plain = "1"; });
        await page.waitForTimeout(100);
        const tileClip = await home.locator(".home-mock-tile").first().evaluate(el => getComputedStyle(el).clipPath);
        const plainKpiBgImg = await home.locator(".home-mock-kpi-strip").evaluate(el => getComputedStyle(el).backgroundImage);
        const plainWinBorderImg = await home.evaluate(el => getComputedStyle(el).borderImageSource);
        assert.equal(tileClip, "none", "plain mode should remove pixel clip-path on project tiles");
        assert.equal(plainKpiBgImg, "none", "plain mode should remove dither background on KPI strip");
        assert.equal(plainWinBorderImg, "none", "plain mode should remove border-image-source on Home frame");
        await page.screenshot({ path: join(shotsDir, "home-mock-plain-1920x1040.png"), animations: "disabled" });
        await page.evaluate(() => { delete document.documentElement.dataset.plain; });
      }

      // Clicking Start here -> Decide navigates to Decide view
      await start.getByRole("button", { name: "Decide", exact: true }).click();
      await page.getByTestId("boring-decisions-view").waitFor();
    });
  });
}

const skinInit = (theme, extra = "") => `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"}));${extra}`;

test("Home final-mock: a plan waiting for the owner's OK shows on its project and opens on Decide", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes({ proposals: (teamId, proposalId) => ({
        // The Decide card looks its own plan up by id and gets that one record, not a list.
        json: proposalId ? { ok: true, ...okProposal("beta", "prop-1", "Denser result cards") }
          : { ok: true, items: teamId === "beta" ? [okProposal("beta", "prop-1", "Denser result cards")] : [] },
      }) }),
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    const row = page.getByTestId("home-project-beta").getByRole("button", { name: /Denser result cards\s*needs your ok/ });
    await row.waitFor();
    assert.equal(await page.getByTestId("home-project-alpha").getByText("needs your ok").count(), 0);
    await row.click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await page.locator('[data-ask-id="proposal:beta:core:prop-1"]').waitFor();
  });
});

test("Home final-mock: the project menu stays inside the window from any card, with long folder names and with the page zoomed", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [...makeRoutes(), ["**/api/teams", route => route.fulfill({ json: { ...SYNTHETIC_TEAMS, folders: Array.from({ length: 12 }, (_, i) => ({ name: `Quiet experiments we may still come back to ${i + 1}` })) } })]],
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 760, height: 560 }, colorScheme: "dark" },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    await page.getByTestId("home-project-alpha").waitFor();
    for (const zoom of ["1", "1.25"]) {
      await page.evaluate(z => { document.documentElement.style.zoom = z; }, zoom);
      for (const id of ["alpha", "beta", "gamma"]) {
        const trigger = page.getByTestId(`home-project-${id}`).locator('.home-mock-icon-btn[aria-haspopup="menu"]');
        // Put the button at the bottom of the window, where a menu opening downward has the least room.
        await trigger.evaluate(el => el.scrollIntoView({ block: "end" }));
        await trigger.click();
        const menu = page.getByTestId("custom-context-menu");
        await menu.waitFor();
        const box = await menu.evaluate(el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: innerWidth, h: innerHeight }; });
        assert.ok(box.left >= 0 && box.top >= 0 && box.right <= box.w + 0.5 && box.bottom <= box.h + 0.5, `${id} at zoom ${zoom}: ${JSON.stringify(box)}`);
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "detached" });
      }
    }
  });
});

test("Home final-mock: a failed plans feed says so, keeps the page, and Retry recovers", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let failing = true;
    const { page } = await openPage({
      routeHandlers: makeRoutes({ proposals: teamId => failing
        ? { status: 500, json: { ok: false } }
        : { json: { ok: true, items: teamId === "beta" ? [okProposal("beta", "prop-1", "Denser result cards")] : [] } } }),
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    const note = page.getByTestId("home-ok-feed-error");
    await note.waitFor();
    await page.getByTestId("home-project-alpha").locator(".home-mock-lane-list li").first().waitFor();
    assert.equal(await page.getByTestId("boring-home-view").getByText("needs your ok").count(), 0);
    failing = false;
    await note.getByRole("button", { name: /^Retry/ }).click();
    await page.getByTestId("home-project-beta").getByText("needs your ok").waitFor();
    await note.waitFor({ state: "detached" });
  });
});

test("Home final-mock at 620px, the narrowest window before the phone layout, scrolls to the limits with nothing cut off", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 620, height: 700 }, colorScheme: "dark" },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    const limit = page.locator(".home-mock-limit-row").first();
    await limit.waitFor();
    await page.screenshot({ path: join(shotsDir, "home-mock-620-top.png"), animations: "disabled" });
    await limit.scrollIntoViewIfNeeded();
    const boxes = await page.locator(".home-mock-start, .home-mock-start-cta, .home-mock-project-card, .home-mock-limit-pct, .home-mock-limit-track").evaluateAll(els => els.map(el => {
      const r = el.getBoundingClientRect();
      return { cls: el.className, left: r.left, right: r.right, width: r.width };
    }));
    for (const b of boxes) assert.ok(b.width > 0 && b.left >= 0 && b.right <= 620, `cut off at 620px: ${JSON.stringify(b)}`);
    await page.screenshot({ path: join(shotsDir, "home-mock-620-limits.png"), animations: "disabled" });
  });
});

// A confirmed runner link with a real roster: one crashed agent on merged work, one crashed on open work, one working.
const liveRunner = agents => `window.EventSource = class { constructor(){ setTimeout(() => { this.onopen?.(); this.onmessage?.({data:JSON.stringify({kind:"connected"})}); this.onmessage?.({data:JSON.stringify({kind:"roster",agents:${JSON.stringify(agents)}})}); }, 0); } close(){} addEventListener(){} removeEventListener(){} };`;
const liveAgent = (unit, status, agoMin) => ({
  id: `live-${unit}`, status, title: `Builder ${unit}`, provider: "claude", createdAt: new Date(NOW - 200 * MIN).toISOString(), updatedAt: new Date(NOW - agoMin * MIN).toISOString(),
  labels: { team: "alpha", lane: "core", role: "worker", profile: "Implement" }, cwd: `/home/x/.vibesquad/worktrees/alpha/${unit}`,
});

for (const [width, height] of [[1440, 900], [1920, 1040]]) test(`Home final-mock: every item leads somewhere, and only the project's own feed says what is finished (${width}x${height})`, { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const history = { generatedAt: NOW, units: [{ unit: "folder-grouping", feature: null, kind: null, writerStartAt: NOW - 200 * MIN, lastEventAt: NOW - 90 * MIN, landedAt: NOW - 60 * MIN, landedSha: "abc1234" }] };
    const { page } = await openPage({
      routeHandlers: [
        ...makeRoutes(),
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        // Like the server: landing history only comes with a named project.
        ["**/__vibesquad/scheduler/status?project=*", route => {
          const project = new URL(route.request().url()).searchParams.get("project");
          return route.fulfill({ json: { projects: {}, work: [], promises: [], history: project === "alpha" ? history : null, events: [], pending: {} } });
        }],
      ],
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width, height }, colorScheme: "dark" },
      initScript: skinInit("dark") + liveRunner([liveAgent("folder-grouping", "error", 90), liveAgent("search-cache", "error", 90), liveAgent("quick-export", "running", 0)]),
      defaultTimeout: 10_000,
    });
    const alpha = page.getByTestId("home-project-alpha");
    await alpha.getByRole("button", { name: /quick export\s*building/i }).waitFor();
    await alpha.getByRole("button", { name: /search cache\s*frozen/i }).waitFor();
    assert.equal(await alpha.getByRole("button", { name: /folder grouping/i }).count(), 0, "merged work is not listed as stopped");
    const working = page.getByTestId("home-kpi-working");
    assert.equal(await working.locator(".home-mock-kpi-num").innerText(), "1");
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(shotsDir, `home-final-${width}x${height}.png`), animations: "disabled" });

    await page.getByTestId("home-kpi-try").click();
    assert.equal(await page.evaluate(() => document.activeElement?.id), "home-try");

    await alpha.getByRole("button", { name: /search cache/i }).click();
    await page.getByTestId("feature-detail-frame").waitFor();
    await page.getByTestId("feature-detail-frame").getByText(/search cache/i).first().waitFor();
    await page.goBack();
    await page.getByTestId("boring-home-view").waitFor();

    await page.getByRole("region", { name: "While you were away" }).getByRole("button", { name: /Folder grouping landed/ }).click();
    await page.getByTestId("boring-home-view").waitFor({ state: "detached" });
    await page.goBack();
    // The address settles just after the page does (idea-3610: acting within that moment can be undone).
    await page.locator(".home-mock-limit-row").first().waitFor();
    await page.waitForTimeout(500);
    await page.getByTestId("home-limits-panel").getByRole("button", { name: "Open Usage" }).click();
    await page.getByTestId("boring-usage-view").waitFor();
  });
});

for (const width of [1920, 620]) test(`Home final-mock: stopped work shows as one plain line for its project (${width}px)`, { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ...makeRoutes(),
        ["**/__vibesquad/scheduler/status?project=*", route => route.fulfill({ json: { projects: {}, work: [],
          ...(route.request().url().endsWith("=alpha") ? { workStopped: { since: new Date().toISOString(), left: ["Usage page", "Final walk"] } } : {}) } })],
      ],
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width, height: 900 }, colorScheme: "dark" },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    const note = page.getByTestId("home-work-stopped");
    await note.waitFor();
    assert.match(await note.innerText(), /^Work stopped at .+: Usage page \(\+1 more\)$/);
    assert.equal(await note.count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});

test("Home final-mock: with nothing to decide, Start here offers the first result; a failed project feed says so and Retry recovers", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let failing = true;
    const { page } = await openPage({
      routeHandlers: [
        ...makeRoutes(),
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: [], agentsOk: true } })],
        ["**/__vibesquad/scheduler/status?project=*", route => failing ? route.fulfill({ status: 500, json: {} }) : route.fallback()],
      ],
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    const start = page.getByTestId("home-start-here");
    await start.getByText("Try Preview build A").waitFor();
    assert.equal(await start.getByRole("link", { name: "Try it" }).getAttribute("href"), "about:blank");
    const note = page.getByTestId("home-status-feed-error");
    await note.waitFor();
    await page.getByTestId("home-project-gamma").getByText("Features could not load.").waitFor();
    await page.screenshot({ path: join(shotsDir, "home-feed-failed.png"), animations: "disabled" });
    failing = false;
    await note.getByRole("button", { name: /^Retry/ }).click();
    await note.waitFor({ state: "detached" });
    await page.getByTestId("home-project-alpha").getByText("Background indexing gate").waitFor();
    await page.getByRole("button", { name: "Settings", exact: true }).first().click();
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(shotsDir, "settings-1440.png"), animations: "disabled" });
  });
});

test("Home final-mock: Retry clears the banner after old default project ids fail before /api/teams arrives", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let failing = true;
    const oldIdsFailed = [];
    let markOldFailed;
    const oldFailed = new Promise(resolve => { markOldFailed = resolve; });
    const { page } = await openPage({
      routeHandlers: [
        ...makeRoutes(),
        ["**/api/teams", async route => {
          await Promise.race([oldFailed, new Promise(resolve => setTimeout(resolve, 2000))]);
          await new Promise(resolve => setTimeout(resolve, 150));
          await route.fulfill({ json: SYNTHETIC_TEAMS });
        }],
        ["**/__vibesquad/scheduler/status?project=*", async route => {
          const project = new URL(route.request().url()).searchParams.get("project");
          if (failing) {
            await route.fulfill({ status: 500, json: {} });
            if (project && !["alpha", "beta", "gamma"].includes(project)) {
              oldIdsFailed.push(project);
              markOldFailed();
            }
            return;
          }
          await route.fallback();
        }],
      ],
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    const note = page.getByTestId("home-status-feed-error");
    await note.waitFor();
    assert.ok(oldIdsFailed.length > 0, "expected default project ids to fail before /api/teams resolved");
    await page.getByTestId("home-project-gamma").getByText("Features could not load.").waitFor();
    failing = false;
    await note.getByRole("button", { name: /^Retry/ }).click();
    await note.waitFor({ state: "detached" });
    await page.getByTestId("home-project-alpha").getByText("Background indexing gate").waitFor();
  });
});

test("Home final-mock shows honest fallbacks when feeds are empty", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes({ empty: true }),
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });
    const home = page.getByTestId("boring-home-view");
    await home.waitFor();
    await home.getByText("No limit data yet.").waitFor();
    assert.equal(await page.getByTestId("home-kpi-promised").locator(".home-mock-kpi-num").innerText(), "—");
    assert.equal(await page.getByTestId("home-mock-spend").count(), 0);
    await home.getByText("Nothing needs you right now").waitFor();
    await home.getByText("Nothing went live in the last day.").waitFor();
  });
});

test("Home with skin OFF keeps the original classic Home layout unchanged", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"dark"}));`,
      defaultTimeout: 10_000,
    });
    const home = page.getByTestId("boring-home-view");
    await home.waitFor();
    assert.equal(await home.locator(".home-mock-kpi-strip").count(), 0, "mock KPI strip must not render when skin is off");
    assert.equal(await home.locator(".home-mock-start").count(), 0, "Start here card must not render when skin is off");
    const outerBox = await page.locator(".shell-v2-center > .shell-v2-column-header").boundingBox();
    assert.ok(outerBox && outerBox.height > 10, "outer Home header bar must stay visible when skin is off");
    assert.deepEqual(await home.getByRole("heading", { level: 2 }).allTextContents(), ["Try", "Projects"]);
  });
});

test("Home final-mock: a refused scheduler read says unavailable, not \"not tracked\"", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [...makeRoutes(), ["**/__vibesquad/scheduler/status*", route => route.fulfill({ status: 403, json: { error: "forbidden" } })]],
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    await page.getByTestId("home-kpi-promised").getByText("promised work unavailable").waitFor();
    assert.equal(await page.getByTestId("home-mock-spend").innerText(), "Spend unavailable");
  });
});

test("Home final-mock gets the shell's scheduler feed even when the saved shell is Classic", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark" },
      initScript: skinInit("dark", `localStorage.setItem("vs.shell", "classic");`),
      defaultTimeout: 10_000,
    });
    await page.getByTestId("home-kpi-promised").getByText("33%").waitFor();
  });
});

test("Home final-mock: New folder and Rename folder use the page's own box, keep it open on a failed save, and close on success", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const [theme, width] of [["dark", 1920], ["light", 760]]) {
      let folders = [{ name: "Later" }];
      let fail = true;
      let gate = null;
      const ops = [];
      const { page } = await openPage({
        routeHandlers: [...makeRoutes(), ["**/api/teams", async route => {
          if (route.request().method() === "GET") return route.fulfill({ json: { ...SYNTHETIC_TEAMS, folders } });
          const op = route.request().postDataJSON();
          ops.push(op);
          await gate;
          if (fail) return route.fulfill({ status: 409, json: { error: "That name is taken" } });
          folders = op.op === "createFolder" ? [...folders, { name: op.name }] : folders.map(f => f.name === op.name ? { ...f, name: op.newName } : f);
          return route.fulfill({ json: { ...SYNTHETIC_TEAMS, folders } });
        }]],
        url: baseUrl + "/?view=home",
        contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: theme },
        initScript: skinInit(theme),
        defaultTimeout: 10_000,
      });
      let prompts = 0;
      page.on("dialog", d => { prompts++; void d.dismiss(); });
      await page.getByRole("button", { name: "New folder", exact: true }).first().click();
      const box = page.getByRole("dialog", { name: "New folder" });
      await box.waitFor();
      await page.setViewportSize({ width, height: 1040 });
      const rect = await box.evaluate(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, over: el.scrollWidth - el.clientWidth, w: innerWidth, bg: getComputedStyle(el).backgroundColor }; });
      assert.ok(rect.left >= 0 && rect.right <= rect.w && rect.over <= 0, JSON.stringify(rect));
      assert.equal(rect.bg, theme === "dark" ? "rgb(14, 15, 29)" : "rgb(228, 225, 241)");
      await page.setViewportSize({ width: 1920, height: 1040 });
      const name = box.getByRole("textbox", { name: "Folder name" });
      assert.equal(await name.evaluate(el => el === document.activeElement), true);
      await name.fill("Games");
      await page.keyboard.press("Enter");
      await box.getByRole("alert").getByText("That name is taken").waitFor();
      assert.equal(await name.inputValue(), "Games");
      fail = false;
      await box.getByRole("button", { name: "Create", exact: true }).dblclick();
      await box.waitFor({ state: "detached" });
      assert.deepEqual(ops.map(o => [o.op, o.name]), [["createFolder", "Games"], ["createFolder", "Games"]], "one failed save, then one save");

      const actions = page.getByRole("button", { name: "Games folder actions" });
      await actions.click();
      await page.getByRole("menuitem", { name: "Rename folder…" }).click();
      const rename = page.getByRole("dialog", { name: "Rename folder" });
      assert.equal(await rename.getByRole("textbox").inputValue(), "Games");
      await rename.getByRole("button", { name: "Rename", exact: true }).click();
      await rename.waitFor({ state: "detached" });
      assert.equal(ops.length, 2, "an unchanged name saves nothing");
      await actions.click();
      await page.getByRole("menuitem", { name: "Rename folder…" }).click();
      await rename.getByRole("textbox").fill("Arcade");
      await rename.getByRole("button", { name: "Rename", exact: true }).click();
      await page.getByRole("button", { name: "Arcade folder actions" }).waitFor();
      assert.equal(ops.at(-1).newName, "Arcade");
      await page.getByRole("button", { name: "New folder", exact: true }).first().click();
      await box.waitFor();
      await page.keyboard.press("Escape");
      await box.waitFor({ state: "detached" });
      assert.equal(ops.length, 3);

      // Two submits in one frame save once, and Escape (pressed twice, which browsers force through) keeps the box while saving.
      let open;
      gate = new Promise(r => { open = r; });
      await page.getByRole("button", { name: "New folder", exact: true }).first().click();
      await name.fill("Tools");
      await box.locator("form").evaluate(form => {
        form.requestSubmit(); form.requestSubmit();
        form.closest("dialog").dispatchEvent(new Event("cancel", { cancelable: true }));
      });
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(100);
      assert.equal(await box.isVisible(), true, "still open while saving");
      open();
      gate = null;
      await box.waitFor({ state: "detached" });
      assert.deepEqual(ops.slice(3).map(o => o.name), ["Tools"]);
      assert.equal(prompts, 0, "no browser prompt");
    }
  });
});

test("Home final-mock: a project's New folder and Delete folder use the page's own box and say what happens to the projects", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      let reg = { ...SYNTHETIC_TEAMS, folders: [{ name: "Empty" }] };
      let failMove = true;
      const ops = [];
      const { page } = await openPage({
        routeHandlers: [...makeRoutes(), ["**/api/teams", route => {
          if (route.request().method() === "GET") return route.fulfill({ json: reg });
          const op = route.request().postDataJSON();
          ops.push(op);
          if (op.op === "setTeamFolder" && failMove) return route.fulfill({ status: 409, json: { error: "Try again" } });
          reg = { ...reg, ...applyFolderOp(op, reg.teams, reg.folders) };
          return route.fulfill({ json: reg });
        }]],
        url: baseUrl + "/?view=home",
        contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: theme },
        initScript: skinInit(theme),
        defaultTimeout: 10_000,
      });
      let browserBoxes = 0;
      page.on("dialog", d => { browserBoxes++; void d.dismiss(); });
      const team = SYNTHETIC_TEAMS.teams.at(-1);
      await page.getByTestId(`home-project-${team.id}`).getByRole("button", { name: `${team.name} actions` }).click();
      await page.getByRole("menuitem", { name: "New folder…" }).click();
      const box = page.getByRole("dialog", { name: "New folder" });
      await box.getByText(`${team.name} moves into it.`).waitFor();
      await box.getByRole("textbox", { name: "Folder name" }).fill("Games");
      await box.getByRole("button", { name: "Create", exact: true }).click();
      await box.getByRole("alert").getByText("Try again").waitFor();
      failMove = false;
      await box.getByRole("button", { name: "Create", exact: true }).click();
      await box.waitFor({ state: "detached" });
      assert.deepEqual(ops.map(o => o.op), ["createFolder", "setTeamFolder", "setTeamFolder"], "the second try does not make the folder again");
      assert.equal(reg.teams.find(row => row.id === team.id).folder, "Games");

      const askDelete = async name => {
        await page.getByRole("button", { name: `${name} folder actions` }).click();
        await page.getByRole("menuitem", { name: "Delete folder…" }).click();
        return page.getByRole("dialog", { name: `Delete the folder ${name}?` });
      };
      let ask = await askDelete("Empty");
      assert.equal(await ask.getByTestId("folder-delete-note").textContent(), "This folder is empty. Only the folder is deleted.");
      await ask.getByRole("button", { name: "Cancel" }).click();
      await ask.waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Sleep folder Games" }).click();
      await page.getByRole("button", { name: "Wake folder Games" }).waitFor();
      const before = ops.length;
      ask = await askDelete("Games");
      assert.equal(await ask.getByTestId("folder-delete-note").textContent(),
        `Only the folder is deleted. Its project stays and moves out of the folder: ${team.name}. It wakes up, so its agents can start work again.`);
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
      assert.equal(ops.length, before);
      await ask.getByRole("button", { name: "Delete folder", exact: true }).click();
      await ask.waitFor({ state: "detached" });
      assert.deepEqual(ops.slice(before).map(o => [o.op, o.name]), [["deleteFolder", "Games"]]);
      assert.equal(reg.teams.find(row => row.id === team.id).folder, undefined);
      assert.equal(browserBoxes, 0, "no browser box");
    }
  });
});

test("Home final-mock: a failed folder move shows its message in the page, scrolled into view, with no browser box", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let fail = true;
    const { page } = await openPage({
      routeHandlers: [...makeRoutes(), ["**/api/teams", route => {
        const reg = { ...SYNTHETIC_TEAMS, folders: [{ name: "Games" }] };
        if (route.request().method() === "GET" || !fail) return route.fulfill({ json: reg });
        return route.fulfill({ status: 409, json: { error: "Try again" } });
      }]],
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1440, height: 420 } },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    let browserBoxes = 0;
    page.on("dialog", d => { browserBoxes++; void d.dismiss(); });
    const team = SYNTHETIC_TEAMS.teams.at(-1);
    const move = async () => {
      await page.getByTestId(`home-project-${team.id}`).evaluate(el => el.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(100); // scrolling closes an open menu
      await page.getByTestId(`home-project-${team.id}`).getByRole("button", { name: `${team.name} actions` }).click();
      await page.getByRole("menuitem", { name: "Move to Games" }).click();
    };
    const alert = page.locator(".home-mock-projects-section > .home-mock-error");
    // The second failure has the same words: it must still come back into view.
    for (let i = 0; i < 2; i++) {
      await move();
      await alert.getByText(`${team.name} did not move`).waitFor();
      await page.waitForTimeout(100);
      assert.ok(await alert.evaluate(el => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), `message ${i + 1} is on screen`);
    }
    fail = false;
    await move();
    await alert.waitFor({ state: "detached" });
    assert.equal(browserBoxes, 0);
  });
});

const openSettings = async (page, words, label) => {
  await page.keyboard.press("Control+k");
  await page.getByTestId("command-palette").locator("input").fill(words);
  await page.getByTestId("command-palette").getByText(`Settings: ${label}`).first().click();
  await page.getByTestId("settings-pane").waitFor();
};

/** Lowest text contrast in each matching element, over the fill it really sits on. A picture behind the text fails: its colours are unknown. */
const minContrast = locator => locator.evaluateAll(els => {
  const rgba = css => { const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true }); c.fillStyle = css; c.fillRect(0, 0, 1, 1); const [r, g, b, a] = c.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
  const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratios = els.flatMap(root => [root, ...root.querySelectorAll("*")]).filter(el => [...el.childNodes].some(n => n.nodeType === 3 && n.data.trim())).map(el => {
    let bg = null;
    for (let at = el; at && !bg; at = at.parentElement) {
      const css = getComputedStyle(at);
      if (css.backgroundImage !== "none" || css.borderImageSource.includes("url") && css.borderImageSlice.includes("fill")) return 0;
      const c = rgba(css.backgroundColor);
      if (c[3] === 1) bg = c.slice(0, 3); else if (c[3] > 0) return 0;
    }
    const a = lum(rgba(getComputedStyle(el).color).slice(0, 3)), b = lum(bg ?? [255, 255, 255]);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
  return ratios.length ? Math.min(...ratios) : 0;
});
const shot = async (locator, name) => {
  if (process.env.VS_TEST_WALK_SHOTS) await locator.screenshot({ path: `${process.env.VS_TEST_WALK_SHOTS}/${name}.png` });
};

for (const skin of ["final-mock", "off"]) for (const theme of ["dark", "light"]) {
  test(`Settings (${skin}, ${theme}): Models & Providers stays up when the usage answer has missing parts`, { skip }, async t => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const { page } = await openPage({
        routeHandlers: [...makeRoutes(), [/\/__vibesquad\/providers(\/|\?|$)/, route => {
          const path = new URL(route.request().url()).pathname;
          if (path.endsWith("/providers")) return route.fulfill({ json: { providers: [{ provider: "claude", available: true }] } });
          if (path.endsWith("/settings")) return route.fulfill({ json: { ok: true, path: "settings.json", runner: { providers: {} } } });
          if (path.endsWith("/offered-models")) return route.fulfill({ json: { ok: true, providers: { claude: { probed: true, models: [{ id: "model-a", label: "Model A" }, { id: "model-b", label: "model-b" }] } } } });
          if (path.endsWith("/usage")) return route.fulfill({ json: { files: 7, byModel: [{ model: "model-a", turns: 3 }] } });
          return route.fallback();
        }]],
        url: baseUrl + "/?view=home",
        contextOptions: { viewport: { width: 1440, height: 900 } },
        initScript: skinInit(theme, `localStorage.setItem("vs.skin", "${skin}");`),
        defaultTimeout: 10_000,
      });
      await openSettings(page, "models & providers", "Models & Providers");
      const usage = page.getByTestId("runner-usage");
      await usage.getByText("model-a").waitFor();
      assert.equal(await page.getByTestId("runner-usage-totals").textContent(), "Usage (7 chats · turns not available · cost not available)");
      assert.match(await usage.textContent(), /model-a 3 turns · cost not available/);
      await usage.getByText("Usage by lane isn't available.").waitFor();
      await page.getByTestId("runner-provider-claude").waitFor();
      const pills = page.getByTestId("settings-pane").locator(".def-badge");
      await pills.filter({ hasText: "Model A" }).waitFor();
      assert.ok(await pills.count() >= 3, "two offered models and one used model");
      const ratio = await minContrast(pills);
      assert.ok(ratio >= 4.5, `model pill contrast ${ratio.toFixed(2)}`);
      const state = await minContrast(page.getByTestId("runner-provider-claude").locator(".pill.diag"));
      assert.ok(state >= 4.5, `provider state contrast ${state.toFixed(2)}`);
      if (skin === "final-mock") await shot(page.getByTestId("runner-provider-claude"), `model-pills-${theme}`);
    });
  });
}

test("Settings final-mock: Reset section and Reset all ask in the page and name what goes back; old words still find a setting", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: makeRoutes(),
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("dark", `localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "dark", "chat.sendKey": "ctrl-enter", "keys.bindings": JSON.stringify({ search: ["Ctrl+Alt+S"] }) }));`),
      defaultTimeout: 10_000,
    });
    let browserBoxes = 0;
    page.on("dialog", d => { browserBoxes++; void d.dismiss(); });
    await openSettings(page, "token thresholds", "Chat size limits (tokens)");
    await page.getByTestId("settings-section-projects").waitFor();
    await page.locator('[data-setting-id="token-thresholds"]').waitFor({ state: "visible" });

    await page.getByTestId("settings-nav-chat").click();
    const reset = page.getByTestId("settings-reset-chat");
    const ask = page.getByTestId("settings-reset-confirm");
    await reset.click();
    assert.match(await ask.textContent(), /Reset the Chat settings\? This goes back to the default: .+\./);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
    await page.keyboard.press("Escape");
    await ask.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "settings-reset-chat", "Escape answers the question and Settings stays open");
    assert.ok(await reset.isEnabled(), "nothing was reset");

    // Focus moved out of the question: Escape still answers it, and the reader keeps their place.
    await reset.click();
    await page.getByTestId("settings-search").focus();
    await page.keyboard.press("Escape");
    await ask.waitFor({ state: "detached" });
    assert.ok(await page.getByTestId("settings-pane").isVisible(), "Settings stays open");
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "settings-search");

    // Putting the last change back by its own arrow answers the question; the next edit must not reopen it.
    await reset.click();
    await ask.waitFor();
    await page.getByTestId("pref-reset-chat.sendKey").click();
    await ask.waitFor({ state: "detached" });
    assert.ok(await reset.isDisabled());
    await page.getByTestId("pref-row-chat.sendKey").locator("select").selectOption("ctrl-enter");
    await page.waitForFunction(() => !document.querySelector("[data-testid='settings-reset-chat']").disabled);
    assert.equal(await ask.count(), 0, "a new edit does not ask by itself");
    await reset.click();
    await ask.getByRole("button", { name: "Reset", exact: true }).click();
    await page.getByTestId("settings-home-msg").getByText("Chat settings reset to defaults").waitFor();
    assert.ok(await reset.isDisabled());

    await page.getByTestId("settings-nav-keys").click();
    const resetKeys = page.getByTestId("keybindings-reset-all");
    await resetKeys.click();
    await ask.waitFor();
    await page.getByTestId("keybinding-reset-search").click();
    await ask.waitFor({ state: "detached" });
    await page.getByTestId("keybinding-change-search").click();
    await page.keyboard.press("Control+Alt+s");
    await page.waitForFunction(() => !document.querySelector("[data-testid='keybindings-reset-all']").disabled);
    assert.equal(await ask.count(), 0, "a new shortcut does not ask by itself");
    await resetKeys.click();
    assert.match(await ask.textContent(), /Reset all keybindings\? This goes back to the default: Search chats\./);
    await ask.getByRole("button", { name: "Reset", exact: true }).click();
    await ask.waitFor({ state: "detached" });
    assert.ok(await page.getByTestId("keybindings-reset-all").isDisabled());
    assert.equal(browserBoxes, 0);
  });
});

// An authoritative Decide response keeps its fallback transcript scan out of the search fixtures.
const searchRoutes = () => [
  ...makeRoutes({ chatAsks: [] }),
  ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
];

test("Search chats final-mock: says how many chats were searched and searches the rest on request", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const agents = Array.from({ length: 15 }, (_, i) => ({ id: `rn-s${i}`, title: `Worker ${i}`, status: i === 0 ? "running" : "idle", provider: "claude", cwd: "/tmp/alpha", createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW - i * 1000).toISOString(), labels: { team: "alpha", lane: "core", role: "worker" } }));
    const reads = [];
    const { page } = await openPage({
      routeHandlers: [...searchRoutes(), [/\/agents\/rn-s\d+\/timeline/, route => {
        const id = route.request().url().match(/rn-s\d+/)[0];
        reads.push(id);
        // Only the oldest chat, outside the first batch, has the word.
        const text = id === "rn-s14" ? "the heron landed" : "nothing here";
        return route.fulfill({ json: { entries: [{ item: { type: "assistant_message", text } }] } });
      }]],
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("dark", liveRunner(agents)),
      defaultTimeout: 10_000,
    });
    await page.getByTestId("home-kpi-working").getByText("1", { exact: true }).waitFor();
    assert.deepEqual(reads, [], "Home made no timeline requests before Search opened");
    reads.length = 0;
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: "search" })));
    const box = page.getByRole("dialog", { name: "Search chats" });
    await box.getByRole("textbox", { name: "Search chats" }).fill("heron");
    const scope = box.getByTestId("transcript-search-scope");
    await scope.waitFor();
    assert.match(await scope.textContent(), /Nothing found so far\. Searched the latest messages in 12 of 15 chats\./);
    assert.doesNotMatch(await box.textContent(), /transcript|No results found/i);
    await scope.getByRole("button", { name: "Search 3 more" }).click();
    await box.getByTestId("transcript-search-result").first().waitFor();
    assert.match(await scope.textContent(), /^Searched the latest messages in 15 of 15 chats\.\s*$/);
    assert.deepEqual([...reads].sort(), agents.map(agent => agent.id).sort(), "each chat was read exactly once");
    assert.equal(await box.getByTestId("transcript-search-more").count(), 0);
  });
});

test("Search chats final-mock: an error answer is not counted, and a reorder between presses neither repeats nor skips a chat", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const initialRoster = Array.from({ length: 27 }, (_, i) => ({ id: `rn-s${i}`, title: `Worker ${i}`, status: i === 0 ? "running" : "idle", provider: "claude", cwd: "/tmp/alpha", createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW - i * 1000).toISOString(), labels: { team: "alpha", lane: "core", role: "worker" } }));
    const ids = initialRoster.map(agent => agent.id);
    const message = agents => JSON.stringify({ kind: "roster", agents });
    for (const theme of ["dark", "light"]) {
      const reads = [];
      const { page } = await openPage({
        routeHandlers: [...searchRoutes(), [/\/agents\/rn-s\d+\/timeline/, route => {
          const id = route.request().url().match(/rn-s\d+/)[0];
          reads.push(id);
          if (id === "rn-s3") return route.fulfill({ json: { error: "log is locked" } });
          return route.fulfill({ json: { entries: [{ item: { type: "assistant_message", text: id === "rn-s5" ? "the heron landed" : "nothing here" } }] } });
        }]],
        url: baseUrl + "/?view=home",
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
        initScript: skinInit(theme, `window.EventSource = class extends EventTarget {
          constructor() {
            super();
            (window.__streams ??= []).push(this);
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: '{"kind":"connected"}' });
              this.onmessage?.({ data: ${JSON.stringify(message(initialRoster))} });
            }, 0);
          }
          close() {}
        };`),
        defaultTimeout: 10_000,
      });
      const workingCount = page.getByTestId("home-kpi-working");
      const waitForWorking = count => workingCount.getByText(String(count), { exact: true }).waitFor();
      const publishSnapshots = (...snapshots) => page.evaluate(messages => {
        for (const data of messages) window.__streams.forEach(stream => stream.onmessage?.({ data }));
      }, snapshots.map(message));
      await waitForWorking(1);
      // Confirm that an empty snapshot removes the existing roster before Search has any results to preserve.
      await publishSnapshots([]);
      await waitForWorking(0);
      await publishSnapshots(initialRoster);
      await waitForWorking(1);
      assert.deepEqual(reads, [], "Home made no timeline requests before Search opened");
      reads.length = 0;
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: "search" })));
      const box = page.getByRole("dialog", { name: "Search chats" });
      const input = box.getByRole("textbox", { name: "Search chats" });
      const scope = box.getByTestId("transcript-search-scope");
      const words = async () => (await scope.textContent()).replace(/\s+/g, " ").trim();
      const more = box.getByTestId("transcript-search-more");
      await input.fill("heron");
      await scope.waitFor();
      assert.equal(await words(), "Searched the latest messages in 11 of 27 chats. 1 chat could not be read. Search 12 more");
      assert.deepEqual([...reads].sort(), ids.slice(0, 12).sort(), "initial search batch");
      const result = box.getByTestId("transcript-search-result");
      assert.equal(await result.count(), 1);
      const ratio = await minContrast(result);
      assert.ok(ratio >= 4.5, `${theme} result text ${ratio.toFixed(2)}`);
      const button = await minContrast(more);
      assert.ok(button >= 4.5, `${theme} button text ${button.toFixed(2)}`);
      assert.notEqual(await more.evaluate(el => getComputedStyle(el).borderTopWidth), "0px", "Search more looks like a button");
      await shot(box, `search-more-${theme}`);

      const reorder = async (agents, working) => {
        const nextRoster = agents.map((agent, i) => ({ ...agent, status: i < working ? "running" : "idle" }));
        // Apply both snapshots in one browser turn so Search keeps its results for the same roster size.
        await publishSnapshots([], nextRoster);
        await waitForWorking(working);
      };
      // Reverse the 15 unsearched chats to put rn-s26 through rn-s15 first.
      await reorder([...initialRoster.slice(12).reverse(), ...initialRoster.slice(0, 12)], 2);
      await more.click();
      await box.getByRole("button", { name: "Search 3 more" }).waitFor();
      assert.deepEqual(reads.slice(12).sort(), ids.slice(15).sort(), "second batch uses the new roster order");
      // Move the three remaining chats to the front on the next update.
      await reorder([...initialRoster.slice(12, 15), ...initialRoster.slice(0, 12), ...initialRoster.slice(15)], 3);
      await more.click();
      await more.waitFor({ state: "detached" });
      await scope.waitFor();
      assert.equal(await words(), "Searched the latest messages in 26 of 27 chats. 1 chat could not be read.");
      assert.deepEqual(reads.slice(24).sort(), ids.slice(12, 15).sort(), "third batch reads the remaining chats");
      assert.deepEqual([...reads].sort(), [...ids].sort(), "each chat was read exactly once");
      assert.equal(await result.count(), 1);

      await input.fill("pelican");
      await box.getByRole("button", { name: "Search 12 more" }).click();
      await box.getByRole("button", { name: "Search 3 more" }).click();
      await more.waitFor({ state: "detached" });
      await scope.waitFor();
      assert.equal(await words(), "Nothing found. Searched the latest messages in 26 of 27 chats. 1 chat could not be read.");
    }
  });
});
