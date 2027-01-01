import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";
import { PROMISE_VIEW_KEY, PROMISE_VIEW_KEY_V2 } from "../src/timelinePromiseLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const DIST_DIR = path.join(REPO_ROOT, "dist");
const DIST_FONTS_DIR = path.join(DIST_DIR, "fonts");
const SHOTS_DIR = process.env.FLOOR_SHOTS_DIR || "";

async function maybeShot(page, name) {
  if (!SHOTS_DIR) return;
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, name) });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

async function serveDist() {
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    let filePath = path.join(DIST_DIR, pathname === "/" ? "index.html" : pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) filePath = path.join(DIST_DIR, "index.html");
    res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
    fs.createReadStream(filePath).on("error", () => { res.statusCode = 404; res.end("Not found"); }).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

const P = "harborworks";
const DEMO_TEAMS = [
  {
    id: P,
    name: "HarborWorks",
    color: "#4fd6cf",
    lanes: [
      { id: "hub", name: "Hub", hub: true },
      { id: "dock", name: "Dock" },
    ],
  },
];

function makeFixtures(mode) {
  const now = Date.now();
  const min = (m) => new Date(now - m * 60_000).toISOString();
  const msAgo = (m) => now - m * 60_000;
  const baseAgents = [
    {
      id: "hw-overlord",
      provider: "gemini",
      title: "Overlord",
      status: "idle",
      cwd: `/workspace/${P}`,
      labels: { team: P, lane: "hub", role: "lead" },
    },
  ];
  const basePromises = [
    {
      id: "prom-crane",
      title: "Pier Crane",
      detail: "Lift crates smoothly across the south dock with counterweight braking.",
      order: 1,
      updatedAt: min(10),
      groups: [{ id: "g1", title: "Rigging" }],
      parts: [
        { id: "pc-1", title: "Cable tension", groupId: "g1", image: null, pieces: [{ id: "p1", text: "Tension loop", done: true }], ready: true, working: [] },
        { id: "pc-2", title: "Boom swing", groupId: "g1", image: null, pieces: [{ id: "p2", text: "Swing stop", done: false }], ready: false, working: [{ agentId: "hw-b1", title: "Builder" }] },
      ],
    },
    {
      id: "prop-horn",
      title: "Fog Horn",
      detail: "Low-frequency harbor warning blast triggered automatically on thick mist.",
      order: 2,
      updatedAt: min(25),
      groups: [{ id: "g2", title: "Audio" }],
      parts: [
        { id: "fh-1", title: "Horn synth", groupId: "g2", image: null, pieces: [{ id: "p3", text: "Resonator", done: false }], ready: false, working: [] },
        { id: "fh-2", title: "Mist sensor", groupId: "g2", image: null, pieces: [{ id: "p4", text: "Humidity gate", done: false }], ready: false, working: [] },
      ],
    },
    {
      id: "prop-winch",
      title: "Anchor Winch",
      detail: "Dual-speed drum hoist with automatic pawl lock during swell spikes.",
      order: 3,
      updatedAt: min(30),
      groups: [{ id: "g3", title: "Deck" }],
      parts: [
        { id: "aw-1", title: "Drum torque", groupId: "g3", image: null, pieces: [{ id: "p5", text: "Gear curve", done: false }], ready: false, working: [] },
      ],
    },
    {
      id: "prop-drydock",
      title: "Dry Dock",
      detail: "Floodgate valve sequence and keel cradle alignment for hull repair.",
      order: 4,
      updatedAt: min(40),
      groups: [{ id: "g4", title: "Basin" }],
      parts: [
        { id: "dd-1", title: "Valve timer", groupId: "g4", image: null, pieces: [{ id: "p6", text: "Drain curve", done: false }], ready: false, working: [] },
      ],
    },
  ];

  const limits = {
    costsPending: true,
    providers: [
      {
        id: "claude",
        label: "Claude",
        status: "ok",
        spendTodayUsd: 0,
        spend7dUsd: 0,
        limits: [{ provider: "claude", window: "5h", usedPct: 36, resetsAt: new Date(now + 2 * 3600_000).toISOString() }],
      },
      {
        id: "gemini",
        label: "Gemini",
        status: "ok",
        spendTodayUsd: 0,
        spend7dUsd: 0,
        limits: [{ provider: "gemini", window: "daily", usedPct: 22, resetsAt: new Date(now + 5 * 3600_000).toISOString() }],
      },
    ],
  };

  if (mode === "empty") {
    return {
      agents: baseAgents,
      promisesPayload: { promises: [] },
      limits,
      runnerUp: true,
      schedulerFail: false,
      status: { ok: true, projects: { [P]: { waveNumber: 1 } }, work: [], promises: [], laneNext: {} },
    };
  }

  if (mode === "one-moving") {
    const liveTitles = [
      ["u-ramp", "Boat Ramp"],
      ["u-shed", "Bait Shed"],
      ["u-wall", "Seawall"],
      ["u-loft", "Net Loft"],
    ];
    return {
      agents: [
        ...baseAgents,
        {
          id: "hw-b1",
          provider: "claude",
          model: "claude-opus-4",
          title: "Builder",
          status: "running",
          cwd: `/home/u/.vibesquad/worktrees/${P}/u-crane-flex`,
          activeTurn: { turnId: "t1", startedAt: min(4) },
          lastActivityAt: min(0.1),
          updatedAt: min(0.1),
          openToolName: "Check boom swing",
          openToolSince: msAgo(1),
          lastMessage: "Passed counterweight test; tuning final brake damping and latch cue",
          labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Pier crane swing", unit: "u-crane-flex", feature: "Pier Crane" },
        },
      ],
      promisesPayload: { promises: basePromises },
      limits,
      runnerUp: true,
      schedulerFail: false,
      status: {
        ok: true,
        projects: { [P]: { waveNumber: 3 } },
        work: [
          {
            workId: "u-crane-flex",
            project: P,
            lane: "dock",
            state: "active",
            nextAction: "Pier crane swing",
            dispatch: { attempts: [{ agentId: "hw-b1", ts: min(4) }] },
          },
          ...liveTitles.map(([id, title], i) => ({
            workId: id,
            project: P,
            lane: "dock",
            state: "done",
            nextAction: title,
            publish: { state: "published", finishedAt: min(20 + i * 18) },
          })),
        ],
        promises: [
          { proposalId: "prop-horn", project: P, lane: "dock", title: "Fog Horn", state: "awaiting-start", workIds: [] },
        ],
        laneNext: {
          [`${P}/dock`]: [
            { id: "u-crane-frame", status: "done", goal: "Crane base frame", feature: "Pier Crane" },
            { id: "u-crane-joist", status: "done", goal: "Counterweight beam", feature: "Pier Crane" },
            { id: "u-crane-flex", status: "running", goal: "Pier crane swing", feature: "Pier Crane" },
            { id: "u-crane-save", status: "todo", goal: "Cable latch save state", feature: "Pier Crane" },
            ...liveTitles.map(([id, title]) => ({ id, status: "done", goal: title, feature: title })),
          ],
        },
        history: {
          generatedAt: now,
          units: liveTitles.map(([id, title], i) => ({
            unit: id,
            feature: title,
            kind: "feature",
            writerStartAt: msAgo(55 + i * 18),
            lastEventAt: msAgo(20 + i * 18),
            landedAt: msAgo(20 + i * 18),
            landedSha: `one000${i}`,
            inRunningVersion: true,
          })),
        },
      },
    };
  }

  if (mode === "busy") {
    const liveDefs = Array.from({ length: 17 }, (_, i) => [`u-live-${i + 1}`, `Harbor Module ${String(i + 1).padStart(2, "0")}`]);
    const movingDefs = [
      ["u-mv-1", "Pier crane swing", "Pier Crane", "claude", "claude-opus-4", "implement", "Check boom swing", 2],
      ["u-mv-2", "Tide gauge float", "Tide Gauge", "gemini", "gemini-pro", "implement", "Calibrate sensor", 1],
      ["u-mv-3", "Ferry bell review", "Ferry Bell", "gemini", "gemini-pro", "review", "Review chime cues", 1],
      ["u-mv-4", "Dock lamp timer", "Dock Lamp", "claude", "claude-sonnet-4", "implement", "Tune dusk fade", 1],
      ["u-mv-5", "Signal flag rig", "Signal Flag", "gemini", "gemini-pro", "implement", "Animate wind wave", 1],
      ["u-mv-6", "Mooring cleat test", "Mooring Cleat", "claude", "claude-opus-4", "review", "Verify load curve", 1],
    ];
    const blockedDefs = [
      ["u-bk-1", "Pick harbor toll rule with very long descriptive title for wrapping check", "Harbor Toll", "permission"],
      ["u-bk-2", "Approve night flare brightness cap before switching to live harbor build", "Night Flare", "permission"],
      ["u-bk-3", "Anchor winch solver exited with code 1", "Anchor Winch", "error"],
      ["u-bk-4", "Breakwater surge mesh export timed out", "Breakwater", "error"],
      ["u-bk-5", "Cargo chute latch check failed twice", "Cargo Chute", "error"],
    ];
    const queuedDefs = Array.from({ length: 9 }, (_, i) => [`u-q-${i + 1}`, `Queued task ${i + 1}: harbor fixture`, `Queued ${String(i + 1).padStart(2, "0")}`]);

    const busyAgents = [
      ...baseAgents,
      ...movingDefs.map(([id, job, feat, prov, model, prof, tool], i) => ({
        id: `ag-${id}`,
        provider: prov,
        model,
        title: prof === "review" ? "Reviewer" : "Builder",
        status: "running",
        cwd: `/home/u/.vibesquad/worktrees/${P}/${id}`,
        activeTurn: { turnId: `t-${i}`, startedAt: min(3 + i * 2) },
        lastActivityAt: min(0.2),
        updatedAt: min(0.2),
        openToolName: tool,
        openToolSince: msAgo(1),
        lastMessage: `Working on ${tool.toLowerCase()} for ${feat}`,
        labels: { team: P, lane: "dock", role: "worker", profile: prof, job, unit: id, feature: feat },
      })),
      ...blockedDefs.map(([id, text, feat, kind], i) =>
        kind === "permission"
          ? {
              id: `ag-${id}`,
              provider: "claude",
              title: "Worker",
              status: "idle",
              cwd: `/home/u/.vibesquad/worktrees/${P}/${id}`,
              pendingPermissions: [{ id: `perm-${i}`, toolName: "bash", title: text }],
              requiresAttention: true,
              attentionReason: "permission",
              lastActivityAt: min(8 + i * 4),
              updatedAt: min(8 + i * 4),
              lastMessage: text,
              labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: text, unit: id, feature: feat },
            }
          : {
              id: `ag-${id}`,
              provider: "gemini",
              title: "Worker",
              status: "error",
              cwd: `/home/u/.vibesquad/worktrees/${P}/${id}`,
              lastError: text,
              updatedAt: min(3 + i * 2),
              labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: text, unit: id, feature: feat },
            },
      ),
    ];

    return {
      agents: busyAgents,
      promisesPayload: { promises: basePromises },
      limits,
      runnerUp: true,
      schedulerFail: false,
      status: {
        ok: true,
        projects: { [P]: { waveNumber: 9 } },
        work: [
          ...movingDefs.map(([id, job, , , , prof, , attempts], i) => ({
            workId: id,
            project: P,
            lane: "dock",
            state: prof === "review" ? "review" : "active",
            nextAction: job,
            dispatch: {
              attempts: Array.from({ length: attempts }, (_, ai) => ({
                agentId: ai === attempts - 1 ? `ag-${id}` : `old-${id}`,
                ts: min(12 + i - ai * 6),
              })),
            },
          })),
          ...liveDefs.map(([id, title], i) => ({
            workId: id,
            project: P,
            lane: "dock",
            state: "done",
            nextAction: title,
            publish: { state: "published", finishedAt: min(10 + i * 9) },
          })),
        ],
        promises: [],
        laneNext: {
          [`${P}/dock`]: [
            ...liveDefs.map(([id, title]) => ({ id, status: "done", goal: title, feature: title })),
            ...movingDefs.map(([id, job, feat]) => ({ id, status: "running", goal: job, feature: feat })),
            ...blockedDefs.map(([id, text, feat]) => ({ id, status: "blocked", goal: text, feature: feat })),
            ...queuedDefs.map(([id, goal, feat]) => ({ id, status: "todo", goal, feature: feat })),
          ],
        },
        history: {
          generatedAt: now,
          units: liveDefs.map(([id, title], i) => ({
            unit: id,
            feature: title,
            kind: "feature",
            writerStartAt: msAgo(35 + i * 9),
            lastEventAt: msAgo(10 + i * 9),
            landedAt: msAgo(10 + i * 9),
            landedSha: `bsy0${String(i).padStart(2, "0")}`,
            inRunningVersion: true,
          })),
        },
      },
    };
  }

  if (mode === "quiet") {
    const liveTitles = [
      ["u-ramp", "Boat Ramp"],
      ["u-bell", "Ferry Bell"],
      ["u-lantern", "Dock Lanterns"],
      ["u-mast", "Signal Mast"],
      ["u-wall", "Seawall"],
      ["u-gauge", "Tide Gauge"],
      ["u-loft", "Net Loft"],
      ["u-shed", "Bait Shed"],
    ];
    return {
      agents: baseAgents,
      promisesPayload: { promises: basePromises },
      limits,
      runnerUp: true,
      schedulerFail: false,
      status: {
        ok: true,
        projects: { [P]: { waveNumber: 6 } },
        work: liveTitles.map(([id, title], i) => ({
          workId: id,
          project: P,
          lane: "dock",
          state: "done",
          nextAction: title,
          publish: { state: "published", finishedAt: min(15 + i * 12) },
        })),
        promises: [
          { proposalId: "prop-horn", project: P, lane: "dock", title: "Fog Horn", state: "awaiting-start", workIds: [] },
          { proposalId: "prop-winch", project: P, lane: "dock", title: "Anchor Winch", state: "awaiting-start", workIds: [] },
          { proposalId: "prop-drydock", project: P, lane: "dock", title: "Dry Dock", state: "awaiting-start", workIds: [] },
        ],
        laneNext: {
          [`${P}/dock`]: [
            ...liveTitles.map(([id, title]) => ({ id, status: "done", goal: title, feature: title })),
            { id: "u-beacon", status: "todo", goal: "Coastal beacon mirror alignment", feature: "Beacon" },
            { id: "u-buoy", status: "todo", goal: "Channel buoy solar battery pack", feature: "Buoy Pack" },
            { id: "u-paint", status: "todo", goal: "Weatherproof pier stripe markings", feature: "Pier Paint" },
            { id: "u-rope", status: "todo", goal: "Braided mooring line dispenser", feature: "Mooring Line" },
          ],
        },
        history: {
          generatedAt: now,
          units: liveTitles.map(([id, title], i) => ({
            unit: id,
            feature: title,
            kind: "feature",
            writerStartAt: msAgo(45 + i * 12),
            lastEventAt: msAgo(15 + i * 12),
            landedAt: msAgo(15 + i * 12),
            landedSha: `abc000${i}`,
            inRunningVersion: true,
          })),
        },
      },
    };
  }

  // Normal / Disconnected active day with 13 features, 3 moving (1 rework r2, 1 checking), 1 needs-you, 1 failed
  const activeAgents = [
    ...baseAgents,
    {
      id: "hw-b1",
      provider: "claude",
      model: "claude-opus-4",
      title: "Builder",
      status: "running",
      cwd: `/home/u/.vibesquad/worktrees/${P}/u-crane`,
      activeTurn: { turnId: "t1", startedAt: min(4) },
      lastActivityAt: min(0.2),
      updatedAt: min(0.2),
      openToolName: "Check boom swing",
      openToolSince: msAgo(1),
      lastMessage: "Passed counterweight test; tuning final brake damping",
      labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Pier crane swing", unit: "u-crane", feature: "Pier Crane" },
    },
    {
      id: "hw-b2",
      provider: "gemini",
      model: "gemini-pro",
      title: "Builder",
      status: "running",
      cwd: `/home/u/.vibesquad/worktrees/${P}/u-gauge`,
      activeTurn: { turnId: "t2", startedAt: min(6) },
      lastActivityAt: min(0.4),
      updatedAt: min(0.4),
      openToolName: "Calibrate tide float",
      openToolSince: msAgo(2),
      lastMessage: "Tuned low-water sensor curve against harbor chart",
      labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Tide gauge float", unit: "u-gauge", feature: "Tide Gauge" },
    },
    {
      id: "hw-r1",
      provider: "gemini",
      model: "gemini-pro",
      title: "Reviewer",
      status: "running",
      cwd: `/home/u/.vibesquad/worktrees/${P}/u-bell`,
      activeTurn: { turnId: "t3", startedAt: min(2) },
      lastActivityAt: min(0.1),
      updatedAt: min(0.1),
      openToolName: "Review chime cues",
      openToolSince: msAgo(1),
      lastMessage: "Walking boarding bell transitions and silence window",
      labels: { team: P, lane: "dock", role: "worker", profile: "review", job: "Ferry bell review", unit: "u-bell", feature: "Ferry Bell" },
    },
    {
      id: "hw-ask",
      provider: "claude",
      title: "Worker",
      status: "idle",
      cwd: `/home/u/.vibesquad/worktrees/${P}/u-toll`,
      pendingPermissions: [{ id: "perm-1", toolName: "bash", title: "Pick harbor toll rule: flat fee or tonnage band" }],
      requiresAttention: true,
      attentionReason: "permission",
      lastActivityAt: min(14),
      updatedAt: min(14),
      lastMessage: "Pick harbor toll rule: flat fee or tonnage band",
      labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Harbor toll rule", unit: "u-toll", feature: "Harbor Toll" },
    },
    {
      id: "hw-err",
      provider: "gemini",
      title: "Worker",
      status: "error",
      cwd: `/home/u/.vibesquad/worktrees/${P}/u-winch`,
      lastError: "Anchor winch solver exited with code 1",
      updatedAt: min(3),
      labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Anchor winch", unit: "u-winch", feature: "Anchor Winch" },
    },
  ];
  const liveTitles = [
    ["u-ramp", "Boat Ramp"],
    ["u-lantern", "Dock Lanterns"],
    ["u-wall", "Seawall"],
    ["u-loft", "Net Loft"],
    ["u-shed", "Bait Shed"],
  ];
  return {
    agents: activeAgents,
    promisesPayload: { promises: basePromises },
    limits,
    runnerUp: mode !== "disconnected",
    schedulerFail: mode === "disconnected",
    status: {
      ok: true,
      projects: { [P]: { waveNumber: 5 } },
      work: [
        {
          workId: "u-crane",
          project: P,
          lane: "dock",
          state: "active",
          nextAction: "Pier crane swing",
          dispatch: {
            attempts: [
              { agentId: "hw-old", outcome: "failed", ts: min(16) },
              { agentId: "hw-b1", ts: min(4) },
            ],
          },
        },
        {
          workId: "u-gauge",
          project: P,
          lane: "dock",
          state: "active",
          nextAction: "Tide gauge float",
          dispatch: { attempts: [{ agentId: "hw-b2", ts: min(6) }] },
        },
        {
          workId: "u-bell",
          project: P,
          lane: "dock",
          state: "review",
          nextAction: "Ferry bell review",
          dispatch: { attempts: [{ agentId: "hw-r1", ts: min(2) }] },
        },
        ...liveTitles.map(([id, title], i) => ({
          workId: id,
          project: P,
          lane: "dock",
          state: "done",
          nextAction: title,
          publish: { state: "published", finishedAt: min(20 + i * 15) },
        })),
      ],
      promises: [
        { proposalId: "prop-horn", project: P, lane: "dock", title: "Fog Horn", state: "awaiting-start", workIds: [] },
      ],
      laneNext: {
        [`${P}/dock`]: [
          ...liveTitles.map(([id, title]) => ({ id, status: "done", goal: title, feature: title })),
          { id: "u-crane", status: "running", goal: "Pier crane swing", feature: "Pier Crane" },
          { id: "u-gauge", status: "running", goal: "Tide gauge float", feature: "Tide Gauge" },
          { id: "u-bell", status: "running", goal: "Ferry bell review", feature: "Ferry Bell" },
          { id: "u-toll", status: "blocked", goal: "Harbor toll rule", feature: "Harbor Toll" },
          { id: "u-winch", status: "blocked", goal: "Anchor winch", feature: "Anchor Winch" },
          { id: "u-beacon", status: "todo", goal: "Coastal beacon mirror alignment", feature: "Beacon" },
          { id: "u-drydock", status: "todo", goal: "Dry dock keel cradle", feature: "Dry Dock" },
        ],
      },
      history: {
        generatedAt: now,
        units: liveTitles.map(([id, title], i) => ({
          unit: id,
          feature: title,
          kind: "feature",
          writerStartAt: msAgo(55 + i * 15),
          lastEventAt: msAgo(20 + i * 15),
          landedAt: msAgo(20 + i * 15),
          landedSha: `def000${i}`,
          inRunningVersion: true,
        })),
      },
    },
  };
}

