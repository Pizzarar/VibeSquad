import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { resolveManagedScratchRoot } from "../server/scratch-paths.mjs";
import { featureTabId, resolveTabKind } from "../src/panes.ts";
import { buildFeatureDetailModel } from "../src/featureDetailLogic.ts";
import { parkControl, planFromProposal, sendParkRequests } from "../src/featurePageActions.ts";
import { originFor, screenLabel } from "../src/featurePageBack.ts";
import { etWallTimeToUtcMs } from "../src/featureTimelineTiming.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const SHOTS = process.env.FD_SHOTS || "";
const REF_IMG = path.join(resolveManagedScratchRoot(), "VibeSquad", "ux-mock-final", "shots", "03-feature.png");
const DIST_FONTS_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../dist/fonts");

const DEMO_NOW = etWallTimeToUtcMs(2026, 12, 22, 20, 36, 0);
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

function parseRgb(str) {
  const m = String(str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  const s = String(str || "").match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
  if (s) return { r: Math.round(Number(s[1]) * 255), g: Math.round(Number(s[2]) * 255), b: Math.round(Number(s[3]) * 255), a: 1 };
  return null;
}
function luminance({ r, g, b }) {
  const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrastRatio(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function makeFixture() {
  const lab = (lane, role, extra = {}) => ({ team: "vibesquad", lane, role, ...extra });
  const base = { cwd: "/workspace/project" };
  const teams = [
    {
      id: "vibesquad",
      name: "VibeSquad",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "ui", name: "UI Layout" },
        { id: "rel", name: "Release" },
      ],
    },
  ];
  const agents = [
    { ...base, id: "rn-overlord", provider: "gemini", title: "Overlord", status: "idle", updatedAt: iso(DEMO_NOW - MIN), labels: lab("hub", "lead") },
    { ...base, id: "rn-rev-1", provider: "gemini", title: "Rev1 · Layout check", status: "running", updatedAt: iso(DEMO_NOW - MIN), lastActivityAt: iso(DEMO_NOW - MIN), labels: lab("ui", "worker", { profile: "Review" }) },
    { ...base, id: "rn-err-1", provider: "claude", title: "Ui2 · Stalled work", status: "error", lastError: "Worker stopped responding", updatedAt: iso(DEMO_NOW - 45 * MIN), lastActivityAt: iso(DEMO_NOW - 45 * MIN), labels: lab("ui", "worker", { profile: "Implement" }) },
  ];
  const work = [
    {
      workId: "w-layout",
      project: "vibesquad",
      lane: "ui",
      state: "active",
      kind: "ui",
      waveNumber: 4,
      nextAction: "One shell header per project with every tool one click away.",
      spend: { usd: 1.35, tokens: 42000 },
      createdAt: iso(DEMO_NOW - 124 * MIN),
      updatedAt: iso(DEMO_NOW - 5 * MIN),
      dispatch: {
        status: "running",
        attempts: [
          { profile: "Implement", agentId: "rn-impl-old", outcome: "done", ts: iso(DEMO_NOW - 46 * MIN), family: "claude" },
          { profile: "Review", agentId: "rn-rev-1", outcome: "started", ts: iso(DEMO_NOW - 5 * MIN), family: "gemini" },
        ],
      },
      checkpoints: [
        { id: "cp-1", ts: iso(DEMO_NOW - 24 * MIN), summary: "Tests passed", actor: "worker" },
        { id: "cp-2", ts: iso(DEMO_NOW - 116 * MIN), summary: "Plan written", actor: "lead" },
      ],
    },
    {
      workId: "w-blocked-dep",
      project: "vibesquad",
      lane: "ui",
      state: "queued",
      kind: "ui",
      waveNumber: 4,
      nextAction: "Follow-up density adjustment",
      dependencies: ["w-layout"],
      createdAt: iso(DEMO_NOW - 90 * MIN),
    },
    {
      workId: "w-stalled",
      project: "vibesquad",
      lane: "ui",
      state: "blocked",
      kind: "ui",
      waveNumber: 4,
      nextAction: "Fix stalled lane action",
      blockReason: "Worker stopped responding",
      createdAt: iso(DEMO_NOW - 80 * MIN),
      updatedAt: iso(DEMO_NOW - 45 * MIN),
      dispatch: {
        status: "errored",
        attempts: [
          { profile: "Implement", agentId: "rn-err-1", outcome: "failed", ts: iso(DEMO_NOW - 45 * MIN), family: "claude" },
        ],
      },
    },
  ];
  const laneNext = {
    "vibesquad/rel": [
      { id: "u-planned", goal: "Release checklist notes", status: "queued" },
    ],
  };
  return {
    teams,
    agents,
    work,
    laneNext,
    promises: [
      { project: "vibesquad", lane: "ui", proposalId: "prop-layout", title: "Project shell header and station row", workIds: ["w-layout"] },
    ],
    proposals: [],
    hits: [],
    history: { units: [], total: 0 },
  };
}

function makeTeamView(fixture) {
  const team = fixture.teams[0];
  const members = fixture.agents.map(a => ({ agent: a, laneId: a.labels.lane, role: a.labels.role }));
  const lanes = team.lanes.map(lane => {
    const laneMembers = members.filter(m => m.laneId === lane.id);
    return {
      lane,
      lead: laneMembers.find(m => m.role === "lead") ?? null,
      duplicateLeads: [],
      brainstorm: laneMembers.find(m => m.role === "brainstorm") ?? null,
      duplicateBrainstorms: [],
      topicBrainstorms: [],
      members: laneMembers,
    };
  });
  return { team, members, lanes };
}

test("panes route: feature:<key> registers and resolves cleanly", () => {
  const id = featureTabId("work:w-layout");
  assert.equal(id, "feature:work:w-layout");
  assert.deepEqual(resolveTabKind(id), { kind: "feature", featureKey: "work:w-layout" });
  assert.equal(resolveTabKind("feature:"), null);
  assert.deepEqual(resolveTabKind("station:timeline"), { kind: "station", stationId: "timeline" });
});

test("buildFeatureDetailModel: checking feature maps stage, ET events, spend without fake split, and touches", () => {
  const fixture = makeFixture();
  const status = {
    ok: true,
    projects: { vibesquad: { waveNumber: 4 } },
    work: fixture.work.map(w => w.workId === "w-layout" ? { ...w, promiseRef: "prop-layout" } : w),
    laneNext: fixture.laneNext,
    promises: fixture.promises,
    history: null,
  };
  const model = buildFeatureDetailModel({
    featureKey: "work:w-layout",
    projectId: "vibesquad",
    status,
    pending: [],
    view: makeTeamView(fixture),
    now: DEMO_NOW,
    live: true,
  });

  assert.equal(model.found, true);
  assert.equal(model.stageId, "checking");
  assert.equal(model.stageIndex, 3);
  assert.equal(model.stageTone, "ok");
  assert.equal(model.canTryEarly, true);
  assert.equal(model.tryLabel, "Try it early");
  assert.equal(model.waveNumber, 4);
  assert.equal(model.spend?.usdLabel, "$1.35");
  assert.equal(model.spend?.tokensLabel, "42k");
  assert.ok(model.workers.length >= 1, "should include active worker/reviewer");
  assert.ok(model.events.length >= 3, "should include checkpoints and dispatch events");
  assert.ok(model.events.every(e => e.timeLabel.endsWith("ET")), "all event times must include ET");
  for (let i = 1; i < model.events.length; i++) {
    assert.ok(model.events[i - 1].ts >= model.events[i].ts, "events sorted newest first");
  }
  assert.ok(model.touches?.lanes.includes("UI Layout"));
  assert.match(model.touchesText, /^Part of UI Layout\./);
  assert.equal(model.proposalId, "prop-layout");
  assert.deepEqual(model.workIds, ["w-layout"]);
});

test("buildFeatureDetailModel: shows distinct nextAction under The plan when a second linked work row adds detail", () => {
  const fixture = makeFixture();
  const status = {
    ok: true,
    projects: { vibesquad: { waveNumber: 4 } },
    work: [
      ...fixture.work.map(w => w.workId === "w-layout" ? { ...w, promiseRef: "prop-layout" } : w),
      {
        workId: "w-layout-2",
        project: "vibesquad",
        lane: "ui",
        state: "active",
        promiseRef: "prop-layout",
        nextAction: "Follow-up pass to tighten mobile station overflow.",
        createdAt: iso(DEMO_NOW - 30 * MIN),
      },
    ],
    laneNext: fixture.laneNext,
    promises: [{ project: "vibesquad", lane: "ui", proposalId: "prop-layout", title: "Project shell header", workIds: ["w-layout", "w-layout-2"] }],
    history: null,
  };
  const model = buildFeatureDetailModel({
    featureKey: "work:w-layout",
    projectId: "vibesquad",
    status,
    pending: [],
    view: makeTeamView(fixture),
    now: DEMO_NOW,
    live: true,
  });
  assert.equal(model.planText, "Follow-up pass to tighten mobile station overflow.");
});

test("buildFeatureDetailModel: omits The plan when nextAction duplicates title verbatim", () => {
  const fixture = makeFixture();
  const status = {
    ok: true,
    projects: { vibesquad: { waveNumber: 4 } },
    work: fixture.work,
    laneNext: fixture.laneNext,
    promises: [],
    history: null,
  };
  const model = buildFeatureDetailModel({
    featureKey: "work:w-layout",
    projectId: "vibesquad",
    status,
    pending: [],
    view: makeTeamView(fixture),
    now: DEMO_NOW,
    live: true,
  });
  assert.equal(model.planText, null);
});

test("buildFeatureDetailModel: planned and unknown features omit empty sections honestly", () => {
  const fixture = makeFixture();
  const status = {
    ok: true,
    projects: { vibesquad: { waveNumber: 4 } },
    work: fixture.work,
    laneNext: fixture.laneNext,
    promises: [],
    history: null,
  };
  const planned = buildFeatureDetailModel({
    featureKey: "next:rel:u-planned",
    projectId: "vibesquad",
    status,
    pending: [],
    view: makeTeamView(fixture),
    now: DEMO_NOW,
    live: true,
  });
  assert.equal(planned.found, true);
  assert.equal(planned.stageId, "plan");
  assert.equal(planned.canTryEarly, false);
  assert.equal(planned.workers.length, 0);
  assert.equal(planned.events.length, 0);
  assert.equal(planned.spend, null);

  const missing = buildFeatureDetailModel({
    featureKey: "work:does-not-exist",
    projectId: "vibesquad",
    status,
    pending: [],
    view: makeTeamView(fixture),
    now: DEMO_NOW,
    live: true,
  });
  assert.equal(missing.found, false);
  assert.doesNotMatch(missing.askContext, /\b(work|next|promise|proposal):/, "no raw feature key in the chat box");
});

test("buildFeatureDetailModel: stalled/errored feature uses bad stage tone", () => {
  const fixture = makeFixture();
  const status = {
    ok: true,
    projects: { vibesquad: { waveNumber: 4 } },
    work: fixture.work,
    laneNext: fixture.laneNext,
    promises: [],
    history: null,
  };
  const stalled = buildFeatureDetailModel({
    featureKey: "work:w-stalled",
    projectId: "vibesquad",
    status,
    pending: [],
    view: makeTeamView(fixture),
    now: DEMO_NOW,
    live: true,
  });
  assert.equal(stalled.found, true);
  assert.equal(stalled.stageTone, "bad");
});

test("parkControl: holds only this feature's own work, resumes with the hold id, and is absent without scheduler work", () => {
  const work = (workId, state, extra = {}) => ({ workId, project: "vibesquad", lane: "ui", state, ...extra });
  const heldAt = iso(DEMO_NOW);
  const held = work("b", "held", { heldAt, checkpoints: [{ id: "cp-h", ts: heldAt, actor: "scheduler", summary: "Waiting on art" }] });
  const status = rows => ({ projects: {}, work: rows });
  const part = parkControl(status([work("a", "active"), held, work("other", "active")]), "vibesquad", ["a", "b"]);
  assert.equal(part.action, "park");
  assert.deepEqual(part.requests.map(q => [q.path, q.body.workId, q.body.project]), [["/__vibesquad/scheduler/hold", "a", undefined]]);
  const lift = parkControl(status([held]), "vibesquad", ["b"]);
  assert.equal(lift.action, "resume");
  assert.equal(lift.reason, "Waiting on art");
  assert.equal(lift.requests[0].path, "/__vibesquad/scheduler/unhold");
  assert.equal(lift.requests[0].body.holdId, "cp-h");
  assert.equal(parkControl(status([work("a", "done")]), "vibesquad", ["a"]), null);
  assert.equal(parkControl(status([]), "vibesquad", []), null);
  assert.equal(parkControl(null, "vibesquad", ["a"]), null);
});

test("sendParkRequests: sends all, skips work that moved on, reports real failures", async () => {
  const reqs = ["a", "b"].map(workId => ({ path: "/__vibesquad/scheduler/hold", body: { workId, reason: "r" } }));
  const reply = (status, error) => ({ ok: status === 200, status, json: async () => ({ error }) });
  const sent = [];
  const by = map => async (_path, init) => { const id = JSON.parse(init.body).workId; sent.push(id); return map[id]; };
  assert.deepEqual(await sendParkRequests(reqs, by({ a: reply(409, "work cannot be held"), b: reply(200) })), { done: 1, skipped: 1 });
  await assert.rejects(sendParkRequests(reqs, by({ a: reply(403, "forbidden"), b: reply(200) })), e => /^1 of its 2 parts did not go through\. This device isn't allowed/.test(e.message) && !/forbidden/.test(e.message));
  assert.deepEqual(sent, ["a", "b", "a", "b"], "a failure does not stop the rest");
  await assert.rejects(sendParkRequests([{ path: "/__vibesquad/scheduler/unhold", body: { workId: "a", reason: "r" } }], by({ a: reply(409, "The hold changed") })), /It changed in the meantime/);
  await assert.rejects(sendParkRequests([reqs[0]], by({ a: reply(500) })), e => /Try again in a minute/.test(e.message) && !/500|request failed/.test(e.message));
  await assert.rejects(sendParkRequests([reqs[0]], async () => { throw new TypeError("Failed to fetch"); }), /didn't answer\. Check that it is running/);
});

test("planFromProposal: keeps the recorded wording, and is null without a promise", () => {
  assert.deepEqual(planFromProposal({ promise: { kind: "deliver", direction: "One header.", completionCondition: "- Opens fast\n- Fits 320px", acceptanceScene: "Opens fast." } }),
    { plan: ["One header."], doneWhen: ["Opens fast", "Fits 320px"] });
  assert.deepEqual(planFromProposal({ promise: { kind: "explore", curiosity: "Is it calmer?", experiment: "Try it a day." } }),
    { plan: ["Is it calmer?", "Try it a day."], doneWhen: [] });
  assert.equal(planFromProposal({ title: "x" }), null);
  assert.equal(planFromProposal(undefined), null);
});

function modelFor(featureKey, edit = () => {}) {
  const fixture = makeFixture();
  edit(fixture);
  return buildFeatureDetailModel({
    featureKey, projectId: "vibesquad", pending: [], view: makeTeamView(fixture), now: DEMO_NOW, live: true,
    status: { projects: { vibesquad: { waveNumber: 4 } }, work: fixture.work, laneNext: fixture.laneNext, promises: fixture.promises, history: fixture.history },
  });
}

test("holdUp: names what is in the way, and is null when nothing is", () => {
  assert.equal(modelFor("work:w-layout").holdUp, null);
  const waits = modelFor("work:w-blocked-dep").holdUp;
  assert.equal(waits.kind, "waits");
  assert.deepEqual(waits.waitsFor.map(x => x.key), ["work:w-layout"]);
  const held = modelFor("work:w-layout", f => { f.agents.length = 1; Object.assign(f.work[0], { state: "held", heldAt: iso(DEMO_NOW - 10 * MIN), dispatch: undefined }); });
  assert.equal(held.holdUp.kind, "parked");
  assert.match(held.holdUp.text, /^On hold since 8:26 PM ET\.$/);
  assert.equal(modelFor("work:w-stalled").stageTone, "bad");
  assert.equal(modelFor("work:w-stalled").holdUp.kind, "stopped");
});

test("outputs: recorded changes only, one line per change, nothing when none is recorded", () => {
  assert.deepEqual(modelFor("work:w-layout").outputs, []);
  const sha = "abcdef1234567890abcdef1234567890abcdef12";
  const written = modelFor("work:w-layout", f => { f.work[0].writerProvenance = [{ sha, family: "claude" }]; }).outputs;
  assert.deepEqual(written, [{ text: "Claude wrote 1 change, not in the project yet", timeLabel: null }]);
  const landed = modelFor("promise:prop-layout", f => {
    f.work = [];
    f.agents.length = 1;
    Object.assign(f.promises[0], { state: "landed", landing: "landed", landedSha: sha, landedAt: iso(DEMO_NOW - 6 * MIN), workIds: [] });
    // The same change again in the merge history must not show twice.
    f.history = { generatedAt: DEMO_NOW, units: [{ unit: "header-row", feature: "Header row", kind: "ui", writerStartAt: DEMO_NOW - 60 * MIN, lastEventAt: DEMO_NOW - 9 * MIN, landedAt: DEMO_NOW - 6 * MIN, landedSha: sha }] };
  });
  assert.equal(landed.stageId, "live");
  assert.equal(landed.holdUp, null);
  assert.deepEqual(landed.outputs, [{ text: "Added to the project", timeLabel: "8:30 PM ET" }]);
});

test("so far: scheduler codes read as plain words, and a long name is not cut", () => {
  const long = "Show every finished feature with the day it went live and the change that brought it into the project";
  const model = modelFor("work:w-stalled", f => {
    Object.assign(f.work[2], { nextAction: long, retired: undefined });
    f.work[2].checkpoints = [{ ts: iso(DEMO_NOW - 40 * MIN), summary: "wave unit needs-owner PROMISE_UNAUTHORIZED", actor: "wave-loop" }];
  });
  const said = model.events.map(e => e.text).join("|");
  assert.match(said, /Stopped: Its plan was not approved yet/);
  assert.doesNotMatch(said, /wave unit|_/);
  assert.doesNotMatch(model.title, /…$/);
});

test("Back: names the screen before the page, and nothing after a reload or direct link", () => {
  assert.equal(screenLabel("?team=a&view=decisions"), "Decide");
  assert.equal(screenLabel("?view=home"), "Home");
  assert.equal(screenLabel("?team=a&agent=station%3Atimeline"), "Timeline");
  assert.equal(screenLabel("?team=a&agent=rn-1"), "Back");
  assert.equal(originFor("?team=a&agent=feature%3Awork%3Aw-1", "work:w-1"), null);
  assert.deepEqual(originFor("?agent=feature%3Awork%3Aw-2", "work:w-1"), { label: "Back" });
});

test("no mock sample strings shipped in FeatureDetailView or featureDetail.css", () => {
  const tsx = fs.readFileSync(path.resolve("src/FeatureDetailView.tsx"), "utf8");
  const css = fs.readFileSync(path.resolve("src/featureDetail.css"), "utf8");
  const combined = tsx + "\n" + css;
  for (const sample of [
    "Build page layout and station strip",
    "Station strip",
    "Every tool opens from the strip",
    "The strip fits at 1440px",
    "A different AI agrees",
    "Building $1.02",
    "Compact Timeline Feature Cards",
  ]) {
    assert.ok(!combined.includes(sample), `mock sample leaked into app source: ${sample}`);
  }
});

// withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4959).
test("B3 Feature page browser: open from Timeline, Ask Overlord prefill, no fake sections, dark/light/plain contrast, back to Timeline, skin-off unchanged", { skip }, async t => {
  const fixture = makeFixture();
  const errors = [];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark", reducedMotion: "reduce" },
      initScript: `
        localStorage.setItem("vs.vibePicked","1");
        localStorage.setItem("vs.shell","v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
        localStorage.setItem("vs.firstRunDone","1");
        localStorage.setItem("vs.theme","dark");
        localStorage.setItem("vs.skin","final-mock");
        const __OrigDate = Date; const __fixed = ${DEMO_NOW};
        class FixedDate extends __OrigDate { constructor(...a) { if (a.length === 0) super(__fixed); else super(...a); } static now() { return __fixed; } }
        window.Date = FixedDate;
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
          if (fs.existsSync(fpath)) return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
          return r.continue();
        }],
        ["**/api/teams", r => r.fulfill({ json: { teams: fixture.teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/scheduler\/status(?:\?|$)/, r => r.fulfill({
          json: {
            ok: true,
            projects: { vibesquad: { waveNumber: 4 } },
            work: fixture.work,
            laneNext: fixture.laneNext,
            promises: fixture.promises,
            history: fixture.history,
          },
        })],
        [/\/__vibesquad\/bugs\/hits(?:\?|$)/, r => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, r => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
    });
    page.on("pageerror", err => errors.push(err.message));

    // 1. Timeline loads, click row, click Open feature -> Feature detail opens
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor();
    await gantt.locator(`.fg-row[data-rows*='"work:w-layout"']`).click();
    await gantt.getByTestId("fg-open-feature").click();

    const detail = page.getByTestId("feature-detail");
    await detail.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);

    // Verify real sections & honest omissions
    assert.equal(await detail.getByTestId("fd-stages").getAttribute("data-stage"), "checking");
    assert.equal(await detail.getByTestId("fd-try-btn").count(), 1);
    assert.equal(await page.getByTestId("fd-park").innerText(), "Park", "a feature with live scheduler work can be parked");
    assert.equal(await detail.getByText("Done when").count(), 0, "Done when section must be omitted (no structured data)");
    assert.doesNotMatch(await detail.innerText(), /Building \$/i, "must not fabricate cost split");
    assert.equal((await detail.getByTestId("fd-cost-val").innerText()).trim(), "$1.35");

    // Dark screenshot
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, "feature-1920-dark.png") });
    }

    // Dark contrast checks (>= 4.5:1)
    const darkContrast = await page.evaluate(() => {
      const bgEl = document.querySelector(".fd-body");
      const bg = getComputedStyle(bgEl).backgroundColor;
      const sels = [".fd-title", ".fd-subtitle", ".fd-stage[data-state='current'] .fd-stage-label", ".fd-prose", ".fd-event time", ".fd-event span", ".fd-cost-val"];
      return { bg, items: sels.map(s => { const el = document.querySelector(s); return el ? { s, color: getComputedStyle(el).color } : null; }).filter(Boolean) };
    });
    const darkBg = parseRgb(darkContrast.bg);
    for (const item of darkContrast.items) {
      const ratio = contrastRatio(parseRgb(item.color), darkBg);
      assert.ok(ratio >= 4.5, `dark contrast ${item.s}: ${ratio.toFixed(2)} < 4.5 (${item.color} on ${darkContrast.bg})`);
    }

    // Light theme check + screenshot
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(250);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "feature-1920-light.png") });
    const lightContrast = await page.evaluate(() => {
      const bgEl = document.querySelector(".fd-body");
      const bg = getComputedStyle(bgEl).backgroundColor;
      const sels = [".fd-title", ".fd-subtitle", ".fd-stage[data-state='current'] .fd-stage-label", ".fd-prose", ".fd-event time", ".fd-event span", ".fd-cost-val"];
      return { bg, items: sels.map(s => { const el = document.querySelector(s); return el ? { s, color: getComputedStyle(el).color } : null; }).filter(Boolean) };
    });
    const lightBg = parseRgb(lightContrast.bg);
    for (const item of lightContrast.items) {
      const ratio = contrastRatio(parseRgb(item.color), lightBg);
      assert.ok(ratio >= 4.5, `light contrast ${item.s}: ${ratio.toFixed(2)} < 4.5 (${item.color} on ${lightContrast.bg})`);
    }

    // Plain mode fallback check + screenshot
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.plain = "1";
    });
    await page.waitForTimeout(200);
    const plainBorder = await page.evaluate(() => getComputedStyle(document.querySelector(".fd-stage-bar")).borderTopWidth);
    assert.equal(plainBorder, "1px", "plain mode gives stage bars a 1px solid border");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "feature-1920-plain.png") });
    await page.evaluate(() => { delete document.documentElement.dataset.plain; });

    const frame = page.getByTestId("feature-detail-frame");
    assert.equal(await frame.getByTestId("shell-v2-station-ramp").count(), 1, "single shared title bar");
    assert.equal(await frame.getByTestId("shell-v2-station-subbar").count(), 1, "single shared toolbar");

    // Ask Overlord prefills chat without sending
    await frame.getByTestId("fd-ask-overlord").click();
    await page.waitForTimeout(300);
    const draftVal = await page.locator("#shell-v2-overlord-chat .composer textarea").inputValue();
    assert.match(draftVal, /About "/, "Ask Overlord should prefill chat composer");

    // Back to Timeline works, with the same feature picked
    assert.equal(await frame.getByTestId("fd-back").innerText(), "◀ Timeline");
    await frame.getByTestId("fd-back").click();
    await page.locator(`.fg-row[data-rows*='"work:w-layout"'][data-open="true"]`).waitFor({ timeout: 5_000 });

    // Skin off: FeatureTimelineView does NOT show fx-open-feature
    await page.evaluate(() => {
      localStorage.setItem("vs.skin", "off");
      delete document.documentElement.dataset.skin;
      window.dispatchEvent(new Event("vs:skin-changed"));
    });
    await page.getByTestId("feature-timeline").waitFor();
    assert.equal(await page.getByTestId("fx-open-feature").count(), 0, "fx-open-feature must be hidden when skin is off");

    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
  });

  // Produce side-by-side PNG (mock left, ours right) if SHOTS is enabled
  if (SHOTS && fs.existsSync(REF_IMG) && fs.existsSync(path.join(SHOTS, "feature-1920-dark.png"))) {
    const refPng = PNG.sync.read(fs.readFileSync(REF_IMG));
    const ourPng = PNG.sync.read(fs.readFileSync(path.join(SHOTS, "feature-1920-dark.png")));
    const w = refPng.width + ourPng.width;
    const h = Math.max(refPng.height, ourPng.height);
    const out = new PNG({ width: w, height: h });
    PNG.bitblt(refPng, out, 0, 0, refPng.width, refPng.height, 0, 0);
    PNG.bitblt(ourPng, out, 0, 0, ourPng.width, ourPng.height, refPng.width, 0);
    fs.writeFileSync(path.join(SHOTS, "side-by-side-1920.png"), PNG.sync.write(out));
  }
});

test("B3 Feature page browser: spreads sections across two columns when no plan data", { skip }, async t => {
  const fixture = makeFixture();
  const noPlanWork = fixture.work.map(w => w.workId === "w-layout" ? { ...w, nextAction: "" } : w);

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark", reducedMotion: "reduce" },
      initScript: `
        localStorage.setItem("vs.vibePicked","1");
        localStorage.setItem("vs.shell","v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
        localStorage.setItem("vs.firstRunDone","1");
        localStorage.setItem("vs.theme","dark");
        localStorage.setItem("vs.skin","final-mock");
        const __OrigDate = Date; const __fixed = ${DEMO_NOW};
        class FixedDate extends __OrigDate { constructor(...a) { if (a.length === 0) super(__fixed); else super(...a); } static now() { return __fixed; } }
        window.Date = FixedDate;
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
          if (fs.existsSync(fpath)) return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
          return r.continue();
        }],
        ["**/api/teams", r => r.fulfill({ json: { teams: fixture.teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/scheduler\/status(?:\?|$)/, r => r.fulfill({
          json: {
            ok: true,
            projects: { vibesquad: { waveNumber: 4 } },
            work: noPlanWork,
            laneNext: fixture.laneNext,
            promises: fixture.promises,
            history: fixture.history,
          },
        })],
        [/\/__vibesquad\/bugs\/hits(?:\?|$)/, r => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=" + encodeURIComponent("feature:work:w-layout"),
    });

    const detail = page.getByTestId("feature-detail");
    await detail.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);

    assert.equal(await detail.getByTestId("fd-plan").count(), 0, "The plan must be omitted when empty");
    const gridCls = await detail.getByTestId("fd-grid").getAttribute("class");
    assert.doesNotMatch(gridCls || "", /fd-grid-single/, "remaining sections must spread over two columns");
    const leftBox = await detail.getByTestId("fd-col-left").boundingBox();
    const rightBox = await detail.getByTestId("fd-col-right").boundingBox();
    assert.ok(leftBox && rightBox, "both columns must render");
    assert.ok(leftBox.x + leftBox.width <= rightBox.x + 2, "left column sits left of right column");

    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, "feature-no-plan-1920-dark.png") });
    }
  });
});

