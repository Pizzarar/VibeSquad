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
const SHOTS_DIR = process.env.FLOOR_SHOTS_DIR || "";
const SHOT_PREFIX = process.env.FLOOR_SHOT_PREFIX || "";


async function openClassic(page, timeout = 20_000) {
  await page.getByTestId("floor-page-classic").click({ timeout });
}

async function maybeShot(page, name) {
  if (!SHOTS_DIR) return;
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, `${SHOT_PREFIX}${name}`) });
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

function makeReachFixtures(movingCount, nextCount = 15, doneCount = 22, now = Date.now()) {
  const min = (m) => new Date(now - m * 60_000).toISOString();
  const msAgo = (m) => now - m * 60_000;

  const movingSpecs = [
    {
      id: "mv-1",
      feat: "Tide Lock Controls",
      unit: "tide-lock-controls",
      profile: "review",
      pieces: 0,
      doing: "Checking the gate scroll layout across every desktop window size and both themes so nothing gets clipped off screen. Next it runs the full browser test pass and captures fresh before and after screenshots for the owner to inspect.",
      lastMessage: "Reviewing tide lock scroll checks from an earlier turn.",
    },
    {
      id: "mv-2",
      feat: "Restart Safety Mutex",
      unit: "solid-w42-restart-mutex",
      profile: "review",
      pieces: 2,
      doing: "Checking that only one restart runs at a time when two requests arrive together.",
      lastMessage: "Inspecting lock ordering tests.",
    },
    {
      id: "mv-3",
      feat: "Work through the saved ideas",
      unit: "saved-ideas-sweep",
      profile: "implement",
      pieces: 9,
      doing: "",
      lastMessage: "",
    },
    {
      id: "mv-4",
      feat: "Beacon Mirror Calibration",
      unit: "beacon-mirror-cal",
      profile: "implement",
      pieces: 9,
      doing: "Adjusting mirror alignment stops so the beam stays centered in fog.",
      lastMessage: "Working on Beacon Mirror Calibration",
    },
    { id: "mv-5", feat: "Channel Buoy Telemetry", unit: "channel-buoy-tel", profile: "implement", pieces: 4, doing: "Checking buoy battery alerts over long quiet stretches.", lastMessage: "Working on Channel Buoy Telemetry" },
    { id: "mv-6", feat: "Dock Crane Counterweight", unit: "crane-counterweight", profile: "implement", pieces: 3, doing: "Tuning counterweight limits for safe boom swings.", lastMessage: "Working on Dock Crane Counterweight" },
    { id: "mv-7", feat: "Fog Horn Acoustic Gate", unit: "fog-horn-gate", profile: "review", pieces: 2, doing: "Verifying echo damping on the harbor horn schedule.", lastMessage: "Working on Fog Horn Acoustic Gate" },
    { id: "mv-8", feat: "Storm Gate Backup Latch", unit: "storm-gate-latch", profile: "implement", pieces: 5, doing: "Testing manual override latch release under load.", lastMessage: "Working on Storm Gate Backup Latch" },
  ].slice(0, movingCount);

  const agents = [
    {
      id: "hw-overlord",
      provider: "gemini",
      title: "Overlord",
      status: "idle",
      cwd: `/workspace/${P}`,
      labels: { team: P, lane: "hub", role: "lead" },
    },
    ...movingSpecs.map((spec, idx) => ({
      id: `hw-m-${idx + 1}`,
      provider: spec.profile === "review" ? "codex" : "gemini",
      model: spec.profile === "review" ? "gpt-5" : "gemini-pro",
      title: spec.profile === "review" ? "Reviewer" : "Builder",
      status: "running",
      cwd: `/home/u/.vibesquad/worktrees/${P}/${spec.unit}`,
      activeTurn: { turnId: `t-${idx}`, startedAt: min(2 + idx) },
      lastActivityAt: min(0.1),
      updatedAt: min(0.1),
      openToolName: spec.profile === "review" ? "Inspect diff" : "Edit module",
      openToolSince: msAgo(1),
      ...(spec.lastMessage ? { lastMessage: spec.lastMessage } : {}),
      labels: {
        team: P,
        lane: "dock",
        role: "worker",
        profile: spec.profile,
        unit: spec.unit,
        feature: spec.feat,
        ...(spec.doing ? { doing: spec.doing } : {}),
      },
    })),
  ];

  const laneNextItems = [];
  for (const spec of movingSpecs) {
    if (spec.pieces >= 2) {
      for (let p = 0; p < spec.pieces; p++) {
        laneNextItems.push({
          id: `${spec.unit}-p${p + 1}`,
          status: p === 0 ? "done" : p === 1 ? "running" : "todo",
          goal: `Part ${p + 1} of ${spec.feat}`,
          feature: spec.feat,
        });
      }
    }
  }
  const nextNames = [
    "Try/Ship release gate checks for desktop",
    "One Chat composer focus restore after modal",
    "Timeline like the live desk with sticky headers",
    "Try/Ship + swapper controls on narrow panes",
    "Part B: a lead's own .md commits count for Review",
    "Revamp verification badges for queued items",
    "VS Promise links open the exact revision drawer",
    "One Chat W2: keyboard jump between squads",
    "Rules owed after a runner crash derived from logs",
    "Skip a -rNN name whose folder already exists",
    "Backoff on repeated unknown landing checks",
    "Page action for an unsaved edit in a skipped branch",
    "Floor scrollbar styling across dark and light",
    "Batch summary export with clean commit ranges",
    "Archive stale worktree metadata on merge sweep",
  ];
  for (let i = 0; i < nextCount; i++) {
    laneNextItems.push({
      id: `q-item-${i + 1}`,
      status: "todo",
      goal: nextNames[i % nextNames.length],
      feature: `Queue Feature ${i + 1}`,
    });
  }

  const finishedNames = Array.from({ length: doneCount }, (_, i) => [
    `d-item-${i + 1}`,
    i % 3 === 0 ? `Agents keep focus ${i + 1}` : i % 3 === 1 ? `Floor is reachable ${i + 1}` : `Storybook speed ${i + 1}`,
  ]);

  const promises = [
    {
      id: "prom-crane",
      title: "Tide Lock Controls",
      detail: "Automated sluice lock control with manual safety override.",
      order: 1,
      updatedAt: min(10),
      groups: [{ id: "g1", title: "Locks" }],
      parts: [{ id: "p1", title: "Gate loop", groupId: "g1", image: null, pieces: [{ id: "pc1", text: "Loop", done: false }], ready: false, working: [] }],
    },
  ];

  const status = {
    ok: true,
    projects: { [P]: { waveNumber: 9 } },
    work: [
      ...movingSpecs.map((spec, idx) => ({
        workId: spec.unit,
        project: P,
        lane: "dock",
        state: spec.profile === "review" ? "review" : "active",
        nextAction: spec.unit,
        dispatch: {
          attempts: [{ ts: min(20 + idx), agentId: `hw-m-${idx + 1}` }],
        },
      })),
      ...finishedNames.map(([id, title], i) => ({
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
        ...laneNextItems,
        ...finishedNames.map(([id, title]) => ({ id, status: "done", goal: title, feature: title })),
      ],
    },
    history: {
      generatedAt: now,
      runningVersionState: "checked",
      units: finishedNames.map(([id, title], i) => ({
        unit: id,
        feature: title,
        kind: "feature",
        writerStartAt: msAgo(45 + i * 10),
        lastEventAt: msAgo(15 + i * 10),
        landedAt: msAgo(15 + i * 10),
        landedSha: `abc${String(i).padStart(4, "0")}`,
        inRunningVersion: i % 5 !== 0,
      })),
    },
  };

  return {
    agents,
    status,
    promisesPayload: { promises },
    limits: { providers: [] },
    runnerUp: true,
    schedulerFail: false,
  };
}

function linkMovingSteps(fx, unit) {
  const work = fx.status.work.find((item) => item.workId === unit);
  const steps = fx.status.laneNext[`${P}/dock`].filter((item) => item.id.startsWith(`${unit}-p`));
  const proposalId = `promise-${unit}`;
  work.promiseRef = proposalId;
  fx.status.promises.push({
    proposalId, project: P, lane: "dock", title: steps[0].feature, state: "in-progress",
    workIds: [unit, ...steps.map((step) => step.id)],
  });
}

function makeRoutes(fx) {
  return [
    ["**/fonts/*.woff2", (r) => {
      const fname = path.basename(new URL(r.request().url()).pathname);
      const fpath = path.join(DIST_FONTS_DIR, fname);
      if (fs.existsSync(fpath)) return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
      return r.continue();
    }],
    ["**/api/teams", (r) => r.fulfill({ json: { teams: DEMO_TEAMS, folders: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: [P] } })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: fx.runnerUp } })],
    [/\/__vibesquad\/scheduler\/status(?:\?|$)/, (r) => r.fulfill({ json: fx.status })],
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

function makeInitScript(agents, theme = "dark") {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
    localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "floor");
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
  `;
}

async function auditBox(page, boxSel, itemSel, expectedCount, { label, checkMoreCue = true, requireFullCards = false }) {
  const res = await page.evaluate(async ({ boxSel, itemSel, expectedCount, checkMoreCue, requireFullCards }) => {
    const box = document.querySelector(boxSel);
    if (!box) return { error: `missing box ${boxSel}` };
    const items = [...box.querySelectorAll(itemSel)];
    const issues = [];
    if (items.length !== expectedCount) {
      issues.push(`expected ${expectedCount} items in ${boxSel}, found ${items.length}`);
    }
    if (requireFullCards) {
      const compacts = items.filter((el) => el.getAttribute("data-compact") === "true" || el.classList.contains("is-compact")).length;
      if (compacts > 0) issues.push(`${compacts} compact moving card(s) in ${boxSel}`);
    }
    const cs = getComputedStyle(box);
    const scrolls = box.scrollHeight > box.clientHeight + 2;
    if (scrolls && cs.overflowY !== "auto" && cs.overflowY !== "scroll") {
      issues.push(`${boxSel} overflows (${box.scrollHeight} > ${box.clientHeight}) but overflow-y is ${cs.overflowY}`);
    }

    // Check overlap between sibling items at top.
    const rects = items.map((el) => el.getBoundingClientRect());
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 2 && oy > 2) issues.push(`overlap between ${i} and ${j} in ${boxSel}`);
      }
    }

    // Check cue visibility when scrolling is needed.
    const section = box.parentElement;
    const cue = section?.querySelector(".floor-scroll-more-cue") ?? null;
    if (scrolls && checkMoreCue) {
      if (!cue) {
        issues.push(`${boxSel} overflows but has no .floor-scroll-more-cue`);
      } else {
        const cr = cue.getBoundingClientRect();
        // Cue must not overlap the visible portion of any button inside the box.
        const boxRect = box.getBoundingClientRect();
        for (const btn of box.querySelectorAll("button")) {
          const br = btn.getBoundingClientRect();
          if (br.width === 0 || br.height === 0) continue;
          const vt = Math.max(br.top, boxRect.top);
          const vb = Math.min(br.bottom, boxRect.bottom);
          const vl = Math.max(br.left, boxRect.left);
          const vr = Math.min(br.right, boxRect.right);
          if (vb <= vt || vr <= vl) continue;
          const ox = Math.min(cr.right, vr) - Math.max(cr.left, vl);
          const oy = Math.min(cr.bottom, vb) - Math.max(cr.top, vt);
          if (ox > 2 && oy > 2) issues.push(`cue overlaps button in ${boxSel}`);
        }
      }
    }

    // Verify cue click actually scrolls down when overflowing.
    if (scrolls && checkMoreCue && cue) {
      const topBefore = box.scrollTop;
      cue.click();
      const scrollDeadline = performance.now() + 2_000;
      while (box.scrollTop <= topBefore && performance.now() < scrollDeadline) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      if (box.scrollTop <= topBefore) {
        issues.push(`clicking cue in ${boxSel} did not scroll down (${topBefore} -> ${box.scrollTop})`);
      }
      box.scrollTo({ top: 0, behavior: "instant" });
      box.dispatchEvent(new Event("scroll"));
      const restoreDeadline = performance.now() + 1_000;
      while (!section?.querySelector(".floor-scroll-more-cue") && performance.now() < restoreDeadline) {
        await new Promise((r) => requestAnimationFrame(r));
      }
    }

    // Verify every item can be scrolled into view inside the box.
    // scrollIntoView with behavior: "instant" + getBoundingClientRect() is synchronous.
    const unreachable = [];
    for (let i = 0; i < items.length; i++) {
      const el = items[i];
      el.scrollIntoView({ block: "nearest", behavior: "instant" });
      const br = box.getBoundingClientRect();
      const ir = el.getBoundingClientRect();
      if (ir.bottom > br.bottom + 3 || ir.top < br.top - 3) {
        unreachable.push({
          idx: i,
          text: (el.textContent ?? "").slice(0, 28),
          itemTop: Math.round(ir.top),
          itemBottom: Math.round(ir.bottom),
          boxTop: Math.round(br.top),
          boxBottom: Math.round(br.bottom),
        });
      }
    }
    if (unreachable.length > 0) {
      issues.push(`${unreachable.length} unreachable item(s) in ${boxSel}: ${JSON.stringify(unreachable.slice(0, 3))}`);
    }

    // Scroll to bottom and verify cue is gone.
    if (scrolls && checkMoreCue) {
      box.scrollTo({ top: box.scrollHeight, behavior: "instant" });
      box.dispatchEvent(new Event("scroll"));
      const hideDeadline = performance.now() + 1_000;
      while (section?.querySelector(".floor-scroll-more-cue") && performance.now() < hideDeadline) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      const cueAfter = section?.querySelector(".floor-scroll-more-cue") ?? null;
      if (cueAfter) issues.push(`cue still visible at bottom of ${boxSel}`);
    }

    // Reset back to top.
    box.scrollTo({ top: 0, behavior: "instant" });
    box.dispatchEvent(new Event("scroll"));
    return {
      count: items.length,
      scrollH: box.scrollHeight,
      clientH: box.clientHeight,
      overflowY: cs.overflowY,
      hasCue: Boolean(cue),
      issues,
    };
  }, { boxSel, itemSel, expectedCount, checkMoreCue, requireFullCards });

  if (res.error) assert.fail(`${label}: ${res.error}`);
  assert.deepEqual(res.issues, [], `${label}: ${res.issues.join("; ")}`);
  return res;
}

const VIEWPORTS = [
  { name: "1244x880", width: 1244, height: 880, dpr: 1 },
  { name: "1920x1080", width: 1920, height: 1080, dpr: 1 },
  { name: "2560x1440", width: 2560, height: 1440, dpr: 1 },
  { name: "3840x2160", width: 3840, height: 2160, dpr: 1 },
  { name: "1920x1080-z125", width: 1536, height: 864, dpr: 1.25 },
  { name: "1920x1080-z150", width: 1280, height: 720, dpr: 1.5 },
];

// withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522 / idea-4939 / idea-4959).
test("Floor reachable: all moving, next, and finished items reachable with no desktop hiding or page scroll", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const movingCounts = [1, 3, 8];
    const viewportsByDpr = new Map();
    for (const vp of VIEWPORTS) {
      const group = viewportsByDpr.get(vp.dpr) ?? [];
      group.push(vp);
      viewportsByDpr.set(vp.dpr, group);
    }

    for (const [dpr, vps] of viewportsByDpr) {
      for (const mvCount of movingCounts) {
        const fx = makeReachFixtures(mvCount, 15, 22);
        const firstVp = vps[0];
        const { page, context } = await openPage({
          contextOptions: {
            viewport: { width: firstVp.width, height: firstVp.height },
            deviceScaleFactor: dpr,
            colorScheme: "dark",
          },
          initScript: makeInitScript(fx.agents, "dark"),
          routeHandlers: makeRoutes(fx),
          url,
        });
        try {
          await openClassic(page);
          await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
          await page.waitForFunction(({ expectedMv, expectedDone }) => (
            document.querySelectorAll(".floor-station").length === expectedMv
            && document.querySelectorAll(".floor-fin-item").length === expectedDone
            && /^Ready \d+/.test(document.querySelector('[data-testid="floor-next"] .floor-sec-meta')?.textContent?.trim() ?? "")
          ), { expectedMv: mvCount, expectedDone: 22 }, { timeout: 20_000 });
          await page.evaluate(async () => {
            await document.fonts?.ready;
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          });

          for (let vIdx = 0; vIdx < vps.length; vIdx++) {
            const vp = vps[vIdx];
            if (vIdx > 0) {
              await page.setViewportSize({ width: vp.width, height: vp.height });
              await page.waitForFunction(
                ({ w, h }) => window.innerWidth === w && window.innerHeight === h,
                { w: vp.width, h: vp.height },
                { timeout: 10_000 },
              );
              await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
            }

            const label = `${vp.name} mv=${mvCount}`;
            const pageScroll = await page.evaluate(() => ({
              sh: document.documentElement.scrollHeight,
              ih: window.innerHeight,
              sw: document.documentElement.scrollWidth,
              iw: window.innerWidth,
              desktopMoreBtns: document.querySelectorAll('[data-testid="floor-moving-more"], [data-testid="floor-next-more"], [data-testid="floor-done-more"]').length,
            }));
            assert.ok(pageScroll.sh <= pageScroll.ih + 1, `${label}: vertical page scroll (${pageScroll.sh} > ${pageScroll.ih})`);
            assert.ok(pageScroll.sw <= pageScroll.iw + 1, `${label}: horizontal page scroll (${pageScroll.sw} > ${pageScroll.iw})`);
            assert.equal(pageScroll.desktopMoreBtns, 0, `${label}: no desktop +N more buttons allowed`);

            // When mv=3 and viewport is 1244x880 or 1920x1080, capture dark shot if requested.
            if (mvCount === 3 && (vp.name === "1244x880" || vp.name === "1920x1080")) {
              await maybeShot(page, `${vp.name}-dark.png`);
            }

            // Moving cards must never collapse to compact 1-row on desktop.
            const nextSplit = await page.evaluate(() => {
              const text = (sel) => document.querySelector(sel)?.textContent?.trim() ?? null;
              return {
                meta: text('[data-testid="floor-next"] .floor-sec-meta') ?? "",
                ready: text('[data-testid="floor-cnt-next-ready"]'),
                held: text('[data-testid="floor-cnt-next-held"]'),
                waiting: text('[data-testid="floor-cnt-next-waiting"]'),
                owner: text('[data-testid="floor-cnt-next-owner"]'),
                unknown: text('[data-testid="floor-cnt-next-unknown"]'),
              };
            });
            const nextMetaMatch = /^Ready (\d+)(?: · Held ([1-9]\d*))?(?: · Waiting ([1-9]\d*))?(?: · Yours ([1-9]\d*))?(?: · Unknown ([1-9]\d*))?$/.exec(nextSplit.meta);
            assert.ok(nextMetaMatch, `${label}: unexpected Next up split meta format: ${JSON.stringify(nextSplit.meta)}`);
            const nextReady = Number(nextMetaMatch[1]);
            const nextHeld = Number(nextMetaMatch[2] ?? 0);
            const nextWaiting = Number(nextMetaMatch[3] ?? 0);
            const nextOwner = Number(nextMetaMatch[4] ?? 0);
            const nextUnknown = Number(nextMetaMatch[5] ?? 0);
            const expectedNext = nextReady + nextHeld + nextWaiting + nextOwner + nextUnknown;
            assert.equal(nextSplit.ready, `Ready ${nextReady}`, `${label}: header Ready count must match Next up meta`);
            for (const [bucket, chipLabel, count] of [
              ["held", "Held", nextHeld],
              ["waiting", "Waiting", nextWaiting],
              ["owner", "Yours", nextOwner],
              ["unknown", "Unknown", nextUnknown],
            ]) {
              assert.equal(
                nextSplit[bucket],
                count > 0 ? `${chipLabel} ${count}` : null,
                `${label}: header ${chipLabel} chip must match Next up meta (${JSON.stringify(nextSplit.meta)})`,
              );
            }
            assert.ok(nextReady >= 15, `${label}: expected >= 15 Ready items, got ${JSON.stringify(nextSplit.meta)}`);
            assert.ok(expectedNext >= 15, `${label}: expected >= 15 Next up items, got ${JSON.stringify(nextSplit.meta)}`);
            await auditBox(page, ".floor-stations-box", ".floor-station", mvCount, { label, requireFullCards: true });
            await auditBox(page, ".floor-next-box", ".floor-next-item", expectedNext, { label });
            await auditBox(page, ".floor-done-box", ".floor-fin-item", 22, { label });

            // Check Next up names allow up to 2 lines and never clip single-line only.
            const nextWrapIssues = await page.evaluate(() => {
              const issues = [];
              for (const el of document.querySelectorAll(".floor-next-item .floor-next-name")) {
                const cs = getComputedStyle(el);
                if (cs.whiteSpace === "nowrap") {
                  issues.push(`nowrap on ${el.textContent?.slice(0, 24)}`);
                }
              }
              return issues;
            });
            assert.deepEqual(nextWrapIssues, [], `${label}: Next up wrapping issues: ${nextWrapIssues.join(", ")}`);

            // Check card names use the shared feature title (exact casing) when name came from branch/unit id.
            if (mvCount >= 2) {
              const namesText = await page.locator(".floor-st-name").allTextContents();
              assert.ok(namesText.includes("Tide Lock Controls"), `${label}: expected "Tide Lock Controls" in ${JSON.stringify(namesText)}`);
              assert.ok(!namesText.some(t => /solid w42/i.test(t)), `${label}: branch name leaked in card title: ${JSON.stringify(namesText)}`);
              const chkText = await page.locator(".floor-fs-chip.is-chk").allTextContents();
              assert.ok(!chkText.some(t => /solid w42/i.test(t)), `${label}: branch name leaked in CHECKING strip: ${JSON.stringify(chkText)}`);
              const pieceText = await page.locator(".floor-st-piece").allTextContents();
              assert.ok(!pieceText.some(t => /solid w42/i.test(t)), `${label}: branch name leaked in piece chips: ${JSON.stringify(pieceText)}`);
            }

            // Check right column share when mv >= 2 (Next up gets at least half when both long, both keep >= 2 full rows).
            if (mvCount >= 2) {
              const share = await page.evaluate(() => {
                const col = document.querySelector(".floor-work-col.is-right");
                const next = document.querySelector(".floor-next");
                const done = document.querySelector(".floor-done");
                const nextBox = document.querySelector(".floor-next-box");
                const doneBox = document.querySelector(".floor-done-box");
                if (!col || !next || !done || !nextBox || !doneBox) return null;
                const colH = col.getBoundingClientRect().height;
                const nextH = next.getBoundingClientRect().height;
                const doneH = done.getBoundingClientRect().height;
                const fullRowsVisible = (box, sel) => {
                  const br = box.getBoundingClientRect();
                  const tops = new Set();
                  for (const el of box.querySelectorAll(sel)) {
                    const r = el.getBoundingClientRect();
                    if (r.top >= br.top - 1 && r.bottom <= br.bottom + 2) {
                      tops.add(Math.round(r.top / 4) * 4);
                    }
                  }
                  return tops.size;
                };
                return {
                  colH: Math.round(colH),
                  nextH: Math.round(nextH),
                  doneH: Math.round(doneH),
                  nextFullRows: fullRowsVisible(nextBox, ".floor-next-item"),
                  doneFullRows: fullRowsVisible(doneBox, ".floor-fin-item"),
                };
              });
              assert.ok(share, `${label}: missing right column sections`);
              assert.ok(share.nextH >= Math.floor(share.colH / 2) - 16, `${label}: Next up should get >= half of right col (${JSON.stringify(share)})`);
              assert.ok(share.nextFullRows >= 2, `${label}: Next up should show >= 2 full rows (${JSON.stringify(share)})`);
              assert.ok(share.doneFullRows >= 2, `${label}: What finished should show >= 2 full rows (${JSON.stringify(share)})`);
            }
          }
        } finally {
          await context.close();
        }
      }
    }
  });
});

test("Floor reachable: light shots and 390x844 phone check", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const fx = makeReachFixtures(3, 15, 22);

    for (const vp of [
      { name: "1244x880", width: 1244, height: 880 },
      { name: "1920x1080", width: 1920, height: 1080 },
      { name: "390x844", width: 390, height: 844 },
    ]) {
      for (const theme of ["dark", "light"]) {
        const isPhone = vp.name === "390x844";
        const { page, context } = await openPage({
          contextOptions: {
            viewport: { width: vp.width, height: vp.height },
            colorScheme: theme,
            ...(isPhone ? { isMobile: true, hasTouch: true } : {}),
          },
          initScript: makeInitScript(fx.agents, theme),
          routeHandlers: makeRoutes(fx),
          url: isPhone ? `${baseUrl}/?team=${P}` : url,
        });
        if (isPhone) {
          const tab = page.getByRole("tab", { name: "Timeline" });
          await tab.waitFor({ state: "visible", timeout: 15_000 });
          await tab.click();
        }
        await openClassic(page);
        await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
        await page.waitForTimeout(200);
        await maybeShot(page, `${vp.name}-${theme}.png`);
        if (isPhone) {
          const sw = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          assert.ok(sw <= 1, `390x844 ${theme}: horizontal overflow ${sw}px`);
          const expandBtn = page.getByTestId("floor-moving-more");
          if (await expandBtn.isVisible().catch(() => false)) {
            await expandBtn.click();
            await page.waitForTimeout(150);
          }
          const clamp = await page.evaluate(() => {
            const el = document.querySelector('[data-testid="floor-st-doing"]');
            return el ? getComputedStyle(el).webkitLineClamp : null;
          });
          assert.equal(clamp, "2", `390x844 ${theme}: doing sentence should allow 2 lines like desktop`);
        }
        await context.close();
      }
    }
  });
});

test("Floor M1: more-below cue updates when cards grow via live roster update without count change", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const fx = makeReachFixtures(3, 15, 22);
    // Start with no doing text and no lastMessage so all 3 cards fit cleanly at 1244x930.
    const initialAgents = fx.agents.map((a) => {
      if (a.labels?.role !== "worker") return a;
      const { doing: _d, ...restLabels } = a.labels;
      const { lastMessage: _m, ...restAgent } = a;
      return { ...restAgent, labels: restLabels };
    });
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1244, height: 930 }, colorScheme: "dark" },
      initScript: makeInitScript(initialAgents, "dark"),
      routeHandlers: makeRoutes(fx),
      url,
    });
    await openClassic(page);
    await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(200);

    const before = await page.evaluate(() => {
      const box = document.querySelector(".floor-stations-box");
      return {
        scrollH: box?.scrollHeight ?? 0,
        clientH: box?.clientHeight ?? 0,
        hasCue: Boolean(document.querySelector('[data-testid="floor-moving-more-below"]')),
      };
    });
    assert.equal(before.hasCue, false, `expected no cue initially when 3 bare cards fit (${JSON.stringify(before)})`);

    // Push live roster update with the SAME 3 cards, now carrying long doing sentences that force overflow.
    const grownAgents = fx.agents.map((a) => (
      a.labels?.role === "worker"
        ? {
            ...a,
            labels: {
              ...a.labels,
              doing: "Checking the gate scroll layout across every desktop window size and both themes so nothing gets clipped off screen.",
            },
          }
        : a
    ));
    await page.evaluate((agents) => {
      for (const es of window.__floorEventSources ?? []) {
        es.onmessage?.({ data: JSON.stringify({ kind: "roster", agents }) });
      }
    }, grownAgents);
    await page.waitForTimeout(300);

    const after = await page.evaluate(() => {
      const box = document.querySelector(".floor-stations-box");
      const cue = document.querySelector('[data-testid="floor-moving-more-below"]');
      return {
        scrollH: box?.scrollHeight ?? 0,
        clientH: box?.clientHeight ?? 0,
        cueText: cue?.textContent?.trim() ?? null,
      };
    });
    assert.ok(after.scrollH > after.clientH + 2, `expected moving box to overflow after growing (${JSON.stringify(after)})`);
    assert.ok(after.cueText && /\d+ more below/.test(after.cueText), `M1: expected more-below cue after cards grew without count change (${JSON.stringify(after)})`);
    await context.close();
  });
});

test("Floor M2: short window 1244x450 keeps >= 1 whole card visible per scrollport and scrolls Floor body", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const fx = makeReachFixtures(3, 15, 22);
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1244, height: 450 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, "dark"),
      routeHandlers: makeRoutes(fx),
      url,
    });
    await openClassic(page);
    await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(250);
    await maybeShot(page, "1244x450-dark.png");

    const metrics = await page.evaluate(() => {
      const info = (boxSel, itemSel) => {
        const box = document.querySelector(boxSel);
        const item = box?.querySelector(itemSel);
        const bcs = box ? getComputedStyle(box) : null;
        const padV = bcs ? (parseFloat(bcs.paddingTop) || 0) + (parseFloat(bcs.paddingBottom) || 0) : 0;
        return {
          clientH: box ? Math.round(box.clientHeight) : 0,
          innerH: box ? Math.round(box.clientHeight - padV) : 0,
          firstItemH: item ? Math.round(item.getBoundingClientRect().height) : 0,
        };
      };
      const body = document.querySelector(".floor-body");
      return {
        bodyOverflowY: body ? getComputedStyle(body).overflowY : "",
        bodyScrollH: body ? Math.round(body.scrollHeight) : 0,
        bodyClientH: body ? Math.round(body.clientHeight) : 0,
        moving: info(".floor-stations-box", ".floor-station"),
        next: info(".floor-next-box", ".floor-next-item"),
        done: info(".floor-done-box", ".floor-fin-item"),
      };
    });

    assert.ok(metrics.moving.innerH >= metrics.moving.firstItemH - 1, `M2: moving scrollport must fit 1 whole card (${JSON.stringify(metrics)})`);
    assert.ok(metrics.next.innerH >= metrics.next.firstItemH - 1, `M2: next scrollport must fit 1 whole card (${JSON.stringify(metrics)})`);
    assert.ok(metrics.done.innerH >= metrics.done.firstItemH - 1, `M2: done scrollport must fit 1 whole card (${JSON.stringify(metrics)})`);
    assert.ok(
      metrics.bodyOverflowY === "auto" || metrics.bodyOverflowY === "scroll",
      `M2: .floor-body must scroll vertically when window is short (${JSON.stringify(metrics)})`,
    );
    assert.ok(metrics.bodyScrollH > metrics.bodyClientH + 1, `M2: .floor-body must overflow so all lists remain reachable (${JSON.stringify(metrics)})`);
    await context.close();
  });
});

test("Moving now shows review rounds and distinct turn and feature ages on a cold Timeline load", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const fx = makeReachFixtures(1, 0, 0);
    const [work] = fx.status.work;
    const worker = fx.agents.find((agent) => agent.labels?.unit === work.workId);
    const now = Date.now();
    const turn = new Date(now - 8.25 * 60_000).toISOString();
    const started = new Date(now - 24 * 60 * 60_000).toISOString();
    worker.activeTurn.startedAt = turn;
    work.dispatch.attempts = [
      ...Array.from({ length: 8 }, (_, i) => ({ profile: "Review", agentId: `prior-${i}`, ts: started, outcome: "failed" })),
      { profile: "Review", agentId: worker.id, ts: turn },
    ];
    fx.status.laneNext[`${P}/dock`].push(
      { id: "landing-note", status: "done", goal: "Landed on origin/master", feature: worker.labels.feature },
      { id: "answer-note", status: "done", goal: "Owner answered the release question", feature: worker.labels.feature },
    );
    for (const { width, height } of [{ width: 1920, height: 1080 }, { width: 320, height: 720 }]) {
      const isMobile = width === 320;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width, height }, isMobile, hasTouch: isMobile },
        initScript: makeInitScript(fx.agents, "dark"),
        routeHandlers: makeRoutes(fx),
        url: isMobile ? `${baseUrl}/?team=${P}` : `${baseUrl}/?team=${P}&focus=1&agent=station%3Atimeline`,
      });
      if (isMobile) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, right: 8, bottom: 16, left: 8 } });
        await page.getByRole("tab", { name: "Timeline" }).click();
      }
      await openClassic(page);
      const moving = page.getByTestId("floor-moving");
      await moving.waitFor({ state: "visible", timeout: 15_000 });
      const more = moving.getByTestId("floor-moving-more");
      if (await more.isVisible()) await more.click();
      const card = moving.locator(".floor-station").first();
      await card.waitFor({ state: "visible", timeout: 10_000 });
      assert.match(await card.getByTestId("floor-st-ages").textContent(), /^Turn 8 min · Feature age 24h/);
      assert.equal(await card.getByTestId("floor-st-checkloop").textContent(), "Check 9 · failed 8 times");
      assert.equal(await card.locator(".floor-st-piece").count(), 0);
      const ages = await card.getByTestId("floor-st-ages").boundingBox();
      assert.ok(ages && ages.x >= (isMobile ? 8 : 0) && ages.x + ages.width <= width - (isMobile ? 8 : 0));
      await context.close();
    }
  });
});

test("Floor doing: sentence above bar, 2-line limit, no Last: on card, no gap without doing, inspector keeps both", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const fx = makeReachFixtures(3, 15, 22);
    linkMovingSteps(fx, "solid-w42-restart-mutex");
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1244, height: 880 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, "dark"),
      routeHandlers: makeRoutes(fx),
      url,
    });
    await openClassic(page);
    await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(200);

    const check = await page.evaluate(() => {
      const cards = [...document.querySelectorAll(".floor-station")];
      const byTitle = (t) => cards.find(c => c.querySelector(".floor-st-name")?.textContent?.trim() === t);
      const tide = byTitle("Tide Lock Controls");
      const mutex = byTitle("Restart Safety Mutex");
      const ideas = byTitle("Work through the saved ideas");
      const info = (c) => {
        if (!c) return null;
        const meta = c.querySelector(".floor-st-meta")?.getBoundingClientRect();
        const doingEl = c.querySelector('[data-testid="floor-st-doing"]');
        const doing = doingEl?.getBoundingClientRect();
        const chunks = c.querySelector(".floor-chunks")?.getBoundingClientRect();
        const chatBtn = c.querySelector(".floor-btn")?.getBoundingClientRect();
        const piecesRow = c.querySelector(".floor-st-pieces-row")?.getBoundingClientRect();
        const cs = doingEl ? getComputedStyle(doingEl) : null;
        const lineH = cs ? Number.parseFloat(cs.lineHeight) : 0;
        return {
          hasDoing: Boolean(doingEl),
          hasLastLabel: /\bLast:/i.test(c.textContent ?? ""),
          hasEmptyFoot: Boolean(c.querySelector(".floor-st-foot") && !c.querySelector(".floor-st-foot button")),
          titleAttr: doingEl?.getAttribute("title") ?? "",
          doingTop: doing?.top ?? null,
          doingBottom: doing?.bottom ?? null,
          doingH: doing?.height ?? null,
          lineH,
          clamp: cs?.webkitLineClamp ?? "",
          fontFamily: cs?.fontFamily ?? "",
          fontSize: cs ? Number.parseFloat(cs.fontSize) : 0,
          metaFontSize: c.querySelector(".floor-st-meta") ? Number.parseFloat(getComputedStyle(c.querySelector(".floor-st-meta")).fontSize) : 0,
          scrollH: doingEl?.scrollHeight ?? 0,
          clientH: doingEl?.clientHeight ?? 0,
          metaBottom: meta?.bottom ?? null,
          chunksTop: chunks?.top ?? null,
          gapMetaToChunks: meta && chunks ? Math.round(chunks.top - meta.bottom) : null,
          chatBesidePieces: Boolean(chatBtn && piecesRow && chatBtn.top >= piecesRow.top - 4 && chatBtn.bottom <= piecesRow.bottom + 4),
          chatInFooter: Boolean(c.querySelector(".floor-st-foot .floor-btn")),
        };
      };
      return { tide: info(tide), mutex: info(mutex), ideas: info(ideas) };
    });

    assert.ok(check.tide?.hasDoing, "card 1 must show doing sentence");
    assert.equal(check.tide.hasLastLabel, false, "card 1 must not show Last:");
    assert.ok(check.tide.doingTop >= check.tide.metaBottom - 1, `doing must sit below worker line (${JSON.stringify(check.tide)})`);
    assert.ok(check.tide.doingBottom <= check.tide.chunksTop + 1, `doing must sit above progress bar (${JSON.stringify(check.tide)})`);
    assert.equal(check.tide.clamp, "2", `full card doing must clamp to 2 lines (got ${check.tide.clamp})`);
    assert.ok(check.tide.doingH <= check.tide.lineH * 2 + 4, `doing height ${check.tide.doingH} exceeds 2 lines (lineH=${check.tide.lineH})`);
    assert.ok(check.tide.scrollH > check.tide.clientH + 1, "long doing text must truncate at 2 lines");
    assert.match(check.tide.titleAttr, /captures fresh before and after screenshots/, "full doing text must be in title attribute");
    assert.ok(check.tide.fontSize > check.tide.metaFontSize, `doing fontSize ${check.tide.fontSize} should be easier to read than meta ${check.tide.metaFontSize}`);

    assert.ok(check.mutex?.hasDoing, "card 2 must show doing sentence");
    assert.equal(check.mutex.hasLastLabel, false, "card 2 must not show Last:");
    assert.equal(check.mutex.hasEmptyFoot, false, "card 2 must not leave an empty footer row");
    assert.equal(check.mutex.chatBesidePieces, true, "card 2 with piece chips puts Chat beside piece chips");

    assert.equal(check.ideas?.hasDoing, false, "card 3 without doing/lastMessage must not render doing element");
    assert.equal(check.ideas?.hasLastLabel, false, "card 3 must not show Last:");
    assert.ok(check.ideas.gapMetaToChunks <= 20, `card 3 without doing must close up without an empty gap (gap=${check.ideas.gapMetaToChunks}px)`);

    // Open inspector for card 1: must show Doing AND Last line (since they differ), never repeating the same text.
    await page.locator(".floor-station").filter({ hasText: "Tide Lock Controls" }).click();
    const insp = page.getByTestId("floor-inspector");
    await insp.waitFor({ state: "visible", timeout: 5_000 });
    const inspText = await insp.textContent();
    assert.match(inspText ?? "", /Checking the gate scroll layout across every desktop window size/);
    assert.match(inspText ?? "", /Reviewing tide lock scroll checks from an earlier turn\./);
    assert.equal(await insp.getByTestId("floor-insp-doing").count(), 1);
    await context.close();
  });
});

test("Floor followup M1: single Moving now card with sentence and piece chips stays whole at 1244x450", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    const fx = makeReachFixtures(1, 15, 22);
    const worker = fx.agents.find((a) => a.labels?.role === "worker");
    assert.ok(worker, "expected single moving worker");
    worker.labels = {
      ...worker.labels,
      doing: "Checking the gate scroll layout across every desktop window size and both themes so nothing gets clipped off screen.",
    };
    const unit = worker.labels.unit;
    const feat = worker.labels.feature;
    fx.status.laneNext[`${P}/dock`].unshift(
      ...Array.from({ length: 8 }, (_, p) => ({
        id: `${unit}-p${p + 1}`,
        status: p < 2 ? "done" : p === 2 ? "running" : "todo",
        goal: `Part ${p + 1} of ${feat} layout verification`,
        feature: feat,
      })),
    );
    linkMovingSteps(fx, unit);

    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1244, height: 450 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, "dark"),
      routeHandlers: makeRoutes(fx),
      url,
    });
    await openClassic(page);
    await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(250);
    await maybeShot(page, "1244x450-dark.png");

    const metrics = await page.evaluate(() => {
      const box = document.querySelector(".floor-stations-box");
      const item = box?.querySelector(".floor-station");
      const moving = document.querySelector(".floor-moving");
      const nextBox = document.querySelector(".floor-next-box");
      const nextItem = nextBox?.querySelector(".floor-next-item");
      const doneBox = document.querySelector(".floor-done-box");
      const doneItem = doneBox?.querySelector(".floor-fin-item");
      const body = document.querySelector(".floor-body");
      const innerOf = (el) => {
        if (!el) return 0;
        const cs = getComputedStyle(el);
        const padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
        return Math.round(el.clientHeight - padV);
      };
      return {
        soloLeftShare: moving?.classList.contains("is-solo-left-share") ?? false,
        movingH: moving ? Math.round(moving.getBoundingClientRect().height) : 0,
        movingInnerH: innerOf(box),
        cardH: item ? Math.round(item.getBoundingClientRect().height) : 0,
        chipsCount: item?.querySelectorAll(".floor-st-piece").length ?? 0,
        nextInnerH: innerOf(nextBox),
        nextItemH: nextItem ? Math.round(nextItem.getBoundingClientRect().height) : 0,
        doneInnerH: innerOf(doneBox),
        doneItemH: doneItem ? Math.round(doneItem.getBoundingClientRect().height) : 0,
        bodyScrollH: body ? Math.round(body.scrollHeight) : 0,
        bodyClientH: body ? Math.round(body.clientHeight) : 0,
      };
    });

    assert.equal(metrics.soloLeftShare, true, `expected solo left share layout (${JSON.stringify(metrics)})`);
    assert.ok(metrics.chipsCount >= 2, `expected piece chips on moving card (${JSON.stringify(metrics)})`);
    assert.ok(
      metrics.movingInnerH >= metrics.cardH - 1,
      `M1: single Moving now card (${metrics.cardH}px) must not be clipped by 50% cap (${metrics.movingInnerH}px inner) (${JSON.stringify(metrics)})`,
    );
    assert.ok(
      metrics.nextInnerH >= metrics.nextItemH - 1,
      `M1: Next up must still fit 1 whole row (${JSON.stringify(metrics)})`,
    );
    assert.ok(
      metrics.doneInnerH >= metrics.doneItemH - 1,
      `M1: Done must still fit 1 whole row (${JSON.stringify(metrics)})`,
    );
    assert.ok(
      metrics.bodyScrollH > metrics.bodyClientH + 1,
      `M1: .floor-body must scroll when short (${JSON.stringify(metrics)})`,
    );
    await context.close();
  });
});

const UX_M1_IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

async function checkStripAtEnd(page, label) {
  const stripState = await page.evaluate(async () => {
    const body = document.querySelector(".floor-body");
    if (body) {
      body.scrollTop = body.scrollHeight;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    const strip = document.querySelector('[data-testid="floor-finish-strip"]');
    const win = document.querySelector(".floor-win");
    const stationBody = document.querySelector(".shell-v2-station-body");
    const center = document.querySelector(".shell-v2-cockpit-center");
    const tl = document.querySelector(".shell-v2-timeline");
    const rectBottom = (el) => (el ? Math.round(el.getBoundingClientRect().bottom) : null);
    const stripRect = strip ? strip.getBoundingClientRect() : null;
    return {
      winH: window.innerHeight,
      tlMinH: tl ? getComputedStyle(tl).minHeight : "",
      tlBottom: rectBottom(tl),
      winBottom: rectBottom(win),
      bodyBottom: rectBottom(body),
      stationBodyBottom: rectBottom(stationBody),
      centerBottom: rectBottom(center),
      stripTop: stripRect ? Math.round(stripRect.top) : -1,
      stripBottom: stripRect ? Math.round(stripRect.bottom) : -1,
      bodyScrollTop: body ? Math.round(body.scrollTop) : 0,
      bodyMaxScroll: body ? Math.round(body.scrollHeight - body.clientHeight) : 0,
    };
  });
  const visibleLimit = Math.min(
    stripState.winH,
    stripState.centerBottom ?? stripState.winH,
    stripState.stationBodyBottom ?? stripState.winH,
    stripState.winBottom ?? stripState.winH,
    stripState.bodyBottom ?? stripState.winH,
  );
  assert.ok(
    stripState.stripBottom > 0 && stripState.stripBottom <= visibleLimit + 1,
    `UX M1 ${label}: finish strip bottom (${stripState.stripBottom}) must be inside visible container (${visibleLimit}): ${JSON.stringify(stripState)}`,
  );
  if (stripState.centerBottom !== null && stripState.winBottom !== null) {
    assert.ok(
      stripState.winBottom <= stripState.centerBottom + 1,
      `UX M1 ${label}: .floor-win bottom (${stripState.winBottom}) must not exceed .shell-v2-cockpit-center bottom (${stripState.centerBottom}): ${JSON.stringify(stripState)}`,
    );
  }
  return stripState;
}

async function wheelBoxToEnd(page, boxSel, itemSel) {
  const point = await page.evaluate((bs) => {
    const body = document.querySelector(".floor-body");
    if (body) body.scrollTop = 0;
    for (const el of document.querySelectorAll(".floor-stations-box, .floor-next-box, .floor-done-box")) {
      el.scrollTop = 0;
    }
    const box = document.querySelector(bs);
    if (!box) return null;
    if (body && getComputedStyle(body).overflowY !== "visible") {
      const br = box.getBoundingClientRect();
      const fr = body.getBoundingClientRect();
      if (br.top > fr.bottom - 40) {
        body.scrollTop += br.top - fr.top - 12;
      }
    }
    const br = box.getBoundingClientRect();
    const fr = body ? body.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    const visTop = Math.max(0, fr.top, br.top);
    const visBottom = Math.min(window.innerHeight, fr.bottom, br.bottom);
    return {
      x: br.x + br.width / 2,
      y: Math.max(visTop + 4, Math.min(visBottom - 4, visTop + Math.min((visBottom - visTop) / 2, 60))),
      visTop,
      visBottom,
    };
  }, boxSel);
  await page.waitForTimeout(100);
  assert.ok(point && point.visBottom > point.visTop + 4, `missing visible bounding box for ${boxSel} (${JSON.stringify(point)})`);
  await page.mouse.move(point.x, point.y);

  let prev = "";
  let stagnant = 0;
  let everFullyInWindow = false;
  const checkLastVisible = () => page.evaluate(({ bs, is }) => {
    const box = document.querySelector(bs);
    const body = document.querySelector(".floor-body");
    const items = [...(box?.querySelectorAll(is) ?? [])];
    const last = items[items.length - 1];
    const r = last ? last.getBoundingClientRect() : null;
    const fr = body ? body.getBoundingClientRect() : null;
    const visTop = fr ? Math.max(0, fr.top) : 0;
    const visBot = fr ? Math.min(window.innerHeight, fr.bottom) : window.innerHeight;
    const fullyInWin = Boolean(r && r.height > 0 && r.top >= visTop - 1 && r.bottom <= visBot + 1);
    return {
      key: `${Math.round(box?.scrollTop ?? 0)}:${Math.round(body?.scrollTop ?? 0)}`,
      fullyInWin,
      distanceToFit: r ? r.bottom - visBot : 0,
    };
  }, { bs: boxSel, is: itemSel });
  let snap = await checkLastVisible();
  if (snap.fullyInWin) everFullyInWindow = true;
  for (let i = 0; i < 60; i++) {
    // A full wheel increment can jump past the range where a tall card fits.
    const delta = snap.distanceToFit > 0 ? Math.min(140, Math.ceil(snap.distanceToFit) + 2) : 140;
    await page.mouse.wheel(0, delta);
    await page.waitForTimeout(80);
    snap = await checkLastVisible();
    if (snap.fullyInWin) everFullyInWindow = true;
    if (snap.key === prev) {
      stagnant += 1;
      if (stagnant < 3) {
        await page.waitForTimeout(300);
      } else {
        break;
      }
    } else {
      stagnant = 0;
      prev = snap.key;
    }
  }

  const end = await page.evaluate(({ bs, is }) => {
    const box = document.querySelector(bs);
    const body = document.querySelector(".floor-body");
    const items = [...(box?.querySelectorAll(is) ?? [])];
    const last = items[items.length - 1];
    const boxCs = box ? getComputedStyle(box) : null;
    const visibleCues = [...document.querySelectorAll(".floor-scroll-more-cue")].filter(
      (el) => getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 0,
    ).length;
    const fr = body ? body.getBoundingClientRect() : null;
    const visTop = fr ? Math.max(0, fr.top) : 0;
    const visBot = fr ? Math.min(window.innerHeight, fr.bottom) : window.innerHeight;
    // Also verify explicitly scrolling the last item into view keeps it whole inside the scroller.
    let scrollIntoViewFits = false;
    let scrollIntoViewRect = null;
    if (last) {
      last.scrollIntoView({ block: "nearest", behavior: "instant" });
      const r = last.getBoundingClientRect();
      scrollIntoViewFits = r.height > 0 && r.top >= visTop - 1 && r.bottom <= visBot + 1;
      scrollIntoViewRect = { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height), visTop: Math.round(visTop), visBot: Math.round(visBot) };
    }
    return {
      bodyScrollTop: body ? Math.round(body.scrollTop) : 0,
      bodyMaxScroll: body ? Math.round(body.scrollHeight - body.clientHeight) : 0,
      boxOverflowY: boxCs?.overflowY ?? "",
      boxScrollTop: box ? Math.round(box.scrollTop) : 0,
      boxMaxScroll: box ? Math.round(box.scrollHeight - box.clientHeight) : 0,
      lastBottom: last ? Math.round(last.getBoundingClientRect().bottom) : -1,
      lastTop: last ? Math.round(last.getBoundingClientRect().top) : -1,
      winH: window.innerHeight,
      visibleCues,
      scrollIntoViewFits,
      scrollIntoViewRect,
    };
  }, { bs: boxSel, is: itemSel });
  return { ...end, everFullyInWindow };
}

async function checkNoNestedAndNoOverlap(page, label) {
  const state = await page.evaluate(() => {
    const win = document.querySelector(".floor-win");
    const body = document.querySelector(".floor-body");
    const map = document.querySelector(".floor-map");
    const mapScroll = document.querySelector(".floor-map-scroll");
    const work = document.querySelector(".floor-work");
    const workCols = [...document.querySelectorAll(".floor-work-col")];
    const moving = document.querySelector(".floor-moving");
    const next = document.querySelector(".floor-next");
    const done = document.querySelector(".floor-done");
    const strip = document.querySelector('[data-testid="floor-finish-strip"]');
    const liveGroup = document.querySelector('[data-testid="floor-live-group"]');
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), h: Math.round(r.height) };
    };
    const boxStates = [".floor-map", ".floor-map-scroll", ".floor-work", ".floor-work-col", ".floor-stations-box", ".floor-next-box", ".floor-done-box"]
      .flatMap((sel) => [...document.querySelectorAll(sel)].map((el) => {
        const cs = getComputedStyle(el);
        return {
          sel,
          overflowY: cs.overflowY,
          scrollH: Math.round(el.scrollHeight),
          clientH: Math.round(el.clientHeight),
        };
      }));
    const nestedScrollers = [...document.querySelectorAll(".floor-win *")]
      .filter((el) => {
        if (el.classList.contains("floor-body")) return false;
        const cs = getComputedStyle(el);
        const oy = cs.overflowY;
        return (oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 1;
      })
      .map((el) => ({ cls: el.className, scrollH: Math.round(el.scrollHeight), clientH: Math.round(el.clientHeight) }));
    const visibleCues = [...document.querySelectorAll(".floor-scroll-more-cue, .floor-below-cue")]
      .filter((el) => getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 0)
      .map((el) => el.className);
    return {
      winW: win ? Math.round(win.getBoundingClientRect().width) : 0,
      isStacked: work ? getComputedStyle(work).flexDirection === "column" : false,
      bodyOverflowY: body ? getComputedStyle(body).overflowY : "",
      bodyScrollH: body ? Math.round(body.scrollHeight) : 0,
      bodyClientH: body ? Math.round(body.clientHeight) : 0,
      mapBottom: map ? Math.round(map.getBoundingClientRect().bottom) : null,
      mapScrollBottom: mapScroll ? Math.round(mapScroll.getBoundingClientRect().bottom) : null,
      mapRect: rect(map),
      workRect: rect(work),
      workColRects: workCols.map(rect),
      movingRect: rect(moving),
      nextRect: rect(next),
      doneRect: rect(done),
      stripRect: rect(strip),
      liveGroupPosition: liveGroup ? getComputedStyle(liveGroup).position : "",
      boxStates,
      nestedScrollers,
      visibleCues,
    };
  });

  assert.ok(
    state.bodyOverflowY === "auto" || state.bodyOverflowY === "scroll",
    `UX M1 ${label}: .floor-body must be the scroller (${state.bodyOverflowY})`,
  );
  assert.deepEqual(state.nestedScrollers, [], `UX M1 ${label}: no nested scroller allowed (${JSON.stringify(state.nestedScrollers)})`);
  for (const b of state.boxStates) {
    assert.equal(b.overflowY, "visible", `UX M1 ${label}: ${b.sel} must be overflow-y: visible (${JSON.stringify(b)})`);
    assert.ok(b.scrollH <= b.clientH + 1, `UX M1 ${label}: ${b.sel} must take full content height (${JSON.stringify(b)})`);
  }
  assert.equal(state.liveGroupPosition, "static", `UX M1 ${label}: .floor-live-group must not stay sticky`);
  assert.deepEqual(state.visibleCues, [], `UX M1 ${label}: no scroll/below cues allowed in single-scroll layout (${JSON.stringify(state.visibleCues)})`);

  const checkNoOverlap = (a, b, pair) => {
    if (!a || !b || a.h <= 0 || b.h <= 0) return;
    const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    assert.ok(!(ox > 1 && oy > 1), `UX M1 ${label}: ${pair} overlaps (${JSON.stringify({ a, b })})`);
  };
  const checkOrder = (a, b, pair) => {
    if (a && b && a.h > 0 && b.h > 0) {
      assert.ok(a.bottom <= b.top + 1, `UX M1 ${label}: ${pair} overlaps (${JSON.stringify({ a, b })})`);
    }
  };
  checkOrder(state.mapRect, state.workRect, "map -> work");
  checkOrder(state.workRect, state.stripRect, "work -> strip");
  checkNoOverlap(state.movingRect, state.nextRect, "moving / next");
  checkNoOverlap(state.movingRect, state.doneRect, "moving / done");
  checkNoOverlap(state.nextRect, state.doneRect, "next / done");
  if (state.isStacked) {
    checkOrder(state.movingRect, state.nextRect, "moving -> next");
    checkOrder(state.nextRect, state.doneRect, "next -> done");
  }
  return state;
}

async function checkFocusedLastCard(page, label, itemSels) {
  const results = await page.evaluate(async (sels) => {
    const body = document.querySelector(".floor-body");
    if (!body) return { error: "missing .floor-body" };
    const issues = [];
    for (const sel of sels) {
      const items = [...document.querySelectorAll(sel)];
      const last = items[items.length - 1];
      if (!last) {
        issues.push(`missing ${sel}`);
        continue;
      }
      body.scrollTop = 0;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      last.focus({ preventScroll: false });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const br = body.getBoundingClientRect();
      const ir = last.getBoundingClientRect();
      if (ir.top < br.top - 0.5 || ir.bottom > br.bottom + 0.5) {
        issues.push(`${sel} last card clipped when focused (item ${ir.top.toFixed(1)}..${ir.bottom.toFixed(1)}, body ${br.top.toFixed(1)}..${br.bottom.toFixed(1)})`);
      }
    }
    return { issues };
  }, itemSels);
  if (results.error) assert.fail(`UX M1 ${label}: ${results.error}`);
  assert.deepEqual(results.issues, [], `UX M1 ${label}: ${results.issues.join("; ")}`);
}

async function runShortViewportCases(t, cases, workTimeoutMs = 120_000) {
  await withBrowserSession({ signal: t.signal, workTimeoutMs, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    for (const c of cases) {
      const label = `${c.width}x${c.height} theme=${c.theme} mv=${c.mvCount}${c.iPhone ? " iPhone" : ""}${c.minTiles ? ` tiles>=${c.minTiles}` : ""} rep=${c.rep}`;
      const fx = makeReachFixtures(c.mvCount, c.nextCount, 22);
      const { page, context } = await openPage({
        contextOptions: {
          viewport: { width: c.width, height: c.height },
          colorScheme: c.theme,
          ...(c.iPhone ? { isMobile: true, hasTouch: true, userAgent: UX_M1_IPHONE_UA } : {}),
        },
        initScript: makeInitScript(fx.agents, c.theme),
        routeHandlers: makeRoutes(fx),
        url,
      });
      await openClassic(page);
      await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(250);
      if (c.shot) await maybeShot(page, c.shot);

      if (c.minTiles) {
        const tileCount = await page.locator(".floor-map-grid.is-active-grid .floor-tile").count();
        assert.ok(tileCount >= c.minTiles, `UX M1 ${label}: expected >= ${c.minTiles} active map tiles, got ${tileCount}`);
      }

      const layoutState = await checkNoNestedAndNoOverlap(page, label);
      const isStacked = layoutState.isStacked;

      const mv = await wheelBoxToEnd(page, ".floor-stations-box", ".floor-station");
      assert.equal(mv.visibleCues, 0, `UX M1 ${label}: no false 'more below' cue (${JSON.stringify(mv)})`);
      assert.ok(
        mv.bodyMaxScroll > 0 && mv.bodyScrollTop > 0,
        `UX M1 ${label}: wheeling over Moving now must scroll .floor-body (${JSON.stringify(mv)})`,
      );
      assert.equal(mv.boxScrollTop, 0, `UX M1 ${label}: Moving now box must not scroll independently (${JSON.stringify(mv)})`);
      assert.ok(
        (mv.everFullyInWindow || (isStacked && mv.scrollIntoViewFits)) && mv.lastBottom <= mv.winH + 1,
        `UX M1 ${label}: last Moving now card must be fully reachable inside ${mv.winH}px window (${JSON.stringify(mv)})`,
      );
      if (c.mvCount === 8 && !isStacked) {
        assert.ok(
          mv.lastBottom > 0 && mv.lastBottom <= mv.winH + 1,
          `UX M1 ${label}: last Moving now card bottom (${mv.lastBottom}) must end inside ${mv.winH}px window (${JSON.stringify(mv)})`,
        );
      }

      const nx = await wheelBoxToEnd(page, ".floor-next-box", ".floor-next-item");
      assert.equal(nx.visibleCues, 0, `UX M1 ${label}: no false 'more below' cue (${JSON.stringify(nx)})`);
      assert.ok(
        nx.bodyMaxScroll > 0 && nx.bodyScrollTop > 0,
        `UX M1 ${label}: wheeling over Next up must scroll .floor-body (${JSON.stringify(nx)})`,
      );
      assert.equal(nx.boxScrollTop, 0, `UX M1 ${label}: Next up box must not scroll independently (${JSON.stringify(nx)})`);
      assert.ok(
        (nx.everFullyInWindow || (isStacked && nx.scrollIntoViewFits)) && nx.lastBottom <= nx.winH + 1,
        `UX M1 ${label}: last Next up item must be fully reachable inside ${nx.winH}px window (${JSON.stringify(nx)})`,
      );

      await checkStripAtEnd(page, label);
      if (c.shot) await maybeShot(page, c.shot.replace(".png", "-end.png"));

      if (c.iPhone) {
        // Sideways phone: wheeling past the end of .floor-body must not move the outer page.
        for (let i = 0; i < 10; i++) {
          await page.mouse.wheel(0, 600);
          await page.waitForTimeout(40);
        }
        const outerScroll = await page.evaluate(() => ({
          winY: Math.round(window.scrollY),
          docTop: Math.round(document.documentElement.scrollTop),
          bodyTop: Math.round(document.body.scrollTop),
        }));
        assert.deepEqual(outerScroll, { winY: 0, docTop: 0, bodyTop: 0 }, `UX M1 ${label}: page behind app must not move (${JSON.stringify(outerScroll)})`);
      }

      await checkFocusedLastCard(page, label, [".floor-station", ".floor-next-item", ".floor-fin-item"]);

      await context.close();
    }
  });
}

test("Floor UX M1: short 844x390 sideways phone scrolls only .floor-body (1 & 8 cards, light/dark)", { skip }, async (t) => {
  await runShortViewportCases(t, [
    { width: 844, height: 390, theme: "dark", mvCount: 1, nextCount: 15, rep: 1, iPhone: true, shot: "844x390-dark-mv1.png" },
    { width: 844, height: 390, theme: "light", mvCount: 1, nextCount: 15, rep: 1, iPhone: true, shot: "844x390-light-mv1.png" },
    { width: 844, height: 390, theme: "dark", mvCount: 8, nextCount: 15, rep: 1, iPhone: true, shot: "844x390-dark-mv8.png" },
    { width: 844, height: 390, theme: "light", mvCount: 8, nextCount: 15, rep: 1, iPhone: true, shot: "844x390-light-mv8.png" },
  ], 120_000);
});

test("Floor UX M1: short 1244x450 desktop scrolls only .floor-body (1 & 3 cards, light/dark)", { skip }, async (t) => {
  await runShortViewportCases(t, [
    { width: 1244, height: 450, theme: "dark", mvCount: 1, nextCount: 15, rep: 1, shot: "1244x450-dark-mv1.png" },
    { width: 1244, height: 450, theme: "light", mvCount: 1, nextCount: 15, rep: 1, shot: "1244x450-light-mv1.png" },
    { width: 1244, height: 450, theme: "dark", mvCount: 3, nextCount: 15, rep: 1, shot: "1244x450-dark-mv3.png" },
    { width: 1244, height: 450, theme: "light", mvCount: 3, nextCount: 15, rep: 1, shot: "1244x450-light-mv3.png" },
  ], 120_000);
});

test("Floor UX M1: short 1244x450 desktop scrolls only .floor-body (8 cards, dark/light & repeats)", { skip }, async (t) => {
  await runShortViewportCases(t, [
    { width: 1244, height: 450, theme: "dark", mvCount: 8, nextCount: 15, rep: 1, shot: "1244x450-dark-mv8.png" },
    { width: 1244, height: 450, theme: "light", mvCount: 8, nextCount: 15, rep: 1, shot: "1244x450-light-mv8.png" },
    { width: 1244, height: 450, theme: "light", mvCount: 8, nextCount: 15, rep: 2, shot: "" },
    { width: 1244, height: 450, theme: "light", mvCount: 8, nextCount: 15, rep: 3, shot: "" },
  ], 120_000);
});

test("Floor UX M1: short 1244x400 desktop scrolls only .floor-body (1 & 8 cards, light/dark)", { skip }, async (t) => {
  await runShortViewportCases(t, [
    { width: 1244, height: 400, theme: "dark", mvCount: 1, nextCount: 15, rep: 1, shot: "1244x400-dark-mv1.png" },
    { width: 1244, height: 400, theme: "light", mvCount: 1, nextCount: 15, rep: 1, shot: "1244x400-light-mv1.png" },
    { width: 1244, height: 400, theme: "dark", mvCount: 8, nextCount: 15, rep: 1, shot: "1244x400-dark-mv8.png" },
    { width: 1244, height: 400, theme: "light", mvCount: 8, nextCount: 15, rep: 1, shot: "1244x400-light-mv8.png" },
  ], 120_000);
});

test("Floor UX M1: wide short 2560x450 desktop scrolls only .floor-body (1 & 8 cards, >=68 map tiles)", { skip }, async (t) => {
  await runShortViewportCases(t, [
    { width: 2560, height: 450, theme: "dark", mvCount: 1, nextCount: 62, minTiles: 68, rep: 1, shot: "2560x450-dark-mv1-68tiles.png" },
    { width: 2560, height: 450, theme: "dark", mvCount: 8, nextCount: 62, minTiles: 68, rep: 1, shot: "2560x450-dark-mv8-68tiles.png" },
  ], 120_000);
});

test("Floor UX M1: 1244x450 desktop with 32 active map tiles leaves no nested scroller", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    // Code M2: 32 active map tiles at 1244x450 leave no nested scroller (.floor-body is the only scroller).
    const fx = makeReachFixtures(8, 25, 22);
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1244, height: 450 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents, "dark"),
      routeHandlers: makeRoutes(fx),
      url,
    });
    await openClassic(page);
    await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(250);
    const mapCheck = await page.evaluate(() => {
      const tiles = document.querySelectorAll(".floor-map-grid.is-active-grid .floor-tile").length;
      const map = document.querySelector(".floor-map");
      const mapScroll = document.querySelector(".floor-map-scroll");
      const liveGroup = document.querySelector('[data-testid="floor-live-group"]');
      const nestedScrollers = [...document.querySelectorAll(".floor-win *")]
        .filter((el) => {
          if (el.classList.contains("floor-body")) return false;
          const cs = getComputedStyle(el);
          const oy = cs.overflowY;
          return (oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 1;
        })
        .map((el) => ({ cls: el.className, scrollH: Math.round(el.scrollHeight), clientH: Math.round(el.clientHeight) }));
      return {
        tiles,
        mapOverflowY: map ? getComputedStyle(map).overflowY : "",
        mapScrollOverflowY: mapScroll ? getComputedStyle(mapScroll).overflowY : "",
        mapScrollH: mapScroll ? Math.round(mapScroll.scrollHeight) : 0,
        mapClientH: mapScroll ? Math.round(mapScroll.clientHeight) : 0,
        liveGroupPosition: liveGroup ? getComputedStyle(liveGroup).position : "",
        nestedScrollers,
      };
    });
    assert.ok(mapCheck.tiles >= 32, `M2: expected >= 32 active map tiles, got ${mapCheck.tiles}`);
    assert.equal(mapCheck.mapOverflowY, "visible", `M2: .floor-map must be overflow-y: visible (${JSON.stringify(mapCheck)})`);
    assert.equal(mapCheck.mapScrollOverflowY, "visible", `M2: .floor-map-scroll must be overflow-y: visible (${JSON.stringify(mapCheck)})`);
    assert.ok(mapCheck.mapScrollH <= mapCheck.mapClientH + 1, `M2: .floor-map-scroll must not clip content (${JSON.stringify(mapCheck)})`);
    assert.equal(mapCheck.liveGroupPosition, "static", `M2: .floor-live-group must not stay sticky over .floor-body (${JSON.stringify(mapCheck)})`);
    assert.deepEqual(mapCheck.nestedScrollers, [], `M2: 32 map tiles must leave no nested scroller (${JSON.stringify(mapCheck)})`);
    await checkStripAtEnd(page, "1244x450-32tiles");
    await maybeShot(page, "1244x450-dark-32tiles-end.png");
    await context.close();
  });
});

test("Floor UX M1: 1366x768 desktop keeps nested box scroll and 420px timeline min-height", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const url = `${baseUrl}/?team=${P}&agent=station%3Atimeline`;
    // Taller window (1366x768): the boxes and map still scroll on their own, and .shell-v2-timeline keeps min-height: 420px.
    const fx = makeReachFixtures(8, 25, 22);
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1366, height: 768 }, colorScheme: "light" },
      initScript: makeInitScript(fx.agents, "light"),
      routeHandlers: makeRoutes(fx),
      url,
    });
    await openClassic(page);
    await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(250);

    const tallState = await page.evaluate(() => {
      const tl = document.querySelector(".shell-v2-timeline");
      const mapScroll = document.querySelector(".floor-map-scroll");
      return {
        tlMinH: tl ? getComputedStyle(tl).minHeight : "",
        mapScrollOverflowY: mapScroll ? getComputedStyle(mapScroll).overflowY : "",
        boxes: [".floor-stations-box", ".floor-next-box", ".floor-done-box"].map((sel) => {
          const el = document.querySelector(sel);
          const cs = el ? getComputedStyle(el) : null;
          return {
            sel,
            overflowY: cs?.overflowY ?? "",
            scrollH: el ? Math.round(el.scrollHeight) : 0,
            clientH: el ? Math.round(el.clientHeight) : 0,
          };
        }),
      };
    });
    assert.equal(tallState.tlMinH, "420px", `1366x768: .shell-v2-timeline must keep min-height: 420px (${JSON.stringify(tallState)})`);
    assert.equal(tallState.mapScrollOverflowY, "auto", `1366x768: .floor-map-scroll must keep overflow-y: auto (${JSON.stringify(tallState)})`);
    for (const b of tallState.boxes) {
      assert.equal(b.overflowY, "auto", `1366x768: ${b.sel} must keep overflow-y: auto (${JSON.stringify(tallState.boxes)})`);
      assert.ok(b.scrollH > b.clientH + 1, `1366x768: ${b.sel} must scroll on its own (${JSON.stringify(tallState.boxes)})`);
    }

    const mvTall = await wheelBoxToEnd(page, ".floor-stations-box", ".floor-station");
    assert.ok(mvTall.boxMaxScroll > 0 && mvTall.boxScrollTop > 0, `1366x768: wheeling over Moving now must scroll its own box (${JSON.stringify(mvTall)})`);
    assert.equal(mvTall.bodyMaxScroll, 0, `1366x768: .floor-body must not overflow (${JSON.stringify(mvTall)})`);
    assert.ok(mvTall.lastBottom > 0 && mvTall.lastBottom <= mvTall.winH + 1, `1366x768: last card bottom (${mvTall.lastBottom}) must end inside ${mvTall.winH}px (${JSON.stringify(mvTall)})`);

    const nxTall = await wheelBoxToEnd(page, ".floor-next-box", ".floor-next-item");
    assert.ok(nxTall.boxMaxScroll > 0 && nxTall.boxScrollTop > 0, `1366x768: wheeling over Next up must scroll its own box (${JSON.stringify(nxTall)})`);
    assert.ok(nxTall.lastBottom > 0 && nxTall.lastBottom <= nxTall.winH + 1, `1366x768: last Next up item bottom (${nxTall.lastBottom}) must end inside ${nxTall.winH}px (${JSON.stringify(nxTall)})`);

    await context.close();
  });
});

test("Floor UX M1: 390x844 phone does not scroll outer page", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    // Phone: wheel/scroll past bottom of Floor must not scroll the outer document behind the app.
    const fxPhone = makeReachFixtures(8, 15, 22);
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: "dark", isMobile: true, hasTouch: true },
      initScript: makeInitScript(fxPhone.agents, "dark"),
      routeHandlers: makeRoutes(fxPhone),
      url: `${baseUrl}/?team=${P}`,
    });
    const tab = page.getByRole("tab", { name: "Timeline" });
    await tab.waitFor({ state: "visible", timeout: 15_000 });
    await tab.click();
    await openClassic(page);
    await page.getByTestId("floor-moving").waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(200);
    const expandBtn = page.getByTestId("floor-moving-more");
    if (await expandBtn.isVisible().catch(() => false)) {
      await expandBtn.click();
      await page.waitForTimeout(150);
    }
    const workRect = await page.locator(".floor-work").boundingBox();
    assert.ok(workRect, "missing .floor-work on phone");
    await page.mouse.move(workRect.x + workRect.width / 2, workRect.y + workRect.height / 2);
    for (let i = 0; i < 12; i++) {
      await page.mouse.wheel(0, 600);
      await page.waitForTimeout(60);
    }
    const phoneScroll = await page.evaluate(() => ({
      winY: Math.round(window.scrollY),
      docTop: Math.round(document.documentElement.scrollTop),
      bodyTop: Math.round(document.body.scrollTop),
    }));
    assert.deepEqual(phoneScroll, { winY: 0, docTop: 0, bodyTop: 0 }, `phone outer page must not scroll (${JSON.stringify(phoneScroll)})`);
    await context.close();
  });
});

test("Floor supervision opt-in shows one state per card with One Chat and stacks on phone", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.parse("2026-12-31T17:00:00Z");
    const fx = makeReachFixtures(8, 12, 21, now);
    linkMovingSteps(fx, "solid-w42-restart-mutex");
    fx.agents.find(agent => agent.id === "hw-m-1").labels.part = "prom-crane/p1";
    fx.promisesPayload.promises.push({
      id: "prom-harbor",
      title: "Harbor Safety Pack",
      detail: "Grouped canonical promise parts for supervision testing.",
      order: 2,
      updatedAt: new Date(now - 10 * 60_000).toISOString(),
      groups: [{ id: "g1", title: "Safety" }],
      parts: [
        { id: "p1", title: "Alarm loop", groupId: "g1", image: null, pieces: [{ id: "pc1", text: "Alarm", done: false }], ready: false, working: [] },
        { id: "p2", title: "Latch check", groupId: "g1", image: null, pieces: [{ id: "pc2", text: "Latch", done: false }], ready: false, working: [] },
      ],
    }, {
      id: "prom-saved-ideas",
      title: "Work through the saved ideas",
      detail: "Canonical parts for saved ideas coming queue.",
      order: 3,
      updatedAt: new Date(now - 10 * 60_000).toISOString(),
      groups: [{ id: "g1", title: "Ideas" }],
      parts: Array.from({ length: 9 }, (_, i) => ({
        id: `p${i + 1}`, title: `Saved idea ${i + 1}`, groupId: "g1", image: null,
        pieces: [{ id: `pc${i + 1}`, text: `Idea ${i + 1}`, done: i === 0 }], ready: false, working: [],
      })),
    });
    for (let p = 3; p <= 9; p++) {
      const at = new Date(now - (20 + p) * 60_000).toISOString();
      const unitId = `saved-ideas-sweep-p${p}`;
      const agentId = `hw-si-${p}`;
      fx.agents.push({
        id: agentId, provider: "gemini", model: "gemini-pro", title: "Planner", status: "done", archived: true,
        cwd: `/home/u/.vibesquad/worktrees/${P}/${unitId}`,
        lastActivityAt: at, updatedAt: at,
        lastMessage: `Queued plan notes for saved idea ${p}.`,
        labels: {
          team: P, lane: "dock", role: "worker", profile: "implement",
          part: `prom-saved-ideas/p${p}`,
        },
      });
      fx.status.work.push({
        workId: unitId, project: P, lane: "dock", state: "queued",
        nextAction: `Part ${p} of Work through the saved ideas`,
        dispatch: { attempts: [{ ts: at, agentId, profile: "implement" }] },
      });
    }
    const extraMoving = [
      { id: "mv-extra-1", unit: "beacon-relay-1", feat: "Beacon Relay 1", part: "prom-harbor/p1" },
      { id: "mv-extra-2", unit: "beacon-relay-2", feat: "Beacon Relay 2", part: "prom-harbor/p2" },
      { id: "mv-extra-3", unit: "winch-brake-1", feat: "Winch Brake 1" },
      { id: "mv-extra-4", unit: "winch-brake-2", feat: "Winch Brake 2" },
      { id: "mv-extra-5", unit: "winch-brake-3", feat: "Winch Brake 3" },
    ];
    for (const [idx, spec] of extraMoving.entries()) {
      const at = new Date(now - (12 + idx) * 60_000).toISOString();
      const agentId = `hw-mx-${idx + 1}`;
      fx.agents.push({
        id: agentId, provider: "gemini", model: "gemini-pro", title: "Builder", status: "running",
        cwd: `/home/u/.vibesquad/worktrees/${P}/${spec.unit}`,
        activeTurn: { turnId: `tx-${idx}`, startedAt: at }, lastActivityAt: at, updatedAt: at,
        openToolName: "Edit module", openToolSince: now - 60_000,
        lastMessage: `Working on ${spec.feat}.`,
        labels: {
          team: P, lane: "dock", role: "worker", profile: "implement",
          unit: spec.unit, feature: spec.feat, ...(spec.part ? { part: spec.part } : {}),
        },
      });
      fx.status.work.push({
        workId: spec.unit, project: P, lane: "dock", state: "active", nextAction: spec.feat,
        dispatch: { attempts: [{ ts: at, agentId }] },
      });
    }
    const work = fx.status.work.find(work => work.workId === "d-item-2");
    work.publish.sha = "abc0001";
    const recorded = fx.status.laneNext[`${P}/dock`].find(unit => unit.id === work.workId);
    const longReason = "Wait for the deployment window and confirmation from the staging operator before starting";
    fx.status.work.push({
      workId: "confirm-dock-access", project: P, lane: "dock", state: "parked",
      nextAction: "Confirm dock access",
      retired: { outcome: "needs-owner", reason: "AUTHORITY_REQUIRED", ts: new Date(now - 90_000).toISOString() },
    });
    for (let i = 1; i <= 8; i++) {
      fx.status.work.push({
        workId: `frozen-hold-${i}`, project: P, lane: "dock", state: "blocked",
        nextAction: `Hold berth gate ${i}`,
        blockReason: i === 1 ? longReason : `Waiting for berth clearance ${i}`,
      });
    }
    fx.status.laneFeatureUnits = {
      [`${P}/dock`]: [{
        ...recorded, status: " DONE ", commit: work.publish.sha,
        completion: { scope: "milestone", outcomes: [{ title: "Walkthrough", detail: "Open the dock checklist from the berth menu." }] },
      }],
    };
    const base = `${baseUrl}/?team=${P}&focus=1&agent=station%3Atimeline`;
    const shots = process.env.FLOOR_SUPERVISION_SHOTS_DIR;
    const previewTestId = "floor-supervision";
    const mapTestId = "floor-map";
    const variants = [
      { width: 1440, height: 900 },
      { width: 1920, height: 1080 },
      { width: 412, height: 960 },
      { width: 320, height: 720 },
    ];

    for (const { width, height } of variants) {
      const phone = width <= 412;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width, height }, isMobile: phone, hasTouch: phone, colorScheme: "dark" },
        initScript: makeInitScript(fx.agents),
        routeHandlers: makeRoutes(fx),
      });
      await page.clock.setFixedTime(now);
      if (phone) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, right: 8, bottom: 16, left: 8 } });
      }
      if (width === 1440) {
        await page.goto(base);
        await openClassic(page);
        await page.getByTestId(mapTestId).waitFor();
        assert.equal(await page.getByTestId(previewTestId).count(), 0);
        assert.equal(await page.getByTestId("floor-supervision-toggle").count(), 0);
      }
      await page.goto(`${phone ? `${baseUrl}/?team=${P}` : base}&floor-supervision`);
      if (phone) await page.getByRole("tab", { name: "Timeline" }).click();
      const preview = page.getByTestId(previewTestId);
      const bands = ["Moving", "Frozen", "Coming"].map(label => preview.getByRole("region", { name: label }));
      const initialRowCounts = [];
      for (const band of bands) {
        const directRows = band.locator(":scope > ul.floor-supervision-cards > li");
        await directRows.first().waitFor();
        const count = await directRows.count();
        initialRowCounts.push(count);
        if (phone) {
          await band.getByRole("button", { name: /^\d+ more/ }).waitFor();
          assert.equal(count, 3);
        } else {
          assert.ok(count >= 3, `expected at least 3 desktop rows, got ${count}`);
          if (width === 1440) await band.getByRole("button", { name: /^\d+ more/ }).waitFor();
        }
      }
      const boxes = await Promise.all(bands.map(band => band.boundingBox()));
      const bounds = await preview.boundingBox();
      assert.ok(boxes.every(box => box && box.x >= bounds.x && box.x + box.width <= bounds.x + bounds.width + 1));
      if (phone) {
        assert.ok(boxes.every(box => box.x >= 8 && box.x + box.width <= width - 8));
        assert.ok(boxes[0].y + boxes[0].height <= boxes[1].y && boxes[1].y + boxes[1].height <= boxes[2].y);
      } else {
        const chat = page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Overlord chat" });
        await chat.waitFor();
        const chatBox = await chat.boundingBox();
        assert.ok(boxes.every(box => box.y === boxes[0].y && box.y + box.height <= height));
        assert.ok(boxes[0].x < boxes[1].x && boxes[1].x < boxes[2].x && boxes[2].x + boxes[2].width <= chatBox.x);
        const fit = await preview.evaluate(el => {
          const body = el.closest(".floor-body");
          const bodyRect = body.getBoundingClientRect();
          const landedRect = el.querySelector(".floor-supervision-landed").getBoundingClientRect();
          const bandChecks = [...el.querySelectorAll(".floor-supervision-band")].map(band => {
            const bandRect = band.getBoundingClientRect();
            const more = band.querySelector(".floor-supervision-more");
            const moreRect = more?.getBoundingClientRect() ?? null;
            return {
              state: band.dataset.state,
              bandBottom: bandRect.bottom,
              landedTop: landedRect.top,
              moreBottom: moreRect?.bottom ?? null,
              fitsFooter: bandRect.bottom <= landedRect.top + 1,
              fitsMore: !moreRect || moreRect.bottom <= bandRect.bottom + 1,
            };
          });
          return {
            scrollTop: body.scrollTop,
            scrollHeight: body.scrollHeight,
            clientHeight: body.clientHeight,
            landedBottom: landedRect.bottom,
            bodyBottom: bodyRect.bottom,
            bandChecks,
          };
        });
        assert.ok(fit.scrollTop === 0 && fit.scrollHeight <= fit.clientHeight, `closed preview overflows: ${JSON.stringify(fit)}`);
        assert.ok(fit.landedBottom <= fit.bodyBottom + 1 && fit.landedBottom <= height + 1, `footer clipped: ${JSON.stringify(fit)}`);
        assert.ok(fit.bandChecks.every(b => b.fitsFooter && b.fitsMore), `band or Show more clipped: ${JSON.stringify(fit.bandChecks)}`);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.equal(await page.getByTestId(mapTestId).count(), 0);

      if (shots && (width === 1440 || width === 412)) {
        await page.screenshot({ path: path.join(shots, `floor-supervision-${width}.png`) });
      }

      for (const [index, band] of bands.entries()) {
        const more = band.getByRole("button", { name: /^\d+ more/ });
        if (await more.count() === 0) continue;
        const directRows = band.locator(":scope > ul.floor-supervision-cards > li");
        await more.click();
        const fewer = band.getByRole("button", { name: /^Show fewer/ });
        assert.equal(await fewer.getAttribute("aria-expanded"), "true");
        assert.ok(await directRows.count() > initialRowCounts[index]);
        if (width === 1440 && index === 2) {
          const overflow = await preview.evaluate(el => {
            const body = el.closest(".floor-body");
            return { scrollHeight: body.scrollHeight, clientHeight: body.clientHeight };
          });
          assert.ok(overflow.scrollHeight > overflow.clientHeight, `expanded Coming should exercise scroll overflow: ${JSON.stringify(overflow)}`);
          const lastCard = directRows.last();
          await lastCard.scrollIntoViewIfNeeded();
          await fewer.scrollIntoViewIfNeeded();
          const reached = await preview.evaluate(el => {
            const body = el.closest(".floor-body");
            const bodyRect = body.getBoundingClientRect();
            const coming = el.querySelector('.floor-supervision-band[data-state="coming"]');
            const last = coming.querySelector(":scope > ul.floor-supervision-cards > li:last-child").getBoundingClientRect();
            const btn = coming.querySelector(".floor-supervision-more").getBoundingClientRect();
            return { scrollTop: body.scrollTop, lastInView: last.top < bodyRect.bottom && last.bottom > bodyRect.top, btnInView: btn.bottom <= bodyRect.bottom + 1 };
          });
          assert.ok(reached.scrollTop > 0 && reached.lastInView && reached.btnInView, `cannot reach last expanded card: ${JSON.stringify(reached)}`);
        }
        await fewer.click();
        assert.equal(await directRows.count(), initialRowCounts[index]);
        if (width === 1440 && index === 2) {
          const restored = await preview.evaluate(el => {
            const body = el.closest(".floor-body");
            return { scrollHeight: body.scrollHeight, clientHeight: body.clientHeight };
          });
          assert.ok(restored.scrollHeight <= restored.clientHeight, `collapsing Coming should restore closed fit: ${JSON.stringify(restored)}`);
        }
      }

      const moving = bands[0].getByTestId("floor-supervision-card").filter({ hasText: "Tide Lock Controls" });
      assert.match(await moving.innerText(), /Feature/);
      assert.match(await moving.innerText(), /Part of Gate loop/);
      assert.doesNotMatch(await moving.innerText(), /Reviewing tide lock scroll checks/);
      assert.doesNotMatch(await preview.innerText(), /Scope unrecorded/);
      assert.equal(await moving.locator("details.floor-supervision-reason").count(), 0, "short reason stays plain text");
      await moving.getByRole("button", { name: "Inspect Tide Lock Controls" }).click();
      const inspector = page.getByTestId("floor-inspector");
      await inspector.waitFor();
      assert.match(await inspector.innerText(), /Reviewing tide lock scroll checks from an earlier turn\./);
      await page.getByTestId("floor-inspector-close").click();
      assert.equal(await inspector.count(), 0);

      const comingGroup = bands[2].locator("details.floor-supervision-group").filter({ hasText: "Work through the saved ideas" });
      assert.equal(await comingGroup.count(), 1);
      assert.match(await comingGroup.locator("summary").innerText(), /Parts 3–9 waiting/);
      assert.equal(await bands[2].locator(":scope > ul.floor-supervision-cards > li")
        .filter({ hasText: "Part 3 of Beacon Mirror Calibration" }).count(), 1, "unlinked title-similar parts stay separate");
      await comingGroup.locator("summary").click();
      const comingParts = comingGroup.getByTestId("floor-supervision-card");
      assert.equal(await comingParts.count(), 7);
      const part3 = comingParts.filter({ hasText: "Part 3 of Work through the saved ideas" });
      assert.match(await part3.innerText(), /Part of Saved idea 3/);
      await part3.getByRole("button", { name: "Inspect Part 3 of Work through the saved ideas" }).click();
      await inspector.waitFor();
      assert.match(await inspector.innerText(), /Part 3 of Work through the saved ideas/);
      await page.getByTestId("floor-inspector-close").click();
      await comingGroup.locator("summary").click();

      const frozenMore = bands[1].getByRole("button", { name: /^\d+ more/ });
      if (await frozenMore.count() > 0) await frozenMore.click();
      const longCard = bands[1].getByTestId("floor-supervision-card").filter({ hasText: "Hold berth gate 1" });
      const reasonDetails = longCard.locator("details.floor-supervision-reason");
      const reasonBox = await reasonDetails.locator("summary").boundingBox();
      const cardBox = await longCard.boundingBox();
      assert.ok(reasonBox && cardBox && reasonBox.x + reasonBox.width <= cardBox.x + cardBox.width - 7,
        `truncated reason summary overflows card (${JSON.stringify({ reasonBox, cardBox })})`);
      await reasonDetails.locator("summary").click();
      assert.match(await reasonDetails.locator("p").innerText(), /staging operator before starting/);
      if (await bands[1].getByRole("button", { name: /^Show fewer/ }).count() > 0) {
        await bands[1].getByRole("button", { name: /^Show fewer/ }).click();
      }

      const movingMore = bands[0].getByRole("button", { name: /^\d+ more/ });
      if (await movingMore.count() > 0) await movingMore.click();
      const group = bands[0].locator("details.floor-supervision-group").filter({ hasText: "Harbor Safety Pack" });
      assert.equal(await group.count(), 1);
      assert.match(await group.locator("summary").innerText(), /Parts 1–2 moving/);
      await group.locator("summary").click();
      assert.equal(await group.getByTestId("floor-supervision-card").count(), 2);
      await group.locator("summary").click();
      if (await bands[0].getByRole("button", { name: /^Show fewer/ }).count() > 0) {
        await bands[0].getByRole("button", { name: /^Show fewer/ }).click();
      }

      const summary = preview.locator(".floor-supervision-landed summary");
      const landed = preview.locator(".floor-supervision-landed").getByTestId("floor-supervision-card");
      await summary.click();
      const outcome = landed.filter({ hasText: "Open the dock checklist from the berth menu." });
      assert.equal(await outcome.count(), 1, (await landed.allTextContents()).join("\n"));
      assert.match(await outcome.innerText(), /Milestone/);
      const count = await landed.count();
      assert.ok(count > 0);
      assert.equal(await summary.innerText(), `${count} landed today`);
      await summary.click();

      const map = page.getByTestId("floor-supervision-map");
      await map.click();
      await page.getByTestId(mapTestId).waitFor();
      assert.match(await map.innerText(), /Back to Floor/);
      assert.equal(await preview.count(), 0);
      await map.click();
      await preview.waitFor();
      const toggle = page.getByTestId("floor-supervision-toggle");
      await toggle.click();
      await page.getByTestId(mapTestId).waitFor();
      assert.equal(await preview.count(), 0);
      await toggle.click();
      await preview.waitFor();
      await context.close();
    }
  });
});

test("Floor supervision fits dense variable-height cards at 1440 chat-open and reaches overflow rows", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const now = Date.parse("2026-12-31T17:00:00Z");
    const fx = makeReachFixtures(8, 12, 21, now);
    fx.status.laneFeatureUnits = { [`${P}/dock`]: [] };
    for (let i = 1; i <= 8; i++) {
      const id = `dense-restart-${i}`;
      const at = new Date(now - (10 + i) * 60_000).toISOString();
      fx.status.work.push({
        workId: id, project: P, lane: "dock", state: "done",
        nextAction: `Dense restart ${i}`,
        publish: { state: "published", sha: `def000${i}`, finishedAt: at },
      });
      fx.status.history.units.push({
        unit: id, feature: `Dense restart ${i}`, kind: "milestone",
        writerStartAt: now - 30 * 60_000, lastEventAt: now - 10 * 60_000,
        landedAt: now - 10 * 60_000, landedSha: `def000${i}`, inRunningVersion: false,
      });
      fx.status.laneFeatureUnits[`${P}/dock`].push({
        id, goal: `Dense restart ${i}`, status: "done", feature: `Dense restart ${i}`, commit: `def000${i}`,
        completion: {
          scope: "milestone",
          outcomes: [{ title: "Result", detail: "A long two-line recorded completion outcome explaining what changed for the operator after restart lands." }],
        },
      });
    }
    const { page, context } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: makeInitScript(fx.agents),
      routeHandlers: makeRoutes(fx),
    });
    await page.clock.setFixedTime(now);
    await page.goto(`${baseUrl}/?team=${P}&focus=1&agent=station%3Atimeline&floor-supervision`);
    const preview = page.getByTestId("floor-supervision");
    const frozen = preview.getByRole("region", { name: "Frozen" });
    await frozen.getByRole("button", { name: /^\d+ more/ }).waitFor();
    await page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Overlord chat" }).waitFor();

    const closed = await preview.evaluate(el => {
      const body = el.closest(".floor-body");
      const bodyRect = body.getBoundingClientRect();
      const landedRect = el.querySelector(".floor-supervision-landed").getBoundingClientRect();
      const bands = [...el.querySelectorAll(".floor-supervision-band")].map(band => {
        const bandRect = band.getBoundingClientRect();
        const moreRect = band.querySelector(".floor-supervision-more")?.getBoundingClientRect() ?? null;
        const heights = [...band.querySelectorAll(":scope > ul.floor-supervision-cards > li")].map(li => Math.round(li.getBoundingClientRect().height));
        return {
          state: band.dataset.state, heights,
          fitsFooter: bandRect.bottom <= landedRect.top + 1,
          fitsMore: !moreRect || moreRect.bottom <= bandRect.bottom + 1,
        };
      });
      return {
        scrollTop: body.scrollTop, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight,
        landedBottom: landedRect.bottom, bodyBottom: bodyRect.bottom, bands,
      };
    });
    const frozenMetrics = closed.bands.find(b => b.state === "frozen");
    assert.ok(Math.max(...frozenMetrics.heights) > 100, `expected tall dense cards, got ${JSON.stringify(frozenMetrics.heights)}`);
    assert.ok(closed.scrollTop === 0 && closed.scrollHeight <= closed.clientHeight, `dense closed preview overflows: ${JSON.stringify(closed)}`);
    assert.ok(closed.landedBottom <= closed.bodyBottom + 1 && closed.landedBottom <= 901, `dense footer clipped: ${JSON.stringify(closed)}`);
    assert.ok(closed.bands.every(b => b.fitsFooter && b.fitsMore), `dense band/more clipped: ${JSON.stringify(closed.bands)}`);

    const shots = process.env.FLOOR_SUPERVISION_SHOTS_DIR;
    if (shots) await page.screenshot({ path: path.join(shots, "floor-supervision-dense-1440.png") });

    const initialCount = frozenMetrics.heights.length;
    await frozen.getByRole("button", { name: /^\d+ more/ }).click();
    const directRows = frozen.locator(":scope > ul.floor-supervision-cards > li");
    assert.ok(await directRows.count() > initialCount);
    const expanded = await preview.evaluate(el => {
      const body = el.closest(".floor-body");
      return { scrollHeight: body.scrollHeight, clientHeight: body.clientHeight };
    });
    assert.ok(expanded.scrollHeight > expanded.clientHeight, `expanded dense Frozen should overflow: ${JSON.stringify(expanded)}`);
    const lastRow = directRows.last();
    await lastRow.scrollIntoViewIfNeeded();
    const fewer = frozen.getByRole("button", { name: /^Show fewer/ });
    await fewer.scrollIntoViewIfNeeded();
    assert.equal(await fewer.getAttribute("aria-expanded"), "true");
    await fewer.click();
    assert.equal(await directRows.count(), initialCount);
    const restored = await preview.evaluate(el => {
      const body = el.closest(".floor-body");
      return { scrollHeight: body.scrollHeight, clientHeight: body.clientHeight };
    });
    assert.ok(restored.scrollHeight <= restored.clientHeight, `collapsed dense Frozen should fit: ${JSON.stringify(restored)}`);
    await context.close();
  });
});

test("Supervision Project Map uses the Floor body height and scrolls to the last phone tile", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const fx = makeReachFixtures(6, 44, 0);
    for (const { width, height, theme } of [
      { width: 1440, height: 900, theme: "dark" },
      { width: 1440, height: 900, theme: "light" },
      { width: 412, height: 915, theme: "dark" },
    ]) {
      const phone = width === 412;
      const { page, context } = await openPage({
        contextOptions: { viewport: { width, height }, isMobile: phone, hasTouch: phone, colorScheme: theme },
        initScript: makeInitScript(fx.agents, theme),
        routeHandlers: makeRoutes(fx),
      });
      if (phone) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, right: 8, bottom: 16, left: 8 } });
      }
      const station = phone ? "" : "&focus=1&agent=station%3Atimeline";
      await page.goto(`${baseUrl}/?team=${P}${station}&floor-supervision`);
      if (phone) await page.getByRole("tab", { name: "Timeline" }).click();
      await page.getByTestId("floor-supervision").getByRole("region", { name: "Coming" })
        .getByRole("button", { name: /^\d+ more/ }).waitFor();

      const map = page.getByTestId("floor-map");
      const mapButton = page.getByTestId("floor-supervision-map");
      await mapButton.click();
      const geometry = await map.evaluate(el => {
        const body = el.closest(".floor-body");
        const scroll = el.querySelector(".floor-map-scroll");
        const tiles = el.querySelectorAll(".is-active-grid .floor-tile");
        const bottom = scroll.getBoundingClientRect().bottom;
        const rows = new Set([...tiles].map(tile => tile.getBoundingClientRect()).filter(rect => rect.bottom <= bottom).map(rect => rect.top));
        return { mapHeight: el.clientHeight, bodyHeight: body.clientHeight, fullRows: rows.size };
      });
      const label = `${width}x${height} ${theme} ${JSON.stringify(geometry)}`;
      assert.ok(geometry.mapHeight > geometry.bodyHeight * 0.9, label);
      assert.ok(geometry.fullRows >= 3, label);
      await maybeShot(page, `supervision-map-${width}-${theme}.png`);

      if (phone) {
        const scroller = map.locator(".floor-map-scroll");
        const lastTile = map.getByTestId("floor-active-map-grid").getByRole("button").last();
        const start = await scroller.boundingBox();
        assert.ok((await lastTile.boundingBox()).y >= start.y + start.height, "last tile starts below the phone scrollport");
        await scroller.evaluate(el => { el.scrollTop = el.scrollHeight; });
        assert.ok(await scroller.evaluate(el => el.scrollTop > 0 && el.closest(".floor-body").scrollTop === 0));
        const last = await lastTile.boundingBox();
        assert.ok(last.y >= start.y && last.y + last.height <= start.y + start.height + 1);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      } else {
        await page.getByTestId("shell-v2-right-stack").getByRole("region", { name: "Overlord chat" }).waitFor();
        await mapButton.click();
        await page.getByTestId("floor-supervision-toggle").click();
        assert.equal(Math.round((await map.boundingBox()).height), 216, "Classic Floor retains its 24vh cap");
      }
      await context.close();
    }
  });
});
