import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { triageInboxCardsAsync } from "../server/inbox.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { etWallTimeToUtcMs } from "../src/featureTimelineTiming.ts";
import { CALM_TIMELINE_KEY, CALM_TIMELINE_OFF } from "../src/timelineCalmSwitch.ts";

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
        localStorage.setItem("vs.shell","v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
        localStorage.setItem("vs.firstRunDone","1");
        localStorage.setItem("vs.theme","dark");
        localStorage.setItem(${JSON.stringify(CALM_TIMELINE_KEY)}, ${JSON.stringify(CALM_TIMELINE_OFF)});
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
    for (const [theme, open] of [["dark", true], ["light", true], ["light", false], ["dark", false]]) {
      const openRow = gantt.locator('.fg-row[aria-expanded="true"]');
      if (!open && await openRow.count()) await openRow.click();
      await page.evaluate(th => { document.documentElement.dataset.theme = th; }, theme);
      await page.waitForTimeout(300);
      const at = await layout(page);
      assert.ok(at.over <= 0, `${theme}: scrolls by ${at.over}px`);
      assert.deepEqual(at.wide, []);
      assert.equal(at.pageWide, false);
      if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `timeline-real-1440x780-${theme}${open ? "-open" : ""}.png`) }); }
    }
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

/** One feature of many pieces in every state, beside features of one piece. */
function makePiecesFixture() {
  const lab = extra => ({ team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", ...extra });
  const worker = (id, unit, feature, status, over = {}) => ({
    cwd: `/home/u/.vibesquad/worktrees/vibesquad/${unit}`, id, provider: "claude", title: `Ui · ${unit}`, status,
    createdAt: iso(DEMO_NOW - 60 * MIN), updatedAt: iso(DEMO_NOW - MIN), lastActivityAt: iso(DEMO_NOW - MIN), labels: lab({ unit, feature, job: over.job ?? unit }), ...over.agent,
  });
  const look = "New look on every page";
  const unit = (u, feature, over) => ({ unit: u, feature, kind: "ui-quick", writerStartAt: DEMO_NOW - 3 * HR, lastEventAt: DEMO_NOW - HR, landedAt: null, landedSha: null, ...over });
  return {
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "ui", name: "UI" }] }],
    agents: [
      { cwd: "/workspace/project", id: "rn-overlord", provider: "gemini", title: "Overlord", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } },
      worker("rn-a", "look-home", look, "running", { job: "Home page" }),
      worker("rn-a2", "look-home", look, "running", { job: "Home page" }),
      worker("rn-b", "look-usage", look, "running", { job: "Usage page" }),
      worker("rn-c", "look-art", look, "idle", { job: "Weird layer art" }),
      worker("rn-d", "keep-going", "Work keeps going", "running", { job: "Work keeps going" }),
    ],
    work: [], promises: [], proposals: [], hits: [], inbox: [],
    laneNext: { "vibesquad/ui": Array.from({ length: 14 }, (_, i) => ({ id: `u-plan-${i}`, goal: `Planned thing ${i + 1}`, status: "todo" })) },
    history: { generatedAt: DEMO_NOW, units: [
      unit("look-release", look, { builtAt: DEMO_NOW - HR }), unit("look-try", look, { builtAt: DEMO_NOW - HR }),
      unit("storage", "Storage cleanup", { builtAt: DEMO_NOW - HR }),
    ] },
  };
}
/** The same project after its feature grew to twelve pieces, in every state a worker or a plan can leave them. */
function makeTwelveFixture() {
  const fixture = makePiecesFixture();
  const like = fixture.agents.find(a => a.id === "rn-c");
  const add = (id, job, over) => fixture.agents.push({ ...like, id, title: `Ui · ${id}`, cwd: like.cwd.replace("look-art", id), labels: { ...like.labels, unit: id, job }, ...over });
  add("look-gallery", "Gallery shows each project's own art", { status: "running" });
  add("look-decide", "Decide page", { status: "running" });
  add("look-try", "Try page on real projects", { status: "running" });
  add("look-frame", "Narrow windows", { status: "error", lastError: "Worker stopped responding" });
  add("look-story", "Darkroom and Storybook", {});
  const built = fixture.history.units.find(u => u.unit === "look-release");
  for (const unit of ["look-wireframe", "look-blueprint", "look-conference"]) fixture.history.units.push({ ...built, unit });
  return fixture;
}
const count = async loc => Number((await loc.innerText()).match(/\d+/)[0]);
const KINDS = ["moving", "frozen", "waiting", "builtNotLive", "planned"];

