import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { triageInboxCardsAsync } from "../server/inbox.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { etWallTimeToUtcMs } from "../src/featureTimelineTiming.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS = process.env.FG_SHOTS || "";
const REF_IMG = "/home/brimblebean/.vibesquad/scratch/VibeSquad/ux-mock-final/pdfpages/p02-1920.png";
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

function writeSideBySidePng(leftPath, rightPath, outPath) {
  const left = PNG.sync.read(fs.readFileSync(leftPath));
  const right = PNG.sync.read(fs.readFileSync(rightPath));
  const gap = 16;
  const h = Math.max(left.height, right.height);
  const out = new PNG({ width: left.width + gap + right.width, height: h });
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = 7;
    out.data[i + 1] = 4;
    out.data[i + 2] = 15;
    out.data[i + 3] = 255;
  }
  PNG.bitblt(left, out, 0, 0, left.width, left.height, 0, 0);
  PNG.bitblt(right, out, 0, 0, right.width, right.height, left.width + gap, 0);
  fs.writeFileSync(outPath, PNG.sync.write(out));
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

test("B2 final-mock Gantt: demo 10 rows, B0 tokens, fonts, row order, labels, no Open agent, KPI filters, SVG deps, contrast, screenshots", { skip, timeout: 120_000 }, async t => {
  const demo = makeDemoFixture();
  const shot1920 = SHOTS ? path.join(SHOTS, "gantt-1920.png") : "";
  await openFixturePage(t, demo, { width: 1920, height: 1040, shot: shot1920 }, async ({ page, statusUrls, triageBodies }) => {
    // 1. Project passed to /__vibesquad/scheduler/status
    assert.ok(statusUrls.some(u => u.includes("project=vibesquad")), `expected project=vibesquad in ${JSON.stringify(statusUrls)}`);

    // Finished work is folded by default; open it to check its bar.
    await page.getByTestId("fg-finished-fold").click();

    // 1b. Items 1, 2, 3, 4: B0 Midnight Mall tokens, teal Now line, #b5a5d8 finished bar, purple surfaces, real fonts loaded
    const themeCheck = await page.evaluate(async () => {
      await document.fonts.ready;
      const loaded = [...document.fonts].filter(f => f.status === "loaded").map(f => f.family.replace(/"/g, ""));
      const nowEl = document.querySelector(".fg-axis-now");
      const nowLine = document.querySelector(".fg-now-line");
      const doneBar = document.querySelector('.fg-bar-solid[data-cat="finished"]');
      const subbar = document.querySelector(".fg-subbar");
      const chart = document.querySelector(".fg-chart-scroll");
      const bottom = document.querySelector(".fg-bottom");
      const future = document.querySelector(".fg-future-tint");
      const kpiNum = document.querySelector(".fg-kpi-num");
      const rowTitle = document.querySelector(".fg-row-title");
      const rowBtn = document.querySelector(".fg-row");
      return {
        loaded: [...new Set(loaded)],
        nowTextColor: nowEl && getComputedStyle(nowEl).color,
        nowLineBg: nowLine && getComputedStyle(nowLine).backgroundColor,
        nowLineW: nowLine && getComputedStyle(nowLine).width,
        doneBarBg: doneBar && getComputedStyle(doneBar).backgroundColor,
        subbarBg: subbar && getComputedStyle(subbar).backgroundColor,
        chartBg: chart && getComputedStyle(chart).backgroundColor,
        bottomBg: bottom && getComputedStyle(bottom).backgroundColor,
        futureBg: future && getComputedStyle(future).backgroundColor,
        kpiFont: kpiNum && getComputedStyle(kpiNum).fontFamily,
        nowFont: nowEl && getComputedStyle(nowEl).fontFamily,
        rowTitleFont: rowTitle && getComputedStyle(rowTitle).fontFamily,
        rowBtnFont: rowBtn && getComputedStyle(rowBtn).fontFamily,
      };
    });
    assert.ok(themeCheck.loaded.includes("DotGothic16"), `DotGothic16 should be loaded, got ${JSON.stringify(themeCheck.loaded)}`);
    assert.ok(themeCheck.loaded.includes("Plus Jakarta Sans"), `Plus Jakarta Sans should be loaded, got ${JSON.stringify(themeCheck.loaded)}`);
    assert.equal(themeCheck.nowTextColor, "rgb(79, 214, 207)", "Now text must be #4fd6cf");
    assert.equal(themeCheck.nowLineBg, "rgb(79, 214, 207)", "Now line must be #4fd6cf");
    assert.equal(themeCheck.nowLineW, "2px", "Now line must be 2px");
    assert.equal(themeCheck.doneBarBg, "rgb(181, 165, 216)", "Finished bar must be #b5a5d8");
    assert.equal(themeCheck.subbarBg, "rgb(51, 37, 92)", "Subbar must be #33255c");
    assert.equal(themeCheck.chartBg, "rgb(33, 22, 61)", "Chart past half must be #21163d");
    assert.equal(themeCheck.bottomBg, "rgb(33, 22, 61)", "Bottom panel must be #21163d");
    assert.equal(themeCheck.futureBg, "rgb(26, 17, 48)", "Future tint must be #1a1130");
    assert.match(themeCheck.kpiFont, /DotGothic16/);
    assert.match(themeCheck.nowFont, /DotGothic16/);
    assert.match(themeCheck.rowTitleFont, /Plus Jakarta Sans/);
    assert.match(themeCheck.rowBtnFont, /Plus Jakarta Sans/);

    // 2. Decorative window icons hidden from assistive tech (never dead buttons)
    const timelineWinBtns = page.locator('[data-testid="feature-gantt"] .mock-win-btns');
    assert.equal(await timelineWinBtns.getAttribute("aria-hidden"), "true");
    assert.equal(await timelineWinBtns.locator("button").count(), 0);

    // 3. All 5 KPIs present with real counts
    const gantt = page.getByTestId("feature-gantt");
    assert.equal((await gantt.getByTestId("fg-kpi-moving").locator(".fg-kpi-num").innerText()).trim(), "3");
    assert.equal((await gantt.getByTestId("fg-kpi-frozen").locator(".fg-kpi-num").innerText()).trim(), "1");
    assert.equal((await gantt.getByTestId("fg-kpi-waiting").locator(".fg-kpi-num").innerText()).trim(), "2");
    assert.equal((await gantt.getByTestId("fg-kpi-planned").locator(".fg-kpi-num").innerText()).trim(), "3");
    assert.equal((await gantt.getByTestId("fg-kpi-finished").locator(".fg-kpi-num").innerText()).trim(), "1");

    // 4. Exact dependency-grouped row order top to bottom: planned (soonest lowest), in progress, finished
    const rows = gantt.getByTestId("fg-row");
    assert.equal(await rows.count(), 10, "demo fixture renders 10 rows");
    const rowKeys = await rows.evaluateAll(els => els.map(e => e.getAttribute("data-feature")));
    assert.equal(new Set(rowKeys).size, rowKeys.length, "each row appears once");
    assert.deepEqual(rowKeys, [
      "proposal:vibesquad:ui:prop-compact",
      "next:rel:u-beta2",
      "next:ui:u-contrast",
      "work:w-layout",
      "work:w-crash",
      "work:w-sprites",
      "work:w-approve",
      "work:w-verify-1440",
      "work:w-team-actions",
      "work:w-rail-group",
    ]);
    const chartText = await gantt.getByTestId("fg-chart-scroll").innerText();
    assert.doesNotMatch(chartText, /rn-layout-rev|rn-crash-1|rn-frozen/);

    // 4a. Provider family labels read GPT / Grok (never Openai / Grok Build)
    assert.match(chartText, /Building, Claude and Grok/);
    assert.match(chartText, /Building, Claude and GPT/);
    assert.doesNotMatch(chartText, /Openai|Grok Build/);

    // 4b. Working pill shows from real start times (94 min > 40 min sprites median); Frozen pill stays
    assert.equal(await gantt.locator('[data-feature="work:w-sprites"] .fg-pill').innerText(), "Working 1h 34m");
    assert.equal(await gantt.locator(".fg-pill:not([data-tone='frozen'])").count(), 1, "only over-median moving row shows Working pill");
    assert.equal(await gantt.locator('.fg-pill[data-tone="frozen"]').count(), 1, "Frozen pill stays");

    // 4c. Item 7: all bar labels sit right of their bar, carry title, and do not overlap bars, edges, or viewport right edge
    const labelCheck1920 = await checkLabelsAndOverlap(page);
    assert.deepEqual(labelCheck1920, [], `1920px label overlap issues: ${JSON.stringify(labelCheck1920)}`);

    // 5. SVG dependency lines drawn for recorded dependencies
    const depPaths = gantt.locator('[data-testid="fg-deps-svg"] path');
    assert.ok((await depPaths.count()) >= 3, `expected >= 3 recorded dep lines, got ${await depPaths.count()}`);

    // 6. Select a row with keyboard & verify inspector + Item 8 (no Open agent button for moving row) + Open feature inline detail
    const layoutRow = gantt.locator('[data-feature="work:w-layout"]');
    await layoutRow.focus();
    await page.keyboard.press("Enter");
    assert.equal(await layoutRow.getAttribute("aria-pressed"), "true");
    const selectedPanel = gantt.getByTestId("fg-selected");
    assert.match(await selectedPanel.innerText(), /Build page layout and station strip/);
    assert.match(await selectedPanel.innerText(), /Station icon contrast pass/);
    assert.equal(await selectedPanel.getByRole("button", { name: "Open agent" }).count(), 0, "moving row must not show Open agent");
    assert.equal(await selectedPanel.getByRole("button", { name: "Open feature" }).count(), 1, "moving row shows Open feature");

    // Verify waiting, ready-to-try, and frozen rows keep their action buttons
    await gantt.locator('[data-feature="work:w-approve"]').click();
    assert.equal(await selectedPanel.getByRole("button", { name: "Go to Decide", exact: true }).count(), 0, "row with held work + pending permission must not silently pick one");
    assert.equal(await selectedPanel.getByRole("button", { name: /^Go to Decide: / }).count(), 2, "offers one choice per actionable item (held work and pending permission)");
    await gantt.locator('[data-feature="work:w-verify-1440"]').click();
    assert.equal(await selectedPanel.getByRole("button", { name: "Try it" }).count(), 1);
    await gantt.locator('[data-feature="work:w-team-actions"]').click();
    assert.equal(await selectedPanel.getByRole("button", { name: "Ask what happened" }).count(), 1);

    // Re-select layoutRow cleanly for the screenshot (matches p02-1920.png!)
    await layoutRow.click();
    await layoutRow.focus();
    // Verify ArrowDown moves focus
    await page.keyboard.press("ArrowDown");
    const focusedFeature = await page.evaluate(() => document.activeElement?.getAttribute("data-feature"));
    assert.ok(focusedFeature && focusedFeature !== "work:w-layout", "ArrowDown moves row focus");
    await layoutRow.focus();

    // 7. KPI filter dims others by COLOR, never opacity
    await gantt.getByTestId("fg-kpi-moving").click();
    assert.equal(await gantt.getByTestId("fg-kpi-moving").getAttribute("aria-pressed"), "true");
    const dimStyle = await gantt.locator('[data-feature="work:w-team-actions"]').evaluate(el => {
      const title = el.querySelector(".fg-row-title");
      const sub = el.querySelector(".fg-row-sub");
      return {
        rowOpacity: getComputedStyle(el).opacity,
        titleOpacity: getComputedStyle(title).opacity,
        titleColor: getComputedStyle(title).color,
        subColor: getComputedStyle(sub).color,
        bgColor: getComputedStyle(document.querySelector(".fg-chart-scroll")).backgroundColor,
      };
    });
    assert.equal(dimStyle.rowOpacity, "1", "dimmed row must not use opacity");
    assert.equal(dimStyle.titleOpacity, "1", "dimmed row title must not use opacity");
    const bg = parseRgb(dimStyle.bgColor);
    const titleFg = parseRgb(dimStyle.titleColor);
    const subFg = parseRgb(dimStyle.subColor);
    assert.ok(contrastRatio(titleFg, bg) >= 4.5, `dimmed title contrast ${contrastRatio(titleFg, bg).toFixed(2)}`);
    assert.ok(contrastRatio(subFg, bg) >= 4.5, `dimmed sub contrast ${contrastRatio(subFg, bg).toFixed(2)}`);
    // Light: a dimmed row stays readable while it is pointed at and while it is picked (the row behind it is darker then).
    const dimRow = gantt.locator('[data-feature="work:w-team-actions"]');
    const themeBefore = await page.evaluate(() => { const was = document.documentElement.dataset.theme; document.documentElement.dataset.theme = "light"; return was; });
    const dimRatio = async () => {
      await page.waitForTimeout(250);
      const c = await dimRow.evaluate(el => {
        const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
        for (const css of [getComputedStyle(document.querySelector(".fg-chart-scroll")).backgroundColor, getComputedStyle(el).backgroundColor]) { ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); }
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        return { bg: `rgb(${r}, ${g}, ${b})`, fg: [".fg-row-title", ".fg-row-sub"].map(s => getComputedStyle(el.querySelector(s)).color) };
      });
      return Math.min(...c.fg.map(fg => contrastRatio(parseRgb(fg), parseRgb(c.bg))));
    };
    await dimRow.hover();
    assert.ok(await dimRatio() >= 4.5, "light dimmed row, pointed at");
    await dimRow.click();
    await page.mouse.move(2, 2);
    await page.evaluate(() => document.activeElement?.blur());
    assert.equal(await dimRow.getAttribute("aria-pressed"), "true");
    assert.ok(await dimRatio() >= 4.5, "light dimmed row, picked");
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, themeBefore);
    await layoutRow.click();
    // Clear filter so screenshot matches p02-1920.png cleanly
    await gantt.getByTestId("fg-kpi-moving").click();

    // 8. Open feature navigates to Feature detail page, then back returns cleanly to Timeline
    await gantt.getByTestId("fg-open-feature").click();
    await page.getByTestId("feature-detail").waitFor();
    await page.getByTestId("fd-back").click();
    await gantt.waitFor();
    await gantt.locator('[data-feature="work:w-layout"]').click();

    // Also ensure "Verify card density at 1440px" reads "Ready for you to try"
    assert.match(chartText, /Ready for you to try/);
    // Keep layoutRow selected cleanly without focus ring artifacts for the screenshot
    await gantt.locator('[data-feature="work:w-layout"]').evaluate(el => el.blur());
    // Check button exists (click tested after screenshot so demo screenshot preserves 4 ideas!)
    const unparkBtn = gantt.getByTestId("fg-ideas").getByRole("button", { name: "Unpark" });
    assert.equal(await unparkBtn.count(), 1);
    assert.equal(triageBodies.length, 0);
  });

  if (shot1920 && fs.existsSync(REF_IMG) && fs.existsSync(shot1920)) {
    const sbs = path.join(SHOTS, "side-by-side-1920.png");
    writeSideBySidePng(REF_IMG, shot1920, sbs);
  }
});

