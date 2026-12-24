import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { triageInboxCardsAsync } from "../server/inbox.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { etWallTimeToUtcMs } from "../src/featureTimelineTiming.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS = process.env.FG_SHOTS || "";
const REAL_STATUS_PATH = path.join(process.env.HOME || "", ".cache/vs-test-tmp/tl/status-live.json");
const REAL_ROSTER_PATH = path.join(process.env.HOME || "", ".cache/vs-test-tmp/tl/roster-live.json");
const DIST_FONTS_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../dist/fonts");

// Fixed demo clock: 2026-12-22 8:36 PM EST (same clock as target mock p02-1920.png).
const DEMO_NOW = etWallTimeToUtcMs(2026, 12, 22, 20, 36, 0);
const MIN = 60_000;
const HR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

function makeDemoFixture() {
  const lab = (lane, role, extra = {}) => ({ team: "vibesquad", lane, role, ...extra });
  const base = { cwd: "/workspace/project" };
  const teams = [
    {
      id: "vibesquad",
      name: "VibeSquad",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "ui", name: "UI Layout" },
        { id: "bugs", name: "Bug Fixes" },
        { id: "rel", name: "Release" },
        { id: "art", name: "Art" },
      ],
    },
  ];

  // 10 rows matching p02-1920.png (fixed fixture data in test only, never in app).
  const agents = [
    { ...base, id: "rn-overlord", provider: "gemini", title: "Overlord", status: "idle", updatedAt: iso(DEMO_NOW - MIN), labels: lab("hub", "lead") },
    { ...base, id: "rn-layout-rev", provider: "gemini", title: "Rev1 · Build page layout", status: "running", updatedAt: iso(DEMO_NOW - MIN), lastActivityAt: iso(DEMO_NOW - MIN), labels: lab("ui", "worker", { profile: "Review" }) },
    { ...base, id: "rn-crash-1", provider: "claude", title: "Bug1 · Fix drawer", status: "running", updatedAt: iso(DEMO_NOW - 2 * MIN), lastActivityAt: iso(DEMO_NOW - 2 * MIN), labels: lab("bugs", "worker", { profile: "Implement" }) },
    { ...base, id: "rn-crash-2", provider: "grok", title: "Bug2 · Fix drawer", status: "running", updatedAt: iso(DEMO_NOW - 2 * MIN), lastActivityAt: iso(DEMO_NOW - 2 * MIN), labels: lab("bugs", "worker", { profile: "Implement" }) },
    { ...base, id: "rn-approve", provider: "claude", title: "Rel1 · Beta channel", status: "idle", pendingPermissions: [{ id: "perm-beta" }], updatedAt: iso(DEMO_NOW - 96 * MIN), lastActivityAt: iso(DEMO_NOW - 96 * MIN), labels: lab("rel", "worker", { profile: "Implement" }) },
    { ...base, id: "rn-sprites-1", provider: "claude", title: "Art1 · Sprites", status: "running", updatedAt: iso(DEMO_NOW - MIN), lastActivityAt: iso(DEMO_NOW - MIN), labels: lab("art", "worker", { profile: "Implement" }) },
    { ...base, id: "rn-sprites-2", provider: "openai", title: "Art2 · Sprites", status: "running", updatedAt: iso(DEMO_NOW - MIN), lastActivityAt: iso(DEMO_NOW - MIN), labels: lab("art", "worker", { profile: "Implement" }) },
    { ...base, id: "rn-frozen", provider: "claude", title: "Ui3 · Team actions", status: "error", lastError: "Worker stopped responding", updatedAt: iso(DEMO_NOW - 52 * MIN), lastActivityAt: iso(DEMO_NOW - 52 * MIN), labels: lab("ui", "worker", { profile: "Implement" }) },
  ];

  // Historical finished samples (>= 5 per kind so timing module legitimately produces ET bucket estimates).
  const historyUnits = [];
  for (let i = 0; i < 6; i++) {
    historyUnits.push({
      unit: `hist-ui-${i}`,
      feature: `Past UI ${i}`,
      kind: "ui-quick",
      writerStartAt: DEMO_NOW - (i + 3) * 24 * HR,
      lastEventAt: DEMO_NOW - (i + 3) * 24 * HR + 170 * MIN,
      landedAt: DEMO_NOW - (i + 3) * 24 * HR + 170 * MIN,
      landedSha: `aaa000${i}`,
    });
    historyUnits.push({
      unit: `hist-sprites-${i}`,
      feature: `Past Sprites ${i}`,
      kind: "sprites",
      writerStartAt: DEMO_NOW - (i + 3) * 24 * HR,
      lastEventAt: DEMO_NOW - (i + 3) * 24 * HR + 40 * MIN,
      landedAt: DEMO_NOW - (i + 3) * 24 * HR + 40 * MIN,
      landedSha: `bbb000${i}`,
    });
    historyUnits.push({
      unit: `hist-week-${i}`,
      feature: `Past Week ${i}`,
      kind: "ui-week",
      writerStartAt: DEMO_NOW - (i + 3) * 24 * HR,
      lastEventAt: DEMO_NOW - (i + 3) * 24 * HR + 14 * HR,
      landedAt: DEMO_NOW - (i + 3) * 24 * HR + 14 * HR,
      landedSha: `ccc000${i}`,
    });
  }
  // Kind metadata for unstarted planned units (no fake start/landed timestamps).
  historyUnits.push(
    { unit: "u-contrast", feature: "Station icon contrast pass", kind: "ui-quick", writerStartAt: null, lastEventAt: null, landedAt: null, landedSha: null },
    { unit: "u-beta2", feature: "Version 0.4.1 beta 2", kind: "ui-quick", writerStartAt: null, lastEventAt: null, landedAt: null, landedSha: null },
  );
  // 1 feature finished today (at 7:20 PM ET)
  const doneEnd = etWallTimeToUtcMs(2026, 12, 22, 19, 20, 0);
  const doneStart = etWallTimeToUtcMs(2026, 12, 22, 17, 0, 0);
  historyUnits.push({
    unit: "w-rail-group",
    feature: "Project rail folder grouping",
    kind: "ui-quick",
    writerStartAt: doneStart,
    lastEventAt: doneEnd,
    landedAt: doneEnd,
    landedSha: "ddd1234",
  });

  const work = [
    {
      workId: "w-rail-group",
      project: "vibesquad",
      lane: "ui",
      state: "done",
      kind: "ui-quick",
      nextAction: "Project rail folder grouping",
      dispatch: { attempts: [{ ts: iso(doneStart) }] },
      publish: { state: "published", finishedAt: iso(doneEnd) },
    },
    {
      workId: "w-layout",
      project: "vibesquad",
      lane: "ui",
      state: "active",
      kind: "ui-quick",
      nextAction: "Build page layout and station strip",
      dispatch: { attempts: [{ agentId: "rn-layout-rev", ts: iso(etWallTimeToUtcMs(2026, 12, 22, 18, 25, 0)) }] },
    },
    {
      workId: "w-crash",
      project: "vibesquad",
      lane: "bugs",
      state: "active",
      kind: "ui-quick",
      nextAction: "Fix the drawer crash",
      dispatch: {
        attempts: [
          { agentId: "rn-crash-1", ts: iso(etWallTimeToUtcMs(2026, 12, 22, 18, 36, 0)) },
          { agentId: "rn-crash-2", ts: iso(etWallTimeToUtcMs(2026, 12, 22, 18, 42, 0)) },
        ],
      },
    },
    {
      workId: "w-approve",
      project: "vibesquad",
      lane: "rel",
      state: "held",
      kind: "ui-quick",
      nextAction: "Approve beta release channel",
      blockReason: "Needs owner pick on release channel",
      dispatch: { attempts: [{ agentId: "rn-approve", ts: iso(etWallTimeToUtcMs(2026, 12, 22, 18, 0, 0)) }] },
    },
    {
      workId: "w-verify-1440",
      project: "vibesquad",
      lane: "ui",
      state: "held",
      kind: "ui-quick",
      nextAction: "Verify card density at 1440px",
      blockReason: "Ready for you to try",
      dispatch: { attempts: [{ ts: iso(etWallTimeToUtcMs(2026, 12, 22, 17, 30, 0)) }] },
      updatedAt: iso(DEMO_NOW),
    },
    {
      workId: "w-sprites",
      project: "vibesquad",
      lane: "art",
      state: "active",
      kind: "sprites",
      nextAction: "Neon-noir sprites",
      dispatch: {
        attempts: [
          { agentId: "rn-sprites-1", ts: iso(DEMO_NOW - 94 * MIN) },
          { agentId: "rn-sprites-2", ts: iso(DEMO_NOW - 90 * MIN) },
        ],
      },
    },
    {
      workId: "w-team-actions",
      project: "vibesquad",
      lane: "ui",
      state: "blocked",
      kind: "ui-quick",
      nextAction: "Team actions",
      blockReason: "Worker stopped responding",
      dispatch: { attempts: [{ agentId: "rn-frozen", ts: iso(etWallTimeToUtcMs(2026, 12, 22, 18, 30, 0)) }] },
      updatedAt: iso(DEMO_NOW - 52 * MIN),
    },
  ];

  const laneNext = {
    "vibesquad/ui": [
      { id: "u-contrast", goal: "Station icon contrast pass", status: "todo", dependsOn: ["w-layout"] },
    ],
    "vibesquad/rel": [
      { id: "u-beta2", goal: "Version 0.4.1 beta 2", status: "todo", dependsOn: ["w-crash", "w-approve"] },
    ],
  };

  const promises = [
    {
      project: "vibesquad",
      lane: "ui",
      proposalId: "prop-compact",
      title: "Compact Timeline Feature Cards",
      kind: "ui-week",
      state: "planned",
      dependencies: ["w-layout"],
    },
  ];

  // Give planned laneNext units kinds via matching work/promises? Only w-layout/prop-compact carry kind directly.
  // Add proposal pending row so it shows "needs your OK" and keeps its recorded dependency on w-layout.
  const proposals = [
    {
      teamId: "vibesquad",
      laneId: "ui",
      authorizationState: "none",
      proposal: {
        id: "prop-compact",
        teamId: "vibesquad",
        laneId: "ui",
        title: "Compact Timeline Feature Cards",
        status: "open",
        createdAt: iso(DEMO_NOW - 3 * HR),
        dependsOn: ["w-layout"],
        promise: { kind: "ui-week", dependencies: ["w-layout"] },
      },
    },
  ];

  // Unassigned playtest hit in inbox (real fetchBugsHits shape) for "What looks missing"
  const inbox = [
    { id: "hit-1", status: "accepted", teamId: "vibesquad", laneId: "bugs", intent: "apply", source: "owner-playtest", title: "Nobody is on the slow start", text: "Nobody is on the slow start", buildTag: "0.4.1", createdAt: iso(DEMO_NOW - 40 * MIN), ts: DEMO_NOW - 40 * MIN },
    { id: "i1", status: "parked", title: "Context refs in chat", text: "Context refs in chat", laneId: "ui", ts: DEMO_NOW - HR },
    { id: "i2", status: "parked", title: "Terminal and files above the chat", text: "Terminal and files above the chat", laneId: "ui", ts: DEMO_NOW - HR },
    { id: "i3", status: "parked", title: "Undo on every Decide answer", text: "Undo on every Decide answer", laneId: "ui", ts: DEMO_NOW - HR },
    { id: "i4", status: "parked", parkedAt: iso(DEMO_NOW - 2 * HR), title: "Auto-clean old agent folders", text: "Auto-clean old agent folders", laneId: "ui", ts: DEMO_NOW - 2 * HR },
  ];

  return { teams, agents, work, laneNext, promises: [], proposals, hits: [], inbox, history: { generatedAt: DEMO_NOW, units: historyUnits } };
}