test("header counts add up to the features listed, and each one filters to exactly that many", { skip, timeout: 120_000 }, async t => {
  await openFixturePage(t, makeDemoFixture(), { width: 1440, height: 780 }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    const total = Number((await gantt.getByTestId("fg-asof").innerText()).match(/in (\d+) feature/)[1]);
    const seen = {};
    for (const kind of KINDS) {
      const kpi = gantt.getByTestId(`fg-kpi-${kind}`);
      seen[kind] = await count(kpi);
      await kpi.click();
      assert.equal(await kpi.getAttribute("aria-pressed"), "true");
      const more = gantt.getByTestId("fg-more-fold");
      if (await more.count() && await more.getAttribute("aria-expanded") === "false") await more.click();
      const rows = gantt.locator(".fg-rows > .fg-row");
      assert.equal(await rows.count(), seen[kind], kind);
      assert.equal(await gantt.locator(`.fg-rows > .fg-row[data-cat="${kind}"]`).count(), seen[kind], kind);
      const clear = gantt.getByTestId("fg-filter-clear");
      if (!seen[kind]) assert.match(await clear.innerText(), /^No feature is /);
      await clear.click();
      assert.equal(await kpi.getAttribute("aria-pressed"), "false");
    }
    assert.equal(KINDS.reduce((n, k) => n + seen[k], 0), total);
    for (const kind of ["moving", "frozen", "waiting", "planned"]) assert.ok(seen[kind] > 0, `the demo has ${kind} work`);
  });
});

test("a feature's bar has one segment per piece in its state; several workers on one piece stay one piece", { skip, timeout: 90_000 }, async t => {
  const shot = SHOTS ? path.join(SHOTS, "timeline-example-1440x780-dark-open.png") : "";
  await openFixturePage(t, makePiecesFixture(), { width: 1440, height: 780, shot }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    const row = gantt.locator(".fg-row", { hasText: "New look on every page" });
    assert.equal(await row.getAttribute("aria-expanded"), "true", "the first feature with pieces starts open");
    assert.deepEqual(await row.locator(".fg-seg").evaluateAll(els => els.map(e => e.dataset.state)), ["built", "built", "building", "building", "idle"]);
    assert.equal(await row.locator(".fg-scarab").count(), 2);
    assert.equal((await row.locator(".fg-row-count").innerText()).trim(), "2 of 5 built");
    assert.equal((await row.locator(".fg-row-sub").innerText()).trim(), "2 building, 1 idle, 2 built");
    const widths = await row.locator(".fg-seg").evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().width)));
    assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, `equal segments: ${widths}`);
    assert.equal(await gantt.getByTestId("fg-piece").count(), 5);
    const lefts = new Set(await gantt.getByTestId("fg-piece").evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().left))));
    assert.equal(lefts.size, 2, "two columns");
    assert.match(await gantt.getByTestId("fg-selected").innerText(), /3 workers are on this now/);
    // Built, not live: counted, said in words, and offered for shipping.
    const built = gantt.locator(".fg-row", { hasText: "Storage cleanup" });
    if (await built.count()) assert.match(await built.innerText(), /All built, not live yet[\s\S]*1 of 1 built/);
    assert.match(await gantt.getByTestId("fg-missing").innerText(), /built pieces? (?:isn't|aren't) live[\s\S]*Ask to ship/);
    assert.ok((await layout(page)).over <= 0, "fits without scrolling");
  });
});