function makeRoutes(fx, { schedulerFailOverride = null } = {}) {
  const failSched = schedulerFailOverride ?? fx.schedulerFail;
  return [
    ["**/fonts/*.woff2", (r) => {
      const fname = path.basename(new URL(r.request().url()).pathname);
      const fpath = path.join(DIST_FONTS_DIR, fname);
      if (fs.existsSync(fpath)) {
        return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
      }
      return r.continue();
    }],
    ["**/api/teams", (r) => r.fulfill({ json: { teams: DEMO_TEAMS, folders: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: [P] } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: fx.runnerUp } })],
    [/\/__vibesquad\/scheduler\/status(?:\?|$)/, (r) => {
      if (failSched) return r.fulfill({ status: 503, json: { error: "offline" } });
      return r.fulfill({ json: fx.status });
    }],
    [/\/__vibesquad\/providers\/usage-limits(?:\?|$)/, (r) => r.fulfill({ json: fx.limits })],
    [/\/__vibesquad\/bugs\/hits(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
    [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { projects: [{ id: P, keepBuilding: false }] } })],
    [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
    ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
    [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
    ["**/__vibesquad/proposals/find?*", (r) => r.fulfill({ json: { ok: true, items: [] } })],
    [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
    [/\/__vibesquad\/timeline-promises(?:\?|$)/, (r) => r.fulfill({ json: fx.promisesPayload })],
  ];
}

function makeInitScript(agents, extra = "", theme = "dark") {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
    ${extra}
    window.__floorEventSources = [];
    window.EventSource = class {
      constructor() {
        window.__floorEventSources.push(this);
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
        }, 0);
      }
      close() {}
    };
    window.__floorPushRoster = (nextAgents) => {
      for (const es of window.__floorEventSources) {
        es.onmessage && es.onmessage({ data: JSON.stringify({ kind: "roster", agents: nextAgents }) });
      }
    };
  `;
}

/** Check no page scroll, no clipped cards, and no empty region > ~160px inside .floor-body. */
async function openClassic(page, timeout = 20_000) {
  await page.getByTestId("floor-page-classic").click({ timeout });
}

async function checkFloorLayout(page, label) {
  const report = await page.evaluate(() => {
    const sh = document.documentElement.scrollHeight;
    const ih = window.innerHeight;
    const sw = document.documentElement.scrollWidth;
    const iw = window.innerWidth;

    const clipped = [];
    const containers = [
      [".floor-map-grid", ".floor-tile"],
      [".floor-unblock-box", ".floor-unblock-row"],
      [".floor-stations-box", ".floor-station"],
      [".floor-approved-grid", ".floor-approved-card"],
      [".floor-next-box", ".floor-next-item"],
      [".floor-done-box", ".floor-fin-item"],
    ];
    const scrollableBoxes = new Set([".floor-stations-box", ".floor-next-box", ".floor-done-box"]);
    for (const [cSel, iSel] of containers) {
      const c = document.querySelector(cSel);
      if (!c) continue;
      const cs = getComputedStyle(c);
      const isScrollable = scrollableBoxes.has(cSel) && (cs.overflowY === "auto" || cs.overflowY === "scroll");
      if (isScrollable) continue;
      const cr = c.getBoundingClientRect();
      for (const el of c.querySelectorAll(iSel)) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.bottom > cr.bottom + 3 || r.top < cr.top - 3) {
          clipped.push({
            container: cSel,
            item: el.getAttribute("data-testid") || el.textContent?.slice(0, 24),
            itemBottom: Math.round(r.bottom),
            containerBottom: Math.round(cr.bottom),
          });
        }
      }
    }

    // Check internal dead space inside main boxes & between work area and finish strip.
    const voids = [];
    const boxSelectors = [".floor-stations-box", ".floor-next-box", ".floor-done-box", ".floor-approved-grid"];
    for (const sel of boxSelectors) {
      const box = document.querySelector(sel);
      if (!box) continue;
      const br = box.getBoundingClientRect();
      let maxBottom = br.top;
      for (const child of box.children) {
        const cr = child.getBoundingClientRect();
        if (cr.height > 0 && cr.bottom > maxBottom) maxBottom = cr.bottom;
      }
      const gap = Math.round(br.bottom - maxBottom);
      if (gap > 160) voids.push({ area: sel, gap });
    }
    const strip = document.querySelector(".floor-finish-strip");
    const work = document.querySelector(".floor-work");
    if (strip && work) {
      const gap = Math.round(strip.getBoundingClientRect().top - work.getBoundingClientRect().bottom);
      if (gap > 160) voids.push({ area: "work-to-strip", gap });
    }

    const floorText = document.querySelector(".floor-win")?.textContent ?? "";
    const hasLanePrefix = /\bLane:/i.test(floorText);
    const hasRawPerm = /permission request\(s\)/i.test(floorText);

    // Check every visible .floor-btn label is not clipped and stays inside its enclosing card/row/bar.
    const clippedBtns = [];
    let footerBtnCount = 0;
    const btnContainers = [".floor-station", ".floor-unblock-row", ".floor-ticker-wrap", ".floor-disconn-banner", ".floor-drawer-head"];
    for (const btn of document.querySelectorAll(".floor-win .floor-btn")) {
      const br = btn.getBoundingClientRect();
      if (br.width === 0 || br.height === 0) continue;
      if (btn.closest(".floor-st-foot") || btn.classList.contains("floor-st-chat-btn")) footerBtnCount++;
      if (btn.scrollHeight > btn.clientHeight + 1 || btn.scrollWidth > btn.clientWidth + 1) {
        clippedBtns.push({
          reason: "label-clipped",
          text: (btn.textContent ?? "").trim(),
          scrollH: btn.scrollHeight,
          clientH: btn.clientHeight,
          scrollW: btn.scrollWidth,
          clientW: btn.clientWidth,
        });
      }
      for (const cSel of btnContainers) {
        const host = btn.closest(cSel);
        if (!host) continue;
        const hr = host.getBoundingClientRect();
        if (br.top < hr.top - 1 || br.bottom > hr.bottom + 1 || br.left < hr.left - 1 || br.right > hr.right + 1) {
          clippedBtns.push({
            reason: "outside-host",
            host: cSel,
            text: (btn.textContent ?? "").trim(),
            btnRect: { t: Math.round(br.top), b: Math.round(br.bottom), l: Math.round(br.left), r: Math.round(br.right) },
            hostRect: { t: Math.round(hr.top), b: Math.round(hr.bottom), l: Math.round(hr.left), r: Math.round(hr.right) },
          });
        }
        break;
      }
    }

    return { sh, ih, sw, iw, clipped, clippedBtns, footerBtnCount, voids, hasLanePrefix, hasRawPerm };
  });

  assert.ok(report.sh <= report.ih + 2, `${label} vertical scroll: ${JSON.stringify(report)}`);
  assert.ok(report.sw <= report.iw + 2, `${label} horizontal scroll: ${JSON.stringify(report)}`);
  assert.deepEqual(report.clipped, [], `${label} clipped cards: ${JSON.stringify(report.clipped)}`);
  assert.deepEqual(report.clippedBtns, [], `${label} clipped/overflowing buttons: ${JSON.stringify(report.clippedBtns)}`);
  assert.deepEqual(report.voids, [], `${label} empty region > 160px: ${JSON.stringify(report.voids)}`);
  assert.equal(report.hasLanePrefix, false, `${label} must not show "Lane:" text`);
  assert.equal(report.hasRawPerm, false, `${label} must not show raw "permission request(s)" text`);
  return report;
}

async function readSwitchMetrics(page) {
  return page.evaluate(() => {
    const sw = document.querySelector('[data-testid="pv-switch"]');
    if (!sw) return null;
    const pressed = sw.querySelector('.pv-switch-btn[aria-pressed="true"]');
    const inactive = sw.querySelector('.pv-switch-btn[aria-pressed="false"]');
    const swCs = getComputedStyle(sw);
    const prCs = pressed ? getComputedStyle(pressed) : null;
    const inCs = inactive ? getComputedStyle(inactive) : null;
    return {
      gap: swCs.gap,
      padding: swCs.padding,
      pressedBorderTop: prCs?.borderTopWidth ?? null,
      pressedFontWeight: prCs?.fontWeight ?? null,
      inactiveBorderTop: inCs?.borderTopWidth ?? null,
    };
  });
}

function routeListOnly(routes) {
  return routes.filter(Array.isArray);
}

test("Floor view: switch, persist, layout checks (normal/quiet/one-moving/busy @ 1080p & 4K), highlight flash, inspector, disconnected, light", { skip }, async (t) => {
  if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;

    // 1. Default unchanged, switch to Floor, clear active switch, inspector ~320px, highlight flash clears & re-fires, reload & switch back
    let normal1080Metrics = null;
    {
      const fx = makeFixtures("normal");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
        initScript: makeInitScript(
          fx.agents,
          `if (!sessionStorage.getItem("__floor_init")) { sessionStorage.setItem("__floor_init", "1"); localStorage.removeItem(${JSON.stringify(PROMISE_VIEW_KEY)}); }`,
        ),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });

      page.on("pageerror", (err) => console.error("[floor-browser pageerror]", err.stack || err.message));
      page.on("console", (msg) => { if (msg.type() === "error") console.error("[floor-browser console.error]", msg.text()); });

      // Default opens on Floor even when legacy v1 key was "map"
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      await openClassic(page);
      assert.equal(await page.getByTestId("pv-switch-floor").getAttribute("aria-pressed"), "true");

      // Open "Other views" menu and verify all 6 views are reachable (Map, Donut, Timeline, Features, Board, Waves)
      await page.getByTestId("pv-other-views-btn").click();
      await page.getByTestId("pv-other-views-menu").waitFor({ state: "visible", timeout: 5_000 });
      for (const id of ["map", "donut", "timeline", "features", "board", "waves"]) {
        assert.equal(await page.getByTestId(`pv-switch-${id}`).isVisible(), true, `Other views menu lists ${id}`);
      }

      // Switch to Map via menu — verify toolbar sizing metrics match base outside Floor
      await page.getByTestId("pv-switch-map").click();
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY_V2), "map");
      const mapSwitchMetrics = await readSwitchMetrics(page);
      assert.deepEqual(mapSwitchMetrics, {
        gap: "1px",
        padding: "2px",
        pressedBorderTop: "0px",
        pressedFontWeight: "400",
        inactiveBorderTop: "0px",
      }, `Map switch metrics unchanged outside Floor: ${JSON.stringify(mapSwitchMetrics)}`);

      // Switch to Donut via menu — verify toolbar sizing metrics match Map
      await page.getByTestId("pv-other-views-btn").click();
      await page.getByTestId("pv-switch-donut").click();
      await page.getByTestId("pv-donut-view").waitFor({ state: "visible", timeout: 10_000 });
      const donutSwitchMetrics = await readSwitchMetrics(page);
      assert.deepEqual(donutSwitchMetrics, mapSwitchMetrics, `Donut switch metrics unchanged outside Floor: ${JSON.stringify(donutSwitchMetrics)}`);

      // Switch to Timeline via menu — verify toolbar sizing metrics match Map
      await page.getByTestId("pv-other-views-btn").click();
      await page.getByTestId("pv-switch-timeline").click();
      await page.waitForTimeout(150);
      const timelineSwitchMetrics = await readSwitchMetrics(page);
      assert.deepEqual(timelineSwitchMetrics, mapSwitchMetrics, `Timeline switch metrics unchanged outside Floor: ${JSON.stringify(timelineSwitchMetrics)}`);

      // Verify Other views menu keyboard use: ArrowDown opens, focus lands on checked item, arrows/Home/End move, Escape returns focus
      const otherBtn = page.getByTestId("pv-other-views-btn");
      await otherBtn.focus();
      await page.keyboard.press("ArrowDown");
      await page.getByTestId("pv-other-views-menu").waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-switch-timeline", "Opening menu focuses checked item");
      await page.keyboard.press("Home");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-switch-map", "Home moves focus to first item");
      await page.keyboard.press("End");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-switch-waves", "End moves focus to last item");
      await page.keyboard.press("ArrowUp");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-switch-board", "ArrowUp moves focus backward");
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-switch-waves", "ArrowDown moves focus forward");
      await page.keyboard.press("Escape");
      assert.equal(await page.getByTestId("pv-other-views-menu").count(), 0, "Escape closes menu");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "pv-other-views-btn", "Escape returns focus to trigger");

      // Round 13 L1: Tab from Other views to Feed closes menu without pulling focus back
      await page.getByTestId("pv-switch-floor").click();
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 10_000 });
      await openClassic(page);
      await otherBtn.focus();
      await page.keyboard.press("ArrowDown");
      await page.getByTestId("pv-other-views-menu").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("floor-feed-toggle").focus();
      assert.equal(await page.getByTestId("pv-other-views-menu").count(), 0, "focusing Feed closes Other views menu");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "floor-feed-toggle", "focus stays on Feed");
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), "floor-feed-toggle", "Escape on Feed does not pull focus back to Other views");

      // Switch back to Floor — Floor-scoped switch style applies
      await page.getByTestId("pv-switch-floor").click();
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 10_000 });
      await openClassic(page);
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY_V2), "floor");
      assert.equal(await page.getByTestId("pv-switch-floor").getAttribute("aria-pressed"), "true");
      const floorSwitchMetrics = await readSwitchMetrics(page);
      assert.deepEqual(floorSwitchMetrics, {
        gap: "2px",
        padding: "2px",
        pressedBorderTop: "1px",
        pressedFontWeight: "700",
        inactiveBorderTop: "1px",
      }, `Floor-scoped switch metrics preserved: ${JSON.stringify(floorSwitchMetrics)}`);

      // Active view switch button is visually distinct from inactive trigger
      const switchStyle = await page.evaluate(() => {
        const active = document.querySelector('[data-testid="pv-switch-floor"]');
        const inactive = document.querySelector('[data-testid="pv-other-views-btn"]');
        const a = getComputedStyle(active);
        const b = getComputedStyle(inactive);
        return {
          activeBg: a.backgroundColor,
          inactiveBg: b.backgroundColor,
          activeShadow: a.boxShadow,
          inactiveShadow: b.boxShadow,
        };
      });
      assert.notEqual(switchStyle.activeBg, switchStyle.inactiveBg, "Active view switch bg differs from inactive");
      assert.notEqual(switchStyle.activeShadow, switchStyle.inactiveShadow, "Active view switch indicator differs");

      await page.waitForTimeout(500);

      // No Try button inside Floor
      assert.equal(await page.getByTestId("floor-view").locator("button", { hasText: /^try$/i }).count(), 0);

      // Layout check & screenshot 1920x1080 normal
      const normal1080Report = await checkFloorLayout(page, "1920x1080 normal");
      assert.ok(normal1080Report.footerBtnCount >= 1, "1920x1080 normal has footer Chat button(s)");
      const ticker1080Text = await page.locator(".floor-ticker-text").textContent();
      assert.match(ticker1080Text ?? "", /\b1 permission request$/, "Singular permission request wording");
      normal1080Metrics = await page.evaluate(() => ({
        stName: parseFloat(getComputedStyle(document.querySelector(".floor-st-name")).fontSize),
        nextName: parseFloat(getComputedStyle(document.querySelector(".floor-next-name")).fontSize),
        finName: parseFloat(getComputedStyle(document.querySelector(".floor-fin-name")).fontSize),
        chunksH: document.querySelector(".floor-chunks").getBoundingClientRect().height,
      }));
      await maybeShot(page, "1920x1080_normal.png");

      // Highlight flash test (Item 5): clean on first load, flashes on change, clears past 1s tick, flashes again on 2nd change
      assert.equal(await page.locator('[data-changed="true"]').count(), 0, "No highlight on first load");
      const change1Agents = fx.agents.map((a) =>
        a.id === "hw-b2"
          ? { ...a, status: "error", lastError: "Sensor drift check failed", activeTurn: undefined }
          : a,
      );
      await page.evaluate((next) => window.__floorPushRoster(next), change1Agents);
      await page.locator('[data-changed="true"]').first().waitFor({ state: "visible", timeout: 5_000 });
      // Wait past 1s clock tick + 900ms clear timer
      await page.waitForTimeout(1_400);
      assert.equal(await page.locator('[data-changed="true"]').count(), 0, "Highlight clears after ~900ms despite 1s tick");

      // Second change flashes again and clears
      const change2Agents = change1Agents.map((a) =>
        a.id === "hw-b2"
          ? { ...a, status: "running", lastError: undefined, activeTurn: { turnId: "t2b", startedAt: new Date().toISOString() } }
          : a,
      );
      await page.evaluate((next) => window.__floorPushRoster(next), change2Agents);
      await page.locator('[data-changed="true"]').first().waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(1_400);
      assert.equal(await page.locator('[data-changed="true"]').count(), 0, "Second highlight clears after ~900ms");

      // Clicking a map tile opens Inspector (~320px wide) WITHOUT moving the map, and moves focus in!
      const mapBefore = await page.getByTestId("floor-map").boundingBox();
      const firstTile = page.locator('[data-testid^="floor-tile-"]').first();
      const firstTileId = await firstTile.getAttribute("data-testid");
      await firstTile.click();
      await page.getByTestId("floor-inspector").waitFor({ state: "visible" });
      assert.equal(await page.getByTestId("floor-inspector").getAttribute("aria-modal"), null, "Inspector drawer is non-modal");
      assert.equal(
        await page.evaluate(() => {
          const d = document.querySelector('[data-testid="floor-inspector"]');
          return Boolean(d && d.contains(document.activeElement));
        }),
        true,
        "Inspector takes focus on open",
      );
      await page.keyboard.press("Tab");
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "floor-inspector-close",
        "Tab inside inspector moves to Close button",
      );
      // Live refresh must NOT steal focus from inside the open inspector
      const refreshAgents = fx.agents.map((a) =>
        a.id === "hw-b1" ? { ...a, lastMessage: "Live refresh check while inspector focused" } : a,
      );
      await page.evaluate((next) => window.__floorPushRoster(next), refreshAgents);
      await page.waitForTimeout(150);
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "floor-inspector-close",
        "Live refresh must not steal focus inside inspector",
      );
      const inspBox = await page.getByTestId("floor-inspector").boundingBox();
      assert.ok(inspBox.width <= 330, `Inspector should be ~320px wide, got ${inspBox.width}`);
      const mapAfter = await page.getByTestId("floor-map").boundingBox();
      assert.equal(Math.round(mapBefore.y), Math.round(mapAfter.y), "Map Y unchanged when inspector opens");
      assert.equal(Math.round(mapBefore.width), Math.round(mapAfter.width), "Map width unchanged when inspector opens");
      assert.equal(Math.round(mapBefore.height), Math.round(mapAfter.height), "Map height unchanged when inspector opens");
      await maybeShot(page, "1920x1080_inspector.png");

      // Escape in an open modal <dialog> (ApprovalDialog) must NOT also close the inspector
      await page.evaluate(() => {
        const d = document.createElement("dialog");
        d.className = "shell-v2-approval";
        d.setAttribute("data-testid", "test-approval-dialog");
        const b = document.createElement("button");
        b.textContent = "Close approval";
        b.onclick = () => d.close();
        d.appendChild(b);
        d.addEventListener("close", () => d.remove());
        document.body.appendChild(d);
        d.showModal();
        b.focus();
      });
      await page.getByTestId("test-approval-dialog").waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await page.getByTestId("test-approval-dialog").waitFor({ state: "detached", timeout: 2_000 }).catch(() => {});
      const diagDebug = await page.evaluate(() => {
        const d = document.querySelector('[data-testid="test-approval-dialog"]');
        return { count: d ? 1 : 0, open: d?.open ?? false };
      });
      assert.equal(diagDebug.count, 0, `Modal dialog closes on first Escape: ${JSON.stringify(diagDebug)}`);
      assert.equal(await page.getByTestId("floor-inspector").count(), 1, "Inspector stays open when Escape closes ApprovalDialog");

      // Escape while typing in the chat box must NOT close the inspector or lose typed text
      const chatBoxState = await page.evaluate(() => {
        let ta = document.querySelector('#shell-v2-overlord-chat .composer textarea, .shell-v2-center footer.composer textarea');
        let injected = false;
        if (!ta) {
          ta = document.createElement("textarea");
          ta.setAttribute("data-testid", "test-chat-input");
          document.body.appendChild(ta);
          injected = true;
        }
        ta.focus();
        return { injected, selector: injected ? '[data-testid="test-chat-input"]' : "" };
      });
      const chatInput = chatBoxState.injected
        ? page.getByTestId("test-chat-input")
        : page.locator('#shell-v2-overlord-chat .composer textarea, .shell-v2-center footer.composer textarea').first();
      await chatInput.fill("keep this draft text");
      await chatInput.press("Escape");
      assert.equal(await page.getByTestId("floor-inspector").count(), 1, "Inspector stays open on Escape in chat box");
      assert.equal(await chatInput.inputValue(), "keep this draft text", "Typed text preserved on Escape in chat box");
      if (chatBoxState.injected) {
        await page.evaluate(() => document.querySelector('[data-testid="test-chat-input"]')?.remove());
      } else {
        await chatInput.fill("");
      }

      // Focus back in inspector, Escape closes inspector and returns focus to opener tile
      await page.getByTestId("floor-inspector-close").focus();
      await page.keyboard.press("Escape");
      assert.equal(await page.getByTestId("floor-inspector").count(), 0);
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        firstTileId,
        "Inspector returns focus to opener tile on close",
      );

      // Opener removed while inspector is open: Escape falls back safely to floor-view (not body)
      await firstTile.click();
      await page.getByTestId("floor-inspector").waitFor({ state: "visible" });
      await page.evaluate((id) => {
        const el = document.querySelector(`[data-testid="${id}"]`);
        if (el) el.remove();
      }, firstTileId);
      await page.keyboard.press("Escape");
      assert.equal(await page.getByTestId("floor-inspector").count(), 0);
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "floor-view",
        "Inspector falls back to floor-view when opener is gone",
      );

      // Feed opens with focus inside (non-modal) and returns focus to Feed toggle on Escape
      await page.getByTestId("floor-feed-toggle").click();
      await page.getByTestId("floor-feed-drawer").waitFor({ state: "visible" });
      assert.equal(await page.getByTestId("floor-feed-drawer").getAttribute("aria-modal"), null, "Feed drawer is non-modal");
      assert.equal(
        await page.evaluate(() => {
          const d = document.querySelector('[data-testid="floor-feed-drawer"]');
          return Boolean(d && d.contains(document.activeElement));
        }),
        true,
        "Feed drawer takes focus on open",
      );
      await page.keyboard.press("Escape");
      assert.equal(await page.getByTestId("floor-feed-drawer").count(), 0);
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "floor-feed-toggle",
        "Feed drawer returns focus to Feed button on close",
      );

      // Reload remembers Floor
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      await openClassic(page);
      assert.equal(await page.getByTestId("pv-switch-floor").getAttribute("aria-pressed"), "true");

      // Switch back to Map via Other views menu
      await page.getByTestId("pv-other-views-btn").click();
      await page.getByTestId("pv-switch-map").click();
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY_V2), "map");

      await context.close();
    }

    // 2. Matrix: normal at 1440/1920/2560/3200; quiet/one-moving/busy at 1920x1080 and 3200x1800
    const matrix = [
      ["normal", "normal", [{ width: 1440, height: 900 }, { width: 2560, height: 1440 }, { width: 3200, height: 1800 }]],
      ["quiet", "quiet", [{ width: 1920, height: 1080 }, { width: 3200, height: 1800 }]],
      ["one-moving", "one_moving", [{ width: 1920, height: 1080 }, { width: 3200, height: 1800 }]],
      ["busy", "busy", [{ width: 1920, height: 1080 }, { width: 3200, height: 1800 }]],
    ];
    for (const [mode, fileSlug, viewports] of matrix) {
      for (const vp of viewports) {
        const fx = makeFixtures(mode);
        const { page, context } = await openPage({
          contextOptions: { viewport: vp, colorScheme: "dark" },
          initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor");`),
          routeHandlers: routeListOnly(makeRoutes(fx)),
          url,
        });
        await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
        await openClassic(page);
        if (mode === "quiet") {
          await page.getByTestId("floor-approved").waitFor({ state: "visible", timeout: 10_000 });
          assert.equal(await page.getByTestId("floor-unblock").count(), 0, "Unblock takes zero space when empty");
        }
        await page.waitForTimeout(550);
        const layoutReport = await checkFloorLayout(page, `${vp.width}x${vp.height} ${mode}`);
        if (mode === "normal") {
          assert.ok(layoutReport.footerBtnCount >= 1, `${vp.width}x${vp.height} normal has footer Chat button(s)`);
        }

        if (mode === "normal" && vp.width === 3200) {
          const metrics4k = await page.evaluate(() => ({
            stName: parseFloat(getComputedStyle(document.querySelector(".floor-st-name")).fontSize),
            nextName: parseFloat(getComputedStyle(document.querySelector(".floor-next-name")).fontSize),
            finName: parseFloat(getComputedStyle(document.querySelector(".floor-fin-name")).fontSize),
            chunksH: document.querySelector(".floor-chunks").getBoundingClientRect().height,
          }));
          assert.ok(metrics4k.stName > normal1080Metrics.stName + 6, `4K moving title scales up (${metrics4k.stName} vs ${normal1080Metrics.stName})`);
          assert.ok(metrics4k.nextName > normal1080Metrics.nextName + 6, `4K next title scales up (${metrics4k.nextName} vs ${normal1080Metrics.nextName})`);
          assert.ok(metrics4k.finName > normal1080Metrics.finName + 6, `4K finished title scales up (${metrics4k.finName} vs ${normal1080Metrics.finName})`);
          assert.ok(metrics4k.chunksH > normal1080Metrics.chunksH + 8, `4K progress bar scales up (${metrics4k.chunksH} vs ${normal1080Metrics.chunksH})`);
        }

        if (mode === "quiet" && vp.width === 3200) {
          const apBox = await page.getByTestId("floor-approved").boundingBox();
          const nxBox = await page.getByTestId("floor-next").boundingBox();
          assert.ok(apBox && nxBox && apBox.height > nxBox.height, `Quiet 4K Approved (${apBox?.height}) must be taller than Next up (${nxBox?.height})`);
        }

        if (mode === "busy") {
          const ubRows = await page.locator('[data-testid^="floor-ub-"]').count();
          const hasMore = await page.getByTestId("floor-unblock-more").count();
          assert.ok(ubRows === 5 || hasMore === 1, `Busy day must show all 5 unblock items or +N more (rows=${ubRows}, more=${hasMore})`);
          if (vp.width === 1920) {
            const compactStations = await page.locator('.floor-station[data-compact="true"]').count();
            assert.equal(compactStations, 0, `1920x1080 busy day must keep full moving cards and scroll instead of collapsing (got ${compactStations})`);
            const busyDoneCheck = await page.evaluate(() => {
              const box = document.querySelector(".floor-done-box");
              const items = Array.from(box?.querySelectorAll(".floor-fin-item") ?? []);
              const inSecondLine = items.every((el) => !!el.querySelector(".floor-fin-sub-row .floor-fin-time"));
              const truncated = items
                .map((el) => el.querySelector(".floor-fin-name"))
                .filter((n) => n && n.scrollWidth > n.clientWidth + 2)
                .map((n) => n.textContent);
              return { count: items.length, isCols3: !!box?.classList.contains("cols-3"), inSecondLine, truncated };
            });
            assert.ok(busyDoneCheck.isCols3 && busyDoneCheck.count > 0, `1920x1080 busy uses 3 cols (${JSON.stringify(busyDoneCheck)})`);
            assert.equal(busyDoneCheck.inSecondLine, true, "3-col busy finished cards put time on second line beside Live");
            assert.deepEqual(busyDoneCheck.truncated, [], `3-col busy finished names must fit without truncation: ${JSON.stringify(busyDoneCheck.truncated)}`);
          }
        }

        if (mode === "busy" && vp.width === 1920) {
          const moreBtn = page.locator('[data-testid="floor-moving-more"], [data-testid="floor-done-more"], [data-testid="floor-next-more"]').first();
          if ((await moreBtn.count()) > 0) {
            const moreId = await moreBtn.getAttribute("data-testid");
            await moreBtn.click();
            await page.getByTestId("floor-list-drawer").waitFor({ state: "visible" });
            assert.equal(await page.getByTestId("floor-list-drawer").getAttribute("aria-modal"), null, "List drawer is non-modal");
            assert.equal(
              await page.evaluate(() => {
                const d = document.querySelector('[data-testid="floor-list-drawer"]');
                return Boolean(d && d.contains(document.activeElement));
              }),
              true,
              "List drawer takes focus on open",
            );
            await page.keyboard.press("Escape");
            assert.equal(await page.getByTestId("floor-list-drawer").count(), 0);
            assert.equal(
              await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
              moreId,
              "List drawer returns focus to opener button on close",
            );
          } else {
            // When content-sized panels fit every busy item without overflow, verify all 6 moving, 9 queued, and 17 finished render cleanly.
            assert.equal(await page.locator('[data-testid^="floor-station-"]').count(), 6, "all 6 moving items shown when no +N more");
            assert.equal(await page.locator('[data-testid^="floor-next-"]').count(), 9, "all 9 queued items shown when no +N more");
            assert.equal(await page.locator('[data-testid^="floor-fin-"]').count(), 17, "all 17 finished items shown when no +N more");
          }
        }

        if (vp.width === 1920 || vp.width === 3200) {
          await maybeShot(page, `${vp.width}x${vp.height}_${fileSlug}.png`);
        }
        await context.close();
      }
    }

    // 3. Disconnected state (no duplicate 'disconnected' in ticker)
    {
      const fx = makeFixtures("disconnected");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      await openClassic(page);
      await page.getByTestId("floor-disconnected-banner").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.getByTestId("floor-view").getAttribute("data-disconnected"), "true");
      const tickerText = await page.getByTestId("floor-ticker").textContent();
      assert.doesNotMatch(tickerText ?? "", /disconnected/i, "Ticker must not duplicate banner's disconnected wording");
      await page.waitForTimeout(350);
      await maybeShot(page, "1920x1080_disconnected.png");
      await context.close();
    }

    // 4. Zero-features empty state (centered)
    {
      const fx = makeFixtures("empty");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });
      await openClassic(page);
      await page.getByTestId("floor-empty").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(300);
      await maybeShot(page, "1920x1080_empty.png");
      await context.close();
    }

    // 5. Light theme live tile contrast
    {
      const fx = makeFixtures("normal");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "light" },
        initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor");`, "light"),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      await openClassic(page);
      await page.waitForTimeout(450);
      const liveToggle = page.getByTestId("floor-live-group-toggle");
      if (await liveToggle.isVisible().catch(() => false)) {
        await liveToggle.click();
        await page.getByTestId("floor-live-group-grid").waitFor({ state: "visible" });
      }
      const liveOpacity = await page.locator('.floor-tile.tone-live').first().evaluate((el) => parseFloat(getComputedStyle(el).opacity));
      assert.ok(liveOpacity >= 0.85, `Light theme live tile opacity should be raised for contrast, got ${liveOpacity}`);
      await maybeShot(page, "1920x1080_light.png");
      await context.close();
    }
  });
});