test("B3 Feature page browser: renders The plan on the left when distinct plan data exists", { skip }, async t => {
  const fixture = makeFixture();
  const withPlanWork = [
    ...fixture.work.map(w => w.workId === "w-layout" ? { ...w, promiseRef: "prop-layout" } : w),
    {
      workId: "w-layout-2",
      project: "vibesquad",
      lane: "ui",
      state: "active",
      promiseRef: "prop-layout",
      nextAction: "Follow-up pass to tighten mobile station overflow.",
      createdAt: iso(DEMO_NOW - 30 * MIN),
    },
  ];
  const withPlanPromises = [{ project: "vibesquad", lane: "ui", proposalId: "prop-layout", title: "Project shell header", workIds: ["w-layout", "w-layout-2"] }];

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark", reducedMotion: "reduce" },
      initScript: `
        localStorage.setItem("vs.vibePicked","1");
        localStorage.setItem("vs.shell","v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
        localStorage.setItem("vs.firstRunDone","1");
        localStorage.setItem("vs.theme","dark");
        localStorage.setItem("vs.skin","final-mock");
        const __OrigDate = Date; const __fixed = ${DEMO_NOW};
        class FixedDate extends __OrigDate { constructor(...a) { if (a.length === 0) super(__fixed); else super(...a); } static now() { return __fixed; } }
        window.Date = FixedDate;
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
          if (fs.existsSync(fpath)) return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
          return r.continue();
        }],
        ["**/api/teams", r => r.fulfill({ json: { teams: fixture.teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/scheduler\/status(?:\?|$)/, r => r.fulfill({
          json: {
            ok: true,
            projects: { vibesquad: { waveNumber: 4 } },
            work: withPlanWork,
            laneNext: fixture.laneNext,
            promises: withPlanPromises,
            history: fixture.history,
          },
        })],
        [/\/__vibesquad\/bugs\/hits(?:\?|$)/, r => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=" + encodeURIComponent("feature:work:w-layout"),
    });

    const detail = page.getByTestId("feature-detail");
    await detail.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);

    assert.equal(await detail.getByTestId("fd-plan").count(), 1, "The plan must render when distinct plan text exists");
    const gridCls = await detail.getByTestId("fd-grid").getAttribute("class");
    assert.doesNotMatch(gridCls || "", /fd-grid-single/, "plan + right sections use two columns");

    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, "feature-with-plan-1920-dark.png") });
    }
  });
});

test("B3 Feature page browser: recorded plan and Done when show; Park asks, reports a failure, then parks; Resume lifts the same hold", { skip }, async t => {
  const fixture = makeFixture();
  const live = fixture.work.map(w => ({ ...w }));
  const row = live.find(w => w.workId === "w-layout");
  const posts = [];
  const errors = [];
  let failNext = true;
  const promise = { kind: "deliver", direction: "One header per project, with every tool one click away.", accountableLead: "lead",
    completionCondition: "Every tool opens from the header.\nThe header fits a 1440 wide window.", acceptanceScene: "Open any project and reach every tool in one click.", spendingLimit: { maxUsd: 5 } };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark", reducedMotion: "reduce" },
      initScript: `
        localStorage.setItem("vs.vibePicked","1");
        localStorage.setItem("vs.shell","v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
        localStorage.setItem("vs.firstRunDone","1");
        localStorage.setItem("vs.theme","dark");
        localStorage.setItem("vs.skin","final-mock");
        const __OrigDate = Date; const __fixed = ${DEMO_NOW};
        class FixedDate extends __OrigDate { constructor(...a) { if (a.length === 0) super(__fixed); else super(...a); } static now() { return __fixed; } }
        window.Date = FixedDate;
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
          if (fs.existsSync(fpath)) return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
          return r.continue();
        }],
        ["**/api/teams", r => r.fulfill({ json: { teams: fixture.teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/scheduler\/status(?:\?|$)/, r => r.fulfill({
          json: {
            ok: true,
            projects: { vibesquad: { waveNumber: 4 } },
            work: live,
            laneNext: fixture.laneNext,
            promises: fixture.promises,
            history: fixture.history,
          },
        })],
        [/\/__vibesquad\/bugs\/hits(?:\?|$)/, r => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
        ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: r.request().url().includes("proposalId=prop-layout")
          ? { ok: true, laneId: "ui", proposal: { id: "prop-layout", promise } } : { ok: true, items: [] } })],
        [/\/__vibesquad\/scheduler\/(un)?hold$/, r => {
          const lift = r.request().url().endsWith("/unhold");
          posts.push([lift ? "unhold" : "hold", r.request().postDataJSON()]);
          if (failNext) { failNext = false; return r.fulfill({ status: 500, json: { error: "disk full" } }); }
          if (lift) row.state = "queued";
          else {
            row.heldAt = iso(DEMO_NOW);
            row.checkpoints = [...row.checkpoints, { id: "cp-hold", ts: row.heldAt, actor: "scheduler", summary: r.request().postDataJSON().reason }];
            row.state = "held";
          }
          return r.fulfill({ json: { ok: true } });
        }],
        [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=" + encodeURIComponent("feature:work:w-layout"),
    });

    page.on("pageerror", err => errors.push(err.message));
    const detail = page.getByTestId("feature-detail");
    await detail.getByTestId("fd-done-when").waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.match(await detail.getByTestId("fd-plan").innerText(), /One header per project/);
    assert.equal(await page.locator("#station-tab-timeline").getAttribute("aria-pressed"), "true", "the Timeline tab stays lit on a Feature page");
    assert.equal(await detail.locator(".fd-done li").count(), 3);
    assert.doesNotMatch(await detail.getByTestId("fd-done-when").innerText(), /passed|checking/i, "no per-line result is recorded, so none is shown");
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      for (const [name, theme, plain] of [["dark", "dark", false], ["light", "light", false], ["plain", "dark", true]]) {
        await page.evaluate(([th, pl]) => { const d = document.documentElement.dataset; d.theme = th; if (pl) d.plain = "1"; else delete d.plain; }, [theme, plain]);
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(SHOTS, `feature-full-1920-${name}.png`) });
      }
      await page.evaluate(() => { delete document.documentElement.dataset.plain; });
    }

    const parkBtn = page.getByTestId("fd-park");
    await parkBtn.click();
    assert.equal(posts.length, 0, "Park asks before it stops anyone");
    await page.keyboard.press("Escape");
    assert.equal(await detail.getByTestId("fd-park-confirm").count(), 0, "Escape cancels");

    await parkBtn.click();
    await page.waitForFunction(() => document.activeElement?.dataset.testid === "fd-park-yes");
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "feature-park-ask-1920.png") });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector('[data-testid="fd-park-error"]')?.textContent);
    assert.equal(await detail.getByTestId("fd-park-error").innerText(), "Couldn't park this. Something went wrong in VibeSquad. Try again in a minute.");
    assert.equal(await parkBtn.innerText(), "Park", "a failed Park still offers Park");

    await parkBtn.click();
    await detail.getByTestId("fd-park-yes").dblclick();
    await page.waitForFunction(() => document.querySelector('[data-testid="fd-park"]')?.textContent === "Resume");
    assert.equal(posts.length, 2, "a double click sends one hold");
    assert.deepEqual([posts[1][0], posts[1][1].workId, posts[1][1].project], ["hold", "w-layout", undefined]);
    assert.match(await detail.getByTestId("fd-subtitle").innerText(), /Parked\./);
    assert.equal(await detail.getByTestId("fd-park-error").innerText(), "");

    await parkBtn.click();
    await detail.getByTestId("fd-park-yes").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="fd-park"]')?.textContent === "Park");
    assert.equal(posts[2][0], "unhold");
    assert.equal(posts[2][1].holdId, "cp-hold");

    const lit = () => page.locator(".shell-v2-mock-strip button[aria-pressed='true']").count();
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor();
    assert.equal(await lit(), 0, "no tab is lit on Decide, though the feature is still the open route");
    await page.getByTestId("shell-v2-wordmark").click();
    await page.getByTestId("boring-home-view").waitFor();
    assert.equal(await lit(), 0, "no tab is lit on Home");
    // One page at a time: two Backs before the first page is drawn can miss the Feature page (App.tsx URL sync, reported separately).
    await page.goBack();
    await page.getByTestId("boring-decisions-view").waitFor();
    assert.equal(await lit(), 0, "no tab is lit on Decide after Back");
    await page.goBack();
    await detail.waitFor();
    assert.equal(await page.locator("#station-tab-timeline").getAttribute("aria-pressed"), "true", "Back to the Feature page lights Timeline again");

    await page.setViewportSize({ width: 1024, height: 768 });
    await page.waitForTimeout(300);
    assert.ok(await page.evaluate(() => { const b = document.querySelector(".fd-body"); return !b || b.scrollWidth <= b.clientWidth + 1; }), "no sideways scroll at 320px");
    assert.deepEqual(errors, []);
  });
});