async function checkLabelsAndOverlap(page) {
  return await page.evaluate(() => {
    const issues = [];
    const scroll = document.querySelector(".fg-chart-scroll");
    if (!scroll) return ["missing .fg-chart-scroll"];
    const sRect = scroll.getBoundingClientRect();
    const docRight = document.documentElement.clientWidth;

    const labels = [...document.querySelectorAll(".fg-bar-label")];
    const bars = [...document.querySelectorAll(".fg-bar-solid, .fg-bar-stub, .fg-bar-dashed")];

    for (const label of labels) {
      if (label.getAttribute("data-align") === "left") {
        issues.push(`label placed left: ${label.textContent}`);
      }
      if (!label.getAttribute("title")) {
        issues.push(`label missing title: ${label.textContent}`);
      }
      const r = label.getBoundingClientRect();
      if (r.right > sRect.right + 1 || r.right > docRight + 1) {
        issues.push(`label overflows right edge: ${label.textContent} (${Math.round(r.right)} > ${Math.round(Math.min(sRect.right, docRight))})`);
      }
      for (const bar of bars) {
        if (bar.closest(".fg-row") === label.closest(".fg-row")) {
          const b = bar.getBoundingClientRect();
          if (r.left < b.right - 1 && r.right > b.left + 1 && r.top < b.bottom - 1 && r.bottom > b.top + 1) {
            issues.push(`label overlaps own bar: ${label.textContent}`);
          }
        }
      }
    }

    // Check vertical/horizontal SVG segments inside label boxes
    const cRect = document.querySelector(".fg-chart-inner")?.getBoundingClientRect();
    const paths = [...document.querySelectorAll('[data-testid="fg-deps-svg"] path')];
    if (cRect && paths.length) {
      for (const p of paths) {
        const nums = (p.getAttribute("d") || "").match(/-?[\d.]+/g)?.map(Number) ?? [];
        for (let i = 0; i + 3 < nums.length; i += 2) {
          const x1 = cRect.left + nums[i], y1 = cRect.top + nums[i + 1];
          const x2 = cRect.left + nums[i + 2], y2 = cRect.top + nums[i + 3];
          const sx1 = Math.min(x1, x2), sx2 = Math.max(x1, x2);
          const sy1 = Math.min(y1, y2), sy2 = Math.max(y1, y2);
          for (const label of labels) {
            const r = label.getBoundingClientRect();
            const hitX = sx2 > r.left + 1 && sx1 < r.right - 1;
            const hitY = sy2 > r.top + 1 && sy1 < r.bottom - 1;
            if (hitX && hitY) {
              issues.push(`label overlaps dep line: "${label.textContent}" (${Math.round(r.left)}..${Math.round(r.right)}, ${Math.round(r.top)}..${Math.round(r.bottom)}) vs seg (${Math.round(sx1)}..${Math.round(sx2)}, ${Math.round(sy1)}..${Math.round(sy2)})`);
            }
          }
        }
      }
    }
    return issues;
  });
}