function makeSparseFixture() {
  const lab = (lane, role, extra = {}) => ({ team: "vibesquad", lane, role, ...extra });
  return {
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "ui", name: "UI" }] }],
    agents: [
      { cwd: "/workspace/project", id: "rn-overlord", provider: "gemini", title: "Overlord", status: "idle", labels: lab("hub", "lead") },
      { cwd: "/workspace/project", id: "rn-w1", provider: "claude", title: "UI1 · Dark mode polish", status: "running", labels: lab("ui", "worker", { job: "Dark mode polish" }) },
    ],
    work: [
      { workId: "w-sparse-1", project: "vibesquad", lane: "ui", state: "active", nextAction: "Dark mode polish" },
    ],
    laneNext: { "vibesquad/ui": [{ id: "u-next", goal: "Keyboard shortcut sheet", status: "todo" }] },
    promises: [],
    proposals: [],
    hits: [],
    inbox: [],
    history: null,
  };
}

function makeEmptyFixture() {
  return {
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "hub", name: "Hub", hub: true }] }],
    agents: [{ cwd: "/workspace/project", id: "rn-overlord", provider: "gemini", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } }],
    work: [],
    laneNext: {},
    promises: [],
    proposals: [],
    hits: [],
    inbox: [],
    history: null,
  };
}