test("one feature open at a time, and the button says which piece it opens", { skip, timeout: 90_000 }, async t => {
  await openFixturePage(t, makePiecesFixture(), { width: 1440, height: 780 }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    const look = gantt.locator(".fg-row", { hasText: "New look on every page" });
    const other = gantt.locator(".fg-row", { hasText: "Work keeps going" });
    const button = gantt.getByTestId("fg-open-feature");
    assert.equal(await gantt.locator('.fg-piece[aria-pressed="true"]').count(), 0, "opening picks no piece");
    const home = gantt.getByTestId("fg-piece").filter({ hasText: "Home page" });
    await home.click();
    assert.equal(await home.getAttribute("aria-pressed"), "true");
    assert.equal(await gantt.locator('.fg-piece[aria-pressed="true"]').count(), 1, "one press picks one piece");
    assert.match(await gantt.getByTestId("fg-selected").innerText(), /Home page[\s\S]*2 workers are on this now/);
    await other.click();
    assert.equal(await gantt.locator('.fg-row[data-open="true"]').count(), 1);
    assert.equal(await gantt.getByTestId("fg-pieces").count(), 0);
    assert.equal(await button.innerText(), "Open feature");
    await other.click();
    assert.equal(await gantt.locator('.fg-row[data-open="true"]').count(), 0);
    assert.match(await gantt.getByTestId("fg-selected").innerText(), /Pick a feature/);
    // Keyboard: arrows walk the list, Enter opens, Escape closes and keeps the place.
    await look.focus();
    await page.keyboard.press("Enter");
    assert.equal(await look.getAttribute("aria-expanded"), "true");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "fg-piece");
    await page.keyboard.press("Escape");
    assert.equal(await look.getAttribute("aria-expanded"), "false");
    assert.equal(await look.evaluate(el => el === document.activeElement), true);
  });
});

test("a piece on a shared row offers only its own next step, never its sister's", { skip, timeout: 90_000 }, async t => {
  const fixture = makePiecesFixture();
  const held = (workId, nextAction, blockReason) => ({ workId, project: "vibesquad", lane: "ui", state: "held", nextAction, blockReason, heldAt: iso(DEMO_NOW - HR), updatedAt: iso(DEMO_NOW - HR) });
  fixture.work = [held("pay-form", "Card form", "Ready for you to try"), held("pay-colour", "Button colour", "Pick a colour")];
  fixture.promises = [{ project: "vibesquad", lane: "ui", proposalId: "prop-pay", title: "Pay by card", revision: 1, state: "in-progress", workIds: ["pay-form", "pay-colour"] }];
  await openFixturePage(t, fixture, { width: 1440, height: 780 }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    const row = gantt.locator(".fg-row", { hasText: "Pay by card" });
    if (await row.getAttribute("aria-expanded") !== "true") await row.click();
    const sel = gantt.getByTestId("fg-selected");
    const buttons = async () => (await sel.locator(".mock-b1").allInnerTexts()).map(s => s.trim());
    assert.deepEqual((await buttons()).sort(), ["Go to Decide: Pick a colour", "Go to Decide: Ready for you to try"], "nothing picked: every ask of the open feature");
    await gantt.getByTestId("fg-piece").filter({ hasText: "Card form" }).click();
    assert.deepEqual(await buttons(), ["Try it"]);
    assert.doesNotMatch(await sel.innerText(), /Waits for/);
    await gantt.getByTestId("fg-piece").filter({ hasText: "Button colour" }).click();
    assert.deepEqual(await buttons(), ["Go to Decide"]);
    assert.match(await sel.innerText(), /Waits for\s+You/);
  });
});