test("Timeline toolbar pv-switch renders with opaque well/border, distinct active button, and >=4.5:1 contrast (dark and light)", { skip }, async (t) => {
  if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;

    for (const theme of ["dark", "light"]) {
      const fx = makeFixtures("normal");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme },
        initScript: makeInitScript(
          fx.agents,
          `localStorage.setItem("vs.skin", "off"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "timeline");`,
          theme,
        ),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });

      await page.locator(".tb-viewtoggle .pv-switch").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(400);

      const report = await page.evaluate(() => {
        const parseRgba = (s) => {
          if (!s) return null;
          const m = s.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/i);
          if (!m) return null;
          return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
        };
        const over = (fg, bg) => {
          const a = fg.a + bg.a * (1 - fg.a);
          if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
          return {
            r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
            g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
            b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
            a,
          };
        };
        const effectiveBg = (el) => {
          const layers = [];
          let cur = el;
          while (cur) {
            const c = parseRgba(getComputedStyle(cur).backgroundColor);
            if (c && c.a > 0) layers.push(c);
            cur = cur.parentElement;
          }
          let base = { r: 255, g: 255, b: 255, a: 1 };
          for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
          return base;
        };
        const lum = ({ r, g, b }) => {
          const ch = (v) => {
            const x = v / 255;
            return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
          };
          return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
        };
        const contrast = (fg, bg) => {
          const l1 = lum(fg);
          const l2 = lum(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };

        const sw = document.querySelector(".tb-viewtoggle .pv-switch");
        const active = sw.querySelector('.pv-switch-btn[aria-pressed="true"]');
        const inactive = Array.from(sw.querySelectorAll('.pv-switch-btn[aria-pressed="false"]'));
        const swCs = getComputedStyle(sw);
        const aCs = getComputedStyle(active);
        const wellRgba = parseRgba(swCs.backgroundColor);
        const borderRgba = parseRgba(swCs.borderTopColor);
        const aBg = effectiveBg(active);
        const aFg = over(parseRgba(aCs.color), aBg);

        const inactiveDetails = inactive.map((btn) => {
          const cs = getComputedStyle(btn);
          const bg = effectiveBg(btn);
          const fg = over(parseRgba(cs.color), bg);
          return {
            text: (btn.textContent ?? "").trim(),
            bg: cs.backgroundColor,
            color: cs.color,
            shadow: cs.boxShadow,
            contrast: Number(contrast(fg, bg).toFixed(2)),
          };
        });

        return {
          inPvWin: Boolean(sw.closest(".pv-win")),
          wellBg: swCs.backgroundColor,
          wellAlpha: wellRgba?.a ?? 0,
          borderColor: swCs.borderTopColor,
          borderWidth: swCs.borderTopWidth,
          borderAlpha: borderRgba?.a ?? 0,
          gap: swCs.gap,
          activeText: (active.textContent ?? "").trim(),
          activeBg: aCs.backgroundColor,
          activeColor: aCs.color,
          activeShadow: aCs.boxShadow,
          activeBorderTop: aCs.borderTopWidth,
          activeContrast: Number(contrast(aFg, aBg).toFixed(2)),
          inactive: inactiveDetails,
        };
      });

      assert.equal(report.inPvWin, false, `${theme} Timeline toolbar switch is outside .pv-win`);
      assert.ok(report.wellAlpha > 0, `${theme} switch well must not be transparent: ${JSON.stringify(report)}`);
      assert.ok(parseFloat(report.borderWidth) >= 1 && report.borderAlpha > 0, `${theme} switch border must not be transparent: ${JSON.stringify(report)}`);
      assert.ok(report.activeShadow !== "none" || report.inactive.every((b) => b.bg !== report.activeBg), `${theme} active button must be visually distinct: ${JSON.stringify(report)}`);
      assert.ok(report.inactive.every((b) => b.bg !== report.activeBg), `${theme} active button bg must differ from inactive: ${JSON.stringify(report)}`);
      assert.ok(report.activeContrast >= 4.5, `${theme} active button contrast must be >= 4.5:1 (got ${report.activeContrast}): ${JSON.stringify(report)}`);
      for (const b of report.inactive) {
        assert.ok(b.contrast >= 4.5, `${theme} inactive button "${b.text}" contrast must be >= 4.5:1 (got ${b.contrast}): ${JSON.stringify(report)}`);
      }

      await maybeShot(page, `timeline_toolbar_${theme}.png`);
      await context.close();
    }
  });
});