/** Opens the fixture project in the new look. `scheduler` and `health` answer their routes; `hits` collects this project's scheduler reads. */
async function openFixture({ openPage, baseUrl }, { search, scheduler, health, pending = [], decisions = [], returnDigest }) {
  const fixture = makeFixture();
  const hits = { scheduler: 0, pending: 0 };
  const status = { ok: true, projects: { vibesquad: { waveNumber: 4 } }, work: fixture.work, laneNext: fixture.laneNext, promises: fixture.promises, history: fixture.history };
  const { page } = await openPage({
    contextOptions: { viewport: { width: 1920, height: 1040 }, colorScheme: "dark", reducedMotion: "reduce" },
    initScript: `
      localStorage.setItem("vs.vibePicked","1");
      localStorage.setItem("vs.shell","v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
      localStorage.setItem("vs.firstRunDone","1");
      localStorage.setItem("vs.theme","dark");
      localStorage.setItem("vs.skin","final-mock");
      const __OrigDate = Date; const __fixed = ${DEMO_NOW};
      class FixedDate extends __OrigDate { constructor(...a) { if (a.length === 0) super(__fixed); else super(...a); } static now() { return __fixed; } }
      window.Date = FixedDate;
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
      ["**/__vibesquad/health", async r => r.fulfill({ json: { ok: true, lanEnabled: false, allowedTeams: ["vibesquad"], localAccess: health ? await health() : "owner" } })],
      ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
      ...(returnDigest ? [[/\/__vibesquad\/return(?:\?|$)/, r => r.fulfill({ json: returnDigest })]] : []),
      [/\/__vibesquad\/scheduler\/status(?:\?|$)/, r => {
        if (r.request().url().includes("project=")) hits.scheduler += 1;
        return scheduler ? scheduler(r, status) : r.fulfill({ json: status });
      }],
      [/\/__vibesquad\/bugs\/hits(?:\?|$)/, r => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
      [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
      [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: decisions } })],
      [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, r => r.fulfill({ json: { ok: true, items: pending, proposals: [] } })],
      ["**/__vibesquad/proposals/find?*", r => { hits.pending += 1; return r.fulfill({ json: /[?&]pending=1/.test(r.request().url()) ? { ok: true, items: pending } : pending.length ? { ok: true, ...pending[0] } : { ok: true, items: [] } }); }],
      [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
    ],
    url: baseUrl + search,
  });
  return { page, hits };
}
const FEATURE_SEARCH = "/?team=vibesquad&focus=1&agent=" + encodeURIComponent("feature:work:w-layout");

test("Feature page: ready-to-try work keeps its Try it button with no build yet", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async session => {
    const { page } = await openFixture(session, {
      search: FEATURE_SEARCH,
      scheduler: (r, status) => r.fulfill({ json: {
        ...status,
        work: status.work.map(w => w.workId === "w-layout"
          ? { ...w, state: "held", heldAt: iso(DEMO_NOW - 5 * MIN), blockReason: "Ready for you to try." }
          : w),
      } }),
      returnDigest: { projects: [{ projectId: "vibesquad", playable: [] }] },
    });

    const detail = page.getByTestId("feature-detail");
    await detail.getByText("Ready for you to try.", { exact: true }).waitFor();
    assert.equal(await detail.getByTestId("fd-subtitle").textContent(), "Ready for you to try.");
    await page.waitForLoadState("networkidle");
    assert.equal(await detail.getByTestId("fd-stages").getAttribute("data-stage"), "try-it");
    const button = detail.getByRole("button", { name: "Try it", exact: true });
    assert.equal(await button.isEnabled(), true);
    await button.click();
    await page.waitForURL(url => url.searchParams.get("agent") === "station:try");
  });
});

test("Feature page: a failed load says so and Retry loads it at once", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async session => {
    let down = true;
    const { page } = await openFixture(session, {
      search: FEATURE_SEARCH,
      scheduler: (r, status) => (down ? r.fulfill({ status: 500, json: { ok: false } }) : r.fulfill({ json: status })),
    });
    await page.getByTestId("fd-load-error").waitFor();
    assert.match(await page.getByTestId("fd-load-error").innerText(), /Couldn't load this feature/);
    assert.equal(await page.getByTestId("fd-not-found").count(), 0);
    // Still failing: the message stays, and the next press is not dropped even though it follows within a second.
    await page.getByTestId("fd-retry").click();
    await page.getByTestId("fd-retry").getByText("Retry").waitFor();
    await page.getByTestId("fd-load-error").getByText("Still couldn't load this feature. Check that VibeSquad is running").waitFor();
    down = false;
    await page.getByTestId("fd-retry").click();
    await page.getByTestId("fd-title").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("fd-load-error").count(), 0);
  });
});

test("Feature page: a device that turns out not to be the owner's stops reading and says unavailable", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async session => {
    let answerHealth;
    const role = new Promise(resolve => { answerHealth = resolve; });
    const { page, hits } = await openFixture(session, {
      search: FEATURE_SEARCH,
      health: () => role,
    });
    // Until health answers, the page takes this for the owner's device.
    await page.getByTestId("fd-title").waitFor();
    answerHealth("read-only");
    await page.getByTestId("fd-unavailable").waitFor();
    assert.equal(await page.getByTestId("fd-title").count(), 0);
    assert.equal(await page.getByTestId("fd-park").count(), 0);
    await page.waitForTimeout(300);
    const before = hits.scheduler;
    assert.ok(before > 0);
    await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
    await page.waitForTimeout(300);
    assert.equal(hits.scheduler, before, "no scheduler read after the switch");
  });
});

for (const [how, openTimeline] of [
  ["its tab", page => page.locator("#station-tab-timeline").click()],
  ["the open-station event", page => page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:shell-open-station", { detail: { stationId: "timeline" } })))],
]) {
  test(`Back from a Feature page returns to the Timeline when it was opened by ${how}`, { skip }, async t => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async session => {
      const { page } = await openFixture(session, { search: "/?team=vibesquad&focus=1" });
      const depth = () => page.evaluate(() => history.length);
      await page.locator("#station-tab-timeline").waitFor();
      await page.waitForTimeout(400);
      await page.keyboard.press("Shift"); // until the first input a load counts as a landing, which replaces instead of pushing
      const start = await depth();
      const gantt = page.getByTestId("feature-gantt");
      await openTimeline(page);
      await gantt.waitFor();
      await page.waitForTimeout(200);
      const atTimeline = await depth();
      await gantt.locator(`.fg-row[data-rows*='"work:w-layout"']`).click();
      await gantt.getByTestId("fg-open-feature").click();
      await page.getByTestId("fd-title").waitFor();
      await page.waitForTimeout(200);
      const atFeature = await depth();
      await page.goBack();
      await gantt.waitFor({ timeout: 5_000 });
      assert.equal(await page.getByTestId("feature-detail").count(), 0);
      assert.deepEqual([atTimeline - start, atFeature - atTimeline], [1, 1], "one history entry per step");
      // Back once more leaves the Timeline's own entry, and Forward returns to it. The new look has no Build page: the bare
      // project address shows the Timeline too, so the address says which entry this is.
      const bareAddress = () => page.waitForFunction(() => new URLSearchParams(location.search).get("agent") === null, null, { timeout: 5_000 });
      await page.goBack();
      await bareAddress();
      await page.waitForTimeout(200);
      const agentInUrl = () => page.evaluate(() => new URLSearchParams(location.search).get("agent"));
      assert.equal(await agentInUrl(), null, "the entry before the Timeline does not name it");
      await page.goForward();
      await gantt.waitFor({ timeout: 5_000 });
      await page.waitForTimeout(200);
      assert.equal(await agentInUrl(), "station:timeline");
      // Out again, then the Timeline tab opens it with one new entry.
      await page.goBack();
      await bareAddress();
      await page.waitForTimeout(200);
      await page.locator("#station-tab-timeline").click();
      await gantt.waitFor({ timeout: 5_000 });
      await page.waitForTimeout(200);
      assert.equal(await agentInUrl(), "station:timeline");
      assert.equal(await depth(), start + 1, "reopening the Timeline adds one entry");
      // And a reload after Back keeps the bare address.
      await page.goBack();
      await bareAddress();
      await page.waitForTimeout(200);
      await page.reload();
      await page.locator("#station-tab-timeline").waitFor();
      await page.waitForTimeout(600);
      assert.equal(await agentInUrl(), null, "a reload does not add the Timeline to the address");
      assert.equal(await gantt.count(), 1, "a project with no page open shows its Timeline");
    });
  });
}

test("Back past a Timeline opened after Decide or Home keeps the bare address on reload (idea-3615)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async session => {
    const { page } = await openFixture(session, { search: "/?team=vibesquad&focus=1" });
    const agentInUrl = () => page.evaluate(() => new URLSearchParams(location.search).get("agent"));
    const viewInUrl = () => page.evaluate(() => new URLSearchParams(location.search).get("view"));
    const waitBare = () => page.waitForFunction(() => {
      const p = new URLSearchParams(location.search);
      return p.get("agent") === null && p.get("view") === null;
    }, null, { timeout: 5_000 });
    await page.locator("#station-tab-timeline").waitFor();
    await page.waitForTimeout(400);
    await page.keyboard.press("Shift");

    // bare -> decide -> timeline -> back -> back -> reload
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await page.waitForTimeout(200);
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("feature-gantt").waitFor();
    await page.waitForTimeout(200);
    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "decisions", null, { timeout: 5_000 });
    await page.getByTestId("boring-decisions-view").waitFor();
    await page.waitForTimeout(200);
    await page.goBack();
    await waitBare();
    await page.waitForTimeout(400);
    assert.equal(await agentInUrl(), null, "back from decide->timeline keeps bare address");
    assert.equal(await viewInUrl(), null, "back from decide->timeline clears view");
    await page.reload();
    await page.locator("#station-tab-timeline").waitFor();
    await page.waitForTimeout(500);
    assert.equal(await agentInUrl(), null, "reload after decide->timeline->back->back does not reopen station:timeline");

    // bare -> timeline -> decide -> back -> back -> reload
    await page.keyboard.press("Shift");
    await page.locator("#station-tab-timeline").click();
    await page.getByTestId("feature-gantt").waitFor();
    await page.waitForTimeout(200);
    await page.getByTestId("shell-v2-decide-open").click();
    await page.getByTestId("boring-decisions-view").waitFor();
    await page.waitForTimeout(200);
    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("agent") === "station:timeline", null, { timeout: 5_000 });
    await page.waitForTimeout(200);
    await page.goBack();
    await waitBare();
    await page.waitForTimeout(400);
    assert.equal(await agentInUrl(), null, "back from timeline->decide keeps bare address");
    await page.reload();
    await page.locator("#station-tab-timeline").waitFor();
    await page.waitForTimeout(500);
    assert.equal(await agentInUrl(), null, "reload after timeline->decide->back->back does not reopen station:timeline");

    // bare -> home -> timeline -> back -> back -> reload
    await page.keyboard.press("Shift");
    await page.getByTestId("shell-v2-wordmark").click();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "home", null, { timeout: 5_000 });
    await page.waitForTimeout(200);
    await page.locator("#station-tab-timeline").click();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("agent") === "station:timeline", null, { timeout: 5_000 });
    await page.waitForTimeout(200);
    await page.goBack();
    await page.waitForFunction(() => new URLSearchParams(location.search).get("view") === "home", null, { timeout: 5_000 });
    await page.waitForTimeout(200);
    await page.goBack();
    await waitBare();
    await page.waitForTimeout(400);
    assert.equal(await agentInUrl(), null, "back from home->timeline keeps bare address");
    await page.reload();
    await page.locator("#station-tab-timeline").waitFor();
    await page.waitForTimeout(500);
    assert.equal(await agentInUrl(), null, "reload after home->timeline->back->back does not reopen station:timeline");
  });
});

test("Feature page: hold-up links and actions work, Esc goes back, a failed refresh says so, and it fits a narrow window", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async session => {
    let down = false;
    const { page } = await openFixture(session, {
      search: "/?team=vibesquad&focus=1&agent=" + encodeURIComponent("feature:work:w-blocked-dep"),
      scheduler: (r, status) => (down ? r.fulfill({ status: 500, json: { ok: false } }) : r.fulfill({ json: status })),
    });
    const shot = async name => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
    const title = page.getByTestId("fd-title");
    const hold = page.getByTestId("fd-holdup");
    await hold.getByText("Another feature has to finish first").waitFor();
    const first = await title.innerText();
    // The feature it waits for opens, and Esc returns to this one.
    await hold.locator(".fd-link").click();
    await page.waitForFunction(was => document.querySelector('[data-testid="fd-title"]')?.textContent !== was, first);
    assert.equal(await page.getByTestId("feature-detail").getAttribute("data-feature-key"), "work:w-layout");
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);
    await shot("feature-1440");
    await page.keyboard.press("Escape");
    await page.locator('[data-feature-key="work:w-blocked-dep"]').waitFor({ timeout: 5_000 });

    down = true;
    await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
    await page.getByTestId("fd-stale").waitFor();
    assert.equal(await title.innerText(), first, "the last known page stays");
    down = false;
    await page.getByTestId("fd-stale").getByRole("button").click();
    await page.getByTestId("fd-stale").waitFor({ state: "detached" });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId("fd-back").click(); // opened by link: Back falls to the Timeline
    // w-stalled is a stopped job with no named feature, so Calm mode counts it under frozen.
    const frozenBtn = page.getByTestId("fg-kpi-frozen");
    assert.equal(await frozenBtn.count(), 1, "frozen KPI button must exist");
    await frozenBtn.click();
    await page.locator(`.fg-row[data-rows*='"work:w-stalled"']`).click();
    await page.getByTestId("fg-open-feature").click();
    await page.getByTestId("fd-ask-what").click();
    await page.waitForTimeout(300);
    assert.match(await page.locator("#shell-v2-overlord-chat .composer textarea").inputValue(), /What happened with "/);
    await page.keyboard.press("Escape"); // the keyboard is in the chat now: the page stays
    await page.waitForTimeout(200);
    assert.equal(await page.getByTestId("feature-detail").count(), 1);
    await shot("feature-stopped-1440");
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.waitForTimeout(300);
    await shot("feature-stopped-1024");
    const over = await page.locator(".fd-body").evaluate(b => b.scrollWidth - b.clientWidth);
    assert.ok(over <= 0, `page scrolls sideways by ${over}px at 1024`);
  });
});

test("Feature page: Go to Decide opens Decide, and Back returns to the feature", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async session => {
    const { page } = await openFixture(session, {
      search: "/?team=vibesquad&focus=1&agent=" + encodeURIComponent("feature:proposal:vibesquad:ui:p-density"),
      decisions: [{ id: "ny-1", squad: "vibesquad", squadName: "VibeSquad", lane: "ui", ask: "Keep the header compact?", decides: "The header height.", lean: "Yes", alts: ["Yes", "No"], kind: "yesno", ts: DEMO_NOW - 5 * MIN, payload: { workId: "w-layout" } }],
      pending: [{ laneId: "ui", authorizationState: "none", proposal: { id: "p-density", status: "open", title: "Compact rows for small screens", revision: 1, promise: { kind: "deliver", direction: "Compact rows for small screens" } } }],
    });
    const crashes = [];
    page.on("pageerror", e => crashes.push(e.stack));
    t.after(() => { if (crashes.length) console.log("CRASH", crashes[0].slice(0, 600)); });
    await page.getByTestId("fd-title").waitFor();
    assert.match(await page.getByTestId("fd-holdup").innerText(), /It starts once you say yes/);
    await page.waitForTimeout(400);
    await page.getByTestId("fd-go-decide").click();
    await page.getByTestId("feature-detail").waitFor({ state: "detached", timeout: 5_000 });
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => new URLSearchParams(location.search).get("view")), "decisions");
    await page.goBack();
    await page.getByTestId("fd-title").waitFor({ timeout: 5_000 });
    await page.waitForTimeout(300);
    // A question about another feature links to it, and Back there returns to Decide.
    await page.getByTestId("fd-go-decide").click();
    await page.getByTestId("decide-mock-q-ny-1").click();
    await page.getByTestId("decide-mock-feature-link").click();
    await page.getByTestId("fd-title").waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("fd-back").innerText(), "◀ Decide");
    await page.waitForTimeout(300);
    await page.getByTestId("fd-back").click();
    await page.getByTestId("decide-mock-win").waitFor({ timeout: 5_000 });
  });
});

test("a built feature says when building finished, and a page never calls the project part of itself", () => {
  const H = 60 * MIN;
  const lead = { id: "l", title: "Lead", status: "idle", updatedAt: iso(DEMO_NOW - MIN), cwd: "/x", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } };
  const lanes = [{ id: "vibesquad", name: "VibeSquad", hub: true }, { id: "desk", name: "Desk lane" }];
  const view = { team: { id: "vibesquad", name: "VibeSquad", lanes }, members: [], lanes: [{ lane: lanes[0], members: [{ agent: lead, kind: "lead", agentType: "lead" }] }] };
  const model = (status, featureKey) => buildFeatureDetailModel({ featureKey, projectId: "vibesquad", pending: [], view, now: DEMO_NOW, live: true, status: { projects: {}, work: [], ...status } });
  const builtStatus = { history: { generatedAt: DEMO_NOW, units: [{ unit: "u-1", feature: "One Decide page", writerStartAt: DEMO_NOW - 5 * H, lastEventAt: DEMO_NOW - 2 * H, builtAt: DEMO_NOW - 2 * H, landedAt: null, landedSha: null }] } };
  const builtOld = model(builtStatus, "feat:one decide page");
  assert.equal(builtOld.found, true);
  assert.equal(builtOld.key, "feat:one decide");
  assert.deepEqual(builtOld.events.map(e => e.text), ["Finished building", "Work started"]);
  const builtNew = model(builtStatus, "feat:one decide");
  assert.equal(builtNew.found, true);
  assert.equal(builtNew.key, "feat:one decide");
  assert.deepEqual(builtNew.events.map(e => e.text), ["Finished building", "Work started"]);
  assert.equal(model(builtStatus, "feat:unknown alias key").found, false);
  const queued = (lane) => model({ work: [{ workId: "w-q", project: "vibesquad", lane, state: "active", nextAction: "Queued thing" }] }, "work:w-q").touchesText;
  assert.equal(queued("vibesquad"), null);
  assert.equal(queued("desk"), "Part of Desk.");
});

test("work whose agent stopped sits on Building, as the Timeline says, not back on Plan", () => {
  const agent = { id: "e", title: "Ui3 · Stopped", status: "error", lastError: "529", provider: "claude", createdAt: iso(DEMO_NOW - 9 * 60 * MIN), updatedAt: iso(DEMO_NOW - 8 * 60 * MIN), cwd: "/h/.vibesquad/worktrees/vibesquad/ui-quiet-fold", labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement" } };
  const lane = { id: "ui", name: "UI" };
  const member = { agent, kind: "worker", agentType: "work", attention: { tone: "error", reason: "529" } };
  const model = buildFeatureDetailModel({ featureKey: "wt:vibesquad/ui-quiet-fold", projectId: "vibesquad", pending: [], now: DEMO_NOW, live: true, status: { projects: {}, work: [] },
    view: { team: { id: "vibesquad", name: "VibeSquad", lanes: [lane] }, members: [member], lanes: [{ lane, members: [member] }] } });
  assert.deepEqual([model.found, model.stageId, model.stageTone, model.subtitle], [true, "building", "bad", "Nobody has picked it up again."]);
});

function makePlanPictureFixture() {
  const fixture = makeFixture();
  const baseWork = {
    workId: "w-pic",
    project: "vibesquad",
    lane: "ui",
    state: "active",
    waveNumber: 4,
    nextAction: "Plan view upgrade",
    createdAt: iso(DEMO_NOW - 120 * MIN),
    updatedAt: iso(DEMO_NOW - 5 * MIN),
  };
  const promise = {
    project: "vibesquad",
    lane: "ui",
    proposalId: "prop-pic",
    title: "Plan view upgrade",
    workIds: ["w-pic"],
  };
  return { fixture, baseWork, promise };
}

test("planPicture: honest on 1 piece, real DAG links and states on 5 pieces, no invented links on 20 pieces, cycle-safe", () => {
  const { fixture, baseWork, promise } = makePlanPictureFixture();
  const view = makeTeamView(fixture);
  const run = (status, featureKey = "work:w-pic") =>
    buildFeatureDetailModel({ featureKey, projectId: "vibesquad", status, pending: [], view, now: DEMO_NOW, live: true }).planPicture;

  // 1 piece: too few to draw, zero edges
  const one = run({ projects: { vibesquad: { waveNumber: 4 } }, work: [baseWork], laneNext: {}, promises: [promise], history: { units: [], total: 0 } });
  assert.equal(one.pieces.length, 1);
  assert.equal(one.hasLinks, false);
  assert.deepEqual(one.edges, []);

  // 5 pieces with real recorded diamond + skip link, external ref and self-link dropped.
  // u-3 has a real running worker labeled unit:"u-3", so it shows as "Building" (not guessed from work.state alone).
  const buildingAgent = {
    cwd: "/workspace/project",
    id: "rn-build-u3",
    provider: "claude",
    title: "Ui3 · Link arrows",
    status: "running",
    updatedAt: iso(DEMO_NOW - MIN),
    lastActivityAt: iso(DEMO_NOW - MIN),
    labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", unit: "u-3", "vs.promise-ref": "prop-pic" },
  };
  const baseView = makeTeamView({ ...fixture, agents: [...fixture.agents, buildingAgent] });
  const withWorkerKind = m => (m.agent.id === "rn-build-u3" ? { ...m, kind: "worker", agentType: "work" } : m);
  const viewWithBuilder = {
    ...baseView,
    members: baseView.members.map(withWorkerKind),
    lanes: baseView.lanes.map(l => ({ ...l, members: l.members.map(withWorkerKind) })),
  };
  const five = buildFeatureDetailModel({
    featureKey: "work:u-1",
    projectId: "vibesquad",
    pending: [],
    view: viewWithBuilder,
    now: DEMO_NOW,
    live: true,
    status: {
      projects: { vibesquad: { waveNumber: 4 } },
      work: [
        { ...baseWork, state: "done", workId: "u-1", nextAction: "Map recorded steps", promiseRef: "prop-pic", createdAt: iso(DEMO_NOW - 120 * MIN) },
        { ...baseWork, state: "review", workId: "u-2", nextAction: "Draw piece tiles", promiseRef: "prop-pic", dependencies: ["u-1", "u-outside-feature"], createdAt: iso(DEMO_NOW - 110 * MIN) },
        { ...baseWork, state: "active", workId: "u-3", nextAction: "Wire link arrows", promiseRef: "prop-pic", dependencies: ["u-1", "u-3"], createdAt: iso(DEMO_NOW - 100 * MIN), dispatch: { status: "running", attempts: [{ agentId: "rn-build-u3", outcome: "started", ts: iso(DEMO_NOW - 10 * MIN), family: "claude" }] } },
        { ...baseWork, state: "blocked", workId: "u-4", nextAction: "Jump click to line", promiseRef: "prop-pic", dependencies: ["u-2", "u-3"], createdAt: iso(DEMO_NOW - 90 * MIN) },
        { ...baseWork, state: "queued", workId: "u-5", nextAction: "Verify phone layout", promiseRef: "prop-pic", dependencies: ["u-4", "u-1"], createdAt: iso(DEMO_NOW - 80 * MIN) },
      ],
      laneNext: {},
      promises: [{ ...promise, workIds: ["u-1", "u-2", "u-3", "u-4", "u-5"] }],
      history: { units: [], total: 0 },
    },
  }).planPicture;
  assert.equal(five.pieces.length, 5);
  assert.equal(five.hasLinks, true);
  assert.deepEqual(five.pieces.map(p => p.layer), [0, 1, 1, 2, 3]);
  assert.deepEqual(five.edges, [
    { from: 0, to: 1 },
    { from: 0, to: 2 },
    { from: 0, to: 4 },
    { from: 1, to: 3 },
    { from: 2, to: 3 },
    { from: 3, to: 4 },
  ]);
  for (const p of five.pieces) {
    assert.ok(p.symbol.length > 0 && p.stateLabel.length > 0, `piece ${p.index} must have symbol + word`);
  }
  assert.equal(five.pieces[2].state, "building");
  assert.deepEqual(five.counts, { done: 1, working: 2, waiting: 1, todo: 1 });

  // Without any live worker on the lane, state:"active" stays honestly "idle" (never pretending someone is building)
  const quietView = makeTeamView({ ...fixture, agents: fixture.agents.filter(a => a.labels.role === "lead") });
  const noWorker = buildFeatureDetailModel({
    featureKey: "work:i-1",
    projectId: "vibesquad",
    pending: [],
    view: quietView,
    now: DEMO_NOW,
    live: true,
    status: {
      projects: { vibesquad: { waveNumber: 4 } },
      work: [
        { ...baseWork, state: "done", workId: "i-1", nextAction: "First step", promiseRef: "prop-pic", createdAt: iso(DEMO_NOW - 120 * MIN) },
        { ...baseWork, state: "active", workId: "i-2", nextAction: "Second step", promiseRef: "prop-pic", createdAt: iso(DEMO_NOW - 110 * MIN) },
      ],
      laneNext: {},
      promises: [{ ...promise, workIds: ["i-1", "i-2"] }],
      history: { units: [], total: 0 },
    },
  }).planPicture;
  assert.equal(noWorker.pieces[1].state, "idle");

  // No dependencies -> zero invented edges, single wrapping layer
  const flat3 = run({
    projects: { vibesquad: { waveNumber: 4 } },
    work: [
      { ...baseWork, workId: "f-1", nextAction: "First piece", promiseRef: "prop-pic", createdAt: iso(DEMO_NOW - 90 * MIN) },
      { ...baseWork, workId: "f-2", nextAction: "Second piece", promiseRef: "prop-pic", createdAt: iso(DEMO_NOW - 80 * MIN) },
      { ...baseWork, workId: "f-3", nextAction: "Third piece", promiseRef: "prop-pic", createdAt: iso(DEMO_NOW - 70 * MIN) },
    ],
    laneNext: {},
    promises: [{ ...promise, workIds: ["f-1", "f-2", "f-3"] }],
    history: { units: [], total: 0 },
  }, "work:f-1");
  assert.equal(flat3.pieces.length, 3);
  assert.equal(flat3.hasLinks, false);
  assert.deepEqual(flat3.edges, []);
  assert.equal(flat3.layers.length, 1);

  // Cycle safety: A waits on B and B waits on A -> both kept, no hang
  const cycle = run({
    projects: { vibesquad: { waveNumber: 4 } },
    work: [
      { ...baseWork, workId: "c-1", nextAction: "Cycle A", promiseRef: "prop-pic", dependencies: ["c-2"], createdAt: iso(DEMO_NOW - 90 * MIN) },
      { ...baseWork, workId: "c-2", nextAction: "Cycle B", promiseRef: "prop-pic", dependencies: ["c-1"], createdAt: iso(DEMO_NOW - 80 * MIN) },
    ],
    laneNext: {},
    promises: [{ ...promise, workIds: ["c-1", "c-2"] }],
    history: { units: [], total: 0 },
  }, "work:c-1");
  assert.equal(cycle.pieces.length, 2);
  assert.equal(cycle.edges.length, 1);

  // 20 pieces: all preserved cleanly
  const twentyWork = Array.from({ length: 20 }, (_, i) => ({
    ...baseWork,
    workId: `t-${String(i + 1).padStart(2, "0")}`,
    state: i < 7 ? "done" : i === 7 ? "review" : i < 10 ? "active" : i === 10 ? "blocked" : "queued",
    nextAction: `Step ${i + 1}: wire plan slice ${i + 1}`,
    promiseRef: "prop-pic",
    createdAt: iso(DEMO_NOW - (200 - i * 5) * MIN),
  }));
  const twenty = run({
    projects: { vibesquad: { waveNumber: 4 } },
    work: twentyWork,
    laneNext: {},
    promises: [{ ...promise, workIds: twentyWork.map(w => w.workId) }],
    history: { units: [], total: 0 },
  }, "work:t-01");
  assert.equal(twenty.pieces.length, 20);
  assert.equal(twenty.hasLinks, false);
  assert.deepEqual(twenty.edges, []);
  // 7 done, 1 review (working), 2 active with no live workers (honestly idle -> todo), 1 blocked (waiting), 9 queued (todo)
  assert.deepEqual(twenty.counts, { done: 7, working: 1, waiting: 1, todo: 11 });
  assert.deepEqual(
    twenty.legend.map(item => [item.state, item.label, item.count]),
    [
      ["done", "Done", 7],
      ["checking", "Checking", 1],
      ["stuck", "Stuck", 1],
      ["idle", "Idle", 2],
      ["todo", "To come", 9],
    ],
  );
  assert.equal(twenty.legend.reduce((sum, item) => sum + item.count, 0), twenty.pieces.length);
});

function makeAllNineStatesScenario() {
  const { fixture, baseWork } = makePlanPictureFixture();
  const promise = {
    project: "vibesquad",
    lane: "ui",
    proposalId: "prop-nine",
    title: "All nine states feature",
    workIds: ["n-live", "n-done", "n-check", "n-build", "n-you", "n-stuck", "n-idle-1", "n-idle-2", ...Array.from({ length: 8 }, (_, i) => `n-todo-${i + 1}`)],
  };
  const agents = [
    ...fixture.agents,
    {
      cwd: "/workspace/project",
      id: "rn-nine-build",
      provider: "claude",
      title: "Ui4 · Building piece",
      status: "running",
      updatedAt: iso(DEMO_NOW - MIN),
      lastActivityAt: iso(DEMO_NOW - MIN),
      labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", unit: "n-build", "vs.promise-ref": "prop-nine" },
    },
    {
      cwd: "/workspace/project",
      id: "rn-nine-you",
      provider: "claude",
      title: "Ui5 · Waiting on answer",
      status: "idle",
      updatedAt: iso(DEMO_NOW - MIN),
      lastActivityAt: iso(DEMO_NOW - MIN),
      labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", unit: "n-you", "vs.promise-ref": "prop-nine" },
    },
  ];
  const baseView = makeTeamView({ ...fixture, agents });
  const enrich = m => {
    if (m.agent.id === "rn-nine-build") return { ...m, kind: "worker", agentType: "work" };
    if (m.agent.id === "rn-nine-you") return { ...m, kind: "worker", agentType: "work", attention: { tone: "wait", reason: "Needs your answer" } };
    return m;
  };
  const view = {
    ...baseView,
    members: baseView.members.map(enrich),
    lanes: baseView.lanes.map(l => ({ ...l, members: l.members.map(enrich) })),
  };
  const liveSha = "1234567890abcdef1234567890abcdef12345678";
  const work = [
    { ...baseWork, workId: "n-live", state: "done", promiseRef: "prop-nine", nextAction: "Live piece", createdAt: iso(DEMO_NOW - 200 * MIN), publish: { state: "published", sha: liveSha, finishedAt: iso(DEMO_NOW - 10 * MIN) } },
    { ...baseWork, workId: "n-done", state: "done", promiseRef: "prop-nine", nextAction: "Done piece", createdAt: iso(DEMO_NOW - 190 * MIN) },
    { ...baseWork, workId: "n-check", state: "review", promiseRef: "prop-nine", nextAction: "Checking piece", createdAt: iso(DEMO_NOW - 180 * MIN) },
    { ...baseWork, workId: "n-build", state: "active", promiseRef: "prop-nine", nextAction: "Building piece", createdAt: iso(DEMO_NOW - 170 * MIN), dispatch: { status: "running", attempts: [{ agentId: "rn-nine-build", outcome: "started", ts: iso(DEMO_NOW - 10 * MIN), family: "claude" }] } },
    { ...baseWork, workId: "n-you", state: "held", heldAt: iso(DEMO_NOW - 10 * MIN), promiseRef: "prop-nine", nextAction: "Needs you piece", createdAt: iso(DEMO_NOW - 160 * MIN) },
    { ...baseWork, workId: "n-stuck", state: "blocked", promiseRef: "prop-nine", nextAction: "Stuck piece", createdAt: iso(DEMO_NOW - 150 * MIN) },
    { ...baseWork, workId: "n-idle-1", state: "active", promiseRef: "prop-nine", nextAction: "Idle piece 1", createdAt: iso(DEMO_NOW - 140 * MIN) },
    { ...baseWork, workId: "n-idle-2", state: "active", promiseRef: "prop-nine", nextAction: "Idle piece 2", createdAt: iso(DEMO_NOW - 135 * MIN) },
    ...Array.from({ length: 8 }, (_, i) => ({
      ...baseWork,
      workId: `n-todo-${i + 1}`,
      state: "queued",
      promiseRef: "prop-nine",
      nextAction: `To come piece ${i + 1}`,
      createdAt: iso(DEMO_NOW - (120 - i * 5) * MIN),
    })),
  ];
  const status = {
    projects: { vibesquad: { waveNumber: 4 } },
    work,
    laneNext: {},
    laneFeatureUnits: {
      "vibesquad/ui": [
        { id: "n-nocode", goal: "No code piece", status: "done", feature: "All nine states feature", codeState: "missing" },
      ],
    },
    promises: [promise],
    history: {
      runningVersionState: "checked",
      workRunning: { "n-live": true },
      units: [
        { unit: "n-live", workId: "n-live", promiseId: "prop-nine", feature: "All nine states feature", landedAt: DEMO_NOW - 10 * MIN, landedSha: liveSha },
      ],
      total: 1,
    },
  };
  return { fixture: { ...fixture, agents }, status, view };
}

test("planPicture legend: matches exact card labels and counts for a mix of all nine states", () => {
  const { status, view } = makeAllNineStatesScenario();
  const picture = buildFeatureDetailModel({
    featureKey: "work:n-live",
    projectId: "vibesquad",
    status,
    pending: [],
    view,
    now: DEMO_NOW,
    live: true,
  }).planPicture;

  assert.equal(picture.pieces.length, 17);
  const byLabel = new Map();
  for (const p of picture.pieces) byLabel.set(p.stateLabel, (byLabel.get(p.stateLabel) ?? 0) + 1);
  assert.ok(Array.isArray(picture.legend), "legend must be present on planPicture");
  assert.equal(picture.legend.length, 9, "all nine distinct states should appear");
  assert.deepEqual(
    picture.legend.map(item => [item.label, item.count]),
    [
      ["Live", 1],
      ["Done", 1],
      ["Checking", 1],
      ["Building", 1],
      ["Needs you", 1],
      ["Stuck", 1],
      ["No code", 1],
      ["Idle", 2],
      ["To come", 8],
    ],
  );
  for (const item of picture.legend) {
    assert.equal(item.count, byLabel.get(item.label), `legend count for "${item.label}" must match card count`);
    const sample = picture.pieces.find(p => p.stateLabel === item.label);
    assert.equal(item.symbol, sample.symbol, `legend symbol for "${item.label}" must match card symbol`);
  }
  assert.equal(picture.legend.reduce((sum, item) => sum + item.count, 0), picture.pieces.length);
});

async function openFeaturePicturePage(t, openPage, baseUrl, { fixture, status, getStatus, proposal, targetKey, viewport, theme = "dark" }) {
  return openPage({
    contextOptions: { viewport, colorScheme: theme, reducedMotion: "reduce" },
    initScript: `
      localStorage.setItem("vs.vibePicked","1");
      localStorage.setItem("vs.shell","v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
      localStorage.setItem("vs.firstRunDone","1");
      localStorage.setItem("vs.theme",${JSON.stringify(theme)});
      localStorage.setItem("vs.skin","final-mock");
      const __OrigDate = Date; const __fixed = ${DEMO_NOW};
      class FixedDate extends __OrigDate { constructor(...a) { if (a.length === 0) super(__fixed); else super(...a); } static now() { return __fixed; } }
      window.Date = FixedDate;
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
        if (fs.existsSync(fpath)) return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
        return r.continue();
      }],
      ["**/api/teams", r => r.fulfill({ json: { teams: fixture.teams, folders: [] } })],
      [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
      ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
      ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
      [/\/__vibesquad\/scheduler\/status(?:\?|$)/, r => r.fulfill({ json: { ok: true, ...(getStatus ? getStatus() : status) } })],
      [/\/__vibesquad\/bugs\/hits(?:\?|$)/, r => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
      [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
      [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
      ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: proposal ? { ok: true, laneId: "ui", proposal } : { ok: true, items: [] } })],
      [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
    ],
    url: baseUrl + "/?team=vibesquad&focus=1&agent=" + encodeURIComponent(`feature:${targetKey}`),
  });
}