test("timeline mock match: real estimate ends, short connectors, axis, tint, panels under the rows, light and plain", { skip, timeout: 120_000 }, async t => {
  await openFixturePage(t, makeDemoFixture(), { width: 1920, height: 1040 }, async ({ page }) => {
    await page.locator('[data-feature="work:w-layout"]').click();
    const g = await page.evaluate(() => {
      const rect = sel => document.querySelector(sel).getBoundingClientRect();
      const row = k => document.querySelector(`[data-feature="${k}"]`);
      const track = row("work:w-layout").querySelector(".fg-row-track").getBoundingClientRect();
      const dash = k => { const d = row(k).querySelector(".fg-bar-dashed"); return d && { left: parseFloat(d.style.left), end: parseFloat(d.style.left) + parseFloat(d.style.width) }; };
      const baseline = el => { const m = document.createElement("span"); m.style.cssText = "display:inline-block;width:0;height:0"; el.append(m); const y = m.getBoundingClientRect().bottom; m.remove(); return y; };
      const inner = rect(".fg-chart-inner");
      return {
        layout: dash("work:w-layout"), icon: dash("next:ui:u-contrast"), sprites: dash("work:w-sprites"),
        ticks: [...document.querySelectorAll(".fg-axis-tick")].map(e => [e.textContent, +((e.getBoundingClientRect().left - track.left) / track.width * 100).toFixed(1)]),
        tintTop: rect(".fg-future-tint").top - rect(".fg-axis").bottom,
        panelGap: rect(".fg-bottom").top - rect(".fg-rows").bottom,
        baselines: [...document.querySelectorAll(".fg-kpi")].map(k => Math.abs(baseline(k.querySelector(".fg-kpi-num")) - baseline(k.querySelector(".fg-kpi-label")))),
        labels: [...document.querySelectorAll(".fg-bar-label")].map(e => [e.offsetHeight, e.scrollWidth - e.clientWidth]),
        stripe: getComputedStyle(row("work:w-layout")).backgroundImage,
        elbows: [...document.querySelectorAll('[data-testid="fg-deps-svg"] path')].map(p => {
          const n = p.getAttribute("d").match(/-?[\d.]+/g).map(Number);
          return +((n[6] - n[2]) / track.width * 100).toFixed(1);
        }),
        innerWidth: inner.width,
      };
    });
    // 170 min median, started 6:25 PM: the real estimate is 9:15 PM, 39 of the 60 minutes in "Next hour" (46 + 14 * 39/60).
    assert.ok(Math.abs(g.layout.end - 55.1) < 0.1, `layout ends at its estimate, got ${g.layout.end}`);
    assert.ok(Math.abs(g.icon.left - (g.layout.end + 3)) < 0.1, "waiting bar starts just after its blocker");
    assert.equal(g.sprites, null, "a row past its usual time has no known end, so no dashed bar");
    assert.deepEqual(g.ticks, [["5 PM", 0], ["6 PM", 12.7], ["7 PM", 25.5], ["Next hour", 48.5], ["Tonight", 61], ["This week", 75], ["Later", 89]]);
    assert.ok(Math.abs(g.tintTop) < 1 && Math.abs(g.panelGap) < 1, `tint under the axis, panels right under the rows: ${g.tintTop} ${g.panelGap}`);
    assert.ok(g.baselines.every(d => d < 1.5), `count labels share the number baseline: ${g.baselines}`);
    assert.ok(g.labels.every(([h, cut]) => h === 20 && cut <= 0), `labels are one uncut line: ${JSON.stringify(g.labels)}`);
    assert.equal(g.stripe, "none");
    assert.ok(g.elbows.length >= 4 && g.elbows.every(d => d === 1.5), `connectors turn just before the waiting bar: ${g.elbows}`);

    for (const [mode, attrs] of [["light", { theme: "light" }], ["plain", { theme: "dark", plain: "1" }]]) {
      await page.evaluate(a => { document.documentElement.removeAttribute("data-plain"); Object.assign(document.documentElement.dataset, a); }, attrs);
      await page.waitForTimeout(300);
      const pairs = await page.evaluate(() => {
        const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
        const rgb = css => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data; return `rgb(${r}, ${g}, ${b})`; };
        return [...document.querySelectorAll(".fg-kpi-label, .fg-row-title, .fg-row-sub, .fg-bar-label, .fg-axis-tick, .fg-axis-now")].map(e => {
        const bgSel = e.matches(".fg-kpi-label") ? ".fg-kpis" : e.matches(".fg-bar-label") ? ".fg-future-tint" : ".fg-chart-scroll";
        return [e.className + ":" + e.textContent, rgb(getComputedStyle(e).color), rgb(getComputedStyle(document.querySelector(bgSel)).backgroundColor)];
        });
      });
      const low = pairs.map(([n, c, b]) => [n, +contrastRatio(parseRgb(c), parseRgb(b)).toFixed(2)]).filter(x => x[1] < 4.5);
      assert.deepEqual(low, [], `${mode} text contrast`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `gantt-${mode}-1920.png`) });
    }
  });
});