test("Floor finish strip never overlaps labels, caps chips with +N more drawer, and works at 1280/1920/narrow/phone", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const now = Date.now();
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const msAgo = (m) => now - m * 60_000;

    const makeStripFx = (chipCount) => {
      const readyUnits = Array.from({ length: chipCount }, (_, i) => ({
        id: `strip-rdy-${String(i).padStart(2, "0")}`,
        status: "done",
        goal: `Ready Feature ${i + 1}`,
        feature: `Ready Feature ${i + 1}`,
        branch: `feat/strip-${String(i).padStart(2, "0")}`,
        inRunningVersion: false,
      }));
      return {
        agents: [
          { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
          {
            id: "hw-rev",
            provider: "codex",
            model: "gpt-6.2-sol",
            status: "running",
            createdAt: min(12),
            updatedAt: min(1),
            activeTurn: { turnId: "t9", startedAt: min(8.5) },
            openToolName: "Running tests",
            openToolSince: msAgo(2),
            cwd: `/home/u/.vibesquad/worktrees/${P}/hw-rev`,
            labels: { team: P, lane: "dock", role: "worker", profile: "Review", unit: "w-rev", feature: "Review Loop" },
          },
          ...readyUnits.map((u, i) => ({
            id: `hw-pass-${String(i).padStart(2, "0")}`,
            provider: "codex",
            model: "gpt-6.2-sol",
            status: "idle",
            createdAt: min(20),
            lastPromptAt: min(5),
            updatedAt: min(5),
            lastMessage: `PASS 0/0/0 aaa00${String(i).padStart(2, "0")}`,
            labels: {
              team: P,
              lane: "dock",
              role: "worker",
              profile: "Review",
              unit: u.id,
              "vs.review-branch": u.branch,
              "vs.review-tip": `aaa00${String(i).padStart(2, "0")}`,
              feature: u.feature,
            },
          })),
        ],
        runnerUp: true,
        schedulerFail: false,
        limits: { providers: [] },
        promisesPayload: { promises: [] },
        status: {
          projects: {},
          work: [
            {
              workId: "w-rev",
              project: P,
              lane: "dock",
              state: "review",
              nextAction: "Review Loop",
              createdAt: min(24 * 60 + 20),
              dispatch: {
                attempts: [
                  ...Array.from({ length: 8 }, (_, i) => ({ profile: "Review", agentId: `old-${i}`, outcome: "failed", ts: min(24 * 60 - i * 60) })),
                  { profile: "Review", agentId: "hw-rev", ts: min(9) },
                ],
              },
            },
            ...readyUnits.map((u, i) => ({
              workId: u.id,
              project: P,
              lane: "dock",
              state: "done",
              nextAction: u.feature,
              writerProvenance: [{ sha: `aaa00${String(i).padStart(2, "0")}`, family: "gemini" }],
              dispatch: {
                branch: u.branch,
                attempts: [{ profile: "Implement", agentId: `b-${i}`, outcome: "written", ts: min(25) }],
              },
            })),
          ],
          promises: [],
          laneNext: { [`${P}/dock`]: readyUnits },
          laneBlocked: {},
          reviewVerdicts: Object.fromEntries(readyUnits.map((u, i) => [
            `hw-pass-${String(i).padStart(2, "0")}`,
            { line: `PASS 0/0/0 aaa00${String(i).padStart(2, "0")}`, at: msAgo(5), branch: u.branch, unit: u.id },
          ])),
          history: {
            generatedAt: now,
            runningVersionState: "checked",
            units: readyUnits.map((u, i) => ({
              unit: u.id,
              feature: u.feature,
              kind: "feature",
              writerStartAt: msAgo(60 + i),
              lastEventAt: msAgo(10 + i),
              builtAt: msAgo(10 + i),
              landedAt: null,
              inRunningVersion: false,
            })),
          },
        },
      };
    };

    const viewports = [
      { label: "1280x800", width: 1280, height: 800, forceW: null },
      { label: "1920x1080", width: 1920, height: 1080, forceW: null },
      { label: "narrow-720", width: 720, height: 800, forceW: null },
      { label: "phone-390", width: 720, height: 844, forceW: 390 },
    ];

    for (const chipCount of [0, 1, 20]) {
      const fx = makeStripFx(chipCount);
      for (const vp of viewports) {
        const { page, context } = await openPage({
          contextOptions: { viewport: { width: vp.width, height: vp.height }, colorScheme: "dark" },
          initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
          routeHandlers: routeListOnly(makeRoutes(fx)),
          url,
        });
        await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
        await openClassic(page);
        if (vp.forceW) {
          await page.evaluate((fw) => {
            const el = document.querySelector('[data-testid="floor-view"]');
            el.style.width = `${fw}px`;
            el.style.maxWidth = `${fw}px`;
            el.style.flex = "none";
          }, vp.forceW);
        }
        await page.waitForTimeout(300);

        const check = await page.evaluate(() => {
          const strip = document.querySelector('[data-testid="floor-finish-strip"]');
          const sr = strip.getBoundingClientRect();
          const labels = Array.from(strip.querySelectorAll(".floor-fs-label")).map((el) => ({
            text: el.textContent,
            r: el.getBoundingClientRect(),
          }));
          const overlap =
            labels.length === 2 &&
            !(labels[0].r.right <= labels[1].r.left || labels[1].r.right <= labels[0].r.left || labels[0].r.bottom <= labels[1].r.top || labels[1].r.bottom <= labels[0].r.top);
          const overflowRight = Array.from(strip.querySelectorAll(".floor-fs-more, .floor-fs-label, .floor-fs-empty"))
            .filter((el) => el.getBoundingClientRect().right > sr.right + 1)
            .map((el) => el.textContent);
          return { overlap, overflowRight, hasMore: Boolean(strip.querySelector('[data-testid="floor-fs-ready-more"]')) };
        });
        assert.equal(check.overlap, false, `${vp.label} (${chipCount} chips): labels must not overlap`);
        assert.deepEqual(check.overflowRight, [], `${vp.label} (${chipCount} chips): no label/more button clips past strip edge`);

        if (chipCount === 20 && vp.label === "1280x800") {
          assert.equal(check.hasMore, true, "20 chips at 1280x800 shows +N more button");
          await page.getByTestId("floor-fs-ready-more").click();
          await page.getByTestId("floor-list-drawer").waitFor({ state: "visible", timeout: 5_000 });
          assert.equal(await page.getByTestId("floor-list-drawer").getAttribute("aria-modal"), null, "List drawer is non-modal");
          assert.equal(
            await page.evaluate(() => Boolean(document.querySelector('[data-testid="floor-list-drawer"]')?.contains(document.activeElement))),
            true,
            "List drawer takes focus on open",
          );
          assert.equal(await page.locator('[data-testid="floor-list-drawer"] .floor-feed-row').count(), 20, "drawer lists all 20 ready items");
          await page.keyboard.press("Escape");
          assert.equal(await page.getByTestId("floor-list-drawer").count(), 0, "Escape closes list drawer");
          assert.equal(
            await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
            "floor-fs-ready-more",
            "List drawer returns focus to opener button on close",
          );
          // Round 8 check: moving card shows last active label, never "this turn" or "Started yesterday"
          const turnLbl = await page.locator(".floor-st-last-active").first().innerText();
          assert.match(turnLbl, /^(?:active now|last active .+ ago)$/i);
          assert.doesNotMatch(await page.getByTestId("floor-moving").innerText(), /\bthis turn\b|Started yesterday/i);
        }
        await context.close();
      }
    }
  });
});

test("M3: with new look off, choosing Board then Timeline switches to Features instead of staying on Board", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const fx = {
      agents: [
        { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
      ],
      runnerUp: true,
      schedulerFail: false,
      limits: { providers: [] },
      promisesPayload: { promises: [] },
      status: { projects: {}, work: [], promises: [], laneNext: {}, laneBlocked: {} },
    };
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, `localStorage.setItem("vs.skin", "off"); localStorage.removeItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)});`),
      routeHandlers: routeListOnly(makeRoutes(fx)),
      url,
    });
    await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-board").click();
    await page.getByTestId("timeline-board").waitFor({ state: "visible", timeout: 10_000 });

    await page.getByTestId("pv-other-views-btn").click();
    await page.getByTestId("pv-switch-timeline").click();
    await page.getByTestId("feature-timeline").waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await page.getByTestId("timeline-board").count(), 0, "Board must not stay on screen after choosing Timeline");
    await context.close();
  });
});

