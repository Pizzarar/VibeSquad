import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { etWallTimeToUtcMs } from "../src/featureTimelineTiming.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS = process.env.FG_SHOTS || "";
const REF_IMG = "/home/brimblebean/.vibesquad/scratch/VibeSquad/ux-mock-final/pdfpages/p02-1920.png";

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
      unit: `hist-night-${i}`,
      feature: `Past Night ${i}`,
      kind: "ui-night",
      writerStartAt: DEMO_NOW - (i + 3) * 24 * HR,
      lastEventAt: DEMO_NOW - (i + 3) * 24 * HR + 180 * MIN,
      landedAt: DEMO_NOW - (i + 3) * 24 * HR + 180 * MIN,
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
      kind: "ui-night",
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
    shot = "",
  } = opts;

  const statusUrls = [];
  const triageBodies = [];
  let inboxState = fixture.inbox.map(c => ({ ...c }));

  const clockPatch = freezeNow
    ? `const __origNow = Date.now.bind(Date); const __OrigDate = Date; const __fixed = ${DEMO_NOW};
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
        ${skin ? 'localStorage.setItem("vs.skin","final-mock");' : 'localStorage.removeItem("vs.skin");'}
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
          if (b.action === "update" && b.cardId && b.patch?.status === "accepted") {
            inboxState = inboxState.map(c => c.id === b.cardId ? { ...c, status: "accepted", parkedAt: undefined } : c);
          }
          return r.fulfill({ json: { ok: true, cards: inboxState } });
        }],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: inboxState } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, r => r.fulfill({ json: { ok: true, items: fixture.proposals, proposals: fixture.proposals } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: fixture.proposals } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
    });

    await page.getByTestId(skin ? "feature-gantt" : "feature-timeline").waitFor();
    await page.waitForTimeout(800);
    await body({ page, statusUrls, triageBodies });
    if (shot) {
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      await page.screenshot({ path: shot });
    }
  });
}

test("B2 final-mock Gantt: demo 10 rows, ?project= fetch, KPI filters (dim by color), keyboard selection, SVG deps, contrast, actions, screenshots", { skip, timeout: 120_000 }, async t => {
  const demo = makeDemoFixture();
  const shot1920 = SHOTS ? path.join(SHOTS, "gantt-1920.png") : "";
  await openFixturePage(t, demo, { width: 1920, height: 1040, shot: shot1920 }, async ({ page, statusUrls, triageBodies }) => {
    // 1. Project passed to /__vibesquad/scheduler/status
    assert.ok(statusUrls.some(u => u.includes("project=vibesquad")), `expected project=vibesquad in ${JSON.stringify(statusUrls)}`);

    // 2. Decorative window icons hidden from assistive tech (never dead buttons)
    assert.equal(await page.locator(".mock-win-btns").getAttribute("aria-hidden"), "true");
    assert.equal(await page.locator(".mock-win-btns button").count(), 0);

    // 3. All 5 KPIs present with real counts
    const gantt = page.getByTestId("feature-gantt");
    assert.equal((await gantt.getByTestId("fg-kpi-moving").locator(".fg-kpi-num").innerText()).trim(), "3");
    assert.equal((await gantt.getByTestId("fg-kpi-frozen").locator(".fg-kpi-num").innerText()).trim(), "1");
    assert.equal((await gantt.getByTestId("fg-kpi-waiting").locator(".fg-kpi-num").innerText()).trim(), "2");
    assert.equal((await gantt.getByTestId("fg-kpi-planned").locator(".fg-kpi-num").innerText()).trim(), "3");
    assert.equal((await gantt.getByTestId("fg-kpi-finished").locator(".fg-kpi-num").innerText()).trim(), "1");

    // 4. Demo shows the 10 rows and never leaks lane ids / agent ids
    const rows = gantt.getByTestId("fg-row");
    assert.equal(await rows.count(), 10, "demo fixture renders 10 rows");
    const chartText = await gantt.getByTestId("fg-chart-scroll").innerText();
    assert.match(chartText, /Project rail folder grouping/);
    assert.match(chartText, /Build page layout and station strip/);
    assert.match(chartText, /Station icon contrast pass/);
    assert.match(chartText, /Compact Timeline Feature Cards/);
    assert.match(chartText, /Fix the drawer crash/);
    assert.match(chartText, /Approve beta release channel/);
    assert.match(chartText, /Version 0\.4\.1 beta 2/);
    assert.match(chartText, /Verify card density at 1440px/);
    assert.match(chartText, /Neon-noir sprites/);
    assert.match(chartText, /Team actions/);
    assert.doesNotMatch(chartText, /rn-layout-rev|rn-crash-1|rn-frozen/);

    // 5. SVG dependency lines drawn for recorded dependencies
    const depPaths = gantt.locator('[data-testid="fg-deps-svg"] path');
    assert.ok((await depPaths.count()) >= 3, `expected >= 3 recorded dep lines, got ${await depPaths.count()}`);

    // 6. Select a row with keyboard & verify inspector + Open feature inline detail
    const layoutRow = gantt.locator('[data-feature="work:w-layout"]');
    await layoutRow.focus();
    await page.keyboard.press("Enter");
    assert.equal(await layoutRow.getAttribute("aria-pressed"), "true");
    const selectedPanel = gantt.getByTestId("fg-selected");
    assert.match(await selectedPanel.innerText(), /Build page layout and station strip/);
    assert.match(await selectedPanel.innerText(), /Station icon contrast pass/);

    // Before taking the screenshot, keep layoutRow selected (matches p02-1920.png!)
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
    // Clear filter so screenshot matches p02-1920.png cleanly
    await gantt.getByTestId("fg-kpi-moving").click();

    // 8. Open feature toggles inline detail, then close for clean screenshot
    await gantt.getByTestId("fg-open-feature").click();
    await gantt.getByTestId("fg-detail-inline").waitFor();
    await gantt.getByTestId("fg-open-feature").click();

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

test("B2 final-mock Gantt: Unpark calls inbox triage and 1440x900 screenshot", { skip, timeout: 90_000 }, async t => {
  const demo = makeDemoFixture();
  const shot1440 = SHOTS ? path.join(SHOTS, "gantt-1440.png") : "";
  await openFixturePage(t, demo, { width: 1440, height: 900, shot: shot1440 }, async ({ page, triageBodies }) => {
    const gantt = page.getByTestId("feature-gantt");
    await gantt.getByTestId("fg-ideas").getByRole("button", { name: "Unpark" }).click();
    await page.waitForTimeout(200);
    assert.equal(triageBodies.length, 1);
    assert.equal(triageBodies[0].action, "update");
    assert.equal(triageBodies[0].cardId, "i4");
    assert.equal(triageBodies[0].patch?.status, "accepted");
  });
});

test("B2 final-mock Gantt: sparse real-world data shows stub bar, no guess yet, 0 dep lines, quiet empty sections", { skip, timeout: 90_000 }, async t => {
  const sparse = makeSparseFixture();
  const shot = SHOTS ? path.join(SHOTS, "gantt-sparse.png") : "";
  await openFixturePage(t, sparse, { width: 1920, height: 1040, shot }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    assert.equal(await gantt.locator('[data-stub="true"]').count(), 1, "unknown start draws open-left stub bar");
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

test("B2 final-mock Gantt: skin switch off keeps today's FeatureTimelineView unchanged", { skip, timeout: 90_000 }, async t => {
  const demo = makeDemoFixture();
  const shot = SHOTS ? path.join(SHOTS, "gantt-switch-off.png") : "";
  await openFixturePage(t, demo, { skin: false, width: 1920, height: 1040, shot }, async ({ page }) => {
    assert.equal(await page.getByTestId("feature-gantt").count(), 0);
    await page.getByTestId("feature-timeline").waitFor();
    assert.ok(await page.getByTestId("fx-tile-now").isVisible());
  });
});