test("B2 final-mock Gantt: Unpark clears the park without approving the idea, and 1440x900 label check & screenshot", { skip, timeout: 90_000 }, async t => {
  const demo = makeDemoFixture();
  const shot1440 = SHOTS ? path.join(SHOTS, "gantt-1440.png") : "";
  await openFixturePage(t, demo, { width: 1440, height: 900, shot: shot1440 }, async ({ page, triageBodies, inboxCards }) => {
    const gantt = page.getByTestId("feature-gantt");
    const labelCheck1440 = await checkLabelsAndOverlap(page);
    assert.deepEqual(labelCheck1440, [], `1440px label overlap issues: ${JSON.stringify(labelCheck1440)}`);
    await gantt.getByTestId("fg-ideas").getByRole("button", { name: "Unpark" }).click();
    const idea = gantt.getByTestId("fg-ideas").locator(".fg-idea-item", { hasText: "Auto-clean old agent folders" });
    await idea.getByRole("button", { name: "Start", exact: true }).waitFor();
    assert.equal(await gantt.getByTestId("fg-ideas").getByRole("button", { name: "Unpark" }).count(), 0);
    assert.equal(triageBodies.length, 1);
    assert.equal(triageBodies[0].action, "update");
    assert.equal(triageBodies[0].cardId, "i4");
    assert.deepEqual(triageBodies[0].patch, { status: "parked", parkedAt: null });
    const saved = inboxCards().find(c => c.id === "i4");
    assert.equal(saved.status, "parked", "Unpark must not send \"accepted\", which is what Approve the build sends");
    assert.equal(saved.parkedAt, undefined, "Unpark clears the park");
  });
});