test("What finished shows all 5 real finished items when there is room at 1920x1080, shrinks cleanly in a short viewport, and header count matches the list", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    // Pin to 3:00 PM ET so timestamps stay within the same Eastern calendar day even at 12:10 AM ET.
    const now = Date.parse("2026-12-26T20:00:00Z");
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const msAgo = (m) => now - m * 60_000;
    const clockShim = `(() => {
      const __OrigDate = Date;
      const __base = ${now};
      const __t0 = __OrigDate.now();
      class __FixedDate extends __OrigDate {
        constructor(...args) { super(...(args.length === 0 ? [__base + (__OrigDate.now() - __t0)] : args)); }
        static now() { return __base + (__OrigDate.now() - __t0); }
      }
      globalThis.Date = __FixedDate;
    })();`;
    const fx = {
      agents: [
        { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
        { id: "hw-active", provider: "codex", title: "Active worker", status: "running", createdAt: min(10), updatedAt: min(1), activeTurn: { turnId: "t1", startedAt: min(5) }, openToolName: "Running tests", openToolSince: msAgo(2), cwd: `/home/u/.vibesquad/worktrees/${P}/u-active`, labels: { team: P, lane: "dock", role: "worker", profile: "Implement", unit: "u-active", feature: "Active Item" } },
      ],
      runnerUp: true,
      schedulerFail: false,
      limits: { providers: [] },
      promisesPayload: { promises: [] },
      status: {
        projects: {},
        work: [],
        promises: [],
        laneNext: {
          [`${P}/dock`]: [
            { id: "u-active", status: "running", goal: "Active Item", feature: "Active Item" },
            { id: "u-next", status: "todo", goal: "Queued Followup", feature: "Queued Followup" },
            // Sibling done units under an open feature must NOT inflate the header count above the listed items.
            { id: "sib-1", status: "done", goal: "Hidden sibling 1", feature: "Active Item", inRunningVersion: true },
            { id: "sib-2", status: "done", goal: "Hidden sibling 2", feature: "Active Item", inRunningVersion: true },
          ],
        },
        laneBlocked: {},
        history: {
          generatedAt: now,
          runningVersionState: "checked",
          units: [
            { unit: "sib-1", feature: "Active Item", writerStartAt: msAgo(90), lastEventAt: msAgo(45), landedAt: msAgo(45), landedSha: "s1", inRunningVersion: true },
            { unit: "sib-2", feature: "Active Item", writerStartAt: msAgo(85), lastEventAt: msAgo(40), landedAt: msAgo(40), landedSha: "s2", inRunningVersion: true },
            ...Array.from({ length: 5 }, (_, i) => ({
              unit: `fin-${i + 1}`,
              feature: `Finished Feature ${i + 1}`,
              writerStartAt: msAgo(120 + i * 10),
              lastEventAt: msAgo(15 + i * 5),
              landedAt: msAgo(15 + i * 5),
              landedSha: `f00${i + 1}`,
              inRunningVersion: true,
            })),
          ],
        },
      },
    };
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const init = makeInitScript(fx.agents, `${clockShim} localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`);

    const wide = await openPage({ contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" }, initScript: init, routeHandlers: routeListOnly(makeRoutes(fx)), url });
    await openClassic(wide.page);
    await wide.page.getByTestId("floor-done").waitFor({ state: "visible", timeout: 20_000 });
    const wideRes = await wide.page.evaluate(() => ({
      meta: document.querySelector('[data-testid="floor-done"] .floor-sec-meta')?.textContent?.trim(),
      shown: document.querySelectorAll('[data-testid^="floor-fin-"]').length,
      more: document.querySelectorAll('[data-testid="floor-done-more"]').length,
      docScroll: document.documentElement.scrollHeight - document.documentElement.clientHeight,
    }));
    assert.equal(wideRes.meta, "5 finished today", "header count must match the 5 listed finished items");
    assert.equal(wideRes.shown, 5, "all 5 real finished items render when there is room at 1920x1080");
    assert.equal(wideRes.more, 0);
    assert.equal(wideRes.docScroll, 0, "no desktop page scroll at 1920x1080");
    await wide.context.close();

    const tight = await openPage({ contextOptions: { viewport: { width: 1280, height: 520 }, colorScheme: "dark" }, initScript: init, routeHandlers: routeListOnly(makeRoutes(fx)), url });
    await openClassic(tight.page);
    await tight.page.getByTestId("floor-done").waitFor({ state: "visible", timeout: 20_000 });
    const tightRes = await tight.page.evaluate(() => {
      const box = document.querySelector(".floor-done-box");
      return {
        meta: document.querySelector('[data-testid="floor-done"] .floor-sec-meta')?.textContent?.trim(),
        shown: document.querySelectorAll('[data-testid^="floor-fin-"]').length,
        more: document.querySelectorAll('[data-testid="floor-done-more"]').length,
        overflowY: box ? getComputedStyle(box).overflowY : null,
      };
    });
    assert.equal(tightRes.meta, "5 finished today");
    assert.equal(tightRes.shown, 5, "all 5 real finished items render and scroll in short viewport");
    assert.equal(tightRes.more, 0, "short desktop viewport uses scrolling instead of +N more finished button");
    assert.ok(tightRes.overflowY === "auto" || tightRes.overflowY === "scroll", `expected scrollable done box, got ${tightRes.overflowY}`);
    await tight.context.close();
  });
});

test("Floor parity: multi-ask rows never pick one silently and blocked rows offer Ask what happened (not Decide)", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.now();
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const fx = {
      agents: [
        { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
        { id: "rn-multi-a", provider: "codex", title: "Worker A", status: "idle", updatedAt: min(4), cwd: `/workspace/${P}`, labels: { team: P, lane: "dock", role: "worker", "needs-you": "pick", "needs-you-reason": "First multi ask", feature: "Multi ask feature" } },
        { id: "rn-multi-b", provider: "codex", title: "Worker B", status: "idle", updatedAt: min(3), cwd: `/workspace/${P}`, labels: { team: P, lane: "dock", role: "worker", "needs-you": "pick", "needs-you-reason": "Second multi ask", feature: "Multi ask feature" } },
      ],
      runnerUp: true,
      schedulerFail: false,
      limits: { providers: [] },
      promisesPayload: { promises: [] },
      status: {
        projects: {},
        work: [
          {
            workId: "w-blocked-only",
            project: P,
            lane: "dock",
            state: "blocked",
            nextAction: "Wait on upstream API",
            blockReason: "Upstream down",
            updatedAt: min(20),
          },
        ],
        promises: [],
        laneNext: {},
        laneBlocked: {},
      },
    };
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
      routeHandlers: routeListOnly(makeRoutes(fx)),
      url,
    });
    await openClassic(page);
    await page.getByTestId("floor-unblock").waitFor({ state: "visible", timeout: 20_000 });

    const multiRow = page.locator('[data-testid^="floor-ub-"]').filter({ hasText: "Multi ask feature" });
    await multiRow.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await multiRow.getByRole("button", { name: "Decide", exact: true }).count(), 1, "UX 3: multi-ask button reads Decide");
    await multiRow.getByRole("button", { name: "Decide", exact: true }).click();
    const insp = page.getByTestId("floor-inspector");
    await insp.waitFor({ state: "visible", timeout: 5_000 });
    assert.equal(await insp.getByRole("button", { name: /Go to Decide: First multi ask/ }).count(), 1);
    assert.equal(await insp.getByRole("button", { name: /Go to Decide: Second multi ask/ }).count(), 1);

    const blockedRow = page.locator('[data-testid^="floor-ub-"]').filter({ hasText: "Wait on upstream API" });
    await blockedRow.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await blockedRow.getByRole("button", { name: "Decide" }).count(), 0, "blocked row must not offer Decide");
    await blockedRow.getByRole("button", { name: "Inspect" }).click();
    await insp.waitFor({ state: "visible", timeout: 5_000 });
    assert.equal(await insp.getByTestId("floor-insp-decide").count(), 0);
    assert.equal(await insp.getByRole("button", { name: "Ask what happened" }).count(), 1);

    await context.close();
  });
});

test("Paused inspector keeps Ask what happened visible without scrolling at 1280x800 and 390x844", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.now();
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const manyUnits = Array.from({ length: 16 }, (_, i) => ({
      id: `p-piece-${i}`,
      status: i < 4 ? "done" : "todo",
      goal: `Paused feature piece number ${i + 1} with a long wrapping description to push the body taller than the viewport`,
      feature: "Long Paused Feature",
      ...(i < 4 ? { inRunningVersion: true } : {}),
    }));
    const fx = {
      agents: [
        { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
      ],
      runnerUp: true,
      schedulerFail: false,
      limits: { providers: [] },
      promisesPayload: { promises: [] },
      status: {
        projects: {},
        work: [
          {
            workId: "w-long-paused",
            project: P,
            lane: "dock",
            state: "parked",
            nextAction: "Long Paused Feature",
            retired: { outcome: "parked", ts: min(30) },
          },
        ],
        promises: [],
        laneNext: { [`${P}/dock`]: manyUnits },
        laneBlocked: {
          [`${P}/dock`]: [{ id: "w-long-paused", goal: "Long Paused Feature", reason: "HOLD: wrap-up hold active", feature: "Long Paused Feature" }],
        },
        history: {
          generatedAt: now,
          runningVersionState: "checked",
          units: Array.from({ length: 4 }, (_, i) => ({
            unit: `p-piece-${i}`,
            feature: "Long Paused Feature",
            landedAt: now - (40 + i) * 60_000,
            landedSha: `aaa000${i}`,
            inRunningVersion: true,
          })),
        },
      },
    };

    for (const vp of [
      { name: "1280x800", width: 1280, height: 800, url: `${baseUrl}/?team=${P}&agent=station%3Atimeline`, phoneTab: false },
      { name: "390x844", width: 390, height: 844, url: `${baseUrl}/?team=${P}`, phoneTab: true, isMobile: true, hasTouch: true },
    ]) {
      const { page, context } = await openPage({
        contextOptions: {
          viewport: { width: vp.width, height: vp.height },
          colorScheme: "dark",
          isMobile: vp.isMobile ?? false,
          hasTouch: vp.hasTouch ?? false,
        },
        initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url: vp.url,
      });
      if (vp.phoneTab) {
        const tab = page.getByRole("tab", { name: "Timeline" });
        await tab.waitFor({ state: "visible", timeout: 15_000 });
        await tab.click();
      }
      await openClassic(page);
    await page.getByTestId("floor-unblock").waitFor({ state: "visible", timeout: 20_000 });
      const row = page.locator('[data-testid^="floor-ub-"]').filter({ hasText: "Long Paused Feature" }).first();
      await row.getByRole("button", { name: "Inspect" }).click();
      const insp = page.getByTestId("floor-inspector");
      await insp.waitFor({ state: "visible", timeout: 5_000 });
      const ask = insp.getByTestId("floor-insp-ask");
      await ask.waitFor({ state: "visible", timeout: 5_000 });
      assert.equal((await ask.textContent())?.trim(), "Ask what happened");

      const boxes = await page.evaluate(() => {
        const a = document.querySelector('[data-testid="floor-insp-ask"]')?.getBoundingClientRect();
        const d = document.querySelector('[data-testid="floor-inspector"]')?.getBoundingClientRect();
        const body = document.querySelector(".floor-drawer-body");
        const tabBar = document.querySelector(".shell-v2-phone-tabs, .phone-tabs")?.getBoundingClientRect() ?? null;
        return {
          ask: a ? { top: a.top, bottom: a.bottom, left: a.left, right: a.right } : null,
          drawer: d ? { top: d.top, bottom: d.bottom } : null,
          bodyScrolls: body ? body.scrollHeight > body.clientHeight : false,
          tabTop: tabBar ? tabBar.top : null,
          vh: window.innerHeight,
        };
      });
      assert.ok(boxes.ask && boxes.drawer, `${vp.name}: missing ask or drawer box`);
      assert.ok(boxes.ask.top >= boxes.drawer.top, `${vp.name}: ask button above drawer`);
      assert.ok(boxes.ask.bottom <= boxes.drawer.bottom + 1, `${vp.name}: ask button below drawer (${boxes.ask.bottom} > ${boxes.drawer.bottom})`);
      assert.ok(boxes.ask.bottom <= boxes.vh, `${vp.name}: ask button below viewport (${boxes.ask.bottom} > ${boxes.vh})`);
      if (boxes.tabTop !== null) {
        assert.ok(boxes.ask.bottom <= boxes.tabTop + 1, `${vp.name}: ask button behind phone tab bar (${boxes.ask.bottom} > ${boxes.tabTop})`);
      }
      await context.close();
    }
  });
});

test("round 6 M1 & UX: Live group toggle precedes its tiles in forward Tab order, and phone map shows +N more cue", { skip }, async (t) => {
  await withBrowserSession({ chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.now();
    const base = makeFixtures("normal");
    const activeDefs = Array.from({ length: 12 }, (_, i) => ({
      id: `act-${i}`,
      status: "todo",
      goal: `Active feature goal ${i}; extra clause`,
      feature: `Active Feature ${String(i).padStart(2, "0")}`,
    }));
    const liveDefs = Array.from({ length: 8 }, (_, i) => ({
      id: `liv-${i}`,
      status: "done",
      goal: `Live feature ${i}`,
      feature: `Live Feature ${String(i).padStart(2, "0")}`,
    }));
    const fx = {
      ...base,
      status: {
        ok: true,
        projects: { [P]: { waveNumber: 7 } },
        work: [],
        promises: [],
        laneNext: { [`${P}/dock`]: [...activeDefs, ...liveDefs] },
        history: {
          generatedAt: now,
          runningVersionState: "checked",
          units: liveDefs.map((d, i) => ({
            unit: d.id,
            feature: d.feature,
            landedAt: now - (10 + i) * 60_000,
            landedSha: `bbb000${i}`,
            inRunningVersion: true,
          })),
        },
      },
    };

    // Desktop 1280x800: forward Tab from opened "8 live" toggle moves directly into the first Live tile.
    const d = await openPage({
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
      routeHandlers: routeListOnly(makeRoutes(fx)),
      url: `${baseUrl}/?team=${P}&agent=station%3Atimeline`,
    });
    const toggle = d.page.getByTestId("floor-live-group-toggle");
    await openClassic(d.page);
    await toggle.waitFor({ state: "visible", timeout: 20_000 });
    await toggle.focus();
    await d.page.keyboard.press("Enter");
    await d.page.getByTestId("floor-live-group-grid").waitFor({ state: "visible", timeout: 5_000 });
    await d.page.keyboard.press("Tab");
    const focusedInsideLive = await d.page.evaluate(() => {
      const grid = document.querySelector('[data-testid="floor-live-group-grid"]');
      return !!(grid && document.activeElement && grid.contains(document.activeElement));
    });
    assert.equal(focusedInsideLive, true, "forward Tab after expanding Live group must focus the first Live tile");
    const toggleVisibleAfterOpen = await toggle.isVisible();
    assert.equal(toggleVisibleAfterOpen, true, "Live group toggle must stay visible when expanded");
    await d.context.close();

    // Phone 390x844: "+N more" cue visible on Project Map when active tiles scroll below the fold.
    const p = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: "dark", isMobile: true, hasTouch: true },
      initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
      routeHandlers: routeListOnly(makeRoutes(fx)),
      url: `${baseUrl}/?team=${P}`,
    });
    const tab = p.page.getByRole("tab", { name: "Timeline" });
    await tab.waitFor({ state: "visible", timeout: 15_000 });
    await tab.click();
    const cue = p.page.getByTestId("floor-map-more-cue");
    await openClassic(p.page);
    await cue.waitFor({ state: "visible", timeout: 20_000 });
    const cueText = (await cue.textContent())?.trim() ?? "";
    assert.match(cueText, /^\+\d+ more$/, `expected "+N more" cue on phone map, got: ${cueText}`);
    await p.context.close();
  });
});

