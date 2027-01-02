import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";
import { PROMISE_VIEW_KEY_V2 } from "../src/timelinePromiseLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const DIST_DIR = path.join(REPO_ROOT, "dist");
const DIST_FONTS_DIR = path.join(DIST_DIR, "fonts");
const SHOTS_DIR = process.env.FLOOR_SPLIT_SHOTS_DIR || "";

async function maybeShot(page, name) {
  if (!SHOTS_DIR) return;
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await page.evaluate(() => {
    const existing = document.getElementById("__vs-preview-fixture-badge");
    if (existing) existing.remove();
    const el = document.createElement("div");
    el.id = "__vs-preview-fixture-badge";
    el.textContent = "Preview — fixture data";
    const isNarrow = window.innerWidth <= 520;
    Object.assign(el.style, {
      position: "fixed",
      ...(isNarrow
        ? { top: "62px", right: "8px" }
        : { bottom: "10px", left: "10px" }),
      zIndex: "999999",
      padding: "4px 9px",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: "11px",
      fontWeight: "700",
      letterSpacing: "0.03em",
      color: "#1b1026",
      background: "#f6c85f",
      border: "1px solid #8a640d",
      borderRadius: "3px",
      boxShadow: "0 2px 8px rgba(0,0,0,0.45)",
      pointerEvents: "none",
    });
    document.body.appendChild(el);
  });
  await page.screenshot({ path: path.join(SHOTS_DIR, name), fullPage: false });
  await page.evaluate(() => {
    document.getElementById("__vs-preview-fixture-badge")?.remove();
  });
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
const TEAMS = [{
  id: P,
  name: "HarborWorks",
  color: "#4fd6cf",
  lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "dock", name: "Dock" }],
}];