function makeSwarmFixture(useSharedPromiseRef) {
  const sharedRef = useSharedPromiseRef ? { "vs.promise-ref": "proposal:prop-swarm" } : {};
  const lab = (lane, role, extra = {}) => ({ team: "vibesquad", lane, role, ...extra });
  const wt = (u) => `/home/u/.vibesquad/worktrees/vibesquad/${u}`;
  const teams = [
    {
      id: "vibesquad",
      name: "VibeSquad",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "ui", name: "UI" },
        { id: "data", name: "Data" },
        { id: "rel", name: "Release" },
      ],
    },
  ];
  const agents = [
    { cwd: "/workspace/project", id: "rn-coord", provider: "gemini", title: "Coordinator", status: "idle", updatedAt: iso(DEMO_NOW - MIN), labels: lab("hub", "lead") },
    // Builder 1 + 2 reviewers sharing the same feature ("Header polish")
    { cwd: wt("swarm-header"), id: "rn-b1", provider: "claude", title: "Swarm1 · Header polish", status: "running", createdAt: iso(DEMO_NOW - 110 * MIN), updatedAt: iso(DEMO_NOW - MIN), lastActivityAt: iso(DEMO_NOW - MIN), labels: lab("ui", "worker", { profile: "Implement", feature: "Header polish", ...sharedRef }) },
    { cwd: wt("swarm-header"), id: "rn-r1", provider: "gemini", title: "Rev1 · Header polish", status: "running", createdAt: iso(DEMO_NOW - 45 * MIN), updatedAt: iso(DEMO_NOW - MIN), lastActivityAt: iso(DEMO_NOW - MIN), labels: lab("ui", "worker", { profile: "Review", feature: "Header polish", ...sharedRef }) },
    { cwd: wt("swarm-header"), id: "rn-r2", provider: "gemini", title: "Ux1 · Header polish", status: "running", createdAt: iso(DEMO_NOW - 30 * MIN), updatedAt: iso(DEMO_NOW - MIN), lastActivityAt: iso(DEMO_NOW - MIN), labels: lab("ui", "worker", { profile: "UX Review", feature: "Header polish", ...sharedRef }) },
    // 5 more builders with 5 different labels.feature started at different times
    { cwd: wt("swarm-filter"), id: "rn-b2", provider: "claude", title: "Swarm2 · Filter bar", status: "running", createdAt: iso(DEMO_NOW - 95 * MIN), updatedAt: iso(DEMO_NOW - 2 * MIN), lastActivityAt: iso(DEMO_NOW - 2 * MIN), labels: lab("ui", "worker", { profile: "Implement", feature: "Filter bar", ...sharedRef }) },
    { cwd: wt("swarm-empty"), id: "rn-b3", provider: "grok", title: "Swarm3 · Empty states", status: "running", createdAt: iso(DEMO_NOW - 78 * MIN), updatedAt: iso(DEMO_NOW - 2 * MIN), lastActivityAt: iso(DEMO_NOW - 2 * MIN), labels: lab("ui", "worker", { profile: "Implement", feature: "Empty states", ...sharedRef }) },
    { cwd: wt("swarm-cards"), id: "rn-b4", provider: "openai", title: "Swarm4 · Card spacing", status: "running", createdAt: iso(DEMO_NOW - 62 * MIN), updatedAt: iso(DEMO_NOW - 3 * MIN), lastActivityAt: iso(DEMO_NOW - 3 * MIN), labels: lab("data", "worker", { profile: "Implement", feature: "Card spacing", ...sharedRef }) },
    { cwd: wt("swarm-keys"), id: "rn-b5", provider: "claude", title: "Swarm5 · Keyboard nav", status: "running", createdAt: iso(DEMO_NOW - 48 * MIN), updatedAt: iso(DEMO_NOW - 2 * MIN), lastActivityAt: iso(DEMO_NOW - 2 * MIN), labels: lab("data", "worker", { profile: "Implement", feature: "Keyboard nav", ...sharedRef }) },
    { cwd: wt("swarm-footer"), id: "rn-b6", provider: "gemini", title: "Swarm6 · Footer actions", status: "running", createdAt: iso(DEMO_NOW - 25 * MIN), updatedAt: iso(DEMO_NOW - MIN), lastActivityAt: iso(DEMO_NOW - MIN), labels: lab("rel", "worker", { profile: "Implement", feature: "Footer actions", ...sharedRef }) },
  ];
  const doneEnd = etWallTimeToUtcMs(2026, 12, 22, 19, 10, 0);
  const doneStart = etWallTimeToUtcMs(2026, 12, 22, 17, 45, 0);
  const work = [
    {
      workId: "w-swarm-done",
      project: "vibesquad",
      lane: "ui",
      state: "done",
      kind: "ui-quick",
      nextAction: "Token cleanup",
      dispatch: { attempts: [{ ts: iso(doneStart) }] },
      publish: { state: "published", finishedAt: iso(doneEnd) },
    },
    {
      workId: "w-swarm-frozen",
      project: "vibesquad",
      lane: "rel",
      state: "parked",
      kind: "ui-quick",
      nextAction: "Release signing pass",
      parkedAt: iso(DEMO_NOW - 50 * MIN),
      updatedAt: iso(DEMO_NOW - 50 * MIN),
      retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED", ts: iso(DEMO_NOW - 50 * MIN) },
    },
  ];
  const laneNext = {
    "vibesquad/ui": [
      { id: "u-swarm-p1", goal: "Compact mobile layout", status: "todo", dependsOn: ["feat:header polish"] },
      { id: "u-swarm-p2", goal: "Theme toggle animation", status: "todo", dependsOn: ["feat:header polish"] },
      { id: "u-swarm-p3", goal: "Export snapshot image", status: "todo", dependsOn: ["feat:header polish"] },
    ],
  };
  const promises = useSharedPromiseRef
    ? [{ project: "vibesquad", lane: "ui", proposalId: "prop-swarm", title: "Whole swarm build umbrella", state: "awaiting-start", workIds: [] }]
    : [];
  // History gives exact writerStartAt for the 6 moving features (matching their staggered starts).
  const historyUnits = [
    { unit: "w-swarm-done", feature: "Token cleanup", kind: "ui-quick", writerStartAt: doneStart, lastEventAt: doneEnd, landedAt: doneEnd, landedSha: "swd001" },
    { unit: "sw-h1", feature: "Header polish", kind: "ui-quick", writerStartAt: DEMO_NOW - 110 * MIN, lastEventAt: DEMO_NOW - MIN, landedAt: null, landedSha: null },
    { unit: "sw-h2", feature: "Filter bar", kind: "ui-quick", writerStartAt: DEMO_NOW - 95 * MIN, lastEventAt: DEMO_NOW - 2 * MIN, landedAt: null, landedSha: null },
    { unit: "sw-h3", feature: "Empty states", kind: "ui-quick", writerStartAt: DEMO_NOW - 78 * MIN, lastEventAt: DEMO_NOW - 2 * MIN, landedAt: null, landedSha: null },
    { unit: "sw-h4", feature: "Card spacing", kind: "ui-quick", writerStartAt: DEMO_NOW - 62 * MIN, lastEventAt: DEMO_NOW - 3 * MIN, landedAt: null, landedSha: null },
    { unit: "sw-h5", feature: "Keyboard nav", kind: "ui-quick", writerStartAt: DEMO_NOW - 48 * MIN, lastEventAt: DEMO_NOW - 2 * MIN, landedAt: null, landedSha: null },
    { unit: "sw-h6", feature: "Footer actions", kind: "ui-quick", writerStartAt: DEMO_NOW - 25 * MIN, lastEventAt: DEMO_NOW - MIN, landedAt: null, landedSha: null },
  ];
  return { teams, agents, work, laneNext, promises, proposals: [], hits: [], inbox: [], history: { generatedAt: DEMO_NOW, units: historyUnits } };
}