test("round 7 dismiss & PROMISE_UNAUTHORIZED browser flow: Dismiss persists across reload, restores, focuses next row, omits Dismiss on real ask", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.now();
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const fx = {
      agents: [
        { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
        { id: "rn-ask-r7", provider: "codex", title: "Worker Ask", status: "idle", updatedAt: min(4), cwd: `/workspace/${P}`, labels: { team: P, lane: "dock", role: "worker", "needs-you": "pick", "needs-you-reason": "Real owner question", feature: "Real Ask R7" } },
      ],
      runnerUp: true,
      schedulerFail: false,
      limits: { providers: [] },
      promisesPayload: { promises: [] },
      status: {
        projects: {},
        work: [
          {
            workId: "w-unauth-r7",
            project: P,
            lane: "dock",
            state: "parked",
            nextAction: "Feature-based Timeline",
            blockReason: "PROMISE_UNAUTHORIZED · the Promise has no owner authorization yet",
            checkpoints: [{ ts: min(10), summary: "wave unit needs-owner PROMISE_UNAUTHORIZED" }],
            dispatch: {
              status: "needs-owner",
              reason: "PROMISE_UNAUTHORIZED · the Promise has no owner authorization yet",
              attempts: [{ ts: min(10), profile: "implement", outcome: "failed" }],
            },
          },
          {
            workId: "w-other-r7",
            project: P,
            lane: "ops",
            state: "parked",
            nextAction: "Usage on hold",
            blockReason: "HOLD: waiting",
            dispatch: { status: "held", reason: "HOLD: waiting" },
          },
        ],
        promises: [],
        laneNext: {},
        laneBlocked: {},
      },
    };
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
      routeHandlers: routeListOnly(makeRoutes(fx)),
      url,
    });

    await openClassic(page);
    await page.getByTestId("floor-unblock").waitFor({ state: "visible", timeout: 20_000 });
    const askRow = page.locator('.floor-unblock-row[data-testid^="floor-ub-"]').filter({ hasText: "Real Ask R7" });
    await askRow.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await askRow.getByRole("button", { name: /Dismiss/i }).count(), 0, "real owner ask must have no Dismiss button");

    const stoppedRow = page.locator('.floor-unblock-row[data-testid^="floor-ub-"]').filter({ hasText: "Feature-based Timeline" });
    await stoppedRow.waitFor({ state: "visible", timeout: 10_000 });
    assert.match((await stoppedRow.textContent()) ?? "", /STOPPED/);
    assert.match((await stoppedRow.textContent()) ?? "", /Never started: its plan was not approved/);

    // Check Inspect panel shows Dismiss, no raw lastLine, and no unrelated "Usage on hold" piece.
    await stoppedRow.getByRole("button", { name: "Inspect" }).click();
    const insp = page.getByTestId("floor-inspector");
    await insp.waitFor({ state: "visible", timeout: 5_000 });
    assert.equal(await insp.getByTestId("floor-insp-dismiss").isVisible(), true);
    const inspText = (await insp.textContent()) ?? "";
    assert.doesNotMatch(inspText, /PROMISE_UNAUTHORIZED/);
    assert.doesNotMatch(inspText, /Usage on hold/);
    await insp.getByTestId("floor-inspector-close").click();

    // Dismiss via keyboard on the row's Dismiss button with rAF held: focus must move in the commit layout effect, never sitting on BODY.
    const dismissBtn = stoppedRow.getByRole("button", { name: /Dismiss/i });
    await dismissBtn.focus();
    await page.evaluate(() => {
      window.__origRAF = window.requestAnimationFrame;
      window.__heldRAFs = [];
      window.requestAnimationFrame = (cb) => {
        window.__heldRAFs.push(cb);
        return window.__heldRAFs.length;
      };
    });
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => !Array.from(document.querySelectorAll('.floor-unblock-row[data-testid^="floor-ub-"]')).some(el => (el.textContent || "").includes("Feature-based Timeline")),
      null,
      { timeout: 5_000, polling: 20 },
    );
    const focusInfo = await page.evaluate(() => {
      const el = document.activeElement;
      const info = {
        tag: el?.tagName ?? "",
        testId: el?.getAttribute("data-testid") ?? "",
        inRow: Boolean(el?.closest(".floor-unblock-row")),
        isRestore: el?.getAttribute("data-testid") === "floor-unblock-restore",
      };
      if (window.__origRAF) {
        window.requestAnimationFrame = window.__origRAF;
        const cbs = window.__heldRAFs ?? [];
        window.__heldRAFs = [];
        for (const cb of cbs) cb(performance.now());
      }
      return info;
    });
    assert.equal(focusInfo.inRow || focusInfo.isRestore, true, `focus must land on a real control right after Dismiss commit (got ${JSON.stringify(focusInfo)})`);
    assert.notEqual(focusInfo.tag, "BODY", "focus must never sit on BODY after Dismiss");
    await page.getByTestId("floor-unblock-restore").waitFor({ state: "visible", timeout: 5_000 });
    assert.match(((await page.getByTestId("floor-unblock-restore").textContent()) ?? "").trim(), /^1 dismissed · Show$/);
    assert.equal(await stoppedRow.count(), 0, "dismissed row must leave Unblock first");

    // Persist across reload.
    await page.reload({ waitUntil: "domcontentloaded" });
    await openClassic(page);
    await page.getByTestId("floor-unblock-restore").waitFor({ state: "visible", timeout: 20_000 });
    assert.equal(await page.locator('.floor-unblock-row[data-testid^="floor-ub-"]').filter({ hasText: "Feature-based Timeline" }).count(), 0, "dismiss must persist across reload");

    // Restore brings it back.
    await page.getByTestId("floor-unblock-restore").click();
    await page.locator('.floor-unblock-row[data-testid^="floor-ub-"]').filter({ hasText: "Feature-based Timeline" }).waitFor({ state: "visible", timeout: 5_000 });
    assert.equal(await page.getByTestId("floor-unblock-restore").count(), 0);
    await context.close();
  });
});

test("round 8 UX checks: done/left wording, last-active cards, touch targets, failure reasons, 720px cue, phone fit, contrast, tab stops", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.now();
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const makeFx = () => {
      const agents = [
        { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
        { id: "ag-small", provider: "claude", model: "claude-opus-4", title: "Builder", status: "running", cwd: `/home/u/.vibesquad/worktrees/${P}/small`, activeTurn: { turnId: "ts", startedAt: min(552) }, lastActivityAt: min(0.2), updatedAt: min(0.2), openToolName: "execute", openToolSince: now - 60_000, lastMessage: "Working through the next piece", labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Wire the dock lamp timer", unit: "small-0", feature: "Harbor Lights" } },
        { id: "ag-big", provider: "claude", model: "claude-opus-4", title: "Builder", status: "running", cwd: `/home/u/.vibesquad/worktrees/${P}/big`, activeTurn: { turnId: "tb", startedAt: min(566) }, lastActivityAt: min(4), updatedAt: min(4), openToolName: "execute", openToolSince: now - 240_000, lastMessage: "Working through the next piece", labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Port the tide tables", unit: "big-0", feature: "Full Harbor Rewrite" } },
        { id: "ag-winch", provider: "gemini", title: "Worker", status: "error", cwd: `/home/u/.vibesquad/worktrees/${P}/winch`, lastError: "Anchor winch solver exited with code 1", updatedAt: min(3), labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Anchor Winch", unit: "winch", feature: "Anchor Winch" } },
        { id: "ag-blank", provider: "gemini", title: "Worker", status: "error", cwd: `/home/u/.vibesquad/worktrees/${P}/blank`, lastError: "", updatedAt: min(8), labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Blank Rig", unit: "blank", feature: "Blank Rig" } },
        { id: "rn-ask", provider: "codex", title: "Worker Ask", status: "idle", updatedAt: min(4), cwd: `/workspace/${P}`, labels: { team: P, lane: "dock", role: "worker", "needs-you": "pick", "needs-you-reason": "Pick the harbor toll rule: flat fee or tonnage band", feature: "Harbor Toll" } },
      ];
      const work = [
        { workId: "small-0", project: P, lane: "dock", state: "active", nextAction: "Wire the dock lamp timer", dispatch: { attempts: [{ agentId: "ag-small", ts: min(552) }] } },
        { workId: "big-0", project: P, lane: "dock", state: "active", nextAction: "Port the tide tables", dispatch: { attempts: [{ agentId: "ag-big", ts: min(566) }] } },
        { workId: "w-unauth", project: P, lane: "dock", state: "parked", nextAction: "Feature-based Timeline", blockReason: "PROMISE_UNAUTHORIZED · the Promise has no owner authorization yet", dispatch: { status: "needs-owner", reason: "PROMISE_UNAUTHORIZED · the Promise has no owner authorization yet", attempts: [{ ts: min(10), profile: "implement", outcome: "failed" }] } },
      ];
      const laneNext = [
        { id: "small-0", status: "running", goal: "Wire the dock lamp timer", feature: "Harbor Lights" },
        { id: "small-1", status: "todo", goal: "Harbor Lights piece 2", feature: "Harbor Lights" },
        { id: "small-2", status: "todo", goal: "Harbor Lights piece 3", feature: "Harbor Lights" },
        { id: "big-0", status: "running", goal: "Port the tide tables", feature: "Full Harbor Rewrite" },
        ...Array.from({ length: 175 }, (_, i) => ({ id: `big-${i + 1}`, status: "todo", goal: `Full Harbor Rewrite piece ${i + 2}`, feature: "Full Harbor Rewrite" })),
        { id: "winch", status: "blocked", goal: "Anchor Winch", feature: "Anchor Winch" },
        { id: "blank", status: "blocked", goal: "Blank Rig", feature: "Blank Rig" },
      ];
      return {
        agents,
        runnerUp: true,
        schedulerFail: false,
        limits: { providers: [] },
        promisesPayload: { promises: [] },
        status: { ok: true, projects: { [P]: { waveNumber: 4 } }, work, promises: [], laneNext: { [`${P}/dock`]: laneNext }, laneBlocked: {}, history: { generatedAt: now, units: [] } },
      };
    };

    const measureContrast = async (page) => page.evaluate(() => {
      const parseRgba = (s) => {
        const m = s && s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
        if (!m) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      };
      const blend = (fg, bg) => {
        const a = fg[3];
        return [Math.round(fg[0] * a + bg[0] * (1 - a)), Math.round(fg[1] * a + bg[1] * (1 - a)), Math.round(fg[2] * a + bg[2] * (1 - a)), 1];
      };
      const effectiveBg = (el) => {
        const stack = [];
        for (let cur = el; cur; cur = cur.parentElement) {
          const c = parseRgba(getComputedStyle(cur).backgroundColor);
          if (c && c[3] > 0) stack.push(c);
          if (c && c[3] >= 0.999) break;
        }
        let base = [255, 255, 255, 1];
        for (let i = stack.length - 1; i >= 0; i--) base = blend(stack[i], base);
        return base;
      };
      const lin = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      const lum = (rgb) => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
      const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
      const selectors = [
        ".floor-btn-primary",
        ".floor-st-last-active",
        ".floor-st-started",
        ".floor-ub-age",
        ".floor-ub-tag",
        ".floor-ub-restore",
        ".floor-tile-status",
        ".floor-tile-step",
        ".floor-ub-reason",
        ".floor-cnt-live",
        ".floor-cnt-moving",
        ".floor-cnt-blocked",
        ".floor-cnt-next",
      ];
      const fails = [];
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(`.floor-win ${sel}`)) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0 || !el.textContent?.trim()) continue;
          const fg = parseRgba(getComputedStyle(el).color);
          const bg = effectiveBg(el);
          if (!fg) continue;
          const cr = ratio(blend(fg, bg), bg);
          if (cr < 4.5) fails.push({ sel, text: el.textContent.trim().slice(0, 32), cr: Number(cr.toFixed(2)), fg, bg });
        }
      }
      return fails;
    });

    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const fx = makeFx();

    // Desktop dark & light
    for (const theme of ["dark", "light"]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: theme },
        initScript: makeInitScript(fx.agents, `localStorage.setItem("vs.theme", ${JSON.stringify(theme)}); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });
      await openClassic(page);
      await page.getByTestId("floor-map").waitFor({ state: "visible", timeout: 20_000 });
      const floorText = await page.getByTestId("floor-view").innerText();
      assert.doesNotMatch(floorText, /\bStep\s+\d+\/\d+\b/, `desk ${theme}: never show Step N/M`);
      assert.match(floorText, /0 done · 3 left/, `desk ${theme}: 3-piece tile says 0 done · 3 left`);
      assert.match(floorText, /0 done · 176 left/, `desk ${theme}: 176-piece tile says 0 done · 176 left`);
      const movingText = await page.getByTestId("floor-moving").innerText();
      assert.match(movingText, /active now/i, `desk ${theme}: shows active now`);
      assert.match(movingText, /last active 4 min ago/i, `desk ${theme}: shows last active 4 min ago`);
      assert.match(movingText, /Turn .+ · Feature age .+/, `desk ${theme}: turn and feature ages are both labeled`);
      assert.match(floorText, /Anchor winch solver exited with code 1/, `desk ${theme}: cleaned failure reason without guessing`);
      assert.match(floorText, /Stopped with an error/, `desk ${theme}: missing failure reason`);
      assert.match(floorText, /stopped .+ ago/i, `desk ${theme}: labeled age on failed row`);

      // Inspect shows same done/left wording & clearly labelled total age
      await page.locator('[data-testid^="floor-tile-"]').filter({ hasText: "Harbor Lights" }).click();
      const tileInsp = await page.getByTestId("floor-inspector").innerText();
      assert.match(tileInsp, /0 done · 3 left/, `desk ${theme}: tile Inspect matches done/left`);
      await page.getByTestId("floor-inspector-close").click();

      await page.locator('[data-testid^="floor-station-"]').first().click();
      const mvInsp = await page.getByTestId("floor-inspector").innerText();
      assert.match(mvInsp, /Total age:/i, `desk ${theme}: Inspect labels total age`);
      assert.match(mvInsp, /Current turn age:/i, `desk ${theme}: Inspect labels current turn age`);
      await page.getByTestId("floor-inspector-close").click();

      // Dismiss one row so Undo bar + "N dismissed · Show" appear and check desktop min 24px
      await page.locator(".floor-unblock-row").filter({ hasText: "Anchor Winch" }).getByRole("button", { name: /Dismiss/i }).click();
      await page.getByTestId("floor-unblock-restore").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("floor-undo-bar").waitFor({ state: "visible", timeout: 5_000 });
      assert.match((await page.getByTestId("floor-undo-bar").innerText()), /Dismissed Anchor Winch/i, `desk ${theme}: Undo bar names dismissed row`);
      const smallDesk = await page.evaluate(() => [...document.querySelectorAll(".floor-win button, .floor-win a, .floor-win [role=button]")]
        .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 23.5; })
        .map((e) => `${(e.textContent || e.getAttribute("aria-label") || "").trim().slice(0, 24)}:${Math.round(e.getBoundingClientRect().width)}x${Math.round(e.getBoundingClientRect().height)}`));
      assert.deepEqual(smallDesk, [], `desk ${theme}: clickable controls under 24px`);

      const contrastFails = await measureContrast(page);
      assert.deepEqual(contrastFails, [], `desk ${theme}: contrast failures: ${JSON.stringify(contrastFails)}`);

      // Undo restores the single dismissed row
      await page.getByTestId("floor-undo-btn").click();
      await page.locator(".floor-unblock-row").filter({ hasText: "Anchor Winch" }).waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await page.getByTestId("floor-undo-bar").count(), 0, `desk ${theme}: Undo bar closes after Undo`);
      await page.waitForTimeout(100);
      const extraStops = await page.evaluate(() => [...document.querySelectorAll(".floor-unblock-row")]
        .filter((row) => row.querySelector("button")?.textContent?.trim() === "Inspect" && row.getAttribute("tabindex") === "0")
        .map((row) => row.textContent?.slice(0, 30)));
      assert.deepEqual(extraStops, [], `desk ${theme}: Inspect rows must not add a duplicate row tab stop`);
      await context.close();
    }

    // 720x900: map either fits or shows visible +N more cue
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 720, height: 900 }, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents, `localStorage.setItem("vs.theme", "dark"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });
      await openClassic(page);
      await page.getByTestId("floor-map").waitFor({ state: "visible", timeout: 20_000 });
      const mapCheck = await page.evaluate(() => {
        const scroller = document.querySelector(".floor-map-scroll");
        const cue = document.querySelector('[data-testid="floor-map-more-cue"]');
        if (!scroller) return { ok: false, reason: "no scroller" };
        const overflows = scroller.scrollHeight > scroller.clientHeight + 2;
        const cueVisible = Boolean(cue && cue.getBoundingClientRect().height > 0 && getComputedStyle(cue).display !== "none");
        return { ok: !overflows || cueVisible, overflows, cueVisible, sh: scroller.scrollHeight, ch: scroller.clientHeight };
      });
      assert.equal(mapCheck.ok, true, `720px map must fit or show scroll cue: ${JSON.stringify(mapCheck)}`);
      await context.close();
    }

    // Phone 390x844 dark & light: >=44px targets, space between Inspect & Dismiss, done/left unclipped, no mid-card cut, contrast >=4.5:1
    for (const theme of ["dark", "light"]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: theme, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
        initScript: makeInitScript(fx.agents, `localStorage.setItem("vs.theme", ${JSON.stringify(theme)}); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });
      await page.getByRole("button", { name: /^Timeline$/ }).or(page.getByText("Timeline", { exact: true })).last().tap().catch(() => {});
      await openClassic(page);
      await page.getByTestId("floor-map").waitFor({ state: "visible", timeout: 20_000 });
      await openClassic(page);
    await page.getByTestId("floor-unblock").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(300);

      // Dismiss one row first? No, test initial targets + Inspect/Dismiss gap first
      const phoneButtons = await page.evaluate(() => {
        const small = [];
        for (const el of document.querySelectorAll(".floor-win button, .floor-win a, .floor-win [role=button]")) {
          if (el.classList.contains("floor-unblock-row") || el.classList.contains("floor-station")) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.height < 43.5) small.push(`${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24)}:${Math.round(r.width)}x${Math.round(r.height)}`);
        }
        const gaps = [];
        for (const row of document.querySelectorAll(".floor-unblock-row")) {
          const btns = [...row.querySelectorAll("button")].map((b) => ({ t: b.textContent?.trim(), r: b.getBoundingClientRect() })).filter((x) => x.r.width > 0);
          if (btns.length >= 2) {
            const gap = btns[1].r.left - btns[0].r.right;
            gaps.push({ a: btns[0].t, b: btns[1].t, gap: Math.round(gap) });
          }
        }
        return { small, gaps };
      });
      assert.deepEqual(phoneButtons.small, [], `phone ${theme}: buttons under 44px`);
      for (const g of phoneButtons.gaps) {
        assert.ok(g.gap >= 8, `phone ${theme}: gap between ${g.a} and ${g.b} too small: ${g.gap}px`);
      }

      // Check tile done/left is never truncated
      const tileTrunc = await page.evaluate(() => {
        const bad = [];
        for (const el of document.querySelectorAll(".floor-tile-status")) {
          if (!/done\s*·\s*\d+\s*left/.test(el.textContent || "")) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (el.scrollWidth > el.clientWidth + 1) bad.push(`${el.textContent}: ${el.scrollWidth}>${el.clientWidth}`);
        }
        return bad;
      });
      assert.deepEqual(tileTrunc, [], `phone ${theme}: done/left truncated`);

      // Check visible moving cards are NOT cut mid-card by .floor-work bottom
      const cutCards = await page.evaluate(() => {
        const work = document.querySelector(".floor-work");
        if (!work) return [];
        const wr = work.getBoundingClientRect();
        return [...document.querySelectorAll(".floor-moving .floor-station")]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.top < wr.bottom - 2 && r.bottom > wr.bottom + 2; })
          .map((el) => el.textContent?.slice(0, 30));
      });
      assert.deepEqual(cutCards, [], `phone ${theme}: moving card cut mid-card`);

      const phoneContrast = await measureContrast(page);
      assert.deepEqual(phoneContrast, [], `phone ${theme}: contrast failures: ${JSON.stringify(phoneContrast)}`);
      await context.close();
    }

    // L1: 6 real owner questions are NEVER tucked behind "+N more".
    {
      const qAgents = Array.from({ length: 6 }, (_, i) => ({
        id: `rn-q-${i}`,
        provider: "codex",
        title: `Ask ${i + 1}`,
        status: "idle",
        updatedAt: min(i + 1),
        cwd: `/workspace/${P}`,
        requiresAttention: true,
        attentionReason: "permission",
        labels: { team: P, lane: "dock", role: "worker", "needs-you": "pick", "needs-you-reason": `Owner question ${i + 1}`, feature: `Question ${i + 1}` },
      }));
      const qFx = {
        agents: [
          { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
          ...qAgents,
        ],
        runnerUp: true,
        schedulerFail: false,
        limits: { providers: [] },
        promisesPayload: { promises: [] },
        status: { ok: true, projects: { [P]: { waveNumber: 4 } }, work: [], promises: [], laneNext: {}, laneBlocked: {}, history: { generatedAt: now, units: [] } },
      };
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
        initScript: makeInitScript(qFx.agents, `localStorage.setItem("vs.theme", "dark"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(qFx)),
        url,
      });
      await openClassic(page);
    await page.getByTestId("floor-unblock").waitFor({ state: "visible", timeout: 20_000 });
      const qCount = await page.locator('.floor-unblock-row[data-testid^="floor-ub-"]').count();
      assert.equal(qCount, 6, "L1: all 6 real owner questions must be visible without expanding +N more");
      assert.equal(await page.getByTestId("floor-unblock-more").count(), 0, "L1: no +N more button should hide real owner questions");
      await context.close();
    }
  });
});