function makeFixtures(mode) {
  const now = Date.now();
  const min = (m) => new Date(now - m * 60_000).toISOString();
  const msAgo = (m) => now - m * 60_000;
  const baseAgents = [{
    id: "hw-overlord",
    provider: "gemini",
    title: "Overlord",
    status: "idle",
    cwd: `/workspace/${P}`,
    labels: { team: P, lane: "hub", role: "lead" },
  }];
  const basePromises = [
    {
      id: "prom-crane",
      title: "Pier Crane",
      detail: "Smooth crate lifting with counterweight braking.",
      order: 1,
      updatedAt: min(10),
      groups: [{ id: "g1", title: "Rigging" }],
      parts: [
        { id: "pc-1", title: "Cable tension", groupId: "g1", image: null, features: ["Pier Crane"], pieces: [{ id: "p1", text: "Tension loop", done: true }], ready: true, working: [] },
        { id: "pc-2", title: "Boom swing", groupId: "g1", image: null, features: ["Pier Crane"], pieces: [{ id: "p2", text: "Swing stop", done: false }], ready: false, working: [{ agentId: "ag-mv-1", title: "Builder" }] },
      ],
    },
    {
      id: "prom-foghorn",
      title: "Fog Horn",
      detail: "Automatic harbor warning on thick mist.",
      order: 2,
      updatedAt: min(25),
      groups: [{ id: "g2", title: "Audio" }],
      parts: [
        { id: "fh-1", title: "Mist sensor", groupId: "g2", image: null, pieces: [{ id: "p3", text: "Humidity gate", done: false }], ready: false, working: [] },
      ],
    },
    {
      id: "prom-voice",
      title: "Harbor Radio Transcript",
      detail: "Transcribe VHF harbor radio logs into searchable shift notes.",
      order: 3,
      updatedAt: min(40),
      groups: [],
      parts: [
        { id: "hr-1", title: "Audio capture", groupId: null, image: null, pieces: [{ id: "p4", text: "Mic ring buffer", done: false }], ready: false, working: [] },
      ],
    },
  ];

  const base = {
    runnerUp: true,
    schedulerFail: false,
    limits: { providers: [] },
    promisesPayload: { ok: true, promises: basePromises, updatedAt: now },
  };

  if (mode === "quiet") {
    return {
      ...base,
      agents: baseAgents,
      status: {
        ok: true,
        projects: { [P]: { waveNumber: 1 } },
        work: [
          { workId: "u-done-1", project: P, lane: "dock", state: "done", nextAction: "Dock light calibration", publish: { state: "published", finishedAt: min(15) } },
          { workId: "u-done-2", project: P, lane: "dock", state: "done", nextAction: "Tide chart export", publish: { state: "published", finishedAt: min(45) } },
        ],
        promises: [],
        laneNext: {
          [`${P}/dock`]: [
            { id: "u-done-1", status: "done", goal: "Dock light calibration", feature: "Dock Lights" },
            { id: "u-done-2", status: "done", goal: "Tide chart export", feature: "Tide Chart" },
            { id: "u-q-1", status: "todo", goal: "Beacon lens polish", feature: "Beacon" },
          ],
        },
        history: {
          generatedAt: now,
          units: [
            { unit: "u-done-1", feature: "Dock Lights", kind: "feature", landedAt: msAgo(15), landedSha: "aaa1111", inRunningVersion: true },
            { unit: "u-done-2", feature: "Tide Chart", kind: "feature", landedAt: msAgo(45), landedSha: "bbb2222", inRunningVersion: true },
          ],
        },
      },
    };
  }

  if (mode === "inventory137") {
    const laneUnits = [];
    const histUnits = [];
    const work = [];
    for (let i = 0; i < 60; i++) {
      const id = `done-${i}`;
      laneUnits.push({ id, status: "done", goal: `Completed module ${i}`, feature: `Completed ${String(i).padStart(2, "0")}` });
      histUnits.push({ unit: id, feature: `Completed ${String(i).padStart(2, "0")}`, kind: "feature", landedAt: msAgo(10 + i * 5), landedSha: `d000${i.toString(16).padStart(3, "0")}`, inRunningVersion: true });
      work.push({ workId: id, project: P, lane: "dock", state: "done", nextAction: `Completed module ${i}`, publish: { state: "published", finishedAt: min(10 + i * 5) } });
    }
    for (let i = 0; i < 20; i++) {
      laneUnits.push({ id: `open-${i}`, status: "todo", goal: `Queued module ${i}`, feature: `Queued ${String(i).padStart(2, "0")}` });
    }
    for (let i = 0; i < 20; i++) {
      laneUnits.push({ id: `mx-a-${i}`, status: "done", goal: `Mixed done ${i}`, feature: `Mixed ${String(i).padStart(2, "0")}` });
      laneUnits.push({ id: `mx-b-${i}`, status: "todo", goal: `Mixed open ${i}`, feature: `Mixed ${String(i).padStart(2, "0")}` });
    }
    for (let i = 0; i < 17; i++) {
      laneUnits.push({ id: `hd-${i}`, status: "blocked", goal: `Held item ${i}`, feature: `Held ${String(i).padStart(2, "0")}` });
    }
    return {
      ...base,
      promisesPayload: { ok: true, promises: [], updatedAt: now },
      agents: baseAgents,
      status: {
        ok: true,
        projects: { [P]: { waveNumber: 2 } },
        work,
        promises: [],
        laneNext: { [`${P}/dock`]: laneUnits },
        history: { generatedAt: now, units: histUnits },
      },
    };
  }

  // busy / stale modes
  const agents = [
    ...baseAgents,
    {
      id: "ag-mv-1",
      provider: "gemini",
      model: "gemini-4-neon-medium",
      title: "Builder",
      status: "running",
      cwd: `/home/u/.vibesquad/worktrees/${P}/u-mv-1`,
      activeTurn: { turnId: "t-1", startedAt: min(6) },
      lastActivityAt: min(0.2),
      updatedAt: min(0.2),
      openToolName: "Edit",
      openToolSince: msAgo(1),
      lastMessage: "Calibrating boom swing counterweight curve",
      labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Boom swing calibration", unit: "u-mv-1", feature: "Pier Crane" },
    },
    {
      id: "ag-stall-1",
      provider: "claude",
      model: "claude-sonnet-4",
      title: "Builder",
      status: "running",
      cwd: `/home/u/.vibesquad/worktrees/${P}/u-stall-1`,
      activeTurn: { turnId: "t-2", startedAt: min(35) },
      lastActivityAt: min(24),
      updatedAt: min(24),
      openToolName: null,
      openToolSince: null,
      lastMessage: "Waiting for fixture output",
      labels: { team: P, lane: "dock", role: "worker", profile: "implement", job: "Tide gauge sync", unit: "u-stall-1", feature: "Tide Gauge" },
    },
    {
      id: "ag-ask-1",
      provider: "claude",
      title: "Builder",
      status: "idle",
      cwd: `/home/u/.vibesquad/worktrees/${P}/u-ask-1`,
      requiresAttention: true,
      lastMessage: "Drafted flat vs tiered toll options; waiting for approval before writing config.",
      pendingPermissions: [{
        id: "p-ask",
        name: "Bash",
        title: "Apply dock toll config",
        description: "Pick flat fee or tiered schedule for harbor berth entries",
        input: { command: "node scripts/set-toll-rule.mjs --mode tiered" },
      }],
      labels: { team: P, lane: "dock", role: "worker", job: "Harbor toll rule", unit: "u-ask-1", feature: "Harbor Toll" },
    },
    {
      id: "ag-fail-1",
      provider: "gemini",
      title: "Builder",
      status: "error",
      cwd: `/home/u/.vibesquad/worktrees/${P}/u-fail-1`,
      lastError: "Export script exited with code 1",
      labels: { team: P, lane: "dock", role: "worker", job: "Winch torque export", unit: "u-fail-1", feature: "Anchor Winch" },
    },
  ];
  const doneHistory = Array.from({ length: 14 }, (_, i) => ({
    id: `u-done-${i + 1}`,
    title: `Harbor Module ${String(i + 1).padStart(2, "0")}`,
    m: 12 + i * 25,
  }));

  return {
    ...base,
    schedulerFail: mode === "stale",
    runnerUp: mode !== "stale",
    agents,
    status: {
      ok: true,
      projects: { [P]: { waveNumber: 3 } },
      work: [
        { workId: "u-mv-1", project: P, lane: "dock", state: "running", nextAction: "Boom swing calibration", dispatch: { attempts: [{ agentId: "ag-mv-1", ts: min(6) }] } },
        { workId: "u-stall-1", project: P, lane: "dock", state: "running", nextAction: "Tide gauge sync", dispatch: { attempts: [{ agentId: "ag-stall-1", ts: min(35) }] } },
        { workId: "u-ask-1", project: P, lane: "dock", state: "needs-owner", nextAction: "Approve dock toll rule", blockReason: "Pick flat fee or tiered schedule for harbor berth entries" },
        { workId: "u-fail-1", project: P, lane: "dock", state: "blocked", nextAction: "Winch torque export", blockReason: "Export script exited with code 1" },
        { workId: "u-hold-1", project: P, lane: "dock", state: "parked", nextAction: "Dry dock drain schedule" },
        { workId: "u-built-1", project: P, lane: "dock", state: "done", nextAction: "Cargo latch check", publish: { state: "local", finishedAt: min(18) } },
        ...doneHistory.map(d => ({
          workId: d.id,
          project: P,
          lane: "dock",
          state: "done",
          nextAction: d.title,
          publish: { state: "published", finishedAt: min(d.m) },
        })),
      ],
      promises: [],
      laneNext: {
        [`${P}/dock`]: [
          { id: "u-mv-1", status: "running", goal: "Boom swing calibration", feature: "Pier Crane" },
          { id: "u-crane-done", status: "done", goal: "Cable tension loop", feature: "Pier Crane" },
          { id: "u-stall-1", status: "running", goal: "Tide gauge sync", feature: "Tide Gauge" },
          { id: "u-ask-1", status: "blocked", goal: "Approve dock toll rule", feature: "Harbor Toll" },
          { id: "u-fail-1", status: "blocked", goal: "Winch torque export", feature: "Anchor Winch" },
          { id: "u-hold-1", status: "blocked", goal: "Dry dock drain schedule", feature: "Dry Dock" },
          { id: "u-built-1", status: "done", goal: "Cargo latch check", feature: "Cargo Latch" },
          { id: "u-mixed-1", status: "done", goal: "Signal lamp housing", feature: "Signal Lamp" },
          { id: "u-mixed-2", status: "todo", goal: "Signal lamp wiring", feature: "Signal Lamp" },
          { id: "u-q-1", status: "todo", goal: "Fog horn mist sensor", feature: "Fog Horn" },
          ...doneHistory.map(d => ({ id: d.id, status: "done", goal: d.title, feature: d.title })),
        ],
      },
      history: {
        generatedAt: now,
        units: doneHistory.map((d, i) => ({
          unit: d.id,
          feature: d.title,
          kind: "feature",
          landedAt: msAgo(d.m),
          landedSha: `abc${i.toString(16).padStart(4, "0")}`,
          inRunningVersion: true,
        })),
      },
    },
  };
}