test("a feature of twelve pieces stays readable: every segment and scarab apart, eight pieces listed, no scrolling", { skip, timeout: 90_000 }, async t => {
  const shot = SHOTS ? path.join(SHOTS, "timeline-example-12-pieces-1440x780-dark-open.png") : "";
  await openFixturePage(t, makeTwelveFixture(), { width: 1440, height: 780, shot }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    const row = gantt.locator(".fg-row", { hasText: "New look on every page" });
    assert.equal(await row.getAttribute("aria-expanded"), "true");
    assert.equal(await row.locator(".fg-seg").count(), 12);
    const boxes = sel => row.locator(sel).evaluateAll(els => els.filter(e => e.getClientRects().length).map(e => { const b = e.getBoundingClientRect(); return [b.left, b.right]; }));
    for (const [left, right] of await boxes(".fg-seg")) assert.ok(right - left >= 24, `segment ${right - left}px wide`);
    const marks = [...await boxes(".fg-scarab"), ...await boxes(".fg-seg-label")].sort((a, b) => a[0] - b[0]);
    assert.ok(marks.length >= 5, "each building piece keeps its scarab");
    marks.slice(1).forEach(([left], i) => assert.ok(left >= marks[i][1], "scarabs and labels do not overlap"));
    assert.equal(await row.locator(".fg-row-sub").evaluate(el => el.scrollWidth <= el.clientWidth), true, "the status line is not cut off");
    assert.equal(await gantt.getByTestId("fg-piece").count(), 8);
    assert.match(await gantt.locator(".fg-all-pieces").innerText(), /^Show 4 more pieces$/);
    assert.ok((await layout(page)).over <= 0, "fits without scrolling");
  });
});

test("Back from a Feature page returns to the feature it was opened from, inside a fold or on a picked piece", { skip, timeout: 120_000 }, async t => {
  await openFixturePage(t, makeTwelveFixture(), { width: 1440, height: 780 }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    const openAndReturn = async () => {
      await gantt.getByTestId("fg-open-feature").click();
      await page.getByTestId("feature-detail").waitFor();
      await page.getByTestId("fd-back").click();
      await gantt.waitFor();
    };
    const openRows = () => gantt.locator('.fg-row[data-open="true"]');
    // From inside the "more" fold, which the owner then closed: it opens for now, and their choice stays saved.
    const fold = gantt.getByTestId("fg-more-fold");
    await fold.click();
    const last = gantt.locator(".fg-row", { hasText: "Planned thing 14" });
    await last.click();
    await fold.click();
    await openAndReturn();
    await gantt.locator('.fg-row[data-open="true"]', { hasText: "Planned thing 14" }).waitFor({ timeout: 5_000 });
    assert.equal(await openRows().count(), 1);
    assert.equal(await fold.getAttribute("aria-expanded"), "true");
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.more.v1")), "0");
    assert.equal(await last.evaluate(el => { const r = el.getBoundingClientRect(), s = el.closest(".fg-scroll").getBoundingClientRect(); return r.top >= s.top && r.bottom <= s.bottom; }), true, "in view");
    // A picked piece is picked again, also when it is past the first eight.
    await fold.click();
    const look = gantt.locator(".fg-row", { hasText: "New look on every page" });
    await look.click();
    const shown = await gantt.getByTestId("fg-piece").evaluateAll(els => els.map(e => e.dataset.piece));
    await gantt.locator(".fg-all-pieces").click();
    const keys = await gantt.locator(".fg-piece:not(:disabled)").evaluateAll(els => els.map(e => e.dataset.piece));
    const hidden = keys.find(k => !shown.includes(k)) ?? keys.at(-1);
    await gantt.locator(`[data-piece="${hidden}"]`).click();
    await openAndReturn();
    await gantt.locator(`[data-piece="${hidden}"][aria-pressed="true"]`).waitFor({ timeout: 5_000 });
    assert.equal(await openRows().count(), 1);
    // With no piece picked, only the feature opens.
    await gantt.locator(`[data-piece="${hidden}"]`).click();
    await openAndReturn();
    await gantt.locator('.fg-row[data-open="true"]', { hasText: "New look on every page" }).waitFor({ timeout: 5_000 });
    await page.waitForTimeout(300);
    assert.equal(await gantt.locator('.fg-piece[aria-pressed="true"]').count(), 0);
  });
});