function parseRgb(str) {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(str);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function relLum([r, g, b]) {
  const f = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrastRatio(fg, bg) {
  const a = relLum(fg);
  const b = relLum(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

async function openFixturePage(t, fixture, opts, body) {
  const {
    skin = true,
    width = 1920,
    height = 1040,
    reducedMotion = "reduce",
    freezeNow = true,
    nowMs = DEMO_NOW,
    shot = "",
    inboxRoute = null,
  } = opts;

  const statusUrls = [];
  const triageBodies = [];
  let inboxState = fixture.inbox.map(c => ({ ...c }));

  const clockPatch = freezeNow
    ? `const __origNow = Date.now.bind(Date); const __OrigDate = Date; const __fixed = ${nowMs};
       class FixedDate extends __OrigDate { constructor(...a) { if (a.length === 0) super(__fixed); else super(...a); } static now() { return __fixed; } }
       window.Date = FixedDate;`
    : "";

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width, height }, colorScheme: "dark", reducedMotion },
      initScript: `
        localStorage.setItem("vs.vibePicked","1");
        localStorage.setItem("vs.shell","v2");
        localStorage.setItem("vs.firstRunDone","1");
        localStorage.setItem("vs.theme","dark");
        ${skin ? 'localStorage.setItem("vs.skin","final-mock");' : 'localStorage.setItem("vs.skin", "off");'}
        ${clockPatch}
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen && this.onopen();
              this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
              this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(fixture.agents)} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/fonts/*.woff2", r => {
          const fname = path.basename(new URL(r.request().url()).pathname);
          const fpath = path.join(DIST_FONTS_DIR, fname);
          if (fs.existsSync(fpath)) {
            return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
          }
          return r.continue();
        }],
        ["**/api/teams", r => r.fulfill({ json: { teams: fixture.teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/scheduler\/status(?:\?|$)/, r => {
          statusUrls.push(r.request().url());
          return r.fulfill({
            json: {
              ok: true,
              projects: { vibesquad: { waveNumber: 4 } },
              work: fixture.work,
              laneNext: fixture.laneNext,
              promises: fixture.promises,
              history: fixture.history,
            },
          });
        }],
        [/\/__vibesquad\/bugs\/hits(?:\?|$)/, r => r.fulfill({ json: { ok: true, hits: fixture.hits, more: 0 } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        ["**/__vibesquad/inbox/triage", async r => {
          const b = JSON.parse(r.request().postData() || "{}");
          triageBodies.push(b);
          // The real server code answers, so the page shows what would really be saved.
          const home = fs.mkdtempSync(path.join(tmpdir(), "vs-gantt-inbox-"));
          try {
            fs.writeFileSync(path.join(home, "inbox.json"), JSON.stringify(inboxState));
            const out = await triageInboxCardsAsync({ ...b, baseHome: home });
            inboxState = out.cards;
            return await r.fulfill({ json: { ok: true, ...out } });
          } finally {
            fs.rmSync(home, { recursive: true, force: true });
          }
        }],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => inboxRoute?.(r) ?? r.fulfill({ json: { ok: true, cards: inboxState } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, r => r.fulfill({ json: { ok: true, items: fixture.proposals, proposals: fixture.proposals } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: fixture.proposals } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
    });

    await page.getByTestId(skin ? "feature-gantt" : "feature-timeline").waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(800);
    await body({ page, statusUrls, triageBodies, inboxCards: () => inboxState });
    if (shot) {
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      await page.screenshot({ path: shot });
    }
  });
}

const REAL_INBOX_PATH = path.join(process.env.HOME || "", ".cache/vs-test-tmp/hub355/data/inbox.json");
const readJson = p => JSON.parse(fs.readFileSync(p, "utf8"));
function makeRealFixture() {
  const status = readJson(REAL_STATUS_PATH);
  const roster = readJson(REAL_ROSTER_PATH);
  return {
    nowMs: Date.parse(roster.capturedAt),
    fixture: {
      teams: [roster.team], agents: roster.agents ?? [], work: status.work ?? [], laneNext: status.laneNext ?? {}, promises: status.promises ?? [],
      proposals: [], hits: [], inbox: fs.existsSync(REAL_INBOX_PATH) ? readJson(REAL_INBOX_PATH).cards ?? [] : [], history: status.history ?? null,
    },
  };
}

/** What a person sees: whether the page scrolls, and any row or panel cut off or spilling sideways. */
const layout = page => page.evaluate(() => {
  const s = document.querySelector(".fg-scroll");
  const wide = [...document.querySelectorAll(".fg-win *")].filter(el => el.getBoundingClientRect().right > s.getBoundingClientRect().right + 9 && el.tagName !== "IMG").map(el => el.className);
  return { over: s.scrollHeight - s.clientHeight, wide, pageWide: document.documentElement.scrollWidth > document.documentElement.clientWidth };
});

test("real saved data fits 1440x780 without scrolling, in dark and light", { skip: skip || !fs.existsSync(REAL_STATUS_PATH) || !fs.existsSync(REAL_ROSTER_PATH), timeout: 90_000 }, async t => {
  const { fixture, nowMs } = makeRealFixture();
  await openFixturePage(t, fixture, { width: 1440, height: 780, nowMs }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    for (const theme of ["dark", "light"]) {
      await page.evaluate(th => { document.documentElement.dataset.theme = th; }, theme);
      await page.waitForTimeout(300);
      const at = await layout(page);
      assert.ok(at.over <= 0, `${theme}: scrolls by ${at.over}px`);
      assert.deepEqual(at.wide, []);
      assert.equal(at.pageWide, false);
      if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `timeline-real-1440x780-${theme}.png`) }); }
    }
    console.log("PIECES", await page.$$eval(".fg-row", r => r.map(x => x.innerText.replace(/\n/g, " | "))));
    assert.ok(await gantt.getByTestId("fg-row").count() >= 3);
    assert.doesNotMatch(await gantt.innerText(), /PROMISE_|\brn-|\bwrk_/);
  });
});

test("B2 final-mock Gantt: skin switch off sends exact /scheduler/status without ?project=, flipping on adds ?project=", { skip, timeout: 90_000 }, async t => {
  const demo = makeDemoFixture();
  const shot = SHOTS ? path.join(SHOTS, "gantt-switch-off.png") : "";
  await openFixturePage(t, demo, { skin: false, width: 1920, height: 1040, shot: "" }, async ({ page, statusUrls }) => {
    assert.equal(await page.getByTestId("feature-gantt").count(), 0);
    await page.getByTestId("feature-timeline").waitFor();
    assert.ok(await page.getByTestId("fx-tile-now").isVisible());
    assert.ok(statusUrls.length >= 1, "expected scheduler status request");
    assert.ok(statusUrls.every(u => !new URL(u).search), `skin off must not send query params, got ${JSON.stringify(statusUrls)}`);
    if (shot) {
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      await page.screenshot({ path: shot });
    }

    // Flip skin switch on live and verify refetch includes ?project=vibesquad
    await page.evaluate(() => {
      localStorage.setItem("vs.skin", "final-mock");
      document.documentElement.dataset.skin = "final-mock";
      window.dispatchEvent(new CustomEvent("vs:skin-changed", { detail: { on: true } }));
    });
    await page.getByTestId("feature-gantt").waitFor();
    await page.waitForTimeout(300);
    assert.ok(statusUrls.some(u => new URL(u).search === "?project=vibesquad"), `expected ?project=vibesquad after live flip, got ${JSON.stringify(statusUrls)}`);
  });
});
test("hub234 browser: a failed inbox load says so and Retry loads the ideas; the normal state shows neither", { skip, timeout: 90_000 }, async t => {
  const shot = SHOTS ? path.join(SHOTS, "gantt-normal-1440.png") : "";
  await openFixturePage(t, makeDemoFixture(), { width: 1440, height: 900, shot }, async ({ page }) => {
    assert.ok(await page.getByTestId("fg-ideas").locator(".fg-idea-item").count() > 0);
    assert.equal(await page.getByTestId("fg-ideas").getByText("Ideas could not load").count(), 0);
    assert.equal(await page.getByTestId("fg-ask-note").count(), 0);
  });

  let failing = true;
  let failed = 0;
  const inboxRoute = r => {
    if (!failing) return null;
    failed += 1;
    return r.fulfill({ status: 503, json: { error: "restarting" } });
  };
  await openFixturePage(t, makeDemoFixture(), { width: 1440, height: 900, inboxRoute }, async ({ page }) => {
    const ideas = page.getByTestId("fg-ideas");
    await ideas.getByText("Ideas could not load").waitFor({ timeout: 5_000 });
    assert.equal(await ideas.getByText("Loading ideas").count(), 0);
    // Still down: Retry asks again and lands back on the same message.
    const before = failed;
    await ideas.getByRole("button", { name: "Retry" }).click();
    await ideas.getByText("Ideas could not load").waitFor({ timeout: 5_000 });
    assert.ok(failed > before, "Retry sends the request again");
    failing = false;
    await ideas.getByRole("button", { name: "Retry" }).click();
    await ideas.locator(".fg-idea-item").first().waitFor({ timeout: 5_000 });
    assert.equal(await ideas.getByText("Ideas could not load").count(), 0);
  });
});

test("hub234 browser: asking the Overlord from the Timeline says what happened, or that no Overlord chat is open", { skip, timeout: 90_000 }, async t => {
  await openFixturePage(t, makeDemoFixture(), { width: 1440, height: 900 }, async ({ page }) => {
    await page.getByTestId("fg-missing").getByRole("button").first().click();
    const note = page.getByTestId("fg-ask-note");
    await note.waitFor({ timeout: 5_000 });
    assert.equal(await note.getAttribute("role"), "status");
    assert.equal((await note.innerText()).trim(), "Added to the Overlord chat draft. Nothing was sent.");
    // A plain Ask Overlord drafts nothing, so the old line must not linger.
    await page.getByTestId("fg-ask-overlord").click();
    await note.waitFor({ state: "detached", timeout: 5_000 });
  });

  const alone = makeDemoFixture();
  alone.agents = alone.agents.filter(a => a.id !== "rn-overlord");
  await openFixturePage(t, alone, { width: 1440, height: 900 }, async ({ page }) => {
    assert.equal(await page.getByTestId("fg-ask-note").count(), 0);
    await page.getByTestId("fg-ask-overlord").click();
    const note = page.getByTestId("fg-ask-note");
    await note.waitFor({ timeout: 5_000 });
    assert.equal(await note.getAttribute("role"), "alert");
    assert.equal((await note.innerText()).trim(), "No Overlord chat is open");
  });
});
