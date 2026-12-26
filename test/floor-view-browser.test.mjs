import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";
import { PROMISE_VIEW_KEY } from "../src/timelinePromiseLogic.ts";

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
      id: "prom-horn",
      title: "Fog Horn",
      detail: "Low-frequency harbor warning blast triggered automatically on thick mist.",
      order: 2,
      updatedAt: min(25),
      groups: [{ id: "g2", title: "Audio" }],
      parts: [
        { id: "fh-1", title: "Horn synth", groupId: "g2", image: null, pieces: [{ id: "p3", text: "Resonator", done: false }], ready: false, working: [] },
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
          })),
        },
      },
    };
  }

  // Normal / Disconnected active day with 12 features, 3 moving (1 rework r2, 1 checking), 1 needs-you, 1 failed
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

function makeInitScript(agents, extra = "") {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.theme", "dark");
    ${extra}
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
        }, 0);
      }
      close() {}
    };
  `;
}

function routeListOnly(routes) {
  return routes.filter(Array.isArray);
}

test("Floor view: switch, persist across reload, switch back, default unchanged, no page scroll, screenshots", { skip }, async (t) => {
  if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    // 1. Default unchanged (map when promises exist), switch to Floor, reload remembers, switch back
    {
      const fx = makeFixtures("normal");
      const routes = routeListOnly(makeRoutes(fx));
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
        initScript: makeInitScript(
          fx.agents,
          `if (!sessionStorage.getItem("__floor_init")) { sessionStorage.setItem("__floor_init", "1"); localStorage.removeItem(${JSON.stringify(PROMISE_VIEW_KEY)}); }`,
        ),
        routeHandlers: routes,
        url,
      });

      // Default stays Map
      page.on("pageerror", (err) => console.error("[floor-browser pageerror]", err.stack || err.message));
      page.on("console", (msg) => { if (msg.type() === "error") console.error("[floor-browser console.error]", msg.text()); });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.getByTestId("floor-view").count(), 0);

      // Switch to Floor
      await page.getByTestId("pv-switch-floor").click();
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY), "floor");
      assert.equal(await page.getByTestId("pv-switch-floor").getAttribute("aria-pressed"), "true");

      // Wait for account fuel & layout to settle
      await page.waitForTimeout(450);

      // Verify NO Try button inside Floor
      const tryCount = await page.getByTestId("floor-view").locator("button", { hasText: /^try$/i }).count();
      assert.equal(tryCount, 0, "No Try button on Floor");

      // Verify no page scroll at 1920x1080
      const scroll1920 = await page.evaluate(() => ({
        sh: document.documentElement.scrollHeight,
        ih: window.innerHeight,
        sw: document.documentElement.scrollWidth,
        iw: window.innerWidth,
      }));
      assert.ok(scroll1920.sh <= scroll1920.ih + 2, `1920x1080 vertical scroll: ${JSON.stringify(scroll1920)}`);
      assert.ok(scroll1920.sw <= scroll1920.iw + 2, `1920x1080 horizontal scroll: ${JSON.stringify(scroll1920)}`);

      // Screenshot 1920x1080 normal
      await maybeShot(page, "1920x1080_normal.png");

      // Clicking a map tile opens Inspector WITHOUT moving the map!
      const mapBefore = await page.getByTestId("floor-map").boundingBox();
      await page.locator('[data-testid^="floor-tile-"]').first().click();
      await page.getByTestId("floor-inspector").waitFor({ state: "visible" });
      const mapAfter = await page.getByTestId("floor-map").boundingBox();
      assert.equal(Math.round(mapBefore.y), Math.round(mapAfter.y), "Map Y unchanged when inspector opens");
      assert.equal(Math.round(mapBefore.width), Math.round(mapAfter.width), "Map width unchanged when inspector opens");
      assert.equal(Math.round(mapBefore.height), Math.round(mapAfter.height), "Map height unchanged when inspector opens");
      await maybeShot(page, "1920x1080_inspector.png");

      // Escape closes inspector; Feed opens and closes
      await page.keyboard.press("Escape");
      assert.equal(await page.getByTestId("floor-inspector").count(), 0);
      await page.getByTestId("floor-feed-toggle").click();
      await page.getByTestId("floor-feed-drawer").waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      assert.equal(await page.getByTestId("floor-feed-drawer").count(), 0);

      // Reload remembers Floor
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      assert.equal(await page.getByTestId("pv-switch-floor").getAttribute("aria-pressed"), "true");

      // Switch back to Map & Timeline
      await page.getByTestId("pv-switch-map").click();
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.evaluate((k) => localStorage.getItem(k), PROMISE_VIEW_KEY), "map");

      await context.close();
    }

    // 2. 3200x1800 normal
    {
      const fx = makeFixtures("normal");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 3200, height: 1800 }, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(450);
      const scroll3200 = await page.evaluate(() => ({
        sh: document.documentElement.scrollHeight,
        ih: window.innerHeight,
        sw: document.documentElement.scrollWidth,
        iw: window.innerWidth,
      }));
      assert.ok(scroll3200.sh <= scroll3200.ih + 2, `3200x1800 vertical scroll: ${JSON.stringify(scroll3200)}`);
      assert.ok(scroll3200.sw <= scroll3200.iw + 2, `3200x1800 horizontal scroll: ${JSON.stringify(scroll3200)}`);
      await maybeShot(page, "3200x1800_normal.png");
      await context.close();
    }

    // 3. Quiet day at 1920x1080 and 3200x1800
    for (const vp of [{ width: 1920, height: 1080 }, { width: 3200, height: 1800 }]) {
      const fx = makeFixtures("quiet");
      const { page, context } = await openPage({
        contextOptions: { viewport: vp, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("floor-approved").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.getByTestId("floor-unblock").count(), 0, "Unblock takes zero space when empty");
      await page.waitForTimeout(450);
      const sc = await page.evaluate(() => ({
        sh: document.documentElement.scrollHeight,
        ih: window.innerHeight,
        sw: document.documentElement.scrollWidth,
        iw: window.innerWidth,
      }));
      assert.ok(sc.sh <= sc.ih + 2, `${vp.width}x${vp.height} quiet vertical scroll: ${JSON.stringify(sc)}`);
      assert.ok(sc.sw <= sc.iw + 2, `${vp.width}x${vp.height} quiet horizontal scroll: ${JSON.stringify(sc)}`);
      await maybeShot(page, `${vp.width}x${vp.height}_quiet.png`);
      await context.close();
    }

    // 4. Disconnected state shot at 1920x1080
    {
      const fx = makeFixtures("disconnected");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents, `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor");`),
        routeHandlers: routeListOnly(makeRoutes(fx)),
        url,
      });
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("floor-disconnected-banner").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.getByTestId("floor-view").getAttribute("data-disconnected"), "true");
      await page.waitForTimeout(350);
      await maybeShot(page, "1920x1080_disconnected.png");
      await context.close();
    }
  });
});