test("folds lose nothing, say what they hold and are remembered", { skip, timeout: 90_000 }, async t => {
  await openFixturePage(t, makePiecesFixture(), { width: 1440, height: 780 }, async ({ page }) => {
    const gantt = page.getByTestId("feature-gantt");
    const fold = gantt.getByTestId("fg-more-fold");
    const total = Number((await gantt.getByTestId("fg-asof").innerText()).match(/in (\d+) feature/)[1]);
    const rows = gantt.locator(".fg-rows > .fg-row");
    assert.equal(await rows.count() + await count(fold), total);
    assert.match(await fold.innerText(), /more features: .*\d+ planned/);
    await fold.click();
    assert.equal(await rows.count(), total);
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.more.v1")), "1");
    await fold.click();
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.timeline.more.v1")), "0");
  });
  await openFixturePage(t, makeDemoFixture(), { width: 1440, height: 780 }, async ({ page }) => {
    const live = page.getByTestId("fg-finished-fold");
    assert.equal(await live.getAttribute("aria-expanded"), "false", "live work starts folded");
    await live.click();
    assert.equal(await page.locator("#fg-finished-rows .fg-row").count(), await count(live));
    await page.reload();
    await live.waitFor();
    assert.equal(await live.getAttribute("aria-expanded"), "true", "remembered after a reload");
  });
});

test("empty and sparse projects stay quiet and invent nothing", { skip, timeout: 90_000 }, async t => {
  await openFixturePage(t, makeEmptyFixture(), { width: 1440, height: 780 }, async ({ page }) => {
    assert.match(await page.getByTestId("fg-empty").innerText(), /Nothing is active/);
    for (const kind of KINDS) assert.equal(await count(page.getByTestId(`fg-kpi-${kind}`)), 0);
    assert.equal(await page.getByTestId("fg-row").count(), 0);
    assert.match(await page.getByTestId("fg-ideas").innerText(), /No ideas waiting/);
  });
  await openFixturePage(t, makeSparseFixture(), { width: 1440, height: 780 }, async ({ page }) => {
    const text = await page.getByTestId("feature-gantt").innerText();
    assert.match(text, /Dark mode polish/);
    assert.match(text, /Keyboard shortcut sheet/);
    assert.equal(await page.getByTestId("fg-more-fold").count(), 0);
    await page.locator(".fg-row", { hasText: "Dark mode polish" }).first().click();
    assert.doesNotMatch(await page.getByTestId("fg-selected").innerText(), /Time guess/);
  });
});