function makeRoutes(fx) {
  return [
    ["**/fonts/*.woff2", (r) => {
      const fname = path.basename(new URL(r.request().url()).pathname);
      const fpath = path.join(DIST_FONTS_DIR, fname);
      if (fs.existsSync(fpath)) return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
      return r.continue();
    }],
    ["**/api/teams", (r) => r.fulfill({ json: { teams: fx.teams ?? TEAMS, folders: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: (fx.teams ?? TEAMS).map(t => t.id) } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: fx.runnerUp } })],
    [/\/__vibesquad\/scheduler\/status(?:\?|$)/, (r) =>
      fx.schedulerFail
        ? r.fulfill({ status: 503, json: { error: "offline" } })
        : r.fulfill({ json: fx.status }),
    ],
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

function makeInitScript(agents) {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.theme", "dark");
    localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
        }, 0);
      }
      close() {}
    };
  `;
}

test("Floor history split browser matrix: busy, quiet, 137-item inventory, narrow/wide, stale, History restore & return position", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;

    // 1. Busy @ wide 1440x900
    {
      const fx = makeFixtures("busy");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents),
        routeHandlers: makeRoutes(fx),
        url,
      });
      page.on("pageerror", (err) => console.error("[floor-split pageerror]", err.stack || err.message));
      page.on("console", (msg) => { if (msg.type() === "error") console.error("[floor-split console.error]", msg.text()); });
      try {
        await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 10_000 });
      } catch (err) {
        const diag = await page.evaluate(() => ({
          url: location.href,
          testids: [...document.querySelectorAll("[data-testid]")].slice(0, 40).map((el) => el.getAttribute("data-testid")),
          text: (document.body?.innerText ?? "").slice(0, 400),
        }));
        console.error("[floor-split diag]", JSON.stringify(diag));
        throw err;
      }
      assert.equal(await page.getByTestId("floor-split-coming").isVisible(), true);
      assert.equal(await page.getByTestId("floor-split-recent").isVisible(), true);

      // No horizontal overflow
      const ov = await page.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        iw: window.innerWidth,
      }));
      assert.ok(ov.sw <= ov.iw + 2, `wide horizontal overflow: ${JSON.stringify(ov)}`);

      // Unplaced promise visible in Coming with who/age/order and no duplicate "Unplaced promise" text
      const comingText = await page.getByTestId("floor-split-coming").innerText();
      assert.match(comingText, /Harbor Radio Transcript/);
      assert.match(comingText, /Unassigned/);
      assert.match(comingText, /Order #/i);
      assert.match(comingText, /updated \d+/i);
      assert.doesNotMatch(comingText, /Unplaced promise/i, "redundant Unplaced promise line must be removed");

      // Header counts add up strictly; Now says "active"; Coming counts disjointly
      const headerCountsText = await page.getByTestId("floor-split-counts").innerText();
      const hdrMatch = headerCountsText.match(/(\d+)\s+open\s*=\s*(\d+)\s+now\s*·\s*(\d+)\s+coming(?:\s*·\s*(\d+)\s+to verify)?(?:\s*·\s*(\d+)\s+restored)?/);
      assert.ok(hdrMatch, `header counts must show open breakdown: ${headerCountsText}`);
      const [, hOpen, hNow, hComing, hVerify = "0", hRestored = "0"] = hdrMatch;
      assert.equal(Number(hNow) + Number(hComing) + Number(hVerify) + Number(hRestored), Number(hOpen), `header parts must add up: ${headerCountsText}`);
      const nowMeta = await page.getByTestId("floor-split-now-meta").innerText();
      assert.match(nowMeta, /active/i);
      assert.doesNotMatch(nowMeta, /current/i);
      const comingMeta = await page.getByTestId("floor-split-coming-meta").innerText();
      const cMatch = comingMeta.match(/(\d+)\s+queued\s*·\s*(\d+)\s+unplaced/);
      assert.ok(cMatch, `Coming meta must be disjoint: ${comingMeta}`);
      assert.equal(Number(cMatch[1]) + Number(cMatch[2]), Number(hComing), `Coming parts must equal Coming total: ${comingMeta}`);

      // True moving work sits visibly above the fold inside Now at 1440x900
      const nowBodyBox = await page.getByTestId("floor-split-now-body").boundingBox();
      const movingCardBox = await page.locator('[data-testid="floor-split-now"] [data-outcome-motion="moving"]').first().boundingBox();
      assert.ok(
        nowBodyBox && movingCardBox && movingCardBox.y >= nowBodyBox.y - 2 && movingCardBox.y + movingCardBox.height <= nowBodyBox.y + nowBodyBox.height + 4,
        `true moving work must be visible above fold: now=${JSON.stringify(nowBodyBox)} moving=${JSON.stringify(movingCardBox)}`,
      );

      // Copy (idea-4771): no generic "Finish current step" and no internal classification in Next
      const nowText = await page.getByTestId("floor-split-now").innerText();
      assert.doesNotMatch(nowText, /Finish current step/i);
      assert.doesNotMatch(nowText, /Contains both done and open\/held\/unknown/i);
      assert.doesNotMatch(nowText, /Next:.*kept out of History/i);
      const mixedCardText = await page.locator('[data-testid="floor-split-now"] [data-testid^="floor-oc-"]', { hasText: "MIXED" }).filter({ hasText: "Pier Crane" }).first().innerText();
      assert.match(mixedCardText, /Reason:.*some parts still open, so it stays on Floor/i);
      assert.doesNotMatch(mixedCardText, /\bNext:/i);

      // Held card must not read like a stall (card prefers plain tile title; raw goal moves to drawer)
      const heldCardText = await page.locator('[data-testid="floor-split-now"] li[data-testid^="floor-oc-"]', { hasText: "Dry Dock" }).first().innerText();
      assert.doesNotMatch(heldCardText, /Nobody has picked it up/i);

      // Recent outcomes strip sits visibly above the fold alongside Now + Coming at 1440x900
      const recentBox = await page.getByTestId("floor-split-recent").boundingBox();
      assert.ok(recentBox && recentBox.y + recentBox.height <= 902, `recent strip must fit above fold: ${JSON.stringify(recentBox)}`);
      const recentText = await page.getByTestId("floor-split-recent").innerText();
      assert.match(recentText, /\bLIVE\b/, "Recent uses consistent LIVE label");
      assert.doesNotMatch(recentText, /\bDONE\b/, "Recent must not conflict with History LIVE label");

      await maybeShot(page, "wide-busy.png");

      // Header jump links reveal hidden stalled / held cards inside Now without re-ranking moving below
      const stalledJump = page.getByTestId("floor-now-jump-stalled");
      const heldJump = page.getByTestId("floor-now-jump-held");
      assert.equal(await stalledJump.isVisible(), true, "Now header shows stalled jump link");
      assert.match(await stalledJump.innerText(), /1 stalled ↓/);
      assert.equal(await heldJump.isVisible(), true, "Now header shows held jump link");
      assert.match(await heldJump.innerText(), /1 held ↓/);
      await stalledJump.click();
      await page.waitForTimeout(450);
      const stalledCardBox = await page.locator('[data-testid="floor-split-now"] li[data-testid^="floor-oc-"]', { hasText: "Tide Gauge" }).first().boundingBox();
      const nowBodyAfterJump = await page.getByTestId("floor-split-now-body").boundingBox();
      assert.ok(
        nowBodyAfterJump && stalledCardBox && stalledCardBox.y >= nowBodyAfterJump.y - 2 && stalledCardBox.y + stalledCardBox.height <= nowBodyAfterJump.y + nowBodyAfterJump.height + 4,
        `stalled jump link must reveal stalled card inside Now: body=${JSON.stringify(nowBodyAfterJump)} card=${JSON.stringify(stalledCardBox)}`,
      );
      // Keyboard jumps (Enter and Space) on both stalled and held move focus to the target card
      const stalledCardTestId = await page.locator('[data-testid="floor-split-now"] li[data-testid^="floor-oc-"]', { hasText: "Tide Gauge" }).first().getAttribute("data-testid");
      const heldCardTestId = await page.locator('[data-testid="floor-split-now"] li[data-testid^="floor-oc-"]', { hasText: "Dry Dock" }).first().getAttribute("data-testid");
      assert.ok(stalledCardTestId && heldCardTestId, "target stalled and held cards have data-testid");
      for (const [label, btn, expectedTestId] of [
        ["stalled", stalledJump, stalledCardTestId],
        ["held", heldJump, heldCardTestId],
      ]) {
        for (const key of ["Enter", "Space"]) {
          await btn.focus();
          await page.keyboard.press(key);
          await page.waitForTimeout(100);
          const active = await page.evaluate(() => {
            const el = document.activeElement;
            const li = el?.closest('li[data-testid^="floor-oc-"]');
            return {
              cardTestId: li?.getAttribute("data-testid") ?? null,
              role: el?.getAttribute("role") ?? null,
              isCard: Boolean(el?.classList.contains("floor-oc-card")),
              drawerOpen: Boolean(document.querySelector('[data-testid="floor-split-drawer"]')),
            };
          });
          assert.equal(active.cardTestId, expectedTestId, `${key} on ${label} jump must focus target card (got ${JSON.stringify(active)})`);
          assert.equal(active.isCard, true, `${key} on ${label} jump must focus the card button (got ${JSON.stringify(active)})`);
          assert.equal(active.drawerOpen, false, `${key} on ${label} jump must not open the drawer`);
        }
      }
      // Scroll Now back to top before opening drawer shot
      await page.evaluate(() => {
        const el = document.querySelector('[data-testid="floor-split-now-body"]');
        if (el) el.scrollTop = 0;
      });
      await page.waitForTimeout(100);

      // Click-through permission ask drawer: starts below header so counts, Chat, and Other views remain visible
      const askCard = page.locator('[data-testid="floor-split-now"] li[data-testid^="floor-oc-"]', { hasText: "Harbor Toll" }).first();
      await askCard.click();
      await page.getByTestId("floor-split-drawer").waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await page.getByTestId("floor-split-drawer-scrim").isVisible(), true, "scrim covers content below drawer");
      const drawerBox = await page.getByTestId("floor-split-drawer").boundingBox();
      const bodyBox = await page.locator(".floor-body").boundingBox();
      const headBox = await page.locator(".floor-head").boundingBox();
      const countsBox = await page.getByTestId("floor-split-counts").boundingBox();
      const chatBtnBox = await page.getByTestId("floor-split-chat").boundingBox();
      assert.ok(drawerBox && bodyBox && drawerBox.height >= bodyBox.height - 4, `drawer should be full-height inside floor-body: drawer=${JSON.stringify(drawerBox)} body=${JSON.stringify(bodyBox)}`);
      assert.ok(drawerBox && headBox && drawerBox.y >= headBox.y + headBox.height - 2, `drawer must start below Floor header: drawer=${JSON.stringify(drawerBox)} head=${JSON.stringify(headBox)}`);
      assert.ok(drawerBox && countsBox && countsBox.y + countsBox.height <= drawerBox.y + 1, `header counts must stay above drawer: counts=${JSON.stringify(countsBox)} drawer=${JSON.stringify(drawerBox)}`);
      assert.ok(drawerBox && chatBtnBox && chatBtnBox.y + chatBtnBox.height <= drawerBox.y + 1, `Chat button must stay above drawer: chat=${JSON.stringify(chatBtnBox)} drawer=${JSON.stringify(drawerBox)}`);
      const drawerText = await page.getByTestId("floor-split-drawer").innerText();
      assert.doesNotMatch(drawerText, /No linked promise recorded/i);
      assert.doesNotMatch(drawerText, /Parts \(0\)/i);
      assert.doesNotMatch(drawerText, /Single item \(no sub-parts recorded\)/i);
      assert.doesNotMatch(drawerText, /1 permission request/i, "generic duplicate permission text removed");
      assert.match(drawerText, /Apply dock toll config/i, "actual requested action shown");
      assert.match(drawerText, /flat fee or tiered schedule/i, "reason shown");
      assert.match(drawerText, /Drafted flat vs tiered toll options/i, "distinct latest event shown");
      await maybeShot(page, "wide-drawer.png");
      await page.getByTestId("floor-split-drawer-close").click();
      assert.equal(await page.getByTestId("floor-split-drawer").count(), 0);

      // Click-through linked promise drawer: Promise -> Parts -> Evidence drill-through
      const promiseCard = page.locator('[data-testid="floor-split-now"] li[data-testid^="floor-oc-"]', { hasText: "Boom swing" }).first();
      await promiseCard.click();
      await page.getByTestId("floor-split-drawer").waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await page.getByTestId("floor-split-chain-promise").isVisible(), true, "linked promise visible");
      assert.equal(await page.getByTestId("floor-split-chain-parts").isVisible(), true, "parts visible");
      const promiseDrawerText = await page.getByTestId("floor-split-drawer").innerText();
      assert.match(promiseDrawerText, /Pier Crane/);
      assert.match(promiseDrawerText, /Cable tension/);
      assert.match(promiseDrawerText, /Boom swing/);
      await maybeShot(page, "wide-drawer-promise.png");
      await page.getByTestId("floor-split-drawer-close").click();
      assert.equal(await page.getByTestId("floor-split-drawer").count(), 0);

      // Navigate to History -> verify mixed/held/open excluded -> search -> restore -> return position
      await page.getByTestId("floor-open-history").click();
      await page.getByTestId("floor-split-history").waitFor({ state: "visible", timeout: 5_000 });
      const histText = await page.getByTestId("floor-split-history").innerText();
      assert.doesNotMatch(histText, /Signal Lamp/i, "mixed group must not enter History");
      assert.doesNotMatch(histText, /Dry Dock/i, "held group must not enter History");
      assert.doesNotMatch(histText, /Harbor Radio Transcript/i, "unplaced promise must not enter History");
      assert.doesNotMatch(histText, /Confirmed live/i, "History uses consistent LIVE label without duplicating Confirmed live");
      await maybeShot(page, "wide-history.png");

      // Search & Restore one confirmed item
      await page.getByTestId("floor-history-search").fill("Module 01");
      assert.match(await page.getByTestId("floor-history-count").innerText(), /^1 of /);
      const restoreBtn = page.locator('[data-testid^="floor-history-restore-"]').first();
      await restoreBtn.click();
      assert.match(await page.getByTestId("floor-history-count").innerText(), /^0 of /);

      // Return to Floor via return bar
      await page.getByTestId("floor-split-return-btn").click();
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 5_000 });
      assert.match(await page.getByTestId("floor-split-recent").innerText(), /RESTORED/);

      // Scroll return position preserved when revisiting History
      await page.getByTestId("floor-page-history").click();
      await page.getByTestId("floor-split-history").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("floor-history-search").fill("");
      const setRes = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="floor-split-history"]');
        if (!el) return { scrollable: false, top: -1 };
        const max = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = Math.min(120, max);
        el.dispatchEvent(new Event("scroll"));
        return { scrollable: max > 0, top: el.scrollTop };
      });
      await page.waitForTimeout(80);
      await page.getByTestId("floor-page-split").click();
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("floor-page-history").click();
      await page.getByTestId("floor-split-history").waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(80);
      const restoredTop = await page.evaluate(() => document.querySelector('[data-testid="floor-split-history"]')?.scrollTop ?? -1);
      if (setRes.scrollable) {
        assert.ok(restoredTop >= setRes.top - 2 && restoredTop > 0, `expected restored scrollTop ~${setRes.top}, got ${restoredTop}`);
      } else {
        assert.equal(restoredTop, 0);
      }

      // Classic & Map remain reachable
      await page.getByTestId("floor-page-classic").click();
      await page.getByTestId("floor-map").waitFor({ state: "visible", timeout: 5_000 });
      await page.getByTestId("floor-page-split").click();
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 5_000 });
      await context.close();
    }

    // 2. Narrow @ 412x844 (stacks cleanly, zero horizontal overflow, chat retained)
    {
      const fx = makeFixtures("busy");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 412, height: 844 }, colorScheme: "dark", isMobile: true, hasTouch: true },
        initScript: makeInitScript(fx.agents),
        routeHandlers: makeRoutes(fx),
        url: `${baseUrl}/?team=${P}`,
      });
      await page.getByRole("tab", { name: "Timeline", exact: true }).click();
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 20_000 });
      const ov = await page.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        iw: window.innerWidth,
      }));
      assert.ok(ov.sw <= ov.iw + 2, `narrow horizontal overflow: ${JSON.stringify(ov)}`);
      // Narrow header: no duplicate "Floor" buttons, clean title, jump row present
      assert.equal(await page.getByTestId("pv-switch-floor").isVisible(), false, "duplicate Floor button hidden on split");
      assert.equal((await page.getByTestId("floor-title").innerText()).trim().toUpperCase(), "HARBORWORKS");
      assert.equal(await page.getByTestId("floor-split-jump-row").isVisible(), true, "narrow jump row visible");
      await maybeShot(page, "narrow-busy.png");
      // Chat remains reachable on narrow
      const chatBtn = page.getByTestId("floor-split-chat");
      if (await chatBtn.count()) {
        assert.equal(await chatBtn.isVisible(), true);
      }
      await context.close();
    }

    // 3. Quiet @ wide 1440x900
    {
      const fx = makeFixtures("quiet");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents),
        routeHandlers: makeRoutes(fx),
        url,
      });
      await page.getByTestId("floor-split-now-empty").waitFor({ state: "visible", timeout: 20_000 });
      await maybeShot(page, "wide-quiet.png");
      await context.close();
    }

    // 4. Stale/disconnected @ wide 1440x900
    {
      const fx = makeFixtures("stale");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents),
        routeHandlers: makeRoutes(fx),
        url,
      });
      await page.getByTestId("floor-disconnected-banner").waitFor({ state: "visible", timeout: 20_000 });
      const movingCount = await page.locator('[data-outcome-motion="moving"]').count();
      assert.equal(movingCount, 0, "stale/disconnected mode must never show moving motion");
      assert.match(await page.getByTestId("floor-split-recent-title").innerText(), /unknown/i, "stale Recent shows unknown not 0");
      assert.equal((await page.getByTestId("floor-page-history-count").innerText()).trim(), "?", "stale History tab shows ? not 0");
      assert.match(await page.getByTestId("floor-split-coming").innerText(), /STALE/, "stale mark visibly labeled");
      const staleNowBox = await page.getByTestId("floor-split-now").boundingBox();
      assert.ok(staleNowBox && staleNowBox.height <= 120, `empty stale Now column must stay compact: ${JSON.stringify(staleNowBox)}`);
      const staleComingMore = await page.getByTestId("floor-split-coming-more").count();
      assert.equal(staleComingMore, 0, "stale Coming cards must stay visible, not collapse under more cue");
      await maybeShot(page, "wide-stale.png");
      await context.close();
    }

    // 5. 137-item inventory counts current separately from All
    {
      const fx = makeFixtures("inventory137");
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents),
        routeHandlers: makeRoutes(fx),
        url,
      });
      await page.getByTestId("floor-page-all").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("floor-page-all").click();
      await page.getByTestId("floor-all-count").waitFor({ state: "visible", timeout: 5_000 });
      const txt = await page.getByTestId("floor-all-count").innerText();
      assert.match(txt, /137 All/);
      assert.match(txt, /77 open/);
      assert.match(txt, /60 History/);
      await context.close();
    }

    // 6. R4 checks: proposals unavailable (409) shows unknown ("—" / not loaded), blocked/held/superseded jumps,
    //    and keyboard jump triggers :focus-visible in dark and light themes
    {
      const baseFx = makeFixtures("busy");
      const r4Fx = {
        ...baseFx,
        agents: [
          ...baseFx.agents,
        ],
        status: {
          ...baseFx.status,
          work: [
            ...baseFx.status.work,
            { workId: "u-blk-r4", project: P, lane: "dock", state: "blocked", blockReason: "status blocked", nextAction: "Dock valve timing" },
            { workId: "u-sup-r4", project: P, lane: "dock", state: "blocked", superseded: true, blockReason: "SUPERSEDED by u-blk-r4", nextAction: "SUPERSEDED: Old valve timing" },
          ],
          laneNext: {
            [`${P}/dock`]: [
              ...baseFx.status.laneNext[`${P}/dock`],
              { id: "u-blk-r4", status: "blocked", goal: "Dock valve timing", feature: "Dock Valve" },
              { id: "u-sup-r4", status: "blocked", goal: "SUPERSEDED: Old valve timing", feature: "Old Valve" },
            ],
          },
        },
      };
      const r4Routes = makeRoutes(r4Fx).map(([pat, handler]) => {
        if (String(pat).includes("proposals")) {
          return [pat, (r) => r.fulfill({ status: 409, json: { ok: false, error: "proposals unavailable" } })];
        }
        return [pat, handler];
      });

      for (const theme of ["dark", "light"]) {
        const { page, context } = await openPage({
          contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: theme },
          initScript: makeInitScript(r4Fx.agents).replace('"dark"', JSON.stringify(theme)),
          routeHandlers: r4Routes,
          url,
        });
        await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 20_000 });
        await page.getByTestId("floor-split-proposals-status").waitFor({ state: "visible", timeout: 10_000 });
        await page.getByTestId("floor-now-jump-blocked").waitFor({ state: "visible", timeout: 10_000 });
        // Proposals unavailable shows "—" / not loaded, never "0 proposals"
        const comingMeta = await page.getByTestId("floor-split-coming-meta").innerText();
        assert.match(comingMeta, /proposals\s+—/i, `${theme}: Coming meta must show unknown proposals`);
        assert.doesNotMatch(comingMeta, /\b0\s+proposals\b/i);
        const propBanner = await page.getByTestId("floor-split-proposals-status").innerText();
        assert.match(propBanner, /—.*not loaded/i, `${theme}: proposals status must show unknown`);
        const propPill = await page.getByTestId("floor-split-proposals-pill").innerText();
        assert.match(propPill, /proposals\s+—/i);

        // Separate state jump counts rendered
        assert.equal(await page.getByTestId("floor-now-jump-failed").isVisible(), true);
        assert.equal(await page.getByTestId("floor-now-jump-stalled").isVisible(), true);
        assert.equal(await page.getByTestId("floor-now-jump-held").isVisible(), true);
        assert.equal(await page.getByTestId("floor-now-jump-blocked").isVisible(), true);

        // Keyboard jump applies visible :focus-visible outline style to target card
        const blkBtn = page.getByTestId("floor-now-jump-blocked");
        await blkBtn.focus();
        await page.keyboard.press("Enter");
        await page.waitForTimeout(100);
        const focusInfo = await page.evaluate(() => {
          const el = document.activeElement;
          const style = el ? getComputedStyle(el) : null;
          return {
            isCard: Boolean(el?.classList.contains("floor-oc-card")),
            matchesFocusVisible: Boolean(el?.matches(":focus-visible")),
            outlineStyle: style?.outlineStyle ?? "",
            outlineWidth: style?.outlineWidth ?? "",
            outlineColor: style?.outlineColor ?? "",
          };
        });
        assert.equal(focusInfo.isCard, true, `${theme}: focus lands on card button`);
        assert.equal(focusInfo.matchesFocusVisible, true, `${theme}: focused card matches :focus-visible`);
        assert.notEqual(focusInfo.outlineStyle, "none", `${theme}: focus-visible outline must be visible`);
        assert.equal(focusInfo.outlineWidth, "2px", `${theme}: focus-visible outline width`);
        await context.close();
      }
    }

    // 7. R4 0-moving & raw-goal-in-drawer check
    {
      const baseFx = makeFixtures("busy");
      const rawGoal = "Fix dock valve timing transition when harbor scheduler refreshes overnight";
      const zeroMoveFx = {
        ...baseFx,
        agents: [baseFx.agents[0]],
        promisesPayload: {
          ok: true,
          updatedAt: Date.now(),
          promises: [{
            id: "prom-valve",
            title: "Dock Valve",
            detail: "Valve timing",
            order: 1,
            updatedAt: new Date().toISOString(),
            groups: [],
            parts: [{ id: "part-valve", title: "Valve timing", groupId: null, features: ["Dock Valve"], pieces: [{ id: "pv-1", text: "Timing", done: false }], ready: false, working: [] }],
          }],
        },
        status: {
          ok: true,
          projects: { [P]: { waveNumber: 4 } },
          work: [{ workId: "u-valve-1", project: P, lane: "dock", state: "blocked", blockReason: "status blocked", nextAction: rawGoal }],
          promises: [],
          laneNext: {
            [`${P}/dock`]: [{ id: "u-valve-1", status: "blocked", goal: rawGoal, feature: "Dock Valve" }],
          },
          history: { generatedAt: Date.now(), units: [] },
        },
      };
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: makeInitScript(zeroMoveFx.agents),
        routeHandlers: makeRoutes(zeroMoveFx),
        url,
      });
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 20_000 });
      const card = page.locator('[data-testid="floor-split-now"] .floor-oc-card').first();
      await card.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.locator('[data-outcome-motion="moving"]').count(), 0, "0 moving cards rendered");
      const nowMeta = await page.getByTestId("floor-split-now-meta").innerText();
      assert.doesNotMatch(nowMeta, /0 moving/i, "0 moving section/count omitted cleanly");
      assert.match(nowMeta, /blocked/i);
      await card.click();
      await page.getByTestId("floor-split-drawer").waitFor({ state: "visible", timeout: 5_000 });
      const drawerText = await page.getByTestId("floor-split-drawer").innerText();
      assert.match(drawerText, /Valve timing/i, "plain title shown in drawer");
      assert.match(drawerText, /Raw goal/i, "raw goal section shown in drawer when distinct from plain title");
      await context.close();
    }

    // 8. R4c leftovers: (a) no literal "Failed" on BLOCKED/HELD/SUPERSEDED cards,
    //    (b) narrow view hides raw goal in .floor-oc-change (drawer only),
    //    (c) single Retry Rule card when same ask identity shares rowKey+scope;
    //        separate cards when ask IDs differ.
    {
      const baseFx = makeFixtures("busy");
      const rawGoal = "Fix ballast valve alarm state transition when harbor scheduler refreshes overnight after sleep cycle 10";
      const r4cFx = {
        ...baseFx,
        agents: [
          baseFx.agents[0],
          {
            id: "ag-ls-ask",
            provider: "claude",
            title: "Builder",
            status: "idle",
            cwd: `/home/u/.vibesquad/worktrees/${P}/ls-ask`,
            requiresAttention: true,
            lastMessage: "Paused for owner decision on retry window.",
            pendingPermissions: [{ id: "p-ls", name: "Bash", title: "Apply retry rule", description: "Choose 5s or 15s backoff" }],
            labels: { team: P, lane: "dock", role: "worker", job: "Retry window rule", unit: "ls-ask", feature: "Retry Rule" },
          },
        ],
        promisesPayload: {
          ok: true,
          updatedAt: Date.now(),
          promises: [{
            id: "prom-ls-raw-11",
            title: "Feature Ballast valve alarm",
            detail: "Synthetic promise for Ballast valve alarm",
            order: 1,
            updatedAt: new Date().toISOString(),
            groups: [],
            parts: [{ id: "part-ls-raw-11", title: "Ballast valve alarm", groupId: null, features: ["Feature Ballast valve alarm"], pieces: [{ id: "pc-11", text: "Ballast valve alarm", done: false }], ready: false, working: [] }],
          }],
        },
        status: {
          ok: true,
          projects: { [P]: { waveNumber: 4 } },
          work: [
            { workId: "ls-raw-11", project: P, lane: "dock", state: "blocked", blockReason: "status blocked", nextAction: rawGoal },
            { workId: "ls-blk-25", project: P, lane: "dock", state: "blocked", blockReason: "status blocked", nextAction: "Anchor chain gauge" },
            { workId: "ls-ask", project: P, lane: "dock", state: "needs-owner", nextAction: "Approve retry window rule" },
          ],
          promises: [],
          laneNext: {
            [`${P}/dock`]: [
              { id: "ls-raw-11", status: "blocked", goal: rawGoal, feature: "Feature Ballast valve alarm" },
              { id: "ls-blk-25", status: "blocked", goal: "Anchor chain gauge", feature: "Anchor chain gauge" },
            ],
          },
          history: { generatedAt: Date.now(), units: [] },
        },
      };
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: "dark", isMobile: true, hasTouch: true },
        initScript: makeInitScript(r4cFx.agents),
        routeHandlers: makeRoutes(r4cFx),
        url: `${baseUrl}/?team=${P}`,
      });
      await page.getByRole("tab", { name: "Timeline", exact: true }).click();
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(150);

      // (c) Single Retry Rule card in NEEDS YOUR ANSWER
      const askCards = page.locator('[data-testid="floor-split-owner-asks"] li[data-testid^="floor-oc-"]');
      assert.equal(await askCards.count(), 1, "duplicate Retry Rule ask must merge into 1 card");
      assert.match(await askCards.first().innerText(), /Retry Rule/);

      // (a) BLOCKED card must not show literal "Failed" in .floor-oc-meta or .floor-oc-change
      const blkCard = page.getByTestId("floor-oc-work:ls-blk-25");
      assert.equal(await blkCard.count(), 1);
      assert.doesNotMatch(await blkCard.innerText(), /\bfailed\b/i, "BLOCKED card must not show literal Failed");

      // (b) Narrow view hides raw goal in .floor-oc-change, keeps it in the drawer
      const rawCard = page.getByTestId("floor-oc-work:ls-raw-11");
      assert.equal(await rawCard.count(), 1);
      const rawChangeCount = await rawCard.locator(".floor-oc-change").count();
      if (rawChangeCount > 0) {
        assert.doesNotMatch(await rawCard.locator(".floor-oc-change").innerText(), /sleep cycle 10/i, "narrow .floor-oc-change must not show raw goal");
      }
      assert.doesNotMatch(await rawCard.innerText(), /sleep cycle 10/i, "narrow card must not show raw goal");
      await rawCard.locator('.floor-oc-card[role="button"]').click();
      await page.getByTestId("floor-split-drawer").waitFor({ state: "visible", timeout: 5_000 });
      const rawDrawerText = await page.getByTestId("floor-split-drawer").innerText();
      assert.match(rawDrawerText, /Raw goal/i);
      assert.match(rawDrawerText, /sleep cycle 10/i, "full raw goal stays in the drawer");
      await context.close();
    }

    // 9. R4c (c) keep-apart in browser: two different permission ask IDs stay separate
    {
      const baseFx = makeFixtures("busy");
      const diffAskFx = {
        ...baseFx,
        agents: [
          baseFx.agents[0],
          {
            id: "ag-ask-one",
            provider: "claude",
            title: "Builder A",
            status: "idle",
            cwd: `/home/u/.vibesquad/worktrees/${P}/ask-one`,
            requiresAttention: true,
            pendingPermissions: [{ id: "p-one", name: "Bash", title: "Approve alpha rule", description: "Alpha" }],
            labels: { team: P, lane: "dock", role: "worker", job: "Alpha rule", unit: "ask-one", feature: "Alpha Rule" },
          },
          {
            id: "ag-ask-two",
            provider: "claude",
            title: "Builder B",
            status: "idle",
            cwd: `/home/u/.vibesquad/worktrees/${P}/ask-two`,
            requiresAttention: true,
            pendingPermissions: [{ id: "p-two", name: "Bash", title: "Approve beta rule", description: "Beta" }],
            labels: { team: P, lane: "dock", role: "worker", job: "Beta rule", unit: "ask-two", feature: "Beta Rule" },
          },
        ],
        status: {
          ok: true,
          projects: { [P]: { waveNumber: 4 } },
          work: [],
          promises: [],
          laneNext: { [`${P}/dock`]: [] },
          history: { generatedAt: Date.now(), units: [] },
        },
      };
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: makeInitScript(diffAskFx.agents),
        routeHandlers: makeRoutes(diffAskFx),
        url,
      });
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 20_000 });
      const askCards = page.locator('[data-testid="floor-split-owner-asks"] li[data-testid^="floor-oc-"]');
      assert.equal(await askCards.count(), 2, "two distinct permission asks must stay separate (2 cards, not 4)");
      await context.close();
    }

    // 10. Old->new scheduler payload recovery in live FloorView (Split + Classic):
    // Promise rows start Unknown on old payload lacking unitIds, recover cleanly on fresh payload without stale Unknown,
    // while empty/shared links stay Unknown and unrelated rows stay accurate.
    {
      const baseFx = makeFixtures("busy");
      const nowMs = Date.now();
      const baseStatus = {
        ok: true,
        projects: { [P]: { waveNumber: 4 } },
        work: [
          {
            workId: "wrk-mv", project: P, lane: "dock", state: "active", nextAction: "Active crane",
            dispatch: { attempts: [{ agentId: "ag-mv-1", ts: new Date(nowMs - 60_000).toISOString() }] },
          },
          { workId: "wrk-held", project: P, lane: "dock", promiseRef: "proposal:p-held", authRevision: 1, state: "queued" },
          { workId: "wrk-ready", project: P, lane: "dock", promiseRef: "proposal:p-ready", authRevision: 1, state: "queued" },
          { workId: "wrk-share-a", project: P, lane: "dock", promiseRef: "proposal:p-share-a", authRevision: 1, state: "queued" },
          { workId: "wrk-share-b", project: P, lane: "dock", promiseRef: "proposal:p-share-b", authRevision: 1, state: "queued" },
        ],
        laneNext: {
          [`${P}/dock`]: [
            { id: "u-held", status: "todo", goal: "Held promise unit", hold: true },
            { id: "u-ready", status: "todo", goal: "Ready promise unit" },
            { id: "u-shared", status: "todo", goal: "Shared unit" },
            { id: "u-unrel-ready", status: "todo", goal: "Unrelated ready unit" },
          ],
        },
        history: { generatedAt: nowMs, units: [] },
      };
      const oldStatus = {
        ...baseStatus,
        promises: [
          { project: P, lane: "dock", proposalId: "p-held", title: "Scoped Held", revision: 1, state: "in-progress", workIds: ["wrk-held"] },
          { project: P, lane: "dock", proposalId: "p-ready", title: "Scoped Open", revision: 1, state: "in-progress", workIds: ["wrk-ready"] },
          { project: P, lane: "dock", proposalId: "p-empty", title: "Empty Link", revision: 1, state: "awaiting-start", workIds: [] },
          { project: P, lane: "dock", proposalId: "p-share-a", title: "Shared A", revision: 1, state: "in-progress", workIds: ["wrk-share-a"] },
          { project: P, lane: "dock", proposalId: "p-share-b", title: "Shared B", revision: 1, state: "in-progress", workIds: ["wrk-share-b"] },
        ],
      };
      const newStatus = {
        ...baseStatus,
        promises: [
          { project: P, lane: "dock", proposalId: "p-held", title: "Scoped Held", revision: 1, state: "in-progress", workIds: ["wrk-held"], unitIds: ["u-held"] },
          { project: P, lane: "dock", proposalId: "p-ready", title: "Scoped Open", revision: 1, state: "in-progress", workIds: ["wrk-ready"], unitIds: ["u-ready"] },
          { project: P, lane: "dock", proposalId: "p-empty", title: "Empty Link", revision: 1, state: "awaiting-start", workIds: [], unitIds: [] },
          { project: P, lane: "dock", proposalId: "p-share-a", title: "Shared A", revision: 1, state: "in-progress", workIds: ["wrk-share-a"], unitIds: ["u-shared"] },
          { project: P, lane: "dock", proposalId: "p-share-b", title: "Shared B", revision: 1, state: "in-progress", workIds: ["wrk-share-b"], unitIds: ["u-shared"] },
        ],
      };
      const compatFx = { ...baseFx, status: oldStatus };
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        initScript: makeInitScript(compatFx.agents),
        routeHandlers: makeRoutes(compatFx),
        url,
      });
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 20_000 });

      // Phase A: Old payload lacking unitIds -> all 5 promises are UNKNOWN in Split Floor Coming, never Ready.
      const comingList = page.getByTestId("floor-split-coming");
      await comingList.waitFor({ state: "visible", timeout: 10_000 });
      const oldHeldRow = comingList.getByTestId("floor-oc-work:wrk-held");
      const oldReadyRow = comingList.getByTestId("floor-oc-work:wrk-ready");
      await oldHeldRow.waitFor({ state: "visible", timeout: 5_000 });
      assert.match(await oldHeldRow.innerText(), /UNKNOWN/);
      assert.doesNotMatch(await oldHeldRow.innerText(), /\bReady\b/i);
      assert.match(await oldReadyRow.innerText(), /UNKNOWN/);
      assert.doesNotMatch(await oldReadyRow.innerText(), /\bReady\b/i);

      // Classic Floor pill counts on old payload: Unknown 5 (all 5 promises), Ready includes unrelated u-unrel-ready.
      await page.getByTestId("floor-page-classic").click();
      await page.getByTestId("floor-map").waitFor({ state: "visible", timeout: 10_000 });
      assert.match(await page.getByTestId("floor-map").innerText(), /Unknown 5/);

      // Phase B: Switch server to fresh new payload with unitIds and trigger a fresh poll.
      compatFx.status = newStatus;
      await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
      await page.waitForFunction(
        () => /Unknown 3/.test(document.querySelector('[data-testid="floor-map"]')?.textContent ?? ""),
        undefined,
        { timeout: 10_000 },
      );
      const classicText = await page.getByTestId("floor-map").innerText();
      assert.match(classicText, /Held 1/, "scoped held promise recovered to Held 1");
      assert.match(classicText, /Unknown 3/, "only empty + 2 shared remain Unknown (no stale Unknown)");

      // Switch back to Split Floor: verify recovered badges and zero stale UNKNOWN on scoped rows.
      // Held items fold into the collapsed Paused / blocked backlog drawer by default and remain 1-click expandable.
      await page.getByTestId("floor-page-split").click();
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 10_000 });
      const freshComing = page.getByTestId("floor-split-coming");
      const backlogToggle = freshComing.getByTestId("floor-coming-backlog-toggle");
      await backlogToggle.waitFor({ state: "visible", timeout: 5_000 });
      assert.equal(await backlogToggle.getAttribute("aria-expanded"), "false");
      assert.match(await backlogToggle.innerText(), /Paused \/ blocked backlog \(1\)/);
      await backlogToggle.click();
      assert.equal(await backlogToggle.getAttribute("aria-expanded"), "true");
      assert.match(await freshComing.getByTestId("floor-oc-work:wrk-held").innerText(), /HELD/);
      assert.doesNotMatch(await freshComing.getByTestId("floor-oc-work:wrk-held").innerText(), /UNKNOWN/);
      assert.match(await freshComing.getByTestId("floor-oc-work:wrk-ready").innerText(), /NEXT/);
      assert.doesNotMatch(await freshComing.getByTestId("floor-oc-work:wrk-ready").innerText(), /UNKNOWN/);
      assert.match(await freshComing.getByTestId("floor-oc-work:wrk-share-a").innerText(), /UNKNOWN/);
      assert.match(await freshComing.getByTestId("floor-oc-work:wrk-share-b").innerText(), /UNKNOWN/);
      assert.match(await freshComing.getByTestId("floor-oc-work:promise:p-empty").innerText(), /UNKNOWN/);
      assert.match(await freshComing.getByTestId("floor-oc-next:dock:u-unrel-ready").innerText(), /NEXT/);

      // M2 regression (Part A): emptying a drawer resets its expanded state so refilling starts collapsed.
      compatFx.status = {
        ...newStatus,
        work: newStatus.work.filter(w => w.workId !== "wrk-held"),
        promises: newStatus.promises.filter(p => p.proposalId !== "p-held"),
        laneNext: {
          [`${P}/dock`]: newStatus.laneNext[`${P}/dock`].filter(u => u.id !== "u-held"),
        },
      };
      await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
      await backlogToggle.waitFor({ state: "detached", timeout: 10_000 });

      // Refill the backlog drawer -> must start cleanly collapsed (aria-expanded="false").
      compatFx.status = newStatus;
      await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
      await backlogToggle.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        await backlogToggle.getAttribute("aria-expanded"),
        "false",
        "drawer must auto-collapse when emptied and start collapsed upon refill",
      );
      await context.close();
    }

    // 11. M2 regression (Part B): drawer expansion state is scoped to the active squad and resets on squad switch.
    {
      const P2 = "shipyard";
      const twoTeams = [
        ...TEAMS,
        {
          id: P2,
          name: "Shipyard",
          color: "#f59e0b",
          lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "bay", name: "Bay" }],
        },
      ];
      const baseFx = makeFixtures("quiet");
      const nowMs = Date.now();
      const twoSquadFx = {
        ...baseFx,
        teams: twoTeams,
        agents: [
          ...baseFx.agents,
          {
            id: "sy-overlord",
            provider: "gemini",
            title: "Overlord",
            status: "idle",
            cwd: `/workspace/${P2}`,
            labels: { team: P2, lane: "hub", role: "lead" },
          },
        ],
        status: {
          ok: true,
          projects: { [P]: { waveNumber: 1 }, [P2]: { waveNumber: 1 } },
          work: [],
          promises: [],
          laneNext: {
            [`${P}/dock`]: [{ id: "hw-held-1", status: "todo", goal: "Harbor held task", hold: true }],
            [`${P2}/bay`]: [{ id: "sy-held-1", status: "todo", goal: "Shipyard held task", hold: true }],
          },
          history: { generatedAt: nowMs, units: [] },
        },
      };
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        initScript: makeInitScript(twoSquadFx.agents),
        routeHandlers: makeRoutes(twoSquadFx),
        url,
      });
      await page.getByTestId("floor-split-coming").waitFor({ state: "visible", timeout: 20_000 });
      const toggle = page.getByTestId("floor-coming-backlog-toggle");
      await toggle.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      await toggle.click();
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");

      // Switch active squad to Shipyard while Floor stays open -> drawer must start collapsed.
      await page.getByRole("button", { name: /Shipyard/i }).first().click();
      await page.waitForFunction(
        () => /Paused \/ blocked backlog \(1\)/.test(document.querySelector('[data-testid="floor-coming-backlog-toggle"]')?.textContent ?? "")
          && document.querySelector('[data-testid="floor-coming-backlog-toggle"]')?.getAttribute("aria-expanded") === "false",
        undefined,
        { timeout: 10_000 },
      );
      assert.equal(
        await page.getByTestId("floor-coming-backlog-toggle").getAttribute("aria-expanded"),
        "false",
        "drawer expansion must reset to collapsed when switching squads",
      );
      await context.close();
    }
  });
});