async function assertLegendMatchesCards(page, label) {
  const data = await page.evaluate(() => {
    const cards = [...document.querySelectorAll(".fd-plan-node .fd-plan-node-state")].map(el => {
      const spans = el.querySelectorAll("span");
      return { symbol: (spans[0]?.textContent || "").trim(), label: (spans[1]?.textContent || "").trim() };
    });
    const legend = [...document.querySelectorAll(".fd-plan-legend-item")].map(el => {
      const spans = el.querySelectorAll("span");
      const raw = (spans[1]?.textContent || "").trim();
      const m = /^(\d+)\s+(.+)$/.exec(raw);
      return { symbol: (spans[0]?.textContent || "").trim(), count: m ? Number(m[1]) : NaN, label: m ? m[2] : raw, raw };
    });
    return { cards, legend };
  });
  const cardCounts = new Map();
  for (const c of data.cards) {
    cardCounts.set(c.label, (cardCounts.get(c.label) ?? 0) + 1);
  }
  const legendCounts = new Map();
  let total = 0;
  for (const item of data.legend) {
    assert.ok(Number.isInteger(item.count) && item.count > 0, `${label}: invalid legend entry "${item.raw}"`);
    assert.ok(!legendCounts.has(item.label), `${label}: duplicate legend label "${item.label}"`);
    legendCounts.set(item.label, item.count);
    total += item.count;
    const sample = data.cards.find(c => c.label === item.label);
    assert.ok(sample, `${label}: legend label "${item.label}" does not match any card word`);
    assert.equal(item.symbol, sample.symbol, `${label}: legend symbol for "${item.label}" must match card symbol`);
  }
  assert.deepEqual(
    [...legendCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    [...cardCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    `${label}: legend counts must match card words exactly`,
  );
  assert.equal(total, data.cards.length, `${label}: legend total must equal card count`);
}

async function assertNoSidewaysScroll(page, label) {
  const m = await page.evaluate(() => {
    const body = document.querySelector(".fd-body");
    const well = document.querySelector(".fd-plan-well");
    return {
      docScroll: document.documentElement.scrollWidth,
      winWidth: window.innerWidth,
      bodyScroll: body ? body.scrollWidth : 0,
      bodyClient: body ? body.clientWidth : 0,
      wellScroll: well ? well.scrollWidth : 0,
      wellClient: well ? well.clientWidth : 0,
    };
  });
  assert.ok(m.docScroll <= m.winWidth + 1, `${label}: doc horizontal overflow ${m.docScroll} > ${m.winWidth}`);
  assert.ok(m.bodyScroll <= m.bodyClient + 1, `${label}: .fd-body horizontal overflow ${m.bodyScroll} > ${m.bodyClient}`);
  if (m.wellClient > 0) {
    assert.ok(m.wellScroll <= m.wellClient + 1, `${label}: .fd-plan-well horizontal overflow ${m.wellScroll} > ${m.wellClient}`);
  }
}

async function assertPlanPictureContrast(page, label) {
  const samples = await page.evaluate(() => {
    const getBg = el => {
      let cur = el;
      while (cur) {
        const bg = getComputedStyle(cur).backgroundColor;
        if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
        cur = cur.parentElement;
      }
      return "rgb(0, 0, 0)";
    };
    const out = [];
    for (const sel of [".fd-plan-node-title", ".fd-plan-node-state", ".fd-plan-legend-item", ".fd-plan-line-title", ".fd-plan-line-state", ".fd-plan-too-few"]) {
      for (const el of document.querySelectorAll(sel)) {
        const cs = getComputedStyle(el);
        out.push({ sel, color: cs.color, bg: getBg(el), text: (el.textContent || "").trim().slice(0, 30) });
      }
    }
    return out;
  });
  for (const s of samples) {
    const fg = parseRgb(s.color);
    const bg = parseRgb(s.bg);
    if (!fg || !bg) continue;
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 4.5, `${label} contrast ${s.sel} ("${s.text}"): ${ratio.toFixed(2)} < 4.5 (${s.color} on ${s.bg})`);
  }
}

/**
 * Render the exact built Feature page DOM + stylesheets inside a 390x844 phone viewport with final-mock active.
 * Note: the live app's PhoneCockpit (PHONE_MAX_WIDTH = 600) currently redirects feature:* routes to Overlord and disables
 * final-mock skin; this checks FeatureDetailView's own phone CSS (@media max-width: 480px) without modifying PhoneCockpit.
 */
async function checkPhoneCssSnapshot(context, sourcePage, { label, theme, savePath, baseUrl }) {
  const snapshot = await sourcePage.evaluate(() => {
    const win = document.querySelector(".fd-win");
    const cssText = [...document.styleSheets].map(sheet => {
      try { return [...sheet.cssRules].map(r => r.cssText).join("\n"); } catch { return ""; }
    }).join("\n");
    return { html: win ? win.outerHTML : "", cssText };
  });
  assert.ok(snapshot.html.length > 0, `${label}: expected .fd-win HTML`);
  assert.ok(snapshot.cssText.length > 1000, `${label}: expected stylesheets`);
  const phonePage = await context.newPage();
  await phonePage.setViewportSize({ width: 390, height: 844 });
  await phonePage.setContent(
    `<!doctype html><html data-vibe="boring" data-skin="final-mock" data-theme="${theme}"><head><meta charset="utf-8"><base href="${baseUrl}/"><style>${snapshot.cssText}</style><style>html,body{margin:0;padding:0;height:100%;background:var(--panel);}</style></head><body>${snapshot.html}</body></html>`,
    { waitUntil: "load" },
  );
  await phonePage.evaluate(() => {
    // Recompute SVG edge paths at 390px width matching PlanPicture's geometry for accurate visual check.
    const canvas = document.querySelector(".fd-plan-canvas");
    const svg = document.querySelector(".fd-plan-edges");
    if (canvas && svg) {
      const cRect = canvas.getBoundingClientRect();
      const w = Math.max(0, Math.round(canvas.clientWidth));
      const h = Math.max(0, Math.round(canvas.scrollHeight));
      svg.setAttribute("width", String(w));
      svg.setAttribute("height", String(h));
      svg.style.width = "100%";
      svg.style.height = `${h}px`;
      svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
      const rects = new Map();
      for (const btn of canvas.querySelectorAll(".fd-plan-node")) {
        const idx = Number((btn.getAttribute("data-testid") || "").replace("fd-plan-node-", ""));
        const layerEl = btn.closest(".fd-plan-layer");
        const r = btn.getBoundingClientRect();
        rects.set(idx, {
          left: r.left - cRect.left,
          right: r.right - cRect.left,
          top: r.top - cRect.top,
          bottom: r.bottom - cRect.top,
          cx: r.left - cRect.left + r.width / 2,
          cy: r.top - cRect.top + r.height / 2,
          layer: Number(layerEl?.getAttribute("data-layer") || 0),
        });
      }
      const edges = [...svg.querySelectorAll(".fd-plan-edge")];
      const outLists = new Map();
      const inLists = new Map();
      edges.forEach((g, idx) => {
        const f = Number(g.getAttribute("data-from")), to = Number(g.getAttribute("data-to"));
        (outLists.get(f) ?? outLists.set(f, []).get(f)).push(idx);
        (inLists.get(to) ?? inLists.set(to, []).get(to)).push(idx);
      });
      const portX = (rect, list, idx) => {
        const count = list?.length ?? 1;
        if (count <= 1) return Math.round(rect.cx);
        const pos = list.indexOf(idx);
        const span = Math.min(rect.width - 28, (count - 1) * 18);
        return Math.round(rect.cx - span / 2 + (pos / (count - 1)) * span);
      };
      let skipLane = 0;
      const outGutter = new Map();
      edges.forEach((g, idx) => {
        const f = Number(g.getAttribute("data-from")), to = Number(g.getAttribute("data-to"));
        const a = rects.get(f), b = rects.get(to);
        if (!a || !b) return;
        const path = g.querySelector("path");
        const poly = g.querySelector("polygon");
        if (!path || !poly) return;
        const goesDown = b.top >= a.bottom - 2;
        const x1 = portX({ left: a.left, width: a.right - a.left, cx: a.cx }, outLists.get(f), idx);
        const y1 = Math.round(goesDown ? a.bottom : a.top);
        const x2 = portX({ left: b.left, width: b.right - b.left, cx: b.cx }, inLists.get(to), idx);
        const y2 = Math.round(goesDown ? b.top - 1 : b.bottom + 1);
        const skip = b.layer - a.layer > 1;
        let d;
        if (Math.abs(x1 - x2) < 3 && !skip) d = `M ${x1} ${y1} L ${x2} ${y2}`;
        else if (skip) {
          const useRight = (a.cx + b.cx) / 2 >= w / 2;
          const railX = useRight ? Math.max(8, w - 5 - (skipLane++ % 3) * 5) : Math.min(w - 8, 5 + (skipLane++ % 3) * 5);
          d = `M ${x1} ${y1} L ${x1} ${y1 + 10} L ${railX} ${y1 + 10} L ${railX} ${y2 - 10} L ${x2} ${y2 - 10} L ${x2} ${y2}`;
        } else {
          const gIdx = outGutter.get(a.layer) ?? 0;
          outGutter.set(a.layer, gIdx + 1);
          const midY = Math.round(y1 + (y2 - y1) * 0.5 + ((gIdx % 3) - 1) * 4);
          d = `M ${x1} ${y1} L ${x1} ${Math.max(y1 + 5, Math.min(y2 - 6, midY))} L ${x2} ${Math.max(y1 + 5, Math.min(y2 - 6, midY))} L ${x2} ${y2}`;
        }
        path.setAttribute("d", d);
        const adir = goesDown ? 1 : -1;
        poly.setAttribute("points", `${x2},${y2} ${x2 - 4},${y2 - 5.5 * adir} ${x2 + 4},${y2 - 5.5 * adir}`);
      });
    }
    const target = document.querySelector(".fd-plan-picture") || document.querySelector('[data-testid="fd-plan"]');
    if (target) target.scrollIntoView({ block: "start" });
  });
  await phonePage.waitForTimeout(150);
  await assertNoSidewaysScroll(phonePage, label);
  await assertPlanPictureContrast(phonePage, label);
  if (savePath) {
    fs.mkdirSync(path.dirname(savePath), { recursive: true });
    await phonePage.screenshot({ path: savePath });
  }
  await phonePage.close();
}

test("Feature page plan picture browser: too-few (1 piece), linked 5-piece click-to-line, and 20-piece grid at 1440x900 and 390x844 in dark and light", { skip }, async t => {
  const { fixture, baseWork, promise } = makePlanPictureFixture();
  const fixture5 = {
    ...fixture,
    agents: [
      ...fixture.agents,
      {
        cwd: "/workspace/project",
        id: "rn-build-p3",
        provider: "claude",
        title: "Ui3 · Link arrows",
        status: "running",
        updatedAt: iso(DEMO_NOW - MIN),
        lastActivityAt: iso(DEMO_NOW - MIN),
        labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", unit: "p-3", "vs.promise-ref": "prop-pic" },
      },
    ],
  };
  const saveShot = async (page, name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, name) });
  };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const errors = [];

    // 1) Too few (1 piece) — leaves text plan + one short line, no picture
    const status1 = {
      projects: { vibesquad: { waveNumber: 4 } },
      work: [baseWork],
      laneNext: {},
      promises: [promise],
      history: { units: [], total: 0 },
    };
    const prop1 = {
      id: "prop-pic",
      promise: { kind: "deliver", direction: "One short direction for a single piece feature.", completionCondition: "It loads cleanly.", spendingLimit: { maxUsd: 5 } },
    };
    {
      const { page } = await openFeaturePicturePage(t, openPage, baseUrl, {
        fixture, status: status1, proposal: prop1, targetKey: "work:w-pic", viewport: { width: 1440, height: 900 }, theme: "dark",
      });
      page.on("pageerror", err => errors.push(err.message));
      const detail = page.getByTestId("feature-detail");
      await detail.getByTestId("fd-plan-too-few").waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(200);
      assert.equal(await detail.getByTestId("fd-plan-picture").count(), 0, "1 piece must not render a picture");
      assert.match(await detail.getByTestId("fd-plan-too-few").innerText(), /Only 1 piece so far/i);
      assert.match(await detail.getByTestId("fd-plan").innerText(), /One short direction/);
      await assertNoSidewaysScroll(page, "1-piece 1440 dark");
      await assertPlanPictureContrast(page, "1-piece 1440 dark");
      await saveShot(page, "plan-1piece-1440-dark.png");

      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.waitForTimeout(200);
      await assertNoSidewaysScroll(page, "1-piece 1440 light");
      await assertPlanPictureContrast(page, "1-piece 1440 light");
      await saveShot(page, "plan-1piece-1440-light.png");

      await checkPhoneCssSnapshot(page.context(), page, { baseUrl, label: "1-piece 390 dark", theme: "dark", savePath: SHOTS ? path.join(SHOTS, "plan-1piece-390-dark.png") : "" });
      await checkPhoneCssSnapshot(page.context(), page, { baseUrl, label: "1-piece 390 light", theme: "light", savePath: SHOTS ? path.join(SHOTS, "plan-1piece-390-light.png") : "" });
      await page.close();
    }

    // 2) 5 pieces with real links (diamond + skip edge) — click jumps to line, highlights edges, contrast, mobile
    const work5 = [
      { ...baseWork, state: "done", workId: "p-1", nextAction: "Map recorded steps from the feed", promiseRef: "prop-pic", createdAt: iso(DEMO_NOW - 120 * MIN) },
      { ...baseWork, state: "review", workId: "p-2", nextAction: "Draw state tiles with words and icons", promiseRef: "prop-pic", dependencies: ["p-1", "external-ref"], createdAt: iso(DEMO_NOW - 110 * MIN) },
      { ...baseWork, state: "active", workId: "p-3", nextAction: "Connect real dependency links only", promiseRef: "prop-pic", dependencies: ["p-1"], createdAt: iso(DEMO_NOW - 100 * MIN), dispatch: { status: "running", attempts: [{ agentId: "rn-build-p3", outcome: "started", ts: iso(DEMO_NOW - 10 * MIN), family: "claude" }] } },
      { ...baseWork, state: "blocked", workId: "p-4", nextAction: "Jump clicked piece to its plan line", promiseRef: "prop-pic", dependencies: ["p-2", "p-3"], createdAt: iso(DEMO_NOW - 90 * MIN) },
      { ...baseWork, state: "queued", workId: "p-5", nextAction: "Check desktop and phone width", promiseRef: "prop-pic", dependencies: ["p-4", "p-1"], createdAt: iso(DEMO_NOW - 80 * MIN) },
    ];
    const status5 = {
      projects: { vibesquad: { waveNumber: 4 } },
      work: work5,
      laneNext: {},
      promises: [{ ...promise, workIds: work5.map(w => w.workId) }],
      history: { units: [], total: 0 },
    };
    const prop5 = {
      id: "prop-pic",
      promise: { kind: "deliver", direction: "Show the real pieces in order and connect only recorded links.\nDraw state tiles with words and icons.", spendingLimit: { maxUsd: 5 } },
    };
    {
      let liveStatus = status5;
      const { page } = await openFeaturePicturePage(t, openPage, baseUrl, {
        fixture: fixture5, getStatus: () => liveStatus, proposal: prop5, targetKey: "work:p-1", viewport: { width: 1440, height: 900 }, theme: "dark",
      });
      page.on("pageerror", err => errors.push(err.message));
      const detail = page.getByTestId("feature-detail");
      const pic = detail.getByTestId("fd-plan-picture");
      await pic.waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(300);

      assert.equal(await pic.getAttribute("data-piece-count"), "5");
      assert.equal(await pic.getAttribute("data-has-links"), "true");
      assert.equal(await pic.locator(".fd-plan-edge").count(), 6, "only real in-feature links should draw");
      assert.equal(await pic.getByTestId("fd-plan-node-2").getAttribute("data-state"), "building", "live worker on p-3 shows Building");
      await assertLegendMatchesCards(page, "5-piece 1440 dark");

      // m1: all 5 pieces listed in order with no gaps, and no intro line repeats a piece title
      const lineNums = await detail.locator(".fd-plan-line-num").allInnerTexts();
      assert.deepEqual(lineNums.map(s => s.trim()), ["1.", "2.", "3.", "4.", "5."]);
      const introTexts = await detail.locator(".fd-plan-intro").allInnerTexts();
      assert.deepEqual(introTexts.map(s => s.trim()), ["Show the real pieces in order and connect only recorded links."]);
      const lineTitles = await detail.locator(".fd-plan-line-title").allInnerTexts();
      assert.equal([...introTexts, ...lineTitles].filter(s => s.trim().replace(/\.$/, "") === "Draw state tiles with words and icons").length, 1);

      // Click piece 4 (index 3) -> highlights its own line below the picture and its touching edges
      await pic.getByTestId("fd-plan-node-3").click();
      await page.waitForTimeout(150);
      assert.equal(await pic.getByTestId("fd-plan-node-3").getAttribute("aria-pressed"), "true");
      assert.equal(await detail.getByTestId("fd-plan-line-3").getAttribute("data-highlighted"), "true");
      const activeId = await page.evaluate(() => document.activeElement?.id || "");
      assert.equal(activeId, "fd-plan-line-3", "focus moves to the matching line in the plan");
      assert.equal(await pic.locator('.fd-plan-edge[data-active="true"]').count(), 3, "piece 4 has 2 incoming + 1 outgoing real links");

      // Click piece 2 (index 1) whose title matches a proposal line -> jumps to #fd-plan-line-1 (no gap, no duplicate)
      await pic.getByTestId("fd-plan-node-1").click();
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "fd-plan-line-1");
      assert.equal(await detail.getByTestId("fd-plan-line-1").getAttribute("data-highlighted"), "true");

      // Select piece 4 for clean dark/light screenshot
      await pic.getByTestId("fd-plan-node-3").click();
      await page.waitForTimeout(200);
      await assertNoSidewaysScroll(page, "5-piece 1440 dark");
      await assertPlanPictureContrast(page, "5-piece 1440 dark");
      await saveShot(page, "plan-5pieces-1440-dark.png");

      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.waitForTimeout(250);
      await assertNoSidewaysScroll(page, "5-piece 1440 light");
      await assertPlanPictureContrast(page, "5-piece 1440 light");
      await saveShot(page, "plan-5pieces-1440-light.png");

      await checkPhoneCssSnapshot(page.context(), page, { baseUrl, label: "5-piece 390 dark", theme: "dark", savePath: SHOTS ? path.join(SHOTS, "plan-5pieces-390-dark.png") : "" });
      await checkPhoneCssSnapshot(page.context(), page, { baseUrl, label: "5-piece 390 light", theme: "light", savePath: SHOTS ? path.join(SHOTS, "plan-5pieces-390-light.png") : "" });

      // m2: highlight tracks piece.key across live insert before it, and clears when that piece is gone
      const p3Key = await pic.getByTestId("fd-plan-node-2").getAttribute("data-piece-key");
      assert.ok(p3Key, "piece 3 should expose data-piece-key");
      await pic.getByTestId("fd-plan-node-2").click();
      await page.waitForTimeout(100);
      assert.equal(await pic.locator(`.fd-plan-node[data-piece-key="${p3Key}"]`).getAttribute("data-selected"), "true");

      const insertedWork = [
        work5[0],
        { ...baseWork, state: "done", workId: "p-0", nextAction: "New piece inserted before p-3", promiseRef: "prop-pic", createdAt: iso(DEMO_NOW - 115 * MIN) },
        ...work5.slice(1),
      ];
      liveStatus = {
        ...status5,
        work: insertedWork,
        promises: [{ ...promise, workIds: insertedWork.map(w => w.workId) }],
      };
      await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
      await page.waitForFunction(() => document.querySelector('[data-testid="fd-plan-picture"]')?.getAttribute("data-piece-count") === "6");
      await page.waitForTimeout(100);
      assert.equal(await pic.locator(`.fd-plan-node[data-piece-key="${p3Key}"]`).getAttribute("data-selected"), "true", "highlight must stay on the same piece key after an insert before it");
      assert.equal(await detail.locator(`.fd-plan-line[data-piece-key="${p3Key}"]`).getAttribute("data-highlighted"), "true");
      assert.equal(await pic.getByTestId("fd-plan-node-2").getAttribute("data-selected"), null, "old index must not inherit selection");

      // Now select p-0 (no live worker behind it), remove it, and verify the selection clears and stays cleared if it returns.
      const p0Node = pic.locator('.fd-plan-node[data-piece-key$="#p-0"]');
      await p0Node.click();
      await page.waitForTimeout(100);
      assert.equal(await p0Node.getAttribute("data-selected"), "true");

      liveStatus = status5;
      await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
      await page.waitForFunction(() => document.querySelector('[data-testid="fd-plan-picture"]')?.getAttribute("data-piece-count") === "5");
      await page.waitForTimeout(100);
      assert.equal(await pic.locator('.fd-plan-node[data-selected="true"]').count(), 0, "selection must clear when the piece is removed");
      assert.equal(await detail.locator('.fd-plan-line[data-highlighted="true"]').count(), 0);

      liveStatus = {
        ...status5,
        work: insertedWork,
        promises: [{ ...promise, workIds: insertedWork.map(w => w.workId) }],
      };
      await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
      await page.waitForFunction(() => document.querySelector('[data-testid="fd-plan-picture"]')?.getAttribute("data-piece-count") === "6");
      await page.waitForTimeout(100);
      assert.equal(await pic.locator('.fd-plan-node[data-selected="true"]').count(), 0, "cleared selection must stay cleared if the piece returns");
      await page.close();
    }

    // 3) 20 pieces with no recorded links — clean wrapping grid, zero invented arrows, click-to-line
    const work20 = Array.from({ length: 20 }, (_, i) => ({
      ...baseWork,
      workId: `m-${String(i + 1).padStart(2, "0")}`,
      state: i < 8 ? "done" : i === 8 ? "review" : i < 11 ? "active" : i === 11 ? "blocked" : "queued",
      nextAction: `Piece ${i + 1}: ship part ${i + 1} of the feature plan`,
      promiseRef: "prop-pic",
      createdAt: iso(DEMO_NOW - (220 - i * 5) * MIN),
    }));
    const status20 = {
      projects: { vibesquad: { waveNumber: 4 } },
      work: work20,
      laneNext: {},
      promises: [{ ...promise, workIds: work20.map(w => w.workId) }],
      history: { units: [], total: 0 },
    };
    {
      const { page } = await openFeaturePicturePage(t, openPage, baseUrl, {
        fixture, status: status20, proposal: null, targetKey: "work:m-01", viewport: { width: 1440, height: 900 }, theme: "dark",
      });
      page.on("pageerror", err => errors.push(err.message));
      const detail = page.getByTestId("feature-detail");
      const pic = detail.getByTestId("fd-plan-picture");
      await pic.waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(300);

      assert.equal(await pic.getAttribute("data-piece-count"), "20");
      assert.equal(await pic.getAttribute("data-has-links"), "false");
      assert.equal(await pic.locator(".fd-plan-edge").count(), 0, "no links exist so zero edges should draw");
      await assertLegendMatchesCards(page, "20-piece 1440 dark");

      await pic.getByTestId("fd-plan-node-18").click();
      await page.waitForTimeout(200);
      assert.equal(await page.evaluate(() => document.activeElement?.id || ""), "fd-plan-line-18");
      await page.evaluate(() => document.querySelector(".fd-plan-picture")?.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(200);
      await assertNoSidewaysScroll(page, "20-piece 1440 dark");
      await assertPlanPictureContrast(page, "20-piece 1440 dark");
      await saveShot(page, "plan-20pieces-1440-dark.png");

      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.waitForTimeout(250);
      await assertNoSidewaysScroll(page, "20-piece 1440 light");
      await assertPlanPictureContrast(page, "20-piece 1440 light");
      await saveShot(page, "plan-20pieces-1440-light.png");

      await checkPhoneCssSnapshot(page.context(), page, { baseUrl, label: "20-piece 390 dark", theme: "dark", savePath: SHOTS ? path.join(SHOTS, "plan-20pieces-390-dark.png") : "" });
      await checkPhoneCssSnapshot(page.context(), page, { baseUrl, label: "20-piece 390 light", theme: "light", savePath: SHOTS ? path.join(SHOTS, "plan-20pieces-390-light.png") : "" });
      await page.close();
    }

    // 4) Mix of all nine states — every legend entry uses the exact card word/symbol and sums to the card count
    {
      const nine = makeAllNineStatesScenario();
      const { page } = await openFeaturePicturePage(t, openPage, baseUrl, {
        fixture: nine.fixture, status: nine.status, proposal: null, targetKey: "work:n-live", viewport: { width: 1440, height: 900 }, theme: "dark",
      });
      page.on("pageerror", err => errors.push(err.message));
      const detail = page.getByTestId("feature-detail");
      const pic = detail.getByTestId("fd-plan-picture");
      await pic.waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(250);
      assert.equal(await pic.getAttribute("data-piece-count"), "17");
      await assertLegendMatchesCards(page, "9-state 1440 dark");
      const legendTexts = await pic.locator(".fd-plan-legend-item").allInnerTexts();
      assert.deepEqual(
        legendTexts.map(s => s.replace(/\s+/g, " ").trim()),
        ["● 1 Live", "✓ 1 Done", "◐ 1 Checking", "▸ 1 Building", "? 1 Needs you", "! 1 Stuck", "! 1 No code", "‖ 2 Idle", "○ 8 To come"],
      );
      await assertPlanPictureContrast(page, "9-state 1440 dark");
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.waitForTimeout(200);
      await assertPlanPictureContrast(page, "9-state 1440 light");
      await page.close();
    }

    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
  });
});