test("Unpark clears the park without approving; Start and Ask draft in the Overlord chat", { skip, timeout: 90_000 }, async t => {
  const fixture = makeDemoFixture();
  fixture.inbox = fixture.inbox.filter(c => !["i1", "i2"].includes(c.id));
  await openFixturePage(t, fixture, { width: 1440, height: 780 }, async ({ page, triageBodies, inboxCards }) => {
    const ideas = page.getByTestId("fg-ideas");
    await ideas.getByRole("button", { name: "Unpark" }).click();
    await ideas.getByRole("button", { name: "Unpark" }).waitFor({ state: "detached" });
    assert.deepEqual(triageBodies.map(b => b.patch), [{ status: "parked", parkedAt: null }]);
    assert.equal(inboxCards().find(c => c.id === "i4").status, "parked");
    await ideas.getByRole("button", { name: "Start" }).first().click();
    await page.getByTestId("fg-ask-note").waitFor();
    assert.match(await page.locator("textarea").evaluateAll(els => els.map(e => e.value).join("\n")), /Start this idea: /);
    await page.locator('.fg-row[data-cat="frozen"]').first().click();
    await page.getByTestId("fg-selected").getByRole("button", { name: "Ask what happened" }).click();
    assert.match(await page.locator("textarea").evaluateAll(els => els.map(e => e.value).join("\n")), /What happened with "/);
    await page.locator('.fg-row[data-cat="waiting"]').first().click();
    assert.ok(await page.getByTestId("fg-selected").getByRole("button", { name: /Go to Decide|Try it/ }).count() >= 1);
  });
});

/** Text whose contrast against what is really painted behind it is under 4.5 to 1. */
const faint = page => page.evaluate(() => {
  const cv = document.createElement("canvas"); cv.width = cv.height = 1;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  const rgba = c => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (a, b) => [0, 1, 2].map(i => a[i] * a[3] + b[i] * (1 - a[3]));
  const lum = c => { const f = c.map(v => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
  const out = [];
  for (const el of document.querySelectorAll(".fg-win *")) {
    if (el.closest(".fg-ramp") || ![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) || !el.getClientRects().length) continue;
    const chain = []; for (let e = el; e; e = e.parentElement) chain.unshift(e);
    let bg = [0, 0, 0], alpha = 1;
    for (const e of chain) { const s = getComputedStyle(e); bg = over(rgba(s.backgroundColor), bg); alpha *= Number(s.opacity); }
    const c = rgba(getComputedStyle(el).color); c[3] *= alpha;
    const [a, b] = [lum(over(c, bg)), lum(bg)];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) out.push(`${el.className} "${el.textContent.trim().slice(0, 24)}" ${ratio.toFixed(2)}`);
  }
  return [...new Set(out)];
});

test("every word reads at 4.5 to 1 in dark and light, and every width and a short window keep it reachable", { skip, timeout: 120_000 }, async t => {
  for (const fixture of [makePiecesFixture(), makeDemoFixture()]) {
    await openFixturePage(t, fixture, { width: 1440, height: 780 }, async ({ page }) => {
      for (const theme of ["dark", "light"]) {
        await page.evaluate(th => { document.documentElement.dataset.theme = th; }, theme);
        await page.waitForTimeout(200);
        assert.deepEqual(await faint(page), [], theme);
      }
      assert.equal(await page.locator(".fg-row").first().evaluate(el => getComputedStyle(el).transitionDuration), "0s", "no motion when less motion is asked for");
      for (const [width, height] of [[1024, 768], [640, 700], [1440, 480]]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(300);
        assert.equal(await page.getByTestId("feature-gantt").isVisible(), true, `${width}x${height}`);
        const at = await layout(page);
        assert.deepEqual(at.wide, [], `${width}x${height}`);
        assert.equal(at.pageWide, false, `${width}x${height}`);
        assert.ok(await page.getByTestId("fg-row").count() >= 3, `${width}x${height}`);
        await page.getByTestId("fg-ideas").scrollIntoViewIfNeeded();
        assert.equal(await page.getByTestId("fg-ideas").isVisible(), true);
        if (SHOTS && fixture.laneNext["vibesquad/ui"].length > 5) await page.screenshot({ path: path.join(SHOTS, `timeline-example-${width}x${height}.png`) });
      }
      // Windows 600 wide and under get the phone shell, which has no Timeline page. A pane only 320 wide still has to hold it.
      await page.setViewportSize({ width: 760, height: 1200 });
      await page.addStyleTag({ content: ".fg-win { width: 320px !important; flex: none !important; }" });
      await page.waitForTimeout(300);
      assert.deepEqual((await layout(page)).wide, [], "320 wide pane");
      assert.equal(await page.locator(".fg-scroll").evaluate(el => el.scrollWidth <= el.clientWidth), true, "320 wide pane does not scroll sideways");
      if (SHOTS && fixture.laneNext["vibesquad/ui"].length > 5) await page.getByTestId("feature-gantt").screenshot({ path: path.join(SHOTS, "timeline-example-320-pane.png") });
    });
  }
});