test("round 11 section 4 (1920x1080): compact single-piece card shows full feature name and stalled compact card shows reason", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.now();
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const bigDone = Array.from({ length: 73 }, (_, i) => ({
      workId: `r11-big-${i}`, project: P, lane: "dock", state: "done", nextAction: `Full Harbor Rewrite piece ${i + 1}`,
      publish: { state: "published", finishedAt: min(100 + i) },
    }));
    const r11Fx = {
      agents: [
        { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
        { id: "r11-ag-big", provider: "claude", title: "Builder", status: "running", cwd: `/workspace/${P}`, activeTurn: { turnId: "tb", startedAt: min(40) }, lastActivityAt: min(2), updatedAt: min(2), labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Port the tide tables", unit: "r11-big-73", feature: "Full Harbor Rewrite" } },
        { id: "r11-ag-stall-1", provider: "claude", title: "Builder", status: "running", cwd: `/workspace/${P}`, activeTurn: { turnId: "ts1", startedAt: min(95) }, lastActivityAt: min(95), updatedAt: min(95), labels: { team: P, lane: "dock", role: "worker", profile: "implement", unit: "r11-stall-1", feature: "Quiet Drift" } },
        { id: "r11-ag-stall-2", provider: "claude", title: "Builder", status: "running", cwd: `/workspace/${P}`, activeTurn: { turnId: "ts2", startedAt: min(85) }, lastActivityAt: min(85), updatedAt: min(85), labels: { team: P, lane: "dock", role: "worker", profile: "implement", unit: "r11-stall-2", feature: "Second Drift" } },
        { id: "r11-ag-active-3", provider: "claude", title: "Builder", status: "running", cwd: `/workspace/${P}`, activeTurn: { turnId: "ta3", startedAt: min(15) }, lastActivityAt: min(1), updatedAt: min(1), labels: { team: P, lane: "dock", role: "worker", profile: "implement", unit: "r11-act-3", feature: "Third Active" } },
        { id: "r11-ag-active-4", provider: "claude", title: "Builder", status: "running", cwd: `/workspace/${P}`, activeTurn: { turnId: "ta4", startedAt: min(12) }, lastActivityAt: min(1), updatedAt: min(1), labels: { team: P, lane: "dock", role: "worker", profile: "implement", unit: "r11-act-4", feature: "Fourth Active" } },
        { id: "r11-ag-active-5", provider: "claude", title: "Builder", status: "running", cwd: `/workspace/${P}`, activeTurn: { turnId: "ta5", startedAt: min(11) }, lastActivityAt: min(1), updatedAt: min(1), labels: { team: P, lane: "dock", role: "worker", profile: "implement", unit: "r11-act-5", feature: "Fifth Active" } },
        { id: "r11-ag-both", provider: "gemini", title: "Worker", status: "error", errorTurnId: "t-both", lastError: "Disk full on ledger", updatedAt: min(10), cwd: `/workspace/${P}`, labels: { team: P, lane: "dock", role: "worker", unit: "r11-both", feature: "Toll Ledger", "needs-you": "pick", "needs-you-reason": "Choose retry target A or B" } },
        { id: "r11-ag-q", provider: "codex", title: "Ask", status: "idle", updatedAt: min(5), cwd: `/workspace/${P}`, labels: { team: P, lane: "dock", role: "worker", unit: "r11-q-extra", feature: "Other Question", "needs-you": "pick", "needs-you-reason": "Pick color" } },
        { id: "r11-ag-q2", provider: "codex", title: "Ask 2", status: "idle", updatedAt: min(6), cwd: `/workspace/${P}`, labels: { team: P, lane: "dock", role: "worker", unit: "r11-q-extra-2", feature: "Other Question 2", "needs-you": "pick", "needs-you-reason": "Pick size" } },
      ],
      runnerUp: true,
      schedulerFail: false,
      limits: { providers: [] },
      promisesPayload: { promises: [] },
      status: {
        ok: true,
        projects: { [P]: { waveNumber: 4 } },
        work: [
          ...bigDone,
          { workId: "r11-big-73", project: P, lane: "dock", state: "active", nextAction: "Port the tide tables", dispatch: { attempts: [{ agentId: "r11-ag-big", ts: min(40) }] } },
          { workId: "r11-stall-1", project: P, lane: "dock", state: "active", nextAction: "Quiet Drift", dispatch: { attempts: [{ agentId: "r11-ag-stall-1", ts: min(95) }] } },
          { workId: "r11-stall-2", project: P, lane: "dock", state: "active", nextAction: "Second Drift", dispatch: { attempts: [{ agentId: "r11-ag-stall-2", ts: min(85) }] } },
          { workId: "r11-act-3", project: P, lane: "dock", state: "active", nextAction: "Third Active", dispatch: { attempts: [{ agentId: "r11-ag-active-3", ts: min(15) }] } },
          { workId: "r11-act-4", project: P, lane: "dock", state: "active", nextAction: "Fourth Active", dispatch: { attempts: [{ agentId: "r11-ag-active-4", ts: min(12) }] } },
          { workId: "r11-act-5", project: P, lane: "dock", state: "active", nextAction: "Fifth Active", dispatch: { attempts: [{ agentId: "r11-ag-active-5", ts: min(11) }] } },
          { workId: "r11-both", project: P, lane: "dock", state: "held", heldAt: min(12), nextAction: "Toll Ledger", dispatch: { attempts: [{ id: "att-both", agentId: "r11-ag-both", ts: min(10), outcome: "failed" }] } },
        ],
        promises: [],
        laneNext: {
          [`${P}/dock`]: [
            ...Array.from({ length: 73 }, (_, i) => ({ id: `r11-big-${i}`, status: "done", goal: `Full Harbor Rewrite piece ${i + 1}`, feature: "Full Harbor Rewrite", inRunningVersion: true })),
            { id: "r11-big-73", status: "running", goal: "Port the tide tables", feature: "Full Harbor Rewrite" },
            ...Array.from({ length: 102 }, (_, i) => ({ id: `r11-big-${i + 74}`, status: "todo", goal: `Full Harbor Rewrite piece ${i + 75}`, feature: "Full Harbor Rewrite" })),
            ...Array.from({ length: 30 }, (_, i) => ({ id: `r11-filler-${i}`, status: "todo", goal: `Harbor Filler ${i + 1}`, feature: `Harbor Filler ${i + 1}` })),
          ],
        },
        laneBlocked: {},
        history: {
          generatedAt: now,
          runningVersionState: "checked",
          units: Array.from({ length: 73 }, (_, i) => ({ unit: `r11-big-${i}`, feature: "Full Harbor Rewrite", landedAt: now - (100 + i) * 60_000, inRunningVersion: true })),
        },
      },
    };
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: makeInitScript(r11Fx.agents, `localStorage.setItem("vs.theme", "dark"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
      routeHandlers: routeListOnly(makeRoutes(r11Fx)),
      url,
    });
    await openClassic(page);
    await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
    const bigCard = page.locator('.floor-station').filter({ hasText: "Port the tide tables" }).first();
    await bigCard.waitFor({ state: "visible", timeout: 10_000 });
    const bigStep = bigCard.locator(".floor-st-step");
    const bigCheck = await bigStep.evaluate((el) => ({
      text: el.textContent?.trim() ?? "",
      title: el.getAttribute("title") ?? "",
      scrollW: el.scrollWidth,
      clientW: el.clientWidth,
    }));
    assert.equal(bigCheck.text, "Full Harbor Rewrite", "show the feature name without its backlog count");
    assert.match(bigCheck.title, /Full Harbor Rewrite/);
    assert.ok(bigCheck.scrollW <= bigCheck.clientW + 1, `feature name clipped: ${JSON.stringify(bigCheck)}`);

    const stallCard = page.locator('.floor-station').filter({ hasText: "Second Drift" }).first();
    await stallCard.waitFor({ state: "visible", timeout: 10_000 });
    const stallReason = stallCard.getByTestId("floor-st-reason");
    await stallReason.waitFor({ state: "visible", timeout: 5_000 });
    assert.ok((await stallReason.textContent())?.trim().length > 0, "stalled card must show reason");
    assert.ok((await stallReason.getAttribute("title"))?.trim().length > 0, "stalled card reason must have hover title");

    await context.close();
  });
});

test("round 14 M3: Undo brings back only what the latest Dismiss hid, not an earlier dismissed error", { skip, timeout: 60_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.now();
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const overlord = { id: "hw-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } };
    const compilerAgent = {
      id: "r14-m3-compile",
      provider: "claude",
      title: "Builder",
      status: "error",
      errorTurnId: "t-compile-1",
      lastError: "BUILD_FAILED: TypeScript compiler error in foo.ts",
      updatedAt: min(10),
      cwd: `/workspace/${P}`,
      labels: { team: P, lane: "dock", role: "worker", "vs.work-id": "r14-m3-u", unit: "r14-m3-u", feature: "Harbor Compiler" },
    };
    const fixtureAgent = {
      id: "r14-m3-fixture",
      provider: "codex",
      title: "Builder 2",
      status: "error",
      errorTurnId: "t-fixture-2",
      lastError: "Fixture mismatch while loading seed snapshot",
      updatedAt: min(2),
      cwd: `/workspace/${P}`,
      labels: { team: P, lane: "dock", role: "worker", "vs.work-id": "r14-m3-u", unit: "r14-m3-u", feature: "Harbor Compiler" },
    };
    const fx = {
      agents: [overlord, compilerAgent],
      runnerUp: true,
      schedulerFail: false,
      limits: { providers: [] },
      promisesPayload: { promises: [] },
      status: {
        ok: true,
        projects: { [P]: { waveNumber: 4 } },
        work: [{
          workId: "r14-m3-u",
          project: P,
          lane: "dock",
          state: "blocked",
          nextAction: "Harbor Compiler",
          dispatch: { attempts: [{ id: "att-r14-1", agentId: "r14-m3-compile", ts: min(10), outcome: "failed" }] },
        }],
        promises: [],
        laneNext: { [`${P}/dock`]: [{ id: "r14-m3-u", status: "blocked", goal: "Harbor Compiler", feature: "Harbor Compiler" }] },
        laneBlocked: {},
        history: { generatedAt: now, runningVersionState: "checked", units: [] },
      },
    };
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, `localStorage.setItem("vs.theme", "dark"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
      routeHandlers: routeListOnly(makeRoutes(fx)),
      url,
    });
    await openClassic(page);
    const row = page.locator(".floor-unblock-row").filter({ hasText: "Harbor Compiler" });
    await row.waitFor({ state: "visible", timeout: 20_000 });
    assert.match(await row.innerText(), /TypeScript compiler error/i);

    // Dismiss the compiler error.
    await row.getByRole("button", { name: /Dismiss/i }).click();
    await row.waitFor({ state: "hidden", timeout: 5_000 });

    // Add a second worker with a fixture mismatch so the row resurfaces with the new error.
    fx.agents = [overlord, compilerAgent, fixtureAgent];
    fx.status.work[0].dispatch.attempts.push({ id: "att-r14-2", agentId: "r14-m3-fixture", ts: min(2), outcome: "failed" });
    await page.evaluate((nextAgents) => {
      window.__floorPushRoster(nextAgents);
      window.dispatchEvent(new Event("vs:scheduler-changed"));
    }, fx.agents);
    await row.waitFor({ state: "visible", timeout: 10_000 });
    assert.match(await row.innerText(), /Fixture mismatch/i, "resurfaced row must show fixture mismatch");

    // Dismiss again, then click Undo: row must show Fixture mismatch, NOT the earlier compiler error.
    await row.getByRole("button", { name: /Dismiss/i }).click();
    await row.waitFor({ state: "hidden", timeout: 5_000 });
    await page.getByTestId("floor-undo-btn").click();
    await row.waitFor({ state: "visible", timeout: 5_000 });
    const afterUndoText = await row.innerText();
    assert.match(afterUndoText, /Fixture mismatch/i, `Undo must restore Fixture mismatch, got: ${afterUndoText}`);
    assert.doesNotMatch(afterUndoText, /TypeScript compiler error/i, `Undo must not restore earlier compiler error, got: ${afterUndoText}`);
    await context.close();
  });
});