test("B2 final-mock Gantt: Working pill shows ONLY when elapsed > median (never when <= median or no median)", { skip, timeout: 90_000 }, async t => {
  const lab = (lane, role, extra = {}) => ({ team: "vibesquad", lane, role, ...extra });
  const historyUnits = [];
  for (let i = 0; i < 6; i++) {
    historyUnits.push({
      unit: `h-short-${i}`,
      feature: `Past short ${i}`,
      kind: "short-kind",
      writerStartAt: DEMO_NOW - (i + 3) * 24 * HR,
      lastEventAt: DEMO_NOW - (i + 3) * 24 * HR + 40 * MIN,
      landedAt: DEMO_NOW - (i + 3) * 24 * HR + 40 * MIN,
      landedSha: `s${i}`,
    });
  }
  const fixture = {
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "ui", name: "UI" }] }],
    agents: [
      { cwd: "/workspace/project", id: "rn-overlord", provider: "gemini", title: "Overlord", status: "idle", labels: lab("hub", "lead") },
      { cwd: "/workspace/project", id: "rn-long", provider: "claude", title: "Long", status: "running", updatedAt: iso(DEMO_NOW - MIN), labels: lab("ui", "worker") },
      { cwd: "/workspace/project", id: "rn-ok", provider: "claude", title: "Ok", status: "running", updatedAt: iso(DEMO_NOW - MIN), labels: lab("ui", "worker") },
      { cwd: "/workspace/project", id: "rn-nomed", provider: "claude", title: "NoMed", status: "running", updatedAt: iso(DEMO_NOW - MIN), labels: lab("ui", "worker") },
      { cwd: "/workspace/project", id: "rn-err", provider: "claude", title: "Err", status: "error", updatedAt: iso(DEMO_NOW - 25 * MIN), lastActivityAt: iso(DEMO_NOW - 25 * MIN), labels: lab("ui", "worker") },
    ],
    work: [
      { workId: "w-long", project: "vibesquad", lane: "ui", state: "active", kind: "short-kind", nextAction: "Over median task", dispatch: { attempts: [{ agentId: "rn-long", ts: iso(DEMO_NOW - 94 * MIN) }] } },
      { workId: "w-ok", project: "vibesquad", lane: "ui", state: "active", kind: "short-kind", nextAction: "Under median task", dispatch: { attempts: [{ agentId: "rn-ok", ts: iso(DEMO_NOW - 35 * MIN) }] } },
      { workId: "w-nomed", project: "vibesquad", lane: "ui", state: "active", kind: "rare-kind", nextAction: "No median task", dispatch: { attempts: [{ agentId: "rn-nomed", ts: iso(DEMO_NOW - 120 * MIN) }] } },
      { workId: "w-err", project: "vibesquad", lane: "ui", state: "blocked", kind: "rare-kind", nextAction: "Frozen task", dispatch: { attempts: [{ agentId: "rn-err", ts: iso(DEMO_NOW - 60 * MIN) }] }, updatedAt: iso(DEMO_NOW - 25 * MIN) },
    ],
    laneNext: {},
    promises: [],
    proposals: [],
    hits: [],
    inbox: [],
    history: { generatedAt: DEMO_NOW, units: historyUnits },
  };

  await openFixturePage(t, fixture, { width: 1440, height: 900 }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    assert.equal(await gantt.locator('[data-feature="work:w-long"] .fg-pill').innerText(), "Working 1h 34m");
    assert.equal(await gantt.locator('[data-feature="work:w-ok"] .fg-pill').count(), 0);
    assert.equal(await gantt.locator('[data-feature="work:w-nomed"] .fg-pill').count(), 0);
    assert.match(await gantt.locator('[data-feature="work:w-err"] .fg-pill[data-tone="frozen"]').innerText(), /Frozen 25 min/);
  });
});

test("B2 final-mock Gantt: real status-live.json + roster-live.json render cleanly without overflow or raw codes", { skip: skip || !fs.existsSync(REAL_STATUS_PATH) || !fs.existsSync(REAL_ROSTER_PATH), timeout: 90_000 }, async t => {
  const realStatus = JSON.parse(fs.readFileSync(REAL_STATUS_PATH, "utf8"));
  const realRoster = JSON.parse(fs.readFileSync(REAL_ROSTER_PATH, "utf8"));
  const nowMs = Date.parse(realRoster.capturedAt);
  const fixture = {
    teams: [realRoster.team],
    agents: realRoster.agents ?? [],
    work: realStatus.work ?? [],
    laneNext: realStatus.laneNext ?? {},
    promises: realStatus.promises ?? [],
    proposals: [],
    hits: [],
    inbox: [],
    history: realStatus.history ?? null,
  };
  const shot = SHOTS ? path.join(SHOTS, "gantt-real-1920.png") : "";
  await openFixturePage(t, fixture, { width: 1920, height: 1040, freezeNow: true, nowMs, shot }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.getByTestId("fg-finished-fold").click();
    const rowCount = await gantt.getByTestId("fg-row").count();
    assert.ok(rowCount >= 10, `expected real data rows, got ${rowCount}`);
    const movingCount = Number((await gantt.getByTestId("fg-kpi-moving").locator(".fg-kpi-num").innerText()).trim());
    assert.ok(movingCount >= 1, `expected live running workers to show moving rows, got ${movingCount}`);
    const missingText = await gantt.getByTestId("fg-missing").innerText();
    assert.doesNotMatch(missingText, /PROMISE_UNAUTHORIZED|PROMISE_STALE/, "What looks missing must not show raw codes");
    const overflow = await page.evaluate(() => {
      const scroll = document.querySelector(".fg-chart-scroll");
      const finishedStubs = [...document.querySelectorAll('.fg-bar-stub[data-cat="finished"]')].map(el => getComputedStyle(el).backgroundImage);
      return {
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        chartOverflowX: scroll ? scroll.scrollWidth > scroll.clientWidth + 1 : false,
        finishedStubs,
      };
    });
    assert.equal(overflow.docOverflow, false, "no horizontal page overflow on real data");
    assert.equal(overflow.chartOverflowX, false, "no horizontal chart overflow on real data");
    assert.ok(overflow.finishedStubs.length >= 2, "real data finished promises render stub bars");
    assert.ok(overflow.finishedStubs.every(bg => bg !== "none"), `finished stub bars must be visible, got ${JSON.stringify(overflow.finishedStubs)}`);
    const labelCheck = await checkLabelsAndOverlap(page);
    assert.deepEqual(labelCheck, [], `real data label overlap issues: ${JSON.stringify(labelCheck)}`);
  });
});