test("round 16 M4 & L1: dismissing sole stopped row on quiet day keeps Restore at once, after 12s, and after reload with focus on Restore", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.now();
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const fx = {
      agents: [
        { id: "r16-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
        { id: "r16-stopped", provider: "claude", title: "Worker", status: "idle", cwd: `/home/u/.vibesquad/worktrees/${P}/r16-q`, updatedAt: min(12), labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Solo Quiet Stop" } },
      ],
      runnerUp: true,
      schedulerFail: false,
      limits: { providers: [] },
      promisesPayload: { promises: [] },
      status: {
        projects: { [P]: { project: P } },
        work: [{
          workId: "r16-solo-stop",
          project: P,
          lane: "dock",
          state: "parked",
          nextAction: "Solo Quiet Stop",
          blockReason: "PROMISE_UNAUTHORIZED · waiting for approval",
          checkpoints: [{ ts: min(10), summary: "wave unit needs-owner PROMISE_UNAUTHORIZED" }],
          dispatch: {
            status: "needs-owner",
            reason: "PROMISE_UNAUTHORIZED · waiting for approval",
            attempts: [{ id: "att-r16-1", agentId: "r16-stopped", ts: min(15), outcome: "failed" }],
          },
        }],
        promises: [],
        laneNext: {
          [`${P}/dock`]: [
            { id: "r16-next-1", status: "todo", goal: "Next Harbor Sign", feature: "Harbor Signs" },
          ],
        },
        laneBlocked: {},
        history: { generatedAt: now, runningVersionState: "checked", units: [] },
      },
    };
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, `localStorage.setItem("vs.theme", "dark"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");`),
      routeHandlers: routeListOnly(makeRoutes(fx)),
      url,
    });

    await openClassic(page);
    const stoppedRow = page.locator('.floor-unblock-row[data-testid^="floor-ub-"]').filter({ hasText: "Solo Quiet Stop" });
    await stoppedRow.waitFor({ state: "visible", timeout: 20_000 });
    const dismissBtn = stoppedRow.getByRole("button", { name: /Dismiss/i });
    await dismissBtn.focus();
    await page.evaluate(() => {
      window.__origRAF = window.requestAnimationFrame;
      window.__heldRAFs = [];
      window.requestAnimationFrame = (cb) => {
        window.__heldRAFs.push(cb);
        return window.__heldRAFs.length;
      };
    });
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => document.querySelector(".floor-win")?.getAttribute("data-quiet") === "true",
      null,
      { timeout: 5_000, polling: 20 },
    );

    const immediate = await page.evaluate(() => {
      const restoreEls = document.querySelectorAll('[data-testid="floor-unblock-restore"]');
      const active = document.activeElement;
      const work = document.querySelector(".floor-work");
      const out = {
        restoreCount: restoreEls.length,
        restoreText: restoreEls[0]?.textContent?.trim() ?? "",
        activeTestId: active?.getAttribute("data-testid") ?? "",
        activeTag: active?.tagName ?? "",
        workScrolls: work ? work.scrollHeight > work.clientHeight + 1 : false,
      };
      if (window.__origRAF) {
        window.requestAnimationFrame = window.__origRAF;
        const cbs = window.__heldRAFs ?? [];
        window.__heldRAFs = [];
        for (const cb of cbs) cb(performance.now());
      }
      return out;
    });
    assert.equal(immediate.restoreCount, 1, "quiet layout must render Restore exactly once");
    assert.equal(immediate.restoreText, "1 dismissed · Show");
    assert.equal(immediate.activeTestId, "floor-unblock-restore", `focus must land immediately on Restore (got ${JSON.stringify(immediate)})`);
    assert.equal(immediate.workScrolls, false, "quiet Restore bar must not push work area into scrolling at 1440x900");
    await maybeShot(page, "r16-m4-quiet-restore-1440x900.png");

    // Check 1920x1080 as well
    await page.setViewportSize({ width: 1920, height: 1080 });
    const scroll1920 = await page.evaluate(() => {
      const work = document.querySelector(".floor-work");
      return work ? work.scrollHeight > work.clientHeight + 1 : false;
    });
    assert.equal(scroll1920, false, "quiet Restore bar must not push work area into scrolling at 1920x1080");
    await maybeShot(page, "r16-m4-quiet-restore-1920x1080.png");
    await page.setViewportSize({ width: 1440, height: 900 });

    // Wait for the real 12-second Undo timer to expire; Restore must still be visible.
    await page.getByTestId("floor-undo-bar").waitFor({ state: "hidden", timeout: 16_000 });
    assert.equal(await page.getByTestId("floor-unblock-restore").count(), 1, "Restore must stay visible after 12s Undo expires");
    assert.equal(await page.getByTestId("floor-unblock-restore").isVisible(), true);

    // Reload: row stays hidden, Restore stays visible.
    await page.reload({ waitUntil: "domcontentloaded" });
    await openClassic(page);
    await page.getByTestId("floor-unblock-restore").waitFor({ state: "visible", timeout: 20_000 });
    assert.equal(await page.getByTestId("floor-unblock-restore").count(), 1);
    assert.equal(await stoppedRow.count(), 0, "dismissed row must stay hidden across reload");

    // Restore brings the row back.
    await page.getByTestId("floor-unblock-restore").click();
    await stoppedRow.waitFor({ state: "visible", timeout: 5_000 });
    assert.equal(await page.getByTestId("floor-unblock-restore").count(), 0);
    await context.close();
  });
});

test("round 20 M1: failed, unparsable, and timed-out scheduler polls mark verdicts stale, keep FAIL visible, and recover", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.now();
    const min = (m) => new Date(now - m * 60_000).toISOString();
    const msAgo = (m) => now - m * 60_000;
    const tipPass = "1111aaaa2222bbbb3333cccc4444dddd55551111";
    const tipFail = "2222aaaa2222bbbb3333cccc4444dddd55552222";
    const tipPart = "3333aaaa2222bbbb3333cccc4444dddd55553333";
    const fullRev = "rev-r20-ok";
    const fullVerdicts = {
      "r20-rv-pass": { line: `PASS 0/0/0 ${tipPass}`, at: msAgo(5), branch: "feat/r20-pass", unit: "r20-pass", profile: "Review" },
      "r20-rv-fail": { line: `FAIL 0/1/0 ${tipFail}`, at: msAgo(5), branch: "feat/r20-fail", unit: "r20-fail", profile: "Review" },
      "r20-rv-part": { line: `PASS 0/0/0 ${tipPart}`, at: msAgo(5), branch: "feat/r20-part-done", unit: "r20-part-done", profile: "Review" },
    };
    const fx = {
      agents: [
        { id: "r20-overlord", provider: "gemini", title: "Overlord", status: "idle", cwd: `/workspace/${P}`, labels: { team: P, lane: "hub", role: "lead" } },
        {
          id: "r20-rv-pass", provider: "codex", model: "gpt-6.2-sol", status: "idle",
          createdAt: min(20), lastPromptAt: min(5), updatedAt: min(5), lastMessage: `PASS 0/0/0 ${tipPass}`,
          labels: { team: P, lane: "dock", role: "worker", profile: "Review", unit: "r20-pass", "vs.review-branch": "feat/r20-pass", "vs.review-tip": tipPass, feature: "Ready Unit" },
        },
        {
          id: "r20-rv-fail", provider: "codex", model: "gpt-6.2-sol", status: "idle",
          createdAt: min(20), lastPromptAt: min(5), updatedAt: min(5), lastMessage: `FAIL 0/1/0 ${tipFail}`,
          labels: { team: P, lane: "dock", role: "worker", profile: "Review", unit: "r20-fail", "vs.review-branch": "feat/r20-fail", "vs.review-tip": tipFail, feature: "Fail Unit" },
        },
        {
          id: "r20-rv-part", provider: "codex", model: "gpt-6.2-sol", status: "idle",
          createdAt: min(20), lastPromptAt: min(5), updatedAt: min(5), lastMessage: `PASS 0/0/0 ${tipPart}`,
          labels: { team: P, lane: "dock", role: "worker", profile: "Review", unit: "r20-part-done", "vs.review-branch": "feat/r20-part-done", "vs.review-tip": tipPart, feature: "Partly Built" },
        },
      ],
      runnerUp: true,
      schedulerFail: false,
      limits: { providers: [] },
      promisesPayload: { promises: [] },
      status: {
        ok: true,
        projects: { [P]: { waveNumber: 4 } },
        work: [
          {
            workId: "r20-pass", project: P, lane: "dock", state: "done", nextAction: "Ready Unit",
            writerProvenance: [{ sha: tipPass, family: "gemini" }],
            dispatch: { branch: "feat/r20-pass", attempts: [{ profile: "Implement", agentId: "b-pass", outcome: "written", ts: min(25) }] },
          },
          {
            workId: "r20-fail", project: P, lane: "dock", state: "done", nextAction: "Fail Unit",
            writerProvenance: [{ sha: tipFail, family: "gemini" }],
            dispatch: { branch: "feat/r20-fail", attempts: [{ profile: "Implement", agentId: "b-fail", outcome: "written", ts: min(25) }] },
          },
          {
            workId: "r20-part-done", project: P, lane: "dock", state: "done", nextAction: "Partly Built",
            writerProvenance: [{ sha: tipPart, family: "gemini" }],
            dispatch: { branch: "feat/r20-part-done", attempts: [{ profile: "Implement", agentId: "b-part", outcome: "written", ts: min(25) }] },
          },
        ],
        promises: [],
        laneNext: {
          [`${P}/dock`]: [
            { id: "r20-pass", status: "done", goal: "Ready Unit", feature: "Ready Unit", branch: "feat/r20-pass", inRunningVersion: false },
            { id: "r20-fail", status: "done", goal: "Fail Unit", feature: "Fail Unit", branch: "feat/r20-fail", inRunningVersion: false },
            { id: "r20-part-done", status: "done", goal: "Built piece", feature: "Partly Built", branch: "feat/r20-part-done", inRunningVersion: false },
            { id: "r20-part-todo", status: "todo", goal: "Remaining piece", feature: "Partly Built", branch: "feat/r20-part-todo" },
          ],
        },
        laneBlocked: {},
        reviewVerdicts: fullVerdicts,
        reviewVerdictsRev: fullRev,
        history: {
          generatedAt: now,
          runningVersionState: "checked",
          units: [
            { unit: "r20-pass", feature: "Ready Unit", kind: "feature", writerStartAt: msAgo(60), lastEventAt: msAgo(10), builtAt: msAgo(10), landedAt: null, inRunningVersion: false },
            { unit: "r20-fail", feature: "Fail Unit", kind: "feature", writerStartAt: msAgo(60), lastEventAt: msAgo(10), builtAt: msAgo(10), landedAt: null, inRunningVersion: false },
            { unit: "r20-part-done", feature: "Partly Built", kind: "feature", writerStartAt: msAgo(60), lastEventAt: msAgo(10), builtAt: msAgo(10), landedAt: null, inRunningVersion: false },
          ],
        },
      },
    };

    let mode = "ok"; // "ok" | "match" | "503" | "badjson" | "hang"
    const routeHandlers = routeListOnly(makeRoutes(fx)).map(([pattern, handle]) => [
      pattern,
      String(pattern).includes("scheduler")
        ? async (route) => {
          if (mode === "503") return route.fulfill({ status: 503, json: { error: "unavailable" } });
          if (mode === "badjson") return route.fulfill({ status: 200, contentType: "application/json", body: "{not valid json" });
          if (mode === "hang") return; // Never answers; fetch timeout must abort it.
          if (mode === "match") {
            const reqRev = new URL(route.request().url()).searchParams.get("verdictsRev");
            if (reqRev === fullRev) {
              const { reviewVerdicts, ...rest } = fx.status;
              return route.fulfill({ json: { ...rest, reviewVerdictsRev: fullRev } });
            }
          }
          return handle(route);
        }
        : handle,
    ]);

    // Shorten AbortSignal.timeout only during the hanging-request check so healthy loads use the real 25s timeout.
    const timeoutShim = `
      window.__abortTimeouts = [];
      window.__shortenAbortTimeout = false;
      const origTimeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = function(ms) {
        window.__abortTimeouts.push(ms);
        if (!window.__shortenAbortTimeout) return origTimeout(ms);
        const ctrl = new AbortController();
        setTimeout(() => ctrl.abort(new DOMException("signal timed out", "TimeoutError")), 150);
        return ctrl.signal;
      };
    `;

    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, `localStorage.setItem("vs.theme", "dark"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor"); ${timeoutShim}`),
      routeHandlers,
      url,
    });

    const floor = page.getByTestId("floor-view");
    await floor.waitFor({ state: "visible", timeout: 20_000 });
    await openClassic(page);
    const readyChip = floor.locator("button.floor-fs-chip.is-rdy").filter({ hasText: "Ready Unit" });
    const partChip = floor.locator("button.floor-fs-chip.is-rdy").filter({ hasText: "Built piece" });
    const banner = page.getByTestId("floor-disconnected-banner");
    const poll = () => page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));

    await readyChip.waitFor({ state: "visible", timeout: 10_000 });
    await partChip.waitFor({ state: "visible", timeout: 10_000 });
    assert.match(await floor.innerText(), /Review failed/);

    const assertUnavailable = async (label) => {
      assert.equal(await readyChip.count(), 0, `${label}: Ready Unit must not show Ready`);
      assert.equal(await partChip.count(), 0, `${label}: Partly Built must not show Ready`);
      assert.match(await floor.innerText(), /Review failed/, `${label}: known FAIL must stay Review failed`);
      const readyTile = floor.locator(".floor-tile").filter({ hasText: "Ready Unit" }).first();
      await readyTile.click();
      const drawer = page.getByTestId("floor-inspector");
      await drawer.waitFor({ state: "visible", timeout: 5_000 });
      assert.match(await drawer.innerText(), /Review results unavailable right now/, `${label}: Ready Unit must explain review results unavailable`);
      await page.keyboard.press("Escape");
      const partTile = floor.locator(".floor-tile").filter({ hasText: "Partly Built" }).first();
      await partTile.click();
      await drawer.waitFor({ state: "visible", timeout: 5_000 });
      assert.match(await drawer.innerText(), /Review results unavailable right now/, `${label}: Partly Built must explain review results unavailable`);
      await page.keyboard.press("Escape");
    };

    // 1. HTTP 503 outage, then recovery via matching rev.
    mode = "503";
    await poll();
    await banner.waitFor({ state: "visible", timeout: 10_000 });
    await assertUnavailable("HTTP 503");

    mode = "match";
    await poll();
    await banner.waitFor({ state: "hidden", timeout: 10_000 });
    await readyChip.waitFor({ state: "visible", timeout: 5_000 });
    await partChip.waitFor({ state: "visible", timeout: 5_000 });
    assert.match(await floor.innerText(), /Review failed/);

    // 2. Unparsable reply (bad JSON), then recovery via full map.
    mode = "badjson";
    await poll();
    await banner.waitFor({ state: "visible", timeout: 10_000 });
    await assertUnavailable("bad JSON");

    mode = "ok";
    await poll();
    await banner.waitFor({ state: "hidden", timeout: 10_000 });
    await readyChip.waitFor({ state: "visible", timeout: 5_000 });
    await partChip.waitFor({ state: "visible", timeout: 5_000 });

    // 3. Request that never answers (shortened 25s AbortSignal.timeout), then recovery.
    mode = "hang";
    await page.evaluate(() => { window.__shortenAbortTimeout = true; });
    await poll();
    await banner.waitFor({ state: "visible", timeout: 10_000 });
    await page.evaluate(() => { window.__shortenAbortTimeout = false; });
    const abortTimeouts = await page.evaluate(() => window.__abortTimeouts);
    assert.ok(abortTimeouts.includes(25_000), `expected AbortSignal.timeout(25000), got ${JSON.stringify(abortTimeouts)}`);
    await assertUnavailable("hanging request");

    mode = "ok";
    await poll();
    await banner.waitFor({ state: "hidden", timeout: 10_000 });
    await readyChip.waitFor({ state: "visible", timeout: 5_000 });
    await partChip.waitFor({ state: "visible", timeout: 5_000 });
    assert.match(await floor.innerText(), /Review failed/);

    await context.close();
  });
});