for (const useSharedPromiseRef of [false, true]) {
  test(`B2 final-mock Gantt: swarm fixture (${useSharedPromiseRef ? "shared vs.promise-ref" : "no vs.promise-ref"}) keeps one row per feature, counts, mascots, connectors, plain words`, { skip, timeout: 90_000 }, async t => {
    const swarm = makeSwarmFixture(useSharedPromiseRef);
    const shot = useSharedPromiseRef && SHOTS ? path.join(SHOTS, "gantt-swarm-1920.png") : "";
    await openFixturePage(t, swarm, { width: 1920, height: 1040, shot }, async ({ page }) => {
      const gantt = page.getByTestId("feature-gantt");
      assert.equal((await gantt.getByTestId("fg-kpi-moving").locator(".fg-kpi-num").innerText()).trim(), "6");
      assert.equal((await gantt.getByTestId("fg-kpi-frozen").locator(".fg-kpi-num").innerText()).trim(), "1");
      assert.equal((await gantt.getByTestId("fg-kpi-waiting").locator(".fg-kpi-num").innerText()).trim(), "0");
      assert.equal((await gantt.getByTestId("fg-kpi-planned").locator(".fg-kpi-num").innerText()).trim(), "3");
      assert.equal((await gantt.getByTestId("fg-kpi-finished").locator(".fg-kpi-num").innerText()).trim(), "1");

      const rows = gantt.getByTestId("fg-row");
      assert.equal(await rows.count(), 10, "6 moving + 3 planned + 1 frozen; finished is folded");
      assert.equal((await gantt.getByTestId("fg-finished-fold").innerText()).trim().replace(/^▸\s*/, ""), "Live · 1");
      const headerRow = gantt.locator('[data-feature="feat:header polish"]');
      assert.equal(await headerRow.count(), 1, "Header polish row exists once");
      assert.equal(await headerRow.locator(".fg-mascot").count(), 3, "builder + 2 reviewers on same row");
      assert.equal(await gantt.locator('[data-testid="fg-deps-svg"] path').count(), 3, "3 planned dependency connectors");

      // All moving rows visible without scrolling at 1920x1040
      const hiddenMoving = await page.evaluate(() => {
        const scroll = document.querySelector(".fg-chart-scroll");
        if (!scroll) return ["missing scroll"];
        const sRect = scroll.getBoundingClientRect();
        const clipped = [];
        for (const row of document.querySelectorAll('.fg-row[data-cat="moving"]')) {
          const r = row.getBoundingClientRect();
          if (r.top < sRect.top - 1 || r.bottom > sRect.bottom + 1) {
            clipped.push(row.getAttribute("data-feature"));
          }
        }
        return clipped;
      });
      assert.deepEqual(hiddenMoving, [], `moving rows must be visible without scrolling at 1920x1040: ${JSON.stringify(hiddenMoving)}`);

      // Plain words only under What looks missing (matches stopped/never-started row with 0 waiting on you)
      const missingText = await gantt.getByTestId("fg-missing").innerText();
      assert.match(missingText, /Release signing pass not started/i);
      assert.match(missingText, /Its plan was not approved yet/i);
      assert.doesNotMatch(missingText, /Waiting for your OK/i);
      assert.doesNotMatch(missingText, /PROMISE_UNAUTHORIZED/);

      const labelCheck = await checkLabelsAndOverlap(page);
      assert.deepEqual(labelCheck, [], `swarm label overlap issues: ${JSON.stringify(labelCheck)}`);
    });
  });
}

test("B2 final-mock Gantt: H6 in-progress promise with only an idle worker shows as idle, not dropped or waiting on you", { skip, timeout: 90_000 }, async t => {
  const fixture = {
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "ui", name: "UI" }] }],
    agents: [
      { cwd: "/workspace/project", id: "rn-overlord", provider: "gemini", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
      { cwd: "/workspace/project", id: "rn-idle-p", provider: "claude", title: "Ui1 · Idle promise", status: "idle", updatedAt: iso(DEMO_NOW - 10 * MIN), lastActivityAt: iso(DEMO_NOW - 10 * MIN), labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", "vs.promise-ref": "proposal:prop-idle" } },
    ],
    work: [],
    laneNext: {},
    promises: [
      { project: "vibesquad", lane: "ui", proposalId: "prop-idle", title: "Idle promise feature", state: "in-progress", workIds: [] },
    ],
    proposals: [],
    hits: [],
    inbox: [],
    history: null,
  };
  await openFixturePage(t, fixture, { width: 1440, height: 900 }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    const row = gantt.locator('[data-feature="promise:prop-idle"]');
    assert.equal(await row.count(), 1, "idle in-progress promise must stay visible on the chart");
    assert.equal(await row.getAttribute("data-idle"), "true");
    assert.match(await row.innerText(), /Idle promise feature/);
    assert.match(await row.innerText(), /Idle, no running worker confirmed/);
    assert.equal((await gantt.getByTestId("fg-kpi-moving").locator(".fg-kpi-num").innerText()).trim(), "0");
    assert.equal((await gantt.getByTestId("fg-kpi-waiting").locator(".fg-kpi-num").innerText()).trim(), "0", "idle promise must not count as waiting on you");
    assert.equal((await gantt.getByTestId("fg-kpi-planned").locator(".fg-kpi-num").innerText()).trim(), "0");
    await row.click();
    const sel = gantt.getByTestId("fg-selected");
    assert.equal(await sel.getByRole("button", { name: "Go to Decide" }).count(), 0, "idle promise must not offer Go to Decide");
    assert.match(await sel.innerText(), /Waits for\s+Nothing/);
  });
});

test("B2 final-mock Gantt: built work with no agents left reads Built, not live yet, with its worked time as the bar", { skip, timeout: 90_000 }, async t => {
  const fixture = {
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "hub", name: "Hub", hub: true }] }],
    agents: [{ cwd: "/workspace/project", id: "rn-overlord", provider: "gemini", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } }],
    work: [], laneNext: {}, promises: [], proposals: [], hits: [], inbox: [],
    history: { generatedAt: DEMO_NOW, units: [{
      unit: "page-a", feature: "Home page finished", kind: null, writerStartAt: DEMO_NOW - 90 * MIN, lastEventAt: DEMO_NOW - 30 * MIN,
      landedAt: null, landedSha: null, builtAt: DEMO_NOW - 31 * MIN,
    }] },
  };
  for (const size of [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
    await openFixturePage(t, fixture, size, async ({ page }) => {
      const gantt = page.getByTestId("feature-gantt");
      const row = gantt.locator('[data-feature="feat:home page finished"]');
      assert.equal(await row.count(), 1);
      assert.match(await row.innerText(), /Home page finished\s+Built, not live yet/);
      assert.equal(await row.locator('[data-stub="true"]').count(), 0, "a real start, not a stub");
      for (const kpi of ["moving", "waiting", "finished"]) {
        assert.equal((await gantt.getByTestId(`fg-kpi-${kpi}`).locator(".fg-kpi-num").innerText()).trim(), "0", kpi);
      }
      await row.click();
      assert.match(await gantt.getByTestId("fg-selected").innerText(), /Built, not live yet/);
      assert.deepEqual(await checkLabelsAndOverlap(page), []);
    });
  }
});

test("B2 final-mock Gantt: sparse real-world data shows stub bar, no guess yet, 0 dep lines, quiet empty sections", { skip, timeout: 90_000 }, async t => {
  const sparse = makeSparseFixture();
  const shot = SHOTS ? path.join(SHOTS, "gantt-sparse.png") : "";
  await openFixturePage(t, sparse, { width: 1920, height: 1040, shot }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    assert.equal(await gantt.locator('[data-stub="true"]').count(), 2, "unlinked running worker and unconfirmed active work row both draw open-left stub bars");
    assert.match(await gantt.locator('[data-feature="work:w-sparse-1"]').innerText(), /Idle, no running worker confirmed/);
    assert.match(await gantt.innerText(), /no guess yet/i);
    assert.equal(await gantt.locator('[data-testid="fg-deps-svg"] path').count(), 0, "0 dep lines when none recorded");
    assert.match(await gantt.getByTestId("fg-missing").innerText(), /Nothing obvious missing right now\./);
    assert.match(await gantt.getByTestId("fg-ideas").innerText(), /No ideas waiting right now\./);
  });
});

test("B2 final-mock Gantt: empty state shows quiet message and 0 dep lines", { skip, timeout: 90_000 }, async t => {
  const empty = makeEmptyFixture();
  const shot = SHOTS ? path.join(SHOTS, "gantt-empty.png") : "";
  await openFixturePage(t, empty, { width: 1920, height: 1040, shot }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    assert.match(await gantt.getByTestId("fg-empty").innerText(), /Nothing is active, blocked, planned or finished yet\./);
    assert.equal(await gantt.locator('[data-testid="fg-deps-svg"]').count(), 0);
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

test("hub120 browser: items 1-5 (late promise stamp, refused start, unlinked lead mascot, old idle bar, no sliced last row)", { skip, timeout: 90_000 }, async t => {
  const nowMs = Date.parse("2026-12-23T03:41:12.860Z"); // 2026-12-22 10:41 PM ET
  const realDec17 = Date.parse("2026-12-17T13:19:36.000Z"); // Dec 17 8:19 AM ET
  const idleDec19 = Date.parse("2026-12-19T06:00:48.178Z"); // Dec 19 1:00 AM ET
  const idleRecent = nowMs - 90 * MIN; // 9:11 PM ET (inside visible range)
  const extraPlanned = Array.from({ length: 18 }, (_, i) => ({
    id: `u-pad-${i}`,
    goal: `Planned filler row number ${i + 1}`,
    status: "todo",
  }));

  const fixture = {
    teams: [{
      id: "vibesquad",
      name: "VibeSquad",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "desk-redesign", name: "Desk Redesign" },
        { id: "feature-wave", name: "Feature Wave" },
      ],
    }],
    agents: [
      { cwd: "/workspace/project", id: "rn-overlord", provider: "gemini", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
      {
        cwd: "/workspace/project", id: "rn-rev", provider: "antigravity-cli", title: "Desk215 · UX review",
        status: "running", updatedAt: iso(nowMs - 5 * MIN), lastActivityAt: iso(nowMs - 5 * MIN),
        labels: { team: "vibesquad", lane: "desk-redesign", role: "worker", profile: "UX Review", feature: "Timeline shows features" },
      },
      {
        cwd: "/workspace/project", id: "rn-lead", provider: "claude", title: "★ Desk6",
        status: "running", updatedAt: iso(nowMs - MIN), lastActivityAt: iso(nowMs - MIN),
        labels: { team: "vibesquad", lane: "desk-redesign", role: "lead", profile: "Lead - Claude" },
      },
      {
        cwd: "/workspace/project", id: "rn-idle-old", provider: "codex", title: "Hub39 · W2 suite fix",
        status: "idle", createdAt: iso(idleDec19 - 9 * MIN), updatedAt: iso(idleDec19), lastActivityAt: iso(idleDec19),
        labels: { team: "vibesquad", lane: "hub", role: "worker", profile: "Implement", "vs.promise-ref": "proposal:prop-old-idle" },
      },
      {
        cwd: "/workspace/project", id: "rn-idle-recent", provider: "codex", title: "Hub40 · Recent idle",
        status: "idle", createdAt: iso(idleRecent - 30 * MIN), updatedAt: iso(idleRecent), lastActivityAt: iso(idleRecent),
        labels: { team: "vibesquad", lane: "hub", role: "worker", profile: "Implement", "vs.promise-ref": "proposal:prop-recent-idle" },
      },
    ],
    work: [
      {
        workId: "wrk_mxz1pldf_102de1",
        project: "vibesquad",
        lane: "feature-wave",
        kind: "deliver",
        state: "parked",
        nextAction: "Feature-based Timeline",
        parkedAt: "2026-12-22T18:36:57.078Z",
        updatedAt: "2026-12-22T18:36:57.078Z",
        retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED", ts: "2026-12-22T18:36:57.078Z" },
      },
    ],
    laneNext: { "vibesquad/hub": extraPlanned },
    promises: [
      {
        project: "vibesquad", lane: "hub", proposalId: "prop-r22", title: "R22: Try it big",
        revision: 2, state: "landed", landedAt: "2026-12-23T02:31:32.891Z",
        landedSha: "fe35ac30834cadd5a80821cfd7341275a36c59d3", workIds: [],
      },
      {
        project: "vibesquad", lane: "hub", proposalId: "prop-old-idle", title: "Try/Ship roadmap P1-P5 (One Chat)",
        revision: 2, state: "awaiting-start", workIds: [],
      },
      {
        project: "vibesquad", lane: "hub", proposalId: "prop-recent-idle", title: "Recent idle feature",
        revision: 1, state: "awaiting-start", workIds: [],
      },
    ],
    proposals: [],
    hits: [],
    inbox: [],
    history: {
      generatedAt: nowMs,
      units: [
        {
          unit: "hub-r22-try-big", feature: null, kind: null,
          writerStartAt: realDec17 - 13 * MIN, lastEventAt: realDec17, landedAt: realDec17,
          landedSha: "fe35ac30834cadd5a80821cfd7341275a36c59d3",
        },
      ],
    },
  };

  await openFixturePage(t, fixture, { width: 1920, height: 1080, freezeNow: true, nowMs }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");

    await gantt.getByTestId("fg-finished-fold").click();
    // Item 1: R22 shows Dec 17 ET, no bar, and finishedToday === 0
    assert.equal((await gantt.getByTestId("fg-kpi-finished").locator(".fg-kpi-num").innerText()).trim(), "0");
    const r22 = gantt.locator('[data-feature="promise:prop-r22"]');
    assert.match(await r22.innerText(), /Live since Dec 17, 8:19 AM ET/);
    assert.equal(await r22.locator(".fg-bar-solid, .fg-bar-stub").count(), 0, "Dec 17 finished row shows no bar in current window");

    // Item 2: refused start tells one story (not building, no frozen pill, no 'Waiting for your OK')
    assert.equal((await gantt.getByTestId("fg-kpi-waiting").locator(".fg-kpi-num").innerText()).trim(), "0");
    const refused = gantt.locator('[data-feature="work:wrk_mxz1pldf_102de1"]');
    const refusedText = await refused.innerText();
    assert.doesNotMatch(refusedText, /Building, frozen/i);
    assert.doesNotMatch(refusedText, /Frozen \d/i);
    assert.match(refusedText, /Not started/);
    assert.match(refusedText, /Its plan was not approved yet/i);
    const missingText = await gantt.getByTestId("fg-missing").innerText();
    assert.match(missingText, /Feature-based Timeline not started/i);
    assert.match(missingText, /Its plan was not approved yet/i);
    assert.doesNotMatch(missingText, /Waiting for your OK/i);

    // Item 3: unlinked lead mascot and Claude provider do not appear on Timeline shows features
    const revRow = gantt.locator('[data-feature="feat:timeline shows features"]');
    assert.equal(await revRow.locator(".fg-mascot").count(), 1, "only reviewer mascot appears");
    assert.match(await revRow.innerText(), /Checking, Gemini/);
    assert.doesNotMatch(await revRow.innerText(), /Claude/);

    // Item 4: old idle shows no bar + last active ET date; recent idle ends bar at lastSignAt with no dashed tail to Now
    const oldIdle = gantt.locator('[data-feature="promise:prop-old-idle"]');
    assert.match(await oldIdle.innerText(), /Idle, last active Dec 19, 1:00 AM ET/);
    assert.equal(await oldIdle.locator(".fg-bar-solid, .fg-bar-stub, .fg-bar-dashed, .fg-mascot").count(), 0);
    const recentIdle = gantt.locator('[data-feature="promise:prop-recent-idle"]');
    assert.equal(await recentIdle.locator(".fg-bar-dashed").count(), 0, "idle row must not draw dashed tail to Now");
    const recentBar = recentIdle.locator(".fg-bar-solid, .fg-bar-stub");
    assert.equal(await recentBar.count(), 1, "recent idle row draws bar ending at lastSignAt");
    const rightPct = await recentBar.evaluate(el => parseFloat(el.style.left) + parseFloat(el.style.width));
    assert.ok(Math.abs(rightPct - 26.8) < 0.5, `expected bar right edge near 26.8% (90m ago), got ${rightPct}`);

    // Item 5: at 1920x1080 no row is sliced across the bottom edge of the scroll viewport
    const slicedRows = await page.evaluate(() => {
      const scroll = document.querySelector(".fg-chart-scroll");
      const bottom = document.querySelector(".fg-bottom");
      if (!scroll || !bottom) return ["missing scroll or bottom"];
      const sRect = scroll.getBoundingClientRect();
      const bRect = bottom.getBoundingClientRect();
      const cutEdge = Math.min(sRect.bottom, bRect.top);
      const sliced = [];
      for (const row of document.querySelectorAll(".fg-row")) {
        const r = row.getBoundingClientRect();
        if (r.top < cutEdge - 1 && r.bottom > cutEdge + 1) {
          sliced.push({ feature: row.getAttribute("data-feature"), top: Math.round(r.top), bottom: Math.round(r.bottom), cutEdge: Math.round(cutEdge) });
        }
      }
      return sliced;
    });
    assert.deepEqual(slicedRows, [], `no row should be sliced by the bottom panel at rest: ${JSON.stringify(slicedRows)}`);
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

test("finished fold: closed by default, keyboard, remembered, filter, selection, and no line to a folded row", { skip, timeout: 90_000 }, async t => {
  const fixture = makeDemoFixture();
  // A planned row that waits for finished work: its line may only show when the finished row is on screen.
  fixture.laneNext["vibesquad/ui"].push({ id: "u-after-done", goal: "Follow the finished work", status: "todo", dependsOn: ["w-rail-group"] });
  const doneAt = DEMO_NOW - 3 * HR;
  fixture.work.push({ workId: "w-older", project: "vibesquad", lane: "ui", state: "done", kind: "ui-quick", nextAction: "Older finished work", publish: { state: "published", finishedAt: iso(doneAt) } });
  const shot = SHOTS ? path.join(SHOTS, "gantt-order-1440.png") : "";
  await openFixturePage(t, makeDemoFixture(), { width: 1440, height: 900, shot }, async ({ page }) => {
    assert.equal(await page.getByTestId("fg-finished-fold").getAttribute("aria-expanded"), "false");
  });
  await openFixturePage(t, fixture, { width: 1440, height: 900 }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    const fold = gantt.getByTestId("fg-finished-fold");
    const doneRow = gantt.locator('[data-feature="work:w-rail-group"]');
    const paths = gantt.locator('[data-testid="fg-deps-svg"] path');
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute("data-feature") ?? document.activeElement?.getAttribute("data-testid"));
    assert.equal(await fold.getAttribute("aria-expanded"), "false");
    assert.match(await fold.innerText(), /Live · 2/);
    assert.equal(await doneRow.count(), 0);
    assert.equal(await paths.count(), 4);
    await gantt.locator('[data-feature="next:ui:u-after-done"]').click();
    assert.equal(await paths.count(), 4, "selecting its dependent draws no line to a folded row");

    // Arrow keys reach the fold and stop there while it is closed; Enter opens it, newest first.
    await gantt.locator('[data-feature="work:w-team-actions"]').focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), "fg-finished-fold");
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), "fg-finished-fold");
    await page.keyboard.press("Enter");
    assert.equal(await fold.getAttribute("aria-expanded"), "true");
    assert.deepEqual(await gantt.locator('#fg-finished-rows [data-testid="fg-row"]').evaluateAll(els => els.map(e => e.dataset.feature)), ["work:w-rail-group", "work:w-older"]);
    assert.equal(await paths.count(), 5, "with both rows on screen the selected dependency is drawn");
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), "work:w-rail-group");
    await page.keyboard.press("ArrowUp");
    assert.equal(await focused(), "fg-finished-fold");

    // Closing it removes the rows and the line again.
    await fold.click();
    assert.equal(await doneRow.count(), 0);
    assert.equal(await paths.count(), 4);

    // The finished filter shows the rows for as long as it is on, without changing what is remembered.
    await gantt.getByTestId("fg-kpi-finished").click();
    assert.equal(await doneRow.count(), 1);
    assert.equal(await doneRow.getAttribute("data-dim"), null);
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.finished.v1")), "0");
    await gantt.getByTestId("fg-kpi-finished").click();
    assert.equal(await doneRow.count(), 0);

    // A finished selection keeps its row on screen when the filter goes off.
    await gantt.getByTestId("fg-kpi-finished").click();
    await doneRow.click();
    await gantt.getByTestId("fg-kpi-finished").click();
    assert.equal(await doneRow.getAttribute("aria-pressed"), "true");
    assert.match(await gantt.getByTestId("fg-selected").innerText(), /Project rail folder grouping/);

    // Remembered over a reload.
    await fold.click();
    await fold.click();
    await page.reload();
    await fold.waitFor();
    assert.equal(await fold.getAttribute("aria-expanded"), "true");
    assert.equal(await doneRow.count(), 1);
  });
});
